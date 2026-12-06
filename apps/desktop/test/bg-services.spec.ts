import { test, expect, _electron } from '@playwright/test';
import { X509Certificate, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, readFileSync } from 'node:fs';
import { createServer } from 'node:https';
import type { AddressInfo } from 'node:net';
import { join, resolve } from 'node:path';
import { WebSocketServer } from 'ws';
import type WebSocket from 'ws';
import { PROTOCOL_VERSION } from '@cc-desk-tunnel/protocol';
import type { BgServiceSummary } from '@cc-desk-tunnel/protocol';
import { defaultCertificate } from '../../server/test/fixtures/web-certificates.ts';
import { connectionArgs, connectionWindow, endStrays, screenshots } from './helpers.ts';

const bgShotsDir = resolve(screenshots, '后台任务页');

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
  await expect(page.locator('.fig-bg-panel')).toContainText('npm run dev');
  await page.getByRole('button', { name: '打开常规设置', exact: true }).click();
  await expect(page.locator('.titlebar h1')).toHaveText('常规');

  // Unexpected background service exit raises a notification; clicking it navigates to the session AND opens Background Tasks.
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
  await expect(page.locator('.file-column')).toBeVisible();
  await expect(page.locator('.bg-detail-name')).toHaveText('dev-web');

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

test('side panel Background Tasks view: grouped list, CodeViewer tail follow, stop/restart/rm, session badge, themes & screenshots', async ({
  page,
}) => {
  test.setTimeout(60_000);
  mkdirSync(bgShotsDir, { recursive: true });
  await page.setViewportSize({ width: 1440, height: 900 });

  const wsUrl = 'ws://127.0.0.1:18899/ws';
  const token = 'test-only-bg-panel-token-with-enough-len';
  const localId = '11111111-1111-4111-8111-111111111111';
  const remoteId = '22222222-2222-4222-8222-222222222222';
  const sessionAId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const sessionBId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const baseMs = Date.now();
  const startedWeb = new Date(baseMs - 192_000).toISOString();
  const startedTsc = new Date(baseMs - 45_000).toISOString();
  const endedUnit = new Date(baseMs - 120_000).toISOString();
  const endedCompose = new Date(baseMs - 600_000).toISOString();

  const localDevice = { id: localId, name: 'Work-PC' };
  const sessions = [
    {
      id: sessionAId,
      title: '前端联调与构建',
      projectPath: 'D:\\work\\web-app',
      device: localDevice,
      createdAt: startedWeb,
      updatedAt: startedWeb,
      permissionMode: 'auto' as const,
      model: null,
      effort: null,
      activeRun: null,
    },
    {
      id: sessionBId,
      title: '文档整理',
      projectPath: 'D:\\work\\web-app',
      device: localDevice,
      createdAt: startedWeb,
      updatedAt: startedWeb,
      permissionMode: 'auto' as const,
      model: null,
      effort: null,
      activeRun: null,
    },
  ];

  let localServices: BgServiceSummary[] = [
    {
      name: 'dev-web',
      command: 'npm run dev -- --host 127.0.0.1 --port 5173',
      shell: 'pwsh',
      cwd: 'D:\\work\\web-app',
      session: { id: sessionAId, title: '前端联调与构建' },
      state: 'running',
      pid: 5101,
      startedAt: startedWeb,
      endedAt: null,
      exitCode: null,
    },
    {
      name: 'tsc-watch',
      command: 'npx tsc --noEmit --watch',
      commandTruncated: true,
      shell: 'pwsh',
      cwd: 'D:\\work\\web-app',
      session: { id: sessionAId, title: '前端联调与构建' },
      state: 'running',
      pid: 5102,
      startedAt: startedTsc,
      endedAt: null,
      exitCode: null,
    },
    {
      name: 'unit-test',
      command: 'npm test -- --bail',
      shell: 'pwsh',
      cwd: 'D:\\work\\web-app',
      session: { id: sessionAId, title: '前端联调与构建' },
      state: 'exited',
      pid: null,
      startedAt: new Date(baseMs - 180_000).toISOString(),
      endedAt: endedUnit,
      exitCode: 2,
    },
  ];
  let remoteServices: BgServiceSummary[] = [
    {
      name: 'api-worker',
      command: 'node services/worker.mjs --concurrency 4',
      shell: 'zsh',
      cwd: '/Users/dev/backend',
      state: 'stopped',
      pid: null,
      startedAt: new Date(baseMs - 900_000).toISOString(),
      endedAt: endedCompose,
      exitCode: null,
    },
  ];

  // The summary of `tsc-watch` carries a preview only; its computer gives the whole command when asked.
  const tscFull = `npx tsc --noEmit --watch --preserveWatchOutput ${'--project tsconfig.app.json '.repeat(12).trim()}`;
  const logsByName: Record<string, string> = {
    'dev-web': [
      ...Array.from(
        { length: 78 },
        (_, idx) =>
          `[10:${String(Math.floor(idx / 6)).padStart(2, '0')}:${String((idx * 3) % 60).padStart(2, '0')}] compiled module chunk-${idx + 1}.ts`,
      ),
      '  VITE v6.2.0  ready in 184 ms',
      '  ➜  Local:   http://127.0.0.1:5173/ (tail-line-80)',
    ].join('\n'),
    'tsc-watch':
      '[10:12:00] Starting compilation in watch mode...\n[10:12:02] Found 0 errors. Watching for file changes.\n',
    'unit-test':
      '✔ protocol schema checks (12ms)\n✖ auth token expiry edge case (45ms)\n  AssertionError: expected 401 to equal 200\nnpm ERR! Test failed with exit code 2\n',
    'api-worker':
      'Worker listening on queue jobs:default\nReceived SIGTERM, shutting down gracefully.\n',
  };

  const receivedCommands: Record<string, unknown>[] = [];
  let pushDevices = () => {};

  await page.routeWebSocket(wsUrl, (route) => {
    const send = (value: unknown) => route.send(JSON.stringify(value));
    const broadcastDevices = () => {
      send({
        type: 'devices',
        devices: [
          {
            id: localId,
            name: 'Work-PC',
            platform: 'win32',
            ready: true,
            bg: localServices,
          },
          {
            id: remoteId,
            name: 'Build-Mac',
            platform: 'darwin',
            ready: true,
            bg: remoteServices,
          },
        ],
      });
    };
    pushDevices = broadcastDevices;

    route.onMessage((raw) => {
      const message = JSON.parse(String(raw));
      receivedCommands.push(message);
      if (message.type === 'device') return;
      if (message.type === 'auth') {
        send({
          type: 'ready',
          protocolVersion: PROTOCOL_VERSION,
          serverDeviceId: '00000000-0000-4000-8000-000000000001',
          version: '0.3.26',
          connectionId: randomUUID(),
          adapter: 'claude-code',
          projects: [
            {
              path: 'D:\\work\\web-app',
              name: 'web-app',
              root: '33333333-3333-4333-8333-333333333333',
              createdAt: startedWeb,
              device: { id: localId, name: 'Work-PC', platform: 'win32' },
            },
          ],
          sessions,
        });
        broadcastDevices();
        return;
      }
      if (message.type === 'session.subscribe') {
        const session = sessions.find((entry) => entry.id === message.sessionId) ?? sessions[0];
        const turnRunId = randomUUID();
        const replyMsgId = randomUUID();
        send({
          type: 'session.snapshot',
          requestId: message.requestId,
          session,
          mode: 'replace',
          events: [
            {
              id: randomUUID(),
              sessionId: session.id,
              runId: turnRunId,
              sequence: 1,
              createdAt: startedWeb,
              payload: {
                type: 'message.user',
                messageId: randomUUID(),
                text: '帮我把前端开发服务和 tsc watch 在后台跑起来，跑一下单测看看哪里挂了。',
                scenario: 'chat',
              },
            },
            {
              id: randomUUID(),
              sessionId: session.id,
              runId: turnRunId,
              sequence: 2,
              createdAt: startedTsc,
              payload: {
                type: 'text.delta',
                messageId: replyMsgId,
                text: '已用 `bg` 启动 `dev-web`（端口 5173）和 `tsc-watch`，`unit-test` 有 1 个断言失败（退出码 2），正在定位原因。',
              },
            },
          ],
          firstSequence: 1,
          lastSequence: 2,
          hasEarlier: false,
        });
        send({ type: 'response', requestId: message.requestId, ok: true });
        return;
      }
      if (message.type === 'bg.log') {
        send({
          type: 'bg.log',
          requestId: message.requestId,
          deviceId: message.deviceId,
          name: message.name,
          content: logsByName[message.name] ?? '',
          truncated: false,
          ...(message.command && message.name === 'tsc-watch' ? { command: tscFull } : {}),
        });
        send({ type: 'response', requestId: message.requestId, ok: true });
        return;
      }
      if (message.type === 'bg.stop') {
        localServices = localServices.map((svc) =>
          svc.name === message.name
            ? { ...svc, state: 'stopped', pid: null, endedAt: new Date().toISOString() }
            : svc,
        );
        broadcastDevices();
        send({ type: 'response', requestId: message.requestId, ok: true });
        return;
      }
      if (message.type === 'bg.restart') {
        logsByName[message.name] = 'Restarted cleanly on http://127.0.0.1:5173/\n';
        localServices = localServices.map((svc) =>
          svc.name === message.name
            ? {
                ...svc,
                state: 'running',
                pid: 6200,
                startedAt: new Date().toISOString(),
                endedAt: null,
                exitCode: null,
              }
            : svc,
        );
        broadcastDevices();
        send({ type: 'response', requestId: message.requestId, ok: true });
        return;
      }
      if (message.type === 'bg.rm') {
        localServices = localServices.filter((svc) => svc.name !== message.name);
        remoteServices = remoteServices.filter((svc) => svc.name !== message.name);
        broadcastDevices();
        send({ type: 'response', requestId: message.requestId, ok: true });
        return;
      }
      if (message.requestId) send({ type: 'response', requestId: message.requestId, ok: true });
    });
  });

  await page.addInitScript(
    ([selfDeviceId, savedUrl, savedToken]) => {
      const copiedTexts: string[] = [];
      localStorage.setItem(
        'proxy-prefs',
        JSON.stringify({ theme: 'light', filePanel: { open: false, width: 640 } }),
      );
      Object.assign(window, {
        __copiedTexts: copiedTexts,
        desktop: {
          platform: 'win32',
          dev: true,
          boot: { launcher: false, connection: 'bg-ui' },
          version: async () => '0.3.26',
          device: async () => ({ id: selfDeviceId, name: 'Work-PC' }),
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
          signOut: () => {},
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
          windowSettings: async () => ({ closeToTray: true, allowBackgroundServices: true }),
          setWindowSettings: async () => {},
          workspaceRoots: async () => ['D:\\Documents\\CC Desk Tunnel'],
          chooseWorkspace: async () => ['D:\\Documents\\CC Desk Tunnel'],
          createWorkspace: async () => 'D:\\Documents\\CC Desk Tunnel\\2026-12-06\\120000',
          removeWorkspace: async () => {},
          asOnDisk: async (p: string) => p,
          foldersExist: async (list: string[]) => list.map(() => true),
          gitBranch: async () => 'main',
          copyText: async (text: string) => {
            copiedTexts.push(text);
          },
          chooseFiles: async () => [],
          pathForFile: () => '',
          saveImage: async () => '',
          notify: async () => {},
          onNotifyClicked: () => () => {},
          files: {
            home: async () => 'D:\\work\\web-app',
            list: async () => [
              { name: 'src', kind: 'directory', size: 0, mtime: Date.now() },
              { name: 'package.json', kind: 'file', size: 420, mtime: Date.now() },
            ],
            stat: async () => ({
              name: 'package.json',
              kind: 'file',
              size: 420,
              mtime: Date.now(),
            }),
            read: async () => ({
              kind: 'text',
              text: '{\n  "name": "web-app"\n}\n',
              size: 24,
              truncated: false,
            }),
            mkdir: async () => {},
            rename: async () => {},
            remove: async () => {},
            exists: async () => [],
            transfer: async () => ({ files: 0, bytes: 0 }),
            cancel: async () => {},
            changes: async () => [],
            drag: () => {},
            onProgress: () => () => {},
          },
          bg: {
            confirmLeave: async () => true,
            onFailed: () => () => {},
          },
        },
      });
    },
    [localId, wsUrl, token],
  );

  await page.goto('/');
  await expect(page.locator('.connection-status')).toContainText('已连接');

  // 1. Session without running services hides `.bg-session-chip`; session with 2 running services shows compact chip.
  await page.locator('.session-row', { hasText: '文档整理' }).click();
  await expect(page.locator('.bg-session-chip')).toHaveCount(0);

  await page.locator('.session-row', { hasText: '前端联调与构建' }).click();
  const chip = page.getByRole('button', { name: '2 个后台任务运行中' });
  await expect(chip).toBeVisible();
  await expect(chip).toContainText('2');
  await expect(page.locator('.titlebar .files-toggle .panel-count-badge')).toHaveText('2');
  await page.screenshot({ path: join(bgShotsDir, '会话运行标记.png') });

  // Clicking the multi-service chip opens a menu; picking `dev-web` opens the side panel in Background Tasks view.
  await chip.click();
  const menuItem = page.getByRole('menuitem', { name: /^dev-web/ });
  await expect(menuItem).toBeVisible();
  await menuItem.click();

  const panel = page.locator('.file-column');
  await expect(panel).toBeVisible();
  await expect(panel.locator('.file-panel')).toHaveClass(/layout-wide/);

  // 2. Grouped list by computer (`本机` first, then `Build-Mac`), status/exit badges, session hover tooltip, and CodeViewer scrolled to bottom.
  const groupHeads = panel.locator('.bg-group-head');
  await expect(groupHeads).toHaveCount(2);
  await expect(groupHeads.nth(0)).toContainText('本机');
  await expect(groupHeads.nth(1)).toContainText('Build-Mac');

  const devWebRow = panel.locator('.bg-row', { hasText: 'dev-web' });
  await expect(devWebRow).toHaveClass(/selected/);
  await expect(devWebRow).toHaveAttribute('title', /来自「前端联调与构建」/);

  const unitTestRow = panel.locator('.bg-row', { hasText: 'unit-test' });
  await expect(unitTestRow.locator('.bg-status-icon.failed')).toBeVisible();
  await expect(unitTestRow).toHaveAttribute('title', /退出码 2/);

  await expect(panel.locator('.bg-command-text')).toHaveText(
    'npm run dev -- --host 127.0.0.1 --port 5173',
  );
  await expect(panel.locator('.cm-content')).toContainText('tail-line-80');

  // Verify CodeViewer opened scrolled to the bottom of the 80-line log.
  await expect
    .poll(() =>
      panel
        .locator('.cm-scroller')
        .evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight <= 36),
    )
    .toBe(true);

  // Copy command button copies the exact command line.
  await panel.getByRole('button', { name: '复制命令' }).click();
  expect(
    await page.evaluate(() => (window as unknown as { __copiedTexts: string[] }).__copiedTexts),
  ).toEqual(['npm run dev -- --host 127.0.0.1 --port 5173']);

  // Panel toolbar icon toggles cleanly between Background Tasks and Files.
  const modeToggle = panel.locator('.file-panel-head .bg-mode-toggle');
  await expect(modeToggle).toHaveAttribute('aria-pressed', 'true');
  await expect(modeToggle.locator('.panel-count-badge')).toHaveText('2');
  await modeToggle.click();
  await expect(modeToggle).toHaveAttribute('aria-pressed', 'false');
  await expect(panel.getByText('package.json')).toBeVisible();
  await modeToggle.click();
  await expect(modeToggle).toHaveAttribute('aria-pressed', 'true');
  await expect(panel.locator('.cm-content')).toContainText('tail-line-80');
  await expect
    .poll(() =>
      panel
        .locator('.cm-scroller')
        .evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight <= 36),
    )
    .toBe(true);

  // Wide light & dark theme screenshots.
  await page.screenshot({ path: join(bgShotsDir, '宽屏-浅色.png') });
  await page.evaluate(() => {
    document.documentElement.dataset.theme = 'dark';
  });
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await page.screenshot({ path: join(bgShotsDir, '宽屏-深色.png') });
  await page.evaluate(() => {
    document.documentElement.dataset.theme = 'light';
  });

  // 3. Live polling appends tail output and auto-follows bottom while visible; pauses when document is hidden.
  logsByName['dev-web'] += '\n[10:15:00] HMR update /src/App.tsx (tail-line-81)';
  await expect(panel.locator('.cm-content')).toContainText('tail-line-81', { timeout: 6_000 });
  await expect
    .poll(() =>
      panel
        .locator('.cm-scroller')
        .evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight <= 36),
    )
    .toBe(true);

  // Scrolled up, the output stays as it was and a small button offers what came since; it brings the reader back.
  await panel.locator('.cm-scroller').hover();
  await page.mouse.wheel(0, -600);
  await expect
    .poll(() =>
      panel
        .locator('.cm-scroller')
        .evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight > 100),
    )
    .toBe(true);
  logsByName['dev-web'] += '\n[10:15:03] HMR update /src/main.tsx (tail-line-82)';
  const newOutput = panel.locator('.bg-new-output');
  await expect(newOutput).toBeVisible({ timeout: 6_000 });
  await expect(newOutput).toHaveText('新输出');
  await expect(panel.locator('.cm-content')).not.toContainText('tail-line-82');
  await page.screenshot({ path: join(bgShotsDir, '新输出.png') });
  await newOutput.click();
  await expect(newOutput).toBeHidden();
  await expect(panel.locator('.cm-content')).toContainText('tail-line-82');
  await expect
    .poll(() =>
      panel
        .locator('.cm-scroller')
        .evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight <= 36),
    )
    .toBe(true);

  // A command the summary shows only in part is shown and copied whole.
  await panel.locator('.bg-row', { hasText: 'tsc-watch' }).click();
  await expect(panel.locator('.bg-command-text')).toHaveText(tscFull);
  await panel.getByRole('button', { name: '复制命令' }).click();
  await expect
    .poll(() =>
      page.evaluate(() => (window as unknown as { __copiedTexts: string[] }).__copiedTexts.at(-1)),
    )
    .toBe(tscFull);
  await page.screenshot({ path: join(bgShotsDir, '完整命令.png') });

  // 4. Narrow layout (< 620px): switches cleanly between list and output.
  const resizerBox = (await panel
    .getByRole('separator', { name: '调整文件面板宽度' })
    .boundingBox())!;
  await page.mouse.move(resizerBox.x + 4, resizerBox.y + 200);
  await page.mouse.down();
  await page.mouse.move(resizerBox.x + 230, resizerBox.y + 200);
  await page.mouse.up();
  await expect(panel.locator('.file-panel')).toHaveClass(/layout-narrow/);

  await panel.getByRole('button', { name: '返回列表' }).click();
  await expect(panel.locator('.bg-list-pane')).toBeVisible();
  await page.screenshot({ path: join(bgShotsDir, '窄屏-列表.png') });

  await unitTestRow.click();
  await expect(panel.locator('.bg-detail-name')).toHaveText('unit-test');
  await expect(panel.locator('.bg-exit-pill.failed')).toContainText('退出码 2');
  await expect(panel.locator('.cm-content')).toContainText('AssertionError');
  await page.screenshot({ path: join(bgShotsDir, '窄屏-输出.png') });

  // Widen back to wide layout.
  const narrowResizer = (await panel
    .getByRole('separator', { name: '调整文件面板宽度' })
    .boundingBox())!;
  await page.mouse.move(narrowResizer.x + 4, narrowResizer.y + 200);
  await page.mouse.down();
  await page.mouse.move(narrowResizer.x - 230, narrowResizer.y + 200);
  await page.mouse.up();
  await expect(panel.locator('.file-panel')).toHaveClass(/layout-wide/);

  // 5. Stop, Restart, and Remove actions.
  await devWebRow.click();
  await expect(
    panel.locator('.file-viewer-actions').getByRole('button', { name: '移除' }),
  ).toHaveCount(0);
  await panel.locator('.file-viewer-actions').getByRole('button', { name: '停止' }).click();
  await expect(panel.locator('.bg-exit-pill.stopped')).toHaveText('已停止');
  await expect(
    panel.locator('.file-viewer-actions').getByRole('button', { name: '移除' }),
  ).toBeVisible();

  // With only 1 service (`tsc-watch`) still running for this session, the session chip displays its name and selects it directly.
  const singleChip = page.getByRole('button', { name: '1 个后台任务运行中' });
  await expect(singleChip).toContainText('tsc-watch');
  await singleChip.click();
  await expect(panel.locator('.bg-detail-name')).toHaveText('tsc-watch');

  // Restart `dev-web` from the UI -> running again with fresh output.
  await devWebRow.click();
  await panel.locator('.file-viewer-actions').getByRole('button', { name: '重启' }).click();
  await expect(panel.locator('.cm-content')).toContainText('Restarted cleanly');
  expect(receivedCommands.some((cmd) => cmd.type === 'bg.restart' && cmd.name === 'dev-web')).toBe(
    true,
  );

  // Remove ended `unit-test` record -> removed from list.
  await unitTestRow.click();
  await panel.locator('.file-viewer-actions').getByRole('button', { name: '移除' }).click();
  await expect(panel.locator('.bg-row', { hasText: 'unit-test' })).toHaveCount(0);
  expect(receivedCommands.some((cmd) => cmd.type === 'bg.rm' && cmd.name === 'unit-test')).toBe(
    true,
  );

  // 6. Empty state: concise text + "?" link to `bg-services` help.
  localServices = [];
  remoteServices = [];
  pushDevices();
  await expect(panel.locator('.bg-empty-state')).toContainText('暂无后台任务');
  await expect(
    panel.locator('.bg-empty-state').getByRole('button', { name: '后台服务怎么用' }),
  ).toBeVisible();
  await page.screenshot({ path: join(bgShotsDir, '空状态.png') });
});

test('browser and mobile mode: side panel shows Background Tasks with list, output, and stop, hiding restart and remove', async ({
  page,
}) => {
  mkdirSync(bgShotsDir, { recursive: true });
  const webSessionId = randomUUID();
  const serverDeviceId = randomUUID();
  const officeDeviceId = randomUUID();
  const chatSessionId = randomUUID();
  const now = new Date().toISOString();
  const commands: Record<string, unknown>[] = [];

  let services: BgServiceSummary[] = [
    {
      name: 'api-server',
      command: 'node dist/server.mjs --port 8080',
      shell: 'bash',
      cwd: '/srv/api',
      session: { id: chatSessionId, title: '线上排障' },
      state: 'running',
      pid: 9100,
      startedAt: now,
      endedAt: null,
      exitCode: null,
    },
    {
      name: 'db-seed',
      command: 'npm run db:seed',
      shell: 'bash',
      cwd: '/srv/api',
      state: 'exited',
      pid: null,
      startedAt: now,
      endedAt: now,
      exitCode: 0,
    },
  ];

  await page.route('**/web-bg/**', async (route) => {
    const url = new URL(route.request().url());
    const sub = url.pathname.slice('/web-bg/'.length);
    if (sub.startsWith('api/')) {
      return route.fulfill({
        json: {
          authenticated: true,
          totpEnabled: false,
          selfSigned: false,
          session: {
            id: webSessionId,
            name: '手机浏览器',
            createdAt: now,
            lastActiveAt: now,
            expiresAt: new Date(Date.now() + 3600_000).toISOString(),
          },
        },
      });
    }
    return route.fulfill({ path: resolve('apps/desktop/dist', sub || 'index.html') });
  });

  await page.routeWebSocket('**/web-bg/api/ws', (socket) => {
    const push = () =>
      socket.send(
        JSON.stringify({
          type: 'devices',
          devices: [
            { id: serverDeviceId, name: '服务端', ready: true, platform: 'linux', server: true },
            {
              id: officeDeviceId,
              name: 'Office-Linux',
              ready: true,
              platform: 'linux',
              bg: services,
            },
          ],
        }),
      );
    socket.onMessage((raw) => {
      const cmd = JSON.parse(String(raw));
      commands.push(cmd);
      if (cmd.type === 'web.auth') {
        socket.send(
          JSON.stringify({
            type: 'ready',
            protocolVersion: PROTOCOL_VERSION,
            serverDeviceId,
            version: '0.3.26',
            connectionId: randomUUID(),
            adapter: 'claude-code',
            projects: [],
            sessions: [
              {
                id: chatSessionId,
                title: '线上排障',
                projectPath: '/srv/api',
                device: { id: officeDeviceId, name: 'Office-Linux', platform: 'linux' },
                createdAt: now,
                updatedAt: now,
                permissionMode: 'auto',
                model: null,
                effort: null,
                activeRun: null,
              },
            ],
            browser: { sessionId: webSessionId, serverDeviceId, selfSigned: false },
          }),
        );
        push();
        return;
      }
      if (cmd.type === 'session.subscribe') {
        socket.send(
          JSON.stringify({
            type: 'session.snapshot',
            requestId: cmd.requestId,
            session: {
              id: chatSessionId,
              title: '线上排障',
              projectPath: '/srv/api',
              device: { id: officeDeviceId, name: 'Office-Linux', platform: 'linux' },
              createdAt: now,
              updatedAt: now,
              permissionMode: 'auto',
              model: null,
              effort: null,
              activeRun: null,
            },
            mode: 'replace',
            events: [],
            firstSequence: 0,
            lastSequence: 0,
            hasEarlier: false,
          }),
        );
        socket.send(JSON.stringify({ type: 'response', requestId: cmd.requestId, ok: true }));
        return;
      }
      if (cmd.type === 'bg.log') {
        socket.send(
          JSON.stringify({
            type: 'bg.log',
            requestId: cmd.requestId,
            deviceId: cmd.deviceId,
            name: cmd.name,
            content:
              cmd.name === 'api-server'
                ? 'API listening on 0.0.0.0:8080\nHealthcheck OK\n'
                : 'Seeded 42 rows.\n',
            truncated: false,
          }),
        );
        socket.send(JSON.stringify({ type: 'response', requestId: cmd.requestId, ok: true }));
        return;
      }
      if (cmd.type === 'bg.stop') {
        services = services.map((svc) =>
          svc.name === cmd.name ? { ...svc, state: 'stopped', pid: null, endedAt: now } : svc,
        );
        push();
        socket.send(JSON.stringify({ type: 'response', requestId: cmd.requestId, ok: true }));
        return;
      }
      if (cmd.requestId) {
        socket.send(JSON.stringify({ type: 'response', requestId: cmd.requestId, ok: true }));
      }
    });
  });

  await page.goto('/web-bg/');
  await expect(page.locator('.shell')).toBeVisible();
  await page.getByText('其他设备').click();
  await page.locator('.session-row', { hasText: '线上排障' }).click();

  // TitleBar has Background Tasks button with running badge 1, and Composer shows the session's running service chip.
  await expect(page.getByRole('button', { name: '后台任务', exact: true })).toBeVisible();
  const sessionChip = page.getByRole('button', { name: '1 个后台任务运行中' });
  await expect(sessionChip).toContainText('api-server');
  await sessionChip.click();

  const panel = page.locator('.file-column');
  await expect(panel).toBeVisible();
  await expect(panel.locator('.cm-content')).toContainText('API listening on 0.0.0.0:8080');

  // Stop is available, while Restart and Remove are NEVER shown in browser mode (for running or exited services).
  await expect(
    panel.locator('.file-viewer-actions').getByRole('button', { name: '停止' }),
  ).toBeVisible();
  await expect(
    panel.locator('.file-viewer-actions').getByRole('button', { name: '重启' }),
  ).toHaveCount(0);
  await expect(
    panel.locator('.file-viewer-actions').getByRole('button', { name: '移除' }),
  ).toHaveCount(0);

  await panel.locator('.file-viewer-actions').getByRole('button', { name: '停止' }).click();
  await expect(panel.locator('.bg-exit-pill.stopped')).toHaveText('已停止');
  await expect(
    panel.locator('.file-viewer-actions').getByRole('button', { name: '重启' }),
  ).toHaveCount(0);
  await expect(
    panel.locator('.file-viewer-actions').getByRole('button', { name: '移除' }),
  ).toHaveCount(0);
  expect(commands.some((cmd) => cmd.type === 'bg.stop' && cmd.name === 'api-server')).toBe(true);

  // Mobile 390x844 viewport renders cleanly without horizontal overflow.
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.locator('.sidebar')).toBeHidden();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: join(bgShotsDir, '浏览器与手机.png') });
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
  let peerDevice: { id: string; name: string; platform?: string } | null = null;
  let offeredBg: unknown[] = [];
  const pendingAnswers = new Map<string, (answer: Record<string, unknown>) => void>();

  const httpsServer = createServer({
    cert: defaultCertificate.cert,
    key: defaultCertificate.key,
  });
  const wss = new WebSocketServer({ server: httpsServer, path: '/ws' });
  wss.on('connection', (ws) => {
    const pushDevices = () => {
      if (!peerDevice) return;
      ws.send(
        JSON.stringify({
          type: 'devices',
          devices: [
            {
              id: peerDevice.id,
              name: peerDevice.name,
              platform: peerDevice.platform ?? 'win32',
              ready: true,
              bg: offeredBg,
            },
          ],
        }),
      );
    };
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
        const connId = randomUUID();
        clientSocket = ws;
        peerDevice = { id: randomUUID(), name: message.deviceName || 'Electron-PC' };
        ws.send(
          JSON.stringify({
            type: 'ready',
            protocolVersion: PROTOCOL_VERSION,
            serverDeviceId: '00000000-0000-4000-8000-000000000001',
            version: '0.3.25',
            connectionId: connId,
            adapter: 'simulation',
            projects: [],
            sessions,
          }),
        );
        return;
      }
      if (message.type === 'device') {
        peerDevice = {
          id: message.id,
          name: peerDevice?.name ?? 'Electron-PC',
          platform: message.platform,
        };
        pushDevices();
        return;
      }
      if (message.type === 'bg.offer') {
        offeredBg = Array.isArray(message.services) ? message.services : [];
        pushDevices();
        return;
      }
      if (message.type === 'bg.log') {
        const askId = randomUUID();
        pendingAnswers.set(askId, (ans) => {
          ws.send(
            JSON.stringify({
              type: 'bg.log',
              requestId: message.requestId,
              deviceId: message.deviceId,
              name: message.name,
              content: typeof ans.log === 'string' ? ans.log : '',
              truncated: ans.truncated === true,
            }),
          );
          ws.send(JSON.stringify({ type: 'response', requestId: message.requestId, ok: true }));
        });
        ws.send(
          JSON.stringify({
            type: 'bg.request',
            requestId: askId,
            action: 'log',
            name: message.name,
            tail: message.tail ?? 200,
          }),
        );
        return;
      }
      if (message.type === 'bg.answer') {
        if (message.service && typeof message.service === 'object') {
          const svc = message.service as { name: string };
          offeredBg = [
            ...offeredBg.filter((item) => (item as { name?: string }).name !== svc.name),
            message.service,
          ];
          pushDevices();
        }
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
    await expect(page.locator('.file-column')).toBeVisible();
    await expect(page.locator('.bg-detail-name')).toHaveText('fail-fast');

    // User-initiated restart (`byUser: true`) succeeds on real `BgServiceManager` even when `allowBackgroundServices` is off!
    await page.getByRole('button', { name: '设置与账号', exact: true }).click();
    await page.getByRole('menuitem', { name: '设置', exact: true }).click();
    await page
      .getByRole('navigation', { name: '设置分类' })
      .getByRole('button', { name: '常规', exact: true })
      .click();
    const toggleAgain = page.getByRole('switch', { name: '允许 Claude 启动后台服务', exact: true });
    await toggleAgain.click();
    await expect(toggleAgain).toHaveAttribute('aria-checked', 'false');

    const claudeRestartBlocked = await askBg({ action: 'restart', name: 'fail-fast' });
    expect(claudeRestartBlocked.ok).toBe(false);
    expect(claudeRestartBlocked.code).toBe('disabled');

    const userRestartAllowed = await askBg({
      action: 'restart',
      name: 'fail-fast',
      byUser: true,
    });
    expect(userRestartAllowed.ok).toBe(true);
    await askBg({ action: 'stop', name: 'fail-fast' });

    await toggleAgain.click();
    await expect(toggleAgain).toHaveAttribute('aria-checked', 'true');
    await page
      .getByRole('navigation', { name: '页面' })
      .getByRole('button', { name: '会话', exact: true })
      .click();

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
