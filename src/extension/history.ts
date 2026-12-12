import type { ControlMessage, HistorySnapshot } from '../capture/protocol.js';
import type { TracepackCore } from '../core/index.js';
import { latestRevision } from '../export/revisions.js';
import { isUuidV7 } from '../schema/events.js';

const deliveryIssues = new Set([
  'capture.source.unavailable', 'delivery.document.unconfirmed', 'delivery.flush.unconfirmed',
  'delivery.source_registry_unavailable', 'net.debugger.detach.unconfirmed',
]);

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
    const snapshot: HistorySnapshot = await latestRevision(log, stop);
    if (referenceSession === session) snapshot.rawAvailable = await vault.hasRaw(session);
    if (snapshot.incomplete) {
      // Не обходим весь журнал ради подсказки. В старой записи явной причины может не быть.
      const recent = await log.recent(session, 16, 'dropped');
      const issues = new Set<string>();
      for (const event of recent) {
        const kind = event.dropped?.kind ?? event.data.kind;
        if (event.seq <= snapshot.through && typeof kind === 'string' && deliveryIssues.has(kind)) issues.add(kind);
      }
      if (issues.size) snapshot.issues = [...issues];
    }
    snapshots[session] = snapshot;
  }));
  return snapshots;
}
