import { CAPTURE_LIMITS } from '../core/budget.js';
import { uuidv7 } from '../core/ids.js';
import { classifyValue } from '../core/privacy.js';
import { isNetworkCaptureState, isResponseHeaders, networkTransportEffect } from '../schema/events.js';
import type { JsonObject, JsonValue, NetworkCaptureState, ResponseHeaders } from '../schema/events.js';
import { isCredentialKey, safeText, safeUrl } from './privacy.js';
import type { LocalRecord, LocalValue } from './protocol.js';

export interface WireBody {
  text: string | null;
  type: string;
  truncated: boolean;
}

export interface WireNetwork {
  kind: 'fetch' | 'xhr' | 'debugger';
  method: string;
  url: string;
  status: number | null;
  started: number;
  duration: number;
  request: WireBody | null;
  response: WireBody | null;
  responseOutcome?: 'empty' | 'unavailable';
  requestUrlExact?: boolean;
  headers?: ResponseHeaders;
  headersAt?: number;
  redirected?: boolean;
  captureState?: NetworkCaptureState;
  losses: string[];
}

interface BodyShape {
  paths: string[];
  shape: JsonObject;
  text: string | null;
  leaves: { path: string; raw: string }[];
  truncated: boolean;
  status: 'json_null' | 'empty' | 'captured' | 'truncated' | 'unavailable';
}

interface BodyNode { clean: JsonValue; shape: JsonValue; omitted?: true; }

const encoder = new TextEncoder();
const bodyCap = CAPTURE_LIMITS.bodyBytes;

export const isTextBody = (type: string): boolean => /(?:json|x-www-form-urlencoded|^text\/plain\b)/i.test(type);

/** У ответа берём только MIME без параметров и длину. Списки заголовков, cookies и Location не копируем. */
export function responseHeaders(contentType: unknown, length: unknown): ResponseHeaders {
  const headers: ResponseHeaders = {};
  const type = typeof contentType === 'string' ? contentType.split(';', 1)[0]!.trim().toLowerCase() : '';
  if (type && safeText(type, 96) === type && isResponseHeaders({ 'content-type': type })) headers['content-type'] = type;
  if (typeof length === 'string' && /^\d{1,16}$/.test(length) && Number.isSafeInteger(Number(length))) {
    headers['content-length'] = Number(length);
  }
  return headers;
}

export function bodylessResponse(method: string, status: number | null): boolean {
  return status !== null && (method === 'HEAD' || [204, 205, 304].includes(status));
}

/** Проверяет, что нормализация и фильтрация сохранили полный HTTP-адрес. */
export function isExactRequestUrl(input: string, recordedUrl?: string, base?: string): boolean {
  try {
    const parsed = new URL(input, base);
    if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || parsed.username || parsed.password
      || parsed.hash || input.includes('#')) return false;
    const authority = parsed.href.match(/^https?:\/\/([^/?#]*)/i)?.[1] ?? '';
    if (authority.includes('@')) return false;
    const normalized = safeUrl(input, base);
    const complete = parsed.origin + parsed.pathname + parsed.search;
    return Boolean(normalized) && normalized === complete && (recordedUrl === undefined || normalized === recordedUrl);
  } catch {
    return false;
  }
}

export function textBody(text: string, type: string): WireBody {
  const truncated = text.length > bodyCap || encoder.encode(text).byteLength > bodyCap;
  return { text: truncated ? null : text, type, truncated };
}

export async function streamBody(stream: ReadableStream<Uint8Array> | null, type: string, signal?: AbortSignal): Promise<WireBody | null> {
  if (stream === null || !isTextBody(type)) return null;
  const reader = stream.getReader();
  const cancel = (): void => { void reader.cancel().catch(() => undefined); };
  signal?.addEventListener('abort', cancel, { once: true });
  if (signal?.aborted) cancel();
  const decoder = new TextDecoder();
  let text = '';
  let size = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) return signal?.aborted ? null : { text: text + decoder.decode(), type, truncated: false };
      size += chunk.value.byteLength;
      if (size > bodyCap) {
        cancel();
        return { text: null, type, truncated: true };
      }
      text += decoder.decode(chunk.value, { stream: true });
    }
  } finally {
    signal?.removeEventListener('abort', cancel);
    reader.releaseLock();
  }
}

function inspectBody(body: WireBody | null): BodyShape {
  const result: BodyShape = {
    paths: [], shape: {}, text: null, leaves: [], truncated: body?.truncated === true, status: 'unavailable',
  };
  if (!body) return result;
  if (body.truncated) result.status = 'truncated';
  if (body.text === null || !isTextBody(body.type)) return result;
  const observedEmpty = body.text.length === 0;
  let source: unknown = body.text;
  try {
    if (/json/i.test(body.type)) source = JSON.parse(body.text) as unknown;
    else if (/x-www-form-urlencoded/i.test(body.type)) source = formFields(body.text);
  } catch {
    // Сохраняем прежний маркер partial и различаем ошибку разбора и усечение в статусе.
    result.truncated = !observedEmpty;
    result.status = observedEmpty ? 'empty' : 'unavailable';
    return result;
  }

  return inspectValue(source, /json/i.test(body.type), observedEmpty, result);
}

function formFields(text: string): Record<string, string | string[]> {
  const fields = new Map<string, string | string[]>();
  for (const [name, value] of new URLSearchParams(text)) {
    const previous = fields.get(name);
    if (Array.isArray(previous)) previous.push(value);
    else fields.set(name, previous === undefined ? value : [previous, value]);
  }
  return Object.fromEntries(fields);
}

function inspectValue(source: unknown, json: boolean, observedEmpty: boolean, result: BodyShape): BodyShape {
  let remaining = 128;
  let fields = 128;
  let bytes = bodyCap;
  const omitted = (): BodyNode => {
    result.truncated = true;
    return { clean: null, shape: 'omitted', omitted: true };
  };
  const read = (value: unknown, path: string, jsonPath: string, key: string, depth: number): BodyNode => {
    remaining -= 1;
    if (remaining < 0 || depth > 8) return omitted();
    if (Array.isArray(value)) {
      const entries = [];
      for (let index = 0; index < Math.min(value.length, 12) && remaining > 0; index += 1) {
        const descriptor = Object.getOwnPropertyDescriptor(value, index);
        const entry = descriptor && 'value' in descriptor
          ? read(descriptor.value, path + '[]', jsonPath + '[' + index + ']', key, depth + 1) : omitted();
        if (entry.omitted) break;
        entries.push(entry);
      }
      if (entries.length !== value.length) result.truncated = true;
      return { clean: entries.map((entry) => entry.clean), shape: entries.length ? [entries[0]!.shape] : [] };
    }
    if (value !== null && typeof value === 'object') {
      const prototype = Object.getPrototypeOf(value);
      if (prototype !== Object.prototype && prototype !== null) return omitted();
      const children = [];
      for (const name in value) {
        if (--fields < 0 || remaining <= 0) { result.truncated = true; break; }
        const descriptor = Object.getOwnPropertyDescriptor(value, name);
        if (!descriptor || !('value' in descriptor) || name.length > 64 || isCredentialKey(name)
          || ['__proto__', 'constructor', 'prototype'].includes(name) || safeText(name, 64) !== name) {
          result.truncated = true;
          continue;
        }
        const property = /^[A-Za-z_$][\w$]*$/.test(name) ? '.' + name : '[' + JSON.stringify(name) + ']';
        const child = read(descriptor.value, path ? path + '.' + name : name, jsonPath + property, name, depth + 1);
        if (!child.omitted) children.push([name, child] as const);
      }
      return {
        clean: Object.fromEntries(children.map(([name, entry]) => [name, entry.clean])),
        shape: Object.fromEntries(children.map(([name, entry]) => [name, entry.shape])),
      };
    }
    if (value !== null && typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') return omitted();
    if (typeof value === 'number' && !Number.isFinite(value)) return omitted();
    const raw = String(value);
    if (raw.length > bytes) return omitted();
    bytes -= encoder.encode(raw).byteLength;
    if (bytes < 0) return omitted();
    const kind = value === null ? 'null' : typeof value;
    if (path && !result.paths.includes(path)) result.paths.push(path);
    const classification = classifyValue(raw, { surface: 'api', name: key });
    if (!classification.retainRaw || classification.class === 'secret') {
      result.truncated = true;
      return { clean: '[redacted]', shape: kind };
    }
    if (path && raw.length > 0 && raw !== '[redacted]' && value !== null) {
      if (raw.length <= 128 && result.leaves.length < 16) result.leaves.push({ path: jsonPath, raw });
      else result.truncated = true;
    }
    const clean = typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean' ? value : null;
    return { clean, shape: kind };
  };

  const root = read(source, '', '$', '', 0);
  if (root.omitted) { result.status = 'truncated'; return result; }
  const { clean, shape } = root;
  result.shape = shape && typeof shape === 'object' && !Array.isArray(shape) ? shape : { '$': shape };
  const stored = typeof clean === 'string' ? clean : JSON.stringify(clean);
  if (encoder.encode(stored).byteLength <= bodyCap) result.text = stored;
  else result.truncated = true;
  result.status = result.truncated ? 'truncated'
    : (json && source === null ? 'json_null' : observedEmpty ? 'empty' : 'captured');
  return result;
}

/** XHR возвращает null и при ошибке разбора JSON. Только ненулевой результат доступен как разобранное значение. */
export function xhrJsonBody(value: unknown): WireBody | null {
  if (value == null) return null;
  const snapshot = inspectValue(value, true, false, {
    paths: [], shape: {}, text: null, leaves: [], truncated: false, status: 'unavailable',
  });
  const text = typeof value === 'string' && snapshot.text !== null ? JSON.stringify(snapshot.text) : snapshot.text;
  if (text === null) return { text: null, truncated: true, type: 'application/json' };
  const body = textBody(text, 'application/json');
  return { ...body, truncated: snapshot.truncated || body.truncated };
}

function drop(kind: string, ts: number, net?: string): LocalRecord {
  return { id: uuidv7(), ts, type: 'dropped', data: { count: 1, kind, ...(net ? { net } : {}) } };
}

export function networkRecords(packet: WireNetwork): LocalRecord[] {
  const ts = Math.max(0, Math.round(packet.started + packet.duration));
  const url = safeUrl(packet.url);
  if (!url) return [drop('net.privacy', ts)];
  const id = uuidv7();
  const req = inspectBody(packet.request);
  const res = inspectBody(packet.status === null ? null : packet.response);
  const values: LocalValue[] = [];
  const addBody = (kind: 'req' | 'res', body: BodyShape): string | null => {
    if (body.text === null) return null;
    const ref = uuidv7();
    values.push({ id: ref, raw: body.text, path: ['body_values', kind], origin: { kind: 'unknown' }, context: { surface: 'api' } });
    return 'blob:' + ref;
  };
  const reqRef = addBody('req', req);
  const resRef = addBody('res', res);
  const sourceValues: JsonObject[] = res.leaves.map((leaf, index) => {
    values.push({
      id: uuidv7(), raw: leaf.raw, path: ['source_values', String(index), 'value'], retainRaw: false,
      origin: { kind: 'api', from: { event: id, path: leaf.path } }, context: { surface: 'api' },
    });
    return { path: leaf.path };
  });
  const data: JsonObject = {
    kind: packet.kind, method: packet.method, url, status: packet.status, dur_ms: Math.round(packet.duration),
    started_at: Math.round(packet.started), req_shape: req.paths, res_shape: res.shape,
    body_ref: reqRef || resRef ? { req: reqRef, res: resRef, cap_kb: bodyCap / 1024 } : null,
    initiator: null, effect: /^(GET|HEAD|OPTIONS)$/.test(packet.method) ? 'read' : 'mutating',
    transport_effect: networkTransportEffect(packet.method),
    response_body_status: packet.response ? res.status
      : packet.responseOutcome === 'empty' ? (packet.status === null ? 'unavailable' : 'empty')
        : packet.responseOutcome ?? res.status,
  };
  if (packet.captureState) data.capture_state = packet.captureState;
  if (packet.headers && packet.status !== null) data.response_headers = packet.headers;
  if (packet.headersAt !== undefined && packet.status !== null) data.headers_at = packet.headersAt;
  if (packet.redirected !== undefined) data.redirected = packet.redirected;
  if (packet.requestUrlExact === true && isExactRequestUrl(packet.url, url)) data.request_url_exact = true;
  if (reqRef || resRef) data.body_values = {};
  if (sourceValues.length) data.source_values = sourceValues;
  const losses = new Set(packet.losses);
  if (req.truncated) losses.add('net.request_body.partial');
  if (res.truncated) losses.add('net.response_body.partial');
  if (packet.request && req.status === 'unavailable' && !req.truncated) losses.add('net.request_body.unavailable');
  if (packet.response && res.status === 'unavailable' && !res.truncated) losses.add('net.response_body.unavailable');
  return [{ id, ts, type: 'net', data, values }, ...[...losses].map((kind) => drop(kind, ts, id))];
}

function wireBody(body: unknown): body is WireBody | null {
  if (body === null) return true;
  if (!body || typeof body !== 'object') return false;
  const { text, type, truncated } = body as Partial<WireBody>;
  return (text === null || (typeof text === 'string' && text.length <= bodyCap && encoder.encode(text).byteLength <= bodyCap))
    && typeof type === 'string' && type.length <= 128 && typeof truncated === 'boolean';
}

export function isWireNetwork(packet: unknown): packet is WireNetwork {
  if (!packet || typeof packet !== 'object') return false;
  const data = packet as Partial<WireNetwork>;
  return (data.kind === 'fetch' || data.kind === 'xhr' || data.kind === 'debugger')
    && typeof data.method === 'string' && /^[A-Z][A-Z0-9_-]{0,31}$/.test(data.method)
    && typeof data.url === 'string' && data.url.length <= 8192
    && (data.status === null || (typeof data.status === 'number' && Number.isInteger(data.status) && data.status >= 100 && data.status <= 599))
    && typeof data.started === 'number' && Number.isSafeInteger(data.started) && data.started >= 0
    && typeof data.duration === 'number' && Number.isFinite(data.duration) && data.duration >= 0 && data.duration <= 86_400_000
    && (data.responseOutcome === undefined || data.responseOutcome === 'empty' || data.responseOutcome === 'unavailable')
    && (data.requestUrlExact === undefined || typeof data.requestUrlExact === 'boolean')
    && (data.captureState === undefined || isNetworkCaptureState(data.captureState))
    && (data.headers === undefined || (data.status !== null && isResponseHeaders(data.headers)))
    && (data.headersAt === undefined || (data.status !== null && Number.isSafeInteger(data.headersAt)
      && data.headersAt >= data.started && data.headersAt <= Math.round(data.started + data.duration)))
    && (data.redirected === undefined || typeof data.redirected === 'boolean')
    && (data.status !== null || data.response === null)
    && wireBody(data.request) && wireBody(data.response)
    && Array.isArray(data.losses) && data.losses.length <= 8
    && data.losses.every((entry) => typeof entry === 'string' && /^net\.[a-z_.]{1,60}$/.test(entry));
}
