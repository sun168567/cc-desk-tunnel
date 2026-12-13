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

test('a stopped turn pauses the queue: the tray and the session list say so, and the tray goes on whatever the draft', async ({
  page,
}) => {
  await page.goto('/');
  await login(page);
  const title = await createSession(page, '暂停');
  await send(page, 'first turn', 'tool');
  await expect(page.getByRole('button', { name: '允许', exact: true })).toBeVisible();
  await page.getByLabel('模拟场景').selectOption('chat');
  const input = page.getByRole('textbox', { name: '消息' });
  await input.fill('after the stop');
  await input.press('Alt+Enter');
  const queue = page.getByRole('region', { name: '排队消息' });
  // The offline simulation takes no message into a running turn, from the tray either.
  await queue.getByRole('listitem').hover();
  await queue.getByTitle('立即插话').click();
  await expect(page.getByText('离线模拟不能在运行中插话')).toBeVisible();
  await expect(queue.getByRole('listitem')).toHaveText('after the stop');
  await page.getByRole('button', { name: '停止运行', exact: true }).click();
  await expect(queue.getByText('已暂停')).toBeVisible();
  const row = page.locator('.session-row', { hasText: title });
  await expect(row.getByRole('img', { name: '排着 1 条，已暂停' })).toBeVisible();
  await expect(row.locator('small')).toHaveText('队列已暂停');
  // A draft hides the message box's own Continue; the tray's still goes on.
  await input.fill('a draft kept');
  await queue.getByRole('button', { name: '继续', exact: true }).click();
  await expect(page.locator('.message.user').filter({ hasText: 'after the stop' })).toBeVisible();
  await expect(queue).toHaveCount(0);
  await expect(row.getByRole('img')).toHaveCount(0);
  await expect(input).toHaveValue('a draft kept');
});

test('a queued message shows its first line, and all of it while the mouse rests on it', async ({
  page,
}) => {
  await page.goto('/');
  await login(page);
  await createSession(page, '展开');
  await send(page, 'first turn', 'tool');
  await expect(page.getByRole('button', { name: '允许', exact: true })).toBeVisible();
  const input = page.getByRole('textbox', { name: '消息' });
  await input.fill('first line\nsecond line');
  await input.press('Alt+Enter');
  const item = page.getByRole('region', { name: '排队消息' }).getByRole('listitem');
  await expect(item).toHaveText('first line');
  await item.hover();
  await expect(item).toHaveText('first line\nsecond line');
  await input.hover();
  await expect(item).toHaveText('first line');
});
