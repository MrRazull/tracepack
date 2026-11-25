import { isExactRequestUrl, isTextBody, networkRecords, textBody } from '../capture/net-data.js';
import type { WireNetwork } from '../capture/net-data.js';
import { safeText, safeUrl } from '../capture/privacy.js';
import type { CaptureSource, LocalRecord } from '../capture/protocol.js';
import { CAPTURE_LIMITS } from '../core/budget.js';
import { uuidv7 } from '../core/ids.js';

interface Entry {
  packet: WireNetwork;
  mime: string;
  time: number;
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
    for (const entry of this.#requests.values()) this.#finish(entry, ['net.inflight']);
    this.#requests.clear();
    this.#dialog = null;
  }

  #finish(entry: Entry, losses: string[]): void {
    entry.packet.duration = Math.max(0, performance.now() - entry.time);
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
        const redirect = record(redirectResponse);
        if (typeof redirect.status === 'number') previous.packet.status = redirect.status;
        previous.redirected = true;
        delete previous.packet.requestUrlExact;
        previous.packet.responseOutcome = 'unavailable';
        this.#finish(previous, ['net.response_body.unavailable']);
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
      const followedRedirect = redirectResponse !== undefined || previous !== undefined;
      const initialUrlExact = Boolean(url) && isExactRequestUrl(req.url, url);
      const entry: Entry = {
        packet: { kind: 'debugger', method: /^[A-Z][A-Z0-9_-]{0,31}$/.test(httpMethod) ? httpMethod : 'UNKNOWN', url,
          status: null, started: Date.now(), duration: 0, request: null, response: null, losses: [],
          responseOutcome: 'unavailable' },
        mime: '', time: performance.now(), frame: typeof data.frameId === 'string' ? data.frameId : null,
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
      if (typeof response.status === 'number' && response.status >= 100 && response.status <= 599) entry.packet.status = response.status;
      if (typeof response.mimeType === 'string') entry.mime = response.mimeType.slice(0, 128);
      if (entry.packet.status !== null && typeof response.url === 'string' && entry.initialUrlExact && !entry.redirected
        && isExactRequestUrl(response.url, entry.packet.url)) entry.packet.requestUrlExact = true;
      else delete entry.packet.requestUrlExact;
    } else if (method === 'Network.loadingFailed') {
      this.#requests.delete(id);
      entry.packet.responseOutcome = 'unavailable';
      this.#finish(entry, ['net.response_body.unavailable']);
    } else if (method === 'Network.loadingFinished') void this.#readResponse(id, entry);
  }

  async #readResponse(id: string, entry: Entry): Promise<void> {
    let loss: string[] = [];
    const status = entry.packet.status;
    const bodyless = status !== null && (entry.packet.method === 'HEAD' || [204, 205, 304].includes(status));
    if (bodyless) entry.packet.responseOutcome = 'empty';
    else if (entry.packet.url && isTextBody(entry.mime)) {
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
