import type { OptionalCapture, ValueContext } from '../core/index.js';
import type { DroppedSummary, EventOrigin, JsonObject } from '../schema/events.js';

export const CAPTURE_CHANNEL = 'tracepack.capture';
export const CONTROL_CHANNEL = 'tracepack.control';
export const NET_CONTROL = '__tracepack_capture_control_v1';
export const NET_RECORD = '__tracepack_capture_record_v1';

export interface LocalValue {
  id: string;
  path: string[];
  raw: string;
  origin: EventOrigin;
  context?: ValueContext;
  retainRaw?: boolean;
}

export interface LocalRecord {
  id: string;
  ts: number;
  type: string;
  data: JsonObject;
  values?: LocalValue[];
  url?: string;
}

export interface DomCaptureOptions {
  emit(record: LocalRecord): void;
  frameChain(): string[];
  secondaryAnchors(): boolean;
  onHandler(ms: number): void;
}

export interface CaptureConfig {
  session: string | null;
  recording: boolean;
  frameChain: string[];
  disabled: OptionalCapture[];
  debuggerTab: number | null;
  tab: number;
}

export interface BatchMessage {
  channel: typeof CAPTURE_CHANNEL;
  op: 'batch';
  session: string;
  token: string;
  url: string;
  records: LocalRecord[];
  stop?: DroppedSummary;
  disabled?: OptionalCapture[];
}

export type ControlMessage = {
  channel: typeof CONTROL_CHANNEL;
  op: string;
  [key: string]: unknown;
};

export interface CaptureSource {
  start(): void | Promise<void>;
  stop(): void | Promise<void>;
}
