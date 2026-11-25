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

function isWrite(method: string): boolean {
  return method !== 'UNKNOWN' && !readMethods.has(method);
}

function responseEvidence(event: TraceEvent, method: string): ResponseEvidence {
  const { status, response_body_status } = event.data;
  return { event: event.id, method, status: typeof status === 'number' ? status : null,
    body_status: isResponseBodyStatus(response_body_status) ? response_body_status : 'unknown' };
}

function usableResponse(response: ResponseEvidence): boolean {
  return response.status !== null && response.status >= 200 && response.status < 300
    && ['json_null', 'empty', 'captured'].includes(response.body_status);
}

function addRereads(events: readonly TraceEvent[], networkOutcomes: ReadonlyMap<string, Outcome>,
  excluded: ReadonlyMap<string, NoiseReason>): void {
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
        networkOutcomes.get(mutation.id)?.rereads.push({ ...responseEvidence(event, method),
          response: mutation.id, correlation: 'same_request_url' });
      }
    }
  }
}

export function verifyOutcomes(events: readonly TraceEvent[], steps: readonly VerificationStep[],
  aliases: ReadonlyMap<string, VerificationStep>, byId: ReadonlyMap<string, TraceEvent>,
  excluded: ReadonlyMap<string, NoiseReason>): JsonObject {
  const outcomes = new Map<string, Outcome>();
  for (const step of steps) {
    if (step.effect === 'mutating') outcomes.set(step.id, { step: step.id, status: 'insufficient_data',
      confirmations: [...step.confirmations], responses: [], notifications: [], rereads: [], states: [], losses: [], gaps: [] });
  }
  const outcomeOf = (actionId: string): Outcome | undefined => outcomes.get(aliases.get(actionId)?.id ?? actionId);
  const networkOutcomes = new Map<string, Outcome>();
  for (const event of events) {
    const { type, data } = event;
    if (type === 'net' && !excluded.has(event.id) && typeof data.method === 'string' && isWrite(data.method)) {
      const initiator = jsonObject(data.initiator);
      if (!initiator || typeof initiator.event !== 'string' || typeof initiator.window_ms !== 'number') continue;
      const action = byId.get(initiator.event);
      const started = startTime(event);
      if (!action || routeKey(action) !== routeKey(event) || !validTime(event, started)
        || started < action.ts || started - action.ts > Math.min(1200, initiator.window_ms)) continue;
      const outcome = outcomeOf(action.id);
      if (outcome) {
        outcome.responses.push({ ...responseEvidence(event, data.method), action: action.id, correlation: 'timing' });
        networkOutcomes.set(event.id, outcome);
      }
    } else if (type === 'notification' && isNotificationData(data)) {
      const action = byId.get(data.step);
      if (!action || routeKey(action) !== routeKey(event) || event.ts < action.ts || event.ts - action.ts > notificationWindow) continue;
      outcomeOf(action.id)?.notifications.push({ event: event.id, action: action.id, kind: data.kind, change: data.change,
        visible: data.visible, text: data.text === '[redacted]' ? null : data.text,
        ...(data.text_truncated === true ? { text_truncated: true } : {}), response: null, correlation: 'timing' });
    } else if (type === 'state' && isStateData(data)) {
      outcomeOf(data.step)?.states.push({ event: event.id, truncated: data.truncated,
        changed: data.appeared.length + data.disappeared.length + data.changed.length > 0 });
    }
  }
  addRereads(events, networkOutcomes, excluded);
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
      if (response && response.status !== null && byId.get(response.event)!.ts <= at) notification.response = response.event;
    }
    const supportingResponses = new Set([
      ...outcome.notifications.filter((item) => item.response !== null && item.visible === true && !item.text_truncated && item.text?.trim())
        .map((item) => item.response),
      ...outcome.rereads.filter(usableResponse).map((item) => item.response),
    ]);
    if (!outcome.responses.length) outcome.gaps.push('no_mutation_response');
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
