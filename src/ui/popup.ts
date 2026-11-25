import { CONTROL_CHANNEL } from '../capture/protocol.js';
import { isElementFingerprint } from '../schema/events.js';
import type { TraceEvent } from '../schema/events.js';
import type { Recording } from '../extension/recording.js';

interface Status {
  state: Recording | null;
  sessions: TraceEvent[];
  effects: TraceEvent[];
  encryption: boolean;
}

interface Reference { ref: string; type: string; class: string; len: number; path: string; }
interface Reply<T> { ok: boolean; value?: T; error?: string; }

function byId<T extends HTMLElement>(id: string): T {
  const element = document.getElementById(id);
  if (!element) throw new Error('Элемент интерфейса не найден.');
  return element as T;
}

const ui = {
  status: byId<HTMLElement>('status'), message: byId<HTMLElement>('message'),
  start: byId<HTMLFormElement>('start-form'), goal: byId<HTMLInputElement>('goal'), retry: byId<HTMLButtonElement>('retry'),
  recording: byId<HTMLElement>('recording'), current: byId<HTMLElement>('current-goal'),
  pause: byId<HTMLButtonElement>('pause'), stop: byId<HTMLButtonElement>('stop'),
  markForm: byId<HTMLFormElement>('mark-form'), mark: byId<HTMLInputElement>('mark'),
  screenshot: byId<HTMLButtonElement>('screenshot'), har: byId<HTMLButtonElement>('har'),
  effectSection: byId<HTMLElement>('effects-section'), effects: byId<HTMLUListElement>('effects'),
  exports: byId<HTMLElement>('exports'), session: byId<HTMLSelectElement>('session'), compare: byId<HTMLSelectElement>('compare'),
  save: byId<HTMLButtonElement>('export'), private: byId<HTMLDetailsElement>('private'), reference: byId<HTMLSelectElement>('reference'),
  reveal: byId<HTMLButtonElement>('reveal'), purge: byId<HTMLButtonElement>('purge'), encrypt: byId<HTMLInputElement>('encrypt'),
};

let status: Status | null = null;
let busy = false;
let refreshInFlight: Promise<void> | null = null;
let historyKey = '';
let effectsKey = '';
let referenceSession = '';
let timer = 0;

async function request<T>(op: string, fields: Record<string, unknown> = {}): Promise<T> {
  const reply = await chrome.runtime.sendMessage({ channel: CONTROL_CHANNEL, op, ...fields }) as Reply<T> | undefined;
  if (!reply?.ok) throw new Error(reply?.error ?? 'Связь с воркером прервана.');
  return reply.value as T;
}

function announce(text: string, error = false): void {
  ui.message.textContent = text;
  ui.message.dataset.error = String(error);
}

function sessionLabel(session: TraceEvent): string {
  const goal = typeof session.data.goal === 'string' && session.data.goal ? session.data.goal : 'Запись';
  return 'Попытка ' + session.take + ' · ' + goal + ' · ' + new Date(session.ts).toLocaleString('ru-RU');
}

function history(): TraceEvent[] {
  return status?.sessions.filter((event) => event.session !== status?.state?.session) ?? [];
}

function compareChoices(): void {
  const selected = ui.compare.value;
  const base = history().find((event) => event.session === ui.session.value);
  const comparable = history().filter((event) => event.process === base?.process && event.session !== base.session);
  ui.compare.replaceChildren(new Option('Одна попытка', ''), ...comparable.map((event) => new Option(sessionLabel(event), event.session)));
  if (comparable.some((event) => event.session === selected)) ui.compare.value = selected;
  ui.compare.disabled = busy || !comparable.length;
}

function updateHistory(): void {
  const sessions = history();
  const key = sessions.map((event) => event.session).join('|');
  if (key === historyKey) return;
  historyKey = key;
  const selected = ui.session.value;
  ui.session.replaceChildren(...sessions.map((event) => new Option(sessionLabel(event), event.session)));
  if (sessions.some((event) => event.session === selected)) ui.session.value = selected;
  compareChoices();
}

function updateEffects(): void {
  const effects = status?.effects ?? [];
  ui.effectSection.hidden = effects.length === 0;
  const key = effects.map((event) => event.id).join('|');
  if (key === effectsKey) return;
  effectsKey = key;
  ui.effects.replaceChildren(...effects.map((event) => {
    const item = document.createElement('li');
    const name = document.createElement('span');
    const target = event.data.element;
    name.textContent = isElementFingerprint(target) ? target.name || target.text || target.path
      : typeof event.data.url === 'string' ? new URL(event.data.url).pathname : 'Изменение';
    const confirm = document.createElement('button');
    confirm.textContent = 'Подтвердить';
    confirm.addEventListener('click', () => { void perform(async () => { await request('confirm', { id: event.id }); }); });
    item.append(name, confirm);
    return item;
  }));
}

function render(): void {
  const state = status?.state;
  const writing = state?.mode === 'recording';
  const stopping = state?.mode === 'stopping';
  ui.status.textContent = !status ? 'Подключение…' : writing ? 'Пишет' : state?.mode === 'paused' ? 'На паузе' : stopping ? 'Сохраняю запись…' : 'Готово';
  ui.status.dataset.writing = String(writing);
  ui.start.hidden = Boolean(state);
  ui.recording.hidden = !state;
  ui.current.textContent = state?.goal ?? '';
  ui.current.hidden = !state?.goal;
  ui.pause.textContent = state?.mode === 'paused' ? 'Продолжить' : 'Пауза';
  ui.har.textContent = state?.debuggerTab ? 'Отключить HAR' : 'Подключить HAR';
  updateHistory();
  updateEffects();
  ui.exports.hidden = history().length === 0;
  for (const item of ui.start.querySelectorAll('input, button')) {
    (item as HTMLInputElement | HTMLButtonElement).disabled = busy || !status;
  }
  ui.retry.disabled ||= !ui.session.value;
  ui.pause.disabled = busy || stopping;
  ui.stop.disabled = busy || stopping;
  ui.mark.disabled = busy || stopping;
  ui.screenshot.disabled = busy || !writing || state.disabled.includes('screenshots');
  ui.har.disabled = busy || !writing;
  ui.save.disabled = busy || !ui.session.value;
  ui.purge.disabled = ui.save.disabled;
  ui.reveal.disabled = ui.save.disabled || !ui.reference.value;
  ui.session.disabled = busy;
  ui.compare.disabled = busy || ui.compare.options.length < 2;
  ui.reference.disabled = busy;
  ui.encrypt.disabled = busy || !status;
  if (status) ui.encrypt.checked = status.encryption;
  for (const button of ui.effects.querySelectorAll('button')) button.disabled = busy;
}

function refresh(): Promise<void> {
  if (refreshInFlight) return refreshInFlight;
  refreshInFlight = request<Status>('status').then((result) => { status = result; render(); }).finally(() => { refreshInFlight = null; });
  return refreshInFlight;
}

async function perform(action: () => Promise<void>): Promise<void> {
  if (busy) return;
  busy = true;
  announce('');
  render();
  try { await action(); await refreshInFlight; await refresh(); }
  catch (error) { announce(error instanceof Error ? error.message : 'Операция прервана.', true); }
  finally { busy = false; render(); }
}

async function loadReferences(force = false): Promise<void> {
  const session = ui.session.value;
  if (!ui.private.open || !session || (!force && referenceSession === session)) return;
  referenceSession = session;
  ui.reference.replaceChildren(new Option('Выберите значение', ''));
  try {
    const refs = await request<Reference[]>('references', { session });
    if (ui.session.value !== session) return;
    const options = refs.map((ref) => new Option(ref.type + ' · ' + ref.path + ' · ' + ref.class + ' · ' + ref.len + ' симв. · ' + ref.ref.slice(-6), ref.ref));
    ui.reference.append(...options);
  } catch (error) {
    referenceSession = '';
    announce(error instanceof Error ? error.message : 'Список значений недоступен.', true);
  }
  render();
}

async function saveArchive(reference?: string): Promise<void> {
  const sessions = [ui.session.value, ui.compare.value].filter(Boolean);
  const data = reference ? { sessions, reference, disclose: true } : { sessions };
  const answer = await request<{ id: number; bytes: number; format?: 'bundle' | 'journal' }>('export', data);
  const message = answer.format === 'journal' ? 'Скачивается ZIP с журналом записи' : 'Загрузка начата';
  announce(message + ' · ' + answer.bytes.toLocaleString('ru-RU') + ' байт');
}

ui.start.addEventListener('submit', (event) => {
  event.preventDefault();
  void perform(async () => { await request('start', { goal: ui.goal.value.trim() }); });
});
ui.retry.addEventListener('click', () => {
  const previous = history().find((event) => event.session === ui.session.value);
  if (previous) void perform(async () => { await request('start', { goal: ui.goal.value.trim() || previous.data.goal || '', process: previous.process }); });
});
ui.pause.addEventListener('click', () => {
  void perform(async () => { await request(status?.state?.mode === 'paused' ? 'resume' : 'pause'); });
});
ui.stop.addEventListener('click', () => { void perform(async () => { await request('stop'); }); });
ui.markForm.addEventListener('submit', (event) => {
  event.preventDefault();
  void perform(async () => { await request('mark', { text: ui.mark.value.trim() }); ui.mark.value = ''; });
});
ui.har.addEventListener('click', () => {
  void perform(async () => { await request('debugger', { enabled: !status?.state?.debuggerTab }); });
});
ui.screenshot.addEventListener('click', () => {
  void perform(async () => { await request('screenshot'); announce('Снимок сохранён'); });
});
ui.session.addEventListener('change', () => { compareChoices(); void loadReferences(); render(); });
ui.private.addEventListener('toggle', () => { void loadReferences(); });
ui.reference.addEventListener('change', render);
ui.save.addEventListener('click', () => { void perform(() => saveArchive()); });
ui.reveal.addEventListener('click', () => {
  const reference = ui.reference.value;
  if (reference && window.confirm('Добавить выбранное сырое значение в ZIP? Разрешение будет записано в журнал.')) {
    void perform(() => saveArchive(reference));
  }
});
ui.purge.addEventListener('click', () => {
  const session = ui.session.value;
  if (session && window.confirm('Удалить сырые значения этой попытки? Журнал сохранит метаданные и связи.')) {
    void perform(async () => {
      const count = await request<number>('purge', { session });
      await loadReferences(true);
      announce('Удалено сырых значений · ' + count.toLocaleString('ru-RU'));
    });
  }
});
ui.encrypt.addEventListener('change', () => {
  const enabled = ui.encrypt.checked;
  void perform(async () => { await request('encryption', { enabled }); });
});

function updatePolling(): void {
  if (timer) clearInterval(timer);
  timer = 0;
  if (document.visibilityState !== 'visible') return;
  const poll = (): void => {
    if (!busy) void refresh().catch((error: unknown) => announce(error instanceof Error ? error.message : 'Статус недоступен.', true));
  };
  poll();
  timer = window.setInterval(poll, 1500);
}

render();
document.addEventListener('visibilitychange', updatePolling);
updatePolling();
