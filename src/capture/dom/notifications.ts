import { uuidv7 } from '../../core/ids.js';
import { REDACTED } from '../../core/privacy.js';
import type { JsonObject } from '../../schema/events.js';
import { redactMetadataText } from '../privacy.js';
import type { DomCaptureOptions } from '../protocol.js';
import { emitRecord, isEditableElement } from './shared.js';

const ACTION_WINDOW_MS = 5000;
const MAX_RECORDS_PER_DRAIN = 96;
const MAX_NODES_PER_DRAIN = 384;
const MAX_INITIAL_NODES = 1024;
const MAX_TRACKED_NODES = 512;
const MAX_TRACKED_REGIONS = 256;
const MAX_OBSERVED_ROOTS = 64;
const MAX_PENDING_SUBTREES = 32;
const MAX_SCAN_DEPTH = 48;
const MAX_TEXT_NODES = 32;
const MAX_SOURCE_TEXT = 2048;
const MAX_TEXT_LENGTH = 160;
const OBSERVED_ATTRIBUTES = ['role', 'aria-live', 'aria-hidden', 'hidden', 'style', 'class'];

type NotificationKind = 'alert' | 'status' | 'live';

interface RegionSnapshot {
  readonly source: string;
  readonly truncated: boolean;
  readonly visible: boolean | null;
}

interface ActionStep {
  readonly id: string;
  readonly at: number;
}

interface DropCount {
  readonly kind: string;
  readonly step?: string;
  count: number;
}

export interface NotificationCapture {
  beforeAction(): void;
  setStep(id: string): void;
  stop(): void;
}

interface TextRead {
  readonly value: string;
  readonly truncated: boolean;
}

interface CleanedText {
  readonly value: string | null;
  readonly privacyRedacted: boolean;
  readonly truncated: boolean;
}

interface ScanBudget {
  left: number;
}

function monotonicNow(): number {
  return globalThis.performance?.now?.() ?? Date.now();
}

function notificationKind(element: Element): NotificationKind | null {
  const role = element.getAttribute('role')?.trim().toLowerCase();
  if (role === 'alert') return 'alert';
  if (role === 'status') return 'status';
  const live = element.getAttribute('aria-live')?.trim().toLowerCase();
  return live === 'polite' || live === 'assertive' ? 'live' : null;
}

function parentElementAcrossShadow(element: Element): Element | null {
  if (element.parentElement) return element.parentElement;
  const root = element.getRootNode();
  return root instanceof ShadowRoot ? root.host : null;
}

function notificationVisibility(element: Element): boolean | null {
  let current: Element | null = element;
  let depth = 0;
  let checkComputed = false;
  try {
    while (current && depth < MAX_SCAN_DEPTH) {
      if (!current.isConnected || current.hasAttribute('hidden')
        || current.getAttribute('aria-hidden')?.trim().toLowerCase() === 'true') return false;
      current = parentElementAcrossShadow(current);
      depth += 1;
    }
    if (current) return null;
    const checkVisibility = (element as HTMLElement).checkVisibility;
    if (typeof checkVisibility === 'function') {
      try {
        return checkVisibility.call(element, { checkOpacity: true, checkVisibilityCSS: true });
      } catch {
        checkComputed = true;
      }
    } else {
      checkComputed = true;
    }
    if (!checkComputed) return true;
    current = element;
    depth = 0;
    while (current && depth < MAX_SCAN_DEPTH) {
      const view = current.ownerDocument.defaultView;
      if (!view) return null;
      const style = view.getComputedStyle(current);
      if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse'
        || style.contentVisibility === 'hidden' || Number.parseFloat(style.opacity) === 0) return false;
      current = parentElementAcrossShadow(current);
      depth += 1;
    }
  } catch {
    return null;
  }
  return current ? null : true;
}

function readText(element: Element): TextRead {
  const stack: Array<{ node: Node; depth: number }> = [];
  for (let index = Math.min(element.childNodes.length, 48) - 1; index >= 0; index -= 1) {
    const node = element.childNodes.item(index);
    if (node) stack.push({ node, depth: 0 });
  }
  let visited = 0;
  let length = 0;
  let truncated = element.childNodes.length > 48;
  const seenNodes = new Set<Node>();
  const parts: string[] = [];
  while (stack.length > 0) {
    const item = stack.pop();
    if (!item) break;
    if (seenNodes.has(item.node)) continue;
    seenNodes.add(item.node);
    visited += 1;
    if (visited > MAX_TEXT_NODES || length >= MAX_SOURCE_TEXT || item.depth > 12) {
      truncated = true;
      break;
    }
    if (item.node.nodeType === Node.TEXT_NODE) {
      const text = item.node.nodeValue ?? '';
      const remaining = MAX_SOURCE_TEXT - length;
      const part = text.slice(0, remaining);
      if (part) parts.push(part);
      length += part.length;
      if (part.length < text.length) truncated = true;
      continue;
    }
    if (!(item.node instanceof Element)) continue;
    const tag = item.node.tagName.toLowerCase();
    if (['script', 'style', 'noscript', 'input', 'textarea', 'select', 'option'].includes(tag)) continue;
    if (isEditableElement(item.node)) {
      truncated = true;
      continue;
    }
    if (item.node.hasAttribute('hidden') || item.node.getAttribute('aria-hidden')?.trim().toLowerCase() === 'true'
      || notificationVisibility(item.node) === false) {
      truncated = true;
      continue;
    }
    const shadowRoot = item.node.shadowRoot;
    if (shadowRoot) {
      const shadowCount = Math.min(shadowRoot.childNodes.length, 48);
      if (shadowRoot.childNodes.length > shadowCount) truncated = true;
      for (let index = shadowCount - 1; index >= 0; index -= 1) {
        const child = shadowRoot.childNodes.item(index);
        if (child) stack.push({ node: child, depth: item.depth + 1 });
      }
    }
    if (tag === 'slot') {
      try {
        const assigned = (item.node as HTMLSlotElement).assignedNodes({ flatten: true });
        for (let index = Math.min(assigned.length, 48) - 1; index >= 0; index -= 1) {
          const child = assigned[index];
          if (child) stack.push({ node: child, depth: item.depth + 1 });
        }
        if (assigned.length > 48) truncated = true;
      } catch {
        truncated = true;
      }
    }
    const count = Math.min(item.node.childNodes.length, 48);
    if (item.node.childNodes.length > count) truncated = true;
    for (let index = count - 1; index >= 0; index -= 1) {
      const child = item.node.childNodes.item(index);
      if (child) stack.push({ node: child, depth: item.depth + 1 });
    }
  }
  return { value: parts.join(''), truncated };
}

function cleanedText(source: string, sourceTruncated: boolean): CleanedText {
  // Секреты заголовков проверяются до схлопывания переводов строк.
  if (sourceTruncated) return { value: null, privacyRedacted: false, truncated: true };
  const protectedText = redactMetadataText(source);
  const normalized = protectedText.replace(/\s+/gu, ' ').trim();
  if (!normalized) return { value: null, privacyRedacted: false, truncated: false };
  const privacyRedacted = protectedText !== source;
  if (normalized === REDACTED) return { value: null, privacyRedacted: true, truncated: false };
  let result = '';
  for (const character of normalized) {
    if (result.length + character.length > MAX_TEXT_LENGTH) break;
    result += character;
  }
  return {
    value: result || null,
    privacyRedacted,
    truncated: normalized.length > MAX_TEXT_LENGTH,
  };
}

/** Запускает пассивное наблюдение за live region до регистрации обработчиков действий. */
export function startNotificationCapture(document: Document, options: DomCaptureOptions): NotificationCapture {
  const window = document.defaultView;
  const Observer = window?.MutationObserver ?? globalThis.MutationObserver;
  let active = true;
  let currentStep: ActionStep | null = null;
  const observers = new Map<Node, MutationObserver>();
  const regionSnapshots = new Map<Element, RegionSnapshot>();
  const waitingHosts = new Set<Element>();
  const pendingSubtrees: Node[] = [];
  const pendingSubtreeSet = new Set<Node>();
  const pendingDrops = new Map<string, DropCount>();
  let hostLimitReported = false;
  let rootLimitReported = false;
  let baselineRefreshPending = false;

  const emitDropped = (kind: string, count = 1, step: string | null = relevantStep(Date.now())?.id ?? null): void => {
    if (count <= 0) return;
    const key = `${kind}\u0000${step ?? ''}`;
    const prior = pendingDrops.get(key);
    if (prior) prior.count += count;
    else pendingDrops.set(key, { kind, count, ...(step ? { step } : {}) });
  };

  const flushDropped = (): void => {
    for (const drop of pendingDrops.values()) {
      const data: JsonObject = { count: drop.count, kind: drop.kind };
      if (drop.step) data.step = drop.step;
      options.emit({ id: uuidv7(), ts: Date.now(), type: 'dropped', data });
    }
    pendingDrops.clear();
  };

  const relevantStep = (now: number): ActionStep | null => {
    if (!currentStep) return null;
    const elapsed = now - currentStep.at;
    return elapsed >= 0 && elapsed <= ACTION_WINDOW_MS ? currentStep : null;
  };

  const emitNotification = (kind: NotificationKind, change: 'appeared' | 'changed',
    source: string, truncated: boolean, visible: boolean | null, step: ActionStep): void => {
    const cleaned = cleanedText(source, truncated);
    const data: JsonObject = {
      step: step.id,
      kind,
      change,
      visible,
      text: visible === false && cleaned.privacyRedacted ? null : cleaned.value,
    };
    if (cleaned.truncated) data.text_truncated = true;
    emitRecord(options, 'notification', data);
    if (cleaned.truncated) emitDropped('notification.text', 1, step.id);
    if (cleaned.privacyRedacted) emitDropped('notification.privacy', 1, step.id);
    if (cleaned.value === null && !cleaned.truncated && !cleaned.privacyRedacted) emitDropped('notification.empty', 1, step.id);
  };

  const setBaseline = (element: Element): void => {
    if (regionSnapshots.has(element) || regionSnapshots.size >= MAX_TRACKED_REGIONS) {
      if (!regionSnapshots.has(element)) emitDropped('notification.regions');
      return;
    }
    const current = readText(element);
    regionSnapshots.set(element, { source: current.value, truncated: current.truncated, visible: notificationVisibility(element) });
  };

  const evaluateRegion = (element: Element, introduced: boolean): void => {
    const kind = notificationKind(element);
    const prior = regionSnapshots.get(element);
    if (!element.isConnected && !prior) return;
    if (!kind) {
      if (prior) regionSnapshots.delete(element);
      return;
    }
    if (!prior) {
      if (regionSnapshots.size >= MAX_TRACKED_REGIONS) {
        emitDropped('notification.regions');
        return;
      }
      const current = readText(element);
      const visible = notificationVisibility(element);
      regionSnapshots.set(element, { source: current.value, truncated: current.truncated, visible });
      if (introduced && current.value.trim()) {
        const step = relevantStep(Date.now());
        if (step) emitNotification(kind, 'appeared', current.value, current.truncated, visible, step);
      }
      if (!element.isConnected) regionSnapshots.delete(element);
      return;
    }

    const current = readText(element);
    const visible = notificationVisibility(element);
    const textChanged = current.value !== prior.source || current.truncated !== prior.truncated;
    const visibilityChanged = visible !== prior.visible;
    if (!textChanged && !visibilityChanged) return;
    const change = !prior.source.trim() && current.value.trim() ? 'appeared' : 'changed';
    regionSnapshots.set(element, { source: current.value, truncated: current.truncated, visible });
    const step = relevantStep(Date.now());
    if (step) {
      emitNotification(kind, change, current.value, current.truncated, visible, step);
    }
    if (!element.isConnected) regionSnapshots.delete(element);
  };

  const addHost = (element: Element): void => {
    if (waitingHosts.has(element)) return;
    if (waitingHosts.size >= MAX_TRACKED_NODES) {
      if (!hostLimitReported) emitDropped('notification.roots');
      hostLimitReported = true;
      return;
    }
    waitingHosts.add(element);
  };

  const observeRoot = (root: Node): void => {
    if (!Observer || observers.has(root) || observers.size >= MAX_OBSERVED_ROOTS) {
      if (observers.size >= MAX_OBSERVED_ROOTS && !observers.has(root) && !rootLimitReported) {
        emitDropped('notification.roots');
        rootLimitReported = true;
      }
      return;
    }
    const observer = new Observer((records) => {
      if (!active || records.length === 0) return;
      const started = monotonicNow();
      try {
        processRecords(records);
      } catch {
        emitDropped('notification.observer');
      } finally {
        cleanupDetachedRoots();
        flushDropped();
        try {
          options.onHandler(Math.max(0, monotonicNow() - started));
        } catch {
          // Ошибка метрики не влияет на страницу.
        }
      }
    });
    observer.observe(root, {
      subtree: true,
      childList: true,
      characterData: true,
      attributes: true,
      attributeFilter: OBSERVED_ATTRIBUTES,
    });
    observers.set(root, observer);
  };

  const scanTree = (root: Node, budget: ScanBudget, baseline: boolean, introduced: Set<Element>, discoverRoots: boolean): void => {
    const stack: Array<{ node: Node; depth: number }> = [{ node: root, depth: 0 }];
    let limited = false;
    while (stack.length > 0 && budget.left > 0) {
      const item = stack.pop();
      if (!item) break;
      budget.left -= 1;
      if (item.node instanceof Element) {
        const kind = notificationKind(item.node);
        if (kind) {
          if (baseline && item.node.isConnected) setBaseline(item.node);
          else introduced.add(item.node);
        }
        const shadow = item.node.shadowRoot;
        if (discoverRoots && !shadow && item.node.tagName.includes('-')) addHost(item.node);
        if (shadow) {
          if (discoverRoots && !observers.has(shadow)) observeRoot(shadow);
          scanTree(shadow, budget, baseline, introduced, discoverRoots);
        }
      }
      if (item.depth >= MAX_SCAN_DEPTH) {
        if (item.node.childNodes.length > 0) limited = true;
        continue;
      }
      const limit = Math.min(item.node.childNodes.length, 96);
      if (item.node.childNodes.length > limit) limited = true;
      for (let index = limit - 1; index >= 0; index -= 1) {
        const child = item.node.childNodes.item(index);
        if (child) stack.push({ node: child, depth: item.depth + 1 });
      }
    }
    if (budget.left <= 0 && stack.length > 0) limited = true;
    if (limited) emitDropped('notification.nodes');
  };

  function regionAncestor(node: Node): Element | null {
    let current: Node | null = node;
    let depth = 0;
    while (current && depth < MAX_SCAN_DEPTH) {
      if (current instanceof Element && notificationKind(current)) return current;
      if (current instanceof Element && regionSnapshots.has(current)) return current;
      if (current.parentNode) current = current.parentNode;
      else if (current instanceof ShadowRoot) current = current.host;
      else current = null;
      depth += 1;
    }
    return null;
  }

  function addRegionsInside(targets: Map<Element, Element[]>, affected: Set<Element>): void {
    if (!targets.size) return;
    // Один подъём от каждого региона через границы shadow DOM. Порядок событий
    // остаётся прежним: сначала по мутациям предков, затем по порядку регионов.
    for (const region of regionSnapshots.keys()) {
      if (affected.has(region)) continue;
      let current: Element | null = region;
      for (let depth = 0; current && depth < MAX_SCAN_DEPTH; depth += 1) {
        targets.get(current)?.push(region);
        current = parentElementAcrossShadow(current);
      }
    }
    for (const regions of targets.values()) for (const region of regions) affected.add(region);
  }

  function queuePendingSubtree(node: Node): void {
    if (pendingSubtreeSet.has(node)) return;
    if (pendingSubtrees.length >= MAX_PENDING_SUBTREES) {
      emitDropped('notification.pending');
      return;
    }
    pendingSubtreeSet.add(node);
    pendingSubtrees.push(node);
  }

  function refreshTrackedRegions(): void {
    for (const element of regionSnapshots.keys()) {
      if (!element.isConnected || !notificationKind(element)) {
        regionSnapshots.delete(element);
        continue;
      }
      const current = readText(element);
      regionSnapshots.set(element, { source: current.value, truncated: current.truncated, visible: notificationVisibility(element) });
    }
    baselineRefreshPending = false;
  }

  function processRecords(records: readonly MutationRecord[]): void {
    const now = Date.now();
    const introduced = new Set<Element>();
    const affected = new Set<Element>();
    const visibilityTargets = new Map<Element, Element[]>();
    const budget: ScanBudget = { left: MAX_NODES_PER_DRAIN };
    const step = relevantStep(now);
    const recordLimit = Math.min(records.length, MAX_RECORDS_PER_DRAIN);
    if (records.length > recordLimit) {
      emitDropped('notification.records', records.length - recordLimit, step?.id ?? null);
      baselineRefreshPending = true;
    }
    for (let index = 0; index < recordLimit; index += 1) {
      const record = records[index];
      if (!record) continue;
      const ancestor = regionAncestor(record.target);
      if (ancestor) affected.add(ancestor);
      if (record.type === 'attributes' && record.target instanceof Element) {
        if (notificationKind(record.target) || regionSnapshots.has(record.target)) affected.add(record.target);
        if (['aria-hidden', 'hidden', 'style', 'class'].includes(record.attributeName ?? '')
          && (record.target.childElementCount > 0 || record.target.shadowRoot) && !visibilityTargets.has(record.target)) {
          visibilityTargets.set(record.target, []);
        }
      }
      if (record.type === 'childList') {
        for (const node of record.addedNodes) {
          // Изменённый текст уже учтён через ancestor. Новые регионы и shadow-корни содержат только элементы.
          if (node.nodeType !== Node.ELEMENT_NODE) continue;
          if (budget.left <= 0) {
            emitDropped('notification.nodes', 1, relevantStep(now)?.id);
            break;
          }
          if (step) scanTree(node, budget, false, introduced, true);
          else queuePendingSubtree(node);
        }
        for (const node of record.removedNodes) {
          if (!step || node.nodeType !== Node.ELEMENT_NODE) continue;
          if (budget.left <= 0) {
            emitDropped('notification.nodes', 1, step.id);
            break;
          }
          const removed = new Set<Element>();
          scanTree(node, budget, false, removed, false);
          for (const element of removed) if (regionSnapshots.has(element)) affected.add(element);
        }
      }
    }
    addRegionsInside(visibilityTargets, affected);
    for (const element of introduced) affected.add(element);
    for (const element of affected) {
      const isIntroduced = introduced.has(element);
      const prior = regionSnapshots.get(element);
      evaluateRegion(element, isIntroduced || !prior);
    }
    for (const region of regionSnapshots.keys()) if (!region.isConnected) regionSnapshots.delete(region);
    if (baselineRefreshPending && step) refreshTrackedRegions();
  }

  function cleanupDetachedRoots(): void {
    if (observers.size <= 1) return;
    for (const [root, observer] of observers) {
      if (!(root instanceof ShadowRoot) || root.host.isConnected) continue;
      const records = observer.takeRecords();
      if (records.length > 0) processRecords(records);
      observer.disconnect();
      observers.delete(root);
    }
  }

  const drainQueuedRecords = (reportTiming = false): boolean => {
    const started = reportTiming ? monotonicNow() : 0;
    let didWork = false;
    for (const observer of observers.values()) {
      const records = observer.takeRecords();
      if (records.length === 0) continue;
      didWork = true;
      processRecords(records);
    }
    if (didWork) {
      cleanupDetachedRoots();
      flushDropped();
      if (reportTiming) {
        try {
          options.onHandler(Math.max(0, monotonicNow() - started));
        } catch {
          // Ошибка метрики не влияет на остановку захвата.
        }
      }
    }
    return didWork;
  };

  const discoverLateRoots = (): void => {
    const budget: ScanBudget = { left: MAX_TRACKED_NODES };
    for (const host of waitingHosts) {
      if (budget.left <= 0) {
        emitDropped('notification.nodes');
        break;
      }
      budget.left -= 1;
      if (!host.isConnected) { waitingHosts.delete(host); continue; }
      const shadow = host.shadowRoot;
      if (shadow) waitingHosts.delete(host);
      if (shadow && !observers.has(shadow)) {
        const introduced = new Set<Element>();
        observeRoot(shadow);
        scanTree(shadow, budget, true, introduced, true);
      }
    }
  };

  const scanPendingSubtrees = (): void => {
    if (pendingSubtrees.length === 0) return;
    const pending = pendingSubtrees.splice(0, pendingSubtrees.length);
    pendingSubtreeSet.clear();
    const budget: ScanBudget = { left: MAX_NODES_PER_DRAIN };
    for (const node of pending) {
      if (!node.isConnected) continue;
      if (budget.left <= 0) {
        emitDropped('notification.nodes');
        break;
      }
      scanTree(node, budget, true, new Set<Element>(), true);
    }
  };

  observeRoot(document);
  const initialBudget: ScanBudget = { left: MAX_INITIAL_NODES };
  scanTree(document, initialBudget, true, new Set<Element>(), true);
  if (!Observer) emitDropped('notification.observer');
  flushDropped();

  return {
    beforeAction() {
      if (!active) return;
      drainQueuedRecords();
      if (baselineRefreshPending) refreshTrackedRegions();
      if (pendingSubtrees.length) scanPendingSubtrees();
      if (waitingHosts.size) discoverLateRoots();
      if (pendingDrops.size) flushDropped();
    },
    setStep(id) {
      if (active) currentStep = { id, at: Date.now() };
    },
    stop() {
      if (!active) return;
      drainQueuedRecords(true);
      active = false;
      for (const observer of observers.values()) observer.disconnect();
      observers.clear();
      regionSnapshots.clear();
      waitingHosts.clear();
      pendingSubtrees.length = 0;
      pendingSubtreeSet.clear();
      flushDropped();
    },
  };
}
