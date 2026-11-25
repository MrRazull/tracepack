import { uuidv7 } from '../core/ids.js';
import { allowsCapture, safeUrl } from '../capture/privacy.js';
import type { Placement } from './recording.js';

export interface Route {
  placement: Placement;
  chain: string[];
  allowed: boolean;
  url: string;
  document: string;
  frameId: number;
}

interface Revision { id: string; since: number | null; pending?: true; }
interface ResolveOptions { navigationAt?: number; observationAt?: number; remember?: boolean; }

const ROUTE_KEY = 'tracepack.routes';
let routeIndex: Promise<Map<string, Revision[]>> | undefined;
const lastByFrame = new Map<string, Route>();

async function routeId(tab: number, frame: number, document: string, url: string, options: ResolveOptions): Promise<string> {
  routeIndex ??= chrome.storage.session.get(ROUTE_KEY).then((stored) => {
    const values: unknown = stored[ROUTE_KEY];
    const entries = Array.isArray(values) ? values as [string, string | Revision[]][] : [];
    return new Map(entries.map(([key, previous]) => [key, typeof previous === 'string' ? [{ id: previous, since: null }] : previous]));
  }).catch(() => new Map<string, Revision[]>());
  const routes = await routeIndex;
  const key = JSON.stringify([tab, frame, document, url]);
  const revisions = routes.get(key) ?? [];
  const current = revisions.at(-1);
  const { navigationAt, observationAt } = options;
  if (current && navigationAt === undefined) {
    if (observationAt === undefined) return current.id;
    for (let index = revisions.length - 1; index >= 0; index -= 1) {
      const revision = revisions[index]!;
      if (revision.since === null || revision.since <= observationAt) return revision.id;
    }
    return revisions[0]!.id;
  }
  const id = navigationAt !== undefined && current?.pending ? current.id : uuidv7();
  const revision: Revision = { id, since: navigationAt ?? null, ...(observationAt === undefined ? {} : { pending: true }) };
  routes.delete(key);
  routes.set(key, [...(current?.pending ? revisions.slice(0, -1) : revisions), revision].slice(-8));
  if (routes.size > 1024) routes.delete(routes.keys().next().value!);
  await chrome.storage.session.set({ [ROUTE_KEY]: [...routes] });
  return id;
}

function part(url: string): string {
  const safe = safeUrl(url);
  if (!safe) return '';
  const parsed = new URL(safe);
  return parsed.host + (parsed.pathname === '/' ? '' : parsed.pathname);
}

export async function route(tab: number, window: number, frameId: number, document: string,
  input: string, top: string, options: ResolveOptions = {}): Promise<Route> {
  const frameKey = tab + ':' + frameId;
  const previous = lastByFrame.get(frameKey);
  const url = safeUrl(input);
  const effectiveUrl = url || (/^(?:about:blank|about:srcdoc)$/.test(input) ? previous?.url || safeUrl(top) : '');
  let frame = 'f0';
  const chain: string[] = [];
  const topPart = part(top || input);
  if (topPart) chain.push(topPart);
  let ancestorAllowed = !top || allowsCapture(top);
  if (frameId > 0) {
    const frames = await chrome.webNavigation.getAllFrames({ tabId: tab }).catch(() => null);
    const byId = new Map(frames?.map((entry) => [entry.frameId, entry]));
    const path: { id: number; url: string }[] = [];
    let cursor = frameId;
    while (cursor > 0 && path.length < 32) {
      const entry = byId.get(cursor);
      path.unshift({ id: cursor, url: entry?.url ?? input });
      if (entry?.parentFrameId === cursor) break;
      cursor = entry?.parentFrameId ?? -1;
    }
    frame += path.map((entry) => '.f' + entry.id).join('');
    for (const entry of path) {
      const component = part(entry.url);
      if (component) chain.push(component);
      else if (!/^(?:about:blank|about:srcdoc)$/.test(entry.url)) ancestorAllowed = false;
    }
  }
  const nav = await routeId(tab, frameId, document, effectiveUrl, options);
  const result = { placement: { tab, window, frame, nav }, chain, allowed: Boolean(effectiveUrl) && ancestorAllowed,
    url: effectiveUrl, document, frameId };
  if (options.remember !== false || !lastByFrame.has(frameKey)) lastByFrame.set(frameKey, result);
  return result;
}

export async function observationRoute(source: Route, url: string, ts: number): Promise<Route> {
  if (!source.allowed || !url || new URL(source.url).origin !== new URL(url).origin) return source;
  const nav = await routeId(source.placement.tab, source.frameId, source.document, url, { observationAt: ts });
  const chain = url === source.url ? source.chain : [...source.chain.slice(0, -1), part(url)];
  return { ...source, placement: { ...source.placement, nav }, chain, url };
}

export function lastRoute(tab: number, frame = 0): Route | undefined {
  return lastByFrame.get(tab + ':' + frame);
}

export function forgetTab(tab: number): void {
  for (const id of lastByFrame.keys()) if (id.startsWith(tab + ':')) lastByFrame.delete(id);
}
