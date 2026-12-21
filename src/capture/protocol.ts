import type { OptionalCapture, ValueContext } from '../core/index.js';
import type { Recording } from '../extension/recording.js';
import type { ExportSnapshot } from '../export/revisions.js';
import type { DroppedSummary, EventOrigin, JsonObject, TraceEvent } from '../schema/events.js';

export type { HistoryCursor, HistoryOptions, HistoryPage } from '../core/log.js';

export interface LiveStatus {
  state: Recording | null;
  effects: TraceEvent[];
  encryption: boolean;
  runtime: { version: string; rules: number };
  historyVersion: string;
  eligibleTabs: number | null;
}

export interface HistorySnapshot extends ExportSnapshot {
  rawAvailable?: boolean;
  issues?: string[];
}

export interface FieldTextChoice {
  number: number;
  field: string;
  len: number;
  origin: string;
  host?: string;
  status: 'available' | 'unavailable' | 'protected' | 'truncated' | 'empty';
  ref?: string;
}

export interface FieldTextChoices {
  fields: FieldTextChoice[];
  total: number;
}

export const CAPTURE_CHANNEL = 'tracepack.capture';
export const CONTROL_CHANNEL = 'tracepack.control';
export const NET_CONTROL = '__tracepack_capture_control_v1';
export const NET_RECORD = '__tracepack_capture_record_v1';
export const BUDGET_SIGNAL_PREFIX = 'tracepack.capture.stop.';
export const CAPTURE_BOOTSTRAP_KEY = 'tracepack.capture.bootstrap';
export const MAX_BATCH_RECORDS = 256;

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
  period?: string | null;
  periodStartedAt?: number | null;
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
  period?: string;
  token: string;
  url: string;
  records: LocalRecord[];
  stop?: DroppedSummary;
  disabled?: OptionalCapture[];
}

export interface SourceDeparture {
  channel: typeof CAPTURE_CHANNEL;
  op: 'depart';
  session: string;
  token: string;
  pending: number;
  ids: string[];
}

export interface BudgetSignal {
  session: string;
  period?: string;
  cutoff: number;
  detail: DroppedSummary;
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
