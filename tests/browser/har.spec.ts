import { expect, test } from '@playwright/test';
import { loadTracepack } from '../fixtures/browser/extension.js';
import { startFixtureServer } from '../fixtures/browser/server.js';
import { derive } from '../../src/derive/bundle.js';
import type { TraceEvent } from '../../src/schema/events.js';

test('подключает HAR только явной командой и возвращается к фоновой записи', async ({}, info) => {
  test.setTimeout(60_000);
  const site = await startFixtureServer();
  const extension = await loadTracepack(info);
  try {
    const url = site.baseURL + '/spa-api.html';
    const page = await extension.context.newPage();
    await page.goto(url);
    const tabId = await extension.tabId(url);
    const { session, debuggerTab } = await extension.control<{ session: string; debuggerTab: number | null }>('start', { tabId });
    expect(debuggerTab).toBeNull();
    await extension.control('debugger', { enabled: true, tabId });
    expect(await page.evaluate(async () => {
      const response = await fetch('/api/suggestions?q=har');
      await response.text();
      return response.status;
    })).toBe(200);
    const read = (): Promise<TraceEvent[]> => extension.control('inspect', { session });
    await expect.poll(async () => (await read()).map((event) => event.type + ':' + String(event.data.kind ?? '')), { timeout: 8_000 }).toContain('net:debugger');
    await extension.control('debugger', { enabled: false });
    expect(await page.evaluate(async () => (await fetch('/api/suggestions?q=passive')).status)).toBe(200);
    await expect.poll(async () => (await read()).some((event) => event.type === 'net' && event.data.kind === 'fetch'), { timeout: 12_000 }).toBe(true);
    await extension.control('stop');
    const entries = await read();
    expect(entries).toContainEqual(expect.objectContaining({ type: 'net', data: expect.objectContaining({
      kind: 'debugger', status: 200, response_body_status: 'captured', request_url_exact: true,
    }) }));
    const api: unknown = JSON.parse(derive(entries).files['api.json']!);
    expect(api).toMatchObject({ har: { log: { version: '1.2', creator: { name: 'Tracepack', version: '0.1.1' }, entries: [expect.objectContaining({
      request: expect.objectContaining({ method: 'GET', headers: [], cookies: [] }),
      response: expect.objectContaining({ status: 200, headers: [], cookies: [] }),
    })] } } });
    expect(JSON.parse(derive(entries, 3).files['api.json']!)).toMatchObject({ har: { log: { creator: { version: '0.1.0' } } } });
  } finally { await extension.context.close(); await site.close(); }
});
