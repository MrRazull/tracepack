import { sha1Fingerprint } from '../capture/dom/fingerprint.js';
import { CAPTURE_LIMITS } from '../core/budget.js';
import { isElementFingerprint, isTraceEvent, isValueRef } from '../schema/events.js';
import type { JsonObject, JsonValue, TraceEvent, ValueRef } from '../schema/events.js';
import { byteSize, jsonObject, stableJson } from './json.js';
import { redactEvent } from './redact.js';
import { repairSchema } from './repair.js';
import { debuggerHar } from './har.js';

export const RULES_VERSION = 2;
export type RulesVersion = 1 | 2;

interface Step extends JsonObject {
  id: string;
  operation: string;
  session: string;
  take: number;
  tab: number;
  window: number;
  frame: string;
  nav: string;
  observations: string[];
  subject: string | null;
  value: string | null;
  effect: string;
  confirmations: string[];
}

interface ValueEntry extends JsonObject {
  id: string;
  event: string;
  path: string;
  value: ValueRef;
}

interface ApiEntry extends JsonObject {
  id: string;
  method: JsonValue;
  url: JsonValue;
  status: JsonValue;
  effect: JsonValue;
  req_shape: JsonValue;
  res_shape: JsonValue;
  observations: string[];
  steps: string[];
}

export interface TraceBundle {
  readonly files: Readonly<Record<string, string>>;
  readonly manifest: JsonObject;
}

const labels: Readonly<Record<string, string>> = {
  navigate: 'Откройте страницу', click: 'Нажмите', input: 'Заполните поле', select: 'Выберите значение',
  key: 'Нажмите клавишу', submit: 'Отправьте форму', 'clipboard.copy': 'Скопируйте значение',
  'clipboard.cut': 'Вырежьте значение', 'clipboard.paste': 'Вставьте значение', 'tab.open': 'Откройте вкладку',
  'tab.activate': 'Переключитесь на вкладку', 'tab.close': 'Закройте вкладку', upload: 'Загрузите файл',
  download: 'Проверьте загрузку', dialog: 'Обработайте диалог', 'drag.drop': 'Перетащите элемент', annotate: 'Метка',
};

function ordered(input: readonly TraceEvent[]): TraceEvent[] {
  const events = input.map((event) => {
    if (!isTraceEvent(event)) throw new TypeError('Лог содержит неверный конверт события.');
    return redactEvent(event);
  });
  events.sort((a, b) => a.take - b.take || (a.session < b.session ? -1 : a.session > b.session ? 1 : 0) || a.seq - b.seq);
  if (new Set(events.map((event) => event.id)).size !== events.length) throw new Error('Лог содержит повторный ID.');
  if (new Set(events.map((event) => event.process)).size > 1) throw new Error('Попытки должны принадлежать одному процессу.');
  return events;
}

function extractValues(events: readonly TraceEvent[]): ValueEntry[] {
  const result: ValueEntry[] = [];
  for (const event of events) {
    const visit = (value: JsonValue, path: string): void => {
      if (isValueRef(value)) {
        result.push({ id: event.id + '#' + path, event: event.id, path, value });
      } else if (Array.isArray(value)) {
        value.forEach((item, index) => visit(item, path + '/' + index));
      } else if (value !== null && typeof value === 'object') {
        for (const key of Object.keys(value).sort()) visit(value[key]!, path + '/' + key.replace(/~/g, '~0').replace(/\//g, '~1'));
      }
    };
    visit(event.data, '');
  }
  return result;
}

function collectConfirmations(events: readonly TraceEvent[]): Map<string, string[]> {
  const grouped = new Map<string, string[]>();
  for (const event of events) {
    const target = event.data.event ?? event.data.step;
    if (event.type === 'effect.confirm' && event.data.confirmed !== false && typeof target === 'string') {
      grouped.set(target, [...(grouped.get(target) ?? []), event.id]);
    }
  }
  return grouped;
}

function createSteps(events: readonly TraceEvent[], byId: ReadonlyMap<string, TraceEvent>, confirms: ReadonlyMap<string, string[]>): Step[] {
  const steps: Step[] = [];
  let pending: Step | null = null;
  for (const event of events) {
    if (!Object.hasOwn(labels, event.type)) continue;
    const operation = event.type;
    // Итоговый ввод заменяет печатные клавиши в рецепте. Все исходные события остаются в evidence.
    if (operation === 'key' && (event.data.printable === true || event.data.key === '[redacted]')) continue;
    const element = isElementFingerprint(event.data.element) ? event.data.element : null;
    const value = isValueRef(event.data.value) ? event.id + '#/value' : null;
    const canMerge = operation === 'input' || operation === 'clipboard.paste';
    const previousElement = pending?.subject ? byId.get(pending.subject)?.data.element : null;
    if (canMerge && element && isElementFingerprint(previousElement) && element.fp === previousElement.fp
      && pending && pending.session === event.session && pending.frame === event.frame && pending.tab === event.tab && pending.nav === event.nav) {
      pending.observations.push(event.id);
      pending.value = value ?? pending.value;
      if (operation === 'clipboard.paste') pending.operation = operation;
      continue;
    }
    const step: Step = { id: event.id, operation, session: event.session, take: event.take, tab: event.tab,
      window: event.window, frame: event.frame, nav: event.nav, observations: [event.id], subject: element ? event.id : null,
      value, effect: typeof event.data.effect === 'string' ? event.data.effect : 'unknown', confirmations: [...(confirms.get(event.id) ?? [])] };
    if (operation === 'submit') {
      const earlier = steps.at(-1);
      const preceding = earlier ? byId.get(earlier.id) : undefined;
      if (earlier && preceding && earlier.session === event.session && earlier.tab === event.tab && earlier.frame === event.frame
        && event.ts >= preceding.ts && event.ts - preceding.ts <= 250 && ['click', 'key'].includes(earlier.operation)) step.triggered_by = earlier.id;
    }
    steps.push(step);
    pending = canMerge && element ? step : null;
  }
  return steps;
}

function variations(steps: readonly Step[], events: ReadonlyMap<string, TraceEvent>, values: readonly ValueEntry[]): JsonObject[] {
  const slots = new Map<string, JsonObject[]>();
  const seen = new Map<string, number>();
  const valueById = new Map(values.map((value) => [value.id, value]));
  for (const step of steps) {
    if (!step.subject || !step.value || !['input', 'select', 'clipboard.paste'].includes(step.operation)) continue;
    const element = events.get(step.subject)?.data.element;
    const value = valueById.get(step.value);
    if (!value || !isElementFingerprint(element)) continue;
    const field = element.attrs.name ?? element.attrs.id ?? element.candidates.find((part) => part.matches === 1)?.sel ?? element.fp;
    const key = stableJson([step.operation, element.frame_chain, field]);
    const occurrence = (seen.get(step.session + key) ?? 0) + 1;
    seen.set(step.session + key, occurrence);
    const slot = key + ':' + occurrence;
    const prior = slots.get(slot) ?? [];
    prior.push({ field, session: step.session, take: step.take, value: value.id, hash: value.value.hash, len: value.value.len,
      example: value.value.class === 'plain' && typeof value.value.example === 'string' ? value.value.example : { class: value.value.class, len: value.value.len } });
    slots.set(slot, prior);
  }
  return [...slots.values()].filter((examples) => new Set(examples.map((item) => item.take)).size > 1
    && new Set(examples.map((item) => item.hash)).size > 1).map((examples) => ({ field: examples[0]!.field!, examples }));
}

function groupApi(events: readonly TraceEvent[], aliases: ReadonlyMap<string, Step>, confirms: ReadonlyMap<string, string[]>): ApiEntry[] {
  const grouped = new Map<string, ApiEntry>();
  for (const event of events) {
    if (event.type !== 'net') continue;
    const { method = null, url = null, status = null, effect = null, req_shape = [], res_shape = {} } = event.data;
    const key = stableJson([method, url, status, effect, req_shape, res_shape]);
    const item = grouped.get(key) ?? { id: event.id, method, url, status, effect, req_shape, res_shape, observations: [], steps: [] };
    item.observations.push(event.id);
    const trigger = jsonObject(event.data.initiator)?.event;
    const step = typeof trigger === 'string' ? aliases.get(trigger) : undefined;
    if (step) {
      if (!item.steps.includes(step.id)) item.steps.push(step.id);
      if (effect === 'mutating') step.effect = 'mutating';
      const activated = typeof step.triggered_by === 'string' ? aliases.get(step.triggered_by) : undefined;
      for (const confirmation of confirms.get(event.id) ?? []) {
        if (!step.confirmations.includes(confirmation)) step.confirmations.push(confirmation);
        if (activated && !activated.confirmations.includes(confirmation)) activated.confirmations.push(confirmation);
      }
    }
    grouped.set(key, item);
  }
  return [...grouped.values()];
}

const markdown = (value: string): string => value.replace(/[\r\n\t]+/g, ' ').replace(/[\\<>[\]*_\u0060#|]/g, '\\$&').slice(0, 180);

function recipe(steps: readonly Step[], byId: ReadonlyMap<string, TraceEvent>, starts: readonly TraceEvent[]): string {
  const lines = ['# Сценарий Tracepack', '', 'Файлы steps.json, values.json, verify.json и api.json связываются по идентификаторам.',
    'Для тестового хоста подставьте его origin, сохранив пути. Для значений без примера задайте входной параметр.',
    'Перед изменяющим шагом проверьте согласие на запуск. Поле triggered_by указывает на действие, уже вызвавшее отправку формы.',
  ];
  let session = '';
  for (const [index, step] of steps.entries()) {
    if (step.session !== session) {
      session = step.session;
      const goal = starts.find((start) => start.session === session)?.data.goal;
      lines.push('', '## Попытка ' + step.take + (typeof goal === 'string' && goal ? ' · ' + markdown(goal) : ''), '');
    }
    const event = byId.get(step.id);
    const element = event?.data.element;
    const subject = isElementFingerprint(element) ? element.name || element.text || element.path : event?.data.url ?? event?.data.key ?? event?.data.text;
    lines.push((index + 1) + '. ' + labels[step.operation] + (typeof subject === 'string' && subject ? ' «' + markdown(subject) + '»' : '')
      + (step.effect === 'mutating' ? (step.confirmations.length ? ' · изменение подтверждено при записи' : ' · требуется подтверждение') : ''));
  }
  return lines.join('\n') + '\n';
}

export function derive(log: readonly TraceEvent[], rulesVersion: RulesVersion = RULES_VERSION): TraceBundle {
  if (rulesVersion !== 1 && rulesVersion !== 2) throw new RangeError('Неизвестная версия правил Tracepack.');
  const allEvents = ordered(log);
  const events = allEvents.filter((event) => !['scroll', 'mousemove', 'pointermove'].includes(event.type));
  const byId = new Map(events.map((event) => [event.id, event]));
  const confirms = collectConfirmations(events);
  const steps = createSteps(events, byId, confirms);
  const aliases = new Map(steps.flatMap((step) => step.observations.map((event) => [event, step] as const)));
  const values = extractValues(events);
  const starts = events.filter((event) => event.type === 'session.start');
  const api = groupApi(events, aliases, confirms);
  const checks: JsonObject[] = [];
  const links: JsonObject[] = [];
  const dropped = new Map<string, number>();
  const sites = new Set<string>();
  const siteRoutes = new Set<string>();
  const eventTypes = new Map<string, number>();
  for (const event of events) {
    eventTypes.set(event.type, (eventTypes.get(event.type) ?? 0) + 1);
    if (event.dropped) dropped.set(event.dropped.kind, (dropped.get(event.dropped.kind) ?? 0) + event.dropped.count);
    if (event.type === 'state' && typeof event.data.step === 'string') checks.push({ state: event.id, step: aliases.get(event.data.step)?.id ?? event.data.step });
    if (event.type === 'tab.link') links.push({ event: event.id, ...event.data });
    if (event.frame === 'f0' && (event.type === 'navigate' || event.type === 'session.start')
      && typeof event.data.url === 'string' && /^https?:\/\//.test(event.data.url)) {
      const url = new URL(event.data.url);
      sites.add(url.origin);
      siteRoutes.add(url.origin + url.pathname);
    }
  }
  const origins = [...sites].sort();
  const process = events[0]?.process ?? null;
  const sessions = [...new Map(events.map((event) => [event.session, { session: event.session, take: event.take }])).values()];
  const routes = [...siteRoutes].sort();
  const manifest: JsonObject = {
    schema: 1, rules_version: rulesVersion, lineage: { process, takes: sessions, skill: sha1Fingerprint(stableJson([process, origins])) },
    site: { origins, routes, fingerprint: sha1Fingerprint(stableJson(routes)) },
    counts: { events: allEvents.length, ignored: allEvents.length - events.length, steps: steps.length,
      api: api.length, values: values.length, takes: sessions.length, by_type: Object.fromEntries(eventTypes) },
    dropped: Object.fromEntries(dropped),
  };
  if (rulesVersion === 2) manifest.consumers = ['script', 'agent', 'hybrid', 'sop'];
  const har = debuggerHar(events);
  const files: Record<string, string> = {
    'manifest.json': stableJson(manifest),
    'recipe.md': recipe(steps, byId, starts),
    'steps.json': stableJson({ steps, tab_links: links, evidence: events }),
    'api.json': stableJson({ requests: api, ...(har ? { har } : {}) }),
    'values.json': stableJson({ values, variables: variations(steps, byId, values) }),
    'verify.json': stableJson({ checks }),
    'repair.schema.json': stableJson(repairSchema),
  };
  const audit = events.filter((event) => event.type.startsWith('export.'));
  if (audit.length) files['export.log'] = audit.map((event) => stableJson({ event: event.id, ts: event.ts, type: event.type, data: event.data })).join('\n') + '\n';
  const limit = CAPTURE_LIMITS.bundleBytesPer100Steps * Math.max(1, Math.ceil(steps.length / 100));
  if (Object.values(files).reduce((sum, file) => sum + byteSize(file), 0) > limit) {
    throw new RangeError('Бандл превышает ' + limit + ' байт. Выберите отдельную попытку или меньший диапазон шагов.');
  }
  return Object.freeze({ files: Object.freeze(files), manifest });
}
