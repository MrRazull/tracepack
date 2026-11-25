import { CAPTURE_CHANNEL, CONTROL_CHANNEL } from '../capture/protocol.js';
import type { BatchMessage, CaptureConfig, ControlMessage, LocalRecord } from '../capture/protocol.js';
import { allowsCapture, safeText, safeUrl } from '../capture/privacy.js';
import { uuidv7 } from '../core/ids.js';
import { isUuidV7 } from '../schema/events.js';
import type { DroppedSummary, JsonObject } from '../schema/events.js';
import { DebuggerCapture } from './debugger.js';
import { discloseOptions, downloadBundle, readEntries, screenshot } from './files.js';
import { ingest, isBatch } from './ingest.js';
import { badge, core, current, draft, save, serial } from './recording.js';
import type { Placement, Recording } from './recording.js';
import { forgetTab, lastRoute, route } from './routes.js';
import type { Route } from './routes.js';
import { TabSelection } from './selection.js';

const IDLE_ALARM = 'tracepack.idle';
const IDLE_MS = 90_000;
const SOURCE_WAIT_MS = 10_000;
const DEBUGGER_WAIT_MS = 1_500;
interface CaptureDocument { tabId: number; frameId: number; documentId: string; }
const sources = new Map<string, CaptureDocument>();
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
  if (focused?.id && !focused.url?.startsWith(chrome.runtime.getURL(''))) return focused;
  const tabs = await chrome.tabs.query({});
  const candidate = tabs.filter((tab) => tab.id && allowsCapture(tab.url ?? ''))
    .sort((a, b) => (b.lastAccessed ?? 0) - (a.lastAccessed ?? 0))[0] ?? focused ?? tabs[0];
  if (candidate?.id) return candidate;
  throw new Error('Откройте вкладку для начала записи.');
}

async function scope(sender: chrome.runtime.MessageSender): Promise<CaptureConfig> {
  const recording = await current();
  const tab = senderTab(sender);
  const context = recording ? await senderRoute(sender) : null;
  if (recording && tab && sender.documentId && context?.allowed) {
    sources.set(sender.documentId, { tabId: tab.id, frameId: sender.frameId ?? 0, documentId: sender.documentId });
    if (sources.size > 4096) sources.delete(sources.keys().next().value!);
  }
  return { session: recording?.session ?? null, recording: recording?.mode === 'recording' && context?.allowed === true,
    frameChain: context?.chain ?? [], disabled: recording?.disabled ?? [], debuggerTab: recording?.debuggerTab ?? null, tab: tab?.id ?? 0 };
}

async function beforeDeadline<T>(task: Promise<T>, deadline: number): Promise<T | undefined> {
  let timer: number | undefined;
  const timeout = new Promise<undefined>((resolve) => { timer = setTimeout(resolve, Math.max(0, deadline - performance.now())); });
  try { return await Promise.race([task, timeout]); }
  finally { clearTimeout(timer); }
}

async function refresh(inject = false): Promise<number> {
  const deadline = performance.now() + SOURCE_WAIT_MS;
  const tabs = await beforeDeadline(chrome.tabs.query({}), deadline).catch(() => undefined);
  if (!tabs) return 1;
  const candidates = tabs.filter((tab) => tab.id && allowsCapture(tab.url ?? ''));
  let unconfirmed = candidates.length;
  const updates = candidates.map(async (tab) => {
    const tabId = tab.id!;
    if (inject) {
      const target = { tabId, allFrames: true };
      await chrome.scripting.executeScript({ target, files: ['net-main.js'], world: 'MAIN', injectImmediately: true });
      const installed = await chrome.scripting.executeScript({ target, files: ['content.js'], world: 'ISOLATED', injectImmediately: true });
      await Promise.all(installed.map(({ frameId }) => chrome.tabs.sendMessage(tabId, { channel: CAPTURE_CHANNEL, op: 'refresh' }, { frameId })));
    } else {
      await chrome.tabs.sendMessage(tabId, { channel: CAPTURE_CHANNEL, op: 'refresh' });
    }
    unconfirmed -= 1;
  });
  await beforeDeadline(Promise.allSettled(updates), deadline);
  return unconfirmed;
}

async function flushDocument(source: CaptureDocument): Promise<boolean> {
  try {
    const target = source.documentId ? { documentId: source.documentId } : { frameId: source.frameId };
    const reply = await chrome.tabs.sendMessage(source.tabId, { channel: CAPTURE_CHANNEL, op: 'flush' }, target) as { ok?: boolean } | undefined;
    return reply?.ok === true;
  } catch {
    const frame = await chrome.webNavigation.getFrame({ tabId: source.tabId, frameId: source.frameId }).catch(() => undefined);
    return frame === null || Boolean(frame && source.documentId && frame.documentId !== source.documentId);
  }
}

async function flushSources(): Promise<number> {
  const deadline = performance.now() + SOURCE_WAIT_MS;
  const pending = new Set<string>(['tabs']);
  const sent = new Map<string, Promise<void>>();
  const flush = (source: CaptureDocument): Promise<void> => {
    const key = source.documentId || `${source.tabId}:${source.frameId}`;
    const existing = sent.get(key);
    if (existing) return existing;
    pending.add(key);
    const task = flushDocument(source).then((confirmed) => { if (confirmed) pending.delete(key); });
    sent.set(key, task);
    return task;
  };

  // Известные документы отвечают сразу, пока воркер восстанавливает список остальных фреймов.
  const known = [...sources.values()].map(flush);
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
  return pending.size;
}

async function scheduleIdle(state: Recording): Promise<void> {
  await chrome.alarms.create(IDLE_ALARM, { when: Math.max(Date.now() + 250, state.lastActivity + IDLE_MS) });
}

async function start(message: ControlMessage): Promise<Recording> {
  const started = await serial(async () => {
    if (await current()) throw new Error('Сначала завершите текущую сессию.');
    const tab = await activeTab(message.tabId);
    const path = await tabRoute(tab);
    let process = uuidv7();
    let take = 1;
    if (isUuidV7(message.process)) {
      const prior = (await (await core()).log.sessions(1000)).filter((event) => event.process === message.process);
      if (!prior.length) throw new Error('Процесс не найден.');
      process = message.process;
      take = Math.max(...prior.map((entry) => entry.take)) + 1;
    }
    const now = Date.now();
    const state: Recording = {
      session: uuidv7(), process, take, goal: typeof message.goal === 'string' ? safeText(message.goal, 180) : '',
      mode: 'recording', openedAt: now, lastActivity: now, cutoff: null, base: path.placement,
      disabled: [], debuggerTab: null, stopDetail: null,
    };
    sources.clear();
    selection.change(path.placement.window, path.placement.tab, true);
    debuggerBodies = true;
    await save(state, [{ event: draft(state, state.base, 'session.start', { goal: state.goal, url: path.url }) }]);
    await scheduleIdle(state);
    await badge(state);
    return state;
  });
  const omitted = await refresh(true);
  if (omitted) await browserEvent('dropped', started.base, { count: omitted, kind: 'capture.source.unavailable' });
  return started;
}

async function pause(automatic: boolean): Promise<Recording | null> {
  const paused = await serial(async () => {
    const state = await current();
    if (!state || state.mode !== 'recording') return null;
    if (automatic && Date.now() - state.lastActivity < IDLE_MS) {
      await scheduleIdle(state);
      return null;
    }
    const next: Recording = { ...state, mode: 'paused', cutoff: Date.now() };
    await save(next, [{ event: draft(next, next.base, 'session.pause', { reason: automatic ? 'idle' : 'user' }) }]);
    await chrome.alarms.clear(IDLE_ALARM);
    await badge(next);
    return next;
  });
  if (paused) {
    await setDebugger(false);
    const lost = await flushSources();
    if (lost) await serial(async () => (await core()).log.append([{ event: draft(paused, paused.base,
      'dropped', { count: lost, kind: 'delivery.flush.unconfirmed' }) }]));
  }
  return paused ? current() : paused;
}

async function resume(): Promise<Recording> {
  const state = await serial(async () => {
    const previous = await current();
    if (previous?.mode !== 'paused') throw new Error('Сессия должна быть на паузе.');
    const next: Recording = { ...previous, mode: 'recording', cutoff: null, lastActivity: Date.now() };
    await save(next, [{ event: draft(next, next.base, 'session.resume', { reason: 'user' }) }]);
    await scheduleIdle(next);
    await badge(next);
    return next;
  });
  await refresh();
  return state;
}

function stop(detail?: DroppedSummary): Promise<null> {
  stopOperation ??= (async () => {
    const stopping = await serial(async () => {
      const state = await current();
      if (!state) return null;
      const next: Recording = { ...state, mode: 'stopping', cutoff: state.cutoff ?? Date.now(), stopDetail: state.stopDetail ?? detail ?? null };
      await save(next);
      return next;
    });
    if (!stopping) return null;
    await setDebugger(false);
    const missed = await flushSources();
    await serial(async () => {
      const state = await current();
      if (state?.session !== stopping.session) return;
      const items = [];
      if (missed) items.push({ event: draft(state, state.base, 'dropped', { count: missed, kind: 'delivery.flush.unconfirmed' }) });
      if (state.stopDetail) items.push({ event: draft(state, state.base, 'dropped', { ...state.stopDetail }) });
      items.push({ event: draft(state, state.base, 'session.stop', { reason: state.stopDetail ? 'budget' : 'user', cutoff: state.cutoff }) });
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

async function setDebugger(enabled: boolean, tabId?: unknown): Promise<void> {
  const refreshNeeded = await serial(async () => {
    const state = await current();
    if (!state) return false;
    if (!enabled) {
      if (state.debuggerTab !== null) {
        const confirmed = await disconnectDebugger(state.debuggerTab);
        await save({ ...state, debuggerTab: null }, confirmed ? [] : [{ event: draft(state, state.base,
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
    const receive = (records: LocalRecord[], frame: string | null): void => {
      void serial(async () => {
        const now = await current();
        if (now?.session !== state.session) return;
        const placed = lastRoute(id) ?? context;
        const payload = frame ? records.map((entry) => ({ ...entry, data: { ...entry.data, cdp_frame: frame } })) : records;
        await ingest(now, placed, { channel: CAPTURE_CHANNEL, op: 'batch', session: now.session, token: now.session, url: placed.url, records: payload });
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
    await save({ ...state, debuggerTab: id });
    return true;
  });
  if (refreshNeeded) await refresh();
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
      if (item?.session !== state.session || item.data.effect !== 'mutating') throw new Error('Изменяющий шаг не найден.');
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
  if (message.op === 'status') {
    const state = await current();
    if (state?.mode === 'stopping') void stop().catch(report);
    const { log, vault } = await core();
    const sessions = await log.sessions();
    const recent = state ? await log.recent(state.session, 100) : [];
    const confirmed = new Set(recent.filter((entry) => entry.type === 'effect.confirm').map((entry) => entry.data.event));
    const effects = recent.filter((entry) => ['net', 'click', 'submit'].includes(entry.type) && entry.data.effect === 'mutating' && !confirmed.has(entry.id));
    return { state, sessions, effects: effects.slice(0, 8), encryption: await vault.encryptionEnabled() };
  }
  if (message.op === 'inspect' && isUuidV7(message.session)) return readEntries(message.session);
  if (message.op === 'references' && isUuidV7(message.session)) return discloseOptions(message.session);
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
  const input = message as { channel?: unknown; op?: unknown };
  if (input.channel === CAPTURE_CHANNEL && senderTab(sender)) {
    const task = input.op === 'scope' ? scope(sender) : input.op === 'batch' && isBatch(input) ? receiveBatch(input, sender) : null;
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
  const recovered = { ...state, debuggerTab: null };
  const items = [{ event: draft(state, state.base, 'dropped', { count: 0, kind: 'net.debugger.worker_restart' }) }];
  if (!confirmed) items.push({ event: draft(state, state.base, 'dropped', { count: 1, kind: 'net.debugger.detach.unconfirmed' }) });
  await save(recovered, items);
  return { state: recovered, refreshNeeded: recovered.mode !== 'stopping' };
}).then(async ({ state, refreshNeeded }) => {
  if (state?.mode === 'stopping') await stop();
  else if (refreshNeeded) await refresh();
}).catch(report);
chrome.runtime.onStartup.addListener(() => { void current().then(async (state) => {
  if (state?.mode === 'stopping') await stop();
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
  for (const [key, value] of sources) if (value.tabId === tab) sources.delete(key);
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
