import { IDBDatabase, IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { CONTROL_CHANNEL } from '../src/capture/protocol.js';
import { DATABASE_NAME, requestResult, transaction } from '../src/core/db.js';
import { openTracepackCore, uuidv7 } from '../src/core/index.js';
import type { TracepackCore } from '../src/core/index.js';
import { createVault } from '../src/core/vault.js';
import { selectedSnapshots, snapshotsWithIssues } from '../src/extension/history.js';
import { revisionHistory } from '../src/export/revisions.js';
import type { EventDraft } from '../src/schema/events.js';

const connections: TracepackCore[] = [];

async function open(): Promise<TracepackCore> {
  const core = await openTracepackCore();
  connections.push(core);
  return core;
}

function attempt(process = uuidv7(), take = 1, ts = 100): [EventDraft, EventDraft] {
  const common = { v: 1, session: uuidv7(), process, take, ts, tab: 1, window: 1,
    frame: 'f0', nav: 'n1', surface: 'browser', dropped: null };
  return [
    { ...common, id: uuidv7(), type: 'session.start', data: { goal: 'Пример' } },
    { ...common, id: uuidv7(), type: 'session.stop', data: { sealed: true, incomplete: false } },
  ];
}

beforeEach(() => {
  vi.stubGlobal('indexedDB', new IDBFactory());
  vi.stubGlobal('IDBKeyRange', IDBKeyRange);
  vi.stubGlobal('location', { protocol: 'chrome-extension:' });
});

afterEach(() => {
  for (const core of connections.splice(0)) core.close();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('переходит за 1000 стартов, обходит совпадающие времена и находит максимум take независимо от порядка', async () => {
  const { log } = await open();
  const process = uuidv7();
  const oldest = attempt(process, 8);
  const newer = attempt(process, 3);
  const active = attempt()[0];
  const attempts = [oldest, newer, ...Array.from({ length: 1000 }, () => attempt())];
  oldest[0].data.goal = 'Годовой отчёт';
  const tx = vi.spyOn(IDBDatabase.prototype, 'transaction');
  await log.statusSettings();
  expect(tx).toHaveBeenCalledTimes(1);
  await log.append([...attempts.flat(), active].map((event) => ({ event })));
  tx.mockClear();
  await log.statusSettings();
  expect(tx).toHaveBeenCalledTimes(1);
  expect(tx.mock.calls[0]![0]).toEqual(['settings']);
  tx.mockClear();
  const first = await log.history({ limit: 100 });
  expect(tx).toHaveBeenCalledTimes(1);
  const all = [...first.sessions];
  let cursor = first.nextCursor;
  while (cursor) {
    const page = await log.history({ cursor, limit: 100 });
    all.push(...page.sessions);
    cursor = page.nextCursor;
  }
  expect(all.map((event) => event.id)).toEqual(attempts.map(([start]) => start.id).reverse());
  const one = await log.history({ process, limit: 1 });
  expect(one.sessions.map(({ id }) => id)).toEqual([newer[0].id]);
  const two = await log.history({ process, limit: 1, cursor: one.nextCursor });
  expect(two.sessions.map(({ id }) => id)).toEqual([oldest[0].id]);
  expect(two.nextCursor).toBeNull();
  expect(await log.lastTake(process)).toBe(8);
  expect(await log.lastTake(uuidv7())).toBeNull();
  const found = await log.history({ query: ' ОТЧЕТ ' });
  expect(found.sessions.map((event) => event.id)).toEqual([oldest[0].id]);
  const filtered = await log.history({ query: 'пример', limit: 3 });
  const next = await log.history({ query: 'пример', limit: 3, cursor: filtered.nextCursor });
  expect([...filtered.sessions, ...next.sessions].map((event) => event.id))
    .toEqual(attempts.slice(-6).reverse().map(([start]) => start.id));
  expect((await log.history({ query: 'Лишняя цель' })).sessions).toEqual([]);
  await expect(log.history({ cursor: { ts: -1, id: oldest[0].id } })).rejects.toThrow('страница');
  await expect(log.history({ limit: 101 })).rejects.toThrow('страница');
}, 30_000);

it('обновляет историю других подключений только после фиксации Stop, восстановления и очистки', async () => {
  const reader = await open();
  const { log, vault } = await open();
  const [start, stop] = attempt();
  const { session } = start;
  const request = { channel: CONTROL_CHANNEL, op: 'snapshots', sessions: [session], referenceSession: session } as const;
  const version = async () => (await reader.log.statusSettings()).historyVersion;
  const initial = await version();
  await vault.setEncryption(true);
  expect(await reader.log.statusSettings()).toEqual({ encryption: true, historyVersion: initial });
  const value = await vault.prepareValue({ id: uuidv7(), raw: 'synthetic@example.invalid', origin: { kind: 'typed' } });
  await log.append([{ event: start }, { event: { ...start, id: uuidv7(), type: 'fixture', data: { value: value.value } }, values: [value] }]);
  expect(await version()).toBe(initial);
  expect(await selectedSnapshots(reader, request)).toEqual({});
  expect((await reader.log.history()).sessions).toEqual([]);
  await log.append([{ event: stop }]);
  const sealed = await version();
  expect(sealed).not.toBe(initial);
  await log.append([{ event: stop }]);
  expect(await version()).toBe(sealed);
  expect((await selectedSnapshots(reader, request))[session]).toMatchObject({ through: 3, rawAvailable: true });
  const dropped = { count: 1, kind: 'delivery.document.unconfirmed' };
  const recovery = { ...start, id: uuidv7(), type: 'session.recovered', data: { incomplete: true } };
  await log.append([{ event: { ...start, id: uuidv7(), type: 'dropped', data: dropped, dropped } }, { event: recovery }]);
  const recovered = await version();
  expect(recovered).not.toBe(sealed);
  const selected = (await selectedSnapshots(reader, { ...request, referenceSession: undefined }))[session];
  expect(selected).toMatchObject({ through: 5, firstThrough: 3, issues: [dropped.kind] });
  expect(selected).not.toHaveProperty('rawAvailable');
  expect(await vault.purge(session)).toBe(1);
  expect(await version()).not.toBe(recovered);
  expect((await selectedSnapshots(reader, request))[session]).toMatchObject({ through: 5, rawAvailable: false });
});

it('показывает причины неполноты, даже когда следом записаны другие пропуски', async () => {
  const core = await open();
  const [start, stop] = attempt();
  const session = start.session;
  const loss = (kind: string): EventDraft => {
    const dropped = { count: 1, kind };
    return { ...start, id: uuidv7(), type: 'dropped', data: dropped, dropped };
  };
  const sealed = { ...stop, data: { sealed: true, incomplete: true } };
  await core.log.append([start, loss('capture.source.unavailable'), ...Array.from({ length: 18 }, () => loss('metadata.truncated')),
    sealed, loss('delivery.flush.unconfirmed'), { ...start, id: uuidv7(), type: 'session.recovered', data: { incomplete: true } }]
    .map((event) => ({ event })));
  const snapshots = await selectedSnapshots(core, { channel: CONTROL_CHANNEL, op: 'snapshots', sessions: [session] });
  expect(snapshots[session]?.issues).toEqual(['capture.source.unavailable', 'delivery.flush.unconfirmed']);
  const [stopEvent] = await core.log.recent(session, 1, 'session.stop');
  const revisions = await revisionHistory(core.log, stopEvent!);
  expect(revisions.every((revision) => !Object.hasOwn(revision, 'issues'))).toBe(true);
  expect((await snapshotsWithIssues(core.log, session, revisions)).map(({ through, issues }) => [through, issues])).toEqual([
    [23, ['capture.source.unavailable', 'delivery.flush.unconfirmed']],
    [21, ['capture.source.unavailable']],
  ]);
});

it.each([1, 2])('обновляет базу v%i, не меняет журнал, checkpoint и ключ HMAC', async (version) => {
  const request = indexedDB.open(DATABASE_NAME, version);
  request.onupgradeneeded = () => {
    const db = request.result;
    const events = db.createObjectStore('events', { keyPath: 'id' });
    events.createIndex('bySessionSeq', ['session', 'seq'], { unique: true });
    const vault = db.createObjectStore('vault', { keyPath: ['session', 'ref'] });
    vault.createIndex('byRawRef', 'ref', { unique: true });
    db.createObjectStore('settings');
    if (version === 2) {
      events.createIndex('bySessionTypeSeq', ['session', 'type', 'seq']);
      events.createIndex('byTypeTime', ['type', 'ts', 'id']);
    }
  };
  const legacy = await requestResult(request);
  const pair = attempt(uuidv7(), 7);
  const { process, session } = pair[0];
  const events = pair.map((event, index) => ({ ...event, seq: index + 1 }));
  const input = { id: uuidv7(), raw: 'пример', origin: { kind: 'typed' } };
  const { vault } = createVault(legacy, async () => 0);
  const before = await vault.prepareValue(input);
  const checkpoint = { mode: 'paused', session: uuidv7() };
  await transaction(legacy, ['events', 'settings'], 'readwrite', async (tx) => {
    for (const event of events) tx.objectStore('events').add(event);
    tx.objectStore('settings').put(checkpoint, 'capture.checkpoint');
  });
  legacy.close();
  const upgraded = await open();
  expect(await upgraded.log.readSession(session)).toEqual(events);
  expect(await upgraded.log.history({ process })).toEqual({ sessions: [events[0]], nextCursor: null });
  expect(await upgraded.log.lastTake(process)).toBe(7);
  expect(await upgraded.log.checkpoint()).toEqual(checkpoint);
  expect((await upgraded.vault.prepareValue(input)).value.hash).toBe(before.value.hash);
});
