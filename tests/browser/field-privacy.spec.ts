import { expect, test } from '@playwright/test';
import type { FieldTextChoices } from '../../src/capture/protocol.js';
import { isElementFingerprint } from '../../src/schema/events.js';
import type { TraceEvent } from '../../src/schema/events.js';
import { loadTracepack } from '../fixtures/browser/extension.js';
import { startFixtureServer } from '../fixtures/browser/server.js';

test('захват распознаёт личные поля по доступной метке и сохраняет обычный текст проекта', async ({}, info) => {
  const site = await startFixtureServer();
  const extension = await loadTracepack(info);
  try {
    const url = site.baseURL + '/fixture-name-fields.html';
    const page = await extension.context.newPage();
    await page.route(url, (route) => route.fulfill({ contentType: 'text/html; charset=utf-8', body: `<!doctype html>
      <label for="contact">Name</label><input id="contact">
      <span id="recipient-label">Имя получателя</span><input id="recipient" aria-labelledby="recipient-label">
      <label for="project">Название проекта</label><textarea id="project"></textarea>` }));
    await page.goto(url);
    const { session } = await extension.control<{ session: string }>('start', { tabId: await extension.tabId(url) });
    const projectText = 'Учебный проект\nВторая строка';
    await page.locator('#contact').fill('Мира Тестова');
    await page.locator('#recipient').fill('Лев Примеров');
    await page.locator('#project').fill(projectText);
    await extension.control('stop');

    const inputs = (await extension.control<TraceEvent[]>('inspect', { session })).filter(({ type }) => type === 'input');
    for (const id of ['contact', 'recipient']) {
      const input = inputs.find(({ data }) => isElementFingerprint(data.element) && data.element.attrs.id === id);
      expect(input?.data.value).toMatchObject({ class: 'pii' });
    }
    const { fields } = await extension.control<FieldTextChoices>('field-texts', { session });
    for (const field of ['Name', 'Имя получателя']) {
      const choice = fields.find((item) => item.field === field);
      expect(choice).toMatchObject({ status: 'protected' });
      expect(choice).not.toHaveProperty('ref');
    }
    const project = fields.find(({ field }) => field === 'Название проекта');
    expect(project).toMatchObject({ status: 'available', len: projectText.length });
    await expect(extension.control('field-preview', { session, reference: project?.ref })).resolves.toBe(projectText);
  } finally { await extension.context.close(); await site.close(); }
});
