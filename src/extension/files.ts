import { CAPTURE_LIMITS } from '../core/budget.js';
import { uuidv7 } from '../core/ids.js';
import { allowsCapture } from '../capture/privacy.js';
import type { ControlMessage } from '../capture/protocol.js';
import { deriveDownload } from '../derive/bundle.js';
import { byteSize, stableJson } from '../derive/json.js';
import { toBase64, zipFiles } from '../export/zip.js';
import { isUuidV7, isValueRef } from '../schema/events.js';
import type { JsonValue, TraceEvent, ValueRef } from '../schema/events.js';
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

function values(events: readonly TraceEvent[]): { event: TraceEvent; value: ValueRef; path: string }[] {
  const results: { event: TraceEvent; value: ValueRef; path: string }[] = [];
  for (const event of events) {
    const visit = (value: JsonValue, path: string): void => {
      if (isValueRef(value)) {
        if (value.raw_ref) results.push({ event, value, path });
      } else if (value && typeof value === 'object') {
        for (const [name, child] of Object.entries(value)) visit(child, path + '/' + name);
      }
    };
    visit(event.data, '');
  }
  return results;
}

export async function discloseOptions(session: string): Promise<unknown> {
  const recent = await (await core()).log.recent(session, 256);
  return values(recent).map(({ event, value, path }) => ({ event: event.id, ref: value.raw_ref,
    class: value.class, len: value.len, path, type: event.type })).slice(0, 200);
}

export async function downloadBundle(message: ControlMessage): Promise<{ id: number; bytes: number; format: 'bundle' | 'journal' }> {
  const selected = message.sessions;
  if (!Array.isArray(selected) || selected.length < 1 || selected.length > 2 || !selected.every(isUuidV7)
    || new Set(selected).size !== selected.length) throw new Error('Выберите одну или две завершённые попытки.');
  const { archive, format } = await serial(async () => {
    const { log, vault } = await core();
    const events = (await Promise.all((selected as string[]).map((session) => readEntries(session, 5_000_000)))).flat();
    for (const session of selected as string[]) {
      if (!events.some((event) => event.session === session && event.type === 'session.stop')) {
        throw new Error('Перед экспортом завершите запись.');
      }
    }
    const requested = message.reference;
    if (requested !== undefined && (typeof requested !== 'string' || !requested.startsWith('vault:') || message.disclose !== true)) {
      throw new Error('Требуется явное подтверждение раскрытия.');
    }
    const reference = typeof requested === 'string' ? requested : null;
    const selectedValue = reference ? values(events).find(({ value }) => value.raw_ref === reference) : null;
    let disclosure: string | null = null;
    if (reference) {
      if (!selectedValue) throw new Error('Значение отсутствует в выбранных попытках.');
      const raw = await vault.readRaw(reference);
      if (raw === null) throw new Error('Сырое значение недоступно.');
      const { event, value, path } = selectedValue;
      const { seq: _seq, ...basis } = event;
      const grant = { ...basis, id: uuidv7(), ts: Date.now(), type: 'export.reveal',
        data: { reference, event: event.id, path, class: value.class }, dropped: null };
      const [receipt] = await log.append([{ event: grant }]);
      if (!receipt) throw new Error('Журнал раскрытия недоступен.');
      events.push({ ...grant, seq: receipt.seq });
      disclosure = stableJson({ reference, event: event.id, path, raw });
    }
    const download = deriveDownload(events);
    return { format: download.format, archive: disclosure === null ? download.archive
      : zipFiles({ ...download.files, 'disclosure.json': disclosure }, true) };
  });
  const suffix = (selected[0] as string).slice(-12);
  const name = format === 'journal' ? 'tracepack-journal-' : 'tracepack-';
  const id = await chrome.downloads.download({ url: 'data:application/zip;base64,' + toBase64(archive),
    filename: name + suffix + '.zip', saveAs: message.saveAs !== false, conflictAction: 'uniquify' });
  return { id, bytes: archive.byteLength, format };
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
  const url = await chrome.tabs.captureVisibleTab(tab.windowId, { format: 'jpeg', quality: 76 });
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
    if (now?.session !== state.session || now.mode !== 'recording') throw new Error('Сессия завершилась до сохранения снимка.');
    const { log, vault } = await core();
    const prepared = await vault.prepareValue({ id: uuidv7(), raw, origin: { kind: 'unknown' }, context: { name: 'screenshot-secret' } });
    const event = draft(state, placement, 'capture.screenshot', { image: prepared.value, mime: 'image/webp', width, height });
    await log.append([{ event, values: [prepared] }]);
  });
}
