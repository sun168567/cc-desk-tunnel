import { test, expect, _electron } from '@playwright/test';
import { X509Certificate, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:https';
import type { AddressInfo } from 'node:net';
import { resolve } from 'node:path';
import { WebSocketServer } from 'ws';
import type WebSocket from 'ws';
import { PROTOCOL_VERSION } from '@cc-desk-tunnel/protocol';
import { defaultCertificate } from '../../server/test/fixtures/web-certificates.ts';
import { connectionArgs, connectionWindow, endStrays } from './helpers.ts';

function isPidAlive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test('background services UI: settings toggle, help article, client list/log/stop, and unexpected exit notification', async ({
  page,
}) => {
  const wsUrl = 'ws://127.0.0.1:18898/ws';
  const token = 'test-only-bg-ui-token-with-enough-len';
  const deviceId = '11111111-1111-4111-8111-111111111111';
  const sessionAId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const sessionBId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const now = new Date().toISOString();
  const device = { id: deviceId, name: 'DESKTOP-BG' };
  const sessions = [
    {
      id: sessionAId,
      title: '前端开发会话',
      projectPath: 'D:\\work\\app',
      device,
      createdAt: now,
      updatedAt: now,
      permissionMode: 'auto' as const,
      model: null,
      effort: null,
      activeRun: null,
    },
    {
      id: sessionBId,
      title: '另一个会话',
      projectPath: 'D:\\work\\app',
      device,
      createdAt: now,
      updatedAt: now,
      permissionMode: 'auto' as const,
      model: null,
      effort: null,
      activeRun: null,
    },
  ];

  await page.routeWebSocket(wsUrl, (route) => {
    const send = (value: unknown) => route.send(JSON.stringify(value));
    route.onMessage((raw) => {
      const message = JSON.parse(String(raw));
      if (message.type === 'device') return;
      if (message.type === 'auth') {
        send({
          type: 'ready',
          protocolVersion: PROTOCOL_VERSION,
          serverDeviceId: '00000000-0000-4000-8000-000000000001',
          version: '0.3.25',
          connectionId: randomUUID(),
          adapter: 'claude-code',
          projects: [],
          sessions,
        });
        send({
          type: 'devices',
          devices: [
            {
              id: deviceId,
              name: 'DESKTOP-BG',
              platform: 'win32',
              ready: true,
              bg: [
                {
                  name: 'dev-web',
                  command: 'npm run dev',
                  shell: 'pwsh',
                  cwd: 'D:\\work\\app',
                  session: { id: sessionAId, title: '前端开发会话' },
                  state: 'running',
                  pid: 4242,
                  startedAt: now,
                  endedAt: null,
                  exitCode: null,
                },
              ],
            },
          ],
        });
        return;
      }
      if (message.type === 'session.subscribe') {
        const session = sessions.find((entry) => entry.id === message.sessionId) ?? sessions[0];
        send({
          type: 'session.snapshot',
          requestId: message.requestId,
          session,
          mode: 'replace',
          events: [],
          firstSequence: 0,
          lastSequence: 0,
          hasEarlier: false,
        });
        send({ type: 'response', requestId: message.requestId, ok: true });
        return;
      }
      if (message.requestId) send({ type: 'response', requestId: message.requestId, ok: true });
    });
  });

  await page.addInitScript(
    ([selfDeviceId, savedUrl, savedToken]) => {
      let allowBackgroundServices = true;
      let closeToTray = true;
      const failListeners = new Set<
        (info: {
          name: string;
          exitCode: number | null;
          sessionId: string;
          sessionTitle?: string;
        }) => void
      >();
      const savedSettings: Record<string, unknown>[] = [];
      let allowLeave = false;
      let confirmLeaveCalls = 0;
      let signOutCalls = 0;
      Object.assign(window, {
        __bgSavedSettings: savedSettings,
        __setAllowLeave: (value: boolean) => {
          allowLeave = value;
        },
        __bgLeaveStats: () => ({ confirmLeaveCalls, signOutCalls }),
        __emitBgFailed: (info: {
          name: string;
          exitCode: number | null;
          sessionId: string;
          sessionTitle?: string;
        }) => {
          for (const listener of failListeners) listener(info);
        },
        desktop: {
          platform: 'win32',
          dev: true,
          boot: { launcher: false },
          version: async () => '0.3.25',
          device: async () => ({ id: selfDeviceId, name: 'DESKTOP-BG' }),
          loadLogin: async () => ({
            url: savedUrl,
            token: savedToken,
            fingerprint: '',
            mode: 'local',
            remember: false,
            autoLogin: false,
          }),
          saveLogin: async () => {},
          reportSignIn: () => {},
          signOut: () => {
            signOutCalls++;
          },
          disconnectProxy: async () => {},
          legacyProjects: async () => null,
          legacyProjectsMoved: async () => {},
          onSharedChanged: () => () => {},
          onSchedulesChanged: () => () => {},
          onUpdateProgress: () => () => {},
          onServiceUpgrade: () => () => {},
          saveShared: async () => {},
          saveDrafts: async () => {},
          loadDrafts: async () => ({}),
          saveSchedules: async () => {},
          loadSchedules: async () => [],
          setBusy: async () => {},
          accounts: async () => [],
          releaseNotes: async () => '',
          windowSettings: async () => ({ closeToTray, allowBackgroundServices }),
          setWindowSettings: async (values: {
            closeToTray?: boolean;
            allowBackgroundServices?: boolean;
          }) => {
            savedSettings.push(values);
            if ('closeToTray' in values) closeToTray = values.closeToTray !== false;
            if ('allowBackgroundServices' in values)
              allowBackgroundServices = values.allowBackgroundServices !== false;
          },
          workspaceRoots: async () => ['D:\\Documents\\CC Desk Tunnel'],
          chooseWorkspace: async () => ['D:\\Documents\\CC Desk Tunnel'],
          createWorkspace: async () => 'D:\\Documents\\CC Desk Tunnel\\2026-12-06\\120000',
          removeWorkspace: async () => {},
          asOnDisk: async (p: string) => p,
          foldersExist: async (list: string[]) => list.map(() => true),
          gitBranch: async () => null,
          notify: async () => {},
          onNotifyClicked: () => () => {},
          bg: {
            confirmLeave: async () => {
              confirmLeaveCalls++;
              return allowLeave;
            },
            onFailed: (
              callback: (info: {
                name: string;
                exitCode: number | null;
                sessionId: string;
                sessionTitle?: string;
              }) => void,
            ) => {
              failListeners.add(callback);
              return () => failListeners.delete(callback);
            },
          },
        },
      });
    },
    [deviceId, wsUrl, token],
  );

  await page.goto('/');
  await expect(page.getByRole('button', { name: '设置与账号', exact: true })).toBeVisible();

  // Select the second session so we can verify notification click navigates back to `sessionAId`.
  await page.locator('.session-row', { hasText: '另一个会话' }).click();
  await expect(page.locator('.titlebar h1')).toHaveText('另一个会话');

  // General settings toggle + "?" help link + figure + jump back to General.
  await page.getByRole('button', { name: '设置与账号', exact: true }).click();
  await page.getByRole('menuitem', { name: '设置', exact: true }).click();
  await page
    .getByRole('navigation', { name: '设置分类' })
    .getByRole('button', { name: '常规', exact: true })
    .click();

  const toggle = page.getByRole('switch', { name: '允许 Claude 启动后台服务', exact: true });
  await expect(toggle).toHaveAttribute('aria-checked', 'true');
  await expect(page.getByText('关闭后拒绝新的后台服务')).toHaveCount(0);
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-checked', 'false');
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-checked', 'true');
  expect(
    await page.evaluate(
      () => (window as unknown as { __bgSavedSettings: unknown[] }).__bgSavedSettings,
    ),
  ).toEqual([{ allowBackgroundServices: false }, { allowBackgroundServices: true }]);

  await page.getByRole('button', { name: '允许 Claude 启动后台服务：说明', exact: true }).click();
  await expect(page.locator('.help-article-head h1')).toHaveText('后台服务');
  await expect(page.locator('#help-control')).toBeInViewport();
  await expect(page.locator('.fig-sync')).toContainText('dev-web');
  await expect(page.locator('.fig-sync')).toContainText('tsc-watch');
  await page.getByRole('button', { name: '打开常规设置', exact: true }).click();
  await expect(page.locator('.titlebar h1')).toHaveText('常规');

  // Unexpected background service exit raises a notification; clicking it navigates to the session that started it.
  await page.evaluate(
    ([id]) => {
      (
        window as unknown as {
          __emitBgFailed: (info: {
            name: string;
            exitCode: number | null;
            sessionId: string;
            sessionTitle?: string;
          }) => void;
        }
      ).__emitBgFailed({
        name: 'dev-web',
        exitCode: 1,
        sessionId: id,
        sessionTitle: '前端开发会话',
      });
    },
    [sessionAId],
  );
  await page
    .getByRole('navigation', { name: '页面' })
    .getByRole('button', { name: '会话', exact: true })
    .click();
  const bell = page.getByRole('button', { name: /通知（1 条未读）/ });
  await expect(bell).toBeVisible();
  await bell.click();
  const item = page
    .getByRole('dialog', { name: '通知' })
    .locator('button.notice', { hasText: '后台服务「dev-web」意外退出' });
  await expect(item).toContainText('前端开发会话 · 退出码 1');
  await item.click();
  await expect(page.locator('.titlebar h1')).toHaveText('前端开发会话');

  // User-initiated disconnect checks `bg.confirmLeave()` BEFORE disconnecting: Cancel does nothing, Confirm leaves.
  await page.getByRole('button', { name: '设置与账号', exact: true }).click();
  await page.getByRole('menuitem', { name: '断开连接', exact: true }).click();
  await expect
    .poll(() =>
      page.evaluate(() =>
        (
          window as unknown as {
            __bgLeaveStats: () => { confirmLeaveCalls: number; signOutCalls: number };
          }
        ).__bgLeaveStats(),
      ),
    )
    .toEqual({ confirmLeaveCalls: 1, signOutCalls: 0 });
  await expect(page.locator('.connection-status')).toContainText('已连接');

  await page.evaluate(() => {
    (window as unknown as { __setAllowLeave: (value: boolean) => void }).__setAllowLeave(true);
  });
  await page.getByRole('button', { name: '设置与账号', exact: true }).click();
  await page.getByRole('menuitem', { name: '断开连接', exact: true }).click();
  await expect
    .poll(() =>
      page.evaluate(() =>
        (
          window as unknown as {
            __bgLeaveStats: () => { confirmLeaveCalls: number; signOutCalls: number };
          }
        ).__bgLeaveStats(),
      ),
    )
    .toEqual({ confirmLeaveCalls: 2, signOutCalls: 1 });
});

test('Electron: real background service toggle, unexpected exit IPC, and quit confirmation stopping the service', async () => {
  test.skip(process.platform !== 'win32', 'Windows desktop smoke test');
  test.setTimeout(90_000);

  const fingerprint = new X509Certificate(defaultCertificate.cert).fingerprint256;
  const sessionAId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const sessionBId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const now = new Date().toISOString();
  const token = 'test-only-electron-bg-token-1234567890';
  const sessions = [
    {
      id: sessionAId,
      title: '服务启动会话',
      projectPath: process.cwd(),
      createdAt: now,
      updatedAt: now,
      permissionMode: 'auto' as const,
      model: null,
      effort: null,
      activeRun: null,
    },
    {
      id: sessionBId,
      title: '当前浏览会话',
      projectPath: process.cwd(),
      createdAt: now,
      updatedAt: now,
      permissionMode: 'auto' as const,
      model: null,
      effort: null,
      activeRun: null,
    },
  ];

  let clientSocket: WebSocket | null = null;
  const pendingAnswers = new Map<string, (answer: Record<string, unknown>) => void>();

  const httpsServer = createServer({
    cert: defaultCertificate.cert,
    key: defaultCertificate.key,
  });
  const wss = new WebSocketServer({ server: httpsServer, path: '/ws' });
  wss.on('connection', (ws) => {
    ws.on('message', (raw) => {
      const message = JSON.parse(String(raw));
      if (message.type === 'auth') {
        if (message.token !== token) {
          ws.send(
            JSON.stringify({
              type: 'connection.error',
              code: 'unauthorized',
              message: 'Invalid token',
            }),
          );
          ws.close();
          return;
        }
        clientSocket = ws;
        ws.send(
          JSON.stringify({
            type: 'ready',
            protocolVersion: PROTOCOL_VERSION,
            serverDeviceId: '00000000-0000-4000-8000-000000000001',
            version: '0.3.25',
            connectionId: randomUUID(),
            adapter: 'simulation',
            projects: [],
            sessions,
          }),
        );
        return;
      }
      if (message.type === 'bg.answer') {
        const resolver = pendingAnswers.get(message.requestId);
        if (resolver) {
          pendingAnswers.delete(message.requestId);
          resolver(message);
        }
        return;
      }
      if (message.type === 'session.subscribe') {
        const session = sessions.find((entry) => entry.id === message.sessionId) ?? sessions[0];
        ws.send(
          JSON.stringify({
            type: 'session.snapshot',
            requestId: message.requestId,
            session,
            mode: 'replace',
            events: [],
            firstSequence: 0,
            lastSequence: 0,
            hasEarlier: false,
          }),
        );
        ws.send(JSON.stringify({ type: 'response', requestId: message.requestId, ok: true }));
        return;
      }
      if (message.requestId) {
        ws.send(JSON.stringify({ type: 'response', requestId: message.requestId, ok: true }));
      }
    });
  });

  httpsServer.listen(0, '127.0.0.1');
  await once(httpsServer, 'listening');
  const { port } = httpsServer.address() as AddressInfo;
  const wssUrl = `wss://127.0.0.1:${port}/ws`;

  const askBg = (payload: Record<string, unknown>) =>
    new Promise<Record<string, unknown>>((resolveAnswer, rejectAnswer) => {
      if (!clientSocket) {
        rejectAnswer(new Error('No Electron bridge socket connected'));
        return;
      }
      const requestId = randomUUID();
      pendingAnswers.set(requestId, resolveAnswer);
      clientSocket.send(JSON.stringify({ type: 'bg.request', requestId, ...payload }));
    });

  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(process.env))
    if (value !== undefined && name !== 'ELECTRON_RUN_AS_NODE') env[name] = value;
  const profile = resolve('.local/ui-test/profile-bg-services');
  const args = connectionArgs(profile, true);
  const application = await _electron.launch({
    args: [resolve('apps/desktop'), '--smoke-test', '--lang=zh-CN', ...args],
    env,
  });

  let runningPid = 0;
  try {
    const launcher = await application.firstWindow();
    await launcher.getByLabel('服务地址').waitFor();
    const remoteMode = launcher.getByRole('button', { name: '远程代理', exact: true });
    if (await remoteMode.isVisible()) await remoteMode.click();
    await launcher.getByLabel('服务地址').fill(wssUrl);
    await launcher.getByLabel('服务证书指纹').fill(fingerprint);
    await launcher.getByLabel('服务凭据').fill(token);
    await launcher.getByRole('button', { name: '连接', exact: true }).click();

    const page = await connectionWindow(application);
    await expect(page.locator('.connection-status')).toContainText('已连接');
    await expect.poll(() => clientSocket !== null).toBe(true);

    // Select `sessionBId` so we can verify unexpected exit notification jumps back to `sessionAId`.
    await page.locator('.session-row', { hasText: '当前浏览会话' }).click();
    await expect(page.locator('.titlebar h1')).toHaveText('当前浏览会话');

    // Toggle "允许 Claude 启动后台服务" off -> refuses `bg.request` run with `disabled`; toggle back on -> persists.
    await page.getByRole('button', { name: '设置与账号', exact: true }).click();
    await page.getByRole('menuitem', { name: '设置', exact: true }).click();
    await page
      .getByRole('navigation', { name: '设置分类' })
      .getByRole('button', { name: '常规', exact: true })
      .click();

    const toggle = page.getByRole('switch', { name: '允许 Claude 启动后台服务', exact: true });
    await expect(toggle).toHaveAttribute('aria-checked', 'true');
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-checked', 'false');
    await expect
      .poll(
        () =>
          JSON.parse(readFileSync(resolve(profile, 'settings.json'), 'utf8'))
            .allowBackgroundServices,
      )
      .toBe(false);

    const refused = await askBg({
      action: 'run',
      name: 'blocked-svc',
      command: 'Write-Output "should not run"',
      shell: 'pwsh',
      cwd: process.cwd(),
      session: { id: sessionAId, title: '服务启动会话' },
    });
    expect(refused.ok).toBe(false);
    expect(refused.code).toBe('disabled');

    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-checked', 'true');
    await expect
      .poll(
        () =>
          JSON.parse(readFileSync(resolve(profile, 'settings.json'), 'utf8'))
            .allowBackgroundServices,
      )
      .toBe(true);

    // Real unexpected non-zero exit raises notification via Electron IPC and navigates back to `sessionAId`.
    const crashedStart = await askBg({
      action: 'run',
      name: 'fail-fast',
      command: 'Start-Sleep -Milliseconds 150; exit 3',
      shell: 'pwsh',
      cwd: process.cwd(),
      session: { id: sessionAId, title: '服务启动会话' },
    });
    expect(crashedStart.ok).toBe(true);

    await page
      .getByRole('navigation', { name: '页面' })
      .getByRole('button', { name: '会话', exact: true })
      .click();
    const bell = page.getByRole('button', { name: /通知（1 条未读）/ });
    await expect(bell).toBeVisible({ timeout: 15_000 });
    await bell.click();
    const noticeItem = page
      .getByRole('dialog', { name: '通知' })
      .locator('button.notice', { hasText: '后台服务「fail-fast」意外退出' });
    await expect(noticeItem).toContainText('服务启动会话 · 退出码 3');
    await noticeItem.click();
    await expect(page.locator('.titlebar h1')).toHaveText('服务启动会话');

    // Start a long-lived background service and test quit confirmation: Cancel keeps it running, Confirm stops & quits.
    const started = (await askBg({
      action: 'run',
      name: 'keep-alive',
      command: 'Write-Output "BG_ELECTRON_ALIVE"; Start-Sleep -Seconds 120',
      shell: 'pwsh',
      cwd: process.cwd(),
      session: { id: sessionAId, title: '服务启动会话' },
    })) as { ok: boolean; service?: { pid: number | null; state: string } };
    expect(started.ok).toBe(true);
    runningPid = started.service?.pid ?? 0;
    expect(runningPid).toBeGreaterThan(0);
    expect(isPidAlive(runningPid)).toBe(true);

    await application.evaluate(({ dialog }) => {
      const calls: { message?: string; buttons?: string[] }[] = [];
      let nextResponse = 1;
      (
        globalThis as unknown as {
          __bgQuitCalls: typeof calls;
          __setBgQuitResponse: (value: number) => void;
        }
      ).__bgQuitCalls = calls;
      (
        globalThis as unknown as {
          __setBgQuitResponse: (value: number) => void;
        }
      ).__setBgQuitResponse = (value: number) => {
        nextResponse = value;
      };
      dialog.showMessageBox = (async (...args: unknown[]) => {
        const options = (args.length > 1 ? args[1] : args[0]) as {
          message?: string;
          buttons?: string[];
        };
        calls.push({ message: options.message, buttons: options.buttons });
        return { response: nextResponse, checkboxChecked: false };
      }) as typeof dialog.showMessageBox;
    });

    // 1. User clicks "断开连接" and chooses "取消" (response = 1): `bg:confirmLeave` runs BEFORE `client.disconnect()`,
    // keeping the WebSocket connection, the window, and the background service untouched.
    await page.getByRole('button', { name: '设置与账号', exact: true }).click();
    await page.getByRole('menuitem', { name: '断开连接', exact: true }).click();
    await expect
      .poll(() =>
        application.evaluate(
          () =>
            (globalThis as unknown as { __bgQuitCalls: { message?: string; buttons?: string[] }[] })
              .__bgQuitCalls,
        ),
      )
      .toEqual([
        {
          message: '有 1 个后台服务在运行，退出会结束它们。',
          buttons: ['结束并退出登录', '取消'],
        },
      ]);
    await expect(page.locator('.connection-status')).toContainText('已连接');
    expect(application.process().exitCode).toBeNull();
    expect(isPidAlive(runningPid)).toBe(true);

    // 2. User chooses "取消" on app quit (response = 1): app stays open and service keeps running.
    await page.evaluate(() => window.desktop!.quit());
    await expect
      .poll(() =>
        application.evaluate(
          () =>
            (globalThis as unknown as { __bgQuitCalls: { message?: string; buttons?: string[] }[] })
              .__bgQuitCalls,
        ),
      )
      .toEqual([
        {
          message: '有 1 个后台服务在运行，退出会结束它们。',
          buttons: ['结束并退出登录', '取消'],
        },
        {
          message: '有 1 个后台服务在运行，退出会结束它们。',
          buttons: ['退出并结束', '取消'],
        },
      ]);
    expect(application.process().exitCode).toBeNull();
    expect(isPidAlive(runningPid)).toBe(true);

    // 3. Server-ended connection (`connection.error` + close): leaves WITHOUT prompting and stops the running service with the old process.
    const exited = new Promise<void>((done) => {
      const child = application.process();
      if (child.exitCode !== null) done();
      else child.once('exit', () => done());
    });
    clientSocket!.send(
      JSON.stringify({
        type: 'connection.error',
        code: 'unauthorized',
        message: 'Token revoked',
      }),
    );
    clientSocket!.close();
    await exited;
    await expect.poll(() => isPidAlive(runningPid), { timeout: 10_000 }).toBe(false);
  } finally {
    let stillRunning = false;
    try {
      stillRunning = application.process().exitCode === null;
    } catch {}
    if (stillRunning) {
      await application
        .evaluate(() => {
          (
            globalThis as unknown as { __setBgQuitResponse?: (value: number) => void }
          ).__setBgQuitResponse?.(0);
        })
        .catch(() => {});
      await Promise.race([
        application.close().catch(() => {}),
        new Promise((done) => setTimeout(done, 5_000)),
      ]);
    }
    if (runningPid > 0 && isPidAlive(runningPid)) {
      try {
        process.kill(runningPid);
      } catch {}
    }
    endStrays(profile);
    for (const client of wss.clients) client.terminate();
    await new Promise<void>((done) => wss.close(() => done()));
    await new Promise<void>((done) => httpsServer.close(() => done()));
  }
});
