import { readFile } from 'node:fs/promises';
import { isAbsolute, relative } from 'node:path';
import { expect, test } from '@playwright/test';
import { loadTracepack } from '../fixtures/browser/extension.js';
import type { ExtensionFixture } from '../fixtures/browser/extension.js';
import { startFixtureServer } from '../fixtures/browser/server.js';
import { readZip } from '../fixtures/zip.js';
import type { TraceEvent } from '../../src/schema/events.js';

type BodyStatus = 'json_null' | 'empty' | 'captured' | 'truncated' | 'unavailable';

interface OutcomeResponse {
  event: string;
  method: string;
  status: number | null;
  body_status: BodyStatus;
}

interface OutcomeNotification {
  event: string;
  text: string | null;
  visible: boolean | null;
  response: string | null;
}

interface OutcomeReread {
  event: string;
  response: string;
  status: number | null;
  body_status: BodyStatus;
}

interface Outcome {
  step: string;
  status: 'evidence_observed' | 'insufficient_data';
  responses: OutcomeResponse[];
  notifications: OutcomeNotification[];
  rereads: OutcomeReread[];
}

interface ApiRequest {
  id: string;
  method: string;
  url: string;
  status: number | null;
  steps: string[];
}

interface VerifyFile {
  checks: unknown[];
  outcomes: Outcome[];
  diagnostics?: {
    excluded_network?: { event: string; reason: 'telemetry' | 'timing' }[];
  };
}

async function downloaded(extension: ExtensionFixture, id: number, downloadRoot: string): Promise<Map<string, Buffer>> {
  const locate = () => extension.page.evaluate(async (itemId) => {
    const [item] = await chrome.downloads.search({ id: itemId });
    return { done: item?.state === 'complete', filename: item?.filename ?? '', data: item?.url.startsWith('data:application/zip') };
  }, id);
  await expect.poll(async () => (await locate()).done, { timeout: 15_000 }).toBe(true);
  const item = await locate();
  expect(item.data).toBe(true);
  const location = relative(downloadRoot, item.filename);
  if (!location || location.startsWith('..') || isAbsolute(location)) throw new Error('Загрузка оказалась вне профиля фикстуры.');
  return readZip(await readFile(item.filename));
}

function buttonId(event: TraceEvent): string | null {
  if (event.type !== 'click') return null;
  const element = event.data.element;
  return element && typeof element === 'object' && !Array.isArray(element)
    && element.attrs && typeof element.attrs === 'object' && !Array.isArray(element.attrs)
    && typeof element.attrs.id === 'string' ? element.attrs.id : null;
}

function clickFor(events: readonly TraceEvent[], id: string): TraceEvent {
  const event = events.find((candidate) => buttonId(candidate) === id);
  if (!event) throw new Error(`Не найдено событие кнопки ${id}.`);
  return event;
}

function outcomeFor(verify: VerifyFile, step: string): Outcome {
  const outcome = verify.outcomes.find((candidate) => candidate.step === step);
  if (!outcome) throw new Error(`Не найден outcome для шага ${step}.`);
  return outcome;
}

test('выводит проверяемые исходы локальных действий, ответы API и уведомления', async ({}, info) => {
  test.setTimeout(90_000);
  const site = await startFixtureServer();
  const extension = await loadTracepack(info);
  try {
    const url = site.baseURL + '/outcomes.html';
    const fields = Array.from({ length: 48 }, (_, index) =>
      `<label>Поле ${index + 1}<input id="field-${index + 1}" name="field-${index + 1}" value="fixture-${index + 1}"></label>`,
    ).join('');
    const html = `<!doctype html><meta charset="utf-8"><title>Tracepack local outcomes fixture</title>
      <form id="large-form">${fields}
        <button id="save-with-toast" data-testid="save-with-toast" type="button">Save and confirm</button>
        <button id="save-no-toast" data-testid="save-no-toast" type="button">Save silently</button>
        <button id="save-empty" data-testid="save-empty" type="button">Save empty response</button>
        <button id="load-unavailable" data-testid="load-unavailable" type="button">Load binary report</button>
        <button id="load-captured" data-testid="load-captured" type="button">Load captured response</button>
        <button id="load-truncated" data-testid="load-truncated" type="button">Load large response</button>
        <button id="write-ambiguous" data-testid="write-ambiguous" type="button">Run ambiguous writes</button>
      </form>
      <div id="portal-root">
        <div id="stale-alert" role="alert">Previous save completed before recording.</div>
        <div id="toast" role="status" hidden></div>
        <div id="private-live" aria-live="polite" hidden></div>
      </div>
      <div id="notice-host"></div>
      <script>
        const toast = document.querySelector('#toast');
        const privateLive = document.querySelector('#private-live');
        const shadow = document.querySelector('#notice-host').attachShadow({ mode: 'open' });
        const showToast = (text, delay = 220, duration = 420) => {
          setTimeout(() => {
            toast.textContent = text;
            toast.hidden = false;
            setTimeout(() => { toast.hidden = true; }, duration);
          }, delay);
        };
        document.querySelector('#large-form').addEventListener('click', async (event) => {
          const button = event.target.closest('button[data-testid]');
          if (!button) return;
          const action = button.id;
          if (action === 'save-with-toast') {
            void fetch('/api/rum/timing', { method: 'POST', body: 'fixture-step=save' });
            await fetch('/api/items/23', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: '{"state":"saved"}' });
            privateLive.textContent = 'Contact: outcomes-fixture@example.invalid';
            showToast('Item 23 saved successfully', 120, 520);
            const shadowNotice = document.createElement('div');
            shadowNotice.setAttribute('role', 'alert');
            shadowNotice.textContent = 'Item 23 synced';
            shadow.append(shadowNotice);
            setTimeout(() => shadowNotice.remove(), 120);
            const longNotice = document.createElement('div');
            longNotice.setAttribute('role', 'status');
            longNotice.textContent = 'Details from local fixture. '.repeat(12);
            shadow.append(longNotice);
            await new Promise((resolve) => setTimeout(resolve, 25));
            const reread = await fetch('/api/items/23');
            await reread.json();
          } else if (action === 'save-no-toast') {
            await fetch('/api/items/23', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: '{"state":"saved-silently"}' });
          } else if (action === 'save-empty') {
            await new Promise((resolve) => {
              const xhr = new XMLHttpRequest();
              xhr.open('PUT', '/api/items/empty');
              xhr.setRequestHeader('content-type', 'application/json');
              xhr.addEventListener('loadend', resolve, { once: true });
              xhr.send('{"state":"unknown"}');
            });
            showToast('Save response did not include a body', 160, 520);
          } else if (action === 'load-unavailable') {
            const response = await fetch('/api/items/unavailable', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: '{"report":"requested"}' });
            await response.arrayBuffer();
            showToast('Binary report loaded', 160, 520);
          } else if (action === 'load-captured') {
            const response = await fetch('/api/items/captured');
            await response.json();
          } else if (action === 'load-truncated') {
            const response = await fetch('/api/items/truncated', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: '{"large":"requested"}' });
            await response.json();
            showToast('Large response received', 160, 520);
          } else if (action === 'write-ambiguous') {
            await Promise.all([
              fetch('/api/items/ambiguous', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"write":"first"}' }).then((response) => response.json()),
              fetch('/api/items/ambiguous', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"write":"second"}' }).then((response) => response.json()),
            ]);
            showToast('Several possible reads completed', 160, 520);
          }
        });
      </script>`;

    const page = await extension.context.newPage();
    await page.route(url, (route) => route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: html }));

    const requests: { url: string; method: string }[] = [];
    let ambiguousWrites = 0;
    await page.route('**/api/**', async (route) => {
      const request = route.request();
      const requestUrl = request.url();
      const { pathname } = new URL(requestUrl);
      const method = request.method();
      requests.push({ url: requestUrl, method });
      if (pathname === '/api/rum/timing' && method === 'POST') {
        await route.fulfill({ status: 204, body: '' });
      } else if (pathname === '/api/items/23' && method === 'PUT') {
        await route.fulfill({ status: 200, contentType: 'application/json; charset=utf-8', body: 'null' });
      } else if (pathname === '/api/items/23' && method === 'GET') {
        await new Promise((resolve) => setTimeout(resolve, 320));
        await route.fulfill({ status: 200, contentType: 'application/json; charset=utf-8', body: JSON.stringify({ id: 23, state: 'saved' }) });
      } else if (pathname === '/api/items/empty' && method === 'PUT') {
        await route.fulfill({ status: 200, contentType: 'application/json; charset=utf-8', body: '' });
      } else if (pathname === '/api/items/unavailable' && method === 'PUT') {
        await route.fulfill({ status: 200, contentType: 'application/pdf', body: Buffer.from('%PDF-1.4 local fixture') });
      } else if (pathname === '/api/items/captured' && method === 'GET') {
        await route.fulfill({ status: 200, contentType: 'application/json; charset=utf-8', body: JSON.stringify({ id: 42, state: 'ready' }) });
      } else if (pathname === '/api/items/truncated' && method === 'PUT') {
        await route.fulfill({ status: 200, contentType: 'application/json; charset=utf-8', body: JSON.stringify({ detail: 'x'.repeat(20_000) }) });
      } else if (pathname === '/api/items/ambiguous' && method === 'POST') {
        ambiguousWrites += 1;
        await new Promise((resolve) => setTimeout(resolve, 80));
        await route.fulfill({ status: 200, contentType: 'application/json; charset=utf-8', body: JSON.stringify({ write: ambiguousWrites }) });
      } else {
        await route.fulfill({ status: 404, contentType: 'application/json; charset=utf-8', body: JSON.stringify({ error: 'fixture route not found' }) });
      }
    });

    await page.goto(url);
    expect(await page.locator('#large-form').evaluate((form) => form.children.length)).toBeGreaterThan(32);
    expect(await page.locator('#stale-alert').evaluate((alert) => alert.parentElement?.closest('form') === null)).toBe(true);
    expect(await page.locator('#toast').evaluate((toast) => toast.parentElement?.closest('form') === null)).toBe(true);

    const started = await extension.control<{ session: string }>('start', {
      goal: 'Проверить локальные уведомления и исходы API', tabId: await extension.tabId(url),
    });
    const read = (): Promise<TraceEvent[]> => extension.control('inspect', { session: started.session });
    const click = async (id: string): Promise<TraceEvent> => {
      await page.bringToFront();
      await page.getByTestId(id).click({ timeout: 8000 });
      await expect.poll(async () => (await read()).some((event) => buttonId(event) === id), { timeout: 12_000 }).toBe(true);
      return clickFor(await read(), id);
    };
    const waitForToast = async (text: string): Promise<void> => {
      await expect.poll(async () => (await read()).some((event) => event.type === 'notification'
        && event.data.text === text && event.data.visible === true), { timeout: 12_000 }).toBe(true);
      await expect(page.locator('#toast')).toBeHidden({ timeout: 5_000 });
    };
    const waitForNet = async (path: string, method: string, count: number): Promise<void> => {
      await expect.poll(async () => (await read()).filter((event) => event.type === 'net'
        && event.data.method === method && typeof event.data.url === 'string'
        && new URL(event.data.url).pathname === path).length, { timeout: 15_000 }).toBe(count);
    };

    const successClick = await click('save-with-toast');
    await waitForToast('Item 23 saved successfully');
    await waitForNet('/api/items/23', 'PUT', 1);
    await waitForNet('/api/items/23', 'GET', 1);

    const silentClick = await click('save-no-toast');
    await waitForNet('/api/items/23', 'PUT', 2);
    expect(await page.locator('#stale-alert').isVisible()).toBe(true);

    const emptyClick = await click('save-empty');
    await waitForToast('Save response did not include a body');
    await waitForNet('/api/items/empty', 'PUT', 1);

    const unavailableClick = await click('load-unavailable');
    await waitForToast('Binary report loaded');
      await waitForNet('/api/items/unavailable', 'PUT', 1);

    const capturedClick = await click('load-captured');
    await waitForNet('/api/items/captured', 'GET', 1);

    const truncatedClick = await click('load-truncated');
    await waitForToast('Large response received');
      await waitForNet('/api/items/truncated', 'PUT', 1);

    const ambiguousClick = await click('write-ambiguous');
    await waitForToast('Several possible reads completed');
      await waitForNet('/api/items/ambiguous', 'POST', 2);

    await extension.control('stop');
    const events = await read();
    const clickEvents = {
      success: clickFor(events, 'save-with-toast'), silent: clickFor(events, 'save-no-toast'),
      empty: clickFor(events, 'save-empty'), unavailable: clickFor(events, 'load-unavailable'),
      captured: clickFor(events, 'load-captured'), truncated: clickFor(events, 'load-truncated'),
      ambiguous: clickFor(events, 'write-ambiguous'),
    };
    expect(clickEvents.success.id).toBe(successClick.id);
    expect(clickEvents.silent.id).toBe(silentClick.id);
    expect(clickEvents.empty.id).toBe(emptyClick.id);
    expect(clickEvents.unavailable.id).toBe(unavailableClick.id);
    expect(clickEvents.captured.id).toBe(capturedClick.id);
    expect(clickEvents.truncated.id).toBe(truncatedClick.id);
    expect(clickEvents.ambiguous.id).toBe(ambiguousClick.id);

    const state = events.find((event) => event.type === 'state' && event.data.step === successClick.id);
    expect(state?.data.truncated).toBe(true);
    const bodyStatuses = events.filter((event) => event.type === 'net').map((event) => ({
      method: event.data.method,
      path: typeof event.data.url === 'string' ? new URL(event.data.url).pathname : '',
      status: event.data.status,
      body: event.data.response_body_status,
    }));
    expect(bodyStatuses).toContainEqual({ method: 'PUT', path: '/api/items/23', status: 200, body: 'json_null' });
    expect(bodyStatuses).toContainEqual({ method: 'GET', path: '/api/items/23', status: 200, body: 'captured' });
    expect(bodyStatuses).toContainEqual({ method: 'PUT', path: '/api/items/empty', status: 200, body: 'empty' });
    expect(bodyStatuses).toContainEqual({ method: 'PUT', path: '/api/items/unavailable', status: 200, body: 'unavailable' });
    expect(bodyStatuses).toContainEqual({ method: 'GET', path: '/api/items/captured', status: 200, body: 'captured' });
    expect(bodyStatuses).toContainEqual({ method: 'PUT', path: '/api/items/truncated', status: 200, body: 'truncated' });
    expect(bodyStatuses.filter((item) => item.method === 'POST' && item.path === '/api/items/ambiguous'
      && item.body === 'captured')).toHaveLength(2);

    const serializedEvents = JSON.stringify(events);
    expect(serializedEvents).not.toContain('outcomes-fixture@example.invalid');
    const successNotifications = events.filter((event) => event.type === 'notification' && event.data.step === successClick.id);
    expect(successNotifications.some((event) => event.data.kind === 'status' && ['appeared', 'changed'].includes(String(event.data.change))
      && event.data.visible === true
      && event.data.text === 'Item 23 saved successfully')).toBe(true);
    expect(successNotifications.some((event) => event.data.kind === 'alert' && event.data.visible === true
      && event.data.text === 'Item 23 synced')).toBe(true);
    expect(successNotifications.some((event) => event.data.text_truncated === true
      && typeof event.data.text === 'string' && event.data.text.length <= 160)).toBe(true);
    expect(events).toContainEqual(expect.objectContaining({ type: 'dropped', data: expect.objectContaining({
      kind: 'notification.text', step: successClick.id,
    }) }));
    expect(successNotifications.some((event) => event.data.kind === 'live' && ['appeared', 'changed'].includes(String(event.data.change))
      && event.data.visible === false
      && (event.data.text === null || event.data.text === '[redacted]'))).toBe(true);
    expect(events.some((event) => event.type === 'notification' && event.data.text === 'Previous save completed before recording.'
      && event.data.step === silentClick.id)).toBe(false);

    const itemRequests = requests.filter((request) => request.url === site.baseURL + '/api/items/23').map((request) => request.method);
    expect(itemRequests).toEqual(['PUT', 'GET', 'PUT']);

    const { id } = await extension.control<{ id: number }>('export', { sessions: [started.session], saveAs: false });
    const archive = await downloaded(extension, id, info.outputPath('downloads'));
    const verify = JSON.parse(archive.get('verify.json')!.toString('utf8')) as VerifyFile;
    const api = JSON.parse(archive.get('api.json')!.toString('utf8')) as { requests: ApiRequest[] };
    const success = outcomeFor(verify, successClick.id);
    const silent = outcomeFor(verify, silentClick.id);
    const empty = outcomeFor(verify, emptyClick.id);
    const ambiguous = outcomeFor(verify, ambiguousClick.id);

    expect(success.status).toBe('evidence_observed');
    expect(success.responses).toContainEqual(expect.objectContaining({ status: 200, body_status: 'json_null' }));
    const put = success.responses.find((response) => response.method === 'PUT' && response.body_status === 'json_null');
    expect(put).toBeDefined();
    expect(success.rereads).toContainEqual(expect.objectContaining({ response: put?.event, status: 200, body_status: 'captured' }));
    expect(success.notifications.some((notification) => notification.visible === true
      && notification.text === 'Item 23 saved successfully')).toBe(true);

    expect(silent.status).toBe('insufficient_data');
    expect(silent.responses.some((response) => response.status === 200 && response.body_status === 'json_null')).toBe(true);
    expect(silent.notifications.some((notification) => notification.text === 'Previous save completed before recording.')).toBe(false);
    expect(empty.status).toBe('evidence_observed');
    expect(empty.responses.some((response) => response.status === 200 && response.body_status === 'empty')).toBe(true);
    expect(empty.notifications.some((notification) => notification.visible === true
      && notification.text === 'Save response did not include a body')).toBe(true);
    const unavailable = outcomeFor(verify, unavailableClick.id);
    expect(unavailable.status).toBe('insufficient_data');
    expect(unavailable.responses[0]?.body_status).toBe('unavailable');
    expect(unavailable.notifications.some((notification) => notification.visible === true
      && notification.text === 'Binary report loaded' && notification.response === unavailable.responses[0]?.event)).toBe(true);
    const truncated = outcomeFor(verify, truncatedClick.id);
    expect(truncated.status).toBe('insufficient_data');
    expect(truncated.responses[0]?.body_status).toBe('truncated');
    expect(truncated.notifications.some((notification) => notification.visible === true
      && notification.text === 'Large response received' && notification.response === truncated.responses[0]?.event)).toBe(true);
    expect(ambiguous.status).toBe('insufficient_data');
    expect(ambiguous.responses).toHaveLength(2);
    expect(ambiguous.notifications.some((notification) => notification.text === 'Several possible reads completed'
      && notification.response === null)).toBe(true);

    const telemetry = api.requests.find((request) => new URL(request.url).pathname === '/api/rum/timing');
    expect(telemetry).toBeDefined();
    expect(telemetry?.steps).toContain(successClick.id);
    expect(verify.diagnostics?.excluded_network).toContainEqual({ event: telemetry?.id, reason: 'timing' });

    const result = {
      bodyStatuses,
      outcomes: [success, silent, empty, outcomeFor(verify, unavailableClick.id), outcomeFor(verify, truncatedClick.id), ambiguous]
        .map(({ step, status, responses, notifications, rereads }) => ({ step, status, responses, notifications, rereads })),
      telemetry: { id: telemetry?.id, steps: telemetry?.steps, excluded: verify.diagnostics?.excluded_network },
      staleAlertWasUnassigned: !silent.notifications.some((notification) => notification.text === 'Previous save completed before recording.'),
    };
    await info.attach('outcomes-verification.json', { body: Buffer.from(JSON.stringify(result, null, 2)), contentType: 'application/json' });
  } finally {
    await extension.context.close();
    await site.close();
  }
});
