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
  tool = { name: 'Bash', input: JSON.stringify({ command }, null, 2) },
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
      ...tool,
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
  // The group's heading says what is waited for; the call's own line and the end of the conversation do not repeat it.
  await expect(page.locator('.transcript').getByText('等待审批')).toHaveCount(1);
  await expect(page.locator('.tool-heading')).toContainText('mkdir -p /tmp/pcx/sa');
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

test('a removal denied because nobody answered in time is named so on its line', async ({
  page,
}) => {
  const deadline = new Date(Date.now() + 100_000).toISOString();
  const { approvalId, push } = await opened(
    page,
    'bypassPermissions',
    { reason: 'Dangerous rm operation on critical path: /data/home', safetyCheck: true, deadline },
    'rm -rf ~',
  );
  await expect(page.getByRole('timer')).toBeVisible();
  push({ type: 'approval.resolved', approvalId, allowed: false, expired: true });
  push({
    type: 'tool.result',
    toolId: 't1',
    status: 'denied',
    output: 'Permission denied',
    exitCode: null,
  });
  // Done, the call folds into the run's line; opened, it says why it was not run.
  await expect(page.locator('.work > summary')).toContainText('1 项未成功');
  await page.locator('.work > summary').click();
  await expect(page.locator('.tool-verb')).toHaveText('超时已拒绝');
  // The turn over, its steps fold once; a group of one is that one, with no line of its own around it.
  push({ type: 'run.status', status: 'completed', connectionId: randomUUID() });
  await expect(page.locator('.tool-verb')).toHaveCount(0);
  await page.locator('.turn-process > summary').click();
  await expect(page.locator('.tool-verb')).toHaveText('超时已拒绝');
  await expect(page.locator('.work')).toHaveCount(0);
  await expect(page.locator('.work')).toHaveCount(0);
});

test('an edit is in view before it is compared, and when the comparison cannot be loaded', async ({
  page,
}) => {
  let wait = () => {};
  const asked = new Promise<void>((done) => (wait = done));
  await page.route(/\/lineDiff\b/, async (route) => {
    wait();
    await route.abort();
  });
  await opened(page, 'default', {}, '', {
    name: 'MultiEdit',
    input: JSON.stringify({
      file_path: 'D:\\工作\\安全检查\\a.ts',
      edits: [
        { old_string: 'same\nold\n', new_string: 'same\nnew\u202E\n' },
        { old_string: 'x', new_string: 'y', replace_all: true },
      ],
    }),
  });
  await asked;
  await expect(page.getByRole('button', { name: '允许', exact: true })).toBeVisible();
  const lines = (kind: string) => page.locator(`.diff-line.${kind}`);
  await expect(lines('removed')).toHaveText(['same', 'old', 'x']);
  await expect(lines('added')).toHaveText(['same', 'new\u202E', 'y']);
  await expect(page.locator('.hidden-sign')).toHaveAttribute('data-sign', '\\u{202E}');
  await expect(page.locator('.tool-edit').nth(0)).not.toContainText('全部替换');
  await expect(page.locator('.tool-edit').nth(1)).toContainText('全部替换');
});

test('a long command shows its beginning with the answer in view, and how much is left', async ({
  page,
}) => {
  const command = Array.from({ length: 80 }, (_, index) => `echo step-${index}`).join('\n');
  await opened(page, 'default', { reason: '命令会联网' }, command);
  const allow = page.getByRole('button', { name: '允许', exact: true });
  const more = page.getByRole('button', { name: /^展开其余 \d+ 行$/ });
  const text = page.locator('.tool-input .clipped-text');
  const row = page.locator('.tool > summary');
  for (const [width, height] of [
    [1280, 800],
    [1000, 700],
  ]) {
    await page.setViewportSize({ width, height });
    await expect(row).toBeInViewport({ ratio: 1 });
    await expect(allow).toBeInViewport({ ratio: 1 });
  }
  const left = Number(/\d+/.exec((await more.textContent())!)![0]);
  const line = 11.5 * 1.5;
  const shown = await text.evaluate((element) => element.clientHeight);
  expect(Math.abs(80 - left - Math.floor((shown - 8) / line))).toBeLessThanOrEqual(1);
  await more.click();
  await expect(text).toContainText('step-79');
  expect(await text.evaluate((element) => element.scrollHeight - element.clientHeight)).toBe(0);
  await page.getByRole('button', { name: '收起', exact: true }).click();
  await expect(more).toBeInViewport();
  // A find shows what is cut off.
  await page.keyboard.press('Control+f');
  await page.getByRole('button', { name: '搜索范围', exact: true }).click();
  await page.getByRole('menuitemcheckbox', { name: '工具输入', exact: true }).click();
  await page.keyboard.press('Escape');
  await page.getByLabel('查找对话内容', { exact: true }).fill('step-79');
  await expect(page.locator('.find-count')).toHaveText('1 / 1');
  await expect(more).toHaveCount(0);
  await expect
    .poll(() =>
      page.evaluate(() => {
        const [range] = CSS.highlights.get('conversation-current') as unknown as Set<Range>;
        const view = document.querySelector('.conversation')!.getBoundingClientRect();
        const box = range.getBoundingClientRect();
        return box.top >= view.top && box.bottom <= view.bottom;
      }),
    )
    .toBe(true);
});

test('on a phone the countdown and the buttons keep their words on one line', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const deadline = new Date(Date.now() + 100_000).toISOString();
  await opened(
    page,
    'auto',
    {
      reason: 'Dangerous rm operation on critical path: ~ (on device-bash)',
      safetyCheck: true,
      deadline,
    },
    "ssh device-bash <<'SH'\nrm -rf ~\nSH",
  );
  const timer = page.getByRole('timer');
  await expect(timer).toBeVisible();
  const box = async (name: string) =>
    (await page.getByRole('button', { name, exact: true }).boundingBox())!;
  // Each in one line: 12px text, well under two lines high; the countdown above the buttons, side by side.
  expect((await box('继续等')).height).toBeLessThan(28);
  const [deny, allow] = [await box('拒绝'), await box('允许')];
  expect(deny.height).toBeLessThan(40);
  expect(allow.y).toBe(deny.y);
  expect(deny.y).toBeGreaterThan((await timer.boundingBox())!.y + 10);
  if (process.env.APPROVAL_SHOTS)
    await page.screenshot({ path: resolve(process.env.APPROVAL_SHOTS, '安全检查倒计时-手机.png') });
});

test('what is copied from a call is its text, not the signs drawn for what cannot be seen', async ({
  page,
}) => {
  const command = `git status${' '.repeat(60)}; echo "ok\u200b" # \u202etxt\n\n\n\n\n\n\nrm -rf build`;
  await opened(page, 'default', {}, command);
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  // Windows ends the lines of its clipboard its own way.
  const copied = async () =>
    (await page.evaluate(() => navigator.clipboard.readText())).replaceAll('\r\n', '\n');
  const text = page.locator('.tool-input pre').first();
  await expect(text.locator('.hidden-sign')).toHaveCount(4);
  const box = (await text.boundingBox())!;
  await page.mouse.move(box.x + 10, box.y + 12);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width - 4, box.y + box.height - 12, { steps: 4 });
  await page.mouse.up();
  await page.keyboard.press('Control+C');
  await expect.poll(copied).toBe(command);
  await page.evaluate(() => navigator.clipboard.writeText(''));
  await page.locator('.tool-input').getByRole('button', { name: /^复制/ }).first().click();
  await expect.poll(copied).toBe(command);
});
