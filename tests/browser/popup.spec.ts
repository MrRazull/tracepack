import { expect, test } from '@playwright/test';
import { loadTracepack } from '../fixtures/browser/extension.js';
import { startFixtureServer } from '../fixtures/browser/server.js';
import type { TraceEvent } from '../../src/schema/events.js';

test('popup проводит запись через паузу, метку, стоп и новую попытку', async ({}, info) => {
  test.setTimeout(75_000);
  const site = await startFixtureServer();
  const extension = await loadTracepack(info);
  try {
    const target = await extension.context.newPage();
    await target.goto(site.baseURL + '/clipboard-target.html');
    await target.bringToFront();
    const popup = extension.page;
    await popup.goto(new URL('popup.html', popup.url()).href);
    await expect(popup.locator('#start-form')).toBeVisible();
    await popup.locator('#goal').fill('Проверить действия в popup');
    await popup.getByRole('button', { name: 'Начать запись' }).click();
    type Status = { state: null | { session: string; process: string; take: number; mode: string } };
    const status = (): Promise<Status> => extension.control('status');
    await expect.poll(async () => (await status()).state?.mode ?? await popup.locator('#message').textContent(),
      { timeout: 15_000 }).toBe('recording');
    const first = (await status()).state!;
    await expect(popup.locator('#recording')).toBeVisible();
    await popup.locator('#pause').click();
    await expect.poll(async () => (await status()).state?.mode, { timeout: 10_000 }).toBe('paused');
    await expect(popup.locator('#pause')).toBeEnabled();
    await popup.locator('#pause').click();
    await expect.poll(async () => (await status()).state?.mode).toBe('recording');
    await popup.locator('#mark').fill('Проверка локальной метки');
    await popup.getByRole('button', { name: 'Добавить' }).click();
    await expect.poll(async () => (await extension.control<TraceEvent[]>('inspect', { session: first.session })).map((event) => event.type)).toContain('annotate');
    await popup.locator('#stop').click();
    await expect.poll(async () => (await status()).state, { timeout: 12_000 }).toBeNull();
    await expect(popup.locator('#exports')).toBeVisible();
    await expect(popup.locator('#session')).toHaveValue(first.session);
    await popup.locator('#retry').click();
    await expect.poll(async () => (await status()).state, { timeout: 10_000 }).toMatchObject({ process: first.process, take: 2 });
    await popup.locator('#stop').click();
    await expect.poll(async () => (await status()).state, { timeout: 12_000 }).toBeNull();
  } finally { await extension.context.close(); await site.close(); }
});
