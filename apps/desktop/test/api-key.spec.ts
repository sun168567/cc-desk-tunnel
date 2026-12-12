import { test, expect } from '@playwright/test';
import type { Page } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { PROTOCOL_VERSION } from '@cc-desk-tunnel/protocol';
import type { AccountState } from '@cc-desk-tunnel/protocol';
import { screenshots } from './helpers.ts';

const KEY = `sk-ant-api03-${'f'.repeat(40)}Wxyz`;
const shots = resolve(screenshots, 'api-key');
mkdirSync(shots, { recursive: true });

// A service whose account is answered here: what it was asked, and the state it tells, kept as the service would.
async function service(page: Page, initial: AccountState) {
  let account = initial;
  const received: { type: string; key?: string; use?: string }[] = [];
  await page.routeWebSocket('ws://127.0.0.1:18923/ws', (route) => {
    const reply = (value: unknown) => route.send(JSON.stringify(value));
    route.onMessage((raw) => {
      const message = JSON.parse(String(raw));
      if (message.type === 'device') return;
      if (message.type === 'auth') {
        reply({
          type: 'ready',
          protocolVersion: PROTOCOL_VERSION,
          serverDeviceId: '00000000-0000-4000-8000-000000000001',
          version: '0.3.30',
          connectionId: randomUUID(),
          adapter: 'claude-code',
          projects: [],
          sessions: [],
        });
        return;
      }
      if (message.type === 'usage.query') {
        reply({
          type: 'usage.page',
          requestId: message.requestId,
          rows: [],
          hasMore: false,
          totals: {
            requests: 3,
            inputTokens: 1,
            outputTokens: 1,
            cacheReadTokens: 0,
            cacheCreationTokens: 0,
            costUsd: 0.42,
            durationMs: 1,
            ttftMs: null,
            outputPerSecond: null,
          },
          models: [],
          byModel: [],
          byDevice: [],
          series: [],
        });
        reply({ type: 'response', requestId: message.requestId, ok: true });
        return;
      }
      if (message.type.startsWith('account.')) received.push(message);
      if (message.type === 'account.apiKey')
        account = { ...account, use: 'api-key', apiKey: { hint: message.key.slice(-4) } };
      if (message.type === 'account.use') account = { ...account, use: message.use };
      if (message.type === 'account.apiKey.remove') {
        const { apiKey: _apiKey, ...rest } = account;
        account = { ...rest, use: 'subscription' };
      }
      if (message.type.startsWith('account.')) reply({ type: 'account.state', ...account });
      reply({ type: 'response', requestId: message.requestId, ok: true });
    });
  });
  await page.goto('/');
  await page.getByLabel('服务地址', { exact: true }).fill('ws://127.0.0.1:18923/ws');
  await page.getByLabel('服务凭据', { exact: true }).fill('test-only-api-key-connection-token');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  await page.getByRole('button', { name: '设置与账号', exact: true }).click();
  await page.getByRole('menuitem', { name: '设置', exact: true }).click();
  await page
    .getByRole('navigation', { name: '设置分类' })
    .getByRole('button', { name: '账号与额度', exact: true })
    .click();
  return received;
}

async function both(page: Page, name: string) {
  await page.evaluate(() => (document.documentElement.dataset.theme = 'light'));
  await page.screenshot({ path: resolve(shots, `${name}-light.png`), fullPage: true });
  await page.evaluate(() => (document.documentElement.dataset.theme = 'dark'));
  await page.screenshot({ path: resolve(shots, `${name}-dark.png`), fullPage: true });
  await page.evaluate(() => (document.documentElement.dataset.theme = 'light'));
}

test('an API key is saved beside the subscription, switched to and from, and removed', async ({
  page,
}) => {
  const received = await service(page, {
    loggedIn: true,
    authMethod: 'claude.ai',
    email: 'fixture@example.invalid',
    subscriptionType: 'max',
    login: null,
  });
  await expect(page.getByRole('heading', { name: 'fixture@example.invalid' })).toBeVisible();
  // Nothing to switch between until there is a key.
  await expect(page.getByRole('group', { name: '当前使用' })).toHaveCount(0);
  await expect(page.getByText('用 Claude Console 的 API key 按用量付费')).toBeVisible();
  await both(page, '1-subscription-only');

  await page.getByRole('button', { name: '添加 API key', exact: true }).click();
  const form = page.getByRole('form', { name: '使用 API key', exact: true });
  const field = form.getByLabel('API key', { exact: true });
  await expect(field).toHaveAttribute('type', 'password');
  const save = form.getByRole('button', { name: '保存并使用', exact: true });
  // The likely mistakes are told as they are pasted, and cannot be saved.
  await field.fill('sk-ant-oat01-pasted');
  await expect(form.getByRole('alert')).toContainText('这是 setup token');
  await expect(save).toBeDisabled();
  await field.fill('sk-ant-admin01-pasted');
  await expect(form.getByRole('alert')).toContainText('Admin API key');
  await field.fill('not-a-key');
  await expect(form.getByRole('alert')).toContainText('以 sk-ant-api 开头');
  await field.fill('sk-ant-a');
  await expect(form.getByRole('alert')).toHaveCount(0);
  await field.fill(KEY);
  await both(page, '2-adding');
  await save.click();
  await expect(form).toHaveCount(0);

  const use = page.getByRole('group', { name: '当前使用' });
  await expect(use.getByRole('button', { name: 'API key（按量计费）' })).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await expect(page.getByText('sk-ant-…Wxyz')).toBeVisible();
  await expect(page.getByText('正在使用，按用量计费')).toBeVisible();
  // The subscription is kept, and its quota gives way to what was spent.
  await expect(page.getByRole('heading', { name: 'fixture@example.invalid' })).toBeVisible();
  await expect(page.getByRole('heading', { name: '费用' })).toBeVisible();
  await expect(page.getByText('订阅额度不适用')).toBeVisible();
  await expect(page.getByText('$0.42').first()).toBeVisible();
  await expect(page.getByText('运行中每分钟读取一次额度')).toHaveCount(0);
  await expect(page.getByText('切换对之后开始的对话和终端生效')).toBeVisible();
  expect(await page.evaluate(() => JSON.stringify([localStorage, sessionStorage]))).not.toContain(
    KEY,
  );
  await both(page, '3-api-key-in-use');

  await use.getByRole('button', { name: '订阅', exact: true }).click();
  await expect(use.getByRole('button', { name: '订阅', exact: true })).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await expect(page.getByText('已保存，当前未使用')).toBeVisible();
  await expect(page.getByRole('heading', { name: '订阅用量' })).toBeVisible();
  await both(page, '4-switched-to-subscription');
  await use.getByRole('button', { name: 'API key（按量计费）' }).click();
  await expect(page.getByText('正在使用，按用量计费')).toBeVisible();

  await page.getByRole('button', { name: '删除', exact: true }).click();
  const confirm = page.getByRole('group', { name: '确认删除 API key', exact: true });
  await expect(confirm).toContainText('删除后改用订阅登录');
  await both(page, '5-confirm-remove');
  await confirm.getByRole('button', { name: '删除', exact: true }).click();
  await expect(page.getByRole('group', { name: '当前使用' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: '添加 API key', exact: true })).toBeVisible();

  expect(received.map(({ type, key, use }) => ({ type, key, use }))).toEqual(
    expect.arrayContaining([
      { type: 'account.apiKey', key: KEY, use: undefined },
      { type: 'account.use', key: undefined, use: 'subscription' },
      { type: 'account.use', key: undefined, use: 'api-key' },
      { type: 'account.apiKey.remove', key: undefined, use: undefined },
    ]),
  );
});

test('an API key alone is a credential to work with, and says it is billed by usage', async ({
  page,
}) => {
  await service(page, {
    loggedIn: false,
    authMethod: 'none',
    login: null,
    use: 'api-key',
    apiKey: { hint: 'Wxyz' },
  });
  await expect(page.getByText('订阅未登录，正在使用 API key')).toBeVisible();
  // The subscription can still be signed in to beside it.
  await expect(page.getByRole('button', { name: '普通登录', exact: true })).toBeVisible();
  await expect(page.getByText('订阅额度不适用')).toBeVisible();
  await both(page, '6-api-key-only');
  await page.getByRole('button', { name: '设置与账号', exact: true }).click();
  await expect(page.getByRole('menuitem').first()).toContainText('API key（按量计费）');
  await page.screenshot({ path: resolve(shots, '7-menu-light.png') });
});
