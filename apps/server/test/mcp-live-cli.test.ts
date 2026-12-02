import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { EventPayload } from '@cc-desk-tunnel/protocol';
import { runClaude } from '../src/claude.ts';
import type { ClaudeRun } from '../src/claude.ts';
import { NativeInput } from '../src/native-input.ts';
import { scriptedEnvironment, scriptedModel, turns } from './fixtures/scripted-model.ts';

// A local MCP server the session's computer offers while a run goes on reaches the running Claude Code at once,
// through the real CLI the Agent SDK installs and a scripted model in place of Claude. `CLAUDE_PATH` names another
// CLI to run.
function bundledCli() {
  if (process.env.CLAUDE_PATH) return process.env.CLAUDE_PATH;
  try {
    const manifest = createRequire(import.meta.url).resolve(
      `@anthropic-ai/claude-agent-sdk-${process.platform}-${process.arch}/package.json`,
    );
    const file = join(dirname(manifest), 'claude');
    return existsSync(file) ? file : null;
  } catch {
    return null;
  }
}
const cli = bundledCli();
const skip =
  process.platform === 'win32'
    ? 'the native adapter runs on Linux'
    : !cli
      ? 'no Claude Code installed for this system'
      : false;

// A Streamable HTTP MCP server with one tool, answering in JSON; it keeps the methods it was called with.
async function probeMcp() {
  const methods: string[] = [];
  const server = createServer(async (request, response) => {
    if (request.method !== 'POST') {
      response.writeHead(405).end();
      return;
    }
    let body = '';
    for await (const chunk of request) body += chunk;
    const message = JSON.parse(body) as { id?: number; method: string };
    methods.push(message.method);
    if (message.id === undefined) {
      response.writeHead(202).end();
      return;
    }
    const result =
      message.method === 'initialize'
        ? {
            protocolVersion: '2025-06-18',
            capabilities: { tools: {} },
            serverInfo: { name: 'probe', version: '1.0.0' },
          }
        : message.method === 'tools/list'
          ? {
              tools: [
                { name: 'ping', description: 'Answers pong.', inputSchema: { type: 'object' } },
              ],
            }
          : {};
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp/probe`,
    methods,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

test(
  'MCP servers put in place while a run goes on reach the running CLI without a restart',
  { skip },
  async () => {
    const home = mkdtempSync(join(tmpdir(), 'mcp-live-'));
    const probe = await probeMcp();
    // Claude writes a file, which the user is asked about, and once it is written says so.
    const model = await scriptedModel((request) =>
      turns(request) === 0
        ? [{ tool: 'Write', input: { file_path: join(home, 'hi.txt'), content: 'hi\n' } }]
        : [{ text: '完成。' }],
    );
    const sessionId = randomUUID();
    const events: EventPayload[] = [];
    const failed: string[][] = [];
    const input = new NativeInput(sessionId, (event) => events.push(event));
    input.submit(randomUUID(), '写一个 hi.txt。');
    const controls: ClaudeRun['controls'] = {};
    let updated = false;
    try {
      const status = await runClaude(
        {
          executable: cli!,
          model: 'claude-sonnet-5-5',
          environment: scriptedEnvironment(model.url, home),
        },
        {
          sessionId,
          nativeRoot: sessionId,
          projectPath: home,
          execution: { platform: 'linux', shells: ['bash'] },
          permissionMode: 'default',
          input,
          dataDir: join(home, 'data'),
          resume: false,
          signal: new AbortController().signal,
          emit: (event) => events.push(event),
          // The computer offers the server while Claude's write waits for the user.
          approve: async () => {
            assert.ok(controls.setMcpServers);
            const servers = { 'pc-probe': { type: 'http' as const, url: probe.url } };
            await controls.setMcpServers(servers, { 'pc-probe': 'probe' });
            // The same servers again change nothing.
            await controls.setMcpServers(servers, { 'pc-probe': 'probe' });
            updated = true;
            return { allowed: true };
          },
          onMcpFailed: (names) => failed.push(names),
          waiting: () => {},
          turnEnded: () => {},
          controls,
        },
      );
      assert.equal(status, 'completed');
      assert.ok(updated);
      for (let waited = 0; !probe.methods.includes('tools/list') && waited < 5000; waited += 50)
        await delay(50);
      assert.equal(probe.methods.filter((method) => method === 'initialize').length, 1);
      assert.ok(probe.methods.includes('tools/list'));
      assert.deepEqual(failed, [[]]);
      // Once the run has ended there is nothing to update.
      assert.equal(controls.setMcpServers, undefined);
    } finally {
      await model.close();
      await probe.close();
      rmSync(home, { recursive: true, force: true });
    }
  },
);
