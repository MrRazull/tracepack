import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { loadTracepack } from '../fixtures/browser/extension.js';
import { startFixtureServer } from '../fixtures/browser/server.js';
import type { EventDraft } from '../../src/schema/events.js';

test('popup показывает отдельные причины неполноты для старой и поздней версии', async ({}, info) => {
  const extension = await loadTracepack(info);
  const popup = extension.page;
  try {
    await popup.evaluate(async () => {
      const { openTracepackCore, uuidv7 } = await import(chrome.runtime.getURL('core.js')) as typeof import('../../src/core/index.js');
      const core = await openTracepackCore();
      try {
        const base = { v: 1, session: uuidv7(), process: uuidv7(), take: 1, tab: 1, window: 1,
          frame: 'f0', nav: uuidv7(), surface: 'browser', ts: Date.now(), dropped: null };
        const loss = (kind: string): EventDraft => {
          const dropped = { count: 1, kind };
          return { ...base, id: uuidv7(), type: 'dropped', data: dropped, dropped };
        };
        const events: EventDraft[] = [{ ...base, id: uuidv7(), type: 'session.start', data: { goal: 'Диагностика' } },
          loss('capture.source.unavailable'), ...Array.from({ length: 18 }, () => loss('metadata.truncated')),
          { ...base, id: uuidv7(), type: 'session.stop', data: { sealed: true, incomplete: true } },
          loss('delivery.flush.unconfirmed'), { ...base, id: uuidv7(), type: 'session.recovered', data: { incomplete: true } }];
        await core.log.append(events.map((event) => ({ event })));
      } finally { core.close(); }
    });
    await popup.goto(new URL('popup.html', popup.url()).href);
    const status = popup.locator('#stop-detail');
    await expect(status).toContainText('Часть вкладок не подключилась.');
    await expect(status).toContainText('Часть вкладок не подтвердила передачу событий.');
    await popup.locator('#revision').selectOption('21');
    await expect(status).toHaveText('Часть вкладок не подключилась.');
  } finally { await extension.context.close(); }
});

async function seedHistory(page: Page, count: number) {
  return page.evaluate(async (total) => {
    const { openTracepackCore, uuidv7 } = await import(chrome.runtime.getURL('core.js')) as typeof import('../../src/core/index.js');
    const core = await openTracepackCore();
    const oldest = uuidv7();
    const process = uuidv7();
    const start = Date.now() - total * 3;
    try {
      // Обе попытки процесса находятся за первой страницей. У самой свежей записи другой процесс.
      const prepared = await core.vault.prepareValue({ id: uuidv7(), raw: 'history@example.invalid', origin: { kind: 'typed' } });
      const entries = Array.from({ length: total }, (_, index) => {
        const ts = start + index * 3;
        const common = { v: 1, session: index ? uuidv7() : oldest, process: index < 2 ? process : uuidv7(),
          take: index === 1 ? 2 : 1, tab: 1, window: 1, frame: 'f0', nav: uuidv7(), surface: 'browser', dropped: null };
        return [
          { event: { ...common, id: uuidv7(), ts, type: 'session.start', data: { goal: 'Запись ' + (index + 1) } } },
          ...(!index ? [{ event: { ...common, id: uuidv7(), ts: ts + 1, type: 'fixture.value', data: { value: prepared.value } },
            values: [prepared] }] : []),
          { event: { ...common, id: uuidv7(), ts: ts + 2, type: 'session.stop', data: { sealed: true, incomplete: false } } },
        ];
      });
      for (let i = 0; i < total; i += 100) await core.log.append(entries.slice(i, i + 100).flat());
      return { oldest, process, second: entries[1]![0]!.event.session, latest: entries.at(-1)![0]!.event.session,
        ref: prepared.value.raw_ref! };
    } finally { core.close(); }
  }, count);
}

test('popup открывает старую попытку, повторяет её процесс и сбрасывает выбор сравнения и раскрытия', async ({}, info) => {
  test.setTimeout(75_000);
  const site = await startFixtureServer();
  const extension = await loadTracepack(info);
  const popup = extension.page;
  try {
    const target = await extension.context.newPage();
    await target.goto(site.baseURL + '/clipboard-target.html');
    const { oldest, latest, second, process, ref } = await seedHistory(popup, 60);
    await popup.bringToFront();
    await popup.goto(new URL('popup.html', popup.url()).href);
    const sessions = popup.locator('#session');
    await expect(sessions.locator('option')).toHaveCount(50);
    await expect(sessions).toHaveValue(latest);
    await popup.locator('#search').fill('Отсутствующая цель');
    await popup.locator('#search').press('Enter');
    await expect(popup.locator('#no-results')).toBeVisible();
    await expect(popup.locator('#exports')).toBeHidden();
    await popup.locator('#search').fill('запись 2');
    await popup.locator('#search').press('Enter');
    await expect(sessions.locator('option')).toHaveCount(11);
    await expect(sessions.locator('option').last()).toHaveAttribute('value', second);
    await popup.locator('#clear-search').click();
    await expect(sessions.locator('option')).toHaveCount(50);
    await sessions.selectOption(latest);
    await popup.locator('#history-more').click();
    await expect(sessions.locator('option')).toHaveCount(60);
    await expect(sessions).toHaveValue(latest);
    await sessions.selectOption(oldest);
    await expect(popup.locator('#revision')).toHaveValue('3');
    await popup.locator('#compare').selectOption(second);
    await popup.locator('#private summary').click();
    await popup.locator('#reference').selectOption(ref);
    await expect(popup.locator('#reveal')).toBeEnabled();
    await popup.locator('#retry').click();
    const status = () => extension.control<{ state: null | { session: string; process: string; take: number; mode: string } }>(
      'status', { lightweight: true });
    await expect.poll(async () => (await status()).state, { timeout: 15_000 }).toMatchObject({ process, take: 3, mode: 'recording' });
    const third = (await status()).state!;
    await popup.locator('#stop').click();
    await expect(sessions).toHaveValue(third.session, { timeout: 15_000 });
    await expect(popup.locator('#compare')).toHaveValue('');
    await expect(popup.locator('#reference')).toHaveValue('');
    await expect(popup.locator('#reveal')).toBeDisabled();
    await popup.locator('#compare').selectOption(oldest);
    await expect(popup.locator('#compare-revision')).toHaveValue('3');
  } finally { await extension.context.close(); await site.close(); }
});

test('лёгкий опрос не читает всю историю при 0, 60 и 1 000 завершённых попыток', async ({}, info) => {
  test.setTimeout(75_000);
  const extension = await loadTracepack(info);
  const popup = extension.page;
  try {
    // Считаем транзакции только в воркере. Синтетический журнал записывает отдельная страница расширения.
    const worker = extension.context.serviceWorkers().find((item) => item.url().startsWith('chrome-extension:'))!;
    const counter = await worker.evaluateHandle(() => {
      const original = IDBDatabase.prototype.transaction;
      const result = { transactions: 0 };
      IDBDatabase.prototype.transaction = function (...args) {
        result.transactions++;
        return original.apply(this, args);
      };
      return result;
    });
    const measure = async () => {
      const before = (await counter.jsonValue()).transactions;
      const status = await extension.control('status', { lightweight: true });
      const after = (await counter.jsonValue()).transactions;
      expect(status).toMatchObject({ state: null, effects: [], historyVersion: expect.anything() });
      expect(status).not.toHaveProperty('sessions');
      expect(status).not.toHaveProperty('snapshots');
      return after - before;
    };
    const empty = await measure();
    await seedHistory(popup, 60);
    expect(await measure()).toBe(empty);
    await seedHistory(popup, 940);
    expect(await measure()).toBe(empty);

    // После загрузки страницы наблюдаем ещё два периода опроса открытого popup.
    await popup.goto(new URL('popup.html', popup.url()).href);
    await expect(popup.locator('#session option')).toHaveCount(50);
    await expect(popup.locator('#export')).toBeEnabled();
    const requests = await popup.evaluateHandle(() => {
      const send = chrome.runtime.sendMessage.bind(chrome.runtime);
      const requests = { light: 0, full: 0, history: 0 };
      Object.defineProperty(chrome.runtime, 'sendMessage', { value: (message: { op: string; lightweight?: boolean }) => {
        if (message.op === 'status') requests[message.lightweight ? 'light' : 'full']++;
        if (message.op === 'history') requests.history++;
        return send(message);
      } });
      return requests;
    });
    await expect.poll(async () => (await requests.jsonValue()).light, { timeout: 10_000 }).toBeGreaterThanOrEqual(2);
    expect(await requests.jsonValue()).toMatchObject({ full: 0, history: 0 });
  } finally { await extension.context.close(); }
});
