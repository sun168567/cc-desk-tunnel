import { test, expect, _electron } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { connectionArgs, send, signInWindow } from './helpers.ts';

// Pictures for a review, when asked for.
const shot = async (page: Page, name: string) => {
  if (!process.env.FILE_SHOTS) return;
  const directory = resolve(process.env.FILE_SHOTS);
  mkdirSync(directory, { recursive: true });
  await page.screenshot({ path: join(directory, `${name}.png`) });
};

// Draws a selection with the mouse from one element to another.
async function select(page: Page, from: Locator, to: Locator) {
  const [start, end] = [(await from.boundingBox())!, (await to.boundingBox())!];
  await page.mouse.move(start.x + 8, start.y + start.height / 2);
  await page.mouse.down();
  await page.mouse.move(end.x + 60, end.y + end.height / 2, { steps: 4 });
}

test('Electron: what is selected in a file or a reply is added to the message being written', async () => {
  test.setTimeout(120_000);
  const profile = resolve('.local/ui-test/profile-ask-selection');
  rmSync(profile, { recursive: true, force: true });
  const project = join(mkdtempSync(join(tmpdir(), 'cc-ask-')), 'project');
  mkdirSync(project);
  writeFileSync(
    join(project, 'main.ts'),
    Array.from({ length: 30 }, (_, index) => `export const value${index + 1} = 1;`).join('\r\n'),
  );
  writeFileSync(join(project, 'notes.md'), '# 说明\n\n先备份，再升级。\n');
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
    const resize = (width: number) =>
      application.evaluate(({ BrowserWindow }, width) => {
        const win =
          BrowserWindow.getAllWindows().find((entry) => entry.isVisible()) ??
          BrowserWindow.getAllWindows()[0];
        win?.setContentSize(width, 900);
      }, width);
    await resize(1440);
    await application.evaluate(({ dialog }, project) => {
      dialog.showOpenDialog = (async () => ({
        canceled: false,
        filePaths: [project],
      })) as typeof dialog.showOpenDialog;
    }, project);
    await page.getByRole('button', { name: '添加项目', exact: true }).click();
    await page.getByRole('button', { name: `新建会话 · ${project}`, exact: true }).click();
    const box = page.getByRole('textbox', { name: '消息' });
    const add = page.getByRole('button', { name: '加到聊天', exact: true });

    // A passage of a reply, quoted; the message is written on below it.
    await send(page, '你好');
    const reply = page.locator('.message.assistant .message-content').last();
    await expect(reply).toContainText('可继续发送消息');
    await select(page, reply.locator('li').first(), reply.locator('li').first());
    await expect(add).toHaveCount(0);
    await page.mouse.up();
    await expect(add).toBeVisible();
    await shot(page, '1-reply');
    // Selecting to copy is not in its way: the button goes with the selection, or as the page is scrolled.
    await page.mouse.click(10, 500);
    await expect(add).toHaveCount(0);
    await reply.locator('li').first().click({ clickCount: 3 });
    await add.click();
    await expect(add).toHaveCount(0);
    await page.keyboard.type('这是什么意思？');
    await expect(box).toHaveText('> 项目目标：Windows这是什么意思？');
    // The same from the menu, for what is selected in one message.
    await reply.locator('li').nth(1).click({ clickCount: 3 });
    await reply.locator('li').nth(1).click({ button: 'right' });
    await page.getByRole('menuitem', { name: '加到聊天', exact: true }).click();
    await expect(box).toContainText('> 服务适配器：模拟');
    await box.fill('');

    // Lines of a file, where the caret is.
    await page.getByRole('button', { name: /打开文件面板/ }).click();
    const panel = page.getByRole('complementary', { name: '文件' });
    const line = (number: number) =>
      panel.locator('.cm-line', { hasText: `value${number} ` }).first();
    await panel.locator('.file-tree .file-row', { hasText: 'main.ts' }).dblclick();
    await expect(line(3)).toBeVisible();
    await box.fill('把里的改成 2');
    await box.press('Home');
    await box.press('ArrowRight');
    await select(page, line(3), line(5));
    await expect(add).toHaveCount(0);
    await page.mouse.up();
    await expect(add).toBeVisible();
    await shot(page, '2-file');
    await add.click();
    await expect(add).toHaveCount(0);
    await expect(box.locator('.path-chip')).toHaveText('main.ts');
    await expect(box).toHaveText(/^把\s*main\.ts 第 3–5 行\s里的改成 2$/);
    await expect(box).toBeFocused();
    await shot(page, '3-added');

    // A passage of a document is quoted under its file.
    await box.fill('');
    await panel.getByRole('button', { name: '返回目录', exact: true }).click();
    await panel.locator('.file-tree .file-row', { hasText: 'notes.md' }).dblclick();
    await panel.locator('.file-markdown p').click({ clickCount: 3 });
    await shot(page, '4-document');
    await add.click();
    await page.keyboard.type('为什么？');
    await expect(box.locator('.path-chip')).toHaveText('notes.md');
    await expect(box).toHaveText(/> 先备份，再升级。为什么？$/);
    await shot(page, '5-quoted');
    await panel.locator('.file-tab', { hasText: 'main.ts' }).click();

    // On a narrow window the panel lies over the conversation, and makes room for the message.
    await box.fill('');
    await resize(900);
    const at = async (part: string) => (await page.locator(`.shell > ${part}`).boundingBox())!;
    const over = await at('.file-column');
    for (const part of ['.rail', '.sidebar', '.workspace'])
      expect(await at(part)).toMatchObject({ y: over.y, height: over.height });
    expect((await at('.sidebar')).x).toBe((await at('.rail')).width);
    await shot(page, '6-narrow');
    // On one narrower still, it takes the place of the conversation.
    await resize(640);
    await expect(line(7)).toBeVisible();
    await expect(page.locator('.workspace')).toBeHidden();
    await shot(page, '7-phone');
    await resize(900);
    await line(7).click({ clickCount: 3 });
    await add.click();
    await expect(box).toHaveText(/main\.ts 第 7 行/);
    await expect(panel).toBeHidden();
  } finally {
    await application.close();
    rmSync(resolve(project, '..'), { recursive: true, force: true, maxRetries: 5 });
  }
});
