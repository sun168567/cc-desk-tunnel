import { test, expect } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { PROTOCOL_VERSION } from '@cc-desk-tunnel/protocol';
import type { Session } from '@cc-desk-tunnel/protocol';
import { createSession, login, send, settled } from './helpers.ts';

test('device quiet: all three entry points, quiet bell recording as read, sanitization and help', async ({
  page,
}) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));

  const now = new Date().toISOString();
  const connectionId = randomUUID();
  const pcTest = { id: '11111111-1111-4111-8111-111111111111', name: '测试机' };
  const pcBuild = { id: '22222222-2222-4222-8222-222222222222', name: '构建机' };
  const pcOld = { id: '33333333-3333-4333-8333-333333333333', name: '旧笔记本' };
  const serverDeviceId = '00000000-0000-4000-8000-000000000001';

  let hereDevice = { id: '44444444-4444-4444-8444-444444444444', name: '办公电脑' };
  let localSession: Session;
  const testSession: Session = {
    id: randomUUID(),
    title: '高频调试任务',
    autoTitle: false,
    projectPath: 'D:\\lab\\debug',
    device: pcTest,
    permissionMode: 'auto',
    model: null,
    effort: null,
    createdAt: now,
    updatedAt: now,
    activeRun: null,
  };
  const mutedTestSession: Session = {
    id: randomUUID(),
    title: '已免打扰任务',
    autoTitle: false,
    projectPath: 'D:\\lab\\debug',
    device: pcTest,
    muted: true,
    permissionMode: 'auto',
    model: null,
    effort: null,
    createdAt: now,
    updatedAt: now,
    activeRun: null,
  };
  const buildSession: Session = {
    id: randomUUID(),
    title: '夜间构建',
    autoTitle: false,
    projectPath: 'D:\\ci\\build',
    device: pcBuild,
    permissionMode: 'auto',
    model: null,
    effort: null,
    createdAt: now,
    updatedAt: now,
    activeRun: null,
  };
  const oldSession: Session = {
    id: randomUUID(),
    title: '历史记录',
    autoTitle: false,
    projectPath: 'D:\\old\\notes',
    device: pcOld,
    permissionMode: 'auto',
    model: null,
    effort: null,
    createdAt: now,
    updatedAt: now,
    activeRun: null,
  };
  const legacySession: Session = {
    id: randomUUID(),
    title: '旧版无设备会话',
    autoTitle: false,
    projectPath: 'D:\\legacy\\app',
    permissionMode: 'auto',
    model: null,
    effort: null,
    createdAt: now,
    updatedAt: now,
    activeRun: null,
  };

  let sendFrame!: (value: unknown) => void;
  await page.routeWebSocket('ws://127.0.0.1:18891/ws', (route) => {
    sendFrame = (value: unknown) => route.send(JSON.stringify(value));
    route.onMessage((raw) => {
      const message = JSON.parse(String(raw));
      if (message.type === 'device') {
        hereDevice = { id: message.id, name: '办公电脑' };
        localSession = {
          id: randomUUID(),
          title: '本机长线任务',
          autoTitle: false,
          projectPath: 'D:\\work\\main',
          device: hereDevice,
          permissionMode: 'auto',
          model: null,
          effort: null,
          createdAt: now,
          updatedAt: now,
          activeRun: null,
        };
        sendFrame({
          type: 'devices',
          devices: [
            { ...hereDevice, ready: true },
            { ...pcTest, ready: true },
            { ...pcBuild, ready: true },
          ],
        });
        sendFrame({ type: 'session.updated', session: localSession });
        return;
      }
      if (message.type === 'auth') {
        sendFrame({
          type: 'ready',
          protocolVersion: PROTOCOL_VERSION,
          serverDeviceId,
          version: '0.0.1',
          connectionId,
          adapter: 'claude-code',
          projects: [
            { device: pcTest, path: 'D:\\lab\\debug', root: randomUUID(), createdAt: now },
            { device: pcBuild, path: 'D:\\ci\\build', root: randomUUID(), createdAt: now },
          ],
          sessions: [testSession, mutedTestSession, buildSession, oldSession, legacySession],
        });
        return;
      }
      if (message.type === 'session.subscribe') {
        const all = [
          ...(localSession ? [localSession] : []),
          testSession,
          mutedTestSession,
          buildSession,
          oldSession,
          legacySession,
        ];
        const found = all.find((item) => item.id === message.sessionId) ?? testSession;
        sendFrame({
          type: 'session.snapshot',
          requestId: message.requestId,
          session: found,
          mode: 'replace',
          firstSequence: 0,
          lastSequence: 0,
          hasEarlier: false,
          events: [],
        });
      }
      sendFrame({ type: 'response', requestId: message.requestId, ok: true });
    });
  });

  // Seed malformed quietDevices before loading to verify read-time sanitization.
  await page.addInitScript(() => {
    if (!sessionStorage.getItem('seeded-quiet-test')) {
      sessionStorage.setItem('seeded-quiet-test', '1');
      localStorage.setItem(
        'proxy-prefs',
        JSON.stringify({
          notify: {
            enabled: true,
            quietDevices: [
              123,
              null,
              '',
              '33333333-3333-4333-8333-333333333333',
              '33333333-3333-4333-8333-333333333333',
            ],
          },
        }),
      );
    }
  });

  await page.goto('/');
  await page.getByLabel('服务地址', { exact: true }).fill('ws://127.0.0.1:18891/ws');
  await page
    .getByLabel('服务凭据', { exact: true })
    .fill('test-only-device-quiet-token-with-length');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  await expect(page.locator('.connection-status')).toContainText('已连接');

  // Entry 1: expand "其他设备", verify sanitized quiet mark on 旧笔记本, and test right-click menu on 测试机.
  await page.getByRole('button', { name: '展开其他设备的会话', exact: true }).click();
  const oldHeading = page.locator('.elsewhere-device').filter({ hasText: '旧笔记本' });
  const oldBell = oldHeading.locator('.device-quiet-mark');
  await expect(oldBell).toBeVisible();
  await expect(oldBell).toHaveAttribute('title', '这里不提醒“旧笔记本”的会话，点击恢复');
  // Clicking the bell mark restores notifications for 旧笔记本.
  await oldBell.click();
  await expect(oldBell).toHaveCount(0);

  // Right-click 测试机 heading row -> silence here, then toggle back and forth via the hover actions button.
  const testHeading = page.locator('.elsewhere-device').filter({ hasText: '测试机' });
  await testHeading.click({ button: 'right' });
  await page.getByRole('menuitem', { name: '这里不提醒', exact: true }).click();
  const testBell = testHeading.locator('.device-quiet-mark');
  await expect(testBell).toBeVisible();
  await expect(testBell).toHaveAttribute('title', '这里不提醒“测试机”的会话，点击恢复');
  await testHeading.hover();
  await testHeading.getByRole('button', { name: '电脑操作 · 测试机', exact: true }).click();
  await page.getByRole('menuitem', { name: '恢复这里提醒', exact: true }).click();
  await expect(testBell).toHaveCount(0);
  await testHeading.hover();
  await testHeading.getByRole('button', { name: '电脑操作 · 测试机', exact: true }).click();
  await page.getByRole('menuitem', { name: '这里不提醒', exact: true }).click();
  await expect(testBell).toBeVisible();

  // Verify localStorage stored the sanitized list with only 测试机.
  expect(
    await page.evaluate(() => JSON.parse(localStorage.getItem('proxy-prefs')!).notify.quietDevices),
  ).toEqual([pcTest.id]);

  // Entry 2: session menu next to Mute.
  // Local session does NOT show device-quiet item.
  const localRow = page.locator('.session-row').filter({ hasText: '本机长线任务' });
  await localRow.click({ button: 'right' });
  await expect(page.getByRole('menuitem', { name: '免打扰', exact: true })).toBeVisible();
  await expect(page.getByRole('menuitem', { name: /这里不提醒|恢复提醒/ })).toHaveCount(0);
  await page.keyboard.press('Escape');

  // Legacy session without device does NOT show device-quiet item.
  const legacyRow = page.locator('.session-row').filter({ hasText: '旧版无设备会话' });
  await legacyRow.click({ button: 'right' });
  await expect(page.getByRole('menuitem', { name: /这里不提醒|恢复提醒/ })).toHaveCount(0);
  await page.keyboard.press('Escape');

  // Session on 测试机 shows "恢复提醒“测试机”的会话" and toggles it back off/on.
  const testRow = page.locator('.session-row').filter({ hasText: '高频调试任务' });
  await testRow.click({ button: 'right' });
  await page.getByRole('menuitem', { name: '恢复提醒“测试机”的会话', exact: true }).click();
  await expect(testBell).toHaveCount(0);
  await testRow.click({ button: 'right' });
  await page.getByRole('menuitem', { name: '这里不提醒“测试机”的会话', exact: true }).click();
  await expect(testBell).toBeVisible();

  // Notifications while window is away:
  await page.evaluate(() => {
    document.hasFocus = () => false;
  });
  const bell = page.getByRole('button', { name: /^通知/ });
  const pushRun = (target: Session, waitingApproval: boolean) => {
    const runId = randomUUID();
    sendFrame({
      type: 'session.updated',
      session: {
        ...target,
        activeRun: {
          id: runId,
          status: waitingApproval ? 'awaiting_approval' : 'running',
          connectionId,
        },
      },
    });
    if (!waitingApproval) {
      sendFrame({
        type: 'session.event',
        event: {
          sessionId: target.id,
          runId,
          sequence: 1,
          createdAt: now,
          payload: { type: 'run.status', status: 'completed', connectionId },
        },
      });
      sendFrame({ type: 'session.updated', session: { ...target, activeRun: null } });
    }
  };

  // 1) Silenced computer 测试机 waits for approval, then finishes -> unread stays 0, bell list records both!
  pushRun(testSession, true);
  pushRun(testSession, false);
  // 2) Muted session on 测试机 finishes -> dropped completely (NOT even in bell list).
  pushRun(mutedTestSession, false);
  // Wait past the 200ms ended() debounce in notifications.ts.
  await page.waitForTimeout(400);
  await expect(bell).toHaveAccessibleName('通知');
  await expect(page.locator('.notice-badge')).toHaveCount(0);

  // Open bell list: quiet device's events are recorded; muted session is absent.
  await bell.click();
  const list = page.getByRole('dialog', { name: '通知' });
  await expect(list.locator('.notice')).toHaveCount(2);
  await expect(list).toContainText('高频调试任务');
  await expect(list).not.toContainText('已免打扰任务');
  await page.keyboard.press('Escape');

  // 3) Other computer 构建机 waits for approval -> unread becomes 1!
  pushRun(buildSession, true);
  await expect(bell).toHaveAccessibleName('通知（1 条未读）');
  await expect(page.locator('.notice-badge')).toHaveText('1');

  // 4) Legacy session without device finishes -> unread becomes 2!
  pushRun(legacySession, false);
  await expect(bell).toHaveAccessibleName('通知（2 条未读）');

  // Mark existing notices read by opening & closing bell.
  await bell.click();
  await page.keyboard.press('Escape');
  await expect(bell).toHaveAccessibleName('通知');

  // 5) Restore 测试机 via clicking its bell mark -> next approval DOES raise unread to 1!
  await testBell.click();
  await expect(testBell).toHaveCount(0);
  pushRun(testSession, true);
  await expect(bell).toHaveAccessibleName('通知（1 条未读）');

  // 6) Silencing a computer marks its existing unread notices as read (without deleting them),
  // while leaving other computers' unread notices untouched; resuming does not restore unread.
  pushRun(buildSession, false);
  await expect(bell).toHaveAccessibleName('通知（2 条未读）');
  await testHeading.click({ button: 'right' });
  await page.getByRole('menuitem', { name: '这里不提醒', exact: true }).click();
  await expect(testBell).toBeVisible();
  // 测试机's unread notice was marked read; 构建机's unread notice remains unread -> 1 unread left.
  await expect(bell).toHaveAccessibleName('通知（1 条未读）');
  await expect(page.locator('.notice-badge')).toHaveText('1');
  // Open bell: both the newly read 测试机 entry and 构建机 entry are still in the list.
  await bell.click();
  await expect(list.locator('.notice').first()).toContainText('夜间构建');
  await expect(list.locator('.notice').nth(1)).toContainText('高频调试任务');
  await page.keyboard.press('Escape');
  await expect(bell).toHaveAccessibleName('通知');
  // Resuming 测试机 leaves existing read entries alone and does not resurrect unread count.
  await testBell.click();
  await expect(testBell).toHaveCount(0);
  await expect(bell).toHaveAccessibleName('通知');

  // Restore focus for settings & help checks.
  await page.evaluate(() => {
    document.hasFocus = () => true;
    window.dispatchEvent(new Event('focus'));
  });

  // Entry 3: Settings -> Notifications.
  await page.getByRole('button', { name: '设置与账号', exact: true }).click();
  await page.getByRole('menuitem', { name: '设置', exact: true }).click();
  await page
    .getByRole('navigation', { name: '设置分类' })
    .getByRole('button', { name: '通知', exact: true })
    .click();

  const heading = page.locator('h2.page-heading', { hasText: '提醒哪些电脑' });
  await expect(heading).toBeVisible();
  await expect(page.getByText(/手机推送插件不受影响/)).toBeVisible();

  const hereSwitch = page.getByRole('switch', {
    name: '这里提醒 办公电脑（这台电脑）',
    exact: true,
  });
  const testSwitch = page.getByRole('switch', { name: '这里提醒 测试机', exact: true });
  const buildSwitch = page.getByRole('switch', { name: '这里提醒 构建机', exact: true });
  const oldSwitch = page.getByRole('switch', { name: '这里提醒 旧笔记本', exact: true });
  await expect(hereSwitch).toBeChecked();
  await expect(testSwitch).toBeChecked();
  await expect(buildSwitch).toBeChecked();
  await expect(oldSwitch).toBeChecked();

  // Can toggle both another computer and this computer.
  await testSwitch.click();
  await hereSwitch.click();
  await expect(testSwitch).not.toBeChecked();
  await expect(hereSwitch).not.toBeChecked();
  expect(
    await page.evaluate(() => JSON.parse(localStorage.getItem('proxy-prefs')!).notify.quietDevices),
  ).toEqual([pcTest.id, hereDevice.id]);
  // Turn this computer back on so 测试机 remains silenced.
  await hereSwitch.click();
  await expect(hereSwitch).toBeChecked();

  // Help link beside "提醒哪些电脑" jumps directly to the new subsection and figure.
  await page.getByRole('button', { name: '提醒哪些电脑：说明', exact: true }).click();
  await expect(page.locator('.help-article-head h1')).toHaveText('后台、通知与断线');
  await expect(page.locator('#help-quiet-devices')).toHaveText('按电脑不提醒');
  await expect(page.locator('.fig-notify .fig-notify-row')).toHaveCount(4);
  await expect(page.locator('.fig-notify')).toContainText('仅记列表，仍推手机');
  await expect(page.locator('.help-article')).toContainText(
    '这里不弹提醒，也不计入未读，通知列表里仍有记录',
  );
  // Inline link jumps back to Settings -> Notifications.
  await page.locator('.help-inline-link', { hasText: '设置 → 通知' }).click();
  await expect(page.locator('.titlebar h1')).toHaveText('通知');
  await expect(testSwitch).not.toBeChecked();

  expect(errors).toEqual([]);
});

test('two live clients: silencing one computer keeps unread at zero while logging in bell list', async ({
  page,
  browser,
  baseURL,
}) => {
  await page.goto('/');
  await login(page);
  const title = await createSession(page, '免提醒实测');

  const context = await browser.newContext({ baseURL });
  const viewer = await context.newPage();
  await viewer.goto('/');
  await login(viewer);

  await viewer.getByRole('button', { name: '展开其他设备的会话', exact: true }).click();
  const row = viewer.locator('.session-row').filter({ hasText: title });
  await expect(row).toBeVisible();

  // Find the heading row above the first client's session and silence it via right-click.
  const headingIndex = await row.evaluate((element) => {
    let above = element.previousElementSibling;
    while (above && !above.classList.contains('elsewhere-device'))
      above = above.previousElementSibling;
    return above ? [...document.querySelectorAll('.elsewhere-device')].indexOf(above) : -1;
  });
  expect(headingIndex).toBeGreaterThanOrEqual(0);
  const deviceHeading = viewer.locator('.elsewhere-device').nth(headingIndex);
  await deviceHeading.click({ button: 'right' });
  await viewer.getByRole('menuitem', { name: '这里不提醒', exact: true }).click();
  const quietMark = deviceHeading.locator('.device-quiet-mark');
  await expect(quietMark).toBeVisible();

  // Put viewer out of focus and run a tool approval + finish on the first client.
  await viewer.evaluate(() => {
    document.hasFocus = () => false;
  });
  await send(page, '跑调试', 'tool');
  await page.getByRole('button', { name: '允许', exact: true }).click();
  await settled(page);

  // Viewer unread count stays 0, yet bell dialog logged both events!
  const bell = viewer.getByRole('button', { name: /^通知/ });
  await viewer.waitForTimeout(400);
  await expect(bell).toHaveAccessibleName('通知');
  await expect(viewer.locator('.notice-badge')).toHaveCount(0);
  await bell.click();
  const dialog = viewer.getByRole('dialog', { name: '通知' });
  await expect(dialog.locator('.notice')).toHaveCount(2);
  await expect(dialog).toContainText(title);
  await viewer.keyboard.press('Escape');

  // Resume notifications by clicking the crossed-out bell mark.
  await quietMark.click();
  await expect(quietMark).toHaveCount(0);

  // Next run raises unread notices again.
  await send(page, '再次运行');
  await settled(page);
  await expect(bell).toHaveAccessibleName('通知（1 条未读）');

  await context.close();
});
