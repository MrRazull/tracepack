import { expect, test } from '@playwright/test';
import type { Page, Worker } from '@playwright/test';
import { loadTracepack } from '../fixtures/browser/extension.js';
import { startFixtureServer } from '../fixtures/browser/server.js';
import { readZip } from '../fixtures/zip.js';
import type { TraceEvent } from '../../src/schema/events.js';

async function checkLayout(popup: Page) {
  for (const width of [320, 378]) {
    await popup.setViewportSize({ width, height: 585 });
    for (const scale of [1, 2]) {
      const layout = await popup.evaluate((factor) => {
        const root = document.documentElement;
        root.style.removeProperty('font-size');
        const size = parseFloat(getComputedStyle(root).fontSize);
        root.style.fontSize = size * factor + 'px';
        const outside = [...document.querySelectorAll('input, button, select, summary, #current-goal')]
          .filter((element) => {
            const rect = element.getBoundingClientRect();
            return rect.width && (rect.left < 0 || rect.right > root.clientWidth);
          }).map((element) => element.id || element.textContent);
        return { width: window.innerWidth, overflow: root.scrollWidth - root.clientWidth, outside };
      }, scale);
      expect(layout, 'Ширина ' + width + ' px, текст ' + scale * 100 + '%')
        .toEqual({ width, overflow: 0, outside: [] });
    }
  }
  await popup.evaluate(() => document.documentElement.style.removeProperty('font-size'));
}

async function captureArchive(worker: Worker, popup: Page) {
  // Запись и сборка настоящие. На границе Chrome сохраняем ZIP в памяти тестового воркера.
  const downloads = await worker.evaluateHandle(() => {
    const items: { id: number; url: string; filename: string; state: string }[] = [];
    Object.defineProperty(chrome.downloads, 'download', { value: async (options: chrome.downloads.DownloadOptions) => {
      const id = items.length + 1;
      items.push({ id, url: options.url, filename: options.filename ?? '', state: 'complete' });
      return id;
    } });
    Object.defineProperty(chrome.downloads, 'search', { value: async ({ id }: chrome.downloads.DownloadQuery) =>
      items.filter((item) => item.id === id) });
    return items;
  });
  // Enter активирует кнопку, в которую интерфейс перевёл фокус после остановки.
  await popup.keyboard.press('Enter');
  await expect.poll(() => downloads.evaluate((items) => items.length), { timeout: 12_000 }).toBe(1);
  const [item] = await downloads.jsonValue();
  expect(item!.filename).toMatch(/\.zip$/);
  const prefix = 'data:application/zip;base64,';
  expect(item!.url.startsWith(prefix)).toBe(true);
  return readZip(Buffer.from(item!.url.slice(prefix.length), 'base64'));
}

test('popup сохраняет фокус и скачивает только последнюю попытку после повтора записи', async ({}, info) => {
  test.setTimeout(75_000);
  const site = await startFixtureServer();
  const extension = await loadTracepack(info);
  try {
    const target = await extension.context.newPage();
    await target.goto(site.baseURL + '/clipboard-target.html');
    const popup = extension.page;
    await popup.goto(new URL('popup.html', popup.url()).href);
    await popup.bringToFront();
    await expect(popup.locator('#start-form')).toBeVisible();
    await expect(popup.locator('#scope')).toContainText('во всех окнах');
    const goal = 'ДлиннаяЦельБезПробелов'.repeat(8);
    await popup.locator('#goal').fill(goal);
    await popup.getByRole('button', { name: 'Начать запись' }).click();
    type Status = { state: null | { session: string; process: string; take: number; mode: string } };
    const status = (): Promise<Status> => extension.control('status', { lightweight: true });
    const addMark = async (session: string, text: string) => {
      const field = popup.locator('#mark');
      await field.fill(text);
      await popup.keyboard.press('Tab');
      await expect(popup.locator('#mark-form button')).toBeFocused();
      await popup.keyboard.press('Enter');
      await expect(field).toHaveValue('');
      await expect(field).toBeFocused();
      const events = await extension.control<TraceEvent[]>('inspect', { session });
      expect(events.filter((event) => event.type === 'annotate').map((event) => event.data.text)).toEqual([text]);
    };
    await expect.poll(async () => (await status()).state?.mode ?? await popup.locator('#message').textContent(),
      { timeout: 15_000 }).toBe('recording');
    const first = (await status()).state!;
    await expect(popup.locator('#recording')).toBeVisible();
    await expect(popup.locator('#current-goal')).toHaveText(goal);
    await checkLayout(popup);
    await popup.locator('#pause').click();
    await expect.poll(async () => (await status()).state?.mode, { timeout: 10_000 }).toBe('paused');
    await expect(popup.locator('#pause')).toBeEnabled();
    await popup.locator('#pause').click();
    await expect.poll(async () => (await status()).state?.mode).toBe('recording');
    const firstMark = 'Метка первой попытки';
    const secondMark = 'Метка повторной записи';
    await addMark(first.session, firstMark);
    await popup.locator('#stop').click();
    await expect.poll(async () => (await status()).state, { timeout: 12_000 }).toBeNull();
    await expect(popup.locator('#exports')).toBeVisible();
    const gap = await popup.locator('#history-panel').evaluate((panel) =>
      panel.querySelector('#session')!.getBoundingClientRect().top - panel.querySelector('summary')!.getBoundingClientRect().bottom);
    expect(gap).toBeGreaterThanOrEqual(8);
    await expect(popup.locator('#session')).toHaveValue(first.session);
    await expect(popup.locator('#revision')).toHaveValue(/^\d+$/);
    const firstRevision = await popup.locator('#revision').inputValue();
    await popup.locator('#retry').click();
    await expect.poll(async () => (await status()).state, { timeout: 10_000 })
      .toMatchObject({ process: first.process, take: 2, mode: 'recording' });
    const second = (await status()).state!;
    expect(second.session).not.toBe(first.session);
    await addMark(second.session, secondMark);
    await popup.locator('#stop').press('Enter');
    await expect.poll(async () => (await status()).state, { timeout: 12_000 }).toBeNull();
    await expect(popup.locator('#session')).toHaveValue(second.session);
    await expect(popup.locator('#compare')).toHaveValue('');
    await expect(popup.locator('#export')).toBeFocused();
    const worker = extension.context.serviceWorkers().find((item) => item.url().startsWith('chrome-extension:'))!;
    const archive = await captureArchive(worker, popup);
    const manifest = JSON.parse(archive.get('manifest.json')!.toString());
    expect(manifest.lineage.takes).toEqual([{ session: second.session, take: 2 }]);
    expect(manifest.revisions).toMatchObject([{ session: second.session }]);
    const { evidence } = JSON.parse(archive.get('steps.json')!.toString()) as { evidence: TraceEvent[] };
    expect(evidence.filter((event) => event.type === 'annotate').map((event) => event.data.text)).toEqual([secondMark]);
    expect([...archive.values()].some((file) => file.includes(firstMark))).toBe(false);
    expect(archive.has('disclosure.json')).toBe(false);

    await popup.locator('#compare').selectOption(first.session);
    await expect(popup.locator('#compare-revision')).toHaveValue(firstRevision);
    await popup.locator('#private summary').click();
    await expect(popup.locator('#private')).toHaveJSProperty('open', true);
    await checkLayout(popup);
  } finally { await extension.context.close(); await site.close(); }
});

test('popup объясняет недоступность записи и отключение HAR при паузе', async ({}, info) => {
  test.setTimeout(60_000);
  const site = await startFixtureServer();
  const extension = await loadTracepack(info);
  const popup = extension.page;
  try {
    await popup.goto(new URL('popup.html', popup.url()).href);
    await expect(popup.locator('#no-tabs')).toContainText('Откройте веб-страницу');
    await expect(popup.locator('#start')).toBeDisabled();
    const url = site.baseURL + '/clipboard-target.html';
    const page = await extension.context.newPage();
    await page.goto(url);
    const tabId = await extension.tabId(url);
    await popup.bringToFront();
    await expect(popup.locator('#start')).toBeEnabled();
    await popup.locator('#start').click();
    await expect(popup.locator('#coverage')).toContainText('· 1');
    await extension.control('debugger', { enabled: true, tabId });
    await expect(popup.locator('#har')).toHaveAttribute('aria-pressed', 'true');
    await popup.locator('#pause').click();
    await expect(popup.locator('#capture-note')).toContainText('Вы приостановили');
    await expect(popup.locator('#har')).toBeDisabled();
    await popup.locator('#pause').click();
    await expect(popup.locator('#har')).toHaveAttribute('aria-pressed', 'false');
    await expect(popup.locator('#har')).toBeEnabled();
    await expect(popup.locator('#har-note')).toContainText('Пауза отключила HAR');
    await popup.locator('#stop').click();
    await expect(popup.locator('#export')).toBeEnabled();
  } finally { await extension.context.close(); await site.close(); }
});

test('popup восстанавливает связь после зависшего запроса статуса', async ({}, info) => {
  test.setTimeout(45_000);
  const extension = await loadTracepack(info);
  const popup = extension.page;
  try {
    await popup.addInitScript(() => {
      const send = chrome.runtime.sendMessage.bind(chrome.runtime);
      let blocked = true;
      // Связь уже восстановлена к моменту нажатия. При всплытии запрос кнопки
      // отправился бы раньше снятия искусственной блокировки.
      document.addEventListener('click', () => { blocked = false; }, { capture: true, once: true });
      Object.defineProperty(chrome.runtime, 'sendMessage', { value: (message: { op: string }) =>
        blocked && message.op === 'status' ? new Promise(() => {}) : send(message) });
    });
    await popup.goto(new URL('popup.html', popup.url()).href);
    await expect(popup.locator('#status')).toHaveText('Нет связи', { timeout: 15_000 });
    await expect(popup.locator('#start')).toBeDisabled();
    await popup.locator('#reconnect').click();
    await expect(popup.locator('#status')).toHaveText('Готово', { timeout: 5000 });
    await expect(popup.locator('#connection')).toBeHidden();
  } finally { await extension.context.close(); }
});

test('при зависании истории окно позволяет повторить чтение без повторной записи', async ({}, info) => {
  test.setTimeout(45_000);
  const extension = await loadTracepack(info);
  const popup = extension.page;
  try {
    await popup.addInitScript(() => {
      const send = chrome.runtime.sendMessage.bind(chrome.runtime);
      let blocked = true;
      document.addEventListener('click', () => { blocked = false; }, { capture: true, once: true });
      Object.defineProperty(chrome.runtime, 'sendMessage', { value: (message: { op: string }) =>
        blocked && message.op === 'history' ? new Promise(() => {}) : send(message) });
    });
    await popup.goto(new URL('popup.html', popup.url()).href);
    await expect(popup.locator('#connection-note')).toContainText('прочитать историю', { timeout: 20_000 });
    await expect(popup.locator('#status')).toHaveText('Готово');
    await popup.locator('#reconnect').click();
    await expect(popup.locator('#connection')).toBeHidden();
    await expect(popup.locator('#goal')).toBeEnabled();
    expect(await extension.control('status')).toMatchObject({ state: null, sessions: [] });
  } finally { await extension.context.close(); }
});
