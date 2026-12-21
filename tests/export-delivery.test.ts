import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { uuidv7 } from '../src/core/ids.js';
import { DELIVERY_KEY, deliver, readDelivery } from '../src/extension/delivery.js';

const primary = { session: uuidv7(), through: 42, firstThrough: 42, recorded: 41,
  incomplete: false, legacy: false, budget: false };
const comparison = { ...primary, session: uuidv7() };
const payload = new Uint8Array([0, 1, 2]);
const filenames = ['part-0001.zip', 'part-0002.zip', 'manifest.zip'];
const receipt: Record<string, unknown> = {};
const files = new Map<number, Pick<chrome.downloads.DownloadItem, 'id' | 'filename' | 'url' | 'state'>>();
const download = vi.fn(async ({ filename, url }: chrome.downloads.DownloadOptions) => {
  const id = files.size + 1;
  files.set(id, { id, filename: 'C:/private/' + filename, state: 'complete', url });
  return id;
});
const search = vi.fn(async ({ id }: { id: number }) => files.has(id) ? [files.get(id)!] : []);
const parts = (disclosed = false) => deliver(primary, comparison, disclosed, 'parts', false, async (save) => {
  for (const name of filenames) await save(payload, name);
});
const single = () => deliver(primary, undefined, false, 'bundle', true, (save) => save(payload));

beforeEach(() => {
  files.clear();
  for (const key of Object.keys(receipt)) delete receipt[key];
  vi.stubGlobal('chrome', { downloads: { download, search }, storage: { local: {
    get: async () => structuredClone(receipt),
    set: async (change: object) => Object.assign(receipt, structuredClone(change)),
  } } });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.clearAllMocks();
});

it('разводит выгрузки одной версии по каталогам, сохраняя исходные имена и байты', async () => {
  expect(await readDelivery()).toBeNull();
  const first = await parts(true);
  const second = await parts();
  const third = await parts();
  expect(first).toMatchObject({ id: 3, partIds: [1, 2], parts: 2, bytes: 9, format: 'parts',
    delivery: { state: 'complete', total: 3, completed: 3, downloadId: 3,
      comparison: { session: comparison.session, through: 42 }, disclosed: true, through: 42 } });
  expect(first.delivery.name).toContain('-disclosed-');
  expect(second.delivery.name).toContain('-plain-');
  expect(second.delivery.name).not.toEqual(third.delivery.name);
  for (const { id, partIds, delivery } of [first, second, third]) {
    expect([...partIds!, id].map((key) => files.get(key)!.filename))
      .toEqual(filenames.map((file) => 'C:/private/' + delivery.name + '/' + file));
  }
  expect(new Set([...files.values()].map(({ url }) => url)).size).toBe(1);
  expect(await readDelivery()).toEqual(third.delivery);
  expect(search).toHaveBeenCalledTimes(9);
  expect(JSON.stringify({ receipt, first })).not.toMatch(/data:|private|base64/);
});

it('не считает выдачу ID успешным скачиванием, дожидается описи и видит отмену после перезапуска', async () => {
  search.mockImplementationOnce(async ({ id }) => {
    files.get(2)!.state = 'in_progress';
    files.get(3)!.state = 'in_progress';
    return [files.get(id)!];
  });
  const result = await parts();
  expect(result.delivery).toMatchObject({ state: 'pending', completed: 1, total: 3 });
  expect(JSON.stringify({ receipt, result })).not.toMatch(/data:|private|base64/);
  files.get(2)!.state = 'interrupted';
  expect(await readDelivery()).toMatchObject({ state: 'pending', completed: 1 });
  expect(search.mock.calls.filter(([{ id }]) => id === 1)).toHaveLength(1);
  files.get(3)!.state = 'complete';
  vi.resetModules();
  const reopened = await import('../src/extension/delivery.js');
  expect(await reopened.readDelivery()).toMatchObject({ state: 'interrupted', completed: 2, total: 3 });
  const retry = await parts();
  expect(retry.delivery.state).toBe('complete');
  expect(retry.delivery.name).not.toBe(result.delivery.name);
});

it('сверяет уже переданные части после переоткрытия и не подтверждает незавершённый комплект', async () => {
  vi.useFakeTimers();
  let firstQueued!: () => void;
  let continueDelivery!: () => void;
  const firstCheckpoint = new Promise<void>((resolve) => { firstQueued = resolve; });
  const gate = new Promise<void>((resolve) => { continueDelivery = resolve; });
  const result = deliver(primary, comparison, true, 'parts', false, async (save) => {
    await save(payload, filenames[0]!);
    firstQueued();
    await gate;
    for (const name of filenames.slice(1)) await save(payload, name);
  }, { primary: 4, comparison: 1 });
  try {
    await firstCheckpoint;
    expect(receipt[DELIVERY_KEY]).toMatchObject({
      status: { queued: 1, queueComplete: false, total: 0, take: 4, comparison: { take: 1 } },
      files: [{ id: 1, basename: filenames[0] }],
    });

    vi.resetModules();
    const reopened = await import('../src/extension/delivery.js');
    expect(await reopened.readDelivery()).toMatchObject({ state: 'pending', completed: 1, total: 0, queueComplete: false });
    vi.advanceTimersByTime(600_000);
    expect(await reopened.readDelivery()).toMatchObject({ state: 'unknown', completed: 1, total: 0, queueComplete: false });
  } finally {
    continueDelivery();
    await result;
  }
  expect((await result).delivery).toMatchObject({ state: 'complete', completed: 3, total: 3, queueComplete: true });
});

it('сверяет фактические имена частей и описи, включая Windows и разные корни папок', async () => {
  search.mockImplementationOnce(async ({ id }) => {
    files.get(1)!.filename = files.get(1)!.filename.replaceAll('/', '\\');
    return [files.get(id)!];
  });
  expect((await parts()).delivery.state).toBe('complete');
  search.mockImplementationOnce(async ({ id }) => {
    files.get(6)!.filename = files.get(6)!.filename.replace('manifest.zip', 'manifest (1).zip');
    return [files.get(id)!];
  });
  expect((await parts()).delivery.state).toBe('renamed');
  search.mockImplementationOnce(async ({ id }) => [{ ...files.get(id)!, filename: 'D:/root/' + files.get(id)!.filename }]);
  expect((await parts()).delivery.state).toBe('renamed');
  search.mockImplementationOnce(async ({ id }) => [{ ...files.get(id)!, filename: 'C:/private/custom.zip' }]);
  const one = await single();
  expect(one.delivery).toMatchObject({ state: 'renamed', format: 'bundle', total: 1, completed: 1, downloadId: one.id });
});

it('не подтверждает отсутствующие или недоступные загрузки и ограничивает ожидание', async () => {
  vi.useFakeTimers();
  search.mockResolvedValueOnce([]);
  expect((await parts()).delivery.state).toBe('unknown');
  search.mockRejectedValueOnce(new Error('data:application/zip;base64,private'));
  const result = await single();
  expect(result.delivery.state).toBe('unknown');
  expect(JSON.stringify({ receipt, result })).not.toMatch(/data:|private|base64/);
  search.mockImplementationOnce(async ({ id }) => {
    files.get(id)!.state = 'in_progress';
    return [files.get(id)!];
  });
  expect((await single()).delivery.state).toBe('pending');
  vi.advanceTimersByTime(600_000);
  expect((await readDelivery())?.state).toBe('unknown');
  files.get(5)!.state = 'complete';
  expect((await readDelivery())?.state).toBe('complete');
});

it('не удерживает ответ воркера при зависшей сверке, после восстановления снова проверяет все ID', async () => {
  vi.useFakeTimers();
  search.mockImplementationOnce(() => new Promise(() => {}));
  const result = parts();
  await vi.advanceTimersByTimeAsync(5_001);
  expect((await result).delivery.state).toBe('unknown');
  expect(await readDelivery()).toMatchObject({ state: 'complete', total: 3, completed: 3 });
});

it('при отказе запуска следующей части сообщает о подтверждённых файлах и не отдаёт URL', async () => {
  download.mockImplementationOnce(async ({ filename, url }) => {
    files.set(1, { id: 1, filename: 'C:/private/' + filename, url, state: 'in_progress' });
    return 1;
  }).mockRejectedValueOnce(new Error('data:application/zip;base64,private'));
  await expect(parts()).rejects.toThrow('В браузер передано частей · 1');
  expect(receipt[DELIVERY_KEY]).toMatchObject({ status: { queued: 1, queueComplete: false }, files: [{ id: 1, basename: filenames[0] }] });
  expect(await readDelivery()).toMatchObject({ state: 'interrupted', completed: 0 });
  files.get(1)!.state = 'complete';
  expect(await readDelivery()).toMatchObject({ state: 'interrupted', completed: 1 });
  expect(JSON.stringify(receipt)).not.toMatch(/data:|private|base64/);
});

it('сохраняет сбой запуска без текста ошибки браузера и не перезаписывает новый экспорт поздним ответом', async () => {
  download.mockRejectedValueOnce(new Error('data:application/zip;base64,private'));
  await expect(single()).rejects.toThrow(/^Скачивание прервано\. Проверьте загрузки браузера и повторите экспорт\.$/);
  expect(await readDelivery()).toMatchObject({ state: 'interrupted', completed: 0 });
  const previous = await deliver(primary, undefined, true, 'parts', false, async (save) => {
    await save(payload, filenames[0]);
    await single();
    await save(payload, 'manifest.zip');
  });
  expect(previous.delivery.disclosed).toBe(true);
  expect(await readDelivery()).toMatchObject({ format: 'bundle', disclosed: false, state: 'complete' });
});
