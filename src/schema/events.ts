/**
 * Типы и runtime-проверки для конверта Tracepack v1.
 * Неизвестные JSON-поля намеренно остаются в объекте без преобразования.
 */

export type JsonPrimitive = string | number | boolean | null;

export type JsonValue =
  | JsonPrimitive
  | JsonValue[]
  | { [key: string]: JsonValue };

export type JsonObject = Record<string, JsonValue>;

export const knownEventTypes = [
  "session.start",
  "session.stop",
  "navigate",
  "click",
  "input",
  "select",
  "key",
  "submit",
  "clipboard.copy",
  "clipboard.cut",
  "clipboard.paste",
  "tab.open",
  "tab.activate",
  "tab.close",
  "tab.link",
  "upload",
  "download",
  "dialog",
  "net",
  "state",
  "notification",
  "annotate",
  "effect.confirm",
  "dropped",
] as const;

export type KnownEventType = (typeof knownEventTypes)[number];
export type EventType = KnownEventType | (string & {});

export interface DroppedSummary extends JsonObject {
  count: number;
  kind: string;
}

export interface EventOrigin extends JsonObject {
  kind: "typed" | "clipboard" | "api" | "url" | "select" | "autofill" | "unknown" | (string & {});
  from?: JsonObject;
}

export interface ValueRef extends JsonObject {
  raw_ref: string | null;
  hash: `hmac:${string}`;
  class: "plain" | "pii" | "secret";
  len: number;
  origin: EventOrigin;
}

export interface ElementAnchor extends JsonObject {
  kind: string;
  sig: string;
}

export interface LocatorCandidate extends JsonObject {
  kind: string;
  sel: string;
  matches: number;
}

export interface ElementFingerprint extends JsonObject {
  tag: string;
  role: string | null;
  name: string | null;
  text: string | null;
  attrs: Record<string, string>;
  path: string;
  anchors: ElementAnchor[];
  shadow: string[];
  frame_chain: string[];
  rect: [number, number, number, number];
  neighbors: { label: string | null; prev_text: string | null; [key: string]: JsonValue };
  candidates: LocatorCandidate[];
  fp: `sha1:${string}`;
}

export type StateAnchor = string;

export interface ChangedStateAnchor extends JsonObject {
  sig: string;
  before: JsonValue;
  after: JsonValue;
}

export interface StateData extends JsonObject {
  step: string;
  url_before: string;
  url_after: string;
  appeared: StateAnchor[];
  disappeared: StateAnchor[];
  changed: ChangedStateAnchor[];
  settled_ms: number;
  net_refs: string[];
  truncated: boolean;
}

export interface NotificationData extends JsonObject {
  step: string;
  kind: "alert" | "status" | "live";
  change: "appeared" | "changed";
  visible: boolean | null;
  text: string | null;
  text_truncated?: boolean;
}

export type NetworkKind = "fetch" | "xhr" | "debugger";
export type NetworkEffect = "read" | "mutating" | "unknown";
export function networkTransportEffect(method: unknown): NetworkEffect {
  if (typeof method !== "string" || method === "UNKNOWN" || !/^[A-Z][A-Z0-9_-]{0,31}$/.test(method)) return "unknown";
  return ["GET", "HEAD", "OPTIONS"].includes(method) ? "read" : "mutating";
}

const networkCaptureStates = ["response", "opaque", "aborted", "failed", "inflight"] as const;
export type NetworkCaptureState = (typeof networkCaptureStates)[number];
export function isNetworkCaptureState(value: unknown): value is NetworkCaptureState {
  return networkCaptureStates.some((state) => state === value);
}
export interface ResponseHeaders extends JsonObject {
  "content-type"?: string;
  "content-length"?: number;
}

export function isResponseHeaders(value: unknown): value is ResponseHeaders {
  return isJsonObject(value) && Object.keys(value).every((key) => key === "content-type" || key === "content-length")
    && (!own(value, "content-type") || (typeof value["content-type"] === "string" && value["content-type"].length <= 96
      && /^[a-z][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/.test(value["content-type"])))
    && (!own(value, "content-length") || isNonNegativeInteger(value["content-length"]));
}

const responseBodyStatuses = ["json_null", "empty", "captured", "truncated", "unavailable"] as const;
export type ResponseBodyStatus = (typeof responseBodyStatuses)[number];

export interface NetworkBodyRef extends JsonObject {
  req: string | null;
  res: string | null;
  cap_kb: number;
}

export interface NetworkInitiator extends JsonObject {
  event: string;
  window_ms: number;
}

export interface NetworkData extends JsonObject {
  kind: NetworkKind;
  method: string;
  url: string;
  status: number | null;
  dur_ms: number;
  req_shape: string[];
  res_shape: JsonObject;
  body_ref: NetworkBodyRef | null;
  initiator: NetworkInitiator | null;
  effect: NetworkEffect;
  response_body_status?: ResponseBodyStatus;
  request_url_exact?: boolean;
  transport_effect?: NetworkEffect;
  response_headers?: ResponseHeaders;
  headers_at?: number;
  redirected?: boolean;
  capture_state?: NetworkCaptureState;
}

export interface BeforeInputData extends JsonObject {
  inputType: string;
  data?: ValueRef | null;
  isComposing?: boolean;
}

export interface CompositionData extends JsonObject {
  phase: "start" | "update" | "end";
  data: ValueRef | null;
  isComposing: boolean;
}

export interface KeyEventData extends JsonObject {
  key: string;
  code: string;
  [key: string]: JsonValue;
}

export interface InputEventData extends JsonObject {
  value: ValueRef;
  inputType: string;
  value_truncated?: boolean;
  beforeinput?: BeforeInputData;
  composition?: CompositionData;
  element?: ElementFingerprint;
}

export interface NavigationData extends JsonObject {
  url?: string;
  from?: string;
  cause?: string;
}

export interface TabLinkData extends JsonObject {
  source_tab: number;
  target_tab: number;
  link_id: string;
  relation: string;
  source_event?: string;
}

export interface EventDataByType {
  click: JsonObject & { element: ElementFingerprint };
  input: InputEventData;
  key: KeyEventData;
  navigate: NavigationData;
  state: StateData;
  notification: NotificationData;
  net: NetworkData;
  "tab.link": TabLinkData;
  "clipboard.copy": JsonObject & { value: ValueRef };
  "clipboard.cut": JsonObject & { value: ValueRef };
  "clipboard.paste": JsonObject & { value: ValueRef };
  select: JsonObject & { value: ValueRef };
  dropped: JsonObject & { count: number; kind: string };
}

interface EventEnvelope extends JsonObject {
  v: number;
  id: string;
  ts: number;
  session: string;
  process: string;
  take: number;
  tab: number;
  window: number;
  frame: string;
  nav: string;
  surface: string;
  type: EventType;
  data: Record<string, JsonValue>;
  dropped: DroppedSummary | null;
  [key: string]: JsonValue;
}

/** Событие до назначения append-only номера seq основным процессом. */
export type EventDraft = EventEnvelope & {
  seq?: never;
};

/** Сохранённое событие с назначенным append-only номером seq. */
export type TraceEvent = EventEnvelope & {
  seq: number;
};

type UnknownRecord = Record<string, unknown>;

const own = (value: object, key: string): boolean =>
  Object.prototype.hasOwnProperty.call(value, key);

function isPlainRecord(value: unknown): value is UnknownRecord {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }

  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return false;

  const descriptors = Object.getOwnPropertyDescriptors(value);
  for (const key of Reflect.ownKeys(descriptors)) {
    if (typeof key !== "string") return false;
    const descriptor = descriptors[key];
    if (descriptor === undefined || !descriptor.enumerable || !("value" in descriptor)) {
      return false;
    }
  }
  return true;
}

function isJsonValueInternal(value: unknown, ancestors: Set<object>): value is JsonValue {
  if (value === null || typeof value === "string" || typeof value === "boolean") return true;
  if (typeof value === "number") return Number.isFinite(value);

  if (Array.isArray(value)) {
    if (ancestors.has(value)) return false;
    const keys = Reflect.ownKeys(value);
    if (keys.some((key) => typeof key !== "string" || (key !== "length" && !/^\d+$/.test(key)))) {
      return false;
    }
    if (Object.keys(value).length !== value.length) return false;

    ancestors.add(value);
    for (let index = 0; index < value.length; index += 1) {
      const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
      if (descriptor === undefined || !descriptor.enumerable || !("value" in descriptor)) {
        ancestors.delete(value);
        return false;
      }
      if (!isJsonValueInternal(descriptor.value, ancestors)) {
        ancestors.delete(value);
        return false;
      }
    }
    ancestors.delete(value);
    return true;
  }

  if (!isPlainRecord(value) || ancestors.has(value)) return false;
  ancestors.add(value);
  for (const key of Object.keys(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (descriptor === undefined || !isJsonValueInternal(descriptor.value, ancestors)) {
      ancestors.delete(value);
      return false;
    }
  }
  ancestors.delete(value);
  return true;
}

/** Проверяет, состоит ли значение только из JSON-совместимых данных. */
export function isJsonValue(value: unknown): value is JsonValue {
  return isJsonValueInternal(value, new Set<object>());
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function isStringOrNull(value: unknown): value is string | null {
  return value === null || typeof value === "string";
}

function isFiniteNonNegative(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function isNonNegativeInteger(value: unknown): value is number {
  return Number.isSafeInteger(value) && typeof value === "number" && value >= 0;
}

function isPositiveInteger(value: unknown): value is number {
  return Number.isSafeInteger(value) && typeof value === "number" && value > 0;
}

export function isUuidV7(value: unknown): value is string {
  return typeof value === "string" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}

function isSha1Fingerprint(value: unknown): value is string {
  return typeof value === "string" && /^sha1:[0-9a-f]{40}$/i.test(value);
}

function isHmac(value: unknown): value is string {
  return typeof value === "string" && /^hmac:[0-9a-f]{64}$/i.test(value);
}

function isJsonObject(value: unknown): value is UnknownRecord {
  return isPlainRecord(value) && isJsonValue(value);
}

function isDroppedSummary(value: unknown): value is DroppedSummary {
  return isJsonObject(value) &&
    own(value, "count") && isNonNegativeInteger(value.count) &&
    own(value, "kind") && isNonEmptyString(value.kind);
}

function isOriginFrom(value: unknown, kind: string): boolean {
  if (!isJsonObject(value)) return false;
  if (kind === "clipboard") {
    return own(value, "tab") && isNonNegativeInteger(value.tab) &&
      own(value, "event") && isUuidV7(value.event) &&
      own(value, "el_fp") && isSha1Fingerprint(value.el_fp);
  }
  if (kind === "api") {
    return own(value, "event") && isUuidV7(value.event) &&
      own(value, "path") && isNonEmptyString(value.path);
  }
  return true;
}

export function isValueRef(value: unknown): value is ValueRef {
  if (!isJsonObject(value) || !isJsonObject(value.origin)) return false;
  if (!own(value, "raw_ref") || !(value.raw_ref === null ||
    (typeof value.raw_ref === "string" && /^vault:.+/.test(value.raw_ref)))) return false;
  if (!own(value, "hash") || !isHmac(value.hash)) return false;
  if (!own(value, "class") || typeof value.class !== "string" || !["plain", "pii", "secret"].includes(value.class)) return false;
  if (!own(value, "len") || !isNonNegativeInteger(value.len)) return false;
  if (!own(value.origin, "kind") || !isNonEmptyString(value.origin.kind)) return false;

  const kind = value.origin.kind;
  if (own(value.origin, "from") && !isOriginFrom(value.origin.from, kind)) return false;
  if (kind === "api" && !own(value.origin, "from")) return false;
  return true;
}

function isElementAnchor(value: unknown): value is ElementAnchor {
  return isJsonObject(value) &&
    own(value, "kind") && isNonEmptyString(value.kind) &&
    own(value, "sig") && isNonEmptyString(value.sig);
}

function isCandidate(value: unknown): boolean {
  return isJsonObject(value) &&
    own(value, "kind") && isNonEmptyString(value.kind) &&
    own(value, "sel") && isNonEmptyString(value.sel) &&
    own(value, "matches") && isNonNegativeInteger(value.matches);
}

function isRect(value: unknown): boolean {
  return Array.isArray(value) && value.length === 4 &&
    value.every((part) => typeof part === "number" && Number.isFinite(part)) &&
    value[2] !== undefined && value[2] >= 0 &&
    value[3] !== undefined && value[3] >= 0;
}

function isStringRecord(value: unknown): boolean {
  return isPlainRecord(value) && Object.values(value).every((entry) => typeof entry === "string");
}

export function isElementFingerprint(value: unknown): value is ElementFingerprint {
  if (!isJsonObject(value)) return false;
  if (!own(value, "tag") || !isNonEmptyString(value.tag)) return false;
  if (!own(value, "role") || !isStringOrNull(value.role)) return false;
  if (!own(value, "name") || !isStringOrNull(value.name)) return false;
  if (!own(value, "text") || !isStringOrNull(value.text)) return false;
  if (!own(value, "attrs") || !isStringRecord(value.attrs)) return false;
  if (!own(value, "path") || !isNonEmptyString(value.path)) return false;
  if (!own(value, "anchors") || !Array.isArray(value.anchors) || !value.anchors.every(isElementAnchor)) return false;
  if (!own(value, "shadow") || !Array.isArray(value.shadow) || !value.shadow.every(isNonEmptyString)) return false;
  if (!own(value, "frame_chain") || !Array.isArray(value.frame_chain) || !value.frame_chain.every(isNonEmptyString)) return false;
  if (!own(value, "rect") || !isRect(value.rect)) return false;
  if (!own(value, "neighbors") || !isJsonObject(value.neighbors)) return false;
  if (!own(value.neighbors, "label") || !isStringOrNull(value.neighbors.label)) return false;
  if (!own(value.neighbors, "prev_text") || !isStringOrNull(value.neighbors.prev_text)) return false;
  if (!own(value, "candidates") || !Array.isArray(value.candidates) || !value.candidates.every(isCandidate)) return false;
  return own(value, "fp") && isSha1Fingerprint(value.fp);
}

function isChangedAnchor(value: unknown): boolean {
  return isJsonObject(value) &&
    own(value, "sig") && isNonEmptyString(value.sig) &&
    own(value, "before") && isJsonValue(value.before) &&
    own(value, "after") && isJsonValue(value.after);
}

export function isStateData(value: unknown): value is StateData {
  if (!isJsonObject(value)) return false;
  if (!own(value, "step") || !isUuidV7(value.step)) return false;
  if (!own(value, "url_before") || typeof value.url_before !== "string") return false;
  if (!own(value, "url_after") || typeof value.url_after !== "string") return false;
  if (!own(value, "appeared") || !Array.isArray(value.appeared) || !value.appeared.every(isNonEmptyString)) return false;
  if (!own(value, "disappeared") || !Array.isArray(value.disappeared) || !value.disappeared.every(isNonEmptyString)) return false;
  if (!own(value, "changed") || !Array.isArray(value.changed) || !value.changed.every(isChangedAnchor)) return false;
  if (!own(value, "settled_ms") || !isFiniteNonNegative(value.settled_ms)) return false;
  if (!own(value, "net_refs") || !Array.isArray(value.net_refs) || !value.net_refs.every(isUuidV7)) return false;
  if (!own(value, "truncated") || typeof value.truncated !== "boolean") return false;

  const totalAnchors = value.appeared.length + value.disappeared.length + value.changed.length;
  if (totalAnchors > 15) return false;
  const serialized = JSON.stringify(value);
  if (serialized === undefined || new TextEncoder().encode(serialized).byteLength > 2048) return false;
  return true;
}

export function isNotificationData(value: unknown): value is NotificationData {
  return isJsonObject(value) && isUuidV7(value.step) &&
    (value.kind === "alert" || value.kind === "status" || value.kind === "live") &&
    (value.change === "appeared" || value.change === "changed") &&
    (value.visible === null || typeof value.visible === "boolean") &&
    (!own(value, "text_truncated") || typeof value.text_truncated === "boolean") &&
    (value.text === null || (isNonEmptyString(value.text) && value.text.length <= 320 && [...value.text].length <= 160));
}

export function isResponseBodyStatus(value: unknown): value is ResponseBodyStatus {
  return responseBodyStatuses.some((status) => status === value);
}

function isBodyRef(value: unknown): boolean {
  return isJsonObject(value) &&
    own(value, "req") && (value.req === null || (typeof value.req === "string" && /^(?:vault|blob):.+/.test(value.req))) &&
    own(value, "res") && (value.res === null || (typeof value.res === "string" && /^(?:vault|blob):.+/.test(value.res))) &&
    own(value, "cap_kb") && isFiniteNonNegative(value.cap_kb);
}

function isInitiator(value: unknown): boolean {
  return isJsonObject(value) &&
    own(value, "event") && isUuidV7(value.event) &&
    own(value, "window_ms") && isFiniteNonNegative(value.window_ms);
}

export function isNetworkData(value: unknown): value is NetworkData {
  return isJsonObject(value) &&
    own(value, "kind") && typeof value.kind === "string" && ["fetch", "xhr", "debugger"].includes(value.kind) &&
    own(value, "method") && isNonEmptyString(value.method) &&
    own(value, "url") && typeof value.url === "string" &&
    own(value, "status") && (value.status === null || (Number.isSafeInteger(value.status) && typeof value.status === "number" && value.status >= 100 && value.status <= 599)) &&
    own(value, "dur_ms") && isFiniteNonNegative(value.dur_ms) &&
    own(value, "req_shape") && Array.isArray(value.req_shape) && value.req_shape.every(isNonEmptyString) &&
    own(value, "res_shape") && isJsonObject(value.res_shape) &&
    own(value, "body_ref") && (value.body_ref === null || isBodyRef(value.body_ref)) &&
    own(value, "initiator") && (value.initiator === null || isInitiator(value.initiator)) &&
    (!own(value, "response_body_status") || isResponseBodyStatus(value.response_body_status)) &&
    (!own(value, "request_url_exact") || typeof value.request_url_exact === "boolean") &&
    (!own(value, "transport_effect") || ["read", "mutating", "unknown"].some((effect) => effect === value.transport_effect)) &&
    (!own(value, "response_headers") || isResponseHeaders(value.response_headers)) &&
    (!own(value, "headers_at") || isNonNegativeInteger(value.headers_at)) &&
    (!own(value, "redirected") || typeof value.redirected === "boolean") &&
    (!own(value, "capture_state") || isNetworkCaptureState(value.capture_state)) &&
    own(value, "effect") && typeof value.effect === "string" && ["read", "mutating", "unknown"].includes(value.effect);
}

function isBeforeInput(value: unknown): boolean {
  if (!isJsonObject(value) || !own(value, "inputType") || !isNonEmptyString(value.inputType)) return false;
  if (own(value, "data") && !(value.data === null || isValueRef(value.data))) return false;
  if (own(value, "isComposing") && typeof value.isComposing !== "boolean") return false;
  return true;
}

function isComposition(value: unknown): boolean {
  if (!isJsonObject(value)) return false;
  if (!own(value, "phase") || typeof value.phase !== "string" || !["start", "update", "end"].includes(value.phase)) return false;
  if (!own(value, "data") || !(value.data === null || isValueRef(value.data))) return false;
  if (!own(value, "isComposing") || typeof value.isComposing !== "boolean") return false;
  return true;
}

function isKnownData(type: string, data: UnknownRecord, dropped: unknown): boolean {
  if (["click", "submit", "input", "select"].includes(type) &&
    (!own(data, "element") || !isElementFingerprint(data.element))) return false;
  if (["clipboard.copy", "clipboard.cut", "clipboard.paste", "key"].includes(type) &&
    own(data, "element") && !isElementFingerprint(data.element)) return false;
  if (type === "state" && !isStateData(data)) return false;
  if (type === "notification" && !isNotificationData(data)) return false;
  if (type === "net" && !isNetworkData(data)) return false;
  if (type === "key" && (!own(data, "key") || !isNonEmptyString(data.key) || !own(data, "code") || typeof data.code !== "string")) return false;
  if (type === "input") {
    if (!own(data, "value") || !isValueRef(data.value)) return false;
    if (!own(data, "inputType") || !isNonEmptyString(data.inputType)) return false;
    if (own(data, "value_truncated") && typeof data.value_truncated !== "boolean") return false;
    if (own(data, "beforeinput") && !isBeforeInput(data.beforeinput)) return false;
    if (own(data, "composition") && !isComposition(data.composition)) return false;
  }
  if (type === "select" && (!own(data, "value") || !isValueRef(data.value))) return false;
  if (["clipboard.copy", "clipboard.cut", "clipboard.paste"].includes(type) &&
    (!own(data, "value") || !isValueRef(data.value))) return false;
  if (type === "effect.confirm" && own(data, "value") && !isValueRef(data.value)) return false;

  if (type === "tab.link") {
    if (!own(data, "source_tab") || !isPositiveInteger(data.source_tab)) return false;
    if (!own(data, "target_tab") || !isPositiveInteger(data.target_tab)) return false;
    if (!own(data, "link_id") || !isNonEmptyString(data.link_id)) return false;
    if (!own(data, "relation") || !isNonEmptyString(data.relation)) return false;
    if (own(data, "source_event") && !isUuidV7(data.source_event)) return false;
  }

  if (type === "dropped") {
    if (!isDroppedSummary(dropped) || !own(data, "count") || !isNonNegativeInteger(data.count) ||
      !own(data, "kind") || !isNonEmptyString(data.kind)) return false;
    if (data.count !== dropped.count || data.kind !== dropped.kind) return false;
  } else if (dropped !== null) {
    return false;
  }

  return true;
}

function isEvent(input: unknown, withSeq: boolean): boolean {
  if (!isJsonObject(input)) return false;
  if (withSeq) {
    if (!own(input, "seq") || !isNonNegativeInteger(input.seq)) return false;
  } else if (own(input, "seq")) {
    return false;
  }

  const requiredStringFields = ["session", "process", "frame", "nav", "surface", "type"] as const;
  for (const key of requiredStringFields) {
    if (!own(input, key) || !isNonEmptyString(input[key])) return false;
  }

  if (!own(input, "v") || !isPositiveInteger(input.v)) return false;
  if (!own(input, "id") || !isUuidV7(input.id)) return false;
  if (!own(input, "ts") || !isNonNegativeInteger(input.ts)) return false;
  if (!own(input, "take") || !isPositiveInteger(input.take)) return false;
  if (!own(input, "tab") || !isPositiveInteger(input.tab)) return false;
  if (!own(input, "window") || !isPositiveInteger(input.window)) return false;
  if (!own(input, "data")) return false;
  const data = input.data;
  if (!isJsonObject(data)) return false;
  if (!own(input, "dropped")) return false;
  const dropped = input.dropped;
  if (!(dropped === null || isDroppedSummary(dropped))) return false;

  const type = input.type;
  if (!isNonEmptyString(type)) return false;
  if (input.v >= 1 && !isKnownData(type, data, dropped)) return false;
  return true;
}

/** Проверяет черновик конверта до того, как core назначит seq. */
export function isEventDraft(input: unknown): input is EventDraft {
  return isEvent(input, false);
}

/** Проверяет сохранённый конверт с назначенным append-only seq. */
export function isTraceEvent(input: unknown): input is TraceEvent {
  return isEvent(input, true);
}
