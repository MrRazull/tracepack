import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { derive } from '../src/derive/bundle.js';
import { byteSize } from '../src/derive/json.js';
import { CAPTURE_LIMITS } from '../src/core/budget.js';
import { createUuidV7 } from '../src/core/ids.js';
import type { TraceEvent } from '../src/schema/events.js';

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

  it('сохраняет неизвестные поля v1 при смене версии правил', () => {
    const log = trace('clipboard-tabs');
    const click = log.find((item) => item.type === 'click')!;
    const extension = { key: ['значение', { count: 4 }], next: true };
    const enriched = { ...click, new_envelope: extension, data: { ...click.data, new_data: extension } };
    for (const rules of [1, 2, 3, 4] as const) {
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
    expect(fileJson(log, 'steps.json')).toMatchObject({ steps: expect.arrayContaining([
      expect.objectContaining({ operation: 'input', observations: [input.id, appended.id], value: appended.id + '#/value' }),
    ]), evidence: expect.arrayContaining(log.filter((event) => ['click', 'navigate'].includes(event.type))) });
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

  it('укладывает 100 шагов в бюджет и отклоняет превышение', () => {
    const click = trace('clipboard-tabs').find((event) => event.type === 'click')!;
    const log = Array.from({ length: 100 }, (_, seq) => ({ ...click, seq, id: nextId() }));
    const contents = Object.values(derive(log).files);
    expect(contents.reduce((sum, file) => sum + byteSize(file), 0)).toBeLessThanOrEqual(CAPTURE_LIMITS.bundleBytesPer100Steps);
    const over = { ...click, data: { ...click.data, extra: 'x'.repeat(CAPTURE_LIMITS.bundleBytesPer100Steps) } };
    expect(() => derive([over])).toThrow(/превышает/);
  });
});
