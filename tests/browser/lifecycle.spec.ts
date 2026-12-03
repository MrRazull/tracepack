import { expect, test } from '@playwright/test';
import type { TestInfo } from '@playwright/test';
import { derive } from '../../src/derive/bundle.js';
import type { TraceEvent } from '../../src/schema/events.js';
import { loadTracepack } from '../fixtures/browser/extension.js';
import type { ExtensionFixture } from '../fixtures/browser/extension.js';
import { startFixtureServer } from '../fixtures/browser/server.js';

async function evidence(info: TestInfo, name: string, data: unknown): Promise<void> {
  const json = JSON.stringify(data, null, 2);
  await info.attach(name, { body: Buffer.from(json), contentType: 'application/json' });
  if (process.env.TRACEPACK_AUDIT) console.log(json);
}

async function stopWorker(extension: ExtensionFixture): Promise<string> {
  const cdp = await extension.context.newCDPSession(extension.page);
  const url = new URL('worker.js', extension.page.url()).href;
  try {
    const versions = new Map<string, string>();
    const stopped = new Set<string>();
    cdp.on('ServiceWorker.workerVersionUpdated', ({ versions: updates }) => {
      for (const version of updates) if (version.scriptURL === url) {
        versions.set(version.versionId, version.runningStatus);
        if (version.runningStatus === 'stopped') stopped.add(version.versionId);
      }
    });
    await cdp.send('ServiceWorker.enable');
    await expect.poll(() => [...versions.values()].includes('running')).toBe(true);
    const [versionId] = [...versions].find(([, running]) => running === 'running')!;
    stopped.delete(versionId);
    await cdp.send('ServiceWorker.stopWorker', { versionId });
    await expect.poll(() => stopped.has(versionId)).toBe(true);
    return versionId;
  } finally { await cdp.detach().catch(() => undefined); }
}

test('связывает действия до и после SPA-перехода с их навигациями', async ({}, info) => {
  const site = await startFixtureServer();
  const extension = await loadTracepack(info);
  try {
    const url = site.baseURL + '/clipboard-target.html';
    const page = await extension.context.newPage();
    await page.goto(url);
    const { session } = await extension.control<{ session: string }>('start', { tabId: await extension.tabId(url) });
    await page.evaluate(() => {
      const button = document.createElement('button');
      button.textContent = 'Audit action';
      document.body.append(button);
      button.click();
      history.pushState(null, '', '/audit-next');
      button.click();
    });
    await expect.poll(async () => (await extension.control<TraceEvent[]>('inspect', { session })).filter((event) =>
      event.type === 'navigate' || event.type === 'click').length).toBe(3);
    await extension.control('stop');
    const events = await extension.control<TraceEvent[]>('inspect', { session });
    const [started] = events.filter((event) => event.type === 'session.start');
    const [navigation] = events.filter((event) => event.type === 'navigate');
    const clicks = events.filter((event) => event.type === 'click');
    const steps = JSON.parse(derive(events).files['steps.json']!).steps as { id: string; operation: string }[];
    await evidence(info, 'spa-navigation.json', [started, navigation, ...clicks].map((event) => ({
      type: event?.type, ts: event?.ts, nav: event?.nav, url: event?.data.location ?? event?.data.url, from: event?.data.from,
    })));
    expect(navigation?.data).toMatchObject({ from: url, url: site.baseURL + '/audit-next' });
    expect(started?.nav).not.toBe(navigation?.nav);
    expect(clicks.map((event) => [event.data.location, event.nav])).toEqual([
      [url, started?.nav], [site.baseURL + '/audit-next', navigation?.nav],
    ]);
    expect(steps.filter((step) => ['click', 'navigate'].includes(step.operation)).map((step) => step.id)).toEqual([
      clicks[0]?.id, navigation?.id, clicks[1]?.id,
    ]);
  } finally { await extension.context.close(); await site.close(); }
});

test('захватывает действия в двух окнах и связанную активацию', async ({}, info) => {
  const site = await startFixtureServer();
  const extension = await loadTracepack(info);
  try {
    const firstUrl = site.baseURL + '/clipboard-source.html';
    const secondUrl = site.baseURL + '/clipboard-target.html';
    const firstPage = await extension.context.newPage();
    await firstPage.goto(firstUrl);
    await firstPage.bringToFront();
    const firstTab = await extension.tabId(firstUrl);
    const firstWindow = await extension.page.evaluate(async (id) => (await chrome.tabs.get(id)).windowId, firstTab);
    const { session } = await extension.control<{ session: string }>('start', { tabId: firstTab });
    const read = () => extension.control<TraceEvent[]>('inspect', { session });
    await firstPage.locator('h1').click();
    await expect.poll(async () => (await read()).filter((event) => event.type === 'click').length).toBe(1);
    const opening = extension.context.waitForEvent('page');
    const secondWindow = await extension.page.evaluate(async (url) => (await chrome.windows.create({ url, focused: true }))?.id, secondUrl);
    expect(secondWindow).toBeDefined();
    const secondPage = await opening;
    await secondPage.waitForURL(secondUrl);
    const secondTab = await extension.tabId(secondUrl);
    await expect.poll(async () => (await read()).some((event) => event.type === 'tab.link' && event.data.relation === 'window-focus')).toBe(true);
    await secondPage.locator('h1').click();
    await expect.poll(async () => (await read()).filter((event) => event.type === 'click').length).toBe(2);
    await firstPage.locator('h1').click();
    await extension.control('stop');
    const events = await read();
    const clicks = events.filter((event) => event.type === 'click');
    const link = events.find((event) => event.type === 'tab.link' && event.data.relation === 'window-focus');
    await evidence(info, 'window-focus.json', { clicks: clicks.map(({ window, tab }) => ({ window, tab })), link });
    expect(clicks.map(({ window }) => window)).toEqual([firstWindow, secondWindow, firstWindow]);
    expect(link?.data).toMatchObject({ source_tab: firstTab, target_tab: secondTab });
    expect(events.find((event) => event.id === link?.data.target_event)).toMatchObject({ type: 'tab.activate', window: secondWindow });
  } finally { await extension.context.close(); await site.close(); }
});

test('продолжает сессию после принудительной остановки service worker', async ({}, info) => {
  const site = await startFixtureServer();
  const extension = await loadTracepack(info);
  try {
    const url = site.baseURL + '/clipboard-target.html';
    const page = await extension.context.newPage();
    await page.goto(url);
    const { session } = await extension.control<{ session: string }>('start', { tabId: await extension.tabId(url) });
    const input = page.locator('input');
    await input.fill('before restart');
    const read = () => extension.control<TraceEvent[]>('inspect', { session });
    await expect.poll(async () => (await read()).filter((event) => event.type === 'input').length).toBe(1);

    const versionId = await stopWorker(extension);

    await input.fill('after restart');
    await expect.poll(async () => (await read()).filter((event) => event.type === 'input').length).toBe(2);
    await extension.control('stop');
    const events = await read();
    await evidence(info, 'worker-restart.json', { stoppedVersionId: versionId,
      events: events.map(({ id, seq, type }) => ({ id, seq, type })) });
    expect(events.filter((event) => event.type === 'session.start')).toHaveLength(1);
    expect(events.filter((event) => event.type === 'session.stop')).toHaveLength(1);
    expect(new Set(events.map((event) => event.id)).size).toBe(events.length);
    expect(events.map((event) => event.seq)).toEqual(events.map((_, index) => index + 1));
  } finally { await extension.context.close(); await site.close(); }
});

for (const operation of ['stop', 'pause'] as const) test('восстанавливает ' + operation + ' после остановки воркера во время flush', async ({}, info) => {
  const site = await startFixtureServer();
  const extension = await loadTracepack(info);
  try {
    const url = site.baseURL + '/clipboard-target.html';
    const page = await extension.context.newPage();
    await page.goto(url);
    const { session } = await extension.control<{ session: string }>('start', { tabId: await extension.tabId(url) });
    const read = () => extension.control<TraceEvent[]>('inspect', { session });
    await page.locator('input').fill('before interrupted flush');
    await expect.poll(async () => (await read()).some((event) => event.type === 'input')).toBe(true);

    const workerUrl = new URL('worker.js', extension.page.url()).href;
    const worker = extension.context.serviceWorkers().find((item) => item.url() === workerUrl);
    expect(worker).toBeDefined();
    await worker!.evaluate(() => {
      const globals = globalThis as typeof globalThis & { tracepackFlushBlocked?: boolean };
      const original = chrome.tabs.sendMessage;
      chrome.tabs.sendMessage = ((...args: unknown[]) => {
        if ((args[1] as { op?: string } | undefined)?.op === 'flush') {
          globals.tracepackFlushBlocked = true;
          return new Promise(() => {});
        }
        return Reflect.apply(original, chrome.tabs, args);
      }) as typeof original;
    });
    const request = extension.control(operation).catch(() => undefined);
    await expect.poll(() => worker!.evaluate(() =>
      (globalThis as typeof globalThis & { tracepackFlushBlocked?: boolean }).tracepackFlushBlocked)).toBe(true);
    const versionId = await stopWorker(extension);
    await request;

    // Чтение журнала будит воркер без команды status, которая сама запускает восстановление.
    let events: TraceEvent[] = [];
    try {
      events = await read();
      if (operation === 'pause') {
        await expect.poll(async () => {
          const { state } = await extension.control<{ state: { mode: string; pausePending: boolean } }>('status');
          return state;
        }, { timeout: 12_000 }).toMatchObject({ mode: 'paused', pausePending: false });
        await page.locator('input').fill('while paused');
        await extension.control('resume');
        await page.locator('input').fill('after resumed capture');
        await expect.poll(async () => (await read()).filter(({ type }) => type === 'input').length).toBe(2);
        await extension.control('stop');
      }
      await expect.poll(async () => {
        events = await read();
        return events.filter((event) => event.type === 'session.stop').length;
      }, { timeout: 12_000 }).toBe(1);
    } finally {
      await evidence(info, 'interrupted-' + operation + '.json', { stoppedVersionId: versionId,
        events: events.map(({ seq, type, data }) => ({ seq, type, reason: data.reason })) });
    }
    expect(events.some((event) => event.type === 'input')).toBe(true);
  } finally { await extension.context.close(); await site.close(); }
});

test('завершает запись в popup, если фоновая вкладка не отвечает', async ({}, info) => {
  test.setTimeout(55_000);
  const site = await startFixtureServer();
  const extension = await loadTracepack(info);
  try {
    const url = site.baseURL + '/clipboard-target.html';
    const backgroundUrl = site.baseURL + '/clipboard-source.html';
    const recordingPage = await extension.context.newPage();
    const background = await extension.context.newPage();
    await Promise.all([recordingPage.goto(url), background.goto(backgroundUrl)]);
    const backgroundTab = await extension.tabId(backgroundUrl);
    const { session } = await extension.control<{ session: string }>('start', { tabId: await extension.tabId(url) });
    const read = () => extension.control<TraceEvent[]>('inspect', { session });
    await recordingPage.locator('input').fill('recorded before save');
    await expect.poll(async () => (await read()).some((event) => event.type === 'input')).toBe(true);

    const workerUrl = new URL('worker.js', extension.page.url()).href;
    const worker = extension.context.serviceWorkers().find((item) => item.url() === workerUrl);
    expect(worker).toBeDefined();
    await worker!.evaluate((tabId) => {
      const original = chrome.tabs.sendMessage;
      const blocked: string[] = [];
      (globalThis as typeof globalThis & { tracepackBlocked?: string[] }).tracepackBlocked = blocked;
      chrome.tabs.sendMessage = ((...args: unknown[]) => {
        const op = (args[1] as { op?: string } | undefined)?.op;
        if (args[0] === tabId && (op === 'refresh' || op === 'flush')) {
          blocked.push(op);
          return new Promise(() => {});
        }
        return Reflect.apply(original, chrome.tabs, args);
      }) as typeof original;
    }, backgroundTab);

    const popup = extension.page;
    await popup.goto(new URL('popup.html', popup.url()).href);
    await popup.bringToFront();
    await popup.locator('#stop').click();
    const started = Date.now();
    await expect.poll(() => worker!.evaluate(() =>
      (globalThis as typeof globalThis & { tracepackBlocked?: string[] }).tracepackBlocked?.length)).toBeGreaterThan(0);
    await popup.reload();
    await expect(popup.locator('#status')).toHaveText('Сохраняю запись…');
    let events: TraceEvent[] = [];
    try {
      await expect.poll(async () => (await read()).some(({ type }) => type === 'session.stop'), { timeout: 14_000 }).toBe(true);
      await expect(popup.locator('#status')).toHaveText('Готово', { timeout: 10_000 });
    } finally {
      events = await read();
      await evidence(info, 'unresponsive-tab.json', {
        elapsedMs: Date.now() - started,
        popupStatus: await popup.locator('#status').textContent(),
        blockedOperations: await worker!.evaluate(() => (globalThis as typeof globalThis & { tracepackBlocked?: string[] }).tracepackBlocked),
        events: events.map(({ seq, type, dropped }) => ({ seq, type, dropped })),
      });
    }
    expect(events.filter((event) => event.type === 'session.stop')).toHaveLength(1);
    expect(events.some((event) => event.type === 'input')).toBe(true);
    expect(events.filter((event) => event.dropped?.kind === 'delivery.flush.unconfirmed'))
      .toMatchObject([{ dropped: { count: 1, kind: 'delivery.flush.unconfirmed' } }]);
    await expect(popup.locator('#export')).toBeEnabled();
  } finally { await extension.context.close(); await site.close(); }
});

test('завершает запись при зависшем отключении HAR', async ({}, info) => {
  const site = await startFixtureServer();
  const extension = await loadTracepack(info);
  try {
    const url = site.baseURL + '/clipboard-target.html';
    const page = await extension.context.newPage();
    await page.goto(url);
    const tabId = await extension.tabId(url);
    const { session } = await extension.control<{ session: string }>('start', { tabId });
    await extension.control('debugger', { enabled: true, tabId });
    const workerUrl = new URL('worker.js', extension.page.url()).href;
    const worker = extension.context.serviceWorkers().find((item) => item.url() === workerUrl);
    expect(worker).toBeDefined();
    await worker!.evaluate(() => { chrome.debugger.detach = (() => new Promise<void>(() => {})) as typeof chrome.debugger.detach; });

    const stopped = extension.control('stop').catch(() => undefined);
    const read = () => extension.control<TraceEvent[]>('inspect', { session });
    let events: TraceEvent[] = [];
    try {
      await expect.poll(async () => {
        events = await read();
        return events.filter((event) => event.type === 'session.stop').length;
      }, { timeout: 8000 }).toBe(1);
    } finally {
      await evidence(info, 'unresponsive-debugger.json', { events: events.map(({ seq, type, dropped }) => ({ seq, type, dropped })) });
    }
    await stopped;
    expect(events.filter((event) => event.dropped?.kind === 'net.debugger.detach.unconfirmed'))
      .toMatchObject([{ dropped: { count: 1, kind: 'net.debugger.detach.unconfirmed' } }]);
  } finally { await extension.context.close(); await site.close(); }
});

test('ставит запись на паузу через 90 секунд без действий', async ({}, info) => {
  test.setTimeout(120_000);
  const site = await startFixtureServer();
  const extension = await loadTracepack(info);
  try {
    const url = site.baseURL + '/clipboard-target.html';
    const page = await extension.context.newPage();
    await page.goto(url);
    const { session } = await extension.control<{ session: string }>('start', { tabId: await extension.tabId(url) });
    const input = page.locator('input');
    await input.fill('before idle');
    const read = () => extension.control<TraceEvent[]>('inspect', { session });
    await expect.poll(async () => (await read()).filter((event) => event.type === 'input').length).toBe(1);
    await expect.poll(async () => (await read()).some((event) => event.type === 'session.pause'), {
      timeout: 103_000, intervals: [1000, 2000],
    }).toBe(true);
    await input.fill('while paused');
    await extension.control('resume');
    await input.fill('after resume');
    await extension.control('stop');
    const events = await read();
    const entries = events.filter((event) => event.type === 'input');
    const paused = events.find((event) => event.type === 'session.pause');
    const idleMs = paused && entries[0] ? paused.ts - entries[0].ts : null;
    await evidence(info, 'idle-timing.json', { idleMs, events: events.map(({ ts, seq, type }) => ({ ts, seq, type })) });
    expect(paused?.data).toMatchObject({ reason: 'idle' });
    expect(idleMs).toBeGreaterThanOrEqual(90_000);
    expect(entries).toHaveLength(2);
  } finally { await extension.context.close(); await site.close(); }
});
