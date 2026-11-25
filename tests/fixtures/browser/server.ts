import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';

const host = '127.0.0.1';
const sites = new Set(['clipboard-source.html', 'clipboard-target.html', 'spa-api.html', 'dashboard.html', 'nasty.html', 'frame.html']);
const cookieName = 'tracepack_fixture_session';
const cookieValue = 'dashboard-demo';
const regions = ['Алматы', 'Астана', 'Москва', 'Минск'];

export interface FixtureServer {
  readonly baseURL: string;
  close(): Promise<void>;
}

function reply(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}

async function readOrder(req: IncomingMessage): Promise<unknown> {
  let data = '';
  req.setEncoding('utf8');
  for await (const chunk of req) {
    data += String(chunk);
    if (data.length > 4096) return null;
  }
  try {
    return JSON.parse(data) as unknown;
  } catch {
    return null;
  }
}

function isOrder(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false;
  const order = value as Record<string, unknown>;
  return typeof order.customerId === 'string' && order.customerId.length > 0
    && Array.isArray(order.items) && order.items.length === 1
    && typeof order.items[0]?.sku === 'string' && order.items[0].sku.length > 0;
}

async function serve(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const url = new URL(req.url ?? '/', 'http://' + host);
  if (req.method === 'GET' && sites.has(url.pathname.slice(1))) {
    const html = await readFile(new URL(url.pathname.slice(1), import.meta.url));
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    res.end(html);
    return;
  }

  if (req.method === 'POST' && url.pathname === '/api/orders') {
    if (isOrder(await readOrder(req))) reply(res, 201, { id: 'ORD-001', status: 'created' });
    else reply(res, 400, { error: 'Неверный запрос' });
    return;
  }

  if (req.method === 'POST' && url.pathname === '/fixture/sign-in') {
    res.writeHead(204, { 'set-cookie': cookieName + '=' + cookieValue + '; Path=/; HttpOnly; SameSite=Strict' });
    res.end();
    return;
  }

  if (req.method === 'GET' && url.pathname === '/api/dashboard') {
    if (!req.headers.cookie?.split(';').some((part) => part.trim() === cookieName + '=' + cookieValue)) {
      reply(res, 401, { error: 'Вход обязателен' });
      return;
    }
    const period = url.searchParams.get('period') ?? '7d';
    const status = url.searchParams.get('status') ?? 'all';
    const count = (period === '30d' ? 70 : 14) - (status === 'open' ? 5 : 0);
    reply(res, 200, { period, status, count });
    return;
  }

  if (req.method === 'GET' && url.pathname === '/api/suggestions') {
    const query = (url.searchParams.get('q') ?? '').toLowerCase();
    reply(res, 200, regions.filter((region) => region.toLowerCase().startsWith(query)));
    return;
  }
  reply(res, 404, { error: 'Маршрут отсутствует' });
}

export async function startFixtureServer(): Promise<FixtureServer> {
  const server = createServer((req, res) => {
    void serve(req, res).catch(() => {
      if (res.headersSent) res.destroy();
      else reply(res, 500, { error: 'Ошибка фикстуры' });
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, host, () => {
      server.off('error', reject);
      resolve();
    });
  });
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('У фикстуры нет TCP-адреса.');
  return {
    baseURL: 'http://' + host + ':' + address.port,
    close: () => new Promise((resolve, reject) => {
      server.close((error) => { if (error) reject(error); else resolve(); });
      server.closeAllConnections();
    }),
  };
}
