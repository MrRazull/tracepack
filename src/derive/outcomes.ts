import { isNotificationData, isResponseBodyStatus, isStateData } from '../schema/events.js';
import type { JsonObject, ResponseBodyStatus, TraceEvent } from '../schema/events.js';
import { jsonObject } from './json.js';

const notificationWindow = 5000;
const rereadWindow = 15_000;
const readMethods = new Set(['GET', 'HEAD', 'OPTIONS']);
const resourceWrites = new Set(['PUT', 'PATCH', 'DELETE']);
const metrikaHosts = new Set(['mc.yandex.ru', 'mc.yandex.com', 'mc.yandex.com.tr', 'mc.yandex.kz', 'mc.yandex.by']);

type NoiseReason = 'telemetry' | 'timing';
type BodyStatus = ResponseBodyStatus | 'unknown';

interface VerificationStep {
  id: string;
  operation: string;
  triggered_by?: string;
  effect: string;
  confirmations: readonly string[];
}

interface ResponseEvidence extends JsonObject {
  event: string;
  method: string;
  status: number | null;
  body_status: BodyStatus;
}

interface NotificationEvidence extends JsonObject {
  event: string;
  visible: boolean | null;
  text: string | null;
  text_truncated?: boolean;
  response: string | null;
}

interface RereadEvidence extends ResponseEvidence {
  response: string;
}

interface Outcome extends JsonObject {
  step: string;
  status: 'evidence_observed' | 'insufficient_data';
  confirmations: string[];
  responses: ResponseEvidence[];
  notifications: NotificationEvidence[];
  rereads: RereadEvidence[];
  states: JsonObject[];
  losses: JsonObject[];
  gaps: string[];
}

export function excludedNetwork(events: readonly TraceEvent[]): Map<string, NoiseReason> {
  const excluded = new Map<string, NoiseReason>();
  for (const { type, id, data } of events) {
    if (type !== 'net' || typeof data.url !== 'string' || !URL.canParse(data.url)) continue;
    const { hostname, pathname } = new URL(data.url);
    if (metrikaHosts.has(hostname)) excluded.set(id, 'telemetry');
    else if (/^\/(?:api\/)?(?:rum|rum-agent)\/(?:collect|timings?)\/?$/i.test(pathname)) excluded.set(id, 'timing');
  }
  return excluded;
}

function routeKey(event: TraceEvent): string {
  return JSON.stringify([event.session, event.window, event.tab, event.frame, event.nav]);
}

function startTime(event: TraceEvent): number {
  const { started_at, dur_ms } = event.data;
  if (typeof started_at === 'number') return started_at;
  return event.ts - (typeof dur_ms === 'number' ? dur_ms : 0);
}

function validTime(event: TraceEvent, started: number): boolean {
  return started >= 0 && started <= event.ts;
}

export function correlatedNetworkAction(event: TraceEvent, byId: ReadonlyMap<string, TraceEvent>, legacyLink = false): TraceEvent | undefined {
  const initiator = jsonObject(event.data.initiator);
  if (!initiator || typeof initiator.event !== 'string' || typeof initiator.window_ms !== 'number') return;
  const action = byId.get(initiator.event);
  if (!action || routeKey(action) !== routeKey(event)) return;
  // В старом журнале ts мог обозначать окончание запроса. Для шагов сохраняем связь,
  // уже записанную источником. Проверка постусловий по-прежнему требует пригодных таймингов.
  if (legacyLink && event.data.started_at === undefined && action.ts <= event.ts) return action;
  const started = startTime(event);
  if (validTime(event, started) && started >= action.ts && started - action.ts <= Math.min(1200, initiator.window_ms)) return action;
}

function isWrite(method: string): boolean {
  return method !== 'UNKNOWN' && !readMethods.has(method);
}

function responseEvidence(event: TraceEvent, method: string, transportFacts: boolean): ResponseEvidence {
  const { status, response_body_status } = event.data;
  const result: ResponseEvidence = { event: event.id, method, status: typeof status === 'number' ? status : null,
    body_status: isResponseBodyStatus(response_body_status) ? response_body_status : 'unknown' };
  if (transportFacts) {
    for (const field of ['capture_state', 'response_headers', 'headers_at', 'redirected']) {
      if (event.data[field] !== undefined) result[field] = event.data[field]!;
    }
  }
  return result;
}

function usableResponse(response: ResponseEvidence): boolean {
  return response.status !== null && response.status >= 200 && response.status < 300
    && (response.capture_state === undefined || response.capture_state === 'response')
    && ['json_null', 'empty', 'captured'].includes(response.body_status);
}

function addRereads(events: readonly TraceEvent[], networkOutcomes: ReadonlyMap<string, Outcome>,
  excluded: ReadonlyMap<string, NoiseReason>, transportFacts: boolean): void {
  // Один и тот же точный URL на том же маршруте. Повторное чтение происходит в самой записи.
  const targetKey = (event: TraceEvent): string => JSON.stringify([routeKey(event), event.data.url]);
  const targets = new Map<string, TraceEvent[]>();
  for (const event of events) {
    if (event.type === 'net' && networkOutcomes.has(event.id) && event.data.request_url_exact === true
      && typeof event.data.method === 'string' && resourceWrites.has(event.data.method)) {
      targets.set(targetKey(event), []);
    }
  }
  if (!targets.size) return;
  for (const event of events) {
    if (event.type === 'net' && !excluded.has(event.id)) targets.get(targetKey(event))?.push(event);
  }
  for (const timeline of targets.values()) {
    timeline.sort((a, b) => startTime(a) - startTime(b) || a.seq - b.seq);
    let priorEnd = -Infinity;
    let mutation: TraceEvent | undefined;
    for (const event of timeline) {
      const started = startTime(event);
      const { method, request_url_exact } = event.data;
      if (typeof method !== 'string') continue;
      if (!validTime(event, started)) {
        if (isWrite(method)) mutation = undefined;
        continue;
      }
      if (isWrite(method)) {
        // Любая сменившаяся или пересекающаяся запись на этот URL делает связь неоднозначной.
        mutation = started > priorEnd && request_url_exact === true && resourceWrites.has(method)
          && networkOutcomes.has(event.id) ? event : undefined;
        priorEnd = Math.max(priorEnd, event.ts);
      } else if (mutation && method === 'GET' && request_url_exact === true && started > mutation.ts
        && started - mutation.ts <= rereadWindow) {
        networkOutcomes.get(mutation.id)?.rereads.push({ ...responseEvidence(event, method, transportFacts),
          response: mutation.id, correlation: 'same_request_url' });
      }
    }
  }
}

export function verifyOutcomes(events: readonly TraceEvent[], steps: readonly VerificationStep[],
  aliases: ReadonlyMap<string, VerificationStep>, byId: ReadonlyMap<string, TraceEvent>,
  excluded: ReadonlyMap<string, NoiseReason>, transportFacts: boolean): JsonObject {
  const outcomes = new Map<string, Outcome>();
  for (const step of steps) {
    if (step.effect === 'mutating') outcomes.set(step.id, { step: step.id, status: 'insufficient_data',
      confirmations: [...step.confirmations], responses: [], notifications: [], rereads: [], states: [], losses: [], gaps: [] });
  }
  const outcomeOf = (actionId: string): Outcome | undefined => outcomes.get(aliases.get(actionId)?.id ?? actionId);
  const networkOutcomes = new Map<string, Outcome>();
  const formReads = new Map<string, ResponseEvidence[]>();
  const otherMethods = new Set<string>();
  const triggeredForms = new Map<string, string>();
  if (transportFacts) {
    for (const step of steps) if (step.operation === 'submit' && step.triggered_by) triggeredForms.set(step.triggered_by, step.id);
  }
  for (const event of events) {
    const { type, data } = event;
    if (type === 'net' && !excluded.has(event.id) && typeof data.method === 'string' && (transportFacts || isWrite(data.method))) {
      const action = correlatedNetworkAction(event, byId);
      if (!action) continue;
      const alsoSubmitted = triggeredForms.get(action.id);
      if (alsoSubmitted) otherMethods.add(alsoSubmitted);
      const outcome = outcomeOf(action.id);
      if (!outcome) continue;
      const response = { ...responseEvidence(event, data.method, transportFacts), action: action.id, correlation: 'timing' };
      if (isWrite(data.method)) {
        outcome.responses.push(response);
        networkOutcomes.set(event.id, outcome);
      } else if (transportFacts && action.type === 'submit') {
        if (data.method === 'GET') {
          const reads = formReads.get(outcome.step) ?? [];
          reads.push(response);
          formReads.set(outcome.step, reads);
        } else otherMethods.add(outcome.step);
      }
    } else if (type === 'notification' && isNotificationData(data)) {
      const action = byId.get(data.step);
      if (!action || routeKey(action) !== routeKey(event) || event.ts < action.ts || event.ts - action.ts > notificationWindow) continue;
      outcomeOf(action.id)?.notifications.push({ event: event.id, action: action.id, kind: data.kind, change: data.change,
        visible: data.visible, text: data.text === '[redacted]' ? null : data.text,
        ...(data.text_truncated === true ? { text_truncated: true } : {}), response: null, correlation: 'timing' });
    } else if (type === 'state' && isStateData(data)) {
      if (transportFacts) {
        const action = byId.get(data.step);
        if (!action || routeKey(action) !== routeKey(event) || event.ts < action.ts || event.ts - action.ts > notificationWindow) continue;
      }
      outcomeOf(data.step)?.states.push({ event: event.id, truncated: data.truncated,
        changed: data.appeared.length + data.disappeared.length + data.changed.length > 0 });
    }
  }
  addRereads(events, networkOutcomes, excluded, transportFacts);
  if (transportFacts) {
    for (const outcome of outcomes.values()) {
      const reads = formReads.get(outcome.step);
      if (!outcome.responses.length && reads?.length && !otherMethods.has(outcome.step)) {
        outcome.scope = 'ui';
        outcome.responses = reads;
        for (const read of reads) networkOutcomes.set(read.event, outcome);
      } else outcome.scope = outcome.responses.length ? 'http_write' : 'action';
    }
  }
  for (const event of events) {
    if (!event.dropped) continue;
    const { step, net } = event.data;
    const outcome = typeof step === 'string' ? outcomeOf(step)
      : typeof net === 'string' ? networkOutcomes.get(net) : undefined;
    outcome?.losses.push({ event: event.id, ...event.dropped });
  }
  for (const outcome of outcomes.values()) {
    for (const notification of outcome.notifications) {
      const at = byId.get(notification.event)!.ts;
      const candidates = outcome.responses.filter((response) => response.action === notification.action
        && startTime(byId.get(response.event)!) <= at);
      const response = candidates.length === 1 ? candidates[0] : undefined;
      const observedAt = response && typeof response.headers_at === 'number' ? response.headers_at : response ? byId.get(response.event)!.ts : Infinity;
      if (response && response.status !== null && observedAt <= at) notification.response = response.event;
    }
    const supportingResponses = new Set([
      ...outcome.notifications.filter((item) => item.response !== null && item.visible === true && !item.text_truncated && item.text?.trim())
        .map((item) => item.response),
      ...outcome.rereads.filter(usableResponse).map((item) => item.response),
    ]);
    if (outcome.scope === 'ui') {
      const read = outcome.responses.length === 1 ? outcome.responses[0] : undefined;
      if (read) {
        const received = typeof read.headers_at === 'number' ? read.headers_at : byId.get(read.event)!.ts;
        for (const state of outcome.states) {
          if (state.changed === true && !state.truncated && typeof state.event === 'string' && byId.get(state.event)!.ts >= received) {
            state.response = read.event;
            state.correlation = 'timing';
            supportingResponses.add(read.event);
          }
        }
      } else {
        supportingResponses.clear();
        outcome.gaps.push('ambiguous_read_responses');
      }
      if (!supportingResponses.size) outcome.gaps.push('no_ui_change_after_read');
    } else if (!outcome.responses.length) outcome.gaps.push('no_mutation_response');
    if (outcome.responses.some((item) => item.status === null)) outcome.gaps.push('http_response_missing');
    if (outcome.responses.some((item) => item.status !== null && (item.status < 200 || item.status >= 300))) outcome.gaps.push('http_non_success');
    if (outcome.responses.some((item) => item.body_status === 'unknown')) outcome.gaps.push('body_unknown');
    if (outcome.responses.some((item) => item.body_status === 'unavailable')) outcome.gaps.push('body_unavailable');
    if (outcome.responses.some((item) => item.body_status === 'truncated')) outcome.gaps.push('body_truncated');
    if (outcome.notifications.some((item) => item.text_truncated)) outcome.gaps.push('notification_text_truncated');
    if (outcome.responses.length && outcome.responses.every((item) => usableResponse(item) && supportingResponses.has(item.event))) {
      outcome.status = 'evidence_observed';
    }
    if (!outcome.responses.length || outcome.responses.some((item) => !supportingResponses.has(item.event))) {
      outcome.gaps.push('no_corroborating_observation');
    }
    if (outcome.states.some((item) => item.truncated)) outcome.gaps.push('state_truncated');
  }
  return { outcomes: [...outcomes.values()], diagnostics: {
    excluded_network: [...excluded].map(([event, reason]) => ({ event, reason })),
  } };
}
