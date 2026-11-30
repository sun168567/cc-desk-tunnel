import { test, expect } from '@playwright/test';
import type { Page } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { PROTOCOL_VERSION } from '@cc-desk-tunnel/protocol';
import type { PermissionMode, Session } from '@cc-desk-tunnel/protocol';

// A call Claude Code's own safety check asks about: the card says why it asks, in Claude Code's words; in the modes
// that time it, how long until it is denied, and a way to keep it waiting that every window hears of.
async function opened(
  page: Page,
  permissionMode: PermissionMode,
  asked: Record<string, unknown>,
  command: string,
) {
  const now = new Date().toISOString();
  const connectionId = randomUUID();
  const runId = randomUUID();
  const approvalId = randomUUID();
  const session: Session = {
    id: randomUUID(),
    title: '安全检查',
    autoTitle: false,
    projectPath: 'D:\\工作\\安全检查',
    permissionMode,
    model: null,
    effort: null,
    createdAt: now,
    updatedAt: now,
    activeRun: { id: runId, status: 'awaiting_approval', connectionId, waiting: 'approval' },
  };
  let sequence = 0;
  const event = (payload: unknown) => ({
    sessionId: session.id,
    runId,
    sequence: ++sequence,
    createdAt: now,
    payload,
  });
  const events = [
    event({ type: 'message.user', messageId: randomUUID(), text: '清理一下', scenario: 'chat' }),
    event({ type: 'run.status', status: 'running', connectionId }),
    event({
      type: 'tool.requested',
      toolId: 't1',
      name: 'Bash',
      input: JSON.stringify({ command }, null, 2),
      target: 'Linux',
    }),
    event({ type: 'approval.requested', approvalId, toolId: 't1', ...asked }),
    event({ type: 'run.status', status: 'awaiting_approval', connectionId, waiting: 'approval' }),
  ];
  const commands: Record<string, unknown>[] = [];
  let send: (value: unknown) => void = () => {};
  await page.routeWebSocket('ws://127.0.0.1:18895/ws', (route) => {
    const reply = (value: unknown) => route.send(JSON.stringify(value));
    send = reply;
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
      if (message.type === 'session.subscribe') {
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
        reply({ type: 'response', requestId: message.requestId, ok: true });
        return;
      }
      commands.push(message);
      reply({ type: 'response', requestId: message.requestId, ok: true });
    });
  });
  await page.goto('/');
  await page.getByLabel('服务地址', { exact: true }).fill('ws://127.0.0.1:18895/ws');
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
  return {
    approvalId,
    runId,
    session,
    commands,
    push: (payload: unknown) => send({ type: 'session.event', event: event(payload) }),
  };
}

test('an approval asked by a safety check says so, and why, even when permissions are bypassed', async ({
  page,
}) => {
  const reason = 'Dangerous rm operation on statically-unresolvable target: /tmp/pcx/sa/*';
  await opened(
    page,
    'bypassPermissions',
    { reason, safetyCheck: true },
    'mkdir -p /tmp/pcx/sa && cd /tmp/pcx/sa && rm -f *',
  );
  const note = page.getByRole('note').filter({ hasText: 'Claude Code 安全拦截' });
  await expect(note).toContainText('绕过时也提醒');
  await expect(note).toContainText(reason);
  await expect(page.getByRole('button', { name: '允许', exact: true })).toBeVisible();
  // No deadline, no countdown.
  await expect(page.getByRole('timer')).toHaveCount(0);
  if (process.env.APPROVAL_SHOTS)
    await page.screenshot({ path: resolve(process.env.APPROVAL_SHOTS, '安全检查审批.png') });
});

test('a timed approval counts down, and keeping it waiting stops that in every window', async ({
  page,
}) => {
  const reason = 'Dangerous rm operation on critical path: ~ (on device-bash)';
  const deadline = new Date(Date.now() + 100_000).toISOString();
  const { approvalId, runId, session, commands, push } = await opened(
    page,
    'auto',
    { reason, safetyCheck: true, deadline },
    "ssh device-bash <<'SH'\nrm -rf ~\nSH",
  );
  const timer = page.getByRole('timer');
  await expect(timer).toContainText(/1:[34]\d 后自动拒绝/);
  if (process.env.APPROVAL_SHOTS)
    await page.screenshot({ path: resolve(process.env.APPROVAL_SHOTS, '安全检查倒计时.png') });
  await timer.getByRole('button', { name: '继续等', exact: true }).click();
  await expect
    .poll(() => commands.find((command) => command.type === 'approval.hold'))
    .toMatchObject({ sessionId: session.id, runId, approvalId });
  // The service stops the countdown and says so to every window.
  push({ type: 'approval.held', approvalId });
  await expect(timer).toHaveCount(0);
  await expect(page.getByRole('button', { name: '允许', exact: true })).toBeEnabled();
});
