import type { EventLog } from '../core/log.js';
import type { JsonObject, TraceEvent } from '../schema/events.js';

export interface ExportSnapshot extends JsonObject {
  session: string;
  through: number;
  firstThrough: number;
  incomplete: boolean;
  legacy: boolean;
  budget: boolean;
  recorded: number;
}

export const PAGE_SIZE = 64;
const legacyLosses = new WeakMap<EventLog, Map<string, boolean>>();

async function reportedStop(log: EventLog, stop: TraceEvent): Promise<TraceEvent> {
  if (stop.data.sealed === true || typeof stop.data.incomplete === 'boolean') return stop;
  // Эти потери уже были записаны старым воркером. Его маркер Stop не содержал признака полноты.
  let cache = legacyLosses.get(log);
  if (!cache) { cache = new Map(); legacyLosses.set(log, cache); }
  let incomplete = cache.get(stop.id);
  if (incomplete === undefined) {
    incomplete = false;
    let after = 0;
    while (after < stop.seq) {
      const page = await log.readSession(stop.session, { afterSeq: after, type: 'dropped', limit: PAGE_SIZE, maxBytes: 512_000 });
      if (!page.length) break;
      incomplete = page.some((event) => {
        const kind = event.dropped?.kind ?? event.data.kind;
        return event.seq <= stop.seq && typeof kind === 'string' && (kind.endsWith('.unconfirmed') || kind === 'capture.source.unavailable');
      });
      if (incomplete) break;
      after = page.at(-1)!.seq;
    }
    cache.set(stop.id, incomplete);
  }
  return { ...stop, data: { ...stop.data, incomplete } };
}

/** Верхняя граница включительна. Журнал дописывается, пока собирается архив. */
export async function* revisionPages(log: EventLog, session: string, through: number, after = 0): AsyncGenerator<readonly TraceEvent[]> {
  while (after < through) {
    const page = await log.readSession(session, { afterSeq: after, limit: Math.min(PAGE_SIZE, through - after), maxBytes: 512_000 });
    if (!page.length || page.some((event, index) => event.session !== session || event.seq !== after + index + 1)) {
      throw new Error('В выбранном диапазоне журнала отсутствуют события.');
    }
    after = page[page.length - 1]!.seq;
    yield page;
  }
}

function snapshot(stop: TraceEvent, boundary: TraceEvent): ExportSnapshot {
  return {
    session: stop.session, through: boundary.seq, firstThrough: stop.seq, legacy: stop.data.sealed !== true,
    incomplete: boundary.type === 'session.recovered' && typeof boundary.data.incomplete === 'boolean'
      ? boundary.data.incomplete : stop.data.incomplete === true,
    budget: stop.data.reason === 'budget',
    recorded: typeof stop.data.recorded === 'number' ? stop.data.recorded : stop.seq - 1,
  };
}

function legacyBoundary(event: TraceEvent): boolean {
  return !event.type.startsWith('export.') && !(event.type === 'dropped' && event.data.kind === 'vault.raw.purged');
}

export async function latestRevision(log: EventLog, stop: TraceEvent): Promise<ExportSnapshot> {
  stop = await reportedStop(log, stop);
  const session = stop.session;
  if (stop.data.sealed === true) {
    const [recovery] = await log.recent(session, 1, 'session.recovered');
    return snapshot(stop, recovery && recovery.seq > stop.seq ? recovery : stop);
  }
  // Старый воркер мог дописать действия после Stop без маркера восстановления.
  const [last] = await log.recent(session, 1);
  if (last && last.seq > stop.seq && legacyBoundary(last)) return snapshot(stop, last);
  let end = (last?.seq ?? stop.seq) - 1;
  while (end > stop.seq) {
    const after = Math.max(stop.seq, end - PAGE_SIZE);
    const page = await log.readSession(session, { afterSeq: after, limit: end - after });
    const found = [...page].reverse().find(legacyBoundary);
    if (found) return snapshot(stop, found);
    end = after;
  }
  return snapshot(stop, stop);
}

export async function resolveRevision(log: EventLog, stop: TraceEvent, requested: unknown): Promise<ExportSnapshot> {
  if (requested === undefined) return latestRevision(log, stop);
  stop = await reportedStop(log, stop);
  if (typeof requested === 'number' && Number.isSafeInteger(requested) && requested >= stop.seq) {
    if (requested === stop.seq) return snapshot(stop, stop);
    const [marker] = await log.readSession(stop.session, { afterSeq: requested - 1, limit: 1 });
    if (marker?.seq === requested && (marker.type === 'session.recovered'
      || (stop.data.sealed !== true && legacyBoundary(marker)))) return snapshot(stop, marker);
  }
  throw new Error('Выбранная версия записи недоступна.');
}

export async function revisionHistory(log: EventLog, stop: TraceEvent): Promise<ExportSnapshot[]> {
  stop = await reportedStop(log, stop);
  const latest = await latestRevision(log, stop);
  const choices = [snapshot(stop, stop)];
  if (latest.through === stop.seq) return choices;
  // Индекс не читает содержимое всех поздних пакетов даже для очень большой записи.
  let after = stop.seq;
  while (after < latest.through) {
    const page = await log.readSession(stop.session, { afterSeq: after, limit: PAGE_SIZE, type: 'session.recovered' });
    for (const event of page) if (event.seq < latest.through) choices.push(snapshot(stop, event));
    if (page.length < PAGE_SIZE) break;
    after = page.at(-1)!.seq;
  }
  return [...choices, latest].reverse();
}
