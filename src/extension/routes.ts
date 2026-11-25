import { uuidv7 } from '../core/ids.js';
import { allowsCapture, safeUrl } from '../capture/privacy.js';
import type { Placement } from './recording.js';

export interface Route {
  placement: Placement;
  chain: string[];
  allowed: boolean;
  url: string;
}

const ROUTE_KEY = 'tracepack.routes';
let routeIndex: Promise<Map<string, string>> | undefined;
const lastByFrame = new Map<string, Route>();

async function routeId(tab: number, frame: number, document: string, url: string, force: boolean): Promise<string> {
  routeIndex ??= chrome.storage.session.get(ROUTE_KEY).then((stored) => {
    const values: unknown = stored[ROUTE_KEY];
    return new Map<string, string>(Array.isArray(values) ? values as [string, string][] : []);
  }).catch(() => new Map());
  const routes = await routeIndex;
  const key = JSON.stringify([tab, frame, document, url]);
  const old = routes.get(key);
  if (old && !force) return old;
  const id = uuidv7();
  routes.delete(key);
  routes.set(key, id);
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
  input: string, top: string, force = false): Promise<Route> {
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
  const nav = await routeId(tab, frameId, document, effectiveUrl, force);
  const result = { placement: { tab, window, frame, nav }, chain, allowed: Boolean(effectiveUrl) && ancestorAllowed, url: effectiveUrl };
  lastByFrame.set(frameKey, result);
  return result;
}

export function lastRoute(tab: number, frame = 0): Route | undefined {
  return lastByFrame.get(tab + ':' + frame);
}

export function forgetTab(tab: number): void {
  for (const id of lastByFrame.keys()) if (id.startsWith(tab + ':')) lastByFrame.delete(id);
}
