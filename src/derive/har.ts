import type { JsonObject, TraceEvent } from '../schema/events.js';

export function debuggerHar(events: readonly TraceEvent[], creatorVersion: string): JsonObject | null {
  const entries = events.filter((event) => event.type === 'net' && event.data.kind === 'debugger')
    .map((event): JsonObject => {
      const { data } = event;
      const start = typeof data.started_at === 'number' ? data.started_at : event.ts;
      const time = typeof data.dur_ms === 'number' ? data.dur_ms : 0;
      const url = typeof data.url === 'string' ? data.url : '';
      const queryString = /^https?:\/\//.test(url) ? [...new URL(url).searchParams].map(([name, value]) => ({ name, value })) : [];
      return {
        startedDateTime: new Date(Math.max(0, Math.min(start, 8_640_000_000_000_000))).toISOString(), time,
        request: { method: data.method ?? '', url, httpVersion: '', headers: [], cookies: [], queryString, headersSize: -1, bodySize: -1 },
        response: { status: data.status ?? 0, statusText: '', httpVersion: '', headers: [], cookies: [], redirectURL: '',
          content: { size: 0, mimeType: 'application/octet-stream' }, headersSize: -1, bodySize: -1 },
        cache: {}, timings: { send: 0, wait: time, receive: 0 }, _tracepack: { event: event.id, partial_timing: true },
      };
    });
  return entries.length ? { log: { version: '1.2', creator: { name: 'Tracepack', version: creatorVersion }, entries } } : null;
}
