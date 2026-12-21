import type { SourceDeparture } from '../capture/protocol.js';
import type { EventLog } from '../core/log.js';
import type { Placement } from './recording.js';

const STORAGE_KEY = 'tracepack.capture.sources';
const MAX_SOURCES = 4096;

export interface CaptureDocument {
  tabId: number;
  frameId: number;
  documentId: string;
  placement?: Placement;
  period?: string;
  token?: string;
  settled?: boolean;
  departure?: Pick<SourceDeparture, 'pending' | 'ids'>;
}

interface SourceRegistry {
  session: string;
  documents: Map<string, CaptureDocument>;
  incomplete: boolean;
}

let loaded: { session: string; registry: Promise<SourceRegistry> } | undefined;

async function persist(registry: SourceRegistry): Promise<void> {
  try {
    await chrome.storage.session.set({ [STORAGE_KEY]: {
      session: registry.session, documents: [...registry.documents.values()], incomplete: registry.incomplete,
    } });
  } catch {
    registry.incomplete = true;
  }
}

export async function beginSources(session: string): Promise<void> {
  const registry: SourceRegistry = { session, documents: new Map(), incomplete: false };
  loaded = { session, registry: Promise.resolve(registry) };
  await persist(registry);
}

export function sourceRegistry(session: string): Promise<SourceRegistry> {
  if (loaded?.session !== session) {
    const registry = chrome.storage.session.get(STORAGE_KEY).then((entries) => {
      const saved = entries[STORAGE_KEY] as { session?: string; documents?: CaptureDocument[]; incomplete?: boolean } | undefined;
      if (saved?.session !== session || !Array.isArray(saved.documents)) return null;
      return { session, documents: new Map(saved.documents.map((entry) => [entry.documentId, entry])),
        incomplete: saved.incomplete === true };
    }).catch(() => null).then((restored) => restored ?? { session, documents: new Map(), incomplete: true });
    loaded = { session, registry };
  }
  return loaded.registry;
}

export async function rememberSource(session: string, document: CaptureDocument): Promise<void> {
  if (!document.documentId) return;
  const registry = await sourceRegistry(session);
  const prior = registry.documents.get(document.documentId);
  if (prior?.token && document.token && document.token < prior.token) return;
  if (prior && prior.period === document.period && (!document.token || prior.token === document.token)) return;
  if (!prior && registry.documents.size >= MAX_SOURCES) {
    const settled = [...registry.documents.values()].find((source) => source.settled);
    registry.documents.delete(settled?.documentId ?? registry.documents.keys().next().value!);
    if (!settled) registry.incomplete = true;
  }
  // При возврате из BFCache прежний снимок очереди больше не подтверждает доставку.
  registry.documents.set(document.documentId, { ...document, ...(prior?.token && !document.token ? { token: prior.token } : {}) });
  await persist(registry);
}

export async function rememberDeparture(session: string, documentId: string, departure: SourceDeparture): Promise<void> {
  const registry = await sourceRegistry(session);
  const source = registry.documents.get(documentId);
  if (!source || (source.token && source.token !== departure.token)) return;
  source.token = departure.token;
  source.departure = { pending: departure.pending, ids: departure.ids };
  await persist(registry);
}

export async function confirmedDeparture(log: EventLog, session: string, source: CaptureDocument): Promise<boolean> {
  const proof = source.departure;
  if (!proof || proof.pending !== proof.ids.length || new Set(proof.ids).size !== proof.pending) return false;
  const entries = await log.getMany(proof.ids);
  return entries.every((entry) => entry?.session === session);
}

export async function settleSources(session: string, period: string, ids: ReadonlySet<string>): Promise<void> {
  const registry = await sourceRegistry(session);
  for (const id of ids) {
    const doc = registry.documents.get(id);
    if (doc && doc.period === period) doc.settled = true;
  }
  await persist(registry);
}
