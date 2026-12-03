import { CAPTURE_LIMITS } from '../core/budget.js';
import { uuidv7 } from '../core/ids.js';
import type { EventLog } from '../core/log.js';
import { allowsCapture } from '../capture/privacy.js';
import type { ControlMessage } from '../capture/protocol.js';
import { deriveDownload, exportAudit, RULES_VERSION } from '../derive/bundle.js';
import type { Disclosure, DownloadContext } from '../derive/bundle.js';
import { byteSize, stableJson } from '../derive/json.js';
import { redactEvent } from '../derive/redact.js';
import { journalParts } from '../export/parts.js';
import { latestRevision, PAGE_SIZE, resolveRevision, revisionHistory, revisionPages } from '../export/revisions.js';
import type { ExportSnapshot } from '../export/revisions.js';
import { toBase64, ZipSizeError, zipFiles } from '../export/zip.js';
import { isUuidV7, isValueRef } from '../schema/events.js';
import type { JsonObject, JsonValue, TraceEvent, ValueRef } from '../schema/events.js';
import { core, current, draft, serial } from './recording.js';
import { lastRoute } from './routes.js';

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

export async function exportRevisions(session: string): Promise<ExportSnapshot[]> {
  const { log } = await core();
  const [stop] = await log.recent(session, 1, 'session.stop');
  return stop ? revisionHistory(log, stop) : [];
}

function values(events: readonly TraceEvent[]): { event: TraceEvent; value: ValueRef; path: string }[] {
  const results: { event: TraceEvent; value: ValueRef; path: string }[] = [];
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
    const candidates = values([...page].reverse());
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

async function selectedRevisions(log: EventLog, message: ControlMessage): Promise<ExportSnapshot[]> {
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
  stops.sort((a, b) => a.take - b.take || (a.session < b.session ? -1 : a.session > b.session ? 1 : 0));
  return Promise.all(stops.map((stop) => resolveRevision(log, stop, (requested as Record<string, unknown> | undefined)?.[stop.session])));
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

async function reveal(log: EventLog, revisions: readonly ExportSnapshot[], reference: string): Promise<Disclosure> {
  const snapshots = Object.fromEntries(revisions.map(({ session, through }) => [session, through]));
  const selection = stableJson(snapshots);
  for (const { session, through } of revisions) {
    for await (const page of revisionPages(log, session, through)) {
      const target = values(page).find(({ value }) => value.raw_ref === reference);
      if (!target) continue;
      return serial(async () => {
        const { vault } = await core();
        if (!await vault.hasRaw(session, reference)) throw new Error('Сырое значение недоступно.');
        const raw = await vault.readRaw(reference);
        if (raw === null) throw new Error('Сырое значение недоступно.');
        const { event, value, path } = target;
        const { process, take, tab, window, frame, nav, surface } = event;
        // Каждое подтверждение попадает в журнал. В ZIP закреплена первая квитанция этого раскрытия и версии.
        let original: TraceEvent | undefined;
        let after = through;
        while (!original) {
          const grants = await log.readSession(session, { afterSeq: after, type: 'export.reveal', limit: PAGE_SIZE, maxBytes: 512_000 });
          if (!grants.length) break;
          original = grants.find(({ data }) => data.reference === reference && data.event === event.id
            && data.snapshots !== undefined && stableJson(data.snapshots) === selection);
          after = grants.at(-1)!.seq;
        }
        const grant = { v: 1, session, process, take, tab, window, frame, nav, surface, id: uuidv7(), ts: Date.now(), type: 'export.reveal',
          data: { reference, event: event.id, path, class: value.class, through, snapshots,
            ...(original ? { original_receipt: original.id } : {}) }, dropped: null };
        const [receipt] = await log.append([{ event: grant }]);
        if (!receipt) throw new Error('Журнал раскрытия недоступен.');
        return { receipt: original ?? { ...grant, seq: receipt.seq }, file: stableJson({ reference, event: event.id, path, raw }) };
      });
    }
  }
  throw new Error('Значение отсутствует в выбранных версиях попыток.');
}

export interface ExportResult {
  id: number;
  bytes: number;
  format: 'bundle' | 'journal' | 'parts';
  parts?: number;
  partIds?: number[];
}

function download(archive: Uint8Array, filename: string, saveAs: boolean): Promise<number> {
  return chrome.downloads.download({ url: 'data:application/zip;base64,' + toBase64(archive),
    filename, saveAs, conflictAction: 'uniquify' });
}

async function downloadParts(log: EventLog, context: DownloadContext, saveAs: boolean): Promise<ExportResult> {
  const { revisions, disclosure } = context;
  const folder = 'tracepack-' + revisions.map(({ session, through }) => session.slice(-12) + '-r' + through).join('_');
  const parts: JsonObject[] = [];
  const partIds: number[] = [];
  const save = async (archive: Uint8Array, name: string) => {
    try { return await download(archive, folder + '/' + name, saveAs); }
    catch (error) {
      if (!partIds.length) throw error;
      throw new Error('Скачивание прервано. В браузер передано частей · ' + partIds.length + '. Повторите экспорт выбранной версии.');
    }
  };
  let bytes = 0;
  let events = 0;
  for await (const { range, archive } of journalParts(log, revisions)) {
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', archive));
    const sha256 = Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('');
    partIds.push(await save(archive, range.file));
    parts.push({ ...range, bytes: archive.length, sha256 });
    events += range.events;
    bytes += archive.length;
  }
  const files: Record<string, string> = {
    'parts.manifest.json': stableJson({ schema: 1, format: 'tracepack-journal-parts', rules_version: RULES_VERSION,
      revisions, events, parts }),
    'README.md': '# Журнал Tracepack\n\nОпись перечисляет ZIP в порядке попыток и seq. В каждой части проверьте SHA-256 и извлеките файл из поля entry. Соедините его байты с остальными файлами этой попытки в порядке описи. Получится UTF-8 NDJSON с одной строкой на событие. Поле offset_bytes задаёт смещение фрагмента внутри крупного события.\n',
  };
  exportAudit(files, [], disclosure);
  const manifest = zipFiles(files, true);
  const id = await save(manifest, 'manifest.zip');
  return { id, format: 'parts', parts: parts.length, partIds, bytes: bytes + manifest.length };
}

export async function downloadBundle(message: ControlMessage): Promise<ExportResult> {
  const { log } = await core();
  const revisions = await selectedRevisions(log, message);
  const context: DownloadContext = { revisions };
  if (message.reference !== undefined) {
    if (typeof message.reference !== 'string' || !message.reference.startsWith('vault:') || !isUuidV7(message.reference.slice(6))
      || message.disclose !== true) {
      throw new Error('Требуется явное подтверждение раскрытия.');
    }
    context.disclosure = await reveal(log, revisions, message.reference);
  }
  const events = await compactLog(log, revisions);
  const saveAs = message.saveAs !== false;
  if (events) {
    try {
      const { archive, format } = deriveDownload(events, context);
      const name = format === 'journal' ? 'tracepack-journal-' : 'tracepack-';
      const id = await download(archive, name + revisions[0]!.session.slice(-12) + '.zip', saveAs);
      return { id, bytes: archive.length, format };
    } catch (error) {
      if (!(error instanceof ZipSizeError)) throw error;
    }
  }
  return downloadParts(log, context, message.saveAs === true);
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
