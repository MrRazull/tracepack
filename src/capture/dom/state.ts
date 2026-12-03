import { assertArtifactBudget, CAPTURE_LIMITS } from '../../core/budget.js';
import type { StateData } from '../../schema/events.js';
import { safeUrl } from '../privacy.js';
import { isContentEditableElement, REDACTED_TEXT, safeMetadataText, utf8ByteLength, type DropBag } from './shared.js';
import { sha1Fingerprint } from './fingerprint.js';

const MAX_VISITED_NODES = 128;
const MAX_DEPTH = 10;
const MAX_STATE_TEXT_NODES = 24;

export interface StateSnapshot {
  readonly entries: Map<string, string>;
  readonly url: string;
  readonly truncated: boolean;
  readonly omitted: number;
}

function stateRoot(document: Document, target: Element | null): Element | null {
  let current = target;
  let section: Element | null = null;
  let depth = 0;
  while (current && depth < 10) {
    const tag = current.tagName.toLowerCase();
    const role = current.getAttribute('role');
    if (tag === 'form' || tag === 'main' || tag === 'dialog' || tag === 'body'
      || role === 'main' || role === 'dialog') return current;
    if (!section && tag === 'section') section = current;
    if (current.parentElement) current = current.parentElement;
    else {
      const root = current.getRootNode();
      current = root instanceof ShadowRoot ? root.host : null;
    }
    depth += 1;
  }
  return section ?? document.body;
}

function isEditable(element: Element): boolean {
  const tag = element.tagName.toLowerCase();
  return tag === 'input' || tag === 'textarea' || tag === 'select' || isContentEditableElement(element);
}

function boundedText(element: Element): string {
  let visited = 0;
  let length = 0;
  const parts: string[] = [];
  const visit = (node: Node, depth: number): void => {
    if (visited >= MAX_STATE_TEXT_NODES || length >= 192 || depth > 3) return;
    visited += 1;
    if (node.nodeType === Node.TEXT_NODE) {
      const text = node.nodeValue ?? '';
      const part = text.slice(0, 192 - length);
      if (part) parts.push(part);
      length += part.length;
      return;
    }
    if (!(node instanceof Element) || isEditable(node)) return;
    if (['script', 'style', 'noscript'].includes(node.tagName.toLowerCase())) return;
    for (let index = 0; index < Math.min(node.childNodes.length, 8); index += 1) {
      const child = node.childNodes.item(index);
      if (child) visit(child, depth + 1);
    }
  };
  for (let index = 0; index < Math.min(element.childNodes.length, 8); index += 1) {
    const child = element.childNodes.item(index);
    if (child) visit(child, 0);
  }
  return parts.join(' ').replace(/\s+/gu, ' ').trim();
}

function nthOfType(element: Element): number {
  let index = 1;
  let sibling = element.previousElementSibling;
  while (sibling) {
    if (sibling.tagName === element.tagName) index += 1;
    sibling = sibling.previousElementSibling;
  }
  return index;
}

function localPath(element: Element, root: Element): string {
  const parts: string[] = [];
  let current: Element | null = element;
  let depth = 0;
  while (current && current !== root && depth < MAX_DEPTH) {
    parts.push(`${current.tagName.toLowerCase()}:${nthOfType(current)}`);
    if (current.parentElement) current = current.parentElement;
    else {
      const nodeRoot = current.getRootNode();
      if (nodeRoot instanceof ShadowRoot) {
        parts.push('shadow-root');
        current = nodeRoot.host;
      } else current = null;
    }
    depth += 1;
  }
  parts.push(root.tagName.toLowerCase());
  return parts.reverse().join('>');
}

function interesting(element: Element): boolean {
  return element.matches('a,button,details,dialog,summary,[aria-live],[role="alert"],[role="status"],[role="dialog"],[role="button"],[role="link"],[role="tab"],[role="menuitem"],[aria-expanded],[aria-pressed],[aria-selected],[aria-busy],[data-state]')
    && !isEditable(element);
}

function stableIdentity(element: Element, root: Element, dropped: DropBag): string {
  const tag = element.tagName.toLowerCase();
  const testId = safeMetadataText(element.getAttribute('data-testid'), 72, dropped, { name: 'id' });
  const id = safeMetadataText(element.id, 72, dropped, { name: 'id' });
  const name = safeMetadataText(element.getAttribute('name'), 72, dropped);
  return `${tag}|${testId ? `testid=${testId}` : ''}|${id ? `id=${id}` : ''}|${name ? `name=${name}` : ''}|${localPath(element, root)}`;
}

function stateDescription(element: Element, dropped: DropBag): string {
  const role = safeMetadataText(element.getAttribute('role'), 48, dropped);
  const ariaLabel = safeMetadataText(element.getAttribute('aria-label'), 96, dropped);
  const text = safeMetadataText(boundedText(element), 96, dropped);
  const dataState = safeMetadataText(element.getAttribute('data-state'), 48, dropped);
  const className = safeMetadataText(typeof element.className === 'string' ? element.className : '', 80, dropped);
  const state: Record<string, string | boolean | null> = {
    role,
    label: ariaLabel,
    text,
    state: dataState,
    class: className,
  };
  for (const key of ['aria-expanded', 'aria-pressed', 'aria-selected', 'aria-busy', 'hidden', 'open', 'disabled']) {
    if (element.hasAttribute(key)) state[key] = key === 'hidden' || key === 'open' || key === 'disabled'
      ? true
      : (safeMetadataText(element.getAttribute(key), 16, dropped) ?? REDACTED_TEXT);
  }
  return JSON.stringify(state);
}

function safeDocumentUrl(document: Document, dropped: DropBag): { url: string; truncated: boolean } {
  const url = safeUrl(document.URL);
  if (!url) {
    dropped.add('privacy.url');
    return { url: '', truncated: true };
  }
  if (url.length > 160) {
    dropped.add('state.url-truncated');
    return { url: url.slice(0, 160), truncated: true };
  }
  return { url, truncated: false };
}

export function takeStateSnapshot(document: Document, target: Element | null, dropped: DropBag, visitedElements?: Element[]): StateSnapshot {
  const entries = new Map<string, string>();
  const root = stateRoot(document, target);
  const safeUrlResult = safeDocumentUrl(document, dropped);
  if (!root) return { entries, url: safeUrlResult.url, truncated: safeUrlResult.truncated, omitted: 0 };
  const stack: Array<{ element: Element; depth: number }> = [{ element: root, depth: 0 }];
  if (target && target !== root) stack.push({ element: target, depth: 0 });
  let visited = 0;
  let omitted = 0;
  let truncated = safeUrlResult.truncated;
  const seen = new Set<Element>();
  while (stack.length > 0 && visited < MAX_VISITED_NODES && entries.size < CAPTURE_LIMITS.stateAnchors) {
    const item = stack.pop();
    if (!item) break;
    if (seen.has(item.element)) continue;
    seen.add(item.element);
    visited += 1;
    const { element, depth } = item;
    visitedElements?.push(element);
    if (interesting(element)) {
      const identity = stableIdentity(element, root, dropped);
      const sig = sha1Fingerprint(identity);
      entries.set(sig, stateDescription(element, dropped));
    }
    if (depth >= MAX_DEPTH) {
      if (element.children.length > 0) truncated = true;
      continue;
    }
    const children = element.children;
    if (children.length > 32) {
      truncated = true;
      omitted += children.length - 32;
    }
    for (let index = Math.min(children.length, 32) - 1; index >= 0; index -= 1) {
      const child = children.item(index);
      if (child) stack.push({ element: child, depth: depth + 1 });
    }
    const shadow = element.shadowRoot;
    if (shadow) {
      if (shadow.children.length > 8) {
        truncated = true;
        omitted += shadow.children.length - 8;
      }
      for (let index = Math.min(shadow.children.length, 8) - 1; index >= 0; index -= 1) {
        const child = shadow.children.item(index);
        if (child) stack.push({ element: child, depth: depth + 1 });
      }
    }
  }
  if (stack.length > 0) {
    truncated = true;
    omitted += stack.length;
  }
  if (entries.size >= CAPTURE_LIMITS.stateAnchors) {
    truncated = true;
    omitted += 1;
  }
  return { entries, url: safeUrlResult.url, truncated, omitted };
}

/** До изменения DOM повторно отдаёт тот же срез с его маркерами потерь. */
export function stateSnapshotReader(document: Document, revision: () => number): (target: Element | null, dropped: DropBag) => StateSnapshot {
  type Entry = { snapshot: StateSnapshot; visited: Element[]; marks: Map<string, number>; url: string; designMode: string };
  const cache = new Map<Element | null, Entry>();
  let generation = -1;
  return (target, dropped) => {
    const now = revision();
    if (now !== generation) { cache.clear(); generation = now; }
    const key = target ?? document.documentElement;
    if (!key || key.getRootNode() !== document) return takeStateSnapshot(document, target, dropped);
    const prior = cache.get(target);
    // attachShadow не создаёт MutationRecord. При появлении или наличии открытого корня всегда перечитываем срез.
    if (prior && prior.url === document.URL && prior.designMode === document.designMode && !prior.visited.some((element) => element.shadowRoot)) {
      for (const [kind, count] of prior.marks) dropped.add(kind, count);
      return prior.snapshot;
    }
    const visited: Element[] = [];
    const marks = new Map<string, number>();
    const snapshot = takeStateSnapshot(document, target, { add(kind, count = 1) {
      marks.set(kind, (marks.get(kind) ?? 0) + count);
      dropped.add(kind, count);
    }, flush() { dropped.flush(); } }, visited);
    if (!visited.some((element) => element.shadowRoot)) {
      if (cache.size >= 8) cache.delete(cache.keys().next().value!);
      cache.set(target, { snapshot, visited, marks, url: document.URL, designMode: document.designMode });
    } else cache.delete(target);
    return snapshot;
  };
}

function trimState(data: StateData): number {
  let omitted = 0;
  let bytes = utf8ByteLength(JSON.stringify(data));
  while (bytes > CAPTURE_LIMITS.stateBytes) {
    data.truncated = true;
    if (data.changed.length > 0) data.changed.pop();
    else if (data.appeared.length > 0) data.appeared.pop();
    else if (data.disappeared.length > 0) data.disappeared.pop();
    else if (data.url_after.length > 80) data.url_after = data.url_after.slice(0, 80);
    else if (data.url_before.length > 80) data.url_before = data.url_before.slice(0, 80);
    else break;
    omitted += 1;
    bytes = utf8ByteLength(JSON.stringify(data));
  }
  assertArtifactBudget('stateBytes', bytes);
  return omitted;
}

export function diffState(
  step: string,
  before: StateSnapshot,
  after: StateSnapshot,
  settledMs: number,
  dropped: DropBag,
): StateData {
  const appeared: string[] = [];
  const disappeared: string[] = [];
  const changed: StateData['changed'] = [];
  let omitted = before.omitted + after.omitted;
  for (const [sig, next] of after.entries) {
    const previous = before.entries.get(sig);
    if (previous === undefined) appeared.push(sig);
    else if (previous !== next) changed.push({ sig, before: previous, after: next });
  }
  for (const sig of before.entries.keys()) {
    if (!after.entries.has(sig)) disappeared.push(sig);
  }
  appeared.sort();
  disappeared.sort();
  changed.sort((left, right) => left.sig.localeCompare(right.sig));
  const anchors = CAPTURE_LIMITS.stateAnchors;
  omitted += Math.max(0, appeared.length + disappeared.length + changed.length - anchors);
  const data: StateData = {
    step,
    url_before: before.url,
    url_after: after.url,
    appeared: appeared.slice(0, anchors),
    disappeared: disappeared.slice(0, Math.max(0, anchors - appeared.length)),
    changed: changed.slice(0, Math.max(0, anchors - appeared.length - disappeared.length)),
    settled_ms: Math.max(0, settledMs),
    net_refs: [],
    truncated: before.truncated || after.truncated || omitted > 0,
  };
  omitted += trimState(data);
  if (omitted > 0) dropped.add('state.truncated', omitted);
  return data;
}
