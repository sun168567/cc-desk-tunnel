// Feature checks for iteration. These are examples of related suites, not a
// substitute for reviewing the diff or for the full release checks.
import { spawnSync } from 'node:child_process';
import { globSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const areas = {
  app: { desktop: 'client schedules', server: 'server', ui: 'app', build: true },
  layout: { ui: 'layout menu mobile-tap session-bar', build: true },
  replies: {
    desktop: 'transcript message-time tool-input',
    server: 'usage',
    ui: 'reply-footer turn-stats live-status',
  },
  input: {
    desktop: 'queue transcript shortcuts attachments',
    server: 'native-input mid-turn-cli claude-stream',
    ui: 'mid-turn-message message-queue request-interruption slash-commands',
  },
  drafts: {
    desktop: 'attachments shortcuts',
    ui: 'app attachments mid-turn-message message-queue slash-commands',
    build: true,
  },
  history: {
    desktop: 'transcript history-cache conversation-search',
    server: 'history history-delivery',
    ui: 'conversation-follow conversation-tools history-cache transcript-view switch-render',
    build: true,
  },
  subagents: {
    desktop: 'client transcript subagents',
    server: 'claude-stream terminal-transcript subagents*',
    protocol: 'protocol',
    ui: 'subagents terminal-turns task-controls',
  },
  performance: { desktop: 'conversation-search', ui: 'conversation-find transcript-view-long' },
  approvals: {
    desktop: 'tool-input',
    server: 'approval-countdown plan-mode* question',
    ui: 'approval-reason plan-mode remote-operation switch-render',
  },
  background: { desktop: 'bg-*', server: 'bg', ui: 'bg-services task-controls', build: true },
  links: {
    desktop: 'links path-code file-links',
    protocol: 'pictures',
    ui: 'links path-links',
    build: true,
  },
  help: { desktop: 'help-*', ui: 'help' },
  plugins: { server: 'plugins', ui: 'plugins' },
  memory: {
    desktop: 'shared-memory',
    server: 'memory shared-memory',
    cli: 'memory',
    ui: 'shared-memory',
  },
  updates: {
    desktop:
      'client-up* desktop-updater service-upgrade release-download macos-update update-check',
    server: 'client-release updates',
    ui: 'client-upgrade service-upgrade',
  },
  tunnel: {
    desktop:
      'tunnel* posix-* component-host forward-rules ssh2-hardening system-proxy git-bash shell-environment process-supervisor',
    server: 'tunnel channel',
    cli: 'forward',
  },
  safety: { server: 'removal-* safety-check-cli confinement' },
  service: {
    server:
      'server config replace-file legacy native-roots native-controls throttle package-server',
  },
  files: {
    desktop:
      'file-* files clipboard-files layout disk-path git-branch git-changes line-diff ask-selection',
    server: 'files',
    ui: 'file-panel file-diff ask-selection file-clipboard path-links',
    build: true,
  },
  connections: {
    desktop: 'connections proxy-bridge connect-errors layout',
    ui: 'connections service-identity',
    build: true,
  },
  devices: {
    desktop: 'device*',
    server: 'device-names projects move',
    cli: 'devices',
    ui: 'device-names device-quiet',
  },
  idle: { desktop: 'idle', server: 'idle-compaction', ui: 'idle-compaction compaction' },
  limit: { server: 'usage-limit usage-limit-cli', cli: 'agent', ui: 'usage-limit' },
  account: {
    desktop: 'notes-quota macos-usage',
    server: 'usage native-account credentials',
    ui: 'account api-key quota-reads',
  },
  settings: {
    desktop: 'shortcuts instructions-sync native-labels model-names',
    server: 'native-settings native-instructions claude-versions',
    ui: 'settings settings-layout effort',
    build: true,
  },
  browser: { desktop: 'browser-*', ui: 'browser-*', build: true },
  panel: { desktop: 'browser-client browser-guard', ui: 'browser-panel', build: true },
  guard: { desktop: 'browser-guard browser-transport', ui: 'browser-guard', build: true },
  tools: {
    desktop: 'browser-agent browser-inspect browser-toolbox browser-snapshot',
    ui: 'browser-tools browser-work browser-settle',
    build: true,
  },
  mcp: { desktop: 'mcp-*', server: 'mcp mcp-live-cli', cli: 'mcp', ui: 'mcp', build: true },
  web: { desktop: 'reverse-proxy', server: 'web-*', ui: 'web-access web-live', build: true },
  terminal: {
    server: 'native-terminal terminal-transcript',
    cli: 'tty compose clipboard',
    ui: 'terminal-held terminal-turns',
  },
  ccdt: { desktop: 'ccdt*', cli: 'cli launcher', ui: 'ccdt-open', build: true },
  cli: { cli: '*' },
  i18n: { i18n: '*', server: 'phrases', ui: 'language', build: true },
  protocol: { protocol: '*' },
};
const paths = {
  desktop: 'apps/desktop/test-main/%.test.mjs',
  server: 'apps/server/test/%.test.ts',
  cli: 'apps/cli/test/%.test.mjs',
  i18n: 'packages/i18n/test/%.test.mjs',
  protocol: 'packages/protocol/test/%.test.ts',
  ui: 'apps/desktop/test/%.spec.ts',
};

function files(area, kind) {
  const result = [];
  for (const pattern of area[kind]?.split(' ') ?? []) {
    const path = paths[kind].replaceAll('%', pattern);
    const found = globSync(path, { cwd: root });
    if (!found.length) throw new Error(`找不到测试文件 ${path}`);
    result.push(...found.map((file) => file.replaceAll('\\', '/')));
  }
  return result;
}

const args = process.argv.slice(2);
const playwright = resolve(root, 'node_modules/@playwright/test/cli.js');
function run(...params) {
  const result = spawnSync(process.execPath, params, {
    cwd: root,
    stdio: 'inherit',
    windowsHide: true,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}
// npm run test:ui also accepts arbitrary Playwright filters. Only an unfiltered
// full run uses projects, so a file or -g never pulls in unrelated tests.
if (args[0] === '--ui') {
  process.env.CCDT_UI_FULL = args.length === 1 ? '1' : '0';
  run(playwright, 'test', ...args.slice(1));
  process.exit(0);
}
if (!args.length || args.includes('--list')) {
  console.log('npm run test:focus -- <分组...> [--plan] [--unit]');
  for (const [key, area] of Object.entries(areas)) {
    const count = Object.keys(paths).flatMap((kind) => files(area, kind)).length;
    console.log(`${key.padEnd(13)} ${count} 个文件   ${area.ui ?? '仅 Node'}`);
  }
} else {
  const names = args.filter((arg) => !['--plan', '--unit'].includes(arg));
  if (!names.length || names.some((name) => !Object.hasOwn(areas, name))) {
    console.error('请指定已有分组。用 npm run test:focus 查看清单。');
    process.exit(2);
  }
  const selected = names.map((name) => areas[name]);
  const unit = new Set();
  const ui = new Set();
  for (const area of selected) {
    for (const kind of Object.keys(paths)) {
      if (args.includes('--unit') && kind === 'ui') continue;
      for (const file of files(area, kind)) (kind === 'ui' ? ui : unit).add(file);
    }
  }
  if (!unit.size && !ui.size) throw new Error('所选分组没有对应测试');
  const build = ui.size && selected.some((area) => area.build);
  console.log(
    `定向验证，Node ${unit.size} 个文件，界面 ${ui.size} 个文件${build ? '，先构建桌面端' : ''}。`,
  );
  console.log([...unit, ...ui].join('\n'));
  if (args.includes('--plan')) process.exit(0);

  if (unit.size) run('--test', '--test-timeout=60000', ...unit);
  if (build) run(process.env.npm_execpath, 'run', 'build');
  if (ui.size) {
    // Playwright treats positional filters as regular expressions. Match whole filenames
    // so selecting e.g. "settings" cannot silently include "other-settings".
    const filters = [...ui].map(
      (file) => String.raw`[/\\]${file.split('/').at(-1).replaceAll('.', '\\.')}$`,
    );
    run(playwright, 'test', ...filters);
  }
}
