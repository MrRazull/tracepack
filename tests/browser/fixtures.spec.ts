import { expect, test as base } from '@playwright/test';
import { startFixtureServer } from '../fixtures/browser/server.js';
import type { FixtureServer } from '../fixtures/browser/server.js';

const test = base.extend<{ site: FixtureServer }>({
  site: async ({}, use) => {
    const site = await startFixtureServer();
    try {
      await use(site);
    } finally {
      await site.close();
    }
  },
});

test('копирование и вставка между вкладками', async ({ page, site }) => {
  await page.goto(site.baseURL + '/clipboard-source.html');
  const source = page.getByTestId('source-code');
  await source.selectText();
  await page.keyboard.press('ControlOrMeta+C');
  const [target] = await Promise.all([
    page.waitForEvent('popup'),
    page.locator('#open-target').click(),
  ]);
  await target.bringToFront();
  const input = target.getByTestId('target-code');
  await input.focus();
  await target.keyboard.press('ControlOrMeta+V');
  await expect(input).toHaveValue('DEMO-4827');
  await target.getByTestId('verify-code').click();
  await expect(target.locator('#code-status')).toHaveText('Код подтверждён');
});

test('форма SPA отправляет данные в API и показывает постусловие', async ({ page, site }) => {
  await page.goto(site.baseURL + '/spa-api.html');
  await page.getByTestId('customer-id').fill('CUSTOMER-27');
  await page.getByTestId('sku').fill('SKU-42');
  const [response] = await Promise.all([
    page.waitForResponse((candidate) => candidate.url() === site.baseURL + '/api/orders'),
    page.getByTestId('create-order').click(),
  ]);
  expect(response.status()).toBe(201);
  expect(response.request().postDataJSON()).toEqual({ customerId: 'CUSTOMER-27', items: [{ sku: 'SKU-42' }] });
  await expect(page).toHaveURL(site.baseURL + '/spa-api.html?order=ORD-001');
  await expect(page.getByTestId('order-status')).toHaveText('Заявка создана · ORD-001');
});

test('залогиненный дашборд применяет фильтры через API', async ({ context, page, site }) => {
  await page.goto(site.baseURL + '/dashboard.html');
  await expect(page.getByTestId('dashboard-count')).toHaveText('Требуется вход');
  await page.locator('#fixture-sign-in').click();
  await expect(page.getByTestId('dashboard-count')).toHaveText('14');
  expect(await context.cookies()).toContainEqual(expect.objectContaining({ name: 'tracepack_fixture_session', httpOnly: true }));
  await page.getByTestId('period').selectOption('30d');
  await page.getByTestId('status').selectOption('open');
  const [response] = await Promise.all([
    page.waitForResponse((candidate) => candidate.url() === site.baseURL + '/api/dashboard?period=30d&status=open'),
    page.getByTestId('apply-filters').click(),
  ]);
  expect(await response.json()).toEqual({ period: '30d', status: 'open', count: 65 });
  await expect(page.getByTestId('dashboard-count')).toHaveText('65');
});

test('сложная страница с фреймом, shadow DOM, динамической формой и IME', async ({ page, site }) => {
  await page.goto(site.baseURL + '/nasty.html');
  await page.getByRole('button', { name: 'Сохранить из shadow DOM' }).click();
  await expect(page.locator('#shadow-status')).toHaveText('Shadow сохранён');

  const frame = page.frameLocator('#embedded');
  await frame.locator('#frame-button').click();
  await expect(frame.locator('#frame-status')).toHaveText('Сохранено во фрейме');

  const list = page.locator('#virtual-list');
  await expect(list.getByRole('button')).toHaveCount(6);
  await list.evaluate((element) => { element.scrollTop = 100 * 28; });
  await list.getByRole('button', { name: 'Строка 101', exact: true }).click();
  await expect(page.locator('#row-status')).toHaveText('Строка 101');
  await expect(list.getByRole('button', { name: 'Строка 1', exact: true })).toHaveCount(0);

  await page.locator('#drag-item').dragTo(page.locator('#drop-zone'));
  await expect(page.locator('#drag-status')).toHaveText('DEMO-4827');
  await page.locator('#file-upload').setInputFiles({
    name: 'fixture.txt', mimeType: 'text/plain', buffer: Buffer.from('tracepack fixture'),
  });
  await expect(page.locator('#upload-status')).toHaveText('fixture.txt');

  const autocomplete = page.locator('#autocomplete');
  await autocomplete.fill('Ал');
  await page.getByRole('button', { name: 'Алматы' }).click();
  await expect(autocomplete).toHaveValue('Алматы');

  const controlled = page.locator('#controlled');
  await controlled.fill('promo7');
  await expect(controlled).toHaveValue('PROMO7');
  await expect(page.locator('#controlled-status')).toHaveText('PROMO7');

  const editor = page.locator('#ime');
  await editor.focus();
  const cdp = await page.context().newCDPSession(page);
  try {
    await cdp.send('Input.imeSetComposition', { text: '申', selectionStart: 1, selectionEnd: 1 });
    await cdp.send('Input.insertText', { text: '申請' });
  } finally {
    await cdp.detach();
  }
  await expect(editor).toHaveText('申請');
  const ime = page.locator('#ime-events');
  await expect(ime).toContainText('compositionstart');
  await expect(ime).toContainText('compositionupdate');
  await expect(ime).toContainText('beforeinput:insertCompositionText');
  await expect(ime).toContainText('compositionend');
});
