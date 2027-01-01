import { test, expect } from '@playwright/test';
import type { Page } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { PROTOCOL_VERSION } from '@cc-desk-tunnel/protocol';
import type { Session, TerminalActivity } from '@cc-desk-tunnel/protocol';
import { screenshots } from './helpers.ts';

const folder = resolve(screenshots, '终端占用');
mkdirSync(folder, { recursive: true });
const shot = (page: Page, name: string) =>
  page.screenshot({ path: resolve(folder, `${name}.png`) });

test('a session a terminal of ccdt holds says where and what the terminal does, and goes on here once asked', async ({
  page,
}) => {
  const connectionId = randomUUID();
  const runId = randomUUID();
  const now = new Date().toISOString();
  const held = (activity?: TerminalActivity): Session => ({
    id: session.id,
    title: '终端里的会话',
    autoTitle: false,
    projectPath: 'D:\\工作\\终端',
    permissionMode: 'default',
    model: null,
    effort: null,
    createdAt: now,
    updatedAt: now,
    activeRun: activity
      ? {
          id: runId,
          status: 'running',
          connectionId,
          surface: 'terminal',
          activity,
          holder: '办公室电脑',
        }
      : null,
  });
  const session = { id: randomUUID() } as Session;
  Object.assign(session, held('working'));
  const events = [
    {
      sessionId: session.id,
      runId,
      sequence: 1,
      createdAt: now,
      payload: { type: 'run.status', status: 'running', connectionId, surface: 'terminal' },
    },
    {
      sessionId: session.id,
      runId,
      sequence: 2,
      createdAt: now,
      payload: {
        type: 'message.user',
        messageId: randomUUID(),
        text: '终端里问的',
        scenario: 'chat',
      },
    },
    {
      sessionId: session.id,
      runId,
      sequence: 3,
      createdAt: now,
      payload: { type: 'text.delta', messageId: randomUUID(), text: '终端里答的' },
    },
  ];
  let send: (value: unknown) => void = () => {};
  let closed: unknown;
  const typed: unknown[] = [];
  await page.routeWebSocket('ws://127.0.0.1:18898/ws', (route) => {
    send = (value) => route.send(JSON.stringify(value));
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
      if (message.type === 'session.subscribe')
        send({
          type: 'session.snapshot',
          requestId: message.requestId,
          session,
          mode: 'replace',
          firstSequence: 1,
          lastSequence: events.length,
          hasEarlier: false,
          events,
        });
      // Closed, the terminal's turns are recorded before the answer: the session is free by then.
      if (message.type === 'terminal.send') typed.push(message);
      if (message.type === 'terminal.close') {
        closed = message;
        send({ type: 'session.updated', session: held() });
      }
      send({ type: 'response', requestId: message.requestId, ok: true });
    });
  });
  await page.goto('/');
  await page.getByLabel('服务地址', { exact: true }).fill('ws://127.0.0.1:18898/ws');
  await page
    .getByLabel('服务凭据', { exact: true })
    .fill('test-only-terminal-token-with-enough-length');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  const row = page.locator('.session-row').filter({ hasText: '终端里的会话' });
  await row.locator('.session-select').click();
  const status = page.locator('.transcript > .run-indicator');
  const input = page.getByLabel('消息', { exact: true });

  // The terminal's turns show here as its CLI writes them, with the computer it is open on; a message written here
  // goes to the terminal.
  await expect(page.locator('.transcript')).toContainText('终端里答的');
  await page.mouse.move(10, 10);
  await expect(status).toHaveCount(0);
  await expect(page.getByRole('button', { name: '接着聊' })).toHaveCount(0);
  await expect(row).toContainText('终端运行中');
  await expect(input).toBeEnabled();
  await expect(input).toHaveAttribute('placeholder', '发到终端');
  // Beside the branch, how the session is open stays in sight once something is typed.
  const surface = page.locator('.composer-context .surface-chip');
  await expect(surface).toHaveText('CLI');
  await expect(surface).toHaveAttribute('title', '在电脑“办公室电脑”的终端里，经 Claude Code CLI');
  await expect(surface.locator('.running-dot')).toHaveClass(/breathing/);
  await expect(page.getByRole('button', { name: '停止运行' })).toHaveCount(0);
  await shot(page, '01-终端运行中');
  await input.fill('这里写的，发到终端');
  await shot(page, '01b-发到终端');
  await input.press('Enter');
  await expect(input).toHaveValue('');
  expect(typed).toMatchObject([
    { type: 'terminal.send', sessionId: session.id, terminalId: runId, text: '这里写的，发到终端' },
  ]);

  send({ type: 'session.updated', session: held('waiting') });
  await expect(status).toContainText('终端等你确认');
  await expect(row).toContainText('终端等你确认');
  await expect(surface.locator('.running-dot')).toHaveCount(0);
  await expect(input).toHaveAttribute('placeholder', '终端在等确认');
  // Waiting on a choice there, it takes nothing from here, which would answer it: a message is written meanwhile.
  await input.fill('等它问完再发');
  await input.press('Enter');
  await expect(input).toHaveValue('等它问完再发');
  const button = page.getByRole('button', { name: '发送消息', exact: true });
  await expect(button).toBeDisabled();
  await expect(button).toHaveAttribute('title', '终端等你确认');
  expect(typed).toHaveLength(1);
  send({ type: 'session.updated', session: held('idle') });
  await expect(row.getByRole('img', { name: '终端打开中' })).toBeVisible();
  await expect(surface).toHaveText('CLI');
  await expect(surface.locator('.running-dot')).toHaveCount(0);
  await expect(status).toHaveCount(0);
  await shot(page, '02-终端打开中');

  // What the service alone sees of the terminal is noted while the window is out of sight.
  await page.evaluate(() => {
    document.hasFocus = () => false;
  });
  const bell = page.getByRole('button', { name: /^通知/ });
  send({ type: 'session.notice', sessionId: session.id, kind: 'done' });
  send({ type: 'session.notice', sessionId: session.id, kind: 'waiting' });
  await expect(bell).toHaveAccessibleName('通知（2 条未读）');
  await bell.click();
  const notices = page.getByRole('dialog', { name: '通知' });
  await expect(notices.locator('.notice strong')).toHaveText(['终端等你确认', '任务完成']);
  await expect(notices.locator('.notice').first()).toContainText('终端里的会话');
  await shot(page, '06-终端通知');
  await page.keyboard.press('Escape');
  await expect(notices).toHaveCount(0);
  await page.evaluate(() => {
    document.hasFocus = () => true;
    window.dispatchEvent(new Event('focus'));
  });

  // Asked once; at rest, closing the terminal cuts nothing short.
  const cli = page.getByRole('button', { name: 'CLI', exact: true });
  const go = page.getByRole('menuitem', { name: '接着聊' });
  const dialog = page.getByRole('dialog');
  await cli.click();
  await expect(page.getByRole('menu')).toContainText('办公室电脑 · 终端打开中');
  await expect(dialog).toHaveCount(0);
  await shot(page, '02b-终端菜单');
  await go.press('Escape');
  await expect(go).toHaveCount(0);
  expect(closed).toBeUndefined();
  await cli.press('Enter');
  await go.click();
  await expect(dialog).toContainText('在这里接着聊？');
  await expect(dialog).toContainText('“办公室电脑”上的终端将关闭。');
  await expect(dialog).not.toContainText('中断');
  await shot(page, '03-确认-空闲');
  await dialog.getByRole('button', { name: '取消' }).click();
  await expect(dialog).toHaveCount(0);
  expect(closed).toBeUndefined();

  // At work, it says the turn is cut short; once it is closed, the session is this window's again.
  send({ type: 'session.updated', session: held('working') });
  await expect(surface.locator('.running-dot')).toHaveClass(/breathing/);
  await cli.click();
  await expect(page.getByRole('menu')).toContainText('办公室电脑 · 终端运行中');
  await go.click();
  await expect(dialog).toContainText('当前这一轮会中断。');
  await shot(page, '04-确认-运行中');
  await dialog.getByRole('button', { name: '接着聊' }).click();
  await expect(status).toHaveCount(0);
  await expect(input).toBeEnabled();
  await expect(surface).toHaveText('SDK');
  await expect(surface).toHaveAttribute('title', '在应用里对话，经 Agent SDK');
  await shot(page, '04b-回到应用');
  expect(closed).toMatchObject({
    type: 'terminal.close',
    sessionId: session.id,
    terminalId: runId,
  });

  // On a phone the CLI menu shows the holder without needing hover.
  send({ type: 'session.updated', session: held('working') });
  await page.setViewportSize({ width: 390, height: 844 });
  // The list is laid away on a narrow window.
  await expect(row).toBeHidden();
  await expect(cli).toBeInViewport();
  await expect(status).toHaveCount(0);
  await shot(page, '05-窄屏');
  await cli.click();
  await expect(go).toBeInViewport();
  await shot(page, '05b-窄屏菜单');
  await go.click();
  await expect(dialog).toContainText('当前这一轮会中断。');
  // A different terminal cannot be taken over through an old confirmation.
  const next = held('working');
  next.activeRun!.id = randomUUID();
  send({ type: 'session.updated', session: next });
  await expect(dialog).toHaveCount(0);
  await expect(cli).toBeVisible();
  // With the session's computer offline there is no input or CLI chip.
  send({
    type: 'session.updated',
    session: {
      ...held('idle'),
      device: { id: randomUUID(), name: '远端电脑', platform: 'win32' },
    },
  });
  await expect(surface).toHaveCount(0);
  await expect(status).toContainText('办公室电脑 · 终端打开中');
  await expect(status.getByRole('button', { name: '接着聊' })).toBeVisible();
});
