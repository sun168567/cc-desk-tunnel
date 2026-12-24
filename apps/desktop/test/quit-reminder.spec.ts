import { test, expect, _electron } from '@playwright/test';
import { resolve } from 'node:path';
import { connectionArgs, endStrays, send, settled, signInWindow } from './helpers.ts';

test('Electron: quitting asks first while sessions of this computer work or wait for the quota', async () => {
  test.skip(process.platform !== 'win32', 'Windows desktop smoke test');
  test.setTimeout(90_000);
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env))
    if (value !== undefined && key !== 'ELECTRON_RUN_AS_NODE') env[key] = value;
  const profile = resolve('.local/ui-test', 'profile-quit-reminder');
  const application = await _electron.launch({
    args: [
      resolve('apps/desktop'),
      '--smoke-test',
      '--lang=zh-CN',
      ...connectionArgs(profile, true),
    ],
    env,
  });
  const program = application.process();
  const exited = new Promise<void>((done) => program.once('exit', () => done()));
  // What was asked, each answered as `answer` says: 0 goes on, 1 cancels.
  type Asked = { asked: { message: string; buttons: string[] }[]; answer: number };
  try {
    const page = await signInWindow(application);
    await application.evaluate(({ dialog }) => {
      const state: Asked = { asked: [], answer: 1 };
      (globalThis as unknown as { quit: Asked }).quit = state;
      dialog.showMessageBox = (async (...args: unknown[]) => {
        const { message, buttons } = args.at(-1) as Asked['asked'][number];
        state.asked.push({ message, buttons });
        return { response: state.answer, checkboxChecked: false };
      }) as typeof dialog.showMessageBox;
    });
    const asked = () =>
      application.evaluate(() => (globalThis as unknown as { quit: Asked }).quit.asked.splice(0));
    const quit = () => page.evaluate(() => window.desktop!.quit());

    await page.getByRole('button', { name: '新建会话', exact: true }).first().click();
    await expect(page.locator('.session-row.selected')).toBeVisible();
    await send(page, '检查目录', 'tool');
    await expect(page.getByRole('button', { name: '允许', exact: true })).toBeVisible();
    await quit();
    await expect
      .poll(asked)
      .toEqual([
        { message: '有 1 个会话正在工作，退出会停止它们。', buttons: ['退出并结束', '取消'] },
      ]);
    // Signing out leaves the service as quitting does.
    await page.getByRole('button', { name: '设置与账号', exact: true }).click();
    await page.getByRole('menuitem', { name: '断开连接', exact: true }).click();
    await expect
      .poll(asked)
      .toEqual([
        { message: '有 1 个会话正在工作，退出会停止它们。', buttons: ['结束并退出登录', '取消'] },
      ]);
    await expect(page.locator('.connection-status')).toContainText('已连接');
    await page.getByRole('button', { name: '停止运行', exact: true }).click();
    await settled(page);

    // The simulation has no quota: the page says what it would with sessions that wait for it.
    await page.evaluate(() => window.desktop!.setBusy([], { working: 1, waiting: 2 }));
    await quit();
    await expect.poll(asked).toEqual([
      {
        message:
          '有 1 个会话正在工作，退出会停止它们。\n有 2 个会话在等额度重置，退出后不会自动继续。',
        buttons: ['退出并结束', '取消'],
      },
    ]);
    // With nothing left to end, nothing is asked.
    await page.evaluate(() => window.desktop!.setBusy([], { working: 0, waiting: 0 }));
    await quit().catch(() => {});
    await exited;
  } finally {
    if (program.exitCode === null) {
      await application
        .evaluate(() => {
          (globalThis as unknown as { quit?: Asked }).quit!.answer = 0;
        })
        .catch(() => {});
      await Promise.race([
        application.close().catch(() => {}),
        new Promise((done) => setTimeout(done, 5_000)),
      ]);
    }
    endStrays(profile);
  }
});
