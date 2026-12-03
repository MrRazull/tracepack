import { bodylessResponse, isExactRequestUrl, isTextBody, networkRecords, responseHeaders, textBody } from '../capture/net-data.js';
import type { WireNetwork } from '../capture/net-data.js';
import { safeText, safeUrl } from '../capture/privacy.js';
import type { CaptureSource, LocalRecord } from '../capture/protocol.js';
import { CAPTURE_LIMITS } from '../core/budget.js';
import { uuidv7 } from '../core/ids.js';
import type { NetworkCaptureState } from '../schema/events.js';

interface Entry {
  packet: WireNetwork;
  mime: string;
  frame: string | null;
  initialUrlExact: boolean;
  redirected: boolean;
}

let activeSource: DebuggerCapture | null = null;
chrome.debugger.onEvent.addListener((source, method, params) => activeSource?.onEvent(source, method, params));
chrome.debugger.onDetach.addListener((source) => activeSource?.onDetach(source));

function record(input: unknown): Record<string, unknown> {
  return input && typeof input === 'object' ? input as Record<string, unknown> : {};
}

function observeResponse(entry: Entry, response: Record<string, unknown>): void {
  const status = response.status;
  if (typeof status !== 'number' || !Number.isInteger(status) || status < 100 || status > 599) return;
  const headers = record(response.headers);
  let mime: unknown;
  let length: unknown;
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === 'content-type') mime = headers[key];
    if (key.toLowerCase() === 'content-length') length = headers[key];
  }
  const packet = entry.packet;
  packet.status = status;
  packet.headers = responseHeaders(mime, length);
  packet.headersAt = Math.max(packet.started, Date.now());
  packet.duration = packet.headersAt - packet.started;
  if (bodylessResponse(packet.method, status)) packet.responseOutcome = 'empty';
}

export class DebuggerCapture implements CaptureSource {
  readonly #target: chrome.debugger.Debuggee;
  readonly #requests = new Map<string, Entry>();
  #started = false;
  #dialog: { kind: string; message: string; ts: number } | null = null;

  constructor(tab: number, private readonly emit: (records: LocalRecord[], frame: string | null) => void,
    private readonly useBodies: () => boolean, private readonly detached: () => void) {
    this.#target = { tabId: tab };
  }

  async start(): Promise<void> {
    if (this.#started) return;
    await chrome.debugger.attach(this.#target, '1.3');
    this.#started = true;
    activeSource = this;
    try {
      await chrome.debugger.sendCommand(this.#target, 'Network.enable', {
        maxTotalBufferSize: 2_000_000, maxResourceBufferSize: CAPTURE_LIMITS.bodyBytes, maxPostDataSize: CAPTURE_LIMITS.bodyBytes,
      });
      await chrome.debugger.sendCommand(this.#target, 'Page.enable');
    } catch (error) {
      await this.stop().catch(() => undefined);
      throw error;
    }
  }

  async stop(): Promise<void> {
    if (!this.#started) return;
    this.#cleanup();
    await chrome.debugger.detach(this.#target);
  }

  #cleanup(): void {
    this.#started = false;
    if (activeSource === this) activeSource = null;
    for (const entry of this.#requests.values()) this.#finish(entry, ['net.inflight'], 'inflight');
    this.#requests.clear();
    this.#dialog = null;
  }

  #finish(entry: Entry, losses: string[], state: NetworkCaptureState = 'response'): void {
    if (state !== 'inflight') entry.packet.duration = Math.max(entry.packet.duration, Date.now() - entry.packet.started);
    entry.packet.captureState = state;
    entry.packet.responseOutcome ??= 'unavailable';
    entry.packet.losses.push(...losses);
    this.emit(networkRecords(entry.packet), entry.frame);
  }

  onDetach(source: chrome.debugger.Debuggee): void {
    if (source.tabId !== this.#target.tabId) return;
    this.#cleanup();
    this.detached();
  }

  onEvent(source: chrome.debugger.Debuggee, method: string, params?: object): void {
    if (source.tabId !== this.#target.tabId || !this.#started) return;
    const data = record(params);
    if (method === 'Page.javascriptDialogOpening') {
      if (typeof data.type === 'string' && typeof data.message === 'string') this.#dialog = {
        kind: data.type, message: safeText(data.message), ts: Date.now(),
      };
      return;
    }
    if (method === 'Page.javascriptDialogClosed' && this.#dialog) {
      const dialog = this.#dialog;
      this.#dialog = null;
      this.emit([{ id: uuidv7(), ts: Date.now(), type: 'dialog', data: {
        kind: dialog.kind, message: dialog.message, accepted: data.result === true, dur_ms: Date.now() - dialog.ts,
      } }], null);
      return;
    }
    const id = data.requestId;
    if (typeof id !== 'string') return;

    if (method === 'Network.requestWillBeSent') {
      const previous = this.#requests.get(id);
      const redirectResponse = data.redirectResponse;
      if (previous) {
        if (redirectResponse) {
          observeResponse(previous, record(redirectResponse));
          previous.packet.redirected = true;
          delete previous.packet.requestUrlExact;
          this.#finish(previous, ['net.response_body.unavailable']);
        } else this.#finish(previous, ['net.inflight'], 'inflight');
        this.#requests.delete(id);
      }
      const req = record(data.request);
      if (typeof req.url !== 'string' || typeof req.method !== 'string') return;
      if (this.#requests.size >= 128) {
        this.emit([{ id: uuidv7(), ts: Date.now(), type: 'dropped', data: { count: 1, kind: 'net.pending' } }], null);
        return;
      }
      const httpMethod = req.method.toUpperCase();
      const url = safeUrl(req.url);
      const followedRedirect = Boolean(redirectResponse);
      const initialUrlExact = Boolean(url) && isExactRequestUrl(req.url, url);
      const entry: Entry = {
        packet: { kind: 'debugger', method: /^[A-Z][A-Z0-9_-]{0,31}$/.test(httpMethod) ? httpMethod : 'UNKNOWN', url,
          status: null, started: Date.now(), duration: 0, request: null, response: null, losses: [],
          responseOutcome: 'unavailable' },
        mime: '', frame: typeof data.frameId === 'string' ? data.frameId : null,
        initialUrlExact, redirected: followedRedirect,
      };
      if (url && typeof req.postData === 'string') {
        const type = /^[\s]*[\[{]/.test(req.postData) ? 'application/json' : 'text/plain';
        entry.packet.request = textBody(req.postData, type);
      } else if (req.hasPostData) entry.packet.losses.push('net.request_body.unavailable');
      this.#requests.set(id, entry);
      return;
    }

    const entry = this.#requests.get(id);
    if (!entry) return;
    if (method === 'Network.responseReceived') {
      const response = record(data.response);
      observeResponse(entry, response);
      entry.packet.redirected = entry.redirected;
      if (typeof response.mimeType === 'string') entry.mime = response.mimeType.slice(0, 128);
      if (entry.packet.status !== null && typeof response.url === 'string' && entry.initialUrlExact && !entry.redirected
        && isExactRequestUrl(response.url, entry.packet.url)) entry.packet.requestUrlExact = true;
      else delete entry.packet.requestUrlExact;
    } else if (method === 'Network.loadingFailed') {
      this.#requests.delete(id);
      const aborted = data.canceled === true || data.errorText === 'net::ERR_ABORTED';
      this.#finish(entry, [aborted ? 'net.request.aborted' : 'net.request.failed'], aborted ? 'aborted' : 'failed');
    } else if (method === 'Network.loadingFinished') void this.#readResponse(id, entry);
  }

  async #readResponse(id: string, entry: Entry): Promise<void> {
    let loss: string[] = [];
    const status = entry.packet.status;
    if (bodylessResponse(entry.packet.method, status)) entry.packet.responseOutcome = 'empty';
    else if (status !== null && entry.packet.url && isTextBody(entry.mime)) {
      entry.packet.responseOutcome = 'unavailable';
      if (this.useBodies()) {
        try {
          const response = record(await chrome.debugger.sendCommand(this.#target, 'Network.getResponseBody', { requestId: id }));
          if (typeof response.body === 'string' && response.base64Encoded !== true) entry.packet.response = textBody(response.body, entry.mime);
          else loss = ['net.response_body.unavailable'];
        } catch {
          loss = ['net.response_body.unavailable'];
        }
      } else loss = ['net.response_body.budget'];
    } else {
      entry.packet.responseOutcome = 'unavailable';
      if (entry.packet.url && entry.mime) loss = ['net.response_body.unsupported'];
      else if (entry.packet.url) loss = ['net.response_body.unavailable'];
    }
    if (this.#requests.get(id) === entry) {
      this.#requests.delete(id);
      this.#finish(entry, loss);
    }
  }
}
