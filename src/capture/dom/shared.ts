import { uuidv7 } from '../../core/ids.js';
import { isPasswordField, isPersonalFieldLabel, REDACTED, type ValueContext } from '../../core/privacy.js';
import { safeText } from '../privacy.js';
import type { EventOrigin } from '../../schema/events.js';
import type { DomCaptureOptions, LocalRecord, LocalValue } from '../protocol.js';

export const MAX_VALUE_BYTES = 16 * 1024;
export const REDACTED_TEXT = REDACTED;
const encoder = new TextEncoder();

export interface DropBag {
  add(kind: string, count?: number): void;
  flush(): void;
}

export function createDropBag(emit: DomCaptureOptions['emit']): DropBag {
  let pending: Map<string, number> | undefined;
  return {
    add(kind, count = 1) {
      if (count <= 0) return;
      pending ??= new Map();
      pending.set(kind, (pending.get(kind) ?? 0) + count);
    },
    flush() {
      if (!pending) return;
      for (const [kind, count] of pending) {
        emit({ id: uuidv7(), ts: Date.now(), type: 'dropped', data: { count, kind } });
      }
      pending.clear();
    },
  };
}

export function emitRecord(
  options: DomCaptureOptions,
  type: string,
  data: LocalRecord['data'],
  values?: LocalValue[],
): string {
  const id = uuidv7();
  options.emit({
    id,
    ts: Date.now(),
    type,
    data,
    ...(values && values.length > 0 ? { values } : {}),
  });
  return id;
}

export function safeMetadataText(value: string | null | undefined, max: number, dropped?: DropBag, context?: ValueContext): string | null {
  if (value === null || value === undefined || value.length === 0) return null;
  const cleaned = safeText(value, max, context);
  if (cleaned.includes(REDACTED_TEXT)) dropped?.add('privacy.metadata');
  if (cleaned === REDACTED_TEXT) {
    return null;
  }
  if (value.length > max && value.replace(/\s+/gu, ' ').trim().length > max) dropped?.add('metadata.truncated');
  return cleaned || null;
}

export function utf8ByteLength(value: string): number {
  return encoder.encode(value).byteLength;
}

export interface TruncatedText {
  readonly value: string;
  readonly truncated: boolean;
}

export function capUtf8(value: string, maxBytes = MAX_VALUE_BYTES): TruncatedText {
  if (value.length * 3 <= maxBytes) return { value, truncated: false };
  let bytes = 0;
  let end = 0;
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0;
    const nextBytes = code <= 0x7f ? 1 : code <= 0x7ff ? 2 : code <= 0xffff ? 3 : 4;
    if (bytes + nextBytes > maxBytes) return { value: value.slice(0, end), truncated: true };
    bytes += nextBytes;
    end += char.length;
  }
  return { value, truncated: false };
}

export interface ValueInput {
  readonly raw: string;
  readonly path: string[];
  readonly origin: EventOrigin;
  readonly context?: LocalValue['context'];
  readonly retainRaw?: boolean;
}

export function makeLocalValue(input: ValueInput, dropped: DropBag): LocalValue {
  const capped = capUtf8(input.raw);
  if (capped.truncated) dropped.add('value.truncated');
  return {
    id: uuidv7(),
    path: input.path,
    raw: capped.value,
    origin: input.origin,
    ...(input.context ? { context: input.context } : {}),
    ...(input.retainRaw === undefined ? {} : { retainRaw: input.retainRaw }),
  };
}

export function isEditableElement(element: Element): boolean {
  const tag = element.tagName.toLowerCase();
  if (tag === 'textarea') return true;
  if (tag !== 'input') return isContentEditableElement(element);
  const input = element as HTMLInputElement;
  return !['button', 'checkbox', 'color', 'file', 'hidden', 'image', 'radio', 'range', 'reset', 'submit'].includes(input.type.toLowerCase());
}

export function isContentEditableElement(element: Element): boolean {
  const html = element as HTMLElement;
  const editable = html.isContentEditable;
  const attribute = element.getAttribute('contenteditable')?.toLowerCase();
  return editable === true || attribute === 'true' || attribute === 'plaintext-only';
}

function hasPrivateText(element: Element): boolean {
  return ['input', 'textarea', 'select', 'option', 'script', 'style', 'noscript'].includes(element.tagName.toLowerCase())
    || isContentEditableElement(element);
}

export function publicElementText(element: Element, dropped?: DropBag): string | null {
  if (hasPrivateText(element)) return null;
  const parts: string[] = [];
  let nodes = 0;
  let chars = 0;
  const visit = (node: Node, depth: number): void => {
    if (nodes >= 32 || chars >= 240 || depth > 3) return;
    nodes += 1;
    if (node.nodeType === Node.TEXT_NODE) {
      const part = (node.nodeValue ?? '').slice(0, 240 - chars);
      if (part) parts.push(part);
      chars += part.length;
      return;
    }
    if (!(node instanceof Element) || hasPrivateText(node)) return;
    for (let index = 0; index < Math.min(node.childNodes.length, 12); index += 1) visit(node.childNodes[index]!, depth + 1);
  };
  for (let index = 0; index < Math.min(element.childNodes.length, 12); index += 1) visit(element.childNodes[index]!, 0);
  return safeMetadataText(parts.join(' '), 120, dropped);
}

export function nativeFieldLabels(element: Element, dropped?: DropBag): string[] {
  const { labels } = element as Element & { labels?: NodeListOf<HTMLLabelElement> | null };
  const parts: string[] = [];
  for (let index = 0; labels && index < Math.min(labels.length, 3); index += 1) {
    const text = publicElementText(labels[index]!, dropped);
    if (text) parts.push(text);
  }
  return parts;
}

export function referencedLabelText(element: Element, dropped?: DropBag): string | null {
  const reference = element.getAttribute('aria-labelledby');
  if (!reference) return null;
  const root = element.getRootNode();
  if (!(root instanceof Document || root instanceof ShadowRoot)) return null;
  const parts: string[] = [];
  for (const id of reference.slice(0, 384).trim().split(/\s+/u, 3)) {
    const label = root.getElementById(id);
    const text = label && publicElementText(label, dropped);
    if (text) parts.push(text);
  }
  return safeMetadataText(parts.join(' '), 120, dropped);
}

export interface PrivacyTarget {
  readonly password: boolean;
  readonly context: NonNullable<LocalValue['context']>;
}

export function privacyTarget(element: Element, cache?: WeakMap<Element, PrivacyTarget>): PrivacyTarget {
  const input = element.tagName.toLowerCase() === 'input' ? element as HTMLInputElement : null;
  const name = (element.getAttribute('name') ?? element.id) || undefined;
  const inputType = input?.type.toLowerCase();
  const autocomplete = element.getAttribute('autocomplete')?.toLowerCase() || undefined;
  const labelAttributes = [name, element.id, element.getAttribute('aria-label'), element.getAttribute('placeholder'), element.getAttribute('title')];
  const personalField = labelAttributes.some((label) => label && isPersonalFieldLabel(label.slice(0, 120)))
    || isPersonalFieldLabel(referencedLabelText(element) ?? '') || nativeFieldLabels(element).some(isPersonalFieldLabel);
  // Сайт может заменить тип или назначение даже между beforeinput и input.
  const saved = cache?.get(element);
  if (saved && saved.context.name === name && saved.context.inputType === inputType
    && saved.context.autocomplete === autocomplete && (saved.context.personalField === true) === personalField) return saved;
  const password = isPasswordField(name ?? '', inputType, autocomplete);
  const context = {
    surface: 'field' as const,
    ...(name ? { name: safeMetadataText(name, 96) ?? 'field' } : {}),
    ...(inputType ? { inputType } : {}),
    ...(autocomplete ? { autocomplete } : {}),
    ...(personalField ? { personalField: true } : {}),
  };
  const result = { password, context };
  if (cache && context.name === name && !password && (autocomplete?.length ?? 0) <= 96) cache.set(element, result);
  return result;
}

export function eventElement(event: Event): Element | null {
  const path = typeof event.composedPath === 'function' ? event.composedPath() : [];
  for (const item of path) {
    if (item instanceof Element) return item;
  }
  const target = event.target;
  if (target instanceof Element) return target;
  return target instanceof Node ? target.parentElement : null;
}

export function shortOrigin(kind: EventOrigin['kind']): EventOrigin {
  return { kind };
}
