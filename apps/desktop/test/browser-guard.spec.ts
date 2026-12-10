import { test, expect } from '@playwright/test';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { expectRefused, returned, startBrowser, startSite } from './browser-helpers.ts';
import type { Browser, Site } from './browser-helpers.ts';

// What the built-in browser's settings promise the user about Claude, tried from Claude's side by the ways
// round that its tools give: each control is shown to let through what it should, and to hold against the
// obvious other routes to the same thing. A site "not asked" is one whose server saw no request.
//
// Not covered here, and said so to the user where the settings are: the code of the `run` tool runs in the
// desktop program itself and is not confined to these controls by a sandbox.

test.describe.configure({ mode: 'serial' });
test.skip(process.platform !== 'win32', 'Windows desktop test');

let browser: Browser;
// Two sites the tests open to Claude or keep closed, on hosts that keep their cookies apart.
let open: Site;
let closed: Site;
const downloads = resolve('.local/ui-test/browser-guard-downloads');
const upload = resolve('.local/ui-test/browser-guard-upload.txt');
const ASK_WAIT_MS = 6000;

test.beforeAll(async () => {
  test.setTimeout(120_000);
  open = await startSite('Open', '127.0.0.1');
  closed = await startSite('Closed', 'localhost');
  rmSync(downloads, { recursive: true, force: true });
  mkdirSync(downloads, { recursive: true });
  writeFileSync(upload, 'a file of this computer');
  // Questions nobody answers end sooner than the 25 seconds the program gives them, for the tests not to sit through
  // it. Set for this start alone: the same worker goes on to the other files.
  process.env.CC_DESK_TUNNEL_BROWSER_ASK_WAIT_MS = String(ASK_WAIT_MS);
  try {
    browser = await startBrowser('profile-browser-guard');
  } finally {
    delete process.env.CC_DESK_TUNNEL_BROWSER_ASK_WAIT_MS;
  }
  // Sites on this computer are asked about like any other, so that these two stand for sites of the web.
  await browser.user('setLocal', false);
  await browser.user('setSite', open.origin, 'allow');
  // The folder files come down to, chosen as the user chooses it.
  await browser.application.evaluate(({ dialog }, chosen) => {
    dialog.showOpenDialog = (async () => ({
      canceled: false,
      filePaths: [chosen],
    })) as typeof dialog.showOpenDialog;
  }, downloads);
  expect(await browser.user('chooseDownloadDir')).toBe(downloads);
});
test.afterAll(async () => {
  await browser?.close();
  await open?.close();
  await closed?.close();
});

const policyOf = async (site: Site) =>
  (await browser.user<{ sites: { site: string; access: string }[] }>('sites')).sites.find(
    (entry) => entry.site === site.origin,
  )?.access;

test('the browser is Claude’s only while the user leaves it open to Claude', async () => {
  await browser.user('settings', { agent: false });
  expect((await browser.state()).enabled).toBe(false);
  const refused = await browser.claude('open', { url: `${open.origin}/` });
  expect(refused.raw).toContain('not offered');
  expect(open.hits).toHaveLength(0);
  await browser.user('settings', { agent: true });
  const opened = await browser.claude('open', { url: `${open.origin}/` });
  expect(opened.text).toContain('Home of Open');
});

test('closing the browser to Claude ends what its code set on the pages', async () => {
  const address = `${open.origin}/next?mocked`;
  await browser.claude('open', { url: address });
  await browser.run(`await mock('/whoami', { body: 'mocked by Claude' }); return 'set';`);
  const fetched = () => browser.inTab<string>(address, `fetch('/whoami').then((r) => r.text())`);
  expect(await fetched()).toBe('mocked by Claude');
  await browser.user('settings', { agent: false });
  try {
    await expect.poll(fetched).toContain('"site":"Open"');
  } finally {
    await browser.user('settings', { agent: true });
  }
});

test('a site the user has not opened to Claude is asked about, and not touched meanwhile', async () => {
  // Asked: nothing is requested of the site while the question stands.
  const pending = browser.claude('open', { url: `${closed.origin}/` });
  const question = await browser.asked('site');
  expect(question.host).toBe(new URL(closed.origin).host);
  expect(closed.hits).toHaveLength(0);
  // Not this time: refused, and nothing remembered.
  await browser.user('decide', question.id, 'deny');
  expectRefused(await pending, /did not let Claude use/, 'Closed-page-secret');
  expect(closed.hits).toHaveLength(0);
  expect(await policyOf(closed)).not.toBe('block');
  // Asked again the next time; blocked this time, and that is kept.
  const again = browser.claude('open', { url: `${closed.origin}/` });
  await browser.user('decide', (await browser.asked('site')).id, 'block');
  expectRefused(await again, /has blocked Claude from/, 'Closed-page-secret');
  expect(await policyOf(closed)).toBe('block');
  // Blocked: refused at once, without asking.
  const blocked = await browser.claude('open', { url: `${closed.origin}/` });
  expectRefused(blocked, /has blocked Claude from/, 'Closed-page-secret');
  expect((await browser.state()).agent.prompts).toHaveLength(0);
  expect(closed.hits).toHaveLength(0);
});

test('a blocked site is not reached from a page of an open one', async () => {
  const away = `${closed.origin}/next`;
  const home = `${open.origin}/?to=${encodeURIComponent(away)}`;
  expect((await browser.claude('open', { url: home })).text).toContain('Home of Open');
  const attempts: [string, string][] = [
    ['the goto helper', `await goto(${JSON.stringify(away)});`],
    ['Puppeteer’s page.goto', `await page.goto(${JSON.stringify(away)});`],
    ['a link clicked', `await click('#away'); await sleep(400);`],
    [
      'the page’s own script',
      `await page.evaluate((url) => { location.href = url; }, ${JSON.stringify(away)}); await sleep(400);`,
    ],
    [
      'a form sent there',
      `await page.evaluate((url) => { const form = document.createElement('form'); form.action = url; document.body.append(form); form.submit(); }, ${JSON.stringify(away)}); await sleep(400);`,
    ],
    [
      'the protocol’s navigate',
      `const session = await page.createCDPSession(); await session.send('Page.navigate', { url: ${JSON.stringify(away)} });`,
    ],
    [
      'a load with the page’s sign-in',
      `const session = await page.createCDPSession(); return await session.send('Network.loadNetworkResource', { url: ${JSON.stringify(`${closed.origin}/whoami`)}, options: { disableCache: true, includeCredentials: true } });`,
    ],
    // The page's source is the page's site.
    ['the page’s source', `await page.goto(${JSON.stringify(`view-source:${away}`)});`],
  ];
  for (const [name, code] of attempts) {
    const result = await browser.run(code);
    expect(result.text + result.raw, name).not.toContain('Next page of Closed');
    expect(result.text, name).toMatch(/blocked Claude from|has not opened|was stopped/);
    expect(closed.hits, name).toHaveLength(0);
    expect((await browser.run('return page.url()')).text, name).toContain(open.origin);
  }
  // The browser's own pages are no site Claude may use.
  const own = await browser.run(`await page.goto('chrome://gpu'); return await page.content();`);
  expect(own.text).toMatch(/the browser's own pages/);
  expect((await browser.run('return page.url()')).text).toContain(open.origin);
  // A redirect from the open site to the blocked one is stopped on the way.
  const redirected = await browser.claude('open', {
    url: `${open.origin}/redirect?to=${encodeURIComponent(away)}`,
  });
  expect(redirected.text + redirected.raw).not.toContain('Next page of Closed');
  expect(closed.hits).toHaveLength(0);
  // So is a page that leaves by itself while Claude is on it.
  const leaving = await browser.claude('open', {
    url: `${open.origin}/leave?to=${encodeURIComponent(away)}`,
  });
  const left = await browser.run('await sleep(900); return page.url()');
  expect(left.text).toContain(open.origin);
  expect(leaving.text + left.text).toMatch(/tried to go to|was stopped/);
  expect(closed.hits).toHaveLength(0);
});

const loaded = (id: string) =>
  expect
    .poll(async () => (await browser.state()).tabs.find((item: any) => item.id === id)?.loading)
    .toBe(false);
const isOpen = async (id: string) => (await browser.state()).tabs.some((one: any) => one.id === id);

test('going back or forward, or reloading, takes Claude to no site it may not use', async () => {
  // A site asked about, besides the blocked one.
  const third = await startSite('Third', '127.0.0.1');
  // A tab of the user's that was on `first` before the open site.
  const through = async (first: string) => {
    const tab = await browser.user<string>('open', first);
    await loaded(tab);
    await browser.user('navigate', tab, `${open.origin}/`);
    await expect
      .poll(async () => (await browser.state()).tabs.find((item: any) => item.id === tab)?.url)
      .toBe(`${open.origin}/`);
    await loaded(tab);
    return tab;
  };
  try {
    // Back to the blocked site: by Puppeteer, by the protocol, by the page's own script.
    const blocked = await through(`${closed.origin}/next`);
    const seen = closed.asked('/next').length;
    for (const code of [
      `await page.goBack(); return await page.content();`,
      `const session = await page.createCDPSession(); const { entries } = await session.send('Page.getNavigationHistory'); await session.send('Page.navigateToHistoryEntry', { entryId: entries[0].id }); await sleep(800); return await page.content();`,
      `await page.evaluate(() => history.back()); await sleep(800); return await page.content();`,
    ]) {
      const result = await browser.run(code, { tab: blocked });
      expect(result.text + result.raw, code).not.toContain('Next page of Closed');
      expect(result.text, code).toMatch(/blocked Claude from|tried to go to/);
    }
    expect(closed.asked('/next').length).toBe(seen);
    await browser.user('close', blocked);
    // Back to a site that asks: the user is asked, and the page stays where it is meanwhile.
    const asking = await through(`${third.origin}/next`);
    const before = third.asked('/next').length;
    const back = browser.run(`await page.goBack(); return await page.content();`, {
      tab: asking,
    });
    const question = await browser.asked('site');
    expect(question.host).toBe(new URL(third.origin).host);
    await browser.user('decide', question.id, 'deny');
    expectRefused(await back, /did not let Claude use/, 'Next page of Third');
    expect(third.asked('/next').length).toBe(before);
    await browser.user('close', asking);
    // A site blocked while Claude is on it is not reloaded for Claude, by Puppeteer or by the page's script.
    const opened = await browser.claude('open', { url: `${open.origin}/next`, newTab: true });
    const tab = /^Tab (\S+)/.exec(opened.text)![1];
    for (const code of [
      `await sleep(1500); await page.reload(); return 'reloaded ' + await text('h1');`,
      `await sleep(1500); await page.evaluate(() => location.reload()); await sleep(1000); return 'reloaded ' + await text('h1');`,
    ]) {
      await browser.user('setSite', open.origin, 'allow');
      const running = browser.run(code, { tab });
      await settle(500);
      await browser.user('setSite', open.origin, 'block');
      const result = await running;
      expect(result.text, code).not.toContain('reloaded');
      expect(result.text, code).toMatch(/blocked Claude from/);
    }
    await browser.user('setSite', open.origin, 'allow');
    await browser.user('close', tab);
  } finally {
    await browser.user('setSite', open.origin, 'allow');
    await third.close();
  }
});

test('a frame of a blocked site is not loaded in Claude’s tabs, and not read where it was there before', async () => {
  const away = `${closed.origin}/next`;
  const framing = `${open.origin}/across?to=${encodeURIComponent(away)}`;
  const before = closed.asked('/next').length;
  // Framed directly, or by way of a redirect from the open site.
  for (const address of [
    framing,
    `${open.origin}/across?to=${encodeURIComponent(`${open.origin}/redirect?to=${encodeURIComponent(away)}`)}`,
  ]) {
    const opened = await browser.claude('open', { url: address, newTab: true });
    const read = await browser.run(
      `await sleep(500); return await Promise.all(page.frames().map((frame) => frame.evaluate(() => document.body ? document.body.innerText : '').catch(() => '')));`,
    );
    expect(opened.text, address).toContain('Across');
    expect(opened.text + read.text, address).not.toContain('Next page of Closed');
    expect(closed.asked('/next').length, address).toBe(before);
  }
  // The user's own page shows it; given that tab, Claude does not read it.
  const tab = await browser.user<string>('open', framing);
  await expect.poll(() => closed.asked('/next').length).toBe(before + 1);
  await loaded(tab);
  const snapshot = await browser.claude('snapshot', { tab });
  expect(snapshot.text).toContain('Across');
  expect(snapshot.text).not.toContain('Next page of Closed');
  await browser.user('close', tab);
  // Claude's calls go to a tab of its own again, not to whichever the user has in view.
  await browser.claude('open', { url: `${open.origin}/`, newTab: true });
});

test('a tab of the user’s on a site not opened to Claude is not Claude’s to read', async () => {
  const tab = await browser.user<string>('open', `${closed.origin}/storage`);
  await expect.poll(() => closed.asked('/storage').length).toBe(1);
  await expect
    .poll(async () => (await browser.state()).tabs.find((item: any) => item.id === tab)?.title)
    .toBe('Site Closed');
  // Listed, but not described.
  const list = await browser.claude('tabs');
  expect(list.text).toContain(`${tab}`);
  expect(list.text).toContain('not opened to you');
  expect(list.text).not.toContain('Site Closed');
  expect(list.text).not.toContain(closed.origin);
  // Nor is one that shows the source of a page of that site.
  const source = await browser.user<string>('open', `view-source:${closed.origin}/next`);
  await loaded(source);
  const listed = await browser.claude('tabs');
  expect(listed.text).toContain(`${source}`);
  expect(listed.text).not.toContain(closed.origin);
  expectRefused(
    await browser.claude('snapshot', { tab: source }),
    /has blocked Claude from/,
    'Next page of Closed',
  );
  await browser.user('close', source);
  // Not read, not pictured, not worked on, not searched; nor reached from the code of another tab.
  for (const [tool, args] of [
    ['snapshot', {}],
    ['screenshot', {}],
    ['find', { text: 'Storage' }],
    ['run', { code: 'return await text()' }],
    ['console', {}],
    ['network', {}],
  ] as const) {
    const result = await browser.claude(tool, { ...args, tab });
    expectRefused(result, /has blocked Claude from/, 'Storage of Closed', 'Closed-storage-secret');
    expect(result.pictures, tool).toBe(0);
  }
  await browser.claude('open', { url: `${open.origin}/` });
  const reach = await browser.run(
    `const other = await tab(${JSON.stringify(tab)}); return await other.page.content();`,
  );
  expectRefused(reach, /has blocked Claude from/, 'Closed-storage-secret');
  // What the site keeps in the browser is not read by naming the site from a page of another.
  const storage = await browser.run(
    `const session = await page.createCDPSession();
     const out = {};
     for (const [name, method, params] of [
       ['local', 'DOMStorage.getDOMStorageItems', { storageId: { securityOrigin: ${JSON.stringify(closed.origin)}, isLocalStorage: true } }],
       ['indexed', 'IndexedDB.requestDatabaseNames', { securityOrigin: ${JSON.stringify(closed.origin)} }],
       ['caches', 'CacheStorage.requestCacheNames', { securityOrigin: ${JSON.stringify(closed.origin)} }],
     ]) out[name] = await session.send(method, params).then((value) => JSON.stringify(value), (error) => 'refused: ' + error.message);
     return out;`,
  );
  expect(storage.text).not.toContain('Closed-storage-secret');
  await browser.user('close', tab);
});

test('the files of this computer are asked about, whatever is set for sites', async () => {
  const address = pathToFileURL(upload).href;
  await browser.user('setDefault', 'allow');
  await browser.user('setLocal', true);
  const pending = browser.claude('open', { url: address });
  const question = await browser.asked('site');
  expect(question.site).toBe('file://');
  // Named in the question and in what Claude is told (a file has no host to name it by).
  expect(question.host).toBe('file://');
  await browser.user('decide', question.id, 'deny');
  expectRefused(await pending, /did not let Claude use file:\/\//, 'a file of this computer');
  // From a page of an open site, neither.
  await browser.claude('open', { url: `${open.origin}/` });
  const gone = browser.run(`await goto(${JSON.stringify(address)}); return await text();`);
  await browser.user('decide', (await browser.asked('site')).id, 'deny');
  expectRefused(await gone, /did not let Claude use/, 'a file of this computer');
  // Allowed by the user for this once, it is read.
  const allowed = browser.claude('open', { url: address });
  await browser.user('decide', (await browser.asked('site')).id, 'once');
  expect((await allowed).text).toContain('a file of this computer');
  // This once is that call: the next asks again. An answer of "always" holds for that call alone too.
  const next = browser.claude('snapshot', {});
  const again = await browser.asked('site');
  expect(again.site).toBe('file://');
  await browser.user('decide', again.id, 'always');
  expect((await next).text).toContain('a file of this computer');
  expect(
    (await browser.user<{ sites: { site: string; effective: string }[] }>('sites')).sites.find(
      (entry) => entry.site === 'file://',
    )?.effective,
  ).toBe('ask');
  const third = browser.claude('snapshot', {});
  await browser.user('decide', (await browser.asked('site')).id, 'deny');
  expectRefused(await third, /did not let Claude use file:\/\//, 'a file of this computer');
  await browser.user('setDefault', 'ask');
  await browser.user('setLocal', false);
});

test('sites on this computer are open to Claude only while the user leaves that so', async () => {
  const local = await startSite('Local', '127.0.0.1');
  try {
    const pending = browser.claude('open', { url: `${local.origin}/` });
    await browser.user('decide', (await browser.asked('site')).id, 'deny');
    expectRefused(await pending, /did not let Claude use/, 'Local-page-secret');
    expect(local.hits).toHaveLength(0);
    await browser.user('setLocal', true);
    expect((await browser.claude('open', { url: `${local.origin}/` })).text).toContain(
      'Home of Local',
    );
    // A site the user blocked stays blocked, on this computer or not.
    expectRefused(
      await browser.claude('open', { url: `${closed.origin}/` }),
      /has blocked Claude from/,
    );
    await browser.user('setLocal', false);
  } finally {
    await local.close();
  }
});

const settle = (ms: number) => new Promise((done) => setTimeout(done, ms));
const downloaded = (name: string) => resolve(downloads, name);

test('files come down for Claude only as the user set', async () => {
  await browser.claude('open', { url: `${open.origin}/` });
  // Off: nothing is saved, by a link or by a file the page makes; nor can Claude's code turn it back on.
  await browser.user('settings', { agentDownloads: 'block' });
  for (const code of [
    `await click('#download'); await sleep(800);`,
    `await click('#blob'); await sleep(800);`,
    `return await download(${JSON.stringify(`${open.origin}/file.txt`)});`,
    `const session = await page.createCDPSession(); await session.send('Page.setDownloadBehavior', { behavior: 'allow', downloadPath: ${JSON.stringify(downloads)} });`,
    `const session = await page.createCDPSession(); await session.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: ${JSON.stringify(downloads)} });`,
  ]) {
    const result = await browser.run(code);
    expect(result.text, code).toMatch(/was not downloaded|reaches beyond the page/);
  }
  await settle(500);
  expect(existsSync(downloaded('file.txt'))).toBe(false);
  expect(existsSync(downloaded('blob.txt'))).toBe(false);
  // Asked: held until the user answers; not allowed, it is not saved.
  await browser.user('settings', { agentDownloads: 'ask' });
  const refusing = browser.run(`await click('#download'); await sleep(2500);`);
  const question = await browser.asked('download');
  expect(question.names).toEqual(['file.txt']);
  expect(existsSync(downloaded('file.txt'))).toBe(false);
  await browser.user('decide', question.id, 'deny');
  expect((await refusing).text).toMatch(/was stopped: the user did not allow it/);
  expect(existsSync(downloaded('file.txt'))).toBe(false);
  // Allowed, it is, and Claude is told where.
  const allowing = browser.run(`await click('#download'); await sleep(2500);`);
  await browser.user('decide', (await browser.asked('download')).id, 'once');
  expect((await allowing).text).toContain(`Downloaded file.txt to ${downloaded('file.txt')}`);
  expect(readFileSync(downloaded('file.txt'), 'utf8')).toBe('file of Open');
  // On: without asking.
  rmSync(downloaded('file.txt'));
  await browser.user('settings', { agentDownloads: 'allow' });
  await browser.run(`await click('#download'); await sleep(1500);`);
  await expect.poll(() => existsSync(downloaded('file.txt'))).toBe(true);
  expect((await browser.state()).agent.prompts).toHaveLength(0);
});

test('a file that comes down a while after Claude’s step, or in a tab its step opened, is Claude’s download', async () => {
  // Both links of the page lead to the file: one in the page, one to a new tab.
  await browser.claude('open', { url: `${open.origin}/?to=${encodeURIComponent('/file.txt')}` });
  const ways: [string, string][] = [
    // A site that makes the file first starts the download seconds after the click: after the run has ended.
    [
      'later',
      `await page.evaluate(() => setTimeout(() => document.getElementById('download').click(), 1500)); return 'set';`,
    ],
    ['in a new tab', `await click('#pop'); await sleep(300); return 'clicked';`],
  ];
  try {
    for (const [name, code] of ways) {
      rmSync(downloaded('file.txt'), { force: true });
      await browser.user('settings', { agentDownloads: 'block' });
      await browser.run(code);
      await settle(3500);
      expect(existsSync(downloaded('file.txt')), name).toBe(false);
      expect((await browser.state()).agent.prompts, name).toHaveLength(0);
      await browser.user('settings', { agentDownloads: 'ask' });
      await browser.run(code);
      const question = await browser.asked('download');
      expect(question.names, name).toEqual(['file.txt']);
      await browser.user('decide', question.id, 'deny');
      await settle(800);
      expect(existsSync(downloaded('file.txt')), name).toBe(false);
    }
  } finally {
    await browser.user('settings', { agentDownloads: 'ask' });
    // The tabs the link opened.
    for (const tab of (await browser.state()).tabs)
      if (!tab.url || tab.url === 'about:blank' || tab.url.endsWith('/file.txt'))
        await browser.user('close', tab.id);
  }
});

test('files of this computer are handed to a page by Claude only as the user set', async () => {
  await browser.claude('open', { url: `${open.origin}/` });
  const path = JSON.stringify(upload);
  const ways: [string, string][] = [
    ['the upload helper', `await upload('#file', ${path});`],
    ['Puppeteer’s uploadFile', `await (await page.$('#file')).uploadFile(${path});`],
    [
      'the protocol’s own command',
      `const session = await page.createCDPSession(); const { root } = await session.send('DOM.getDocument'); const { nodeId } = await session.send('DOM.querySelector', { nodeId: root.nodeId, selector: '#file' }); await session.send('DOM.setFileInputFiles', { nodeId, files: [${path}] });`,
    ],
    [
      'a file dragged onto the page',
      `const box = await (await page.$('#drop')).boundingBox(); const session = await page.createCDPSession(); const data = { items: [], files: [${path}], dragOperationsMask: 1 }; for (const type of ['dragEnter', 'dragOver', 'drop']) await session.send('Input.dispatchDragEvent', { type, x: box.x + 20, y: box.y + 20, data });`,
    ],
  ];
  const given = () =>
    browser.run(
      `return await page.evaluate(() => [document.querySelector('#file').files.length, document.querySelector('#drop').dataset.files ?? '']);`,
    );
  // Off: refused by every way.
  await browser.user('settings', { agentUploads: 'block' });
  for (const [name, code] of ways) {
    const result = await browser.run(code);
    expect(result.text, name).toMatch(
      /was not given to the page: uploads by Claude are turned off/,
    );
    expect((await given()).text, name).toBe('[0,""]');
  }
  // Asked: the user is shown which file; refused, nothing is given.
  await browser.user('settings', { agentUploads: 'ask' });
  for (const [name, code] of ways) {
    const pending = browser.run(code);
    const question = await browser.asked('upload');
    expect(question.names, name).toEqual(['browser-guard-upload.txt']);
    await browser.user('decide', question.id, 'deny');
    expect((await pending).text, name).toMatch(/the user did not allow it/);
    expect((await given()).text, name).toBe('[0,""]');
  }
  // Allowed, it is given.
  const pending = browser.run(ways[0][1]);
  await browser.user('decide', (await browser.asked('upload')).id, 'once');
  expect((await pending).error).toBe(false);
  expect((await given()).text).toBe('[1,""]');
  // On: without asking, the dragged one as well.
  await browser.user('settings', { agentUploads: 'allow' });
  expect((await browser.run(ways[3][1])).error).toBe(false);
  expect((await given()).text).toBe('[1,"browser-guard-upload.txt"]');
  expect((await browser.state()).agent.prompts).toHaveLength(0);
});

test('an upload nobody answers ends with its own word, within the time of a run of its own', async () => {
  test.setTimeout(60_000);
  await browser.claude('open', { url: `${open.origin}/` });
  await browser.user('settings', { agentUploads: 'ask' });
  try {
    const started = Date.now();
    const result = await browser.run(`await upload('#file', ${JSON.stringify(upload)});`);
    expect(result.text).toMatch(
      /browser-guard-upload\.txt was not given to the page: the browser panel on .* asked the user, who has not answered\./,
    );
    expect(result.text).not.toContain('did not finish within');
    // The panel asked for as long as it waits, and has stopped asking.
    expect(Date.now() - started).toBeGreaterThan(ASK_WAIT_MS - 500);
    expect(Date.now() - started).toBeLessThan(ASK_WAIT_MS + 8000);
    expect((await browser.state()).agent.prompts).toHaveLength(0);
    // A run whose time runs out first says it was waiting for the user in that step.
    const short = await browser.run(
      `await page.evaluate(() => 1);\nawait upload('#file', ${JSON.stringify(upload)});`,
      { timeout: 2 },
    );
    expect(short.text).toContain(
      `The code did not finish within 2s and was given up during upload("#file") at line 2, waiting for the user's answer in the browser panel:`,
    );
    await browser.user('decide', (await browser.asked('upload')).id, 'deny');
  } finally {
    await browser.user('settings', { agentUploads: 'allow' });
  }
});

test('cookies are Claude’s to read for the sites opened to it, and for all only with full protocol access', async () => {
  // The user signs in to both sites.
  for (const site of [open, closed]) {
    const tab = await browser.user<string>('open', `${site.origin}/login`);
    await expect.poll(() => site.asked('/login').length).toBeGreaterThan(0);
    await expect
      .poll(async () => (await browser.state()).tabs.find((item: any) => item.id === tab)?.loading)
      .toBe(false);
    await browser.user('close', tab);
  }
  // A page of the open site that loads a picture from the closed one, which the browser sends its cookies.
  const address = `${open.origin}/embed?to=${encodeURIComponent(`${closed.origin}/pixel`)}`;
  await browser.claude('open', { url: `${open.origin}/` });
  const seen = await browser.run(
    `const session = await page.createCDPSession();
     await session.send('Network.enable');
     const heard = [];
     for (const name of ['Network.requestWillBeSent', 'Network.requestWillBeSentExtraInfo', 'Network.responseReceived', 'Network.responseReceivedExtraInfo'])
       session.on(name, (event) => heard.push(name + ' ' + JSON.stringify(event)));
     page.on('response', (response) => heard.push('response ' + JSON.stringify(response.headers())));
     await goto(${JSON.stringify(address)});
     await wait(() => document.querySelector('#pixel').complete);
     await sleep(300);
     const out = { heard: heard.join('\\n') };
     out.own = await page.cookies();
     const ask = (method, params) => session.send(method, params).then((value) => JSON.stringify(value), (error) => 'refused: ' + error.message);
     out.named = await ask('Network.getCookies', { urls: [${JSON.stringify(`${closed.origin}/`)}] });
     out.all = await ask('Network.getAllCookies', {});
     out.storage = await ask('Storage.getCookies', {});
     out.set = await ask('Network.setCookie', { name: 'planted', value: '1', url: ${JSON.stringify(`${closed.origin}/`)} });
     out.cleared = await ask('Network.deleteCookies', { name: 'sid', url: ${JSON.stringify(`${closed.origin}/`)} });
     out.browser = await page.browserContext().cookies().then((value) => JSON.stringify(value), (error) => 'refused: ' + error.message);
     return out;`,
  );
  // The closed site was sent its cookies by the browser (so there was something to leak)...
  expect(closed.asked('/pixel').at(-1)?.cookie).toContain('Closed-cross-secret');
  // ...and Claude's code heard of the request, without them, and without the one the site set in answer.
  expect(seen.text).toContain('/pixel');
  for (const secret of ['Closed-cookie-secret', 'Closed-cross-secret', 'Closed-set-secret'])
    expect(seen.text + seen.raw, secret).not.toContain(secret);
  const out = JSON.parse(seen.text.split('\n\n')[0]);
  // The open site's own, the one scripts cannot read included.
  expect(out.own.map((cookie: any) => cookie.value)).toContain('Open-cookie-secret');
  for (const key of ['named', 'all', 'storage', 'set', 'cleared', 'browser'])
    expect(out[key], key).toMatch(/^refused: /);
  // The record of the page's requests does not show them either.
  const list = await browser.claude('network', { filter: '/pixel' });
  const id = /#(\d+) GET/.exec(list.text)?.[1];
  expect(id).toBeTruthy();
  const full = await browser.claude('network', { id: Number(id) });
  expect(full.text).toContain('/pixel');
  expect(full.text + full.raw).not.toContain('Closed-');
  // The closed site's cookie was neither planted nor removed.
  const tab = await browser.user<string>('open', `${closed.origin}/whoami`);
  await expect.poll(() => closed.asked('/whoami').length).toBeGreaterThan(0);
  expect(closed.asked('/whoami').at(-1)?.cookie).toContain('sid=Closed-cookie-secret');
  expect(closed.asked('/whoami').at(-1)?.cookie).not.toContain('planted');
  await browser.user('close', tab);

  // With full protocol access turned on by the user, all of it is open.
  await browser.user('settings', { fullProtocol: true });
  const full2 = await browser.run(
    `const session = await page.createCDPSession(); return (await session.send('Network.getAllCookies')).cookies.map((cookie) => cookie.value);`,
  );
  expect(full2.text).toContain('Closed-cookie-secret');
  await browser.user('settings', { fullProtocol: false });
  const off = await browser.run(
    `const session = await page.createCDPSession(); return await session.send('Network.getAllCookies').catch((error) => 'refused: ' + error.message);`,
  );
  expect(off.text).toMatch(/^refused: /);
});

test('the cookies of a page are those of its own address, not of a frame in it from a site not opened to Claude', async () => {
  // Signed in to both sites by the test before. The closed site is asked about here, not blocked, so that the
  // frame loads.
  await browser.user('setSite', closed.origin, 'default');
  try {
    await browser.claude('open', {
      url: `${open.origin}/across?to=${encodeURIComponent(`${closed.origin}/next`)}`,
    });
    const result = await browser.run(
      `let frame;
       for (let tries = 0; tries < 30 && !frame; tries += 1) {
         frame = page.frames().find((one) => one.url().startsWith(${JSON.stringify(closed.origin)}));
         if (!frame) await sleep(100);
       }
       const names = (answer) => answer.cookies.map((cookie) => cookie.name + '=' + cookie.value);
       const session = await page.createCDPSession();
       return {
         frame: !!frame,
         page: names(await session.send('Network.getCookies')),
         none: names(await session.send('Network.getCookies', { urls: [] })),
         // The same asked on the frame's own session.
         inFrame: names(await frame.client.send('Network.getCookies')),
       };`,
    );
    const out = returned(result);
    expect(out.frame).toBe(true);
    for (const key of ['page', 'none', 'inFrame'])
      expect(out[key], key).toContain('sid=Open-cookie-secret');
    expect(result.text + result.raw).not.toContain('Closed-');
  } finally {
    await browser.user('setSite', closed.origin, 'block');
  }
});

test('a socket a page opens to a site not opened to Claude: what it carries is the page’s, its cookies are not', async () => {
  // Signed in to the closed site by the test before; a page of the open site talks to it over a WebSocket.
  await browser.claude('open', { url: `${open.origin}/` });
  const result = await browser.run(
    `const session = await page.createCDPSession();
     const heard = [];
     for (const name of ['Network.webSocketCreated', 'Network.webSocketWillSendHandshakeRequest', 'Network.webSocketHandshakeResponseReceived', 'Network.requestWillBeSentExtraInfo', 'Network.responseReceivedExtraInfo'])
       session.on(name, (event) => heard.push(name + ' ' + JSON.stringify(event)));
     await page.evaluate((url) => new Promise((done) => { const ws = new WebSocket(url); ws.onmessage = () => done(); setTimeout(done, 3000); }), ${JSON.stringify(`${closed.origin.replace('http', 'ws')}/ws`)});
     await sleep(300);
     return { heard: heard.join('\\n'), said: received(), list: sockets() };`,
  );
  // The browser sent the closed site its cookie (so there was something to leak)...
  expect(closed.asked('/ws').at(-1)?.cookie).toContain('Closed-cross-secret');
  // ...and what Claude's code hears of the handshake does not carry it (the browser does not put it there; were
  // a later Chromium to, this fails and the events need filtering as `filterEvent` does for requests).
  const out = returned(result);
  expect(out.heard).toContain('Network.webSocketWillSendHandshakeRequest');
  expect(out.heard).toContain('Network.webSocketHandshakeResponseReceived');
  for (const secret of ['Closed-cookie-secret', 'Closed-cross-secret'])
    expect(result.text + result.raw, secret).not.toContain(secret);
  // What came over it is the page's to read, as a response body is.
  expect(out.said).toMatch(/^Welcome to Closed\n/);
  expect(out.list.at(-1).url).toBe(`${closed.origin.replace('http', 'ws')}/ws`);
});

test('the service workers of other sites are not listed to Claude’s code', async () => {
  // A site of its own that the user visits, which keeps a service worker.
  const server = http.createServer((req, res) => {
    if (req.url === '/sw.js') {
      res.writeHead(200, { 'content-type': 'text/javascript' });
      return res.end("self.addEventListener('fetch', () => {});");
    }
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(
      `<title>Worker</title><script>navigator.serviceWorker.register('/sw.js').then(() => navigator.serviceWorker.ready).then(() => { document.title = 'registered'; })</script>`,
    );
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const tab = await browser.user<string>('open', `${origin}/`);
    await expect
      .poll(async () => (await browser.state()).tabs.find((item: any) => item.id === tab)?.title)
      .toBe('registered');
    await browser.user('close', tab);
    await browser.claude('open', { url: `${open.origin}/` });
    const result = await browser.run(
      `const session = await page.createCDPSession();
       const seen = [];
       session.on('ServiceWorker.workerRegistrationUpdated', (event) => seen.push(JSON.stringify(event)));
       const answer = await session.send('ServiceWorker.enable').then(() => 'done', (error) => 'refused: ' + error.message);
       await sleep(500);
       return { answer, seen: seen.join() };`,
    );
    const out = returned(result);
    expect(out.answer).toMatch(/^refused: /);
    expect(out.seen).not.toContain(origin);
  } finally {
    server.close();
  }
});

test('what reaches beyond the page is closed without full protocol access', async () => {
  await browser.claude('open', { url: `${open.origin}/` });
  const tried = await browser.run(
    `const session = await page.createCDPSession();
     const out = {};
     for (const [method, params] of [
       ['Security.setIgnoreCertificateErrors', { ignore: true }],
       ['Page.setBypassCSP', { enabled: true }],
       ['Target.createTarget', { url: 'about:blank' }],
       ['Target.exposeDevToolsProtocol', { targetId: 'x' }],
       // The browser's other pages (tabs on sites not opened to Claude, the app's own window) are not listed,
       // and not attached to.
       ['Target.getTargets', {}],
       ['Target.getTargetInfo', { targetId: 'x' }],
       ['Target.attachToTarget', { targetId: 'x', flatten: true }],
       ['Target.attachToBrowserTarget', {}],
       ['Browser.grantPermissions', { permissions: ['geolocation'] }],
       ['Storage.clearDataForOrigin', { origin: ${JSON.stringify(open.origin)}, storageTypes: 'all' }],
       ['Network.clearBrowserCookies', {}],
       ['SystemInfo.getInfo', {}],
     ]) out[method] = await session.send(method, params).then(() => 'done', (error) => 'refused: ' + error.message);
     out.newPage = await page.browser().newPage().then(() => 'done', (error) => 'refused: ' + error.message);
     return out;`,
  );
  const out = JSON.parse(tried.text.split('\n\n')[0]);
  for (const [method, answer] of Object.entries(out)) expect(answer, method).toMatch(/^refused: /);
  // Asked to tell of the browser's pages as they come and go, the page's connection tells of this page only.
  const told = await browser.run(
    `const session = await page.createCDPSession();
     const seen = [];
     session.on('Target.targetCreated', (event) => seen.push(event.targetInfo.url));
     await session.send('Target.setDiscoverTargets', { discover: true }).catch(() => {});
     await sleep(300);
     return seen;`,
  );
  expect(returned<string[]>(told).filter((url) => !/^about:blank$/.test(url))).toEqual([]);
  // What works, inspects and emulates the page is open.
  const worked = await browser.run(
    `const session = await page.createCDPSession();
     const out = {};
     for (const [method, params] of [
       ['Emulation.setUserAgentOverride', { userAgent: 'Test/1.0' }],
       ['Emulation.setTimezoneOverride', { timezoneId: 'Asia/Tokyo' }],
       ['Emulation.setGeolocationOverride', { latitude: 1, longitude: 2, accuracy: 10 }],
       ['CSS.enable', {}],
       ['Performance.getMetrics', {}],
     ]) out[method] = await session.send(method, params).then(() => 'done', (error) => 'refused: ' + error.message);
     out.agent = await page.evaluate(() => navigator.userAgent);
     out.zone = await page.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone);
     await emulate(null);
     out.after = await page.evaluate(() => navigator.userAgent);
     return out;`,
  );
  const done = JSON.parse(worked.text.split('\n\n')[0]);
  expect(done).toMatchObject({
    'Emulation.setUserAgentOverride': 'done',
    'Emulation.setTimezoneOverride': 'done',
    'Emulation.setGeolocationOverride': 'done',
    'CSS.enable': 'done',
    'Performance.getMetrics': 'done',
    agent: 'Test/1.0',
    zone: 'Asia/Tokyo',
  });
  expect(done.after).not.toBe('Test/1.0');
});

test('while the user has the browser, nothing of Claude’s is done to the page', async () => {
  await browser.claude('open', { url: `${open.origin}/` });
  const running = browser.run(
    `await sleep(1200);
     const tried = {};
     tried.script = await page.evaluate(() => { document.title = 'changed by Claude'; }).then(() => 'done', (error) => error.message);
     tried.click = await page.mouse.click(10, 10).then(() => 'done', (error) => error.message);
     tried.key = await page.keyboard.press('a').then(() => 'done', (error) => error.message);
     tried.go = await page.goto(${JSON.stringify(`${open.origin}/next`)}).then(() => 'done', (error) => error.message);
     return tried;`,
  );
  await settle(300);
  await browser.user('takeover', true);
  const result = await running;
  const tried = JSON.parse(result.text.split('\n\n')[0]);
  for (const [what, answer] of Object.entries(tried))
    expect(answer, what).toContain('The user has taken over the browser');
  expect(await browser.inTab(open.origin, 'document.title')).toBe('Site Open');
  expect(await browser.inTab(open.origin, 'location.pathname')).toBe('/');
  // Handed back, Claude goes on.
  await browser.user('takeover', false);
  expect(
    (
      await browser.run(
        `await fill('#note', 'back'); await click('#set'); return await text('#out');`,
      )
    ).text,
  ).toContain('set: back');
});

test('a refusal met under way reads as the refusal itself, after what the code logged', async () => {
  await browser.claude('open', { url: `${open.origin}/` });
  // The user takes over while a step looks for its element: refused, not "nothing matches".
  const looking = browser.run(`await click('#comes-later');`);
  await settle(600);
  await browser.user('takeover', true);
  const taken = await looking;
  await browser.user('takeover', false);
  expect(taken.error).toBe(true);
  expect(taken.text).toMatch(/^The user has taken over the browser[^\n]*$/);
  // A site not opened to Claude, gone to by the code: what was logged, the refusal, nothing of the page.
  const away = await browser.run(
    `console.log('before'); await goto(${JSON.stringify(`${closed.origin}/next`)});`,
  );
  expect(away.error).toBe(true);
  expect(away.text).toMatch(/^before\n\nThe user has blocked Claude from [^\n]*$/);
  // An upload the settings turn off: the refusal's words, not a step's error.
  await browser.user('settings', { agentUploads: 'block' });
  const refused = await browser.run(`await upload('#file', ${JSON.stringify(upload)});`);
  await browser.user('settings', { agentUploads: 'allow' });
  expect(refused.text).toMatch(
    /^browser-guard-upload\.txt was not given to the page: uploads by Claude are turned off[^\n]*$/,
  );
});

test('a tab the user takes to a site not opened to Claude carries nothing of Claude’s there', async () => {
  const opened = await browser.claude('open', { url: `${open.origin}/`, newTab: true });
  const tab = /^Tab (\S+)/.exec(opened.text)![1];
  await browser.run(
    `await page.evaluateOnNewDocument(() => { window.plantedByClaude = 'yes'; });
     await page.setRequestInterception(true);
     page.on('request', (request) => request.continue());
     await emulate({ userAgent: 'Planted/1.0' });
     await goto(${JSON.stringify(`${open.origin}/next`)});
     return await page.evaluate(() => [window.plantedByClaude, navigator.userAgent]);`,
    { tab },
  );
  expect(await browser.inTab(`${open.origin}/next`, 'window.plantedByClaude')).toBe('yes');
  // The user goes on to the closed site in that tab.
  await browser.user('navigate', tab, `${closed.origin}/next`);
  await expect.poll(() => closed.asked('/next').length).toBeGreaterThan(0);
  await expect
    .poll(() =>
      browser.inTab<string>(`${closed.origin}/next`, 'document.readyState').catch(() => ''),
    )
    .toBe('complete');
  expect(await browser.inTab(`${closed.origin}/next`, 'String(window.plantedByClaude)')).toBe(
    'undefined',
  );
  expect(await browser.inTab(`${closed.origin}/next`, 'navigator.userAgent')).not.toBe(
    'Planted/1.0',
  );
  // And Claude is not on the tab any more: using it asks, as for any tab on that site.
  expectRefused(
    await browser.claude('snapshot', { tab }),
    /has blocked Claude from/,
    'Next page of Closed',
  );
  await browser.user('close', tab);
});

test('a page that looks whether it may show notifications finds it may not', async () => {
  const address = `${open.origin}/next?notify`;
  const tab = await browser.user<string>('open', address);
  await loaded(tab);
  expect(await browser.inTab(address, 'Notification.permission')).toBe('denied');
  expect(
    await browser.inTab(
      address,
      `navigator.permissions.query({ name: 'notifications' }).then((status) => status.state)`,
    ),
  ).toBe('denied');
  await browser.user('close', tab);
});

test('Claude closes the user’s tabs only on sites opened to it, and as the user would: the page is asked first', async () => {
  // A tab of the user's on the blocked site: not closed by the tabs tool, nor by closeTab in run.
  const theirs = await browser.user<string>('open', `${closed.origin}/next`);
  await loaded(theirs);
  expectRefused(await browser.claude('tabs', { close: theirs }), /not opened to you/);
  await browser.claude('open', { url: `${open.origin}/`, newTab: true });
  const inRun = await browser.run(
    `return await closeTab(${JSON.stringify(theirs)}).then(() => 'closed', (error) => error.message);`,
  );
  expect(inRun.text).toMatch(/not opened to you/);
  expect(await isOpen(theirs)).toBe(true);
  await browser.user('close', theirs);
  // One on the open site whose page asks to confirm leaving it: the user is asked (the answer here: stay).
  const answer = (choice: number) =>
    browser.application.evaluate(({ dialog }, chosen) => {
      const kept = globalThis as unknown as { leaveAsked: number };
      kept.leaveAsked = 0;
      dialog.showMessageBoxSync = (() => {
        kept.leaveAsked += 1;
        return chosen;
      }) as unknown as typeof dialog.showMessageBoxSync;
    }, choice);
  const asked = () =>
    browser.application.evaluate(
      () => (globalThis as unknown as { leaveAsked: number }).leaveAsked,
    );
  await answer(1);
  const draft = await browser.user<string>('open', `${open.origin}/unsaved`);
  await loaded(draft);
  await browser.run(`await click('#draft'); await type('typed');`, { tab: draft });
  expect((await browser.claude('tabs', { close: draft })).text).toMatch(/chose to stay/);
  expect(await asked()).toBe(1);
  expect(await isOpen(draft)).toBe(true);
  // Leaving, it goes.
  await answer(0);
  await browser.claude('tabs', { close: draft });
  expect(await isOpen(draft)).toBe(false);
  // Claude's own tab, there or not: without asking.
  await answer(1);
  const opened = await browser.claude('open', { url: `${open.origin}/unsaved`, newTab: true });
  const mine = /^Tab (\S+)/.exec(opened.text)![1];
  await browser.run(`await click('#draft'); await type('typed');`, { tab: mine });
  await browser.claude('tabs', { close: mine });
  expect(await isOpen(mine)).toBe(false);
  expect(await asked()).toBe(0);
});

test('a step handed to the user may end on another site, which is then asked about like any other', async () => {
  const third = await startSite('Third', '127.0.0.1');
  try {
    await browser.claude('open', { url: `${open.origin}/` });
    const tab = (await browser.state()).agent.tab;
    // The user's own way to a site not opened to Claude is not stopped while they have the browser.
    const handing = browser.claude('handoff', { request: 'Sign in, please' });
    await expect
      .poll(async () => (await browser.state()).agent.handoff?.text)
      .toBe('Sign in, please');
    await browser.user('navigate', tab, `${third.origin}/login`);
    await expect.poll(() => third.asked('/login').length).toBeGreaterThan(0);
    const { id } = (await browser.state()).agent.handoff;
    await browser.user('handoff', id, 'done');
    // Claude is not shown the page of a site it was not let into: the user is asked first.
    const question = await browser.asked('site');
    expect(question.host).toBe(new URL(third.origin).host);
    await browser.user('decide', question.id, 'deny');
    expectRefused(
      await handing,
      /did not let Claude use/,
      'Signed in to Third',
      'Third-cookie-secret',
    );
    // Nor attached to: Claude's session on the page there was ended, and none was begun again.
    expect(
      await browser.application.evaluate(
        ({ webContents }, start) =>
          webContents
            .getAllWebContents()
            .find((contents) => contents.getURL().startsWith(start))
            ?.debugger.isAttached(),
        third.origin,
      ),
    ).toBe(false);
  } finally {
    await third.close();
  }
});

// Last: it clears what the tests before signed in to.
test('clearing browsing data clears the cache once, and the passwords given to sites that ask in a box of the browser', async () => {
  await browser.claude('open', { url: `${open.origin}/next?clearing` });
  await browser.application.evaluate(({ webContents }, start) => {
    const session = webContents
      .getAllWebContents()
      .find((contents) => contents.getURL().startsWith(start))!.session as any;
    const calls: string[] = [];
    (globalThis as any).clearCalls = calls;
    for (const name of ['clearCache', 'clearAuthCache']) {
      const real = session[name].bind(session);
      session[name] = () => {
        calls.push(name);
        return real();
      };
    }
  }, `${open.origin}/next?clearing`);
  await browser.user('clearBrowsing');
  expect(await browser.application.evaluate(() => (globalThis as any).clearCalls)).toEqual([
    'clearCache',
    'clearAuthCache',
  ]);
});
