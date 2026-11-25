import { expect, test } from '@playwright/test';
import type { TraceEvent } from '../../src/schema/events.js';
import { loadTracepack } from '../fixtures/browser/extension.js';
import { startFixtureServer } from '../fixtures/browser/server.js';

test('возобновляет MAIN capture после рестарта worker с активным debugger', async ({}, info) => {
  test.setTimeout(60_000);
  const site = await startFixtureServer();
  const extension = await loadTracepack(info);
  const cdp = await extension.context.newCDPSession(extension.page);
  try {
    const url = site.baseURL + '/spa-api.html';
    const page = await extension.context.newPage();
    await page.goto(url);
    const tabId = await extension.tabId(url);
    const { session } = await extension.control<{ session: string }>('start', { tabId });
    await extension.control('debugger', { enabled: true, tabId });
    const read = (): Promise<TraceEvent[]> => extension.control('inspect', { session });

    expect((await extension.control<{ state: { debuggerTab: number | null } | null }>('status'))
      .state?.debuggerTab).toBe(tabId);

    const origin = new URL(extension.page.url()).origin;
    const versions = new Map<string, string>();
    cdp.on('ServiceWorker.workerVersionUpdated', ({ versions: updates }) => {
      for (const version of updates) if (new URL(version.scriptURL).origin === origin) versions.set(version.versionId, version.runningStatus);
    });
    await cdp.send('ServiceWorker.enable');
    await expect.poll(() => [...versions.values()].includes('running')).toBe(true);
    const versionId = [...versions].find(([, running]) => running === 'running')?.[0];
    if (!versionId) throw new Error('Extension worker version is not running.');
    await cdp.send('ServiceWorker.stopWorker', { versionId });
    await expect.poll(() => versions.get(versionId) === 'stopped').toBe(true);

    await expect.poll(async () => (await read()).some((event) => event.type === 'dropped'
      && event.data.kind === 'net.debugger.worker_restart'), { timeout: 10_000 }).toBe(true);
    await expect.poll(async () => (await extension.control<{ state: { debuggerTab: number | null } | null }>('status'))
      .state?.debuggerTab ?? null, { timeout: 10_000 }).toBeNull();

    const fetchAfterRestart = async (): Promise<boolean> => {
      expect(await page.evaluate(async () => {
        const response = await fetch('/api/suggestions?q=after-worker-restart');
        await response.text();
        return response.status;
      })).toBe(200);
      return (await read()).some((event) => event.type === 'net' && event.data.kind === 'fetch'
        && String(event.data.url).includes('after-worker-restart'));
    };
    await expect.poll(fetchAfterRestart, { timeout: 12_000, intervals: [100, 250, 500] }).toBe(true);
    await extension.control('stop');
  } finally {
    await cdp.detach().catch(() => undefined);
    await extension.context.close();
    await site.close();
  }
});
