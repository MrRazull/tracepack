import { BUDGET_SIGNAL_PREFIX, CAPTURE_CHANNEL, CONTROL_CHANNEL } from '../capture/protocol.js';
import type { BatchMessage, BudgetSignal, CaptureConfig, ControlMessage, HistoryOptions, LiveStatus, LocalRecord, SourceDeparture } from '../capture/protocol.js';
import { allowsCapture, safeText, safeUrl } from '../capture/privacy.js';
import { uuidv7 } from '../core/ids.js';
import { isUuidV7, networkTransportEffect } from '../schema/events.js';
import type { DroppedSummary, JsonObject, TraceEvent } from '../schema/events.js';
import { RULES_VERSION } from '../derive/bundle.js';
import packageInfo from '../../package.json' with { type: 'json' };
import { DebuggerCapture } from './debugger.js';
import { discloseOptions, downloadBundle, exportRevisions, exportSnapshots, fieldTextOptions, previewFieldText, readEntries, screenshot } from './files.js';
import { selectedSnapshots } from './history.js';
import { ingest, isBatch, isBudgetSignal, isDeparture } from './ingest.js';
import { activePeriod } from './periods.js';
import { badge, core, current, draft, save, serial } from './recording.js';
import type { Placement, Recording } from './recording.js';
import { forgetTab, lastRoute, route } from './routes.js';
import type { Route } from './routes.js';
import { TabSelection } from './selection.js';
import { beginSources, confirmedDeparture, rememberDeparture, rememberSource, settleSources, sourceRegistry } from './sources.js';
import type { CaptureDocument } from './sources.js';

const IDLE_ALARM = 'tracepack.idle';
const IDLE_MS = 90_000;
const SOURCE_WAIT_MS = 10_000;
const DEBUGGER_WAIT_MS = 1_500;
const selection = new TabSelection();
let stopOperation: Promise<null> | null = null;
let debuggerSource: DebuggerCapture | null = null;
const detaching = new Map<number, Promise<boolean>>();
let debuggerBodies = true;

function senderTab(sender: chrome.runtime.MessageSender): { id: number; windowId: number; url: string } | null {
  const tab = sender.tab;
  return tab && typeof tab.id === 'number' && tab.id > 0 && tab.windowId > 0
    ? { id: tab.id, windowId: tab.windowId, url: tab.url ?? '' } : null;
}

async function senderRoute(sender: chrome.runtime.MessageSender, alternative = ''): Promise<Route | null> {
  const tab = senderTab(sender);
  if (!tab) return null;
  return route(tab.id, tab.windowId, sender.frameId ?? 0, sender.documentId ?? '', sender.url ?? alternative, tab.url, { remember: false });
}

async function tabRoute(tab: chrome.tabs.Tab): Promise<Route> {
  const id = tab.id;
  if (id === undefined || id <= 0 || tab.windowId <= 0) throw new Error('Вкладка недоступна.');
  const frame = await chrome.webNavigation.getFrame({ tabId: id, frameId: 0 }).catch(() => null);
  return route(id, tab.windowId, 0, frame?.documentId ?? '', frame?.url ?? tab.url ?? '', tab.url ?? '');
}

async function activeTab(id?: unknown): Promise<chrome.tabs.Tab> {
  if (typeof id === 'number' && id > 0) return chrome.tabs.get(id);
  const [focused] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (focused?.id && focused.id > 0 && focused.windowId > 0 && /^https?:/.test(focused.url ?? '')) return focused;
  const tabs = (await chrome.tabs.query({})).filter((tab) => tab.id && tab.id > 0 && tab.windowId > 0);
  const candidate = tabs.filter((tab) => allowsCapture(tab.url ?? ''))
    .sort((a, b) => (b.lastAccessed ?? 0) - (a.lastAccessed ?? 0))[0] ?? tabs[0];
  if (candidate?.id) return candidate;
  throw new Error('Откройте вкладку для начала записи.');
}

async function scope(sender: chrome.runtime.MessageSender, token: unknown): Promise<CaptureConfig> {
  const recording = await current();
  const tab = senderTab(sender);
  const context = recording ? await senderRoute(sender) : null;
  const period = recording ? await activePeriod((await core()).log, recording) : null;
  const documentId = sender.documentId;
  if (recording?.mode === 'recording' && period && tab && documentId && context?.allowed) {
    // Быстрая вкладка получает интервал, даже если на очереди воркера остались записи навигации.
    void serial(async () => {
      if ((await current())?.session !== recording.session) return;
      await rememberSource(recording.session, { tabId: tab.id, frameId: sender.frameId ?? 0,
        documentId, placement: context.placement, period: period.id,
        ...(isUuidV7(token) ? { token } : {}) });
    }).catch(report);
  }
  return { session: recording?.session ?? null, period: period?.id ?? null, periodStartedAt: period?.from ?? null,
    recording: recording?.mode === 'recording' && context?.allowed === true, frameChain: context?.chain ?? [],
    disabled: recording?.disabled ?? [], debuggerTab: recording?.debuggerTab ?? null, tab: tab?.id ?? 0 };
}

async function beforeDeadline<T>(task: Promise<T>, deadline: number): Promise<T | undefined> {
  let timer: number | undefined;
  const timeout = new Promise<undefined>((resolve) => { timer = setTimeout(resolve, Math.max(0, deadline - performance.now())); });
  try { return await Promise.race([task, timeout]); }
  finally { clearTimeout(timer); }
}

interface Coverage { connectedSources: number; unavailableSources: number; }

function eligible(tab: chrome.tabs.Tab): boolean {
  return Boolean(tab.id && allowsCapture(tab.url ?? ''));
}

async function refresh(inject = false): Promise<Coverage | null> {
  const deadline = performance.now() + SOURCE_WAIT_MS;
  const tabs = await beforeDeadline(chrome.tabs.query({}), deadline).catch(() => undefined);
  if (!tabs) return null;
  const candidates = tabs.filter(eligible);
  let unconfirmed = candidates.length;
  const updates = candidates.map(async (tab) => {
    const tabId = tab.id!;
    const request = { channel: CAPTURE_CHANNEL, op: 'refresh' };
    const frames = await chrome.webNavigation.getAllFrames({ tabId }).catch(() => undefined);
    if (!frames?.length) return;
    const frameIds = frames.filter((frame) => allowsCapture(frame.url) || /^about:(?:blank|srcdoc)$/.test(frame.url))
      .map(({ frameId }) => frameId);
    async function ping(frameId: number, until: number): Promise<number | null> {
      const task = chrome.tabs.sendMessage(tabId, request, { frameId }) as Promise<{ ok?: boolean } | undefined>;
      const reply = await beforeDeadline(task, until).catch(() => undefined);
      return reply?.ok === true ? null : frameId;
    }
    const until = inject ? Math.min(deadline, performance.now() + 1500) : deadline;
    const missing = (await Promise.all(frameIds.map((id) => ping(id, until)))).filter((id) => id !== null);
    if (inject && missing.length) {
      // Статические скрипты уже загружены на большинстве страниц. Инъекция нужна для ранее открытых фреймов.
      const target = { tabId, frameIds: missing };
      await chrome.scripting.executeScript({ target, files: ['net-main.js'], world: 'MAIN', injectImmediately: true });
      await chrome.scripting.executeScript({ target, files: ['content.js'], world: 'ISOLATED', injectImmediately: true });
      if ((await Promise.all(missing.map((id) => ping(id, deadline)))).some((id) => id !== null)) return;
    } else if (missing.length) {
      return;
    }
    if (frameIds.length) unconfirmed -= 1;
  });
  await beforeDeadline(Promise.allSettled(updates), deadline);
  return { connectedSources: candidates.length - unconfirmed, unavailableSources: unconfirmed };
}

async function flushDocument(source: CaptureDocument, session: string, period: string): Promise<'confirmed' | 'missing' | 'unconfirmed'> {
  if (source.documentId) {
    const document = await chrome.webNavigation.getFrame({ tabId: source.tabId, documentId: source.documentId }).catch(() => undefined);
    if (document === null || document?.documentLifecycle === 'cached' || document?.documentLifecycle === 'pending_deletion') return 'missing';
  }
  try {
    const target = source.documentId ? { documentId: source.documentId } : { frameId: source.frameId };
    const reply = await chrome.tabs.sendMessage(source.tabId, { channel: CAPTURE_CHANNEL, op: 'flush', session, period }, target) as
      { ok?: boolean } | undefined;
    if (reply?.ok === true) return 'confirmed';
  } catch { /* Проверяем, существует ли документ после прекращения связи. */ }
  const frame = await chrome.webNavigation.getFrame({ tabId: source.tabId, frameId: source.frameId }).catch(() => undefined);
  if (frame === null || (frame && source.documentId && frame.documentId !== source.documentId)) return 'missing';
  if (!frame && !await chrome.tabs.get(source.tabId).catch(() => null)) return 'missing';
  return 'unconfirmed';
}

interface FlushResult {
  unconfirmed: number;
  missing: CaptureDocument[];
  settled: ReadonlySet<string>;
  period: string;
  registryIncomplete: boolean;
}

async function flushSources(recording: Recording): Promise<FlushResult> {
  const deadline = performance.now() + SOURCE_WAIT_MS;
  const session = recording.session;
  const { log } = await core();
  const period = (await activePeriod(log, recording)).id;
  const registry = await sourceRegistry(session);
  const pending = new Set<string>(['tabs']);
  const missing = new Map<string, CaptureDocument>();
  const settled = new Set<string>();
  const sent = new Map<string, Promise<void>>();
  const flush = (source: CaptureDocument): Promise<void> => {
    const key = source.documentId || `${source.tabId}:${source.frameId}`;
    const existing = sent.get(key);
    if (existing) return existing;
    pending.add(key);
    const task = (async () => {
      const outcome = source.settled ? 'confirmed' : await flushDocument(source, session, period);
      if (outcome === 'confirmed' || (outcome === 'missing' && await confirmedDeparture(log, session, source))) {
        pending.delete(key);
        if (source.documentId) settled.add(source.documentId);
      } else if (outcome === 'missing' && registry.documents.has(key)) {
        pending.delete(key);
        missing.set(key, source);
      }
    })().catch(report);
    sent.set(key, task);
    return task;
  };

  // Известные документы отвечают сразу, пока воркер восстанавливает список остальных фреймов.
  const known = [...registry.documents.values()].map(flush);
  const discovery = (async () => {
    const tabs = await chrome.tabs.query({}).catch(() => undefined);
    if (!tabs) return;
    pending.delete('tabs');
    await Promise.all(tabs.filter((tab) => tab.id && allowsCapture(tab.url ?? '')).map(async (tab) => {
      const tabId = tab.id!;
      const key = `frames:${tabId}`;
      pending.add(key);
      const frames = await chrome.webNavigation.getAllFrames({ tabId }).catch(() => undefined);
      if (!frames) return;
      pending.delete(key);
      await Promise.all(frames.filter((frame) => allowsCapture(frame.url) || /^about:(?:blank|srcdoc)$/.test(frame.url))
        .map((frame) => flush({ tabId, frameId: frame.frameId, documentId: frame.documentId ?? '' })));
    }));
  })();
  await beforeDeadline(Promise.all([discovery, ...known]), deadline);
  return { unconfirmed: pending.size, missing: [...missing.values()], settled: new Set(settled), period,
    registryIncomplete: registry.incomplete };
}

async function scheduleIdle(state: Recording): Promise<void> {
  await chrome.alarms.create(IDLE_ALARM, { when: Math.max(Date.now() + 250, state.lastActivity + IDLE_MS) });
}

function flushWarnings(state: Recording, result: FlushResult): ReturnType<typeof draft>[] {
  const warnings = result.missing.map((source) => draft(state, source.placement ?? state.base, 'dropped',
    { count: 1, kind: 'delivery.document.unconfirmed', tab: source.tabId, frame_id: source.frameId }));
  if (result.unconfirmed) warnings.push(draft(state, state.base, 'dropped',
    { count: result.unconfirmed, kind: 'delivery.flush.unconfirmed' }));
  if (result.registryIncomplete) warnings.push(draft(state, state.base, 'dropped',
    { count: 1, kind: 'delivery.source_registry_unavailable' }));
  return warnings;
}

async function reportSources(recording: Recording, coverage: Coverage | null): Promise<Recording> {
  return serial(async () => {
    const state = await current();
    if (state?.session !== recording.session) return recording;
    const count = coverage?.unavailableSources ?? 1;
    const next = { ...state, ...(state.period === recording.period ? coverage : null),
      ...(count ? { deliveryIncomplete: true } : {}) };
    await save(next, count ? [{ event: draft(state, state.base, 'dropped',
      { count, kind: 'capture.source.unavailable' }) }] : []);
    return next;
  });
}

async function start(message: ControlMessage): Promise<Recording> {
  const started = await serial(async () => {
    if (await current()) throw new Error('Сначала завершите текущую сессию.');
    const tab = await activeTab(message.tabId);
    const path = await tabRoute(tab);
    let process = uuidv7();
    let take = 1;
    if (isUuidV7(message.process)) {
      const prior = await (await core()).log.lastTake(message.process);
      if (prior === null) throw new Error('Процесс не найден.');
      process = message.process;
      take = prior + 1;
    }
    const now = Date.now();
    const session = uuidv7();
    const state: Recording = {
      session, process, take, goal: typeof message.goal === 'string' ? safeText(message.goal, 180) : '',
      mode: 'recording', openedAt: now, period: session, periodStartedAt: now, lastActivity: now, cutoff: null, base: path.placement,
      disabled: [], debuggerTab: null, stopDetail: null,
    };
    await beginSources(session);
    selection.change(path.placement.window, path.placement.tab, true);
    debuggerBodies = true;
    await save(state, [{ event: draft(state, state.base, 'session.start', { goal: state.goal, url: path.url }, uuidv7(), now) }]);
    await scheduleIdle(state);
    await badge(state);
    return state;
  });
  return reportSources(started, await refresh(true));
}

async function finishPause(paused: Recording): Promise<void> {
  await setDebugger(false, undefined, paused);
  const result = await flushSources(paused);
  await serial(async () => {
    const state = await current();
    if (state?.session !== paused.session || state.mode !== 'paused' || state.period !== paused.period || !state.pausePending) return;
    await settleSources(state.session, result.period, result.settled);
    const warnings = flushWarnings(paused, result);
    await save({ ...state, pausePending: false, ...(warnings.length ? { deliveryIncomplete: true } : {}) },
      warnings.map((event) => ({ event })));
  });
}

async function pause(automatic: boolean): Promise<Recording | null> {
  const paused = await serial(async () => {
    const state = await current();
    if (!state || state.mode !== 'recording') return null;
    if (automatic && Date.now() - state.lastActivity < IDLE_MS) {
      await scheduleIdle(state);
      return null;
    }
    const cutoff = Date.now();
    const reason = automatic ? 'idle' : 'user';
    const next: Recording = { ...state, mode: 'paused', cutoff, pausePending: true, pauseReason: reason,
      harPaused: state.debuggerTab !== null || state.harPaused === true };
    await save(next, [{ event: draft(next, next.base, 'session.pause', { reason, cutoff }, uuidv7(), cutoff) }]);
    await chrome.alarms.clear(IDLE_ALARM);
    await badge(next);
    return next;
  });
  if (paused) await finishPause(paused);
  return paused ? current() : paused;
}

async function resume(): Promise<Recording> {
  const state = await serial(async () => {
    const previous = await current();
    if (previous?.mode !== 'paused') throw new Error('Сессия должна быть на паузе.');
    const now = Date.now();
    const period = uuidv7();
    const next: Recording = { ...previous, mode: 'recording', period, periodStartedAt: now, cutoff: null, pausePending: false, lastActivity: now };
    delete next.pauseReason;
    delete next.connectedSources;
    delete next.unavailableSources;
    await save(next, [{ event: draft(next, next.base, 'session.resume', { reason: 'user' }, period, now) }]);
    await scheduleIdle(next);
    await badge(next);
    return next;
  });
  return reportSources(state, await refresh());
}

async function matchesBudget(state: Recording, signal: BudgetSignal): Promise<boolean> {
  if (state.session !== signal.session || state.mode !== 'recording') return false;
  const period = await activePeriod((await core()).log, state);
  return (!signal.period || signal.period === period.id) && signal.cutoff >= period.from;
}

function stop(detail?: DroppedSummary, budget?: BudgetSignal): Promise<null> {
  stopOperation ??= (async () => {
    const stopping = await serial(async () => {
      const state = await current();
      if (!state) return null;
      if (budget && !await matchesBudget(state, budget)) return null;
      const cutoff = state.cutoff ?? (budget ? Math.min(budget.cutoff, Date.now() + 1) : Date.now());
      const next: Recording = { ...state, mode: 'stopping', cutoff, stopDetail: state.stopDetail ?? detail ?? null };
      await save(next);
      await badge(next, Boolean(next.stopDetail));
      return next;
    });
    if (!stopping) return null;
    await setDebugger(false);
    const result = await flushSources(stopping);
    await serial(async () => {
      const state = await current();
      if (state?.session !== stopping.session) return;
      const warnings = flushWarnings(state, result);
      const items = warnings.map((event) => ({ event }));
      const { log } = await core();
      const [last] = await log.recent(state.session, 1);
      const incomplete = Boolean(state.deliveryIncomplete || warnings.length || state.stopDetail);
      if (state.stopDetail) items.push({ event: draft(state, state.base, 'dropped', { ...state.stopDetail }) });
      items.push({ event: draft(state, state.base, 'session.stop', { reason: state.stopDetail ? 'budget' : 'user',
        cutoff: state.cutoff, sealed: true, incomplete, recorded: (last?.seq ?? 0) + items.length,
        ...(state.stopDetail ? { stop_detail: state.stopDetail } : {}) }) });
      await save(null, items);
      await chrome.alarms.clear(IDLE_ALARM);
      await badge(null, Boolean(state.stopDetail));
    });
    return null;
  })().finally(() => { stopOperation = null; });
  return stopOperation;
}

async function previousRecording(session: string): Promise<Recording | null> {
  const { log } = await core();
  const [opened] = await log.recent(session, 1, 'session.start');
  const [stopped] = await log.recent(session, 1, 'session.stop');
  if (!opened || !stopped) return null;
  return { session, process: opened.process, take: opened.take, goal: '', mode: 'stopping', openedAt: opened.ts,
    lastActivity: opened.ts, cutoff: typeof stopped.data.cutoff === 'number' ? stopped.data.cutoff : stopped.ts,
    deliveryIncomplete: stopped.data.incomplete === true,
    base: { tab: opened.tab, window: opened.window, frame: opened.frame, nav: opened.nav }, disabled: [], debuggerTab: null, stopDetail: null };
}

async function receiveBatch(message: BatchMessage, sender: chrome.runtime.MessageSender): Promise<{ ok: boolean }> {
  const result = await serial(async () => {
    const state = await current();
    const live = state?.session === message.session;
    const recording = live ? state : await previousRecording(message.session);
    if (!recording) return { ok: false, next: null, degraded: false };
    const path = await senderRoute(sender, message.url);
    if (!path) return { ok: false, next: null, degraded: false };
    await ingest(recording, path, message, live);
    const next = live ? await current() : null;
    return { ok: true, next, degraded: next !== null && next.disabled.length > recording.disabled.length };
  });
  const { next } = result;
  if (next) {
    debuggerBodies = !next.disabled.includes('response-bodies');
    if (next.stopDetail && next.mode !== 'stopping') void stop(next.stopDetail).catch(report);
    else if (result.degraded) void refresh().catch(report);
  }
  return { ok: result.ok };
}

function receiveDeparture(message: SourceDeparture, sender: chrome.runtime.MessageSender): Promise<{ ok: boolean }> {
  return serial(async () => {
    const state = await current();
    if (state?.session !== message.session || !sender.documentId) return { ok: false };
    await rememberDeparture(state.session, sender.documentId, message);
    return { ok: true };
  });
}

async function receiveBudget(signal: BudgetSignal, key?: string): Promise<{ ok: boolean }> {
  await stop(signal.detail, signal);
  if (key) await chrome.storage.local.remove(key);
  return { ok: true };
}

async function storedBudget(state: Recording): Promise<boolean> {
  const key = BUDGET_SIGNAL_PREFIX + state.session;
  const stored = await chrome.storage.local.get(key).catch(() => undefined);
  const signal: unknown = stored?.[key];
  if (!isBudgetSignal(signal) || !await matchesBudget(state, signal)) {
    if (stored?.[key] !== undefined) await chrome.storage.local.remove(key);
    return false;
  }
  await receiveBudget(signal, key);
  return true;
}

async function browserEvent(type: string, placement: Placement, data: JsonObject = {}): Promise<void> {
  await serial(async () => {
    const state = await current();
    if (state?.mode !== 'recording') return;
    const event = draft(state, placement, type, data);
    await (await core()).log.append([{ event }]);
  });
}

async function disconnectDebugger(tabId: number): Promise<boolean> {
  let completion = detaching.get(tabId);
  if (!completion) {
    const source = debuggerSource;
    debuggerSource = null;
    const operation = source ? source.stop() : chrome.debugger.detach({ tabId });
    completion = operation.then(() => true, () => false);
    detaching.set(tabId, completion);
    const pending = completion;
    void pending.then(() => { if (detaching.get(tabId) === pending) detaching.delete(tabId); });
  }
  return (await beforeDeadline(completion, performance.now() + DEBUGGER_WAIT_MS)) === true;
}

async function setDebugger(enabled: boolean, tabId?: unknown, expected?: Recording): Promise<void> {
  const refreshNeeded = await serial(async () => {
    const state = await current();
    if (!state || (expected && (expected.session !== state.session || expected.period !== state.period
      || expected.mode !== state.mode))) return false;
    if (!enabled) {
      if (state.debuggerTab !== null) {
        const confirmed = await disconnectDebugger(state.debuggerTab);
        await save({ ...state, debuggerTab: null, ...(confirmed ? {} : { deliveryIncomplete: true }) }, confirmed ? [] : [{ event: draft(state, state.base,
          'dropped', { count: 1, kind: 'net.debugger.detach.unconfirmed' }) }]);
      }
      return state.mode === 'recording';
    }
    if (state.mode !== 'recording') throw new Error('Для HAR нужна активная запись.');
    const tab = await activeTab(tabId);
    const context = await tabRoute(tab);
    if (!context.allowed) throw new Error('Эта вкладка закрыта политикой захвата.');
    const id = context.placement.tab;
    if (debuggerSource) throw new Error('Сначала отключите захват HAR.');
    if (detaching.has(id)) throw new Error('Браузер ещё отключает HAR в этой вкладке.');
    debuggerBodies = !state.disabled.includes('response-bodies');
    const period = (await activePeriod((await core()).log, state)).id;
    const receive = (records: LocalRecord[], frame: string | null): void => {
      void serial(async () => {
        const now = await current();
        if (now?.session !== state.session) return;
        const placed = lastRoute(id) ?? context;
        const payload = frame ? records.map((entry) => ({ ...entry, data: { ...entry.data, cdp_frame: frame } })) : records;
        await ingest(now, placed, { channel: CAPTURE_CHANNEL, op: 'batch', session: now.session, period,
          token: now.session, url: placed.url, records: payload });
      }).catch(report);
    };
    const closed = (): void => { void serial(async () => {
      const now = await current();
      debuggerSource = null;
      if (now?.session === state.session) await save({ ...now, debuggerTab: null }, [{ event: draft(now, context.placement,
        'dropped', { count: 1, kind: 'net.debugger.detached' }) }]);
    }).then(() => refresh(), report); };
    const source = new DebuggerCapture(id, receive, () => debuggerBodies, closed);
    await source.start();
    debuggerSource = source;
    await save({ ...state, debuggerTab: id, harPaused: false });
    return true;
  });
  if (refreshNeeded) await refresh();
}

function requiresConfirmation(entry: TraceEvent): boolean {
  if (entry.type === 'net') return networkTransportEffect(entry.data.method) === 'mutating';
  return entry.data.effect === 'mutating' && (entry.type === 'click' || entry.type === 'submit');
}

async function addMark(message: ControlMessage): Promise<void> {
  await serial(async () => {
    const state = await current();
    if (!state || state.mode === 'stopping') throw new Error('Активная сессия не найдена.');
    const { log } = await core();
    if (message.op === 'mark') {
      const title = typeof message.text === 'string' ? safeText(message.text, 160) : '';
      if (!title) throw new Error('Введите метку.');
      const latest = (await log.recent(state.session, 96)).find((item) => ['click', 'submit', 'input', 'select', 'navigate'].includes(item.type));
      await log.append([{ event: draft(state, state.base, 'annotate', { text: title, step: latest?.id ?? null }) }]);
    } else {
      const item = typeof message.id === 'string' ? await log.get(message.id) : null;
      if (item?.session !== state.session || !requiresConfirmation(item)) {
        throw new Error('Изменяющий шаг не найден.');
      }
      const confirmed = (await log.recent(state.session, 1000, 'effect.confirm')).some((event) => event.data.event === item.id);
      if (!confirmed) await log.append([{ event: draft(state, state.base, 'effect.confirm', { event: item.id, confirmed: true }) }]);
    }
  });
}

async function control(message: ControlMessage): Promise<unknown> {
  if (message.op === 'start') return start(message);
  if (message.op === 'pause') return pause(false);
  if (message.op === 'resume') return resume();
  if (message.op === 'stop') return stop();
  if (message.op === 'debugger') return setDebugger(message.enabled === true, message.tabId);
  if (message.op === 'mark' || message.op === 'confirm') return addMark(message);
  if (message.op === 'history') return (await core()).log.history(message as HistoryOptions);
  if (message.op === 'snapshots') return selectedSnapshots(await core(), message);
  if (message.op === 'status') {
    const state = await current();
    if (state?.mode === 'stopping') void stop().catch(report);
    const { log } = await core();
    const [recent, settings, eligibleTabs] = await Promise.all([
      state ? log.recent(state.session, 100) : [], log.statusSettings(),
      chrome.tabs.query({}).then((tabs) => tabs.filter(eligible).length, () => null),
    ]);
    const confirmed = new Set(recent.filter((entry) => entry.type === 'effect.confirm').map((entry) => entry.data.event));
    const effects = recent.filter((entry) => !confirmed.has(entry.id) && requiresConfirmation(entry));
    const live: LiveStatus = { state, effects: effects.slice(0, 8), ...settings, eligibleTabs,
      runtime: { version: packageInfo.version, rules: RULES_VERSION } };
    if (message.lightweight === true) return live;
    const sessions = await log.sessions();
    const snapshots = await exportSnapshots(sessions.filter((session) => session.session !== state?.session),
      isUuidV7(message.referenceSession) ? message.referenceSession : undefined);
    return { ...live, sessions, snapshots };
  }
  if (message.op === 'inspect' && isUuidV7(message.session)) return readEntries(message.session);
  if (message.op === 'references' && isUuidV7(message.session)) return discloseOptions(message.session, message.through);
  if (message.op === 'field-texts' && isUuidV7(message.session)) return fieldTextOptions(message.session, message.through);
  if (message.op === 'field-preview' && isUuidV7(message.session)) return previewFieldText(message.session, message.through, message.reference);
  if (message.op === 'revisions' && isUuidV7(message.session)) return exportRevisions(message.session);
  if (message.op === 'export') return downloadBundle(message);
  if (message.op === 'screenshot') return screenshot();
  if (message.op === 'purge' && isUuidV7(message.session)) {
    const session = message.session;
    return serial(async () => (await core()).vault.purge(session));
  }
  if (message.op === 'encryption' && typeof message.enabled === 'boolean') return (await core()).vault.setEncryption(message.enabled);
  throw new Error('Неизвестная команда Tracepack.');
}

function report(_error: unknown): void {
  // Значения страниц и причины ошибок API не отправляются в консоль.
  console.warn('Tracepack: локальная операция захвата прервана.');
}

chrome.runtime.onMessage.addListener((message: unknown, sender, respond) => {
  if (sender.id !== chrome.runtime.id || !message || typeof message !== 'object') return false;
  const input = message as { channel?: unknown; op?: unknown; token?: unknown };
  if (input.channel === CAPTURE_CHANNEL && senderTab(sender)) {
    let task: Promise<unknown> | null = null;
    if (input.op === 'scope') task = scope(sender, input.token);
    else if (input.op === 'batch' && isBatch(input)) task = receiveBatch(input, sender);
    else if (input.op === 'depart' && isDeparture(input)) task = receiveDeparture(input, sender);
    else if (input.op === 'budget-stop' && isBudgetSignal(input)) task = receiveBudget(input);
    if (!task) return false;
    void task.then(respond, (error: unknown) => { report(error); respond({ ok: false }); });
    return true;
  }
  if (input.channel !== CONTROL_CHANNEL || !sender.url?.startsWith(chrome.runtime.getURL(''))) return false;
  void control(input as ControlMessage).then((value) => respond({ ok: true, value }), (error: unknown) => {
    respond({ ok: false, error: error instanceof Error ? safeText(error.message, 180) : 'Локальная операция прервана.' });
  });
  return true;
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  for (const [key, change] of Object.entries(changes)) {
    if (!key.startsWith(BUDGET_SIGNAL_PREFIX)) continue;
    const value: unknown = change.newValue;
    if (isBudgetSignal(value) && key === BUDGET_SIGNAL_PREFIX + value.session) void receiveBudget(value, key).catch(report);
  }
});

function toggle(): void {
  void current().then((state) => state ? stop() : start({ channel: CONTROL_CHANNEL, op: 'start' })).catch(report);
}

chrome.commands.onCommand.addListener((command) => { if (command === 'toggle-recording') toggle(); });
chrome.alarms.onAlarm.addListener((alarm) => { if (alarm.name === IDLE_ALARM) void pause(true).catch(report); });
void serial(async () => {
  const state = await current();
  if (!state) return { state, refreshNeeded: false };
  if (state.debuggerTab === null) return { state, refreshNeeded: false };
  const confirmed = await disconnectDebugger(state.debuggerTab);
  const recovered = { ...state, debuggerTab: null, ...(confirmed ? {} : { deliveryIncomplete: true }) };
  const items = [{ event: draft(state, state.base, 'dropped', { count: 0, kind: 'net.debugger.worker_restart' }) }];
  if (!confirmed) items.push({ event: draft(state, state.base, 'dropped', { count: 1, kind: 'net.debugger.detach.unconfirmed' }) });
  await save(recovered, items);
  return { state: recovered, refreshNeeded: recovered.mode !== 'stopping' };
}).then(async ({ state, refreshNeeded }) => {
  if (state?.mode === 'stopping') await stop();
  else if (state?.mode === 'paused' && state.pausePending) await finishPause(state);
  else if (state?.mode === 'recording' && await storedBudget(state)) return;
  else if (refreshNeeded) await refresh();
}).catch(report);
chrome.runtime.onStartup.addListener(() => { void current().then(async (state) => {
  if (state?.mode === 'stopping') await stop();
  else if (state?.mode === 'recording' && await storedBudget(state)) return;
  else if (state?.mode === 'recording') { await scheduleIdle(state); await badge(state); await refresh(true); }
  else await badge(state);
}).catch(report); });

chrome.tabs.onCreated.addListener((tab) => { void serial(async () => {
  const state = await current();
  if (state?.mode !== 'recording' || !tab.id || tab.windowId <= 0) return;
  const located = await tabRoute(tab);
  const items = [{ event: draft(state, located.placement, 'tab.open', { url: located.url, opener_tab: tab.openerTabId ?? null }) }];
  if (tab.openerTabId) items.push({ event: draft(state, located.placement, 'tab.link', {
    source_tab: tab.openerTabId, target_tab: tab.id, link_id: uuidv7(), relation: 'opener', source_event: items[0]!.event.id,
  }) });
  await (await core()).log.append(items);
}).catch(report); });

async function activate(info: { tabId: number; windowId: number }, focused = false): Promise<void> {
  const state = await current();
  const previous = selection.change(info.windowId, info.tabId, focused);
  if (state?.mode !== 'recording' || !previous) return;
  const tab = await chrome.tabs.get(info.tabId).catch(() => null);
  if (!tab) return;
  const path = await tabRoute(tab);
  const event = draft(state, path.placement, 'tab.activate', { previous_tab: previous.previousTab, url: path.url,
    ...(previous.previousWindow === null ? {} : { previous_window: previous.previousWindow }) });
  const items = [{ event }];
  if (previous.previousFocusedTab !== null) {
    items.push({ event: draft(state, path.placement, 'tab.link', { source_tab: previous.previousFocusedTab, target_tab: info.tabId,
      link_id: uuidv7(), target_event: event.id, relation: 'window-focus' }) });
  }
  await save({ ...state, base: path.placement, lastActivity: Math.max(state.lastActivity, event.ts) }, items);
}

chrome.tabs.onActivated.addListener((info) => { void serial(() => activate(info)).catch(report); });
chrome.windows.onFocusChanged.addListener((id) => {
  if (id <= 0) return;
  void serial(async () => {
    const [tab] = await chrome.tabs.query({ windowId: id, active: true });
    if (tab?.id) await activate({ tabId: tab.id, windowId: id }, true);
  }).catch(report);
});
chrome.windows.onRemoved.addListener((id) => { void serial(async () => selection.forget(id)).catch(report); });
chrome.tabs.onRemoved.addListener((tab, { windowId }) => {
  detaching.delete(tab);
  const previous = lastRoute(tab);
  forgetTab(tab);
  if (tab > 0 && windowId > 0) void browserEvent('tab.close', previous?.placement ?? { tab, window: windowId, frame: 'f0', nav: uuidv7() }).catch(report);
});

interface Navigation { tabId: number; frameId: number; documentId?: string; url: string; timeStamp: number; }
function navigating(event: Navigation, cause: string): void {
  if (event.tabId <= 0) return;
  void serial(async () => {
    const state = await current();
    if (state?.mode !== 'recording') return;
    const tab = await chrome.tabs.get(event.tabId).catch(() => null);
    if (!tab) return;
    const earlier = lastRoute(event.tabId, event.frameId);
    const ts = Math.max(0, Math.round(event.timeStamp));
    const path = await route(event.tabId, tab.windowId, event.frameId, event.documentId ?? '', event.url,
      event.frameId === 0 ? event.url : tab.url ?? '', { navigationAt: ts });
    if (path.allowed && cause !== 'history' && cause !== 'fragment') {
      const period = (await activePeriod((await core()).log, state)).id;
      await rememberSource(state.session, { tabId: event.tabId, frameId: event.frameId, documentId: path.document,
        placement: path.placement, period });
    }
    const items = [{ event: draft(state, path.placement, 'navigate', { url: path.url, from: earlier?.url ?? '', cause,
      blocked: !path.allowed }, uuidv7(), ts) }];
    if (!path.allowed) items.push({ event: draft(state, path.placement, 'dropped', { count: 1,
      kind: /^https?:/i.test(event.url) ? 'privacy.domain' : 'capture.unsupported_surface' }) });
    await (await core()).log.append(items);
  }).catch(report);
}

chrome.webNavigation.onCommitted.addListener((event) => navigating(event, event.transitionType));
chrome.webNavigation.onHistoryStateUpdated.addListener((event) => navigating(event, 'history'));
chrome.webNavigation.onReferenceFragmentUpdated.addListener((event) => navigating(event, 'fragment'));
chrome.downloads.onCreated.addListener((download) => { void current().then((state) => {
  if (state?.mode !== 'recording') return;
  const url = safeUrl(download.finalUrl || download.url);
  if (!url) return browserEvent('dropped', state.base, { count: 1, kind: 'download.privacy' });
  const filename = safeText(download.filename.split(/[\\/]/).at(-1) ?? '', 128);
  return browserEvent('download', state.base, { url, filename, mime: safeText(download.mime, 96), bytes: Math.max(0, download.totalBytes) });
}).catch(report); });
