import { sha1Fingerprint } from '../capture/dom/fingerprint.js';
import { CAPTURE_LIMITS } from '../core/budget.js';
import { ZipSizeError, zipFiles } from '../export/zip.js';
import type { ExportSnapshot } from '../export/revisions.js';
import { isElementFingerprint, isTraceEvent, isValueRef, networkTransportEffect } from '../schema/events.js';
import type { JsonObject, JsonValue, TraceEvent, ValueRef } from '../schema/events.js';
import { byteSize, jsonObject, stableJson } from './json.js';
import { redactEvent, redactHistoricalEvent } from './redact.js';
import { repairSchema } from './repair.js';
import { debuggerHar } from './har.js';
import { correlatedNetworkAction, excludedNetwork, verifyOutcomes } from './outcomes.js';

export const RULES_VERSION = 9;
export type RulesVersion = 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9;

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
  execution?: 'observe';
  action_ref?: string;
  triggered_by?: string;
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
  readonly archive?: Uint8Array<ArrayBuffer>;
}

class BundleBudgetError extends RangeError {
  constructor(limit: number) { super('Бандл превышает ' + limit + ' байт.'); }
}

export interface Disclosure {
  file: string;
  receipts: readonly TraceEvent[];
}

export interface DownloadContext {
  revisions: ExportSnapshot[];
  disclosure?: Disclosure;
}

export function exportAudit(files: Record<string, string>, events: readonly TraceEvent[], disclosure?: Disclosure,
  rulesVersion: RulesVersion = RULES_VERSION): void {
  const audit = events.filter((event) => event.type.startsWith('export.'));
  if (disclosure) {
    audit.push(...disclosure.receipts.map(rulesVersion >= 9 ? redactEvent : redactHistoricalEvent));
    files['disclosure.json'] = disclosure.file;
  }
  if (audit.length) files['export.log'] = audit.map((event) => stableJson({ event: event.id, ts: event.ts, type: event.type, data: event.data })).join('\n') + '\n';
}

const labels: Readonly<Record<string, string>> = {
  navigate: 'Откройте страницу', click: 'Нажмите', input: 'Заполните поле', select: 'Выберите значение',
  key: 'Нажмите клавишу', submit: 'Отправьте форму', 'clipboard.copy': 'Скопируйте значение',
  'clipboard.cut': 'Вырежьте значение', 'clipboard.paste': 'Вставьте значение', 'tab.open': 'Откройте вкладку',
  'tab.activate': 'Переключитесь на вкладку', 'tab.close': 'Закройте вкладку', upload: 'Загрузите файл',
  download: 'Проверьте загрузку', dialog: 'Обработайте диалог', 'drag.drop': 'Перетащите элемент', annotate: 'Метка',
};

function compareAttempt(a: TraceEvent, b: TraceEvent): number {
  return a.take - b.take || (a.session < b.session ? -1 : a.session > b.session ? 1 : 0);
}

function ordered(input: readonly TraceEvent[], rulesVersion: RulesVersion = RULES_VERSION): TraceEvent[] {
  const events = input.map((event) => {
    if (!isTraceEvent(event)) throw new TypeError('Лог содержит неверный конверт события.');
    return rulesVersion >= 9 ? redactEvent(event) : redactHistoricalEvent(event);
  });
  events.sort((a, b) => compareAttempt(a, b) || a.seq - b.seq);
  if (new Set(events.map((event) => event.id)).size !== events.length) throw new Error('Лог содержит повторный ID.');
  if (new Set(events.map((event) => event.process)).size > 1) throw new Error('Попытки должны принадлежать одному процессу.');
  return events;
}

function stepOrder(events: readonly TraceEvent[]): TraceEvent[] {
  const steps = events.filter((event) => Object.hasOwn(labels, event.type));
  const navigation = new Map<string, { at: number; seq: number }>();
  const routeKey = (event: TraceEvent): string => JSON.stringify([event.session, event.tab, event.frame, event.nav]);
  for (const event of events) {
    if (event.type === 'navigate' || event.type === 'session.start') {
      navigation.set(routeKey(event), { at: event.ts, seq: event.seq });
    }
  }
  // Часы webNavigation и страницы могут расходиться, а пакет действий приходит позже перехода.
  // Переход начинается не позднее первого шага, снятого на его маршруте.
  const positions = steps.map((event) => {
    const boundary = navigation.get(routeKey(event));
    if (boundary && event.type !== 'navigate') boundary.at = Math.min(boundary.at, event.ts);
    return { event, boundary };
  });
  positions.sort((a, b) => compareAttempt(a.event, b.event)
    || (a.event.type === 'navigate' ? a.boundary?.at ?? a.event.ts : a.event.ts)
      - (b.event.type === 'navigate' ? b.boundary?.at ?? b.event.ts : b.event.ts)
    || (a.boundary?.seq ?? a.event.seq) - (b.boundary?.seq ?? b.event.seq)
    || Number(b.event.type === 'navigate') - Number(a.event.type === 'navigate') || a.event.seq - b.event.seq);
  return positions.map(({ event }) => event);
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

function printableKey(event: TraceEvent): boolean {
  return event.type === 'key' && (event.data.printable === true || event.data.key === '[redacted]');
}

function sameInputField(a: TraceEvent, b: TraceEvent): boolean {
  const first = a.data.element;
  const second = b.data.element;
  return a.session === b.session && a.window === b.window && a.tab === b.tab && a.frame === b.frame && a.nav === b.nav
    && isElementFingerprint(first) && isElementFingerprint(second) && first.fp === second.fp;
}

function editingKeys(events: readonly TraceEvent[]): ReadonlySet<string> {
  const result = new Set<string>();
  let input: TraceEvent | undefined;
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]!;
    if (event.type === 'input') {
      input = event;
      continue;
    }
    if (event.type !== 'key' || !input || input.ts - event.ts > 800 || !sameInputField(event, input)) {
      input = undefined;
      continue;
    }
    if (printableKey(event)) {
      result.add(event.id);
      continue;
    }
    const { key, code, ctrl, ctrlKey, meta, metaKey, alt, altKey } = event.data;
    const inputType = input.data.inputType;
    const backward = key === 'Backspace' && typeof inputType === 'string' && /^delete.*Backward$/.test(inputType);
    const forward = key === 'Delete' && typeof inputType === 'string' && /^delete.*Forward$/.test(inputType);
    const space = key === 'Unidentified' && code === 'Space' && !(ctrl || ctrlKey || meta || metaKey || alt || altKey);
    const newline = key === 'Enter' && (inputType === 'insertParagraph' || inputType === 'insertLineBreak');
    if (backward || forward || space || newline || key === 'Shift' || key === 'Control' || key === 'Process') result.add(event.id);
    else input = undefined;
  }
  return result;
}

function createSteps(events: readonly TraceEvent[], byId: ReadonlyMap<string, TraceEvent>, confirms: ReadonlyMap<string, string[]>,
  rules: RulesVersion): Step[] {
  const steps: Step[] = [];
  const folded = rules >= 8 ? editingKeys(events) : new Set<string>();
  let precedingKeys: string[] = [];
  let pending: Step | null = null;
  for (const event of events) {
    if (!Object.hasOwn(labels, event.type)) continue;
    const operation = event.type;
    // Итоговый ввод заменяет печатные клавиши в рецепте. Все исходные события остаются в evidence.
    if (folded.has(event.id)) {
      precedingKeys.push(event.id);
      continue;
    }
    if (printableKey(event)) continue;
    const observations = [...precedingKeys, event.id];
    precedingKeys = [];
    const confirmations = [...new Set(observations.flatMap((id) => confirms.get(id) ?? []))];
    const element = isElementFingerprint(event.data.element) ? event.data.element : null;
    const value = isValueRef(event.data.value) ? event.id + '#/value' : null;
    const canMerge = operation === 'input' || operation === 'clipboard.paste';
    const previousElement = pending?.subject ? byId.get(pending.subject)?.data.element : null;
    if (canMerge && element && isElementFingerprint(previousElement) && element.fp === previousElement.fp
      && pending && pending.session === event.session && pending.frame === event.frame && pending.tab === event.tab && pending.nav === event.nav
      && (rules < 8 || (pending.window === event.window && operation !== 'clipboard.paste'))) {
      pending.observations.push(...observations);
      pending.value = rules >= 8 ? value : value ?? pending.value;
      if (operation === 'clipboard.paste') pending.operation = operation;
      if (rules >= 8) pending.confirmations = [...new Set([...pending.confirmations, ...confirmations])];
      continue;
    }
    const step: Step = { id: event.id, operation, session: event.session, take: event.take, tab: event.tab,
      window: event.window, frame: event.frame, nav: event.nav, observations, subject: element ? event.id : null,
      value, effect: typeof event.data.effect === 'string' ? event.data.effect : 'unknown', confirmations };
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

export interface RecordedInput {
  step: string;
  number: number;
  field: string;
  event: TraceEvent;
  value: ValueRef;
}

function recordedInputs(steps: readonly Step[], events: ReadonlyMap<string, TraceEvent>): RecordedInput[] {
  return steps.flatMap((step, index) => {
    if (!step.value || (step.operation !== 'input' && step.operation !== 'clipboard.paste')) return [];
    const event = events.get(step.value.split('#', 1)[0]!);
    if (event?.type !== 'input' || !isValueRef(event.data.value) || !isElementFingerprint(event.data.element)) return [];
    const { attrs, tag, name, text } = event.data.element;
    const field = (name !== text ? name : null) || attrs['aria-label'] || attrs.placeholder || attrs.name || attrs.id || attrs.title || tag;
    return [{ step: step.id, number: index + 1, field, event, value: event.data.value }];
  });
}

export function listRecordedInputs(log: readonly TraceEvent[]): RecordedInput[] {
  const events = ordered(log);
  const byId = new Map(events.map((event) => [event.id, event]));
  return recordedInputs(createSteps(stepOrder(events), byId, collectConfirmations(events), RULES_VERSION), byId);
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

function groupApi(events: readonly TraceEvent[], byId: ReadonlyMap<string, TraceEvent>, aliases: ReadonlyMap<string, Step>, confirms: ReadonlyMap<string, string[]>,
  rules: RulesVersion, excluded?: ReadonlyMap<string, string>): ApiEntry[] {
  const grouped = new Map<string, ApiEntry>();
  for (const event of events) {
    if (event.type !== 'net') continue;
    const { method = null, url = null, status = null, req_shape = [], res_shape = {} } = event.data;
    const effect = rules >= 7 ? networkTransportEffect(method) : event.data.effect ?? null;
    const facts: JsonObject = {};
    if (rules >= 7) {
      facts.effect_basis = 'http_method';
      facts.response_body_status = event.data.response_body_status ?? 'unknown';
      for (const field of ['capture_state', 'response_headers', 'redirected']) {
        if (event.data[field] !== undefined) facts[field] = event.data[field]!;
      }
    }
    const key = stableJson([method, url, status, effect, req_shape, res_shape, facts]);
    const item = grouped.get(key) ?? { id: event.id, method, url, status, effect, req_shape, res_shape, ...facts, observations: [], steps: [] };
    item.observations.push(event.id);
    const trigger = rules >= 7 ? correlatedNetworkAction(event, byId, true)?.id : jsonObject(event.data.initiator)?.event;
    const step = typeof trigger === 'string' ? aliases.get(trigger) : undefined;
    if (step && !item.steps.includes(step.id)) item.steps.push(step.id);
    if (step && !excluded?.has(event.id)) {
      if (effect === 'mutating') {
        step.effect = 'mutating';
        if (rules >= 7) step.effect_basis = 'http_method';
      }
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

function markObservedRangeClicks(steps: readonly Step[], byId: ReadonlyMap<string, TraceEvent>): void {
  const selections = new Map<string, Step>();
  for (const step of steps) {
    const event = byId.get(step.id)!;
    const element = event.data.element;
    if (!isElementFingerprint(element) || element.attrs.type?.toLowerCase() !== 'range') continue;
    if (step.operation === 'select' && isValueRef(event.data.value)) selections.set(step.id, step);
    if (step.operation !== 'click' || typeof event.data.range_change !== 'string') continue;
    const selection = selections.get(event.data.range_change);
    if (!selection || selection.session !== step.session || selection.window !== step.window || selection.tab !== step.tab
      || selection.frame !== step.frame || selection.nav !== step.nav) continue;
    const changed = byId.get(selection.id)!;
    if (changed.ts > event.ts || !isElementFingerprint(changed.data.element) || changed.data.element.fp !== element.fp) continue;
    step.execution = 'observe';
    step.action_ref = selection.id;
  }
}

function markObservedEnter(steps: readonly Step[], byId: ReadonlyMap<string, TraceEvent>, api: readonly ApiEntry[],
  events: readonly TraceEvent[]): void {
  const networkSteps = new Set(api.flatMap((item) => item.steps));
  const mutations = new Set(api.filter((item) => item.effect === 'mutating').flatMap((item) => item.steps));
  const stateSteps = new Set(events.filter((event) => event.type === 'state').map((event) => event.data.step));
  for (let index = 1; index < steps.length; index += 1) {
    const key = steps[index - 1]!;
    const click = steps[index]!;
    if (key.operation !== 'key' || key.subject !== null || key.effect !== 'unknown' || click.operation !== 'click'
      || key.session !== click.session || key.tab !== click.tab || key.frame !== click.frame || key.nav !== click.nav
      || networkSteps.has(key.id) || stateSteps.has(key.id) || !mutations.has(click.id) || !click.confirmations.length) continue;
    const pressed = byId.get(key.id)!;
    const clicked = byId.get(click.id)!;
    if (pressed.data.key !== 'Enter' || clicked.ts - pressed.ts > 1200) continue;
    // У старого Enter нет цели или своего результата. Изменяющий запрос привязан к подтверждённому клику.
    key.execution = 'observe';
    key.action_ref = click.id;
  }
}

const markdown = (value: string): string => value.replace(/[\r\n\t]+/g, ' ').replace(/[\\<>[\]*_\u0060#|]/g, '\\$&').slice(0, 180);

function markObservedClipboardKeys(steps: readonly Step[], byId: ReadonlyMap<string, TraceEvent>): void {
  const operations = new Map([['c', 'clipboard.copy'], ['x', 'clipboard.cut'], ['v', 'clipboard.paste']]);
  for (let index = 1; index < steps.length; index += 1) {
    const key = steps[index - 1]!;
    const clipboard = steps[index]!;
    if (key.operation !== 'key' || key.session !== clipboard.session || key.tab !== clipboard.tab
      || key.frame !== clipboard.frame || key.nav !== clipboard.nav) continue;
    const event = byId.get(key.id)!;
    const { ctrl, ctrlKey, meta, metaKey, key: pressed } = event.data;
    if (!(ctrl || ctrlKey || meta || metaKey) || typeof pressed !== 'string'
      || operations.get(pressed.toLowerCase()) !== clipboard.operation || byId.get(clipboard.id)!.ts - event.ts > 1200) continue;
    key.execution = 'observe';
    key.action_ref = clipboard.id;
  }
}

function keyDescription(event: TraceEvent): string {
  const data = event.data;
  const key = data.key === 'Unidentified' && data.code === 'Space' ? 'Пробел' : data.key;
  const modifiers = [
    (data.ctrl || data.ctrlKey) && key !== 'Control' ? 'Ctrl' : '',
    (data.alt || data.altKey) && key !== 'Alt' ? 'Alt' : '',
    (data.shift || data.shiftKey) && key !== 'Shift' ? 'Shift' : '',
    (data.meta || data.metaKey) && key !== 'Meta' ? 'Meta' : '',
    typeof key === 'string' ? key : '',
  ];
  return modifiers.filter(Boolean).join('+');
}

function recipe(steps: readonly Step[], byId: ReadonlyMap<string, TraceEvent>, starts: readonly TraceEvent[], rules: RulesVersion,
  inputs: ReadonlyMap<string, RecordedInput>, incomplete: boolean): string {
  const lines = ['# Сценарий Tracepack', '', 'Файлы steps.json, values.json, verify.json и api.json связываются по идентификаторам.',
    'Для тестового хоста подставьте его origin, сохранив пути. Для значений без примера задайте входной параметр.',
    'Перед изменяющим шагом проверьте согласие на запуск. Поле triggered_by указывает на действие, уже вызвавшее отправку формы.',
  ];
  if (steps.some((step) => step.execution === 'observe')) {
    lines.push('Поле execution со значением observe обозначает наблюдение. Для изменения используйте шаг из action_ref один раз.');
  }
  if (rules >= 7 && steps.some((step) => step.operation === 'clipboard.paste')) {
    lines.push('Для переноса значения между вкладками найдите origin.from.event в values.json. Считайте значение из элемента источника и заполните им целевое поле. Для текстового поля используйте текущее значение поля.');
  }
  if (inputs.size) {
    lines.push('Итоговые значения полей перечислены в values.json в массиве inputs. Точный текст доступен в disclosure.json при явном выборе. Связывайте записи по полю value. Если источника или текста нет, запросите параметр.');
  }
  if (rules >= 8 && incomplete) lines.push('Полнота записи не подтверждена. Сведения о пропусках перечислены в manifest.json в разделе dropped.');
  let session = '';
  for (const [index, step] of steps.entries()) {
    if (step.session !== session) {
      session = step.session;
      const start = starts.find((candidate) => candidate.session === session);
      const goal = start?.data.goal;
      lines.push('', '## Попытка ' + step.take + (typeof goal === 'string' && goal ? ' · ' + markdown(goal) : ''), '');
      if (rules >= 8 && typeof start?.data.url === 'string' && start.data.url) lines.push('Начальная страница «' + markdown(start.data.url) + '».', '');
    }
    const event = byId.get(step.id);
    const element = event?.data.element;
    const input = inputs.get(step.id);
    const subject = input?.field ?? (rules >= 8 && step.operation === 'key' && event ? keyDescription(event)
      : isElementFingerprint(element) ? element.name || element.text || element.path : event?.data.url ?? event?.data.key ?? event?.data.text);
    if (step.execution === 'observe') {
      const observed = step.action_ref ? byId.get(step.action_ref)?.type : undefined;
      const description = observed?.startsWith('clipboard.') ? 'Сочетание клавиш наблюдалось при переносе значения. Используйте связанный шаг.'
        : step.operation === 'click' ? 'Клик завершил выбор значения ползунка. Итоговое значение указано в связанном шаге выбора.'
        : 'Наблюдение «Enter». Для изменения используйте подтверждённое действие в следующем шаге.';
      lines.push((index + 1) + '. ' + description);
      continue;
    }
    lines.push((index + 1) + '. ' + labels[step.operation] + (typeof subject === 'string' && subject ? ' «' + markdown(subject) + '»' : '')
      + (input ? ' · параметр input_' + input.number : '')
      + (step.effect === 'mutating' ? (step.confirmations.length ? ' · изменение подтверждено при записи' : ' · требуется подтверждение') : ''));
  }
  return lines.join('\n') + '\n';
}

export function derive(log: readonly TraceEvent[], rulesVersion: RulesVersion = RULES_VERSION, context?: DownloadContext): TraceBundle {
  if (![1, 2, 3, 4, 5, 6, 7, 8, 9].includes(rulesVersion)) {
    throw new RangeError('Неизвестная версия правил Tracepack.');
  }
  const allEvents = ordered(log, rulesVersion);
  const events = allEvents.filter((event) => !['scroll', 'mousemove', 'pointermove'].includes(event.type));
  const byId = new Map(events.map((event) => [event.id, event]));
  const confirms = collectConfirmations(events);
  const steps = createSteps(rulesVersion >= 3 ? stepOrder(events) : events, byId, confirms, rulesVersion);
  const inputs = rulesVersion >= 8 ? recordedInputs(steps, byId) : [];
  const aliases = new Map(steps.flatMap((step) => step.observations.map((event) => [event, step] as const)));
  const values = extractValues(events);
  const starts = events.filter((event) => event.type === 'session.start');
  const excluded = rulesVersion >= 6 ? excludedNetwork(events) : undefined;
  const api = groupApi(events, byId, aliases, confirms, rulesVersion, excluded);
  if (rulesVersion >= 4) markObservedEnter(steps, byId, excluded ? api.filter((item) => !excluded.has(item.id)) : api, events);
  if (rulesVersion >= 7) {
    markObservedRangeClicks(steps, byId);
    markObservedClipboardKeys(steps, byId);
    for (const step of steps) if (step.effect === 'mutating' && !step.effect_basis) step.effect_basis = 'action_heuristic';
  }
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
  if (context) manifest.revisions = context.revisions;
  if (rulesVersion >= 2) manifest.consumers = ['script', 'agent', 'hybrid', 'sop'];
  // Версия создателя HAR закреплена за версией правил экспорта.
  const har = debuggerHar(events, rulesVersion >= 4 ? '0.1.1' : '0.1.0');
  const verification = excluded ? verifyOutcomes(events, steps, aliases, byId, excluded, rulesVersion >= 7) : {};
  const incomplete = events.some((event) => event.type === 'session.stop' && event.data.incomplete === true)
    || [...dropped.keys()].some((kind) => kind === 'capture.source.unavailable' || kind.startsWith('delivery.') && kind.endsWith('.unconfirmed'));
  const files: Record<string, string> = {
    'manifest.json': stableJson(manifest),
    'recipe.md': recipe(steps, byId, starts, rulesVersion, new Map(inputs.map((input) => [input.step, input])), incomplete),
    'steps.json': stableJson({ steps, tab_links: links, evidence: events }),
    'api.json': stableJson({ requests: api, ...(har ? { har } : {}) }),
    'values.json': stableJson({ values, variables: variations(steps, byId, values), ...(rulesVersion >= 8 ? {
      inputs: inputs.map(({ number, step, field, event, value }) => ({ id: 'input_' + number, step, field,
        value: event.id + '#/value', class: value.class, len: value.len, origin: value.origin,
        ...(event.data.value_truncated === true ? { truncated: true } : {}) })),
    } : {}) }),
    'verify.json': stableJson({ checks, ...verification }),
    'repair.schema.json': stableJson(repairSchema),
  };
  exportAudit(files, events, context?.disclosure, rulesVersion);
  const limit = CAPTURE_LIMITS.bundleBytesPer100Steps * Math.max(1, Math.ceil(steps.length / 100));
  const size = Object.values(files).reduce((sum, file) => sum + byteSize(file), 0);
  if (rulesVersion < 5) {
    if (size > limit) throw new BundleBudgetError(limit);
    return Object.freeze({ files: Object.freeze(files), manifest });
  }
  let archive = zipFiles(files, size > limit);
  if (size <= limit && archive.byteLength > limit) archive = zipFiles(files, true);
  if (archive.byteLength > limit) throw new BundleBudgetError(limit);
  return Object.freeze({ files: Object.freeze(files), manifest, archive });
}

export function deriveDownload(log: readonly TraceEvent[], context?: DownloadContext): {
  files: Readonly<Record<string, string>>; archive: Uint8Array<ArrayBuffer>; format: 'bundle' | 'journal';
} {
  try {
    const { files, archive } = derive(log, RULES_VERSION, context);
    return { files, archive: archive ?? zipFiles(files), format: 'bundle' };
  } catch (error) {
    if (!(error instanceof BundleBudgetError) && !(error instanceof ZipSizeError)) throw error;
  }
  const events = ordered(log);
  const files: Record<string, string> = {
    'journal.manifest.json': stableJson({ format: 'tracepack-journal', schema: 1, rules_version: RULES_VERSION,
      reason: 'bundle_budget', events: events.length, ...(context ? { revisions: context.revisions } : {}) }),
    'events.ndjson': events.map((event) => stableJson(event)).join('\n') + '\n',
    'README.md': '# Журнал Tracepack\n\nОбычный бандл превысил бюджет. В `events.ndjson` сохранены события выбранных попыток в порядке журнала.\n',
  };
  exportAudit(files, events, context?.disclosure);
  return { files, archive: zipFiles(files, true), format: 'journal' };
}
