import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { openTracepackCore, uuidv7 } from '../src/core/index.js';
import type { TracepackCore } from '../src/core/index.js';
import { journalParts } from '../src/export/parts.js';
import { latestRevision, resolveRevision, revisionHistory } from '../src/export/revisions.js';
import type { EventDraft, JsonObject, TraceEvent } from '../src/schema/events.js';
import { readZip } from './fixtures/zip.js';

let core: TracepackCore;
let session: string;
let processId: string;
function draft(type: string, data: JsonObject = {}): EventDraft {
  return { v: 1, id: uuidv7(), ts: Date.now(), session, process: processId, take: 1, tab: 1, window: 1,
    frame: 'f0', nav: 'n1', surface: 'browser', type, data, dropped: null };
}
async function append(...events: EventDraft[]): Promise<TraceEvent[]> {
  const receipts = await core.log.append(events.map((event) => ({ event })));
  return events.map((event, index) => ({ ...event, seq: receipts[index]!.seq }));
}

beforeEach(async () => {
  vi.stubGlobal('indexedDB', new IDBFactory());
  vi.stubGlobal('IDBKeyRange', IDBKeyRange);
  vi.stubGlobal('location', { protocol: 'chrome-extension:' });
  core = await openTracepackCore();
  session = uuidv7();
  processId = uuidv7();
});
afterEach(() => { core.close(); vi.unstubAllGlobals(); });

it('публикует только границы Stop и подтверждённого восстановления', async () => {
  const [, stop] = await append(draft('session.start'), draft('session.stop', { sealed: true, incomplete: true }));
  const [unsealed] = await append(draft('fixture.action'));
  expect((await latestRevision(core.log, stop!)).through).toBe(stop!.seq);
  await expect(resolveRevision(core.log, stop!, unsealed!.seq)).rejects.toThrow('недоступна');
  const [recovery] = await append(draft('session.recovered', { incomplete: true }));
  await append(draft('export.reveal'));
  expect((await revisionHistory(core.log, stop!)).map(({ through }) => through)).toEqual([recovery!.seq, stop!.seq]);
  expect(await resolveRevision(core.log, stop!, stop!.seq)).toMatchObject({ through: stop!.seq, incomplete: true });
  expect(await latestRevision(core.log, stop!)).toMatchObject({ through: recovery!.seq, incomplete: true });
});

it('сохраняет поздние события прежних версий и исключает операции vault из границы', async () => {
  const [, stop, late] = await append(draft('session.start'), draft('session.stop'), draft('fixture.action'));
  const loss = { kind: 'vault.raw.purged', count: 1 };
  await append(draft('export.reveal'), { ...draft('dropped', loss), dropped: loss });
  expect(await latestRevision(core.log, stop!)).toMatchObject({ through: late!.seq, legacy: true });
  expect((await revisionHistory(core.log, stop!)).map(({ through }) => through)).toEqual([late!.seq, stop!.seq]);
});

it('показывает в прежнем журнале явно записанное отсутствие подтверждения', async () => {
  const loss = { kind: 'delivery.flush.unconfirmed', count: 1 };
  const [, , stop] = await append(draft('session.start'), { ...draft('dropped', loss), dropped: loss }, draft('session.stop'));
  expect(await resolveRevision(core.log, stop!, stop!.seq)).toMatchObject({ legacy: true, incomplete: true });
});

it('восстанавливает все строки UTF-8 по описи, включая фрагменты очень большого события', async () => {
  const common = { cookie: 'fixture-private-cookie' };
  const events = await append(draft('session.start'), ...Array.from({ length: 70 }, (_, index) =>
    draft('fixture', { ...common, text: index === 68 ? 'Значение 🍐 '.repeat(400) : 'Обычная строка' })),
  draft('session.stop', { sealed: true }));
  const revision = await latestRevision(core.log, events.at(-1)!);
  const collect = async () => {
    const archives: Buffer[] = [];
    const entries: Buffer[] = [];
    let total = 0;
    for await (const { range, archive } of journalParts(core.log, [revision], 1100)) {
      const buffer = Buffer.from(archive);
      const files = readZip(buffer);
      expect(JSON.parse(files.get('part.manifest.json')!.toString())).toEqual(range);
      entries.push(files.get(range.entry)!);
      archives.push(buffer);
      total += range.events;
    }
    return { archives, journal: Buffer.concat(entries).toString('utf8'), total };
  };
  const first = await collect();
  expect(first).toEqual(await collect());
  expect(first.total).toBe(events.length);
  expect(first.journal).not.toContain('fixture-private-cookie');
  expect(first.journal).toContain('Значение 🍐');
  expect(first.journal.trimEnd().split('\n').map((line) => (JSON.parse(line) as TraceEvent).id)).toEqual(events.map(({ id }) => id));
});

it('ограничивает страницу IndexedDB в байтах и отдаёт крупную запись отдельно', async () => {
  const [first, large, last] = await append(draft('session.start'), draft('fixture', { text: 'Ю'.repeat(2048) }), draft('session.stop'));
  const maxBytes = Buffer.byteLength(JSON.stringify(first)) + 1;
  expect(await core.log.readSession(session, { maxBytes })).toEqual([first]);
  expect(await core.log.readSession(session, { maxBytes, afterSeq: first!.seq })).toEqual([large]);
  expect(await core.log.readSession(session, { maxBytes, afterSeq: large!.seq })).toEqual([last]);
  await expect(core.log.readSession(session, { maxBytes: 0 })).rejects.toThrow('страница');
});

it('проверяет принадлежность raw попытке по ключу без дешифрования', async () => {
  await core.vault.setEncryption(true);
  const prepared = await core.vault.prepareValue({ id: uuidv7(), raw: 'synthetic@example.invalid', origin: { kind: 'typed' } });
  const ref = prepared.value.raw_ref!;
  await core.log.append([{ event: draft('fixture', { value: prepared.value }), values: [prepared] }]);
  const decrypt = vi.spyOn(crypto.subtle, 'decrypt');
  try {
    expect(await core.vault.hasRaw(session)).toBe(true);
    expect(await core.vault.availableRefs(session, [ref, 'vault:' + uuidv7()])).toEqual(new Set([ref]));
    expect(await core.vault.hasRaw(uuidv7(), ref)).toBe(false);
    await core.vault.purge(session);
    expect(await core.vault.hasRaw(session)).toBe(false);
    expect(await core.vault.availableRefs(session, [ref])).toEqual(new Set());
    expect(decrypt).not.toHaveBeenCalled();
  } finally { decrypt.mockRestore(); }
});
