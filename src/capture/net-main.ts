import { uuidv7 } from '../core/ids.js';
import { isTextBody, streamBody, textBody } from './net-data.js';
import type { WireBody, WireNetwork } from './net-data.js';
import { allowsCapture, safeText, safeUrl } from './privacy.js';
import { NET_CONTROL, NET_RECORD } from './protocol.js';

interface Settings { session: string | null; responseBodies: boolean; }
interface StartInfo {
  session: string;
  kind: 'fetch' | 'xhr';
  method: string;
  url: string;
  time: number;
  at: number;
}

function proxyNative<T extends object>(native: T, apply: NonNullable<ProxyHandler<T>['apply']>): T {
  const toString = Function.prototype.toString.bind(native);
  return new Proxy(native, { apply, get: (target, key, receiver) => key === 'toString' ? toString : Reflect.get(target, key, receiver) });
}

function ownArgument(value: unknown, key: string): unknown {
  if (typeof value !== 'object' || value === null) return undefined;
  return Object.getOwnPropertyDescriptor(value, key)?.value;
}

const headerName = 'content-type';
const nativeStatus = (status: number): number | null => status >= 100 && status <= 599 ? status : null;
const normalizeMethod = (method: string): string => /^[A-Z][A-Z0-9_-]{0,31}$/.test(method) ? method : 'UNKNOWN';

function install(): void {
  const marker = Symbol.for('tracepack.net.main.v1');
  const ownWindow = window as Window & typeof globalThis & Record<symbol, unknown>;
  const inherited = /^(?:about:(?:blank|srcdoc)|blob:)/.test(location.href) && allowsCapture(document.referrer);
  if (ownWindow[marker] || (!allowsCapture(location.href) && !inherited)) return;
  Object.defineProperty(window, marker, { value: true });

  const nativeFetch = window.fetch;
  const nativeOpen = XMLHttpRequest.prototype.open;
  const nativeSend = XMLHttpRequest.prototype.send;
  const cloneRequest = Request.prototype.clone;
  const cloneResponse = Response.prototype.clone;
  const Custom = CustomEvent;
  const dispatch = EventTarget.prototype.dispatchEvent;
  const pending = new Map<string, () => void>();
  const opened = new WeakMap<XMLHttpRequest, { method: string; url: string }>();
  const bootstrap = '@document-start';
  const early: object[] = [];
  let earlyOmitted = 0;
  let configured = false;
  let settings: Settings = { session: null, responseBodies: true };

  function publish(inputSession: string, data: object): void {
    let session = inputSession;
    if (session === bootstrap) {
      if (!configured) {
        if (early.length < 16) early.push(data);
        else earlyOmitted += 1;
        return;
      }
      if (!settings.session) return;
      session = settings.session;
    }
    Reflect.apply(dispatch, window, [new Custom(NET_RECORD, { detail: { session, ...data } })]);
  }

  function track(info: StartInfo): {
    signal: AbortSignal;
    finish(status: number | null, request: WireBody | null, response: WireBody | null, losses: string[], duration?: number): void;
  } | null {
    if (pending.size >= 128) {
      publish(info.session, { loss: 'net.pending' });
      return null;
    }
    const id = uuidv7();
    const controller = new AbortController();
    const finish = (status: number | null, request: WireBody | null, response: WireBody | null, losses: string[],
      duration = performance.now() - info.time): void => {
      if (!pending.delete(id)) return;
      const packet: WireNetwork = { kind: info.kind, method: info.method, url: info.url, status,
        started: info.at, duration: Math.max(0, duration), request, response, losses };
      publish(info.session, { packet });
    };
    pending.set(id, () => {
      controller.abort();
      finish(null, null, null, ['net.inflight']);
    });
    return { signal: controller.signal, finish };
  }

  window.addEventListener(NET_CONTROL, (event) => {
    const next = (event as CustomEvent<unknown>).detail as Partial<Settings> | null;
    if (!next || (next.session !== null && typeof next.session !== 'string') || typeof next.responseBodies !== 'boolean') return;
    if (settings.session && next.session !== settings.session) {
      for (const finish of pending.values()) finish();
    }
    settings = { session: next.session, responseBodies: next.responseBodies };
    if (!configured) {
      configured = true;
      if (settings.session) {
        for (const entry of early) publish(settings.session, entry);
        if (earlyOmitted) publish(settings.session, { loss: 'net.bootstrap.overflow', count: earlyOmitted });
      }
      early.length = 0;
    }
  }, { capture: true, passive: true });

  window.fetch = proxyNative(nativeFetch, (target, receiver, args): Promise<Response> => {
    const session = settings.session ?? (configured ? null : bootstrap);
    if (!session) return Reflect.apply(target, receiver, args) as Promise<Response>;
    const time = performance.now();
    const at = Date.now();
    let info: StartInfo | undefined;
    let cloned: Request | null = null;
    let directBody: unknown;
    const losses: string[] = [];
    try {
      const [input, init] = args as [unknown, unknown];
      const request = input instanceof Request ? input : null;
      const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.href : request?.url;
      const method = ownArgument(init, 'method');
      const url = rawUrl !== undefined ? safeUrl(rawUrl, location.href) : '';
      info = { session, kind: 'fetch', url, method: normalizeMethod(typeof method === 'string' ? method.toUpperCase() : request?.method ?? 'GET'), time, at };
      directBody = ownArgument(init, 'body');
      if (session === bootstrap && (directBody != null || request?.body)) losses.push('net.request_body.bootstrap');
      if (session !== bootstrap && url && directBody == null && request?.body) {
        if (isTextBody(request.headers.get(headerName) ?? '')) {
          // Request.clone использует tee потока. Оригинальный Request и его AbortSignal идут в fetch.
          cloned = Reflect.apply(cloneRequest, request, []) as Request;
        } else losses.push('net.request_body.unsupported');
      }
    } catch {
      losses.push('net.request_body.unavailable');
    }
    let promise: Promise<Response>;
    try {
      promise = Reflect.apply(target, receiver, args) as Promise<Response>;
    } catch (error) {
      if (info) track(info)?.finish(null, null, null, losses);
      if (cloned?.body) void cloned.body.cancel().catch(() => undefined);
      throw error;
    }
    if (!info || !info.url) {
      publish(session, { loss: 'net.privacy' });
      if (cloned?.body) void cloned.body.cancel().catch(() => undefined);
      return promise;
    }
    const capture = track(info);
    if (!capture) {
      if (cloned?.body) void cloned.body.cancel().catch(() => undefined);
      return promise;
    }
    const readRequest = async (): Promise<WireBody | null> => {
      if (session === bootstrap) return null;
      if (cloned) return streamBody(cloned.body, (cloned.headers.get(headerName) ?? '').slice(0, 128), capture.signal);
      if (typeof directBody === 'string') return textBody(directBody, /^[\s]*[\[{]/.test(directBody) ? 'application/json' : 'text/plain');
      if (directBody instanceof URLSearchParams) return textBody(directBody.toString(), 'application/x-www-form-urlencoded');
      if (directBody != null) losses.push('net.request_body.unavailable');
      return null;
    };
    const req = Promise.resolve().then(readRequest).catch(() => { losses.push('net.request_body.unavailable'); return null; });
    void promise.then(async (response) => {
      if (capture.signal.aborted) return;
      const duration = performance.now() - time;
      let body: WireBody | null = null;
      const type = (response.headers.get(headerName) ?? '').slice(0, 128);
      if (response.body && session === bootstrap) losses.push('net.response_body.bootstrap');
      else if (response.body && !settings.responseBodies) losses.push('net.response_body.budget');
      else if (response.body && isTextBody(type)) {
        try {
          // Response.clone создаёт вторую ветку через tee и оставляет исходный Response вызывающей странице.
          const copy = Reflect.apply(cloneResponse, response, []) as Response;
          body = await streamBody(copy.body, type, capture.signal);
        } catch {
          losses.push('net.response_body.unavailable');
        }
      } else if (response.body) losses.push('net.response_body.unsupported');
      capture.finish(nativeStatus(response.status), await req, body, losses, duration);
    }, async () => {
      if (capture.signal.aborted) return;
      const duration = performance.now() - time;
      capture.finish(null, await req, null, losses, duration);
    }).catch(() => capture.finish(null, null, null, ['net.observer.failure']));
    return promise;
  });

  XMLHttpRequest.prototype.open = proxyNative(nativeOpen, (target, receiver, args): unknown => {
    const result = Reflect.apply(target, receiver, args) as unknown;
    if (receiver instanceof XMLHttpRequest && typeof args[0] === 'string' && (typeof args[1] === 'string' || args[1] instanceof URL)) {
      opened.set(receiver, { method: normalizeMethod(args[0].toUpperCase()), url: String(args[1]) });
    }
    return result;
  });

  XMLHttpRequest.prototype.send = proxyNative(nativeSend, (target, receiver, args): unknown => {
    const session = settings.session ?? (configured ? null : bootstrap);
    const request = receiver instanceof XMLHttpRequest ? opened.get(receiver) : undefined;
    if (!session || !request) return Reflect.apply(target, receiver, args) as unknown;
    const url = safeUrl(request.url, location.href);
    if (!url) {
      publish(session, { loss: 'net.privacy' });
      return Reflect.apply(target, receiver, args) as unknown;
    }
    const xhr = receiver as XMLHttpRequest;
    const time = performance.now();
    const capture = track({ session, kind: 'xhr', method: request.method, url, time, at: Date.now() });
    if (!capture) return Reflect.apply(target, receiver, args) as unknown;
    const onEnd = (): void => {
      if (capture.signal.aborted) return;
      try {
        const losses: string[] = [];
        const sent: unknown = args[0];
        let req: WireBody | null = null;
        if (session === bootstrap && sent != null) losses.push('net.request_body.bootstrap');
        else if (typeof sent === 'string') req = textBody(sent, /^[\s]*[\[{]/.test(sent) ? 'application/json' : 'text/plain');
        else if (sent instanceof URLSearchParams) req = textBody(sent.toString(), 'application/x-www-form-urlencoded');
        else if (sent != null) losses.push('net.request_body.unavailable');
        const type = (xhr.getResponseHeader(headerName) ?? '').slice(0, 128);
        let res: WireBody | null = null;
        if (session === bootstrap && isTextBody(type)) losses.push('net.response_body.bootstrap');
        else if (settings.responseBodies && isTextBody(type) && (xhr.responseType === '' || xhr.responseType === 'text')) {
          res = textBody(xhr.responseText, type);
        } else if (isTextBody(type)) {
          losses.push(settings.responseBodies ? 'net.response_body.unavailable' : 'net.response_body.budget');
        } else if (type && ![0, 204, 304].includes(xhr.status) && request.method !== 'HEAD') losses.push('net.response_body.unsupported');
        capture.finish(nativeStatus(xhr.status), req, res, losses);
      } catch {
        capture.finish(null, null, null, ['net.observer.failure']);
      }
    };
    xhr.addEventListener('loadend', onEnd, { once: true, capture: true, passive: true });
    try {
      return Reflect.apply(target, receiver, args) as unknown;
    } catch (error) {
      xhr.removeEventListener('loadend', onEnd, true);
      capture.finish(null, null, null, []);
      throw error;
    }
  });

  for (const type of ['alert', 'confirm', 'prompt'] as const) {
    const native = window[type];
    Object.defineProperty(window, type, {
      configurable: true, writable: true, value: proxyNative(native, (target, receiver, args): unknown => {
        const session = settings.session;
        const ts = Date.now();
        const result = Reflect.apply(target, receiver, args) as unknown;
        if (session) publish(session, { dialog: { type, ts, duration: Date.now() - ts,
          message: typeof args[0] === 'string' ? safeText(args[0]) : '', accepted: result !== null && result !== false } });
        return result;
      }),
    });
  }
}

install();
