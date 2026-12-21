import { uuidv7 } from '../../core/ids.js';
import { classifyValue } from '../../core/privacy.js';
import type { ElementFingerprint, EventOrigin, JsonObject } from '../../schema/events.js';
import type { DomCaptureOptions, LocalValue } from '../protocol.js';
import { safeText, safeUrl } from '../privacy.js';
import { fingerprintReader } from './fingerprint.js';
import {
  createDropBag,
  capUtf8,
  emitRecord,
  eventElement,
  isContentEditableElement,
  isEditableElement,
  makeLocalValue,
  privacyTarget,
  safeMetadataText,
  shortOrigin,
  type DropBag,
} from './shared.js';
import { diffState, stateSnapshotReader, type StateSnapshot } from './state.js';
import { startNotificationCapture } from './notifications.js';

const STATE_SETTLE_MS = 180;
const STATE_IDLE_TIMEOUT_MS = 1000;
const MAX_PENDING_STATE = 8;

interface BeforeInputInfo {
  readonly inputType: string;
  readonly data: string | null;
  readonly isComposing: boolean;
  readonly password: boolean;
  readonly before: StateSnapshot;
}

interface PendingState {
  actionId: string;
  readonly target: Element | null;
  readonly before: StateSnapshot;
  readonly startedAt: number;
  lastAt: number;
  coalesced: number;
  timer: ReturnType<typeof setTimeout> | null;
  idleId: number | null;
  fallback: ReturnType<typeof setTimeout> | null;
}

interface IdleDeadlineLike {
  readonly didTimeout: boolean;
  timeRemaining(): number;
}

function effectiveElement(element: Element | null): Element | null {
  if (!element || !isContentEditableElement(element)) return element;
  let host = element;
  let parent = host.parentElement;
  while (parent && isContentEditableElement(parent)) {
    host = parent;
    parent = host.parentElement;
  }
  return host;
}

function actionElement(event: Event): Element | null {
  const path = typeof event.composedPath === 'function' ? event.composedPath() : [];
  let fallback: Element | null = null;
  for (const item of path) {
    if (!(item instanceof Element)) continue;
    fallback ??= item;
    const tag = item.tagName.toLowerCase();
    if (['a', 'button', 'input', 'select', 'textarea', 'summary'].includes(tag)
      || ['button', 'link', 'menuitem', 'tab'].includes(item.getAttribute('role') ?? '')) return item;
  }
  return fallback ?? eventElement(event);
}

function inputTypeOf(event: Event): string {
  const inputEvent = event as InputEvent;
  return safeMetadataText(typeof inputEvent.inputType === 'string' ? inputEvent.inputType : '', 64) ?? 'unknown';
}

function readEditableValue(element: Element): string {
  const tag = element.tagName.toLowerCase();
  if (tag === 'input') return (element as HTMLInputElement).value;
  if (tag === 'textarea') return (element as HTMLTextAreaElement).value;
  if (isContentEditableElement(element)) {
    // У текстового узла нет разметки строк. В редакторе блоки и <br> добавляют видимые переносы.
    return element instanceof HTMLElement && element.childElementCount > 0 ? element.innerText : element.textContent ?? '';
  }
  return '';
}

function fieldOrigin(event: Event, inputType: string): EventOrigin {
  if (inputType.startsWith('insertFromPaste')) return shortOrigin('clipboard');
  if (event.isTrusted === false) return shortOrigin('unknown');
  if (inputType === 'insertReplacementText') return shortOrigin('autofill');
  return shortOrigin('typed');
}

function selectedText(element: Element, password: boolean): string {
  if (password) return '';
  const tag = element.tagName.toLowerCase();
  if (tag === 'input' || tag === 'textarea') {
    const field = element as HTMLInputElement | HTMLTextAreaElement;
    const start = field.selectionStart;
    const end = field.selectionEnd;
    return start !== null && end !== null ? field.value.slice(start, end) : '';
  }
  return element.ownerDocument.defaultView?.getSelection()?.toString() ?? '';
}

function fileList(input: FileList | null): File[] {
  if (!input) return [];
  const files: File[] = [];
  for (let index = 0; index < Math.min(input.length, 20); index += 1) {
    const file = input.item(index);
    if (file) files.push(file);
  }
  return files;
}

function rangeLimits(input: HTMLInputElement): JsonObject {
  const number = (attribute: string, fallback: number): number => {
    const parsed = Number(attribute);
    return /^-?(?:\d+(?:\.\d+)?|\.\d+)(?:e[+-]?\d+)?$/i.test(attribute) && Number.isFinite(parsed) ? parsed : fallback;
  };
  const step = number(input.step, 1);
  return { min: number(input.min, 0), max: number(input.max, 100), step: input.step.toLowerCase() === 'any' ? 'any' : step > 0 ? step : 1 };
}

function addFileValues(
  files: File[],
  data: JsonObject,
  dropped: DropBag,
  element: Element,
): LocalValue[] {
  const privacy = privacyTarget(element);
  const values: LocalValue[] = [];
  const fileData = files.map((file, index) => {
    const nameIsSafe = file.name.length <= 96 && classifyValue(file.name).class === 'plain';
    values.push(makeLocalValue({
      raw: file.name,
      path: ['files', String(index), 'name'],
      origin: shortOrigin('typed'),
      context: { surface: 'field', name: 'file_name' },
      ...(!nameIsSafe ? { retainRaw: false } : {}),
    }, dropped));
    if (!nameIsSafe) dropped.add('privacy.metadata');
    return {
      name: null,
      size: Number.isFinite(file.size) ? Math.max(0, file.size) : 0,
      type: safeMetadataText(file.type, 96, dropped),
      last_modified: Number.isFinite(file.lastModified) ? Math.max(0, file.lastModified) : 0,
    };
  });
  data.files = fileData;
  if (privacy.password) data.privacy = { password: true };
  return values;
}

function safeSelectionOrigin(): EventOrigin {
  return shortOrigin('select');
}

/** Подключает пассивный DOM захват в isolated world и возвращает функцию очистки. */
export function startDomCapture(options: DomCaptureOptions): () => void {
  if (typeof document === 'undefined') return () => undefined;
  const doc = document;
  let active = true;
  const beforeInputs = new WeakMap<Element, BeforeInputInfo>();
  const fieldPrivacy = new WeakMap<Element, ReturnType<typeof privacyTarget>>();
  const fingerprints = fingerprintReader(doc, options);
  const snapshotBefore = stateSnapshotReader(doc, fingerprints.revision);
  const pendingStates = new Set<PendingState>();
  const inputStates = new WeakMap<Element, PendingState>();
  const cleanup: Array<() => void> = [];
  const notifications = startNotificationCapture(doc, options);
  let rangeGesture: { target: HTMLInputElement; pointer: number; change: string | null } | null = null;
  const onPointerDown = (event: PointerEvent): void => {
    const target = eventElement(event);
    rangeGesture = event.isTrusted && target instanceof HTMLInputElement && target.type === 'range'
      ? { target, pointer: event.pointerId, change: null } : null;
  };
  const cancelGesture = (): void => { rangeGesture = null; };
  doc.addEventListener('pointerdown', onPointerDown, { capture: true, passive: true });
  doc.addEventListener('pointercancel', cancelGesture, { capture: true, passive: true });
  cleanup.push(() => doc.removeEventListener('pointerdown', onPointerDown, true), () => doc.removeEventListener('pointercancel', cancelGesture, true));

  const emitActionRecord = (type: string, data: JsonObject, values?: LocalValue[]): string => {
    const id = emitRecord(options, type, data, values);
    notifications.setStep(id);
    return id;
  };

  const emitDropped = (count: number, kind: string): void => {
    if (count <= 0) return;
    options.emit({ id: uuidv7(), ts: Date.now(), type: 'dropped', data: { count, kind } });
  };

  const emitState = (pending: PendingState): void => {
    if (!active) return;
    const dropped = createDropBag(options.emit);
    const after = snapshotBefore(pending.target, dropped);
    const elapsed = Date.now() - pending.lastAt;
    const data = diffState(pending.actionId, pending.before, after, elapsed, dropped);
    emitRecord(options, 'state', data as unknown as JsonObject);
    if (pending.coalesced) dropped.add('state.coalesced', pending.coalesced);
    dropped.flush();
  };

  const settleState = (pending: PendingState): void => {
    if (!active) return;
    pendingStates.delete(pending);
    if (pending.target && inputStates.get(pending.target) === pending) inputStates.delete(pending.target);
    pending.timer = null;
    pending.idleId = null;
    pending.fallback = null;
    emitState(pending);
  };

  const cancelState = (pending: PendingState): void => {
    if (pending.timer !== null) clearTimeout(pending.timer);
    if (pending.fallback !== null) clearTimeout(pending.fallback);
    if (pending.idleId !== null) doc.defaultView?.cancelIdleCallback?.(pending.idleId);
    pending.timer = null;
    pending.idleId = null;
    pending.fallback = null;
  };

  const armState = (pending: PendingState): void => {
    pending.timer = setTimeout(() => {
      pending.timer = null;
      if (!active) return;
      const win = doc.defaultView;
      if (win?.requestIdleCallback) {
        pending.idleId = win.requestIdleCallback(() => settleState(pending), { timeout: STATE_IDLE_TIMEOUT_MS });
      } else {
        pending.fallback = setTimeout(() => settleState(pending), 0);
      }
    }, STATE_SETTLE_MS);
  };

  const scheduleState = (actionId: string, target: Element | null, before: StateSnapshot, input = false): void => {
    const now = Date.now();
    const prior = input && target ? inputStates.get(target) : undefined;
    if (prior && now - prior.startedAt < 800) {
      cancelState(prior);
      prior.actionId = actionId;
      prior.lastAt = now;
      prior.coalesced += 1;
      armState(prior);
      return;
    }
    if (pendingStates.size >= MAX_PENDING_STATE) {
      emitDropped(1, 'state.skipped');
      return;
    }
    const pending: PendingState = { actionId, target, before, startedAt: now, lastAt: now, coalesced: 0, timer: null, idleId: null, fallback: null };
    pendingStates.add(pending);
    if (input && target) inputStates.set(target, pending);
    armState(pending);
  };

  const inputBaseline = (target: Element, dropped: DropBag): StateSnapshot => {
    const prior = inputStates.get(target);
    return prior && Date.now() - prior.startedAt < 800 ? prior.before : snapshotBefore(target, dropped);
  };

  const addListener = (type: string, handler: (event: Event) => void): void => {
    const listener: EventListener = (event) => {
      const started = performance.now();
      try {
        if (active) {
          notifications.beforeAction();
          handler(event);
        }
      } catch {
        emitDropped(1, 'capture.handler-error');
      } finally {
        try {
          options.onHandler(Math.max(0, performance.now() - started));
        } catch {
          // Сбой измерителя не должен прерывать действие страницы.
        }
      }
    };
    doc.addEventListener(type, listener, { capture: true, passive: true });
    cleanup.push(() => doc.removeEventListener(type, listener, true));
  };

  addListener('click', (event) => {
    const target = actionElement(event) ?? doc.activeElement ?? doc.documentElement;
    const dropped = createDropBag(options.emit);
    const before = snapshotBefore(target, dropped);
    const data: JsonObject = { button: (event as MouseEvent).button, detail: (event as MouseEvent).detail };
    if (rangeGesture?.change && rangeGesture.target === target && event.isTrusted && (event as MouseEvent).detail > 0
      && (!(event instanceof PointerEvent) || event.pointerId === rangeGesture.pointer)) data.range_change = rangeGesture.change;
    rangeGesture = null;
    if (target) data.element = fingerprints.read(target, dropped);
    const id = emitActionRecord('click', data, undefined);
    dropped.flush();
    scheduleState(id, target, before);
  });

  addListener('beforeinput', (event) => {
    const target = effectiveElement(eventElement(event));
    if (!target || !isEditableElement(target)) return;
    const dropped = createDropBag(options.emit);
    const privacy = privacyTarget(target, fieldPrivacy);
    const before = inputBaseline(target, dropped);
    const inputEvent = event as InputEvent;
    let data: string | null = null;
    if (privacy.password) {
      dropped.add('privacy.password');
    } else if (typeof inputEvent.data === 'string') {
      data = inputEvent.data;
    }
    const info: BeforeInputInfo = {
      inputType: inputTypeOf(event),
      data,
      isComposing: Boolean(inputEvent.isComposing),
      password: privacy.password,
      before,
    };
    beforeInputs.set(target, info);
    dropped.flush();
  });

  addListener('input', (event) => {
    const target = effectiveElement(eventElement(event));
    if (!target || !isEditableElement(target)) return;
    const tag = target.tagName.toLowerCase();
    if (tag === 'select' || (tag === 'input' && (target as HTMLInputElement).type.toLowerCase() === 'file')) return;
    const dropped = createDropBag(options.emit);
    const privacy = privacyTarget(target, fieldPrivacy);
    const cached = beforeInputs.get(target);
    beforeInputs.delete(target);
    const inputType = cached?.inputType ?? inputTypeOf(event);
    const values: LocalValue[] = [];
    const data: JsonObject = {
      value: null,
      inputType,
      beforeinput: cached ? { inputType: cached.inputType, data: null, isComposing: cached.isComposing } : { inputType, data: null, isComposing: (event as InputEvent).isComposing ?? false },
    };
    if (privacy.password || cached?.password) {
      data.privacy = { password: true };
      const context = { ...privacy.context, inputType: 'password' };
      values.push(makeLocalValue({ raw: '', path: ['value'], origin: fieldOrigin(event, inputType), context, retainRaw: false }, dropped));
      dropped.add('privacy.password');
      if (cached?.password) dropped.add('privacy.password');
    } else {
      const raw = readEditableValue(target);
      const { value, truncated } = capUtf8(raw);
      data.value_truncated = truncated;
      if (truncated) {
        dropped.add('value.truncated');
      }
      values.push(makeLocalValue({ raw: value, path: ['value'], origin: fieldOrigin(event, inputType), context: privacy.context,
        ...(truncated ? { retainRaw: false } : {}) }, dropped));
      if (cached?.data !== null && cached?.data !== undefined) {
        values.push(makeLocalValue({ raw: cached.data, path: ['beforeinput', 'data'], origin: fieldOrigin(event, inputType), context: { ...privacy.context, inputType } }, dropped));
      }
    }
    const before = cached?.before ?? inputBaseline(target, dropped);
    if (target) data.element = fingerprints.read(target, dropped);
    const id = emitActionRecord('input', data, values);
    dropped.flush();
    scheduleState(id, target, before, true);
  });

  addListener('change', (event) => {
    const target = eventElement(event);
    if (target instanceof HTMLInputElement && target.type === 'file') {
      handleUpload(target, target.files);
      return;
    }
    const range = target instanceof HTMLInputElement && target.type === 'range' ? target : null;
    if (!target || (!range && !(target instanceof HTMLSelectElement))) return;
    const dropped = createDropBag(options.emit);
    const before = snapshotBefore(target, dropped);
    const privacy = privacyTarget(target);
    const values: LocalValue[] = [];
    const data: JsonObject = range ? { value: null, range: rangeLimits(range) } : { value: null, selected_count: 0 };
    if (privacy.password) {
      data.privacy = { password: true };
      values.push(makeLocalValue({ raw: '', path: ['value'], origin: shortOrigin('select'), context: privacy.context, retainRaw: false }, dropped));
      dropped.add('privacy.password');
    } else if (range) {
      values.push(makeLocalValue({ raw: range.value, path: ['value'], origin: shortOrigin('select'), context: privacy.context }, dropped));
    } else {
      const select = target as HTMLSelectElement;
      const selected = Array.from(select.selectedOptions).slice(0, 50).map((option) => option.value);
      data.selected_count = selected.length;
      values.push(makeLocalValue({ raw: selected.join('\n'), path: ['value'], origin: shortOrigin('select'), context: privacy.context }, dropped));
      if (select.selectedOptions.length > selected.length) dropped.add('select.truncated', select.selectedOptions.length - selected.length);
    }
    data.element = fingerprints.read(target, dropped);
    const id = emitActionRecord('select', data, values);
    if (rangeGesture && rangeGesture.target === range && event.isTrusted) rangeGesture.change = id;
    dropped.flush();
    scheduleState(id, target, before);
  });

  addListener('select', (event) => {
    const target = effectiveElement(eventElement(event));
    if (!target || !isEditableElement(target) || target.tagName.toLowerCase() === 'select') return;
    const dropped = createDropBag(options.emit);
    const privacy = privacyTarget(target);
    const raw = selectedText(target, privacy.password);
    const values = [makeLocalValue({ raw, path: ['value'], origin: safeSelectionOrigin(), context: privacy.context, ...(privacy.password ? { retainRaw: false } : {}) }, dropped)];
    const data: JsonObject = { value: null, selection: { length: raw.length } };
    if (privacy.password) {
      data.privacy = { password: true };
      dropped.add('privacy.password');
    }
    data.element = fingerprints.read(target, dropped);
    emitActionRecord('select', data, values);
    dropped.flush();
  });

  addListener('keydown', (event) => {
    rangeGesture = null;
    const keyEvent = event as KeyboardEvent;
    let target = actionElement(event);
    if (!target || ['html', 'body'].includes(target.tagName.toLowerCase())) target = doc.activeElement;
    const dropped = createDropBag(options.emit);
    const schedule = ['Enter', ' ', 'Tab', 'Escape', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End', 'PageUp', 'PageDown'].includes(keyEvent.key);
    const before = schedule ? snapshotBefore(target, dropped) : null;
    target = effectiveElement(target);
    const privacy = target ? privacyTarget(target, fieldPrivacy) : null;
    const editable = target !== null && (isEditableElement(target) || doc.designMode.toLowerCase() === 'on'
      || ['textbox', 'searchbox'].includes(target.getAttribute('role') ?? ''));
    const character = keyEvent.key.length === 1 || (keyEvent.key.length === 2 && (keyEvent.key.codePointAt(0) ?? 0) > 0xffff);
    const printable = editable && character
      && ((!keyEvent.ctrlKey && !keyEvent.metaKey && !keyEvent.altKey) || keyEvent.getModifierState('AltGraph'));
    const key = privacy?.password ? '[redacted]' : printable ? '[character]' : (safeText(keyEvent.key, 32) || 'Unidentified');
    const code = privacy?.password ? '[redacted]' : printable ? '' : (safeText(keyEvent.code, 32) || '');
    const data: JsonObject = {
      key,
      code,
      alt: keyEvent.altKey,
      ctrl: keyEvent.ctrlKey,
      meta: keyEvent.metaKey,
      shift: keyEvent.shiftKey,
      repeat: keyEvent.repeat,
      location: keyEvent.location,
      isComposing: keyEvent.isComposing,
      ...(target ? { target_editable: editable } : {}),
    };
    if (privacy?.password) data.privacy = { password: true };
    else if (printable) data.printable = true;
    if (target) data.element = fingerprints.read(target, dropped);
    const id = emitActionRecord('key', data, undefined);
    dropped.flush();
    if (before) scheduleState(id, target, before);
  });

  addListener('submit', (event) => {
    const target = eventElement(event);
    if (!target) return;
    const dropped = createDropBag(options.emit);
    const before = snapshotBefore(target, dropped);
    const form = target as HTMLFormElement;
    const url = safeUrl(form.action, form.ownerDocument.baseURI);
    if (form.action && !url) dropped.add('privacy.url');
    const data: JsonObject = {
      method: safeMetadataText(form.method, 16, dropped) ?? 'get',
      action: url.length > 384 ? url.slice(0, 384) : url,
    };
    if (url.length > 384) dropped.add('metadata.truncated');
    if (target) data.element = fingerprints.read(target, dropped);
    const id = emitActionRecord('submit', data, undefined);
    dropped.flush();
    scheduleState(id, target, before);
  });

  addListener('copy', (event) => handleClipboard(event, 'clipboard.copy'));
  addListener('cut', (event) => handleClipboard(event, 'clipboard.cut'));
  addListener('paste', (event) => handleClipboard(event, 'clipboard.paste'));

  function handleClipboard(event: Event, type: 'clipboard.copy' | 'clipboard.cut' | 'clipboard.paste'): void {
    let target = eventElement(event);
    if (!target || ['html', 'body'].includes(target.tagName.toLowerCase())) target = doc.activeElement;
    const dropped = createDropBag(options.emit);
    const before = snapshotBefore(target, dropped);
    const privacy = target ? privacyTarget(target) : null;
    let raw = '';
    if (privacy?.password) {
      dropped.add('privacy.password');
    } else if (type === 'clipboard.paste') {
      try {
        raw = (event as ClipboardEvent).clipboardData?.getData('text/plain') ?? '';
      } catch {
        dropped.add('clipboard.unavailable');
      }
    } else if (target) {
      raw = selectedText(target, false);
      if (!raw) raw = target.ownerDocument.defaultView?.getSelection()?.toString() ?? '';
    }
    const values = [makeLocalValue({
      raw,
      path: ['value'],
      origin: shortOrigin('clipboard'),
      context: { ...privacy?.context, surface: 'clipboard' },
      ...(privacy?.password ? { retainRaw: false } : {}),
    }, dropped)];
    const data: JsonObject = { value: null };
    if (privacy?.password) data.privacy = { password: true };
    if (target) data.element = fingerprints.read(target, dropped);
    const id = emitActionRecord(type, data, values);
    dropped.flush();
    scheduleState(id, target, before);
  }

  const handleComposition = (event: Event, phase: 'start' | 'update' | 'end'): void => {
    const target = effectiveElement(eventElement(event));
    if (!target || !isEditableElement(target)) return;
    const dropped = createDropBag(options.emit);
    const before = snapshotBefore(target, dropped);
    const privacy = privacyTarget(target);
    const compositionEvent = event as CompositionEvent;
    const values: LocalValue[] = [];
    const data: JsonObject = { phase, data: null, isComposing: phase !== 'end' };
    if (privacy.password) {
      data.privacy = { password: true };
      dropped.add('privacy.password');
    } else if (compositionEvent.data) {
      values.push(makeLocalValue({ raw: compositionEvent.data, path: ['data'], origin: shortOrigin('typed'), context: privacy.context }, dropped));
    }
    if (target) data.element = fingerprints.read(target, dropped);
    const id = emitActionRecord('composition', data, values);
    dropped.flush();
    scheduleState(id, target, before);
  };

  addListener('compositionstart', (event) => handleComposition(event, 'start'));
  addListener('compositionupdate', (event) => handleComposition(event, 'update'));
  addListener('compositionend', (event) => handleComposition(event, 'end'));

  function handleUpload(element: Element, list: FileList | null, prior?: { before: StateSnapshot; fingerprint: ElementFingerprint }): void {
    const dropped = createDropBag(options.emit);
    const before = prior?.before ?? snapshotBefore(element, dropped);
    const count = list?.length ?? 0;
    const data: JsonObject = { files: [], file_count: count, element: prior?.fingerprint ?? fingerprints.read(element, dropped) };
    const files = fileList(list);
    const values = addFileValues(files, data, dropped, element);
    if (count > files.length) dropped.add('upload.truncated', count - files.length);
    const id = emitActionRecord('upload', data, values);
    dropped.flush();
    scheduleState(id, element, before);
  }

  addListener('dragstart', (event) => {
    const target = actionElement(event);
    if (!target) return;
    const dropped = createDropBag(options.emit);
    const before = snapshotBefore(target, dropped);
    const transfer = (event as DragEvent).dataTransfer;
    const types = transfer ? Array.from(transfer.types).slice(0, 12).map((type) => safeMetadataText(type, 48, dropped)).filter((type): type is string => Boolean(type)) : [];
    const data: JsonObject = { phase: 'start', transfer_types: types };
    data.element = fingerprints.read(target, dropped);
    const id = emitActionRecord('drag.drop', data, undefined);
    dropped.flush();
    scheduleState(id, target, before);
  });

  addListener('drop', (event) => {
    const target = actionElement(event);
    if (!target) return;
    const dropped = createDropBag(options.emit);
    const before = snapshotBefore(target, dropped);
    const transfer = (event as DragEvent).dataTransfer;
    const types = transfer ? Array.from(transfer.types).slice(0, 12).map((type) => safeMetadataText(type, 48, dropped)).filter((type): type is string => Boolean(type)) : [];
    const data: JsonObject = { phase: 'drop', transfer_types: types };
    const fingerprint = fingerprints.read(target, dropped);
    data.element = fingerprint;
    const id = emitActionRecord('drag.drop', data, undefined);
    dropped.flush();
    scheduleState(id, target, before);
    if (transfer?.files.length) handleUpload(target, transfer.files, { before, fingerprint });
  });

  return () => {
    if (!active) return;
    active = false;
    for (const remove of cleanup) remove();
    notifications.stop();
    fingerprints.close();
    let skipped = 0;
    for (const pending of pendingStates) {
      cancelState(pending);
      skipped += pending.coalesced + 1;
    }
    if (skipped > 0) emitDropped(skipped, 'state.skipped');
    pendingStates.clear();
  };
}
