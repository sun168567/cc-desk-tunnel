import { test, expect, _electron } from '@playwright/test';
import type { Page } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFileSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { PROTOCOL_VERSION } from '@cc-desk-tunnel/protocol';
import type { Session } from '@cc-desk-tunnel/protocol';
import {
  connectionArgs,
  signInWindow,
  createSession,
  expandActivity,
  login,
  screenshots,
  search,
  send,
  sessionAction,
  settled,
} from './helpers.ts';

const shot = (page: Page, name: string) =>
  page.screenshot({ path: resolve(screenshots, 'redesign', `${name}.png`) });
const project = 'D:\\工作\\中文项目';

test('archiving unpins a session and opens the latest archive read-only', async ({ page }) => {
  await page.goto('/');
  await login(page);
  const title = await createSession(page, '归档项目');
  const toggle = page.getByRole('button', { name: '已归档会话', exact: true });
  const addProject = page.getByRole('button', { name: '添加项目', exact: true });
  const selected = page.locator('.session-row.selected strong');
  const input = page.getByRole('textbox', { name: '消息', exact: true });
  await page.getByRole('button', { name: `新建会话 · ${project}`, exact: true }).click();
  await expect(selected).toHaveText('新会话');
  await sessionAction(page, '置顶');
  await expect(page.locator('.list-heading').first()).toHaveText('置顶');
  await sessionAction(page, '归档');
  await expect(selected).toHaveText(title);
  await expect(page.locator('.list-heading').filter({ hasText: '置顶' })).toHaveCount(0);
  await expect(toggle.locator('.notice-badge')).toHaveCount(0);
  await sessionAction(page, '归档');
  await expect(page.locator('.session-row').filter({ hasText: title })).toHaveCount(0);
  await expect(toggle.locator('.notice-badge')).toHaveCount(0);
  await toggle.click();
  await expect(page.getByRole('button', { name: '未归档会话', exact: true })).toBeVisible();
  await expect(page.locator('.archive-mode-bar')).toContainText('已归档 2 条');
  await expect(addProject).toBeHidden();
  await expect(page.locator('.archive-scope-pills button')).toHaveText([
    '全部',
    '这台电脑',
    '其他电脑',
  ]);
  await expect(page.locator('.project-group h2')).toContainText('中文项目');
  await expect(page.locator('.project-group .session-select strong')).toHaveText([title, '新会话']);
  await expect(selected).toHaveText(title);
  await page.locator('.archive-scope-pills').getByText('其他电脑').click();
  await expect(page.locator('.session-row')).toHaveCount(0);
  await page.locator('.archive-scope-pills').getByText('这台电脑').click();
  await expect(selected).toHaveText(title);
  await expect(input).toHaveCount(0);
  await expect(page.locator('.archived-gate')).toContainText('此会话已归档，暂不可发送消息');
  await expect(page.locator('.archived-gate small')).toHaveText(/归档于 .*\d+:\d+/);
  await page.getByRole('button', { name: '取消归档并继续' }).click();
  await expect(input).toBeEnabled();
  await expect(toggle).toHaveAttribute('aria-pressed', 'false');
  await expect(addProject).toBeVisible();
  await expect(selected).toHaveText(title);
  await toggle.click();
  await expect(page.locator('.archive-mode-bar')).toContainText('已归档 1 条');
  const row = page.locator('.session-row.selected');
  await row.hover();
  await row.getByRole('button', { name: '取消归档', exact: true }).click();
  await expect(toggle.locator('.notice-badge')).toHaveCount(0);
  await expect(page.locator('.project-group .session-row.selected strong')).toHaveText('新会话');
  await expect(page.locator('.list-heading').filter({ hasText: '置顶' })).toHaveCount(0);
});

test('leaving the archive restores the active session below the first row', async ({ page }) => {
  await page.goto('/');
  await login(page);
  const title = await createSession(page, '返回原会话');
  const add = page.getByRole('button', { name: `新建会话 · ${project}`, exact: true });
  await add.click();
  await expect(page.locator('.session-row.selected strong')).toHaveText('新会话');
  await sessionAction(page, '归档');
  await add.click();
  const rows = page.locator('.project-group .session-select');
  await expect(rows.nth(1)).toContainText(title);
  await rows.nth(1).click();
  await page.locator('.archive-toggle').click();
  await expect(page.locator('.archived-gate')).toBeVisible();
  await page.getByRole('button', { name: '未归档会话', exact: true }).click();
  await expect(page.locator('.session-row.selected strong')).toHaveText(title);
});

test('search carries the query into archived sessions and back', async ({ page }) => {
  await page.goto('/');
  await login(page);
  const title = await createSession(page, '跨归档搜索');
  await sessionAction(page, '归档');
  await page.getByRole('button', { name: `新建会话 · ${project}`, exact: true }).click();
  await expect(page.locator('.titlebar h1')).toHaveText('新会话');
  await search(page, title);
  await page.getByRole('button', { name: '已归档中另有 1 条匹配 → 查看' }).click();
  await expect(page.getByLabel('搜索会话')).toHaveValue(title);
  await expect(page.locator('.session-row.selected strong')).toHaveText(title);
  await page.getByRole('button', { name: '未归档会话', exact: true }).click();
  await expect(page.locator('.search-archived-hint')).toBeVisible();
  await expect(page.locator('.titlebar h1')).toHaveText('新会话');
  await expect(page.locator('.archived-gate')).toHaveCount(0);
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.setViewportSize({ width: 320, height: 720 });
  await page.getByRole('button', { name: '展开会话列表', exact: true }).click();
  await expect(page.locator('.archive-toggle')).toBeInViewport();
  expect(
    await page
      .locator('.sidebar-brand .brand')
      .evaluate((el) => el.scrollWidth <= el.clientWidth && el.scrollHeight <= el.clientHeight),
  ).toBe(true);
  await page.locator('.search-archived-hint').click();
  const archived = page.locator('.session-row.selected .session-select');
  await expect(archived).toBeInViewport();
  await page.locator('.archive-mode-bar button').click();
  await expect(page.locator('.archive-toggle')).toBeInViewport();
  await page.locator('.archive-toggle').click();
  await expect(archived).toBeInViewport();
  await expect(archived).toContainText(title);
  await archived.click();
  await expect(page.getByRole('button', { name: '展开会话列表', exact: true })).toBeVisible();
  await expect(page.locator('.archived-gate')).toBeInViewport();
  await page.getByRole('button', { name: '取消归档并继续' }).click();
  await expect(page.getByRole('textbox', { name: '消息', exact: true })).toBeEnabled();
});

test('a scheduled task keeps its archived target but sends no commands when due', async ({
  page,
}) => {
  const commands: string[] = [];
  page.on('websocket', (socket) =>
    socket.on('framesent', ({ payload }) => {
      const type = JSON.parse(String(payload)).type;
      if (type === 'session.configure' || type === 'message.send') commands.push(type);
    }),
  );
  await page.clock.install();
  await page.goto('/');
  await login(page);
  const title = await createSession(page, '归档定时任务');
  const tasks = page.getByRole('button', { name: '定时任务', exact: true });
  const create = page.getByRole('button', { name: '新建任务', exact: true }).first();
  const target = page.getByLabel('目标会话');
  await tasks.click();
  await create.click();
  await page.getByLabel('任务名称').fill(title);
  await page.getByLabel('提示词').fill('检查项目状态');
  await page.getByLabel('重复规则').selectOption('once');
  await target.selectOption({ label: `${title} · 中文项目` });
  await page.getByLabel('任务推理强度').selectOption('low');
  await page.getByRole('button', { name: '保存任务', exact: true }).click();
  const row = page.locator('.schedule-row');
  await expect(row).toContainText('下次');
  await page.getByRole('button', { name: '会话', exact: true }).click();
  await sessionAction(page, '归档');
  await expect(page.locator('.archive-toggle .notice-badge')).toHaveCount(0);
  await tasks.click();
  await expect(row).toContainText(`${title}（已归档）`);
  await page.getByRole('button', { name: `编辑 ${title}`, exact: true }).click();
  await expect(target.locator('option:checked')).toHaveText(`${title}（已归档）`);
  await create.click();
  await expect(target.locator('option').filter({ hasText: title })).toHaveCount(0);
  await page.clock.fastForward('01:01:00');
  await expect(row).toContainText('目标会话已归档，请先取消归档。');
  expect(commands).toEqual([]);
});

test('a menu longer than the window scrolls inside it', async ({ page }) => {
  await page.goto('/');
  await login(page);
  await createSession(page, '很多项目');
  for (let index = 1; index <= 8; index++) {
    await page.getByRole('button', { name: '添加项目', exact: true }).click();
    await page.getByLabel('本机项目目录').fill(`D:\\工作\\项目${index}`);
    await page.getByRole('button', { name: '添加', exact: true }).click();
  }
  await page.setViewportSize({ width: 1000, height: 420 });
  await page.getByRole('button', { name: '会话所在的项目', exact: true }).click();
  const menu = page.getByRole('menu', { name: '会话所在的项目', exact: true });
  const box = (await menu.boundingBox())!;
  expect(box.y).toBeGreaterThanOrEqual(0);
  expect(box.y + box.height).toBeLessThanOrEqual(420);
  expect(await menu.evaluate((node) => node.scrollHeight > node.clientHeight)).toBe(true);
  const last = page.getByRole('menuitem', { name: '其他文件夹…', exact: true });
  await last.scrollIntoViewIfNeeded();
  await expect(last).toBeInViewport();
});

test('pages, side column, menus, pins, export, settings and the notice list', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto('/');
  await login(page);
  const title = await createSession(page, '改版');
  await send(page, '梳理当前项目');
  await settled(page);
  await expect(page.locator('.composer-context')).toContainText('中文项目');
  await shot(page, '01-会话');

  // A pinned session moves under its own heading; a project gets a local name and a pin of its own.
  const row = page.locator('.session-row.selected');
  await row.hover();
  await row.getByRole('button', { name: '置顶', exact: true }).click();
  await expect(page.locator('.list-heading').first()).toHaveText('置顶');
  await page.getByRole('button', { name: `项目操作 · ${project}`, exact: true }).click();
  await shot(page, '02-项目菜单');
  await page.getByRole('menuitem', { name: '修改显示名称', exact: true }).click();
  await page.getByRole('dialog').getByLabel('显示名称').fill('我的项目');
  await page.getByRole('dialog').getByRole('button', { name: '保存', exact: true }).click();
  const group = page.locator('.project-group > h2').filter({ hasText: '我的项目' });
  await expect(group).toHaveAttribute('title', project);
  await expect(page.locator('.composer-context')).toContainText('我的项目');
  await group.click({ button: 'right' });
  await page.getByRole('menuitem', { name: '置顶', exact: true }).click();
  await expect(group.locator('.pin-mark')).toBeVisible();
  // Removed, the project leaves the list and its session is a plain one where it is; the folder added again, the
  // session is back in it, under the folder's own name.
  await group.click({ button: 'right' });
  await page.getByRole('menuitem', { name: '移除项目', exact: true }).click();
  await expect(page.locator('.project-group > h2').filter({ hasText: '我的项目' })).toHaveCount(0);
  await expect(page.locator('.composer-context')).toContainText('普通会话');
  await page.getByRole('button', { name: '添加项目', exact: true }).click();
  await page.getByLabel('本机项目目录').fill(project);
  await page.getByRole('button', { name: '添加', exact: true }).click();
  await expect(
    page.locator(`.project-group > h2[title="${project.replaceAll('\\', '\\\\')}"]`),
  ).toHaveCount(1);
  await expect(page.locator('.composer-context')).toContainText('中文项目');

  // The whole session leaves as one Markdown file.
  await row.hover();
  await row.getByRole('button', { name: '会话操作', exact: true }).click();
  await shot(page, '03-会话菜单');
  await page.getByRole('menuitem', { name: '导出 Markdown', exact: true }).click();
  const choices = page.getByRole('dialog');
  await expect(choices.getByRole('button', { name: '全部步骤', exact: true })).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await shot(page, '03b-导出选项');
  const download = page.waitForEvent('download');
  await choices.getByRole('button', { name: '导出', exact: true }).click();
  const file = await download;
  expect(file.suggestedFilename()).toBe(`${title}.md`);
  const text = readFileSync(await file.path(), 'utf8');
  expect(text).toContain(`# ${title}`);
  expect(text).toContain('梳理当前项目');
  expect(text).toContain('离线模拟回复');
  // Only what was said, of the last turn; the choice is kept for the next export.
  await row.hover();
  await row.getByRole('button', { name: '会话操作', exact: true }).click();
  await page.getByRole('menuitem', { name: '导出 Markdown', exact: true }).click();
  await choices.getByRole('button', { name: '只有问答', exact: true }).click();
  await choices.getByRole('button', { name: '最近', exact: true }).click();
  await choices.getByRole('spinbutton', { name: '轮数' }).fill('1');
  const brief = page.waitForEvent('download');
  await choices.getByRole('button', { name: '导出', exact: true }).click();
  const short = readFileSync(await (await brief).path(), 'utf8');
  expect(short).toContain('离线模拟回复');
  expect(short).not.toContain('<details>');
  await row.hover();
  await row.getByRole('button', { name: '会话操作', exact: true }).click();
  await page.getByRole('menuitem', { name: '导出 Markdown', exact: true }).click();
  await expect(choices.getByRole('button', { name: '只有问答', exact: true })).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await expect(choices.getByRole('spinbutton', { name: '轮数' })).toHaveValue('1');
  await choices.getByRole('button', { name: '取消', exact: true }).click();

  // The title bar: menus, and the way back and forward through the places visited.
  await page.getByRole('button', { name: '文件', exact: true }).click();
  await shot(page, '04-文件菜单');
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: '视图', exact: true }).click();
  await page.getByRole('menuitemradio', { name: '定时任务', exact: true }).click();
  await expect(page.getByRole('heading', { name: '安排任务', exact: true })).toBeVisible();
  await shot(page, '05-定时任务');
  await page.getByRole('button', { name: '新建任务', exact: true }).first().click();
  await shot(page, '06-定时任务-编辑');
  await page.getByRole('button', { name: '后退', exact: true }).click();
  await expect(page.locator('.titlebar h1')).toHaveText(title);
  await page.getByRole('button', { name: '前进', exact: true }).click();
  await expect(page.locator('.titlebar h1')).toHaveText('定时任务');
  await page.keyboard.press('Control+b');
  await expect(page.locator('.sidebar')).toBeHidden();
  await page.keyboard.press('Control+b');
  await expect(page.locator('.sidebar')).toBeVisible();

  // Settings: reached from the rail's menu, sorted into sections, searchable, kept on this computer.
  await page.getByRole('button', { name: '设置与账号', exact: true }).click();
  await shot(page, '07-设置菜单');
  await page.getByRole('menuitem', { name: '设置', exact: true }).click();
  const sections = page.getByRole('navigation', { name: '设置分类' });
  // Grouped by where they are kept; the service's own need a service that keeps them.
  await expect(page.locator('.sidebar .list-heading')).toHaveText([
    '本机',
    '服务端',
    'Claude Code',
    '其他',
  ]);
  for (const [name, heading] of [
    ['常规', '常规'],
    ['外观', '外观'],
    ['通知', '通知'],
    ['快捷键', '快捷键'],
    ['账号与额度', '账号与额度'],
    ['CLI 设置', 'CLI 设置'],
    ['全局说明', '全局说明'],
    ['关于与更新', '关于与更新'],
  ]) {
    await sections.getByRole('button', { name, exact: true }).click();
    await expect(
      page.locator('.workspace').getByRole('heading', { level: 1, name: heading, exact: true }),
    ).toBeVisible();
    await shot(page, `08-设置-${name}`);
  }
  // Shortcuts can be changed, refuse a combination already in use, and can all be turned off.
  await sections.getByRole('button', { name: '快捷键', exact: true }).click();
  const side = page.getByRole('button', { name: '修改快捷键：收起或展开侧栏', exact: true });
  await expect(side).toHaveText('Ctrl+B');
  await side.click();
  await page.keyboard.press('Control+Shift+KeyL');
  await expect(side).toHaveText('Ctrl+Shift+L');
  await expect(page.locator('.sidebar')).toBeVisible();
  await page.keyboard.press('Control+b');
  await expect(page.locator('.sidebar')).toBeVisible();
  await page.keyboard.press('Control+Shift+KeyL');
  await expect(page.locator('.sidebar')).toBeHidden();
  await page.keyboard.press('Control+Shift+KeyL');
  const create = page.getByRole('button', { name: '修改快捷键：新建会话', exact: true });
  await create.click();
  await page.keyboard.press('KeyK');
  await expect(page.getByRole('alert')).toContainText('妨碍正常输入');
  await page.keyboard.press('Control+Shift+KeyL');
  await expect(page.getByRole('alert')).toContainText('已被“收起或展开侧栏”使用');
  await expect(page.locator('.sidebar')).toBeVisible();
  await page.keyboard.press('Backspace');
  await expect(create).toHaveText('未设置');
  await page.getByRole('button', { name: '文件', exact: true }).click();
  await expect(page.getByRole('menuitem', { name: '新建会话', exact: true })).not.toContainText(
    'Ctrl',
  );
  await page.keyboard.press('Escape');
  await page.getByRole('switch', { name: '启用快捷键', exact: true }).click();
  await page.keyboard.press('Control+Shift+KeyL');
  await expect(page.locator('.sidebar')).toBeVisible();
  await expect(side).toBeDisabled();
  await page.getByRole('switch', { name: '启用快捷键', exact: true }).click();
  await page.getByRole('button', { name: '恢复默认组合键', exact: true }).click();
  await expect(side).toHaveText('Ctrl+B');
  await expect(create).toHaveText('Ctrl+N');
  await page.getByLabel('搜索设置').fill('提示音');
  await expect(sections.getByRole('button')).toHaveText(['通知']);
  await sections.getByRole('button', { name: '通知', exact: true }).click();
  const done = page.getByRole('switch', { name: '任务完成', exact: true });
  await expect(done).toBeChecked();
  await done.click();
  await expect(done).not.toBeChecked();
  expect(await page.evaluate(() => JSON.parse(localStorage['proxy-prefs']).notify.done)).toBe(
    false,
  );
  await done.click();

  // With the window out of sight, a run that waits for an answer and one that ends are both noted.
  await page.getByRole('button', { name: '会话', exact: true }).click();
  await page.evaluate(() => {
    document.hasFocus = () => false;
  });
  await send(page, '检查目录', 'tool');
  const bell = page.getByRole('button', { name: /^通知/ });
  await expect(bell).toHaveAccessibleName('通知（1 条未读）');
  await page.getByRole('button', { name: '允许', exact: true }).click();
  await settled(page);
  await expect(bell).toHaveAccessibleName('通知（2 条未读）');
  // Back in front, the session on screen has shown what its notices say: they stay in the list, read.
  await page.evaluate(() => {
    document.hasFocus = () => true;
    window.dispatchEvent(new Event('focus'));
  });
  await expect(bell).toHaveAccessibleName('通知');
  await bell.click();
  const notices = page.getByRole('dialog', { name: '通知' });
  await expect(notices.locator('.notice strong')).toHaveText(['任务完成', '等待审批']);
  await expect(notices.locator('.notice').first()).toContainText(title);
  await shot(page, '09-通知列表');
  await notices.locator('.notice').first().click();
  await expect(notices).toHaveCount(0);
  await expect(bell).toHaveAccessibleName('通知');

  // Muted from the list, the session says so beside its name and a run of it notes nothing more.
  await page.evaluate(() => {
    document.hasFocus = () => false;
  });
  await send(page, '检查目录', 'tool');
  await expect(bell).toHaveAccessibleName('通知（1 条未读）');
  await bell.click();
  await notices.locator('.notice-row').first().hover();
  await notices.getByRole('button', { name: '此会话免打扰', exact: true }).click();
  await expect(notices.locator('.notice')).toHaveCount(0);
  const mark = page.locator('.session-row.selected .session-muted');
  await expect(mark).toBeVisible();
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: '允许', exact: true }).click();
  await settled(page);
  await expect(bell).toHaveAccessibleName('通知');
  await page.evaluate(() => {
    document.hasFocus = () => true;
    window.dispatchEvent(new Event('focus'));
  });
  // Heard again from the session's menu.
  await sessionAction(page, '取消免打扰');
  await expect(mark).toHaveCount(0);

  // The same window, narrow.
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.locator('.sidebar')).toBeHidden();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await shot(page, '10-窄屏');
  await page.getByRole('button', { name: '展开会话列表', exact: true }).click();
  await shot(page, '11-窄屏-侧栏');
  await page.setViewportSize({ width: 1280, height: 900 });
  await sessionAction(page, '删除');
  await page.getByRole('dialog').getByRole('button', { name: '删除', exact: true }).click();
  expect(errors).toEqual([]);
});

test('a project lists its latest five sessions until it is listed in full', async ({ page }) => {
  await page.goto('/');
  await login(page);
  const folder = `D:\\工作\\多会话 ${Date.now()}`;
  await page.getByRole('button', { name: '添加项目', exact: true }).click();
  await page.getByLabel('本机项目目录').fill(folder);
  await page.getByRole('button', { name: '添加', exact: true }).click();
  const group = page.locator('.project-group').filter({
    has: page.locator(`h2[title="${folder.replaceAll('\\', '\\\\')}"]`),
  });
  const rows = group.locator('.session-row');
  for (let count = 1; count <= 12; count++) {
    await page.getByRole('button', { name: `新建会话 · ${folder}`, exact: true }).click();
    await expect(page.getByRole('textbox', { name: '消息' })).toBeEnabled();
    await expect(group.locator('.session-row.selected')).toHaveCount(1);
    await expect(rows).toHaveCount(Math.min(count, 5));
  }
  await group.getByRole('button', { name: '展开显示（还有 7 个）', exact: true }).click();
  await expect(rows).toHaveCount(12);
  // The open session stays listed, in its place, when the project shows its latest five again.
  const oldest = await rows.last().locator('strong').textContent();
  await rows.last().locator('.session-select').click();
  await group.getByRole('button', { name: '收起', exact: true }).click();
  await expect(rows).toHaveCount(6);
  await expect(rows.last()).toContainText(oldest!);
  await expect(
    group.getByRole('button', { name: '展开显示（还有 6 个）', exact: true }),
  ).toBeVisible();
  await rows.first().locator('.session-select').click();
  await expect(rows).toHaveCount(5);
  // A search lists every session it finds.
  await page.getByRole('button', { name: '搜索', exact: true }).click();
  await page.getByLabel('搜索会话').fill(folder);
  await expect(rows).toHaveCount(12);
  await expect(group.locator('.project-more')).toHaveCount(0);
});
test('a project dragged above another stays there', async ({ page }) => {
  await page.goto('/');
  await login(page);
  const stamp = Date.now();
  const folders = [`D:\\排序 ${stamp}\\先`, `D:\\排序 ${stamp}\\后`];
  for (const folder of folders) {
    await page.getByRole('button', { name: '添加项目', exact: true }).click();
    await page.getByLabel('本机项目目录').fill(folder);
    await page.getByRole('button', { name: '添加', exact: true }).click();
  }
  const row = (folder: string) =>
    page.locator(`.project-group > h2[title="${folder.replaceAll('\\', '\\\\')}"]`);
  const order = () =>
    page
      .locator('.project-group > h2')
      .evaluateAll(
        (rows, ours) =>
          rows.map((row) => row.getAttribute('title')!).filter((title) => ours.includes(title)),
        folders,
      );
  await expect.poll(order).toEqual(folders);
  await row(folders[1]).dragTo(row(folders[0]), { targetPosition: { x: 40, y: 4 } });
  await expect.poll(order).toEqual([folders[1], folders[0]]);
  await page.reload();
  await login(page);
  await expect.poll(order).toEqual([folders[1], folders[0]]);
});

test('a stationary project drag scrolls the list and drops at the updated line', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 420 });
  await page.goto('/');
  await login(page);
  const stamp = Date.now();
  for (let index = 0; index < 8; index++) {
    await page.getByRole('button', { name: '添加项目', exact: true }).click();
    await page.getByLabel('本机项目目录').fill(`D:\\拖动滚动 ${stamp}\\${index}`);
    await page.getByRole('button', { name: '添加', exact: true }).click();
  }
  const list = page.locator('.session-list');
  const ours = page.locator(`.project-group:has(> h2[title*="${stamp}"])`);
  await expect(ours).toHaveCount(8);
  const row = ours.last().locator('h2');
  const title = (await row.getAttribute('title'))!;
  await row.scrollIntoViewIfNeeded();
  const top = () => list.evaluate((element) => element.scrollTop);
  const start = await top();
  expect(start).toBeGreaterThan(0);
  const from = (await row.boundingBox())!;
  const box = (await list.boundingBox())!;
  const x = from.x + 60;
  await page.mouse.move(x, from.y + 10);
  await page.mouse.down();
  await page.mouse.move(x, from.y + 18, { steps: 2 });
  await expect(list.locator('.dragging')).toHaveCount(1);
  // One move is enough. A stationary pointer above the list keeps scrolling.
  await page.mouse.move(x, box.y - 10, { steps: 3 });
  await expect.poll(async () => (await top()) < start).toBe(true);
  // An exit (no next target) stops scrolling without waiting for dragend.
  await list.dispatchEvent('dragleave', { relatedTarget: null });
  const stopped = await top();
  await page.waitForTimeout(150);
  expect(await top()).toBe(stopped);
  await page.mouse.move(x + 2, box.y - 12, { steps: 2 });
  await expect.poll(top).toBe(0);
  await page.mouse.move(x, box.y + box.height - 4, { steps: 3 });
  await expect.poll(top).toBeGreaterThanOrEqual(start);
  // Scroll under the pointer without another dragover. Both the line and the
  // actual drop should follow the project now under it, even halfway down.
  await page.mouse.move(x, box.y + box.height / 2, { steps: 3 });
  const target = ours.nth(3);
  const center = box.y + box.height / 2;
  const align = async (offset: number) => {
    const rect = (await target.boundingBox())!;
    await list.evaluate(
      (el, dy) => {
        el.scrollTop += dy;
      },
      rect.y + rect.height / 2 - center + offset,
    );
  };
  await align(-10);
  await expect(target).toHaveClass(/drop-before/);
  await align(10);
  await expect(target).toHaveClass(/drop-after/);
  await page.mouse.up();
  await expect(ours.nth(4).locator('h2')).toHaveAttribute('title', title);
  const end = await top();
  await page.waitForTimeout(300);
  expect(await top()).toBe(end);
});

test('a project moves up and down from its menu, and pinned ones lead the order kept for every window', async ({
  page,
}) => {
  await page.goto('/');
  await login(page);
  const stamp = Date.now();
  const folders = ['甲', '乙', '丙'].map((name) => `D:\\菜单排序 ${stamp}\\${name}`);
  const [first, second, third] = folders as [string, string, string];
  for (const folder of folders) {
    await page.getByRole('button', { name: '添加项目', exact: true }).click();
    await page.getByLabel('本机项目目录').fill(folder);
    await page.getByRole('button', { name: '添加', exact: true }).click();
  }
  const order = () =>
    page
      .locator('.project-group > h2')
      .evaluateAll(
        (rows, ours) =>
          rows.map((row) => row.getAttribute('title')!).filter((title) => ours.includes(title)),
        folders,
      );
  const item = async (folder: string, name: string) => {
    await page
      .locator(`.project-group > h2[title="${folder.replaceAll('\\', '\\\\')}"]`)
      .click({ button: 'right' });
    return page.getByRole('menuitem', { name, exact: true });
  };
  await expect.poll(order).toEqual([first, second, third]);
  // The last one goes no further down.
  await expect(await item(third, '下移')).toBeDisabled();
  await (await item(third, '上移')).click();
  await expect.poll(order).toEqual([first, third, second]);
  // Pinned, it leads, and moves only among the pinned.
  await (await item(second, '置顶')).click();
  await expect.poll(order).toEqual([second, first, third]);
  await expect(await item(second, '上移')).toBeDisabled();
  await expect(page.getByRole('menuitem', { name: '下移', exact: true })).toBeDisabled();
  await page.keyboard.press('Escape');
  // The service was told the order with it leading: unpinned, it stays there, and after a reload too.
  await (await item(second, '取消置顶')).click();
  await expect.poll(order).toEqual([second, first, third]);
  await page.reload();
  await login(page);
  await expect.poll(order).toEqual([second, first, third]);
});

test('a question is answered with its choices, and a session or a whole project moves to another folder', async ({
  page,
}) => {
  await page.goto('/');
  await login(page);
  const title = await createSession(page, '提问');

  // Claude's question shows its choices instead of allow / deny; the answers go back by question.
  await send(page, '问我', 'question');
  const card = page.getByRole('form', { name: 'Claude 的提问' });
  await expect(card).toBeVisible();
  await expect(page.getByRole('button', { name: '允许', exact: true })).toHaveCount(0);
  await expect(page.locator('.session-row.selected')).toContainText('等待回答');
  const submit = card.getByRole('button', { name: '提交回答', exact: true });
  await card.getByRole('checkbox', { name: '界面', exact: true }).click();
  await card.getByRole('checkbox', { name: '文档', exact: true }).click();
  await expect(submit).toBeDisabled();
  await card.getByRole('radio', { name: '现在', exact: true }).click();
  await card.getByLabel('其他回答：什么时候开始？').fill('下周一');
  await expect(card.getByRole('radio', { name: '现在', exact: true })).not.toBeChecked();
  await shot(page, '17-提问卡片');
  await submit.click();
  await settled(page);
  await expect(page.locator('.message.assistant').last()).toContainText(
    '收到回答：界面, 文档；下周一',
  );
  await send(page, '再问一次', 'question');
  await card.getByRole('button', { name: '不回答', exact: true }).click();
  await settled(page);
  await expect(page.locator('.message.assistant').last()).toContainText('没有得到回答');

  // The session moves to another project from the chip above the message box.
  const other = 'D:\\工作\\另一个项目';
  await page.getByRole('button', { name: '添加项目', exact: true }).click();
  await page.getByLabel('本机项目目录').fill(other);
  await page.getByRole('button', { name: '添加', exact: true }).click();
  const chip = page.getByRole('button', { name: '会话所在的项目', exact: true });
  await expect(chip).toContainText('中文项目');
  // The session's own menu leads to the same choice.
  const row = page.locator('.session-row.selected');
  await row.hover();
  await row.getByRole('button', { name: '会话操作', exact: true }).click();
  await page.getByRole('menuitem', { name: '移到项目…', exact: true }).click();
  await expect(page.getByRole('menu', { name: '会话所在的项目', exact: true })).toBeVisible();
  await page.getByRole('menuitemradio', { name: '另一个项目', exact: true }).click();
  await expect(chip).toContainText('另一个项目');
  await chip.click();
  await page.getByRole('menuitemradio', { name: '中文项目', exact: true }).click();
  await expect(chip).toContainText('中文项目');
  // A folder that is no project yet is chosen in the same menu, and becomes one.
  await chip.click();
  page.once('dialog', (dialog) => void dialog.accept('F:\\全新\\没加过的文件夹'));
  await page.getByRole('menuitem', { name: '其他文件夹…', exact: true }).click();
  await expect(chip).toContainText('没加过的文件夹');
  await expect(page.locator('.project-group').filter({ hasText: '没加过的文件夹' })).toHaveCount(1);
  await chip.click();
  await shot(page, '18-更换项目');
  await page.getByRole('menuitemradio', { name: '另一个项目', exact: true }).click();
  await expect(chip).toContainText('另一个项目');
  await expect(
    page.locator('.project-group').filter({ hasText: '另一个项目' }).locator('.session-row'),
  ).toContainText([title]);
  await send(page, '检查目录', 'tool');
  await page.getByRole('button', { name: '允许', exact: true }).click();
  await settled(page);
  await expandActivity(page, page.locator('.tool-output').last());
  await expect(page.locator('.tool-output').last()).toContainText(other);

  // Pointing the project at another folder takes its sessions along.
  const moved = 'E:\\搬家后\\另一个项目';
  await page.getByRole('button', { name: `项目操作 · ${other}`, exact: true }).click();
  await page.getByRole('menuitem', { name: '更改文件夹…', exact: true }).click();
  await page.getByRole('dialog').getByLabel('本机项目目录').fill(moved);
  await page.getByRole('dialog').getByRole('button', { name: '更改', exact: true }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(chip).toHaveAttribute('title', moved);
  await expect(page.getByRole('button', { name: `项目操作 · ${other}`, exact: true })).toHaveCount(
    0,
  );
  await sessionAction(page, '删除');
  await page.getByRole('dialog').getByRole('button', { name: '删除', exact: true }).click();
});

test('a run that goes on only for background tasks looks finished, lists them and ends one', async ({
  page,
}) => {
  const now = new Date().toISOString();
  const connectionId = randomUUID();
  const runId = randomUUID();
  const session: Session = {
    id: randomUUID(),
    title: '后台渲染',
    autoTitle: false,
    projectPath: 'D:\\工作\\渲染',
    permissionMode: 'auto',
    model: null,
    effort: null,
    createdAt: now,
    updatedAt: now,
    activeRun: { id: runId, status: 'running', connectionId, waiting: 'background' },
  };
  const tasks = [
    { id: 'b1', kind: 'local_bash', description: '完整渲染' },
    { id: 'b2', kind: 'local_bash', description: '开发服务器' },
  ];
  const stopped: string[] = [];
  await page.routeWebSocket('ws://127.0.0.1:18890/ws', (route) => {
    const reply = (value: unknown) => route.send(JSON.stringify(value));
    const event = (sequence: number, payload: unknown) => ({
      sessionId: session.id,
      runId,
      sequence,
      createdAt: now,
      payload,
    });
    route.onMessage((raw) => {
      const message = JSON.parse(String(raw));
      if (message.type === 'device') return;
      if (message.type === 'auth') {
        reply({
          type: 'ready',
          protocolVersion: PROTOCOL_VERSION,
          serverDeviceId: '00000000-0000-4000-8000-000000000001',
          version: '0.0.1',
          connectionId,
          adapter: 'claude-code',
          projects: [],
          sessions: [session],
        });
        return;
      }
      if (message.type === 'session.subscribe')
        reply({
          type: 'session.snapshot',
          requestId: message.requestId,
          session,
          mode: 'replace',
          firstSequence: 1,
          lastSequence: 4,
          hasEarlier: false,
          events: [
            event(1, {
              type: 'message.user',
              messageId: randomUUID(),
              text: '渲染',
              scenario: 'chat',
            }),
            event(2, { type: 'text.delta', messageId: randomUUID(), text: '渲染已在后台开始。' }),
            event(3, { type: 'native.tasks', tasks }),
            event(4, {
              type: 'run.status',
              status: 'running',
              connectionId,
              waiting: 'background',
            }),
          ],
        });
      if (message.type === 'run.task.stop') {
        stopped.push(message.taskId);
        reply({
          type: 'session.event',
          event: event(5, { type: 'native.tasks', tasks: [tasks[1]] }),
        });
      }
      reply({ type: 'response', requestId: message.requestId, ok: true });
    });
  });
  await page.goto('/');
  await page.getByLabel('服务地址', { exact: true }).fill('ws://127.0.0.1:18890/ws');
  await page
    .getByLabel('服务凭据', { exact: true })
    .fill('test-only-layout-token-with-enough-length');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  const row = page.locator('.session-row').filter({ hasText: session.title });
  await expect(row).toContainText('后台任务');
  await row.locator('.session-select').click();
  const panel = page.locator('.background-tasks');
  await expect(panel.getByRole('status')).toContainText('后台任务 2 个');
  // Why the model, the approval mode and forking are greyed out while the tasks go on.
  await expect(panel).toContainText('任务结束前不能更改模型');
  await expect(panel).toContainText('消息可以照常发送');
  await expect(panel.getByRole('listitem')).toHaveText([/完整渲染/, /开发服务器/]);
  // The turn itself is over: its answer shows as final, and the composer offers sending, not stopping.
  await expect(page.locator('.message.assistant')).toContainText('渲染已在后台开始。');
  await expect(page.getByRole('button', { name: '停止运行', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: '发送消息', exact: true })).toBeVisible();
  await shot(page, '15-后台任务');
  await panel.getByRole('listitem').first().getByRole('button', { name: '结束' }).click();
  await expect(panel.getByRole('listitem')).toHaveText([/开发服务器/]);
  expect(stopped).toEqual(['b1']);
  await expect(panel.getByRole('button', { name: '全部结束' })).toHaveCount(0);
});

test('approval modes are described where they are chosen, and models sit behind the effort slider', async ({
  page,
}) => {
  const now = new Date().toISOString();
  const session: Session = {
    id: randomUUID(),
    title: '输入区',
    autoTitle: false,
    projectPath: 'D:\\工作\\输入区',
    permissionMode: 'auto',
    model: 'test-model',
    effort: 'high',
    createdAt: now,
    updatedAt: now,
    activeRun: null,
  };
  const runId = randomUUID();
  const modes: string[] = [];
  let publishNewModel = false;
  const archived = { ...session, id: randomUUID(), title: '归档会话', archivedAt: now };
  const statuses: string[] = [];
  const background: Session = { ...session, id: randomUUID(), title: '后台会话' };
  let updateSession: (updated: Session) => void;
  await page.routeWebSocket('ws://127.0.0.1:18890/ws', (route) => {
    const reply = (value: unknown) => route.send(JSON.stringify(value));
    updateSession = (updated) => reply({ type: 'session.updated', session: updated });
    route.onMessage((raw) => {
      const message = JSON.parse(String(raw));
      if (message.type === 'device') return;
      if (message.type === 'auth') {
        reply({
          type: 'ready',
          protocolVersion: PROTOCOL_VERSION,
          serverDeviceId: '00000000-0000-4000-8000-000000000001',
          version: '0.0.1',
          connectionId: randomUUID(),
          adapter: 'claude-code',
          projects: [],
          sessions: [session, background, archived],
        });
        return;
      }
      if (message.type === 'session.subscribe')
        reply({
          type: 'session.snapshot',
          requestId: message.requestId,
          session: [session, background, archived].find((s) => s.id === message.sessionId),
          mode: 'replace',
          firstSequence: 1,
          lastSequence: 1,
          hasEarlier: false,
          events: [
            {
              sessionId: message.sessionId,
              runId,
              sequence: 1,
              createdAt: now,
              payload: {
                type: 'native.capabilities',
                account: {},
                commands: [],
                models: ['甲', '乙', '丙'].map((name, index) => ({
                  value: index ? `model-${index}` : 'test-model',
                  displayName: `测试模型${name}`,
                  description: '回归夹具',
                  source: 'native',
                  supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
                })),
              },
            },
          ],
        });
      if (message.type === 'session.configure') {
        modes.push(message.permissionMode);
        session.permissionMode = message.permissionMode;
        reply({ type: 'session.updated', session });
      }
      if (message.type === 'session.status') statuses.push(message.sessionId);
      if (message.type === 'session.status' && publishNewModel)
        reply({
          type: 'session.event',
          event: {
            sessionId: session.id,
            runId,
            sequence: 2,
            createdAt: now,
            payload: {
              type: 'native.capabilities',
              account: {},
              commands: [],
              models: [
                {
                  value: 'haiku',
                  resolvedModel: 'claude-haiku-5-5',
                  displayName: 'Haiku',
                  description: '来自更新后的原生目录',
                  source: 'native',
                  supportedEffortLevels: ['low', 'medium', 'high'],
                },
              ],
            },
          },
        });
      reply({ type: 'response', requestId: message.requestId, ok: true });
    });
  });
  await page.goto('/');
  await page.getByLabel('服务地址', { exact: true }).fill('ws://127.0.0.1:18890/ws');
  await page
    .getByLabel('服务凭据', { exact: true })
    .fill('test-only-layout-token-with-enough-length');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  await page.locator('.session-select').filter({ hasText: session.title }).click();

  const trigger = page.getByRole('button', { name: '审批模式', exact: true });
  await expect(trigger).toContainText('自动审批');
  await trigger.click();
  const menu = page.getByRole('menu', { name: '审批模式' });
  await expect(menu.getByRole('menuitemradio')).toHaveCount(4);
  await expect(menu.getByRole('menuitemradio', { name: '自动审批', exact: true })).toBeChecked();
  await expect(menu).toContainText('只调研并写出计划，经你批准后才动手');
  await shot(page, '12-审批模式');
  await menu.getByRole('menuitemradio', { name: '手动审批', exact: true }).click();
  await expect(trigger).toContainText('手动审批');
  expect(modes).toEqual(['default']);

  await page.getByRole('button', { name: '模型与推理强度', exact: true }).click();
  const models = page.getByRole('listbox', { name: '模型', exact: true });
  await expect(page.getByRole('slider', { name: '推理强度', exact: true })).toBeVisible();
  await expect(models).toHaveCount(0);
  await shot(page, '13-推理强度');
  await page.locator('.model-current').click();
  await expect(models.getByRole('option')).toHaveCount(4);
  await shot(page, '14-选择模型');
  const refreshModels = page.getByRole('button', { name: '刷新模型列表', exact: true });
  background.activeRun = { id: randomUUID(), status: 'running', connectionId: randomUUID() };
  updateSession!(background);
  await expect(refreshModels).toBeDisabled();
  await expect(models.getByRole('option').nth(1)).toBeEnabled();
  background.activeRun = null;
  updateSession!(background);
  await expect(refreshModels).toBeEnabled();
  publishNewModel = true;
  await refreshModels.click();
  await expect(models.getByRole('option', { name: /Haiku/ })).toHaveAttribute(
    'title',
    /claude-haiku-5-5/,
  );
  await expect(models.getByRole('option')).toHaveCount(2);
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: '设置与账号', exact: true }).click();
  await page.getByRole('menuitem', { name: '设置', exact: true }).click();
  await expect(page.getByRole('region', { name: '常规' })).toBeVisible();

  // The mode that asks about nothing: offered once allowed in the settings, chosen only after a warning.
  await page
    .getByRole('navigation', { name: '设置分类' })
    .getByRole('button', { name: '常规', exact: true })
    .click();
  await page.getByRole('switch', { name: '允许绕过权限', exact: true }).click();
  await page.getByRole('button', { name: '会话', exact: true }).click();
  await trigger.click();
  await expect(menu.getByRole('menuitemradio')).toHaveCount(5);
  await menu.getByRole('menuitemradio', { name: '绕过权限', exact: true }).click();
  const warning = page.getByRole('alertdialog', { name: '确认绕过权限' });
  await expect(warning).toContainText('在你的电脑上执行任意命令');
  await shot(page, '12-绕过权限确认');
  await warning.getByRole('button', { name: '取消', exact: true }).click();
  await expect(trigger).toContainText('手动审批');
  await menu.getByRole('menuitemradio', { name: '绕过权限', exact: true }).click();
  await warning.getByRole('button', { name: '绕过权限', exact: true }).click();
  await expect(trigger).toContainText('绕过权限');
  await expect(trigger).toHaveClass(/danger/);
  expect(modes).toEqual(['default', 'bypassPermissions']);

  await page.locator('.archive-toggle').click();
  await expect(page.locator('.archived-gate')).toBeVisible();
  await page.locator('.session-row.selected .session-select').click({ button: 'right' });
  await expect(page.getByRole('menuitem', { name: '刷新状态', exact: true })).toBeDisabled();
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: '后退', exact: true }).click();
  await expect(page.locator('.archive-toggle')).toHaveAttribute('aria-pressed', 'false');
  await page.getByRole('button', { name: '前进', exact: true }).click();
  await expect(page.locator('.archive-mode-bar')).toBeVisible();
  expect(statuses).toContain(session.id);
  expect(statuses).not.toContain(archived.id);

  updateSession!({ ...session, archivedAt: now });
  await expect(page.locator('.archive-mode-bar')).toContainText('已归档 2 条');
  await page.getByRole('button', { name: '未归档会话', exact: true }).click();
  await expect(page.locator('.session-row.selected strong')).toHaveText(background.title);
});

test('Electron: frameless window, the project branch, files by path and window settings', async () => {
  test.skip(process.platform !== 'win32', 'Windows desktop smoke test');
  test.slow();
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(process.env))
    if (value !== undefined && name !== 'ELECTRON_RUN_AS_NODE') env[name] = value;
  const profile = resolve('.local/ui-test/profile-layout');
  rmSync(profile, { recursive: true, force: true });
  const application = await _electron.launch({
    args: [resolve('apps/desktop'), '--smoke-test', '--lang=zh-CN', ...connectionArgs(profile)],
    env,
  });
  try {
    const launcher = await application.firstWindow();
    await expect(
      launcher.getByRole('heading', { name: '连接代理服务', exact: true }),
    ).toBeVisible();
    const page = await signInWindow(application);
    // This repository stands in for the user's project.
    const repository = resolve('.');
    const picked = resolve('package.json');
    await application.evaluate(
      ({ dialog }, paths) => {
        dialog.showOpenDialog = (async (_window: unknown, options: { properties?: string[] }) => ({
          canceled: false,
          filePaths: [options.properties?.includes('openDirectory') ? paths[0] : paths[1]],
        })) as typeof dialog.showOpenDialog;
      },
      [repository, picked],
    );
    await page.getByRole('button', { name: '添加项目', exact: true }).click();
    await page.getByRole('button', { name: `新建会话 · ${repository}`, exact: true }).click();
    const branch = execFileSync('git', ['branch', '--show-current'], { encoding: 'utf8' }).trim();
    await expect(page.locator('.composer-context')).toContainText(branch);
    await page.getByRole('button', { name: /^添加文件/ }).click();
    await expect(page.getByRole('textbox', { name: '消息' }).locator('.path-chip')).toHaveAttribute(
      'data-path',
      picked,
    );
    await page.screenshot({ path: resolve(screenshots, 'redesign', '15-桌面窗口.png') });
    // Zoom is the page's own shortcut, one step a press: Electron's default menu no longer adds its own.
    const zoom = () =>
      application.evaluate(({ BrowserWindow }) =>
        BrowserWindow.getAllWindows()[0].webContents.getZoomLevel(),
      );
    await page.keyboard.press('Control+Equal');
    await expect.poll(zoom).toBe(0.5);
    await page.keyboard.press('Control+Digit0');
    await expect.poll(zoom).toBe(0);

    await page.getByRole('button', { name: '设置与账号', exact: true }).click();
    await page.getByRole('menuitem', { name: '设置', exact: true }).click();
    await page
      .getByRole('navigation', { name: '设置分类' })
      .getByRole('button', { name: '常规', exact: true })
      .click();
    const tray = page.getByRole('switch', { name: '关闭窗口时留在后台', exact: true });
    await expect(tray).toBeChecked();
    await tray.click();
    await expect
      .poll(() => JSON.parse(readFileSync(resolve(profile, 'settings.json'), 'utf8')).closeToTray)
      .toBe(false);
    await page.screenshot({ path: resolve(screenshots, 'redesign', '16-桌面窗口-常规设置.png') });
    const frame = await application.evaluate(({ BrowserWindow }) => {
      const [window] = BrowserWindow.getAllWindows();
      // The content covers the whole window when the system draws no title bar of its own.
      return window.getContentSize()[1] === window.getSize()[1];
    });
    expect(frame).toBe(true);
    // The developer tools open from the settings page only: no menu and no shortcut of the page does it.
    const tools = () =>
      application.evaluate(({ BrowserWindow }) =>
        BrowserWindow.getAllWindows()[0].webContents.isDevToolsOpened(),
      );
    await page.keyboard.press('Control+Shift+KeyI');
    await page.keyboard.press('F12');
    expect(await tools()).toBe(false);
    await page
      .getByRole('navigation', { name: '设置分类' })
      .getByRole('button', { name: '关于与更新', exact: true })
      .click();
    await page.getByRole('button', { name: '打开开发者工具', exact: true }).click();
    await expect.poll(tools).toBe(true);
    // What this version changed is read here, from the notes the program carries.
    await page.getByRole('button', { name: '这一版的更新内容', exact: true }).click();
    const notes = page.getByRole('dialog');
    await expect(notes.getByRole('heading', { name: /的更新内容$/ })).toBeVisible();
    await expect(notes).toContainText('升级说明');
    // A link into the repository goes to that file on GitHub (see notes-quota.test.mjs), and from there to the
    // user's browser: whatever this version's notes link to, no link is left relative to the program's page.
    expect(
      await notes
        .locator('.release-notes a')
        .evaluateAll((links) =>
          links
            .map((link) => link.getAttribute('href') ?? '')
            .filter((href) => !/^(https?:|mailto:|#)/.test(href)),
        ),
    ).toEqual([]);
    // The notes wrap inside their dialog and scroll downwards only.
    expect(
      await notes.evaluate((dialog) =>
        [dialog, dialog.querySelector('.release-notes')!].every(
          (box) => box.scrollWidth <= box.clientWidth,
        ),
      ),
    ).toBe(true);
    // The picture is for the eye; one that is open in a viewer cannot be written over.
    await page
      .screenshot({ path: resolve(screenshots, '状态与更新', '08-更新内容弹窗.png') })
      .catch(() => {});
    await notes.getByRole('button', { name: '关闭', exact: true }).last().click();
    await expect(notes).toHaveCount(0);
  } finally {
    await application.close();
  }
});
