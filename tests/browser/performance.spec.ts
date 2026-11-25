import { chromium, expect, test } from '@playwright/test';
import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';
import { CAPTURE_LIMITS } from '../../src/core/budget.js';
import { browserOptions } from '../fixtures/browser/launch.js';

const WORKLOAD_MS = 10_000;
const TICK_MS = 100;
const SETTLE_MS = 350;
const P95_LIMIT_MS = CAPTURE_LIMITS.handlerMs;
const CPU_LIMIT_PERCENT = CAPTURE_LIMITS.cpuFraction * 100;
const HEAP_DELTA_LIMIT_BYTES = CAPTURE_LIMITS.ramBytes;

interface RendererHarnessWindow extends Window {
  TracepackDOM?: {
    startDomCapture(options: {
      emit(record: unknown): void;
      frameChain(): string[];
      secondaryAnchors(): boolean;
      onHandler(ms: number): void;
    }): () => void;
  };
  __tracepackPerf?: {
    stop: (() => void) | null;
    handlerMs: number[];
    idleMs: number;
    retained: unknown[];
    startedAt: number;
    originalIdle: Window['requestIdleCallback'] | undefined;
  };
}

test('DOM-захват укладывается в пределы p95, времени работы и памяти рендерера', async ({}, testInfo) => {
  test.setTimeout(30_000);
  const browser = await chromium.launch({ ...browserOptions, headless: true });
  const context = await browser.newContext();
  const page = await context.newPage();
  const cdp = await context.newCDPSession(page);
  try {
    await page.goto('about:blank');
    await page.setContent(`<!doctype html><meta charset="utf-8"><title>DOM capture benchmark</title>
      <main><label for="value">Value</label><input id="value" data-testid="value" value="initial">
      <button id="change" data-testid="change" type="button">Update</button>
      <output id="result" aria-live="polite">Ready</output></main>
      <script>let counter = 0; document.querySelector('#change').addEventListener('click', () => {
        document.querySelector('#result').textContent = 'Updated ' + (++counter);
      });</script>`);

    const source = fileURLToPath(new URL('../../src/capture/dom/index.ts', import.meta.url));
    const bundle = await build({
      absWorkingDir: process.cwd(),
      entryPoints: [source],
      bundle: true,
      write: false,
      platform: 'browser',
      format: 'iife',
      globalName: 'TracepackDOM',
      target: 'chrome120',
      minify: true,
    });
    const script = bundle.outputFiles[0]?.text;
    if (!script) throw new Error('esbuild не вернул DOM capture harness.');

    await cdp.send('Runtime.enable');
    await cdp.send('HeapProfiler.enable');
    await cdp.send('HeapProfiler.collectGarbage');
    const baselineHeap = await cdp.send('Runtime.getHeapUsage');
    await page.addScriptTag({ content: script });
    await page.evaluate(() => {
      const win = window as RendererHarnessWindow;
      const state = { stop: null as (() => void) | null, handlerMs: [] as number[], idleMs: 0,
        retained: [] as unknown[], startedAt: 0, originalIdle: window.requestIdleCallback };
      if (state.originalIdle) {
        window.requestIdleCallback = (callback, options) => state.originalIdle!.call(window, (deadline) => {
          const started = performance.now();
          try {
            callback(deadline);
          } finally {
            state.idleMs += performance.now() - started;
          }
        }, options);
      }
      state.stop = win.TracepackDOM!.startDomCapture({
        emit: (record) => state.retained.push(record),
        frameChain: () => [],
        secondaryAnchors: () => true,
        onHandler: (ms) => state.handlerMs.push(ms),
      });
      state.startedAt = performance.now();
      win.__tracepackPerf = state;
    });

    const field = page.getByTestId('value');
    const button = page.getByTestId('change');
    await field.focus();
    const loopStartedAt = Date.now();
    let ticks = 0;
    while (Date.now() - loopStartedAt < WORKLOAD_MS) {
      await page.keyboard.insertText(String(ticks % 10));
      if (ticks % 10 === 0) {
        await button.click();
        await field.focus();
      }
      ticks += 1;
      const remaining = loopStartedAt + ticks * TICK_MS - Date.now();
      if (remaining > 0) await page.waitForTimeout(remaining);
    }
    await page.waitForTimeout(SETTLE_MS);

    const measured = await page.evaluate(() => {
      const state = (window as RendererHarnessWindow).__tracepackPerf!;
      const durationMs = performance.now() - state.startedAt;
      state.stop?.();
      state.stop = null;
      if (state.originalIdle) window.requestIdleCallback = state.originalIdle;
      return {
        handlerMs: [...state.handlerMs],
        idleMs: state.idleMs,
        retainedRecordCount: state.retained.length,
        durationMs,
      };
    });

    await cdp.send('HeapProfiler.collectGarbage');
    const afterHeap = await cdp.send('Runtime.getHeapUsage');
    const samples = [...measured.handlerMs].sort((left, right) => left - right);
    if (samples.length === 0) throw new Error('DOM capture не сообщил длительность ни одного обработчика.');
    const p95Index = Math.min(samples.length - 1, Math.ceil(samples.length * 0.95) - 1);
    const p95Ms = samples[p95Index] ?? 0;
    const handlerWorkMs = measured.handlerMs.reduce((sum, sample) => sum + sample, 0);
    const sourceWorkMs = handlerWorkMs + measured.idleMs;
    const cpuPercent = sourceWorkMs / measured.durationMs * 100;
    const heapDeltaBytes = Math.max(0, afterHeap.usedSize - baselineHeap.usedSize);
    const metrics = {
      scope: 'Chromium renderer page; not whole-process or OS RSS',
      workload: { durationMs: Math.round(measured.durationMs), tickMs: TICK_MS, inputCount: ticks, clickCount: Math.ceil(ticks / 10) },
      capture: { handlerSamples: samples.length, retainedRecordCount: measured.retainedRecordCount },
      p95HandlerMs: Number(p95Ms.toFixed(3)),
      cpuEstimatePercent: Number(cpuPercent.toFixed(3)),
      cpuMethod: 'sum(onHandler durations + measured requestIdleCallback callback time) / measurement window',
      heapDeltaBytes,
      heapMethod: 'CDP Runtime.getHeapUsage usedSize after forced GC, before versus after capture; renderer JS heap',
      limits: { p95HandlerMs: P95_LIMIT_MS, cpuEstimatePercent: CPU_LIMIT_PERCENT, heapDeltaBytes: HEAP_DELTA_LIMIT_BYTES },
    };
    const metricsJson = JSON.stringify(metrics, null, 2);
    await testInfo.attach('dom-capture-performance.json', { body: Buffer.from(metricsJson), contentType: 'application/json' });
    console.log(metricsJson);

    expect(measured.durationMs).toBeGreaterThanOrEqual(8_000);
    expect(measured.durationMs).toBeLessThanOrEqual(12_000);
    expect(p95Ms).toBeLessThanOrEqual(P95_LIMIT_MS);
    expect(cpuPercent).toBeLessThanOrEqual(CPU_LIMIT_PERCENT);
    expect(heapDeltaBytes).toBeLessThanOrEqual(HEAP_DELTA_LIMIT_BYTES);
  } finally {
    await cdp.detach().catch(() => undefined);
    await context.close().catch(() => undefined);
    await browser.close().catch(() => undefined);
  }
});
