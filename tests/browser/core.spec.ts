import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, expect, test } from '@playwright/test';
import { build } from 'esbuild';
import type { openTracepackCore, uuidv7 } from '../../src/core/index.js';
import type { EventDraft } from '../../src/schema/events.js';
import { extensionOptions } from '../fixtures/browser/launch.js';

interface CoreFixture {
  openTracepackCore: typeof openTracepackCore;
  uuidv7: typeof uuidv7;
}

test('ядро работает в настоящем MV3 воркере Chromium', async ({}, testInfo) => {
  test.setTimeout(60_000);
  const project = fileURLToPath(new URL('../../', import.meta.url));
  const extension = testInfo.outputPath('extension');
  await mkdir(extension, { recursive: true });
  await Promise.all([
    build({
      absWorkingDir: project,
      entryPoints: ['src/core/index.ts'],
      bundle: true,
      format: 'esm',
      platform: 'browser',
      target: 'chrome111',
      outfile: join(extension, 'core.js'),
    }),
    writeFile(join(extension, 'manifest.json'), JSON.stringify({
      manifest_version: 3,
      name: 'Tracepack Core Fixture',
      version: '0.1.0',
      background: { service_worker: 'worker.js', type: 'module' },
    })),
    writeFile(join(extension, 'worker.js'),
      "import { openTracepackCore, uuidv7 } from './core.js';\n" +
      'globalThis.coreFixture = { openTracepackCore, uuidv7 };\n' +
      "chrome.runtime.onMessage.addListener((message, _sender, reply) => { if (message === 'core.ready') reply(true); });\n",
    ),
    writeFile(join(extension, 'probe.html'), '<!doctype html><meta charset="utf-8"><title>Tracepack Core Fixture</title>'),
  ]);

  const context = await chromium.launchPersistentContext('', {
    ...extensionOptions,
    headless: true,
    args: ['--disable-extensions-except=' + extension, '--load-extension=' + extension],
  });
  try {
    const initialWorker = context.serviceWorkers()[0] ?? await context.waitForEvent('serviceworker');
    const workerUrl = initialWorker.url();
    expect(workerUrl).toMatch(/^chrome-extension:\/\//);
    const extensionPage = await context.newPage();
    await extensionPage.goto(new URL('./probe.html', workerUrl).href);
    await expect.poll(() => extensionPage.evaluate(async () => {
      const { chrome } = globalThis as typeof globalThis & {
        chrome: { runtime: { sendMessage(message: string): Promise<unknown> } };
      };
      try {
        return await chrome.runtime.sendMessage('core.ready');
      } catch {
        return false;
      }
    }), { timeout: 15_000 }).toBe(true);
    const worker = context.serviceWorkers().find((candidate) => candidate.url() === workerUrl) ?? initialWorker;
    const result = await worker.evaluate(async () => {
      const { coreFixture } = globalThis as typeof globalThis & { coreFixture: CoreFixture };
      const core = await coreFixture.openTracepackCore();
      const session = 's_browser_fixture';
      const raw = 'DEMO-4827';
      const input = { id: coreFixture.uuidv7(), raw, origin: { kind: 'typed' } };
      await core.vault.setEncryption(true);
      const pending = await core.vault.prepareValue(input);
      const event: EventDraft = {
        v: 1, id: coreFixture.uuidv7(), ts: Date.now(), session, process: 'p_browser_fixture',
        take: 1, tab: 1, window: 1, frame: 'f0', nav: 'n_fixture', surface: 'browser',
        type: 'fixture.value', data: { value: pending.value }, dropped: null,
      };
      const [ack] = await core.log.append([{ event, values: [pending] }]);
      core.close();

      const reopened = await coreFixture.openTracepackCore();
      try {
        const ref = pending.value.raw_ref!;
        const persistedRaw = await reopened.vault.readRaw(ref);
        const retry = await reopened.vault.prepareValue(input);
        const [again] = await reopened.log.append([{ event, values: [retry] }]);
        const purgedRaw = await reopened.vault.purge(session);
        const afterPurge = await reopened.vault.readRaw(ref);
        const stored = await reopened.log.readSession(session);
        return {
          ack, again, persistedRaw, purgedRaw, afterPurge,
          sameHash: pending.value.hash === retry.value.hash,
          marker: stored.find((entry) => entry.type === 'dropped')?.data,
        };
      } finally {
        reopened.close();
      }
    });
    expect(result).toMatchObject({
      ack: { seq: 1, duplicate: false },
      again: { seq: 1, duplicate: true },
      persistedRaw: 'DEMO-4827',
      purgedRaw: 1,
      afterPurge: null,
      sameHash: true,
      marker: { count: 1, kind: 'vault.raw.purged' },
    });
  } finally {
    await context.close();
  }
});
