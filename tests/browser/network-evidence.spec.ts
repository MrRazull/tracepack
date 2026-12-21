import { createServer } from 'node:http';
import type { ServerResponse } from 'node:http';
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { loadTracepack } from '../fixtures/browser/extension.js';
import { derive } from '../../src/derive/bundle.js';
import { isValueRef } from '../../src/schema/events.js';
import type { TraceEvent } from '../../src/schema/events.js';

test.describe.configure({ timeout: 60_000 });

const firstChunk = 'start\n' + 'a'.repeat(2048);
const lastChunk = '\nlast:42';

async function localResponses() {
  const pending = new Map<string, ServerResponse>();
  const server = createServer((request, response) => {
    const path = request.url ?? '/';
    if (path === '/') {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      response.end(`<!doctype html><meta charset="utf-8"><title>Локальные сетевые проверки</title>
        <form><button id="filters" value="GET">Применить фильтры</button><button id="save" value="POST">Сохранить</button>
        <output role="status"></output></form>
        <script>document.querySelector('form').onsubmit = async (event) => {
          event.preventDefault();
          const method = event.submitter.value;
          const response = await fetch('/results', {method});
          const result = await response.json();
          document.querySelector('output').textContent = result.message;
        };</script>`);
    } else if (path.includes('/stream/')) {
      response.writeHead(202, { 'content-type': 'text/plain; charset=utf-8',
        'cache-control': 'no-store, no-transform', 'x-content-type-options': 'nosniff',
        'x-fixture-private': 'private-header-marker' });
      response.flushHeaders();
      response.write(firstChunk);
      pending.set(path, response);
    } else if (path.startsWith('/wait/')) {
      pending.set(path, response);
    } else if (path.startsWith('/redirect/')) {
      response.writeHead(302, { location: '/object' });
      response.end();
    } else if (path === '/bytes') {
      response.writeHead(200, { 'content-type': 'application/octet-stream' });
      response.end(Buffer.from([0, 1, 2]));
    } else if (path === '/results') {
      response.writeHead(request.method === 'POST' ? 201 : 200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ message: request.method === 'POST' ? 'Изменение принято' : 'Отобрано три записи' }));
    } else {
      response.writeHead(path === '/empty' ? 204 : 200, { 'content-type': 'application/json; charset=utf-8' });
      response.end(path === '/invalid' ? '{broken' : path === '/null' ? 'null' : path === '/empty' ? '' : '{"ok":true,"rows":[{"id":42}]}');
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Фикстура не открыла локальный TCP-порт.');
  return {
    url: 'http://127.0.0.1:' + address.port + '/', pending,
    close: () => new Promise<void>((resolve, reject) => {
      server.close((error) => { if (error) reject(error); else resolve(); });
      server.closeAllConnections();
    }),
  };
}

async function openStreams(page: Page, group: string): Promise<void> {
  await page.evaluate((group) => {
    const state = document.documentElement.dataset;
    delete state.fetchHeaders;
    delete state.xhrHeaders;
    delete state.fetchLast;
    delete state.xhrLast;
    void fetch('/stream/' + group + '/fetch').then(async (response) => {
      state.fetchHeaders = String(response.status);
      state.fetchLast = (await response.text()).split('\n').at(-1);
    });
    const xhr = new XMLHttpRequest();
    xhr.open('GET', '/stream/' + group + '/xhr');
    xhr.addEventListener('readystatechange', () => {
      if (xhr.readyState === xhr.HEADERS_RECEIVED) state.xhrHeaders = String(xhr.status);
    });
    xhr.addEventListener('load', () => { state.xhrLast = xhr.responseText.split('\n').at(-1); });
    xhr.send();
  }, group);
  await expect.poll(() => page.evaluate(() => {
    const state = document.documentElement.dataset;
    return [state.fetchHeaders, state.xhrHeaders, state.fetchLast, state.xhrLast];
  })).toEqual(['202', '202', undefined, undefined]);
}

test('записывает все повторные фильтры из URLSearchParams', async ({}, info) => {
  const site = await localResponses();
  const extension = await loadTracepack(info);
  try {
    const page = await extension.context.newPage();
    await page.goto(site.url);
    const { session } = await extension.control<{ session: string }>('start', { tabId: await extension.tabId(site.url) });
    const posting = page.waitForRequest((request) => new URL(request.url()).pathname === '/results');
    const status = await page.evaluate(async () => (await fetch('/results', {
      method: 'POST', body: new URLSearchParams([['category', 'books'], ['category', 'gifts'], ['category', 'books'], ['view', 'table']]),
    })).status);
    expect(status).toBe(201);
    expect(new URLSearchParams((await posting).postData()!).getAll('category')).toEqual(['books', 'gifts', 'books']);
    await extension.control('stop');
    const events = await extension.control<TraceEvent[]>('inspect', { session });
    const network = events.find((event) => event.type === 'net' && event.data.method === 'POST');
    expect(network?.data.req_shape).toEqual(['category[]', 'view']);
    const body = network?.data.body_values;
    const value = body && typeof body === 'object' && !Array.isArray(body) ? body.req : null;
    if (!isValueRef(value) || !value.raw_ref) throw new Error('В фикстуре отсутствует сохранённое тело запроса.');
    const captured = await extension.page.evaluate(async (ref) => {
      const { openTracepackCore } = await import(chrome.runtime.getURL('core.js')) as typeof import('../../src/core/index.js');
      const core = await openTracepackCore();
      try { return await core.vault.readRaw(ref); }
      finally { core.close(); }
    }, value.raw_ref);
    expect(JSON.parse(captured!)).toEqual({ category: ['books', 'gifts', 'books'], view: 'table' });
  } finally { await extension.context.close(); await site.close(); }
});

test('получает заголовки удерживаемого потока до Stop и оставляет страницу читать тело после Stop', async ({}, info) => {
  const site = await localResponses();
  const extension = await loadTracepack(info);
  try {
    const page = await extension.context.newPage();
    await page.goto(site.url);
    const tabId = await extension.tabId(site.url);
    await extension.page.evaluate((tab) => chrome.tabs.sendMessage(tab, { channel: 'tracepack.capture', op: 'refresh' }), tabId);
    const finish = async (group: string) => {
      for (const kind of ['fetch', 'xhr']) site.pending.get('/stream/' + group + '/' + kind)!.end(lastChunk);
      await expect.poll(() => page.evaluate(() =>
        [document.documentElement.dataset.fetchLast, document.documentElement.dataset.xhrLast])).toEqual(['last:42', 'last:42']);
    };
    await openStreams(page, 'idle');
    await finish('idle');
    const { session } = await extension.control<{ session: string }>('start', { tabId });
    await openStreams(page, 'active');
    await extension.control('stop');
    const events = await extension.control<TraceEvent[]>('inspect', { session });
    const observed = events.filter((event) => event.type === 'net' && String(event.data.url).includes('/stream/'));
    expect(observed.map((event) => event.data.kind).sort()).toEqual(['fetch', 'xhr']);
    for (const event of observed) {
      expect(event.data).toMatchObject({ status: 202, capture_state: 'inflight', response_body_status: 'unavailable',
        headers_at: expect.any(Number), transport_effect: 'read',
        response_headers: { 'content-type': 'text/plain' } });
      expect(events.filter((item) => item.data.net === event.id && item.dropped?.kind === 'net.inflight')).toHaveLength(1);
    }
    expect(JSON.stringify(events)).not.toContain('private-header-marker');
    await finish('active');
    await info.attach('streaming.json', { body: JSON.stringify(observed.map((event) => event.data)), contentType: 'application/json' });
  } finally { await extension.context.close(); await site.close(); }
});

test('форма с GET сохраняет чтение и видимый результат, POST сохраняет отдельное наблюдение записи', async ({}, info) => {
  const site = await localResponses();
  const extension = await loadTracepack(info);
  try {
    const page = await extension.context.newPage();
    await page.goto(site.url);
    const { session } = await extension.control<{ session: string }>('start', { tabId: await extension.tabId(site.url) });
    const read = () => extension.control<TraceEvent[]>('inspect', { session });
    for (const [id, message] of [['filters', 'Отобрано три записи'], ['save', 'Изменение принято']] as const) {
      await page.locator('#' + id).click();
      await expect(page.locator('output')).toHaveText(message);
      await expect.poll(async () => (await read()).filter((event) => event.type === 'notification')
        .map((event) => event.data.text), { timeout: 12_000, message: 'Уведомление: ' + message }).toContain(message);
    }
    await extension.control('stop');
    const bundle = derive(await read()).files;
    const requests = JSON.parse(bundle['api.json']!).requests;
    expect(requests).toEqual(expect.arrayContaining([
      expect.objectContaining({ method: 'GET', effect: 'read', status: 200 }),
      expect.objectContaining({ method: 'POST', effect: 'mutating', status: 201 }),
    ]));
    const outcomes = JSON.parse(bundle['verify.json']!).outcomes;
    expect(outcomes).toEqual(expect.arrayContaining([
      expect.objectContaining({ scope: 'ui', status: 'evidence_observed', responses: [expect.objectContaining({ method: 'GET' })] }),
      expect.objectContaining({ scope: 'http_write', status: 'evidence_observed', responses: [expect.objectContaining({ method: 'POST' })] }),
    ]));
    await info.attach('form-outcomes.json', { body: JSON.stringify({ requests, outcomes }), contentType: 'application/json' });
  } finally { await extension.context.close(); await site.close(); }
});

test('HAR сохраняет оба ответа редиректа и полученные заголовки незаконченных потоков', async ({}, info) => {
  const site = await localResponses();
  const extension = await loadTracepack(info);
  try {
    const page = await extension.context.newPage();
    await page.goto(site.url);
    const tabId = await extension.tabId(site.url);
    const { session } = await extension.control<{ session: string }>('start', { tabId });
    await extension.control('debugger', { enabled: true, tabId });
    expect(await page.evaluate(async () => (await (await fetch('/redirect/cdp')).json()).ok)).toBe(true);
    const read = () => extension.control<TraceEvent[]>('inspect', { session });
    await expect.poll(async () => (await read()).some((event) => event.data.kind === 'debugger' && event.data.url === site.url + 'object')).toBe(true);
    await openStreams(page, 'har');
    await extension.control('stop');
    const network = (await read()).filter((event) => event.type === 'net' && event.data.kind === 'debugger');
    for (const [path, status] of [['redirect/cdp', 302], ['object', 200]] as const) {
      expect(network.find((event) => event.data.url === site.url + path)?.data).toMatchObject({ status, redirected: true, capture_state: 'response' });
    }
    for (const transport of ['fetch', 'xhr']) {
      const path = '/stream/har/' + transport;
      expect(network.find((event) => event.data.url === site.url + path.slice(1))?.data).toMatchObject({
        status: 202, response_headers: { 'content-type': 'text/plain' }, capture_state: 'inflight', response_body_status: 'unavailable' });
      site.pending.get(path)!.end(lastChunk);
    }
    await expect.poll(() => page.evaluate(() => [document.documentElement.dataset.fetchLast, document.documentElement.dataset.xhrLast]))
      .toEqual(['last:42', 'last:42']);
  } finally { await extension.context.close(); await site.close(); }
});

test('различает XHR JSON, редирект, opaque, недоступное тело и отмену до или после заголовков', async ({}, info) => {
  test.setTimeout(60_000);
  const site = await localResponses();
  const extension = await loadTracepack(info);
  try {
    const page = await extension.context.newPage();
    await page.goto(site.url);
    const tabId = await extension.tabId(site.url);
    const { session } = await extension.control<{ session: string }>('start', { tabId });
    const ready = await extension.page.evaluate((id) =>
      chrome.tabs.sendMessage(id, { channel: 'tracepack.capture', op: 'refresh' }, { frameId: 0 }), tabId);
    expect(ready).toMatchObject({ ok: true });
    const native = await page.evaluate(async () => {
      const readXhr = (path: string, type: XMLHttpRequestResponseType) => new Promise<{ status: number; response: unknown }>((resolve) => {
        const xhr = new XMLHttpRequest();
        xhr.open('GET', path);
        xhr.responseType = type;
        xhr.onload = () => resolve({ status: xhr.status, response: xhr.response });
        xhr.send();
      });
      const follow = await fetch('/redirect/fetch');
      const opaque = await fetch('/redirect/manual', { redirect: 'manual' });
      const bytes = await (await fetch('/bytes')).arrayBuffer();
      await (await fetch('/method/inherited', Object.create({ method: 'POST' }) as RequestInit)).text();
      let getterCalls = 0;
      await (await fetch('/method/getter', { get method() { getterCalls += 1; return 'POST'; } })).text();
      const base = document.createElement('base');
      base.href = '/selected/';
      document.head.append(base);
      const relative = new XMLHttpRequest();
      relative.open('GET', 'xhr-relative');
      base.href = '/next/';
      await new Promise<void>((resolve) => { relative.onloadend = () => resolve(); relative.send(); });
      await (await fetch('fetch-relative')).text();
      base.remove();
      const controller = new AbortController();
      const rejected = fetch('/wait/fetch', { signal: controller.signal }).then(() => '', (error: Error) => error.name);
      const early = new XMLHttpRequest();
      early.open('GET', '/wait/xhr');
      const aborted = new Promise<number>((resolve) => { early.onabort = () => resolve(early.status); });
      early.send();
      const held = await fetch('/stream/abort/fetch', { signal: controller.signal });
      const interrupted = held.text().then(() => '', (error: Error) => error.name);
      const lateXhr = new XMLHttpRequest();
      lateXhr.open('GET', '/stream/abort/xhr');
      const lateHeaders = new Promise<number>((resolve) => {
        lateXhr.onreadystatechange = () => { if (lateXhr.readyState === lateXhr.HEADERS_RECEIVED) resolve(lateXhr.status); };
      });
      lateXhr.send();
      const status = await lateHeaders;
      controller.abort();
      early.abort();
      lateXhr.abort();
      return { redirect: [follow.redirected, follow.status], json: await follow.json(), opaque: [opaque.type, opaque.status],
        bytes: bytes.byteLength, types: await Promise.all(['/redirect/xhr', '/invalid', '/null', '/empty'].map((path) => readXhr(path, 'json'))),
        rejected: await rejected, aborted: await aborted, late: [held.status, status, await interrupted], getterCalls };
    });
    const json = { ok: true, rows: [{ id: 42 }] };
    expect(native).toEqual({ redirect: [true, 200], json, opaque: ['opaqueredirect', 0], bytes: 3,
      types: [{ status: 200, response: json }, { status: 200, response: null }, { status: 200, response: null }, { status: 204, response: null }],
      rejected: 'AbortError', aborted: 0, late: [202, 202, 'AbortError'], getterCalls: 1 });
    const read = () => extension.control<TraceEvent[]>('inspect', { session });
    await expect.poll(async () => (await read()).filter((event) => event.type === 'net').length, { timeout: 12_000 }).toBe(15);
    await extension.control('stop');
    const events = (await read()).filter((event) => event.type === 'net');
    await info.attach('network.json', { body: JSON.stringify(events.map((event) => event.data)), contentType: 'application/json' });
    const byPath = (path: string) => events.find((event) => new URL(String(event.data.url)).pathname === path)?.data;
    for (const transport of ['fetch', 'xhr']) {
      expect(byPath('/redirect/' + transport)).toMatchObject({ redirected: true, status: 200,
        response_body_status: 'captured', res_shape: { ok: 'boolean', rows: [{ id: 'number' }] } });
      expect(byPath('/redirect/' + transport)).not.toHaveProperty('request_url_exact');
      expect(byPath('/wait/' + transport)).toMatchObject({ capture_state: 'aborted', status: null, response_body_status: 'unavailable' });
      expect(byPath('/wait/' + transport)).not.toHaveProperty('headers_at');
      expect(byPath('/stream/abort/' + transport), transport).toMatchObject({ capture_state: 'aborted', status: 202,
        response_body_status: 'unavailable', response_headers: { 'content-type': 'text/plain' } });
    }
    expect(byPath('/redirect/manual')).toMatchObject({ capture_state: 'opaque', redirected: true, status: null, response_body_status: 'unavailable' });
    expect(byPath('/bytes')).toMatchObject({ capture_state: 'response', status: 200, response_body_status: 'unavailable' });
    expect(byPath('/method/inherited')).toMatchObject({ method: 'POST', transport_effect: 'mutating' });
    expect(byPath('/method/getter')).toMatchObject({ method: 'UNKNOWN', transport_effect: 'unknown' });
    for (const path of ['/selected/xhr-relative', '/next/fetch-relative']) expect(byPath(path)).toMatchObject({ request_url_exact: true });
    for (const path of ['/null', '/invalid']) expect(byPath(path)).toMatchObject({ status: 200, response_body_status: 'unavailable' });
    expect(byPath('/empty')).toMatchObject({ status: 204, response_body_status: 'empty' });
  } finally { await extension.context.close(); await site.close(); }
});
