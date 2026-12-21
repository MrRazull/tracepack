import { CaptureBudget } from '../core/budget.js';
import type { OptionalCapture } from '../core/budget.js';
import { uuidv7 } from '../core/ids.js';
import { isUuidV7 } from '../schema/events.js';
import { startDomCapture } from './dom/index.js';
import { isWireNetwork, networkRecords } from './net-data.js';
import { allowsCapture, safeText, safeUrl } from './privacy.js';
import { BUDGET_SIGNAL_PREFIX, CAPTURE_BOOTSTRAP_KEY, CAPTURE_CHANNEL, MAX_BATCH_RECORDS, NET_CONTROL, NET_RECORD } from './protocol.js';
import type { BatchMessage, BudgetSignal, CaptureConfig, CaptureSource, LocalRecord, SourceDeparture } from './protocol.js';

const MESSAGE_MS = 2200;
const MAX_BATCH = 96;
const MAX_BATCH_BYTES = 1_000_000;
const startupEvents = ['click', 'input', 'change', 'keydown', 'submit', 'copy', 'cut', 'paste', 'drop'];
const urgentEvents = new Set(['click', 'navigate', 'clipboard.copy', 'clipboard.cut', 'clipboard.paste', 'submit', 'drag.drop']);

interface Pending { session: string; period: string | null; record: LocalRecord; bytes: number; }

async function sendWithDeadline<T>(message: object): Promise<T | undefined> {
  let timer: number | undefined;
  const timeout = new Promise<undefined>((resolve) => { timer = window.setTimeout(resolve, MESSAGE_MS); });
  try { return await Promise.race([chrome.runtime.sendMessage(message) as Promise<T>, timeout]); }
  catch { return undefined; }
  finally { window.clearTimeout(timer); }
}

function install(): void {
  const marker = Symbol.for('tracepack.capture.isolated.v1');
  const world = globalThis as typeof globalThis & Record<symbol, unknown>;
  if (world[marker]) return;
  world[marker] = true;

  let token = uuidv7();
  let parked = false;
  const queue: Pending[] = [];
  let config: CaptureConfig | null = null;
  let controller = new CaptureBudget();
  let stopped: ReturnType<CaptureBudget['observe']>['stop'] = null;
  let stoppingSources = false;
  let disabled = new Set<OptionalCapture>();
  let stopDom: (() => void) | null = null;
  let bytes = 0;
  let flushTimer = 0;
  let urgentQueued = false;
  let retry = 400;
  let delivery: Promise<boolean> | null = null;
  let refreshing: Promise<boolean> | null = null;
  const early: number[] = [];
  let overflow = 0;
  let overflowAt = 0;
  const countEarly = (event: Event): void => {
    if (!event.isTrusted) return;
    const ts = Date.now();
    if (early.length < MAX_BATCH) early.push(ts);
    else { overflow += 1; overflowAt = ts; }
  };
  for (const type of startupEvents) document.addEventListener(type, countEarly, { capture: true, passive: true });

  function finishStartup(next: CaptureConfig): void {
    for (const type of startupEvents) document.removeEventListener(type, countEarly, true);
    if (next.recording && typeof next.periodStartedAt === 'number') {
      const start = next.periodStartedAt;
      const count = early.filter((ts) => ts >= start).length + (overflowAt >= start ? overflow : 0);
      if (count) emit({ id: uuidv7(), ts: Date.now(), type: 'dropped', data: { count, kind: 'capture.startup_gap' } });
    }
    early.length = 0;
    overflow = 0;
  }

  const currentUrl = (): string => safeUrl(location.href) || safeUrl(document.referrer);
  const active = (): boolean => !parked && config?.recording === true && stopped === null;

  function signalNetwork(enable: boolean): void {
    if (config?.tab === 0) return;
    const session = enable && config?.tab !== config?.debuggerTab ? config?.session ?? null : null;
    window.dispatchEvent(new CustomEvent(NET_CONTROL, { detail: { session, responseBodies: !disabled.has('response-bodies') } }));
  }
  const mainSource = { start: () => signalNetwork(true), stop: () => signalNetwork(false) } satisfies CaptureSource;

  function observe(handlerMs?: number): void {
    if (!active()) return;
    const decision = controller.observe({ atMs: performance.now(), queueSize: queue.length, bufferedBytes: bytes,
      ...(handlerMs === undefined ? {} : { handlerMs }) });
    const previous = disabled.size;
    for (const type of decision.disabled) disabled.add(type);
    if (decision.stop) {
      stopped = decision.stop;
      const session = config?.session;
      if (session) {
        const signal: BudgetSignal = { session, cutoff: Date.now() + 1, detail: stopped,
          ...(config?.period ? { period: config.period } : {}) };
        // Состояние остановки доставляется отдельно от очереди событий.
        void chrome.storage.local.set({ [BUDGET_SIGNAL_PREFIX + session]: signal }).catch(() =>
          sendWithDeadline({ channel: CAPTURE_CHANNEL, op: 'budget-stop', ...signal }));
      }
      stoppingSources = true;
      try {
        stopDom?.();
        stopDom = null;
        mainSource.stop();
      } finally { stoppingSources = false; }
      schedule(0);
    } else if (disabled.size !== previous) mainSource.start();
  }

  function emit(record: LocalRecord): void {
    const session = config?.session;
    if (!session || !config?.recording || (stopped && !stoppingSources)) return;
    const written = { ...record, url: currentUrl() };
    const size = 192 + JSON.stringify(written.data).length * 2
      + (written.values?.reduce((total, field) => total + field.raw.length * 2 + 256, 0) ?? 0);
    queue.push({ session, period: config?.period ?? null, record: written, bytes: size });
    bytes += size;
    observe();
    if (urgentEvents.has(record.type)) {
      if (!urgentQueued) {
        urgentQueued = true;
        queueMicrotask(() => { urgentQueued = false; void flush(); });
      }
    } else schedule(400);
  }

  function schedule(ms: number): void {
    if (flushTimer && ms !== 0) return;
    if (flushTimer) clearTimeout(flushTimer);
    flushTimer = window.setTimeout(() => {
      flushTimer = 0;
      void flush();
    }, ms);
  }

  function messageFor(items: Pending[]): BatchMessage | null {
    const first = items[0];
    if (!first) return null;
    return { channel: CAPTURE_CHANNEL, op: 'batch', session: first.session, token, url: currentUrl(),
      ...(first.period ? { period: first.period } : {}),
      records: items.map((item) => item.record), disabled: [...disabled],
      ...(stopped && first.session === config?.session && first.period === (config?.period ?? null) ? { stop: stopped } : {}),
    };
  }

  async function transmit(items: Pending[]): Promise<boolean> {
    const message = messageFor(items);
    if (!message) return true;
    const response = await sendWithDeadline<{ ok?: boolean }>(message);
    return response?.ok === true;
  }

  function batchAt(offset: number): Pending[] {
    const first = queue[offset]!;
    const items: Pending[] = [];
    const limit = active() ? MAX_BATCH : MAX_BATCH_RECORDS;
    let size = 0;
    for (let index = offset; index < queue.length && items.length < limit; index += 1) {
      const item = queue[index]!;
      if (item.session !== first.session || item.period !== first.period || (items.length && size + item.bytes > MAX_BATCH_BYTES)) break;
      items.push(item);
      size += item.bytes;
    }
    return items;
  }

  function flush(): Promise<boolean> {
    if (delivery) return delivery;
    if (queue.length === 0) return Promise.resolve(true);
    const items = batchAt(0);
    delivery = transmit(items).then((ok) => {
      if (ok) {
        queue.splice(0, items.length);
        for (const item of items) bytes -= item.bytes;
        retry = 400;
      } else retry = Math.min(retry * 2, 4800);
      return ok;
    }).finally(() => {
      delivery = null;
      if (!queue.length) return;
      if (retry === 400 && (!active() || queue.length >= MAX_BATCH)) void flush();
      else schedule(retry);
    });
    return delivery;
  }

  async function drain(): Promise<boolean> {
    while (queue.length) if (!await flush()) return false;
    return true;
  }

  function configure(next: CaptureConfig): void {
    const first = config === null;
    const changed = config?.session !== next.session || config?.period !== next.period;
    if (config?.recording && (!next.recording || changed)) {
      stopDom?.();
      stopDom = null;
      mainSource.stop();
    }
    if (changed || (!config?.recording && next.recording)) {
      controller = new CaptureBudget();
      disabled = new Set<OptionalCapture>();
      stopped = null;
    }
    config = next;
    for (const preference of next.disabled) disabled.add(preference);
    if (first) finishStartup(next);
    if (active() && !stopDom) stopDom = startDomCapture({
      emit, onHandler: observe, frameChain: () => config?.frameChain ?? [],
      secondaryAnchors: () => !disabled.has('secondary-anchors'),
    });
    if (active()) mainSource.start();
    else mainSource.stop();
  }

  function refresh(afterPending = false): Promise<boolean> {
    if (refreshing) return afterPending ? refreshing.then(() => refresh()) : refreshing;
    const requestToken = token;
    const request = (async () => {
      const next = await sendWithDeadline<CaptureConfig>({ channel: CAPTURE_CHANNEL, op: 'scope', token: requestToken });
      if (requestToken !== token) return false;
      if (next && Array.isArray(next.frameChain) && Array.isArray(next.disabled)) { configure(next); return true; }
      if (!config || config.tab === 0) setTimeout(() => { void refresh(); }, 900);
      return false;
    })().finally(() => { if (refreshing === request) refreshing = null; });
    refreshing = request;
    return request;
  }

  window.addEventListener(NET_RECORD, (event) => {
    const detail = (event as CustomEvent<unknown>).detail;
    if (!config?.recording || !detail || typeof detail !== 'object') return;
    const data = detail as { session?: unknown; packet?: unknown; loss?: unknown; count?: unknown; dialog?: unknown };
    if (data.session !== config.session || config.tab === config.debuggerTab) return;
    const time = performance.now();
    if (isWireNetwork(data.packet) && data.packet.kind !== 'debugger' && Math.abs(Date.now() - data.packet.started) < 86_400_000) {
      for (const record of networkRecords(data.packet)) emit(record);
    } else if (typeof data.loss === 'string' && /^net\.[a-z_.]{1,60}$/.test(data.loss)) {
      const count = typeof data.count === 'number' && Number.isSafeInteger(data.count) && data.count > 0 ? data.count : 1;
      emit({ id: uuidv7(), ts: Date.now(), type: 'dropped', data: { count, kind: data.loss } });
    } else if (data.dialog && typeof data.dialog === 'object') {
      const dialog = data.dialog as Record<string, unknown>;
      if (typeof dialog.type === 'string' && ['alert', 'confirm', 'prompt'].includes(dialog.type)
        && typeof dialog.message === 'string' && typeof dialog.accepted === 'boolean') {
        const duration = typeof dialog.duration === 'number' && Number.isFinite(dialog.duration) && dialog.duration >= 0 ? dialog.duration : 0;
        emit({ id: uuidv7(), ts: Date.now(), type: 'dialog', data: { kind: dialog.type, message: safeText(dialog.message),
          accepted: dialog.accepted, dur_ms: duration } });
      }
    }
    observe(performance.now() - time);
  }, { capture: true, passive: true });

  chrome.runtime.onMessage.addListener((message: unknown, sender, respond) => {
    if (sender.id !== chrome.runtime.id || !message || typeof message !== 'object') return false;
    const command = message as { channel?: unknown; op?: unknown; session?: unknown; period?: unknown };
    if (command.channel !== CAPTURE_CHANNEL || (command.op !== 'refresh' && command.op !== 'flush')) return false;
    void (async () => {
      if (command.op === 'flush' && config?.session && config.session === command.session && config.period === command.period) {
        configure({ ...config, recording: false });
      }
      const ready = await refresh(true);
      respond({ ok: command.op === 'flush' ? (await drain()) && ready : ready });
    })().catch(() => respond({ ok: false }));
    return true;
  });

  window.addEventListener('pagehide', (event) => {
    if (!event.isTrusted) return;
    parked = true;
    stopDom?.();
    stopDom = null;
    mainSource.stop();
    // ACK может не дойти до выгруженного или замороженного документа. Повтор безопасен.
    for (let index = 0; index < queue.length;) {
      const items = batchAt(index);
      index += items.length;
      void transmit(items);
    }
    const session = config?.session;
    if (session) {
      const pending = queue.filter((item) => item.session === session);
      const departure: SourceDeparture = { channel: CAPTURE_CHANNEL, op: 'depart', session, token, pending: pending.length,
        ids: pending.slice(0, MAX_BATCH).map((item) => item.record.id) };
      void sendWithDeadline(departure);
    }
  }, { capture: true, passive: true });
  window.addEventListener('pageshow', (event) => {
    if (!event.isTrusted) return;
    parked = false;
    if (event.persisted) {
      token = uuidv7();
      refreshing = null;
    }
    void refresh();
  }, { passive: true });
  if (window === window.top && allowsCapture(location.href)) {
    // Быстрый старт верхнего фрейма получает только интервал уже начатой записи.
    // Сеть и цепочка фреймов включаются после ответа воркера.
    void chrome.storage.local.get(CAPTURE_BOOTSTRAP_KEY).then((entries) => {
      if (config) return;
      const start = entries[CAPTURE_BOOTSTRAP_KEY] as { session?: unknown; period?: unknown; from?: unknown } | null | undefined;
      if (!start || !isUuidV7(start.session) || !isUuidV7(start.period) || typeof start.from !== 'number') return;
      configure({ session: start.session, period: start.period, periodStartedAt: start.from, recording: true,
        frameChain: [], disabled: [], debuggerTab: null, tab: 0 });
    }).catch(() => undefined);
  }
  void refresh();
}

install();
