import { isUuidV7, isValueRef } from '../schema/events.js';
import type { EventOrigin, JsonValue, ValueRef } from '../schema/events.js';
import { ENCRYPTION_SETTING, INDEXES, requestResult, STORES, transaction } from './db.js';
import { classifyValue } from './privacy.js';
import type { ValueContext } from './privacy.js';

const HMAC_KEY = 'vault.hmacKey';
const AES_KEY = 'vault.aesKey';
const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });

type VaultPayload =
  | { readonly mode: 'plain'; readonly text: string }
  | { readonly mode: 'aes-gcm'; readonly iv: Uint8Array<ArrayBuffer>; readonly ciphertext: ArrayBuffer };

export interface VaultRecord {
  readonly ref: string;
  readonly session: string;
  readonly payload: VaultPayload;
}

export interface RawValueInput {
  /** Постоянный UUIDv7 этого значения, повторно используемый при доставке. */
  readonly id: string;
  readonly raw: string;
  readonly origin: EventOrigin;
  readonly context?: ValueContext;
  readonly retainRaw?: boolean;
}

export interface PreparedValue {
  readonly value: Readonly<ValueRef>;
}

export interface Vault {
  prepareValue(input: RawValueInput, resolveOrigin?: (hash: string) => EventOrigin | null): Promise<PreparedValue>;
  hasRaw(session: string, ref?: string): Promise<boolean>;
  availableRefs(session: string, refs: readonly string[]): Promise<ReadonlySet<string>>;
  readRaw(ref: string): Promise<string | null>;
  setEncryption(enabled: boolean): Promise<void>;
  encryptionEnabled(): Promise<boolean>;
  purge(session: string): Promise<number>;
}

export interface StagedVault {
  get(prepared: PreparedValue): Omit<VaultRecord, 'session'> | undefined;
  delete(prepared: PreparedValue): void;
}

async function readSetting<T>(db: IDBDatabase, name: string): Promise<T | undefined> {
  return transaction(db, [STORES.settings], 'readonly', async (tx) =>
    await requestResult(tx.objectStore(STORES.settings).get(name)) as T | undefined,
  );
}

async function persistentKey(db: IDBDatabase, name: string): Promise<CryptoKey> {
  const existing = await readSetting<CryptoKey>(db, name);
  if (existing) return existing;
  const proposed = name === HMAC_KEY
    ? await crypto.subtle.generateKey({ name: 'HMAC', hash: 'SHA-256', length: 256 }, false, ['sign'])
    : await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);

  return transaction(db, [STORES.settings], 'readwrite', async (tx) => {
    const settings = tx.objectStore(STORES.settings);
    const winner = await requestResult(settings.get(name)) as CryptoKey | undefined;
    if (winner) return winner;
    await requestResult(settings.add(proposed, name));
    return proposed;
  });
}

function toHex(buffer: ArrayBuffer): string {
  let hex = '';
  for (const byte of new Uint8Array(buffer)) hex += byte.toString(16).padStart(2, '0');
  return hex;
}

function freezeJson(value: JsonValue): void {
  if (value === null || typeof value !== 'object') return;
  for (const member of Object.values(value)) freezeJson(member);
  Object.freeze(value);
}

function assertRawRef(ref: string): void {
  if (!ref.startsWith('vault:') || !isUuidV7(ref.slice(6))) {
    throw new TypeError('Некорректная ссылка на vault.');
  }
}

export function createVault(
  db: IDBDatabase,
  purge: (session: string) => Promise<number>,
): { readonly vault: Vault; readonly staged: StagedVault } {
  const staged = new WeakMap<PreparedValue, Omit<VaultRecord, 'session'>>();
  // Ключи установки постоянны. Режим шифрования и запрет после очистки проверяются отдельно.
  const keys = new Map<string, Promise<CryptoKey>>();
  function keyFor(name: string): Promise<CryptoKey> {
    const pending = keys.get(name);
    if (pending) return pending;
    const loaded = persistentKey(db, name).catch((error: unknown) => {
      keys.delete(name);
      throw error;
    });
    keys.set(name, loaded);
    return loaded;
  }

  const vault: Vault = {
    async prepareValue(input, resolveOrigin) {
      const { id, raw, origin, context } = input;
      if (!isUuidV7(id) || typeof raw !== 'string') throw new TypeError('Некорректный ввод для vault.');
      const originSnapshot = structuredClone(origin);
      const classification = classifyValue(raw, context);
      const ref = classification.retainRaw && input.retainRaw !== false ? 'vault:' + id : null;
      // JSON-строка сохраняет отдельные суррогатные единицы UTF-16.
      const encoded = encoder.encode(JSON.stringify(raw));
      const key = await keyFor(HMAC_KEY);
      const signature = await crypto.subtle.sign('HMAC', key, encoded);
      const hash: ValueRef['hash'] = `hmac:${toHex(signature)}`;
      const resolved = resolveOrigin?.(hash);
      const value: ValueRef = {
        raw_ref: ref,
        hash,
        class: classification.class,
        len: raw.length,
        origin: resolved ? structuredClone(resolved) : originSnapshot,
      };
      if (!isValueRef(value)) throw new TypeError('Некорректное происхождение значения.');
      freezeJson(value.origin);
      const prepared = Object.freeze({ value: Object.freeze(value) });
      if (ref === null) return prepared;

      let payload: VaultPayload;
      if (await readSetting<boolean>(db, ENCRYPTION_SETTING)) {
        const iv = crypto.getRandomValues(new Uint8Array(12));
        const aesKey = await keyFor(AES_KEY);
        const ciphertext = await crypto.subtle.encrypt(
          { name: 'AES-GCM', iv, additionalData: encoder.encode(ref) },
          aesKey,
          encoded,
        );
        payload = { mode: 'aes-gcm', iv, ciphertext };
      } else {
        payload = { mode: 'plain', text: raw };
      }
      staged.set(prepared, { ref, payload });
      return prepared;
    },

    async hasRaw(session, ref) {
      if (ref !== undefined) assertRawRef(ref);
      const key = ref === undefined ? IDBKeyRange.bound([session, ''], [session, '\uffff']) : [session, ref];
      return transaction(db, [STORES.vault], 'readonly', async (tx) =>
        (await requestResult(tx.objectStore(STORES.vault).getKey(key))) !== undefined);
    },

    async availableRefs(session, refs) {
      const unique = [...new Set(refs)];
      if (!unique.length) return new Set();
      return transaction(db, [STORES.vault], 'readonly', async (tx) => {
        const store = tx.objectStore(STORES.vault);
        const keys = await Promise.all(unique.map((ref) => requestResult(store.getKey([session, ref]))));
        return new Set(unique.filter((_ref, index) => keys[index] !== undefined));
      });
    },

    async readRaw(ref) {
      assertRawRef(ref);
      const record = await transaction(db, [STORES.vault], 'readonly', async (tx) =>
        await requestResult(tx.objectStore(STORES.vault).index(INDEXES.byRawRef).get(ref)) as VaultRecord | undefined,
      );
      if (!record) return null;
      const { payload } = record;
      if (payload.mode === 'plain') return payload.text;
      const key = await readSetting<CryptoKey>(db, AES_KEY);
      if (!key) throw new Error('Ключ vault недоступен.');
      const decrypted = await crypto.subtle.decrypt(
        { name: 'AES-GCM', iv: payload.iv, additionalData: encoder.encode(ref) },
        key,
        payload.ciphertext,
      );
      const raw: unknown = JSON.parse(decoder.decode(decrypted));
      if (typeof raw !== 'string') throw new Error('Запись vault повреждена.');
      return raw;
    },

    async setEncryption(enabled) {
      if (typeof enabled !== 'boolean') throw new TypeError('Некорректный режим шифрования vault.');
      await transaction(db, [STORES.settings], 'readwrite', async (tx) => {
        await requestResult(tx.objectStore(STORES.settings).put(enabled, ENCRYPTION_SETTING));
      });
    },

    async encryptionEnabled() {
      return (await readSetting<boolean>(db, ENCRYPTION_SETTING)) === true;
    },

    purge,
  };

  return {
    vault: Object.freeze(vault),
    staged: { get: (value) => staged.get(value), delete: (value) => { staged.delete(value); } },
  };
}
