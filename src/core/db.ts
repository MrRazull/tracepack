export const DATABASE_NAME = 'tracepack';
const DATABASE_VERSION = 3;

export const STORES = { events: 'events', vault: 'vault', settings: 'settings', starts: 'starts' } as const;
export const INDEXES = {
  bySessionSeq: 'bySessionSeq', bySessionTypeSeq: 'bySessionTypeSeq', byTypeTime: 'byTypeTime', byRawRef: 'byRawRef',
  byProcessTime: 'byProcessTime', byProcessTake: 'byProcessTake',
} as const;

export const ENCRYPTION_SETTING = 'vault.encryptNew';
export const RAW_PURGED_SESSION_PREFIX = 'vault.rawPurged:';

// Два индекса нужны только для начал попыток. Индексировать каждый клик и сетевой запрос дорого.
export function indexStart(starts: IDBObjectStore, { id, process, take, ts }: {
  id: string; process: string; take: number; ts: number;
}): void {
  starts.add({ id, process, take, ts });
}

export function requestResult<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.addEventListener('success', () => resolve(request.result), { once: true });
    request.addEventListener('error', () => reject(request.error), { once: true });
  });
}

export async function transaction<T>(
  db: IDBDatabase,
  stores: readonly string[],
  mode: 'readonly' | 'readwrite',
  run: (tx: IDBTransaction) => Promise<T>,
): Promise<T> {
  const options: IDBTransactionOptions | undefined = mode === 'readwrite' ? { durability: 'strict' } : undefined;
  const tx = db.transaction([...stores], mode, options);
  const done = new Promise<void>((resolve, reject) => {
    tx.addEventListener('complete', () => resolve(), { once: true });
    tx.addEventListener('abort', () => reject(tx.error ?? new Error('Транзакция прервана.')), { once: true });
  });
  void done.catch(() => undefined);

  try {
    const result = await run(tx);
    await done;
    return result;
  } catch (error) {
    // Запрос IndexedDB мог уже прервать транзакцию.
    try {
      tx.abort();
    } catch {
      // Транзакция уже завершена.
    }
    await done.catch(() => undefined);
    throw error;
  }
}

export async function openDatabase(): Promise<IDBDatabase> {
  if (globalThis.location?.protocol !== 'chrome-extension:') {
    throw new Error('IndexedDB Tracepack доступна только в контексте расширения.');
  }

  const request = indexedDB.open(DATABASE_NAME, DATABASE_VERSION);
  request.addEventListener('upgradeneeded', ({ oldVersion }) => {
    const db = request.result;
    if (oldVersion < 1) {
      const events = db.createObjectStore(STORES.events, { keyPath: 'id' });
      events.createIndex(INDEXES.bySessionSeq, ['session', 'seq'], { unique: true });
      const vault = db.createObjectStore(STORES.vault, { keyPath: ['session', 'ref'] });
      vault.createIndex(INDEXES.byRawRef, 'ref', { unique: true });
      db.createObjectStore(STORES.settings);
    }
    if (oldVersion < 2) {
      const events = request.transaction!.objectStore(STORES.events);
      events.createIndex(INDEXES.bySessionTypeSeq, ['session', 'type', 'seq']);
      events.createIndex(INDEXES.byTypeTime, ['type', 'ts', 'id']);
    }
    if (oldVersion < 3) {
      const starts = db.createObjectStore(STORES.starts, { keyPath: 'id' });
      starts.createIndex(INDEXES.byProcessTime, ['process', 'ts', 'id']);
      starts.createIndex(INDEXES.byProcessTake, ['process', 'take']);
      if (oldVersion > 0) {
        const index = request.transaction!.objectStore(STORES.events).index(INDEXES.byTypeTime);
        const scan = index.openCursor(IDBKeyRange.bound(['session.start'], ['session.start', []]));
        scan.addEventListener('success', () => {
          const cursor = scan.result;
          if (!cursor) return;
          indexStart(starts, cursor.value);
          cursor.continue();
        });
      }
    }
  }, { once: true });

  return new Promise((resolve, reject) => {
    let blocked = false;
    request.addEventListener('blocked', () => {
      blocked = true;
      reject(new Error('Другая версия Tracepack блокирует открытие базы.'));
    }, { once: true });
    request.addEventListener('error', () => reject(request.error), { once: true });
    request.addEventListener('success', () => {
      const db = request.result;
      if (blocked) {
        db.close();
        return;
      }
      db.addEventListener('versionchange', () => db.close());
      resolve(db);
    }, { once: true });
  });
}
