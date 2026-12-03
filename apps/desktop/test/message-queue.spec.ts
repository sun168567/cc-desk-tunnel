import { test, expect } from '@playwright/test';
import { createSession, login, send } from './helpers.ts';

test('Alt+Enter or a hold of the send button queues drafts until the running turn ends', async ({
  page,
}) => {
  await page.goto('/');
  await login(page);
  await createSession(page, '排队');
  await send(page, 'first turn', 'tool');
  const allow = page.getByRole('button', { name: '允许', exact: true });
  await expect(allow).toBeVisible();
  await page.getByLabel('模拟场景').selectOption('chat');
  const input = page.getByRole('textbox', { name: '消息' });
  await input.fill('queued turn');
  await input.press('Alt+Enter');
  const queue = page.getByRole('region', { name: '排队消息' });
  await expect(queue.getByRole('listitem')).toHaveText('queued turn');
  await expect(input).toHaveValue('');
  // A hold queues once; letting go after it is no click that sends the draft too.
  await input.fill('held turn');
  await page.getByRole('button', { name: '发送消息' }).hover();
  await page.mouse.down();
  await expect(queue.getByRole('listitem')).toHaveText(['queued turn', 'held turn']);
  await page.mouse.up();
  await expect(input).toHaveValue('');
  await allow.click();
  await expect(page.locator('.message.user').filter({ hasText: 'held turn' })).toBeVisible();
  await expect(queue).toHaveCount(0);
});

test('Enter queues instead while Claude works when the setting says so', async ({ page }) => {
  await page.addInitScript(() =>
    localStorage.setItem('proxy-prefs', JSON.stringify({ enterQueues: true })),
  );
  await page.goto('/');
  await login(page);
  await createSession(page, '回车排队');
  await send(page, 'first turn', 'tool');
  await expect(page.getByRole('button', { name: '允许', exact: true })).toBeVisible();
  const input = page.getByRole('textbox', { name: '消息' });
  await input.fill('queued by enter');
  await input.press('Enter');
  await expect(page.getByRole('region', { name: '排队消息' }).getByRole('listitem')).toHaveText(
    'queued by enter',
  );
});
