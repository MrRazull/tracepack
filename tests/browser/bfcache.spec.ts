import { createServer } from 'node:http';
import { expect, test } from '@playwright/test';
import type { BrowserContext, TestInfo } from '@playwright/test';
import type { CaptureDocument } from '../../src/extension/sources.js';
import type { TraceEvent } from '../../src/schema/events.js';
import { loadTracepack } from '../fixtures/browser/extension.js';

async function prepare(info: TestInfo) {
  const server = createServer((request, response) => {
    const name = request.url === '/second' ? 'Вторая' : 'Первая';
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    response.end(`<!doctype html><meta charset="utf-8"><title>${name}</title><button>${name}</button>
      <script>
        addEventListener('pagehide', event => sessionStorage.setItem('parked:' + location.pathname, String(event.persisted)));
        addEventListener('pageshow', event => document.documentElement.dataset.restored = String(event.persisted));
      </script>`);
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  function closeServer(): void {
    server.close();
    server.closeAllConnections();
  }
  const address = server.address();
  if (!address || typeof address === 'string') {
    closeServer();
    throw new Error('Фикстура BFCache недоступна.');
  }
  let context: BrowserContext | undefined;
  try {
    const extension = await loadTracepack(info, '', { backForwardCache: true });
    context = extension.context;
    const baseURL = 'http://127.0.0.1:' + address.port;
    const first = baseURL + '/first';
    const second = baseURL + '/second';
    const page = await extension.context.newPage();
    await page.goto(first);
    const tabId = await extension.tabId(first);
    const documentId = await extension.page.evaluate(async (id) =>
      (await chrome.webNavigation.getFrame({ tabId: id, frameId: 0 }))?.documentId, tabId);
    if (!documentId) throw new Error('Исходный документ фикстуры недоступен.');
    const { session } = await extension.control<{ session: string }>('start', { tabId });
    const read = () => extension.control<TraceEvent[]>('inspect', { session });
    const registered = () => extension.page.evaluate(async (id) => {
      const key = 'tracepack.capture.sources';
      const entry = (await chrome.storage.session.get(key))[key] as { documents: CaptureDocument[] } | undefined;
      return entry?.documents.find(({ documentId }) => documentId === id);
    }, documentId);
    const cacheFirst = async (): Promise<void> => {
      await page.goto(second);
      expect(await page.evaluate(() => sessionStorage.getItem('parked:/first'))).toBe('true');
    };
    return { extension, page, tabId, read, registered, cacheFirst,
      close: async () => { try { await extension.context.close(); } finally { closeServer(); } } };
  } catch (error) {
    try { await context?.close(); } finally { closeServer(); }
    throw error;
  }
}

function assertComplete(records: TraceEvent[]): void {
  expect(records.filter(({ dropped }) => dropped?.kind.startsWith('delivery.'))).toHaveLength(0);
  expect(records.find(({ type }) => type === 'session.stop')?.data.incomplete).toBe(false);
}

test('завершает полную запись после перехода со страницы в BFCache', async ({}, info) => {
  const fixture = await prepare(info);
  try {
    await fixture.page.getByRole('button', { name: 'Первая' }).click();
    await expect.poll(async () => (await fixture.read()).filter(({ type }) => type === 'click').length).toBe(1);
    await fixture.cacheFirst();
    await fixture.page.getByRole('button', { name: 'Вторая' }).click();
    await expect.poll(async () => (await fixture.read()).filter(({ type }) => type === 'click').length).toBe(2);
    await fixture.extension.control('stop');
    assertComplete(await fixture.read());
  } finally { await fixture.close(); }
});

test('сбрасывает подтверждение после возврата из BFCache и захватывает новое действие', async ({}, info) => {
  const fixture = await prepare(info);
  try {
    await fixture.page.getByRole('button', { name: 'Первая' }).click();
    await expect.poll(async () => (await fixture.read()).filter(({ type }) => type === 'click').length).toBe(1);
    await fixture.cacheFirst();
    await expect.poll(async () => Boolean((await fixture.registered())?.departure)).toBe(true);
    const previous = await fixture.registered();
    await fixture.page.goBack({ waitUntil: 'commit' });
    await expect(fixture.page.locator('html')).toHaveAttribute('data-restored', 'true');
    await expect.poll(async () => {
      const source = await fixture.registered();
      return source?.period === previous?.period && Boolean(source?.token && source.token !== previous?.token && !source.departure);
    }).toBe(true);
    await fixture.page.getByRole('button', { name: 'Первая' }).click();
    await fixture.extension.control('stop');
    const records = await fixture.read();
    expect(records.filter(({ type }) => type === 'click')).toHaveLength(2);
    assertComplete(records);
  } finally { await fixture.close(); }
});

test('отмечает неподтверждённое событие страницы в BFCache', async ({}, info) => {
  const fixture = await prepare(info);
  try {
    await fixture.extension.page.evaluate((tabId) => chrome.scripting.executeScript({
      target: { tabId }, world: 'ISOLATED',
      func: () => {
        const send = chrome.runtime.sendMessage.bind(chrome.runtime);
        chrome.runtime.sendMessage = ((message: { op?: string }) =>
          message.op === 'batch' ? Promise.resolve({ ok: false }) : send(message)) as typeof chrome.runtime.sendMessage;
      },
    }), fixture.tabId);
    await fixture.page.getByRole('button', { name: 'Первая' }).click();
    await fixture.cacheFirst();
    await fixture.extension.control('stop');
    const records = await fixture.read();
    expect(records.filter(({ type }) => type === 'click')).toHaveLength(0);
    expect(records.filter(({ dropped }) => dropped?.kind === 'delivery.document.unconfirmed')).toMatchObject([
      { data: { tab: fixture.tabId, frame_id: 0, count: 1 } },
    ]);
    expect((await fixture.registered())?.departure?.pending).toBeGreaterThan(0);
    expect(records.find(({ type }) => type === 'session.stop')?.data.incomplete).toBe(true);
  } finally { await fixture.close(); }
});
