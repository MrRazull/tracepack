import { isEventDraft, isJsonValue, isUuidV7, isValueRef } from '../schema/events.js';
import type { DroppedSummary, EventDraft, JsonObject, JsonValue, TraceEvent } from '../schema/events.js';
import { ENCRYPTION_SETTING, INDEXES, indexStart, RAW_PURGED_SESSION_PREFIX, requestResult, STORES, transaction } from './db.js';
import { uuidv7 } from './ids.js';
import type { PreparedValue, StagedVault, VaultRecord } from './vault.js';

export type EventPosition = Pick<EventDraft, 'session' | 'process' | 'take' | 'tab' | 'window' | 'frame' | 'nav' | 'surface'>;

export interface AppendItem {
  readonly event: EventDraft;
  readonly values?: readonly PreparedValue[];
}

export interface AppendReceipt {
  readonly id: string;
  readonly seq: number;
  readonly duplicate: boolean;
}

export interface ReadSessionOptions {
  readonly afterSeq?: number;
  readonly limit?: number;
  /** Бюджет UTF-8 на страницу. Одно более крупное событие возвращается отдельно. */
  readonly maxBytes?: number;
  readonly type?: string;
}

export interface HistoryCursor { ts: number; id: string; }
export interface HistoryPage { sessions: TraceEvent[]; nextCursor: HistoryCursor | null; }
export interface HistoryOptions { cursor?: HistoryCursor | null; limit?: number; process?: string; query?: string; }

export interface EventLog {
  append(items: readonly AppendItem[], options?: { checkpoint: JsonObject | null }): Promise<readonly AppendReceipt[]>;
  readSession(session: string, options?: ReadSessionOptions): Promise<readonly TraceEvent[]>;
  get(id: string): Promise<TraceEvent | null>;
  getMany(ids: readonly string[]): Promise<readonly (TraceEvent | null)[]>;
  recent(session: string, limit: number, type?: string): Promise<readonly TraceEvent[]>;
  sessions(limit?: number): Promise<readonly TraceEvent[]>;
  history(options?: HistoryOptions): Promise<HistoryPage>;
  statusSettings(): Promise<{ historyVersion: string; encryption: boolean }>;
  lastTake(process: string): Promise<number | null>;
  checkpoint(): Promise<JsonObject | null>;
}

const LAST_SEQ = Number.MAX_SAFE_INTEGER;
const DEFAULT_PAGE_SIZE = 256;
const MAX_PAGE_SIZE = 1000;
const CHECKPOINT = 'capture.checkpoint';
const HISTORY_VERSION = 'capture.historyVersion';

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value) && isJsonValue(value);
}

function assertSession(session: string): void {
  if (typeof session !== 'string' || session.length === 0) throw new TypeError('Некорректный ID сессии.');
}

function sessionRange(session: string, afterSeq = -1): IDBKeyRange {
  return IDBKeyRange.bound([session, afterSeq], [session, LAST_SEQ], true, false);
}

function nextSeq(previous: number): number {
  if (previous === LAST_SEQ) throw new RangeError('Диапазон seq исчерпан.');
  return previous + 1;
}

export function makeDroppedEvent(position: EventPosition, loss: DroppedSummary): EventDraft {
  const { session, process, take, tab, window, frame, nav, surface } = position;
  const event: EventDraft = {
    v: 1, id: uuidv7(), ts: Date.now(), session, process, take, tab, window, frame, nav, surface,
    type: 'dropped', data: { ...loss }, dropped: { ...loss },
  };
  if (!isEventDraft(event)) throw new TypeError('Некорректное событие dropped.');
  return event;
}

function sameJson(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (typeof left !== 'object' || left === null || typeof right !== 'object' || right === null) return false;
  if (Array.isArray(left) !== Array.isArray(right)) return false;
  const a = left as Record<string, unknown>;
  const b = right as Record<string, unknown>;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length
    && keys.every((key) => Object.hasOwn(b, key) && sameJson(a[key], b[key]));
}

function collectVaultRows(event: EventDraft, values: readonly PreparedValue[], staged: StagedVault): VaultRecord[] {
  const candidates = new Map<string, PreparedValue>();
  for (const value of values) {
    const ref = value.value.raw_ref;
    if (ref === null) continue;
    if (candidates.has(ref)) throw new Error('В батче повторяется ссылка на подготовленное значение.');
    candidates.set(ref, value);
  }

  const linked = new Map<string, VaultRecord>();
  const remaining: JsonValue[] = [event.data];
  for (let node = remaining.pop(); node !== undefined; node = remaining.pop()) {
    if (node === null || typeof node !== 'object') continue;
    if (!Array.isArray(node) && typeof node.raw_ref === 'string' && isValueRef(node)) {
      const ref = node.raw_ref;
      const candidate = candidates.get(ref);
      if (!candidate || candidate.value.hash !== node.hash
        || candidate.value.class !== node.class || candidate.value.len !== node.len
        || !sameJson(candidate.value.origin, node.origin)) {
        throw new Error('В событии есть ссылка на неподготовленное значение vault.');
      }
      if (!linked.has(ref)) {
        const row = staged.get(candidate);
        if (!row) throw new Error('Подготовленное значение vault недоступно.');
        linked.set(ref, { ...row, session: event.session });
      }
    }
    for (const nested of Object.values(node)) {
      if (nested !== null && typeof nested === 'object') remaining.push(nested);
    }
  }
  if (linked.size !== candidates.size) throw new Error('У подготовленного значения vault нет ссылки в событии.');
  return [...linked.values()];
}

async function latestSeq(events: IDBObjectStore, session: string): Promise<number> {
  const cursor = await requestResult(events.index(INDEXES.bySessionSeq).openKeyCursor(sessionRange(session), 'prev'));
  if (!cursor) return 0;
  const key = cursor.key;
  if (!Array.isArray(key) || typeof key[1] !== 'number') throw new Error('Индекс seq повреждён.');
  return key[1];
}

function hasLegacyRawPurgeMarker(events: IDBObjectStore, session: string): Promise<boolean> {
  const range = IDBKeyRange.bound([session, 'dropped', 0], [session, 'dropped', LAST_SEQ]);
  return new Promise((resolve, reject) => {
    const request = events.index(INDEXES.bySessionTypeSeq).openCursor(range, 'next');
    request.addEventListener('error', () => reject(request.error), { once: true });
    request.addEventListener('success', () => {
      const cursor = request.result;
      if (!cursor) {
        resolve(false);
        return;
      }
      const event = cursor.value as TraceEvent;
      if (event.data.kind === 'vault.raw.purged') {
        resolve(true);
        return;
      }
      cursor.continue();
    });
  });
}

function newest<T = TraceEvent>(index: IDBIndex, range: IDBKeyRange, limit: number): Promise<T[]> {
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_PAGE_SIZE) throw new RangeError('Некорректный предел чтения.');
  // В Chromium 141+ для страницы в обратном порядке хватает одного запроса.
  // В более ранних версиях getAll игнорирует направление, поэтому там нужен курсор.
  const batch = index as IDBIndex & {
    getAllRecords?(options: { query: IDBKeyRange; count: number; direction: 'prev' }): IDBRequest<{ value: T }[]>;
  };
  if (batch.getAllRecords) {
    return requestResult(batch.getAllRecords({ query: range, count: limit, direction: 'prev' }))
      .then((rows) => rows.map(({ value }) => value));
  }
  return new Promise((resolve, reject) => {
    const result: T[] = [];
    const request = index.openCursor(range, 'prev');
    request.addEventListener('error', () => reject(request.error), { once: true });
    request.addEventListener('success', () => {
      const cursor = request.result;
      if (cursor) result.push(cursor.value as T);
      if (!cursor || result.length === limit) resolve(result);
      else cursor.continue();
    });
  });
}

function normalizeGoal(value: string): string {
  return value.trim().toLowerCase().replaceAll('ё', 'е');
}

async function historyPage(tx: IDBTransaction, { cursor, limit = 50, process, query = '' }: HistoryOptions): Promise<HistoryPage> {
  if (!Number.isInteger(limit) || limit < 1 || limit > 100
    || typeof query !== 'string' || query.length > 180
    || (process !== undefined && !isUuidV7(process))
    || (cursor != null && (!Number.isSafeInteger(cursor.ts) || cursor.ts < 0 || !isUuidV7(cursor.id)))) {
    throw new RangeError('Некорректная страница истории.');
  }
  const events = tx.objectStore(STORES.events);
  const stops = events.index(INDEXES.bySessionTypeSeq);
  const prefix = process ?? 'session.start';
  const search = normalizeGoal(query);
  const sessions: TraceEvent[] = [];
  // Запрашиваем ещё одну завершённую попытку, чтобы не предлагать пустую следующую страницу.
  while (sessions.length <= limit) {
    const range = IDBKeyRange.bound([prefix], cursor ? [prefix, cursor.ts, cursor.id] : [prefix, []], false, true);
    const size = search ? 100 : limit + 1 - sessions.length;
    const starts = process === undefined
      ? await newest(events.index(INDEXES.byTypeTime), range, size)
      : await Promise.all((await newest<{ id: string }>(tx.objectStore(STORES.starts).index(INDEXES.byProcessTime), range, size))
        .map(({ id }) => requestResult(events.get(id)) as Promise<TraceEvent>));
    const matching = search ? starts.filter(({ data }) =>
      typeof data.goal === 'string' && normalizeGoal(data.goal).includes(search)) : starts;
    const completed = await Promise.all(matching.map(({ session }) =>
      requestResult(stops.getKey(IDBKeyRange.bound([session, 'session.stop'], [session, 'session.stop', LAST_SEQ])))));
    sessions.push(...matching.filter((_, i) => completed[i] !== undefined));
    if (starts.length < size) break;
    cursor = starts.at(-1)!;
  }
  if (sessions.length <= limit) return { sessions, nextCursor: null };
  sessions.length = limit;
  const { ts, id } = sessions.at(-1)!;
  return { sessions, nextCursor: { ts, id } };
}

export function createEventLog(db: IDBDatabase, staged: StagedVault): EventLog {
  const log: EventLog = {
    async append(items, options) {
      if (items.length === 0 && !options) return [];
      const checkpoint = options ? structuredClone(options.checkpoint) : undefined;
      if (checkpoint !== undefined && checkpoint !== null && !isJsonObject(checkpoint)) {
        throw new TypeError('Некорректное состояние записи.');
      }
      const snapshot = items.map(({ event, values = [] }) => {
        if (!isEventDraft(event)) throw new TypeError('Батч содержит некорректное событие.');
        return { event: structuredClone(event), values: [...values] };
      });

      const stores: string[] = [STORES.events, STORES.vault, STORES.settings];
      if (snapshot.some(({ event }) => event.type === 'session.start')) stores.push(STORES.starts);
      const receipts = await transaction(db, stores, 'readwrite', async (tx) => {
        const events = tx.objectStore(STORES.events);
        const vault = tx.objectStore(STORES.vault);
        const settings = tx.objectStore(STORES.settings);
        const ids = [...new Set(snapshot.map(({ event }) => event.id))];
        const [encrypted, entries] = await Promise.all([
          requestResult(settings.get(ENCRYPTION_SETTING)).then((value) => value === true),
          Promise.all(ids.map((id) => requestResult(events.get(id)) as Promise<TraceEvent | undefined>)),
        ]);
        const known = new Map(ids.map((id, index) => [id, entries[index]]));
        const sequences = new Map<string, number>();
        const purgedSessions = new Map<string, boolean>();
        const purgedLosses = new Map<string, { count: number; position: EventPosition }>();
        const result: AppendReceipt[] = [];
        const recordPurgeLoss = (session: string): void => {
          const loss = purgedLosses.get(session);
          if (!loss) return;
          const marker = makeDroppedEvent(loss.position, { count: loss.count, kind: 'vault.raw.purged.late' });
          const seq = nextSeq(sequences.get(session)!);
          events.add({ ...marker, seq });
          sequences.set(session, seq);
          purgedLosses.delete(session);
        };

        for (const { event, values } of snapshot) {
          const existing = known.get(event.id);
          if (existing) {
            const { seq, ...stored } = existing;
            if (!sameJson(stored, event)) throw new Error('Один ID соответствует разным событиям.');
            result.push({ id: event.id, seq, duplicate: true });
            continue;
          }

          // Граница восстановленного экспорта включает потери этого батча.
          if (event.type === 'session.recovered') recordPurgeLoss(event.session);
          const rawRows = collectVaultRows(event, values, staged);
          let purged = purgedSessions.get(event.session);
          if (rawRows.length && purged === undefined) {
            const settingKey = RAW_PURGED_SESSION_PREFIX + event.session;
            const state = await requestResult(settings.get(settingKey));
            const isPurged = state === true || state === false
              ? state : await hasLegacyRawPurgeMarker(events, event.session);
            if (state !== true && state !== false) {
              // Старые версии сохраняли только dropped marker, без отдельного tombstone.
              settings.put(isPurged, settingKey);
            }
            purged = isPurged;
            purgedSessions.set(event.session, isPurged);
          }
          if (purged && rawRows.length) {
            const loss = purgedLosses.get(event.session) ?? { count: 0, position: event };
            loss.count += rawRows.length;
            purgedLosses.set(event.session, loss);
          } else {
            for (const row of rawRows) {
              if (encrypted && row.payload.mode === 'plain') {
                throw new Error('Режим vault изменился. Подготовьте значения батча заново.');
              }
              vault.add(row);
            }
          }
          const previous = sequences.get(event.session) ?? await latestSeq(events, event.session);
          const seq = nextSeq(previous);
          const stored = { ...event, seq };
          events.add(stored);
          if (event.type === 'session.start') indexStart(tx.objectStore(STORES.starts), event);
          if (event.type === 'session.stop' || event.type === 'session.recovered') settings.put(event.id, HISTORY_VERSION);
          known.set(event.id, stored);
          sequences.set(event.session, seq);
          result.push({ id: event.id, seq, duplicate: false });
        }
        for (const session of purgedLosses.keys()) recordPurgeLoss(session);
        if (checkpoint !== undefined) settings.put(checkpoint, CHECKPOINT);
        // Записи ставятся в очередь без отдельных round trip. ACK ждёт завершения всей транзакции.
        return result;
      });

      for (const { values } of snapshot) {
        for (const value of values) staged.delete(value);
      }
      return receipts;
    },

    async readSession(session, options = {}) {
      assertSession(session);
      const { afterSeq = -1, limit = DEFAULT_PAGE_SIZE, type, maxBytes } = options;
      if (!Number.isSafeInteger(afterSeq) || afterSeq < -1 || !Number.isSafeInteger(limit)
        || limit < 1 || limit > MAX_PAGE_SIZE || (maxBytes !== undefined && (!Number.isSafeInteger(maxBytes) || maxBytes < 1))) {
        throw new RangeError('Некорректная страница журнала.');
      }
      if (afterSeq === LAST_SEQ) return [];
      return transaction(db, [STORES.events], 'readonly', async (tx) => {
        const events = tx.objectStore(STORES.events);
        const index = events.index(type === undefined ? INDEXES.bySessionSeq : INDEXES.bySessionTypeSeq);
        const range = type === undefined ? sessionRange(session, afterSeq)
          : IDBKeyRange.bound([session, type, afterSeq], [session, type, LAST_SEQ], true);
        if (maxBytes === undefined) return await requestResult(index.getAll(range, limit)) as TraceEvent[];
        const encoder = new TextEncoder();
        return new Promise<TraceEvent[]>((resolve, reject) => {
          const page: TraceEvent[] = [];
          let bytes = 0;
          const request = index.openCursor(range);
          request.addEventListener('error', () => reject(request.error), { once: true });
          request.addEventListener('success', () => {
            const cursor = request.result;
            if (!cursor) return resolve(page);
            const event = cursor.value as TraceEvent;
            bytes += encoder.encode(JSON.stringify(event)).length;
            if (page.length && bytes > maxBytes) return resolve(page);
            page.push(event);
            if (page.length === limit || bytes >= maxBytes) resolve(page);
            else cursor.continue();
          });
        });
      });
    },

    async get(id) {
      return transaction(db, [STORES.events], 'readonly', async (tx) =>
        (await requestResult(tx.objectStore(STORES.events).get(id)) as TraceEvent | undefined) ?? null,
      );
    },

    async getMany(ids) {
      if (!ids.length) return [];
      return transaction(db, [STORES.events], 'readonly', async (tx) => {
        const events = tx.objectStore(STORES.events);
        return Promise.all(ids.map(async (id) => (await requestResult(events.get(id)) as TraceEvent | undefined) ?? null));
      });
    },

    async recent(session, limit, type) {
      assertSession(session);
      if (!Number.isInteger(limit) || limit < 1 || limit > MAX_PAGE_SIZE) throw new RangeError('Некорректный предел чтения.');
      return transaction(db, [STORES.events], 'readonly', async (tx) => {
        const events = tx.objectStore(STORES.events);
        if (type !== undefined) {
          return newest(events.index(INDEXES.bySessionTypeSeq), IDBKeyRange.bound([session, type, 0], [session, type, LAST_SEQ]), limit);
        }
        const last = await latestSeq(events, session);
        const index = events.index(INDEXES.bySessionSeq);
        const page = await requestResult(index.getAll(sessionRange(session, Math.max(-1, last - limit)), limit)) as TraceEvent[];
        return page.length < limit && last >= limit ? newest(index, sessionRange(session), limit) : page.reverse();
      });
    },

    async sessions(limit = 50) {
      const type = 'session.start';
      return transaction(db, [STORES.events], 'readonly', async (tx) => newest(
        tx.objectStore(STORES.events).index(INDEXES.byTypeTime), IDBKeyRange.bound([type, 0], [type, LAST_SEQ, '\uffff']), limit,
      ));
    },

    async history(options = {}) {
      return transaction(db, [STORES.events, STORES.starts], 'readonly', (tx) => historyPage(tx, options));
    },

    async statusSettings() {
      return transaction(db, [STORES.settings], 'readonly', async (tx) => {
        const settings = tx.objectStore(STORES.settings);
        const [version, encryption] = await Promise.all([
          requestResult(settings.get(HISTORY_VERSION)), requestResult(settings.get(ENCRYPTION_SETTING)),
        ]);
        return { historyVersion: typeof version === 'string' ? version : '', encryption: encryption === true };
      });
    },

    async lastTake(process) {
      assertSession(process);
      return transaction(db, [STORES.starts], 'readonly', async (tx) => {
        const index = tx.objectStore(STORES.starts).index(INDEXES.byProcessTake);
        const range = IDBKeyRange.bound([process], [process, []]);
        const last = await requestResult(index.openCursor(range, 'prev'));
        return last ? (last.value as { take: number }).take : null;
      });
    },

    async checkpoint() {
      return transaction(db, [STORES.settings], 'readonly', async (tx) => {
        const value = await requestResult(tx.objectStore(STORES.settings).get(CHECKPOINT)) as unknown;
        if (value === undefined || value === null) return null;
        if (!isJsonObject(value)) throw new TypeError('Состояние записи повреждено.');
        return value;
      });
    },
  };
  return Object.freeze(log);
}

export async function purgeSessionRaw(db: IDBDatabase, session: string): Promise<number> {
  assertSession(session);
  return transaction(db, [STORES.events, STORES.vault, STORES.settings], 'readwrite', async (tx) => {
    const vault = tx.objectStore(STORES.vault);
    const settings = tx.objectStore(STORES.settings);
    await requestResult(settings.put(true, RAW_PURGED_SESSION_PREFIX + session));
    const range = IDBKeyRange.bound([session, ''], [session, '\uffff']);
    const count = await requestResult(vault.count(range));
    if (count === 0) return 0;
    const events = tx.objectStore(STORES.events);
    const cursor = await requestResult(events.index(INDEXES.bySessionSeq).openCursor(sessionRange(session), 'prev'));
    if (!cursor) throw new Error('Для записей vault отсутствует сессия.');
    const last = cursor.value as TraceEvent;
    const marker = makeDroppedEvent(last, { count, kind: 'vault.raw.purged' });
    await requestResult(vault.delete(range));
    await requestResult(events.add({ ...marker, seq: nextSeq(last.seq) }));
    settings.put(marker.id, HISTORY_VERSION);
    return count;
  });
}
