import { uuidv7 } from '../core/ids.js';
import type { ExportSnapshot } from '../export/revisions.js';
import { toBase64 } from '../export/zip.js';

export const DELIVERY_KEY = 'tracepack.export.last';
const PENDING_LIMIT_MS = 5 * 60_000;

export interface DeliveryStatus {
  deliveryId: string;
  downloadId?: number;
  session: string;
  through: number;
  take?: number;
  comparison?: { session: string; through: number; take?: number };
  disclosed: boolean;
  format: 'bundle' | 'journal' | 'parts';
  name: string;
  state: 'pending' | 'complete' | 'interrupted' | 'renamed' | 'unknown';
  completed: number;
  total: number;
  queued?: number;
  queueComplete?: boolean;
  bytes: number;
}

export interface ExportResult {
  id: number;
  bytes: number;
  format: DeliveryStatus['format'];
  parts?: number;
  partIds?: number[];
  delivery: DeliveryStatus;
}

export interface DeliveryReceipt {
  status: DeliveryStatus;
  created: number;
  files: { id: number; basename: string }[];
}

// В памяти popup держим только подтверждённые имена, чтобы повторный опрос
// не читал большие data URL уже завершённых загрузок. Пути на диск не пишем.
let checked: { deliveryId: string; names: Map<number, string> } | undefined;

// Ограничение относится ко всей сверке, включая случай, когда браузер
// не вернул ответ. Диалог «Сохранить как» остаётся под контролем человека.
async function lookup(id: number, deadline: number): Promise<chrome.downloads.DownloadItem | undefined> {
  const remaining = deadline - Date.now();
  if (remaining <= 0) return;
  let timer: number | undefined;
  const timeout = new Promise<undefined>((resolve) => { timer = setTimeout(resolve, remaining); });
  try {
    return (await Promise.race([chrome.downloads.search({ id }), timeout]))?.[0];
  } catch { return undefined; }
  finally { clearTimeout(timer); }
}

async function inspect({ status, created, files }: DeliveryReceipt): Promise<DeliveryStatus> {
  const partialFailure = status.state === 'interrupted' && status.queueComplete === false && files.length > 0;
  if (status.state !== 'pending' && !partialFailure) return status;
  const expired = Date.now() - created > PENDING_LIMIT_MS;
  if (!files.length) return expired ? { ...status, state: 'unknown' } : status;
  if (checked?.deliveryId !== status.deliveryId) checked = { deliveryId: status.deliveryId, names: new Map() };
  const { names } = checked;
  let directory: string | undefined;
  let completed = 0;
  let renamed = false;
  let interrupted = false;
  let unknown = false;
  let pending = false;
  const deadline = Date.now() + 5_000;
  for (const { id, basename } of files) {
    const filename = basename ? status.name + '/' + basename : status.name;
    let path = names.get(id);
    if (!path) {
      const item = await lookup(id, deadline);
      if (!item || item.id !== id || (item.byExtensionId && item.byExtensionId !== chrome.runtime.id)) unknown = true;
      else if (item.state === 'interrupted') interrupted = true;
      else if (item.state === 'in_progress') pending = true;
      else if (item.state !== 'complete' || !item.filename || item.exists === false) unknown = true;
      else {
        path = item.filename.replaceAll('\\', '/');
        names.set(id, path);
      }
    }
    if (!path) continue;
    completed++;
    // Даже одинаковые имена не образуют комплект, если «Сохранить как»
    // разнесло части по разным каталогам с одним и тем же последним сегментом.
    const parent = path.slice(0, path.lastIndexOf('/') + 1);
    directory ??= parent;
    if (parent !== directory || (path !== filename && !path.endsWith('/' + filename))) renamed = true;
  }
  // Готовность принятых файлов ещё не подтверждает, что воркер передал весь комплект.
  let state: DeliveryStatus['state'];
  if (partialFailure) state = 'interrupted';
  else if (status.queueComplete === false) state = expired ? 'unknown' : 'pending';
  else if (pending && !expired) state = 'pending';
  else if (interrupted) state = 'interrupted';
  else state = unknown || pending ? 'unknown' : renamed ? 'renamed' : 'complete';
  if (state !== 'pending' && checked?.deliveryId === status.deliveryId) checked = undefined;
  return { ...status, state, completed };
}

/** После закрытия popup или остановки воркера сверяем незаконченные загрузки по ID. */
export async function readDelivery(): Promise<DeliveryStatus | null> {
  const stored = await chrome.storage.local.get(DELIVERY_KEY);
  const receipt = stored[DELIVERY_KEY] as DeliveryReceipt | undefined;
  return receipt ? inspect(receipt) : null;
}

type SaveFile = (archive: Uint8Array, basename?: string) => Promise<void>;
let latest: string | undefined;

/** Идентификатор доставки живёт только в имени и квитанции, вне содержимого ZIP. */
export async function deliver(
  primary: ExportSnapshot, comparison: ExportSnapshot | undefined, disclosed: boolean, format: DeliveryStatus['format'],
  saveAs: boolean, write: (save: SaveFile) => Promise<void>, attempts?: { primary: number; comparison?: number },
): Promise<ExportResult> {
  const { session, through } = primary;
  const deliveryId = uuidv7();
  const name = ['tracepack', disclosed ? 'disclosed' : 'plain', ...(format === 'journal' ? ['journal'] : []),
    session.slice(-12), 'r' + through, ...(comparison ? ['compare'] : []), deliveryId.slice(-12)].join('-')
    + (format === 'parts' ? '' : '.zip');
  const status: DeliveryStatus = { deliveryId, session, through, disclosed, format, name,
    ...(attempts ? { take: attempts.primary } : {}),
    ...(comparison ? { comparison: { session: comparison.session, through: comparison.through,
      ...(attempts?.comparison === undefined ? {} : { take: attempts.comparison }) } } : {}),
    state: 'pending', completed: 0, total: 0, queued: 0, queueComplete: false, bytes: 0 };
  const files: DeliveryReceipt['files'] = [];
  latest = deliveryId;
  // Все записи делает воркер. Поздний ответ предыдущего экспорта не заменит новый.
  const persist = async (result: DeliveryStatus, queued: DeliveryReceipt['files'] = []) => {
    if (latest !== deliveryId) return;
    const receipt: DeliveryReceipt = { status: { ...result }, created: Date.now(), files: [...queued] };
    await chrome.storage.local.set({ [DELIVERY_KEY]: receipt });
  };
  await persist(status);
  try {
    await write(async (archive, basename = '') => {
      const filename = basename ? name + '/' + basename : name;
      const id = await chrome.downloads.download({ url: 'data:application/zip;base64,' + toBase64(archive),
        filename, saveAs, conflictAction: 'uniquify' });
      if (!Number.isSafeInteger(id) || id < 0) throw new Error('Нет номера загрузки.');
      files.push({ id, basename });
      status.bytes += archive.length;
      status.queued = files.length;
      await persist(status, files);
    });
  } catch {
    const partial = await inspect({ status, files, created: Date.now() });
    await persist({ ...partial, state: 'interrupted' }, files);
    if (!files.length) throw new Error('Скачивание прервано. Проверьте загрузки браузера и повторите экспорт.');
    throw new Error('Скачивание прервано. В браузер передано частей · ' + files.length + '. Повторите экспорт выбранной версии.');
  }
  status.total = files.length;
  status.queueComplete = true;
  const id = files.at(-1)!.id;
  status.downloadId = id;
  await persist(status, files);
  const delivery = await inspect({ status, files, created: Date.now() });
  if (delivery.state !== 'pending' && delivery.state !== 'unknown') await persist(delivery);
  const result = { id, format, bytes: status.bytes, delivery };
  return format === 'parts' ? { ...result, parts: files.length - 1, partIds: files.slice(0, -1).map((file) => file.id) } : result;
}
