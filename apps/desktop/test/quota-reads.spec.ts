import { test, expect } from '@playwright/test';
import type { Page, WebSocketRoute } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { PROTOCOL_VERSION } from '@cc-desk-tunnel/protocol';
import type { AccountState, Session } from '@cc-desk-tunnel/protocol';
import { screenshots } from './helpers.ts';

const shots = resolve(screenshots, 'quota');
mkdirSync(shots, { recursive: true });

test('the client tells the service whether to keep the quota current, from either place it is set', async ({
  page,
}) => {
  const now = new Date().toISOString();
  const session: Session = {
    id: randomUUID(),
    title: '额度',
    autoTitle: false,
    projectPath: 'D:\\工作\\额度',
    permissionMode: 'default',
    model: null,
    effort: null,
    createdAt: now,
    updatedAt: now,
    activeRun: null,
  };
  const watched: boolean[] = [];
  const statuses: unknown[] = [];
  await page.routeWebSocket('ws://127.0.0.1:18899/ws', (route) => {
    const send = (value: unknown) => route.send(JSON.stringify(value));
    route.onMessage((raw) => {
      const message = JSON.parse(String(raw));
      if (message.type === 'device') return;
      if (message.type === 'auth')
        return send({
          type: 'ready',
          protocolVersion: PROTOCOL_VERSION,
          serverDeviceId: '00000000-0000-4000-8000-000000000001',
          version: '0.0.1',
          connectionId: randomUUID(),
          adapter: 'claude-code',
          projects: [],
          sessions: [session],
        });
      if (message.type === 'quota.watch') watched.push(message.active);
      if (message.type === 'session.status') statuses.push(message.quota);
      send({ type: 'response', requestId: message.requestId, ok: true });
    });
  });
  await page.goto('/');
  await page.getByLabel('服务地址', { exact: true }).fill('ws://127.0.0.1:18899/ws');
  await page
    .getByLabel('服务凭据', { exact: true })
    .fill('test-only-quota-token-with-enough-length');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  await expect.poll(() => watched).toEqual([true]);

  await page.getByRole('button', { name: '设置与账号', exact: true }).click();
  await page.getByRole('menuitem', { name: '设置', exact: true }).click();
  const sections = page.getByRole('navigation', { name: '设置分类' });
  await sections.getByRole('button', { name: '账号与额度', exact: true }).click();
  const name = { name: '运行中每分钟读取一次额度', exact: true };
  await expect(page.getByRole('switch', name)).toHaveAttribute('aria-checked', 'true');
  await page.getByRole('switch', name).click();
  await expect.poll(() => watched).toEqual([true, false]);
  // The account page's refresh reads the quota all the same.
  await page.getByRole('button', { name: '刷新账号信息', exact: true }).click();
  await expect.poll(() => statuses.at(-1)).toBe(true);

  // Kept when the page is left and opened again.
  await sections.getByRole('button', { name: '常规', exact: true }).click();
  await sections.getByRole('button', { name: '账号与额度', exact: true }).click();
  await expect(page.getByRole('switch', name)).toHaveAttribute('aria-checked', 'false');
  await page.getByRole('switch', name).click();
  await expect.poll(() => watched).toEqual([true, false, true]);
});

// A service that holds a reading of an hour ago, whose answer to a refresh is `reply`. Opened at the account page: as
// the desktop client shows it, or as a browser signed in to the service does.
async function accountPage(page: Page, authMethod: string, web: boolean) {
  // Tall enough for the whole page.
  await page.setViewportSize({ width: 1280, height: 1250 });
  const now = new Date().toISOString();
  const measuredAt = new Date(Date.now() - 3600_000);
  const serverDeviceId = randomUUID();
  const session: Session = {
    id: randomUUID(),
    title: '额度',
    autoTitle: false,
    projectPath: '/work/quota',
    permissionMode: 'default',
    model: null,
    effort: null,
    createdAt: now,
    updatedAt: now,
    activeRun: null,
    device: { id: serverDeviceId, name: '服务端', platform: 'linux' },
  };
  const account: AccountState = {
    loggedIn: true,
    authMethod,
    ...(authMethod === 'claude.ai' ? { email: 'fixture@example.invalid' } : {}),
    login: null,
  };
  const quota = {
    rateLimits: {
      available: true,
      windows: [
        { name: 'five_hour', utilization: 52, resetsAt: new Date(Date.now() + 7200_000) },
        { name: 'seven_day', utilization: 13, resetsAt: new Date(Date.now() + 259200_000) },
      ],
      measuredAt,
    },
  };
  const service = { reply: { ok: true } as Record<string, unknown> };
  const serve = (route: WebSocketRoute) => {
    const send = (value: unknown) => route.send(JSON.stringify(value));
    route.onMessage((raw) => {
      const message = JSON.parse(String(raw));
      if (message.type === 'auth' || message.type === 'web.auth')
        return send({
          type: 'ready',
          protocolVersion: PROTOCOL_VERSION,
          serverDeviceId,
          version: '0.0.1',
          connectionId: randomUUID(),
          adapter: 'claude-code',
          projects: [],
          sessions: [session],
          quota,
          ...(web
            ? { browser: { sessionId: randomUUID(), serverDeviceId, selfSigned: false } }
            : {}),
        });
      if (!message.requestId) return;
      if (message.type === 'account.status') send({ type: 'account.state', ...account });
      const answer = message.type === 'session.status' && message.quota ? service.reply : {};
      send({ type: 'response', requestId: message.requestId, ok: true, ...answer });
    });
  };
  if (web) {
    await page.route('**/web-quota/**', (route) => {
      const path = new URL(route.request().url()).pathname.slice('/web-quota/'.length);
      return path.startsWith('api/')
        ? route.fulfill({ json: { authenticated: true, totpEnabled: false, selfSigned: false } })
        : route.fulfill({ path: resolve('apps/desktop/dist', path || 'index.html') });
    });
    await page.routeWebSocket('**/web-quota/api/ws', serve);
    await page.goto('/web-quota/');
    await page.getByRole('button', { name: '查看订阅用量', exact: true }).click();
  } else {
    await page.routeWebSocket('ws://127.0.0.1:18899/ws', serve);
    await page.goto('/');
    await page.getByLabel('服务地址', { exact: true }).fill('ws://127.0.0.1:18899/ws');
    await page
      .getByLabel('服务凭据', { exact: true })
      .fill('test-only-quota-token-with-enough-length');
    await page.getByRole('button', { name: '连接', exact: true }).click();
    await page.getByRole('button', { name: '设置与账号', exact: true }).click();
    await page.getByRole('menuitem', { name: '设置', exact: true }).click();
    await page
      .getByRole('navigation', { name: '设置分类' })
      .getByRole('button', { name: '账号与额度', exact: true })
      .click();
  }
  await expect(page.getByText('52% 已用', { exact: false })).toBeVisible();
  const time = measuredAt.toLocaleTimeString('zh-CN');
  return { service, time };
}
const failed = (key: string, message: string) => ({
  ok: false,
  code: 'quota_unread',
  message,
  phrase: { key },
});

for (const web of [false, true]) {
  const where = web ? 'a browser' : 'the desktop client';
  const refresh = { name: web ? '刷新订阅用量' : '刷新账号信息', exact: true };
  const poll = { name: '运行中每分钟读取一次额度', exact: true };

  test(`${where} shows a setup token's user why a refresh brings nothing, and what the time means`, async ({
    page,
  }) => {
    const { service, time } = await accountPage(page, 'oauth_token', web);
    await page.screenshot({ path: resolve(shots, `token-${web ? 'web' : 'desktop'}-page.png`) });
    service.reply = failed('service:status.quotaNotApplicable', 'not applicable');
    await page.getByRole('button', refresh).click();
    const reason = page
      .getByRole('alert')
      .filter({ hasText: '当前登录方式不能主动查询额度，额度会随 Claude 的回复更新' });
    await expect(reason).toBeVisible();
    await page.screenshot({ path: resolve(shots, `token-${web ? 'web' : 'desktop'}-refresh.png`) });
    // The reading stays, dated as what it is: the last change a reply told of.
    await expect(page.getByText('52% 已用', { exact: false })).toBeVisible();
    await expect(page.getByText(`最近变化于 ${time}`, { exact: true })).toBeVisible();
    // Reading every minute does nothing here either.
    await expect(page.getByRole('switch', poll)).toBeDisabled();
    await expect(page.getByText('Setup token 不能主动查询额度', { exact: false })).toBeVisible();
  });

  test(`${where} shows that a refresh failed beside the last reading, until one succeeds`, async ({
    page,
  }) => {
    const { service, time } = await accountPage(page, 'claude.ai', web);
    await expect(page.getByText(`更新于 ${time}`, { exact: true })).toBeVisible();
    await expect(page.getByRole('switch', poll)).toBeEnabled();
    service.reply = failed('service:status.readTimeout', 'timed out');
    await page.getByRole('button', refresh).click();
    const reason = page.getByRole('alert').filter({ hasText: '读取 Claude Code 状态超时' });
    await expect(reason).toBeVisible();
    await expect(page.getByText('52% 已用', { exact: false })).toBeVisible();
    await page.screenshot({ path: resolve(shots, `failed-${web ? 'web' : 'desktop'}.png`) });
    service.reply = { ok: true };
    await page.getByRole('button', refresh).click();
    await expect(reason).toHaveCount(0);
  });
}
