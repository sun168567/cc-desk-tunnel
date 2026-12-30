import { test, expect, _electron } from '@playwright/test';
import type { Page } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { connectionArgs, send, signInWindow } from './helpers.ts';

// Pictures of the panel for a review, when asked for.
const shot = async (page: Page, name: string) => {
  if (!process.env.FILE_SHOTS) return;
  const directory = resolve(process.env.FILE_SHOTS);
  mkdirSync(directory, { recursive: true });
  await page.screenshot({ path: join(directory, `${name}.png`) });
};

const line = (number: number) => `export const value${number} = compute(${number});`;
const code = (change: (number: number) => string[]) =>
  Array.from({ length: 80 }, (_, index) => index + 1)
    .flatMap(change)
    .join('\r\n') + '\r\n';

// A project inside a larger repository, with a file changed in two places, one taken away and one that is new.
function makeProject(base: string) {
  const project = join(base, '示例项目');
  mkdirSync(join(project, 'src'), { recursive: true });
  const main = join(project, 'src', 'main.ts');
  writeFileSync(
    main,
    code((number) => [line(number)]),
  );
  writeFileSync(join(project, 'old.ts'), 'export const old = true;\n');
  writeFileSync(join(project, 'README.md'), '# 示例项目\n\n旧的说明。\n');
  const git = (...args: string[]) =>
    execFileSync('git', [
      ...['-C', base, '-c', 'user.name=t', '-c', 'user.email=t@example.com'],
      ...['-c', 'core.autocrlf=false', ...args],
    ]);
  git('init', '-q');
  git('add', '.');
  git('commit', '-qm', 'first');
  writeFileSync(
    main,
    code((number) =>
      number === 10
        ? ['export const value10 = compute(1000);', '// Added beside it.']
        : number === 60
          ? []
          : [line(number)],
    ),
  );
  rmSync(join(project, 'old.ts'));
  writeFileSync(join(project, 'README.md'), '# 示例项目\n\n新的说明。\n');
  writeFileSync(join(project, 'new.ts'), 'export const fresh = true;\n');
  return { project, main };
}

test('Electron: a changed file opens on what changed since the last commit, and follows Claude’s work', async () => {
  test.setTimeout(120_000);
  const profile = resolve('.local/ui-test/profile-file-diff');
  rmSync(profile, { recursive: true, force: true });
  const base = mkdtempSync(join(tmpdir(), 'cc-file-diff-'));
  const { project, main } = makeProject(base);
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      (entry): entry is [string, string] =>
        entry[1] !== undefined && entry[0] !== 'ELECTRON_RUN_AS_NODE',
    ),
  );
  const application = await _electron.launch({
    args: [resolve('apps/desktop'), '--smoke-test', '--lang=zh-CN', ...connectionArgs(profile)],
    env,
  });
  try {
    const page = await signInWindow(application);
    await application.evaluate(({ BrowserWindow, dialog }, project) => {
      const win =
        BrowserWindow.getAllWindows().find((entry) => entry.isVisible()) ??
        BrowserWindow.getAllWindows()[0];
      win?.setContentSize(1440, 900);
      dialog.showOpenDialog = (async () => ({
        canceled: false,
        filePaths: [project],
      })) as typeof dialog.showOpenDialog;
    }, project);
    await page.getByRole('button', { name: '添加项目', exact: true }).click();
    await page.getByRole('button', { name: `新建会话 · ${project}`, exact: true }).click();
    await page.getByRole('button', { name: /打开文件面板/ }).click();
    const panel = page.getByRole('complementary', { name: '文件' });
    const preview = panel.getByRole('region', { name: '文件预览' });
    const changed = (name: string) => panel.locator('.file-changes .file-row', { hasText: name });
    const back = () => panel.getByRole('button', { name: '返回目录', exact: true }).click();
    await expect(panel.locator('.file-changes .file-row')).toHaveCount(4);
    await shot(page, '1-list');

    // Two changes, each with the lines around it; the rest is folded.
    await changed('main.ts').click();
    const bar = preview.getByRole('group', { name: '与上次提交比较' });
    await expect(bar).toContainText('+2');
    await expect(bar).toContainText('−2');
    const body = preview.locator('.cm-content');
    await expect(body.locator('.cm-deletedChunk').first()).toContainText('compute(10)');
    await expect(body.locator('.cm-changedLine')).toHaveCount(2);
    const folds = body.locator('.cm-collapsedLines');
    await expect(folds).toHaveText(['6 行未更改', '43 行未更改', '18 行未更改']);
    await expect(preview.getByRole('button', { name: /Accept|Reject/ })).toHaveCount(0);
    // The lines taken out are coloured as the others, and each line stands beside its number.
    await expect(body.locator('.cm-deletedLine span[class]').first()).toBeVisible();
    const top = async (found: ReturnType<Page['locator']>) => (await found.boundingBox())!.y;
    const last = preview.locator('.cm-lineNumbers .cm-gutterElement', { hasText: /^63$/ });
    const text = body.locator('.cm-line', { hasText: 'value63 ' });
    expect(Math.abs((await top(last)) - (await top(text)))).toBeLessThan(2);
    await shot(page, '2-diff');
    if (process.env.FILE_SHOTS) {
      await page.evaluate(() => (document.documentElement.dataset.theme = 'dark'));
      await shot(page, '2-diff-dark');
      await page.evaluate(() => (document.documentElement.dataset.theme = 'light'));
    }

    // From one change to the next, by button and key.
    const at = () => preview.locator('.cm-lineNumbers .cm-activeLineGutter').innerText();
    await bar.getByRole('button', { name: '下一处更改' }).click();
    await expect.poll(at).toBe('10');
    await body.press('F7');
    await expect.poll(at).toBe('61');
    await body.press('Shift+F7');
    await expect.poll(at).toBe('10');

    // A match within a fold opens it, and the others stay.
    await page.keyboard.press('Control+f');
    await preview.getByPlaceholder('查找').fill('value40 ');
    await expect(body).toContainText('value40 = compute(40)');
    await expect(folds).toHaveCount(2);
    await page.keyboard.press('Escape');

    // The file itself, and back.
    await preview.getByRole('button', { name: '看全文', exact: true }).click();
    await expect(bar).toHaveCount(0);
    await expect(folds).toHaveCount(0);
    await expect(body.locator('.cm-deletedChunk')).toHaveCount(0);
    await preview.getByRole('button', { name: '看更改', exact: true }).click();
    await expect(bar).toBeVisible();

    // Read again when Claude stops.
    writeFileSync(
      main,
      code((number) => (number === 5 ? ['// Claude was here.'] : [line(number)])),
    );
    writeFileSync(join(project, 'later.ts'), 'export const later = true;\n');
    await send(page, '改一下');
    await expect(body).toContainText('Claude was here.');
    await expect(bar).toContainText('+1');
    await expect(folds).toHaveCount(1);
    await back();
    await expect(changed('later.ts')).toBeVisible();

    // Markdown opens on its changes, with the page a click away.
    await changed('README.md').click();
    await expect(body.locator('.cm-deletedChunk')).toContainText('旧的说明');
    await expect(preview.getByRole('button', { name: '原文', exact: true })).toHaveCount(0);
    await preview.getByRole('button', { name: '看全文', exact: true }).click();
    await expect(preview.getByRole('heading', { name: '示例项目' })).toBeVisible();
    await back();

    // A file taken away shows what it held; a new one has nothing to compare with.
    await changed('old.ts').click();
    await expect(preview.locator('.cm-diff-bar')).toContainText('文件已删除');
    await expect(body.locator('.cm-deletedChunk')).toContainText('export const old = true;');
    await expect(preview.getByRole('button', { name: '看全文', exact: true })).toHaveCount(0);
    await shot(page, '3-gone');
    await back();
    await changed('new.ts').click();
    await expect(body).toContainText('fresh = true');
    await expect(preview.locator('.cm-diff-bar')).toHaveCount(0);
    await expect(preview.getByRole('button', { name: '看更改', exact: true })).toHaveCount(0);
  } finally {
    await application.close();
    rmSync(base, { recursive: true, force: true, maxRetries: 5 });
  }
});
