import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { McpHttpServerConfig } from '@anthropic-ai/claude-agent-sdk';
import { mcpServerNameSchema } from '@cc-desk-tunnel/protocol';
import type { McpServerSummary } from '@cc-desk-tunnel/protocol';

// Claude tool names follow `mcp__<server>__<tool>` and are capped at 128 characters. Keeping the server
// name at most 60 characters leaves at least 61 characters for the tool name (`5 + 60 + 2 = 67`).
export const MAX_CC_MCP_NAME = 60;
export const MCP_ROOT_HEADER = 'X-CCDT-Root';

const DEVICE_KEY_PATTERN = /^[a-z0-9][a-z0-9-]{0,15}$/;

// Stable Claude Code MCP server name `<deviceKey>-<mcpName>`. Neither component may contain `__` (the
// tool-name delimiter), and names longer than 60 characters are truncated deterministically with a 4-char
// hex hash suffix so permissions saved per server name remain stable.
export function ccMcpServerName(deviceKey: string, mcpName: string): string {
  if (!DEVICE_KEY_PATTERN.test(deviceKey)) {
    throw new Error(`Invalid device MCP key: ${deviceKey}`);
  }
  if (!mcpServerNameSchema.safeParse(mcpName).success) {
    throw new Error(`Invalid MCP server name: ${mcpName}`);
  }
  const combined = `${deviceKey}-${mcpName}`;
  if (combined.length <= MAX_CC_MCP_NAME) return combined;
  const hash = createHash('sha256').update(`${deviceKey}\0${mcpName}`).digest('hex').slice(0, 4);
  const head = combined.slice(0, MAX_CC_MCP_NAME - 5).replace(/[_-]+$/g, '');
  return `${head}-${hash}`;
}

export type SessionMcpInjection = {
  deviceKey: string;
  servers: Record<string, McpHttpServerConfig>;
  // Maps the injected CC server name (`<deviceKey>-<mcpName>`) back to the user's local MCP name for notices.
  displayNames: Record<string, string>;
};

// Builds the HTTP MCP server definitions injected into a session's Claude Code CLI (SDK `mcpServers` or
// terminal `--mcp-config`), pointing at the device's fixed loopback `Door.mcpPort`.
export function sessionMcpServers(input: {
  deviceKey: string;
  mcpPort: number;
  mcps: readonly McpServerSummary[];
  projectPath?: string;
}): SessionMcpInjection {
  const servers: Record<string, McpHttpServerConfig> = {};
  const displayNames: Record<string, string> = {};
  if (!input.mcpPort || input.mcps.length === 0) {
    return { deviceKey: input.deviceKey, servers, displayNames };
  }
  const headers = input.projectPath
    ? { [MCP_ROOT_HEADER]: Buffer.from(input.projectPath, 'utf8').toString('base64url') }
    : undefined;
  for (const entry of input.mcps) {
    if (!mcpServerNameSchema.safeParse(entry.name).success) continue;
    const ccName = ccMcpServerName(input.deviceKey, entry.name);
    servers[ccName] = {
      type: 'http',
      url: `http://127.0.0.1:${input.mcpPort}/mcp/${encodeURIComponent(entry.name)}`,
      ...(headers ? { headers } : {}),
    };
    displayNames[ccName] = entry.name;
  }
  return { deviceKey: input.deviceKey, servers, displayNames };
}

// Decides whether a session should receive device-local MCP servers: only for sessions belonging to a
// connected user device (never server-local sessions) whose door exposes a loopback `mcpPort` and at least
// one enabled MCP server (regardless of its current upstream state, since the hub connects on demand).
export function resolveSessionMcp(input: {
  deviceId: string;
  serverDeviceId: string;
  door?: { mcpPort: number; mcps(): readonly McpServerSummary[] };
  getDeviceKey: () => string;
  projectPath?: string;
}): SessionMcpInjection | undefined {
  if (input.deviceId === input.serverDeviceId) return undefined;
  if (!input.door?.mcpPort) return undefined;
  const mcps = input.door.mcps();
  if (mcps.length === 0) return undefined;
  const injection = sessionMcpServers({
    deviceKey: input.getDeviceKey(),
    mcpPort: input.door.mcpPort,
    mcps,
    projectPath: input.projectPath,
  });
  return Object.keys(injection.servers).length ? injection : undefined;
}

// Writes `<dataDir>/terminals/<id>.mcp.json` atomically (`0o600`) for `--mcp-config`. Returns `false` when
// there are no servers to inject so no empty file or flag is created.
export function writeTerminalMcpConfig(
  path: string,
  servers: Record<string, McpHttpServerConfig>,
): boolean {
  if (Object.keys(servers).length === 0) return false;
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temp = `${path}.${randomBytes(6).toString('hex')}`;
  try {
    writeFileSync(temp, `${JSON.stringify({ mcpServers: servers }, null, 2)}\n`, { mode: 0o600 });
    renameSync(temp, path);
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
  return true;
}

export function removeTerminalMcpConfig(path: string | undefined) {
  if (path) rmSync(path, { force: true });
}

// Returns sorted user-facing names of injected device MCP servers whose `system.init` status is `failed`.
export function failedInjectedMcps(
  reported: readonly { name: string; status: string }[] | undefined,
  injected: Record<string, McpHttpServerConfig> | undefined,
  displayNames?: Record<string, string>,
): string[] {
  if (!reported?.length || !injected) return [];
  const failed = new Set<string>();
  for (const item of reported) {
    if (item.status !== 'failed') continue;
    if (!Object.prototype.hasOwnProperty.call(injected, item.name)) continue;
    failed.add(displayNames?.[item.name] ?? item.name);
  }
  return [...failed].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

// Tracks per-session failed device MCPs across turns so the user receives a short notice only on the first
// failure or when the failing set changes. Clears stored state once all injected MCPs recover.
export function trackMcpFailures(
  notified: Map<string, string>,
  sessionId: string,
  failed: readonly string[],
): string[] | undefined {
  const signature = failed.join('\0');
  const previous = notified.get(sessionId) ?? '';
  if (signature === previous) return undefined;
  if (signature) notified.set(sessionId, signature);
  else notified.delete(sessionId);
  return failed.length > 0 ? [...failed] : undefined;
}
