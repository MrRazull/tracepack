import { readFile } from 'node:fs/promises';
import { chromium, expect, test } from '@playwright/test';
import { isElementFingerprint, isValueRef, type TraceEvent, type ValueRef } from '../../src/schema/events.js';
import { loadTracepack, type ExtensionFixture } from '../fixtures/browser/extension.js';
import { browserOptions } from '../fixtures/browser/launch.js';
import { startFixtureServer } from '../fixtures/browser/server.js';
import { readZip } from '../fixtures/zip.js';

async function archive(extension: ExtensionFixture, session: string, reference?: string): Promise<Map<string, Buffer>> {
  const { id } = await extension.control<{ id: number }>('export', {
    sessions: [session], saveAs: false, ...(reference ? { reference, disclose: true } : {}),
  });
  const item = () => extension.page.evaluate(async (id) => (await chrome.downloads.search({ id }))[0], id);
  await expect.poll(async () => (await item())?.state, { timeout: 12_000 }).toBe('complete');
  return readZip(await readFile((await item())!.filename));
}

test('редактирует телефон, email и токен внутри живого уведомления, состояния и ZIP до и после очистки', async ({}, info) => {
  test.setTimeout(75_000);
  const site = await startFixtureServer();
  const extension = await loadTracepack(info);
  try {
    const url = site.baseURL + '/fixture-contact';
    const page = await extension.context.newPage();
    await page.route(url, (route) => route.fulfill({ contentType: 'text/html; charset=utf-8',
      body: '<main><input id="phone" type="tel"><button>Сохранить</button><div role="alert">Ожидание</div></main>' }));
    await page.goto(url);
    const phone = '+1 (202) 555-0146';
    const email = 'fixture@example.invalid';
    const token = 'ghp_' + 'X'.repeat(24);
    const text = `Позвоните ${phone}, ответьте ${email}. Ключ ${token} принят.`;
    const projected = 'Позвоните [redacted], ответьте [redacted]. Ключ [redacted] принят.';
    await page.evaluate((message) => {
      document.querySelector('button')!.onclick = () => { document.querySelector('[role=alert]')!.textContent = message; };
    }, text);
    const { session } = await extension.control<{ session: string }>('start', { tabId: await extension.tabId(url) });
    const inspect = () => extension.control<TraceEvent[]>('inspect', { session });
    await page.locator('#phone').fill(phone);
    await page.getByRole('button').click();
    await expect.poll(async () => (await inspect()).some((event) => event.type === 'state'
      && JSON.stringify(event.data.changed).includes(projected)), { timeout: 12_000 }).toBe(true);
    await extension.control('stop');
    let ref: string | null = null;
    for (const stage of ['до очистки', 'после очистки']) {
      if (stage === 'после очистки') expect(await extension.control<number>('purge', { session })).toBeGreaterThan(0);
      const events = await inspect();
      const input = events.find((event) => event.type === 'input')?.data.value;
      expect(isValueRef(input) && input.class === 'pii').toBe(true);
      if (stage === 'до очистки' && isValueRef(input)) ref = input.raw_ref;
      expect(events).toContainEqual(expect.objectContaining({ type: 'notification', data: expect.objectContaining({ kind: 'alert', text: projected }) }));
      expect(events).toContainEqual(expect.objectContaining({ type: 'dropped', data: expect.objectContaining({ kind: 'notification.privacy' }) }));
      const files = await archive(extension, session);
      for (const payload of [JSON.stringify(events), ...Array.from(files.values(), (file) => file.toString('utf8'))]) {
        for (const marker of [phone, email, token]) expect(payload, stage).not.toContain(marker);
      }
      expect(files.get('steps.json')!.toString()).toContain(projected);
      expect(files.get('verify.json')!.toString()).toContain(projected);
    }
    expect(ref).toBeTruthy();
    await expect(extension.control('export', { sessions: [session], reference: ref, disclose: true, saveAs: false })).rejects.toThrow('недоступно');
  } finally { await extension.context.close(); await site.close(); }
});

test('перепроверяет изменившееся поле между событиями и сохраняет порядок уведомлений из разных корней', async ({}, info) => {
  const site = await startFixtureServer();
  const extension = await loadTracepack(info);
  try {
    const url = site.baseURL + '/changing-form';
    const page = await extension.context.newPage();
    await page.route(url, (route) => route.fulfill({ contentType: 'text/html; charset=utf-8',
      body: '<main><input id="field"><button>Готово</button><div id="a"><span role="alert">Первый</span></div>'
        + '<div id="b"><div id="host"></div></div></main>' }));
    await page.goto(url);
    await page.evaluate(() => {
      document.getElementById('host')!.attachShadow({ mode: 'open' }).innerHTML = '<div role="status">Второй</div>';
    });
    const { session } = await extension.control<{ session: string }>('start', { tabId: await extension.tabId(url) });
    await page.evaluate(() => {
      const input = document.querySelector('input')!;
      function enter(text: string, typeBefore: string, typeAfter: string): void {
        input.type = typeBefore;
        input.dispatchEvent(new InputEvent('beforeinput', { bubbles: true, inputType: 'insertText', data: text }));
        input.value = text;
        input.type = typeAfter;
        input.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }));
      }
      enter('обычное', 'text', 'text');
      enter('закрытое', 'password', 'text');
      enter('скрытое', 'text', 'password');
      input.autocomplete = 'current-password';
      enter('защищённое', 'text', 'text');
      input.autocomplete = 'off';
      input.name = 'email';
      enter('пример', 'text', 'text');
      document.querySelector('button')!.click();
      document.getElementById('b')!.hidden = true;
      document.getElementById('a')!.hidden = true;
      document.querySelector('main')!.classList.add('done');
    });
    const inspect = () => extension.control<TraceEvent[]>('inspect', { session });
    await expect.poll(async () => (await inspect()).filter((e) => e.type === 'notification').length).toBe(2);
    await extension.control('stop');
    const events = await inspect();
    const fields = events.filter((event) => event.type === 'input').map((event) => event.data.value);
    expect(fields).toHaveLength(5);
    expect(fields[0]).toMatchObject({ class: 'plain', raw_ref: expect.any(String) });
    for (const field of fields.slice(1, 4)) expect(field).toMatchObject({ class: 'secret', raw_ref: null, len: 0 });
    expect(fields[4]).toMatchObject({ class: 'pii' });
    expect(events.filter((event) => event.type === 'notification').map(({ data }) => [data.text, data.visible]))
      .toEqual([['Второй', false], ['Первый', false]]);
  } finally { await extension.context.close(); await site.close(); }
});

test('повторяет результат ползунка на другой ширине и считает исходное число выбранных файлов', async ({}, info) => {
  test.setTimeout(90_000);
  const site = await startFixtureServer();
  const extension = await loadTracepack(info);
  const browser = await chromium.launch({ ...browserOptions, headless: true });
  try {
    const url = site.baseURL + '/fixture-controls';
    const html = '<main><label>Громкость <input id="slider" type="range" min="0" max="10" step="1" value="5" style="width:60vw"></label>'
      + '<input id="files" type="file" multiple><button id="probe" data-testid="probe">Проверить</button><div id="host"></div></main>';
    const page = await extension.context.newPage();
    await page.route(url, (route) => route.fulfill({ contentType: 'text/html; charset=utf-8', body: html }));
    await page.setViewportSize({ width: 900, height: 600 });
    await page.goto(url);
    const { session } = await extension.control<{ session: string }>('start', { tabId: await extension.tabId(url) });
    const inspect = () => extension.control<TraceEvent[]>('inspect', { session });
    const probe = page.getByTestId('probe');
    await probe.click();
    await probe.evaluate((button) => {
      if (!(button instanceof HTMLButtonElement)) throw new Error('В фикстуре отсутствует кнопка проверки.');
      button.style.width = '200px';
      button.click();
      const host = document.getElementById('host')!;
      host.id = 'probe';
      button.onclick = () => {
        const inner = document.createElement('button');
        inner.textContent = 'Новый элемент';
        host.attachShadow({ mode: 'open' }).append(inner);
      };
      button.click();
    });
    await expect.poll(async () => (await inspect()).some((event) => event.type === 'state'
      && Array.isArray(event.data.appeared) && event.data.appeared.length > 0), { timeout: 12_000 }).toBe(true);
    const slider = page.getByRole('slider');
    await slider.press('Home');
    await slider.press('End');
    await slider.press('ArrowLeft');
    const rect = (await slider.boundingBox())!;
    await slider.click({ position: { x: 8 + Math.round((rect.width - 16) * 0.3), y: rect.height / 2 } });
    await expect(slider).toHaveValue('3');
    const files = Array.from({ length: 22 }, (_, index) => ({ name: `fixture-${index}.txt`, mimeType: 'text/plain', buffer: Buffer.from('x') }));
    for (const count of [20, 21, 22]) await page.locator('#files').setInputFiles(files.slice(0, count));
    await expect.poll(async () => (await inspect()).filter((event) => event.type === 'upload').length, { timeout: 12_000 }).toBe(3);
    await extension.control('stop');
    const base = await archive(extension, session);
    type Step = { id: string; operation: string; subject: string; value: string; execution?: string; action_ref?: string };
    const { steps, evidence } = JSON.parse(base.get('steps.json')!.toString()) as { steps: Step[]; evidence: TraceEvent[] };
    const { values } = JSON.parse(base.get('values.json')!.toString()) as { values: { id: string; value: ValueRef }[] };
    const uploads = evidence.filter((event) => event.type === 'upload');
    const probeClicks = evidence.filter((event) => event.type === 'click' && isElementFingerprint(event.data.element)
      && event.data.element.attrs['data-testid'] === 'probe');
    const probes = probeClicks.map((event) => event.data.element).filter(isElementFingerprint);
    expect(probes.map((element) => element.candidates.find((item) => item.kind === 'id')?.matches)).toEqual([1, 1, 2]);
    expect(probes[0]!.rect[2]).not.toBe(200);
    expect(probes[1]!.rect[2]).toBe(200);
    expect(evidence.some((event) => event.type === 'state' && event.data.step === probeClicks[2]!.id
      && Array.isArray(event.data.appeared) && event.data.appeared.length > 0)).toBe(true);
    expect(uploads.map((event) => event.data.file_count)).toEqual([20, 21, 22]);
    for (const event of uploads) {
      expect(event.data.files).toHaveLength(20);
      expect(values.filter((entry) => entry.id.startsWith(event.id + '#/files/'))).toHaveLength(20);
    }
    expect(evidence.filter((e) => e.type === 'dropped' && e.data.kind === 'upload.truncated').map((e) => e.data.count)).toEqual([1, 2]);

    const replay = await browser.newPage({ viewport: { width: 460, height: 400 } });
    await replay.setContent(html);
    const observed: string[] = [];
    for (const step of steps) {
      const event = evidence.find((item) => item.id === step.subject);
      const element = event?.data.element;
      if (!event || !isElementFingerprint(element) || element.attrs.type !== 'range') continue;
      const candidate = element.candidates.find((item) => item.matches === 1)!;
      const control = replay.locator(candidate.sel);
      if (step.operation === 'select') {
        expect(event.data.range).toEqual({ min: 0, max: 10, step: 1 });
        const ref = values.find((entry) => entry.id === step.value)!.value.raw_ref!;
        const disclosed = await archive(extension, session, ref);
        const { raw } = JSON.parse(disclosed.get('disclosure.json')!.toString()) as { raw: string };
        observed.push(raw);
        await control.evaluate((node, input) => {
          (node as HTMLInputElement).value = input;
          node.dispatchEvent(new Event('input', { bubbles: true }));
          node.dispatchEvent(new Event('change', { bubbles: true }));
        }, raw);
      } else if (step.operation === 'key') {
        await control.press(String(event.data.key));
      } else if (step.operation === 'click') {
        expect(step).toMatchObject({ execution: 'observe', action_ref: event.data.range_change });
        expect(evidence.some((item) => item.id === step.action_ref && item.type === 'select')).toBe(true);
      }
    }
    expect(observed).toEqual(['0', '10', '9', '3']);
    await expect(replay.getByRole('slider')).toHaveValue('3');
  } finally { await browser.close(); await extension.context.close(); await site.close(); }
});
