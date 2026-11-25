import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { isAbsolute, relative } from 'node:path';
import { expect, test } from '@playwright/test';
import { loadTracepack } from '../fixtures/browser/extension.js';
import type { ExtensionFixture } from '../fixtures/browser/extension.js';
import { startFixtureServer } from '../fixtures/browser/server.js';
import { readZip } from '../fixtures/zip.js';
import type { EventDraft, TraceEvent } from '../../src/schema/events.js';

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
