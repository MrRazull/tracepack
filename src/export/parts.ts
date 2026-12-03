import type { EventLog } from '../core/log.js';
import { stableJson } from '../derive/json.js';
import { redactEvent } from '../derive/redact.js';
import { isTraceEvent } from '../schema/events.js';
import type { JsonObject } from '../schema/events.js';
import { revisionPages } from './revisions.js';
import type { ExportSnapshot } from './revisions.js';
import { zipFiles } from './zip.js';

const PART_BYTES = 2_000_000;
const encoder = new TextEncoder();

interface PartRange extends JsonObject {
  file: string;
  entry: string;
  session: string;
  from: number;
  through: number;
  events: number;
}

export interface JournalPart {
  range: PartRange;
  archive: Uint8Array<ArrayBuffer>;
}

/** Части состоят из целых строк NDJSON, кроме отдельного события крупнее лимита. */
export async function* journalParts(log: EventLog, revisions: readonly ExportSnapshot[], limit = PART_BYTES): AsyncGenerator<JournalPart> {
  let number = 0;
  for (const revision of revisions) {
    let lines: string[] = [];
    let bytes = 0;
    let first = 0;
    const make = (from: number, through: number, events: number, body: string | Uint8Array, offset?: JsonObject): JournalPart => {
      const file = 'part-' + String(++number).padStart(4, '0') + '.zip';
      const entry = offset ? 'event.fragment' : 'events.ndjson';
      const range: PartRange = { file, entry, session: revision.session, from, through, events, ...offset };
      return { range, archive: zipFiles({ [entry]: body, 'part.manifest.json': stableJson(range) }, true) };
    };
    const flush = (): JournalPart => {
      const part = make(first, first + lines.length - 1, lines.length, lines.join(''));
      lines = [];
      bytes = 0;
      return part;
    };
    for await (const page of revisionPages(log, revision.session, revision.through)) {
      for (const event of page) {
        if (!isTraceEvent(event)) throw new TypeError('Лог содержит неверный конверт события.');
        const line = stableJson(redactEvent(event)) + '\n';
        const encoded = encoder.encode(line);
        if (lines.length && bytes + encoded.length > limit) yield flush();
        if (encoded.length > limit) {
          for (let at = 0; at < encoded.length; at += limit) {
            const fragment = encoded.subarray(at, at + limit);
            yield make(event.seq, event.seq, Number(at + fragment.length === encoded.length), fragment,
              { offset_bytes: at, event_bytes: encoded.length });
          }
        } else {
          if (!lines.length) first = event.seq;
          lines.push(line);
          bytes += encoded.length;
        }
      }
    }
    if (lines.length) yield flush();
  }
}
