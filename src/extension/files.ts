import { CAPTURE_LIMITS } from '../core/budget.js';
import { uuidv7 } from '../core/ids.js';
import type { EventLog } from '../core/log.js';
import { classifyValue, isPersonalFieldLabel, type ValueContext } from '../core/privacy.js';
import { MAX_VALUE_BYTES } from '../capture/dom/shared.js';
import { allowsCapture } from '../capture/privacy.js';
import type { ControlMessage, FieldTextChoice, FieldTextChoices, HistorySnapshot } from '../capture/protocol.js';
import { deriveDownload, exportAudit, listRecordedInputs, RULES_VERSION } from '../derive/bundle.js';
import type { Disclosure, DownloadContext, RecordedInput } from '../derive/bundle.js';
import { byteSize, stableJson } from '../derive/json.js';
import { redactEvent } from '../derive/redact.js';
import { journalParts } from '../export/parts.js';
import { latestRevision, PAGE_SIZE, resolveRevision, revisionHistory, revisionPages } from '../export/revisions.js';
import type { ExportSnapshot } from '../export/revisions.js';
import { toBase64, ZipSizeError, zipFiles } from '../export/zip.js';
import { isElementFingerprint, isUuidV7, isValueRef } from '../schema/events.js';
import type { JsonObject, JsonValue, TraceEvent, ValueRef } from '../schema/events.js';
import { deliver } from './delivery.js';
import type { ExportResult } from './delivery.js';
import { snapshotsWithIssues } from './history.js';
import { core, current, draft, serial } from './recording.js';
import { lastRoute } from './routes.js';

export type { ExportResult } from './delivery.js';

const MAX_FIELD_TEXTS = 200;

interface RevealTarget {
  event: TraceEvent;
  value: ValueRef;
  path: string;
}

export async function readEntries(session: string, maxBytes = 10_000_000): Promise<TraceEvent[]> {
  const { log } = await core();
  const all: TraceEvent[] = [];
  let afterSeq = -1;
  let bytes = 0;
  for (;;) {
    const page = await log.readSession(session, { afterSeq });
    for (const item of page) {
      bytes += byteSize(JSON.stringify(item));
      if (bytes > maxBytes) throw new RangeError('Сессия превышает лимит чтения. Журнал сохранён.');
      all.push(item);
    }
    if (page.length < 256) return all;
    afterSeq = page.at(-1)!.seq;
  }
}

export async function exportSnapshots(sessions: readonly TraceEvent[], referenceSession?: unknown): Promise<Record<string, ExportSnapshot>> {
  const { log, vault } = await core();
  const result: Record<string, ExportSnapshot> = {};
  await Promise.all(sessions.map(async ({ session }) => {
    const [stop] = await log.recent(session, 1, 'session.stop');
    if (stop) {
      const revision = await latestRevision(log, stop);
      result[session] = session === referenceSession ? { ...revision, rawAvailable: await vault.hasRaw(session) } : revision;
    }
  }));
  return result;
}

export async function exportRevisions(session: string): Promise<HistorySnapshot[]> {
  const { log } = await core();
  const [stop] = await log.recent(session, 1, 'session.stop');
  return stop ? snapshotsWithIssues(log, session, await revisionHistory(log, stop)) : [];
}

function values(events: readonly TraceEvent[]): RevealTarget[] {
  const results: RevealTarget[] = [];
  for (const event of events) {
    const visit = (value: JsonValue, path: string): void => {
      if (isValueRef(value)) {
        if (value.raw_ref) results.push({ event, value, path });
      } else if (value && typeof value === 'object') {
        for (const [name, child] of Object.entries(value)) visit(child, path + '/' + name.replace(/~/g, '~0').replace(/\//g, '~1'));
      }
    };
    visit(redactEvent(event).data, '');
  }
  return results;
}

export async function discloseOptions(session: string, requested?: unknown): Promise<unknown> {
  const { log, vault } = await core();
  if (!await vault.hasRaw(session)) return [];
  const [stop] = await log.recent(session, 1, 'session.stop');
  const through = stop ? (await resolveRevision(log, stop, requested)).through : (await log.recent(session, 1))[0]?.seq ?? 0;
  const result = [];
  const seen = new Set<string>();
  for (let end = through; end > 0 && result.length < 200;) {
    const after = Math.max(0, end - PAGE_SIZE);
    const page = await log.readSession(session, { afterSeq: after, limit: end - after });
    const candidates = values([...page].reverse()).filter(canRevealIndividually);
    const present = await vault.availableRefs(session, candidates.map(({ value }) => value.raw_ref!));
    for (const { event, value, path } of candidates) {
      const ref = value.raw_ref!;
      if (!present.has(ref) || seen.has(ref)) continue;
      seen.add(ref);
      result.push({ event: event.id, ref, class: value.class, len: value.len, path, type: event.type });
      if (result.length === 200) break;
    }
    end = after;
  }
  return result;
}

async function selectedRevisions(log: EventLog, message: ControlMessage): Promise<{
  revisions: ExportSnapshot[];
  attempts: { primary: number; comparison?: number };
}> {
  const sessions = message.sessions;
  if (!Array.isArray(sessions) || sessions.length < 1 || sessions.length > 2 || !sessions.every(isUuidV7)
    || new Set(sessions).size !== sessions.length) throw new Error('Выберите одну или две завершённые попытки.');
  const requested = message.snapshots;
  if (requested !== undefined && (requested === null || typeof requested !== 'object' || Array.isArray(requested)
    || Object.keys(requested).length !== sessions.length || !sessions.every((id) => Object.hasOwn(requested, id)
      && Number.isSafeInteger((requested as Record<string, unknown>)[id])))) {
    throw new Error('Укажите версию каждой выбранной попытки.');
  }
  const stops = await Promise.all(sessions.map(async (session) => {
    const [stop] = await log.recent(session, 1, 'session.stop');
    if (!stop) throw new Error('Перед экспортом завершите запись.');
    return stop;
  }));
  if (new Set(stops.map((stop) => stop.process)).size !== 1) throw new Error('Попытки должны принадлежать одному процессу.');
  const [primary, comparison] = stops;
  const attempts = { primary: primary!.take, ...(comparison ? { comparison: comparison.take } : {}) };
  stops.sort((a, b) => a.take - b.take || (a.session < b.session ? -1 : a.session > b.session ? 1 : 0));
  const revisions = await Promise.all(stops.map((stop) => resolveRevision(log, stop, (requested as Record<string, unknown> | undefined)?.[stop.session])));
  return { revisions, attempts };
}

async function compactLog(log: EventLog, revisions: readonly ExportSnapshot[]): Promise<TraceEvent[] | null> {
  const events: TraceEvent[] = [];
  for (const { session, through } of revisions) {
    let bytes = 0;
    for await (const page of revisionPages(log, session, through)) {
      for (const event of page) {
        bytes += byteSize(JSON.stringify(event));
        if (bytes > 5_000_000) return null;
        events.push(event);
      }
    }
  }
  return events;
}

function isVaultRef(value: unknown): value is string {
  return typeof value === 'string' && value.startsWith('vault:') && isUuidV7(value.slice(6));
}

const credentialFieldLabel = /(?:^|[^\p{L}\p{N}])(?:пароль|токен|секрет|код подтверждения)(?=$|[^\p{L}\p{N}])/iu;

function fieldContext(input: RecordedInput): { context: ValueContext; sensitiveLabel: boolean } {
  const element = input.event.data.element;
  const attrs = isElementFingerprint(element) ? element.attrs : {};
  const labels = [attrs.name, attrs.id, attrs['aria-label'], attrs.placeholder, attrs.title, input.field];
  return {
    context: { surface: 'field', name: attrs.name ?? attrs.id ?? input.field,
      ...(attrs.type ? { inputType: attrs.type } : {}) },
    sensitiveLabel: labels.some((name) => name && (isPersonalFieldLabel(name) || credentialFieldLabel.test(name)
      || classifyValue('', { surface: 'field', name }).class === 'secret')),
  };
}

function inputStatus(input: RecordedInput): FieldTextChoice['status'] {
  if (input.event.data.value_truncated === true) return 'truncated';
  const { context, sensitiveLabel } = fieldContext(input);
  if (input.value.class !== 'plain' || input.event.data.privacy !== undefined || sensitiveLabel
    || classifyValue('', context).class !== 'plain') return 'protected';
  if (input.value.len === 0) return 'empty';
  return isVaultRef(input.value.raw_ref) ? 'available' : 'unavailable';
}

function inputHost(event: TraceEvent): string | undefined {
  const url = event.data.location;
  if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) return undefined;
  try { return new URL(url).hostname || undefined; }
  catch { return undefined; }
}

async function selectedInputRevision(log: EventLog, session: string, requested: unknown): Promise<ExportSnapshot> {
  const [stop] = await log.recent(session, 1, 'session.stop');
  if (!stop) throw new Error('Перед просмотром завершите запись.');
  return resolveRevision(log, stop, requested);
}

const inputProjections = new WeakMap<EventLog, { scope: { session: string; through: number }; pending: Promise<RecordedInput[]> }>();

function readInputs(log: EventLog, revision: ExportSnapshot): Promise<RecordedInput[]> {
  const { session, through } = revision;
  const previous = inputProjections.get(log);
  if (previous?.scope.session === session && previous.scope.through === through) return previous.pending;
  const scope = { session, through };
  const discard = () => { if (inputProjections.get(log)?.scope === scope) inputProjections.delete(log); };
  // Срез immutable. Кэшируем только метаданные одной ревизии, а vault проверяем при каждом чтении.
  const pending = (async () => {
    const events = await compactLog(log, [revision]);
    if (!events) throw new Error('Запись слишком велика для просмотра полей. Доступен экспорт журнала.');
    const inputs = listRecordedInputs(events);
    if (byteSize(JSON.stringify(inputs)) > 512_000) discard();
    return inputs;
  })().catch((error: unknown) => {
    discard();
    throw error;
  });
  inputProjections.set(log, { scope, pending });
  return pending;
}

export async function fieldTextOptions(session: string, requested: unknown): Promise<FieldTextChoices> {
  const { log, vault } = await core();
  const revision = await selectedInputRevision(log, session, requested);
  const inputs = await readInputs(log, revision);
  const choices = inputs.slice(0, MAX_FIELD_TEXTS).map((input) => ({ input, status: inputStatus(input) }));
  const refs = await vault.availableRefs(session, choices.flatMap(({ input, status }) => status === 'available' ? [input.value.raw_ref!] : []));
  const fields: FieldTextChoice[] = choices.map(({ input, status }) => {
    const ref = input.value.raw_ref;
    const host = inputHost(input.event);
    return { number: input.number, field: input.field, len: input.value.len,
      origin: input.value.origin.kind, ...(host ? { host } : {}),
      ...(status === 'available' ? (refs.has(ref!) ? { status, ref: ref! } : { status: 'unavailable' }) : { status }) };
  });
  return { fields, total: inputs.length };
}

async function readFieldText(input: RecordedInput): Promise<string> {
  if (inputStatus(input) !== 'available') throw new Error('Поле скрыто или исходный текст недоступен.');
  const { vault } = await core();
  const ref = input.value.raw_ref!;
  if (!await vault.hasRaw(input.event.session, ref)) throw new Error('Исходный текст поля недоступен.');
  const raw = await vault.readRaw(ref);
  if (raw === null || raw.length !== input.value.len) throw new Error('Исходный текст поля недоступен.');
  if (input.event.data.value_truncated !== false && byteSize(raw) >= MAX_VALUE_BYTES - 3) {
    throw new Error('Старое значение могло быть усечено. Запишите это поле заново.');
  }
  if (classifyValue(raw, fieldContext(input).context).class !== 'plain') {
    throw new Error('Текст содержит чувствительное значение.');
  }
  return raw;
}

export async function previewFieldText(session: string, requested: unknown, reference: unknown): Promise<string> {
  if (!isVaultRef(reference)) throw new Error('Выберите текст поля.');
  const { log } = await core();
  const inputs = await readInputs(log, await selectedInputRevision(log, session, requested));
  const input = inputs.find(({ value }) => value.raw_ref === reference);
  if (!input) throw new Error('Значение поля отсутствует в выбранной версии.');
  return serial(() => readFieldText(input));
}

async function revealReceipts(log: EventLog, revisions: readonly ExportSnapshot[], targets: readonly RevealTarget[]): Promise<TraceEvent[]> {
  const session = targets[0]!.event.session;
  const through = revisions.find((item) => item.session === session)!.through;
  const snapshots = Object.fromEntries(revisions.map((revision) => [revision.session, revision.through]));
  const selection = stableJson(snapshots);
  const eventsByRef = new Map(targets.map(({ event, value }) => [value.raw_ref!, event.id]));
  const originals = new Map<string, TraceEvent>();
  let after = through;
  while (originals.size < eventsByRef.size) {
    const grants = await log.readSession(session, { afterSeq: after, type: 'export.reveal', limit: PAGE_SIZE, maxBytes: 512_000 });
    if (!grants.length) break;
    for (const grant of grants) {
      const { reference, event, snapshots: scope } = grant.data;
      if (typeof reference === 'string' && !originals.has(reference) && eventsByRef.get(reference) === event
        && scope !== undefined && stableJson(scope) === selection) originals.set(reference, grant);
    }
    after = grants.at(-1)!.seq;
  }
  // Каждое подтверждение дописывается в журнал. Повторный ZIP ссылается на первые квитанции этой версии.
  const grants = targets.map(({ event, value, path }) => {
    const original = originals.get(value.raw_ref!);
    const { process, take, tab, window, frame, nav, surface } = event;
    return { v: 1 as const, session, process, take, tab, window, frame, nav, surface, id: uuidv7(), ts: Date.now(), type: 'export.reveal',
      data: { reference: value.raw_ref, event: event.id, path, class: value.class, through, snapshots,
        ...(original ? { original_receipt: original.id } : {}) }, dropped: null };
  });
  const receipts = await log.append(grants.map((event) => ({ event })));
  if (receipts.length !== grants.length) throw new Error('Журнал раскрытия недоступен.');
  return grants.map((grant, index) => originals.get(grant.data.reference!) ?? { ...grant, seq: receipts[index]!.seq });
}

function isScreenshot(target: RevealTarget): boolean {
  return target.event.type === 'capture.screenshot' && target.path === '/image' && target.event.data.mime === 'image/webp';
}

function canRevealIndividually(target: RevealTarget): boolean {
  return target.value.class !== 'secret' || isScreenshot(target);
}

async function reveal(log: EventLog, revisions: readonly ExportSnapshot[], primary: ExportSnapshot, reference: string): Promise<Disclosure> {
  for await (const page of revisionPages(log, primary.session, primary.through)) {
    const target = values(page).find(({ value }) => value.raw_ref === reference);
    if (!target) continue;
    return serial(async () => {
      if (!canRevealIndividually(target)) throw new Error('Значение скрыто правилами приватности.');
      const { vault } = await core();
      if (!await vault.hasRaw(primary.session, reference)) throw new Error('Сырое значение недоступно.');
      const raw = await vault.readRaw(reference);
      if (raw === null) throw new Error('Сырое значение недоступно.');
      const allowed = isScreenshot(target) ? raw.startsWith('data:image/webp;base64,') : classifyValue(raw).class !== 'secret';
      if (!allowed) throw new Error('Значение скрыто правилами приватности.');
      const receipts = await revealReceipts(log, revisions, [target]);
      return { receipts, file: stableJson({ reference, event: target.event.id, path: target.path, raw }) };
    });
  }
  throw new Error('Значение отсутствует в выбранных версиях попыток.');
}

async function revealFieldTexts(log: EventLog, revisions: readonly ExportSnapshot[], choices: readonly RecordedInput[],
  references: readonly string[]): Promise<Disclosure> {
  const selected = new Set(references);
  const inputs = choices.filter(({ value }) => value.raw_ref !== null && selected.has(value.raw_ref));
  if (inputs.length !== selected.size) throw new Error('Выберите итоговые значения полей основной попытки.');
  return serial(async () => {
    const fields = [];
    for (const input of inputs) {
      const raw = await readFieldText(input).catch((error: unknown) => {
        const detail = error instanceof Error ? error.message : 'Исходный текст поля недоступен.';
        throw new Error('Шаг ' + input.number + ' в основной попытке. ' + detail);
      });
      fields.push({ reference: input.value.raw_ref!, event: input.event.id, path: '/value', value: input.event.id + '#/value', step: input.step, raw });
    }
    const receipts = await revealReceipts(log, revisions, inputs.map(({ event, value }) => ({ event, value, path: '/value' })));
    return { receipts, file: stableJson({ inputs: fields }) };
  });
}

async function downloadParts(log: EventLog, context: DownloadContext,
  save: (archive: Uint8Array, basename: string) => Promise<void>): Promise<void> {
  const { revisions, disclosure } = context;
  const parts: JsonObject[] = [];
  let events = 0;
  for await (const { range, archive } of journalParts(log, revisions)) {
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', archive));
    const sha256 = Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('');
    await save(archive, range.file);
    parts.push({ ...range, bytes: archive.length, sha256 });
    events += range.events;
  }
  const files: Record<string, string> = {
    'parts.manifest.json': stableJson({ schema: 1, format: 'tracepack-journal-parts', rules_version: RULES_VERSION,
      revisions, events, parts }),
    'README.md': '# Журнал Tracepack\n\nОпись перечисляет ZIP в порядке попыток и seq. В каждой части проверьте SHA-256 и извлеките файл из поля entry. Соедините его байты с остальными файлами этой попытки в порядке описи. Получится UTF-8 NDJSON с одной строкой на событие. Поле offset_bytes задаёт смещение фрагмента внутри крупного события.\n',
  };
  exportAudit(files, [], disclosure);
  await save(zipFiles(files, true), 'manifest.zip');
}

export async function downloadBundle(message: ControlMessage): Promise<ExportResult> {
  const { log } = await core();
  const { revisions, attempts } = await selectedRevisions(log, message);
  const context: DownloadContext = { revisions };
  const primary = revisions.find(({ session }) => session === (message.sessions as string[])[0])!;
  if (message.reference !== undefined) {
    if (!isVaultRef(message.reference) || message.disclose !== true || message.fieldReferences !== undefined) {
      throw new Error('Требуется явное подтверждение раскрытия.');
    }
    context.disclosure = await reveal(log, revisions, primary, message.reference);
  }
  const events = await compactLog(log, revisions);
  if (message.fieldReferences !== undefined) {
    const refs = message.fieldReferences;
    if (message.disclose !== true || !Array.isArray(refs) || !refs.length || refs.length > MAX_FIELD_TEXTS
      || !refs.every(isVaultRef) || new Set(refs).size !== refs.length) throw new Error('Требуется явное подтверждение раскрытия выбранных полей.');
    // В большой парной выгрузке цель раскрытия всё равно ограничена основной попыткой.
    const choices = events ? listRecordedInputs(events.filter((event) => event.session === primary.session)) : await readInputs(log, primary);
    context.disclosure = await revealFieldTexts(log, revisions, choices, refs);
  }
  const comparison = revisions.find(({ session }) => session !== primary.session);
  const disclosed = context.disclosure !== undefined;
  if (events) {
    try {
      const { archive, format } = deriveDownload(events, context);
      return deliver(primary, comparison, disclosed, format, message.saveAs !== false, (save) => save(archive), attempts);
    } catch (error) {
      if (!(error instanceof ZipSizeError)) throw error;
    }
  }
  return deliver(primary, comparison, disclosed, 'parts', message.saveAs === true, (save) => downloadParts(log, context, save), attempts);
}

export async function screenshot(): Promise<void> {
  const state = await current();
  if (state?.mode !== 'recording') throw new Error('Для снимка нужна активная запись.');
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (!tab?.id || !allowsCapture(tab.url ?? '')) throw new Error('Снимок этой вкладки недоступен.');
  const placement = lastRoute(tab.id)?.placement ?? { tab: tab.id, window: tab.windowId, frame: 'f0', nav: state.base.nav };
  if (state.disabled.includes('screenshots')) {
    await (await core()).log.append([{ event: draft(state, placement, 'dropped', { count: 1, kind: 'screenshot.budget' }) }]);
    throw new Error('Снимки отключены бюджетом захвата.');
  }
  const target = { tabId: tab.id, frameId: 0 };
  const original = await chrome.webNavigation.getFrame(target);
  const url = await chrome.tabs.captureVisibleTab(tab.windowId, { format: 'jpeg', quality: 76 });
  const [visible] = await chrome.tabs.query({ windowId: tab.windowId, active: true });
  const captured = await chrome.webNavigation.getFrame(target);
  if (visible?.id !== tab.id || visible.url !== tab.url || !original || !captured || original.documentId !== captured.documentId
    || !allowsCapture(captured.url)) {
    throw new Error('Вкладка изменилась во время съёмки.');
  }
  const data = url.slice(url.indexOf(',') + 1);
  const binary = Uint8Array.from(atob(data), (character) => character.charCodeAt(0));
  const bitmap = await createImageBitmap(new Blob([binary], { type: 'image/jpeg' }));
  let output: Blob;
  const scale = Math.min(1, CAPTURE_LIMITS.screenshotMaxSidePx / Math.max(bitmap.width, bitmap.height));
  const width = Math.max(1, Math.round(bitmap.width * scale));
  const height = Math.max(1, Math.round(bitmap.height * scale));
  try {
    const canvas = new OffscreenCanvas(width, height);
    const draw = canvas.getContext('2d');
    if (!draw) throw new Error('WebP-кодировщик недоступен.');
    draw.drawImage(bitmap, 0, 0, width, height);
    output = await canvas.convertToBlob({ type: 'image/webp', quality: 0.78 });
    if (output.type !== 'image/webp') throw new Error('WebP-кодировщик недоступен.');
  } finally { bitmap.close(); }
  const raw = 'data:image/webp;base64,' + toBase64(new Uint8Array(await output.arrayBuffer()));
  await serial(async () => {
    const now = await current();
    if (now?.session !== state.session || now.mode !== 'recording' || now.period !== state.period) {
      throw new Error('Период записи завершился до сохранения снимка.');
    }
    if (now.disabled.includes('screenshots')) {
      await (await core()).log.append([{ event: draft(now, placement, 'dropped', { count: 1, kind: 'screenshot.budget' }) }]);
      throw new Error('Снимки отключены бюджетом захвата.');
    }
    const { log, vault } = await core();
    const prepared = await vault.prepareValue({ id: uuidv7(), raw, origin: { kind: 'unknown' }, context: { name: 'screenshot-secret' } });
    const event = draft(state, placement, 'capture.screenshot', { image: prepared.value, mime: 'image/webp', width, height });
    await log.append([{ event, values: [prepared] }]);
  });
}
