import { test, expect, type Page } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  PROTOCOL_VERSION,
  type Session,
  type EventPayload,
  type SessionEvent,
  type SubagentSummary,
} from '@cc-desk-tunnel/protocol';
import { screenshots } from './helpers.ts';

const folder = resolve(screenshots, 'subagents');
mkdirSync(folder, { recursive: true });
const capture = async (page: Page, name: string) => {
  await page.mouse.move(8, 8);
  await page.screenshot({ path: resolve(folder, name + '.png'), animations: 'disabled' });
};

const user = (text: string): EventPayload => ({
  type: 'message.user',
  scenario: 'chat',
  messageId: randomUUID(),
  text,
});
const reply = (text: string): EventPayload => ({
  type: 'text.delta',
  messageId: randomUUID(),
  text,
});
const tool = (toolId: string, name: string, input: object): EventPayload => ({
  type: 'tool.requested',
  toolId,
  name,
  input: JSON.stringify(input),
  target: 'Linux',
});
const result = (toolId: string, output: string): EventPayload => ({
  type: 'tool.result',
  toolId,
  status: 'completed',
  exitCode: 0,
  output,
});
const stamp = (seconds: number) => new Date(Date.now() - seconds * 1000).toISOString();
function history(sessionId: string, runId: string, payloads: EventPayload[]) {
  return payloads.map((payload, i): SessionEvent => ({
    sessionId,
    runId,
    sequence: i + 1,
    createdAt: stamp(90 - i),
    payload,
  }));
}

// Model a parent with two agent calls. The second call has returned, but its background work is still running.
async function setup(page: Page, long = false) {
  const connectionId = randomUUID();
  const runId = randomUUID();
  const agents: SubagentSummary[] = [
    {
      agentId: 'alpha',
      toolUseId: 'tu1',
      description: '梳理会话恢复逻辑',
      agentType: 'Explore',
      status: 'completed',
      background: false,
    },
    {
      agentId: 'beta',
      toolUseId: 'tu2',
      description: '验证断线重连与消息去重',
      agentType: 'general-purpose',
      status: 'running',
      background: true,
    },
  ];
  const session: Session = {
    id: randomUUID(),
    title: '排查多端重连后的重复消息',
    autoTitle: false,
    projectPath: 'D:\\工作\\cc-desk-tunnel',
    model: null,
    effort: null,
    createdAt: stamp(700),
    updatedAt: stamp(2),
    permissionMode: 'default',
    subagentCount: agents.length,
    activeRun: { id: runId, status: 'running', connectionId, waiting: 'background' },
  };
  const previous: Session = {
    ...session,
    id: randomUUID(),
    title: '优化历史记录加载速度',
    updatedAt: stamp(5400),
    activeRun: null,
    subagentCount: 1,
  };
  const running: EventPayload = { type: 'run.status', status: 'running', connectionId };
  const complete: EventPayload = { type: 'run.status', status: 'completed', connectionId };
  const metadata: SubagentSummary = {
    agentId: 'third',
    toolUseId: 'tu3',
    description: '检查历史记录分页边界',
    status: 'stopped',
  };
  const task = '检查断线前后消息的顺序，确认多端重连不会重复显示同一条回复。';
  const main = history(session.id, runId, [
    user('切换网络后，另一台电脑上偶尔会出现两条相同的回复。请排查原因，先不要改代码。'),
    running,
    reply('我会从两个方向排查，先对照会话恢复流程，再用断线重连测试验证。'),
    tool('tu1', 'Agent', {
      description: agents[0]!.description,
      prompt: '梳理服务端与客户端的会话恢复流程。',
      subagent_type: 'Explore',
    }),
    result('tu1', '已核对会话快照和增量事件，找到了需要验证的边界。'),
    tool('tu2', 'Agent', {
      description: agents[1]!.description,
      prompt: task,
      run_in_background: true,
    }),
    result('tu2', '后台任务已启动。'),
    reply(
      '会话恢复时，服务端从客户端记录的最后一个事件序号继续发送。还需要确认断线前最后一条消息的处理时机。',
    ),
    {
      type: 'native.tasks',
      tasks: [{ id: 'beta', kind: 'local_agent', description: agents[1]!.description! }],
    },
    { ...running, waiting: 'background' },
  ]);
  if (long) {
    const earlier = history(session.id, randomUUID(), [
      user('复核之前的记录'),
      running,
      reply(Array.from({ length: 80 }, (_, i) => '历史消息 ' + i).join('\n\n')),
      complete,
    ]);
    for (const e of main) e.sequence += earlier.length;
    main.unshift(...earlier);
  }
  const transcript = history(session.id, randomUUID(), [
    user('梳理服务端与客户端的会话恢复流程。'),
    running,
    tool('r1', 'Read', { file_path: 'apps/desktop/src/client.ts' }),
    result('r1', 'const previous = this.state.history[id];'),
    tool('r2', 'Read', { file_path: 'apps/server/src/server.ts' }),
    result('r2', 'peer.subscriptions.add(command.sessionId);'),
    ...(long ? [reply('核对历史记录。\n\n'.repeat(90))] : []),
    reply(
      '已核对恢复流程。客户端会保留最后收到的事件序号，重连时从该序号之后继续。\n\n需要验证的边界是：最后一条回复已经显示，但尚未写入本地缓存时断开连接。',
    ),
    complete,
  ]);
  const live = history(session.id, randomUUID(), [
    user(task),
    running,
    reply('我会先检查现有测试，再分别模拟消息送达前和送达后断线。'),
    tool('g', 'Grep', { pattern: 'afterSequence', path: 'apps/desktop/src' }),
    result('g', 'client.ts:757: request.command.afterSequence'),
    tool('r', 'Read', { file_path: 'apps/desktop/test-main/client.test.mjs' }),
    result('r', 'test("reconnect", async () => { /* … */ })'),
    reply('现有测试覆盖了首次连接和断线恢复。我正在对照缓存写入与界面更新的先后顺序。'),
    tool('b', 'Bash', {
      command: 'node --test apps/desktop/test-main/client.test.mjs',
      description: '会话重连测试',
    }),
  ]);
  const other = history(previous.id, randomUUID(), [
    user('核对分页边界'),
    running,
    { type: 'run.status', status: 'cancelled', connectionId },
  ]);
  const byId: Record<string, SessionEvent[]> = { alpha: transcript, beta: live, third: other };
  const requests: string[] = [];
  const reads: string[] = [];
  let send: (message: unknown) => void = () => {};
  let delayed: string | undefined;
  let release = () => {};
  let paged = false;
  let transient: 'failure' | 'preparing' | undefined;
  await page.routeWebSocket('ws://127.0.0.1:18896/ws', (route) => {
    send = (message) => route.send(JSON.stringify(message));
    route.onMessage((raw) => {
      const m = JSON.parse(String(raw));
      if (m.type === 'device') return;
      requests.push(m.type);
      if (m.type === 'auth')
        return send({
          type: 'ready',
          protocolVersion: PROTOCOL_VERSION,
          serverDeviceId: randomUUID(),
          version: '0.0.1',
          connectionId,
          adapter: 'claude-code',
          projects: [],
          sessions: [session, previous],
        });
      const ok = () => send({ type: 'response', requestId: m.requestId, ok: true });
      const old = m.sessionId === previous.id;
      if (m.type === 'session.subscribe') {
        const events = old ? other : main;
        send({
          type: 'session.snapshot',
          requestId: m.requestId,
          session: old ? previous : session,
          mode: 'replace',
          firstSequence: 1,
          lastSequence: events.length,
          hasEarlier: false,
          events,
        });
      }
      if (m.type === 'subagent.list')
        send({
          type: m.type,
          sessionId: m.sessionId,
          requestId: m.requestId,
          agents: old ? [metadata] : agents,
        });
      if (m.type === 'subagent.history') {
        reads.push(m.agentId);
        if (transient === 'failure') {
          return send({
            type: 'response',
            requestId: m.requestId,
            ok: false,
            message: 'unavailable',
          });
        }
        const preparing = transient === 'preparing';
        transient = undefined;
        const all = preparing ? [] : byId[m.agentId]!;
        const events =
          paged && m.agentId === 'alpha'
            ? m.beforeSequence
              ? all.slice(0, 4)
              : all.slice(4)
            : all;
        const answer = () => {
          send({
            type: 'subagent.page',
            sessionId: m.sessionId,
            requestId: m.requestId,
            agentId: m.agentId,
            preparing,
            events,
            firstSequence: events[0]?.sequence ?? 0,
            hasEarlier: (events[0]?.sequence ?? 1) > 1,
          });
          ok();
        };
        if (m.agentId === delayed) {
          release = answer;
          delayed = undefined;
          return;
        }
        return answer();
      }
      ok();
    });
  });
  await page.goto('/');
  await page.getByLabel('服务地址', { exact: true }).fill('ws://127.0.0.1:18896/ws');
  await page.getByLabel('服务凭据', { exact: true }).fill('test-only-agents-with-enough-length');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  const parent = page.locator('.session-row').filter({ hasText: session.title });
  await parent.locator('.session-select').click();
  await expect(page.locator('.transcript')).toContainText('会话恢复时');
  await page.mouse.move(8, 8);
  const row = (id: string) => page.locator('.agent-row[data-agent-id="' + id + '"]');
  const view = page.locator('.agent-view');
  const back = page.locator('.agent-back');
  return {
    parent,
    row,
    view,
    back,
    requests,
    reads,
    previous,
    runAgain: () => {
      agents[1]!.status = 'running';
      send({ type: 'subagent.updated', sessionId: session.id, agent: agents[1] });
    },
    delay: (id: string) => {
      delayed = id;
    },
    release: () => release(),
    // The session is one of another computer, which is online or not.
    elsewhere: (ready: boolean) => {
      session.device = { id: '00000000-0000-4000-8000-0000000000aa', name: '另一台电脑' };
      send({ type: 'session.updated', session });
      send({ type: 'devices', devices: [{ ...session.device, ready }] });
    },
    readState: (state: typeof transient) => {
      transient = state;
    },
    pageHistory: () => {
      paged = true;
    },
    finish: () => {
      live.push(
        ...[result('b', '12 tests passed'), reply('断线重连测试全部通过。'), complete].map(
          (payload, i) => ({ ...live[0]!, sequence: live.length + i + 1, payload }),
        ),
      );
      agents[1]!.status = 'completed';
      send({ type: 'subagent.updated', sessionId: session.id, agent: agents[1] });
    },
    approval: (longReply = false) => {
      session.activeRun = {
        id: runId,
        connectionId,
        status: 'awaiting_approval',
        waiting: 'approval',
      };
      send({ type: 'session.updated', session });
      const events: EventPayload[] = [
        { type: 'native.tasks', tasks: [] },
        running,
        ...(longReply ? [reply('等待确认。\n\n'.repeat(120))] : []),
        tool('ask', 'Bash', { command: 'npm test' }),
        { type: 'approval.requested', approvalId: randomUUID(), toolId: 'ask' },
        { type: 'run.status', connectionId, status: 'awaiting_approval', waiting: 'approval' },
      ];
      for (const payload of events) {
        const event = { ...main[0]!, sequence: main.length + 1, payload };
        main.push(event);
        send({ type: 'session.event', event });
      }
    },
  };
}

test('agent activity, live details and approval keep the parent subscribed and its draft intact', async ({
  page,
}) => {
  const { parent, row, view, requests, finish, approval } = await setup(page);
  const draft = page.getByLabel('消息', { exact: true });
  await draft.fill('保留现场，先不要提交。');
  await expect(row('beta')).toBeVisible();
  expect(requests).not.toContain('subagent.history');
  await capture(page, '01-parent');
  const count = requests.filter((m) => m === 'session.subscribe').length;
  await parent.locator('.agent-toggle').click();
  await expect(row('beta')).not.toBeVisible();
  await parent.locator('.agent-toggle').click();
  await row('beta').click();
  await expect(view).toContainText('现有测试覆盖了首次连接');
  await expect(draft).not.toBeVisible();
  await expect(row('beta')).toHaveClass(/active/);
  await expect(
    view.locator('textarea,[contenteditable=true],.tool-task-actions,.message-action'),
  ).toHaveCount(0);
  await capture(page, '02-running');
  finish();
  await expect(row('beta')).toHaveAttribute('data-status', 'completed');
  await expect(view).toContainText('断线重连测试全部通过。');
  await row('alpha').click();
  await expect(view).toContainText('已核对恢复流程');
  await expect(view).not.toContainText('断线重连测试全部通过。');
  await capture(page, '03-completed');
  approval();
  await expect(view).toContainText(/审批|确认|批准/);
  await capture(page, '04-approval');
  await view.locator('.agent-approval').click();
  await expect(view).not.toBeVisible();
  await expect(draft).toHaveValue('保留现场，先不要提交。');
  await expect(page.locator('.transcript')).toContainText('npm test');
  await expect(page.getByRole('button', { name: '允许', exact: true })).toBeVisible();
  await capture(page, '04b-return');
  expect(requests.filter((m) => m === 'session.subscribe')).toHaveLength(count);
  expect(requests.some((m) => /^(approval\.|message\.send|run\.cancel)/.test(m))).toBe(false);
});

test('the message box that comes back while an agent’s page is open has its half of the window', async ({
  page,
}) => {
  const { row, view, back, elsewhere } = await setup(page);
  const box = page.getByLabel('消息', { exact: true });
  elsewhere(false);
  await expect(box).toHaveCount(0);
  const others = page.getByRole('button', { name: '展开其他设备的会话', exact: true });
  if (await others.isVisible()) await others.click();
  await row('beta').click();
  await expect(view).toContainText('现有测试覆盖了首次连接');
  elsewhere(true);
  await expect(box).toHaveCount(1);
  await back.click();
  await box.fill('行\n'.repeat(60));
  await page.setViewportSize({ width: 1000, height: 600 });
  const heights = () =>
    page.evaluate(() =>
      ['.message-input', '.conversation'].map(
        (one) => document.querySelector<HTMLElement>(one)!.offsetHeight,
      ),
    );
  // More than the two lines of an empty box, and no more than the conversation has.
  await expect.poll(async () => (await heights())[0]).toBeGreaterThan(100);
  await expect.poll(async () => (await heights())[1]! >= (await heights())[0]!).toBe(true);
});

test('switch agents before an answer comes back, page earlier messages and return on a narrow screen', async ({
  page,
}) => {
  const { row, view, back, delay, release, pageHistory, requests } = await setup(page);
  delay('beta');
  await row('beta').click();
  await expect
    .poll(() => requests.filter((m) => m === 'subagent.history').length)
    .toBeGreaterThan(0);
  pageHistory();
  await page.locator('.agent-history').click();
  await row('alpha').click();
  await expect(view).toContainText('已核对恢复流程');
  release();
  await view.locator('.agent-earlier').click();
  await expect(view).toContainText('梳理服务端与客户端的会话恢复流程');
  await expect(view).not.toContainText('现有测试覆盖了首次连接');
  await expect(row('alpha')).toHaveClass(/active/);
  await back.click();
  await page.setViewportSize({ width: 390, height: 844 });
  const link = page.locator('.agent-link[data-agent-id="beta"]:visible').first();
  await expect(link).toBeInViewport();
  await capture(page, '05-narrow-parent');
  await link.click();
  await expect(view).toContainText('现有测试覆盖了首次连接');
  await expect(back).toBeInViewport();
  await expect
    .poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
    .toBe(true);
  await capture(page, '06-narrow');
  await back.click();
  await expect(page.getByLabel('消息', { exact: true })).toBeVisible();
});

test('jump from a collapsed Agent call and from a different parent without crossing histories', async ({
  page,
}) => {
  const { row, view, back, previous } = await setup(page);
  const link = page.locator('.transcript .agent-link[data-agent-id="alpha"]:visible').first();
  await expect(link).toBeVisible();
  await link.click();
  await expect(view).toContainText('已核对恢复流程');
  await expect(row('alpha')).toHaveClass(/active/);
  await page.keyboard.press('Escape');
  await expect(view).not.toBeVisible();
  const old = page.locator('.session-row').filter({ hasText: previous.title });
  await old.locator('.agent-toggle').click();
  await expect(row('third')).toHaveAttribute('data-status', 'stopped');
  await row('third').click();
  await expect(view).toContainText('核对分页边界');
  await expect(view).not.toContainText('已核对恢复流程');
  await expect(row('third')).toHaveClass(/active/);
  await back.click();
  await expect(old).toHaveClass(/selected/);
});

test('search and scroll stay local to the visible transcript', async ({ page }) => {
  const { row, view, back } = await setup(page, true);
  const parent = page.locator('.workspace > .conversation-frame > .conversation');
  await expect
    .poll(() => parent.evaluate((e) => e.scrollHeight - e.clientHeight))
    .toBeGreaterThan(700);
  await parent.evaluate((e) => {
    e.scrollTop = 460;
  });
  await expect.poll(() => parent.evaluate((e) => Math.round(e.scrollTop))).toBe(460);
  await page.locator('.agent-history').click();
  await row('alpha').click();
  await expect(view).toContainText('已核对恢复流程');
  await page.keyboard.press('Control+f');
  const find = view.getByLabel('查找对话内容', { exact: true });
  await expect(find).toBeFocused();
  await find.fill('断开连接');
  await expect(view.locator('.find-count')).toHaveText(/1 *\/ *1/);
  await find.press('Escape');
  await expect(view).toBeVisible();
  await back.click();
  await expect(page.getByLabel('查找对话内容', { exact: true })).not.toBeVisible();
  await expect.poll(() => parent.evaluate((e) => Math.round(e.scrollTop))).toBe(460);
});

test('open a tool row, retry an unavailable record and follow new parent output on return', async ({
  page,
}) => {
  const { view, readState, approval } = await setup(page);
  const parent = page.locator('.workspace > .conversation-frame > .conversation');
  // The turn stays open while its background work goes on.
  await parent.locator('details.work > summary').click();
  await expect(parent.locator('.tool-heading').filter({ hasText: '验证断线重连' })).toContainText(
    '已派发子任务',
  );
  readState('failure');
  await parent.locator('.tool-heading .agent-link[data-agent-id="beta"]').click();
  await expect(view.getByRole('alert')).toContainText('读取子代理记录失败');
  readState('preparing');
  await view.locator('.agent-retry').click();
  await expect(view).toContainText('正在等待 Claude Code');
  await expect(view).toContainText('现有测试覆盖了首次连接');
  approval(true);
  await expect
    .poll(() => parent.evaluate((e) => e.scrollHeight - e.clientHeight))
    .toBeGreaterThan(1000);
  await view.locator('.agent-approval').click();
  await expect(page.getByRole('button', { name: '允许', exact: true })).toBeInViewport();
});

test('only live agents auto-expand, leaving clears history expansion and manual collapse wins', async ({
  page,
}) => {
  const { parent, row, finish, runAgain, previous, view } = await setup(page);
  const toggle = parent.locator('.agent-toggle');
  const history = page.locator('.agent-history');
  await expect(row('beta')).toBeVisible();
  await expect(row('alpha')).not.toBeVisible();
  await expect(history).toContainText('查看历史子代理（1）');
  await history.click();
  await expect(row('alpha')).toBeVisible();
  await history.click();
  finish();
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  runAgain();
  await expect(row('beta')).toBeVisible();
  await toggle.click();
  finish();
  runAgain();
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await toggle.click();
  await row('beta').click();
  finish();
  await expect(view).toContainText('断线重连测试全部通过');
  await expect(row('beta')).toHaveClass(/active/);
  await page.locator('.session-select').filter({ hasText: previous.title }).click();
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await parent.locator('.session-select').click();
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await toggle.click();
  await expect(row('alpha')).toBeVisible();
});

test('a recent completed agent restores earlier pages and scroll, never across parents', async ({
  page,
}) => {
  const { row, view, parent, previous, reads, pageHistory } = await setup(page, true);
  pageHistory();
  await page.locator('.agent-history').click();
  await row('alpha').click();
  await view.locator('.agent-earlier').click();
  await expect(view).toContainText('梳理服务端与客户端的会话恢复流程');
  const pane = view.locator('.conversation');
  await expect
    .poll(() => pane.evaluate((e) => e.scrollHeight - e.clientHeight))
    .toBeGreaterThan(800);
  await pane.evaluate((e) => {
    e.scrollTop = 540;
  });
  await expect.poll(() => pane.evaluate((e) => Math.round(e.scrollTop))).toBe(540);
  const count = () => reads.filter((id) => id === 'alpha').length;
  const before = count();
  await row('beta').click();
  await expect(view).toContainText('现有测试覆盖了首次连接');
  await row('alpha').click();
  await expect(view).toContainText('梳理服务端与客户端的会话恢复流程');
  await expect.poll(() => pane.evaluate((e) => Math.round(e.scrollTop))).toBe(540);
  expect(count()).toBe(before);
  await page.locator('.session-select').filter({ hasText: previous.title }).click();
  await expect(view).not.toBeVisible();
  await parent.locator('.session-select').click();
  await page.locator('.agent-history').click();
  await row('alpha').click();
  await expect(view.locator('.agent-earlier')).toBeVisible();
  expect(count()).toBeGreaterThan(before);
});
