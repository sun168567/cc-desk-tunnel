import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  MAX_MCP_NAME_LENGTH,
  isValidMcpName,
  normalizeMcpName,
  splitArgs,
  suggestNameFromCommand,
  suggestNameFromUrl,
  transportLabel,
} from '../src/mcp-form.ts';

test('transportLabel uses standard MCP transport names', () => {
  assert.equal(transportLabel('stdio'), 'stdio');
  assert.equal(transportLabel('http'), 'Streamable HTTP');
  assert.equal(transportLabel('sse'), 'SSE');
});

test('splitArgs splits commands, quotes, spaces, and keeps Windows backslashes intact', () => {
  assert.deepEqual(splitArgs(''), []);
  assert.deepEqual(splitArgs('   \t  '), []);
  assert.deepEqual(splitArgs('npx -y @playwright/mcp@latest'), [
    'npx',
    '-y',
    '@playwright/mcp@latest',
  ]);
  // Unquoted Windows paths keep every backslash.
  assert.deepEqual(splitArgs('C:\\Users\\me\\mcp\\server.exe --dir C:\\Work\\Demo'), [
    'C:\\Users\\me\\mcp\\server.exe',
    '--dir',
    'C:\\Work\\Demo',
  ]);
  // Double-quoted Windows paths with spaces keep backslashes intact.
  assert.deepEqual(
    splitArgs('"C:\\Program Files\\My MCP\\server.exe" --dir "C:\\My Folder\\sub"'),
    ['C:\\Program Files\\My MCP\\server.exe', '--dir', 'C:\\My Folder\\sub'],
  );
  // UNC paths keep leading double backslashes.
  assert.deepEqual(splitArgs('"\\\\server\\share\\mcp-tool.exe" --stdio'), [
    '\\\\server\\share\\mcp-tool.exe',
    '--stdio',
  ]);
  // Single quotes keep spaces and backslashes literally.
  assert.deepEqual(splitArgs("'C:\\Program Files\\Tool\\run.cmd' --arg 'hello world'"), [
    'C:\\Program Files\\Tool\\run.cmd',
    '--arg',
    'hello world',
  ]);
  // Escaped double quotes and escaped trailing backslashes inside double quotes.
  assert.deepEqual(splitArgs('node app.js --msg "say \\"hi\\"" --dir "C:\\My Folder\\\\"'), [
    'node',
    'app.js',
    '--msg',
    'say "hi"',
    '--dir',
    'C:\\My Folder\\',
  ]);
  // Mid-token quotes preserve flag=value boundaries.
  assert.deepEqual(splitArgs('tool --root="C:\\My Work\\repo" --flag'), [
    'tool',
    '--root=C:\\My Work\\repo',
    '--flag',
  ]);
});

test('normalizeMcpName produces only valid MCP server names', () => {
  assert.equal(normalizeMcpName('Playwright'), 'playwright');
  assert.equal(normalizeMcpName('__bad__name__'), 'bad_name');
  assert.equal(normalizeMcpName('---my.cool/server!---'), 'my-cool-server');
  assert.equal(normalizeMcpName('中文名称'), '');
  const long = normalizeMcpName('a'.repeat(60));
  assert.equal(long.length, MAX_MCP_NAME_LENGTH);
  assert.equal(isValidMcpName(long), true);
  // Truncation never leaves a trailing separator.
  const clipped = normalizeMcpName(`${'a'.repeat(47)}-bbb`);
  assert.equal(clipped, 'a'.repeat(47));
  assert.equal(isValidMcpName(clipped), true);
});

test('suggestNameFromCommand extracts clean valid names from common stdio commands', () => {
  const cases = [
    ['npx -y @playwright/mcp@latest', 'playwright'],
    ['npx -y @modelcontextprotocol/server-filesystem /tmp', 'filesystem'],
    ['npx -y @figma/mcp-server', 'figma'],
    ['npx -y @upstash/context7-mcp', 'context7'],
    ['npx -y @notionhq/notion-mcp-server', 'notion'],
    ['npx -y chrome-devtools-mcp@latest', 'chrome-devtools'],
    ['pnpm dlx @playwright/mcp@latest', 'playwright'],
    ['npm exec -- @stripe/mcp', 'stripe'],
    ['bun x @playwright/mcp', 'playwright'],
    ['uvx mcp-server-fetch', 'fetch'],
    ['uvx mcp-server-sqlite==0.6.0 --db-path data.db', 'sqlite'],
    ['uvx --from git+https://github.com/org/demo mcp-server-git', 'git'],
    ['uv run mcp-server-notes', 'notes'],
    ['python -m mcp_server_sqlite --db test.db', 'sqlite'],
    ['python3 /opt/weather-mcp/server.py', 'weather'],
    ['node C:\\Users\\me\\notes-mcp\\dist\\index.js', 'notes'],
    ['node ./my-tool.mjs', 'my-tool'],
    ['"C:\\Program Files\\Figma MCP\\figma-mcp.exe" --stdio', 'figma'],
    ['cmd /c npx -y @playwright/mcp@latest', 'playwright'],
    ['cmd /c "npx -y @playwright/mcp@latest"', 'playwright'],
    ['env API_KEY=1 npx -y @playwright/mcp', 'playwright'],
    ['docker run -i --rm -e TOKEN=1 mcp/github', 'github'],
    ['docker run -i --rm ghcr.io/github/github-mcp-server:latest', 'github'],
    ['/usr/local/bin/mcp-server', 'mcp-server'],
    ['node C:\\Users\\alice\\中文项目\\dist\\index.js', 'index'],
    // Runners without a target yet stay empty while typing.
    ['', ''],
    ['npx', ''],
    ['npx -y', ''],
    ['node', ''],
    ['uvx', ''],
    ['docker run -i --rm', ''],
  ];
  for (const [input, expected] of cases) {
    const actual = suggestNameFromCommand(input);
    assert.equal(actual, expected, `command: ${input}`);
    if (actual) assert.equal(isValidMcpName(actual), true, `invalid name from ${input}: ${actual}`);
  }
});

test('suggestNameFromUrl extracts clean valid names from remote and local MCP URLs', () => {
  const cases = [
    ['https://docs.example.com/mcp', 'docs'],
    ['https://figma.local/sse', 'figma'],
    ['https://mcp.figma.com/mcp', 'figma'],
    ['https://api.linear.app/mcp', 'linear'],
    ['https://www.notion.so/mcp', 'notion'],
    ['https://mcp.co.uk/mcp', 'mcp'],
    ['http://gitlab:9000/mcp', 'gitlab'],
    ['https://my__service.example.com/mcp', 'my_service'],
    ['http://127.0.0.1:3845/mcp', 'mcp-3845'],
    ['http://localhost:8080/figma/mcp', 'figma'],
    ['http://127.0.0.1:3000/api/v1/notes', 'notes'],
    ['http://127.0.0.1:${PORT:-3845}/mcp', 'local'],
    ['http://localhost/mcp', 'localhost'],
    ['http://[::1]:3845/mcp', 'mcp-3845'],
    ['http://[::1]/mcp', 'local'],
    ['http://192.168.1.50:9090/sse', 'mcp-9090'],
    ['', ''],
    ['not a url', ''],
    ['ftp://example.com/mcp', ''],
  ];
  for (const [input, expected] of cases) {
    const actual = suggestNameFromUrl(input);
    assert.equal(actual, expected, `url: ${input}`);
    if (actual) assert.equal(isValidMcpName(actual), true, `invalid name from ${input}: ${actual}`);
  }
});
