import { test, expect } from '@playwright/test';
import type { Page } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { PROTOCOL_VERSION } from '@cc-desk-tunnel/protocol';
import type { ClaudeVersions, NativeSettings } from '@cc-desk-tunnel/protocol';

const cliValues = (): NativeSettings => ({
  autoCompactEnabled: null,
  autoCompactWindow: 250_000,
  alwaysThinkingEnabled: null,
  showThinkingSummaries: null,
  fastMode: false,
  autoContinueAtUsageLimit: null,
  switchModelsOnFlag: null,
  autoMemoryEnabled: null,
  fileCheckpointingEnabled: null,
  promptCacheTtl: null,
  language: null,
  precomputeCompactionEnabled: null,
  autoDreamEnabled: null,
  subagentPromptCacheTtl: null,
  model: null,
  effortLevel: null,
  fallbackModel: null,
  askUserQuestionTimeout: null,
  bashOutputMaxChars: 45_000,
  attribution: null,
  includeGitInstructions: null,
  enableArtifact: null,
  toolSearch: null,
  todoTools: null,
  denyInsteadOfPrompting: null,
  blockWritesOutsideWorkingDirectories: null,
});

async function cliService(page: Page, selectSession: boolean) {
  const values = cliValues();
  const now = new Date().toISOString();
  const session = {
    id: randomUUID(),
    title: '模型设置',
    projectPath: '/work',
    autoTitle: false,
    permissionMode: 'auto',
    model: null,
    effort: null,
    createdAt: now,
    updatedAt: now,
    activeRun: null,
  };
  const models = [
    ['default', 'Default'],
    ['opus', 'Opus 5.6'],
    ['sonnet', 'Sonnet 5.6'],
    ['haiku', 'Haiku 4.5'],
    ['opus', 'Opus 5.6'],
    ['claude-opus-5-5', 'Opus 5.5'],
  ].map(([value, displayName]) => ({
    value,
    displayName,
    resolvedModel: value === 'opus' ? 'claude-opus-5-6' : undefined,
    description: '',
    supportedEffortLevels: [],
    source: value === 'claude-opus-5-5' ? 'configured' : 'native',
  }));
  const statuses: string[] = [];
  const capabilities = {
    sessionId: session.id,
    runId: randomUUID(),
    sequence: 1,
    createdAt: now,
    payload: { type: 'native.capabilities', account: {}, commands: [], models },
  };
  const updates: unknown[] = [];
  let broadcast!: () => void;
  await page.routeWebSocket('ws://127.0.0.1:18889/ws', (route) => {
    const send = (value: unknown) => route.send(JSON.stringify(value));
    broadcast = () =>
      send({
        type: 'settings.state',
        values: { ...values, model: 'claude-opus-5-6', effortLevel: 'low' },
      });
    route.onMessage((raw) => {
      const message = JSON.parse(String(raw));
      if (message.type === 'device') return;
      if (message.type === 'auth') {
        send({
          type: 'ready',
          protocolVersion: PROTOCOL_VERSION,
          serverDeviceId: '00000000-0000-4000-8000-000000000001',
          version: '0.0.1',
          connectionId: randomUUID(),
          adapter: 'claude-code',
          projects: [],
          sessions: [session],
        });
        return;
      }
      if (message.type === 'session.subscribe')
        send({
          type: 'session.snapshot',
          requestId: message.requestId,
          session,
          mode: 'replace',
          firstSequence: 1,
          lastSequence: 1,
          hasEarlier: false,
          events: [capabilities],
        });
      if (!selectSession && message.type === 'account.status')
        send({ type: 'account.state', loggedIn: true, authMethod: 'oauth_token', login: null });
      if (message.type === 'session.status') {
        statuses.push(message.sessionId);
        if (!selectSession) send({ type: 'session.event', event: capabilities });
      }
      if (message.type === 'settings.update') {
        updates.push(message.values);
        Object.assign(values, message.values);
      }
      if (message.type.startsWith('settings.'))
        send({ type: 'settings.state', requestId: message.requestId, values });
      send({ type: 'response', requestId: message.requestId, ok: true });
    });
  });
  await page.goto('/');
  await page.getByLabel('服务地址', { exact: true }).fill('ws://127.0.0.1:18889/ws');
  await page
    .getByLabel('服务凭据', { exact: true })
    .fill('test-only-settings-token-with-enough-length');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  if (selectSession)
    await page.locator('.session-select').filter({ hasText: session.title }).click();
  await page.getByRole('button', { name: '设置与账号', exact: true }).click();
  await page.getByRole('menuitem', { name: '设置', exact: true }).click();
  return { session, statuses, updates, broadcast };
}

test('CLI settings request models without selecting a session', async ({ page }) => {
  const { session, statuses } = await cliService(page, false);
  const sections = page.getByRole('navigation', { name: '设置分类' });
  await expect(sections).toBeVisible();
  expect(statuses).toEqual([]);
  await sections.getByRole('button', { name: 'CLI 设置', exact: true }).click();
  await expect.poll(() => statuses).toEqual([session.id]);
  await page.getByRole('button', { name: '选择模型' }).click();
  await expect(page.getByRole('option', { name: /Opus 5.6/ })).toBeVisible();
});

test('Claude Code settings load from the service and save each change at once', async ({
  page,
}) => {
  const { updates, broadcast } = await cliService(page, true);
  await page.getByLabel('搜索设置', { exact: true }).fill('推理强度');
  await page
    .getByRole('navigation', { name: '设置分类' })
    .getByRole('button', { name: 'CLI 设置', exact: true })
    .click();
  const panel = page.getByRole('region', { name: 'CLI 设置' });
  await expect(
    panel.getByLabel('自动压缩上下文', { exact: true }).locator('option[value=""]'),
  ).toHaveText('默认（开启）');
  await expect(
    panel.getByLabel('快速模式', { exact: true }).locator('option[value=""]'),
  ).toHaveText('默认（关闭）');
  await expect(
    panel.getByLabel('工具搜索', { exact: true }).locator('option[value=""]'),
  ).toHaveText('默认（自动）');
  await expect(panel.getByLabel('自动压缩窗口', { exact: true })).toHaveValue('250000');
  // A setting that takes more words than its line has a "?" to the part of the help on it.
  await panel.getByRole('button', { name: '快速模式：说明', exact: true }).click();
  await expect(page.locator('.help-article-head h1')).toHaveText('思考、速度与备用模型');
  await expect(page.locator('#help-fast')).toBeInViewport();
  await page.getByRole('button', { name: '后退', exact: true }).click();
  await expect(panel.getByLabel('快速模式', { exact: true })).toHaveValue('false');
  const model = panel.getByLabel('默认模型', { exact: true });
  const effort = panel.getByLabel('默认推理强度', { exact: true });
  broadcast();
  await expect(model).toHaveValue('claude-opus-5-6');
  await expect(effort).toHaveValue('low');
  const choose = panel.getByRole('button', { name: '选择模型' });
  const menu = panel.getByRole('listbox', { name: '选择模型' });
  await choose.click();
  await expect(choose).toHaveAttribute('aria-expanded', 'true');
  await expect(menu.getByRole('option')).toHaveCount(4);
  await expect(menu.getByRole('option', { selected: true })).toContainText('Opus 5.6');
  await menu.getByRole('option', { name: /Opus/ }).click();
  await expect(model).toHaveValue('opus');
  await model.fill('discarded');
  await model.press('Tab');
  await expect(choose).toBeFocused();
  await choose.press('ArrowUp');
  await expect(menu.getByRole('option').last()).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(menu.getByRole('option').first()).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  await expect(model).toHaveValue('opus');
  await expect(choose).toHaveAttribute('aria-expanded', 'false');
  await model.fill(' claude-opus-5-5 ');
  await model.press('Tab');
  await expect(choose).toBeFocused();
  await expect(model).toHaveValue(' claude-opus-5-5 ');
  await choose.press('Tab');
  await expect(model).toHaveValue('claude-opus-5-5');
  expect(await model.evaluate((el) => el.clientWidth)).toBeGreaterThan(150);
  await choose.click();
  await expect(menu.getByRole('option')).toHaveCount(4);
  await expect(menu.getByRole('option')).toContainText([
    '默认模型',
    'Opus 5.6',
    'Sonnet 5.6',
    'Haiku 4.5',
  ]);
  await expect(menu).toBeInViewport({ ratio: 1 });
  await menu.getByRole('option', { name: /Haiku/ }).click({ trial: true });
  await page.keyboard.press('Escape');
  await expect(menu).toBeHidden();
  await page.setViewportSize({ width: 375, height: 667 });
  await choose.click();
  await expect(menu).toBeInViewport({ ratio: 1 });
  await page.keyboard.press('Escape');
  await page.setViewportSize({ width: 1280, height: 900 });
  await model.fill('unfinished');
  await choose.click();
  await menu.getByRole('option', { name: /Sonnet/ }).click();
  await expect(menu).toBeHidden();
  await expect(model).toHaveValue('sonnet');
  await choose.click();
  await expect(menu.getByRole('option', { selected: true })).toContainText('Sonnet 5.6');
  await menu.getByRole('option', { name: '默认模型' }).click();
  await expect(model).toHaveValue('');
  await choose.click();
  await expect(menu.getByRole('option', { selected: true })).toHaveText('默认模型');
  await model.click();
  await expect(menu).toBeHidden();
  await model.fill(' claude-opus-5-5 ');
  await model.press('Enter');
  await expect(model).toHaveValue('claude-opus-5-5');
  await effort.selectOption('xhigh');
  await expect(effort).toHaveValue('xhigh');
  await model.fill('');
  await model.press('Enter');
  await effort.selectOption('');
  await expect(model).toHaveValue('');
  await expect(effort).toHaveValue('');
  await panel.getByLabel('自动压缩窗口', { exact: true }).selectOption('1000000');
  await panel.getByLabel('额度用尽后自动继续', { exact: true }).selectOption('true');
  await panel.getByLabel('快速模式', { exact: true }).selectOption('');
  await panel.getByLabel('回复语言', { exact: true }).fill('chinese');
  await panel.getByLabel('回复语言', { exact: true }).press('Enter');
  // A value set by hand that is not among the choices is still shown.
  await expect(panel.getByLabel('命令输出上限', { exact: true })).toHaveValue('45000');
  await panel.getByLabel('提交与 PR 的署名', { exact: true }).selectOption('false');
  await panel.getByLabel('备用模型', { exact: true }).fill('sonnet， haiku');
  await panel.getByLabel('备用模型', { exact: true }).press('Enter');
  await expect(panel.getByLabel('备用模型', { exact: true })).toHaveValue('sonnet, haiku');
  await panel.getByLabel('提问无人回答时', { exact: true }).selectOption('5m');
  await panel.getByLabel('备用模型', { exact: true }).fill('');
  await panel.getByLabel('备用模型', { exact: true }).press('Enter');
  await expect
    .poll(() => updates)
    .toEqual([
      { model: 'opus' },
      { model: 'claude-opus-5-5' },
      { model: 'sonnet' },
      { model: null },
      { model: 'claude-opus-5-5' },
      { effortLevel: 'xhigh' },
      { model: null },
      { effortLevel: null },
      { autoCompactWindow: 1_000_000 },
      { autoContinueAtUsageLimit: true },
      { fastMode: null },
      { language: 'chinese' },
      { attribution: false },
      { fallbackModel: ['sonnet', 'haiku'] },
      { askUserQuestionTimeout: '5m' },
      { fallbackModel: null },
    ]);
  await expect(panel.getByLabel('自动压缩窗口', { exact: true })).toHaveValue('1000000');
  await page.screenshot({ path: resolve('.local/screenshots/settings.png') });
});

test('a custom Claude Code is installed beside the bundled one and chosen for conversations or terminals', async ({
  page,
}) => {
  let versions: ClaudeVersions = {
    available: true,
    bundled: '2.1.321',
    uses: { chat: 'bundled', terminal: 'bundled' },
    state: 'idle',
  };
  const commands: unknown[] = [];
  await page.routeWebSocket('ws://127.0.0.1:18889/ws', (route) => {
    const send = (value: unknown) => route.send(JSON.stringify(value));
    const state = (requestId?: string) =>
      send({ type: 'claude.versions', ...(requestId && { requestId }), ...versions });
    route.onMessage((raw) => {
      const message = JSON.parse(String(raw));
      if (message.type === 'device') return;
      if (message.type === 'auth') {
        send({
          type: 'ready',
          protocolVersion: PROTOCOL_VERSION,
          serverDeviceId: '00000000-0000-4000-8000-000000000001',
          version: '0.0.1',
          connectionId: randomUUID(),
          adapter: 'claude-code',
          projects: [],
          sessions: [],
        });
        return;
      }
      if (message.type.startsWith('settings.'))
        send({ type: 'settings.state', requestId: message.requestId, values: cliValues() });
      if (message.type.startsWith('claude.versions.')) {
        const { requestId: _id, ...command } = message;
        commands.push(command);
        if (message.type === 'claude.versions.get' && message.check)
          versions = { ...versions, latest: '2.1.337' };
        if (message.type === 'claude.versions.use')
          versions = { ...versions, uses: { ...versions.uses, ...message.uses } };
        if (message.type === 'claude.versions.remove') {
          const { custom: _custom, ...rest } = versions;
          versions = { ...rest, uses: { chat: 'bundled', terminal: 'bundled' } };
        }
        if (message.type === 'claude.versions.install') {
          const target = message.version === 'latest' ? versions.latest! : message.version;
          versions = { ...versions, state: 'installing', target };
          setTimeout(() => {
            const { target: _target, ...rest } = versions;
            versions = { ...rest, state: 'idle', custom: target };
            state();
          }, 400);
        }
        state(message.requestId);
      }
      send({ type: 'response', requestId: message.requestId, ok: true });
    });
  });
  await page.goto('/');
  await page.getByLabel('服务地址', { exact: true }).fill('ws://127.0.0.1:18889/ws');
  await page
    .getByLabel('服务凭据', { exact: true })
    .fill('test-only-settings-token-with-enough-length');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  await page.getByRole('button', { name: '设置与账号', exact: true }).click();
  await page.getByRole('menuitem', { name: '设置', exact: true }).click();
  await page
    .getByRole('navigation', { name: '设置分类' })
    .getByRole('button', { name: 'CLI 设置', exact: true })
    .click();
  const panel = page.getByRole('region', { name: 'CLI 设置' });
  await expect(panel.getByText('npm 上的最新版本是 2.1.337')).toBeVisible();
  await expect(panel.getByText('2.1.321', { exact: true })).toBeVisible();
  await expect(panel.getByText('未安装', { exact: true })).toBeVisible();
  // Nothing to choose until there is a custom version.
  await expect(panel.getByLabel('对话使用', { exact: true })).toBeDisabled();
  await panel.getByRole('button', { name: '安装 2.1.337', exact: true }).click();
  await expect(panel.getByRole('status')).toHaveText('正在安装 2.1.337，需要几分钟');
  await expect(panel.getByText('安装中', { exact: true })).toBeVisible();
  await expect(panel.getByRole('button', { name: '已是最新', exact: true })).toBeDisabled();
  await expect(panel.getByRole('status')).toHaveCount(0);
  await expect(panel.getByText('已安装 2.1.337', { exact: true })).toBeVisible();
  await expect(panel.getByPlaceholder('如 2.1.337')).toBeVisible();
  await panel.getByLabel('对话使用', { exact: true }).selectOption('custom');
  await expect(panel.getByLabel('对话使用', { exact: true })).toHaveValue('custom');
  await expect(panel.getByLabel('终端使用', { exact: true })).toHaveValue('bundled');
  await page.screenshot({ path: resolve('.local/screenshots/claude-versions.png') });
  // A version typed in, which replaces the custom one.
  const typed = panel.getByLabel('安装指定版本', { exact: true });
  await typed.fill('2.1.33');
  await expect(panel.getByRole('button', { name: '安装', exact: true })).toBeEnabled();
  await typed.fill('latest');
  await expect(panel.getByRole('button', { name: '安装', exact: true })).toBeDisabled();
  await typed.fill('2.1.332');
  await typed.press('Enter');
  await expect(panel.getByText('已安装 2.1.332', { exact: true })).toBeVisible();
  await expect(typed).toHaveValue('');
  await panel.getByRole('button', { name: '卸载', exact: true }).click();
  await expect(panel.getByText('未安装', { exact: true })).toBeVisible();
  await expect(panel.getByLabel('对话使用', { exact: true })).toHaveValue('bundled');
  await expect(panel.getByLabel('对话使用', { exact: true })).toBeDisabled();
  // Opening the page looks up the newest version (twice under React's strict mode of the dev server).
  expect(commands[0]).toEqual({ type: 'claude.versions.get', check: true });
  expect(commands.filter((command) => !String(Object(command).type).endsWith('.get'))).toEqual([
    { type: 'claude.versions.install', version: 'latest' },
    { type: 'claude.versions.use', uses: { chat: 'custom' } },
    { type: 'claude.versions.install', version: '2.1.332' },
    { type: 'claude.versions.remove' },
  ]);
});

test('the settings of this computer open from the login page without a connection', async ({
  page,
}) => {
  await page.goto('/');
  await page.getByRole('button', { name: '本机设置', exact: true }).click();
  await expect(page.getByRole('navigation', { name: '设置分类' }).getByRole('button')).toHaveText([
    '常规',
    '外观',
    '通知',
    '快捷键',
  ]);
  await page.getByRole('button', { name: '通知', exact: true }).click();
  await expect(page.getByRole('heading', { name: '通知', level: 1 })).toBeVisible();
  await page.getByRole('button', { name: '返回登录', exact: true }).click();
  await expect(page.getByLabel('服务地址')).toBeVisible();
});

test('the global CLAUDE.md is edited here and saved only over what was read', async ({ page }) => {
  const file = { text: '回复用中文。\n', version: 'v1' };
  const updates: { text: string; version: string }[] = [];
  await page.routeWebSocket('ws://127.0.0.1:18896/ws', (route) => {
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
          connectionId: randomUUID(),
          adapter: 'claude-code',
          projects: [],
          sessions: [],
        });
        return;
      }
      if (message.type === 'instructions.update') {
        updates.push({ text: message.text, version: message.version });
        if (message.version !== file.version) {
          send({
            type: 'response',
            requestId: message.requestId,
            ok: false,
            code: 'instructions_changed',
            message: '全局说明已在别处修改，请重新载入后再改。',
          });
          return;
        }
        Object.assign(file, { text: message.text, version: `v${updates.length + 1}` });
      }
      if (message.type.startsWith('instructions.'))
        send({ type: 'instructions.state', requestId: message.requestId, ...file });
      send({ type: 'response', requestId: message.requestId, ok: true });
    });
  });
  await page.goto('/');
  await page.getByLabel('服务地址', { exact: true }).fill('ws://127.0.0.1:18896/ws');
  await page
    .getByLabel('服务凭据', { exact: true })
    .fill('test-only-instructions-token-with-enough-length');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  await page.getByRole('button', { name: '设置与账号', exact: true }).click();
  await page.getByRole('menuitem', { name: '设置', exact: true }).click();
  await page
    .getByRole('navigation', { name: '设置分类' })
    .getByRole('button', { name: '全局说明', exact: true })
    .click();
  const panel = page.locator('.instructions-card');
  const editor = panel.getByLabel('全局说明', { exact: true });
  const save = panel.getByRole('button', { name: '保存', exact: true });
  await expect(editor).toHaveValue('回复用中文。\n');
  await expect(save).toBeDisabled();
  await editor.fill('回复用中文。\n提交信息用中文。\n');
  await save.click();
  await expect(panel.getByRole('status')).toHaveText('已保存，从下一次运行起生效');
  await expect(save).toBeDisabled();
  expect(updates).toEqual([{ text: '回复用中文。\n提交信息用中文。\n', version: 'v1' }]);
  await page.screenshot({ path: resolve('.local/screenshots/global-instructions.png') });
  // Changed in the terminal meanwhile: the save is refused, and what was typed stays to compare.
  Object.assign(file, { text: '终端里改过\n', version: 'v9' });
  await editor.fill('又改了一句\n');
  await save.click();
  await expect(panel.getByRole('alert')).toContainText('已在别处修改');
  await expect(editor).toHaveValue('又改了一句\n');
  await panel.getByRole('button', { name: '重新载入', exact: true }).click();
  await expect(editor).toHaveValue('终端里改过\n');
  await expect(panel.getByRole('alert')).toHaveCount(0);
});
