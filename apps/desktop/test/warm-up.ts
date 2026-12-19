import { chromium } from '@playwright/test';
import type { FullConfig } from '@playwright/test';

// The dev server compiles the window's source the first time a page asks for it: ten to twenty seconds on a slow
// machine, which the first test of each project would otherwise spend out of its own time. One page loaded before
// the tests compiles it for all of them.
export default async function warmUp(config: FullConfig) {
  const { baseURL, channel } = config.projects[0]!.use;
  const browser = await chromium.launch({ channel });
  try {
    const page = await browser.newPage();
    await page.goto(baseURL!, { timeout: 120_000 });
    await page.waitForFunction(() => !!document.getElementById('root')?.childElementCount, null, {
      timeout: 120_000,
    });
  } finally {
    await browser.close();
  }
}
