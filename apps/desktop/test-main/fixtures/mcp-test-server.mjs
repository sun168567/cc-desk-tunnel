import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, writeFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  GetPromptRequestSchema,
  ListPromptsRequestSchema,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';

const args = process.argv.slice(2);
const flagValue = (name) => {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
};
const tag = flagValue('--tag') ?? 'v1';
const pidFile = flagValue('--pid-file');
const childPidFile = flagValue('--child-pid-file');
const waitFile = flagValue('--wait-file');
const ignoreEof = args.includes('--ignore-eof');

if (pidFile) appendFileSync(pidFile, `${process.pid}\n`);

if (ignoreEof) {
  // Keep the event loop alive even after stdin closes, forcing process-tree teardown in tests.
  setInterval(() => {}, 10_000);
}

if (childPidFile) {
  const grandchild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 10000)'], {
    stdio: 'ignore',
    windowsHide: true,
  });
  if (grandchild.pid) writeFileSync(childPidFile, `${grandchild.pid}\n`);
}

let counter = 0;
let cancelCount = 0;
let extraToolAdded = false;

const server = new Server(
  { name: `fixture-${tag}`, version: '1.0.0' },
  {
    capabilities: {
      tools: { listChanged: true },
      resources: { listChanged: true },
      prompts: { listChanged: true },
    },
    instructions: `Fixture server ${tag}`,
  },
);

server.setRequestHandler(ListToolsRequestSchema, async () => {
  const tools = [
    {
      name: 'rich',
      description: 'Returns image, resource_link, structuredContent, _meta, and unknown fields',
      inputSchema: { type: 'object', properties: {} },
      outputSchema: { type: 'object', properties: { tag: { type: 'string' } } },
      annotations: { readOnlyHint: true },
      _meta: { toolTag: 'keep-tool-meta' },
      xCustomToolField: 'extra-tool-val',
    },
    {
      name: 'fail',
      description: 'Returns isError: true',
      inputSchema: { type: 'object', properties: {} },
    },
    {
      name: 'slow',
      description: 'Emits progress and tracks cancellation',
      inputSchema: { type: 'object', properties: { ms: { type: 'number' } } },
    },
    {
      name: 'count',
      description: 'Stateful counter proving upstream persistence',
      inputSchema: { type: 'object', properties: {} },
    },
    {
      name: 'stats',
      description: 'Returns counter, cancelCount, pid, and tag',
      inputSchema: { type: 'object', properties: {} },
    },
    {
      name: 'check_roots',
      description: 'Queries roots/list on the hub client',
      inputSchema: { type: 'object', properties: {} },
    },
    {
      name: 'try_sampling',
      description: 'Attempts sampling/createMessage and reports refusal',
      inputSchema: { type: 'object', properties: {} },
    },
    {
      name: 'trigger_list_changed',
      description: 'Adds a tool and emits notifications/tools/list_changed',
      inputSchema: { type: 'object', properties: {} },
    },
    {
      name: 'echo_env',
      description: 'Echoes selected environment variables',
      inputSchema: { type: 'object', properties: {} },
    },
  ];
  if (extraToolAdded) {
    tools.push({
      name: 'dynamic_tool',
      description: 'Added dynamically',
      inputSchema: { type: 'object', properties: {} },
    });
  }
  return { tools, _meta: { listMeta: 'keep-list-meta' } };
});

server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
  const { name, arguments: toolArgs } = request.params;
  switch (name) {
    case 'rich':
      return {
        content: [
          { type: 'text', text: `rich-${tag}` },
          { type: 'image', data: 'iVBORw0KGgo=', mimeType: 'image/png' },
          { type: 'resource_link', uri: 'file:///demo.txt', name: 'demo.txt' },
        ],
        structuredContent: { tag, nested: { ok: true } },
        _meta: {
          resultMeta: 'keep-result-meta',
          incomingMeta: request.params._meta?.customReqMeta ?? null,
        },
        xCustomResultField: 'verbatim-extra',
      };
    case 'fail':
      return {
        isError: true,
        content: [{ type: 'text', text: 'tool-failed' }],
        _meta: { errCode: 'E_TOOL' },
      };
    case 'slow': {
      const ms = Number(toolArgs?.ms ?? 250);
      const token = extra._meta?.progressToken;
      if (token !== undefined) {
        await extra.sendNotification({
          method: 'notifications/progress',
          params: { progressToken: token, progress: 1, total: 2, message: 'halfway' },
        });
      }
      await new Promise((resolve, reject) => {
        const timer = setTimeout(resolve, ms);
        extra.signal.addEventListener(
          'abort',
          () => {
            clearTimeout(timer);
            cancelCount++;
            reject(new Error('cancelled'));
          },
          { once: true },
        );
      });
      if (token !== undefined) {
        await extra.sendNotification({
          method: 'notifications/progress',
          params: { progressToken: token, progress: 2, total: 2, message: 'done' },
        });
      }
      return { content: [{ type: 'text', text: 'slow-done' }] };
    }
    case 'count':
      counter++;
      return {
        content: [
          { type: 'text', text: JSON.stringify({ count: counter, pid: process.pid, tag }) },
        ],
      };
    case 'stats':
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({ count: counter, cancelCount, pid: process.pid, tag }),
          },
        ],
      };
    case 'check_roots': {
      const roots = await server.listRoots();
      return { content: [{ type: 'text', text: JSON.stringify(roots) }] };
    }
    case 'try_sampling': {
      try {
        await server.createMessage({
          messages: [{ role: 'user', content: { type: 'text', text: 'hi' } }],
          maxTokens: 10,
        });
        return { content: [{ type: 'text', text: JSON.stringify({ rejected: false }) }] };
      } catch (error) {
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                rejected: true,
                code: error?.code ?? null,
                message: error instanceof Error ? error.message : String(error),
              }),
            },
          ],
        };
      }
    }
    case 'trigger_list_changed': {
      extraToolAdded = true;
      await server.sendToolListChanged();
      return { content: [{ type: 'text', text: 'notified' }] };
    }
    case 'echo_env':
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              testSecret: process.env.TEST_SECRET ?? null,
              electronRunAsNode: process.env.ELECTRON_RUN_AS_NODE ?? null,
            }),
          },
        ],
      };
    default:
      throw new Error(`Unknown tool: ${name}`);
  }
});

server.setRequestHandler(ListResourcesRequestSchema, async () => ({
  resources: [{ uri: 'test://hello', name: 'hello', mimeType: 'text/plain' }],
  _meta: { resListMeta: 'ok' },
}));

server.setRequestHandler(ReadResourceRequestSchema, async (request) => ({
  contents: [{ uri: request.params.uri, mimeType: 'text/plain', text: `hello-${tag}` }],
}));

server.setRequestHandler(ListPromptsRequestSchema, async () => ({
  prompts: [{ name: 'greet', description: 'Greets a name' }],
}));

server.setRequestHandler(GetPromptRequestSchema, async (request) => ({
  messages: [
    {
      role: 'user',
      content: { type: 'text', text: `hi ${request.params.arguments?.who ?? 'world'}` },
    },
  ],
}));

if (waitFile) {
  while (!existsSync(waitFile)) {
    await delay(25);
  }
}

const transport = new StdioServerTransport();
await server.connect(transport);
