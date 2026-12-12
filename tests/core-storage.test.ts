import { IDBDatabase, IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { makeDroppedEvent, openTracepackCore, uuidv7 } from '../src/core/index.js';
import type { RawValueInput, TracepackCore } from '../src/core/index.js';
import { INDEXES, openDatabase, RAW_PURGED_SESSION_PREFIX, requestResult, STORES, transaction } from '../src/core/db.js';
import type { VaultRecord } from '../src/core/vault.js';
import { isTraceEvent } from '../src/schema/events.js';
import type { EventDraft, JsonObject, JsonValue } from '../src/schema/events.js';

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
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('переиспользует ключи и определяет происхождение за одну подготовку зашифрованного значения', async () => {
    const { vault, log } = await open();
    await vault.setEncryption(true);
    const first = await vault.prepareValue(input('повтор'));
    const tx = vi.spyOn(IDBDatabase.prototype, 'transaction');
    const resolve = vi.fn((hash: string) => hash === first.value.hash ? { kind: 'url' as const } : null);
    const prepared = await vault.prepareValue(input('повтор'), resolve);
    expect(resolve).toHaveBeenCalledExactlyOnceWith(first.value.hash);
    expect(tx).toHaveBeenCalledTimes(1);
    expect(prepared.value.origin.kind).toBe('url');
    await log.append([{ event: draft({ value: prepared.value }), values: [prepared] }]);
    expect(await vault.readRaw(prepared.value.raw_ref!)).toBe('повтор');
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

  it('проверяет JSON-форму checkpoint при записи и чтении', async () => {
    const core = await open();
    const checkpoint = { mode: 'recording', state: { active: true } };
    await core.log.append([], { checkpoint });
    await expect(core.log.append([], { checkpoint: 17 as unknown as JsonObject })).rejects.toThrow('Некорректное состояние');
    expect(await core.log.checkpoint()).toEqual(checkpoint);

    const db = await openDatabase();
    try {
      await transaction(db, [STORES.settings], 'readwrite', async (tx) => {
        await requestResult(tx.objectStore(STORES.settings).put(['bad'], 'capture.checkpoint'));
      });
    } finally { db.close(); }
    await expect(core.log.checkpoint()).rejects.toThrow('Состояние записи повреждено');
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

  it('блокирует raw при append, конкурирующем с purge, и оставляет поздние события с dropped-маркером', async () => {
    const core = await open();
    const original = await core.vault.prepareValue(input('synthetic old raw'));
    await core.log.append([{ event: draft({ value: original.value }), values: [original] }]);

    const lateOne = await core.vault.prepareValue(input('synthetic late raw one'));
    const lateTwo = await core.vault.prepareValue(input('synthetic late raw two'));
    const eventOne = draft({ value: lateOne.value });
    const eventTwo = draft({ value: lateTwo.value });
    const purge = core.vault.purge(position.session);
    const append = core.log.append([
      { event: eventOne, values: [lateOne] },
      { event: eventTwo, values: [lateTwo] },
    ]);

    const [removed, receipts] = await Promise.all([purge, append]);
    expect(removed).toBe(1);
    expect(receipts.map((receipt) => receipt.duplicate)).toEqual([false, false]);
    expect(await core.vault.readRaw(original.value.raw_ref!)).toBeNull();
    expect(await core.vault.readRaw(lateOne.value.raw_ref!)).toBeNull();
    expect(await core.vault.readRaw(lateTwo.value.raw_ref!)).toBeNull();
    const events = await core.log.readSession(position.session);
    expect(events.map((event) => event.seq)).toEqual([1, 2, 3, 4, 5]);
    expect(events[1]).toMatchObject({ type: 'dropped', data: { count: 1, kind: 'vault.raw.purged' } });
    expect(events[2]).toEqual({ ...eventOne, seq: 3 });
    expect(events[3]).toEqual({ ...eventTwo, seq: 4 });
    expect(events[4]).toMatchObject({ type: 'dropped', data: { count: 2, kind: 'vault.raw.purged.late' } });
    expect(isTraceEvent(events[4])).toBe(true);

    expect(await core.log.append([{ event: eventOne, values: [lateOne] }])).toEqual([
      { id: eventOne.id, seq: 3, duplicate: true },
    ]);
    expect((await core.log.readSession(position.session)).length).toBe(5);

    const nextSession = 's_new';
    const active = await core.vault.prepareValue(input('synthetic next-session raw'));
    await core.log.append([{ event: draft({ value: active.value }, { session: nextSession }), values: [active] }]);
    expect(await core.vault.readRaw(active.value.raw_ref!)).toBe('synthetic next-session raw');
  });

  it('распознаёт legacy purge marker без tombstone при первой поздней записи', async () => {
    const core = await open();
    const source = await core.vault.prepareValue(input('synthetic legacy raw'));
    await core.log.append([{ event: draft({ value: source.value }), values: [source] }]);
    expect(await core.vault.purge(position.session)).toBe(1);

    const db = await openDatabase();
    try {
      await transaction(db, [STORES.settings], 'readwrite', async (tx) => {
        await requestResult(tx.objectStore(STORES.settings).delete(RAW_PURGED_SESSION_PREFIX + position.session));
      });
    } finally { db.close(); }

    const late = await core.vault.prepareValue(input('synthetic late legacy raw'));
    await core.log.append([{ event: draft({ value: late.value }), values: [late] }]);
    expect(await core.vault.readRaw(late.value.raw_ref!)).toBeNull();
    expect((await core.log.readSession(position.session)).at(-1)).toMatchObject({
      type: 'dropped', data: { count: 1, kind: 'vault.raw.purged.late' },
    });
  });

  it('помнит purge пустой сессии и не раскрывает raw, который пришёл после него', async () => {
    const core = await open();
    const session = 's_empty';
    expect(await core.vault.purge(session)).toBe(0);
    const late = await core.vault.prepareValue(input('synthetic raw after empty purge'));
    await core.log.append([{ event: draft({ value: late.value }, { session }), values: [late] }]);
    expect(await core.vault.readRaw(late.value.raw_ref!)).toBeNull();
    expect((await core.log.readSession(session)).at(-1)).toMatchObject({
      type: 'dropped', data: { count: 1, kind: 'vault.raw.purged.late' },
    });
  });
});
