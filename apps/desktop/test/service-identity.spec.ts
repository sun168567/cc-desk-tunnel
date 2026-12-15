import { expect, test } from '@playwright/test';
import { createSession, login, send } from './helpers.ts';

test('the service is named, coloured and marked for every window, and the identity goes away again', async ({
  page,
  browser,
  baseURL,
}) => {
  await page.goto('/');
  await login(page);
  await createSession(page, '标识');
  await send(page, '你好', 'chat');
  // One service and no identity: the window looks as it always did.
  const mark = page.locator('.rail-identity');
  await expect(mark).toHaveCount(0);
  await expect(page.locator('.identity-strip')).toHaveCount(0);
  await page.getByRole('button', { name: '设置与账号', exact: true }).click();
  await page.getByRole('menuitem', { name: '设置', exact: true }).click();
  await page.getByRole('button', { name: '服务端与设备', exact: true }).click();
  const save = page.getByRole('button', { name: '保存', exact: true });
  await expect(save).toBeDisabled();
  await page.getByRole('textbox', { name: '名称' }).fill('M2-开发');
  await page.getByRole('radio', { name: '绿', exact: true }).click();
  await save.click();
  await expect(mark).toHaveAccessibleName('服务端：M2-开发');
  await expect(mark).toHaveText('M');
  await expect(page.locator('.identity-strip.identity-green')).toBeVisible();
  // Another window of the service is told at once.
  const context = await browser.newContext({ baseURL });
  const other = await context.newPage();
  await other.goto('/');
  await login(other);
  await expect(other.locator('.rail-identity')).toHaveAccessibleName('服务端：M2-开发');
  await page.getByRole('textbox', { name: '图标' }).fill('🌿');
  await save.click();
  await expect(other.locator('.rail-identity .identity-mark.pictured')).toHaveText('🌿');
  // Its menu names it and leads to the setting.
  await other.locator('.rail-identity').click();
  await expect(other.getByRole('menuitem', { name: /M2-开发/ })).toBeVisible();
  await other.getByRole('menuitem', { name: '服务端标识…' }).click();
  await expect(other.getByRole('textbox', { name: '名称' })).toHaveValue('M2-开发');
  await page.getByRole('button', { name: '清除标识', exact: true }).click();
  await expect(other.locator('.rail-identity')).toHaveCount(0);
  await expect(other.locator('.identity-strip')).toHaveCount(0);
  await context.close();
});
