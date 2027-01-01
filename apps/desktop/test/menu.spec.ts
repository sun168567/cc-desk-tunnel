import { test, expect } from '@playwright/test';
import type { Page } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { PROTOCOL_VERSION } from '@cc-desk-tunnel/protocol';
import type { Session } from '@cc-desk-tunnel/protocol';

const other = { id: randomUUID(), name: '另一台电脑' };

// A session of another connected computer, or of this one (`here`), whose menu leads to that computer's projects.
async function open(page: Page, here = false, more: Partial<Session> = {}) {
  const now = new Date().toISOString();
  const projects = ['甲', '乙', '丙'].map((name) => ({
    device: other,
    path: `D:\\工作\\${name}`,
    root: randomUUID(),
    createdAt: now,
  }));
  const session: Session = {
    id: randomUUID(),
    title: '菜单',
    autoTitle: false,
    projectPath: projects[0]!.path,
    ...(here ? {} : { device: other }),
    permissionMode: 'auto',
    model: null,
    effort: null,
    createdAt: now,
    updatedAt: now,
    activeRun: null,
    ...more,
  };
  const sent: { type: string; projectPath?: string; deviceId?: string; paths?: string[] }[] = [];
  await page.routeWebSocket('ws://127.0.0.1:18892/ws', (route) => {
    const reply = (value: unknown) => route.send(JSON.stringify(value));
    route.onMessage((raw) => {
      const message = JSON.parse(String(raw));
      sent.push(message);
      if (message.type === 'device')
        return reply({ type: 'devices', devices: [{ ...other, ready: true }] });
      if (message.type === 'auth')
        return reply({
          type: 'ready',
          protocolVersion: PROTOCOL_VERSION,
          serverDeviceId: '00000000-0000-4000-8000-000000000001',
          version: '0.0.1',
          connectionId: randomUUID(),
          adapter: 'claude-code',
          projects,
          sessions: [session],
        });
      if (message.type === 'session.subscribe')
        reply({
          type: 'session.snapshot',
          requestId: message.requestId,
          session,
          mode: 'replace',
          firstSequence: 0,
          lastSequence: 0,
          hasEarlier: false,
          events: [],
        });
      if (message.type === 'session.pin') {
        session.pinned = message.pinned;
        reply({ type: 'session.updated', session });
      }
      reply({ type: 'response', requestId: message.requestId, ok: true });
    });
  });
  await page.goto('/');
  await page.getByLabel('服务地址', { exact: true }).fill('ws://127.0.0.1:18892/ws');
  await page
    .getByLabel('服务凭据', { exact: true })
    .fill('test-only-menu-token-with-enough-length');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  const expand = page.getByRole('button', { name: '展开会话列表', exact: true });
  if (await expand.isVisible()) await expand.click();
  if (!here) await page.getByRole('button', { name: '展开其他设备的会话', exact: true }).click();
  await page.locator('.session-row').click({ button: 'right', position: { x: 60, y: 16 } });
  return sent;
}
const item = (page: Page, name: string) => page.getByRole('menuitem', { name, exact: true });
const submenu = (page: Page) => page.getByRole('menu', { name: '移到项目', exact: true });
const middle = async (page: Page, name: string) => {
  const box = (await item(page, name).boundingBox())!;
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
};

test('a submenu opens beside its item under a resting pointer and stays on the way to it', async ({
  page,
}) => {
  const sent = await open(page);
  const { x, y } = await middle(page, '移到项目');
  await page.mouse.move(x, y);
  await expect(submenu(page)).toBeVisible();
  await expect(item(page, '移到项目')).toHaveAttribute('aria-expanded', 'true');
  // Straight to its last entry, over the items below.
  const last = (await item(page, '其他文件夹…').boundingBox())!;
  await page.mouse.move(last.x + 20, last.y + last.height / 2, { steps: 20 });
  await expect(submenu(page)).toBeVisible();
  // Back in the menu, another item closes it.
  const pin = await middle(page, '置顶');
  await page.mouse.move(pin.x, pin.y);
  await expect(submenu(page)).toHaveCount(0);
  // A press opens it at once and leaves it open.
  await item(page, '移到项目').click();
  await page.getByRole('menuitemradio', { name: '乙', exact: true }).click();
  await expect(page.getByRole('menu')).toHaveCount(0);
  await expect
    .poll(() => sent.find((message) => message.type === 'session.move')?.projectPath)
    .toBe('D:\\工作\\乙');
});

test('the projects a session can move to stand under their computer, with the folder on hover', async ({
  page,
}) => {
  await open(page);
  await item(page, '移到项目').click();
  await expect(submenu(page)).toHaveText('另一台电脑甲乙丙其他文件夹…');
  await expect(submenu(page).locator('hr')).toHaveCount(1);
  await expect(page.getByRole('menuitemradio', { name: '甲', exact: true })).toHaveAttribute(
    'title',
    'D:\\工作\\甲',
  );
});

test('a project of another computer is dragged to another place among that computer’s', async ({
  page,
}) => {
  const sent = await open(page);
  await page.keyboard.press('Escape');
  const rows = page.locator('.elsewhere-project');
  await expect(rows).toContainText(['甲', '乙', '丙']);
  await rows.nth(2).dragTo(rows.nth(0), { targetPosition: { x: 60, y: 3 } });
  await expect(rows).toContainText(['丙', '甲', '乙']);
  expect(sent.find((message) => message.type === 'project.order')).toMatchObject({
    deviceId: other.id,
    paths: ['D:\\工作\\丙', 'D:\\工作\\甲', 'D:\\工作\\乙'],
  });
});

test('the keyboard goes into a submenu and back out one level at a time', async ({ page }) => {
  await open(page);
  await item(page, '移到项目').focus();
  await page.keyboard.press('ArrowRight');
  await expect(page.getByRole('menuitemradio', { name: '甲', exact: true })).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(page.getByRole('menuitemradio', { name: '乙', exact: true })).toBeFocused();
  await page.keyboard.press('ArrowLeft');
  await expect(submenu(page)).toHaveCount(0);
  await expect(item(page, '移到项目')).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('menuitemradio', { name: '甲', exact: true })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(item(page, '移到项目')).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('menu')).toHaveCount(0);
});

test('a submenu opens on the other side and further up where there is no room', async ({
  page,
}) => {
  await page.setViewportSize({ width: 710, height: 460 });
  await open(page);
  // The menu at the right edge of the window.
  await page.keyboard.press('Escape');
  await page.evaluate(() => {
    const row = document.querySelector('.session-row')!;
    row.dispatchEvent(
      new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 700, clientY: 60 }),
    );
  });
  const first = page.getByRole('menu').first();
  await item(page, '移到项目').click();
  const [menu, sub] = [(await first.boundingBox())!, (await submenu(page).boundingBox())!];
  expect(sub.x).toBeGreaterThanOrEqual(8);
  expect(sub.x + sub.width).toBeLessThanOrEqual(menu.x + 4);
  expect(sub.y).toBeGreaterThanOrEqual(8);
  expect(sub.y + sub.height).toBeLessThanOrEqual(452);
});

test('a menu by the message box stays with its button as a phone’s keyboard goes', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 544 });
  await open(page, true);
  await page.keyboard.press('Escape');
  // Escape put the drawer away as well.
  await page.getByRole('button', { name: '展开会话列表', exact: true }).click();
  await page.locator('.session-select').click();
  const chip = page.getByRole('button', { name: '会话所在的项目', exact: true });
  await chip.click();
  const menu = page.getByRole('menu');
  const gap = async () => {
    const box = (await menu.boundingBox())!;
    return Math.round((await chip.boundingBox())!.y - box.y - box.height);
  };
  const before = await gap();
  await page.setViewportSize({ width: 390, height: 844 });
  await expect.poll(gap).toBe(before);
  await page.setViewportSize({ width: 600, height: 844 });
  await expect(menu).toHaveCount(0);
});

test('a session of another computer is pinned on top, and marked with its computer', async ({
  page,
}) => {
  await open(page);
  await item(page, '置顶').click();
  const row = page.locator('.list-heading:text-is("置顶") + .session-row');
  await expect(row).toContainText('菜单');
  await expect(row.getByRole('img', { name: '设备 · 另一台电脑', exact: true })).toBeVisible();
  // Its computer's list has it no more, and has it again once it is unpinned.
  await expect(page.locator('.session-row')).toHaveCount(1);
  await expect(page.locator('.elsewhere-device')).toHaveCount(1);
  await row.click({ button: 'right', position: { x: 60, y: 16 } });
  await item(page, '取消置顶').click();
  await expect(row).toHaveCount(0);
  await expect(page.locator('.elsewhere-project + .session-row')).toHaveCount(1);
  await expect(page.locator('.session-row').getByRole('img')).toHaveCount(0);
});

// Before the service kept the pins, each computer kept its own.
for (const [what, pinned] of [
  ['nobody decided on', undefined],
  ['unpinned meanwhile', false],
] as const)
  test(`this computer’s own pins go to the service once: one ${what}`, async ({ page }) => {
    const id = randomUUID();
    const elsewhere = randomUUID();
    await page.addInitScript(
      (ids) => {
        localStorage.setItem('proxy-prefs', JSON.stringify({ pinnedSessions: ids }));
      },
      [id, elsewhere],
    );
    const sent = await open(page, false, { id, ...(pinned === undefined ? {} : { pinned }) });
    const kept = () =>
      page.evaluate(() => JSON.parse(localStorage.getItem('proxy-prefs')!).pinnedSessions);
    // One of another service waits for that service.
    await expect.poll(kept).toEqual([elsewhere]);
    expect(sent.filter((message) => message.type === 'session.pin')).toHaveLength(
      pinned === undefined ? 1 : 0,
    );
    await expect(page.locator('.list-heading:text-is("置顶") + .session-row')).toHaveCount(
      pinned === undefined ? 1 : 0,
    );
  });

test('a session that waits for the user has another sign than one at work, in its folded project too', async ({
  page,
}) => {
  const activeRun = {
    id: randomUUID(),
    connectionId: randomUUID(),
    status: 'awaiting_approval' as const,
    waiting: 'question' as const,
  };
  await open(page, false, { activeRun });
  await page.keyboard.press('Escape');
  const list = page.locator('.session-list');
  await expect(page.locator('.session-row .waiting-sign')).toBeVisible();
  await expect(list.locator('.running-dot')).toHaveCount(0);
  await page.locator('.project-toggle[aria-expanded="true"]').filter({ hasText: '甲' }).click();
  await expect(page.locator('.session-row .waiting-sign')).toHaveCount(0);
  await expect(page.locator('.project-toggle .waiting-sign')).toBeVisible();
});

test('a terminal open at rest is a quiet sign beside the time of the session', async ({ page }) => {
  const activeRun = {
    id: randomUUID(),
    connectionId: randomUUID(),
    status: 'running' as const,
    surface: 'terminal' as const,
    activity: 'idle' as const,
  };
  await open(page, false, { activeRun, updatedAt: new Date(Date.now() - 300_000).toISOString() });
  const row = page.locator('.session-row');
  await expect(row.getByRole('img', { name: '终端打开中' })).toBeVisible();
  await expect(row.locator('small')).toHaveText('5 分钟');
  await expect(row.locator('.running-dot')).toHaveCount(0);
});

test('pointing at a row of the sidebar moves nothing in it', async ({ page }) => {
  await open(page);
  await page.keyboard.press('Escape');
  const places = () =>
    page
      .locator('.session-row strong, .elsewhere-device .project-toggle > span, .device-state')
      .evaluateAll((all) => all.map((one) => [one.getBoundingClientRect().x, one.clientWidth]));
  const row = page.locator('.session-row');
  const more = row.getByRole('button', { name: '会话操作', exact: true });
  await page.mouse.move(900, 300);
  await expect(more).toHaveCSS('opacity', '0');
  const before = await places();
  await row.hover({ position: { x: 60, y: 16 } });
  await expect(more).toHaveCSS('opacity', '1');
  expect(await places()).toEqual(before);
  await page.locator('.elsewhere-device').hover();
  expect(await places()).toEqual(before);
  // Clicked and left, the row shows its time again; reached with the keys, its button.
  await row.click({ position: { x: 60, y: 16 } });
  await page.mouse.move(900, 300);
  await expect(more).toHaveCSS('opacity', '0');
  await row.locator('.session-select').focus();
  await page.keyboard.press('Tab');
  await expect(more).toBeFocused();
  await expect(more).toHaveCSS('opacity', '1');
});

test('the card of a row at the bottom of the window stays inside it', async ({ page }) => {
  await open(page);
  await page.keyboard.press('Escape');
  const row = page.locator('.session-row');
  const { y } = (await row.boundingBox())!;
  await page.setViewportSize({ width: 1280, height: Math.ceil(y) + 36 });
  await page.mouse.move(900, 100);
  await row.hover({ position: { x: 60, y: 16 } });
  const box = (await page.locator('.session-card').boundingBox())!;
  expect(box.y + box.height).toBeLessThanOrEqual(Math.ceil(y) + 28);
});

test('in a narrow window a submenu takes the place of the menu, with a way back', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await open(page);
  await item(page, '移到项目').click();
  await expect(page.getByRole('menu')).toHaveCount(1);
  await expect(page.getByRole('menuitemradio')).toHaveText(['甲', '乙', '丙']);
  const box = (await submenu(page).boundingBox())!;
  expect(box.x + box.width).toBeLessThanOrEqual(382);
  await item(page, '返回 · 移到项目').click();
  await expect(page.getByRole('menuitemradio')).toHaveCount(0);
  await expect(item(page, '移到项目')).toBeFocused();
});
