import { openTracepackCore } from '../core/index.js';
import type { AppendItem, OptionalCapture, TracepackCore } from '../core/index.js';
import { uuidv7 } from '../core/ids.js';
import { CAPTURE_BOOTSTRAP_KEY } from '../capture/protocol.js';
import type { DroppedSummary, EventDraft, JsonObject } from '../schema/events.js';

export interface Placement extends JsonObject { tab: number; window: number; frame: string; nav: string; }

export interface Recording extends JsonObject {
  session: string;
  process: string;
  take: number;
  goal: string;
  mode: 'recording' | 'paused' | 'stopping';
  openedAt: number;
  period?: string;
  periodStartedAt?: number;
  lastActivity: number;
  cutoff: number | null;
  pausePending?: boolean;
  pauseReason?: 'idle' | 'user';
  harPaused?: boolean;
  // Результат последней проверки вкладок при старте или возобновлении записи.
  connectedSources?: number;
  unavailableSources?: number;
  deliveryIncomplete?: boolean;
  base: Placement;
  disabled: OptionalCapture[];
  debuggerTab: number | null;
  stopDetail: DroppedSummary | null;
}

let connection: Promise<TracepackCore> | undefined;
let active: Recording | null | undefined;
let initialization: Promise<Recording | null> | undefined;
let tail: Promise<void> = Promise.resolve();

export function core(): Promise<TracepackCore> {
  connection ??= openTracepackCore().catch((error: unknown) => { connection = undefined; throw error; });
  return connection;
}

export function serial<T>(run: () => Promise<T>): Promise<T> {
  const handled = tail.then(run);
  tail = handled.then(() => undefined, () => undefined);
  return handled;
}

export async function current(): Promise<Recording | null> {
  if (active === undefined) {
    initialization ??= core().then(({ log }) => log.checkpoint()).then((persisted) => {
      active = persisted as Recording | null;
      return active;
    }).finally(() => { initialization = undefined; });
    return initialization;
  }
  return active;
}

export async function save(state: Recording | null, items: readonly AppendItem[] = []): Promise<void> {
  const changed = active?.mode !== state?.mode || active?.period !== state?.period || active?.session !== state?.session;
  await (await core()).log.append(items, { checkpoint: state });
  active = state;
  if (changed) {
    const bootstrap = state?.mode === 'recording' && state.period && state.periodStartedAt !== undefined
      ? { session: state.session, period: state.period, from: state.periodStartedAt } : null;
    await chrome.storage.local.set({ [CAPTURE_BOOTSTRAP_KEY]: bootstrap }).catch(() => undefined);
  }
}

export function draft(recording: Recording, placement: Placement, type: string, data: JsonObject = {},
  id: string = uuidv7(), ts: number = Date.now()): EventDraft {
  return { ...placement, v: 1, id, ts, session: recording.session, process: recording.process, take: recording.take,
    surface: 'browser', type, data, dropped: type === 'dropped' ? data as DroppedSummary : null };
}

export async function badge(recording: Recording | null, stopped = false): Promise<void> {
  const text = stopped ? '!' : recording?.mode === 'recording' ? 'REC' : recording?.mode === 'paused' ? 'Ⅱ' : '';
  const color = stopped ? '#b91c1c' : recording?.mode === 'recording' ? '#047857' : '#854d0e';
  await Promise.all([chrome.action.setBadgeText({ text }), chrome.action.setBadgeBackgroundColor({ color }),
    chrome.action.setTitle({ title: stopped ? 'Tracepack · остановлено по бюджету' : recording?.mode === 'recording' ? 'Tracepack · пишет' : 'Tracepack' })]);
}
