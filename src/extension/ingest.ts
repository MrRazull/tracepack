import type { BatchMessage, BudgetSignal, LocalRecord, LocalValue, SourceDeparture } from '../capture/protocol.js';
import { MAX_BATCH_RECORDS } from '../capture/protocol.js';
import { safeUrl, sanitizeMetadata } from '../capture/privacy.js';
import { CAPTURE_LIMITS } from '../core/budget.js';
import type { AppendItem, EventLog, PreparedValue } from '../core/index.js';
import { isElementFingerprint, isEventDraft, isJsonValue, isStateData, isUuidV7, isValueRef, knownEventTypes } from '../schema/events.js';
import type { EventDraft, EventOrigin, JsonObject, JsonValue, TraceEvent } from '../schema/events.js';
import { core, draft, save } from './recording.js';
import type { Recording } from './recording.js';
import { periodsFor, withinPeriod } from './periods.js';
import { observationRoute } from './routes.js';
import type { Route } from './routes.js';

const actionTypes = new Set(['click', 'submit', 'input', 'select', 'key', 'clipboard.copy', 'clipboard.cut', 'clipboard.paste', 'drag.drop']);
const sourceTypes = new Set<string>([...knownEventTypes.filter((type) => !type.startsWith('session.') && !type.startsWith('tab.')
  && type !== 'annotate' && type !== 'effect.confirm' && type !== 'navigate' && type !== 'download'), 'composition', 'drag.drop']);
const disallowedKeys = new Set(['__proto__', 'constructor', 'prototype']);
const effectText = /(?:\bsend\b|\bsave\b|\bsubmit\b|\bdelete\b|\bconfirm\b|\bpurchase\b|созда|отправ|оплати|сохрани|удали|подтверди|закажи)/iu;
type LogEntry = EventDraft | TraceEvent;
const encoder = new TextEncoder();
const CONTEXT_EVENTS = 128;
let recentContext: { session: string; entries: readonly TraceEvent[] } | undefined;

async function nearbyEvents(log: EventLog, session: string): Promise<readonly TraceEvent[]> {
  let entries: readonly TraceEvent[];
  const cached = recentContext?.session === session ? recentContext.entries : undefined;
  if (cached?.length) {
    const tail = await log.readSession(session, { afterSeq: cached[0]!.seq, limit: CONTEXT_EVENTS + 1 });
    // События неизменяемы. В памяти только хвост активной попытки, новые записи всегда читаются из журнала.
    entries = tail.length <= CONTEXT_EVENTS ? [...tail].reverse().concat(cached).slice(0, CONTEXT_EVENTS)
      : await log.recent(session, CONTEXT_EVENTS);
  } else entries = await log.recent(session, CONTEXT_EVENTS);
  recentContext = { session, entries };
  return entries;
}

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
    && (candidate.period === undefined || isUuidV7(candidate.period))
    && Array.isArray(candidate.records) && candidate.records.length > 0 && candidate.records.length <= MAX_BATCH_RECORDS
    && (candidate.stop === undefined || isBudgetDetail(candidate.stop))
    && (candidate.disabled === undefined || (Array.isArray(candidate.disabled) && candidate.disabled.length <= 3
      && candidate.disabled.every((entry) => ['screenshots', 'response-bodies', 'secondary-anchors'].includes(entry))));
}

function isBudgetDetail(value: unknown): boolean {
  return object(value) && typeof value.count === 'number' && Number.isSafeInteger(value.count) && value.count >= 0
    && (value.kind === 'budget.queue' || value.kind === 'budget.queue_bytes' || value.kind === 'budget.handler-p95');
}

export function isBudgetSignal(value: unknown): value is BudgetSignal {
  return object(value) && isUuidV7(value.session) && (value.period === undefined || isUuidV7(value.period))
    && typeof value.cutoff === 'number' && Number.isSafeInteger(value.cutoff) && value.cutoff >= 0
    && isBudgetDetail(value.detail);
}

export function isDeparture(value: unknown): value is SourceDeparture {
  return object(value) && isUuidV7(value.session) && isUuidV7(value.token)
    && typeof value.pending === 'number' && Number.isSafeInteger(value.pending) && value.pending >= 0
    && Array.isArray(value.ids) && value.ids.length <= Math.min(value.pending, 96) && value.ids.every(isUuidV7);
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
  const records = (message.records as unknown[]).map((value) => {
    const id = value && typeof value === 'object' && 'id' in value && isUuidV7(value.id) ? value.id : undefined;
    return { entry: isRecord(value) ? value : null, id };
  });
  const needsContext = records.some(({ entry }) => entry?.type === 'net' || entry?.type === 'state'
    || entry?.values?.some(({ origin }) => origin.kind === 'clipboard'
      || (entry.type === 'input' && (origin.kind === 'unknown' || origin.kind === 'autofill'))));
  const needsClipboard = records.some(({ entry }) => entry?.values?.some(({ origin }) => origin.kind === 'clipboard' && !origin.from));
  const [near, copies, cuts, periods, duplicates] = await Promise.all([needsContext ? nearbyEvents(log, recording.session) : [],
    needsClipboard ? log.recent(recording.session, 1, 'clipboard.copy') : [],
    needsClipboard ? log.recent(recording.session, 1, 'clipboard.cut') : [],
    periodsFor(log, recording, message.period), log.getMany(records.flatMap(({ id }) => id ? [id] : []))]);
  const previous = [...near, ...copies, ...cuts] as LogEntry[];
  const seen = new Set(duplicates.flatMap((entry) => entry ? [entry.id] : []));
  const items: AppendItem[] = [];
  let lastActivity = recording.lastActivity;
  const fallback = (id: string, ts: number, kind: string): void => {
    items.push({ event: draft(recording, route.placement, 'dropped', { count: 1, kind }, id, ts) });
  };
  for (const { id, entry: input } of records) {
    if (id !== undefined) {
      if (seen.has(id)) continue;
      seen.add(id);
    }
    if (!input) {
      if (id !== undefined) fallback(id, Date.now(), 'capture.invalid');
      else items.push({ event: draft(recording, route.placement, 'dropped', { count: 1, kind: 'capture.invalid' }) });
      continue;
    }
    const diagnostic = input.type === 'dropped' && !input.values?.length && periods.length > 0;
    if (!route.allowed || (!diagnostic && !withinPeriod(input.ts, periods))) {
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
  if (live) {
    const currentPeriod = message.period === undefined || message.period === recording.period;
    const detail = recording.mode === 'recording' && currentPeriod ? message.stop : undefined;
    await save({ ...recording, lastActivity, disabled, stopDetail: recording.stopDetail ?? detail ?? null }, items);
  } else if (items.length) {
    items.push({ event: draft(recording, recording.base, 'session.recovered',
      { events: items.length, incomplete: recording.deliveryIncomplete ?? false }) });
    await log.append(items);
  }
}
