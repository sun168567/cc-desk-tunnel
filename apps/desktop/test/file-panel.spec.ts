import { test, expect, _electron } from '@playwright/test';
import type { ElectronApplication, Page } from '@playwright/test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { crc32, deflateSync } from 'node:zlib';
import { connectionArgs, signInWindow } from './helpers.ts';

// Pictures of the panel for a review, when asked for.
const shot = async (page: Page, name: string) => {
  if (!process.env.FILE_SHOTS) return;
  const directory = resolve(process.env.FILE_SHOTS);
  mkdirSync(directory, { recursive: true });
  await page.screenshot({ path: join(directory, `${name}.png`) });
};

async function setTheme(application: ElectronApplication, page: Page, theme: 'light' | 'dark') {
  const next = await page.evaluate(async (chosen) => {
    const saved = JSON.parse(localStorage.getItem('proxy-prefs') ?? '{}');
    const updated = { ...saved, theme: chosen };
    localStorage.setItem('proxy-prefs', JSON.stringify(updated));
    document.documentElement.dataset.theme = chosen;
    await window.desktop?.saveShared('prefs', updated);
    return updated;
  }, theme);
  await application.evaluate(
    ({ BrowserWindow, nativeTheme }, { updated, chosen }) => {
      nativeTheme.themeSource = chosen;
      for (const win of BrowserWindow.getAllWindows()) {
        win.webContents.send('shared:changed', 'prefs', updated);
      }
    },
    { updated: next, chosen: theme },
  );
  await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
}

async function setPanelWidth(page: Page, targetWidth: number) {
  const panel = page.getByRole('complementary', { name: '文件' });
  const current = (await panel.boundingBox())!;
  const delta = targetWidth - current.width;
  if (Math.abs(delta) < 4) return;
  const handle = panel.getByRole('separator', { name: '调整文件面板宽度' });
  const box = (await handle.boundingBox())!;
  await page.mouse.move(box.x + 4, box.y + 200);
  await page.mouse.down();
  await page.mouse.move(box.x - delta, box.y + 200);
  await page.mouse.up();
}

// A picture past the 2MB the panel reads of other files: 1024×800, stored without compression.
function largePng() {
  const width = 1024;
  const height = 800;
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(crc32(body), body.length + 4);
    return out;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 2], 8);
  const rows = Buffer.alloc(height * (1 + width * 3), 0x60);
  for (let row = 0; row < height; row++) rows[row * (1 + width * 3)] = 0;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(rows, { level: 0 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

function makeSampleProject(base: string) {
  const project = join(base, '示例项目');
  mkdirSync(join(project, 'docs'), { recursive: true });
  mkdirSync(join(project, 'src', 'components', 'viewer'), { recursive: true });
  writeFileSync(
    join(project, 'README.md'),
    [
      '# 示例项目',
      '',
      '## 功能概览',
      '',
      '面向桌面端的远程开发工作台，支持多标签代码浏览与跨设备传输。',
      '',
      '### 查看器要点',
      '',
      '- 第一条：单击预览，双击固定标签页',
      '- 第二条：语法高亮、代码折叠与文件内查找',
      '',
      '```ts',
      'export const ready = true;',
      '```',
      '',
    ].join('\n'),
  );
  const sampleCode = [
    "import { resolve } from 'node:path';",
    '',
    'export interface TaskItem {',
    '  id: string;',
    '  title: string;',
    '  done: boolean;',
    '}',
    '',
    '// Computes a human-readable summary for the active workspace.',
    'export function summarizeTasks(items: readonly TaskItem[], rootDir = "."): string {',
    '  const completed = items.filter((item) => item.done).length;',
    '  const location = resolve(rootDir, "tasks.json");',
    '  return `${completed}/${items.length} completed in ${location}`;',
    '}',
    '',
    ...Array.from({ length: 300 }, (_, line) => `export const value${line} = ${line};`),
  ].join('\n');
  writeFileSync(join(project, 'src', 'main.ts'), sampleCode);
  writeFileSync(
    join(project, 'src', 'components', 'viewer', 'CodeCard.tsx'),
    'export function CodeCard({ title }: { title: string }) {\n  return <section className="card">{title}</section>;\n}\n',
  );
  writeFileSync(
    join(project, 'Dockerfile'),
    'FROM node:24-alpine\nWORKDIR /app\nCMD ["node", "index.js"]\n',
  );
  writeFileSync(join(project, 'docs', 'notes.txt'), '开发笔记：第一阶段验证记录');
  writeFileSync(join(project, 'scratch.txt'), '临时草稿');
  writeFileSync(join(project, 'data.bin'), Buffer.from([0, 1, 2, 3, 0, 5]));
  writeFileSync(
    join(project, 'docs', 'icon.png'),
    readFileSync(resolve('apps/desktop/electron/icon.png')),
  );
  writeFileSync(join(project, 'docs', 'large.png'), largePng());
  const outside = join(base, 'outside');
  mkdirSync(outside);
  writeFileSync(join(outside, 'upload.txt'), 'uploaded');
  return { project, outside };
}

function launchEnv() {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(process.env))
    if (value !== undefined && name !== 'ELECTRON_RUN_AS_NODE') env[name] = value;
  return env;
}

// The file panel on this computer's files: project tree, preview, upload conflict, mkdir/rename/remove with tab sync,
// and full-page middle folder table.
test('Electron: the file panel shows the project, previews files and copies, renames and removes them', async () => {
  test.setTimeout(150_000);
  const profile = resolve('.local/ui-test/profile-files');
  rmSync(profile, { recursive: true, force: true });
  const base = mkdtempSync(join(tmpdir(), 'cc-file-panel-'));
  const { project, outside } = makeSampleProject(base);
  const application = await _electron.launch({
    args: [resolve('apps/desktop'), '--smoke-test', '--lang=zh-CN', ...connectionArgs(profile)],
    env: launchEnv(),
  });
  try {
    const page = await signInWindow(application);
    await application.evaluate(({ BrowserWindow }) => {
      const win =
        BrowserWindow.getAllWindows().find((entry) => entry.isVisible()) ??
        BrowserWindow.getAllWindows()[0];
      win?.setContentSize(1440, 900);
    });
    await application.evaluate(
      ({ dialog }, { project, picks }) => {
        dialog.showOpenDialog = (async (_window: unknown, options: { properties?: string[] }) => ({
          canceled: false,
          filePaths: options.properties?.includes('openFile') ? picks.shift() : [project],
        })) as typeof dialog.showOpenDialog;
      },
      { project, picks: [[join(outside, 'upload.txt')], [join(outside, 'upload.txt')]] },
    );
    await page.getByRole('button', { name: '添加项目', exact: true }).click();
    // Hold the home lookup until the session has opened its own directory.
    // This forces the late reply without sleeps or changing the service.
    const home = await application.evaluateHandle(({ ipcMain }, directory) => {
      let release: () => void;
      const result = new Promise<string>((resolve) => {
        release = () => resolve(directory);
      });
      let asked = false;
      ipcMain.removeHandler('panel:home');
      ipcMain.handle('panel:home', () => {
        asked = true;
        return result;
      });
      return { asked: () => asked, release: () => release() };
    }, outside);
    await page.getByRole('button', { name: /打开文件面板/ }).click();
    await expect.poll(() => home.evaluate((lookup) => lookup.asked())).toBe(true);
    await page.getByRole('button', { name: `新建会话 · ${project}`, exact: true }).click();
    const panel = page.getByRole('complementary', { name: '文件' });
    await expect(panel.getByRole('tab', { name: '本机' })).toHaveCount(0);
    await expect(panel.locator('.file-crumb-list .current')).toHaveText('示例项目');
    await home.evaluate((lookup) => lookup.release());
    await home.dispose();
    const row = (name: string) => panel.locator('.file-tree .file-row', { hasText: name }).first();
    await expect(row('docs')).toBeVisible();
    await expect(row('README.md')).toBeVisible();
    await expect(page.getByRole('textbox', { name: '消息' })).toBeInViewport();

    // Narrow: a click picks the file, as in a file manager; a double click opens it over the tree, and the tree
    // comes back with the tabs still at the top.
    await row('README.md').click();
    await expect(row('README.md')).toHaveClass(/selected/);
    const preview = panel.getByRole('region', { name: '文件预览' });
    await expect(preview).toHaveCount(0);
    await row('README.md').dblclick();
    await expect(preview.getByRole('heading', { name: '示例项目' })).toBeVisible();
    await preview.getByRole('button', { name: '原文', exact: true }).click();
    await expect(preview.locator('.file-code .cm-content')).toContainText('- 第一条');
    await panel.getByRole('button', { name: '返回目录', exact: true }).click();
    await expect(panel.locator('.file-tree')).toBeVisible();
    await expect(panel.locator('.file-tab', { hasText: 'README.md' })).toBeVisible();

    // Side-by-side wide layout, the preview pane switched on: the file picked shows beside the tree, images and
    // binaries too.
    await page.getByRole('button', { name: '收起侧栏', exact: true }).click();
    await setPanelWidth(page, 760);
    const previewPane = panel.getByRole('button', { name: '预览窗格', exact: true });
    await expect(previewPane).toHaveAttribute('aria-pressed', 'false');
    await previewPane.click();
    await expect(previewPane).toHaveAttribute('aria-pressed', 'true');
    await row('docs').click();
    await row('icon.png').click();
    await expect
      .poll(() =>
        preview.locator('img.file-image').evaluate((image: HTMLImageElement) => image.naturalWidth),
      )
      .toBeGreaterThan(0);
    // A picture past 2MB shows to its last row: what is not read stays transparent.
    await row('large.png').click();
    await expect
      .poll(() =>
        preview.locator('img.file-image').evaluate((image: HTMLImageElement) => {
          if (!image.complete || image.naturalWidth !== 1024) return -1;
          const canvas = document.createElement('canvas');
          canvas.width = image.naturalWidth;
          canvas.height = image.naturalHeight;
          const context = canvas.getContext('2d')!;
          context.drawImage(image, 0, 0);
          return context.getImageData(0, canvas.height - 1, 1, 1).data[3];
        }),
      )
      .toBe(255);
    await row('data.bin').click();
    await expect(preview).toContainText('无法预览');

    // Upload and conflict skip.
    await panel.getByRole('button', { name: '上传文件…', exact: true }).click();
    await expect(row('upload.txt')).toBeVisible();
    await panel.getByRole('button', { name: '上传文件…', exact: true }).click();
    const conflict = page.getByRole('dialog').filter({ hasText: '目标位置已有同名项' });
    await expect(conflict).toContainText('upload.txt');
    await conflict.getByRole('button', { name: '跳过', exact: true }).click();

    // Renaming and deleting an open file synchronizes its open tab.
    await row('scratch.txt').dblclick();
    await expect(panel.locator('.file-tab.pinned', { hasText: 'scratch.txt' })).toBeVisible();
    await row('scratch.txt').click({ button: 'right' });
    await page.getByRole('menuitem', { name: '重命名' }).click();
    await page
      .getByRole('dialog')
      .filter({ hasText: '重命名' })
      .getByLabel('名称')
      .fill('scratch-renamed.txt');
    await page.getByRole('button', { name: '确定', exact: true }).click();
    await expect(row('scratch-renamed.txt')).toBeVisible();
    await expect(
      panel.locator('.file-tab.pinned', { hasText: 'scratch-renamed.txt' }),
    ).toBeVisible();

    await row('scratch-renamed.txt').click({ button: 'right' });
    await page.getByRole('menuitem', { name: '删除' }).click();
    await page
      .getByRole('dialog')
      .filter({ hasText: '删除' })
      .getByRole('button', { name: '删除' })
      .click();
    await expect(row('scratch-renamed.txt')).toHaveCount(0);
    await expect(panel.locator('.file-tab', { hasText: 'scratch-renamed.txt' })).toHaveCount(0);

    // Create, rename and delete folder via context menu.
    await panel.locator('.file-tree').click({ button: 'right', position: { x: 60, y: 360 } });
    await page.getByRole('menuitem', { name: '新建文件夹' }).click();
    await page
      .getByRole('dialog')
      .filter({ hasText: '新建文件夹' })
      .getByLabel('名称')
      .fill('新文件夹');
    await page.getByRole('button', { name: '确定', exact: true }).click();
    await expect(row('新文件夹')).toBeVisible();
    expect(existsSync(join(project, '新文件夹'))).toBe(true);
    await row('新文件夹').click({ button: 'right' });
    await page.getByRole('menuitem', { name: '重命名' }).click();
    await page.getByRole('dialog').filter({ hasText: '重命名' }).getByLabel('名称').fill('改名后');
    await page.getByRole('button', { name: '确定', exact: true }).click();
    await expect(row('改名后')).toBeVisible();
    await row('改名后').click({ button: 'right' });
    await page.getByRole('menuitem', { name: '删除' }).click();
    await page
      .getByRole('dialog')
      .filter({ hasText: '删除' })
      .getByRole('button', { name: '删除' })
      .click();
    await expect(row('改名后')).toHaveCount(0);
    expect(existsSync(join(project, '改名后'))).toBe(false);
    expect(readFileSync(join(project, 'upload.txt'), 'utf8')).toBe('uploaded');

    // Full-page layout: middle folder table navigates into `src` and previews `main.ts`.
    await row('data.bin').click();
    await panel.getByRole('button', { name: '展开为整页', exact: true }).click();
    const list = panel.locator('.file-list');
    await expect(list).toContainText('README.md');
    await list.getByRole('row', { name: /src/ }).dblclick();
    await expect(list).toContainText('main.ts');
    await expect(list.locator('tr.selected')).toHaveCount(0);
    await page.keyboard.press('Delete');
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await list.getByRole('row', { name: /main\.ts/ }).click();
    await expect(panel.getByRole('region', { name: '文件预览' })).toContainText('summarizeTasks');
    await expect(page.locator('.workspace')).toBeHidden();
    await panel.getByRole('button', { name: '收回侧栏', exact: true }).click();
    await expect(page.getByRole('textbox', { name: '消息' })).toBeInViewport();

    // Toggle shortcut preserves panel location.
    const filePanelShortcut =
      process.platform === 'darwin' ? 'Meta+Shift+KeyE' : 'Control+Shift+KeyE';
    await page.keyboard.press(filePanelShortcut);
    await expect(panel).toHaveCount(0);
    await page.keyboard.press(filePanelShortcut);
    await expect(panel.locator('.file-crumb-list .current')).toHaveText('示例项目');
  } finally {
    await application.close();
    rmSync(base, { recursive: true, force: true });
  }
});

// Content freshness on disk edits, per-session tab restoration, keyboard tab switching, tab context menu, Ctrl+F
// selection seeding, and built-in Go-to-line dialog.
test('Electron: viewer reloads files modified on disk and supports keyboard tabs, session restore, Ctrl+F and Go-to-line', async () => {
  test.setTimeout(150_000);
  const profile = resolve('.local/ui-test/profile-files-actions');
  rmSync(profile, { recursive: true, force: true });
  const base = mkdtempSync(join(tmpdir(), 'cc-file-actions-'));
  const { project } = makeSampleProject(base);
  const application = await _electron.launch({
    args: [resolve('apps/desktop'), '--smoke-test', '--lang=zh-CN', ...connectionArgs(profile)],
    env: launchEnv(),
  });
  try {
    const page = await signInWindow(application);
    await application.evaluate(({ BrowserWindow }) => {
      const win =
        BrowserWindow.getAllWindows().find((entry) => entry.isVisible()) ??
        BrowserWindow.getAllWindows()[0];
      win?.setContentSize(1440, 900);
    });
    await application.evaluate(
      ({ dialog }, { project }) => {
        dialog.showOpenDialog = (async () => ({
          canceled: false,
          filePaths: [project],
        })) as typeof dialog.showOpenDialog;
      },
      { project },
    );
    await page.getByRole('button', { name: '添加项目', exact: true }).click();
    await page.getByRole('button', { name: `新建会话 · ${project}`, exact: true }).click();
    await page.getByRole('button', { name: /打开文件面板/ }).click();

    const panel = page.getByRole('complementary', { name: '文件' });
    const preview = panel.getByRole('region', { name: '文件预览' });
    const row = (name: string) => panel.locator('.file-tree .file-row', { hasText: name }).first();

    // Open two pinned tabs in session 1, then verify a second session starts empty and switching back restores them.
    await row('docs').click();
    await row('notes.txt').dblclick();
    await expect(panel.locator('.file-tab.pinned', { hasText: 'notes.txt' })).toBeVisible();
    await expect(preview.locator('.file-code .cm-content')).toContainText(
      '开发笔记：第一阶段验证记录',
    );
    await panel.getByRole('button', { name: '返回目录', exact: true }).click();
    await expect(panel.getByRole('button', { name: '回到文件', exact: true })).toBeVisible();
    await row('README.md').dblclick();
    await expect(panel.locator('.file-tab')).toHaveCount(2);

    await page.locator('.sidebar .project-group > h2').first().hover();
    await page.getByRole('button', { name: `新建会话 · ${project}`, exact: true }).click();
    await expect(panel.locator('.file-tab')).toHaveCount(0);
    await page.locator('.sidebar .session-row:not(.selected) .session-select').first().click();
    await expect(panel.locator('.file-tab')).toHaveCount(2);

    // Side-by-side wide layout: make `notes.txt` the active displayed tab so its content is cached, modify it on disk,
    // and verify clicking `notes.txt` in the tree re-reads the updated content in place.
    await page.getByRole('button', { name: '收起侧栏', exact: true }).click();
    await setPanelWidth(page, 760);
    await panel.getByRole('button', { name: '预览窗格', exact: true }).click();
    await panel.locator('.file-tab', { hasText: 'notes.txt' }).click();
    await expect(preview.locator('.file-code .cm-content')).toContainText(
      '开发笔记：第一阶段验证记录',
    );
    writeFileSync(join(project, 'docs', 'notes.txt'), '开发笔记：磁盘已更新的最新内容\n');
    await row('docs').click();
    await row('notes.txt').click();
    await expect(preview.locator('.file-code .cm-content')).toContainText(
      '开发笔记：磁盘已更新的最新内容',
    );

    // Keyboard navigation on tab bar + context menu (close right & close others).
    await row('src').click();
    await row('main.ts').dblclick();
    await row('Dockerfile').dblclick();
    const dockerTab = panel.locator('.file-tab.pinned', { hasText: 'Dockerfile' });
    await expect(dockerTab).toBeVisible();
    await dockerTab.focus();
    await page.keyboard.press('ArrowLeft');
    await expect(panel.locator('.file-tab', { hasText: 'main.ts' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    await page.keyboard.press('ArrowRight');
    await expect(dockerTab).toHaveAttribute('aria-selected', 'true');

    await panel.locator('.file-tab', { hasText: 'main.ts' }).click({ button: 'right' });
    await page.getByRole('menuitem', { name: '关闭右侧' }).click();
    await expect(panel.locator('.file-tab', { hasText: 'Dockerfile' })).toHaveCount(0);

    await panel.locator('.file-tab', { hasText: 'main.ts' }).click({ button: 'right' });
    await page.getByRole('menuitem', { name: '关闭其他' }).click();
    await expect(panel.locator('.file-tab')).toHaveCount(1);
    await expect(panel.locator('.file-tab')).toContainText('main.ts');

    // Ctrl/Cmd+F opens search from the tree, and pressing Ctrl/Cmd+F again while open seeds the newly selected word.
    const findKey = process.platform === 'darwin' ? 'Meta+KeyF' : 'Control+KeyF';
    await panel.locator('[role="treeitem"]', { hasText: 'main.ts' }).first().focus();
    await page.keyboard.press(findKey);
    const searchInput = preview.locator('.cm-file-search-input');
    await expect(searchInput).toBeFocused();
    await searchInput.fill('summarizeTasks');
    await expect(preview.locator('.cm-file-search-count')).toHaveText('1 / 1');
    await preview.locator('.file-code .cm-line span', { hasText: 'TaskItem' }).first().dblclick();
    await page.keyboard.press(findKey);
    await expect(searchInput).toHaveValue('TaskItem');
    await expect(preview.locator('.cm-file-search-count')).toHaveText('1 / 2');

    // Opening other files (both uncached and cached) while Find is open keeps the search bar open without stealing focus.
    await panel.locator('[role="treeitem"]', { hasText: 'main.ts' }).first().focus();
    await expect(searchInput).not.toBeFocused();
    await row('Dockerfile').click();
    await expect(preview.locator('.file-code .cm-content')).toContainText('FROM node:24-alpine');
    await expect(searchInput).toBeVisible();
    await expect(searchInput).not.toBeFocused();
    await row('main.ts').click();
    await expect(preview.locator('.file-code .cm-content')).toContainText('summarizeTasks');
    await expect(searchInput).toBeVisible();
    await expect(searchInput).not.toBeFocused();
    await searchInput.focus();
    await searchInput.press('Escape');
    await expect(preview.locator('.cm-file-search')).toHaveCount(0);

    // Built-in Go-to-line dialog scrolls a 316-line file to an off-screen target line and marks `.cm-activeLine`.
    await panel.locator('.file-tab', { hasText: 'main.ts' }).click();
    expect(await preview.locator('.cm-scroller').evaluate((el) => el.scrollTop)).toBeLessThan(80);
    await preview.getByRole('button', { name: '更多打开方式', exact: true }).click();
    await page.getByRole('menuitem', { name: '跳到行' }).click();
    const gotoDialog = preview.locator('.cm-dialog.cm-goto-line');
    await expect(gotoDialog).toBeVisible();
    await gotoDialog.locator('input[name="line"]').fill('236');
    await gotoDialog.locator('input[name="line"]').press('Enter');
    await expect(gotoDialog).toHaveCount(0);
    await expect(preview.locator('.cm-activeLine')).toContainText('export const value220 = 220;');
    await expect(preview.locator('.cm-activeLine')).toBeInViewport();
    const savedScrollTop = await preview.locator('.cm-scroller').evaluate((el) => el.scrollTop);
    expect(savedScrollTop).toBeGreaterThan(2000);

    // B6 scroll preservation: switching to another code tab and a rendered Markdown tab (unmounting CodeViewer),
    // then re-opening `main.ts` from the tree preserves its scroll offset.
    await row('Dockerfile').dblclick();
    await expect(preview.locator('.file-code .cm-content')).toContainText('FROM node:24-alpine');
    expect(await preview.locator('.cm-scroller').evaluate((el) => el.scrollTop)).toBe(0);
    await row('README.md').click();
    await expect(preview.getByRole('heading', { name: '示例项目' })).toBeVisible();
    await row('main.ts').click();
    await expect
      .poll(() =>
        preview
          .locator('.cm-scroller')
          .evaluate((el, target) => Math.abs(el.scrollTop - target), savedScrollTop),
      )
      .toBeLessThan(40);
    await expect(preview.locator('.cm-activeLine')).toContainText('export const value220 = 220;');
    await expect(preview.locator('.cm-activeLine')).toBeInViewport();
  } finally {
    await application.close();
    rmSync(base, { recursive: true, force: true });
  }
});

// Preview replacement, collapsible breadcrumbs, word wrap persistence, and light/dark review screenshots across
// narrow (~560px) and full-page layouts (including narrow tree view with open tabs).
test('Electron: tabs, breadcrumbs, syntax highlighting and in-file search work across light and dark themes', async () => {
  test.setTimeout(150_000);
  const profile = resolve('.local/ui-test/profile-files-viewer');
  rmSync(profile, { recursive: true, force: true });
  const base = mkdtempSync(join(tmpdir(), 'cc-file-viewer-'));
  const { project } = makeSampleProject(base);
  const application = await _electron.launch({
    args: [resolve('apps/desktop'), '--smoke-test', '--lang=zh-CN', ...connectionArgs(profile)],
    env: launchEnv(),
  });
  try {
    const page = await signInWindow(application);
    await application.evaluate(({ BrowserWindow }) => {
      const win =
        BrowserWindow.getAllWindows().find((entry) => entry.isVisible()) ??
        BrowserWindow.getAllWindows()[0];
      win?.setContentSize(1440, 900);
    });
    await setTheme(application, page, 'light');
    await application.evaluate(
      ({ dialog }, { project }) => {
        dialog.showOpenDialog = (async () => ({
          canceled: false,
          filePaths: [project],
        })) as typeof dialog.showOpenDialog;
      },
      { project },
    );
    await page.getByRole('button', { name: '添加项目', exact: true }).click();
    await page.getByRole('button', { name: `新建会话 · ${project}`, exact: true }).click();
    await page.getByRole('button', { name: '收起侧栏', exact: true }).click();
    await page.getByRole('button', { name: /打开文件面板/ }).click();

    const panel = page.getByRole('complementary', { name: '文件' });
    const row = (name: string) => panel.locator('.file-tree .file-row', { hasText: name }).first();
    await setPanelWidth(page, 560);
    await row('src').click();
    await row('docs').click();
    await expect(panel.locator('.file-indent-guide').first()).toBeVisible();
    await shot(page, '亮色-1-窄栏-目录树');

    // Preview tab replacement: previewing notes.txt then README.md from the menu reuses the single preview tab.
    const previewOf = async (name: string) => {
      await row(name).click({ button: 'right' });
      await page.getByRole('menuitem', { name: '预览', exact: true }).click();
    };
    await previewOf('notes.txt');
    const preview = panel.getByRole('region', { name: '文件预览' });
    await expect(panel.locator('.file-tab.preview')).toContainText('notes.txt');
    await expect(panel.locator('.file-tab')).toHaveCount(1);
    await panel.getByRole('button', { name: '返回目录', exact: true }).click();

    await previewOf('README.md');
    await expect(panel.locator('.file-tab')).toHaveCount(1);
    await expect(panel.locator('.file-tab.preview')).toContainText('README.md');
    await expect(preview.getByRole('heading', { name: '示例项目' })).toBeVisible();
    await page.mouse.move(100, 100);
    await shot(page, '亮色-2-窄栏-Markdown与标签页');

    // Pinning README.md via double-click on its tab keeps it open when opening main.ts.
    await panel.locator('.file-tab.active').dblclick();
    await expect(panel.locator('.file-tab.pinned')).toContainText('README.md');
    await panel.getByRole('button', { name: '返回目录', exact: true }).click();

    await previewOf('main.ts');
    await expect(panel.locator('.file-tab')).toHaveCount(2);
    await expect(panel.locator('.file-tab.pinned')).toContainText('README.md');
    await expect(panel.locator('.file-tab.preview')).toContainText('main.ts');
    await expect(preview.locator('.file-code .cm-content')).toContainText('summarizeTasks');
    await expect(
      preview.locator('.file-code .cm-lineNumbers .cm-gutterElement', { hasText: /^1$/ }),
    ).toBeVisible();
    await expect
      .poll(() => preview.locator('.file-code .cm-line span[class]').count())
      .toBeGreaterThan(5);

    // Narrow mode back to tree: open tabs stay reachable at the top and clicking one returns to viewer.
    await panel.getByRole('button', { name: '返回目录', exact: true }).click();
    await expect(panel.locator('.file-tree')).toBeVisible();
    await expect(panel.locator('.file-tab')).toHaveCount(2);
    await shot(page, '亮色-5-窄栏-树与打开标签');
    await panel.locator('.file-tab', { hasText: 'main.ts' }).click();

    // Project-relative breadcrumbs: 示例项目 › src › main.ts
    await expect(preview.locator('.file-viewer-crumbs')).toContainText('示例项目');
    await expect(preview.locator('.file-viewer-crumbs')).toContainText('src');
    await expect(preview.locator('.file-viewer-crumbs .current')).toContainText('main.ts');

    // Search in file + word wrap persistence.
    await preview.getByRole('button', { name: '在文件中查找', exact: true }).click();
    const searchInput = preview.locator('.cm-file-search-input');
    await expect(searchInput).toBeFocused();
    await searchInput.fill('TaskItem');
    await expect(preview.locator('.cm-file-search-count')).toHaveText('1 / 2');
    await expect(preview.locator('.cm-searchMatch').first()).toBeVisible();
    await shot(page, '亮色-3-窄栏-代码高亮与查找');
    await searchInput.press('Escape');
    await expect(preview.locator('.cm-file-search')).toHaveCount(0);

    await preview.getByRole('button', { name: '自动换行', exact: true }).click();
    expect(await page.evaluate(() => localStorage.getItem('files:wordWrap'))).toBe('off');
    await preview.getByRole('button', { name: '自动换行', exact: true }).click();
    expect(await page.evaluate(() => localStorage.getItem('files:wordWrap'))).toBe('on');

    // Deep nested file collapses middle breadcrumb folders into "…" when narrow.
    await panel.getByRole('button', { name: '返回目录', exact: true }).click();
    await row('components').click();
    await row('viewer').click();
    await row('CodeCard.tsx').dblclick();
    await setPanelWidth(page, 380);
    const moreCrumbs = preview.getByRole('button', { name: '中间文件夹', exact: true });
    await expect(moreCrumbs).toBeVisible();
    await moreCrumbs.click();
    await expect(page.getByRole('menuitem', { name: 'components' })).toBeVisible();
    await page.keyboard.press('Escape');

    // Wide layout: double-clicking Dockerfile in the tree pins it; middle-click closes it.
    await setPanelWidth(page, 760);
    await expect(row('CodeCard.tsx')).toHaveClass(/active-tab/);
    await expect(row('README.md')).toHaveClass(/open-tab/);
    await row('Dockerfile').dblclick();
    await expect(panel.locator('.file-tab.pinned', { hasText: 'Dockerfile' })).toBeVisible();
    await panel.locator('.file-tab', { hasText: 'Dockerfile' }).click({ button: 'middle' });
    await expect(panel.locator('.file-tab', { hasText: 'Dockerfile' })).toHaveCount(0);

    // Also pin main.ts so full-page screenshot shows 3 tabs.
    await row('main.ts').dblclick();

    // Full-page layout in light and dark themes.
    await panel.getByRole('button', { name: '展开为整页', exact: true }).click();
    const list = panel.locator('.file-list');
    await row('README.md').click({ button: 'right' });
    await expect(page.getByRole('menuitem', { name: '预览' })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(list.getByRole('row', { name: /main\.ts/ })).toBeVisible();
    await expect(preview.locator('.file-code .cm-content')).toContainText('summarizeTasks');
    await expect(page.locator('.workspace')).toBeHidden();
    await page.mouse.move(10, 10);
    await shot(page, '亮色-4-整页-树与代码查看器');

    await setTheme(application, page, 'dark');
    await page.mouse.move(10, 10);
    await shot(page, '暗色-4-整页-树与代码查看器');

    // Narrow ~560px dark theme views: code + search + Open menu, Markdown, narrow tree with open tabs, and empty tree.
    await panel.getByRole('button', { name: '收回侧栏', exact: true }).click();
    await expect(page.getByRole('textbox', { name: '消息' })).toBeInViewport();
    await setPanelWidth(page, 560);

    await preview.getByRole('button', { name: '在文件中查找', exact: true }).click();
    await preview.locator('.cm-file-search-input').fill('TaskItem');
    await expect(preview.locator('.cm-file-search-count')).toHaveText('1 / 2');
    await preview.getByRole('button', { name: '更多打开方式', exact: true }).click();
    await expect(page.getByRole('menuitem', { name: '在树中显示' })).toBeVisible();
    await shot(page, '暗色-3-窄栏-代码高亮与查找');
    await page.keyboard.press('Escape');
    await preview.locator('.cm-file-search-input').press('Escape');

    await panel.locator('.file-tab', { hasText: 'README.md' }).click();
    await expect(preview.getByRole('heading', { name: '示例项目' })).toBeVisible();
    await page.mouse.move(100, 100);
    await shot(page, '暗色-2-窄栏-Markdown与标签页');

    await panel.getByRole('button', { name: '返回目录', exact: true }).click();
    await expect(panel.locator('.file-tree')).toBeVisible();
    await expect(panel.locator('.file-tab')).toHaveCount(3);
    await shot(page, '暗色-5-窄栏-树与打开标签');

    await panel.locator('.file-tab').first().click({ button: 'right' });
    await page.getByRole('menuitem', { name: '关闭其他' }).click();
    await panel.locator('.file-tab').first().click({ button: 'middle' });
    await expect(panel.locator('.file-tab')).toHaveCount(0);
    await page.mouse.move(10, 10);
    await shot(page, '暗色-1-窄栏-目录树');
  } finally {
    await application.close();
    rmSync(base, { recursive: true, force: true });
  }
});

// The path bar as a box: a folder or a file typed or pasted is gone to, and what cannot be says why and stays. On
// Windows, above a drive's root are the drives. FILE_SHOTS_BASE puts the folders where the pictures may show them.
test('Electron: a path typed in the bar is gone to, and on Windows the drives are above their roots', async () => {
  test.setTimeout(150_000);
  const profile = resolve('.local/ui-test/profile-files-path');
  rmSync(profile, { recursive: true, force: true });
  const shotsBase = process.env.FILE_SHOTS_BASE;
  if (shotsBase) mkdirSync(shotsBase, { recursive: true });
  const base = mkdtempSync(join(shotsBase ?? tmpdir(), 'cc-file-path-'));
  const { project, outside } = makeSampleProject(base);
  const application = await _electron.launch({
    args: [resolve('apps/desktop'), '--smoke-test', '--lang=zh-CN', ...connectionArgs(profile)],
    env: launchEnv(),
  });
  try {
    const page = await signInWindow(application);
    await application.evaluate(({ BrowserWindow }) => {
      const win =
        BrowserWindow.getAllWindows().find((entry) => entry.isVisible()) ??
        BrowserWindow.getAllWindows()[0];
      win?.setContentSize(1440, 900);
    });
    await application.evaluate(
      ({ dialog }, { project }) => {
        dialog.showOpenDialog = (async () => ({
          canceled: false,
          filePaths: [project],
        })) as typeof dialog.showOpenDialog;
      },
      { project },
    );
    await page.getByRole('button', { name: '添加项目', exact: true }).click();
    await page.getByRole('button', { name: `新建会话 · ${project}`, exact: true }).click();
    await page.getByRole('button', { name: '收起侧栏', exact: true }).click();
    await page.getByRole('button', { name: /打开文件面板/ }).click();
    const panel = page.getByRole('complementary', { name: '文件' });
    const panelShot = async (name: string) => {
      if (!process.env.FILE_SHOTS) return;
      mkdirSync(resolve(process.env.FILE_SHOTS), { recursive: true });
      await page.mouse.move(5, 5);
      await panel.screenshot({ path: join(resolve(process.env.FILE_SHOTS), `${name}.png`) });
    };
    await setPanelWidth(page, 560);
    const current = panel.locator('.file-crumb-list .current');
    await expect(current).toHaveText('示例项目');
    const box = panel.getByRole('textbox', { name: '要前往的路径' });

    // The bar's button turns it into a box holding where the panel is; Esc goes back to the bar and its button.
    await panel.getByRole('button', { name: '输入路径', exact: true }).click();
    await expect(box).toBeFocused();
    await expect(box).toHaveValue(project);
    await page.keyboard.press('Escape');
    await expect(box).toHaveCount(0);
    await expect(panel.getByRole('button', { name: '输入路径', exact: true })).toBeFocused();

    // A folder, pasted in quotes with the other slash: the panel goes there.
    await panel.getByRole('button', { name: '输入路径', exact: true }).click();
    await box.fill(`"${outside.replaceAll('\\', '/')}"`);
    await box.press('Enter');
    await expect(current).toHaveText('outside');
    await expect(box).toHaveCount(0);

    // A file: its folder, and the file opened in it.
    await panel.getByRole('button', { name: '输入路径', exact: true }).click();
    await box.fill(join(project, 'docs', 'notes.txt'));
    await box.press('Enter');
    await expect(panel.locator('.file-tab', { hasText: 'notes.txt' })).toBeVisible();
    await expect(panel.getByRole('region', { name: '文件预览' })).toContainText('开发笔记');

    // What is not there, or not a whole path, says why under the box, which keeps what was typed.
    await panel.getByRole('button', { name: '返回目录', exact: true }).click();
    await expect(
      panel.locator('.file-tree .file-row.selected', { hasText: 'notes.txt' }),
    ).toHaveCount(1);
    await panel.getByRole('button', { name: '输入路径', exact: true }).click();
    const missing = join(project, '不存在的文件夹');
    await box.fill(missing);
    await box.press('Enter');
    await expect(panel.getByRole('alert')).toContainText('不存在');
    await expect(box).toHaveValue(missing);
    await expect(box).toBeFocused();
    await expect(box).toHaveAttribute('aria-invalid', 'true');
    await panelShot('亮色-3-路径不存在');
    await box.fill('docs');
    await box.press('Enter');
    await expect(panel.getByRole('alert')).toContainText('完整路径');
    // Leaving the box goes back to the bar.
    await panel.locator('.file-tree').click({ position: { x: 40, y: 300 } });
    await expect(box).toHaveCount(0);
    // The file was shown in the session's project, where it is.
    await expect(current).toHaveText('示例项目');

    if (process.platform !== 'win32') return;
    // Up from a drive's root: the drives of this computer, first in the bar, each opening its root.
    const drive = project.slice(0, 2).toUpperCase();
    await panel.getByRole('button', { name: '输入路径', exact: true }).click();
    await box.fill(`${drive}\\`);
    await box.press('Enter');
    await expect(current).toHaveText(drive);
    await panel.getByRole('button', { name: '上一级', exact: true }).click();
    await expect(current).toHaveText('此电脑');
    const driveRow = panel.locator('.file-tree .file-row', { hasText: drive }).first();
    await expect(driveRow).toBeVisible();
    await expect(panel.getByRole('button', { name: '新建文件夹', exact: true })).toBeDisabled();
    // A whole drive is neither renamed nor removed from the panel.
    await driveRow.click({ button: 'right' });
    await expect(page.getByRole('menuitem', { name: '新建文件夹' })).toBeVisible();
    await expect(page.getByRole('menuitem', { name: '删除' })).toHaveCount(0);
    await expect(page.getByRole('menuitem', { name: '重命名' })).toHaveCount(0);
    await page.keyboard.press('Escape');
    await panelShot('亮色-1-此电脑');
    // The bar's empty part takes a path too; the drives are written as nothing.
    await panel.locator('.file-crumb-list').click({ position: { x: 300, y: 10 } });
    await expect(box).toBeFocused();
    await expect(box).toHaveValue('');
    await box.fill(base);
    await panelShot('亮色-2-输入路径');
    await box.press('Enter');
    await expect(current).toHaveText(base.split('\\').pop()!);
    await expect(panel.locator('.file-crumb-list button').first()).toHaveText('此电脑');
    await panel.locator('.file-crumb-list button').first().click();
    await expect(current).toHaveText('此电脑');

    if (!process.env.FILE_SHOTS) return;
    await setTheme(application, page, 'dark');
    await panelShot('暗色-1-此电脑');
    await panel.getByRole('button', { name: '输入路径', exact: true }).click();
    await box.fill(base);
    await panelShot('暗色-2-输入路径');
    await box.fill(missing);
    await box.press('Enter');
    await expect(panel.getByRole('alert')).toContainText('不存在');
    await panelShot('暗色-3-路径不存在');
  } finally {
    await application.close();
    rmSync(base, { recursive: true, force: true });
  }
});

// The panel picks as a file manager does: a click picks one entry and opens nothing, Ctrl and Shift pick more, the
// arrows move the pick, and the keys and the menu act on all that is picked; a double click or Enter opens.
test('Electron: the file panel picks entries as a file manager does, and its keys act on what is picked', async () => {
  test.setTimeout(150_000);
  const profile = resolve('.local/ui-test/profile-files-pick');
  rmSync(profile, { recursive: true, force: true });
  const base = mkdtempSync(join(tmpdir(), 'cc-file-pick-'));
  const { project } = makeSampleProject(base);
  const application = await _electron.launch({
    args: [resolve('apps/desktop'), '--smoke-test', '--lang=zh-CN', ...connectionArgs(profile)],
    env: launchEnv(),
  });
  try {
    const page = await signInWindow(application);
    await application.evaluate(({ BrowserWindow }) => {
      const win =
        BrowserWindow.getAllWindows().find((entry) => entry.isVisible()) ??
        BrowserWindow.getAllWindows()[0];
      win?.setContentSize(1440, 900);
    });
    await application.evaluate(
      ({ dialog }, { project }) => {
        dialog.showOpenDialog = (async () => ({
          canceled: false,
          filePaths: [project],
        })) as typeof dialog.showOpenDialog;
      },
      { project },
    );
    await page.getByRole('button', { name: '添加项目', exact: true }).click();
    await page.getByRole('button', { name: `新建会话 · ${project}`, exact: true }).click();
    await page.getByRole('button', { name: '收起侧栏', exact: true }).click();
    await page.getByRole('button', { name: /打开文件面板/ }).click();
    const panel = page.getByRole('complementary', { name: '文件' });
    const rows = panel.locator('.file-tree .file-row');
    const row = (name: string) => rows.filter({ hasText: name }).first();
    const picked = panel.locator('.file-tree .file-row.selected');
    await setPanelWidth(page, 760);
    await expect(row('README.md')).toBeVisible();
    const names = (await rows.allTextContents()).map((text) => text.trim());
    const at = (name: string) => names.findIndex((text) => text.startsWith(name));

    // A click picks and opens nothing: the preview pane is off at first.
    await row('Dockerfile').click();
    await expect(row('Dockerfile')).toHaveClass(/selected/);
    await expect(panel.locator('.file-tab')).toHaveCount(0);

    // Ctrl picks one more or takes it back; Shift picks the run from the last one clicked with Ctrl, as in Explorer.
    await row('scratch.txt').click({ modifiers: ['ControlOrMeta'] });
    await expect(picked).toHaveCount(2);
    await row('Dockerfile').click({ modifiers: ['ControlOrMeta'] });
    await expect(picked).toHaveCount(1);
    await row('data.bin').click({ modifiers: ['Shift'] });
    await expect(picked).toHaveCount(Math.abs(at('Dockerfile') - at('data.bin')) + 1);
    await expect(row('Dockerfile')).toHaveClass(/selected/);
    await expect(row('data.bin')).toHaveClass(/selected/);

    // On one of several picked, the menu is for them all: nothing in it is for one entry alone.
    await row('data.bin').click({ button: 'right' });
    await expect(page.getByRole('menuitem', { name: '删除' })).toBeVisible();
    await expect(page.getByRole('menuitem', { name: '复制', exact: true })).toBeVisible();
    await expect(page.getByRole('menuitem', { name: '重命名' })).toHaveCount(0);
    await page.keyboard.press('Escape');

    // The arrows move the pick, Shift with them reaches further; Enter opens.
    await row('README.md').click();
    await page.keyboard.press('ArrowDown');
    await expect(rows.nth(at('README.md') + 1)).toHaveClass(/selected/);
    await expect(picked).toHaveCount(1);
    await page.keyboard.press('Shift+ArrowUp');
    await page.keyboard.press('Shift+ArrowUp');
    await expect(picked).toHaveCount(3);
    await row('README.md').click();
    await page.keyboard.press('Enter');
    await expect(panel.locator('.file-tab.pinned', { hasText: 'README.md' })).toBeVisible();

    // Ctrl+A picks all that is shown; F2 renames the one picked.
    await row('README.md').click();
    await page.keyboard.press('ControlOrMeta+KeyA');
    await expect(picked).toHaveCount(names.length);
    await row('Dockerfile').click();
    await page.keyboard.press('F2');
    const rename = page.getByRole('dialog').filter({ hasText: '重命名' });
    await expect(rename.getByLabel('名称')).toHaveValue('Dockerfile');
    await rename.getByRole('button', { name: '取消' }).click();

    // Only visible picks belong to a filtered tree's context menu.
    await row('scratch.txt').click();
    await row('data.bin').click({ modifiers: ['ControlOrMeta'] });
    const filter = panel.locator('.file-filter input');
    await filter.fill('scratch');
    await expect(row('data.bin')).toHaveCount(0);
    await row('scratch.txt').click({ button: 'right' });
    await page.getByRole('menuitem', { name: '删除', exact: true }).click();
    await expect(page.getByRole('dialog')).toContainText('scratch.txt');
    await page.getByRole('button', { name: '取消', exact: true }).click();
    await filter.clear();

    // Delete removes all that is picked, once asked.
    await row('scratch.txt').click();
    await row('data.bin').click({ modifiers: ['ControlOrMeta'] });
    await page.keyboard.press('Delete');
    const remove = page.getByRole('dialog').filter({ hasText: '删除' });
    await expect(remove).toContainText('2');
    await remove.getByRole('button', { name: '删除' }).click();
    await expect(row('scratch.txt')).toHaveCount(0);
    await expect(row('data.bin')).toHaveCount(0);
    expect(existsSync(join(project, 'scratch.txt'))).toBe(false);
    expect(existsSync(join(project, 'Dockerfile'))).toBe(true);

    // The full-page list: a click picks a folder, a double click goes into it, Backspace comes back with it picked.
    await panel.getByRole('button', { name: '展开为整页', exact: true }).click();
    const list = panel.locator('.file-list');
    await list.getByRole('row', { name: /src/ }).click();
    await expect(list.getByRole('row', { name: /src/ })).toHaveClass(/selected/);
    await expect(list).not.toContainText('main.ts');
    await list.getByRole('row', { name: /src/ }).dblclick();
    await expect(list).toContainText('main.ts');
    await list.getByRole('row', { name: /main\.ts/ }).click();
    await expect(panel.locator('.file-tab', { hasText: 'main.ts' })).toHaveCount(0);
    await page.keyboard.press('Backspace');
    await expect(list).toContainText('README.md');
    await expect(list.getByRole('row', { name: /src/ })).toHaveClass(/selected/);
    await page.keyboard.press('ArrowDown');
    await expect(list.locator('tr.selected')).toHaveCount(1);
    await expect(list.getByRole('row', { name: /src/ })).not.toHaveClass(/selected/);

    // Backspace in the tree goes up from the project.
    await panel.getByRole('button', { name: '收回侧栏', exact: true }).click();
    await row('Dockerfile').click();
    await page.keyboard.press('Backspace');
    await expect(row('示例项目')).toBeVisible();
  } finally {
    await application.close();
    rmSync(base, { recursive: true, force: true });
  }
});

// Dropped on a folder of the panel, its own entries move there on one disk, as in Explorer, and are copied with
// Ctrl; several picked go together, folders too. A name the folder has already, or a folder dropped into itself,
// moves nothing. Cut and pasted, entries move too. The drag of this computer's files is the system's (stood in for
// here, as the test cannot hold one), so that they also drop in other programs.
test('Electron: dragging in the file panel moves on one disk and copies with Ctrl; a cut entry moves when pasted', async () => {
  test.setTimeout(150_000);
  const profile = resolve('.local/ui-test/profile-files-move');
  rmSync(profile, { recursive: true, force: true });
  const base = mkdtempSync(join(tmpdir(), 'cc-file-move-'));
  const { project } = makeSampleProject(base);
  writeFileSync(join(project, 'notes.txt'), '同名');
  writeFileSync(join(project, 'zero.txt'), '');
  writeFileSync(join(project, 'keep.txt'), 'keep');
  writeFileSync(join(project, 'cut-empty.txt'), '');
  writeFileSync(join(project, 'drag-skip.txt'), 'other');
  writeFileSync(join(project, 'src', 'notes.txt'), 'nested');
  const application = await _electron.launch({
    args: [resolve('apps/desktop'), '--smoke-test', '--lang=zh-CN', ...connectionArgs(profile)],
    env: launchEnv(),
  });
  try {
    const page = await signInWindow(application);
    await application.evaluate(({ BrowserWindow, ipcMain, clipboard }) => {
      // Keep the real ClipboardItem implementation, but never touch the user's clipboard.
      let items: Electron.ClipboardItem[] = [];
      clipboard.write = async (value) => {
        items = value;
      };
      clipboard.read = async () => items;
      const win =
        BrowserWindow.getAllWindows().find((entry) => entry.isVisible()) ??
        BrowserWindow.getAllWindows()[0];
      win?.setContentSize(1440, 900);
      ipcMain.removeAllListeners('panel:drag');
      ipcMain.on('panel:drag', (_event, files) => {
        (globalThis as { dragged?: unknown }).dragged = files;
      });
    });
    await application.evaluate(
      ({ dialog }, { project }) => {
        dialog.showOpenDialog = (async () => ({
          canceled: false,
          filePaths: [project],
        })) as typeof dialog.showOpenDialog;
      },
      { project },
    );
    await page.getByRole('button', { name: '添加项目', exact: true }).click();
    await page.getByRole('button', { name: `新建会话 · ${project}`, exact: true }).click();
    await page.getByRole('button', { name: '收起侧栏', exact: true }).click();
    await page.getByRole('button', { name: /打开文件面板/ }).click();
    const panel = page.getByRole('complementary', { name: '文件' });
    const row = (name: string) =>
      panel.locator('.file-tree .file-row').filter({ hasText: name }).first();
    await setPanelWidth(page, 760);
    await expect(row('README.md')).toBeVisible();
    const dragged = () =>
      application.evaluate(() => (globalThis as { dragged?: unknown }).dragged ?? null);
    // A drag of the system's: the file rides along, and the drop lands where the keys say.
    const drag = async (from: string, to: string, keys: { ctrlKey?: boolean } = {}) => {
      const transfer = await page.evaluateHandle((name) => {
        const data = new DataTransfer();
        data.items.add(new File(['x'], name));
        return data;
      }, from);
      await row(from).dispatchEvent('dragstart', { dataTransfer: transfer });
      await row(to).dispatchEvent('dragover', { dataTransfer: transfer, ...keys });
      await expect(row(to)).toHaveClass(/drop-target/);
      await row(to).dispatchEvent('drop', { dataTransfer: transfer, ...keys });
      await expect(row(to)).not.toHaveClass(/drop-target/);
    };

    // On one disk the file moves, and its drag is the system's.
    await drag('scratch.txt', 'src');
    await expect.poll(() => existsSync(join(project, 'src', 'scratch.txt'))).toBe(true);
    expect(existsSync(join(project, 'scratch.txt'))).toBe(false);
    expect(await dragged()).toEqual([join(project, 'scratch.txt')]);

    // With Ctrl it is copied.
    await drag('Dockerfile', 'src', { ctrlKey: true });
    await expect.poll(() => existsSync(join(project, 'src', 'Dockerfile'))).toBe(true);
    expect(existsSync(join(project, 'Dockerfile'))).toBe(true);

    // Several picked go together, a folder among them.
    await row('data.bin').click();
    await row('docs').click({ modifiers: ['ControlOrMeta'] });
    await drag('data.bin', 'src');
    await expect.poll(() => existsSync(join(project, 'src', 'docs', 'notes.txt'))).toBe(true);
    expect(existsSync(join(project, 'src', 'data.bin'))).toBe(true);
    expect(existsSync(join(project, 'docs'))).toBe(false);
    expect(await dragged()).toEqual([join(project, 'data.bin'), join(project, 'docs')]);

    // A folder is not moved into itself; a name the folder has already moves nothing.
    const notice = panel.locator('.file-message');
    await drag('src', 'src');
    await expect(notice).toContainText('不能把文件夹移到它自己里面');
    await row('src').click();
    await expect(row('docs')).toBeVisible();
    await drag('notes.txt', 'docs');
    await expect(notice).toContainText('“notes.txt”已在目标文件夹里，没有移动');
    expect(readFileSync(join(project, 'notes.txt'), 'utf8')).toBe('同名');
    expect(readFileSync(join(project, 'src', 'docs', 'notes.txt'), 'utf8')).toContain('开发笔记');

    // Names in the batch can collide even in an empty destination.
    const same = panel.locator('.file-tree .file-row').filter({ hasText: 'notes.txt' });
    await expect(same).toHaveCount(2);
    await same.first().click();
    await same.last().click({ modifiers: ['ControlOrMeta'] });
    const paste = async () => {
      await row('components').click({ button: 'right' });
      await page.getByRole('menuitem', { name: '粘贴', exact: true }).click();
    };
    await drag('notes.txt', 'components');
    await expect(notice).toContainText('有多项同名');
    await page.keyboard.press('ControlOrMeta+KeyX');
    await expect(same.first()).toHaveClass(/cut/);
    await paste();
    await expect(same.first()).not.toHaveClass(/cut/);
    await expect(notice).toContainText('有多项同名');
    expect(readFileSync(join(project, 'notes.txt'), 'utf8')).toBe('同名');
    expect(readFileSync(join(project, 'src', 'notes.txt'), 'utf8')).toBe('nested');
    expect(existsSync(join(project, 'src', 'components', 'notes.txt'))).toBe(false);

    // An unrelated text paste or a changed system clipboard invalidates a local cut.
    await row('keep.txt').click();
    await page.keyboard.press('ControlOrMeta+KeyX');
    await expect(row('keep.txt')).toHaveClass(/cut/);
    await row('components').click();
    await panel.locator('.file-tree').evaluate((el) => {
      const data = new DataTransfer();
      data.setData('text/plain', 'unrelated');
      el.dispatchEvent(
        new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }),
      );
    });
    await expect(row('keep.txt')).not.toHaveClass(/cut/);
    await row('keep.txt').click();
    await page.keyboard.press('ControlOrMeta+KeyX');
    await expect(row('keep.txt')).toHaveClass(/cut/);
    await application.evaluate(async ({ clipboard }) => {
      await clipboard.write([]);
    });
    await paste();
    await expect(notice).toContainText('剪贴板已改变');
    expect(readFileSync(join(project, 'keep.txt'), 'utf8')).toBe('keep');

    // Cut, the entry fades; pasted into a folder, it moves there, and the cut is done.
    await row('README.md').click();
    await page.keyboard.press('ControlOrMeta+KeyX');
    await expect(row('README.md')).toHaveClass(/cut/);
    await row('components').click({ button: 'right' });
    await page.getByRole('menuitem', { name: '粘贴' }).click();
    await expect.poll(() => existsSync(join(project, 'src', 'components', 'README.md'))).toBe(true);
    expect(existsSync(join(project, 'README.md'))).toBe(false);
    await row('components').click({ button: 'right' });
    await expect(page.getByRole('menuitem', { name: '粘贴' })).toHaveCount(0);
    await page.keyboard.press('Escape');

    // Force a volume boundary. Copy and removal still run against real temporary files.
    const dest = join(project, 'src', 'components');
    await application.evaluate(({ ipcMain }) => {
      ipcMain.removeHandler('panel:rename');
      ipcMain.handle('panel:rename', (_event, _place, source, target) => {
        if (source.endsWith('keep.txt') || source.endsWith('drag-skip.txt'))
          process.getBuiltinModule('node:fs').writeFileSync(target, 'existing');
        throw new Error('EXDEV');
      });
    });
    for (const [file, byCut] of [
      ['zero.txt', false],
      ['keep.txt', true],
      ['cut-empty.txt', true],
      ['drag-skip.txt', false],
    ] as const) {
      if (byCut) {
        await row(file).click();
        await page.keyboard.press('ControlOrMeta+KeyX');
        await expect(row(file)).toHaveClass(/cut/);
        await paste();
      } else await drag(file, 'components');
      const content = file === 'keep.txt' ? 'keep' : file === 'drag-skip.txt' ? 'other' : '';
      if (content) await page.getByRole('button', { name: '跳过', exact: true }).click();
      await expect.poll(() => existsSync(join(dest, file))).toBe(true);
      await expect(notice).toContainText('原件保留');
      expect(readFileSync(join(dest, file), 'utf8')).toBe(content ? 'existing' : '');
      expect(readFileSync(join(project, file), 'utf8')).toBe(content);
    }
  } finally {
    await application.close();
    rmSync(base, { recursive: true, force: true });
  }
});

// The side panel has one row of tabs: the files and the background tasks, then the browser's pages. `+` opens a new
// tab's page: a path typed there goes to the files; its cards open the panel's parts; the files opened lately are
// listed and opened again from there.
test('Electron: the side panel is one row of tabs, and a new tab opens a path, the panel’s parts and recent files', async () => {
  test.setTimeout(150_000);
  const profile = resolve('.local/ui-test/profile-side-tabs');
  rmSync(profile, { recursive: true, force: true });
  const base = mkdtempSync(join(tmpdir(), 'cc-side-tabs-'));
  const { project } = makeSampleProject(base);
  const application = await _electron.launch({
    args: [resolve('apps/desktop'), '--smoke-test', '--lang=zh-CN', ...connectionArgs(profile)],
    env: launchEnv(),
  });
  try {
    const page = await signInWindow(application);
    await application.evaluate(({ BrowserWindow }) => {
      const win =
        BrowserWindow.getAllWindows().find((entry) => entry.isVisible()) ??
        BrowserWindow.getAllWindows()[0];
      win?.setContentSize(1440, 900);
    });
    await application.evaluate(
      ({ dialog }, { project }) => {
        dialog.showOpenDialog = (async () => ({
          canceled: false,
          filePaths: [project],
        })) as typeof dialog.showOpenDialog;
      },
      { project },
    );
    await page.getByRole('button', { name: '添加项目', exact: true }).click();
    await page.getByRole('button', { name: `新建会话 · ${project}`, exact: true }).click();
    await page.getByRole('button', { name: '收起侧栏', exact: true }).click();
    await page.getByRole('button', { name: /打开文件面板/ }).click();
    await setPanelWidth(page, 760);
    const side = page.locator('.file-column');
    const strip = side.getByRole('group', { name: '标签页', exact: true });
    const filesTab = strip.getByRole('tab', { name: '文件', exact: true });
    const bgTab = strip.getByRole('tab', { name: '后台任务', exact: true });
    const row = (name: string) =>
      side.locator('.file-tree .file-row').filter({ hasText: name }).first();
    await expect(filesTab).toHaveAttribute('aria-selected', 'true');
    await expect(row('README.md')).toBeVisible();
    await row('README.md').dblclick();
    await expect(side.locator('.file-tab', { hasText: 'README.md' })).toBeVisible();
    await shot(page, '侧栏-文件');

    // The background tasks are a tab beside the files; the files are as they were left.
    await bgTab.click();
    await expect(page.getByRole('complementary', { name: '后台任务' })).toBeVisible();
    await shot(page, '侧栏-后台任务');
    await expect(side.locator('.file-tree')).toHaveCount(0);
    await filesTab.click();
    await expect(side.locator('.file-tab', { hasText: 'README.md' })).toBeVisible();

    // `+` opens a new tab's page, to be typed in at once; it lists the file just opened.
    await side.locator('.side-new-tab').click();
    const newTab = page.getByRole('region', { name: '新标签页' });
    await expect(strip.getByRole('tab', { name: '新标签页' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    const box = newTab.getByRole('textbox', { name: '输入网址或文件路径' });
    await expect(box).toBeFocused();
    await expect(newTab.locator('.new-tab-recent')).toContainText('示例项目/README.md');
    await page.mouse.move(10, 10);
    await shot(page, '侧栏-新标签页');

    // A card turns the panel to its part; the page's tab closes back to the files.
    await newTab.getByRole('button', { name: /^后台任务/ }).click();
    await expect(bgTab).toHaveAttribute('aria-selected', 'true');
    await side.locator('.side-new-tab').click();
    await strip
      .getByRole('tab', { name: '新标签页' })
      .getByRole('button', { name: '关闭标签页' })
      .click();
    await expect(filesTab).toHaveAttribute('aria-selected', 'true');

    // A path typed there goes to the files and shows the file.
    await side.locator('.side-new-tab').click();
    await newTab.getByRole('textbox').fill(join(project, 'src', 'main.ts'));
    await newTab.getByRole('textbox').press('Enter');
    await expect(filesTab).toHaveAttribute('aria-selected', 'true');
    await expect(side.locator('.file-tab', { hasText: 'main.ts' })).toBeVisible();

    // A recent file is opened again from the list.
    await side.locator('.file-tab', { hasText: 'README.md' }).click({ button: 'middle' });
    await side.locator('.side-new-tab').click();
    await newTab.getByRole('button', { name: /README\.md/ }).click();
    await expect(filesTab).toHaveAttribute('aria-selected', 'true');
    await expect(side.locator('.file-tab', { hasText: 'README.md' })).toBeVisible();
  } finally {
    await application.close();
    rmSync(base, { recursive: true, force: true });
  }
});
