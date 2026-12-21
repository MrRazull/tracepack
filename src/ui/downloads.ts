import { DELIVERY_KEY, readDelivery } from '../extension/delivery.js';
import type { DeliveryStatus, ExportResult } from '../extension/delivery.js';
import { historyUI as ui } from './history.js';
import { announce, byId, request, setText } from './view.js';

let last: DeliveryStatus | null = null;
let loading = false;
let exporting = false;
let generation = 0;
const receipt = byId('receipt');
const show = byId<HTMLButtonElement>('show-download');
const retry = byId<HTMLButtonElement>('refresh-download');

function summary(delivery: DeliveryStatus): string {
  const { state, format, completed, total, bytes } = delivery;
  const kind = format === 'parts' ? 'опись и архивы' : format === 'journal' ? 'ZIP с журналом' : 'ZIP';
  const scope = delivery.disclosed ? 'С раскрытием' : 'Без раскрытия';
  const size = bytes.toLocaleString('ru-RU') + ' байт';
  const progress = completed + ' из ' + total;
  if (state === 'pending') return total ? 'Скачивание · ' + progress + ' · ' + scope : 'Подготовка архива…';
  if (state === 'interrupted') return 'Загрузка прервана. Повторите экспорт выбранной версии.';
  if (state === 'unknown') return 'Проверьте загрузки браузера. Сохранение не подтверждено. ' + scope + '.';
  if (state === 'renamed' && format === 'parts') return 'Браузер изменил путь или имя части. Сверьте комплект с описью. ' + scope + '.';
  const result = state === 'renamed' ? 'Сохранено под другим именем' : 'Сохранено';
  return result + ' · ' + kind + (format === 'parts' ? ' (' + progress + ')' : '') + ' · ' + size + '. ' + scope + '.';
}

export function drawDelivery(): void {
  if (exporting) return;
  receipt.hidden = !last || last.session !== ui.session.value || last.through !== Number(ui.revision.value)
    || (last.comparison?.session ?? '') !== ui.compare.value
    || (last.comparison?.through ?? 0) !== Number(ui.compareRevision.value);
  if (!last || receipt.hidden) return;
  receipt.dataset.caution = String(last.disclosed || ['unknown', 'interrupted', 'renamed'].includes(last.state));
  setText(byId('message'), summary(last));
  setText(byId('download-name'), last.state === 'complete' ? last.name : '');
  show.hidden = last.downloadId === undefined || !['complete', 'renamed'].includes(last.state);
  retry.hidden = last.state !== 'unknown';
}

export async function saveArchive(reveal?: string | readonly string[]): Promise<void> {
  const sessions = [ui.session.value, ui.compare.value].filter(Boolean);
  const snapshots = { [ui.session.value]: Number(ui.revision.value) };
  if (ui.compare.value) snapshots[ui.compare.value] = Number(ui.compareRevision.value);
  generation++;
  loading = false;
  exporting = true;
  last = null;
  receipt.hidden = false;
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
    exporting = false;
    drawDelivery();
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
  if (area === 'local' && changes[DELIVERY_KEY]) void checkDelivery(true);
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
