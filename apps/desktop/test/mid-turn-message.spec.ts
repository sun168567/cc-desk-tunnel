import { test, expect } from '@playwright/test';
import type { Page } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { PROTOCOL_VERSION } from '@cc-desk-tunnel/protocol';
import type { Session } from '@cc-desk-tunnel/protocol';

// A command runs; two messages were sent meanwhile and Claude has not taken them. As in Claude Code, they wait below
// the conversation, lighter, until Claude does: "apply now" sends the command to the background, "edit" or ↑ in an
// empty input box takes them back into it.
async function open(page: Page, parallel = false) {
  const now = new Date().toISOString();
  const connectionId = randomUUID();
  const runId = randomUUID();
  const ids = { question: randomUUID(), first: randomUUID(), second: randomUUID() };
  const session: Session = {
    id: randomUUID(),
    title: '运行中插话',
    autoTitle: false,
    projectPath: 'D:\\工作\\插话',
    permissionMode: 'auto',
    model: null,
    effort: null,
    createdAt: now,
    updatedAt: now,
    activeRun: { id: runId, status: 'running', connectionId },
  };
  let sequence = 0;
  const start = Date.now() - 60_000;
  const event = (payload: unknown) => ({
    sessionId: session.id,
    runId,
    sequence: ++sequence,
    createdAt: new Date(start + sequence * 1000).toISOString(),
    payload,
  });
  const user = (messageId: string, text: string, ...statuses: string[]) => [
    event({ type: 'message.user', messageId, text, scenario: 'chat' }),
    ...statuses.map((status) => event({ type: 'message.delivery', messageId, status })),
  ];
  const events = [
    ...user(ids.question, '跑一遍测试', 'submitted', 'queued', 'received'),
    event({ type: 'run.status', status: 'running', connectionId }),
    event({
      type: 'tool.requested',
      toolId: 't1',
      name: 'Bash',
      input: JSON.stringify({ command: 'npm test' }),
      target: 'Linux',
    }),
    event({ type: 'tool.task', toolId: 't1', taskId: 'task-1' }),
    ...(parallel
      ? [
          event({
            type: 'tool.requested',
            toolId: 't2',
            name: 'Bash',
            input: '{}',
            target: 'Linux',
          }),
          event({ type: 'tool.task', toolId: 't2', taskId: 'task-2' }),
        ]
      : []),
    ...user(ids.first, '顺便看看日志里的警告', 'submitted', 'queued'),
    ...user(ids.second, '测完直接提交', 'submitted', 'queued'),
  ];
  const requests: Record<string, unknown>[] = [];
  let takeMessages: () => void;
  await page.routeWebSocket('ws://127.0.0.1:18931/ws', (route) => {
    const reply = (value: unknown) => route.send(JSON.stringify(value));
    takeMessages = () => {
      for (const messageId of [ids.first, ids.second]) {
        reply({
          type: 'session.event',
          event: event({ type: 'message.delivery', messageId, status: 'received', here: true }),
        });
      }
    };
    route.onMessage((raw) => {
      const message = JSON.parse(String(raw));
      if (message.type === 'device') return;
      if (message.type === 'auth') {
        reply({
          type: 'ready',
          protocolVersion: PROTOCOL_VERSION,
          serverDeviceId: '00000000-0000-4000-8000-000000000001',
          version: '0.0.1',
          connectionId,
          adapter: 'claude-code',
          projects: [],
          sessions: [session],
        });
        return;
      }
      requests.push(message);
      if (message.type === 'session.subscribe') {
        reply({
          type: 'session.queue',
          sessionId: session.id,
          queue: { paused: false, items: [{ id: randomUUID(), text: '下一轮再整理文档' }] },
        });
        reply({
          type: 'session.snapshot',
          requestId: message.requestId,
          session,
          mode: 'replace',
          firstSequence: 1,
          lastSequence: sequence,
          hasEarlier: false,
          events,
        });
      }
      if (message.type === 'message.withdraw')
        reply({
          type: 'session.event',
          event: event({
            type: 'message.delivery',
            messageId: message.messageId,
            status: 'withdrawn',
          }),
        });
      reply({ type: 'response', requestId: message.requestId, ok: true });
    });
  });
  await page.goto('/');
  await page.getByLabel('服务地址', { exact: true }).fill('ws://127.0.0.1:18931/ws');
  await page
    .getByLabel('服务凭据', { exact: true })
    .fill('test-only-view-token-with-enough-length');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  const expand = page.getByRole('button', { name: '展开会话列表', exact: true });
  if (await expand.isVisible()) await expand.click();
  await page
    .locator('.session-row')
    .filter({ hasText: session.title })
    .locator('.session-select')
    .click();
  await page.locator('.message.user').first().waitFor();
  return { requests, ids, takeMessages: () => takeMessages() };
}

test('messages Claude has not taken wait below the conversation, lighter, and can be applied now', async ({
  page,
}) => {
  const { requests, takeMessages } = await open(page);
  const waiting = page.locator('.pending-messages');
  await expect(waiting.locator('.message.user')).toHaveText([
    '顺便看看日志里的警告',
    '测完直接提交',
  ]);
  // Not part of the conversation yet: only the question that began the run is.
  await expect(page.locator('.message.user:not(.pending)')).toHaveCount(1);
  // What the colour means is said on hover, not in words beside it.
  await expect(waiting).not.toContainText('待生效');
  await expect(waiting.locator('.message.user').first()).toHaveAttribute('title', /^待生效/);
  const content = waiting.locator('.message-content').first();
  const question = page.locator('.message.user:not(.pending) .message-content').first();
  expect(await content.evaluate((node) => getComputedStyle(node).color)).not.toBe(
    await question.evaluate((node) => getComputedStyle(node).color),
  );
  await expect(page.getByRole('textbox', { name: '消息' })).toHaveAttribute(
    'placeholder',
    '按 ↑ 编辑待生效的消息',
  );
  await expect(page.getByRole('region', { name: '排队消息' }).getByRole('listitem')).toHaveText(
    '下一轮再整理文档',
  );
  const now = waiting.getByRole('button', { name: '立即生效', exact: true });
  await page.mouse.move(0, 0);
  await expect(now).toHaveCSS('opacity', '0');
  await page.screenshot({ path: resolve('.local/screenshots/mid-turn-rest.png') });
  await content.hover();
  await expect(now).toHaveCSS('opacity', '1');
  await expect(now.locator('svg')).toHaveClass(/lucide-arrow-up/);
  await expect(waiting.getByRole('button', { name: '编辑' }).locator('svg')).toHaveClass(
    /lucide-pencil/,
  );
  await page.screenshot({ path: resolve('.local/screenshots/mid-turn-pending.png') });
  await now.click();
  await expect
    .poll(() => requests.find((request) => request.type === 'run.task.background'))
    .toMatchObject({ toolId: 't1' });
  await expect(waiting.locator('.message.user')).toHaveCount(2);
  takeMessages();
  await expect(waiting).toHaveCount(0);
  await expect(page.locator('.message.user')).toHaveCount(3);
  await expect(page.locator('.message-delivery')).toHaveCount(0);
  await page.mouse.move(0, 0);
  await page.screenshot({ path: resolve('.local/screenshots/mid-turn-received.png') });
});

test('apply now releases both parallel foreground tasks without sending the ordinary queue', async ({
  page,
}) => {
  const { requests } = await open(page, true);
  await page.getByRole('button', { name: '立即生效', exact: true }).click();
  await expect
    .poll(() => requests.filter((r) => r.type === 'run.task.background').map((r) => r.toolId))
    .toEqual(['t1', 't2']);
  expect(requests.some((r) => r.type === 'queue.send')).toBe(false);
});

test('the pencil takes back only pending messages and keeps the draft', async ({ page }) => {
  const { requests } = await open(page);
  const box = page.getByRole('textbox', { name: '消息' });
  await box.fill('再看看这个');
  await box.press('ArrowUp');
  expect(requests.some((r) => r.type === 'message.withdraw')).toBe(false);
  await page.locator('.pending-messages').getByRole('button', { name: '编辑' }).click();
  await expect(box).toHaveValue('顺便看看日志里的警告\n测完直接提交\n再看看这个');
  await expect(page.getByRole('region', { name: '排队消息' }).getByRole('listitem')).toHaveText(
    '下一轮再整理文档',
  );
});

test('edit, or ↑ in an empty input box, takes them back into the input box', async ({ page }) => {
  const { requests, ids } = await open(page);
  const box = page.getByRole('textbox', { name: '消息' });
  await box.click();
  await page.keyboard.press('ArrowUp');
  await expect
    .poll(() =>
      requests.filter((request) => request.type === 'message.withdraw').map((r) => r.messageId),
    )
    .toEqual([ids.first, ids.second]);
  await expect(box).toHaveValue('顺便看看日志里的警告\n测完直接提交');
  await expect(page.locator('.pending-messages')).toHaveCount(0);
});
