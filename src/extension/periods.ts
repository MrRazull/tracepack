import type { EventLog } from '../core/log.js';
import type { TraceEvent } from '../schema/events.js';
import type { Recording } from './recording.js';

export interface CapturePeriod {
  id: string;
  from: number;
  until: number | null;
}

async function boundaryEvents(log: EventLog, session: string, type: string): Promise<TraceEvent[]> {
  const entries: TraceEvent[] = [];
  let afterSeq = -1;
  for (;;) {
    const page = await log.readSession(session, { type, afterSeq, limit: 256 });
    entries.push(...page);
    if (page.length < 256) return entries;
    afterSeq = page.at(-1)!.seq;
  }
}

export async function activePeriod(log: EventLog, state: Recording): Promise<CapturePeriod> {
  if (state.period && state.periodStartedAt !== undefined) {
    return { id: state.period, from: state.periodStartedAt, until: state.cutoff };
  }
  const [resume] = await log.recent(state.session, 1, 'session.resume');
  return { id: resume?.id ?? state.session, from: resume?.ts ?? state.openedAt, until: state.cutoff };
}

/** Пакет сохраняет исходный интервал даже после постановки на паузу и возобновления. */
export async function periodsFor(log: EventLog, state: Recording, requested?: string): Promise<CapturePeriod[]> {
  const latest = await activePeriod(log, state);
  if (requested === latest.id || latest.id === state.session) {
    return requested === undefined || requested === latest.id ? [latest] : [];
  }
  const changes = (await Promise.all([
    boundaryEvents(log, state.session, 'session.pause'), boundaryEvents(log, state.session, 'session.resume'),
  ])).flat().sort((left, right) => left.seq - right.seq);
  const periods: CapturePeriod[] = [];
  let interval: CapturePeriod = { id: state.session, from: state.openedAt, until: null };
  for (const change of changes) {
    if (change.type === 'session.pause') {
      interval.until ??= typeof change.data.cutoff === 'number' ? change.data.cutoff : change.ts;
    } else {
      if (interval.until === null) interval.until = change.ts;
      periods.push(interval);
      interval = { id: change.id, from: change.ts, until: null };
    }
  }
  interval.until ??= state.cutoff;
  periods.push(interval);
  return requested === undefined ? periods : periods.filter((period) => period.id === requested);
}

export function withinPeriod(ts: number, periods: readonly CapturePeriod[]): boolean {
  return periods.some(({ from, until }) => ts >= from && (until === null || ts < until));
}
