import type { LiveStatus } from '../capture/protocol.js';
import { allowsCapture } from '../capture/privacy.js';
import { RULES_VERSION } from '../derive/bundle.js';
import type { Recording } from '../extension/recording.js';
import { isElementFingerprint } from '../schema/events.js';
import type { TraceEvent } from '../schema/events.js';
import { checkDelivery, drawDelivery, saveArchive } from './downloads.js';
import {
  changeVersion, historyUI as history, loadReferences, refreshHistory, selectAttempt, selectComparison,
  searchHistory, selectedAttempt, selectedFieldRefs, setHistoryDisabled, showEarlier,
} from './history.js';
import { announce, byId, clearNotice, hint, request, setText } from './view.js';

const ui = {
  status: byId('status'), runtime: byId('runtime'), connection: byId('connection'),
  entry: byId<HTMLDetailsElement>('new-entry'), start: byId<HTMLFormElement>('start-form'),
  goal: byId<HTMLInputElement>('goal'), begin: byId<HTMLButtonElement>('start'),
  recording: byId('recording'), current: byId('current-goal'), pause: byId<HTMLButtonElement>('pause'),
  stop: byId<HTMLButtonElement>('stop'), markForm: byId<HTMLFormElement>('mark-form'),
  mark: byId<HTMLInputElement>('mark'), add: byId<HTMLButtonElement>('mark-submit'),
  screenshot: byId<HTMLButtonElement>('screenshot'), har: byId<HTMLButtonElement>('har'),
  effects: byId('effects'), encrypt: byId<HTMLInputElement>('encrypt'),
};

let live: LiveStatus | undefined;
let busy = false;
let unreachable = false;
let historyError = false;
let starting = false;
let restrictedTab = false;
let waitingForStop = false;
let pendingCompletion: Recording | undefined;
let refreshInFlight: Promise<void> | undefined;
let timer: number | undefined;
let retryAfter = 0;
let effectsKey = '';
const manifest = chrome.runtime.getManifest().version;
const time = new Intl.DateTimeFormat('ru-RU', { hour: '2-digit', minute: '2-digit' });

function incompatible(): boolean {
  return unreachable || Boolean(live && (live.runtime?.version !== manifest || live.runtime?.rules !== RULES_VERSION));
}

function renderConnection(): void {
  const runtime = unreachable ? undefined : live?.runtime;
  const detail = runtime ? ' · воркер ' + runtime.version + ' · правила ' + runtime.rules :
    live || unreachable ? ' · версия воркера и правил неизвестна' : '';
  const instructions = unreachable
    ? 'Расширение не ответило. Проверьте связь ещё раз. Если запись активна, не удаляйте расширение.'
    : incompatible()
    ? 'Перезагрузите Tracepack на странице расширений браузера. Ожидаемые правила ' + RULES_VERSION + '.'
    : '';
  setText(ui.runtime, 'Манифест ' + manifest + detail + (instructions ? '. ' + instructions : ''));
  ui.connection.hidden = !instructions && !historyError;
  setText(byId('connection-note'), instructions || (historyError ? 'Не удалось прочитать историю записей.' : ''));
}

function effectLabel(event: TraceEvent): string {
  const target = event.data.element;
  if (isElementFingerprint(target)) return target.name || target.text || target.path || 'Действие на странице';
  if (typeof event.data.url === 'string') {
    try { return (event.data.method ?? '') + ' ' + new URL(event.data.url).pathname; }
    catch { return 'Запрос на изменение'; }
  }
  return 'Изменение на странице';
}

function renderEffects(disabled: boolean): void {
  const effects = live?.effects ?? [];
  const key = effects.map((event) => event.id).join('|');
  byId('effects-section').hidden = !effects.length;
  if (key !== effectsKey) {
    effectsKey = key;
    ui.effects.replaceChildren(...effects.map((event) => {
      const row = document.createElement('li');
      const name = document.createElement('span');
      name.textContent = effectLabel(event);
      const button = document.createElement('button');
      button.textContent = 'Подтвердить';
      button.setAttribute('aria-label', 'Подтвердить шаг ' + event.seq + ' · ' + name.textContent);
      button.addEventListener('click', () => {
        void perform(ui.effects, async () => { await request('confirm', { id: event.id }); }, ui.pause);
      });
      row.append(name, button);
      return row;
    }));
  }
  for (const button of ui.effects.querySelectorAll('button')) button.disabled = disabled;
}

function renderRecording(state: Recording): void {
  const paused = state.mode === 'paused';
  const stopping = state.mode === 'stopping' || waitingForStop;
  const disabled = busy || stopping || unreachable;
  setText(byId('take'), 'Попытка ' + state.take);
  setText(byId('started'), 'Начало в ' + time.format(state.openedAt));
  setText(ui.current, state.goal || 'Запись без названия');
  const connected = state.connectedSources;
  hint(byId('coverage'), connected === undefined ? '' : 'Подключено вкладок при проверке · ' + connected);
  const notices = [];
  if (stopping) {
    notices.push(state.stopDetail ? 'Достигнут лимит захвата. Сохраняю полученные события.' : 'Жду последние события со вкладок.');
  } else {
    if (paused) notices.push(state.pauseReason === 'idle' ? 'Автопауза после 90 секунд без действий.' : 'Вы приостановили запись.');
    if (state.unavailableSources) notices.push('Вкладок без подтверждения · ' + state.unavailableSources + '. Обновите эти страницы.');
    else if (connected === 0) notices.push('При запуске доступных вкладок не было. Откройте веб-страницу.');
    if (state.disabled.includes('screenshots')) notices.push('Снимки отключены из-за нагрузки.');
  }
  hint(byId('capture-note'), notices.join(' '));
  setText(ui.pause, paused ? 'Продолжить' : 'Пауза');
  ui.pause.dataset.paused = String(paused);
  ui.pause.disabled = disabled;
  ui.stop.disabled = disabled;
  ui.mark.disabled = disabled;
  ui.add.disabled = disabled;
  ui.har.disabled = disabled || paused || incompatible();
  ui.screenshot.disabled = ui.har.disabled || state.disabled.includes('screenshots');
  setText(ui.har, state.debuggerTab ? 'Отключить HAR' : 'Подключить HAR');
  ui.har.setAttribute('aria-pressed', String(Boolean(state.debuggerTab)));
  hint(byId('har-note'), state.debuggerTab ? 'HAR подключён к одной вкладке.' :
    state.harPaused ? 'Пауза отключила HAR. Подключите его снова, если нужны сетевые данные вкладки.' : '');
  renderEffects(disabled);
}

function render(): void {
  const state = live?.state;
  const stopping = state?.mode === 'stopping' || waitingForStop;
  const disabled = busy || !live || incompatible();
  renderConnection();
  ui.status.dataset.mode = unreachable ? 'offline' : stopping ? 'stopping' : state?.mode ?? 'idle';
  setText(ui.status, unreachable ? 'Нет связи' : !live ? 'Подключение…' : starting && !state ? 'Подключаю вкладки…' : stopping ? 'Сохраняю запись…' :
    state?.mode === 'recording' ? 'Пишет' : state?.mode === 'paused' ? 'На паузе' : 'Готово');
  ui.entry.hidden = Boolean(state);
  ui.recording.hidden = !state;
  byId('new-toggle').hidden = history.panel.hidden;
  if (history.panel.hidden) ui.entry.open = true;
  if (state) renderRecording(state);
  const noTabs = live?.eligibleTabs === 0;
  hint(byId('no-tabs'), noTabs ? 'Откройте веб-страницу, доступную для записи.' :
    restrictedTab ? 'Текущая страница недоступна для записи. Другие доступные вкладки будут записаны.' : '');
  ui.goal.disabled = disabled;
  ui.begin.disabled = disabled || noTabs;
  setHistoryDisabled(disabled || historyError, Boolean(state));
  history.retry.disabled ||= noTabs;
  if (live) ui.encrypt.checked = live.encryption;
  ui.encrypt.disabled = disabled;
  drawDelivery();
}

async function synchronize(): Promise<void> {
  const prior = live?.state;
  try {
    live = await request<LiveStatus>('status', { lightweight: true });
    unreachable = false;
    retryAfter = 0;
  } catch {
    unreachable = true;
    retryAfter = Date.now() + 6000;
    render();
    return;
  }
  if (live.state && live.state.session !== prior?.session) {
    history.panel.open = false;
    history.private.open = false;
    ui.mark.value = '';
  }
  if (prior && !live.state) pendingCompletion = prior;
  if (pendingCompletion && !live.state) ui.entry.open = false;
  render();
  if (incompatible()) return;
  try {
    await refreshHistory(live.historyVersion, pendingCompletion);
    if (pendingCompletion && !live.state) {
      ui.entry.open = false;
      ui.goal.value = '';
    }
    pendingCompletion = undefined;
    historyError = false;
  } catch {
    historyError = true;
    retryAfter = Date.now() + 6000;
  }
  render();
}

function refresh(): Promise<void> {
  refreshInFlight ??= synchronize().finally(() => { refreshInFlight = undefined; });
  return refreshInFlight;
}

async function perform(anchor: HTMLElement, action: () => Promise<void>, focus?: HTMLElement, sync = true): Promise<void> {
  if (busy) return;
  const previous = document.activeElement;
  busy = true;
  clearNotice();
  render();
  let success = false;
  try {
    await refreshInFlight;
    await action();
    if (sync) await refresh();
    success = true;
  } catch (error) {
    announce(anchor, error instanceof Error ? error.message : 'Операция прервана.', true);
  } finally {
    busy = false;
    starting = false;
    waitingForStop = false;
    render();
    const target = success && focus ? focus : previous;
    if (target instanceof HTMLElement && (document.activeElement === document.body || document.activeElement === previous)) {
      target.focus();
    }
  }
}

ui.start.addEventListener('submit', (event) => {
  event.preventDefault();
  if (ui.begin.disabled) return;
  starting = true;
  void perform(ui.start, async () => { await request('start', { goal: ui.goal.value.trim() }); }, ui.pause);
});
history.retry.addEventListener('click', () => {
  const previous = selectedAttempt();
  if (!previous) return;
  starting = true;
  void perform(byId('export-actions'), async () => {
    await request('start', { goal: ui.goal.value.trim() || previous.data.goal || '', process: previous.process });
  }, ui.pause);
});
ui.pause.addEventListener('click', () => {
  const op = live?.state?.mode === 'paused' ? 'resume' : 'pause';
  void perform(ui.pause.parentElement!, async () => { await request(op); }, ui.pause);
});
ui.stop.addEventListener('click', () => {
  waitingForStop = true;
  void perform(ui.stop.parentElement!, async () => { await request('stop'); }, history.save);
});
ui.markForm.addEventListener('submit', (event) => {
  event.preventDefault();
  if (ui.add.disabled) return;
  void perform(ui.markForm, async () => {
    await request('mark', { text: ui.mark.value.trim() });
    ui.mark.value = '';
    announce(ui.markForm, 'Метка добавлена');
  }, ui.mark);
});
ui.har.addEventListener('click', () => {
  void perform(ui.har.parentElement!, async () => { await request('debugger', { enabled: !live?.state?.debuggerTab }); });
});
ui.screenshot.addEventListener('click', () => {
  void perform(ui.screenshot.parentElement!, async () => { await request('screenshot'); announce(ui.screenshot.parentElement!, 'Снимок сохранён'); });
});
history.more.addEventListener('click', () => {
  void perform(history.more, () => showEarlier(false), history.session, false);
});
history.searchForm.addEventListener('submit', (event) => {
  event.preventDefault();
  const query = history.search.value.trim();
  void perform(history.searchForm, () => searchHistory(query), history.search, false);
});
history.clearSearch.addEventListener('click', () => {
  void perform(history.searchForm, () => searchHistory(''), history.search, false);
});
history.compareMore.addEventListener('click', () => {
  void perform(history.compareMore, () => showEarlier(true), history.compare, false);
});
history.session.addEventListener('change', () => {
  const value = history.session.value;
  void perform(history.session, () => selectAttempt(value), history.session, false);
});
history.compare.addEventListener('change', () => {
  const value = history.compare.value;
  void perform(history.compare, () => selectComparison(value), history.compare, false);
});
history.revision.addEventListener('change', () => { changeVersion(false); render(); });
history.compareRevision.addEventListener('change', () => { changeVersion(true); render(); });
history.private.addEventListener('toggle', () => { void loadReferences(); });
history.reference.addEventListener('change', render);
history.save.addEventListener('click', () => { void perform(byId('export-actions'), () => saveArchive(), history.save, false); });
history.exportFields.addEventListener('click', () => {
  const references = selectedFieldRefs();
  const scope = [history.session, history.revision, history.compare, history.compareRevision];
  const values = scope.map((control) => control.value);
  if (!references.length || !window.confirm('Добавить выбранный текст полей в ZIP? Полей · ' + references.length
    + '. Попытка ' + selectedAttempt()?.take + ', до события №' + history.revision.value
    + '. В архив попадёт точный текст' + (history.compare.value ? ' основной попытки' : '')
    + '. Разрешение будет записано в журнал.')) return;
  void perform(history.exportFields, async () => {
    if (scope.some((control, index) => control.value !== values[index])) throw new Error('Версия экспорта изменилась. Выберите поля заново.');
    await saveArchive(references);
  }, history.exportFields, false);
});
history.reveal.addEventListener('click', () => {
  const reference = history.reference.value;
  const take = selectedAttempt()?.take;
  if (reference && window.confirm('Добавить выбранное значение в ZIP? Попытка ' + take + ', до события №' +
    history.revision.value + '. Разрешение будет записано в журнал.')) {
    void perform(history.reveal, () => saveArchive(reference), history.reveal, false);
  }
});
history.purge.addEventListener('click', () => {
  const session = history.session.value;
  if (session && window.confirm('Удалить исходные значения для всех версий попытки ' + selectedAttempt()?.take +
    '? Восстановить их будет нельзя. Журнал и связи сохранятся. Поздние события придут без исходных значений.')) {
    void perform(history.purge, async () => {
      const count = await request<number>('purge', { session });
      await loadReferences(true);
      announce(history.purge, 'Удалено значений · ' + count.toLocaleString('ru-RU'));
    });
  }
});
ui.encrypt.addEventListener('change', () => {
  const enabled = ui.encrypt.checked;
  void perform(ui.encrypt.parentElement!, async () => { await request('encryption', { enabled }); });
});
byId('reconnect').addEventListener('click', () => { void refresh(); });

function updatePolling(): void {
  window.clearInterval(timer);
  if (document.visibilityState !== 'visible') return;
  const poll = (): void => {
    if (busy) return;
    if (Date.now() >= retryAfter) void refresh();
    void checkDelivery();
  };
  poll();
  timer = window.setInterval(poll, 1500);
}

render();
void chrome.tabs.query({ active: true, lastFocusedWindow: true }).then(([tab]) => {
  if (!tab?.url || tab.url.startsWith(chrome.runtime.getURL(''))) return;
  restrictedTab = !allowsCapture(tab.url);
  render();
}).catch(() => undefined);
void chrome.commands.getAll().then((commands) => {
  const shortcut = commands.find(({ name }) => name === 'toggle-recording')?.shortcut;
  if (shortcut) hint(byId('shortcut'), shortcut);
}).catch(() => undefined);
void checkDelivery(true);
document.addEventListener('visibilitychange', updatePolling);
updatePolling();
