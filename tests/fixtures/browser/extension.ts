import { cp, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';
import type { BrowserContext, Page, TestInfo } from '@playwright/test';
import { extensionOptions } from './launch.js';

export interface ExtensionFixture {
  context: BrowserContext;
  page: Page;
  control<T>(op: string, data?: Record<string, unknown>): Promise<T>;
  tabId(url: string): Promise<number>;
}

export async function loadTracepack(testInfo: TestInfo, profile = '', { backForwardCache = false } = {}): Promise<ExtensionFixture> {
  const dist = process.env.TRACEPACK_TEST_DIST ?? fileURLToPath(new URL('../../../dist/', import.meta.url));
  const extension = testInfo.outputPath('tracepack');
  await cp(dist, extension, { recursive: true });
  await writeFile(join(extension, 'probe.html'), '<!doctype html><meta charset="utf-8"><title>Фикстура Tracepack</title>');
  // Короткий временный профиль Chromium оставляет запас для файлов LevelDB на Windows.
  const downloadsPath = testInfo.outputPath('downloads');
  if (profile) {
    // В отдельном профиле Chromium сам создаёт каталоги и имена из описи.
    await mkdir(join(profile, 'Default'), { recursive: true });
    await mkdir(downloadsPath, { recursive: true });
    await writeFile(join(profile, 'Default', 'Preferences'), JSON.stringify({
      download: { default_directory: downloadsPath, prompt_for_download: false, directory_upgrade: true },
      savefile: { default_directory: downloadsPath },
    }));
  }
  const context = await chromium.launchPersistentContext(profile, {
    ...extensionOptions, headless: true,
    acceptDownloads: true, downloadsPath,
    ...(backForwardCache ? { ignoreDefaultArgs: ['--disable-back-forward-cache'] } : {}),
    args: ['--disable-extensions-except=' + extension, '--load-extension=' + extension],
  });
  try {
    const worker = context.serviceWorkers().find((item) => item.url().startsWith('chrome-extension:'))
      ?? await context.waitForEvent('serviceworker', (item) => item.url().startsWith('chrome-extension:'));
    const page = await context.newPage();
    if (profile) {
      const session = await context.newCDPSession(page);
      await session.send('Browser.setDownloadBehavior', { behavior: 'default' });
    }
    await page.goto(new URL('probe.html', worker.url()).href);
    const send = async <T,>(op: string, data: Record<string, unknown> = {}): Promise<T> => {
      const result = await page.evaluate((message) => chrome.runtime.sendMessage(message), { channel: 'tracepack.control', op, ...data }) as
        { ok: boolean; value: T; error?: string } | undefined;
      if (!result?.ok) throw new Error(result?.error ?? 'Tracepack не подтвердил команду.');
      return result.value;
    };
    await send('status');
    return {
      context, page, control: send,
      tabId: (url) => page.evaluate(async (target) => {
        const tab = (await chrome.tabs.query({})).find((candidate) => candidate.url === target);
        if (!tab?.id) throw new Error('Вкладка фикстуры недоступна.');
        return tab.id;
      }, url),
    };
  } catch (error) {
    await context.close();
    throw error;
  }
}
