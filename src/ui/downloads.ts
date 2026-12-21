import { DELIVERY_KEY, readDelivery } from '../extension/delivery.js';
import type { DeliveryReceipt, DeliveryStatus, ExportResult } from '../extension/delivery.js';
import { historyUI as ui, selectedAttempt } from './history.js';
import { announce, byId, request, setText } from './view.js';

type ArchiveSelection = Pick<DeliveryStatus, 'session' | 'through' | 'take' | 'comparison' | 'disclosed'>;

let last: DeliveryStatus | null = null;
let loading = false;
let exporting: ArchiveSelection | undefined;
let generation = 0;
const receipt = byId('receipt');
const show = byId<HTMLButtonElement>('show-download');
const retry = byId<HTMLButtonElement>('refresh-download');

function displayScope(selection: ArchiveSelection): void {
  const attempt = ({ session, take, through }: Pick<ArchiveSelection, 'session' | 'take' | 'through'>): string =>
    (take ?? '…' + session.slice(-12)) + ' · до события №' + through;
  setText(byId('download-scope'), 'Попытка ' + attempt(selection) + (selection.comparison
    ? '. Сравнение с попыткой ' + attempt(selection.comparison) : ''));
}

function sameSelection(a: ArchiveSelection, b: ArchiveSelection): boolean {
  return a.session === b.session && a.through === b.through && a.disclosed === b.disclosed
    && a.comparison?.session === b.comparison?.session && a.comparison?.through === b.comparison?.through;
}

function summary(delivery: DeliveryStatus): string {
  const { state, format, completed, total, bytes, queued = 0, queueComplete } = delivery;
  const kind = format === 'parts' ? 'опись и архивы' : format === 'journal' ? 'ZIP с журналом' : 'ZIP';
  const scope = delivery.disclosed ? 'С раскрытием' : 'Без раскрытия';
  const size = bytes.toLocaleString('ru-RU') + ' байт';
  const progress = completed + ' из ' + total;
  const sent = queued ? 'Передано в загрузки · ' + queued + '. ' : '';
  const verified = queued ? 'Сохранено файлов · ' + completed + '. ' : '';
  if (state === 'pending') return total ? 'Скачивание · ' + progress + ' · ' + scope
    : sent + (format === 'parts' && queued ? 'Передача всего комплекта ещё не подтверждена. ' : 'Ожидаю подтверждения передачи. ') + scope + '.';
  if (state === 'interrupted') return 'Загрузка прервана. ' + sent + verified + scope + '. Повторите эту выгрузку из истории.';
  if (state === 'unknown') return queueComplete === false
    ? (format === 'parts' ? 'Передача всего комплекта не подтверждена. ' : 'Передача архива не подтверждена. ')
      + sent + verified + scope + '. Проверьте загрузки браузера.'
    : 'Проверьте загрузки браузера. Сохранение не подтверждено. ' + scope + '.';
  if (state === 'renamed' && format === 'parts') return 'Браузер изменил путь или имя части. Сверьте комплект с описью. ' + scope + '.';
  const result = state === 'renamed' ? 'Сохранено под другим именем' : 'Сохранено';
  return result + ' · ' + kind + (format === 'parts' ? ' (' + progress + ')' : '') + ' · ' + size + '. ' + scope + '.';
}

export function drawDelivery(): void {
  if (!last && exporting) return;
  receipt.hidden = !last;
  if (!last) return;
  displayScope(last);
  receipt.dataset.caution = String(last.disclosed || ['unknown', 'interrupted', 'renamed'].includes(last.state));
  setText(byId('message'), summary(last));
  setText(byId('download-name'), last.state === 'complete' ? last.name : '');
  show.hidden = last.downloadId === undefined || !['complete', 'renamed'].includes(last.state);
  retry.hidden = last.state !== 'unknown' && !(last.state === 'interrupted' && last.queueComplete === false && last.queued);
}

export async function saveArchive(reveal?: string | readonly string[]): Promise<void> {
  const session = ui.session.value;
  const through = Number(ui.revision.value);
  const take = selectedAttempt()?.take;
  const comparison = ui.compare.value ? { session: ui.compare.value, through: Number(ui.compareRevision.value) } : undefined;
  const sessions = comparison ? [session, comparison.session] : [session];
  const snapshots = { [session]: through, ...(comparison ? { [comparison.session]: comparison.through } : {}) };
  generation++;
  loading = false;
  exporting = { session, through, ...(take === undefined ? {} : { take }), ...(comparison ? { comparison } : {}), disclosed: Boolean(reveal) };
  last = null;
  receipt.hidden = false;
  displayScope(exporting);
  show.hidden = true;
  retry.hidden = true;
  receipt.dataset.caution = String(Boolean(reveal));
  setText(byId('download-name'), '');
  setText(byId('message'), reveal ? 'Готовлю ZIP с раскрытием…' : 'Готовлю ZIP…');
  try {
    const answer = await request<ExportResult>('export', {
      sessions, snapshots, ...(typeof reveal === 'string' ? { reference: reveal, disclose: true }
        : reveal ? { fieldReferences: reveal, disclose: true } : {}),
    });
    last = answer.delivery;
  } finally {
    exporting = undefined;
    drawDelivery();
    if (!last || last.state === 'pending') void checkDelivery(true);
  }
}

export async function checkDelivery(force = false): Promise<void> {
  if (exporting || (!force && (loading || last?.state !== 'pending'))) return;
  const current = ++generation;
  loading = true;
  try {
    const value = await readDelivery();
    if (generation === current) {
      last = value;
      drawDelivery();
    }
  } catch {
    if (generation === current && last) {
      last = { ...last, state: 'unknown' };
      drawDelivery();
    }
  } finally {
    if (generation === current) loading = false;
  }
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local' || !changes[DELIVERY_KEY]) return;
  const next = changes[DELIVERY_KEY].newValue as DeliveryReceipt | undefined;
  if (exporting && (!next || !sameSelection(exporting, next.status))) return;
  generation++;
  loading = false;
  last = next?.status ?? null;
  drawDelivery();
});
retry.addEventListener('click', async () => {
  retry.disabled = true;
  await checkDelivery(true);
  retry.disabled = false;
});
show.addEventListener('click', async () => {
  if (last?.downloadId === undefined) return;
  try { await chrome.downloads.show(last.downloadId); }
  catch { announce(receipt, 'Откройте список загрузок браузера, чтобы найти архив.', true); }
});
