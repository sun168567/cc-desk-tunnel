import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { WebSocket } from 'ws';
import { PROTOCOL_VERSION } from '@cc-desk-tunnel/protocol';
import { connection, login, screenshots } from './helpers.ts';

const pictures = resolve(screenshots, 'device-names');
mkdirSync(pictures, { recursive: true });

// Another of the user's computers as the service meets it: signed in under its host name, saying which it is.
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

test('a computer is named from its menu or the settings, called so everywhere with its host name beside, and given it back', async ({
  page,
}) => {
  test.setTimeout(90_000);
  await page.goto('/');
  await login(page);
  const laptop = await computer(randomUUID(), 'LAPTOP-7Q2');
  const build = await computer(randomUUID(), 'BUILD-01');
  laptop.request({ type: 'project.add', path: 'E:\\work\\app' });
  build.request({ type: 'project.add', path: '/srv/ci' });
  try {
    const expand = page.getByRole('button', { name: '展开其他设备的会话', exact: true });
    if (await expand.isVisible()) await expand.click();
    const heading = (name: string) => page.locator('.elsewhere-device').filter({ hasText: name });
    await expect(heading('LAPTOP-7Q2')).toBeVisible();
    await expect(heading('LAPTOP-7Q2')).not.toHaveAttribute('title');

    // From the computer's menu in the sidebar.
    await heading('LAPTOP-7Q2').click({ button: 'right' });
    await expect(page.getByRole('menuitem', { name: '重命名' })).toBeVisible();
    await shoot(page, '1-menu', page.locator('.sidebar'));
    await page.getByRole('menuitem', { name: '重命名' }).click();
    const dialog = page.getByRole('dialog');
    await expect(dialog.getByLabel('名字')).toHaveAttribute('placeholder', 'LAPTOP-7Q2');
    await dialog.getByLabel('名字').fill('书房笔记本');
    await shoot(page, '2-dialog', dialog);
    await dialog.getByRole('button', { name: '保存' }).click();
    await expect(dialog).toHaveCount(0);
    await expect(heading('书房笔记本')).toHaveAttribute('title', '主机名 LAPTOP-7Q2');
    await expect(heading('LAPTOP-7Q2')).toHaveCount(0);
    await shoot(page, '3-sidebar', page.locator('.sidebar'));

    // The settings list every computer: the name, the host name beside a name given, online, the host for Claude.
    await page.getByRole('button', { name: '设置与账号', exact: true }).click();
    await page.getByRole('menuitem', { name: '设置', exact: true }).click();
    await page.getByRole('button', { name: '服务端与设备', exact: true }).click();
    const row = (name: string) => page.locator('.setting-row').filter({ hasText: name });
    await expect(row('书房笔记本')).toContainText(
      '主机名 LAPTOP-7Q2 · 在线 · Claude 用 device-laptop-7q2 连接',
    );
    await expect(row('BUILD-01')).toContainText('在线 · Claude 用 device-build-01 连接');
    await shoot(page, '4-settings', page.locator('main'));

    // No two computers share a name: refused, and said so in the dialog.
    await row('书房笔记本').getByRole('button', { name: '重命名“书房笔记本”' }).click();
    await dialog.getByLabel('名字').fill('build-01');
    await dialog.getByRole('button', { name: '保存' }).click();
    await expect(dialog.getByRole('alert')).toHaveText('已有电脑叫“build-01”，换一个名字。');
    await shoot(page, '5-taken', dialog);

    // An empty name gives it back its host name, here and in the sidebar.
    await dialog.getByLabel('名字').fill('');
    await dialog.getByRole('button', { name: '保存' }).click();
    await expect(dialog).toHaveCount(0);
    await expect(row('LAPTOP-7Q2')).toContainText('在线 · Claude 用 device-laptop-7q2 连接');
    await expect(row('LAPTOP-7Q2')).not.toContainText('主机名');
  } finally {
    laptop.close();
    build.close();
  }
});
