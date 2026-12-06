import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { PROTOCOL_VERSION } from '@cc-desk-tunnel/protocol';
import type { Phrase } from '@cc-desk-tunnel/protocol';
import { createI18n, wordsText } from '@cc-desk-tunnel/i18n';

const zh = createI18n('zh-CN').t;

type McpIpcController = {
  load: (url: string) => unknown;
  save: (url: string, name: string, server: unknown) => unknown;
  previewJson: (text: string, singleName?: string) => unknown;
  importJson: (url: string, text: string, singleName?: string) => unknown;
  setOpen: (url: string, name: string, open: boolean) => boolean;
  remove: (name: string) => boolean;
  dispose: () => void;
};

async function loadMcpModules() {
  const ipcUrl = pathToFileURL(resolve('apps/desktop/electron/mcp-ipc.mjs')).href;
  const configUrl = pathToFileURL(resolve('apps/desktop/electron/mcp-config.mjs')).href;
  const [{ createMcpIpc }, { mcpFile }] = (await Promise.all([
    import(ipcUrl),
    import(configUrl),
  ])) as [
    { createMcpIpc: (options: unknown) => McpIpcController },
    { mcpFile: (base: string) => string },
  ];
  return { createMcpIpc, mcpFile };
}

// Translates main-process localized failures the same way `electron/main.cjs` `handle()` does.
function invokeIpc<T>(fn: () => T): T {
  try {
    return fn();
  } catch (error) {
    const phrase = (error as { phrase?: Phrase })?.phrase;
    if (phrase) throw new Error(wordsText(zh, phrase));
    throw error;
  }
}

// Mounts the real `SettingsPage` backed by a real Node `createMcpIpc` on a temp directory so tests
// exercise the full desktop MCP UI + IPC redaction + `mcp-config.mjs` persistence stack.
async function mountDesktopMcpSettings(
  page: Page,
  liveStatuses: Record<string, { state: string; tools?: number; error?: string }>,
) {
  const { createMcpIpc, mcpFile } = await loadMcpModules();
  const base = mkdtempSync(resolve(tmpdir(), 'ccdt-mcp-ui-'));
  const hubListeners = new Set<() => void>();
  const mockHub = {
    getStatuses() {
      return Object.entries(liveStatuses).map(([name, info]) => ({
        name,
        enabled: true,
        ...info,
      }));
    },
    subscribe(listener: () => void) {
      hubListeners.add(listener);
      return () => hubListeners.delete(listener);
    },
    reload() {},
  };

  let notifyBrowser = () => {};
  const ipc = createMcpIpc({
    base,
    getHub: () => mockHub,
    onChanged: () => notifyBrowser(),
    notifyDebounceMs: 0,
  });

  await page.exposeFunction('__mcpLoad', (url: string) => invokeIpc(() => ipc.load(url)));
  await page.exposeFunction('__mcpSave', (url: string, name: string, server: unknown) =>
    invokeIpc(() => ipc.save(url, name, server)),
  );
  await page.exposeFunction('__mcpPreview', (text: string, singleName?: string) =>
    invokeIpc(() => ipc.previewJson(text, singleName)),
  );
  await page.exposeFunction('__mcpImport', (url: string, text: string, singleName?: string) =>
    invokeIpc(() => ipc.importJson(url, text, singleName)),
  );
  await page.exposeFunction('__mcpEnable', (url: string, name: string, open: boolean) =>
    invokeIpc(() => ipc.setOpen(url, name, open)),
  );
  await page.exposeFunction('__mcpRemove', (name: string) => invokeIpc(() => ipc.remove(name)));

  const wsUrl = 'ws://127.0.0.1:18896/ws';
  const selfDeviceId = '11111111-1111-4111-8111-111111111111';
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
          version: '0.3.24',
          connectionId: randomUUID(),
          adapter: 'claude-code',
          projects: [],
          sessions: [],
        });
        send({
          type: 'devices',
          devices: [
            {
              id: selfDeviceId,
              name: 'DESKTOP-UUD4BTT',
              platform: 'win32',
              ready: true,
              mcps: [
                {
                  name: 'playwright',
                  transport: 'stdio',
                  state: 'ready',
                  tools: 6,
                  ccName: 'desktop-uud4btt-playwright',
                },
              ],
            },
          ],
        });
        return;
      }
      if (message.requestId) send({ type: 'response', requestId: message.requestId, ok: true });
    });
  });

  await page.goto('/');
  await page.getByLabel('服务地址', { exact: true }).fill(wsUrl);
  await page.getByLabel('服务凭据', { exact: true }).fill('test-only-mcp-ui-token-with-length');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  await expect(page.getByRole('button', { name: '设置与账号', exact: true })).toBeVisible();

  await page.evaluate(() => {
    const listeners = new Set<() => void>();
    const failListeners = new Set<(info: { name: string; error?: string }) => void>();
    const notifyClickListeners = new Set<
      (sessionId: string | null, settingsSection?: string | null) => void
    >();
    const emit = () => {
      for (const listener of listeners) listener();
    };
    const w = window as unknown as Record<string, (...args: unknown[]) => Promise<unknown>> & {
      __mcpEmit?: () => void;
      __mcpEmitFailed?: (info: { name: string; error?: string }) => void;
      __notifyClick?: (sessionId: string | null, settingsSection?: string | null) => void;
      __notified?: unknown[];
      desktop?: unknown;
    };
    w.__mcpEmit = emit;
    w.__mcpEmitFailed = (info) => {
      for (const listener of failListeners) listener(info);
    };
    w.__notifyClick = (sessionId, settingsSection = null) => {
      for (const listener of notifyClickListeners) listener(sessionId, settingsSection);
    };
    w.__notified = [];
    w.desktop = {
      platform: 'win32',
      boot: { launcher: false },
      windowSettings: async () => ({ closeToTray: true }),
      setWindowSettings: async () => {},
      notify: async (notice: unknown) => {
        w.__notified?.push(notice);
      },
      onNotifyClicked: (
        callback: (sessionId: string | null, settingsSection?: string | null) => void,
      ) => {
        notifyClickListeners.add(callback);
        return () => notifyClickListeners.delete(callback);
      },
      onSharedChanged: () => () => {},
      onSchedulesChanged: () => () => {},
      onUpdateProgress: () => () => {},
      onServiceUpgrade: () => () => {},
      saveDrafts: async () => {},
      loadDrafts: async () => ({}),
      saveShared: async () => {},
      setBusy: async () => {},
      accounts: async () => [],
      device: async () => ({
        id: '11111111-1111-4111-8111-111111111111',
        name: 'DESKTOP-UUD4BTT',
      }),
      workspaceRoots: async () => [],
      version: async () => '0.3.24',
      forwards: {
        load: async () => ({ enabled: false, forwards: [] }),
        enable: async () => {},
        save: async () => ({}),
        remove: async () => false,
        onChanged: () => () => {},
      },
      mcp: {
        load: (url: string) => w.__mcpLoad(url),
        save: (url: string, name: string, server: unknown) => w.__mcpSave(url, name, server),
        previewJson: (text: string, singleName?: string) => w.__mcpPreview(text, singleName),
        importJson: (url: string, text: string, singleName?: string) =>
          w.__mcpImport(url, text, singleName),
        setOpen: (url: string, name: string, open: boolean) => w.__mcpEnable(url, name, open),
        remove: (name: string) => w.__mcpRemove(name),
        onChanged: (callback: () => void) => {
          listeners.add(callback);
          return () => listeners.delete(callback);
        },
        onFailed: (callback: (info: { name: string; error?: string }) => void) => {
          failListeners.add(callback);
          return () => failListeners.delete(callback);
        },
      },
    };
  });

  await page.getByRole('button', { name: '设置与账号', exact: true }).click();
  await page.getByRole('menuitem', { name: '设置', exact: true }).click();
  await page
    .getByRole('navigation', { name: '设置分类' })
    .getByRole('button', { name: 'MCP（这台电脑）', exact: true })
    .click();

  notifyBrowser = () => {
    void page
      .evaluate(() => (window as unknown as { __mcpEmit?: () => void }).__mcpEmit?.())
      .catch(() => {});
  };

  return {
    base,
    configFile: mcpFile(base),
    pushHubUpdate() {
      for (const listener of hubListeners) listener();
    },
    dispose() {
      ipc.dispose();
      rmSync(base, { recursive: true, force: true });
    },
  };
}

test('desktop MCP settings: add stdio/URL/JSON, live status, toggle, remove, and redact secrets', async ({
  page,
}) => {
  const liveStatuses: Record<string, { state: string; tools?: number; error?: string }> = {
    playwright: { state: 'ready', tools: 6 },
    figma: {
      state: 'error',
      error: 'POST https://admin:url-secret-888@figma.local/sse?token=query-secret-777 failed: 401',
    },
    docs: { state: 'connecting' },
  };
  const fixture = await mountDesktopMcpSettings(page, liveStatuses);
  try {
    // Listed right after Port forwarding under This computer.
    const navButtons = page.getByRole('navigation', { name: '设置分类' }).getByRole('button');
    const navTexts = await navButtons.allTextContents();
    expect(navTexts.indexOf('MCP（这台电脑）')).toBe(navTexts.indexOf('端口转发') + 1);

    const region = page.getByRole('region', { name: 'MCP（这台电脑）' });
    await expect(region.getByRole('heading', { name: 'MCP（这台电脑）', level: 1 })).toBeVisible();
    await expect(region.getByText('还没有配置 MCP。')).toBeVisible();
    // No placeholder for importing from other tools.
    await expect(region.getByText(/导入其他|从其他工具|Cursor|Claude Desktop/)).toHaveCount(0);

    // 1. Add dialog defaults to Paste JSON with 4 transport tabs, format-only hints, and "?" -> #kinds.
    await page.getByRole('button', { name: '添加 MCP', exact: true }).click();
    const dialog = page.getByRole('dialog');
    const tabs = dialog.getByRole('tab');
    await expect(tabs).toHaveText(['粘贴 JSON', 'stdio', 'Streamable HTTP', 'SSE']);
    await expect(dialog.getByRole('tab', { name: '粘贴 JSON', exact: true })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    await expect(dialog.getByLabel('JSON 配置', { exact: false })).toHaveAttribute(
      'placeholder',
      '{ "mcpServers": { … } }',
    );
    await dialog.getByRole('button', { name: '说明', exact: true }).click();
    await expect(dialog).toHaveCount(0);
    await expect(page.locator('.help-article-head h1')).toHaveText('电脑上的 MCP');
    await expect(page.locator('#help-kinds')).toHaveText('添加时选哪种');
    await expect(page.locator('#help-kinds')).toBeInViewport();
    await expect(page.locator('#help-where')).toHaveText('两种放法');
    await page.getByRole('button', { name: '打开 MCP 设置', exact: true }).click();
    await expect(region.getByRole('heading', { name: 'MCP（这台电脑）', level: 1 })).toBeVisible();

    // 2. Add stdio server with single launch command, auto-filled name, collapsed More options, and secret env var.
    await page.getByRole('button', { name: '添加 MCP', exact: true }).click();
    await dialog.getByRole('tab', { name: 'stdio', exact: true }).click();
    // Name rule is hidden until invalid input; working directory is collapsed inside "More options".
    await expect(dialog.getByText(/不含 __/)).toHaveCount(0);
    await expect(dialog.getByLabel('工作目录（可选）', { exact: true })).not.toBeVisible();
    await dialog.locator('.mcp-more > summary').click();
    await expect(dialog.getByLabel('工作目录（可选）', { exact: true })).toBeVisible();
    await expect(dialog.getByLabel('环境变量（可选）', { exact: false })).toHaveAttribute(
      'placeholder',
      'KEY=VALUE',
    );
    await dialog.getByLabel('启动命令', { exact: true }).fill('npx -y @playwright/mcp@latest');
    await expect(dialog.getByLabel('名称', { exact: true })).toHaveValue('playwright');
    // User edits to the name are preserved on subsequent command edits.
    await dialog.getByLabel('名称', { exact: true }).fill('pw-custom');
    await dialog
      .getByLabel('启动命令', { exact: true })
      .fill('npx -y @playwright/mcp@latest --headless');
    await expect(dialog.getByLabel('名称', { exact: true })).toHaveValue('pw-custom');
    await dialog.getByLabel('名称', { exact: true }).fill('');
    await dialog.getByLabel('启动命令', { exact: true }).fill('npx -y @playwright/mcp@latest');
    await expect(dialog.getByLabel('名称', { exact: true })).toHaveValue('playwright');
    await dialog
      .getByLabel('环境变量（可选）', { exact: false })
      .fill('API_KEY=ultra-secret-env-999');
    await dialog.getByRole('button', { name: '添加', exact: true }).click();

    await expect(dialog).toHaveCount(0);
    await expect(page.locator('.mcp-row', { hasText: 'playwright' })).toBeVisible();
    await expect(page.locator('.mcp-row', { hasText: 'playwright' })).toContainText('stdio');
    await expect(page.locator('.mcp-row', { hasText: 'playwright' })).toContainText(
      'npx -y @playwright/mcp@latest',
    );
    await expect(page.locator('.mcp-row', { hasText: 'playwright' })).toContainText(
      '环境变量：API_KEY',
    );
    await expect(page.locator('.mcp-row', { hasText: 'playwright' })).toContainText(
      '在 Claude 里：desktop-uud4btt-playwright',
    );
    await expect(page.locator('.mcp-row', { hasText: 'playwright' })).toContainText(
      '已连接 · 6 个工具',
    );

    // 3. Streamable HTTP and SSE have separate tabs with URL auto-fill and format-only header hints.
    await page.getByRole('button', { name: '添加 MCP', exact: true }).click();
    await dialog.getByRole('tab', { name: 'Streamable HTTP', exact: true }).click();
    await expect(dialog.getByRole('radiogroup')).toHaveCount(0);
    await dialog.getByLabel('地址', { exact: true }).fill('https://mcp.linear.app/mcp');
    await expect(dialog.getByLabel('名称', { exact: true })).toHaveValue('linear');
    await dialog.getByRole('tab', { name: 'SSE', exact: true }).click();
    await expect(dialog.getByLabel('请求头（可选）', { exact: false })).toHaveAttribute(
      'placeholder',
      '名称: 值',
    );
    await dialog
      .getByLabel('地址', { exact: true })
      .fill('https://admin:url-secret-888@figma.local/sse?token=query-secret-777');
    await expect(dialog.getByLabel('名称', { exact: true })).toHaveValue('figma');
    await dialog
      .getByLabel('请求头（可选）', { exact: false })
      .fill('Authorization: Bearer header-secret-666');
    await dialog.getByRole('button', { name: '添加', exact: true }).click();

    await expect(dialog).toHaveCount(0);
    const figmaRow = page.locator('.mcp-row', { hasText: 'figma' });
    await expect(figmaRow).toBeVisible();
    await expect(figmaRow).toContainText('SSE');
    await expect(figmaRow).toContainText('https://***@figma.local/sse?token=***');
    await expect(figmaRow).toContainText('请求头：Authorization');
    await expect(figmaRow).toContainText('连接失败');
    // Not yet reported in server `devices[].mcps` -> Claude name is omitted.
    await expect(figmaRow).not.toContainText('在 Claude 里：');

    // 4. Paste JSON (default tab) with live preview (valid entry + skipped invalid name) and secret header.
    await page.getByRole('button', { name: '添加 MCP', exact: true }).click();
    await dialog.getByLabel('JSON 配置', { exact: false }).fill(
      JSON.stringify({
        mcpServers: {
          docs: {
            type: 'http',
            url: 'https://docs.example.com/mcp',
            headers: { 'X-Api-Key': 'json-secret-555' },
          },
          bad__name: { command: 'node' },
        },
      }),
    );
    await expect(dialog.locator('.mcp-preview')).toContainText('docs');
    await expect(dialog.locator('.mcp-preview')).toContainText('Streamable HTTP');
    await expect(dialog.locator('.mcp-preview')).toContainText('请求头：X-Api-Key');
    await expect(dialog.locator('.mcp-preview')).toContainText('bad__name: 名称无效');
    await expect(dialog.locator('.mcp-preview')).not.toContainText('json-secret-555');
    await dialog.getByRole('button', { name: '添加', exact: true }).click();

    await expect(dialog).toHaveCount(0);
    const docsRow = page.locator('.mcp-row', { hasText: 'docs' });
    await expect(docsRow).toBeVisible();
    await expect(docsRow).toContainText('Streamable HTTP');
    await expect(docsRow).toContainText('连接中');

    // Verify zero secrets exist anywhere in the rendered page DOM, while disk holds real secrets.
    const bodyHtml = await page.evaluate(() => document.body.innerHTML);
    for (const secret of [
      'ultra-secret-env-999',
      'url-secret-888',
      'query-secret-777',
      'header-secret-666',
      'json-secret-555',
    ]) {
      expect(bodyHtml).not.toContain(secret);
    }
    const saved = JSON.parse(readFileSync(fixture.configFile, 'utf8'));
    expect(saved.mcpServers.playwright.env.API_KEY).toBe('ultra-secret-env-999');
    expect(saved.mcpServers.figma.headers.Authorization).toBe('Bearer header-secret-666');
    expect(saved.mcpServers.docs.headers['X-Api-Key']).toBe('json-secret-555');
    // What the window adds is for its service alone, however it was added.
    const service = saved.mcpServers.playwright.services;
    expect(service).toHaveLength(1);
    expect(saved.mcpServers.figma.services).toEqual(service);
    expect(saved.mcpServers.docs.services).toEqual(service);
    await expect(page.locator('.mcp-services')).toHaveCount(0);

    // 4. Toggle playwright off and back on for this window's service.
    const toggle = page.getByRole('switch', { name: '在这个服务端启用 playwright', exact: true });
    await expect(toggle).toHaveAttribute('aria-checked', 'true');
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-checked', 'false');
    await expect(page.locator('.mcp-row', { hasText: 'playwright' })).toContainText('已停用');
    expect(
      JSON.parse(readFileSync(fixture.configFile, 'utf8')).mcpServers.playwright.services,
    ).toEqual([]);
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-checked', 'true');
    expect(
      JSON.parse(readFileSync(fixture.configFile, 'utf8')).mcpServers.playwright.services,
    ).toEqual(service);
    await expect(page.locator('.mcp-row', { hasText: 'playwright' })).toContainText(
      '在 Claude 里：desktop-uud4btt-playwright',
    );
    await expect(page.locator('.mcp-row', { hasText: 'playwright' })).toContainText(
      '已连接 · 6 个工具',
    );

    // 5. Remove figma.
    await page.getByRole('button', { name: '删除 figma', exact: true }).click();
    await expect(page.locator('.mcp-row', { hasText: 'figma' })).toHaveCount(0);
    expect(JSON.parse(readFileSync(fixture.configFile, 'utf8')).mcpServers.figma).toBeUndefined();

    // 7. Reject invalid server name with `__` and show the naming rule only when invalid.
    await page.getByRole('button', { name: '添加 MCP', exact: true }).click();
    await dialog.getByRole('tab', { name: 'stdio', exact: true }).click();
    await expect(dialog.getByRole('alert')).toHaveCount(0);
    await dialog.getByLabel('启动命令', { exact: true }).fill('node server.js');
    await dialog.getByLabel('名称', { exact: true }).fill('bad__server');
    await expect(dialog.getByRole('alert')).toContainText('不含 __');
    await dialog.getByRole('button', { name: '添加', exact: true }).click();
    await expect(dialog).toBeVisible();
    await expect(dialog.getByRole('alert')).toContainText('不含 __');
    await dialog.getByLabel('名称', { exact: true }).fill('good-server');
    await expect(dialog.getByRole('alert')).toHaveCount(0);
    await dialog.getByRole('button', { name: '取消', exact: true }).click();

    // 7. Page "?" opens the dedicated `mcp` help article with its figure and jumps back to settings.
    await region.getByRole('button', { name: 'MCP（这台电脑）：说明', exact: true }).click();
    await expect(page.locator('.help-article-head h1')).toHaveText('电脑上的 MCP');
    await expect(page.locator('.help-figure')).toBeVisible();
    await page.getByRole('button', { name: '打开 MCP 设置', exact: true }).click();
    await expect(region.getByRole('heading', { name: 'MCP（这台电脑）', level: 1 })).toBeVisible();
  } finally {
    fixture.dispose();
  }
});

test('browser and mobile show read-only per-computer MCP status from devices[].mcps', async ({
  page,
}) => {
  const sessionId = randomUUID();
  const serverDeviceId = '00000000-0000-4000-8000-000000000001';
  const now = new Date().toISOString();

  await page.route('**/web-mcp-fixture/**', async (route) => {
    const url = new URL(route.request().url());
    const path = url.pathname.slice('/web-mcp-fixture/'.length);
    if (path.startsWith('api/')) {
      return route.fulfill({
        json: {
          authenticated: true,
          totpEnabled: false,
          selfSigned: false,
          session: {
            id: sessionId,
            name: 'MCP 测试',
            createdAt: now,
            lastActiveAt: now,
            expiresAt: new Date(Date.now() + 7200000).toISOString(),
          },
        },
      });
    }
    return route.fulfill({ path: resolve('apps/desktop/dist', path || 'index.html') });
  });

  await page.routeWebSocket('**/web-mcp-fixture/api/ws', (socket) => {
    socket.onMessage((raw) => {
      const command = JSON.parse(String(raw));
      if (command.type === 'web.auth') {
        socket.send(
          JSON.stringify({
            type: 'ready',
            protocolVersion: PROTOCOL_VERSION,
            serverDeviceId,
            version: '0.3.24',
            connectionId: randomUUID(),
            adapter: 'claude-code',
            projects: [],
            sessions: [],
            browser: { sessionId, serverDeviceId, selfSigned: false },
          }),
        );
        socket.send(
          JSON.stringify({
            type: 'devices',
            devices: [
              { id: serverDeviceId, name: '服务端', ready: true, server: true, platform: 'linux' },
              {
                id: '11111111-1111-4111-8111-111111111111',
                name: '书房电脑',
                ready: true,
                platform: 'win32',
                mcps: [
                  {
                    name: 'playwright',
                    transport: 'stdio',
                    state: 'ready',
                    tools: 8,
                    ccName: 'pc-111111-playwright',
                  },
                  { name: 'figma', transport: 'http', state: 'connecting' },
                  {
                    name: 'broken',
                    transport: 'sse',
                    state: 'error',
                    error: 'connect ECONNREFUSED 127.0.0.1:9999',
                  },
                ],
              },
              {
                id: '22222222-2222-4222-8222-222222222222',
                name: '客厅主机',
                ready: true,
                platform: 'darwin',
                mcps: [],
              },
            ],
          }),
        );
      } else if (command.requestId) {
        socket.send(JSON.stringify({ type: 'response', requestId: command.requestId, ok: true }));
      }
    });
  });

  await page.goto('/web-mcp-fixture/');
  await expect(page.locator('.shell')).toBeVisible();
  await page.getByRole('button', { name: '设置与账号', exact: true }).click();
  await page.getByRole('menuitem', { name: '设置', exact: true }).click();

  const nav = page.getByRole('navigation', { name: '设置分类' });
  await nav.getByRole('button', { name: '各电脑 MCP', exact: true }).click();

  const region = page.getByRole('region', { name: '各电脑 MCP' });
  await expect(region.getByRole('heading', { name: '各电脑 MCP', level: 1 })).toBeVisible();
  await expect(
    region.getByText('在对应电脑的桌面客户端或用 ccdt mcp 管理，也可以让 Claude 代为添加。'),
  ).toBeVisible();

  await expect(region.getByRole('heading', { name: '书房电脑', level: 2 })).toBeVisible();
  await expect(region.locator('.mcp-row', { hasText: 'playwright' })).toContainText('stdio');
  await expect(region.locator('.mcp-row', { hasText: 'playwright' })).toContainText(
    '在 Claude 里：pc-111111-playwright',
  );
  await expect(region.locator('.mcp-row', { hasText: 'playwright' })).toContainText(
    '已连接 · 8 个工具',
  );
  await expect(region.locator('.mcp-row', { hasText: 'figma' })).toContainText('Streamable HTTP');
  await expect(region.locator('.mcp-row', { hasText: 'figma' })).toContainText('连接中');
  await expect(region.locator('.mcp-row', { hasText: 'broken' })).toContainText('SSE');
  await expect(region.locator('.mcp-row', { hasText: 'broken' })).toContainText('连接失败');
  await expect(region.locator('.mcp-row', { hasText: 'broken' })).toContainText(
    'connect ECONNREFUSED 127.0.0.1:9999',
  );

  await expect(region.getByRole('heading', { name: '客厅主机', level: 2 })).toBeVisible();
  await expect(region.getByText('未配置 MCP。')).toBeVisible();
  // Server itself is excluded from the per-computer MCP list.
  await expect(region.getByRole('heading', { name: '服务端', level: 2 })).toHaveCount(0);

  // Strictly read-only: no switches, add button, or delete buttons.
  await expect(region.getByRole('switch')).toHaveCount(0);
  await expect(region.getByRole('button', { name: '添加 MCP' })).toHaveCount(0);

  // Help "?" opens the `mcp` article and "Open MCP settings" returns to the read-only computer list.
  await region.getByRole('button', { name: '各电脑 MCP：说明', exact: true }).click();
  await expect(page.locator('.help-article-head h1')).toHaveText('电脑上的 MCP');
  await page.getByRole('button', { name: '打开 MCP 设置', exact: true }).click();
  await expect(region.getByRole('heading', { name: '各电脑 MCP', level: 1 })).toBeVisible();

  // Mobile viewport fits cleanly without horizontal overflow.
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

test('desktop MCP failure notification obeys notification settings and jumps to MCP settings on click', async ({
  page,
}) => {
  const { createMcpIpc, mcpFile } = await loadMcpModules();
  const base = mkdtempSync(resolve(tmpdir(), 'ccdt-mcp-notify-'));
  const ipc = createMcpIpc({ base, getHub: () => null, notifyDebounceMs: 0 });

  await page.exposeFunction('__mcpNotifyLoad', (url: string) => invokeIpc(() => ipc.load(url)));
  await page.exposeFunction('__mcpNotifySave', (url: string, name: string, server: unknown) =>
    invokeIpc(() => ipc.save(url, name, server)),
  );
  await page.exposeFunction('__mcpNotifyPreview', (text: string, singleName?: string) =>
    invokeIpc(() => ipc.previewJson(text, singleName)),
  );
  await page.exposeFunction('__mcpNotifyImport', (url: string, text: string, singleName?: string) =>
    invokeIpc(() => ipc.importJson(url, text, singleName)),
  );
  await page.exposeFunction('__mcpNotifyEnable', (url: string, name: string, open: boolean) =>
    invokeIpc(() => ipc.setOpen(url, name, open)),
  );
  await page.exposeFunction('__mcpNotifyRemove', (name: string) =>
    invokeIpc(() => ipc.remove(name)),
  );

  const wsUrl = 'ws://127.0.0.1:18897/ws';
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
          version: '0.3.24',
          connectionId: randomUUID(),
          adapter: 'claude-code',
          projects: [],
          sessions: [],
        });
        send({
          type: 'devices',
          devices: [
            {
              id: '11111111-1111-4111-8111-111111111111',
              name: 'DESKTOP-UUD4BTT',
              platform: 'win32',
              ready: true,
            },
          ],
        });
        return;
      }
      if (message.requestId) send({ type: 'response', requestId: message.requestId, ok: true });
    });
  });

  await page.addInitScript((url) => {
    const failListeners = new Set<(info: { name: string; error?: string }) => void>();
    const clickListeners = new Set<
      (sessionId: string | null, settingsSection?: string | null) => void
    >();
    const toasts: unknown[] = [];
    const w = window as unknown as Record<string, (...args: unknown[]) => Promise<unknown>> & {
      __emitMcpFailed?: (info: { name: string; error?: string }) => void;
      __clickToast?: (sessionId: string | null, settingsSection?: string | null) => void;
      __toasts?: unknown[];
      desktop?: unknown;
    };
    w.__toasts = toasts;
    w.__emitMcpFailed = (info) => {
      for (const listener of failListeners) listener(info);
    };
    w.__clickToast = (sessionId, settingsSection = null) => {
      for (const listener of clickListeners) listener(sessionId, settingsSection);
    };
    w.desktop = {
      dev: true,
      platform: 'win32',
      boot: {
        connection: 'c1',
        launcher: false,
        shared: { prefs: undefined, connections: [], busy: [] },
        languages: ['zh-CN'],
      },
      loadLogin: async () => ({
        url,
        fingerprint: '',
        token: 'test-only-mcp-notify-token-with-length',
        remember: false,
        autoLogin: false,
        mode: 'remote',
      }),
      saveLogin: async () => {},
      signOut: async () => {},
      reportSignIn: async () => {},
      legacyProjects: async () => null,
      legacyProjectsMoved: async () => {},
      connectProxy: async () => ({ url }),
      disconnectProxy: async () => {},
      windowSettings: async () => ({ closeToTray: true }),
      setWindowSettings: async () => {},
      notify: async (notice: unknown) => {
        toasts.push(notice);
      },
      onNotifyClicked: (
        callback: (sessionId: string | null, settingsSection?: string | null) => void,
      ) => {
        clickListeners.add(callback);
        return () => clickListeners.delete(callback);
      },
      onProxyClosed: () => () => {},
      onSharedChanged: () => () => {},
      loadSchedules: async (initial: string) => ({ path: '', text: initial }),
      saveSchedules: async () => {},
      onSchedulesChanged: () => () => {},
      onUpdateProgress: () => () => {},
      onServiceUpgrade: () => () => {},
      saveDrafts: async () => {},
      loadDrafts: async () => ({}),
      saveShared: async () => {},
      setBusy: async () => {},
      foldersExist: async (folders: string[]) => folders.map(() => true),
      accounts: async () => [],
      device: async () => ({
        id: '11111111-1111-4111-8111-111111111111',
        name: 'DESKTOP-UUD4BTT',
      }),
      workspaceRoots: async () => [],
      version: async () => '0.3.24',
      forwards: {
        load: async () => ({ enabled: false, forwards: [] }),
        enable: async () => {},
        save: async () => ({}),
        remove: async () => false,
        onChanged: () => () => {},
      },
      mcp: {
        load: (url: string) => w.__mcpNotifyLoad(url),
        save: (url: string, name: string, server: unknown) => w.__mcpNotifySave(url, name, server),
        previewJson: (text: string, singleName?: string) => w.__mcpNotifyPreview(text, singleName),
        importJson: (url: string, text: string, singleName?: string) =>
          w.__mcpNotifyImport(url, text, singleName),
        setOpen: (url: string, name: string, open: boolean) => w.__mcpNotifyEnable(url, name, open),
        remove: (name: string) => w.__mcpNotifyRemove(name),
        onChanged: () => () => {},
        onFailed: (callback: (info: { name: string; error?: string }) => void) => {
          failListeners.add(callback);
          return () => failListeners.delete(callback);
        },
      },
    };
  }, wsUrl);

  try {
    await page.goto('/');
    await expect(page.getByRole('button', { name: '设置与账号', exact: true })).toBeVisible();

    // Emit an MCP failure while focused on chat -> appears in bell and clicking jumps to MCP settings.
    await page.evaluate(() => {
      (
        window as unknown as {
          __emitMcpFailed?: (info: { name: string; error?: string }) => void;
        }
      ).__emitMcpFailed?.({ name: 'broken', error: '找不到命令：D:/nope/missing.exe' });
    });

    const bell = page.getByRole('button', { name: /通知/ });
    await bell.click();
    const noticeRow = page.locator('.notice-list button.notice', {
      hasText: 'MCP「broken」连接失败',
    });
    await expect(noticeRow).toContainText('找不到命令：D:/nope/missing.exe');
    await noticeRow.click();

    const region = page.getByRole('region', { name: 'MCP（这台电脑）' });
    await expect(region.getByRole('heading', { name: 'MCP（这台电脑）', level: 1 })).toBeVisible();

    // When the window is in the background, an MCP failure raises a system toast carrying
    // `settingsSection: 'mcp'`, and clicking that toast jumps straight to MCP settings.
    await page.getByRole('button', { name: '会话', exact: true }).click();
    await expect(region).toHaveCount(0);
    await page.evaluate(() => {
      const orig = document.hasFocus.bind(document);
      document.hasFocus = () => false;
      try {
        (
          window as unknown as {
            __emitMcpFailed?: (info: { name: string; error?: string }) => void;
          }
        ).__emitMcpFailed?.({ name: 'bg-broken', error: '连接超时' });
      } finally {
        document.hasFocus = orig;
      }
    });
    const toasts = await page.evaluate(
      () =>
        (
          window as unknown as {
            __toasts?: Array<{ title?: string; settingsSection?: string | null }>;
          }
        ).__toasts ?? [],
    );
    expect(toasts).toHaveLength(1);
    expect(toasts[0]?.title).toContain('bg-broken');
    expect(toasts[0]?.settingsSection).toBe('mcp');
    await page.evaluate(() => {
      (
        window as unknown as {
          __clickToast?: (sessionId: string | null, settingsSection?: string | null) => void;
        }
      ).__clickToast?.(null, 'mcp');
    });
    await expect(region.getByRole('heading', { name: 'MCP（这台电脑）', level: 1 })).toBeVisible();

    // Turning off notifications suppresses new MCP failure notices (both bell and system toast).
    await page
      .getByRole('navigation', { name: '设置分类' })
      .getByRole('button', { name: '通知', exact: true })
      .click();
    await page.getByRole('switch', { name: '开启通知', exact: true }).click();
    await page.getByRole('button', { name: '会话', exact: true }).click();
    await page.evaluate(() => {
      const orig = document.hasFocus.bind(document);
      document.hasFocus = () => false;
      try {
        (
          window as unknown as {
            __emitMcpFailed?: (info: { name: string; error?: string }) => void;
          }
        ).__emitMcpFailed?.({ name: 'muted-srv', error: 'should not show' });
      } finally {
        document.hasFocus = orig;
      }
    });
    await bell.click();
    await expect(page.locator('.notice-list button.notice', { hasText: 'muted-srv' })).toHaveCount(
      0,
    );
    const toastsAfterMute = await page.evaluate(
      () => (window as unknown as { __toasts?: unknown[] }).__toasts ?? [],
    );
    expect(toastsAfterMute).toHaveLength(1);
    expect(mcpFile(base)).toBeTruthy();
  } finally {
    ipc.dispose();
    rmSync(base, { recursive: true, force: true });
  }
});
