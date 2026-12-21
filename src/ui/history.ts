import type { FieldTextChoice, FieldTextChoices, HistoryPage, HistorySnapshot } from '../capture/protocol.js';
import type { ExportSnapshot } from '../export/revisions.js';
import type { Recording } from '../extension/recording.js';
import type { TraceEvent } from '../schema/events.js';
import { announce, byId, hint, request, setText } from './view.js';

interface Reference { ref: string; type: string; class: string; len: number; path: string; }

export const historyUI = {
  panel: byId<HTMLDetailsElement>('history-panel'),
  searchForm: byId<HTMLFormElement>('search-form'),
  search: byId<HTMLInputElement>('search'),
  clearSearch: byId<HTMLButtonElement>('clear-search'),
  session: byId<HTMLSelectElement>('session'),
  compare: byId<HTMLSelectElement>('compare'),
  more: byId<HTMLButtonElement>('history-more'),
  compareMore: byId<HTMLButtonElement>('compare-more'),
  revision: byId<HTMLSelectElement>('revision'),
  compareRevision: byId<HTMLSelectElement>('compare-revision'),
  save: byId<HTMLButtonElement>('export'),
  retry: byId<HTMLButtonElement>('retry'),
  private: byId<HTMLDetailsElement>('private'),
  reference: byId<HTMLSelectElement>('reference'),
  reveal: byId<HTMLButtonElement>('reveal'),
  fieldTexts: byId<HTMLUListElement>('field-texts'),
  selectAllFields: byId<HTMLButtonElement>('select-all-fields'),
  exportFields: byId<HTMLButtonElement>('export-fields'),
  purge: byId<HTMLButtonElement>('purge'),
};

const ui = historyUI;
const date = new Intl.DateTimeFormat('ru-RU', {
  day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', second: '2-digit',
});
let records: HistoryPage = { sessions: [], nextCursor: null };
let comparable: HistoryPage = { sessions: [], nextCursor: null };
let loadedVersion: string | undefined;
let filter = '';
let snapshots: Record<string, HistorySnapshot> = {};
const pinned = new Map<string, number>();
const versions = new Map<string, HistorySnapshot[]>();
let referenceKey = '';
let referenceRequest = 0;

export function selectedAttempt(): TraceEvent | undefined {
  return records.sessions.find((item) => item.session === ui.session.value);
}

function label(event: TraceEvent): string {
  const title = typeof event.data.goal === 'string' && event.data.goal ? event.data.goal : 'Без названия';
  return '№' + event.take + ' · ' + title + ' · ' + date.format(event.ts);
}

function drawChoices(): void {
  const selected = ui.session.value;
  const compared = ui.compare.value;
  ui.session.replaceChildren(...records.sessions.map((event) => new Option(label(event), event.session)));
  if (records.sessions.some((event) => event.session === selected)) ui.session.value = selected;
  ui.more.hidden = !records.nextCursor;
  const choices = comparable.sessions.filter((event) => event.session !== ui.session.value);
  ui.compare.replaceChildren(new Option('Одна попытка', ''), ...choices.map((event) => new Option(label(event), event.session)));
  if (choices.some((event) => event.session === compared)) ui.compare.value = compared;
  ui.compareMore.hidden = !comparable.nextCursor;
  byId('comparison').hidden = !choices.length && !comparable.nextCursor;
}

function appendPage(current: HistoryPage, page: HistoryPage): HistoryPage {
  const known = new Set(current.sessions.map(({ session }) => session));
  return { sessions: current.sessions.concat(page.sessions.filter((item) => !known.has(item.session))), nextCursor: page.nextCursor };
}

// Если при обновлении появились новые попытки, сохраняем загруженные страницы и ручной выбор.
function updatePage(current: HistoryPage, page: HistoryPage): HistoryPage {
  const overlap = page.sessions.some((item) => item.session === current.sessions[0]?.session);
  const merged = appendPage(page, current);
  if (!overlap) merged.nextCursor = page.nextCursor;
  return merged;
}

export async function showEarlier(forComparison: boolean): Promise<void> {
  const current = forComparison ? comparable : records;
  if (!current.nextCursor) return;
  const page = await request<HistoryPage>('history', {
    cursor: current.nextCursor, ...(forComparison ? { process: selectedAttempt()?.process } : { query: filter }),
  });
  if (forComparison) comparable = appendPage(comparable, page);
  else records = appendPage(records, page);
  drawChoices();
}

export async function refreshHistory(version: string, finished?: Recording): Promise<void> {
  if (loadedVersion === version && !finished) return;
  const query = finished ? '' : filter;
  const page = await request<HistoryPage>('history', { query });
  if (finished) ui.search.value = '';
  records = query === filter ? updatePage(records, page) : page;
  filter = query;
  if (finished && !records.sessions.some((attempt) => attempt.session === finished.session)) {
    const processPage = await request<HistoryPage>('history', { process: finished.process });
    const completed = processPage.sessions.find((attempt) => attempt.session === finished.session);
    if (!completed) throw new Error('Завершённая попытка пока недоступна. Обновите историю.');
    records.sessions.unshift(completed);
  }
  drawSearch();
  drawChoices();
  if (finished) {
    ui.panel.open = true;
    ui.session.value = finished.session;
    ui.compare.value = '';
    ui.private.open = false;
    resetReferences();
  }
  if (selectedAttempt()) await selectAttempt(ui.session.value, Boolean(finished));
  loadedVersion = version;
}

function drawSearch(): void {
  ui.panel.hidden = !filter && !records.sessions.length;
  ui.searchForm.hidden = !filter && records.sessions.length < 10;
  ui.clearSearch.hidden = !filter;
  byId('no-results').hidden = !filter || records.sessions.length > 0;
  byId('exports').hidden = !records.sessions.length;
}

export async function searchHistory(query: string): Promise<void> {
  const page = await request<HistoryPage>('history', { query });
  records = page;
  filter = query;
  ui.search.value = query;
  ui.private.open = false;
  resetReferences();
  ui.compare.value = '';
  drawSearch();
  drawChoices();
  if (selectedAttempt()) await selectAttempt(ui.session.value);
}

export async function selectAttempt(session: string, reset = true): Promise<void> {
  if (reset) {
    ui.compare.value = '';
    resetReferences();
  }
  ui.session.value = session;
  const attempt = selectedAttempt();
  if (!attempt) throw new Error('Выберите попытку в истории.');
  const process = attempt.process;
  const page = await request<HistoryPage>('history', { process });
  comparable = comparable.sessions[0]?.process === process ? updatePage(comparable, page) : page;
  drawChoices();
  await selectComparison(ui.compare.value);
}

export async function selectComparison(session: string): Promise<void> {
  ui.compare.value = session;
  const ids = [ui.session.value, ui.compare.value].filter(Boolean);
  const rawBefore = snapshots[ui.session.value]?.rawAvailable;
  snapshots = await request<Record<string, HistorySnapshot>>('snapshots', {
    sessions: ids, ...(ui.private.open ? { referenceSession: ui.session.value } : {}),
  });
  await Promise.all(ids.map(async (id) => {
    const last = snapshots[id];
    if (!last) throw new Error('Версия записи недоступна. Откройте историю повторно.');
    if (versions.get(id)?.[0]?.through === last.through) return;
    const entries = last.firstThrough < last.through ? await request<HistorySnapshot[]>('revisions', { session: id }) : [last];
    versions.set(id, entries);
    if (!pinned.has(id)) pinned.set(id, last.through);
  }));
  drawSelection();
  await loadReferences(rawBefore !== false && snapshots[ui.session.value]?.rawAvailable === false);
}

function versionState(item: ExportSnapshot): string {
  if (item.incomplete) return 'неполная запись';
  if (item.legacy) return 'полнота не проверялась';
  return 'события сохранены';
}

function drawVersions(session: string, select: HTMLSelectElement): string {
  const items = versions.get(session) ?? [];
  const selected = pinned.get(session);
  const key = session + ':' + items.map((item) => item.through).join(',');
  if (select.dataset.key !== key) {
    select.dataset.key = key;
    select.replaceChildren(...items.map((item) =>
      new Option('До события №' + item.through + ' · ' + versionState(item), String(item.through))));
  }
  select.value = String(selected ?? '');
  const last = snapshots[session];
  if (!last || !selected || selected >= last.through) return '';
  const take = (select === ui.revision ? records : comparable).sessions.find((entry) => entry.session === session)?.take;
  return 'Попытка ' + take + ' · доступна версия до события №' + last.through + '. Выберите её, чтобы включить поздние события.';
}

const issueLabels: Record<string, string> = {
  'capture.source.unavailable': 'Часть вкладок не подключилась.',
  'delivery.document.unconfirmed': 'Страница стала недоступна до подтверждения доставки.',
  'delivery.flush.unconfirmed': 'Часть вкладок не подтвердила передачу событий.',
  'delivery.source_registry_unavailable': 'Не удалось проверить все источники событий.',
  'net.debugger.detach.unconfirmed': 'Браузер не подтвердил отключение HAR.',
};

function explain(selected: HistorySnapshot): string {
  const reasons = [];
  if (selected.budget) {
    reasons.push('Достигнут лимит захвата. До остановки сохранено событий · ' + selected.recorded.toLocaleString('ru-RU') + '.');
  }
  if (selected.incomplete) {
    for (const kind of selected.issues ?? []) if (issueLabels[kind]) reasons.push(issueLabels[kind]);
    if (selected.through > selected.firstThrough) reasons.push('Добавлены поздние события. Полнота записи пока не подтверждена.');
    if (!reasons.length) reasons.push('Некоторые события могли не дойти. При необходимости повторите попытку.');
  }
  return reasons.join(' ');
}

function drawSelection(): void {
  const notes = [drawVersions(ui.session.value, ui.revision), drawVersions(ui.compare.value, ui.compareRevision)];
  const current = selectedAttempt();
  const last = snapshots[ui.session.value];
  const selected = versions.get(ui.session.value)?.find((item) => item.through === Number(ui.revision.value));
  byId('version').hidden = ui.revision.options.length < 2;
  byId('compare-version').hidden = !ui.compare.value;
  if (!current || !last || !selected) return;

  hint(byId('revision-note'), notes.filter(Boolean).join(' '));
  hint(byId('stop-detail'), explain(selected));
  const activeVersion = selected.through > selected.firstThrough
    ? 'С поздними событиями' : 'Событий до остановки · ' + selected.recorded.toLocaleString('ru-RU');
  setText(byId('selected-info'), activeVersion + ' · ' + versionState(selected));
  setText(byId('raw-scope'), 'Попытка ' + current.take + ', до события №' + selected.through +
    '. Точный текст добавляется в архив по вашему выбору.');
}

export function changeVersion(comparison: boolean): void {
  const session = comparison ? ui.compare.value : ui.session.value;
  const select = comparison ? ui.compareRevision : ui.revision;
  pinned.set(session, Number(select.value));
  drawSelection();
  if (!comparison) {
    resetReferences();
    void loadReferences();
  }
}

function resetReferences(): void {
  referenceRequest++;
  referenceKey = '';
  ui.reference.replaceChildren(new Option('Выберите значение', ''));
  ui.reveal.disabled = true;
  ui.fieldTexts.replaceChildren();
  ui.fieldTexts.hidden = true;
  ui.selectAllFields.hidden = true;
  ui.selectAllFields.disabled = true;
  ui.exportFields.hidden = true;
  ui.exportFields.disabled = true;
  hint(byId('field-text-note'), '');
}

const textStatus: Record<FieldTextChoice['status'], string> = {
  available: '', unavailable: ' · исходник недоступен', protected: ' · скрыто правилами приватности',
  truncated: ' · текст усечён', empty: ' · пустое поле',
};
const originLabels = new Map([
  ['typed', 'набрано'], ['clipboard', 'вставлено'], ['autofill', 'автозаполнение'], ['api', 'из API'], ['url', 'из URL'],
]);

function showFieldTexts(result: FieldTextChoices, session: string, through: number, generation: number): void {
  const rows = result.fields.map(({ field, len, number, ref, status, origin, host }) => {
    const row = document.createElement('li');
    const name = 'Шаг ' + number + ' в попытке · ' + field + ' · ' + len + ' симв.'
      + (host ? ' · ' + host : '') + ' · ' + (originLabels.get(origin) ?? 'источник неизвестен');
    if (!ref) {
      row.textContent = name + textStatus[status];
      return row;
    }
    const label = document.createElement('label');
    label.className = 'check';
    const choose = document.createElement('input');
    choose.type = 'checkbox';
    choose.value = ref;
    choose.disabled = ui.save.disabled;
    const caption = document.createElement('span');
    caption.textContent = name;
    label.append(choose, caption);
    choose.addEventListener('change', updateFieldExport);
    const toggle = document.createElement('button');
    toggle.className = 'more';
    toggle.type = 'button';
    toggle.disabled = ui.save.disabled;
    toggle.textContent = 'Посмотреть текст';
    toggle.setAttribute('aria-label', 'Посмотреть текст шага ' + number);
    toggle.setAttribute('aria-expanded', 'false');
    const preview = document.createElement('pre');
    preview.id = 'field-preview-' + number;
    preview.hidden = true;
    toggle.setAttribute('aria-controls', preview.id);
    toggle.addEventListener('click', async () => {
      if (!preview.hidden) {
        preview.textContent = '';
        preview.hidden = true;
        toggle.textContent = 'Посмотреть текст';
        toggle.setAttribute('aria-label', 'Посмотреть текст шага ' + number);
        toggle.setAttribute('aria-expanded', 'false');
        return;
      }
      toggle.dataset.loading = 'true';
      toggle.disabled = true;
      try {
        const text = await request<string>('field-preview', { session, through, reference: ref });
        if (generation !== referenceRequest) return;
        preview.textContent = text;
        preview.hidden = false;
        toggle.textContent = 'Скрыть текст';
        toggle.setAttribute('aria-label', 'Скрыть текст шага ' + number);
        toggle.setAttribute('aria-expanded', 'true');
      } catch (error) {
        if (generation !== referenceRequest) return;
        announce(ui.fieldTexts, error instanceof Error ? error.message : 'Текст недоступен.', true);
      } finally {
        delete toggle.dataset.loading;
        toggle.disabled = ui.save.disabled;
      }
    });
    row.append(label, toggle, preview);
    return row;
  });
  ui.fieldTexts.replaceChildren(...rows);
  ui.fieldTexts.hidden = !rows.length;
  const selectable = result.fields.filter((item) => item.ref !== undefined).length;
  ui.selectAllFields.hidden = selectable < 2;
  ui.exportFields.hidden = selectable === 0;
  hint(byId('field-text-note'), !rows.length ? 'В этой версии нет записей итогового текста полей.'
    : result.total > rows.length ? 'Показано ' + rows.length + ' из ' + result.total + ' полей. Отметьте текст для ZIP.'
      : 'Отметьте текст для ZIP. Значения можно посмотреть локально.');
  updateFieldExport();
}

export function selectedFieldRefs(): string[] {
  return Array.from(ui.fieldTexts.querySelectorAll<HTMLInputElement>('input:checked'), (input) => input.value);
}

function updateFieldExport(): void {
  const count = selectedFieldRefs().length;
  const available = ui.fieldTexts.querySelectorAll('input[type="checkbox"]').length;
  ui.exportFields.disabled = ui.save.disabled || count === 0;
  ui.selectAllFields.disabled = ui.save.disabled || available < 2;
  setText(ui.selectAllFields, available > 0 && available === count ? 'Снять все отметки' : 'Отметить все доступные поля в списке');
  setText(ui.exportFields, 'Скачать ZIP с текстом' + (count ? ' (' + count + ')' : ''));
}

ui.selectAllFields.addEventListener('click', () => {
  if (ui.selectAllFields.disabled) return;
  const choices = [...ui.fieldTexts.querySelectorAll<HTMLInputElement>('input[type="checkbox"]:enabled')];
  const checked = choices.some((input) => !input.checked);
  for (const input of choices) input.checked = checked;
  updateFieldExport();
});

export async function loadReferences(force = false): Promise<void> {
  const session = ui.session.value;
  const through = Number(ui.revision.value);
  const key = session + ':' + through;
  if (!ui.private.open) {
    resetReferences();
    return;
  }
  if (!session || !through || (!force && referenceKey === key)) return;
  resetReferences();
  referenceKey = key;
  const generation = referenceRequest;
  const isCurrent = () => generation === referenceRequest && ui.private.open && ui.session.value === session && Number(ui.revision.value) === through;
  hint(byId('field-text-note'), 'Ищу итоговые значения полей…');
  await Promise.all([
    request<Reference[]>('references', { session, through }).then((refs) => {
      if (!isCurrent()) return;
      const options = refs.map((item) =>
        new Option(item.type + ' · ' + item.path + ' · ' + item.class + ' · ' + item.len + ' симв. · ' + item.ref.slice(-6), item.ref));
      if (options.length) ui.reference.append(...options);
      else ui.reference.replaceChildren(new Option('Нет доступных значений', ''));
    }).catch((error: unknown) => {
      if (!isCurrent()) return;
      referenceKey = '';
      announce(ui.reference, error instanceof Error ? error.message : 'Список значений недоступен.', true);
    }),
    request<FieldTextChoices>('field-texts', { session, through }).then((result) => {
      if (isCurrent()) showFieldTexts(result, session, through, generation);
    }).catch((error: unknown) => {
      if (!isCurrent()) return;
      hint(byId('field-text-note'), error instanceof Error ? error.message : 'Список полей недоступен.');
    }),
  ]);
}

export function setHistoryDisabled(disabled: boolean, recording: boolean): void {
  const selected = ui.session.value;
  const comparison = ui.compare.value;
  const ready = selected && ui.revision.value && snapshots[selected] && (!comparison || (ui.compareRevision.value && snapshots[comparison]));
  ui.save.disabled = disabled || !ready;
  ui.purge.disabled = disabled || !ready;
  ui.retry.disabled = disabled || !selected || recording;
  ui.reveal.disabled = ui.save.disabled || !ui.reference.value;
  ui.session.disabled = disabled;
  ui.search.disabled = disabled;
  ui.searchForm.querySelector('button')!.disabled = disabled;
  ui.clearSearch.disabled = disabled;
  ui.more.disabled = disabled;
  ui.compareMore.disabled = disabled;
  ui.compare.disabled = disabled || ui.compare.options.length < 2;
  ui.revision.disabled = disabled || ui.revision.options.length < 2;
  ui.compareRevision.disabled = disabled || ui.compareRevision.options.length < 2;
  ui.reference.disabled = disabled;
  for (const control of ui.fieldTexts.querySelectorAll<HTMLInputElement | HTMLButtonElement>('input,button')) {
    control.disabled = ui.save.disabled || control.dataset.loading === 'true';
  }
  updateFieldExport();
}
