import { expect, test } from '@playwright/test';
import { loadTracepack } from '../fixtures/browser/extension.js';
import { startFixtureServer } from '../fixtures/browser/server.js';
import type { TraceEvent } from '../../src/schema/events.js';

const captureChannel = 'tracepack.capture';

test('оставляет сетевые функции страницы без обёрток вне записи и при запрете CSP', async ({}, info) => {
  const site = await startFixtureServer();
  const extension = await loadTracepack(info);
  try {
    const restrictedUrl = site.baseURL + '/restricted.html';
    const restricted = await extension.context.newPage();
    await restricted.route(restrictedUrl, (route) => route.fulfill({
      contentType: 'text/html', headers: { 'content-security-policy': "connect-src 'none'" }, body: '<p>Фикстура CSP</p>',
    }));
    await restricted.goto(restrictedUrl);
    const tabId = await extension.tabId(restrictedUrl);
    await extension.page.evaluate(({ tab, channel }) => chrome.tabs.sendMessage(tab, { channel, op: 'refresh' }),
      { tab: tabId, channel: captureChannel });

    const blocked = await restricted.evaluate(async () => {
      const nativeFetch = Function.prototype.toString.call(fetch);
      const nativeSend = Function.prototype.toString.call(XMLHttpRequest.prototype.send);
      const violation = new Promise<string>((resolve) => window.addEventListener('securitypolicyviolation', (event) => {
        resolve(event.effectiveDirective);
      }, { once: true }));
      const failed = await fetch('/api/suggestions?q=csp').then(() => false, () => true);
      return { nativeFetch, nativeSend, failed, directive: await violation };
    });
    const evidence = JSON.stringify(blocked, null, 2);
    await info.attach('csp-network.json', { body: Buffer.from(evidence), contentType: 'application/json' });
    if (process.env.TRACEPACK_AUDIT) console.log(evidence);
    expect(blocked).toEqual({ nativeFetch: 'function fetch() { [native code] }', nativeSend: 'function send() { [native code] }',
      failed: true, directive: 'connect-src' });

    const allowedUrl = site.baseURL + '/clipboard-target.html';
    const allowed = await extension.context.newPage();
    await allowed.goto(allowedUrl);
    const { session } = await extension.control<{ session: string }>('start', { tabId });
    expect(await restricted.evaluate(() => Function.prototype.toString.call(fetch))).toBe(blocked.nativeFetch);
    expect(await allowed.evaluate(async () => (await fetch('/api/suggestions?q=scope')).status)).toBe(200);
    const read = () => extension.control<TraceEvent[]>('inspect', { session });
    await expect.poll(async () => (await read()).some((event) => event.type === 'net' && String(event.data.url).endsWith('q=scope'))).toBe(true);
    expect((await read()).filter((event) => event.dropped?.kind === 'net.csp.connect_none')).toHaveLength(1);
    await extension.control('stop');
    expect(await allowed.evaluate(() => Function.prototype.toString.call(fetch))).toBe(blocked.nativeFetch);
  } finally { await extension.context.close(); await site.close(); }
});
