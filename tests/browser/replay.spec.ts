import { expect, test } from '@playwright/test';
import { startFixtureServer } from '../fixtures/browser/server.js';
import { runClipboard, runDashboard, runSpa } from '../fixtures/replay.js';

test('по бандлу: копирование между вкладками', async ({ page }) => {
  const site = await startFixtureServer();
  try { await runClipboard(page, site.baseURL); }
  finally { await site.close(); }
});

test('по бандлу: форма SPA создаёт ровно одну заявку', async ({ page }) => {
  const site = await startFixtureServer();
  try {
    let posts = 0;
    page.on('request', (request) => {
      if (request.url() === site.baseURL + '/api/orders' && request.method() === 'POST') posts += 1;
    });
    await runSpa(page, site.baseURL);
    expect(posts).toBe(1);
  } finally { await site.close(); }
});

test('по бандлу: залогиненный дашборд с фильтрами', async ({ page }) => {
  const site = await startFixtureServer();
  try {
    const signIn = await page.context().request.post(site.baseURL + '/fixture/sign-in');
    expect(signIn.status()).toBe(204);
    await runDashboard(page, site.baseURL);
  } finally { await site.close(); }
});
