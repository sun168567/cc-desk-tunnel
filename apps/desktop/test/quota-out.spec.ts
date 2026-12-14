import { test, expect } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { PROTOCOL_VERSION } from '@cc-desk-tunnel/protocol';
import type { Session } from '@cc-desk-tunnel/protocol';

test('with the quota used up, sending and going on fill in a task for when it is back', async ({
  page,
}) => {
  const now = new Date().toISOString();
  const connectionId = randomUUID();
  const runId = randomUUID();
  const make = (title: string): Session => ({
    id: randomUUID(),
    title,
    autoTitle: false,
    projectPath: 'D:\\工作\\额度',
    permissionMode: 'auto',
    model: 'opus',
    effort: 'high',
    createdAt: now,
    updatedAt: now,
    activeRun: null,
  });
  const refused = make('中断的会话');
  const quiet = make('空闲的会话');
  const histories = new Map([
    [
      refused.id,
      [
        { type: 'run.error', code: 'rate_limit', message: "You've hit your 5-hour limit" },
        { type: 'run.status', status: 'failed', connectionId },
      ].map((payload, index) => ({
        sessionId: refused.id,
        runId,
        sequence: index + 1,
        createdAt: now,
        payload,
      })),
    ],
    [quiet.id, []],
  ]);
  const hour = 3_600_000;
  const back = Math.ceil(Date.now() / hour) * hour + 2 * hour;
  await page.routeWebSocket('ws://127.0.0.1:18891/ws', (route) => {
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
          connectionId,
          adapter: 'claude-code',
          projects: [],
          sessions: [refused, quiet],
          quota: {
            rateLimits: {
              available: true,
              measuredAt: now,
              windows: [
                { name: 'five_hour', utilization: 100, resetsAt: new Date(back).toISOString() },
                {
                  name: 'seven_day',
                  utilization: 57,
                  resetsAt: new Date(back + 72 * hour).toISOString(),
                },
              ],
            },
          },
        });
      if (message.type === 'session.subscribe') {
        const events = histories.get(message.sessionId)!;
        send({
          type: 'session.snapshot',
          requestId: message.requestId,
          session: [refused, quiet].find((item) => item.id === message.sessionId),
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
  await page.getByLabel('服务地址', { exact: true }).fill('ws://127.0.0.1:18891/ws');
  await page
    .getByLabel('服务凭据', { exact: true })
    .fill('test-only-quota-token-with-enough-length');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  const open = async (session: Session) => {
    await page.getByRole('button', { name: '会话', exact: true }).click();
    await page
      .locator('.session-row')
      .filter({ hasText: session.title })
      .locator('.session-select')
      .click();
  };
  const pad = (value: number) => String(value).padStart(2, '0');
  const at = new Date(back + 2 * 60_000);
  const when = `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}T${pad(at.getHours())}:${pad(at.getMinutes())}`;

  await open(refused);
  await page
    .getByRole('button', { name: /^5 小时额度已用完，.+ 恢复。点击安排恢复后继续$/ })
    .click();
  await expect(page.getByRole('heading', { name: '新建任务' })).toBeVisible();
  await expect(page.getByLabel('任务名称')).toHaveValue('额度恢复后继续');
  await expect(page.getByLabel('提示词')).toHaveValue('继续');
  await expect(page.getByLabel('运行时间')).toHaveValue(when);
  await expect(page.getByLabel('目标会话')).toHaveValue(refused.id);

  // What is typed is what the task sends, and it leaves the message box once the task is saved.
  await open(quiet);
  await page.getByRole('textbox', { name: '消息' }).fill('先跑一遍测试');
  await page.getByRole('textbox', { name: '消息' }).press('Enter');
  await expect(page.getByLabel('任务名称')).toHaveValue('额度恢复后发送');
  await expect(page.getByLabel('提示词')).toHaveValue('先跑一遍测试');
  await page.getByRole('button', { name: '保存任务', exact: true }).click();
  await open(quiet);
  await expect(page.getByRole('textbox', { name: '消息' })).toHaveValue('');
});
