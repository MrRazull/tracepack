import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { derive, deriveDownload } from '../src/derive/bundle.js';
import { byteSize } from '../src/derive/json.js';
import { CAPTURE_LIMITS } from '../src/core/budget.js';
import { createUuidV7 } from '../src/core/ids.js';
import type { JsonObject, TraceEvent } from '../src/schema/events.js';
import { readZip } from './fixtures/zip.js';

function trace(name: string): TraceEvent[] {
  return JSON.parse(readFileSync(new URL('./fixtures/traces/' + name + '.json', import.meta.url), 'utf8')) as TraceEvent[];
}

const nextId = createUuidV7({ now: () => 1_766_000_000_000, fillRandom: (bytes) => { bytes.fill(42); } });
const fileJson = (log: TraceEvent[], file: string): unknown => JSON.parse(derive(log).files[file]!) as unknown;

describe('Детерминированный бандл', () => {
  it.each(['clipboard-tabs', 'spa-api-form', 'dashboard-filters'])('для %s стабилен порядок полей и событий', (name) => {
    const log = trace(name);
    const first = derive(log, 2);
    expect(Object.keys(first.files)).toEqual(['manifest.json', 'recipe.md', 'steps.json', 'api.json', 'values.json', 'verify.json', 'repair.schema.json']);
    expect(derive(log.slice().reverse(), 2).files).toEqual(first.files);
    expect(derive(log, 2).files).toEqual(first.files);
  });

  it.each([
    ['clipboard-tabs', '067ce49838b3a640d3382503de443ca8627b184a8c0f89dd72c4cc49f565b8a0'],
    ['spa-api-form', '14bc18d76a63029adb4f9b26493d8b0e0f7b2ca48c13f539056334f7b27bd2da'],
    ['dashboard-filters', '4dbfbc779d6da83aa6c75ea9d2501d69ae035753c9c4e66dacc6f0f85770585b'],
  ])('для %s воспроизводит правила 7 из выпуска 0.1.6', (name, expected) => {
    expect(createHash('sha256').update(JSON.stringify(derive(trace(name), 7).files)).digest('hex')).toBe(expected);
  });

  it.each([
    ['clipboard-tabs', 'a8987fb004e3b23317e86371e751fb3881091a48a3301d4b1acc20f0dd76453d'],
    ['spa-api-form', '54f0904d7441de00dadbce3a7f6474e1fa8ec2ecdb2c13843b6c74de5d6a93ec'],
    ['dashboard-filters', '99c40731c2e5fe0ae1a138c2623bbc1fdd0fb5ae5909e9575ef6fda9d0d77652'],
  ])('для %s воспроизводит правила 8 из выпуска 0.1.7', (name, expected) => {
    expect(createHash('sha256').update(JSON.stringify(derive(trace(name), 8).files)).digest('hex')).toBe(expected);
  });

  it('выводит итоговый параметр после пробела и удаления в правилах 8', () => {
    const example = trace('spa-api-form').find((event) => event.type === 'input')!;
    const element = example.data.element!;
    const value = example.data.value as JsonObject;
    const event = (type: string, data: JsonObject): TraceEvent => ({ ...example, type, id: nextId(), data: { element, ...data } });
    const first = event('input', { value, inputType: 'insertText' });
    const space = event('key', { key: 'Unidentified', code: 'Space' });
    const second = event('input', { value, inputType: 'insertText' });
    const deleteKey = event('key', { key: 'Backspace', code: 'Backspace', ctrl: true });
    const final = event('input', { value: { ...value, len: 0 }, inputType: 'deleteWordBackward' });
    const enter = event('key', { key: 'Enter', code: 'Enter' });
    const click = event('click', {});
    const confirmation = event('effect.confirm', { event: final.id, confirmed: true });
    const log = [first, space, second, deleteKey, final, enter, click, confirmation].map((item, seq) => ({ ...item, seq, ts: seq * 10 }));
    const bundle = derive(log, 8);
    const old = JSON.parse(derive(log, 7).files['steps.json']!);
    const current = JSON.parse(bundle.files['steps.json']!);
    expect(old.steps).toHaveLength(7);
    expect(current.steps).toHaveLength(3);
    expect(current.steps[0]).toMatchObject({ observations: [first.id, space.id, second.id, deleteKey.id, final.id],
      value: final.id + '#/value', confirmations: [confirmation.id] });
    expect(current.steps.map((item: { id: string }) => item.id)).toEqual([first.id, enter.id, click.id]);
    expect(current.evidence).toEqual(log);
    expect(JSON.parse(bundle.files['values.json']!).inputs).toEqual([expect.objectContaining({ id: 'input_1', step: first.id,
      value: final.id + '#/value', len: 0 })]);
    expect(bundle.files['recipe.md']).toContain('Нажмите клавишу «Enter»');
    expect(bundle.archive).toEqual(derive(log.slice().reverse(), 8).archive);
  });

  it('отделяет значение буфера от наблюдавшегося результата вставки в поле', () => {
    const example = trace('spa-api-form').find((event) => event.type === 'input')!;
    const value = example.data.value as JsonObject;
    const origin = { kind: 'clipboard', from: { tab: 4, event: nextId(), el_fp: 'sha1:' + 'a'.repeat(40) } };
    const pasted = { ...example, id: nextId(), type: 'clipboard.paste', data: { ...example.data, value: { ...value, origin, len: 12 } } };
    const after = { ...example, id: nextId(), seq: example.seq + 1, ts: example.ts + 1,
      data: { ...example.data, value: { ...value, origin, len: 20 } } };
    expect(JSON.parse(derive([pasted]).files['values.json']!).inputs).toEqual([]);
    const result = derive([pasted, after]);
    expect(JSON.parse(result.files['steps.json']!).steps[0]).toMatchObject({ operation: 'clipboard.paste', observations: [pasted.id, after.id] });
    expect(JSON.parse(result.files['values.json']!).inputs).toMatchObject([{ value: after.id + '#/value', origin, len: 20 }]);
    const canceled = derive([example, { ...pasted, ts: example.ts + 1, seq: example.seq + 1 }]);
    expect(JSON.parse(canceled.files['steps.json']!).steps).toHaveLength(2);
    expect(JSON.parse(canceled.files['values.json']!).inputs).toMatchObject([{ value: example.id + '#/value' }]);
  });

  it('сохраняет связи печатной клавиши с сетью, состоянием и подтверждением после объединения ввода', () => {
    const fixture = trace('spa-api-form');
    const input = { ...fixture.find((event) => event.type === 'input')!, ts: 100, seq: 1 };
    const key = { ...input, type: 'key', id: nextId(), ts: 110, seq: 2,
      data: { element: input.data.element!, key: '[character]', code: '', printable: true } };
    const final = { ...input, id: nextId(), ts: 120, seq: 3 };
    const state = { ...input, id: nextId(), ts: 150, seq: 4, type: 'state',
      data: { ...fixture.find((event) => event.type === 'state')!.data, step: key.id } };
    const request = { ...input, id: nextId(), ts: 180, seq: 5, type: 'net',
      data: { ...fixture.find((event) => event.type === 'net')!.data, started_at: 115, method: 'POST', initiator: { event: key.id, window_ms: 1200 } } };
    const confirmed = { ...input, id: nextId(), ts: 200, seq: 6, type: 'effect.confirm', data: { event: request.id, confirmed: true } };
    const bundle = derive([input, key, final, state, request, confirmed]);
    expect(JSON.parse(bundle.files['steps.json']!).steps).toMatchObject([{ id: input.id, effect: 'mutating',
      observations: [input.id, key.id, final.id], confirmations: [confirmed.id] }]);
    expect(JSON.parse(bundle.files['api.json']!).requests).toMatchObject([{ steps: [input.id] }]);
    expect(JSON.parse(bundle.files['verify.json']!)).toMatchObject({ checks: [{ step: input.id, state: state.id }],
      outcomes: [{ step: input.id, responses: [{ event: request.id }], confirmations: [confirmed.id] }] });
  });

  it('сохраняет одноклавишную команду вне ввода с правилами 9', () => {
    const action = trace('spa-api-form').find((event) => event.type === 'click')!;
    const key: TraceEvent = { ...action, id: nextId(), type: 'key', data: {
      element: action.data.element!, key: 'n', code: 'KeyN', target_editable: false,
    } };
    const legacy = derive([key], 8);
    expect(JSON.parse(legacy.files['steps.json']!).steps).toHaveLength(0);
    const current = derive([key], 9);
    expect(JSON.parse(current.files['steps.json']!)).toMatchObject({
      steps: [{ id: key.id, operation: 'key' }], evidence: [{ data: { key: 'n', code: 'KeyN' } }],
    });
    expect(current.files['recipe.md']).toContain('Нажмите клавишу «n»');
    const editable = derive([{ ...key, data: { ...key.data, target_editable: true } }], 9);
    expect(JSON.parse(editable.files['steps.json']!)).toMatchObject({ steps: [], evidence: [{ data: { key: '[character]', code: '' } }] });
  });

  it('сохраняет неизвестные поля v1 при смене версии правил', () => {
    const log = trace('clipboard-tabs');
    const click = log.find((item) => item.type === 'click')!;
    const extension = { key: ['значение', { count: 4 }], next: true };
    const enriched = { ...click, new_envelope: extension, data: { ...click.data, new_data: extension } };
    for (const rules of [1, 2, 3, 4, 5, 6] as const) {
      const steps: unknown = JSON.parse(derive([enriched], rules).files['steps.json']!);
      expect(steps).toMatchObject({ evidence: [enriched] });
    }
  });

  it('оставляет Enter без цели наблюдением рядом с подтверждённым POST', () => {
    const log = trace('spa-api-form');
    const key = log.find((event) => event.type === 'key')!;
    const click = log.find((event) => event.type === 'click')!;
    const prior = derive(log, 3).files;
    const current = derive(log, 4).files;
    expect(current['recipe.md']).toContain('Наблюдение «Enter»');
    expect(prior['recipe.md']).toContain('Нажмите клавишу «Enter»');
    const { steps, evidence } = JSON.parse(current['steps.json']!);
    expect(steps.find((step: { id: string }) => step.id === key.id)).toMatchObject({
      operation: 'key', execution: 'observe', action_ref: click.id, observations: [key.id],
    });
    expect(evidence).toContainEqual(key);
    expect(derive([...log].reverse(), 4).files).toEqual(current);

    const state = log.find((event) => event.type === 'state')!;
    const withKeyState = log.map((event) => event.id === state.id ? { ...state, data: { ...state.data, step: key.id } } : event);
    expect(derive(withKeyState, 4).files['recipe.md']).toContain('Нажмите клавишу «Enter»');
  });

  it('по правилам 3 ставит отложенные клики до и после перехода по навигации', () => {
    const log = trace('clipboard-tabs');
    const click = log.find((event) => event.type === 'click')!;
    const start = { ...click, id: nextId(), seq: 1, ts: 100, type: 'session.start', data: {} };
    const nav = { ...click, id: nextId(), seq: 2, ts: 200, nav: nextId(), type: 'navigate', data: {} };
    const before = { ...click, id: nextId(), seq: 3, ts: 195 };
    const after = { ...click, id: nextId(), seq: 4, ts: 195, nav: nav.nav };
    const events = [start, nav, before, after];
    const order = (rules: 2 | 3): string[] => JSON.parse(derive(events, rules).files['steps.json']!).steps
      .map((step: { id: string }) => step.id);
    expect(order(2)).toEqual([nav.id, before.id, after.id]);
    expect(order(3)).toEqual([before.id, nav.id, after.id]);
    expect(derive([...events].reverse(), 3).files).toEqual(derive(events, 3).files);
    expect(JSON.parse(derive(events, 3).files['steps.json']!).evidence.map((event: TraceEvent) => event.seq)).toEqual([1, 2, 3, 4]);
  });

  it('склеивает ввод, дедуплицирует сеть и сохраняет исходные действия', () => {
    const original = trace('spa-api-form');
    const input = original.find((event) => event.type === 'input')!;
    const appended: TraceEvent = { ...input, id: nextId(), ts: input.ts + 1, seq: input.seq + 1 };
    const recorded = original.flatMap((event) => event.id === input.id ? [event, appended] : [event]);
    const net = recorded.find((event) => event.type === 'net')!;
    recorded.push({ ...net, id: nextId() });
    const log = recorded.map((event, seq) => ({ ...event, seq }));
    const navigationAndClicks = log.filter((event) => ['click', 'navigate'].includes(event.type));
    expect(fileJson(log, 'steps.json')).toMatchObject({ steps: expect.arrayContaining([
      expect.objectContaining({ operation: 'input', observations: [input.id, appended.id], value: appended.id + '#/value' }),
    ]), evidence: expect.arrayContaining(navigationAndClicks.map(({ id, type, seq, nav }) => expect.objectContaining({ id, type, seq, nav }))) });
    expect(fileJson(log, 'api.json')).toMatchObject({ requests: [{ method: 'POST', observations: expect.arrayContaining([net.id]) }] });
    expect(fileJson(trace('clipboard-tabs'), 'steps.json')).toMatchObject({ tab_links: expect.arrayContaining([
      expect.objectContaining({ relation: 'clipboard-transfer' }),
    ]) });
  });

  it('выделяет различающиеся параметры для двух попыток процесса', () => {
    const input = trace('spa-api-form').find((item) => item.type === 'input')!;
    const first = { ...input, data: { ...input.data, value: { raw_ref: null, hash: 'hmac:' + '1'.repeat(64),
      class: 'plain', len: 6, origin: { kind: 'typed' }, example: 'DEMO-1' } } };
    const second = { ...first, id: nextId(), session: 's_comparison', take: 2, data: { ...first.data,
      value: { ...first.data.value, hash: 'hmac:' + '2'.repeat(64), example: 'DEMO-2' } } };
    expect(fileJson([first, second], 'values.json')).toMatchObject({ variables: [{ field: 'customer-id',
      examples: [expect.objectContaining({ example: 'DEMO-1' }), expect.objectContaining({ example: 'DEMO-2' })] }] });
  });

  it('маскирует старый лог с открытыми паролями, токенами, cookie и PII', () => {
    const [event] = trace('dashboard-filters');
    const injected: TraceEvent = { ...event!, data: { ...event!.data, password: 'never-reveal-password-demo',
      Cookie: 'sid=never-reveal-cookie-demo', Authorization: 'Bearer never-reveal-token-demo',
      value: { raw_ref: null, hash: 'hmac:' + 'a'.repeat(64), class: 'pii', len: 6, origin: { kind: 'typed' }, example: 'never-reveal-name-demo' },
      url: 'https://tracepack.test/?access_token=never-reveal-in-url', } };
    const result = Object.values(derive([injected]).files).join('\n');
    expect(result).not.toContain('never-reveal-');
    expect(result).toContain('[redacted]');
  });

  it('укладывает 100 шагов и сохраняет большой бандл с ZIP-сжатием', () => {
    const click = trace('clipboard-tabs').find((event) => event.type === 'click')!;
    const log = Array.from({ length: 100 }, (_, seq) => ({ ...click, seq, id: nextId() }));
    const contents = Object.values(derive(log).files);
    expect(contents.reduce((sum, file) => sum + byteSize(file), 0)).toBeLessThanOrEqual(CAPTURE_LIMITS.bundleBytesPer100Steps);
    const over = { ...click, data: { ...click.data, extra: 'x'.repeat(CAPTURE_LIMITS.bundleBytesPer100Steps) } };
    expect(() => derive([over], 4)).toThrow(/превышает/);
    const bundle = derive([over]);
    expect(bundle.archive!.byteLength).toBeLessThanOrEqual(CAPTURE_LIMITS.bundleBytesPer100Steps);
    expect(bundle.archive).toEqual(derive([over]).archive);
    expect(readZip(Buffer.from(bundle.archive!)).get('steps.json')?.toString()).toBe(bundle.files['steps.json']);
  });

  it('при превышении бюджета ZIP сохраняет весь отредактированный журнал', () => {
    const click = trace('clipboard-tabs').find((event) => event.type === 'click')!;
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
    let seed = 123456;
    const extra = Array.from({ length: 440_000 }, () => {
      seed ^= seed << 13;
      seed ^= seed >>> 17;
      seed ^= seed << 5;
      return alphabet[seed & 63];
    }).join('');
    const marker = 'fixture-cookie-never-export';
    const event = { ...click, data: { ...click.data, extra, cookie: marker } };
    expect(() => derive([event])).toThrow(/превышает/);
    const recovery = deriveDownload([event]);
    expect(recovery.format).toBe('journal');
    const journal = readZip(Buffer.from(recovery.archive)).get('events.ndjson')!.toString();
    expect(JSON.parse(journal.trim())).toMatchObject({ id: event.id, data: { extra } });
    expect(journal).not.toContain(marker);
  });
});

describe('Сводка результата изменяющего шага', () => {
  const scenario = trace('spa-api-form');
  const sourceAction = scenario.find((event) => event.type === 'click')!;
  const action = { ...sourceAction, ts: 100, data: { ...sourceAction.data, effect: 'mutating' } };
  const sourceNetwork = scenario.find((event) => event.type === 'net')!;
  const url = 'https://tracepack.test/api/items/23';
  const network = (ts: number, changes: JsonObject = {}): TraceEvent => ({
    ...action, id: nextId(), type: 'net', ts,
    data: { ...sourceNetwork.data, method: 'PUT', url, status: 200, dur_ms: 20, started_at: ts - 20,
      initiator: { event: action.id, window_ms: 1200 }, response_body_status: 'json_null', request_url_exact: true, ...changes },
  });
  const notice = (text: string, ts = 200): TraceEvent => ({
    ...action, id: nextId(), type: 'notification', ts,
    data: { step: action.id, kind: 'alert', change: 'appeared', visible: true, text },
  });
  const sequenced = (...events: TraceEvent[]): TraceEvent[] => [action, ...events].map((event, seq) => ({ ...event, seq }));

  it('различает наблюдение, несобранное тело, пустой ответ и старую запись', () => {
    const write = network(150);
    const notification = notice('Изменение сохранено');
    const sourceState = scenario.find((event) => event.type === 'state')!;
    const state = { ...action, id: sourceState.id, ts: 180, type: 'state',
      data: { ...sourceState.data, step: action.id, appeared: [], disappeared: [], changed: [], truncated: true } };
    const events = sequenced(notification, state, write);
    const bundle = derive(events);
    const checks = [{ state: state.id, step: action.id }];
    expect(fileJson(events, 'verify.json')).toMatchObject({ checks, outcomes: [{
      step: action.id, status: 'evidence_observed',
      responses: [{ event: write.id, status: 200, body_status: 'json_null', correlation: 'timing' }],
      notifications: [{ event: notification.id, response: write.id, visible: true, text: notification.data.text }],
      states: [{ event: state.id, truncated: true, changed: false }], gaps: ['state_truncated'],
    }] });
    expect(JSON.parse(derive(events, 5).files['verify.json']!)).toEqual({ checks });
    expect(derive([...events].reverse()).archive).toEqual(bundle.archive);
    const withStatus = (response_body_status: string): TraceEvent => ({ ...write, data: { ...write.data, response_body_status } });
    expect(fileJson(sequenced(withStatus('empty'), notification), 'verify.json')).toMatchObject({
      outcomes: [{ status: 'evidence_observed', responses: [{ body_status: 'empty' }] }],
    });
    expect(fileJson(sequenced(withStatus('unavailable'), notification), 'verify.json')).toMatchObject({
      outcomes: [{ status: 'insufficient_data', responses: [{ body_status: 'unavailable' }], gaps: ['body_unavailable'] }],
    });
    const { response_body_status: _recordedStatus, ...legacyData } = write.data;
    expect(fileJson(sequenced({ ...write, data: legacyData }, notification), 'verify.json')).toMatchObject({
      outcomes: [{ status: 'insufficient_data', responses: [{ body_status: 'unknown' }], gaps: ['body_unknown'] }],
    });
    expect(fileJson(sequenced(write), 'verify.json')).toMatchObject({
      outcomes: [{ status: 'insufficient_data', gaps: ['no_corroborating_observation'] }],
    });
  });

  it('оставляет неоднозначные, устаревшие и скрытые уведомления без подтверждающего наблюдения', () => {
    const write = network(160);
    const other = network(140, { url: url + '/comment' });
    const fresh = notice('Сохранено');
    const hidden = { ...fresh, data: { ...fresh.data, visible: false } };
    const stale = notice('Прежнее уведомление', 90);
    const early = notice('Запрос отправлен', 145);
    const elsewhere = { ...notice('Другая страница'), nav: nextId() };
    const sensitive = notice('Bearer fakeTracepackToken12345');
    const ambiguous = fileJson(sequenced(write, other, fresh), 'verify.json');
    expect(ambiguous).toMatchObject({ outcomes: [{ status: 'insufficient_data', notifications: [{ response: null }] }] });
    const clipped = { ...fresh, data: { ...fresh.data, text_truncated: true } };
    expect(fileJson(sequenced(write, clipped), 'verify.json')).toMatchObject({ outcomes: [{
      status: 'insufficient_data', gaps: ['notification_text_truncated', 'no_corroborating_observation'],
    }] });
    const events = sequenced(write, hidden, stale, early, elsewhere, sensitive);
    expect(fileJson(events, 'verify.json')).toMatchObject({ outcomes: [{ status: 'insufficient_data',
      notifications: [{ event: hidden.id, visible: false }, { event: early.id, response: null }, { event: sensitive.id, text: null }],
    }] });
    expect(Object.values(derive(events).files).join('\n')).not.toContain('fakeTracepackToken');
  });

  it('связывает повторное чтение только с точной завершившейся записью по этому URL', () => {
    const write = network(150);
    const get = network(500, { method: 'GET', initiator: null, effect: 'read', response_body_status: 'captured' });
    const simultaneous = { ...get, id: nextId(), ts: 155, data: { ...get.data, started_at: 135 } };
    const redacted = { ...get, id: nextId(), data: { ...get.data, request_url_exact: false } };
    const elsewhere = { ...get, id: nextId(), nav: nextId() };
    const earlier = network(390, { initiator: null, request_url_exact: false });
    expect(fileJson(sequenced(get, write, simultaneous, redacted, elsewhere), 'verify.json')).toMatchObject({
      outcomes: [{ status: 'evidence_observed', rereads: [
        { event: get.id, response: write.id, method: 'GET', status: 200, body_status: 'captured', correlation: 'same_request_url' },
      ] }],
    });
    expect(fileJson(sequenced(write, earlier, get), 'verify.json')).toMatchObject({
      outcomes: [{ status: 'insufficient_data', rereads: [] }],
    });
  });

  it('сохраняет причину потери и диагностические запросы по идентификаторам', () => {
    const write = network(150, { response_body_status: 'truncated' });
    const timing = network(140, { url: 'https://tracepack.test/api/rum/timing' });
    const metric = network(190, { url: 'https://mc.yandex.ru/watch/123' });
    const gap = { count: 1, kind: 'net.response_body.truncated' };
    const loss = { ...write, id: nextId(), type: 'dropped', dropped: gap, data: { ...gap, net: write.id } };
    const events = sequenced(timing, write, notice('Сохранено'), metric, loss);
    expect(fileJson(events, 'verify.json')).toMatchObject({
      outcomes: [{ status: 'insufficient_data', responses: [{ event: write.id }], losses: [{ event: loss.id, ...gap }], gaps: ['body_truncated'] }],
      diagnostics: { excluded_network: [{ event: timing.id, reason: 'timing' }, { event: metric.id, reason: 'telemetry' }] },
    });
    expect(fileJson(events, 'api.json')).toMatchObject({ requests: expect.arrayContaining([
      expect.objectContaining({ observations: [timing.id] }), expect.objectContaining({ observations: [metric.id] }),
    ]) });
    const diagnosticsOnly = sequenced(timing, metric);
    diagnosticsOnly[0] = { ...action, seq: 0, data: { ...action.data, effect: 'unknown' } };
    expect(fileJson(diagnosticsOnly, 'verify.json')).toMatchObject({ outcomes: [] });
  });
});
