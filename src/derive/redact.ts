import { allowsCapture, isCredentialKey, safeUrl } from '../capture/privacy.js';
import { classifyValue } from '../core/privacy.js';
import { isValueRef } from '../schema/events.js';
import type { JsonValue, TraceEvent } from '../schema/events.js';

const redacted = '[redacted]';
const privateMaterial = /^(?:raw|plaintext|password|preview|sample|example)$/i;
const personLabel = /^(?:email|phone|passport|ssn|address|full[-_]?name|first[-_]?name|last[-_]?name)$/i;

export function redact(value: JsonValue, field = ''): JsonValue {
  if (typeof value === 'string') {
    if (/^https?:\/\//i.test(value)) return allowsCapture(value) ? safeUrl(value) : redacted;
    if (/^data:/i.test(value) || personLabel.test(field) || classifyValue(value).class !== 'plain') return redacted;
    return value;
  }
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((item) => redact(item, field));
  const privateValue = isValueRef(value) && value.class !== 'plain';
  const structuralSig = typeof value.sig === 'string' && ('kind' in value || ('before' in value && 'after' in value));
  return Object.fromEntries(Object.entries(value).map(([key, item]) => {
    const credential = isCredentialKey(key) && key !== 'session' && (key !== 'sig' || !structuralSig);
    const mask = credential || /^(?:raw|plaintext)$/i.test(key) || (privateValue && privateMaterial.test(key));
    return [key, mask ? redacted : redact(item, key)];
  }));
}

export function redactEvent(event: TraceEvent): TraceEvent {
  const clean = redact(event) as TraceEvent;
  // Идентификаторы конверта не являются полями данных сайта.
  for (const key of ['id', 'session', 'process', 'frame', 'nav', 'surface', 'type'] as const) clean[key] = event[key];
  if (clean.type === 'key' && clean.data.privacy && typeof clean.data.privacy === 'object'
    && !Array.isArray(clean.data.privacy) && clean.data.privacy.password === true) {
    clean.data.key = redacted;
    clean.data.code = '';
  }
  if (clean.type === 'key' && typeof clean.data.key === 'string' && Array.from(clean.data.key).length === 1
    && !clean.data.ctrl && !clean.data.meta && !clean.data.alt && !clean.data.ctrlKey && !clean.data.metaKey && !clean.data.altKey) {
    clean.data.key = '[character]';
    clean.data.code = '';
    clean.data.printable = true;
  }
  return clean;
}
