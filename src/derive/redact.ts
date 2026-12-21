import { allowsCapture, isCredentialKey, publicMetadataKey, redactMetadataText, safeUrl } from '../capture/privacy.js';
import { REDACTED } from '../core/privacy.js';
import { isElementFingerprint, isStateData, isValueRef } from '../schema/events.js';
import type { ElementFingerprint, JsonObject, JsonValue, TraceEvent } from '../schema/events.js';

const redacted = REDACTED;
const privateMaterial = /^(?:raw|plaintext|password|preview|sample|example)$/i;
const personLabel = /^(?:email|phone|passport|ssn|address|full[-_]?name|first[-_]?name|last[-_]?name)$/i;
type RedactContext = 'normal' | 'element-name' | 'element-attrs' | 'element-anchors' | 'element-anchor'
  | 'state-changed' | 'state-anchor' | 'structural-sig';
type DomProjection = { kind: 'historical' } | { kind: 'current'; editableTarget?: JsonValue };
const currentProjection = { kind: 'current' } as const;
const editableTags = new Set(['input', 'textarea', 'select', 'option']);
const editableRoles = new Set(['textbox', 'searchbox', 'combobox', 'spinbutton']);
const editingEvents = new Set(['input', 'select', 'composition']);

function isRecord(value: JsonValue): value is Record<string, JsonValue> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isCompactLocator(value: JsonValue): boolean {
  if (!isRecord(value)) return false;
  return typeof value.tag === 'string' && typeof value.path === 'string'
    && typeof value.fp === 'string' && /^sha1:[0-9a-f]{40}$/i.test(value.fp)
    && Array.isArray(value.anchors) && Array.isArray(value.frame_chain);
}

function isElementAnchor(value: JsonValue): boolean {
  return isRecord(value) && typeof value.kind === 'string' && typeof value.sig === 'string';
}

function isStateChangedAnchor(value: JsonValue): boolean {
  return isRecord(value) && typeof value.sig === 'string' && Object.hasOwn(value, 'before') && Object.hasOwn(value, 'after');
}

function redactLegacyFingerprint(element: ElementFingerprint, clean: JsonObject, editableTarget?: JsonValue): void {
  if (element.editable_text_excluded === true) return;
  // В старом отпечатке нет типа предыдущего элемента и источника его текста.
  const neighbors = clean.neighbors as ElementFingerprint['neighbors'];
  neighbors.prev_text = null;
  const editable = element === editableTarget || editableTags.has(element.tag.toLowerCase())
    || editableRoles.has(element.role?.toLowerCase() ?? '')
    || ['', 'true', 'plaintext-only'].includes(element.attrs.contenteditable?.toLowerCase() ?? 'false');
  if (!editable || element.text === null) return;
  clean.text = null;
  if (element.name === element.text) clean.name = null;
  if (element.neighbors.label === element.text) neighbors.label = null;
}

function redactValue(value: JsonValue, field: string, context: RedactContext, projection: DomProjection): JsonValue {
  if (typeof value === 'string') {
    if (/^https?:\/\/\S+$/i.test(value)) return allowsCapture(value) ? safeUrl(value) : redacted;
    if (/^data:/i.test(value)) return redacted;
    const structuralText = context === 'element-name' || context === 'element-attrs' || context === 'structural-sig';
    if (!structuralText && personLabel.test(field)) return redacted;
    return redactMetadataText(value, structuralText && field !== 'id' && field !== 'data-testid' ? undefined : { name: field });
  }
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    if (context === 'element-anchors') return value.map((item) => redactValue(item, field, 'element-anchor', projection));
    if (context === 'state-changed') return value.map((item) => redactValue(item, field, 'state-anchor', projection));
    return value.map((item) => redactValue(item, field, context, projection));
  }
  const element = isElementFingerprint(value) ? value : null;
  const domLocator = element !== null || isCompactLocator(value);
  const state = isStateData(value);
  const privateValue = isValueRef(value) && value.class !== 'plain';
  const structuralSig = (context === 'element-anchor' && isElementAnchor(value))
    || (context === 'state-anchor' && isStateChangedAnchor(value));
  const clean = Object.fromEntries(Object.entries(value).filter(([key]) => publicMetadataKey(key)).map(([key, item]) => {
    const credential = isCredentialKey(key) && !(key === 'sig' && structuralSig);
    const mask = credential || /^(?:raw|plaintext)$/i.test(key) || (privateValue && privateMaterial.test(key));
    const childContext: RedactContext = key === 'sig' && structuralSig ? 'structural-sig'
      : domLocator && key === 'name' ? 'element-name'
      : domLocator && key === 'attrs' ? 'element-attrs'
      : domLocator && key === 'anchors' ? 'element-anchors'
      : state && key === 'changed' ? 'state-changed'
      : context === 'element-attrs' ? 'element-attrs'
      : 'normal';
    return [key, mask ? redacted : redactValue(item, key, childContext, projection)];
  }));
  if (element && projection.kind === 'current') redactLegacyFingerprint(element, clean, projection.editableTarget);
  return clean;
}

export function redact(value: JsonValue, field = ''): JsonValue {
  return redactValue(value, field, 'normal', currentProjection);
}

function projectEvent(event: TraceEvent, projection: DomProjection): TraceEvent {
  const clean = redactValue(event, '', 'normal', projection) as TraceEvent;
  // Идентификаторы конверта не являются полями данных сайта.
  for (const key of ['id', 'session', 'process', 'frame', 'nav', 'surface', 'type'] as const) clean[key] = event[key];
  const originalPrivacy = event.data.privacy;
  if (event.type === 'key' && originalPrivacy && typeof originalPrivacy === 'object'
    && !Array.isArray(originalPrivacy) && originalPrivacy.password === true) {
    clean.data.key = redacted;
    clean.data.code = '';
  }
  if (clean.type === 'key' && (projection.kind === 'historical' || clean.data.target_editable !== false)
    && typeof clean.data.key === 'string' && Array.from(clean.data.key).length === 1
    && !clean.data.ctrl && !clean.data.meta && !clean.data.alt && !clean.data.ctrlKey && !clean.data.metaKey && !clean.data.altKey) {
    clean.data.key = '[character]';
    clean.data.code = '';
    clean.data.printable = true;
  }
  return clean;
}

export function redactEvent(event: TraceEvent): TraceEvent {
  const element = event.data.element;
  return projectEvent(event, element !== undefined && (editingEvents.has(event.type) || event.data.target_editable === true)
    ? { kind: 'current', editableTarget: element } : currentProjection);
}

export function redactHistoricalEvent(event: TraceEvent): TraceEvent {
  return projectEvent(event, { kind: 'historical' });
}
