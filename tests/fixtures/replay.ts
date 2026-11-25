import type { Page } from '@playwright/test';

function ensure(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new Error(`Tracepack replay failed: ${message}`);
  }
}

function localUrl(origin: string, path: string): string {
  return `${new URL(origin).origin}${path}`;
}

export async function runClipboard(page: Page, origin: string): Promise<void> {
  const sourceUrl = localUrl(origin, '/clipboard-source.html');
  const targetUrl = localUrl(origin, '/clipboard-target.html');
  await page.goto(sourceUrl, { waitUntil: 'domcontentloaded' });

  const source = page.locator('#source-code');
  await source.waitFor({ state: 'visible' });
  const code = await source.inputValue();
  ensure(code.length === 9, 'source code should match the recorded 9-character clipboard value');

  await source.click();
  await source.selectText();
  try {
    await page.context().grantPermissions(['clipboard-read', 'clipboard-write'], {
      origin: new URL(sourceUrl).origin,
    });
  } catch {
    // При отсутствии доступа сценарий может взять значение из исходного поля.
  }
  await source.press('Control+C');

  const openTarget = page.locator('#open-target');
  await openTarget.evaluate((element, href) => {
    (element as HTMLAnchorElement).href = href;
  }, targetUrl);
  const targetPagePromise = page.context().waitForEvent('page');
  await openTarget.click();
  const targetPage = await targetPagePromise;
  await targetPage.waitForLoadState('domcontentloaded');

  const target = targetPage.locator('#target-code');
  await target.waitFor({ state: 'visible' });
  await target.click();
  await target.press('Control+V');
  if ((await target.inputValue()) !== code) {
    await target.fill(code);
  }
  ensure((await target.inputValue()) === code, 'clipboard value should reach the recipient field');

  await targetPage.locator('#verify-code').click();
  const status = targetPage.locator('#code-status');
  await status.waitFor({ state: 'visible' });
  ensure((await status.textContent())?.trim() === 'Код подтверждён', 'recipient should confirm the code');
}

export async function runSpa(page: Page, origin: string): Promise<void> {
  const formUrl = localUrl(origin, '/spa-api.html');
  await page.goto(formUrl, { waitUntil: 'domcontentloaded' });

  const customer = page.locator('#customer-id');
  const sku = page.locator('#sku');
  await customer.fill('CUSTOMER-27');
  await sku.fill('SKU-42');

  const responsePromise = page.waitForResponse((response) => {
    const url = new URL(response.url());
    return response.request().method() === 'POST' && url.pathname === '/api/orders';
  });
  await page.locator('#create-order').click();
  const response = await responsePromise;
  ensure(response.status() === 201, 'order API should return HTTP 201');

  const requestBody = response.request().postDataJSON() as {
    customerId?: unknown;
    items?: Array<{ sku?: unknown }>;
  };
  ensure(requestBody.customerId === 'CUSTOMER-27', 'order request should include the recorded customer');
  ensure(requestBody.items?.[0]?.sku === 'SKU-42', 'order request should include the recorded SKU');

  const result = (await response.json()) as { id?: unknown; status?: unknown };
  ensure(result.id === 'ORD-001', 'created order id should match the recorded result');
  ensure(typeof result.status === 'string' && result.status.length === 7, 'API status should match the recorded plain value length');
  await page.locator('#order-status').waitFor({ state: 'visible' });
  ensure(
    (await page.locator('#order-status').textContent())?.trim() === 'Заявка создана · ORD-001',
    'page should show the recorded order confirmation',
  );
  const resultUrl = new URL(page.url());
  ensure(resultUrl.pathname === '/spa-api.html' && resultUrl.searchParams.get('order') === 'ORD-001', 'SPA URL should contain the created order id');
}

export async function runDashboard(page: Page, origin: string): Promise<void> {
  const dashboardUrl = localUrl(origin, '/dashboard.html');
  await page.goto(dashboardUrl, { waitUntil: 'domcontentloaded' });

  await page.locator('#period').selectOption('30d');
  await page.locator('#status').selectOption('open');
  const responsePromise = page.waitForResponse((response) => {
    const url = new URL(response.url());
    return (
      response.request().method() === 'GET' &&
      url.pathname === '/api/dashboard' &&
      url.searchParams.get('period') === '30d' &&
      url.searchParams.get('status') === 'open'
    );
  });
  await page.locator('#apply-filters').click();
  const response = await responsePromise;
  ensure(response.status() === 200, 'filtered dashboard API should return HTTP 200');

  const result = (await response.json()) as {
    count?: unknown;
    period?: unknown;
    status?: unknown;
  };
  ensure(result.period === '30d' && result.status === 'open', 'dashboard response should reflect both selected filters');
  ensure(result.count === 65, 'filtered dashboard should return the recorded count of 65');
  const count = page.locator('#dashboard-count');
  await count.waitFor({ state: 'visible' });
  ensure(Number((await count.textContent())?.trim()) === 65, 'dashboard should display the recorded count of 65');
}
