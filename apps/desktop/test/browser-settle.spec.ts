import { test, expect } from '@playwright/test';
import { startBrowser, startSite } from './browser-helpers.ts';
import type { Browser, Site } from './browser-helpers.ts';

// What a step waits for before it comes back (settle in browser-agent.mjs): the requests for content it set off,
// so that Claude reads the page the user sees and need not wait by itself; not what the page keeps open by
// itself; and a request that never ends only so long, and said.

test.describe.configure({ mode: 'serial' });
test.skip(process.platform !== 'win32', 'Windows desktop test');

let browser: Browser;
let site: Site;

test.beforeAll(async () => {
  test.setTimeout(120_000);
  site = await startSite('Settle');
  browser = await startBrowser('profile-browser-settle');
  await browser.user('setSite', site.origin, 'allow');
});
test.afterAll(async () => {
  await browser?.close();
  await site?.close();
});

const timed = async <T>(work: () => Promise<T>) => {
  const began = Date.now();
  const value = await work();
  return { ms: Date.now() - began, value };
};

test('open gives the page with its data come late; a step comes back once what it asked for has come', async () => {
  const opened = await timed(() => browser.claude('open', { url: `${site.origin}/late?ms=1500` }));
  expect(opened.value.text).toContain('- paragraph: Total 3 rows');
  expect(opened.value.text).toContain('- listitem: alpha');
  expect(opened.value.text).not.toContain('Still on');
  expect(opened.ms).toBeGreaterThanOrEqual(1400);
  // Where the data came from is named, the way to the whole of it.
  const named =
    /Requests answered \(the whole body: response\(id\) in run\): #(\d+) GET \/data\?ms=1500 → 200 \(\d+ B\)$/m.exec(
      opened.value.text,
    );
  expect(named, opened.value.text).not.toBeNull();
  expect((await browser.run(`return await response(${named![1]});`)).text).toContain('"alpha"');
  // Code that says nothing is told what the click changed, the data included.
  const told = await timed(() => browser.run(`await click('#go');`));
  expect(told.value.text).toContain('Found alpha');
  expect(told.ms).toBeGreaterThanOrEqual(1400);
  // The code reads at once after the click, with no wait of its own.
  await browser.claude('open', { url: `${site.origin}/late?ms=1500` });
  const read = await timed(() => browser.run(`await click('#go'); return await text('#rows');`));
  expect(read.value.error, read.value.text).toBe(false);
  expect(read.value.text).toContain('Found alpha');
  expect(read.value.text).not.toContain('Still on');
  // A step that asks for nothing is not held up.
  const local = await timed(() =>
    browser.run(`await click('#local'); return await text('#said');`),
  );
  expect(local.value.text).toBe('local');
  expect(local.ms).toBeLessThan(1500);
});

test('what a page keeps open by itself does not hold a step: a long poll, an event stream, a WebSocket', async () => {
  test.setTimeout(60_000);
  // A long poll held from the page's start is not known for one before it has been answered: open waits for it
  // as long as for any request, and says it is still on its way.
  const held = await timed(() => browser.claude('open', { url: `${site.origin}/held?ms=0` }));
  expect(held.value.text).toContain('- paragraph: Total 3 rows');
  expect(held.value.text).toMatch(
    /Still on its way, so the page may not be complete: #\d+ GET \/held-wait/,
  );
  expect(held.ms).toBeLessThan(11_000);
  // A step after it: the poll was on its way before the step, and is the page's business.
  const step = await timed(() => browser.run(`await click('#go'); return await text('#rows');`));
  expect(step.value.text).toContain('Found alpha');
  expect(step.value.text).not.toContain('Still on');
  expect(step.ms).toBeLessThan(2500);
  // An event stream and a WebSocket, opened by the page as it loads: never waited for.
  const streams = await timed(() => browser.claude('open', { url: `${site.origin}/streams?ms=0` }));
  expect(streams.value.text).toContain('- paragraph: Total 3 rows');
  expect(streams.value.text).not.toContain('Still on');
  expect(streams.ms).toBeLessThan(3000);
  const click = await timed(() => browser.run(`await click('#go'); return await text('#rows');`));
  expect(click.value.text).toContain('Found alpha');
  expect(click.ms).toBeLessThan(2500);
});

test('a request never answered holds the step only so long, and the result says it is still on its way', async () => {
  test.setTimeout(60_000);
  await browser.claude('open', { url: `${site.origin}/hanging?ms=0` });
  const hung = await timed(() => browser.run(`await click('#go'); return await text('#said');`));
  expect(hung.value.text.split('\n\n')[0]).toBe('asked');
  expect(hung.value.text).toMatch(
    /Still on its way, so the page may not be complete: #\d+ GET \/hang \([89]\.\d s so far\)/,
  );
  expect(hung.ms).toBeGreaterThanOrEqual(7500);
  expect(hung.ms).toBeLessThan(12_000);
  // It is not waited for again by the next step.
  const next = await timed(() => browser.run(`await click('#local'); return await text('#said');`));
  expect(next.value.text).toBe('local');
  expect(next.ms).toBeLessThan(1500);
});

test('with the window put away and another tab in view, a step still waits for its data', async () => {
  const opened = await browser.claude('open', { url: `${site.origin}/late?ms=800`, newTab: true });
  const mine = /^Tab (\S+)/.exec(opened.text)![1];
  expect(opened.text).toContain('- paragraph: Total 3 rows');
  const theirs = await browser.user<string>('open', `${site.origin}/next`);
  await browser.user('select', theirs);
  await browser.application.evaluate(({ BrowserWindow }) => {
    for (const window of BrowserWindow.getAllWindows())
      if (!window.isDestroyed()) window.minimize();
  });
  try {
    const read = await timed(() =>
      browser.run(`await click('#go'); return await text('#rows');`, { tab: mine }),
    );
    expect(read.value.text).toContain('Found alpha');
    expect(read.ms).toBeLessThan(3000);
  } finally {
    await browser.application.evaluate(({ BrowserWindow }) => {
      for (const window of BrowserWindow.getAllWindows())
        if (!window.isDestroyed()) window.restore();
    });
    await browser.user('close', theirs);
  }
});

test('another site’s script is not waited for, and its requests only briefly, without a word of them', async () => {
  const other = await startSite('Elsewhere', 'localhost');
  try {
    const script = await timed(() =>
      browser.claude('open', {
        url: `${site.origin}/late?ms=0&script=${encodeURIComponent(`${other.origin}/hang`)}`,
      }),
    );
    expect(script.value.text).toContain('- paragraph: Total 3 rows');
    expect(script.value.text).not.toContain('Still on');
    expect(script.ms).toBeLessThan(2500);
    const asked = await timed(() =>
      browser.claude('open', {
        url: `${site.origin}/late?ms=0&fetch=${encodeURIComponent(`${other.origin}/hang`)}`,
      }),
    );
    expect(asked.value.text).toContain('- paragraph: Total 3 rows');
    expect(asked.value.text).not.toContain('Still on');
    expect(asked.ms).toBeGreaterThanOrEqual(1800);
    expect(asked.ms).toBeLessThan(4500);
  } finally {
    await other.close();
  }
});

test('typed into a field that searches as it is typed into, the step waits for the search asked a moment later', async () => {
  await browser.claude('open', { url: `${site.origin}/suggest` });
  const typed = await timed(() =>
    browser.run(`await click('#city'); await type('Han'); return await text('#options');`),
  );
  expect(typed.value.text).toContain('Han alpha');
  const filled = await browser.run(`await fill('#city', 'Wu'); return await text('#options');`);
  expect(filled.text).toContain('Wu alpha');
  // A plain field is not held up by it.
  const plain = await timed(() =>
    browser.run(`await click('#note'); await type('words'); return await text('#note');`),
  );
  expect(plain.value.text).toBe('words');
  expect(plain.ms).toBeLessThan(1500);
});

test('open waits for a page that never settles 10 s at most, and says what is still on its way', async () => {
  test.setTimeout(60_000);
  const busy = await timed(() =>
    browser.claude('open', { url: `${site.origin}/late?ms=0&busy=1` }),
  );
  expect(busy.value.text).toContain('- paragraph: Total 3 rows');
  expect(busy.value.text).toMatch(
    /Still on its way, so the page may not be complete: #\d+ GET \/hang/,
  );
  expect(busy.ms).toBeGreaterThanOrEqual(7500);
  expect(busy.ms).toBeLessThan(14_000);
});
