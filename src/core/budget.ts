import type { DroppedSummary } from '../schema/events.js';
import limits from './limits.json' with { type: 'json' };

export const CAPTURE_LIMITS = Object.freeze(limits);

const WINDOW_MS = 1000;
const PRESSURE_RATIO = 0.8;
const SHEDDING_ORDER = ['screenshots', 'response-bodies', 'secondary-anchors'] as const;

export type OptionalCapture = typeof SHEDDING_ORDER[number];

export interface BudgetSample {
  /** Монотонное время текущего источника, например performance.now(). */
  readonly atMs: number;
  readonly queueSize: number;
  readonly bufferedBytes: number;
  readonly handlerMs?: number;
  /** Время собственной работы после предыдущей оценки, включая handlerMs. */
  readonly workMs?: number;
}

export interface BudgetDecision {
  readonly disabled: readonly OptionalCapture[];
  readonly stop: Readonly<DroppedSummary> | null;
}

export class CaptureBudget {
  #startMs: number | undefined;
  #lastMs = 0;
  #window = 0;
  #handlers = 0;
  #slowHandlers = 0;
  #workMs = 0;
  #slowWindows = 0;
  #lastShedWindow = -1;
  #decision: BudgetDecision = Object.freeze({ disabled: Object.freeze([]), stop: null });

  observe(sample: BudgetSample): BudgetDecision {
    if (this.#decision.stop) return this.#decision;
    const handlerMs = sample.handlerMs ?? 0;
    const workMs = sample.workMs ?? handlerMs;
    if (!Number.isFinite(sample.atMs) || sample.atMs < this.#lastMs
      || !Number.isSafeInteger(sample.queueSize) || sample.queueSize < 0
      || !Number.isSafeInteger(sample.bufferedBytes) || sample.bufferedBytes < 0
      || !Number.isFinite(handlerMs) || handlerMs < 0
      || !Number.isFinite(workMs) || workMs < handlerMs) {
      throw new RangeError('Некорректные показатели бюджета захвата.');
    }

    if (sample.queueSize > CAPTURE_LIMITS.queueEvents) return this.#stop('budget.queue');
    if (sample.bufferedBytes > CAPTURE_LIMITS.ramBytes) return this.#stop('budget.queue_bytes');

    this.#startMs ??= sample.atMs;
    this.#lastMs = sample.atMs;
    const window = Math.floor((sample.atMs - this.#startMs) / WINDOW_MS);
    if (window !== this.#window) {
      const p95IsSlow = this.#handlers - this.#slowHandlers < Math.ceil(this.#handlers * 0.95);
      this.#slowWindows = p95IsSlow ? this.#slowWindows + 1 : 0;
      if (this.#slowWindows * WINDOW_MS >= CAPTURE_LIMITS.sustainedHandlerMs) {
        return this.#stop('budget.handler-p95');
      }
      if (window > this.#window + 1) this.#slowWindows = 0;
      const cpuPressure = this.#workMs > WINDOW_MS * CAPTURE_LIMITS.cpuFraction;
      this.#window = window;
      this.#handlers = 0;
      this.#slowHandlers = 0;
      this.#workMs = 0;
      if (p95IsSlow || cpuPressure) this.#shed();
    }

    if (sample.handlerMs !== undefined) {
      this.#handlers += 1;
      if (handlerMs > CAPTURE_LIMITS.handlerMs) this.#slowHandlers += 1;
    }
    this.#workMs += workMs;
    if (sample.queueSize >= CAPTURE_LIMITS.queueEvents * PRESSURE_RATIO
      || sample.bufferedBytes >= CAPTURE_LIMITS.ramBytes * PRESSURE_RATIO) {
      this.#shed();
    }
    return this.#decision;
  }

  #shed(): void {
    const level = this.#decision.disabled.length;
    if (level === SHEDDING_ORDER.length || this.#lastShedWindow === this.#window) return;
    this.#lastShedWindow = this.#window;
    this.#decision = Object.freeze({
      disabled: Object.freeze(SHEDDING_ORDER.slice(0, level + 1)),
      stop: null,
    });
  }

  #stop(kind: string): BudgetDecision {
    // Пропусков на границе может не быть, если очередь удалось целиком записать.
    this.#decision = Object.freeze({
      disabled: Object.freeze([...SHEDDING_ORDER]),
      stop: Object.freeze({ count: 0, kind }),
    });
    return this.#decision;
  }
}

type ArtifactBudget = 'distributionBytes' | 'bundleBytesPer100Steps' | 'stateBytes' | 'repairBytes' | 'bodyBytes';

export function assertArtifactBudget(kind: ArtifactBudget, bytes: number): void {
  const limit = CAPTURE_LIMITS[kind];
  if (!Number.isSafeInteger(bytes) || bytes < 0 || bytes > limit) {
    throw new RangeError('Размер ' + kind + ' вне допустимого диапазона до ' + limit + ' байт.');
  }
}
