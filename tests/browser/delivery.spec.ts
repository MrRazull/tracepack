import { readFile } from 'node:fs/promises';
import { expect, test } from '@playwright/test';
import type { Page, TestInfo } from '@playwright/test';
import type { BatchMessage } from '../../src/capture/protocol.js';
import type { TraceEvent } from '../../src/schema/events.js';
import { loadTracepack } from '../fixtures/browser/extension.js';
import type { ExtensionFixture } from '../fixtures/browser/extension.js';
import { startFixtureServer } from '../fixtures/browser/server.js';
import { readZip } from '../fixtures/zip.js';

type FaultMode = 'offline' | 'hold-first-ack' | 'pass';
interface Attempt { ids: string[]; clicks: string[]; inputs: string[]; values: string[]; }
interface Fault { mode: FaultMode; attempts: Attempt[]; held: boolean; }

async function fault(extension: ExtensionFixture, tabId: number, mode?: FaultMode): Promise<Fault | undefined> {
  return extension.page.evaluate(async ({ tabId, mode }) => {
    const [frame] = await chrome.scripting.executeScript({
      target: { tabId }, world: 'ISOLATED', args: [mode ?? null] as const,
      func: (next: FaultMode | null) => {
        const world = globalThis as typeof globalThis & { tracepackDeliveryFixture?: Fault };
        const existing = world.tracepackDeliveryFixture;
        if (existing) {
          if (next !== null) existing.mode = next;
          return existing;
        }
        if (next === null) return undefined;
        const state: Fault = { mode: next, attempts: [], held: false };
        world.tracepackDeliveryFixture = state;
        const native = chrome.runtime.sendMessage.bind(chrome.runtime);
        chrome.runtime.sendMessage = (async (payload: unknown) => {
          const batch = payload as Partial<BatchMessage> | null;
          if (batch?.channel !== 'tracepack.capture' || batch.op !== 'batch' || !batch.records) return native(payload);
          const records = batch.records;
          const clicks = records.filter(({ type }) => type === 'click').map(({ id }) => id);
          state.attempts.push({ ids: records.map(({ id }) => id), clicks,
            inputs: records.filter(({ type }) => type === 'input').map(({ id }) => id),
            values: records.flatMap(({ values }) => values?.map(({ id }) => id) ?? []) });
          if (state.mode === 'offline') throw new Error('Временный отказ доставки в тестовом профиле.');
          const reply = await native(payload);
          if (state.mode === 'hold-first-ack' && !state.held && clicks.length && reply?.ok) {
            state.held = true;
            return new Promise<never>(() => undefined);
          }
          return reply;
        }) as typeof chrome.runtime.sendMessage;
        return state;
      },
    });
    return frame?.result;
  }, { tabId, mode });
}

async function blockControls(extension: ExtensionFixture, tabId: number | null): Promise<void> {
  const worker = extension.context.serviceWorkers().find((item) => item.url().endsWith('/worker.js'))!;
  await worker.evaluate((tab) => {
    const scope = globalThis as typeof globalThis & { tracepackBlockedTab?: number | null };
    if (scope.tracepackBlockedTab === undefined) {
      const native = chrome.tabs.sendMessage.bind(chrome.tabs);
      chrome.tabs.sendMessage = (async (target: number, payload: { op?: string }, options?: chrome.tabs.MessageSendOptions) => {
        if (target === scope.tracepackBlockedTab && (payload.op === 'flush' || payload.op === 'refresh')) {
          throw new Error('Временный отказ управляющего сообщения в тестовом профиле.');
        }
        return native(target, payload, options);
      }) as typeof chrome.tabs.sendMessage;
    }
    scope.tracepackBlockedTab = tab;
  }, tabId);
}

async function prepare(info: TestInfo) {
  const site = await startFixtureServer();
  const extension = await loadTracepack(info);
  const page = await extension.context.newPage();
  const url = site.baseURL + '/clipboard-target.html';
  await page.goto(url);
  await page.evaluate(() => {
    const button = document.createElement('button');
    button.id = 'delivery-action';
    const field = document.createElement('input');
    field.id = 'delivery-field';
    document.body.append(button, field);
  });
  const tabId = await extension.tabId(url);
  const { session } = await extension.control<{ session: string }>('start', { tabId });
  return { extension, page, tabId, session, read: () => extension.control<TraceEvent[]>('inspect', { session }),
    close: async () => { await extension.context.close(); await site.close(); } };
}

async function action(page: Page, name: string, value?: string): Promise<void> {
  await page.evaluate(({ name, value }) => {
    const button = document.querySelector<HTMLButtonElement>('#delivery-action')!;
    button.textContent = name;
    button.click();
    if (value) {
      const field = document.querySelector<HTMLInputElement>('#delivery-field')!;
      field.value = value;
      field.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: value }));
    }
  }, { name, value });
}

const clicks = (events: TraceEvent[]): TraceEvent[] => events.filter(({ type }) => type === 'click');

async function download(extension: ExtensionFixture, session: string, through: number): Promise<Buffer> {
  const { id } = await extension.control<{ id: number }>('export', { sessions: [session], snapshots: { [session]: through }, saveAs: false });
  const find = () => extension.page.evaluate(async (id) => {
    const [item] = await chrome.downloads.search({ id });
    return item?.state === 'complete' ? item.filename : '';
  }, id);
  await expect.poll(find).not.toBe('');
  return readFile(await find());
}

test('граница паузы действует до vault и после возобновления при недоступном управлении фреймом', async ({}, info) => {
  const fixture = await prepare(info);
  const { extension, page, session, tabId, read } = fixture;
  try {
    await fault(extension, tabId, 'offline');
    await action(page, 'Действие до паузы');
    await expect.poll(async () => (await fault(extension, tabId))?.attempts.some((item) => item.clicks.length)).toBe(true);
    await blockControls(extension, tabId);
    await extension.control('pause');
    await fault(extension, tabId, 'pass');
    await action(page, 'Действие на паузе', 'synthetic-immediate-paused');
    await expect.poll(async () => (await read()).filter((event) => event.data.kind === 'capture.after_cutoff').length).toBeGreaterThanOrEqual(2);
    const firstPausedValues = new Set((await fault(extension, tabId))!.attempts.flatMap((item) => item.values));
    await fault(extension, tabId, 'offline');
    await action(page, 'Задержанное действие на паузе', 'synthetic-delayed-paused');
    await expect.poll(async () => (await fault(extension, tabId))?.attempts.some((item) => item.inputs.length > 0
      && item.values.some((id) => !firstPausedValues.has(id)))).toBe(true);
    await blockControls(extension, null);
    await extension.control('resume');
    await fault(extension, tabId, 'pass');
    await action(page, 'Действие после возобновления');
    await expect.poll(async () => clicks(await read()).length).toBe(2);
    await extension.control('stop');
    const records = await read();
    const pausedIds = [...new Set((await fault(extension, tabId))!.attempts.flatMap((item) => item.values))];
    expect(pausedIds.length).toBeGreaterThanOrEqual(2);
    expect(records.filter((event) => event.type === 'input')).toHaveLength(0);
    expect(records.filter((event) => event.data.kind === 'capture.after_cutoff').length).toBeGreaterThanOrEqual(4);
    const availability = await extension.page.evaluate(async (ids) => {
      const { openTracepackCore } = await import(chrome.runtime.getURL('core.js')) as typeof import('../../src/core/index.js');
      const { vault } = await openTracepackCore();
      return Promise.all(ids.map((id) => vault.readRaw('vault:' + id)));
    }, pausedIds);
    expect(availability).toEqual(pausedIds.map(() => null));
    const bundle = readZip(await download(extension, session, records.find((event) => event.type === 'session.stop')!.seq));
    expect([...bundle.values()].map((item) => item.toString()).join()).not.toContain('synthetic-immediate-paused');
    expect([...bundle.values()].map((item) => item.toString()).join()).not.toContain('synthetic-delayed-paused');
  } finally { await fixture.close(); }
});

test('потерянный ACK ограничен дедлайном и повтор не удваивает клик', async ({}, info) => {
  const fixture = await prepare(info);
  const { extension, page, tabId, read } = fixture;
  try {
    await fault(extension, tabId, 'hold-first-ack');
    await action(page, 'Первый клик с потерянным подтверждением');
    await expect.poll(async () => (await fault(extension, tabId))?.held).toBe(true);
    await action(page, 'Следующий клик');
    await expect.poll(async () => clicks(await read()).length, { timeout: 9000 }).toBe(2);
    await extension.control('stop');
    const saved = clicks(await read());
    const attempts = (await fault(extension, tabId))!.attempts;
    expect(attempts.filter(({ clicks }) => clicks.includes(saved[0]!.id)).length).toBeGreaterThanOrEqual(2);
    expect(new Set(saved.map(({ id }) => id)).size).toBe(2);
  } finally { await fixture.close(); }
});

test('исчезнувший документ с недоставленным кликом оставляет явный пропуск', async ({}, info) => {
  const fixture = await prepare(info);
  const { extension, page, tabId, read } = fixture;
  try {
    await fault(extension, tabId, 'offline');
    await action(page, 'Клик перед закрытием');
    await expect.poll(async () => (await fault(extension, tabId))?.attempts.some((item) => item.clicks.length)).toBe(true);
    await page.close();
    await extension.control('stop');
    const records = await read();
    expect(clicks(records)).toHaveLength(0);
    expect(records).toContainEqual(expect.objectContaining({ type: 'dropped',
      data: expect.objectContaining({ kind: 'delivery.document.unconfirmed', tab: tabId }) }));
    expect(records.at(-1)?.data.incomplete).toBe(true);
  } finally { await fixture.close(); }
});

test('поздняя доставка создаёт новую ревизию, предыдущий ZIP воспроизводится', async ({}, info) => {
  const fixture = await prepare(info);
  const { extension, page, session, tabId, read } = fixture;
  try {
    await fault(extension, tabId, 'offline');
    await action(page, 'Поздний клик', 'synthetic-late-raw');
    await expect.poll(async () => (await fault(extension, tabId))?.attempts.some((item) => item.clicks.length)).toBe(true);
    await extension.control('stop');
    const stopped = (await read()).find((event) => event.type === 'session.stop')!;
    expect(stopped.data.incomplete).toBe(true);
    const original = await download(extension, session, stopped.seq);
    await extension.control('purge', { session });
    await fault(extension, tabId, 'pass');
    await expect.poll(async () => (await read()).some(({ type }) => type === 'input'), { timeout: 9000 }).toBe(true);
    const recovered = (await read()).filter((event) => event.type === 'session.recovered').at(-1)!;
    expect(recovered.seq).toBeGreaterThan(stopped.seq);
    expect(await download(extension, session, stopped.seq)).toEqual(original);
    const latest = readZip(await download(extension, session, recovered.seq));
    expect(JSON.parse(latest.get('steps.json')!.toString()).evidence.filter((entry: TraceEvent) => entry.type === 'click')).toHaveLength(1);
    expect(JSON.parse(latest.get('manifest.json')!.toString()).dropped['vault.raw.purged.late']).toBe(1);
  } finally { await fixture.close(); }
});

test('переполнение очереди сообщает остановку даже при временном отказе пакетов', async ({}, info) => {
  test.setTimeout(85_000);
  const fixture = await prepare(info);
  const { extension, page, session, tabId, read } = fixture;
  try {
    await fault(extension, tabId, 'offline');
    await page.evaluate(() => {
      for (let index = 0; index < 5010; index += 1) {
        document.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'a', code: 'KeyA' }));
      }
    });
    await expect.poll(async () => {
      const status = await extension.control<{ state: { stopDetail: { kind: string } | null } | null }>('status');
      return status.state?.stopDetail?.kind ?? (await read()).find((event) => event.dropped?.kind === 'budget.queue')?.dropped?.kind;
    }, { timeout: 8000 }).toBe('budget.queue');
    await expect.poll(async () => (await read()).some(({ type }) => type === 'session.stop')).toBe(true);
    expect((await read()).find(({ type }) => type === 'session.stop')?.data).toMatchObject({
      reason: 'budget', incomplete: true, stop_detail: { kind: 'budget.queue' },
    });
    await fault(extension, tabId, 'pass');
    await expect.poll(async () => (await read()).filter(({ type }) => type === 'key').length,
      { timeout: 55_000, intervals: [500, 1000, 2000, 3000] }).toBe(5001);
    const entries = await extension.control<TraceEvent[]>('inspect', { session });
    expect(new Set(entries.map(({ id }) => id)).size).toBe(entries.length);
  } finally { await fixture.close(); }
});
