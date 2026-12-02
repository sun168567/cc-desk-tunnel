import { test, expect, devices } from '@playwright/test';
import type { Page } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { PROTOCOL_VERSION } from '@cc-desk-tunnel/protocol';
import type { Session } from '@cc-desk-tunnel/protocol';

const { defaultBrowserType: _unusedBrowserType, ...iPhone13 } = devices['iPhone 13'];

async function open(
  page: Page,
  {
    viewMode = 'standard',
    turns = 8,
    running = false,
  }: { viewMode?: 'standard' | 'expanded'; turns?: number; running?: boolean } = {},
) {
  await page.addInitScript(
    (mode) => localStorage.setItem('proxy-prefs', JSON.stringify({ view: { mode } })),
    viewMode,
  );
  const now = new Date().toISOString();
  const connectionId = randomUUID();
  const session: Session = {
    id: randomUUID(),
    title: '手机展开测试',
    autoTitle: false,
    projectPath: 'D:\\工作\\手机展开',
    permissionMode: 'auto',
    model: null,
    effort: null,
    createdAt: now,
    updatedAt: now,
    activeRun: null,
  };
  let sequence = 0;
  const start = Date.now() - 1_800_000;
  const events: unknown[] = [];
  const push = (runId: string, payload: unknown) => {
    events.push({
      sessionId: session.id,
      runId,
      sequence: ++sequence,
      createdAt: new Date(start + sequence * 1000).toISOString(),
      payload,
    });
  };
  for (let n = 0; n < turns; n++) {
    const runId = randomUUID();
    const isLast = n === turns - 1;
    push(runId, {
      type: 'message.user',
      messageId: randomUUID(),
      text: isLast ? '检查当前分支状态、测试结果和构建产物' : `第 ${n + 1} 轮检查`,
      scenario: 'chat',
    });
    if (isLast && viewMode === 'standard') {
      const calls = [
        {
          name: 'Bash',
          input: { command: 'git status --short', description: '查看工作区变更' },
          output: 'M apps/desktop/src/Conversation.tsx',
        },
        {
          name: 'Bash',
          input: { command: 'npm run typecheck', description: '运行类型检查' },
          output: '0 errors',
        },
        {
          name: 'Bash',
          input: { command: 'npm test', description: '运行单元测试' },
          output: 'all tests passed',
        },
        {
          name: 'Read',
          input: { file_path: 'apps/desktop/src/Conversation.tsx' },
          output: '1535 lines',
        },
        {
          name: 'Edit',
          input: {
            file_path: 'apps/desktop/src/Conversation.tsx',
            old_string: 'a',
            new_string: 'b',
          },
          output: 'updated',
        },
      ];
      for (let i = 0; i < calls.length; i++) {
        const toolId = `work-${i}`;
        push(runId, {
          type: 'tool.requested',
          toolId,
          name: calls[i].name,
          input: JSON.stringify(calls[i].input),
          target: 'Windows',
        });
        push(runId, {
          type: 'tool.result',
          toolId,
          status: 'completed',
          output: calls[i].output,
          exitCode: 0,
        });
      }
      if (running) session.activeRun = { id: runId, status: 'running', connectionId };
      else push(runId, { type: 'run.status', status: 'completed', connectionId });
    } else if (isLast && viewMode === 'expanded') {
      const calls = [
        {
          command: 'git status --short',
          description: '查看当前工作区与分支改动状态',
          output: 'M apps/desktop/src/Conversation.tsx',
        },
        {
          command: 'npm run typecheck',
          description: '执行全仓库 TypeScript 类型检查并核对结果',
          output: 'Typecheck passed (0 errors)',
        },
        {
          command: 'npm test',
          description: '运行服务端与客户端基础单元测试并汇总输出',
          output: 'ok 42 tests passed in 1.8s',
        },
      ];
      for (let i = 0; i < calls.length; i++) {
        const toolId = `exp-${i}`;
        push(runId, {
          type: 'tool.requested',
          toolId,
          name: 'Bash',
          input: JSON.stringify({ command: calls[i].command, description: calls[i].description }),
          target: 'Windows',
        });
        push(runId, {
          type: 'tool.result',
          toolId,
          status: 'completed',
          output: calls[i].output,
          exitCode: 0,
        });
      }
      if (running) session.activeRun = { id: runId, status: 'running', connectionId };
      else push(runId, { type: 'run.status', status: 'completed', connectionId });
    } else {
      push(runId, {
        type: 'text.delta',
        messageId: randomUUID(),
        text: `第 ${n + 1} 轮检查已完成。\n\n- 状态正常\n- 日志无异常\n- 依赖一致`,
      });
      push(runId, { type: 'run.status', status: 'completed', connectionId });
    }
  }
  await page.routeWebSocket('ws://127.0.0.1:18894/ws', (route) => {
    const send = (value: unknown) => route.send(JSON.stringify(value));
    route.onMessage((raw) => {
      const message = JSON.parse(String(raw));
      if (message.type === 'device') return;
      if (message.type === 'auth') {
        send({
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
        send({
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
      send({ type: 'response', requestId: message.requestId, ok: true });
    });
  });
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  await page.getByLabel('服务地址', { exact: true }).fill('ws://127.0.0.1:18894/ws');
  await page
    .getByLabel('服务凭据', { exact: true })
    .fill('test-only-view-token-with-enough-length');
  const connect = page.getByRole('button', { name: '连接', exact: true });
  await connect.click();
  await expect(page.locator('.shell')).toBeVisible();
  const expand = page.getByRole('button', { name: '展开会话列表', exact: true });
  if (await expand.isVisible()) {
    await expand.click();
    await expect(page.locator('.shell')).not.toHaveClass(/side-closed/);
  }
  await page
    .locator('.session-row')
    .filter({ hasText: session.title })
    .locator('.session-select')
    .click();
  await expect(page.locator('.conversation .transcript')).toBeVisible();
  if (turns > 1) await expect(page.locator('.message-content ul').last()).toBeVisible();
  await expect
    .poll(() =>
      page
        .locator('.conversation')
        .evaluate((box) => box.scrollHeight - box.scrollTop - box.clientHeight),
    )
    .toBeLessThan(2);
}

test.describe('mobile touch summary expand', () => {
  test.use(iPhone13);

  test('tapping a work summary near the bottom expands on the first tap without being eaten by to-end', async ({
    page,
  }) => {
    await open(page, { viewMode: 'standard', turns: 8, running: true });
    const work = page.locator('.work').last();
    const summary = work.locator('> summary');
    await expect(summary).toContainText('运行了 3 条命令');
    const box = (await summary.boundingBox())!;
    const conversation = (await page.locator('.conversation').boundingBox())!;
    // Tap in the horizontal center band of the conversation where the floating "to-end" button sits.
    const x = Math.min(box.width - 4, Math.max(4, conversation.x + conversation.width / 2 - box.x));
    await summary.tap({ position: { x, y: box.height - 3 } });
    await expect(work).toHaveAttribute('open', '');
    await expect(summary).toBeInViewport();
    const firstTool = work.locator('.tool').first();
    await firstTool.locator('> summary').tap();
    await expect(firstTool).toHaveAttribute('open', '');
    await expect(firstTool.locator('.tool-detail')).toBeVisible();
    // Scrolling up after expanding still shows the to-end button, and tapping it returns to the end.
    await page.locator('.conversation').evaluate((el) => {
      el.scrollTop -= 160;
    });
    const back = page.getByRole('button', { name: '回到底部', exact: true });
    await expect(back).toBeVisible();
    await back.tap();
    await expect(back).toHaveCount(0);
  });

  test('tapping a command summary at the bottom in expanded mode opens command details on the first tap', async ({
    page,
  }) => {
    await open(page, { viewMode: 'expanded', turns: 8, running: false });
    const tool = page.locator('.tool').last();
    const summary = tool.locator('> summary');
    await expect(summary).toBeVisible();
    await summary.tap();
    await expect(tool).toHaveAttribute('open', '');
    await expect(tool.locator('.tool-detail')).toBeVisible();
    await expect(tool.locator('.tool-output')).toContainText('ok 42 tests passed');
  });

  test('tapping a summary in a short non-scrollable conversation does not show the to-end button or sticky hover', async ({
    page,
  }) => {
    await open(page, { viewMode: 'standard', turns: 1, running: true });
    const work = page.locator('.work').last();
    const summary = work.locator('> summary');
    const colorBefore = await summary.evaluate((el) => getComputedStyle(el).color);
    await summary.tap();
    await expect(work).toHaveAttribute('open', '');
    await expect(page.getByRole('button', { name: '回到底部', exact: true })).toHaveCount(0);
    const colorAfter = await summary.evaluate((el) => getComputedStyle(el).color);
    expect(colorAfter).toBe(colorBefore);
  });
});

test('desktop hover on a step summary still highlights it', async ({ page }) => {
  await open(page, { viewMode: 'standard', turns: 2, running: true });
  const summary = page.locator('.work > summary').last();
  const before = await summary.evaluate((el) => getComputedStyle(el).color);
  await summary.hover();
  const after = await summary.evaluate((el) => getComputedStyle(el).color);
  expect(after).not.toBe(before);
});
