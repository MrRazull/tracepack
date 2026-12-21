import type { ControlMessage, HistorySnapshot } from '../capture/protocol.js';
import type { TracepackCore } from '../core/index.js';
import type { EventLog } from '../core/log.js';
import { latestRevision, PAGE_SIZE, type ExportSnapshot } from '../export/revisions.js';
import { isUuidV7 } from '../schema/events.js';

const deliveryIssues = new Set([
  'capture.source.unavailable', 'delivery.document.unconfirmed', 'delivery.flush.unconfirmed',
  'delivery.source_registry_unavailable', 'net.debugger.detach.unconfirmed',
]);

interface IssueScan {
  through: number;
  first: Map<string, number>;
}

const scans = new WeakMap<EventLog, Map<string, IssueScan>>();

async function scanIssues(log: EventLog, session: string, through: number): Promise<IssueScan> {
  let recent = scans.get(log);
  if (!recent) { recent = new Map(); scans.set(log, recent); }
  const cached = recent.get(session);
  if (cached && cached.through >= through) return cached;
  let after = cached?.through ?? 0;
  const first = new Map(cached?.first);
  // Читаем только события с типом dropped. Одного первого появления на код достаточно для всех закреплённых версий.
  while (after < through && first.size < deliveryIssues.size) {
    const page = await log.readSession(session, { afterSeq: after, type: 'dropped', limit: PAGE_SIZE, maxBytes: 512_000 });
    if (!page.length) break;
    for (const { seq, dropped } of page) {
      if (seq > through) break;
      if (dropped && deliveryIssues.has(dropped.kind) && !first.has(dropped.kind)) first.set(dropped.kind, seq);
    }
    after = page.at(-1)!.seq;
  }
  const result = { through, first };
  if ((recent.get(session)?.through ?? 0) <= through) {
    recent.delete(session);
    recent.set(session, result);
    if (recent.size > 8) recent.delete(recent.keys().next().value!);
  }
  return result;
}

/** Подсказки вычисляются для выбранной границы. Они не входят в манифест ZIP. */
export async function snapshotsWithIssues(log: EventLog, session: string, snapshots: readonly ExportSnapshot[]): Promise<HistorySnapshot[]> {
  const through = snapshots.reduce((max, snapshot) => snapshot.incomplete ? Math.max(max, snapshot.through) : max, 0);
  if (!through) return [...snapshots];
  const { first } = await scanIssues(log, session, through);
  return snapshots.map((snapshot) => {
    if (!snapshot.incomplete) return snapshot;
    const issues = [...first].filter(([, seq]) => seq <= snapshot.through).map(([kind]) => kind);
    return issues.length ? { ...snapshot, issues } : snapshot;
  });
}

/** Диагностика предназначена для popup. Состав экспортируемой версии не меняется. */
export async function selectedSnapshots({ log, vault }: TracepackCore, message: ControlMessage): Promise<Record<string, HistorySnapshot>> {
  const { sessions, referenceSession } = message;
  if (!Array.isArray(sessions) || sessions.length > 2 || !sessions.every(isUuidV7)
    || (referenceSession !== undefined && !isUuidV7(referenceSession))) {
    throw new TypeError('Некорректный выбор попыток.');
  }
  const snapshots: Record<string, HistorySnapshot> = {};
  await Promise.all([...new Set(sessions)].map(async (session) => {
    const [stop] = await log.recent(session, 1, 'session.stop');
    if (!stop) return;
    const [snapshot] = await snapshotsWithIssues(log, session, [await latestRevision(log, stop)]);
    if (!snapshot) return;
    if (referenceSession === session) snapshot.rawAvailable = await vault.hasRaw(session);
    snapshots[session] = snapshot;
  }));
  return snapshots;
}
