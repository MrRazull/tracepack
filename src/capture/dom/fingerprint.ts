import type { ElementAnchor, ElementFingerprint, LocatorCandidate } from '../../schema/events.js';
import type { DomCaptureOptions } from '../protocol.js';
import { safeUrl } from '../privacy.js';
import { createDropBag, isContentEditableElement, safeMetadataText, utf8ByteLength, type DropBag } from './shared.js';

const FINGERPRINT_ATTRIBUTES = ['id', 'name', 'type', 'role', 'aria-label', 'placeholder', 'title', 'data-testid',
  'data-state', 'aria-expanded', 'aria-pressed', 'aria-selected', 'aria-checked', 'disabled', 'required'];

function utf8Bytes(value: string): number[] {
  const bytes: number[] = [];
  for (const char of value) {
    let code = char.codePointAt(0) ?? 0;
    if (code >= 0xd800 && code <= 0xdfff) code = 0xfffd;
    if (code <= 0x7f) bytes.push(code);
    else if (code <= 0x7ff) bytes.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
    else if (code <= 0xffff) bytes.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
    else bytes.push(0xf0 | (code >> 18), 0x80 | ((code >> 12) & 0x3f), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
  }
  return bytes;
}

/** Чистая SHA-1 реализация нужна для отпечатков в isolated world без Web Crypto. */
export function sha1Fingerprint(value: string): `sha1:${string}` {
  const bytes = utf8Bytes(value);
  const bitLength = bytes.length * 8;
  bytes.push(0x80);
  while (bytes.length % 64 !== 56) bytes.push(0);
  const high = Math.floor(bitLength / 0x1_0000_0000);
  const low = bitLength >>> 0;
  bytes.push((high >>> 24) & 0xff, (high >>> 16) & 0xff, (high >>> 8) & 0xff, high & 0xff);
  bytes.push((low >>> 24) & 0xff, (low >>> 16) & 0xff, (low >>> 8) & 0xff, low & 0xff);

  let h0 = 0x67452301;
  let h1 = 0xefcdab89;
  let h2 = 0x98badcfe;
  let h3 = 0x10325476;
  let h4 = 0xc3d2e1f0;
  const words = new Uint32Array(80);
  const rotate = (input: number, count: number): number => (input << count) | (input >>> (32 - count));
  for (let offset = 0; offset < bytes.length; offset += 64) {
    for (let index = 0; index < 16; index += 1) {
      const base = offset + index * 4;
      words[index] = (((bytes[base] ?? 0) << 24) | ((bytes[base + 1] ?? 0) << 16)
        | ((bytes[base + 2] ?? 0) << 8) | (bytes[base + 3] ?? 0)) >>> 0;
    }
    for (let index = 16; index < 80; index += 1) {
      words[index] = rotate((words[index - 3] ?? 0) ^ (words[index - 8] ?? 0)
        ^ (words[index - 14] ?? 0) ^ (words[index - 16] ?? 0), 1) >>> 0;
    }
    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    for (let index = 0; index < 80; index += 1) {
      let f: number;
      let k: number;
      if (index < 20) {
        f = (b & c) | (~b & d);
        k = 0x5a827999;
      } else if (index < 40) {
        f = b ^ c ^ d;
        k = 0x6ed9eba1;
      } else if (index < 60) {
        f = (b & c) | (b & d) | (c & d);
        k = 0x8f1bbcdc;
      } else {
        f = b ^ c ^ d;
        k = 0xca62c1d6;
      }
      const temp = (rotate(a, 5) + f + e + k + (words[index] ?? 0)) >>> 0;
      e = d;
      d = c;
      c = rotate(b, 30) >>> 0;
      b = a;
      a = temp;
    }
    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
  }
  const hex = [h0, h1, h2, h3, h4].map((part) => part.toString(16).padStart(8, '0')).join('');
  return `sha1:${hex}`;
}

function hasPrivateText(element: Element): boolean {
  return ['input', 'textarea', 'select', 'option', 'script', 'style', 'noscript'].includes(element.tagName.toLowerCase())
    || isContentEditableElement(element);
}

function textContentBounded(element: Element, dropped: DropBag): string | null {
  if (hasPrivateText(element)) return null;
  const parts: string[] = [];
  let nodes = 0;
  let chars = 0;
  const visit = (node: Node, depth: number): void => {
    if (nodes >= 32 || chars >= 240 || depth > 3) return;
    nodes += 1;
    if (node.nodeType === Node.TEXT_NODE) {
      const text = node.nodeValue ?? '';
      const remaining = 240 - chars;
      const part = text.slice(0, remaining);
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

function implicitRole(element: Element): string | null {
  const explicit = safeMetadataText(element.getAttribute('role'), 48);
  if (explicit) return explicit;
  const tag = element.tagName.toLowerCase();
  if (tag === 'button') return 'button';
  if (tag === 'a' && element.hasAttribute('href')) return 'link';
  if (tag === 'textarea') return 'textbox';
  if (tag === 'select') return (element as HTMLSelectElement).multiple ? 'listbox' : 'combobox';
  if (tag === 'form') return 'form';
  if (tag === 'img') return 'img';
  if (tag === 'input') {
    const type = (element as HTMLInputElement).type.toLowerCase();
    if (type === 'checkbox') return 'checkbox';
    if (type === 'radio') return 'radio';
    if (type === 'range') return 'slider';
    if (['button', 'submit', 'reset', 'image'].includes(type)) return 'button';
    if (type === 'search') return 'searchbox';
    if (!['hidden', 'file', 'color'].includes(type)) return 'textbox';
  }
  return null;
}

function accessibleName(element: Element, text: string | null, dropped: DropBag): string | null {
  const aria = element.getAttribute('aria-label');
  if (aria) return safeMetadataText(aria, 120, dropped);
  const control = element as Element & { labels?: NodeListOf<HTMLLabelElement> | null };
  if (control.labels && control.labels.length > 0) {
    const labels = Array.from(control.labels).slice(0, 3).map((label) => textContentBounded(label, dropped)).filter((part): part is string => Boolean(part));
    if (labels.length > 0) return safeMetadataText(labels.join(' '), 120, dropped);
  }
  const title = element.getAttribute('title');
  if (title) return safeMetadataText(title, 120, dropped);
  return text;
}

function pathOf(element: Element): string {
  const parts: string[] = [];
  let current: Element | null = element;
  let steps = 0;
  while (current && steps < 10) {
    const tag = current.tagName.toLowerCase();
    let index = 1;
    let sibling = current.previousElementSibling;
    while (sibling) {
      if (sibling.tagName === current.tagName) index += 1;
      sibling = sibling.previousElementSibling;
    }
    parts.push(`${tag}:nth-of-type(${index})`);
    steps += 1;
    if (current.parentElement) {
      current = current.parentElement;
    } else {
      const root: Node = current.getRootNode();
      if (root instanceof ShadowRoot) {
        parts.push('shadow-root');
        current = root.host as Element;
      } else {
        current = null;
      }
    }
  }
  return parts.reverse().join('>') || element.tagName.toLowerCase();
}

function shadowHosts(element: Element, dropped: DropBag): string[] {
  const hosts: string[] = [];
  let current: Element | null = element;
  let depth = 0;
  while (current && depth < 6) {
    const root: Node = current.getRootNode();
    if (!(root instanceof ShadowRoot)) break;
    const host = root.host;
    const id = safeMetadataText(host.id, 64, dropped);
    hosts.push(id ? `${host.tagName.toLowerCase()}#${id}` : host.tagName.toLowerCase());
    current = host;
    depth += 1;
  }
  return hosts.reverse();
}

function cssString(value: string): string {
  let escaped = '"';
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0;
    if (char === '"' || char === '\\') escaped += `\\${char}`;
    else if (code === 0 || code < 0x20 || code === 0x7f) escaped += `\\${code.toString(16)} `;
    else escaped += char;
  }
  return escaped + '"';
}

function candidate(
  element: Element,
  kind: string,
  attribute: string,
  raw: string,
  dropped: DropBag,
): LocatorCandidate | null {
  const value = safeMetadataText(raw, 96, dropped, attribute === 'id' || attribute === 'data-testid' ? { name: 'id' } : undefined);
  if (!value || value !== raw.trim() || value.length > 96) return null;
  const selector = `[${attribute}=${cssString(value)}]`;
  const root = element.getRootNode();
  if (!(root instanceof Document || root instanceof ShadowRoot)) return null;
  let matches = 0;
  try {
    matches = root.querySelectorAll(selector).length;
  } catch {
    return null;
  }
  return { kind, sel: selector, matches };
}

function collectCandidates(element: Element, secondary: boolean, dropped: DropBag): LocatorCandidate[] {
  const candidates: LocatorCandidate[] = [];
  const seen = new Set<string>();
  const append = (result: LocatorCandidate | null): void => {
    if (!result || candidates.length >= 5 || seen.has(result.sel)) return;
    seen.add(result.sel);
    candidates.push(result);
  };
  if (element.id) append(candidate(element, 'id', 'id', element.id, dropped));
  if (element.getAttribute('name')) append(candidate(element, 'name', 'name', element.getAttribute('name') ?? '', dropped));
  if (secondary && element.getAttribute('data-testid')) append(candidate(element, 'testid', 'data-testid', element.getAttribute('data-testid') ?? '', dropped));
  if (secondary && element.getAttribute('aria-label')) append(candidate(element, 'label', 'aria-label', element.getAttribute('aria-label') ?? '', dropped));
  if (secondary && element.getAttribute('role')) append(candidate(element, 'role', 'role', element.getAttribute('role') ?? '', dropped));
  return candidates;
}

function collectAnchors(element: Element, secondary: boolean, dropped: DropBag): ElementAnchor[] {
  const fields: Array<[string, string | null]> = [
    ['id', element.id || null],
    ['name', element.getAttribute('name')],
  ];
  if (secondary) {
    fields.push(['testid', element.getAttribute('data-testid')], ['label', element.getAttribute('aria-label')]);
  }
  const anchors: ElementAnchor[] = [];
  for (const [kind, raw] of fields) {
    if (!raw || anchors.length >= 6) continue;
    const value = safeMetadataText(raw, 96, dropped, kind === 'id' || kind === 'testid' ? { name: 'id' } : undefined);
    if (!value || value !== raw.trim()) continue;
    anchors.push({ kind, sig: sha1Fingerprint(`${kind}:${value}`) });
  }
  return anchors;
}

function collectAttributes(element: Element, dropped: DropBag): Record<string, string> {
  const attrs: Record<string, string> = {};
  for (const key of FINGERPRINT_ATTRIBUTES) {
    const raw = key === 'disabled' || key === 'required'
      ? (element.hasAttribute(key) ? 'true' : null)
      : element.getAttribute(key);
    if (!raw) continue;
    const value = safeMetadataText(raw, 96, dropped, key === 'id' || key === 'data-testid' ? { name: 'id' } : undefined);
    if (value) attrs[key] = value;
  }
  const href = element.getAttribute('href');
  if (href) {
    const safe = safeUrl(href, element.ownerDocument.baseURI);
    if (safe) attrs.href = safe;
    else dropped.add('privacy.url');
  }
  return attrs;
}

export function createElementFingerprint(
  element: Element,
  options: DomCaptureOptions,
  dropped: DropBag = createDropBag(options.emit),
): ElementFingerprint {
  const tag = safeMetadataText(element.tagName.toLowerCase(), 48, dropped) ?? 'element';
  const role = implicitRole(element);
  const text = textContentBounded(element, dropped);
  const name = accessibleName(element, text, dropped);
  const attrs = collectAttributes(element, dropped);
  const path = pathOf(element);
  const shadow = shadowHosts(element, dropped);
  let frameChain: string[] = [];
  try {
    frameChain = options.frameChain().slice(0, 8).map((part) => safeMetadataText(part, 64, dropped)).filter((part): part is string => Boolean(part));
  } catch {
    dropped.add('capture.frame-chain');
  }
  const rect = readRect(element, dropped);
  const previous = element.previousElementSibling ? textContentBounded(element.previousElementSibling, dropped) : null;
  const label = name;
  let secondary = false;
  try {
    secondary = options.secondaryAnchors();
  } catch {
    dropped.add('capture.secondary-anchors');
  }
  const anchors = collectAnchors(element, secondary, dropped);
  const candidates = collectCandidates(element, secondary, dropped);
  const fingerprint = {
    tag,
    role,
    name,
    text,
    attrs,
    path,
    anchors,
    shadow,
    frame_chain: frameChain,
    rect,
    neighbors: { label, prev_text: previous },
    candidates,
  };
  const identity = JSON.stringify({ tag, role, name, attrs, path, anchors, shadow });
  return { ...fingerprint, fp: sha1Fingerprint(identity) };
}

function readRect(element: Element, dropped: DropBag): ElementFingerprint['rect'] {
  try {
    const box = element.getBoundingClientRect();
    return [box.x, box.y, Math.max(0, box.width), Math.max(0, box.height)]
      .map((part) => Number.isFinite(part) ? Math.round(part * 100) / 100 : 0) as ElementFingerprint['rect'];
  } catch {
    dropped.add('capture.rect');
    return [0, 0, 0, 0];
  }
}

export function fingerprintReader(doc: Document, options: DomCaptureOptions): {
  read(element: Element, dropped: DropBag): ElementFingerprint;
  revision(): number;
  close(): void;
} {
  type Entry = { frameKey: string; secondary: boolean; base: string; designMode: string; value: ElementFingerprint };
  let cache = new WeakMap<Element, Entry>();
  let generation = 0;
  const reset = (): void => { cache = new WeakMap(); generation += 1; };
  const observer = new MutationObserver(reset);
  // Поля отпечатка и состояния, включая связь label[for]. Геометрия читается при каждом действии.
  observer.observe(doc, { subtree: true, childList: true, characterData: true, attributes: true,
    attributeFilter: [...FINGERPRINT_ATTRIBUTES, 'contenteditable', 'for', 'href', 'multiple', 'aria-live', 'aria-busy', 'class', 'hidden', 'open'] });
  const revision = (): number => {
    if (observer.takeRecords().length) reset();
    return generation;
  };
  return {
    revision,
    read(element, dropped) {
      revision();
      const root = element.getRootNode();
      // Мутации внутри shadow DOM не приходят в наблюдатель документа.
      if (root !== doc) return createElementFingerprint(element, options, dropped);
      let frameKey: string;
      let secondary: boolean;
      try {
        frameKey = JSON.stringify(options.frameChain());
        secondary = options.secondaryAnchors();
      } catch { return createElementFingerprint(element, options, dropped); }
      const saved = cache.get(element);
      if (saved && saved.frameKey === frameKey && saved.secondary === secondary && saved.base === doc.baseURI && saved.designMode === doc.designMode) {
        return { ...saved.value, rect: readRect(element, dropped) };
      }
      let marked = false;
      const measured: DropBag = {
        add(kind, count) { marked = true; dropped.add(kind, count); },
        flush() { dropped.flush(); },
      };
      const value = createElementFingerprint(element, options, measured);
      // У усечённых отпечатков каждое действие должно отдельно сохранить маркер.
      if (!marked) cache.set(element, { frameKey, secondary, base: doc.baseURI, designMode: doc.designMode, value });
      return value;
    },
    close: () => { observer.disconnect(); reset(); },
  };
}

export function fingerprintWithDrops(
  element: Element,
  options: DomCaptureOptions,
): ElementFingerprint {
  const bag = createDropBag(options.emit);
  const result = createElementFingerprint(element, options, bag);
  bag.flush();
  return result;
}

export function fingerprintJsonSize(value: ElementFingerprint): number {
  return utf8ByteLength(JSON.stringify(value));
}
