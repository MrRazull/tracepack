import { expect, test } from '@playwright/test';
import { loadTracepack } from '../fixtures/browser/extension.js';
import { startFixtureServer } from '../fixtures/browser/server.js';
import { isValueRef } from '../../src/schema/events.js';
import type { TraceEvent } from '../../src/schema/events.js';

test('захват различает клавишную команду и символы в поле ввода', async ({}, info) => {
  const site = await startFixtureServer();
  const extension = await loadTracepack(info);
  try {
    const url = site.baseURL + '/fixture-shortcut.html';
    const page = await extension.context.newPage();
    await page.route(url, (route) => route.fulfill({ contentType: 'text/html; charset=utf-8', body: `<!doctype html>
      <button onclick="this.textContent='Готово'">Команда</button>
      <textarea aria-label="Заметка"></textarea><div role="textbox" tabindex="0" aria-label="Свободный ввод"></div>` }));
    await page.goto(url);
    const { session } = await extension.control<{ session: string }>('start', { tabId: await extension.tabId(url) });
    await page.getByRole('button').press('n');
    await page.getByRole('textbox', { name: 'Заметка' }).pressSequentially('n');
    await page.getByRole('textbox', { name: 'Свободный ввод' }).press('n');
    await extension.control('stop');
    const events = await extension.control<TraceEvent[]>('inspect', { session });
    expect(events.filter(({ type }) => type === 'key').map(({ data }) => data)).toMatchObject([
      { key: 'n', code: 'KeyN', target_editable: false },
      { key: '[character]', code: '', target_editable: true, printable: true },
      { key: '[character]', code: '', target_editable: true, printable: true },
    ]);
  } finally { await extension.context.close(); await site.close(); }
});

test('запись между вкладками, переход SPA, API и подтверждение изменения', async ({}, info) => {
  test.setTimeout(60_000);
  const site = await startFixtureServer();
  const extension = await loadTracepack(info);
  try {
    const source = await extension.context.newPage();
    const sourceUrl = site.baseURL + '/clipboard-source.html';
    await source.goto(sourceUrl);
    const started = await extension.control<{ session: string }>('start', { goal: 'Перенести код и оформить заявку', tabId: await extension.tabId(sourceUrl) });
    const read = (): Promise<TraceEvent[]> => extension.control('inspect', { session: started.session });

    await source.bringToFront();
    await source.getByTestId('source-code').selectText();
    await source.keyboard.press('ControlOrMeta+C');
    await expect.poll(async () => (await read()).map((event) => event.type === 'dropped' ? 'dropped:' + event.data.kind : event.type),
      { timeout: 10_000 }).toContain('clipboard.copy');
    const [target] = await Promise.all([source.waitForEvent('popup'), source.locator('#open-target').click()]);
    await target.waitForLoadState();
    await target.bringToFront();
    await target.getByTestId('target-code').focus();
    await target.keyboard.press('ControlOrMeta+V');
    await expect(target.getByTestId('target-code')).toHaveValue('DEMO-4827');
    await target.getByTestId('verify-code').click();
    await expect(target.locator('#code-status')).toHaveText('Код подтверждён');

    const formUrl = site.baseURL + '/spa-api.html';
    await target.goto(formUrl);
    const formTab = await extension.tabId(formUrl);
    await extension.page.evaluate((tab) => chrome.tabs.sendMessage(tab, { channel: 'tracepack.capture', op: 'refresh' }, { frameId: 0 }), formTab);
    await target.getByTestId('customer-id').fill('CUSTOMER-27');
    await target.getByTestId('sku').fill('SKU-42');
    await target.getByTestId('create-order').click();
    await expect(target.getByTestId('order-status')).toContainText('ORD-001');
    const post = async (): Promise<TraceEvent | undefined> => (await read()).find((event) => event.type === 'net' && event.data.method === 'POST');
    await expect.poll(async () => (await read()).map((event) => event.type === 'net' ? event.data.method + ':' + event.data.status
      : event.type === 'dropped' ? 'dropped:' + event.data.kind : event.type), { timeout: 12_000 }).toContain('POST:201');
    await extension.control('confirm', { id: (await post())!.id });
    await extension.control('stop');
    const events = await read();
    const copy = events.find((event) => event.type === 'clipboard.copy')!;
    const paste = events.find((event) => event.type === 'clipboard.paste')!;
    expect(copy).toBeDefined();
    expect(paste, JSON.stringify(events.map(({ seq, type, dropped }) => ({ seq, type, dropped })))).toBeDefined();
    const value = paste.data.value;
    expect(isValueRef(value)).toBe(true);
    expect(value).toMatchObject({ origin: { kind: 'clipboard', from: { event: copy.id, tab: copy.tab } } });
    expect(copy.tab).not.toBe(paste.tab);
    expect(events.some((event) => event.type === 'tab.link' && event.data.relation === 'clipboard-transfer')).toBe(true);
    expect(events.some((event) => event.type === 'navigate' && String(event.data.url).includes('?order=ORD-001'))).toBe(true);
    expect(await post()).toMatchObject({ data: { status: 201, req_shape: ['customerId', 'items[].sku'],
      res_shape: { id: 'string', status: 'string' }, effect: 'mutating', initiator: { event: expect.any(String) } } });
    expect(events.some((event) => event.type === 'effect.confirm')).toBe(true);
    expect(events.some((event) => event.type === 'state')).toBe(true);
    expect(events.some((event) => event.type === 'session.stop')).toBe(true);
  } finally { await extension.context.close(); await site.close(); }
});

test('реальный захват shadow DOM, iframe, IME, upload, drag и прозрачной сети', async ({}, info) => {
  test.setTimeout(60_000);
  const site = await startFixtureServer();
  const extension = await loadTracepack(info);
  try {
    const url = site.baseURL + '/nasty.html';
    const page = await extension.context.newPage();
    await page.goto(url);
    const started = await extension.control<{ session: string }>('start', { goal: 'Пройти сложную форму', tabId: await extension.tabId(url) });
    await page.getByRole('button', { name: 'Сохранить из shadow DOM' }).click();
    await page.frameLocator('#embedded').locator('#frame-button').click();
    await page.locator('#drag-item').dragTo(page.locator('#drop-zone'));
    await page.locator('#file-upload').setInputFiles({ name: 'demo.txt', mimeType: 'text/plain', buffer: Buffer.from('fixture') });
    await page.locator('#controlled').fill('promo7');
    await page.locator('#autocomplete').fill('Ал');
    await page.getByRole('button', { name: 'Алматы' }).click();
    await page.locator('#ime').focus();
    const devtools = await extension.context.newCDPSession(page);
    await devtools.send('Input.imeSetComposition', { text: '申', selectionStart: 1, selectionEnd: 1 });
    await devtools.send('Input.insertText', { text: '申請' });
    await devtools.detach();
    const behaviour = await page.evaluate(async () => {
      const controller = new AbortController();
      controller.abort();
      const abort = await fetch('/api/suggestions?q=abort', { signal: controller.signal }).catch((error: Error) => error.name);
      const response = await new Promise<string>((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        xhr.open('GET', '/api/suggestions?q=Ал');
        xhr.onload = () => resolve(xhr.responseText);
        xhr.onerror = () => reject(new Error('XHR не выполнился.'));
        xhr.send();
      });
      return { abort, posted: fetch.toString(), xhr: XMLHttpRequest.prototype.send.toString(), response };
    });
    expect(behaviour).toMatchObject({ abort: 'AbortError', posted: 'function fetch() { [native code] }', xhr: 'function send() { [native code] }' });
    expect(JSON.parse(behaviour.response)).toContain('Алматы');
    await page.evaluate(() => {
      const field = document.createElement('input');
      field.id = 'test-password';
      field.type = 'password';
      document.body.append(field);
    });
    await page.locator('#test-password').pressSequentially('fixture-never-write');
    await extension.control('stop');
    const events = await extension.control<TraceEvent[]>('inspect', { session: started.session });
    expect(events.some((event) => event.type === 'click' && JSON.stringify(event.data.element).includes('shadow-action'))).toBe(true);
    const trace = events.map((event) => [event.type, event.frame, event.type === 'dropped' ? event.data.kind : '']);
    expect(events.some((event) => event.type === 'click' && event.frame.startsWith('f0.f')), JSON.stringify(trace)).toBe(true);
    expect(events.some((event) => event.type === 'upload')).toBe(true);
    expect(events.some((event) => event.type === 'drag.drop'), JSON.stringify(trace)).toBe(true);
    expect(events.some((event) => event.type === 'composition'), JSON.stringify(trace)).toBe(true);
    expect(events.some((event) => event.type === 'net' && event.data.kind === 'xhr')).toBe(true);
    expect(events.some((event) => event.type === 'dropped' && event.data.kind === 'privacy.password')).toBe(true);
    expect(JSON.stringify(events)).not.toContain('fixture-never-write');
  } finally { await extension.context.close(); await site.close(); }
});
