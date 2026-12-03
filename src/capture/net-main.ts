import { uuidv7 } from '../core/ids.js';
import { bodylessResponse, isExactRequestUrl, isTextBody, responseHeaders, streamBody, textBody, xhrJsonBody } from './net-data.js';
import type { WireBody, WireNetwork } from './net-data.js';
import type { NetworkCaptureState, ResponseHeaders } from '../schema/events.js';
import { allowsCapture, safeText, safeUrl } from './privacy.js';
import { NET_CONTROL, NET_RECORD } from './protocol.js';

interface Settings { session: string | null; responseBodies: boolean; }
interface StartInfo {
  session: string;
  kind: 'fetch' | 'xhr';
  method: string;
  url: string;
  requestUrlExact: boolean;
  at: number;
}

function proxyNative<T extends object>(native: T, apply: NonNullable<ProxyHandler<T>['apply']>): T {
  const toString = Function.prototype.toString.bind(native);
  return new Proxy(native, { apply, get: (target, key, receiver) => key === 'toString' ? toString : Reflect.get(target, key, receiver) });
}

function switchMethod<T extends object, K extends keyof T>(owner: T, key: K,
  apply: NonNullable<ProxyHandler<Function>['apply']>): (enabled: boolean) => boolean {
  let original: T[K] | undefined;
  let installed: T[K] | undefined;
  return (enabled) => {
    try {
      const value = owner[key];
      if (!enabled) {
        const wrapper = installed;
        const previous = original;
        installed = original = undefined;
        if (wrapper !== undefined && value === wrapper && previous !== undefined) owner[key] = previous;
      } else if (installed === undefined || value !== installed) {
        if (typeof value !== 'function') return false;
        const wrapper: T[K] = proxyNative(value, (target, receiver, args) => installed === wrapper
          ? apply(target, receiver, args) : Reflect.apply(target, receiver, args));
        owner[key] = wrapper;
        original = value;
        installed = wrapper;
      }
      return true;
    } catch {
      return false;
    }
  };
}

function deniesConnections(policy: string): boolean {
  const directives = policy.split(';').map((part) => part.trim().toLowerCase().split(/\s+/));
  const connect = directives.find(([name]) => name === 'connect-src') ?? directives.find(([name]) => name === 'default-src');
  return connect?.length === 2 && connect[1] === "'none'";
}

const unavailableArgument = Symbol();
function option(value: unknown, key: string): unknown {
  if (value == null) return undefined;
  if (typeof value !== 'object' && typeof value !== 'function') return unavailableArgument;
  // Web IDL принимает унаследованные опции. Повторный вызов геттера страницы может изменить запрос.
  let owner: object | null = value;
  for (let depth = 0; owner && depth < 8; depth += 1) {
    const descriptor = Object.getOwnPropertyDescriptor(owner, key);
    if (descriptor) return 'value' in descriptor ? descriptor.value : unavailableArgument;
    owner = Object.getPrototypeOf(owner) as object | null;
  }
  return owner ? unavailableArgument : undefined;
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

  const cloneRequest = Request.prototype.clone;
  const cloneResponse = Response.prototype.clone;
  const serializeParams = URLSearchParams.prototype.toString;
  const Custom = CustomEvent;
  const dispatch = EventTarget.prototype.dispatchEvent;
  const pending = new Map<string, () => void>();
  let opened = new WeakMap<XMLHttpRequest, { method: string; url: string; base: string }>();
  const activeXhr = new WeakMap<XMLHttpRequest, { observe(): void; abort(): void }>();
  const bootstrap = '@document-start';
  const early: object[] = [];
  let earlyOmitted = 0;
  let configured = false;
  let connectionsDenied = false;
  let reportedPolicy: string | null = null;
  let reportedUnavailable: string | null = null;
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

  function track(info: StartInfo) {
    if (pending.size >= 128) {
      publish(info.session, { loss: 'net.pending' });
      return null;
    }
    const id = uuidv7();
    const controller = new AbortController();
    const packet: WireNetwork = { kind: info.kind, method: info.method, url: info.url, status: null, started: info.at,
      duration: 0, request: null, response: null, responseOutcome: 'unavailable', losses: [] };
    const touch = (): void => { packet.duration = Math.max(packet.duration, Date.now() - info.at); };
    const headers = (status: number, values: ResponseHeaders, exact: boolean): void => {
      if (packet.headersAt !== undefined || controller.signal.aborted) return;
      touch();
      packet.status = status;
      packet.headersAt = info.at + packet.duration;
      packet.headers = values;
      if (exact) packet.requestUrlExact = true;
      if (bodylessResponse(info.method, status)) packet.responseOutcome = 'empty';
    };
    const finish = (state: NetworkCaptureState, loss?: string): void => {
      if (!pending.delete(id)) return;
      // На Stop время относится к последнему уже полученному наблюдению, а не к доставке команды.
      if (state !== 'inflight') touch();
      packet.captureState = state;
      if (loss) packet.losses.push(loss);
      controller.abort();
      publish(info.session, { packet });
    };
    pending.set(id, () => finish('inflight', 'net.inflight'));
    return { signal: controller.signal, packet, headers, touch, finish };
  }

  const observeFetch = switchMethod(window, 'fetch', (target, receiver, args): Promise<Response> => {
    const session = settings.session ?? (configured ? null : bootstrap);
    if (!session) return Reflect.apply(target, receiver, args) as Promise<Response>;
    const at = Date.now();
    let info: StartInfo | undefined;
    let cloned: Request | null = null;
    let directBody: unknown;
    let sourceSignal: AbortSignal | undefined;
    const losses: string[] = [];
    try {
      const [input, init] = args as [unknown, unknown];
      const request = input instanceof Request ? input : null;
      const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.href : request?.url;
      const method = option(init, 'method');
      const signal = option(init, 'signal');
      sourceSignal = signal instanceof AbortSignal ? signal : signal === undefined ? request?.signal : undefined;
      const base = document.baseURI;
      const url = rawUrl !== undefined ? safeUrl(rawUrl, base) : '';
      info = { session, kind: 'fetch', url, requestUrlExact: rawUrl !== undefined && Boolean(url)
        && isExactRequestUrl(rawUrl, url, base),
        method: normalizeMethod(typeof method === 'string' ? method.toUpperCase() : method === undefined ? request?.method ?? 'GET' : 'UNKNOWN'), at };
      directBody = option(init, 'body');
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
      if (info?.url) track(info)?.finish('failed', 'net.request.failed');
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
    const packet = capture.packet;
    packet.losses = losses;
    const readRequest = async (): Promise<WireBody | null> => {
      if (session === bootstrap) return null;
      if (cloned) return streamBody(cloned.body, (cloned.headers.get(headerName) ?? '').slice(0, 128), capture.signal);
      if (typeof directBody === 'string') return textBody(directBody, /^[\s]*[\[{]/.test(directBody) ? 'application/json' : 'text/plain');
      if (directBody instanceof URLSearchParams) return textBody(serializeParams.call(directBody), 'application/x-www-form-urlencoded');
      if (directBody != null) losses.push('net.request_body.unavailable');
      return null;
    };
    const req = Promise.resolve().then(readRequest).then((body) => {
      if (body && !capture.signal.aborted) { packet.request = body; capture.touch(); }
    }).catch(() => { losses.push('net.request_body.unavailable'); });
    const wasAborted = (error: unknown): boolean => sourceSignal?.aborted === true
      || (error instanceof DOMException && error.name === 'AbortError');
    void promise.then(async (response) => {
      if (capture.signal.aborted) return;
      const status = nativeStatus(response.status);
      const visibleResponse = response.type !== 'opaque' && response.type !== 'opaqueredirect' && response.type !== 'error'
        && status !== null;
      if (!visibleResponse) {
        if (response.type === 'opaqueredirect') packet.redirected = true;
        capture.finish(response.type === 'error' ? 'failed' : 'opaque', 'net.response_body.unavailable');
        return;
      }
      const type = (response.headers.get(headerName) ?? '').slice(0, 128);
      packet.redirected = response.redirected;
      capture.headers(status, responseHeaders(type, response.headers.get('content-length')), info!.requestUrlExact
        && !response.redirected && Boolean(response.url) && isExactRequestUrl(response.url, info!.url, location.href));
      let state: NetworkCaptureState = 'response';
      if (response.body === null || bodylessResponse(info!.method, status)) packet.responseOutcome = 'empty';
      else {
        if (session === bootstrap) losses.push('net.response_body.bootstrap');
        else if (!settings.responseBodies) losses.push('net.response_body.budget');
        else if (isTextBody(type)) {
          let reading = false;
          try {
            // Response.clone создаёт вторую ветку через tee и оставляет исходный Response вызывающей странице.
            const copy = Reflect.apply(cloneResponse, response, []) as Response;
            reading = true;
            const body = await streamBody(copy.body, type, capture.signal);
            if (capture.signal.aborted) return;
            if (body) { packet.response = body; capture.touch(); }
            else losses.push('net.response_body.unavailable');
          } catch (error) {
            if (wasAborted(error)) state = 'aborted';
            else if (reading) state = 'failed';
            losses.push('net.response_body.unavailable');
          }
        } else losses.push('net.response_body.unsupported');
      }
      await req;
      capture.finish(state);
    }, (error: unknown) => {
      if (capture.signal.aborted) return;
      const aborted = wasAborted(error);
      capture.finish(aborted ? 'aborted' : 'failed', aborted ? 'net.request.aborted' : 'net.request.failed');
    }).catch(() => capture.finish('failed', 'net.observer.failure'));
    return promise;
  });

  const observeOpen = switchMethod(XMLHttpRequest.prototype, 'open', (target, receiver, args): unknown => {
    const base = document.baseURI;
    const previous = receiver instanceof XMLHttpRequest ? activeXhr.get(receiver) : undefined;
    previous?.observe();
    const result = Reflect.apply(target, receiver, args) as unknown;
    previous?.abort();
    if (receiver instanceof XMLHttpRequest && typeof args[0] === 'string' && (typeof args[1] === 'string' || args[1] instanceof URL)) {
      opened.set(receiver, { method: normalizeMethod(args[0].toUpperCase()), url: typeof args[1] === 'string' ? args[1] : args[1].href, base });
    }
    return result;
  });

  const observeAbort = switchMethod(XMLHttpRequest.prototype, 'abort', (target, receiver, args): unknown => {
    // Обработчик страницы может отменить запрос прямо в HEADERS_RECEIVED, до следующего слушателя.
    if (receiver instanceof XMLHttpRequest) activeXhr.get(receiver)?.observe();
    return Reflect.apply(target, receiver, args) as unknown;
  });

  const observeSend = switchMethod(XMLHttpRequest.prototype, 'send', (target, receiver, args): unknown => {
    const session = settings.session ?? (configured ? null : bootstrap);
    if (!session) return Reflect.apply(target, receiver, args) as unknown;
    const request = receiver instanceof XMLHttpRequest ? opened.get(receiver) : undefined;
    if (!request) {
      const result = Reflect.apply(target, receiver, args) as unknown;
      publish(session, { loss: 'net.xhr.open.unavailable' });
      return result;
    }
    const url = safeUrl(request.url, request.base);
    if (!url) {
      publish(session, { loss: 'net.privacy' });
      return Reflect.apply(target, receiver, args) as unknown;
    }
    const xhr = receiver as XMLHttpRequest;
    if (xhr.readyState !== XMLHttpRequest.OPENED || activeXhr.has(xhr)) return Reflect.apply(target, receiver, args) as unknown;
    const requestUrlExact = isExactRequestUrl(request.url, url, request.base);
    const capture = track({ session, kind: 'xhr', method: request.method, url, requestUrlExact, at: Date.now() });
    if (!capture) return Reflect.apply(target, receiver, args) as unknown;
    const packet = capture.packet;
    const readHeaders = (): void => {
      if (packet.headersAt !== undefined || xhr.readyState < XMLHttpRequest.HEADERS_RECEIVED) return;
      const status = nativeStatus(xhr.status);
      if (status === null) return;
      const final = xhr.responseURL;
      if (final && new URL(final).href !== new URL(request.url, request.base).href.split('#')[0]) packet.redirected = true;
      capture.headers(status, responseHeaders(xhr.getResponseHeader(headerName), xhr.getResponseHeader('content-length')),
        requestUrlExact && Boolean(final) && isExactRequestUrl(final, url, location.href));
    };
    const readResponse = (): void => {
      try {
        readHeaders();
        if (xhr.readyState !== XMLHttpRequest.DONE || nativeStatus(xhr.status) === null) return;
        if (!bodylessResponse(request.method, packet.status)) {
          const type = packet.headers?.['content-type'] ?? '';
          if (session === bootstrap) packet.losses.push('net.response_body.bootstrap');
          else if (!settings.responseBodies) packet.losses.push('net.response_body.budget');
          else if (xhr.responseType === 'json') {
            packet.response = xhrJsonBody(xhr.response);
            if (!packet.response) packet.losses.push('net.response_body.unavailable');
          } else if (xhr.responseType === '' || xhr.responseType === 'text') {
            if (isTextBody(type)) packet.response = textBody(xhr.responseText, type);
            else if (xhr.responseText === '') packet.responseOutcome = 'empty';
            else packet.losses.push('net.response_body.unsupported');
          } else packet.losses.push(isTextBody(type) ? 'net.response_body.unavailable' : 'net.response_body.unsupported');
        }
        capture.finish('response');
      } catch {
        capture.finish('failed', 'net.observer.failure');
      }
    };
    const ended = (): void => capture.finish('aborted', 'net.request.aborted');
    const failed = (): void => capture.finish('failed', 'net.request.failed');
    const options = { capture: true, passive: true, signal: capture.signal };
    const observer = { observe: readResponse, abort: ended };
    activeXhr.set(xhr, observer);
    capture.signal.addEventListener('abort', () => {
      if (activeXhr.get(xhr) === observer) activeXhr.delete(xhr);
    }, { once: true });
    xhr.addEventListener('readystatechange', readResponse, options);
    xhr.addEventListener('abort', ended, options);
    xhr.addEventListener('error', failed, options);
    xhr.addEventListener('timeout', failed, options);
    xhr.addEventListener('loadend', failed, options);
    try {
      const sent: unknown = request.method === 'GET' || request.method === 'HEAD' ? null : args[0];
      if (session === bootstrap && sent != null) packet.losses.push('net.request_body.bootstrap');
      else if (typeof sent === 'string') packet.request = textBody(sent, /^[\s]*[\[{]/.test(sent) ? 'application/json' : 'text/plain');
      else if (sent instanceof URLSearchParams) packet.request = textBody(serializeParams.call(sent), 'application/x-www-form-urlencoded');
      else if (sent != null) packet.losses.push('net.request_body.unavailable');
    } catch { packet.losses.push('net.request_body.unavailable'); }
    try {
      return Reflect.apply(target, receiver, args) as unknown;
    } catch (error) {
      failed();
      throw error;
    }
  });

  function updateNetworkObservation(): void {
    const session = settings.session;
    const enabled = (session !== null || !configured) && !connectionsDenied;
    const unavailable = [observeFetch(enabled), observeOpen(enabled), observeSend(enabled), observeAbort(enabled)].filter((ready) => !ready).length;
    if (!enabled) opened = new WeakMap();
    if (session && connectionsDenied && reportedPolicy !== session) {
      reportedPolicy = session;
      publish(session, { loss: 'net.csp.connect_none' });
    }
    if (session && enabled && unavailable && reportedUnavailable !== session) {
      reportedUnavailable = session;
      publish(session, { loss: 'net.observer.unavailable', count: unavailable });
    }
  }

  window.addEventListener(NET_CONTROL, (event) => {
    const next = (event as CustomEvent<unknown>).detail as Partial<Settings> | null;
    if (!next || (next.session !== null && typeof next.session !== 'string') || typeof next.responseBodies !== 'boolean') return;
    if ((settings.session && next.session !== settings.session) || (!configured && !next.session)) {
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
    updateNetworkObservation();
  }, { capture: true, passive: true });

  window.addEventListener('securitypolicyviolation', (event) => {
    if (connectionsDenied || !event.isTrusted || event.disposition !== 'enforce'
      || event.effectiveDirective !== 'connect-src' || !deniesConnections(event.originalPolicy)) return;
    connectionsDenied = true;
    updateNetworkObservation();
  }, { capture: true, passive: true });
  updateNetworkObservation();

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
