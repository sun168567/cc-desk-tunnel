import { test, expect } from '@playwright/test';
import type { Page } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { PROTOCOL_VERSION } from '@cc-desk-tunnel/protocol';
import type { Session } from '@cc-desk-tunnel/protocol';

// Messages sent while a command runs, as Claude Code shows the ones it queued: they wait by the message box, can be
// taken back until Claude has them, and come into the conversation where Claude took them.
async function opened(page: Page) {
  const now = new Date().toISOString();
  const connectionId = randomUUID();
  const runId = randomUUID();
  const [asked, kept, withdrawn] = [randomUUID(), randomUUID(), randomUUID()];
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
  const event = (payload: unknown) => ({
    sessionId: session.id,
    runId,
    sequence: ++sequence,
    createdAt: new Date().toISOString(),
    payload,
  });
  const user = (messageId: string, text: string) => [
    event({ type: 'message.user', messageId, text, scenario: 'chat' }),
    event({ type: 'message.delivery', messageId, status: 'submitted' }),
    event({ type: 'message.delivery', messageId, status: 'queued' }),
  ];
  const events = [
    ...user(asked, '跑一遍测试'),
    event({ type: 'message.delivery', messageId: asked, status: 'received' }),
    event({ type: 'run.status', status: 'running', connectionId }),
    event({
      type: 'tool.requested',
      toolId: 't1',
      name: 'Bash',
      input: JSON.stringify({ command: 'npm test' }),
      target: 'Linux',
    }),
    ...user(kept, '顺便看看日志里的警告'),
    ...user(withdrawn, '测完直接提交'),
  ];
  const commands: Record<string, unknown>[] = [];
  let send: (value: unknown) => void = () => {};
  await page.routeWebSocket('ws://127.0.0.1:18947/ws', (route) => {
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
  await page.getByLabel('服务地址', { exact: true }).fill('ws://127.0.0.1:18947/ws');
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
    kept,
    withdrawn,
    commands,
    push: (payload: unknown) => send({ type: 'session.event', event: event(payload) }),
  };
}

test('a message sent while a command runs waits by the message box until Claude takes it, and can be taken back until then', async ({
  page,
}) => {
  const { kept, withdrawn, commands, push } = await opened(page);
  const waiting = page.locator('.queue-joining li');
  await expect(page.locator('.message.user')).toHaveCount(1);
  await expect(waiting).toHaveCount(2);
  await expect(waiting.first()).toContainText('顺便看看日志里的警告');
  await expect(waiting.first().locator('.queue-grip')).toHaveAttribute(
    'title',
    'Claude 下一步会看到',
  );
  await expect(
    page.locator('.queue-panel, .message.user').getByText(/原生|已提交|等待/),
  ).toHaveCount(0);
  await page.screenshot({ path: resolve('.local/screenshots/mid-turn-waiting.png') });

  // Taken back to be changed: into the message box, and out of the turn once the service says so.
  await waiting.nth(1).getByRole('button', { name: '撤回修改', exact: true }).click();
  await expect
    .poll(() => commands.find((command) => command.type === 'message.withdraw'))
    .toMatchObject({ type: 'message.withdraw', messageId: withdrawn });
  await expect(page.getByRole('textbox', { name: '消息' })).toHaveValue('测完直接提交');
  push({ type: 'message.delivery', messageId: withdrawn, status: 'withdrawn' });
  await expect(waiting).toHaveCount(1);

  // The command ends and Claude's next request takes the other one: it comes in there, with nothing said of it.
  push({ type: 'tool.result', toolId: 't1', status: 'completed', output: 'ok', exitCode: 0 });
  push({ type: 'message.delivery', messageId: kept, status: 'received' });
  push({ type: 'text.delta', messageId: randomUUID(), text: '测试通过，日志里有两条警告。' });
  await expect(page.locator('.queue-joining')).toHaveCount(0);
  const questions = page.locator('.message.user');
  await expect(questions).toHaveCount(2);
  await expect(questions.nth(1)).toHaveClass(/joined/);
  await expect(questions.nth(1)).toContainText('顺便看看日志里的警告');
  await expect(page.locator('.message-delivery')).toHaveCount(0);
  // Taken back, it is in the message box alone.
  await expect(page.locator('.message').filter({ hasText: '测完直接提交' })).toHaveCount(0);
  await page.screenshot({ path: resolve('.local/screenshots/mid-turn-taken.png') });
});
