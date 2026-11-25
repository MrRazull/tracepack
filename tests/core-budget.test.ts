import { describe, expect, it } from 'vitest';
import { assertArtifactBudget, CAPTURE_LIMITS, CaptureBudget } from '../src/core/budget.js';
import type { BudgetSample } from '../src/core/budget.js';

const sample = (atMs: number, rest: Partial<BudgetSample> = {}): BudgetSample =>
  ({ atMs, queueSize: 0, bufferedBytes: 0, ...rest });

describe('Бюджет захвата', () => {
  it('отключает опциональные сборщики в заданном порядке', () => {
    const monitor = new CaptureBudget();
    const bufferedBytes = CAPTURE_LIMITS.ramBytes;
    expect(monitor.observe(sample(0, { bufferedBytes })).disabled).toEqual(['screenshots']);
    expect(monitor.observe(sample(900, { bufferedBytes })).disabled).toEqual(['screenshots']);
    expect(monitor.observe(sample(1000, { bufferedBytes })).disabled).toEqual(['screenshots', 'response-bodies']);
    expect(monitor.observe(sample(2000, { bufferedBytes }))).toEqual({
      disabled: ['screenshots', 'response-bodies', 'secondary-anchors'],
      stop: null,
    });
  });

  it('учитывает фоновую работу сверх одного процента полного окна', () => {
    const monitor = new CaptureBudget();
    expect(monitor.observe(sample(0, { workMs: 11 })).disabled).toEqual([]);
    expect(monitor.observe(sample(1000)).disabled).toEqual(['screenshots']);
  });

  it('переходит в конечный режим после превышения длины очереди', () => {
    const monitor = new CaptureBudget();
    expect(monitor.observe(sample(0, { queueSize: 5000 })).stop).toBeNull();
    const stopped = monitor.observe(sample(1, { queueSize: 5001 }));
    expect(stopped.stop).toEqual({ count: 0, kind: 'budget.queue' });
    expect(stopped.disabled).toEqual(['screenshots', 'response-bodies', 'secondary-anchors']);
    expect(monitor.observe(sample(1000))).toBe(stopped);
  });

  it('останавливает запись после пяти полных секунд с p95 выше 16 мс', () => {
    const monitor = new CaptureBudget();
    for (let i = 0; i < 5; i += 1) {
      expect(monitor.observe(sample(300 + i * 1000, { handlerMs: 17 })).stop).toBeNull();
    }
    expect(monitor.observe(sample(5299)).stop).toBeNull();
    expect(monitor.observe(sample(5300)).stop).toEqual({ count: 0, kind: 'budget.handler-p95' });
  });

  it('сбрасывает серию по пустому окну и проверяет ближайший ранг p95', () => {
    const sparse = new CaptureBudget();
    for (const now of [0, 1000, 4000, 5000, 6000, 7000, 8000]) {
      expect(sparse.observe(sample(now, { handlerMs: 17 })).stop).toBeNull();
    }
    expect(sparse.observe(sample(9000)).stop?.kind).toBe('budget.handler-p95');

    const typical = new CaptureBudget();
    for (let second = 0; second < 6; second += 1) {
      for (let action = 0; action < 20; action += 1) {
        typical.observe(sample(second * 1000 + action * 40, { handlerMs: action === 19 ? 17 : 16 }));
      }
    }
    expect(typical.observe(sample(6000)).stop).toBeNull();
  });
});

describe('Бюджет артефактов', () => {
  it.each([
    ['distributionBytes', 5_000_000],
    ['bundleBytesPer100Steps', 300_000],
    ['stateBytes', 2048],
    ['bodyBytes', 16_384],
    ['repairBytes', 2048],
  ] as const)('отклоняет превышение %s', (kind, size) => {
    expect(() => assertArtifactBudget(kind, size)).not.toThrow();
    expect(() => assertArtifactBudget(kind, size + 1)).toThrow(RangeError);
  });
});
