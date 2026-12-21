import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { isCredentialKey, safeUrl, sanitizeMetadata } from '../src/capture/privacy.js';
import { openTracepackCore, uuidv7 } from '../src/core/index.js';
import type { TracepackCore } from '../src/core/index.js';
import { classifyValue } from '../src/core/privacy.js';
import { derive } from '../src/derive/bundle.js';
import { repairBundle } from '../src/derive/repair.js';
import { redactEvent } from '../src/derive/redact.js';
import { journalParts } from '../src/export/parts.js';
import { latestRevision } from '../src/export/revisions.js';
import { downloadBundle, fieldTextOptions, previewFieldText } from '../src/extension/files.js';
import { core as workerCore } from '../src/extension/recording.js';
import { isTraceEvent } from '../src/schema/events.js';
import type { EventDraft, TraceEvent } from '../src/schema/events.js';
import { readZip } from './fixtures/zip.js';

vi.mock('../src/extension/recording.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/extension/recording.js')>(),
  core: vi.fn(),
}));

const uuid = '018f0000-0000-7000-8000-000000000001';
const session = '018f0000-0000-7000-8000-000000000002';
const syntheticSecret = 'SYNTHETIC_SIG_ABC123';
const syntheticPerson = 'SYNTH PERSON RED';
const domSig = 'sha1:' + 'a'.repeat(40);
const fingerprint = {
  tag: 'button', role: 'button', name: 'Save order', text: null,
  attrs: { id: 'save-order', name: 'customer' }, path: '#save-order',
  anchors: [{ kind: 'role', sig: domSig }], shadow: [], frame_chain: ['f0'],
  rect: [0, 0, 10, 10] as [number, number, number, number],
  neighbors: { label: 'Order', prev_text: null }, candidates: [], fp: 'sha1:' + 'b'.repeat(40),
};
const state = {
  step: uuid, url_before: 'https://tracepack.test/orders?filter=open', url_after: 'https://tracepack.test/orders?filter=done',
  appeared: [], disappeared: [], changed: [{ sig: 'sha1:' + 'c'.repeat(40), before: 'pending', after: 'complete' }],
  settled_ms: 0, net_refs: [], truncated: false,
};

function event(): TraceEvent {
  return {
    v: 1, id: uuid, ts: 1_730_000_000_000, session, process: 'synthetic-process', take: 1, tab: 1, window: 1,
    frame: 'f0', nav: 'synthetic-nav', surface: 'top', type: 'annotate',
    data: {
      kind: 'payment', sig: syntheticSecret, name: syntheticPerson,
      element: fingerprint, state,
      drag: { source: { ...fingerprint, name: 'Source row' }, target: { ...fingerprint, name: 'Drop zone' } },
      custom_payload: { future_field: 'keep-unknown', kind: 'payment', sig: syntheticSecret },
    },
    dropped: null, seq: 1,
  };
}

describe('Privacy rules for capture and export', () => {
  it.each(['API key: example-only', 'token=example-only', 'Cookie=session-example', 'токен: пример'])(
    'защищает запись реквизита в обычном тексте (%s)', (sample) => {
      expect(classifyValue(sample).class).toBe('secret');
      expect(sanitizeMetadata({ text: sample })).toEqual({ text: '[redacted]' });
    },
  );

  it('recognizes credential aliases without matching generic keys', () => {
    for (const key of [
      'auth', 'authorization_code', 'session_key', 'password_reset_token', 'jwt', 'oauth_token',
      'clientSecret', 'set-cookie2', 'code_verifier', 'apiKey', 'sessionId',
    ]) expect(isCredentialKey(key), key).toBe(true);
    for (const key of ['auth', 'authorization_code', 'session_key', 'password_reset_token', 'jwt', 'oauth_token']) {
      expect(classifyValue('SYNTHETIC_VALUE', { name: key }).class, key).toBe('secret');
    }
    for (const key of ['auth', 'authorization_code', 'session_key', 'jwt', 'oauth_token', 'clientSecret']) {
      expect(classifyValue('SYNTHETIC_VALUE', { name: key }).retainRaw, key).toBe(true);
    }
    for (const key of ['password', 'password_reset_token']) {
      expect(classifyValue('SYNTHETIC_VALUE', { name: key }).retainRaw, key).toBe(false);
    }
    expect(classifyValue('SYNTHETIC_VALUE', { surface: 'header', name: 'authorization' }).retainRaw).toBe(false);
    expect(classifyValue('SYNTHETIC_VALUE', { surface: 'header', name: 'cookie' }).retainRaw).toBe(false);
    expect(classifyValue('Bearer SYNTHETIC_TOKEN_VALUE', {}).retainRaw).toBe(true);

    for (const key of ['key', 'username', 'request_key', 'sort', 'filter', 'authType', 'author']) {
      expect(isCredentialKey(key), key).toBe(false);
      expect(classifyValue('ordinary filter', { name: key }).class, key).toBe('plain');
    }
  });

  it('removes credential query values while keeping ordinary route filters', () => {
    const url = safeUrl('https://tracepack.test/orders?filter=status%3Aopen&sort=name'
      + '&auth=synthetic-auth&authorization_code=synthetic-code&session_key=synthetic-session'
      + '&password_reset_token=synthetic-reset&jwt=synthetic-jwt&oauth_token=synthetic-oauth');

    expect(url).toBe('https://tracepack.test/orders?filter=status%3Aopen&sort=name');
    expect(url).not.toContain('synthetic-');
  });

  it('keeps unknown JSON keys and structural DOM/state names and signatures', () => {
    const sanitized = sanitizeMetadata({
      kind: 'payment', sig: syntheticSecret, name: syntheticPerson,
      custom_payload: { future_field: 'keep-unknown', kind: 'payment', sig: syntheticSecret },
      element: fingerprint, state,
      drag: { source: { ...fingerprint, name: 'Source row' }, target: { ...fingerprint, name: 'Drop zone' } },
    });

    expect(sanitized).not.toHaveProperty('sig');
    expect(sanitized).toMatchObject({
      name: '[redacted]',
      custom_payload: { future_field: 'keep-unknown', kind: 'payment' },
      element: { name: 'Save order', attrs: { name: 'customer' }, anchors: [{ sig: domSig }] },
      state: { changed: [{ sig: 'sha1:' + 'c'.repeat(40) }] },
      drag: {
        source: { name: 'Source row', attrs: { name: 'customer' }, anchors: [{ sig: domSig }] },
        target: { name: 'Drop zone', attrs: { name: 'customer' }, anchors: [{ sig: domSig }] },
      },
    });
  });

  it('redacts generic name and signature fields but retains DOM locator evidence', () => {
    const clean = redactEvent(event());

    expect(clean.data.sig).toBe('[redacted]');
    expect(clean.data.name).toBe('[redacted]');
    expect(clean.data.custom_payload).toEqual({ future_field: 'keep-unknown', kind: 'payment', sig: '[redacted]' });
    expect((clean.data.element as typeof fingerprint).name).toBe('Save order');
    expect((clean.data.element as typeof fingerprint).attrs.name).toBe('customer');
    expect((clean.data.element as typeof fingerprint).anchors[0]?.sig).toBe(domSig);
    expect((clean.data.state as typeof state).changed[0]?.sig).toBe('sha1:' + 'c'.repeat(40));
    expect(clean.data.drag).toMatchObject({
      source: { name: 'Source row', attrs: { name: 'customer' }, anchors: [{ sig: domSig }] },
      target: { name: 'Drop zone', attrs: { name: 'customer' }, anchors: [{ sig: domSig }] },
    });
    expect(clean.session).toBe(session);
  });

  it('keeps the password-key guard for legacy key events', () => {
    const legacy: TraceEvent = { ...event(), type: 'key', data: {
      key: 'SYNTHETIC_PASSWORD_KEY', code: 'SYNTHETIC_PASSWORD_CODE', privacy: { password: true },
    } };
    expect(isTraceEvent(legacy)).toBe(true);

    const clean = redactEvent(legacy);
    expect(clean.data.key).toBe('[redacted]');
    expect(clean.data.code).toBe('');
  });

  it('does not put synthetic person or credential values into a repair export', () => {
    const output = repairBundle([event()], {
      step: uuid,
      expected: { kind: 'payment', sig: syntheticSecret, name: syntheticPerson },
      actual: { kind: 'payment', sig: syntheticSecret, name: syntheticPerson },
      network: [],
    });
    const parsed = JSON.parse(output) as { locator: { name: string; anchors: { sig: string }[] } };

    expect(output).not.toContain(syntheticSecret);
    expect(output).not.toContain(syntheticPerson);
    expect(parsed.locator.name).toBe('Save order');
    expect(parsed.locator.anchors[0]?.sig).toBe(domSig);
  });
});

describe('Приватность старых записей', () => {
  let core: TracepackCore;
  const { seq: _seq, ...base } = event();
  const stop = (): EventDraft => ({ ...base, id: uuidv7(), type: 'session.stop', data: { sealed: true } });

  beforeEach(async () => {
    vi.stubGlobal('indexedDB', new IDBFactory());
    vi.stubGlobal('IDBKeyRange', IDBKeyRange);
    vi.stubGlobal('location', { protocol: 'chrome-extension:' });
    core = await openTracepackCore();
    vi.mocked(workerCore).mockResolvedValue(core);
  });
  afterEach(() => {
    core.close();
    vi.unstubAllGlobals();
  });

  it('очищает текст старого поля и соседа в сценарии, журнале и отчёте ремонта', async () => {
    const note = 'Обычная черновая заметка';
    const previous = 'Текст соседнего поля';
    const prepared = await core.vault.prepareValue({ id: uuidv7(), raw: note, origin: { kind: 'typed' } });
    const legacyEditor = { ...fingerprint, tag: 'div', role: null, name: note, text: note,
      neighbors: { label: note, prev_text: previous } };
    const nextButton = { ...fingerprint, neighbors: { label: 'Дальше', prev_text: note } };
    const markedButton = { ...fingerprint, editable_text_excluded: true,
      neighbors: { label: 'Дальше', prev_text: 'Публичная подпись' } };
    await core.log.append([
      { event: { ...base, type: 'input', data: { inputType: 'insertText', element: legacyEditor, value: prepared.value } }, values: [prepared] },
      { event: { ...base, id: uuidv7(), type: 'click', data: { element: nextButton } } },
      { event: { ...base, id: uuidv7(), type: 'click', data: { element: markedButton } } },
      { event: stop() },
    ]);
    const stored = await core.log.readSession(session);
    const revision = await latestRevision(core.log, stored.at(-1)!);
    const output = async () => {
      const log = await core.log.readSession(session, { limit: revision.through });
      const { files } = derive(log);
      const journal: string[] = [];
      for await (const { archive, range } of journalParts(core.log, [revision])) {
        journal.push(readZip(Buffer.from(archive)).get(range.entry)!.toString());
      }
      const repair = repairBundle(log, { step: uuid, expected: null, actual: null, network: [] });
      return { files, journal, repair };
    };
    const before = await output();
    const combined = [...Object.values(before.files), ...before.journal, before.repair].join('\n');
    expect(combined).not.toContain(note);
    expect(combined).not.toContain(previous);
    expect(combined).toContain('Публичная подпись');
    expect(JSON.parse(before.journal[0]!.split('\n')[0]!).data.element).toMatchObject({
      fp: legacyEditor.fp, path: legacyEditor.path, anchors: legacyEditor.anchors,
      name: null, text: null, neighbors: { label: null, prev_text: null },
    });
    expect(JSON.parse(before.files['values.json']!).values[0].value).toEqual(prepared.value);
    expect(await core.vault.purge(session)).toBe(1);
    expect(await core.vault.readRaw(prepared.value.raw_ref!)).toBeNull();
    expect(await output()).toEqual(before);
    expect((await core.log.readSession(session))[0]!.data.element).toEqual(legacyEditor);
  });

  it('перепроверяет отдельные подписи ранее открытых полей перед просмотром и выгрузкой', async () => {
    const person = await core.vault.prepareValue({ id: uuidv7(), raw: 'Мира Тестова', origin: { kind: 'typed' } });
    const project = await core.vault.prepareValue({ id: uuidv7(), raw: 'Тестовый проект\nВторая строка', origin: { kind: 'typed' } });
    expect(person.value.class).toBe('plain');
    await core.log.append([
      { event: { ...base, type: 'input', data: { inputType: 'insertText', value: person.value,
        element: { ...fingerprint, tag: 'input', role: 'textbox', attrs: { id: 'contact' }, name: 'Name' } } }, values: [person] },
      { event: { ...base, id: uuidv7(), type: 'input', data: { inputType: 'insertText', value: project.value,
        element: { ...fingerprint, tag: 'textarea', role: 'textbox', attrs: { id: 'project' },
          name: 'Название проекта', fp: 'sha1:' + 'd'.repeat(40) } } }, values: [project] },
      { event: stop() },
    ]);
    expect((await fieldTextOptions(session, undefined)).fields).toMatchObject([
      { field: 'Name', status: 'protected' },
      { field: 'Название проекта', status: 'available', ref: project.value.raw_ref },
    ]);
    await expect(previewFieldText(session, undefined, person.value.raw_ref)).rejects.toThrow('скрыто');
    await expect(downloadBundle({ channel: 'tracepack.control', op: 'export', sessions: [session],
      fieldReferences: [person.value.raw_ref!], disclose: true })).rejects.toThrow('скрыто');
    expect(await core.log.recent(session, 1, 'export.reveal')).toEqual([]);
    await expect(previewFieldText(session, undefined, project.value.raw_ref)).resolves.toBe('Тестовый проект\nВторая строка');
  });
});
