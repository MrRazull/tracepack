import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { derive, RULES_VERSION } from '../src/derive/bundle.js';
import type { RulesVersion } from '../src/derive/bundle.js';
import type { JsonObject, TraceEvent } from '../src/schema/events.js';

const fixture = JSON.parse(readFileSync(new URL('./fixtures/traces/dashboard-filters.json', import.meta.url), 'utf8')) as TraceEvent[];
const clicked = fixture.find((event) => event.type === 'click')!;
const submit = { ...clicked, type: 'submit', ts: 100, data: { ...clicked.data, effect: 'mutating' } };
const recorded = fixture.filter((event) => event.type === 'net').at(-1)!;
const request = { ...recorded, ts: 150, data: { ...recorded.data, started_at: 105, effect: 'mutating',
  response_body_status: 'captured', initiator: { event: submit.id, window_ms: 1200 } } };
const state = { ...fixture.find((event) => event.type === 'state')!, ts: 200 };
const verify = (events: TraceEvent[], rules: RulesVersion = 7) =>
  JSON.parse(derive(events, rules).files['verify.json']!).outcomes as JsonObject[];

describe('Сетевые факты по версии правил', () => {
  it('воспроизводит файлы дашборда по контрольным суммам опубликованного v0.1.4', () => {
    const hashes = ([1, 2, 3, 4, 5, 6] as const).map((rules) =>
      createHash('sha256').update(JSON.stringify(derive(fixture, rules).files)).digest('hex'));
    expect(hashes).toEqual([
      '03146df4ba994ddffff84d5f1fe4694727514f344df29eeb7cf2e6b1495fc4af',
      '830f6cef0cc39e10ebd20e3d12217036b710369f05ff441d6e0596619e8231fd',
      '2cc113192a4fa6f80f2852d25c4836d8a951ed98cd7d205b7121722e20316408',
      '8c3c576e46f9a714756fe5bb5d991f012bf662bd0a6c09489115b896681d5e5a',
      'f68498ef440eb9a6fc1f8e97496d360c97a3ea758ce87a14efc1277e4d0665a5',
      'f59649dd3170488f08937605260e66e2fabcbc610859f4de0903c8d3c8a75783',
    ]);
  });

  it('использует сохранённого инициатора старого POST для единственной отправки формы', () => {
    const log = JSON.parse(readFileSync(new URL('./fixtures/traces/spa-api-form.json', import.meta.url), 'utf8')) as TraceEvent[];
    const [key, click] = ['key', 'click'].map((type) => log.find((event) => event.type === type)!);
    const bundle = derive(log);
    expect(JSON.parse(bundle.files['steps.json']!).steps).toContainEqual(expect.objectContaining({
      id: key!.id, execution: 'observe', action_ref: click!.id,
    }));
    expect(JSON.parse(bundle.files['api.json']!).requests[0]).toMatchObject({ method: 'POST', steps: [click!.id] });
    expect(bundle.files['recipe.md']).toContain('Наблюдение «Enter»');
    expect(bundle.files['recipe.md']).not.toContain('Нажмите клавишу «Enter»');
  });

  it('обозначает сочетание копирования как наблюдение и показывает путь к значению источника', () => {
    const log = JSON.parse(readFileSync(new URL('./fixtures/traces/clipboard-tabs.json', import.meta.url), 'utf8')) as TraceEvent[];
    const [key, copy] = ['key', 'clipboard.copy'].map((type) => log.find((event) => event.type === type)!);
    const bundle = derive(log);
    expect(JSON.parse(bundle.files['steps.json']!).steps).toContainEqual(expect.objectContaining({
      id: key!.id, execution: 'observe', action_ref: copy!.id,
    }));
    expect(bundle.files['recipe.md']).toContain('Считайте значение из элемента источника и заполните им целевое поле');
  });

  it('показывает GET чтением и связывает с ним последующее изменение интерфейса при отправке формы', () => {
    const log = [submit, request, state];
    const bundle = derive(log);
    expect(bundle.manifest.rules_version).toBe(RULES_VERSION);
    expect(JSON.parse(bundle.files['api.json']!).requests[0]).toMatchObject({ effect: 'read', effect_basis: 'http_method' });
    expect(verify(log)).toMatchObject([{ step: submit.id, scope: 'ui', status: 'evidence_observed',
      responses: [{ event: request.id, method: 'GET', status: 200 }],
      states: [{ event: state.id, response: request.id, correlation: 'timing' }] }]);
    for (const rules of [1, 2, 3, 4, 5, 6] as const) {
      expect(JSON.parse(derive(log, rules).files['api.json']!).requests[0].effect).toBe('mutating');
    }
    expect(verify(log, 6)).toMatchObject([{ status: 'insufficient_data', responses: [] }]);
    expect(verify(log, 6)[0]).not.toHaveProperty('scope');
    expect(JSON.parse(bundle.files['steps.json']!).evidence.find((event: TraceEvent) => event.id === request.id).data.effect).toBe('mutating');
  });

  it('требует видимой перемены после ответа на том же маршруте и учитывает смешанные методы', () => {
    const changed = (overrides: JsonObject): TraceEvent => ({ ...request, data: { ...request.data, ...overrides } });
    for (const observation of [{ ...state, ts: 125 }, { ...state, frame: 'other' },
      { ...state, data: { ...state.data, truncated: true } }, { ...state, data: { ...state.data, changed: [] } }]) {
      expect(verify([submit, request, observation])).toMatchObject([{ scope: 'ui', status: 'insufficient_data' }]);
    }
    const notice = { ...state, type: 'notification', data: { step: submit.id, kind: 'status', change: 'changed',
      visible: true, text: 'Обновлено' } };
    expect(verify([submit, request, notice])).toMatchObject([{ scope: 'ui', status: 'evidence_observed',
      notifications: [{ response: request.id }] }]);
    const write = { ...changed({ method: 'POST' }), id: fixture[0]!.id, seq: 12 };
    expect(verify([submit, request, write, notice])).toMatchObject([{ scope: 'http_write', status: 'evidence_observed',
      responses: [{ event: write.id, method: 'POST' }] }]);
    const otherRead = { ...request, id: write.id, seq: 12 };
    expect(verify([submit, request, otherRead, notice])).toMatchObject([{ scope: 'ui', status: 'insufficient_data' }]);
    expect(verify([submit, changed({ status: 404 }), state])).toMatchObject([{ status: 'insufficient_data' }]);
    expect(verify([submit, changed({ capture_state: 'inflight' }), state])).toMatchObject([{ status: 'insufficient_data' }]);
  });
});
