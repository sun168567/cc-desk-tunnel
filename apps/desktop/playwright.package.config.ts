// The packaged app loads its own files. It needs neither the Vite server nor
// the separate Chromium install used to warm up the development UI.
import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: './test',
  testMatch: 'package.spec.ts',
  expect: { timeout: 10_000 },
  use: { screenshot: 'only-on-failure' },
});
