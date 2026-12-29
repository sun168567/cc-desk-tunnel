import { test, expect } from '@playwright/test';
import type { Page } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { PROTOCOL_VERSION } from '@cc-desk-tunnel/protocol';
import type { MessageQueue, Session } from '@cc-desk-tunnel/protocol';
import { screenshots } from './helpers.ts';

const shots = resolve(screenshots, 'usage-limit');
mkdirSync(shots, { recursive: true });

// The page's clock stands at an afternoon of its own, so that what is today and tomorrow does not depend on when the
// tests run. The offline simulation has no quota: this service only says what the real one would.
const now = new Date(2026, 11, 24, 16, 2);
const at = (day: number, hour: number, minute: number) =>
  new Date(2026, 11, day, hour, minute).toISOString();
const folder = 'D:\\工作\\存储';

const made = (title: string, more: Partial<Session> = {}): Session => ({
  id: randomUUID(),
  title,
  autoTitle: false,
  projectPath: folder,
  permissionMode: 'auto',
  model: null,
  effort: null,
  createdAt: at(24, 15, 40),
  updatedAt: at(24, 16, 0),
  activeRun: null,
  ...more,
});

// A service with these sessions, each with a turn the quota ended, or going on. Gives what the page sent, and says
// what changes.
async function open(page: Page, sessions: Session[], queue?: MessageQueue) {
  const sent: { type: string; [key: string]: unknown }[] = [];
  const connectionId = randomUUID();
  const runId = randomUUID();
  let say: (value: unknown) => void = () => {};
  const update = (session: Session) => {
    sessions.splice(
      sessions.findIndex((other) => other.id === session.id),
      1,
      session,
    );
    say({ type: 'session.updated', session });
  };
  const history = (session: Session) =>
    [
      {
        type: 'message.user',
        messageId: randomUUID(),
        text: '把存储层的读写拆成两个模块，改完跑一遍测试',
        scenario: 'chat',
      },
      { type: 'run.status', status: 'running', connectionId },
      {
        type: 'text.delta',
        messageId: randomUUID(),
        text: 'reader.ts 已拆出，接着拆 writer.ts。',
      },
      ...(session.activeRun?.surface !== 'terminal' && session.activeRun
        ? []
        : [
            {
              type: 'text.delta',
              messageId: randomUUID(),
              text: 'You’ve hit your 5-hour limit · resets 6:30pm (Asia/Shanghai)',
            },
            session.activeRun
              ? {
                  type: 'run.status',
                  status: 'running',
                  surface: 'terminal',
                  activity: 'idle',
                  connectionId,
                }
              : { type: 'run.status', status: 'failed', connectionId },
          ]),
    ].map((payload, index) => ({
      sessionId: session.id,
      runId: session.activeRun?.id ?? runId,
      sequence: index + 1,
      createdAt: at(24, 15, 50 + index),
      payload,
    }));
  await page.clock.setFixedTime(now);
  await page.routeWebSocket('ws://127.0.0.1:18898/ws', (route) => {
    say = (value) => route.send(JSON.stringify(value));
    route.onMessage((raw) => {
      const message = JSON.parse(String(raw));
      sent.push(message);
      if (message.type === 'auth') return;
      // The sessions are of the computer the page says it is on.
      if (message.type === 'device') {
        const device = { id: message.id, name: '书房电脑' };
        for (const session of sessions) session.device = device;
        say({
          type: 'ready',
          protocolVersion: PROTOCOL_VERSION,
          serverDeviceId: '00000000-0000-4000-8000-000000000001',
          version: '0.0.1',
          connectionId,
          adapter: 'claude-code',
          projects: [{ device, path: folder, root: randomUUID(), createdAt: at(24, 9, 0) }],
          sessions,
        });
        say({ type: 'devices', devices: [{ ...device, ready: true }] });
        return;
      }
      const session = sessions.find((other) => other.id === message.sessionId);
      if (message.type === 'session.subscribe' && session) {
        const events = history(session);
        say({
          type: 'session.snapshot',
          requestId: message.requestId,
          session,
          mode: 'replace',
          firstSequence: 1,
          lastSequence: events.length,
          hasEarlier: false,
          events,
        });
        if (queue) say({ type: 'session.queue', sessionId: session.id, queue });
      }
      if (message.type === 'subagent.list')
        say({
          type: 'subagent.list',
          requestId: message.requestId,
          sessionId: message.sessionId,
          agents: [],
          nextCursor: null,
        });
      if (message.type === 'run.continue.cancel' && session)
        update({ ...session, usageLimit: undefined });
      say({ type: 'response', requestId: message.requestId, ok: true });
    });
  });
  await page.goto('/');
  await page.getByLabel('服务地址', { exact: true }).fill('ws://127.0.0.1:18898/ws');
  await page
    .getByLabel('服务凭据', { exact: true })
    .fill('test-only-usage-limit-token-with-length');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  return { sent, update };
}
const rowOf = (page: Page, session: Session) =>
  page.locator('.session-row').filter({ hasText: session.title });
async function pick(page: Page, session: Session) {
  const expand = page.getByRole('button', { name: '展开会话列表', exact: true });
  if (await expand.isVisible()) await expand.click();
  await rowOf(page, session).locator('.session-select').click();
  await expect(page.getByText('把存储层的读写拆成两个模块，改完跑一遍测试')).toBeVisible();
}
const waits = (resetsAt: string) => ({ usageLimit: { resetsAt, continues: true as const } });
const terminal = {
  id: randomUUID(),
  status: 'running',
  connectionId: randomUUID(),
  surface: 'terminal',
  activity: 'idle',
  holder: '书房电脑',
} as unknown as Session['activeRun'];

test('a session that waits for the quota says when it goes on, in the conversation and the list, until it is cancelled', async ({
  page,
}) => {
  const today = made('拆分存储层', waits(at(24, 18, 30)));
  const tomorrow = made('整理发布说明', waits(at(25, 1, 10)));
  const { sent } = await open(page, [today, tomorrow]);
  const notice = page.getByRole('region', { name: '额度用尽' });
  await pick(page, tomorrow);
  await expect(notice).toHaveText('额度已用尽，12/25 01:10 自动继续取消');
  await pick(page, today);
  await expect(notice).toHaveText('额度已用尽，18:30 自动继续取消');
  await expect(rowOf(page, today).locator('small')).toHaveText('等待额度');
  await page.screenshot({ path: resolve(shots, 'waiting.png') });
  await notice.getByRole('button', { name: '取消', exact: true }).click();
  await expect(notice).toHaveCount(0);
  expect(sent.filter((message) => message.type === 'run.continue.cancel')).toEqual([
    { type: 'run.continue.cancel', requestId: expect.any(String), sessionId: today.id },
  ]);
  await expect(rowOf(page, today).locator('small')).not.toHaveText('等待额度');
  await expect(rowOf(page, tomorrow).locator('small')).toHaveText('等待额度');
  // The turn can still be taken up by hand.
  await expect(page.getByRole('button', { name: '继续', exact: true })).toBeVisible();
});

test('continued by hand before the reset, the queue goes on after the turn, as it would have', async ({
  page,
}) => {
  const waiting = made('拆分存储层', {
    ...waits(at(24, 18, 30)),
    queued: { count: 1, paused: false },
  });
  const { sent } = await open(page, [waiting], {
    paused: false,
    items: [{ id: randomUUID(), text: '再写一份变更说明' }],
  });
  await pick(page, waiting);
  const tray = page.getByRole('region', { name: '排队消息' });
  await expect(tray.getByRole('status')).toHaveText('额度已用尽，18:30 自动继续取消');
  await expect(tray.getByRole('listitem')).toHaveText('再写一份变更说明');
  await page.getByRole('button', { name: '继续', exact: true }).click();
  await expect
    .poll(() =>
      sent
        .map((message) => message.type)
        .filter((type) => ['run.continue', 'queue.resume'].includes(type)),
    )
    .toEqual(['run.continue', 'queue.resume']);
});

test('a terminal the quota stopped shows the reset alone', async ({ page }) => {
  const held = made('终端里的会话', {
    activeRun: terminal,
    usageLimit: { resetsAt: at(24, 18, 30) },
  });
  await open(page, [held]);
  await pick(page, held);
  await expect(page.getByRole('region', { name: '额度用尽' })).toHaveText('额度已用尽，18:30 重置');
  await expect(rowOf(page, held).getByRole('img', { name: '终端打开中' })).toBeVisible();
});

test('the notice of a turn the quota ended says when it goes on', async ({ page }) => {
  const other = made('别的会话');
  const running = made('拆分存储层', {
    activeRun: { id: randomUUID(), status: 'running', connectionId: randomUUID() },
  });
  const { update } = await open(page, [other, running]);
  await pick(page, running);
  await pick(page, other);
  update({ ...running, activeRun: null, ...waits(at(24, 18, 30)) });
  await page.getByRole('button', { name: /^通知/ }).click();
  const notice = page.getByRole('dialog', { name: '通知' });
  await expect(notice).toContainText('额度已用尽');
  await expect(notice).toContainText('拆分存储层：18:30 自动继续');
});
