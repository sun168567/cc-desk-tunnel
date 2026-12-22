import { test, expect } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { PROTOCOL_VERSION } from '@cc-desk-tunnel/protocol';
import type { Session } from '@cc-desk-tunnel/protocol';

test('switching to a running session with a broken plan keeps the window and drafts usable', async ({
  page,
}) => {
  const now = new Date().toISOString();
  const connectionId = randomUUID();
  const runId = randomUUID();
  const first: Session = {
    id: randomUUID(),
    title: '原来的会话',
    autoTitle: false,
    projectPath: 'D:\\工作',
    permissionMode: 'auto',
    model: null,
    effort: null,
    createdAt: now,
    updatedAt: now,
    activeRun: null,
  };
  const running: Session = {
    ...first,
    id: randomUUID(),
    title: '进行中的会话',
    permissionMode: 'plan',
    activeRun: { id: runId, status: 'running', connectionId },
  };
  const question = (text: string) => ({
    type: 'message.user',
    messageId: randomUUID(),
    text,
    scenario: 'chat',
  });
  // The SVG preview cannot encode the unpaired surrogate. A plan is rendered outside regular replies.
  const plan = '计划原文\n\n```svg\n<svg>\ud800</svg>\n```';
  const history = (session: Session, id: string, payloads: unknown[]) =>
    payloads.map((payload, index) => ({
      sessionId: session.id,
      runId: id,
      sequence: index + 1,
      createdAt: now,
      payload,
    }));
  const normal = history(first, randomUUID(), [
    question('之前的问题'),
    { type: 'text.delta', messageId: randomUUID(), text: '**正常回复**' },
    { type: 'run.status', status: 'completed', connectionId },
  ]);
  const planning = history(running, runId, [
    question('帮我制订计划'),
    { type: 'run.status', status: 'running', connectionId },
    {
      type: 'tool.requested',
      toolId: 'plan',
      name: 'ExitPlanMode',
      input: JSON.stringify({ plan }),
      target: 'Windows',
    },
  ]);
  const url = 'ws://127.0.0.1:18894/ws';
  await page.routeWebSocket(url, (route) => {
    const send = (value: unknown) => route.send(JSON.stringify(value));
    route.onMessage((raw) => {
      const message = JSON.parse(String(raw));
      if (message.type === 'device') return;
      if (message.type === 'auth') {
        send({
          type: 'ready',
          protocolVersion: PROTOCOL_VERSION,
          serverDeviceId: randomUUID(),
          version: '0.0.1',
          connectionId,
          adapter: 'claude-code',
          projects: [],
          sessions: [first, running],
        });
        return;
      }
      if (message.type === 'session.subscribe') {
        const session = message.sessionId === running.id ? running : first;
        const events = session === running ? planning : normal;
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
      }
      send({ type: 'response', requestId: message.requestId, ok: true });
    });
  });
  await page.goto('/');
  await page.getByLabel('服务地址', { exact: true }).fill(url);
  await page
    .getByLabel('服务凭据', { exact: true })
    .fill('test-only-view-token-with-enough-length');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  const select = (session: Session) =>
    page
      .locator('.session-row')
      .filter({ hasText: session.title })
      .locator('.session-select')
      .click();
  const reply = page.locator('.message.assistant strong').filter({ hasText: '正常回复' });
  const draft = page.getByRole('textbox', { name: '消息', exact: true });
  await select(first);
  await expect(reply).toBeVisible();
  await draft.fill('先留着这条草稿');
  await select(running);
  await expect(page.getByText('帮我制订计划')).toBeVisible();
  await expect(page.locator('.plan-body')).toContainText('计划原文');
  await expect(page.locator('.plan-body .plan-loading')).toHaveCount(0);
  await expect(page.locator('.session-row.selected')).toContainText(running.title);
  await expect(draft).toHaveValue('');
  await select(first);
  await expect(reply).toBeVisible();
  await expect(draft).toHaveValue('先留着这条草稿');
});
