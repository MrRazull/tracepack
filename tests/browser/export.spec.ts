import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { isAbsolute, relative } from 'node:path';
import { expect, test } from '@playwright/test';
import { loadTracepack } from '../fixtures/browser/extension.js';
import type { ExtensionFixture } from '../fixtures/browser/extension.js';
import { startFixtureServer } from '../fixtures/browser/server.js';
import { readZip } from '../fixtures/zip.js';
import type { EventDraft, TraceEvent } from '../../src/schema/events.js';
import { isValueRef } from '../../src/schema/events.js';
import type { FieldTextChoices } from '../../src/capture/protocol.js';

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
  return readZip(await readFile(item.filename));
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

test('выбирает точный итоговый текст полей в popup и сохраняет его отдельно от обычного ZIP', async ({}, info) => {
  test.setTimeout(75_000);
  const site = await startFixtureServer();
  const extension = await loadTracepack(info);
  try {
    const url = site.baseURL + '/fixture-field-text.html';
    const page = await extension.context.newPage();
    await page.route(url, (route) => route.fulfill({ contentType: 'text/html; charset=utf-8', body: `<!doctype html>
      <label for="memo">Заметка</label><textarea id="memo"></textarea>
      <div id="editor" aria-label="Редактор" contenteditable="true"></div><button id="neighbor">Дальше</button>
      <input id="email" type="email" aria-label="Почта"><input id="password" type="password" aria-label="Пароль">
      <input id="private-note" aria-label="Черновик"><textarea id="long" aria-label="Длинный текст"></textarea>` }));
    await page.goto(url);
    const { session } = await extension.control<{ session: string }>('start', { tabId: await extension.tabId(url) });
    const memo = page.locator('#memo');
    const text = 'a note \nТочная строка для отчёта';
    const editorMarker = 'TRACEPACK-EDITOR-TEXT-MARKER';
    const editorText = editorMarker + '\nВторая строка';
    const address = 'fictional@example.invalid';
    const password = 'TRACEPACK-NEVER-RETAIN-PASSWORD';
    const assigned = 'API key: local-demo-marker';
    await memo.pressSequentially('a note x');
    await memo.press('Backspace');
    await page.keyboard.insertText('\nТочная строка для отчёта');
    await page.locator('#editor').fill(editorMarker);
    await page.locator('#editor').press('Enter');
    await page.keyboard.insertText('Вторая строка');
    await page.locator('#neighbor').click();
    await page.locator('#email').fill(address);
    await page.locator('#password').fill(password);
    await page.locator('#private-note').fill(assigned);
    await page.locator('#long').fill('x'.repeat(16_500));
    await extension.control('stop');

    const plain = { sessions: [session], saveAs: false };
    const getArchive = async (data: Record<string, unknown> = {}) => {
      const { id } = await extension.control<{ id: number }>('export', { ...plain, ...data });
      return downloaded(extension, id, info.outputPath('downloads'));
    };
    const options = await extension.control<FieldTextChoices>('field-texts', { session });
    const memoOptions = options.fields.filter(({ field }) => field === 'Заметка');
    expect(memoOptions).toMatchObject([{ field: 'Заметка', status: 'available', len: text.length }]);
    expect(options.fields).toContainEqual(expect.objectContaining({ field: 'Длинный текст', status: 'truncated' }));
    expect(options.fields).toContainEqual(expect.objectContaining({ field: 'Почта', status: 'protected' }));
    expect(options.fields).toContainEqual(expect.objectContaining({ field: 'Пароль', status: 'protected' }));
    const memoRef = memoOptions[0]!.ref!;
    const editorRef = options.fields.find(({ field }) => field === 'Редактор')!.ref!;
    const worker = extension.context.serviceWorkers().find((item) => item.url().endsWith('/worker.js'))!;
    await worker.evaluate(() => {
      const original = IDBIndex.prototype.openCursor;
      const counts = { scans: 0 };
      IDBIndex.prototype.openCursor = function (...args) {
        if (this.name === 'bySessionSeq') counts.scans++;
        return original.apply(this, args);
      };
      Object.assign(globalThis, { tracepackFixtureScans: counts, restoreTracepackFixtureCursor: () => { IDBIndex.prototype.openCursor = original; } });
    });
    try {
      expect(await extension.control('field-preview', { session, reference: memoRef })).toBe(text);
      expect(await extension.control('field-preview', { session, reference: editorRef })).toBe(editorText);
      const scans = await worker.evaluate(() => (globalThis as unknown as { tracepackFixtureScans: { scans: number } }).tracepackFixtureScans.scans);
      expect(scans).toBe(0);
      await info.attach('field-preview-reads.json', { body: JSON.stringify({ previews: 2, fullLogScans: scans }), contentType: 'application/json' });
    } finally {
      await worker.evaluate(() => (globalThis as unknown as { restoreTracepackFixtureCursor(): void }).restoreTracepackFixtureCursor());
    }
    expect(options.fields).toContainEqual(expect.objectContaining({ field: 'Черновик', status: 'protected' }));
    const events = await extension.control<TraceEvent[]>('inspect', { session });
    const privateValue = events.find((event) => event.type === 'input' && isValueRef(event.data.value)
      && event.data.value.class === 'secret' && event.data.value.len === assigned.length)?.data.value;
    if (!isValueRef(privateValue) || !privateValue.raw_ref) throw new Error('В фикстуре отсутствует защищённая ссылка.');
    const rejectedRef = privateValue.raw_ref;
    await expect(extension.control('export', { ...plain, fieldReferences: [memoRef] })).rejects.toThrow('подтверждение');
    await expect(extension.control('field-preview', { session, reference: rejectedRef })).rejects.toThrow('скрыто');
    await expect(extension.control('export', { ...plain, fieldReferences: [memoRef, rejectedRef], disclose: true })).rejects.toThrow('скрыто');
    await expect(extension.control('export', { ...plain, reference: rejectedRef, disclose: true })).rejects.toThrow('скрыто');
    expect((await extension.control<{ ref: string }[]>('references', { session })).some(({ ref }) => ref === rejectedRef)).toBe(false);
    expect((await extension.control<TraceEvent[]>('inspect', { session })).some((event) => event.type === 'export.reveal')).toBe(false);
    expect(events.some((event) => event.type === 'key' && event.data.printable === true && event.data.code === '')).toBe(true);
    for (const raw of [editorMarker, password, assigned, address, text]) expect(JSON.stringify(events)).not.toContain(raw);

    const extra = await getArchive();
    expect(extra.has('disclosure.json')).toBe(false);
    const values = JSON.parse(extra.get('values.json')!.toString());
    expect(values.inputs).toContainEqual(expect.objectContaining({ field: 'Заметка', class: 'plain', len: text.length }));
    const popup = await extension.context.newPage();
    await popup.setViewportSize({ width: 320, height: 640 });
    await popup.goto(new URL('popup.html', extension.page.url()).href);
    await popup.locator('#private summary').click();
    const memoRow = popup.locator('#field-texts li').filter({ hasText: 'Заметка' });
    const editorRow = popup.locator('#field-texts li').filter({ hasText: 'Редактор' });
    await expect(memoRow.locator('pre')).toBeHidden();
    await memoRow.getByRole('button', { name: /Посмотреть текст/ }).click();
    await expect(memoRow.locator('pre')).toHaveJSProperty('textContent', text);
    await memoRow.getByRole('button', { name: /Скрыть текст/ }).click();
    await expect(memoRow.locator('pre')).toHaveText('');
    await memoRow.getByRole('checkbox').check();
    const allFields = popup.getByRole('button', { name: 'Отметить все доступные поля в списке' });
    await expect(allFields).toBeVisible();
    await allFields.click();
    await expect(editorRow.getByRole('checkbox')).toBeChecked();
    await expect(popup.locator('#field-texts input:checked')).toHaveCount(2);
    await popup.getByRole('button', { name: 'Снять все отметки' }).click();
    await expect(popup.locator('#export-fields')).toBeDisabled();
    await allFields.click();
    await expect(popup.locator('#export-fields')).toHaveText('Скачать ZIP с текстом (2)');
    expect(await popup.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
    await popup.screenshot({ path: info.outputPath('field-text-popup.png'), fullPage: true });
    popup.once('dialog', (dialog) => dialog.dismiss());
    await popup.locator('#export-fields').click();
    expect((await extension.control<TraceEvent[]>('inspect', { session })).some((event) => event.type === 'export.reveal')).toBe(false);
    popup.once('dialog', (dialog) => dialog.accept());
    await popup.locator('#export-fields').click();
    await expect(popup.locator('#message')).toHaveText(/байт.*С раскрытием/, { timeout: 15_000 });
    const item = await extension.page.evaluate(async () => (await chrome.downloads.search({})).sort((a, b) => b.id - a.id)[0]);
    const disclosed = await downloaded(extension, item!.id, info.outputPath('downloads'));
    const disclosure = JSON.parse(disclosed.get('disclosure.json')!.toString());
    expect(disclosure.inputs.map(({ raw }: { raw: string }) => raw)).toEqual([text, editorText]);
    expect(disclosure.inputs.every(({ step, value }: { step: string; value: string }) => step && values.inputs.some((entry: { value: string }) => entry.value === value))).toBe(true);
    const audit = disclosed.get('export.log')!.toString();
    expect(audit.trim().split('\n')).toHaveLength(2);
    expect(audit).not.toContain(editorText);
    const repeat = await getArchive({ fieldReferences: [editorRef, memoRef], disclose: true });
    expect(repeat).toEqual(disclosed);
    const standard = await getArchive();
    expect(standard).toEqual(extra);
    expect([...standard.values()].join('\n')).not.toContain(editorMarker);
    await extension.control('purge', { session });
    const after = await extension.control<FieldTextChoices>('field-texts', { session });
    expect(after.fields).toContainEqual(expect.objectContaining({ field: 'Заметка', status: 'unavailable' }));
    await expect(extension.control('field-preview', { session, reference: memoRef })).rejects.toThrow('недоступен');
  } finally { await extension.context.close(); await site.close(); }
});

test('удаляет чувствительные URL-параметры и заголовки из записи и ZIP по умолчанию', async ({}, info) => {
  const site = await startFixtureServer();
  const extension = await loadTracepack(info);
  try {
    const protectedUrlValues = ['tracepack-audit-session', 'tracepack-audit-jwt'];
    const authorization = 'Bearer tracepack-audit-bearer';
    const cookie = 'tracepack-audit-cookie';
    const url = new URL('/spa-api.html', site.baseURL);
    url.search = new URLSearchParams({ period: '30d', session_key: protectedUrlValues[0]!, jwt: protectedUrlValues[1]! }).toString();
    await extension.context.addCookies([{ name: 'fixture_session', value: cookie, url: site.baseURL }]);
    const page = await extension.context.newPage();
    await page.goto(url.href);
    const { session } = await extension.control<{ session: string }>('start', { tabId: await extension.tabId(url.href) });
    const requested = page.waitForRequest((request) => new URL(request.url()).pathname === '/api/orders' && request.method() === 'POST');
    const status = await page.evaluate(async (token) => (await fetch('/api/orders', {
      method: 'POST', headers: { Authorization: token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ customerId: 'AUDIT-27', items: [{ sku: 'AUDIT-42' }] }),
    })).status, authorization);
    expect(status).toBe(201);
    const headers = await (await requested).allHeaders();
    const authorizationSent = headers.authorization === authorization;
    const cookieSent = headers.cookie?.includes(cookie) === true;
    expect(authorizationSent).toBe(true);
    expect(cookieSent).toBe(true);
    const read = () => extension.control<TraceEvent[]>('inspect', { session });
    await expect.poll(async () => (await read()).some((event) => event.type === 'net' && event.data.status === 201)).toBe(true);
    await extension.control('stop');

    const events = await read();
    const captured = JSON.stringify(events);
    const { id } = await extension.control<{ id: number }>('export', { sessions: [session], saveAs: false });
    const archive = await downloaded(extension, id, info.outputPath('downloads'));
    const exported = [...archive.values()].map((file) => file.toString()).join('\n');
    const secrets = [...protectedUrlValues, authorization, cookie];
    const result = { authorizationSent, cookieSent, capturedSentinels: secrets.map((item) => captured.includes(item)),
      exportedSentinels: secrets.map((item) => exported.includes(item)), keptPeriod: exported.includes('period=30d') };
    const evidence = JSON.stringify(result, null, 2);
    await info.attach('privacy-network.json', { body: Buffer.from(evidence), contentType: 'application/json' });
    if (process.env.TRACEPACK_AUDIT) console.log(evidence);
    expect(result.capturedSentinels).toEqual([false, false, false, false]);
    expect(result.exportedSentinels).toEqual([false, false, false, false]);
    expect(result.keptPeriod).toBe(true);
  } finally { await extension.context.close(); await site.close(); }
});

test('отмечает переход на запрещённый домен и пропускает его DOM', async ({}, info) => {
  const site = await startFixtureServer();
  const extension = await loadTracepack(info);
  try {
    const url = site.baseURL + '/clipboard-target.html';
    const blockedUrl = 'http://bank.tracepack.invalid/private-page';
    const page = await extension.context.newPage();
    await page.route(blockedUrl, (route) => route.fulfill({ contentType: 'text/html',
      body: '<label>Private field <input></label><button>Private button</button>' }));
    await page.goto(url);
    const { session } = await extension.control<{ session: string }>('start', { tabId: await extension.tabId(url) });
    const read = () => extension.control<TraceEvent[]>('inspect', { session });
    await page.goto(blockedUrl);
    await page.getByRole('textbox').fill('tracepack-fixture-private-field');
    await page.getByRole('button').click();
    await expect.poll(async () => (await read()).some((event) => event.type === 'dropped' && event.data.kind === 'privacy.domain')).toBe(true);
    await extension.control('stop');
    const events = await read();
    expect(events).toContainEqual(expect.objectContaining({ type: 'navigate', data: expect.objectContaining({ blocked: true, url: '' }) }));
    expect(events.some((event) => ['input', 'click', 'key', 'net'].includes(event.type))).toBe(false);
    expect(JSON.stringify(events)).not.toContain('bank.tracepack.invalid');
  } finally { await extension.context.close(); await site.close(); }
});

const legacyCookie = 'synthetic-cookie-not-for-export';

async function seedLargeAttempt(extension: ExtensionFixture, total: number, extra: string): Promise<{ session: string; ids: string[] }> {
  const fixture = JSON.parse(await readFile(new URL('../fixtures/traces/clipboard-tabs.json', import.meta.url), 'utf8')) as TraceEvent[];
  const { seq: _seq, ...template } = fixture.find((event) => event.type === 'click')!;
  template.data.cookie = legacyCookie;
  return extension.page.evaluate(async (payload) => {
    const { template, total, extra } = JSON.parse(payload) as { template: EventDraft; total: number; extra: string };
    const { openTracepackCore, uuidv7 } = await import(chrome.runtime.getURL('core.js')) as typeof import('../../src/core/index.js');
    const core = await openTracepackCore();
    const session = uuidv7();
    const common = { ...template, session, process: uuidv7(), ts: Date.now() };
    const actions = Array.from({ length: total }, (_, index) => ({ ...common, id: uuidv7(),
      ts: common.ts + index + 1, data: { ...common.data, extra, index } }));
    const start = { ...common, id: uuidv7(), type: 'session.start', data: { goal: 'Объём записи' } };
    const stop = { ...common, id: uuidv7(), type: 'session.stop', ts: common.ts + total + 1, data: {} };
    try { await core.log.append([start, ...actions, stop].map((event) => ({ event }))); }
    finally { core.close(); }
    return { session, ids: actions.map(({ id }) => id) };
  }, JSON.stringify({ template, total, extra }));
}

test('выгружает большую попытку одним ZIP без потери шагов', async ({}, info) => {
  const extension = await loadTracepack(info);
  try {
    const { session, ids } = await seedLargeAttempt(extension, 60, 'fixture retained observation | '.repeat(230));
    const result = await extension.control<{ id: number; bytes: number; format: string }>('export', { sessions: [session], saveAs: false });
    const archive = await downloaded(extension, result.id, info.outputPath('downloads'));
    const file = archive.get('steps.json')!;
    const parsed = JSON.parse(file.toString()) as { steps: { id: string }[]; evidence: TraceEvent[] };
    expect(file.byteLength).toBeGreaterThan(300_000);
    expect(result.bytes).toBeLessThanOrEqual(300_000);
    expect(result.format).toBe('bundle');
    expect(parsed.steps.map((step) => step.id)).toEqual(ids);
    expect(parsed.evidence.filter((event) => event.type === 'click').map((event) => event.id)).toEqual(ids);
    const evidence = JSON.stringify({ steps: parsed.steps.length, uncompressedSteps: file.byteLength, archive: result.bytes });
    await info.attach('large-attempt.json', { body: Buffer.from(evidence), contentType: 'application/json' });
    if (process.env.TRACEPACK_AUDIT) console.log(evidence);
  } finally { await extension.context.close(); }
});

test('скачивает журнал, когда сжатый бандл превышает бюджет', async ({}, info) => {
  const extension = await loadTracepack(info);
  try {
    const extra = randomBytes(350_000).toString('base64');
    const { session, ids } = await seedLargeAttempt(extension, 1, extra);
    const { id, format, bytes } = await extension.control<{ id: number; format: string; bytes: number }>('export', { sessions: [session], saveAs: false });
    const archive = await downloaded(extension, id, info.outputPath('downloads'));
    const journal = archive.get('events.ndjson')!.toString();
    const events = journal.trimEnd().split('\n').map((line) => JSON.parse(line) as TraceEvent);
    expect(format).toBe('journal');
    expect(events.map(({ type }) => type)).toEqual(['session.start', 'click', 'session.stop']);
    expect(events[1]).toMatchObject({ id: ids[0], data: { extra } });
    expect(journal).not.toContain(legacyCookie);
    if (process.env.TRACEPACK_AUDIT) console.log(JSON.stringify({ format, events: events.length, bytes }));
  } finally { await extension.context.close(); }
});
