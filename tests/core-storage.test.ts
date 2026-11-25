import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { makeDroppedEvent, openTracepackCore, uuidv7 } from '../src/core/index.js';
import type { RawValueInput, TracepackCore } from '../src/core/index.js';
import { INDEXES, openDatabase, requestResult, STORES, transaction } from '../src/core/db.js';
import type { VaultRecord } from '../src/core/vault.js';
import { isTraceEvent } from '../src/schema/events.js';
import type { EventDraft, JsonValue } from '../src/schema/events.js';

const startTime = 1_766_000_000_000;
const position = { session: 's_01', process: 'p_01', take: 1, tab: 7, window: 1, frame: 'f0', nav: 'n_01', surface: 'browser' };

function draft(data: Record<string, JsonValue>, fields: Partial<EventDraft> = {}): EventDraft {
  return { v: 1, id: uuidv7(), ts: startTime, ...position, type: 'fixture.value', data, dropped: null, ...fields };
}

function input(raw: string, context?: RawValueInput['context']): RawValueInput {
  return { id: uuidv7(), raw, origin: { kind: 'typed' }, ...(context ? { context } : {}) };
}

async function storedRaw(ref: string): Promise<VaultRecord | undefined> {
  const db = await openDatabase();
  try {
    return await transaction(db, [STORES.vault], 'readonly', async (tx) =>
      await requestResult(tx.objectStore(STORES.vault).index(INDEXES.byRawRef).get(ref)) as VaultRecord | undefined,
    );
  } finally {
    db.close();
  }
}

describe('Журнал и vault', () => {
  let connections: TracepackCore[];

  async function open(): Promise<TracepackCore> {
    const core = await openTracepackCore();
    connections.push(core);
    return core;
  }

  beforeEach(() => {
    connections = [];
    vi.stubGlobal('indexedDB', new IDBFactory());
    vi.stubGlobal('IDBKeyRange', IDBKeyRange);
    vi.stubGlobal('location', { protocol: 'chrome-extension:' });
  });

  afterEach(() => {
    for (const connection of connections) connection.close();
    vi.unstubAllGlobals();
  });

  it('запрещает IndexedDB в контексте страницы ещё до вызова open', async () => {
    const openSpy = vi.spyOn(indexedDB, 'open');
    vi.stubGlobal('location', { protocol: 'https:' });
    await expect(openTracepackCore()).rejects.toThrow('контексте расширения');
    expect(openSpy).not.toHaveBeenCalled();
  });

  it('сохраняет аддитивные поля, назначает seq в рамках сессии и подтверждает ретрай', async () => {
    const first = await open();
    const event = draft({ future: ['виджет', { enabled: true }] }, {
      v: 2, note: { next: [true, 1] },
    });
    const anotherSession = draft({}, { session: 's_02' });
    const receipts = await first.log.append([{ event }, { event: anotherSession }]);
    expect(receipts).toEqual([
      { id: event.id, seq: 1, duplicate: false },
      { id: anotherSession.id, seq: 1, duplicate: false },
    ]);
    first.close();
    const reopened = await open();
    const retry = { ...event, data: { future: ['виджет', { enabled: true }] } };
    expect(await reopened.log.append([{ event: retry }])).toEqual([{ id: event.id, seq: 1, duplicate: true }]);
    const saved = await reopened.log.readSession(position.session);
    expect(saved).toEqual([{ ...event, seq: 1 }]);
    expect(saved.every(isTraceEvent)).toBe(true);
    expect(await reopened.log.readSession(position.session, { afterSeq: 1 })).toEqual([]);
  });

  it('выдаёт уникальные seq для конкурирующих соединений и читает курсор постранично', async () => {
    const [left, right] = await Promise.all([open(), open()]);
    await Promise.all([
      left.log.append([{ event: draft({ a: true }) }]),
      right.log.append([{ event: draft({ b: true }) }]),
      left.log.append([{ event: makeDroppedEvent(position, { count: 0, kind: 'budget.queue' }) }]),
    ]);
    const stored = await left.log.readSession(position.session);
    expect(stored.map((event) => event.seq)).toEqual([1, 2, 3]);
    expect(await right.log.readSession(position.session, { afterSeq: 1, limit: 1 })).toEqual(stored.slice(1, 2));
    expect(stored.find((event) => event.type === 'dropped')?.dropped).toEqual({ count: 0, kind: 'budget.queue' });
  });

  it('откатывает и событие, и raw при конфликте ID внутри батча', async () => {
    const core = await open();
    const staged = await core.vault.prepareValue(input('синтетический комментарий'));
    const event = draft({ value: staged.value });
    const rawRef = staged.value.raw_ref!;
    await expect(core.log.append([
      { event, values: [staged] },
      { event: { ...event, data: { changed: true } } },
    ])).rejects.toThrow('Один ID');
    expect(await core.log.readSession(position.session)).toEqual([]);
    expect(await core.vault.readRaw(rawRef)).toBeNull();
    await expect(core.log.append([{ event }])).rejects.toThrow('неподготовленное значение');
    expect(await core.log.append([{ event, values: [staged] }])).toEqual([{ id: event.id, seq: 1, duplicate: false }]);
    expect(await core.vault.readRaw(rawRef)).toBe('синтетический комментарий');
  });

  it('не сохраняет исходные пароль и приватные заголовки, сохраняя HMAC и класс', async () => {
    const core = await open();
    const raw = 'synthetic-protected-fixture';
    const values = await Promise.all([
      core.vault.prepareValue(input(raw, { surface: 'field', inputType: 'PASSWORD' })),
      core.vault.prepareValue(input(raw, { surface: 'header', name: 'Authorization' })),
      core.vault.prepareValue(input(raw, { surface: 'header', name: 'CoOkIe' })),
      core.vault.prepareValue(input(raw, { surface: 'header', name: 'Set-Cookie' })),
    ]);
    for (const { value } of values) {
      expect(value).toMatchObject({ raw_ref: null, class: 'secret', len: raw.length });
      expect(value.hash).toMatch(/^hmac:[a-f0-9]{64}$/);
    }
    expect(new Set(values.map(({ value }) => value.hash)).size).toBe(1);
    await core.log.append(values.map(({ value }) => ({ event: draft({ value }) })));
    expect(JSON.stringify(await core.log.readSession(position.session))).not.toContain(raw);
    expect(await core.vault.purge(position.session)).toBe(0);
  });

  it('включает AES-GCM для новых записей, сохраняет ключ и отклоняет устаревшую подготовку', async () => {
    const core = await open();
    const raw = 'example@example.invalid\uD800';
    const source = input(raw, { surface: 'field', inputType: 'email' });
    const before = await core.vault.prepareValue(source);
    expect(before.value.class).toBe('pii');
    await core.vault.setEncryption(true);
    const event = draft({ value: before.value });
    await expect(core.log.append([{ event, values: [before] }])).rejects.toThrow('Режим vault изменился');
    expect(await core.log.readSession(position.session)).toEqual([]);
    core.close();

    const reopened = await open();
    const sealed = await reopened.vault.prepareValue(source);
    const ref = sealed.value.raw_ref!;
    expect(sealed.value).toEqual(before.value);
    await reopened.log.append([{ event, values: [sealed] }]);
    expect((await storedRaw(ref))?.payload).toMatchObject({ mode: 'aes-gcm', iv: expect.any(Uint8Array) });
    expect(await reopened.vault.readRaw(ref)).toBe(raw);
    expect(JSON.stringify(await reopened.log.readSession(position.session))).not.toContain('example.invalid');
  });

  it('делает purge атомарным и сохраняет происхождение, HMAC и результат ретрая', async () => {
    const core = await open();
    const source = { ...input('Код тестовой заявки'), origin: { kind: 'clipboard', from: {
      tab: 2, event: uuidv7(), el_fp: 'sha1:' + 'a'.repeat(40),
    } } };
    const staged = await core.vault.prepareValue(source);
    const event = draft({ value: staged.value });
    const another = await core.vault.prepareValue(input('Другая попытка'));
    await core.log.append([
      { event, values: [staged] },
      { event: draft({ value: another.value }, { session: 's_02' }), values: [another] },
    ]);
    expect(await core.vault.purge(position.session)).toBe(1);
    expect(await core.vault.purge(position.session)).toBe(0);
    const [original, marker] = await core.log.readSession(position.session);
    expect(original).toEqual({ ...event, seq: 1 });
    expect(marker).toMatchObject({ seq: 2, type: 'dropped', data: { count: 1, kind: 'vault.raw.purged' } });
    expect(isTraceEvent(marker)).toBe(true);
    expect(await core.vault.readRaw(staged.value.raw_ref!)).toBeNull();
    expect(await core.vault.readRaw(another.value.raw_ref!)).toBe('Другая попытка');
    core.close();

    const reopened = await open();
    const replay = await reopened.vault.prepareValue(source);
    expect(replay.value).toEqual(staged.value);
    expect((await reopened.log.append([{ event, values: [replay] }]))[0]?.duplicate).toBe(true);
    expect(await reopened.vault.readRaw(replay.value.raw_ref!)).toBeNull();
  });
});
