import { readFileSync } from 'node:fs';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { describe, expect, it } from 'vitest';
import type { AnySchema } from 'ajv';
import { CAPTURE_LIMITS } from '../src/core/budget.js';
import { byteSize } from '../src/derive/json.js';
import { repairBundle, repair_bundle, repairSchema } from '../src/derive/repair.js';
import { isTraceEvent } from '../src/schema/events.js';
import type { JsonObject, JsonValue, TraceEvent } from '../src/schema/events.js';

const traceUrl = new URL('./fixtures/traces/dashboard-filters.json', import.meta.url);
const parsedTrace = JSON.parse(readFileSync(traceUrl, 'utf8')) as unknown;
if (!Array.isArray(parsedTrace) || !parsedTrace.every(isTraceEvent)) throw new Error('Некорректная фикстура trace для repair tests.');
const trace = parsedTrace as TraceEvent[];
const failedStep = trace.find((event) => event.type === 'click');
if (!failedStep) throw new Error('В фикстуре отсутствует действие для repair tests.');
const failingClick: TraceEvent = failedStep;

function report(overrides: Partial<{ expected: JsonValue; actual: JsonValue; network: JsonValue[] }> = {}): JsonObject {
  return {
    step: failingClick.id,
    expected: overrides.expected ?? { status: 'loaded', count: 7 },
    actual: overrides.actual ?? { status: 'failed', message: 'Не удалось загрузить данные' },
    network: overrides.network ?? [{ method: 'GET', url: 'https://tracepack.test/api/result', status: 500, shape: { response: ['error'] } }],
  };
}

const validateReport = new Ajv2020({ allErrors: true, strict: true, strictTypes: false }).compile(repairSchema as AnySchema);

describe('Repair bundle', () => {
  it('экспортирует строгую draft 2020-12 схему и проверяет форму отчёта', () => {
    const valid = report();
    expect(validateReport(valid)).toBe(true);
    expect(validateReport({ ...valid, step: 'step-1' })).toBe(false);
    expect(validateReport({ ...valid, network: [{ method: 'GET', url: '/api', status: '500' }] })).toBe(false);
    expect(validateReport({ ...valid, extra: true })).toBe(false);
    expect(() => repairBundle(trace, { ...valid, step: 'step-1' })).toThrow(TypeError);
  });

  it('связывает ошибочный шаг с locator, контекстом и предшествующими действиями из того же лога', () => {
    const output = repairBundle(trace, report());
    const parsed = JSON.parse(output) as Record<string, unknown>;
    const locator = parsed.locator as Record<string, unknown>;
    const actions = parsed.actions as Array<Record<string, unknown>>;
    const traceIds = new Set(trace.map((event) => event.id));

    expect(parsed.step).toBe(failingClick.id);
    expect(parsed.type).toBe('click');
    expect(locator.fp).toBe(failingClick.data.element && typeof failingClick.data.element === 'object'
      ? (failingClick.data.element as Record<string, unknown>).fp : undefined);
    expect(parsed.context).toMatchObject({ session: failingClick.session, take: failingClick.take, tab: failingClick.tab, frame: failingClick.frame });
    expect(actions.length).toBeGreaterThan(0);
    expect(actions.every((action) => typeof action.id === 'string' && traceIds.has(action.id as string))).toBe(true);
    expect(actions.some((action) => action.type === 'select')).toBe(true);
    expect(parsed.expected).toEqual({ count: 7, status: 'loaded' });
    expect(parsed.truncated).toBe(false);
  });

  it('сериализует одинаково и остаётся в лимите repairBytes', () => {
    const input = report();
    const first = repairBundle(trace, input);
    const second = repair_bundle(trace, input);
    expect(first).toBe(second);
    expect(byteSize(first)).toBeLessThanOrEqual(CAPTURE_LIMITS.repairBytes);
    expect(JSON.parse(first)).toMatchObject({ truncated: false, step: failingClick.id });
  });

  it('редактирует PII, credentials и секреты в отчёте и сети', () => {
    const input = report({
      expected: { email: 'private@example.test', api_key: 'sk-abcdefghijklmnopqrstuvwxyz1234' },
      actual: { message: 'Bearer abcdefghijklmnopqrstuvwxyz1234' },
      network: [{ method: 'GET', url: 'https://tracepack.test/api?token=top-secret&email=private%40example.test', status: 500,
        shape: { authorization: 'Bearer abcdefghijklmnopqrstuvwxyz1234' } }],
    });
    const output = repairBundle(trace, input);
    expect(output).not.toContain('private@example.test');
    expect(output).not.toContain('top-secret');
    expect(output).not.toContain('abcdefghijklmnopqrstuvwxyz1234');
    expect(output).toContain('[redacted]');
  });

  it('явно помечает усечение для крупных отчётов и сохраняет предел размера', () => {
    const largeNetwork: JsonValue[] = Array.from({ length: 18 }, (_, index) => ({
      method: 'POST',
      url: `https://tracepack.test/api/${index}?sample=${'x'.repeat(320)}`,
      status: 200,
      shape: { fields: Array.from({ length: 20 }, () => 'value'.repeat(40)) },
    }));
    const output = repairBundle(trace, report({
      expected: { result: 'e'.repeat(6000), rows: Array.from({ length: 60 }, (_, index) => ({ index, value: 'expected'.repeat(60) })) },
      actual: { result: 'a'.repeat(6000), rows: Array.from({ length: 60 }, (_, index) => ({ index, value: 'actual'.repeat(60) })) },
      network: largeNetwork,
    }));
    const parsed = JSON.parse(output) as Record<string, unknown>;
    expect(parsed.truncated).toBe(true);
    expect(byteSize(output)).toBeLessThanOrEqual(CAPTURE_LIMITS.repairBytes);
  });
});
