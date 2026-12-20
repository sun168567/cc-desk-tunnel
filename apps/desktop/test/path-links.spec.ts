import { test, expect, _electron } from '@playwright/test';
import type { Page } from '@playwright/test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { connectionArgs, signInWindow } from './helpers.ts';

// Pictures for a review, when asked for.
const shot = async (page: Page, name: string) => {
  if (!process.env.PATH_SHOTS) return;
  const directory = resolve(process.env.PATH_SHOTS);
  mkdirSync(directory, { recursive: true });
  await page.screenshot({ path: join(directory, `${name}.png`) });
};

// A reply refers to files as Claude Code writes them, their paths in inline code; a click shows them in the file
// panel in a preview tab, centering and highlighting a single line or a line range.
test('Electron: paths a reply writes as code are links, and a click shows them in the file panel at their line or range', async () => {
  test.slow();
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(process.env))
    if (value !== undefined && name !== 'ELECTRON_RUN_AS_NODE') env[name] = value;
  const profile = resolve('.local/ui-test/profile-path-links');
  rmSync(profile, { recursive: true, force: true });
  const base = mkdtempSync(join(tmpdir(), 'cc-path-links-'));
  const project = join(base, '示例项目');
  mkdirSync(join(project, 'docs'), { recursive: true });
  mkdirSync(join(project, 'src'));
  writeFileSync(join(project, 'README.md'), '# 示例项目\n\n- 第一条\n- 第二条\n');
  writeFileSync(
    join(project, 'src', 'main.ts'),
    Array.from({ length: 80 }, (_, line) => `export const value${line + 1} = ${line + 1};`).join(
      '\n',
    ),
  );
  writeFileSync(join(project, 'docs', 'notes.txt'), '笔记');
  const application = await _electron.launch({
    args: [resolve('apps/desktop'), '--smoke-test', '--lang=zh-CN', ...connectionArgs(profile)],
    env,
  });
  try {
    const page = await signInWindow(application);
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
    await page
      .getByRole('textbox', { name: '消息' })
      .fill(
        '入口在 `src/main.ts:42`，区间在 `src/main.ts#L42-L50` 与 `src/main.ts:60-63`，全文件见 `src/main.ts`，说明见 `README.md`，文档在 `docs/`。`npm test` 和 `process.env` 不是路径。\n\n服务端日志在 `server:/srv/app/log.txt`。沙箱里的 `/mnt/workspace/run.py`、配置 `sharePath=/probe/users/u1`、示意的 `/…/users/x`，以及还没写的 `src/later.ts` 都不是这台电脑上的文件。',
      );
    await page.getByRole('button', { name: '发送消息', exact: true }).click();
    // The simulated reply says the message back in its first part, which shows once opened.
    await page
      .getByText(/条说明/)
      .first()
      .click();
    const reply = page.locator('.transcript');
    const link = (text: string) =>
      reply.locator('a', { has: page.locator('code', { hasText: new RegExp(`^${text}$`) }) });
    await expect(link('README\\.md')).toBeVisible();
    await shot(page, '0-回复里的路径');
    // A path after its host is a link to that computer's file; one that is no file here is code alone.
    await expect(link('server:/srv/app/log\\.txt')).toHaveAttribute(
      'data-link',
      'server:/srv/app/log.txt',
    );
    for (const code of [
      '/mnt/workspace/run.py',
      'sharePath=/probe/users/u1',
      '/…/users/x',
      'src/later.ts',
    ]) {
      await expect(reply.locator('code', { hasText: code }).first()).toBeVisible();
      await expect(
        reply.locator('a', { has: page.locator('code', { hasText: code }) }),
      ).toHaveCount(0);
    }
    await expect(link('src/main\\.ts:42')).toBeVisible();
    await expect(link('src/main\\.ts#L42-L50')).toBeVisible();
    await expect(link('src/main\\.ts:60-63')).toBeVisible();
    await expect(link('src/main\\.ts')).toBeVisible();
    await expect(link('README\\.md')).toBeVisible();
    await expect(link('docs/')).toBeVisible();
    await expect(
      reply.locator('a', { has: page.locator('code', { hasText: 'npm test' }) }),
    ).toHaveCount(0);
    await expect(
      reply.locator('a', { has: page.locator('code', { hasText: 'process.env' }) }),
    ).toHaveCount(0);
    await link('src/main\\.ts:42').hover();
    // The card names the file and its line, without telling what a click does.
    await expect(page.getByRole('tooltip')).toHaveText(/src[\\/]main\.ts:42$/);
    await shot(page, '1-回复里的路径链接-悬停');

    // A file at its single target line, opened as a preview tab.
    await link('src/main\\.ts:42').click();
    const panel = page.getByRole('complementary', { name: '文件' });
    const preview = panel.getByRole('region', { name: '文件预览' });
    await expect(panel.locator('.file-tab.preview')).toContainText('main.ts');
    await expect(preview.locator('.file-line-target')).toHaveCount(1);
    await expect(preview.locator('.file-line-target')).toContainText('export const value42 = 42;');
    await expect(preview.locator('.file-line-target')).toBeInViewport();
    await shot(page, '2-点文件-面板定位到第42行');

    // A `#L42-L50` range link highlights all 9 lines (42..50).
    await link('src/main\\.ts#L42-L50').click();
    await expect(preview.locator('.file-line-target')).toHaveCount(9);
    await expect(preview.locator('.file-line-target').first()).toContainText(
      'export const value42 = 42;',
    );
    await expect(preview.locator('.file-line-target').last()).toContainText(
      'export const value50 = 50;',
    );

    // A `:60-63` range link highlights all 4 lines (60..63) and scrolls them into view.
    await link('src/main\\.ts:60-63').click();
    await expect(preview.locator('.file-line-target')).toHaveCount(4);
    await expect(preview.locator('.file-line-target').first()).toContainText(
      'export const value60 = 60;',
    );
    await expect(preview.locator('.file-line-target').last()).toContainText(
      'export const value63 = 63;',
    );
    await expect(preview.locator('.file-line-target').first()).toBeInViewport();
    await shot(page, '3-点区间-面板高亮60至63行');

    // Re-opening `src/main.ts` without a line number clears the old target range highlight.
    await link('src/main\\.ts').click();
    await expect(preview.locator('.file-line-target')).toHaveCount(0);

    // With the browser in the panel's place, a link still shows its file: the panel turns back to the files.
    await page.locator('.side-new-tab').click();
    await page
      .getByRole('region', { name: '新标签页' })
      .getByRole('button', { name: /^浏览器/ })
      .click();
    const browserPanel = page.getByRole('complementary', { name: '浏览器' });
    await expect(browserPanel).toBeVisible();
    await link('src/main\\.ts:42').click();
    await expect(browserPanel).toHaveCount(0);
    await expect(preview.locator('.file-line-target')).toContainText('export const value42 = 42;');

    // A folder, in the tree, while open tabs remain reachable at the top of the narrow panel.
    await link('docs/').click();
    await expect(panel.locator('.file-tree .file-row', { hasText: 'notes.txt' })).toBeVisible();
    await expect(panel.locator('.file-tab')).toContainText('main.ts');
    await shot(page, '4-点文件夹-面板展开');

    // Its menu still opens it elsewhere, with icons on items.
    await link('README\\.md').click({ button: 'right' });
    await expect(page.getByRole('menuitem', { name: '在文件面板显示' })).toBeVisible();
    await shot(page, '5-右键菜单');
    await page.keyboard.press('Escape');

    // Re-opening the active file via a conversation path link re-reads disk changes in place while preserving scroll.
    await link('src/main\\.ts').click();
    await expect(preview.locator('.file-code .cm-content')).toContainText(
      'export const value60 = 60;',
    );
    writeFileSync(
      join(project, 'src', 'main.ts'),
      Array.from({ length: 80 }, (_, line) =>
        line + 1 === 60
          ? 'export const value60 = 999;'
          : `export const value${line + 1} = ${line + 1};`,
      ).join('\n'),
    );
    await link('src/main\\.ts').click();
    await expect(preview.locator('.file-code .cm-content')).toContainText(
      'export const value60 = 999;',
    );
  } finally {
    await application.close();
    rmSync(base, { recursive: true, force: true });
  }
});
