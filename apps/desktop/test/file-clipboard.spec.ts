import { test, expect, _electron } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { clipboardDenied, connectionArgs, signInWindow } from './helpers.ts';

// The Windows clipboard as another program sees it: the files on it, or files put on it as a folder window does.
function windowsClipboard(script: string) {
  return execFileSync(
    'pwsh.exe',
    [
      '-NoProfile',
      '-NonInteractive',
      '-STA',
      '-Command',
      `$ErrorActionPreference = 'Stop'; [Console]::OutputEncoding = [Text.Encoding]::UTF8; Add-Type -AssemblyName System.Windows.Forms; ${script}`,
    ],
    { encoding: 'utf8', windowsHide: true },
  ).trim();
}
const filesOnClipboard = () =>
  windowsClipboard('[Windows.Forms.Clipboard]::GetFileDropList() -join "`n"')
    .split('\n')
    .filter(Boolean);

// A file copied in the panel is on the system clipboard as a file: a folder window, a chat program or the message
// box pastes the file itself. Files another program copied are pasted into the panel's folder.
test('Electron: Ctrl+C in the file panel puts the file on the clipboard; Ctrl+V there takes files from it', async () => {
  test.skip(process.platform !== 'win32', 'Windows clipboard');
  test.skip(clipboardDenied(), 'Windows denied clipboard access (OpenClipboard error 5)');
  test.slow();
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(process.env))
    if (value !== undefined && name !== 'ELECTRON_RUN_AS_NODE') env[name] = value;
  const profile = resolve('.local/ui-test/profile-file-clipboard');
  rmSync(profile, { recursive: true, force: true });
  const base = mkdtempSync(join(tmpdir(), 'cc-file-clipboard-'));
  const project = join(base, '剪贴板项目');
  mkdirSync(join(project, '收件'), { recursive: true });
  mkdirSync(join(project, '归档'));
  writeFileSync(join(project, '说明 $(1).txt'), '说明');
  const elsewhere = join(base, '别处');
  mkdirSync(elsewhere);
  writeFileSync(join(elsewhere, '外来.txt'), '外来');
  const application = await _electron.launch({
    args: [resolve('apps/desktop'), '--smoke-test', '--lang=zh-CN', ...connectionArgs(profile)],
    env,
  });
  const previous = windowsClipboard('[Windows.Forms.Clipboard]::GetText()');
  try {
    const page = await signInWindow(application);
    await application.evaluate(({ dialog }, chosen) => {
      dialog.showOpenDialog = (async () => ({
        canceled: false,
        filePaths: [chosen],
      })) as typeof dialog.showOpenDialog;
    }, project);
    await page.getByRole('button', { name: '添加项目', exact: true }).click();
    await page.getByRole('button', { name: `新建会话 · ${project}`, exact: true }).click();
    await page.getByRole('button', { name: /打开文件面板/ }).click();
    const panel = page.getByRole('complementary', { name: '文件' });
    const row = (name: string) => panel.locator('.file-tree .file-row', { hasText: name });

    // Copied with the keys, the file is on the clipboard as a file; a name PowerShell would read as code is kept.
    const file = join(project, '说明 $(1).txt');
    await row('说明 $(1).txt').click();
    await page.keyboard.press('Control+C');
    await expect(panel.getByRole('status')).toHaveText('已复制，可粘贴到其他程序');
    await expect.poll(filesOnClipboard).toEqual([file]);

    // The message box takes it as the file.
    const box = page.getByRole('textbox', { name: '消息' });
    await box.click();
    await page.keyboard.press('Control+V');
    await expect(box.locator('.path-chip')).toHaveAttribute('title', file);

    // Pasted back into a folder of the panel, it is copied there.
    await row('收件').click();
    await page.keyboard.press('Control+V');
    await expect.poll(() => existsSync(join(project, '收件', '说明 $(1).txt'))).toBe(true);

    // Files another program put on the clipboard are uploaded into the folder.
    const outside = join(elsewhere, '外来.txt');
    windowsClipboard(
      `$list = [Collections.Specialized.StringCollection]::new(); [void]$list.Add('${outside}'); [Windows.Forms.Clipboard]::SetFileDropList($list)`,
    );
    await row('收件').click();
    await page.keyboard.press('Control+V');
    await expect.poll(() => existsSync(join(project, '收件', '外来.txt'))).toBe(true);

    // Cut, the file is on the clipboard marked to be moved, as Explorer marks it; pasted in the panel, it moves.
    await row('说明 $(1).txt').click();
    await page.keyboard.press('Control+X');
    await expect(row('说明 $(1).txt')).toHaveClass(/cut/);
    await expect
      .poll(() =>
        windowsClipboard(
          "$effect = [Windows.Forms.Clipboard]::GetData('Preferred DropEffect'); if ($effect) { $effect.ReadByte() } else { -1 }",
        ),
      )
      .toBe('2');
    await expect.poll(filesOnClipboard).toEqual([file]);
    await row('归档').click({ button: 'right' });
    await page.getByRole('menuitem', { name: '粘贴' }).click();
    await expect.poll(() => existsSync(join(project, '归档', '说明 $(1).txt'))).toBe(true);
    expect(existsSync(file)).toBe(false);
  } finally {
    windowsClipboard(
      previous
        ? `[Windows.Forms.Clipboard]::SetText('${previous.replaceAll("'", "''")}')`
        : '[Windows.Forms.Clipboard]::Clear()',
    );
    await application.close();
    rmSync(base, { recursive: true, force: true });
  }
});
