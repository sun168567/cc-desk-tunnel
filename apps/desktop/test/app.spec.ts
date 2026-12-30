import { test, expect, _electron } from '@playwright/test';
import type { Page } from '@playwright/test';
import {
  closeAtWork,
  connection,
  connectionArgs,
  connectionDirectory,
  connectionWindow,
  createSession,
  endStrays,
  expandActivity,
  login,
  screenshots,
  search,
  signInWindow,
  send,
  sessionAction,
  settled,
} from './helpers.ts';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

async function noOverflowX(page: Page) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(
    true,
  );
}
async function noOverflow(page: Page) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(
    true,
  );
  expect(
    await page
      .locator('.conversation')
      .evaluate((element) => element.scrollWidth <= element.clientWidth),
  ).toBe(true);
}

test('desktop login, chat, allow/deny, stop, errors and delete', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto('/');
  await page.getByLabel('服务地址').fill(connection().serverUrl);
  await page.getByLabel('服务凭据').fill('incorrect-test-token-with-enough-length');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('服务凭据不正确');
  await login(page);
  const title = await createSession(page, '开发会话');
  await send(page, '梳理当前项目');
  await settled(page);
  await expect(page.locator('.message.assistant strong')).toContainText('离线模拟回复');
  await send(page, '检查目录', 'tool');
  await expect(page.getByRole('button', { name: '允许', exact: true })).toBeVisible();
  await page.screenshot({ path: resolve(screenshots, 'desktop-approval.png') });
  await page.getByRole('button', { name: '允许', exact: true }).click();
  await settled(page);
  await expandActivity(page, page.locator('.tool-output').first());
  await expect(page.locator('.tool-output').first()).toContainText('未执行真实命令');
  await send(page, '拒绝测试', 'tool');
  await expect(page.getByRole('button', { name: '拒绝', exact: true })).toBeVisible();
  await page.getByRole('button', { name: '拒绝', exact: true }).click();
  await settled(page);
  // The refused tool's row may arrive after the run has settled.
  await expandActivity(page, page.locator('.tool-output').filter({ hasText: '用户拒绝' }));
  // A long message, echoed back for several seconds, keeps the turn running until the stop is clicked.
  await send(page, `停止测试：${'这一轮会说很久。'.repeat(100)}`);
  await page.getByRole('button', { name: '停止运行', exact: true }).click();
  await expect(page.getByText('用户停止', { exact: true })).toBeVisible();
  await settled(page);
  // The stopped turn is taken up again from the message box, with nothing written.
  const resume = page.locator('form.composer').getByRole('button', { name: '继续', exact: true });
  await resume.click();
  await settled(page);
  // It goes on in the turn it took up, with no message or mark of its own.
  await expect(page.locator('.run-notice').filter({ hasText: /^继续$/ })).toHaveCount(0);
  await expect(page.locator('.message.user').filter({ hasText: /^继续$/ })).toHaveCount(0);
  await expect(resume).toHaveCount(0);
  await send(page, '错误测试', 'error');
  await expect(
    page.getByText('模拟上游连接失败；没有执行本机命令。', { exact: true }),
  ).toBeVisible();
  await settled(page);
  await noOverflow(page);
  await page.screenshot({ path: resolve(screenshots, 'desktop.png') });
  const row = page.locator('.session-row').filter({ hasText: title });
  await row.click({ button: 'right' });
  await page.getByRole('menuitem', { name: '删除', exact: true }).click();
  await page.getByRole('dialog').getByRole('button', { name: '删除', exact: true }).click();
  await expect(row).toHaveCount(0);
  expect(errors).toEqual([]);
});

test('narrow screen, safe Markdown, switching and cancellation while awaiting approval', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto('/');
  await login(page);
  await page.getByRole('button', { name: '展开会话列表' }).click();
  const title = await createSession(page, '窄屏会话');
  await send(page, '```html\n<script>window.untrusted = true</script>\n```');
  await settled(page);
  expect(await page.evaluate(() => 'untrusted' in window)).toBe(false);
  await expandActivity(page, page.locator('.message.assistant pre'));
  // Formulas in either notation are typeset, a dollar in code and the dollars of prices are left alone (they
  // would otherwise make a fourth formula), and a drawing is shown as an
  // image, which runs nothing.
  await send(
    page,
    '行内 $a^2+b^2$ 与 \\(c^2\\)，价格 `$5 \\(x\\)`，这件 $5，苹果 $5，香蕉 $8：\n\n\\[\nE=mc^2\n\\]\n\n```svg\n<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40"><script>window.untrusted = true</script><circle cx="20" cy="20" r="18"/></svg>\n```',
  );
  await settled(page);
  const typeset = page.locator('.transcript');
  await expandActivity(page, typeset.getByRole('img', { name: 'SVG 图像' }));
  await expect(typeset.locator('.katex')).toHaveCount(3);
  await expect(typeset.locator('.katex-display')).toHaveCount(1);
  await expect(typeset.locator(':not(pre) > code')).toHaveText('$5 \\(x\\)');
  const picture = typeset.getByRole('img', { name: 'SVG 图像' });
  await expect(picture).toBeVisible();
  await expect
    .poll(() => picture.evaluate((image: HTMLImageElement) => image.naturalWidth))
    .toBe(40);
  expect(await page.evaluate(() => 'untrusted' in window)).toBe(false);
  await noOverflow(page);
  await page.screenshot({ path: resolve(screenshots, 'mobile-formula.png') });
  await typeset.getByRole('button', { name: '查看源码', exact: true }).click();
  await expect(typeset.locator('pre').last()).toContainText('<circle');
  await send(page, '取消审批', 'tool');
  await expect(page.getByRole('button', { name: '允许', exact: true })).toBeVisible();
  await noOverflow(page);
  await page.screenshot({ path: resolve(screenshots, 'mobile-approval.png') });
  await page.getByRole('button', { name: '停止运行', exact: true }).click();
  await settled(page);
  await expect(page.getByRole('button', { name: '允许', exact: true })).not.toBeVisible();
  await page.getByRole('button', { name: '展开会话列表' }).click();
  await page.getByRole('button', { name: title, exact: false }).first().click();
  await expect(page.getByRole('heading', { level: 1, name: title })).toBeVisible();
  await page.screenshot({ path: resolve(screenshots, 'mobile.png') });
  expect(errors).toEqual([]);
});

test('reconnect replays history without repeating a request or keeping stale approval', async ({
  page,
}) => {
  await page.addInitScript(() => {
    const Original = window.WebSocket;
    const sockets: WebSocket[] = [];
    Object.assign(window, { testSockets: sockets });
    window.WebSocket = class extends Original {
      constructor(url: string | URL, protocols?: string | string[]) {
        super(url, protocols);
        sockets.push(this);
      }
    };
  });
  await page.goto('/');
  await login(page);
  await createSession(page, '恢复会话');
  await send(page, '断线时不能重放', 'tool');
  await expect(page.getByRole('button', { name: '允许', exact: true })).toBeVisible();
  await page.evaluate(() =>
    (window as unknown as { testSockets: WebSocket[] }).testSockets.at(-1)!.close(),
  );
  await expect(page.getByText('连接中断，等待恢复', { exact: true })).toBeVisible();
  await expect(page.getByText('已连接', { exact: true })).toBeVisible();
  await expect(page.getByText('连接断开，运行未重放。', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: '允许', exact: true })).not.toBeVisible();
  await expect(page.locator('.message.user')).toHaveCount(1);
  await settled(page);
});

test('Electron loads the built UI with sandbox and closes its execution connection', async () => {
  test.skip(process.platform !== 'win32', 'Windows desktop smoke test');
  // An unseen window settles each action slowly.
  test.slow();
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(process.env))
    if (value !== undefined && name !== 'ELECTRON_RUN_AS_NODE') env[name] = value;
  const profile = resolve('.local/ui-test/profile-smoke');
  const args = connectionArgs(profile, true);
  // As 0.3.17 left it: one project list for all the computer's connections, the names with the preferences.
  const legacy = 'D:\\工作\\升级前的项目';
  writeFileSync(resolve(profile, 'shared', 'projects.json'), JSON.stringify([legacy]));
  writeFileSync(
    resolve(profile, 'shared', 'prefs.json'),
    JSON.stringify({ projectNames: { [legacy.toLowerCase()]: '升级前的名字' } }),
  );
  const application = await _electron.launch({
    args: [resolve('apps/desktop'), '--smoke-test', '--lang=zh-CN', ...args],
    env,
  });
  let sessionTitle = '';
  try {
    const launcher = await application.firstWindow();
    await expect(
      launcher.getByRole('heading', { name: '连接代理服务', exact: true }),
    ).toBeVisible();
    // The sign-in window and the connection's window alike.
    const security = () =>
      application.evaluate(({ BrowserWindow }) =>
        BrowserWindow.getAllWindows().map((window) => {
          const contents = window.webContents as unknown as {
            getLastWebPreferences: () => {
              nodeIntegration: boolean;
              contextIsolation: boolean;
              sandbox: boolean;
            };
          };
          const preferences = contents.getLastWebPreferences();
          return {
            nodeIntegration: preferences.nodeIntegration,
            contextIsolation: preferences.contextIsolation,
            sandbox: preferences.sandbox,
          };
        }),
      );
    const safe = { nodeIntegration: false, contextIsolation: true, sandbox: true };
    expect(await security()).toEqual([safe]);
    const documents = resolve('.local/ui-test/documents');
    rmSync(documents, { recursive: true, force: true });
    mkdirSync(documents, { recursive: true });
    await application.evaluate(
      ({ app }, directory) => app.setPath('documents', directory),
      documents,
    );
    const page = await signInWindow(application);
    // Its window is shown, and the sign-in window gone.
    await expect.poll(security).toEqual([safe]);
    // The connection hands the computer's old project list to its service, names and all, and the list goes.
    await expect(
      page.locator(`.project-group > h2[title="${legacy.replaceAll('\\', '\\\\')}"]`),
    ).toContainText('升级前的名字');
    await expect
      .poll(() => existsSync(resolve(profile, 'shared', 'legacy-projects.json')))
      .toBe(false);
    await page.locator('.new-session').click();
    const plain = page.locator('.session-list > .session-row.selected');
    await expect(plain.locator('strong')).toHaveText('新会话');
    const [day] = readdirSync(resolve(documents, 'CC Desk Tunnel'));
    expect(day).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(readdirSync(resolve(documents, 'CC Desk Tunnel', day))).toHaveLength(1);
    await plain.click({ button: 'right' });
    await page.getByRole('menuitem', { name: '删除', exact: true }).click();
    await page.getByRole('dialog').getByRole('button', { name: '删除', exact: true }).click();
    await expect(plain).toHaveCount(0);
    await expect.poll(() => existsSync(resolve(documents, 'CC Desk Tunnel', day))).toBe(false);
    await application.evaluate(({ dialog }) => {
      dialog.showOpenDialog = async () => ({ canceled: true, filePaths: [] });
    });
    await page.getByRole('button', { name: '添加项目', exact: true }).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await application.evaluate(({ dialog }) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: ['D:\\工作\\中文项目'] });
    });
    await page.getByRole('button', { name: '添加项目', exact: true }).click();
    await page.getByRole('button', { name: '新建会话 · D:\\工作\\中文项目', exact: true }).click();
    sessionTitle = `Electron 会话 ${Date.now()}`;
    await sessionAction(page, '重命名');
    await page.getByRole('dialog').getByLabel('名称', { exact: true }).fill(sessionTitle);
    await page.getByRole('button', { name: '保存', exact: true }).click();
    await send(page, '桌面审批测试', 'tool');
    await expect(page.getByRole('button', { name: '允许', exact: true })).toBeVisible();
    expect(
      await page.evaluate(() => typeof (window as unknown as { require?: unknown }).require),
    ).toBe('undefined');
    await page.screenshot({ path: resolve(screenshots, 'electron.png') });
  } finally {
    await closeAtWork(application);
  }
  const directory = resolve('.local/ui-test/sessions');
  await expect
    .poll(() => {
      const database = new DatabaseSync(resolve(directory, 'sessions.sqlite'), { readOnly: true });
      try {
        const row = database
          .prepare("SELECT metadata FROM sessions WHERE json_extract(metadata, '$.title') = ?")
          .get(sessionTitle);
        return row ? JSON.parse(String(row.metadata)).activeRun : undefined;
      } finally {
        database.close();
      }
    })
    .toBeNull();
});

test('login loads the directory only; project search and session rename do not fetch unrelated history', async ({
  page,
}) => {
  const requests: string[] = [];
  page.on('websocket', (socket) =>
    socket.on('framesent', ({ payload }) => {
      const message = JSON.parse(String(payload));
      if (message.type === 'session.subscribe') requests.push(message.sessionId);
    }),
  );
  await page.goto('/');
  await login(page);
  await expect(page.getByRole('textbox', { name: '消息' })).toHaveCount(0);
  expect(requests).toEqual([]);
  const title = await createSession(page, '会话索引');
  await search(page, title);
  await expect(page.locator('.session-row')).toHaveCount(1);
  await expect(page.locator('.project-group > h2')).toContainText('中文项目');
  await sessionAction(page, '重命名');
  const renamed = `${title} 已改名`;
  await page.getByRole('dialog').getByLabel('名称', { exact: true }).fill(renamed);
  await page.getByRole('dialog').getByRole('button', { name: '保存', exact: true }).click();
  await expect(page.getByRole('dialog')).not.toBeVisible();
  await expect(page.locator('.session-row.selected strong')).toHaveText(renamed);
  await search(page, 'no-matching-session');
  await expect(page.locator('.session-row')).toHaveCount(0);
  await page.reload();
  await login(page);
  await expect(page.getByRole('textbox', { name: '消息' })).toHaveCount(0);
  await search(page, renamed);
  await page.locator('.session-select').click();
  await expect(page.locator('.session-row.selected strong')).toHaveText(renamed);
});

test('message box grows with the draft and scrolls past its limit', async ({ page }) => {
  await page.goto('/');
  await login(page);
  await createSession(page, '输入框');
  const box = page.getByRole('textbox', { name: '消息' });
  const height = () => box.evaluate((element) => element.getBoundingClientRect().height);
  const empty = await height();
  await box.fill(Array(8).fill('行').join('\n'));
  expect(await height()).toBeGreaterThan(empty + 60);
  await box.fill(Array(80).fill('行').join('\n'));
  expect(await height()).toBeLessThanOrEqual(420);
  expect(await box.evaluate((element) => element.scrollHeight > element.clientHeight)).toBe(true);
  await box.fill('');
  expect(await height()).toBe(empty);
});

test('a session forks whole, and an earlier message is edited in a fork that leaves the original alone', async ({
  page,
}) => {
  await page.goto('/');
  await login(page);
  const title = await createSession(page, '分叉');
  for (const text of ['第一问', '第二问']) {
    await send(page, text);
    await settled(page);
  }
  const questions = page.locator('.message.user .message-content');
  const box = page.getByRole('textbox', { name: '消息' });
  await questions.nth(1).hover();
  await page.getByRole('button', { name: '编辑重发', exact: true }).nth(1).click();
  await expect(page.locator('.session-row.selected strong')).toHaveText(`${title}（分叉）`);
  await expect(questions).toHaveText(['第一问']);
  await expect(box).toHaveValue('第二问');
  await box.fill('改过的第二问');
  await page.getByRole('button', { name: '发送消息', exact: true }).click();
  await settled(page);
  await expect(questions).toHaveText(['第一问', '改过的第二问']);
  await sessionAction(page, '分叉');
  await expect(page.locator('.session-row.selected strong')).toHaveText(`${title}（分叉）（分叉）`);
  await expect(questions).toHaveText(['第一问', '改过的第二问']);
  await expect(box).toHaveValue('');
  await page
    .locator('.session-select')
    .filter({ has: page.getByText(title, { exact: true }) })
    .click();
  await expect(questions).toHaveText(['第一问', '第二问']);
});

test('a scheduled task is edited, sent to its session when due, and can open a session of its own', async ({
  page,
}) => {
  await page.clock.install();
  await page.goto('/');
  await login(page);
  const title = await createSession(page, '定时');
  const name = `巡检 ${Date.now()}`;
  const openTasks = async () => {
    await page.getByRole('button', { name: '定时任务', exact: true }).click();
  };
  await openTasks();
  await page.getByRole('button', { name: '新建任务', exact: true }).first().click();
  await page.getByRole('button', { name: '保存任务', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('name');
  await page.getByLabel('任务名称').fill(name);
  await page.getByLabel('提示词').fill('检查项目状态');
  await page.getByLabel('重复规则').selectOption('once');
  await page.getByLabel('目标会话').selectOption({ label: `${title} · 中文项目` });
  await page.getByLabel('重复规则').selectOption('weekly');
  await page.screenshot({ path: resolve(screenshots, 'schedule-editor.png') });
  await page.getByLabel('重复规则').selectOption('once');
  await page.getByRole('button', { name: '保存任务', exact: true }).click();
  const row = page.locator('.schedule-row');
  await expect(row).toContainText(name);
  await expect(row).toContainText('下次');
  expect(
    await page.evaluate(() => JSON.parse(localStorage.getItem('proxy-schedules')!).说明.length),
  ).toBeGreaterThan(0);
  // Nothing is sent early; an hour later the task is due.
  await page.clock.fastForward('30:00');
  await expect(row).not.toContainText('已发送');
  await page.clock.fastForward('31:00');
  await expect(row).toContainText('已发送');
  await expect(row).toContainText('不会再运行');
  await page.screenshot({ path: resolve(screenshots, 'schedule-list.png') });
  await page.getByRole('button', { name: '会话', exact: true }).click();
  await settled(page);
  await expect(page.locator('.message.user .message-content')).toHaveText(
    new RegExp(`^\\[定时任务「${name}」· 计划时间 .+\\]\\s+检查项目状态$`),
  );
  await openTasks();
  await page.getByRole('button', { name: `编辑 ${name}`, exact: true }).click();
  await page.getByLabel('发送到').selectOption('new');
  await page.getByLabel('项目目录').fill('D:\\工作\\中文项目');
  await page.getByRole('button', { name: '保存任务', exact: true }).click();
  await expect(row).toContainText('新会话 · 中文项目');
  await page.getByRole('button', { name: `立即运行 ${name}`, exact: true }).click();
  await expect(row).toContainText('已发送');
  // The session being read keeps its place.
  await page.getByRole('button', { name: '会话', exact: true }).click();
  await expect(
    page.locator('.session-select').filter({ has: page.getByText(name, { exact: true }) }),
  ).toHaveCount(1);
  await expect(page.locator('.session-row.selected strong')).toHaveText(title);
  await openTasks();
  await page.getByRole('button', { name: `删除 ${name}`, exact: true }).click();
  await page.getByRole('button', { name: '确认删除', exact: true }).click();
  await expect(row).toHaveCount(0);
});

test('unsent text stays with its session across switching and a restart', async ({ page }) => {
  await page.goto('/');
  await login(page);
  const box = page.getByRole('textbox', { name: '消息' });
  const first = await createSession(page, '草稿甲');
  await box.fill('甲的草稿\n第二行');
  const second = await createSession(page, '草稿乙');
  await expect(box).toHaveValue('');
  await box.fill('乙的草稿');
  await page.getByRole('button', { name: first, exact: false }).first().click();
  await expect(box).toHaveValue('甲的草稿\n第二行');
  // Check the delayed save itself, before pagehide has a chance to flush it.
  const saved = () =>
    page.evaluate(() =>
      Object.values(JSON.parse(localStorage.getItem('proxy-drafts') ?? '{}')).sort(),
    );
  await expect.poll(saved).toEqual(['乙的草稿', '甲的草稿\n第二行']);
  await page.goto('about:blank');
  await page.goto('/');
  await login(page);
  await page.getByRole('button', { name: second, exact: false }).first().click();
  await expect(box).toHaveValue('乙的草稿');
  await page.getByRole('button', { name: first, exact: false }).first().click();
  await expect(box).toHaveValue('甲的草稿\n第二行');
  // Sending takes the text out of the saved drafts.
  await page.getByRole('button', { name: '发送消息', exact: true }).click();
  await settled(page);
  await expect(box).toHaveValue('');
  await expect.poll(saved).toEqual(['乙的草稿']);
  await page.reload();
  await login(page);
  await page.getByRole('button', { name: first, exact: false }).first().click();
  await expect(box).toHaveValue('');
  await page.getByRole('button', { name: second, exact: false }).first().click();
  await expect(box).toHaveValue('乙的草稿');
});

test('a project folds its sessions away, remembers it, and a search still finds them', async ({
  page,
}) => {
  await page.goto('/');
  await login(page);
  const title = await createSession(page, '折叠');
  const rows = page
    .locator('.project-group')
    .filter({ hasText: '中文项目' })
    .locator('.session-row');
  await expect(rows.filter({ hasText: title })).toHaveCount(1);
  await page.getByRole('button', { name: '收起项目 · 中文项目', exact: true }).click();
  await expect(rows).toHaveCount(0);
  const expand = page.getByRole('button', { name: '展开项目 · 中文项目', exact: true });
  await expect(expand).toHaveAttribute('aria-expanded', 'false');
  await page.reload();
  await login(page);
  await expect(expand).toBeVisible();
  await expect(rows).toHaveCount(0);
  await search(page, title);
  await expect(rows.filter({ hasText: title })).toHaveCount(1);
  await search(page, '');
  await expect(rows).toHaveCount(0);
  await expand.click();
  await expect(rows.filter({ hasText: title })).toHaveCount(1);
});

test('a session on another computer is listed apart, read, and taken over with a directory here', async ({
  page,
  browser,
  baseURL,
}) => {
  await page.goto('/');
  await login(page);
  const title = await createSession(page, '换电脑');
  await send(page, '第一台电脑上的话');
  await settled(page);
  // Another browser profile is another computer to the service.
  const context = await browser.newContext({ baseURL });
  const other = await context.newPage();
  await other.goto('/');
  await login(other);
  const row = other.locator('.session-row').filter({ hasText: title });
  await expect(row).toHaveCount(0);
  await other.getByRole('button', { name: '展开其他设备的会话', exact: true }).click();
  // Under the other computer its sessions stand by project, as they do on their own computer.
  await expect(
    other
      .locator('.elsewhere-project:has-text("中文项目") + .session-row')
      .filter({ hasText: title }),
  ).toHaveCount(1);
  // The computer, and the project under it, fold away and open again as a project here does.
  // Every test's browser is a computer named alike: the headings are told apart by their place in the list,
  // which folding the rows under them leaves as it is.
  const toggle = async (heading: string) =>
    other.locator('.project-toggle').nth(
      await row.evaluate((element, heading) => {
        let above = element.previousElementSibling!;
        // A computer stands above the group of the project the row is in.
        while (!above.classList.contains(heading))
          above =
            above.previousElementSibling ??
            above.closest('.elsewhere-group')!.previousElementSibling!;
        return [...document.querySelectorAll('.project-toggle')].indexOf(
          above.querySelector('.project-toggle')!,
        );
      }, heading),
    );
  const project = await toggle('elsewhere-project');
  const computer = await toggle('list-heading');
  await project.click();
  await expect(row).toHaveCount(0);
  await expect(project).toHaveAttribute('aria-expanded', 'false');
  await project.click();
  await expect(row).toHaveCount(1);
  await computer.click();
  await expect(row).toHaveCount(0);
  await expect(computer).toHaveAttribute('aria-expanded', 'false');
  await computer.click();
  await expect(row).toHaveCount(1);
  // The first computer's project is named and removed from here, and that computer shows it, as the service keeps
  // the projects for every computer.
  // The heading above the row, once this window shows one: a project removed or added in the first window
  // reaches this one a moment later.
  const heading = async () => {
    let index = -1;
    await expect
      .poll(
        async () =>
          (index = await row.evaluate((element) => {
            let above = element.previousElementSibling;
            while (above && !above.classList.contains('elsewhere-project'))
              above = above.previousElementSibling;
            return above ? [...document.querySelectorAll('.elsewhere-project')].indexOf(above) : -1;
          })),
      )
      .toBeGreaterThanOrEqual(0);
    return other.locator('.elsewhere-project').nth(index);
  };
  await (await heading()).click({ button: 'right' });
  await other.getByRole('menuitem', { name: '重命名', exact: true }).click();
  await other.getByRole('dialog').getByLabel('显示名称').fill('远处改的名字');
  await other.getByRole('dialog').getByRole('button', { name: '保存', exact: true }).click();
  await expect(page.locator('.composer-context')).toContainText('远处改的名字');
  await expect(await heading()).toContainText('远处改的名字');
  await (await heading()).click({ button: 'right' });
  await other.getByRole('menuitem', { name: '移除项目', exact: true }).click();
  await expect(page.locator('.composer-context')).toContainText('普通会话');
  // Under the other computer the session is a plain one now; added again there, the folder is its project anew.
  await expect(row).toHaveCount(1);
  await page.getByRole('button', { name: '添加项目', exact: true }).click();
  await page.getByLabel('本机项目目录').fill('D:\\工作\\中文项目');
  await page.getByRole('button', { name: '添加', exact: true }).click();
  await expect(page.locator('.composer-context')).toContainText('中文项目');
  await expect(await heading()).toContainText('中文项目');
  await row.click();
  await expect(other.getByText('第一台电脑上的话')).toBeVisible();
  const bar = other.locator('.elsewhere-bar');
  await expect(bar).toContainText('浏览器');
  // The first computer is connected: the session can be worked on from here, running there.
  await expect(bar).toContainText('作用于那台电脑');
  await expect(other.locator('.composer')).toBeVisible();
  await other.screenshot({ path: resolve(screenshots, 'desktop-elsewhere.png') });
  other.once('dialog', (dialog) => void dialog.accept('E:\\另一台\\接管目录'));
  await bar.getByRole('button', { name: '在本机继续…', exact: true }).click();
  // A computer that already has projects offers them first; the folder is then chosen from that list.
  const elsewhere = other.getByRole('menuitem', { name: '其他文件夹…', exact: true });
  if (await elsewhere.isVisible()) await elsewhere.click();
  await expect(bar).toHaveCount(0);
  await expect(
    // The other computers' group names folders as well; a project here is told by its own heading.
    other
      .locator('.project-group')
      .filter({ has: other.locator('h2', { hasText: '接管目录' }) })
      .locator('.session-row'),
  ).toHaveCount(1);
  await send(other, '第二台电脑上的话');
  await settled(other);
  // The computer it was taken from still has it open, and now as one of another's.
  await expect(page.locator('.elsewhere-bar')).toContainText('接管目录');
  await expect(page.getByText('第二台电脑上的话')).toBeVisible();
  // This computer has projects, so the session comes back into one of them without a folder being asked for.
  await page.locator('.elsewhere-bar').getByRole('button', { name: '在本机继续…' }).click();
  const menu = page.getByRole('menu', { name: '会话所在的项目' });
  // The other computer's projects are there too, under its name, the session's own checked.
  await expect(menu.getByRole('menuitemradio', { name: /接管目录/ })).toHaveAttribute(
    'aria-checked',
    'true',
  );
  const choice = menu.getByRole('menuitemradio', { name: /中文项目/ });
  await expect(choice).toHaveAttribute('aria-checked', 'false');
  await expect(menu.getByRole('menuitem', { name: '其他文件夹…' })).toBeVisible();
  await choice.click();
  await expect(page.locator('.elsewhere-bar')).toHaveCount(0);
  await expect(
    page.locator('.project-group').filter({ hasText: '中文项目' }).locator('.session-row.selected'),
  ).toContainText(title);
  await context.close();
});

test('usage log: period-independent totals, chart hover, model filter and table', async ({
  page,
}) => {
  const database = new DatabaseSync(resolve('.local/ui-test/sessions/sessions.sqlite'));
  const laptop = '6f1c2d3e-0000-4000-8000-000000000001';
  const tower = '7a2b3c4d-0000-4000-8000-000000000002';
  try {
    database.exec('DELETE FROM api_requests');
    const insert = database.prepare(`INSERT INTO api_requests
      (at, session_id, model, input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens, cost_usd, duration_ms, ttft_ms, source, request_id)
      VALUES (?, NULL, ?, 100, 400, 20000, 1500, ?, 5000, 1000, 'sdk', ?)`);
    insert.run(Date.now() - 60_000, 'claude-opus-5-5', 0.75, `ui-${Date.now()}-a`);
    insert.run(Date.now() - 30_000, 'claude-opus-5-5', 0.5, `ui-${Date.now()}-b`);
    insert.run(Date.now() - 10_000, 'claude-haiku-4-5', 0.0123, `ui-${Date.now()}-c`);
    // One computer made the first request, another the last; the one between has no known session.
    const place = database.prepare('UPDATE api_requests SET device_id = ? WHERE request_id LIKE ?');
    place.run(laptop, 'ui-%-a');
    place.run(tower, 'ui-%-c');
  } finally {
    database.close();
  }
  await page.goto('/');
  await login(page);
  await page.getByRole('button', { name: '设置与账号', exact: true }).click();
  await page.getByRole('menuitem', { name: /^账号/ }).click();
  await page.getByRole('button', { name: '调用日志', exact: true }).click();
  await page.getByRole('button', { name: '24 小时', exact: true }).click();
  const tiles = page.locator('.usage-tiles');
  await expect(tiles).toContainText('请求数3');
  await expect(tiles).toContainText('$1.26');
  await expect(tiles).toContainText('100.0 tok/s');
  // 60,000 of the 64,800 prompt tokens were read from the cache.
  await expect(tiles).toContainText('缓存命中率92.6%');
  await expect(page.locator('.usage-log tbody tr')).toHaveCount(3);
  await expect(page.locator('.usage-models tbody tr')).toHaveCount(2);
  await expect(page.locator('.usage-models tbody tr').first()).toContainText('claude-opus-5-5');
  await expect(page.locator('.usage-models tbody tr').first()).toContainText('99.0%');
  await expect(page.getByRole('navigation', { name: '调用记录翻页' })).toHaveCount(0);
  await page.locator('.usage-bars > div').last().hover();
  await expect(page.getByRole('tooltip')).toContainText('3 次请求');
  const trend = page.locator('.usage-trend .usage-canvas').first();
  const box = (await trend.boundingBox())!;
  await page.mouse.move(box.x + box.width - 2, box.y + box.height / 2);
  await expect(page.getByRole('tooltip')).toContainText('缓存读取 6万');
  await expect(page.getByRole('tooltip')).toContainText('缓存命中率 92.6%');
  await noOverflowX(page);
  // Tall enough to show the whole page in one picture.
  await page.setViewportSize({ width: 1280, height: 1700 });
  await page.mouse.move(box.x + box.width - 2, box.y + box.height / 2);
  await page.screenshot({ path: resolve(screenshots, 'usage.png') });
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.getByLabel('模型').selectOption('claude-haiku-4-5');
  await expect(page.locator('.usage-log tbody tr')).toHaveCount(1);
  await expect(tiles).toContainText('请求数1');
  // The breakdown keeps every model of the range.
  await expect(page.locator('.usage-models tbody tr')).toHaveCount(2);
  await page.getByLabel('模型').selectOption('');
  // A computer the service has no name for goes by the start of its ID; requests of no computer come last
  // and cannot be picked.
  const computers = page.locator('.usage-devices tbody tr');
  await expect(computers).toHaveCount(3);
  await expect(computers.first()).toContainText(laptop.slice(0, 8));
  await expect(computers.first()).toContainText('59.4%');
  await expect(computers.nth(1)).toContainText('未归属到电脑');
  await expect(page.getByLabel('电脑', { exact: true }).locator('option')).toHaveCount(3);
  await page.getByLabel('电脑', { exact: true }).selectOption(tower);
  await expect(page.locator('.usage-log tbody tr')).toHaveCount(1);
  await expect(tiles).toContainText('请求数1');
  await expect(page.locator('.usage-models tbody tr')).toHaveCount(1);
  // The breakdown keeps every computer of the range.
  await expect(computers).toHaveCount(3);
  await page.getByLabel('电脑', { exact: true }).selectOption('');

  // More records than one page holds: the pager walks them from the newest and jumps by number.
  const more = new DatabaseSync(resolve('.local/ui-test/sessions/sessions.sqlite'));
  try {
    const insert = more.prepare(`INSERT INTO api_requests
      (at, session_id, model, input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens, cost_usd, duration_ms, ttft_ms, source, request_id)
      VALUES (?, NULL, 'claude-opus-5-5', ?, 10, 0, 0, 0.01, 2000, 500, 'sdk', ?)`);
    for (let number = 1; number <= 120; number++)
      insert.run(Date.now() - 3600_000 - number * 1000, number, `ui-${Date.now()}-page-${number}`);
  } finally {
    more.close();
  }
  await page.getByRole('button', { name: '刷新调用日志', exact: true }).click();
  const pager = page.getByRole('navigation', { name: '调用记录翻页' });
  await expect(pager).toContainText('/ 3 页');
  await expect(pager).toContainText('共 123 条');
  await expect(page.locator('.usage-log tbody tr')).toHaveCount(50);
  // A long page scrolls under its heading, which keeps its height rather than letting its title run over the rows.
  expect(
    await page
      .locator('.account-heading')
      .evaluate((heading) => heading.scrollHeight <= heading.clientHeight),
  ).toBe(true);
  await expect(pager.getByRole('button', { name: '上一页' })).toBeDisabled();
  await pager.getByRole('button', { name: '下一页' }).click();
  await expect(pager.getByLabel('页码')).toHaveValue('2');
  await expect(page.locator('.usage-log tbody tr')).toHaveCount(50);
  await pager.getByLabel('页码').fill('3');
  await pager.getByLabel('页码').press('Enter');
  await expect(page.locator('.usage-log tbody tr')).toHaveCount(23);
  // The record stored first is the last row of the last page.
  await expect(page.locator('.usage-log tbody tr').last()).toContainText('$0.75');
  await expect(pager.getByRole('button', { name: '下一页' })).toBeDisabled();
  await pager.getByLabel('页码').fill('9');
  await pager.getByLabel('页码').press('Enter');
  await expect(pager.getByLabel('页码')).toHaveValue('3');
  await page.screenshot({ path: resolve(screenshots, 'usage-pages.png'), fullPage: true });
  await page.getByRole('button', { name: '返回账号', exact: true }).click();
  await expect(
    page
      .getByRole('region', { name: '账号信息' })
      .getByRole('heading', { name: '账号与额度', exact: true }),
  ).toBeVisible();
});

test('Electron remembers the sign-in, connects on the next launch and stays in the tray when closed', async () => {
  test.skip(process.platform !== 'win32', 'Windows desktop smoke test');
  // Starts of the program one after another, each some seconds.
  test.slow();
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(process.env))
    if (value !== undefined && name !== 'ELECTRON_RUN_AS_NODE') env[name] = value;
  const profile = resolve('.local/ui-test/profile-remember');
  rmSync(profile, { recursive: true, force: true });
  const launch = () =>
    _electron.launch({
      // As the sign-in window starts it: signing in by itself once the token is remembered.
      args: [
        resolve('apps/desktop'),
        '--smoke-test',
        '--lang=zh-CN',
        ...connectionArgs(profile),
        '--sign-in',
      ],
      env,
    });
  let application = await launch();
  try {
    const launcher = await application.firstWindow();
    await launcher.getByLabel('自动登录', { exact: true }).check();
    await expect(launcher.getByLabel('记住凭据', { exact: true })).toBeChecked();
    await login(launcher, false);
    await expect((await connectionWindow(application)).locator('.connection-status')).toContainText(
      '已连接',
    );
  } finally {
    await application.close();
  }
  const saved = readFileSync(resolve(connectionDirectory(profile), 'settings.json'), 'utf8');
  expect(saved).not.toContain(connection().token);
  application = await launch();
  try {
    // The sign-in window signs in by itself, and gives way to the connection's window.
    const page = await connectionWindow(application);
    await expect(page.locator('.connection-status')).toContainText('已连接');
    await expect
      .poll(() => application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length))
      .toBe(1);
    // Closing the window keeps the application and its connection alive.
    await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].close());
    expect(
      await application.evaluate(({ BrowserWindow }) => {
        const [window] = BrowserWindow.getAllWindows();
        return !!window && !window.isVisible();
      }),
    ).toBe(true);
    await expect(page.locator('.connection-status')).toContainText('已连接');
    await page.getByRole('button', { name: '设置与账号', exact: true }).click();
    // Signing out ends the process, which gives way to a sign-in window of a process of its own.
    const ended = application.process();
    await page.getByRole('menuitem', { name: '断开连接', exact: true }).click();
    if (ended.exitCode === null) await new Promise((done) => ended.once('exit', done));
  } finally {
    // The process it started holds Playwright's pipe to this one, whose close does not come until it goes.
    endStrays(profile);
    await application.close();
  }
  // Drafts are on disk as soon as they are saved: killing the process does not lose them.
  const drafts = resolve(connectionDirectory(profile), 'drafts.json');
  const since = Date.now();
  application = await launch();
  const page = await connectionWindow(application);
  // Once the page has read the drafts kept and written them back, as it does when it starts.
  await expect(page.locator('.connection-status')).toContainText('已连接');
  await expect
    .poll(() => (existsSync(drafts) ? statSync(drafts).mtimeMs : 0), { timeout: 15000 })
    .toBeGreaterThanOrEqual(since);
  await page.evaluate(() => window.desktop!.saveDrafts({ 会话: '写了很久的草稿' }));
  execFileSync('taskkill', ['/pid', String(application.process().pid), '/t', '/f']);
  application = await launch();
  try {
    const page = await connectionWindow(application);
    expect(await page.evaluate(() => window.desktop!.loadDrafts())).toEqual({
      会话: '写了很久的草稿',
    });
    // The schedule file exists from the first launch, and an edit made outside the window reaches it,
    // byte-order mark or not.
    const file = resolve(connectionDirectory(profile), 'schedules.json');
    // The window reads the file itself once it has connected; the edit below has to come after that.
    await expect(page.locator('.shell')).toBeVisible();
    const loaded = await page.evaluate(() => window.desktop!.loadSchedules(''));
    expect(loaded.path).toBe(file);
    expect(JSON.parse(loaded.text).tasks).toEqual([]);
    await page.evaluate(() => {
      window.desktop!.onSchedulesChanged((text) => {
        (window as unknown as { edited: string }).edited = text;
      });
    });
    writeFileSync(file, '\uFEFF{"tasks":[{"id":"外部"}]}');
    await expect
      .poll(() => page.evaluate(() => (window as unknown as { edited?: string }).edited), {
        timeout: 15000,
      })
      .toBe('{"tasks":[{"id":"外部"}]}');
  } finally {
    await application.close();
  }
});
