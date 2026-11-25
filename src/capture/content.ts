import { CaptureBudget } from '../core/budget.js';
import type { OptionalCapture } from '../core/budget.js';
import { uuidv7 } from '../core/ids.js';
import { startDomCapture } from './dom/index.js';
import { isWireNetwork, networkRecords } from './net-data.js';
import { safeText, safeUrl } from './privacy.js';
import { CAPTURE_CHANNEL, NET_CONTROL, NET_RECORD } from './protocol.js';
import type { BatchMessage, CaptureConfig, CaptureSource, LocalRecord } from './protocol.js';

interface Pending { session: string; record: LocalRecord; bytes: number; }

function install(): void {
  const marker = Symbol.for('tracepack.capture.isolated.v1');
  const world = globalThis as typeof globalThis & Record<symbol, unknown>;
  if (world[marker]) return;
  world[marker] = true;

  const token = uuidv7();
  const queue: Pending[] = [];
  let config: CaptureConfig | null = null;
  let controller = new CaptureBudget();
  let stopped: ReturnType<CaptureBudget['observe']>['stop'] = null;
  let disabled = new Set<OptionalCapture>();
  let stopDom: (() => void) | null = null;
  let bytes = 0;
  let flushTimer = 0;
  let retry = 400;
  let delivery: Promise<boolean> | null = null;
  let refreshing: Promise<void> | null = null;

  const currentUrl = (): string => safeUrl(location.href) || safeUrl(document.referrer);
  const active = (): boolean => config?.recording === true && stopped === null;

  function signalNetwork(enable: boolean): void {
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
      stopDom?.();
      stopDom = null;
      mainSource.stop();
      schedule(0);
    } else if (disabled.size !== previous) mainSource.start();
  }

  function emit(record: LocalRecord): void {
    const session = config?.session;
    if (!session || (!config?.recording && !stopped)) return;
    const written = { ...record, url: currentUrl() };
    const size = 192 + JSON.stringify(written.data).length * 2
      + (written.values?.reduce((total, field) => total + field.raw.length * 2 + 256, 0) ?? 0);
    queue.push({ session, record: written, bytes: size });
    bytes += size;
    observe();
    const critical = ['click', 'navigate', 'clipboard.copy', 'clipboard.cut', 'clipboard.paste', 'submit', 'drag.drop'].includes(record.type);
    schedule(critical ? 0 : 400);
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
      records: items.map((item) => item.record), disabled: [...disabled],
      ...(stopped && first.session === config?.session ? { stop: stopped } : {}),
    };
  }

  async function transmit(items: Pending[]): Promise<boolean> {
    const message = messageFor(items);
    if (!message) return true;
    try {
      const response: unknown = await chrome.runtime.sendMessage(message);
      return typeof response === 'object' && response !== null && (response as { ok: unknown }).ok === true;
    } catch {
      return false;
    }
  }

  function flush(): Promise<boolean> {
    if (delivery) return delivery;
    if (queue.length === 0) return Promise.resolve(true);
    const session = queue[0]!.session;
    const limit = queue.findIndex((item) => item.session !== session);
    const items = queue.slice(0, Math.min(limit === -1 ? queue.length : limit, 96));
    delivery = transmit(items).then((ok) => {
      if (ok) {
        queue.splice(0, items.length);
        for (const item of items) bytes -= item.bytes;
        retry = 400;
      } else retry = Math.min(retry * 2, 4800);
      return ok;
    }).finally(() => {
      delivery = null;
      if (queue.length) schedule(stopped && retry === 400 ? 0 : retry);
    });
    return delivery;
  }

  async function drain(): Promise<boolean> {
    while (queue.length) if (!await flush()) return false;
    return true;
  }

  function configure(next: CaptureConfig): void {
    if (config?.recording && (!next.recording || next.session !== config.session)) {
      stopDom?.();
      stopDom = null;
      mainSource.stop();
    }
    if (config?.session !== next.session || (!config?.recording && next.recording)) {
      controller = new CaptureBudget();
      disabled = new Set<OptionalCapture>();
      stopped = null;
    }
    config = next;
    for (const preference of next.disabled) disabled.add(preference);
    if (active() && !stopDom) stopDom = startDomCapture({
      emit, onHandler: observe, frameChain: () => config?.frameChain ?? [],
      secondaryAnchors: () => !disabled.has('secondary-anchors'),
    });
    if (active()) mainSource.start();
    else mainSource.stop();
  }

  function refresh(afterPending = false): Promise<void> {
    if (refreshing && afterPending) return refreshing.then(() => refresh());
    refreshing ??= (async () => {
      try {
        const next = await chrome.runtime.sendMessage({ channel: CAPTURE_CHANNEL, op: 'scope', token }) as CaptureConfig | undefined;
        if (next && Array.isArray(next.frameChain) && Array.isArray(next.disabled)) configure(next);
      } catch {
        if (!config) setTimeout(() => { void refresh(); }, 900);
      }
    })().finally(() => { refreshing = null; });
    return refreshing;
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
    const command = message as { channel?: unknown; op?: unknown };
    if (command.channel !== CAPTURE_CHANNEL || (command.op !== 'refresh' && command.op !== 'flush')) return false;
    void (async () => {
      await refresh(true);
      respond({ ok: command.op === 'flush' ? await drain() : true });
    })().catch(() => respond({ ok: false }));
    return true;
  });

  window.addEventListener('pagehide', () => {
    stopDom?.();
    stopDom = null;
    mainSource.stop();
    // Повтор уже отправленного куска безопасен, а прежний документ больше не получит ACK.
    for (let index = 0; index < queue.length;) {
      const session = queue[index]!.session;
      const items: Pending[] = [];
      while (index < queue.length && queue[index]!.session === session && items.length < 96) items.push(queue[index++]!);
      void transmit(items);
    }
  }, { capture: true, passive: true });
  window.addEventListener('pageshow', () => { void refresh(); }, { passive: true });
  void refresh();
}

install();
