import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { WebSocket } from 'ws';
import { PROTOCOL_VERSION } from '@cc-desk-tunnel/protocol';
import { connection, login, screenshots } from './helpers.ts';

const pictures = resolve(screenshots, 'memory');
mkdirSync(pictures, { recursive: true });

// Another of the user's computers as the service meets it: signed in, saying which it is, and sending what a client
// sends. It also stands for this window's computer reporting the Git remote of a project, which the desktop client
// does from its main process (proxy-bridge.mjs) and a page in a browser cannot.
async function computer(id: string, name: string) {
  const { serverUrl, token } = connection();
  const socket = new WebSocket(serverUrl);
  await new Promise((done) => socket.once('open', done));
  const ready = new Promise((done) =>
    socket.on('message', (raw) => {
      if (JSON.parse(String(raw)).type === 'ready') done(undefined);
    }),
  );
  socket.send(
    JSON.stringify({ type: 'auth', protocolVersion: PROTOCOL_VERSION, token, deviceName: name }),
  );
  socket.send(JSON.stringify({ type: 'device', id }));
  await ready;
  return {
    send: (message: object) => socket.send(JSON.stringify(message)),
    request: (message: object) =>
      socket.send(JSON.stringify({ requestId: randomUUID(), ...message })),
    close: () => {
      socket.send(JSON.stringify({ type: 'leave' }));
      socket.close();
    },
  };
}

// The picture of what is shown, in the light and the dark scheme.
async function shoot(page: Page, name: string, target: Page | Locator = page) {
  for (const scheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    await target.screenshot({ path: resolve(pictures, `${name}-${scheme}.png`) });
  }
  await page.emulateMedia({ colorScheme: 'light' });
}

// A project's heading in the sidebar. A path written in a CSS selector would need its backslashes escaped.
const heading = (page: Page, path: string) =>
  page.locator('.project-group h2').and(page.getByTitle(path, { exact: true }));
const openMemory = async (page: Page, path: string) => {
  await heading(page, path).click({ button: 'right' });
  await page.getByRole('menuitem', { name: /^记忆…/ }).click();
  return page.getByRole('dialog');
};

test('a project’s memory: its own, shared by repository, linked, unlinked, too long, and chosen for a session', async ({
  page,
}) => {
  test.setTimeout(90_000);
  await page.goto('/');
  await login(page);
  const here = await page.evaluate(() => localStorage.getItem('proxy-device')!);
  const add = async (path: string) => {
    await page.getByRole('button', { name: '添加项目', exact: true }).click();
    await page.getByLabel('本机项目目录').fill(path);
    await page.getByRole('button', { name: '添加', exact: true }).click();
    await expect(heading(page, path)).toBeVisible();
  };
  const app = 'D:\\work\\app';
  const notes = 'D:\\work\\notes';
  await add(app);
  await add(notes);

  // On its own: no remote known yet, a memory of its own.
  let dialog = await openMemory(page, app);
  await expect(dialog).toContainText('单独的记忆');
  await expect(dialog).toContainText('还没有这个文件夹的 Git 远端地址');
  await shoot(page, '1-alone', dialog);
  await dialog.getByRole('button', { name: '关闭' }).click();

  // The laptop has the same repository: once both computers report it, the two share a memory.
  const laptopId = randomUUID();
  const laptop = await computer(laptopId, 'laptop');
  laptop.request({ type: 'project.add', path: '/home/me/app' });
  laptop.request({ type: 'project.add', path: '/home/me/notes', name: 'notes' });
  laptop.send({
    type: 'project.remotes',
    remotes: [{ path: '/home/me/app', remote: 'git@github.com:me/app.git' }],
  });
  const desk = await computer(here, 'desk');
  desk.send({
    type: 'project.remotes',
    remotes: [{ path: app, remote: 'https://github.com/me/app' }],
  });
  await heading(page, app).click({ button: 'right' });
  await expect(page.getByRole('menuitem', { name: /^记忆…/ })).toContainText('共用');
  await shoot(page, '2-project-menu', page.getByRole('menu'));
  await page.getByRole('menuitem', { name: /^记忆…/ }).click();
  dialog = page.getByRole('dialog');
  await expect(dialog).toContainText('github.com/me/app');
  await expect(dialog).toContainText('和下面 1 个项目共用一份记忆');
  await expect(dialog.locator('.memory-members li')).toContainText('laptop · app');
  await expect(dialog.locator('.memory-reason')).toHaveText('同一仓库地址');
  await shoot(page, '2-shared-by-repository', dialog);

  // Unlinked: a memory of its own again, which the same repository no longer joins.
  await dialog.getByRole('button', { name: '取消关联' }).click();
  await expect(dialog).toContainText('单独的记忆');
  await expect(dialog).toContainText('你取消过它的关联');
  await shoot(page, '4-unlinked', dialog);
  await dialog.getByRole('button', { name: '关闭' }).click();

  // Linked by hand to a project of the laptop, which is away by then.
  laptop.close();
  dialog = await openMemory(page, notes);
  await dialog
    .getByLabel('关联到另一个项目的记忆')
    .selectOption({ label: 'notes — /home/me/notes' });
  await dialog.getByRole('button', { name: '关联', exact: true }).click();
  await expect(dialog.locator('.memory-reason')).toHaveText('手动关联');
  await expect(dialog.locator('.memory-members li')).toContainText('laptop · notes');
  await shoot(page, '3-linked-by-hand', dialog);
  await page.setViewportSize({ width: 420, height: 820 });
  await shoot(page, '3-linked-by-hand-narrow');
  await page.setViewportSize({ width: 1280, height: 900 });
  await dialog.getByRole('button', { name: '关闭' }).click();

  // An index longer than Claude Code reads: told, with a prompt to tidy it in a new session of the project.
  const projects = await new Promise<{ path: string; memory?: { group: string } }[]>((done) => {
    const { serverUrl, token } = connection();
    const socket = new WebSocket(serverUrl);
    socket.on('open', () =>
      socket.send(
        JSON.stringify({ type: 'auth', protocolVersion: PROTOCOL_VERSION, token, deviceName: 'x' }),
      ),
    );
    socket.on('message', (raw) => {
      const message = JSON.parse(String(raw));
      if (message.type !== 'ready') return;
      socket.close();
      done(message.projects);
    });
  });
  const shared = projects.find((project) => project.path === notes)!.memory!.group;
  writeFileSync(
    resolve('.local/ui-test/sessions/memory', shared, 'MEMORY.md'),
    Array.from({ length: 230 }, (_, index) => `- [记忆 ${index}](m${index}.md) — 一条`).join('\n'),
  );
  // The windows hear of it when the projects next change, as after a run.
  desk.request({
    type: 'project.rename',
    deviceId: laptopId,
    path: '/home/me/notes',
    name: 'notes',
  });
  await heading(page, notes).click({ button: 'right' });
  await expect(page.getByRole('menuitem', { name: /^记忆…/ })).toContainText('需整理');
  await page.getByRole('menuitem', { name: /^记忆…/ }).click();
  dialog = page.getByRole('dialog');
  await expect(dialog.locator('.memory-full')).toContainText('记忆索引太长了');
  await shoot(page, '5-index-too-long', dialog);
  await dialog.getByRole('button', { name: '新会话里试试' }).click();
  await expect(page.getByRole('textbox', { name: '消息' })).toHaveValue(/请整理这个项目的自动记忆/);
  await expect(page.locator('.composer-context')).toContainText('notes');

  // A session uses the memory of another project, chosen in its menu.
  const row = page.locator('.session-row.selected');
  await row.hover();
  await row.getByRole('button', { name: '会话操作', exact: true }).click();
  await page.getByRole('menuitem', { name: '使用其他项目的记忆…' }).click();
  dialog = page.getByRole('dialog');
  await expect(dialog.getByLabel('记忆')).toHaveValue('');
  await dialog.getByLabel('记忆').selectOption({ label: 'app — /home/me/app' });
  await shoot(page, '6-session-memory', dialog);
  await dialog.getByRole('button', { name: '保存', exact: true }).click();
  await expect(dialog).not.toBeVisible();
  await row.hover();
  await row.getByRole('button', { name: '会话操作', exact: true }).click();
  await expect(page.getByRole('menuitem', { name: /使用其他项目的记忆…/ })).toContainText('app');
  await page.keyboard.press('Escape');

  // The "?" of the dialog opens the help where it explains this, with its picture.
  dialog = await openMemory(page, app);
  await dialog.locator('.help-link').click();
  const section = page.locator('#help-shared');
  await expect(section).toBeInViewport();
  const figure = page.locator('.fig').filter({ hasText: '「app」的记忆' });
  await expect(figure).toBeVisible();
  await figure.scrollIntoViewIfNeeded();
  await shoot(page, '7-help-figure', figure);
  await shoot(page, '7-help-section');
  desk.close();
});

test('a project that starts sharing its memory by its repository is told once, and a link by hand is not', async ({
  page,
}) => {
  test.setTimeout(60_000);
  await page.goto('/');
  await login(page);
  const here = await page.evaluate(() => localStorage.getItem('proxy-device')!);
  const add = async (path: string) => {
    await page.getByRole('button', { name: '添加项目', exact: true }).click();
    await page.getByLabel('本机项目目录').fill(path);
    await page.getByRole('button', { name: '添加', exact: true }).click();
    await expect(heading(page, path)).toBeVisible();
  };
  const shop = 'D:\\work\\shop';
  const docs = 'D:\\work\\docs';
  await add(shop);
  await add(docs);
  const bell = page.locator('.notice-bell > button');
  const badge = page.locator('.notice-badge');

  // The NAS has the same repository; once this computer reports it too, the two share a memory and the bell says so.
  const nas = await computer(randomUUID(), 'nas');
  nas.request({ type: 'project.add', path: '/srv/shop' });
  nas.send({
    type: 'project.remotes',
    remotes: [{ path: '/srv/shop', remote: 'git@github.com:me/shop.git' }],
  });
  const desk = await computer(here, 'desk');
  desk.send({
    type: 'project.remotes',
    remotes: [{ path: shop, remote: 'https://github.com/me/shop' }],
  });
  await expect(badge).toHaveText('1');
  await bell.click();
  const notice = page.locator('.notice-list .notice');
  await expect(notice).toHaveCount(1);
  await expect(notice).toContainText('「shop」开始和别的项目共用记忆');
  await expect(notice).toContainText('和 nas · shop 是同一仓库地址');
  await expect(notice).toContainText('记忆');
  await shoot(page, '8-shared-notice');

  // The notice opens the project's memory, where it can be undone.
  await notice.click();
  let dialog = page.getByRole('dialog');
  await expect(dialog).toContainText('「shop」的记忆');
  await expect(dialog.locator('.memory-reason')).toHaveText('同一仓库地址');
  await expect(dialog.getByRole('button', { name: '取消关联' })).toBeVisible();
  await dialog.getByRole('button', { name: '关闭' }).click();

  // Told once: a later window of the same connection does not say it again.
  await page.reload();
  await login(page);
  await expect(heading(page, shop)).toBeVisible();
  await expect(badge).toHaveCount(0);

  // A link the user makes is no news.
  dialog = await openMemory(page, docs);
  await dialog.getByLabel('关联到另一个项目的记忆').selectOption({ label: 'shop — /srv/shop' });
  await dialog.getByRole('button', { name: '关联', exact: true }).click();
  await expect(dialog.locator('.memory-reason').first()).toHaveText('手动关联');
  await dialog.getByRole('button', { name: '关闭' }).click();
  await expect(badge).toHaveCount(0);
  nas.close();
  desk.close();
});
