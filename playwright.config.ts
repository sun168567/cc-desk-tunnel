import { defineConfig } from '@playwright/test';
import { resolve } from 'node:path';

// The embedded browser has its own service and Electron profiles. Within each
// project keep a single worker: files share a database and some tests share a window.
const embedded = /[\\/]browser-[^/\\]+\.spec\.ts$/;
// These pages provide their own WebSocket responses. New files default to the
// desktop project until checked for use of the service, clipboard or Electron.
const mocked = [
  'api-key',
  'approval-reason',
  'compaction',
  'effort',
  'idle-compaction',
  'links',
  'live-status',
  'menu',
  'mid-turn-message',
  'mobile-tap',
  'quota-reads',
  'reply-footer',
  'service-upgrade',
  'session-bar',
  'settings',
  'slash-commands',
  'subagents',
  'task-controls',
  'terminal-held',
  'terminal-turns',
  'transcript-view',
  'turn-stats',
  'usage-limit',
].map((name) => `**/${name}.spec.ts`);
// Timing measurements and the OS clipboard need the machine to themselves.
// A shared teardown project runs last even if one of the other projects fails.
// Filtered runs use the normal single worker, with no implicit dependencies.
const isolated =
  /[\\/](conversation-find|conversation-follow|conversation-tools|file-clipboard|transcript-view-long)\.spec\.ts$/;
const full = process.env.CCDT_UI_FULL === '1';
export default defineConfig({
  testDir: './apps/desktop/test',
  globalSetup: './apps/desktop/test/warm-up.ts',
  fullyParallel: false,
  workers: full ? 3 : 1,
  projects: full
    ? [
        {
          name: 'desktop',
          testIgnore: [embedded, isolated, ...mocked],
          workers: 1,
          teardown: 'isolated',
        },
        { name: 'embedded', testMatch: embedded, workers: 1, teardown: 'isolated' },
        { name: 'mocked', testMatch: mocked, workers: 1, teardown: 'isolated' },
        { name: 'isolated', testMatch: isolated, workers: 1 },
      ]
    : undefined,
  timeout: 30000,
  expect: { timeout: 10000 },
  use: {
    baseURL: 'http://127.0.0.1:15173',
    browserName: 'chromium',
    channel: process.env.PLAYWRIGHT_CHANNEL,
    viewport: { width: 1280, height: 900 },
    // The tests read the window in its source language; the system's would be the machine's.
    locale: 'zh-CN',
    screenshot: 'only-on-failure',
    trace: 'retain-on-failure',
  },
  webServer: {
    command: full ? 'node scripts/dev.mjs --fresh --browser-tests' : 'node scripts/dev.mjs --fresh',
    url: 'http://127.0.0.1:15173',
    reuseExistingServer: false,
    timeout: 30000,
    env: {
      PROXY_PORT: '18887',
      UI_PORT: '15173',
      PROXY_RUNTIME_DIR: resolve('.local/ui-test'),
      PROXY_DATA_DIR: resolve('.local/ui-test/sessions'),
    },
  },
});
