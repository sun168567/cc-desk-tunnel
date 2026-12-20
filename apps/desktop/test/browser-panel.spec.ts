import { test, expect } from '@playwright/test';
import type { Page } from '@playwright/test';
import { once } from 'node:events';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:https';
import type { AddressInfo } from 'node:net';
import { resolve } from 'node:path';
import { returned, startBrowser, startSite } from './browser-helpers.ts';
import { connectionDirectory, screenshots, send, settled } from './helpers.ts';
import type { Browser, Site, ToolResult } from './browser-helpers.ts';
import { defaultCertificate } from '../../server/test/fixtures/web-certificates.ts';

// The built-in browser as the user has it: the panel beside the conversation. Its address bar, tabs and menus,
// the questions Claude's use of it puts to the user there, and the settings page. What is checked is that each
// control of the window does what it says to the browser behind it.

test.describe.configure({ mode: 'serial' });
test.skip(process.platform !== 'win32', 'Windows desktop test');

let browser: Browser;
let page: Page;
let site: Site;
let second: Site;
let third: Site;
const downloads = resolve('.local/ui-test/browser-panel-downloads');
const project = resolve('.local/ui-test/browser-panel-project');
// The folder dialog of the system, answered as the user would.
const choose = (folder: string) =>
  browser.application.evaluate(({ dialog }, chosen) => {
    dialog.showOpenDialog = (async () => ({
      canceled: false,
      filePaths: [chosen],
    })) as typeof dialog.showOpenDialog;
  }, folder);

const address = () => page.getByLabel('搜索或输入网址');
// As the user does it: a click in the bar, which then shows the whole address selected, and the keys, which
// replace it. A click of the user's first gives the window's own page the keyboard (the web page may have had
// it); a click made by the test does not, so that is done here, before the click as the system does it.
const go = async (url: string) => {
  const window = await browser.application.browserWindow(page);
  await window.evaluate((shown) => shown.webContents.focus());
  await address().click();
  await expect(address()).toBeFocused();
  await page.keyboard.type(url);
  await page.keyboard.press('Enter');
};
const activeTab = async () => {
  const state = await browser.state();
  return state.tabs.find((tab: any) => tab.id === state.active);
};
const activeUrl = async () => (await activeTab())?.url;
// An entry of the open menu, plain or one of a choice.
const menuItem = (name: string) => {
  const menu = page.getByRole('menu');
  return menu.getByRole('menuitem', { name }).or(menu.getByRole('menuitemradio', { name }));
};
type Box = { x: number; y: number; width: number; height: number };
// The pixels of Claude's colour (its pointer, its name, the ring of its press) in a part of a picture.
const claudePixels = (data: string, box: Box) =>
  browser.application.evaluate(
    ({ nativeImage }, [data, box]) => {
      const image = nativeImage.createFromBuffer(Buffer.from(data, 'base64'));
      const { width, height } = image.getSize();
      const bitmap = image.toBitmap();
      let count = 0;
      for (let y = Math.max(0, box.y); y < Math.min(height, box.y + box.height); y += 1)
        for (let x = Math.max(0, box.x); x < Math.min(width, box.x + box.width); x += 1) {
          const at = (y * width + x) * 4;
          const [b, g, r] = [bitmap[at]!, bitmap[at + 1]!, bitmap[at + 2]!];
          if (r > 170 && r - g > 60 && g - b > 15 && b < 130) count += 1;
        }
      return count;
    },
    [data, box] as const,
  );
// The pictures a tool's result gives Claude.
const picturesOf = (result: ToolResult): string[] => {
  const message = result.raw.trimStart().startsWith('{')
    ? JSON.parse(result.raw)
    : result.raw
        .split(/\r?\n/)
        .filter((line) => line.startsWith('data:'))
        .map((line) => JSON.parse(line.slice(5)))
        .find((entry) => entry.result);
  return (message.result.content as { type: string; data: string }[])
    .filter((item) => item.type === 'image')
    .map((item) => item.data);
};
// The page of the tab at `address` as the user sees it now, in page pixels (PNG, base64).
const seenByUser = (address: string) =>
  browser.application.evaluate(async ({ webContents }, start) => {
    const contents = webContents
      .getAllWebContents()
      .find((item) => item.getURL().startsWith(start))!;
    const width = await contents.executeJavaScript('innerWidth');
    const image = await contents.capturePage();
    return image.resize({ width }).toPNG().toString('base64');
  }, address);
// Asked of Claude's pointer in the page itself, where it is drawn (browser-agent.mjs).
const ofPointer = <T>(address: string, code: string) =>
  browser.application.evaluate(
    ({ webContents }, [start, code]) =>
      webContents
        .getAllWebContents()
        .find((item) => item.getURL().startsWith(start))!
        .executeJavaScriptInIsolatedWorld(9173, [{ code }]),
    [address, code] as const,
  ) as Promise<T>;
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));
// A new tab of the panel, turned to an empty page of the browser.
async function newWebTab() {
  await page.locator('.side-new-tab').click();
  await page
    .getByRole('region', { name: '新标签页' })
    .getByRole('button', { name: /^浏览器/ })
    .click();
}
// The last call of the browser the window was told of, and a way to tell the window more (see beforeAll).
let toldOf: any = null;
let tellWindow: (message: string) => void = () => {};

test.beforeAll(async () => {
  test.setTimeout(120_000);
  site = await startSite('Panel');
  second = await startSite('Second', '127.0.0.2');
  third = await startSite('Third', '127.0.0.3');
  rmSync(downloads, { recursive: true, force: true });
  mkdirSync(downloads, { recursive: true });
  browser = await startBrowser('profile-browser-panel');
  page = browser.window;
  // A page is put into the window only while the window is on the screen: this one is shown (without taking
  // the keyboard from whoever is at the computer), so that the pages are where the user would see them.
  const shown = await browser.application.browserWindow(page);
  await shown.evaluate((window) => window.showInactive());
  // The simulation's one tool comes to the window as a call of a computer's built-in browser, as Claude's would
  // be named: the simulation has no browser of its own. The window connects again to be heard this way.
  await page.routeWebSocket(/\/ws$/, (route) => {
    const service = route.connectToServer();
    route.onMessage((message) => service.send(message));
    service.onMessage((message) => {
      if (typeof message !== 'string') return route.send(message);
      const named = message.replaceAll('"name":"PowerShell"', '"name":"mcp__pc-browser__run"');
      if (named !== message && named.startsWith('{"type":"session.event"'))
        toldOf = JSON.parse(named).event;
      route.send(named);
    });
    tellWindow = (message) => route.send(message);
  });
  await page.reload();
  await expect(page.locator('.connection-status')).toContainText('已连接');
  // The panel is beside a conversation.
  mkdirSync(project, { recursive: true });
  await choose(project);
  await page.getByRole('button', { name: '添加项目', exact: true }).click();
  await page.getByRole('button', { name: `新建会话 · ${project}`, exact: true }).click();
  await expect(page.locator('.session-row.selected strong')).toHaveText('新会话');
  await page.locator('.titlebar .files-toggle').click();
  // The panel turned to the browser, as a page opened from elsewhere turns it; no tab is opened for it.
  await browser.user('show', '');
  await expect(page.locator('.browser-panel')).toBeVisible();
  // Where files come down to: a folder of the test's, chosen as the user would (the dialog answered here).
  await choose(downloads);
  await browser.user('chooseDownloadDir');
  await browser.user('settings', { downloadAsk: false });
});
test.afterAll(async () => {
  await browser?.close();
  await Promise.all([site?.close(), second?.close(), third?.close()]);
});

test('an address typed in is gone to, in an empty tab and in one that has a page; back, forward, reload', async () => {
  await expect(page.locator('.browser-start')).toBeVisible();
  await go(`${site.origin}/`);
  await expect(page.locator('.browser-tab-group .browser-tab-title')).toHaveText('Site Panel');
  await expect(page.locator('.browser-start')).toHaveCount(0);
  await expect.poll(activeUrl).toBe(`${site.origin}/`);
  // The page itself is in the window, where the panel leaves room for it.
  const room = (await page.locator('.browser-stage').boundingBox())!;
  await expect
    .poll(async () => {
      const window = await browser.application.browserWindow(page);
      return window.evaluate((shown) =>
        shown.contentView.children
          .map((view: { getBounds: () => Electron.Rectangle }) => view.getBounds())
          .filter((box: { width: number; height: number }) => box.width > 0 && box.height > 0),
      );
    })
    .toContainEqual({
      x: Math.round(room.x),
      y: Math.round(room.y),
      width: Math.round(room.width),
      height: Math.round(room.height),
    });
  // A second address in the same tab.
  await go(`${site.origin}/next`);
  await expect.poll(activeUrl).toBe(`${site.origin}/next`);
  // The address without its scheme is an address too, not words to search for.
  await go(`${site.origin.replace('http://', '')}/form`);
  await expect.poll(activeUrl).toBe(`${site.origin}/form`);

  const toolbar = page.locator('.browser-toolbar');
  await expect(toolbar.getByTitle('前进')).toBeDisabled();
  await toolbar.getByTitle('后退').click();
  await expect.poll(activeUrl).toBe(`${site.origin}/next`);
  await toolbar.getByTitle('前进').click();
  await expect.poll(activeUrl).toBe(`${site.origin}/form`);
  const before = site.asked('/form').length;
  await toolbar.getByTitle('刷新').click();
  await expect.poll(() => site.asked('/form').length).toBe(before + 1);
  // What is shown in the bar is the page's address once it is left alone.
  await expect(address()).toHaveValue(new RegExp(`${site.origin.replace('http://', '')}/form$`));
});

test('the suggestions of the address bar: chosen with the arrows, and gone when the user turns away', async () => {
  const errors: string[] = [];
  const heard = (error: Error) => void errors.push(error.message);
  page.on('pageerror', heard);
  try {
    const host = site.origin.replace('http://', '');
    const window = await browser.application.browserWindow(page);
    await window.evaluate((shown) => shown.webContents.focus());
    await address().click();
    await page.keyboard.type(`${host}/nex`);
    // A combobox with its list.
    const list = page.getByRole('listbox');
    await expect(list.getByRole('option').first()).toBeVisible();
    await expect(address()).toHaveAttribute('role', 'combobox');
    await expect(address()).toHaveAttribute('aria-expanded', 'true');
    await expect(address()).toHaveAttribute('aria-controls', (await list.getAttribute('id'))!);
    await expect(address()).not.toHaveAttribute('aria-activedescendant');
    await page.keyboard.press('ArrowDown');
    const first = list.getByRole('option').first();
    await expect(first).toHaveAttribute('aria-selected', 'true');
    await expect(address()).toHaveAttribute(
      'aria-activedescendant',
      (await first.getAttribute('id'))!,
    );
    // The user turns to another program (the field loses the keyboard while the window has none), and back:
    // the list is gone, what was typed stays, and Enter goes to what was typed.
    await page.evaluate(() => {
      const field = document.activeElement as HTMLInputElement;
      document.hasFocus = () => false;
      field.blur();
      delete (document as { hasFocus?: unknown }).hasFocus;
      field.focus();
    });
    await expect(list).toHaveCount(0);
    await expect(address()).toHaveAttribute('aria-expanded', 'false');
    await expect(address()).toHaveValue(`${host}/nex`);
    await page.keyboard.press('Enter');
    await expect.poll(activeUrl).toBe(`${site.origin}/nex`);
    expect(errors).toEqual([]);
    // Where the tests after this one expect the tab to be.
    await go(`${site.origin}/form`);
    await expect.poll(activeUrl).toBe(`${site.origin}/form`);
  } finally {
    page.off('pageerror', heard);
  }
});

test('tabs: a new one, turning to another, closing; a window a page opens is one more', async () => {
  const tabs = page
    .getByRole('group', { name: '标签页', exact: true })
    .locator('.browser-tab-group .browser-tab-title');
  await newWebTab();
  await expect(tabs).toHaveCount(2);
  await expect(page.locator('.browser-start')).toBeVisible();
  await go(`${site.origin}/signin`);
  await expect.poll(activeUrl).toBe(`${site.origin}/signin`);
  // The first tab again, by its title.
  await tabs.first().click();
  await expect.poll(activeUrl).toBe(`${site.origin}/form`);
  await tabs.nth(1).click();
  await expect.poll(activeUrl).toBe(`${site.origin}/signin`);
  // The page opens its sign-in window: a third tab, in view.
  await browser.inTab(`${site.origin}/signin`, `document.getElementById('with').click()`);
  await expect(tabs).toHaveCount(3);
  await expect.poll(activeUrl).toBe(`${site.origin}/provider`);
  // Closed by its ✕: the one beside it is in view.
  const strip = page.getByRole('group', { name: '标签页', exact: true });
  await strip.locator('.browser-tab-close').nth(2).click();
  await expect(tabs).toHaveCount(2);
  await strip.locator('.browser-tab-close').nth(1).click();
  await expect(tabs).toHaveCount(1);
  await expect.poll(activeUrl).toBe(`${site.origin}/form`);
});

test('the menu: words found in the page, zoom, the history', async () => {
  await go(`${site.origin}/long`);
  await expect.poll(activeUrl).toBe(`${site.origin}/long`);
  await expect(address()).toHaveValue(/\/long$/);
  await page.locator('.browser-toolbar').getByTitle('更多').click();
  await menuItem('页内查找').click();
  const find = page.locator('.browser-find');
  // The page is back in the window once the menu that lay over it is gone (a picture of it stood in meanwhile).
  await expect(page.locator('.browser-frozen')).toHaveCount(0);
  // Counted as the words are typed, before any Enter.
  await find.getByLabel('页内查找').fill('Maximum uploads');
  await expect(find.locator('small')).toHaveText('1/1');
  await find.getByLabel('页内查找').fill('Chapter 1');
  // "Chapter 1", "Chapter 10" … "Chapter 19": in the heading and in the text of each.
  await expect(find.locator('small')).toHaveText(/^1\/\d{2,}$/);
  await find.getByTitle('下一个').click();
  await expect(find.locator('small')).toHaveText(/^2\/\d{2,}$/);
  await find.getByLabel('页内查找').press('Enter');
  await expect(find.locator('small')).toHaveText(/^3\/\d{2,}$/);
  await find.getByTitle('上一个').click();
  await expect(find.locator('small')).toHaveText(/^2\/\d{2,}$/);
  await find.getByLabel('页内查找').press('Escape');
  await expect(find).toHaveCount(0);

  await page.locator('.browser-toolbar').getByTitle('更多').click();
  await menuItem('放大').click();
  await expect.poll(async () => (await activeTab()).zoom).toBe(1);
  // The entry is there once the panel knows of the zoom: the menu is opened until it is.
  await expect(async () => {
    await page.keyboard.press('Escape');
    await page.locator('.browser-toolbar').getByTitle('更多').click();
    await expect(menuItem('恢复大小')).toBeVisible({ timeout: 500 });
  }).toPass({ timeout: 10_000 });
  await expect(menuItem('恢复大小')).toContainText('110%');
  await menuItem('恢复大小').click();
  await expect.poll(async () => (await activeTab()).zoom).toBe(0);

  await page.locator('.browser-toolbar').getByTitle('更多').click();
  await menuItem('历史记录').click();
  const history = page.getByRole('dialog');
  await expect(history.locator('.browser-history li').first()).toContainText('Site Panel');
  await history.getByLabel('筛选历史记录').fill('/signin');
  await expect(history.locator('.browser-history li')).toHaveCount(1);
  // A page of the history, gone to from there.
  await history.locator('.browser-history li').first().click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect.poll(activeUrl).toBe(`${site.origin}/signin`);
});

test('the words found in a page are let go when the user turns to another tab', async () => {
  const searched = (await activeTab()).id;
  await go(`${site.origin}/long`);
  await expect.poll(activeUrl).toBe(`${site.origin}/long`);
  const other = await browser.user<string>('open', `${site.origin}/next`);
  await browser.user('select', searched);
  await expect.poll(async () => (await activeTab()).id).toBe(searched);
  await page.locator('.browser-toolbar').getByTitle('更多').click();
  await menuItem('页内查找').click();
  const find = page.locator('.browser-find');
  await find.getByLabel('页内查找').fill('Chapter 1');
  await expect(find.locator('small')).toHaveText(/^1\/\d{2,}$/);
  const foundOn = async (id: string) =>
    (await browser.state()).tabs.find((tab: any) => tab.id === id)?.found ?? null;
  expect(await foundOn(searched)).not.toBeNull();
  // Another tab: the bar closes, and the page left has nothing marked.
  await browser.user('select', other);
  await expect(find).toHaveCount(0);
  await expect.poll(() => foundOn(searched)).toBeNull();
  await browser.user('close', other);
  await expect.poll(async () => (await activeTab()).id).toBe(searched);
});

test('a page whose certificate is not trusted is warned of as a browser does, gone on to, and warned of again', async () => {
  const server = createServer(defaultCertificate, (_request, response) =>
    response.end('<title>Untrusted</title>'),
  ).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const pictures = resolve(screenshots, 'browser-certificate');
  mkdirSync(pictures, { recursive: true });
  const shoot = async (name: string, target = page.locator('.browser-panel')) => {
    for (const scheme of ['light', 'dark'] as const) {
      await page.emulateMedia({ colorScheme: scheme });
      await target.screenshot({ path: resolve(pictures, `${name}-${scheme}.png`) });
    }
    await page.emulateMedia({ colorScheme: 'light' });
  };
  try {
    // A host name exercises the HSTS check as well, unlike an IP literal.
    await go(`https://localhost:${(server.address() as AddressInfo).port}/`);
    // The warning, its error, and behind “Advanced” the way on: the address is of this network's own.
    const message = page.locator('.browser-certificate-warning');
    await expect(message).toContainText('你的连接不是私密连接');
    await expect(page.locator('.browser-not-secure.refused')).toHaveText('不安全');
    // Claude's permission must not give an unsafe page a green check.
    await expect(page.locator('.browser-site-chip')).toHaveClass(/insecure/);
    await expect(page.locator('.browser-site-chip .lucide-shield-check')).toHaveCount(0);
    await shoot('1-warning');
    await message.getByRole('button', { name: '高级', exact: true }).click();
    await expect(message).toContainText('NET::ERR_CERT_AUTHORITY_INVALID');
    const proceed = message.getByRole('button', { name: /^继续前往 .*（不安全）$/ });
    await expect(proceed).toBeVisible();
    await shoot('2-advanced');
    await proceed.click();
    await expect(message).toHaveCount(0);
    await expect.poll(async () => (await activeTab()).title).toBe('Untrusted');
    // Beside the address the page is said not to be safe; its information says why, with the certificate.
    const notSecure = page.locator('.browser-not-secure.passed');
    await expect(notSecure).toHaveText('不安全');
    await shoot('3-address', page.locator('.browser-address'));
    await notSecure.click();
    const menu = page.getByRole('menu');
    await expect(menu.getByRole('menuitem', { name: '连接不安全' })).toBeVisible();
    await expect(menu.getByRole('menuitem', { name: '重新启用警告' })).toBeVisible();
    await shoot('4-menu');
    await menu.getByRole('menuitem', { name: /连接不安全/ }).click();
    const dialog = page.getByRole('dialog');
    await expect(dialog).toContainText('证书无效');
    await expect(dialog).toContainText('CC Desk Tunnel TEST ONLY default');
    await shoot('5-certificate', dialog);
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    // Warned of again, as at first.
    await notSecure.click();
    await page.getByRole('menuitem', { name: '重新启用警告' }).click();
    await expect(message).toContainText('你的连接不是私密连接');
    await expect(page.locator('.browser-not-secure.passed')).toHaveCount(0);
    await expect(page.locator('.browser-not-secure.refused')).toHaveText('不安全');
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test('a page that cannot be opened says so, and a typed address leads on from there', async () => {
  await go('http://127.0.0.1:9/');
  await expect(page.locator('.browser-message')).toContainText('打不开这个网页');
  await go(`${site.origin}/`);
  await expect(page.locator('.browser-message')).toHaveCount(0);
  await expect.poll(activeUrl).toBe(`${site.origin}/`);
});

test('a file the user downloads is listed by the toolbar', async () => {
  await browser.inTab(`${site.origin}/`, `document.getElementById('download').click()`);
  const button = page.locator('.browser-toolbar').getByTitle('下载');
  await expect(button).toBeVisible();
  await expect
    .poll(async () => (await browser.state()).downloads[0]?.state, { timeout: 10_000 })
    .toBe('completed');
  await button.click();
  await expect(page.getByRole('menu')).toContainText('file.txt');
  await page.keyboard.press('Escape');
});

test('the menu of downloads follows a download while it is open; two files of one name are both listed', async () => {
  const big = () => page.getByRole('menu').getByRole('menuitem', { name: 'big.bin', exact: true });
  const states = async () =>
    (await browser.state()).downloads
      .filter((item: any) => item.name === 'big.bin')
      .map((item: any) => item.state);
  await browser.inTab(`${site.origin}/`, `location.href = '/big.bin'`);
  await expect.poll(states).toEqual(['progressing']);
  await page.locator('.browser-toolbar').getByTitle('下载').click();
  await expect(big()).toContainText('%');
  // Left open, it says when the download has come down.
  await expect(big()).toContainText('已完成', { timeout: 15_000 });
  await page.keyboard.press('Escape');
  // The file taken away, the same file again: another download of the same name.
  rmSync(resolve(downloads, 'big.bin'));
  await browser.inTab(`${site.origin}/`, `location.href = '/big.bin'`);
  await expect.poll(states).toEqual(['progressing', 'completed']);
  await page.locator('.browser-toolbar').getByTitle('下载').click();
  await expect(big()).toHaveCount(2);
  await expect(big().first()).toContainText('%');
  await expect(big().last()).toContainText('已完成');
  await expect(big().first()).toContainText('已完成', { timeout: 15_000 });
  await expect(big()).toHaveCount(2);
  await page.keyboard.press('Escape');
});

test('Claude wanting a site is asked of the user above the page: this time, always, not this time', async () => {
  // Sites of this computer are let in without a question unless the user says otherwise.
  await browser.user('setLocal', false);
  const notice = page.locator('.browser-notice.ask');
  const once = browser.claude('open', { url: `${second.origin}/`, newTab: true });
  await expect(notice).toContainText('Claude 想使用');
  await expect(notice).toContainText('127.0.0.2');
  await notice.getByRole('button', { name: '仅这次' }).click();
  expect((await once).text).toContain('Home of Second');
  await expect(notice).toHaveCount(0);

  const refused = browser.claude('open', { url: `${third.origin}/`, newTab: true });
  await expect(notice).toContainText('127.0.0.3');
  await notice.getByTitle('这次不允许').click();
  const no = await refused;
  expect(no.error).toBe(true);
  expect(no.text).not.toContain('Home of Third');

  const always = browser.claude('open', { url: `${third.origin}/`, newTab: true });
  await expect(notice).toContainText('127.0.0.3');
  await notice.getByRole('button', { name: '始终允许' }).click();
  expect((await always).text).toContain('Home of Third');
  // Not asked again.
  expect((await browser.claude('open', { url: `${third.origin}/next` })).text).toContain(
    'Next page of Third',
  );
  await expect(notice).toHaveCount(0);
});

test('the files of this computer are asked about each time: the question offers no “always”', async () => {
  const notice = page.locator('.browser-notice.ask');
  const address = `file:///${resolve('package.json').replace(/\\/g, '/')}`;
  const opening = browser.claude('open', { url: address, newTab: true });
  await expect(notice).toContainText('file://');
  await expect(notice.getByRole('button', { name: '始终允许' })).toHaveCount(0);
  await notice.getByRole('button', { name: '仅这次' }).click();
  expect((await opening).error).toBe(false);
  await expect(notice).toHaveCount(0);
});

test('the shield in the address bar says how the site stands with Claude, and changes it', async () => {
  // The test must work when selected on its own as well as after the access prompts.
  await browser.user('setSite', third.origin, 'allow');
  const opened = await browser.claude('open', { url: third.origin + '/next', newTab: true });
  await browser.user('select', /^Tab (\S+)/.exec(opened.text)![1]);
  await expect.poll(activeUrl).toBe(third.origin + '/next');
  const chip = page.getByRole('button', { name: 'Claude 能否使用这个站点' });
  await expect(chip).toHaveClass(/access-allow/);
  await chip.click();
  await expect(menuItem('允许 Claude 使用')).toHaveAttribute('aria-checked', 'true');
  await menuItem('不让 Claude 使用').click();
  await expect(chip).toHaveClass(/access-block/);
  const blocked = await browser.claude('open', { url: `${third.origin}/` });
  expect(blocked.error).toBe(true);
  expect(blocked.text).not.toContain('Home of Third');
  await chip.click();
  await menuItem('使用前询问').click();
  await expect(chip).toHaveClass(/access-ask/);
});

test('while Claude works, the panel shows it; the user takes over and gives back', async () => {
  await browser.user('setSite', site.origin, 'allow');
  const opened = await browser.claude('open', { url: `${site.origin}/widgets` });
  const mine = /^Tab (\S+)/.exec(opened.text)![1];
  await browser.user('select', mine);
  // Claude's step clicks once the page has asked for /go, which the test has it do after taking over.
  const working = browser.run(
    `await page.waitForRequest((request) => request.url().endsWith('/go')); await click('#plain'); return await text('#plain');`,
  );
  await expect(page.locator('.browser-panel')).toHaveClass(/by-claude/);
  const status = page.locator('.browser-status-text').first();
  await expect(status).toContainText('Claude');
  await page.getByRole('button', { name: '接管' }).click();
  await expect(status).toHaveText('你在操作，Claude 在等');
  expect((await browser.state()).agent.takeover).toBe(true);
  // Claude's click waits for the user to give the page back.
  await browser.inTab(`${site.origin}/widgets`, `fetch('/go'); 'asked'`);
  await new Promise((done) => setTimeout(done, 1200));
  expect(
    await browser.inTab(`${site.origin}/widgets`, `document.getElementById('plain').textContent`),
  ).toBe('Plain box');
  await page.getByRole('button', { name: '交还 Claude' }).click();
  expect((await working).text).toMatch(/^plain clicked/);
  expect((await browser.state()).agent.takeover).toBe(false);
});

test('a step Claude hands to the user is asked above the page, and answered there', async () => {
  const notice = page.locator('.browser-notice.handoff');
  const pending = browser.claude('handoff', { request: '请在这里登录' });
  await expect(notice).toContainText('请在这里登录');
  await notice.getByRole('button', { name: '完成了' }).click();
  expect((await pending).text).toMatch(/^The user says it is done\./);
  await expect(notice).toHaveCount(0);

  const declined = browser.claude('handoff', { request: '请付款' });
  await expect(notice).toContainText('请付款');
  await notice.getByTitle('不做').click();
  expect((await declined).text).toBe('The user declined to do this. Ask them how to go on.');
});

test('a page’s alert or confirm is shown over the page, and answered there; elsewhere a dot says it waits', async () => {
  await go(`${site.origin}/ask`);
  await expect.poll(activeUrl).toBe(`${site.origin}/ask`);
  const ask = () =>
    browser.inTab(
      `${site.origin}/ask`,
      `setTimeout(() => document.getElementById('ask').click()); 0`,
    );
  const asked = page.getByRole('alertdialog', { name: `${new URL(site.origin).host} 显示` });
  await ask();
  await expect(asked).toContainText('Proceed?');
  const tab = page.locator(`.browser-tab[data-tab="${(await activeTab()).id}"]`);
  for (const name of ['文件', '后台任务']) {
    await page.getByRole('tab', { name, exact: true }).click();
    await expect(tab.locator('.browser-dialog-dot')).toBeVisible();
    await tab.click();
    await expect(asked).toContainText('Proceed?');
  }
  await asked.getByRole('button', { name: '取消' }).click();
  await expect(asked).toHaveCount(0);
  await expect.poll(async () => (await activeTab()).title).toBe('no');
  // With the panel closed, the title bar says so; opened again, the question is there.
  const toggle = page.locator('.titlebar .files-toggle');
  await toggle.click();
  await ask();
  await expect(toggle.locator('.browser-dialog-dot')).toBeVisible();
  await toggle.click();
  await asked.getByRole('button', { name: '确定' }).click();
  await expect.poll(async () => (await activeTab()).title).toBe('yes');
  await expect(toggle.locator('.browser-dialog-dot')).toHaveCount(0);
  const composer = page.getByRole('textbox', { name: '消息' });
  await composer.click();
  await browser.inTab(site.origin + '/ask', "setTimeout(() => confirm('x'.repeat(100000))); 0");
  await expect(asked.locator('p')).toHaveText('x'.repeat(2000) + '…');
  await expect(composer).toBeFocused();
  await expect(asked.getByRole('button', { name: '确定' })).toBeInViewport({ ratio: 1 });
  const cancel = asked.getByRole('button', { name: '取消' });
  await expect(cancel).toBeInViewport({ ratio: 1 });
  await cancel.click();
  await expect(asked).toHaveCount(0);
});

test('the browser comes into view when Claude of the session in view sets to work in it, once a turn', async () => {
  test.setTimeout(90_000);
  const panel = page.locator('.browser-panel');
  const toggle = page.locator('.titlebar .files-toggle');
  const composer = page.getByRole('textbox', { name: '消息' });
  const deny = page.getByRole('button', { name: '拒绝', exact: true });
  // Claude's call at work in this window's browser for a while.
  const working = (ms = 2500) => browser.run(`await sleep(${ms}); return 'done';`);
  // Not brought up meanwhile: looked at through the time of a call.
  const staysAway = async (step: Promise<unknown>) => {
    await expect.poll(async () => (await browser.state()).agent.busy).toBe(true);
    await expect(panel).toBeHidden();
    await step;
    await expect(panel).toBeHidden();
  };
  await toggle.click();
  await expect(panel).toBeHidden();
  // A turn whose call is the browser's (the simulated tool, named so by the socket here), waiting for approval:
  // a call that has not ended. The browser not at work, nothing comes up.
  await send(page, '用浏览器', 'tool');
  await expect(deny).toBeVisible();
  await sleep(500);
  await expect(panel).toBeHidden();
  // The browser at work: it comes up, and what the user is typing goes on arriving where they type it.
  await composer.click();
  await page.keyboard.type('写到');
  const first = working();
  await expect(panel).toBeVisible();
  await page.keyboard.type('一半');
  await expect(composer).toBeFocused();
  await expect(composer).toHaveText('写到一半');
  await first;
  // Put away during the turn, it stays away while Claude goes on in the browser.
  await toggle.click();
  await expect(panel).toBeHidden();
  await staysAway(working(1500));
  // So it stays for another call of the browser in the same turn: told in the place of the one before (by its
  // number in the session's record), a call the window has not seen.
  tellWindow(
    JSON.stringify({
      type: 'session.event',
      event: {
        ...toldOf,
        payload: { ...toldOf.payload, toolId: `${toldOf.payload.toolId}-next` },
      },
    }),
  );
  await staysAway(working(1500));
  // A later turn brings it up again. (The call the approval was for is told of no more: the turn is stopped.)
  await page.getByRole('button', { name: '停止运行', exact: true }).click();
  await settled(page);
  await send(page, '再用浏览器', 'tool');
  await expect(deny).toBeVisible();
  const again = working();
  await expect(panel).toBeVisible();
  await again;
  await deny.click();
  await settled(page);

  // Another session's Claude at work in the browser does not bring it up; nor does turning to that session
  // while it is.
  await toggle.click();
  await expect(panel).toBeHidden();
  // The two sessions of the project, each known by what was said in it.
  const turnTo = async (said: string) => {
    await page.locator('.session-row:not(.selected) .session-select').first().click();
    await expect(page.locator('.conversation')).toContainText(said);
  };
  await page.getByRole('button', { name: `新建会话 · ${project}`, exact: true }).click();
  await expect(page.locator('.session-row')).toHaveCount(2);
  await send(page, '另一个会话用浏览器', 'tool');
  await expect(deny).toBeVisible();
  await turnTo('再用浏览器');
  await expect(deny).toBeHidden();
  await staysAway(working(1500));
  const busy = working(3000);
  await expect.poll(async () => (await browser.state()).agent.busy).toBe(true);
  await turnTo('另一个会话用浏览器');
  await expect(deny).toBeVisible();
  await staysAway(busy);
  // Nor a next step of the browser while that call is still under way: it began before the session was in view.
  await staysAway(working(1500));
  await deny.click();
  await settled(page);

  // As the tests after this one have it: the panel open on the browser, as it was left.
  await toggle.click();
  await expect(panel).toBeVisible();
});

test('the dot that says Claude is at work stands still, but for a moment as it starts after a pause', async () => {
  test.setTimeout(60_000);
  const toggle = page.locator('.titlebar .files-toggle');
  const dot = page.locator('.titlebar .browser-pulse');
  const working = (ms: number) => browser.run(`await sleep(${ms}); return 'done';`);
  // The dot's animations, its ring's among them: whether each is going on, and whether it would end.
  const animations = () =>
    dot.evaluate((element) =>
      element.getAnimations({ subtree: true }).map((item) => ({
        running: item.playState === 'running',
        endless: item.effect?.getTiming().iterations === Infinity,
      })),
    );
  await toggle.click();
  await expect(page.locator('.browser-panel')).toBeHidden();
  // Claude starts after a pause: a ring spreads from the dot, and stops.
  // Only the renderer's Date.now measures the pause. Keep frames and the real browser running.
  const restoreTime = await page.evaluateHandle(() => {
    const now = Date.now;
    Date.now = () => now() + 20_500;
    return () => {
      Date.now = now;
    };
  });
  let first: ReturnType<typeof working>;
  try {
    first = working(4000);
    await expect(dot).toBeVisible();
    await expect(dot).toHaveClass(/fresh/);
  } finally {
    await restoreTime.evaluate((restore) => restore());
    await restoreTime.dispose();
  }
  const ring = await animations();
  expect(ring.length).toBeGreaterThan(0);
  expect(ring.some((item) => item.endless)).toBe(false);
  await expect
    .poll(async () => (await animations()).filter((item) => item.running).length, { timeout: 3500 })
    .toBe(0);
  await expect(dot).toBeVisible();
  await first;
  await expect(dot).toHaveCount(0);
  // Its next call soon after: the dot comes back still.
  const next = working(1500);
  await expect(dot).toBeVisible();
  await expect(dot).not.toHaveClass(/fresh/);
  expect(await animations()).toEqual([]);
  await next;
  await toggle.click();
  await expect(page.locator('.browser-panel')).toBeVisible();
});

// The frames of the user's view of the page at `address` while `step` runs, as how many show Claude's colour in
// `box` (page pixels), of how many.
async function framesWith(address: string, box: Box, step: () => Promise<unknown>, ms = 900) {
  const watching = browser.application.evaluate(
    async ({ webContents }, [start, box, ms]) => {
      const contents = webContents
        .getAllWebContents()
        .find((item) => item.getURL().startsWith(start))!;
      const width = await contents.executeJavaScript('innerWidth');
      const until = Date.now() + ms;
      let frames = 0;
      let seen = 0;
      while (Date.now() < until) {
        const image = (await contents.capturePage()).resize({ width });
        const size = image.getSize();
        const bitmap = image.toBitmap();
        frames += 1;
        let count = 0;
        for (let y = box.y; y < Math.min(size.height, box.y + box.height); y += 1)
          for (let x = box.x; x < Math.min(size.width, box.x + box.width); x += 1) {
            const at = (y * size.width + x) * 4;
            const [b, g, r] = [bitmap[at]!, bitmap[at + 1]!, bitmap[at + 2]!];
            if (r > 170 && r - g > 60 && g - b > 15 && b < 130) count += 1;
          }
        if (count > 2) seen += 1;
      }
      return { frames, seen };
    },
    [address, box, ms] as const,
  );
  await step();
  return watching;
}

test('Claude’s click is seen to press where it lands, and is waited for only while the user can watch', async () => {
  const address = `${site.origin}/next?press`;
  const opened = await browser.claude('open', { url: address, newTab: true });
  const mine = /^Tab (\S+)/.exec(opened.text)![1]!;
  await browser.user('select', mine);
  await browser.run(
    `await page.evaluate(() => {
       document.body.style.cssText = 'margin:0;height:100vh;background:#fff';
       document.body.innerHTML = '<p id="said">nothing</p>';
       const said = document.getElementById('said');
       addEventListener('dblclick', () => (said.textContent = 'double'));
       addEventListener('contextmenu', (event) => { event.preventDefault(); said.textContent = 'right'; });
     });
     await page.mouse.move(200, 150);`,
    { tab: mine },
  );
  // Left of the point, where the arrow and its name are not: only the ring of a press is drawn there.
  const left = { x: 200 - 28, y: 150 - 3, width: 18, height: 6 };
  const moved = await framesWith(address, left, () =>
    browser.run(`await page.mouse.move(200, 151); await sleep(300);`, { tab: mine }),
  );
  expect(moved.frames).toBeGreaterThan(3);
  expect(moved.seen).toBe(0);
  const pressed = await framesWith(address, left, () =>
    browser.run(`await page.mouse.click(200, 150); await sleep(300);`, { tab: mine }),
  );
  expect(pressed.seen).toBeGreaterThan(0);
  // A double click and a right click are each what the page is told, with the user watching.
  const right = await framesWith(address, left, () =>
    browser.run(`await page.mouse.click(200, 150, { button: 'right' }); await sleep(300);`, {
      tab: mine,
    }),
  );
  expect(right.seen).toBeGreaterThan(0);
  expect(await browser.inTab(address, `document.getElementById('said').textContent`)).toBe('right');
  await browser.run(`await page.mouse.click(200, 150, { count: 2 });`, { tab: mine });
  expect(await browser.inTab(address, `document.getElementById('said').textContent`)).toBe(
    'double',
  );
  // Watched, a press is waited for until it is seen to go down, and a second one until the first has been
  // seen apart from it; where no one watches it is not waited for, nor when the system asks for less motion.
  const waits = await ofPointer<number[]>(
    address,
    `[0, 1, 2].map((step) => window.__ccdtPointer.press(200, 150, 'left', step === 2))`,
  );
  expect(waits[0]).toBeGreaterThanOrEqual(80);
  expect(waits[1]).toBeGreaterThanOrEqual(waits[0]! + 250);
  expect(waits[2]).toBe(0);
  await browser.run(`await emulate({ reducedMotion: 'reduce' });`, { tab: mine });
  await sleep(600);
  expect(
    await ofPointer<number>(address, `window.__ccdtPointer.press(200, 150, 'left', false)`),
  ).toBe(0);
  await browser.run(`await emulate(null);`, { tab: mine });
});

test('Claude’s pictures leave its pointer out, and the user still sees it', async () => {
  const address = `${site.origin}/next?pictures`;
  const opened = await browser.claude('open', { url: address, newTab: true });
  const mine = /^Tab (\S+)/.exec(opened.text)![1]!;
  await browser.user('select', mine);
  await browser.run(
    `await page.evaluate(() => {
       document.body.style.cssText = 'margin:0;height:1400px;background:#fff';
       document.body.innerHTML = '<div id="area" style="position:absolute;left:40px;top:40px;width:360px;height:240px;background:#fff"></div>';
     });`,
    { tab: mine },
  );
  // Around the point: the arrow, Claude's name beside it, the ring.
  const around = { x: 200 - 40, y: 150 - 40, width: 150, height: 90 };
  // While the step goes on after its picture (until the page asks for /go), the user sees the pointer where
  // it clicked.
  const going = `const go = page.waitForRequest((request) => request.url().endsWith('/go'));`;
  const working = browser.run(
    `${going} await page.mouse.click(200, 150); const shot = await screenshot(); await go; return shot;`,
    { tab: mine },
  );
  await expect
    .poll(async () => claudePixels(await seenByUser(address), around), { timeout: 2000 })
    .toBeGreaterThan(40);
  await browser.inTab(address, `fetch('/go'); 'asked'`);
  const pictured = await working;
  expect(picturesOf(pictured)).toHaveLength(1);
  expect(await claudePixels(picturesOf(pictured)[0]!, around)).toBe(0);
  // The whole page, one element, and the screenshot tool right after a click.
  const more = await browser.run(
    `await page.mouse.click(200, 150); await screenshot({ fullPage: true }); await screenshot({ target: '#area' }); return 'taken';`,
    { tab: mine },
  );
  const [whole, part] = picturesOf(more);
  expect(await claudePixels(whole!, around)).toBe(0);
  expect(await claudePixels(part!, { ...around, x: around.x - 40, y: around.y - 40 })).toBe(0);
  const tool = await browser.claude('screenshot', { tab: mine });
  expect(await claudePixels(picturesOf(tool)[0]!, around)).toBe(0);
  // And it is back for the user, at rest now that the call has ended: the arrow without its name.
  expect(await claudePixels(await seenByUser(address), around)).toBeGreaterThan(15);

  // An element the user points out for Claude is pictured without Claude's pointer on it either.
  const again = browser.run(`${going} await page.mouse.click(200, 150); await go;`, { tab: mine });
  await expect
    .poll(async () => claudePixels(await seenByUser(address), around), { timeout: 2000 })
    .toBeGreaterThan(40);
  const picked = browser.user<{ selector: string; picture: string | null }>('pick', mine);
  await sleep(300);
  await browser.application.evaluate(({ webContents }, start) => {
    const contents = webContents
      .getAllWebContents()
      .find((item) => item.getURL().startsWith(start))!;
    contents.sendInputEvent({ type: 'mouseMove', x: 320, y: 250 });
    contents.sendInputEvent({ type: 'mouseDown', x: 320, y: 250, button: 'left', clickCount: 1 });
    contents.sendInputEvent({ type: 'mouseUp', x: 320, y: 250, button: 'left', clickCount: 1 });
  }, address);
  const found = await picked;
  expect(found.selector).toBe('#area');
  const picture = found.picture!.replace(/^data:image\/png;base64,/, '');
  expect(await claudePixels(picture, { x: 0, y: 0, width: 2000, height: 2000 })).toBe(0);
  await browser.inTab(address, `fetch('/go'); 'asked'`);
  await again;
});

test('a page still loading is worked as quickly as a loaded one; Claude’s pointer comes once it has loaded', async () => {
  // Electron runs nothing in a page that is still loading: a pointer waited for there held every click until
  // the call was given up. The same steps on a page that has loaded, and on one a script of which never comes.
  const worked = async (query: string) => {
    const opened = await browser.claude('open', {
      url: `${site.origin}/loading${query}`,
      newTab: true,
    });
    const tab = /^Tab (\S+)/.exec(opened.text)![1]!;
    await browser.user('select', tab);
    const result = await browser.run(
      `const start = Date.now();
       await click('#press'); await hover('#press'); await page.click('#press'); await page.mouse.move(20, 20);
       return [Date.now() - start, await page.evaluate(() => document.readyState), await text('#said')];`,
      { tab, timeout: 15 },
    );
    expect(result.error, result.text).toBe(false);
    const pictured = await browser.run(`await screenshot();`, { tab, timeout: 15 });
    expect(pictured.pictures, pictured.text).toBe(1);
    await browser.user('close', tab);
    return returned<[number, string, string]>(result);
  };
  const [loaded, ...done] = await worked('');
  expect(done).toEqual(['complete', 'pressed 2']);
  const [loading, ...doneToo] = await worked(`?hang&to=${encodeURIComponent(second.origin)}`);
  expect(doneToo).toEqual(['interactive', 'pressed 2']);
  expect(loading).toBeLessThan(loaded + 2000);

  // A script that comes a few seconds late: clicked while the page loads, the pointer is drawn where Claude
  // clicked once it has loaded.
  const late = `${site.origin}/loading?late=5000&to=${encodeURIComponent(second.origin)}`;
  const opened = await browser.claude('open', { url: late, newTab: true });
  const tab = /^Tab (\S+)/.exec(opened.text)![1]!;
  await browser.user('select', tab);
  const clicked = await browser.run(
    `await click('#press');
     const box = await (await page.$('#press')).boundingBox();
     return [await page.evaluate(() => document.readyState), box];`,
    { tab },
  );
  const [state, box] = returned<[string, Box]>(clicked);
  expect(state).toBe('interactive');
  const point = { x: Math.round(box.x + box.width / 2), y: Math.round(box.y + box.height / 2) };
  await expect
    .poll(async () => claudePixels(await seenByUser(late), { ...point, width: 40, height: 40 }), {
      timeout: 15_000,
    })
    .toBeGreaterThan(15);
  await browser.user('close', tab);
});

// Pictures for a person to look at, kept on this machine, twice the size: a part of a picture of the page (page pixels), or the
// same part of several stacked one under another.
const review = resolve('.local/review/pointer');
const keepPicture = (name: string, pictures: string[], box: Box) =>
  browser.application.evaluate(
    ({ nativeImage }, [pictures, box, file]) => {
      const parts = pictures.map((data) =>
        nativeImage.createFromBuffer(Buffer.from(data, 'base64')).crop(box).toBitmap(),
      );
      const sheet = nativeImage.createFromBitmap(Buffer.concat(parts), {
        width: box.width,
        height: box.height * parts.length,
      });
      process
        .getBuiltinModule('node:fs')
        .writeFileSync(file, sheet.resize({ width: box.width * 2 }).toPNG());
    },
    [pictures, box, resolve(review, `${name}.png`)] as const,
  );
// The user's view of the page at `address` as pictures, as often as they can be taken while `step` runs.
async function filmOf(address: string, step: () => Promise<unknown>, ms = 700) {
  const filming = browser.application.evaluate(
    async ({ webContents }, [start, ms]) => {
      const contents = webContents
        .getAllWebContents()
        .find((item) => item.getURL().startsWith(start))!;
      const width = await contents.executeJavaScript('innerWidth');
      const until = Date.now() + ms;
      const frames: string[] = [];
      while (Date.now() < until) {
        // A page between two documents has no picture to give for a moment.
        const image = await contents.capturePage().catch(() => null);
        if (image && !image.isEmpty())
          frames.push(image.resize({ width }).toPNG().toString('base64'));
      }
      return frames;
    },
    [address, ms] as const,
  );
  await step();
  return filming;
}

test('Claude’s pointer rests where it last was between steps, and the next step sets out from there', async () => {
  mkdirSync(review, { recursive: true });
  const address = `${site.origin}/next?resting`;
  const opened = await browser.claude('open', { url: address, newTab: true });
  const mine = /^Tab (\S+)/.exec(opened.text)![1]!;
  await browser.user('select', mine);
  // A page of one colour, all of it a button that counts its clicks, whatever clicks it.
  const lay = async (background: string, text: string) =>
    Number(
      (
        await browser.run(
          `return await page.evaluate(([background, text]) => {
             document.body.style.cssText = 'margin:0;height:100vh;font:15px/1.5 system-ui;color:' + (background === '#fff' ? '#222' : '#ddd') + ';background:' + background;
             document.body.innerHTML = '<p style="position:absolute;left:24px;top:110px;width:80%">' + text + '</p><button id="under" style="position:absolute;inset:0;opacity:0" onclick="this.dataset.clicks = Number(this.dataset.clicks || 0) + 1"></button>';
             return innerWidth;
           }, ${JSON.stringify([background, text])});`,
          { tab: mine },
        )
      ).text.split('\n')[0],
    );
  const words =
    'Order 1042 is on its way. It left the warehouse this morning and should arrive on Thursday. Track it from the link in your email.';
  const width = await lay('#fff', words);
  const from = { x: Math.round(width * 0.2), y: 140 };
  const to = { x: Math.round(width * 0.8), y: 140 };
  // The arrow, from its point; its name, beside it.
  const arrow = (at: { x: number; y: number }) => ({ x: at.x, y: at.y, width: 20, height: 20 });
  const name = (at: { x: number; y: number }) => ({
    x: at.x + 22,
    y: at.y + 21,
    width: 24,
    height: 12,
  });
  const around = (at: { x: number; y: number }) => ({
    x: at.x - 60,
    y: at.y - 50,
    width: 240,
    height: 110,
  });
  const clicks = async () =>
    Number(await browser.inTab(address, `document.getElementById('under').dataset.clicks || 0`));
  // What the page's own text gives of Claude's colour, before Claude's pointer is there: the edges of its letters
  // have some, more where the system draws text in coloured subpixels. Two more than that is none of Claude's.
  // The layout query above can return before the first frame with the new text.
  // Sampling the previous blank frame makes subpixel text look like a cursor.
  await browser.inTab(
    address,
    'new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))',
  );
  const plain = await seenByUser(address);
  const none = async (box: Box) => (await claudePixels(plain, box)) + 2;
  const textPictured = await claudePixels(
    picturesOf(await browser.claude('screenshot', { tab: mine }))[0]!,
    around(from),
  );

  // While the step works, the arrow and its name.
  const working = browser.run(`await page.mouse.click(${from.x}, ${from.y}); await sleep(1500);`, {
    tab: mine,
  });
  await expect
    .poll(async () => claudePixels(await seenByUser(address), name(from)), { timeout: 1400 })
    .toBeGreaterThan(20);
  await keepPicture('working-light', [await seenByUser(address)], around(from));
  await working;
  expect(await clicks()).toBe(1);
  // After it, and well after the time it once faded out in: the arrow rests where it clicked, its name gone.
  // Keep the observation past the old fade-out time: a pointer that disappears
  // together with the label would otherwise pass the first moment it is sampled.
  await sleep(1600);
  const nameLimit = await none(name(from));
  await expect
    .poll(async () => claudePixels(await seenByUser(address), name(from)))
    .toBeLessThanOrEqual(nameLimit);
  const resting = await seenByUser(address);
  expect(await claudePixels(resting, arrow(from))).toBeGreaterThan(15);
  expect(await claudePixels(resting, name(from))).toBeLessThanOrEqual(nameLimit);
  await keepPicture('resting-light', [resting], around(from));
  // It takes no click: the user's lands on the page beneath it.
  await browser.application.evaluate(
    ({ webContents }, [start, at]) => {
      const contents = webContents
        .getAllWebContents()
        .find((item) => item.getURL().startsWith(start))!;
      contents.sendInputEvent({ type: 'mouseMove', x: at.x + 4, y: at.y + 4 });
      contents.sendInputEvent({
        type: 'mouseDown',
        x: at.x + 4,
        y: at.y + 4,
        button: 'left',
        clickCount: 1,
      });
      contents.sendInputEvent({
        type: 'mouseUp',
        x: at.x + 4,
        y: at.y + 4,
        button: 'left',
        clickCount: 1,
      });
    },
    [address, from] as const,
  );
  await expect.poll(clicks).toBe(2);
  // Claude's pictures are without it.
  const look = await browser.claude('screenshot', { tab: mine });
  expect(await claudePixels(picturesOf(look)[0]!, around(from))).toBeLessThanOrEqual(
    textPictured + 2,
  );
  expect(await claudePixels(await seenByUser(address), arrow(from))).toBeGreaterThan(15);

  // The next step glides from where it rests: on the way, it is seen between the two places.
  const between = {
    x: Math.round(width * 0.35),
    y: from.y - 2,
    width: Math.round(width * 0.3),
    height: 22,
  };
  const glide = await filmOf(address, () =>
    browser.run(`await page.mouse.move(${to.x}, ${to.y}); await sleep(300);`, { tab: mine }),
  );
  const seen: number[] = [];
  for (const frame of glide) seen.push(await claudePixels(frame, between));
  const noneBetween = await none(between);
  expect(
    seen.some((count) => count > noneBetween),
    `${seen.join(' ')} (the page alone: ${noneBetween - 2})`,
  ).toBe(true);
  // A sheet of the frames, from the first that moved to the last.
  const band = {
    x: from.x - 30,
    y: from.y - 30,
    width: Math.min(to.x - from.x + 110, width - from.x + 30),
    height: 70,
  };
  await keepPicture('glide', glide.slice(0, 14), band);

  // Gone while the user has the browser; back at Claude's next step, where it was.
  await browser.user('takeover', true);
  const noneThere = await none(arrow(to));
  await expect
    .poll(async () => claudePixels(await seenByUser(address), arrow(to)))
    .toBeLessThanOrEqual(noneThere);
  await browser.user('takeover', false);
  await browser.claude('snapshot', { tab: mine, limit: 300 });
  await expect
    .poll(async () => claudePixels(await seenByUser(address), arrow(to)))
    .toBeGreaterThan(15);

  // A new document: drawn again where it was once the page is there, not brought in from a corner.
  const corner = { x: 0, y: 0, width: 60, height: 60 };
  const loading = await filmOf(
    address,
    () => browser.run(`await goto(${JSON.stringify(`${address}&again`)});`, { tab: mine }),
    1200,
  );
  // No frame has more of Claude's colour there than the page's own heading gives once it is loaded.
  const cornered: number[] = [];
  for (const frame of loading) cornered.push(await claudePixels(frame, corner));
  expect(Math.max(...cornered), cornered.join(' ')).toBeLessThanOrEqual(cornered.at(-1)! + 2);
  await expect
    .poll(async () => claudePixels(await seenByUser(`${address}&again`), arrow(to)))
    .toBeGreaterThan(15);

  // On a dark page, for the eye.
  await lay('#1e1e1e', words);
  await browser.run(`await page.mouse.click(${from.x}, ${from.y});`, { tab: mine });
  await sleep(1200);
  await keepPicture('resting-dark', [await seenByUser(address)], around(from));
});

test('the tab strip keeps the user’s tabs and Claude’s apart, each in its order', async () => {
  for (const tab of (await browser.state()).tabs) await browser.user('close', tab.id);
  await expect.poll(async () => (await browser.state()).tabs.length).toBe(0);
  await browser.user('setSite', second.origin, 'allow');
  const strip = page.getByRole('group', { name: '标签页', exact: true });
  const mine = strip.locator('.browser-tab-group.mine .browser-tab-title');
  const claudes = strip.locator('.browser-tab-group.claude');
  const claude = claudes.locator('.browser-tab-title');
  // The user's own two tabs: one on a site not opened to Claude, one on a site that is.
  await browser.user('open', `${third.origin}/`);
  const used = await browser.user<string>('open', `${site.origin}/`);
  await expect(mine).toHaveText(['Site Third', 'Site Panel']);
  await expect(claudes).toHaveCount(0);
  // Claude opens one, and uses one of the user's: both are Claude's, in the order they were opened.
  expect((await browser.claude('open', { url: `${second.origin}/`, newTab: true })).error).toBe(
    false,
  );
  expect((await browser.claude('snapshot', { tab: used })).error).toBe(false);
  await expect(mine).toHaveText(['Site Third']);
  await expect(claude).toHaveText(['Site Panel', 'Site Second']);
  await expect(claudes.locator('.browser-tab-mark')).toHaveAttribute('title', 'Claude 的标签页');
  // A tab the user opens is theirs, whichever tab is in view.
  await claudes.locator('.browser-tab').first().click();
  await newWebTab();
  await expect(mine).toHaveText(['Site Third', '新标签页']);
  await expect(claude).toHaveText(['Site Panel', 'Site Second']);
  // The tab Claude works on says so, in its group.
  const working = browser.run('await sleep(1500);', { tab: used });
  await expect(claudes.locator('.browser-tab.claude .browser-tab-title')).toHaveText('Site Panel');
  await working;

  // A strip with no room for all: the tabs narrow to their icons, each group keeps its place, and the one that
  // has too many scrolls. `+` stays in view after them; the panel's own buttons are where they were.
  const panelButtons = page.locator('.side-tabs > .grow ~ *');
  const placesOf = () =>
    panelButtons.evaluateAll((all) =>
      all.map((item) => Math.round(item.getBoundingClientRect().x)),
    );
  const places = await placesOf();
  expect(places).toHaveLength(3);
  const many: string[] = [];
  for (let count = 0; count < 24; count += 1) many.push(await browser.user<string>('open', ''));
  const head = page.locator('.side-tabs');
  const fits = async () => {
    const row = (await head.boundingBox())!;
    const group = (await claudes.boundingBox())!;
    expect(group.x + group.width).toBeLessThanOrEqual(row.x + row.width);
    const tabs = (await strip.boundingBox())!;
    const add = (await page.locator('.side-new-tab').boundingBox())!;
    expect(tabs.x + tabs.width).toBeLessThanOrEqual(add.x + 1);
    await expect(page.locator('.side-new-tab')).toBeInViewport({ ratio: 1 });
    for (const button of await panelButtons.all())
      await expect(button).toBeInViewport({ ratio: 1 });
    await expect(strip.locator('.browser-tab.active')).toBeInViewport({ ratio: 1 });
  };
  await expect.poll(placesOf).toEqual(places);
  await fits();
  expect((await claudes.boundingBox())!.width).toBeGreaterThan(60);
  expect(
    (await strip.locator('.browser-tab-group.mine .browser-tab').first().boundingBox())!.width,
  ).toBeLessThan(40);
  expect(
    await strip
      .locator('.browser-tab-group.mine')
      .evaluate((element) => element.scrollWidth > element.clientWidth),
  ).toBe(true);
  const pictures = resolve(screenshots, 'side-tabs');
  mkdirSync(pictures, { recursive: true });
  await page.screenshot({ path: resolve(pictures, 'many-tabs.png') });
  // The panel at its narrowest: still the files, the tab in view, `+` and the panel's buttons.
  const wide = (await head.boundingBox())!.width;
  const resizer = page.locator('.file-resizer');
  const dragTo = async (x: number) => {
    const from = (await resizer.boundingBox())!;
    await page.mouse.move(from.x + from.width / 2, from.y + 60);
    await page.mouse.down();
    await page.mouse.move(x, from.y + 60, { steps: 4 });
    await page.mouse.up();
  };
  const wideAt = (await resizer.boundingBox())!;
  await dragTo(wideAt.x + wide);
  await expect.poll(async () => Math.round((await head.boundingBox())!.width)).toBeLessThan(300);
  await fits();
  await expect(page.getByRole('tab', { name: '文件', exact: true })).toBeInViewport({ ratio: 1 });
  await page.screenshot({ path: resolve(pictures, 'many-tabs-narrow.png') });
  for (const id of many) await browser.user('close', id);
  await page.screenshot({ path: resolve(pictures, 'few-tabs-narrow.png') });
  await dragTo(wideAt.x + wideAt.width / 2);
  await expect
    .poll(async () => Math.round((await head.boundingBox())!.width))
    .toBe(Math.round(wide));
  await expect(mine).toHaveText(['Site Third', '新标签页']);

  // Closed from Claude's group, the tab beside it in that group is shown; from the user's, one of theirs.
  // (Where the strip is narrow a tab shows its icon alone: it is clicked as a whole.)
  await claudes.locator('.browser-tab').last().click();
  await expect.poll(async () => (await activeTab()).url).toBe(`${second.origin}/`);
  await strip.locator('.browser-tab-group.claude .browser-tab-close').last().click();
  await expect(claude).toHaveText(['Site Panel']);
  await expect.poll(async () => (await activeTab()).id).toBe(used);
  await strip.locator('.browser-tab-group.mine .browser-tab').last().click();
  await strip.locator('.browser-tab-group.mine .browser-tab-close').last().click();
  await expect(mine).toHaveText(['Site Third']);
  await expect.poll(async () => (await activeTab()).url).toBe(`${third.origin}/`);

  // The user takes Claude's tab to a site not opened to Claude: it is the user's again, and stays so when
  // Claude is refused it.
  await browser.user('navigate', used, `${third.origin}/next`);
  await expect(claudes).toHaveCount(0);
  await expect(mine).toHaveText(['Site Third', 'Site Third']);
  const refused = browser.claude('snapshot', { tab: used });
  await browser.asked('site');
  const ask = page.locator('.browser-notice.ask');
  await ask.getByTitle('这次不允许').click();
  expect((await refused).error).toBe(true);
  await expect(claudes).toHaveCount(0);
});

test('the tab strip is one stop of the keyboard: the arrows go across both groups, Delete closes', async () => {
  for (const tab of (await browser.state()).tabs) await browser.user('close', tab.id);
  await expect.poll(async () => (await browser.state()).tabs.length).toBe(0);
  const one = await browser.user<string>('open', `${site.origin}/`);
  const two = await browser.user<string>('open', `${site.origin}/next`);
  const opened = await browser.claude('open', { url: `${second.origin}/`, newTab: true });
  const claudes = /^Tab (\S+)/.exec(opened.text)![1]!;
  await browser.user('select', two);
  const active = async () => (await browser.state()).active;
  await expect.poll(active).toBe(two);
  // Two lists of pages, the user's and Claude's, after the panel's own; the button for a new tab is in none.
  const strip = page.getByRole('group', { name: '标签页', exact: true });
  await expect(strip.getByRole('tablist', { name: '你的标签页' }).getByRole('tab')).toHaveCount(2);
  await expect(
    strip.getByRole('tablist', { name: 'Claude 的标签页' }).getByRole('tab'),
  ).toHaveCount(1);
  await expect(page.getByRole('tablist').locator('.side-new-tab')).toHaveCount(0);
  // One stop of the Tab key: the tab in view. The ✕ of each tab is not one.
  await expect(strip.locator('[tabindex="0"]')).toHaveCount(1);
  const selected = strip.getByRole('tab', { selected: true });
  await expect(selected).toHaveAttribute('tabindex', '0');
  await expect(strip.locator('.browser-tab-close[tabindex="-1"]')).toHaveCount(3);

  const window = await browser.application.browserWindow(page);
  await window.evaluate((shown) => shown.webContents.focus());
  await selected.focus();
  // From the user's last tab to Claude's first, round past the end to the panel's first tab, the files, and back.
  const files = strip.getByRole('tab', { name: '文件', exact: true });
  for (const [key, to] of [
    ['ArrowRight', claudes],
    ['ArrowRight', 'files'],
    ['ArrowLeft', claudes],
    ['Home', 'files'],
    ['End', claudes],
    ['ArrowLeft', two],
  ] as const) {
    await page.keyboard.press(key);
    const tab = to === 'files' ? files : strip.locator(`[data-tab="${to}"]`);
    if (to === 'files') await expect(page.locator('.browser-panel')).toHaveCount(0);
    else await expect.poll(active).toBe(to);
    await expect(tab).toBeFocused();
    await expect(tab).toHaveAttribute('tabindex', '0');
  }
  // Delete closes the tab, and the keyboard goes on with the one shown in its place.
  await page.keyboard.press('Delete');
  await expect
    .poll(async () => (await browser.state()).tabs.map((tab: any) => tab.id))
    .toEqual([one, claudes]);
  await expect(selected).toBeFocused();
  await expect(strip.locator('[tabindex="0"]')).toHaveCount(1);
});

test('a dialog of the window opened after it was put in the page still has the page give way', async () => {
  await expect(page.locator('.browser-frozen')).toHaveCount(0);
  // The page loaded and the panel still: nothing else in the window changes meanwhile.
  await expect.poll(async () => (await activeTab()).loading).toBe(false);
  await sleep(1000);
  // Put in the page, and opened only once the panel has looked for a dialog open.
  await page.evaluate(async () => {
    const dialog = document.createElement('dialog');
    dialog.id = 'late-dialog';
    dialog.textContent = 'Late';
    document.body.append(dialog);
    for (let frame = 0; frame < 3; frame += 1)
      await new Promise((done) => requestAnimationFrame(done));
    dialog.showModal();
  });
  await expect(page.locator('.browser-frozen')).toBeVisible();
  await page.evaluate(() => document.getElementById('late-dialog')!.remove());
  await expect(page.locator('.browser-frozen')).toHaveCount(0);
});

test('bringing sign-ins over says what went wrong, and does not wait on', async () => {
  // The main process made to fail the calls of the import (`importFake`, by name), the rest answered as ever.
  // The window's bridge is frozen, so this is done where the calls are answered. (`_invokeHandlers` is
  // Electron's own map of what ipcMain.handle was given: the only way to the handler the program set.)
  const fake = (calls: 'sources' | 'read' | null) =>
    browser.application.evaluate(({ ipcMain }, calls) => {
      type Handler = (event: unknown, method: string, ...args: unknown[]) => unknown;
      const scope = globalThis as unknown as {
        realBrowserCall?: Handler;
        importFake?: string | null;
      };
      if (!scope.realBrowserCall) {
        scope.realBrowserCall = (
          ipcMain as unknown as { _invokeHandlers: Map<string, Handler> }
        )._invokeHandlers.get('browser:call')!;
        ipcMain.removeHandler('browser:call');
        ipcMain.handle('browser:call', (event, method: string, ...args: unknown[]) => {
          if (scope.importFake === 'sources' && method === 'importSources')
            throw new Error('Not listed');
          if (scope.importFake === 'read' && method === 'importSources')
            return [{ id: 'chrome', name: 'Chrome', on: true }];
          if (scope.importFake === 'read' && method === 'importRead') throw new Error('Not read');
          return scope.realBrowserCall!(event, method, ...args);
        });
      }
      scope.importFake = calls;
    }, calls);
  await fake('sources');
  try {
    await page.locator('.browser-toolbar').getByTitle('更多').click();
    await menuItem('站点与数据').click();
    const dialog = page.getByRole('dialog');
    await dialog.getByRole('button', { name: '导入登录状态' }).click();
    // The browsers to bring them from could not be listed: there is none.
    await expect(dialog).toContainText('这台电脑上没有找到 Chrome');
    await dialog.getByRole('button', { name: '站点与数据' }).click();
    await fake('read');
    await dialog.getByRole('button', { name: '导入登录状态' }).click();
    await dialog.getByRole('button', { name: '连接', exact: true }).click();
    // The reading failed: said so, and not waited on.
    await expect(dialog).toContainText('Chrome 没有允许这次连接');
    await expect(dialog.locator('.browser-spinner')).toHaveCount(0);
    await expect(dialog.getByRole('button', { name: '连接', exact: true })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
  } finally {
    await fake(null);
  }
});

test('the settings page: each switch and choice is the browser’s setting', async () => {
  await page.locator('.browser-toolbar').getByTitle('更多').click();
  await menuItem('浏览器设置').click();
  const settings = page
    .locator('.settings-page, main')
    .filter({ hasText: '这台电脑上，这个服务端连接的浏览器' })
    .last();
  await expect(settings).toBeVisible();
  const setting = async () => (await browser.state()).settings;

  // What Claude may do.
  const local = settings.getByRole('switch', { name: '本机地址直接允许' });
  await expect(local).toHaveAttribute('aria-checked', 'false');
  await local.click();
  await expect.poll(async () => (await browser.user<any>('sites')).local).toBe(true);
  const fresh = settings.getByRole('radiogroup', { name: '新站点' });
  await fresh.getByRole('radio', { name: '允许' }).click();
  await expect.poll(async () => (await browser.user<any>('sites')).default).toBe('allow');
  await fresh.getByRole('radio', { name: '询问' }).click();
  await expect.poll(async () => (await browser.user<any>('sites')).default).toBe('ask');
  await settings
    .getByRole('radiogroup', { name: '下载文件' })
    .getByRole('radio', { name: '禁止' })
    .click();
  await expect.poll(async () => (await setting()).agentDownloads).toBe('block');
  await settings
    .getByRole('radiogroup', { name: '上传文件' })
    .getByRole('radio', { name: '允许' })
    .click();
  await expect.poll(async () => (await setting()).agentUploads).toBe('allow');
  const full = settings.getByRole('switch', { name: '完整调试协议' });
  await expect(full).toHaveAttribute('aria-checked', 'false');
  await full.click();
  await expect.poll(async () => (await setting()).fullProtocol).toBe(true);
  await expect(full).toHaveAttribute('aria-checked', 'true');
  await full.click();
  await expect.poll(async () => (await setting()).fullProtocol).toBe(false);

  // The user's own.
  await settings
    .getByRole('radiogroup', { name: '搜索引擎' })
    .getByRole('radio', { name: 'DuckDuckGo' })
    .click();
  await expect.poll(async () => (await setting()).searchEngine).toBe('duckduckgo');
  const ask = settings.getByRole('switch', { name: '下载前询问保存位置' });
  await ask.click();
  await expect.poll(async () => (await setting()).downloadAsk).toBe(true);
  await expect(settings).toContainText('browser-panel-downloads');

  // The switch over all of it: off, the browser is not Claude's to use, and its permissions cannot be set.
  const agent = settings.getByRole('switch', { name: '允许 Claude 使用浏览器' });
  await expect(agent).toHaveAttribute('aria-checked', 'true');
  await agent.click();
  await expect.poll(async () => (await browser.state()).enabled).toBe(false);
  await expect(local).toBeDisabled();
  await expect(fresh.getByRole('radio', { name: '允许' })).toBeDisabled();
  const raw = await browser.application.evaluate(
    (_electron, body) =>
      (
        globalThis as unknown as { browserMcpForTests: (body: string) => Promise<string> }
      ).browserMcpForTests(body),
    JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  );
  expect(raw).toContain('not offered to Claude');
  await agent.click();
  await expect.poll(async () => (await browser.state()).enabled).toBe(true);
});

test('the tabs of the last run come back with their pages: the one in view at once, the others when looked at, one out of reach says so', async () => {
  test.setTimeout(120_000);
  await browser.close();
  // The tabs as the program keeps them for its next start: the first in view.
  const file = resolve(
    connectionDirectory(resolve('.local/ui-test/profile-browser-panel')),
    'browser/tabs.json',
  );
  const kept = JSON.parse(readFileSync(file, 'utf8'));
  writeFileSync(
    file,
    JSON.stringify({
      ...kept,
      tabs: [
        { url: `${site.origin}/next?restored`, title: 'Site Panel' },
        { url: `${second.origin}/?restored`, title: 'Site Second' },
        { url: 'http://127.0.0.1:9/', title: 'Out of reach' },
        { url: `${site.origin}/hang`, title: 'Slow' },
      ],
      active: 0,
    }),
  );
  browser = await startBrowser('profile-browser-panel', { keep: true });
  page = browser.window;
  const shown = await browser.application.browserWindow(page);
  await shown.evaluate((window) => window.showInactive());
  await browser.user('show');
  await expect(page.locator('.browser-panel')).toBeVisible();
  // Nothing clicked: the tab in view has its page, in the panel; the others have not been asked for theirs.
  await expect.poll(() => site.asked('/next?restored').length).toBe(1);
  await expect.poll(async () => (await activeTab())?.loading).toBe(false);
  expect((await activeTab()).url).toBe(`${site.origin}/next?restored`);
  await expect(page.locator('.browser-start')).toHaveCount(0);
  await expect(page.locator('.browser-message')).toHaveCount(0);
  const room = (await page.locator('.browser-stage').boundingBox())!;
  await expect
    .poll(async () =>
      shown.evaluate((window) =>
        window.contentView.children
          .map((view: { getBounds: () => Electron.Rectangle }) => view.getBounds())
          .filter((box: { width: number; height: number }) => box.width > 0 && box.height > 0),
      ),
    )
    .toContainEqual({
      x: Math.round(room.x),
      y: Math.round(room.y),
      width: Math.round(room.width),
      height: Math.round(room.height),
    });
  expect(await browser.inTab(`${site.origin}/next?restored`, 'document.title')).toBe('Site Panel');
  expect(second.asked('/?restored')).toHaveLength(0);
  // Another, when it is turned to.
  const tabs = page.getByRole('tablist', { name: '标签页' });
  await tabs.getByRole('tab', { name: 'Site Second' }).click();
  await expect.poll(() => second.asked('/?restored').length).toBe(1);
  await expect.poll(async () => (await activeTab())?.loading).toBe(false);
  await expect(page.locator('.browser-message')).toHaveCount(0);
  // One whose site does not answer: the page that says so, not an empty place.
  await tabs.getByRole('tab', { name: 'Out of reach' }).click();
  await expect(page.locator('.browser-message')).toContainText('打不开这个网页');
  // One still on its way says so while it comes: the tab's spinner, the bar's progress.
  await tabs.getByRole('tab', { name: 'Slow' }).click();
  await expect(page.locator('.browser-message')).toHaveCount(0);
  await expect(page.locator('.browser-progress.on')).toBeVisible();
  await expect(tabs.locator('.browser-tab.active .browser-spinner')).toBeVisible();
});
