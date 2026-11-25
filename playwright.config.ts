import { defineConfig } from '@playwright/test';
import { browserOptions } from './tests/fixtures/browser/launch.js';

export default defineConfig({
  testDir: './tests/browser',
  fullyParallel: true,
  workers: 2,
  reporter: 'list',
  use: {
    browserName: 'chromium',
    headless: true,
    launchOptions: browserOptions,
  },
});
