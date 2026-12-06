import { test, expect, _electron } from '@playwright/test';
import type { ElectronApplication, Page } from '@playwright/test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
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

function makeSampleProject(base: string) {
  const project = join(base, '示例项目');
  mkdirSync(join(project, 'docs'), { recursive: true });
  mkdirSync(join(project, 'src', 'components', 'viewer'), { recursive: true });
  writeFileSync(
    join(project, 'README.md'),
    [
      '# 示例项目',
      '',
      '面向桌面端的远程开发工作台，支持多标签代码浏览与跨设备传输。',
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
    ...Array.from({ length: 40 }, (_, line) => `export const value${line} = ${line};`),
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
  writeFileSync(join(project, 'data.bin'), Buffer.from([0, 1, 2, 3, 0, 5]));
  writeFileSync(
    join(project, 'docs', 'icon.png'),
    readFileSync(resolve('apps/desktop/electron/icon.png')),
  );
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

// The file panel on this computer's files: project tree, preview, upload conflict, mkdir/rename/remove, and layouts.
test('Electron: the file panel shows the project, previews files and copies, renames and removes them', async () => {
  test.slow();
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
    await page.getByRole('button', { name: `新建会话 · ${project}`, exact: true }).click();

    await page.getByRole('button', { name: /打开文件面板/ }).click();
    const panel = page.getByRole('complementary', { name: '文件' });
    await expect(panel.getByRole('tab', { name: '本机' })).toHaveCount(0);
    await expect(panel.locator('.file-crumb-list .current')).toHaveText('示例项目');
    const row = (name: string) => panel.locator('.file-tree .file-row', { hasText: name }).first();
    await expect(row('docs')).toBeVisible();
    await expect(row('README.md')).toBeVisible();
    await expect(page.getByRole('textbox', { name: '消息' })).toBeInViewport();

    // Narrow preview and back to folder tree.
    await row('README.md').click();
    const preview = panel.getByRole('region', { name: '文件预览' });
    await expect(preview.getByRole('heading', { name: '示例项目' })).toBeVisible();
    await preview.getByRole('button', { name: '原文', exact: true }).click();
    await expect(preview.locator('.file-code .cm-content')).toContainText('- 第一条');
    await preview.getByRole('button', { name: '返回目录', exact: true }).click();

    // Side-by-side wide layout: image and binary previews.
    await page.getByRole('button', { name: '收起侧栏', exact: true }).click();
    await setPanelWidth(page, 760);
    await row('docs').click();
    await row('icon.png').click();
    await expect
      .poll(() =>
        preview.locator('img.file-image').evaluate((image: HTMLImageElement) => image.naturalWidth),
      )
      .toBeGreaterThan(0);
    await row('data.bin').click();
    await expect(preview).toContainText('无法预览');

    // Upload and conflict skip.
    await panel.getByRole('button', { name: '上传文件…', exact: true }).click();
    await expect(row('upload.txt')).toBeVisible();
    await panel.getByRole('button', { name: '上传文件…', exact: true }).click();
    const conflict = page.getByRole('dialog').filter({ hasText: '目标位置已有同名项' });
    await expect(conflict).toContainText('upload.txt');
    await conflict.getByRole('button', { name: '跳过', exact: true }).click();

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

// Tabs (preview replacement, pinning, middle-click close), collapsible breadcrumbs, CodeMirror syntax & search, and
// light/dark review screenshots across narrow (~560px) and full-page layouts.
test('Electron: tabs, breadcrumbs, syntax highlighting and in-file search work across light and dark themes', async () => {
  test.slow();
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

    // Preview tab replacement: single-clicking notes.txt then README.md reuses the single preview tab.
    await row('notes.txt').click();
    const preview = panel.getByRole('region', { name: '文件预览' });
    await expect(preview.locator('.file-tab.preview')).toContainText('notes.txt');
    await expect(preview.locator('.file-tab')).toHaveCount(1);
    await preview.getByRole('button', { name: '返回目录', exact: true }).click();

    await row('README.md').click();
    await expect(preview.locator('.file-tab')).toHaveCount(1);
    await expect(preview.locator('.file-tab.preview')).toContainText('README.md');
    await expect(preview.getByRole('heading', { name: '示例项目' })).toBeVisible();
    await shot(page, '亮色-2-窄栏-Markdown与标签页');

    // Pinning README.md via double-click on its tab keeps it open when opening main.ts.
    await preview.locator('.file-tab.active').dblclick();
    await expect(preview.locator('.file-tab.pinned')).toContainText('README.md');
    await preview.getByRole('button', { name: '返回目录', exact: true }).click();

    await row('main.ts').click();
    await expect(preview.locator('.file-tab')).toHaveCount(2);
    await expect(preview.locator('.file-tab.pinned')).toContainText('README.md');
    await expect(preview.locator('.file-tab.preview')).toContainText('main.ts');
    await expect(preview.locator('.file-code .cm-content')).toContainText('summarizeTasks');
    await expect(
      preview.locator('.file-code .cm-lineNumbers .cm-gutterElement', { hasText: /^1$/ }),
    ).toBeVisible();
    await expect
      .poll(() => preview.locator('.file-code .cm-line span[class]').count())
      .toBeGreaterThan(5);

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
    await preview.getByRole('button', { name: '返回目录', exact: true }).click();
    await row('components').click();
    await row('viewer').click();
    await row('CodeCard.tsx').click();
    await setPanelWidth(page, 380);
    const moreCrumbs = preview.getByRole('button', { name: '中间文件夹', exact: true });
    await expect(moreCrumbs).toBeVisible();
    await moreCrumbs.click();
    await expect(page.getByRole('menuitem', { name: 'components' })).toBeVisible();
    await page.keyboard.press('Escape');

    // Wide layout: double-clicking Dockerfile in the tree pins it directly; middle-click closes it.
    await setPanelWidth(page, 760);
    await expect(row('CodeCard.tsx')).toHaveClass(/active-tab/);
    await expect(row('README.md')).toHaveClass(/open-tab/);
    await row('Dockerfile').dblclick();
    await expect(preview.locator('.file-tab.pinned', { hasText: 'Dockerfile' })).toBeVisible();
    await preview.locator('.file-tab', { hasText: 'Dockerfile' }).click({ button: 'middle' });
    await expect(preview.locator('.file-tab', { hasText: 'Dockerfile' })).toHaveCount(0);

    // Full-page layout in light and dark themes.
    await panel.getByRole('button', { name: '展开为整页', exact: true }).click();
    const list = panel.locator('.file-list');
    await row('README.md').click({ button: 'right' });
    await page.keyboard.press('Escape');
    await list.getByRole('row', { name: /CodeCard\.tsx/ }).count();
    await preview.locator('.file-tab', { hasText: 'main.ts' }).click();
    await expect(preview.locator('.file-code .cm-content')).toContainText('summarizeTasks');
    await expect(page.locator('.workspace')).toBeHidden();
    await shot(page, '亮色-4-整页-树与代码查看器');

    await setTheme(application, page, 'dark');
    await shot(page, '暗色-4-整页-树与代码查看器');

    // Narrow ~560px dark theme views: code + search + Open menu, Markdown, and tree.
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

    await preview.locator('.file-tab', { hasText: 'README.md' }).click();
    await expect(preview.getByRole('heading', { name: '示例项目' })).toBeVisible();
    await shot(page, '暗色-2-窄栏-Markdown与标签页');

    await preview.getByRole('button', { name: '返回目录', exact: true }).click();
    await shot(page, '暗色-1-窄栏-目录树');
  } finally {
    await application.close();
    rmSync(base, { recursive: true, force: true });
  }
});
