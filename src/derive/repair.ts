import { CAPTURE_LIMITS } from '../core/budget.js';
import { isElementFingerprint, isJsonValue, isTraceEvent, isUuidV7 } from '../schema/events.js';
import type { JsonObject, JsonValue, TraceEvent } from '../schema/events.js';
import { byteSize, jsonObject, stableJson } from './json.js';
import { redact, redactEvent } from './redact.js';

const uuidV7Pattern = '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-7[0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}$';
const jsonValueSchema: JsonObject = {
  anyOf: [
    { type: 'null' },
    { type: 'boolean' },
    { type: 'number' },
    { type: 'string' },
    { type: 'array', items: { $ref: '#/$defs/jsonValue' } },
    { type: 'object', additionalProperties: { $ref: '#/$defs/jsonValue' } },
  ],
};

/** Входной контракт отчёта внешнего запуска для подготовки локальной починки. */
export const repairSchema: JsonObject = {
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  $id: 'https://tracepack.local/schema/repair.schema.json',
  title: 'Tracepack repair report',
  type: 'object',
  required: ['step', 'expected', 'actual', 'network'],
  additionalProperties: false,
  properties: {
    step: { type: 'string', pattern: uuidV7Pattern },
    expected: { $ref: '#/$defs/jsonValue' },
    actual: { $ref: '#/$defs/jsonValue' },
    network: { type: 'array', items: { $ref: '#/$defs/networkObservation' } },
  },
  $defs: {
    jsonValue: jsonValueSchema,
    networkObservation: {
      type: 'object',
      required: ['method', 'url', 'status'],
      additionalProperties: false,
      properties: {
        method: { type: 'string', minLength: 1 },
        url: { type: 'string', minLength: 1 },
        status: { anyOf: [{ type: 'null' }, { type: 'integer', minimum: 100, maximum: 599 }] },
        shape: { $ref: '#/$defs/jsonValue' },
      },
    },
  },
};

interface NetworkObservation extends JsonObject {
  method: string;
  url: string;
  status: number | null;
}

interface RepairReport extends JsonObject {
  step: string;
  expected: JsonValue;
  actual: JsonValue;
  network: NetworkObservation[];
}

const actionTypes = new Set([
  'navigate', 'click', 'input', 'select', 'key', 'submit', 'clipboard.copy', 'clipboard.cut',
  'clipboard.paste', 'tab.open', 'tab.activate', 'tab.close', 'upload', 'download', 'dialog', 'drag.drop',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function isRepairReport(value: unknown): value is RepairReport {
  if (!isRecord(value)) return false;
  const allowed = new Set(['step', 'expected', 'actual', 'network']);
  if (Object.keys(value).some((key) => !allowed.has(key))) return false;
  if (!isUuidV7(value.step) || !isJsonValue(value.expected) || !isJsonValue(value.actual) || !Array.isArray(value.network)) return false;
  return value.network.every((item: unknown) => {
    if (!isRecord(item) || Object.keys(item).some((key) => !['method', 'url', 'status', 'shape'].includes(key))) return false;
    return typeof item.method === 'string' && item.method.trim().length > 0
      && typeof item.url === 'string' && item.url.trim().length > 0
      && (item.status === null || (Number.isSafeInteger(item.status) && typeof item.status === 'number' && item.status >= 100 && item.status <= 599))
      && (!Object.hasOwn(item, 'shape') || isJsonValue(item.shape));
  });
}

function compactValue(value: JsonValue, state: { truncated: boolean }, depth = 0, maxKeys = 6): JsonValue {
  if (typeof value === 'string') {
    const chars = Array.from(value);
    if (chars.length <= 112 && byteSize(value) <= 384) return value;
    state.truncated = true;
    let result = '';
    for (const char of chars) {
      if (byteSize(result + char + '…') > 380) break;
      result += char;
    }
    return result + '…';
  }
  if (value === null || typeof value !== 'object') return value;
  if (depth >= 4) {
    state.truncated = true;
    return Array.isArray(value) ? '[array truncated]' : '[object truncated]';
  }
  if (Array.isArray(value)) {
    const kept = value.slice(0, 6).map((item) => compactValue(item, state, depth + 1));
    if (value.length > kept.length) state.truncated = true;
    return kept;
  }
  const keys = Object.keys(value).sort();
  const result: Record<string, JsonValue> = {};
  for (const key of keys.slice(0, maxKeys)) {
    const shortKey = Array.from(key).slice(0, 48).join('');
    if (shortKey !== key) state.truncated = true;
    result[shortKey] = compactValue(value[key]!, state, depth + 1);
  }
  if (keys.length > maxKeys) state.truncated = true;
  return result;
}

function compactLocator(event: TraceEvent | undefined, truncation: { truncated: boolean }): JsonValue | null {
  if (!event) return null;
  const element = jsonObject(event.data.element);
  if (!element || !isElementFingerprint(element)) return null;
  if (element.anchors.length > 4 || element.candidates.length > 4 || element.shadow.length > 4 || element.frame_chain.length > 4) {
    truncation.truncated = true;
  }
  const locator: JsonObject = {
    fp: element.fp,
    tag: element.tag,
    role: element.role,
    name: element.name,
    path: element.path,
    anchors: element.anchors.slice(0, 4),
    candidates: element.candidates.slice(0, 4),
    shadow: element.shadow.slice(0, 4),
    frame_chain: element.frame_chain.slice(0, 4),
  };
  return compactValue(redact(locator), truncation, 0, 10);
}

function actionLink(event: TraceEvent): JsonObject {
  const element = jsonObject(event.data.element);
  const link: JsonObject = {
    id: event.id,
    type: event.type,
    tab: event.tab,
  };
  if (element && isElementFingerprint(element)) {
    link.fp = element.fp;
  }
  return link;
}

function sortedLog(log: readonly TraceEvent[]): TraceEvent[] {
  const events = log.map((event) => {
    if (!isTraceEvent(event)) throw new TypeError('Лог содержит событие с неверным конвертом.');
    return redactEvent(event);
  });
  const ids = new Set<string>();
  for (const event of events) {
    if (ids.has(event.id)) throw new TypeError('Лог содержит повторный ID события.');
    ids.add(event.id);
  }
  return events.sort((left, right) => left.take - right.take
    || (left.session < right.session ? -1 : left.session > right.session ? 1 : 0)
    || left.seq - right.seq);
}

function renderPayload(payload: JsonObject): string {
  return stableJson(payload);
}

/** Создаёт ограниченный JSON-артефакт для анализа дефекта без replay и сетевых действий. */
export function repairBundle(log: readonly TraceEvent[], report: unknown): string {
  if (!isRepairReport(report)) throw new TypeError('Отчёт починки не соответствует repairSchema.');
  const events = sortedLog(log);
  const byId = new Map(events.map((event) => [event.id, event]));
  let failed = byId.get(report.step);
  let linkedAction: TraceEvent | undefined;
  if (failed?.type === 'state' && typeof failed.data.step === 'string') linkedAction = byId.get(failed.data.step);
  if (!failed) {
    failed = events.find((event) => event.type === 'state' && event.data.step === report.step);
    if (failed) linkedAction = byId.get(report.step);
  }
  if (!failed) throw new RangeError('Шаг отчёта отсутствует в переданном логе.');
  const action = linkedAction ?? failed;
  const failedIndex = events.findIndex((event) => event.id === failed!.id);
  const prior = events.slice(0, failedIndex).filter((event) => actionTypes.has(event.type)
    && event.session === action.session && event.take === action.take && event.id !== action.id);
  const priorNetwork = events.slice(0, failedIndex).filter((event) => event.type === 'net'
    && event.session === action.session && event.take === action.take
    && (jsonObject(event.data.initiator)?.event === action.id || event.tab === action.tab));
  const truncation = {
    truncated: prior.length > 6 || report.network.length > 6 || priorNetwork.length > 4,
  };
  const actionLinks = prior.slice(-6).map((event) => compactValue(redact(actionLink(event)), truncation) as JsonObject);
  const reportNetwork = report.network.slice(-6).map((item) => compactValue(redact(item), truncation) as JsonObject);
  const loggedNetwork = priorNetwork.slice(-4).map((event) => event.id);
  const context: JsonObject = {
    session: compactValue(action.session, truncation),
    take: action.take,
    tab: action.tab,
    window: action.window,
    frame: compactValue(action.frame, truncation),
    nav: compactValue(action.nav, truncation),
    ts: action.ts,
  };
  const expected = compactValue(redact(report.expected), truncation);
  const actual = compactValue(redact(report.actual), truncation);
  const payload: JsonObject = {
    step: report.step,
    type: action.type,
    context,
    locator: compactLocator(action, truncation),
    expected,
    actual,
    network: reportNetwork,
    network_events: loggedNetwork,
    actions: actionLinks,
    truncated: truncation.truncated,
  };

  const fit = (): string => renderPayload(payload);
  let output = fit();
  if (byteSize(output) > CAPTURE_LIMITS.repairBytes) {
    payload.truncated = true;
    const actions = payload.actions as JsonValue[];
    while (byteSize(output) > CAPTURE_LIMITS.repairBytes && actions.length > 0) {
      actions.shift();
      output = fit();
    }
    const netEvents = payload.network_events as JsonValue[];
    while (byteSize(output) > CAPTURE_LIMITS.repairBytes && netEvents.length > 0) {
      netEvents.shift();
      output = fit();
    }
    const networks = payload.network as JsonValue[];
    while (byteSize(output) > CAPTURE_LIMITS.repairBytes && networks.length > 1) {
      networks.shift();
      output = fit();
    }
    if (byteSize(output) > CAPTURE_LIMITS.repairBytes && networks.length > 0) {
      const first = jsonObject(networks[0]);
      if (first && Object.hasOwn(first, 'shape')) delete first.shape;
      output = fit();
    }
    const locator = jsonObject(payload.locator);
    if (byteSize(output) > CAPTURE_LIMITS.repairBytes && locator) {
      locator.candidates = Array.isArray(locator.candidates) ? locator.candidates.slice(0, 1) : [];
      locator.anchors = Array.isArray(locator.anchors) ? locator.anchors.slice(0, 1) : [];
      delete locator.shadow;
      output = fit();
    }
    if (byteSize(output) > CAPTURE_LIMITS.repairBytes) {
      const small = { truncated: true };
      payload.expected = compactValue(redact(report.expected), small);
      payload.actual = compactValue(redact(report.actual), small);
      output = fit();
    }
    if (byteSize(output) > CAPTURE_LIMITS.repairBytes) {
      payload.context = { session: action.session, tab: action.tab, frame: action.frame };
      const locatorValue = jsonObject(payload.locator);
      if (locatorValue) {
        delete locatorValue.name;
        delete locatorValue.path;
        delete locatorValue.anchors;
        delete locatorValue.candidates;
        delete locatorValue.frame_chain;
      }
      output = fit();
    }
    if (byteSize(output) > CAPTURE_LIMITS.repairBytes) {
      const reduceJson = (value: JsonValue, cap: number): JsonValue => {
        const state = { truncated: false };
        let result = compactValue(value, state);
        while (byteSize(stableJson(result)) > cap) {
          state.truncated = true;
          if (typeof result === 'string') result = Array.from(result).slice(0, Math.max(0, Math.floor(Array.from(result).length / 2))).join('');
          else if (Array.isArray(result)) result = result.slice(0, Math.max(0, Math.floor(result.length / 2)));
          else if (result !== null && typeof result === 'object') {
            const objectValue = result as Record<string, JsonValue>;
            const keys = Object.keys(objectValue);
            result = Object.fromEntries(keys.slice(0, Math.max(0, Math.floor(keys.length / 2))).map((key) => [key, objectValue[key]!])) as JsonObject;
          } else break;
        }
        return result;
      };
      payload.expected = reduceJson(redact(report.expected), 192);
      payload.actual = reduceJson(redact(report.actual), 192);
      output = fit();
    }
    if (byteSize(output) > CAPTURE_LIMITS.repairBytes) throw new RangeError('Не удалось ограничить repair bundle 2048 байтами.');
  }
  return output;
}

export const repair_bundle = repairBundle;
