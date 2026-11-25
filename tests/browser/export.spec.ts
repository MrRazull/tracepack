import { readFile } from 'node:fs/promises';
import { isAbsolute, relative } from 'node:path';
import { expect, test } from '@playwright/test';
import { loadTracepack } from '../fixtures/browser/extension.js';
import type { ExtensionFixture } from '../fixtures/browser/extension.js';
import { startFixtureServer } from '../fixtures/browser/server.js';
import { readStoreZip } from '../fixtures/zip.js';
import type { TraceEvent } from '../../src/schema/events.js';

async function downloaded(extension: ExtensionFixture, id: number, downloadRoot: string): Promise<Map<string, Buffer>> {
  const locate = () => extension.page.evaluate(async (itemId) => {
    const [item] = await chrome.downloads.search({ id: itemId });
    return { done: item?.state === 'complete', filename: item?.filename ?? '', data: item?.url.startsWith('data:application/zip') };
  }, id);
  await expect.poll(async () => (await locate()).done, { timeout: 12_000 }).toBe(true);
  const item = await locate();
  expect(item.data).toBe(true);
  const location = relative(downloadRoot, item.filename);
  if (!location || location.startsWith('..') || isAbsolute(location)) throw new Error('Загрузка оказалась вне профиля фикстуры.');
  return readStoreZip(await readFile(item.filename));
}

test('скачивает ZIP, раскрывает выбранное значение с аудитом и удаляет raw', async ({}, info) => {
  test.setTimeout(75_000);
  const site = await startFixtureServer();
  const extension = await loadTracepack(info);
  try {
    const url = site.baseURL + '/spa-api.html';
    const page = await extension.context.newPage();
    await page.goto(url);
    await page.bringToFront();
    const started = await extension.control<{ session: string }>('start', { tabId: await extension.tabId(url), goal: 'Проверить экспорт' });
    await extension.control('screenshot');
    const address = 'fictional@example.invalid';
    const syntheticToken = 'ghp_' + 'R'.repeat(30);
    await page.getByTestId('customer-id').fill(address);
    await page.getByTestId('sku').fill(syntheticToken);
    await extension.control('stop');
    const session = started.session;
    const events = await extension.control<TraceEvent[]>('inspect', { session });
    const image = events.find((event) => event.type === 'capture.screenshot');
    expect(image).toMatchObject({ data: { mime: 'image/webp', width: expect.any(Number), height: expect.any(Number) } });
    expect(Math.max(Number(image?.data.width), Number(image?.data.height))).toBeLessThanOrEqual(1280);
    const options = await extension.control<{ ref: string; class: string; path: string }[]>('references', { session });
    const pii = options.find((value) => value.class === 'pii' && value.path === '/value');
    expect(pii).toBeDefined();
    const standard = { sessions: [session], saveAs: false };
    const getZip = async (data: Record<string, unknown>) => {
      const { id } = await extension.control<{ id: number }>('export', data);
      return downloaded(extension, id, info.outputPath('downloads'));
    };
    const base = await getZip(standard);
    expect([...base.keys()]).toContain('manifest.json');
    expect([...base.values()].map((file) => file.toString()).join('')).not.toContain(address);
    expect([...base.values()].map((file) => file.toString()).join('')).not.toContain(syntheticToken);
    await expect(extension.control('export', { ...standard, reference: pii!.ref })).rejects.toThrow('подтверждение');

    const disclosed = await getZip({ ...standard, reference: pii!.ref, disclose: true });
    expect(disclosed.get('disclosure.json')?.toString()).toContain(address);
    expect(disclosed.get('export.log')?.toString()).toContain('export.reveal');
    expect(disclosed.get('export.log')?.toString()).not.toContain(address);
    const removed = await extension.control<number>('purge', { session });
    expect(removed).toBeGreaterThan(0);
    await expect(extension.control('export', { ...standard, reference: pii!.ref, disclose: true })).rejects.toThrow('недоступно');
    const after = await extension.control<TraceEvent[]>('inspect', { session });
    expect(after).toContainEqual(expect.objectContaining({ type: 'dropped', data: { count: removed, kind: 'vault.raw.purged' } }));
  } finally { await extension.context.close(); await site.close(); }
});
