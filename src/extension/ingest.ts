import type { BatchMessage, LocalRecord, LocalValue } from '../capture/protocol.js';
import { safeUrl, sanitizeMetadata } from '../capture/privacy.js';
import { CAPTURE_LIMITS } from '../core/budget.js';
import type { AppendItem, PreparedValue } from '../core/index.js';
import { isElementFingerprint, isEventDraft, isJsonValue, isStateData, isUuidV7, isValueRef, knownEventTypes } from '../schema/events.js';
import type { EventDraft, EventOrigin, JsonObject, JsonValue, TraceEvent } from '../schema/events.js';
import { core, draft, save } from './recording.js';
import type { Recording } from './recording.js';
import { observationRoute } from './routes.js';
import type { Route } from './routes.js';

const actionTypes = new Set(['click', 'submit', 'input', 'select', 'key', 'clipboard.copy', 'clipboard.cut', 'clipboard.paste', 'drag.drop']);
const sourceTypes = new Set<string>([...knownEventTypes.filter((type) => !type.startsWith('session.') && !type.startsWith('tab.')
  && type !== 'annotate' && type !== 'effect.confirm' && type !== 'navigate' && type !== 'download'), 'composition', 'drag.drop']);
const disallowedKeys = new Set(['__proto__', 'constructor', 'prototype']);
const effectText = /(?:\bsend\b|\bsave\b|\bsubmit\b|\bdelete\b|\bconfirm\b|\bpurchase\b|созда|отправ|оплати|сохрани|удали|подтверди|закажи)/iu;
type LogEntry = EventDraft | TraceEvent;
const encoder = new TextEncoder();

function object(value: unknown): value is JsonObject {
  return value !== null && typeof value === 'object' && !Array.isArray(value) && isJsonValue(value);
}

function isValue(value: unknown): value is LocalValue {
  if (!value || typeof value !== 'object') return false;
  const item = value as Partial<LocalValue>;
  return isUuidV7(item.id) && Array.isArray(item.path) && item.path.length >= 1 && item.path.length <= 6
    && item.path.every((part) => typeof part === 'string' && /^[\w-]{1,64}$/.test(part) && !disallowedKeys.has(part))
    && typeof item.raw === 'string' && item.raw.length <= CAPTURE_LIMITS.bodyBytes && encoder.encode(item.raw).byteLength <= CAPTURE_LIMITS.bodyBytes
    && object(item.origin) && typeof item.origin.kind === 'string' && (item.context === undefined || object(item.context))
    && (item.retainRaw === undefined || typeof item.retainRaw === 'boolean');
}

function isRecord(value: unknown): value is LocalRecord {
  if (!value || typeof value !== 'object') return false;
  const entry = value as Partial<LocalRecord>;
  return isUuidV7(entry.id) && Number.isSafeInteger(entry.ts) && typeof entry.ts === 'number' && entry.ts >= 0
    && typeof entry.type === 'string' && sourceTypes.has(entry.type) && object(entry.data)
    && (entry.values === undefined || (Array.isArray(entry.values) && entry.values.length <= 24 && entry.values.every(isValue)))
    && (entry.url === undefined || (typeof entry.url === 'string' && entry.url.length <= 2048));
}

export function isBatch(value: unknown): value is BatchMessage {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Partial<BatchMessage>;
  return isUuidV7(candidate.session) && isUuidV7(candidate.token) && typeof candidate.url === 'string' && candidate.url.length <= 2048
    && Array.isArray(candidate.records) && candidate.records.length > 0 && candidate.records.length <= 96
    && (candidate.stop === undefined || (object(candidate.stop) && Number.isInteger(candidate.stop.count)
      && candidate.stop.count >= 0 && ['budget.queue', 'budget.handler-p95'].includes(candidate.stop.kind)))
    && (candidate.disabled === undefined || (Array.isArray(candidate.disabled) && candidate.disabled.length <= 3
      && candidate.disabled.every((entry) => ['screenshots', 'response-bodies', 'secondary-anchors'].includes(entry))));
}

function setSlot(root: JsonObject, path: string[], value: JsonValue): boolean {
  let target: JsonValue = root;
  for (const [index, key] of path.entries()) {
    const last = index === path.length - 1;
    if (target === null || typeof target !== 'object') return false;
    if (Array.isArray(target)) {
      const slot = Number(key);
      if (!Number.isSafeInteger(slot) || slot < 0 || slot >= target.length) return false;
      if (last) target[slot] = value;
      else target = target[slot] ?? null;
    } else if (last) target[key] = value;
    else target = Object.hasOwn(target, key) ? target[key] ?? null : null;
  }
  return true;
}

function usedClipboard(previous: readonly LogEntry[], event: EventDraft, hash: string): EventOrigin | null {
  const last = previous.filter((entry) => (entry.type === 'clipboard.copy' || entry.type === 'clipboard.cut') && entry.ts <= event.ts)
    .reduce<LogEntry | null>((chosen, entry) => !chosen || chosen.ts <= entry.ts ? entry : chosen, null);
  if (!last || !isValueRef(last.data.value) || last.data.value.hash !== hash || !isElementFingerprint(last.data.element)) return null;
  return { kind: 'clipboard', from: { tab: last.tab, event: last.id, el_fp: last.data.element.fp } };
}

function apiOrigin(previous: readonly LogEntry[], event: EventDraft, hash: string): EventOrigin | null {
  for (const entry of previous) {
    if (entry.type !== 'net' || entry.tab !== event.tab || entry.ts > event.ts || !Array.isArray(entry.data.source_values)) continue;
    for (const source of entry.data.source_values) {
      if (object(source) && isValueRef(source.value) && source.value.hash === hash) return source.value.origin;
    }
  }
  return null;
}

function urlOrigin(raw: string, url: string): EventOrigin | null {
  if (!url || raw.length < 3) return null;
  const parsed = new URL(url);
  for (const [name, value] of parsed.searchParams) if (value === raw) return { kind: 'url', from: { parameter: name } };
  return null;
}

function setNetworkInitiator(event: EventDraft, previous: readonly LogEntry[]): void {
  const time = typeof event.data.started_at === 'number' ? event.data.started_at : event.ts;
  let closest: LogEntry | undefined;
  for (const item of previous) {
    if (!actionTypes.has(item.type) || item.tab !== event.tab || item.frame !== event.frame || item.ts > time || time - item.ts > 1200) continue;
    if (!closest || item.ts > closest.ts) closest = item;
  }
  if (!closest) return;
  event.data.initiator = { event: closest.id, window_ms: 1200 };
  if (closest.data.effect === 'mutating') event.data.effect = 'mutating';
}

function addStateReferences(event: EventDraft, previous: readonly LogEntry[]): number {
  if (!isStateData(event.data)) return 0;
  const ids = new Set(event.data.net_refs);
  let omitted = 0;
  for (const item of previous) {
    if (item.type !== 'net' || !object(item.data.initiator) || item.data.initiator.event !== event.data.step || ids.has(item.id)) continue;
    event.data.net_refs.push(item.id);
    if (encoder.encode(JSON.stringify(event.data)).byteLength > CAPTURE_LIMITS.stateBytes - 24) {
      event.data.net_refs.pop();
      event.data.truncated = true;
      omitted += 1;
    } else ids.add(item.id);
  }
  return omitted;
}

export async function ingest(recording: Recording, route: Route, message: BatchMessage, live = true): Promise<void> {
  const { log, vault } = await core();
  const [near, copies, cuts] = await Promise.all([log.recent(recording.session, 128),
    log.recent(recording.session, 1, 'clipboard.copy'), log.recent(recording.session, 1, 'clipboard.cut')]);
  const previous = [...near, ...copies, ...cuts] as LogEntry[];
  const seen = new Set<string>();
  const items: AppendItem[] = [];
  let lastActivity = recording.lastActivity;
  const fallback = (id: string, ts: number, kind: string): void => {
    items.push({ event: draft(recording, route.placement, 'dropped', { count: 1, kind }, id, ts) });
  };
  for (const input of message.records as unknown[]) {
    const id = object(input) && isUuidV7(input.id) ? input.id : undefined;
    if (id !== undefined) {
      if (seen.has(id) || (await log.get(id))) continue;
      seen.add(id);
    }
    if (!isRecord(input)) {
      if (id !== undefined) fallback(id, Date.now(), 'capture.invalid');
      else items.push({ event: draft(recording, route.placement, 'dropped', { count: 1, kind: 'capture.invalid' }) });
      continue;
    }
    if (!route.allowed || (recording.cutoff !== null && input.ts > recording.cutoff + 2000)) {
      fallback(input.id, input.ts, route.allowed ? 'capture.after_cutoff' : 'privacy.domain');
      continue;
    }
    const data = sanitizeMetadata(input.data) as JsonObject;
    const localUrl = safeUrl(input.url ?? route.url);
    const observed = input.url === undefined ? route : await observationRoute(route, localUrl, input.ts);
    if (localUrl && input.type !== 'state' && input.type !== 'net') data.location = localUrl;
    if (isElementFingerprint(data.element)) data.element.frame_chain = observed.chain;
    if (input.type === 'click' && isElementFingerprint(data.element)) {
      data.effect = effectText.test((data.element.name ?? '') + ' ' + (data.element.text ?? '')) ? 'mutating' : 'unknown';
    } else if (input.type === 'submit') data.effect = 'mutating';
    const entry = draft(recording, observed.placement, input.type, data, input.id, input.ts);
    const prepared: PreparedValue[] = [];
    let slots = true;
    for (const field of input.values ?? []) {
      let value = await vault.prepareValue(field);
      let origin: EventOrigin | null = null;
      if (field.origin.kind === 'clipboard' && field.origin.from === undefined) {
        origin = usedClipboard(previous, entry, value.value.hash);
      } else if (entry.type === 'input' && (field.origin.kind === 'unknown' || field.origin.kind === 'autofill')) {
        origin = apiOrigin(previous, entry, value.value.hash) ?? urlOrigin(field.raw, localUrl);
      }
      if (origin) value = await vault.prepareValue({ ...field, origin });
      if (!setSlot(entry.data, field.path, value.value)) { slots = false; break; }
      prepared.push(value);
    }
    if (entry.type === 'net') setNetworkInitiator(entry, previous);
    const omitted = entry.type === 'state' ? addStateReferences(entry, previous) : 0;
    if (!slots || !isEventDraft(entry)) {
      fallback(input.id, input.ts, 'capture.invalid.' + input.type);
      continue;
    }
    if (omitted) items.push({ event: draft(recording, route.placement, 'dropped', { count: omitted, kind: 'state.net_refs' }) });
    if (entry.type === 'clipboard.paste' && isValueRef(entry.data.value) && entry.data.value.origin.kind === 'clipboard') {
      const from = entry.data.value.origin.from;
      if (from && typeof from.tab === 'number' && from.tab !== entry.tab && isUuidV7(from.event)) {
        items.push({ event: draft(recording, observed.placement, 'tab.link', { source_tab: from.tab, target_tab: entry.tab,
          link_id: entry.id, relation: 'clipboard-transfer', source_event: from.event, target_event: entry.id }) });
      }
    }
    if (actionTypes.has(entry.type)) lastActivity = Math.max(lastActivity, entry.ts);
    items.push({ event: entry, values: prepared });
    previous.unshift(entry);
  }
  const disabled = [...new Set([...recording.disabled, ...(message.disabled ?? [])])];
  if (live) await save({ ...recording, lastActivity, disabled, stopDetail: recording.stopDetail ?? message.stop ?? null }, items);
  else await log.append(items);
}
