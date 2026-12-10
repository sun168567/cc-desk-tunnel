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
// The conversation a request comes from: the session's id, as the clients know it. The built-in browser of a
// computer keeps each conversation's tabs apart by it.
export const MCP_SESSION_HEADER = 'X-CCDT-Session';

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
  deviceKey?: string;
  servers: Record<string, McpHttpServerConfig>;
  // Maps injected Claude Code names back to local MCP names for notices.
  displayNames: Record<string, string>;
};

export type SessionMcpRegistration = {
  registrationId: string;
  servers: readonly string[];
};
type SessionMcpRoute = SessionMcpRegistration & { mcpPort: number };

// Builds the HTTP MCP server definitions injected into a session's Claude Code CLI (SDK `mcpServers` or
// terminal `--mcp-config`), pointing at the fixed loopback ports of the devices hosting them.
export function sessionMcpServers(input: {
  deviceKey?: string;
  mcpPort?: number;
  mcps: readonly McpServerSummary[];
  registration?: SessionMcpRoute;
  projectPath?: string;
  sessionId?: string;
}): SessionMcpInjection {
  const servers: Record<string, McpHttpServerConfig> = {};
  const displayNames: Record<string, string> = {};
  if (input.deviceKey && input.mcpPort) {
    const headers = {
      ...(input.projectPath
        ? { [MCP_ROOT_HEADER]: Buffer.from(input.projectPath, 'utf8').toString('base64url') }
        : {}),
      ...(input.sessionId ? { [MCP_SESSION_HEADER]: input.sessionId } : {}),
    };
    for (const entry of input.mcps) {
      if (!mcpServerNameSchema.safeParse(entry.name).success) continue;
      const ccName = ccMcpServerName(input.deviceKey, entry.name);
      servers[ccName] = {
        type: 'http',
        url: `http://127.0.0.1:${input.mcpPort}/mcp/${encodeURIComponent(entry.name)}`,
        ...(Object.keys(headers).length ? { headers } : {}),
      };
      displayNames[ccName] = entry.name;
    }
  }
  const registration = input.registration;
  if (registration?.mcpPort) {
    const base = `http://127.0.0.1:${registration.mcpPort}/mcp/session/${encodeURIComponent(registration.registrationId)}`;
    for (const name of [...registration.servers].sort()) {
      if (!mcpServerNameSchema.safeParse(name).success) continue;
      // Leave existing device names stable for saved permissions, even on a computer named `acp`.
      let ccName = ccMcpServerName('acp', name);
      for (let number = 2; Object.hasOwn(servers, ccName); number++)
        ccName = ccMcpServerName(`acp-${number}`, name);
      servers[ccName] = {
        type: 'http',
        url: `${base}/${encodeURIComponent(name)}`,
      };
      displayNames[ccName] = name;
    }
  }
  return { deviceKey: input.deviceKey, servers, displayNames };
}

// Only sessions on a user's computer can use its MCP hub. Its upstreams connect on demand.
export function resolveSessionMcp(input: {
  deviceId: string;
  serverDeviceId: string;
  door?: { mcpPort: number; mcps(): readonly McpServerSummary[] };
  getDeviceKey: () => string;
  registration?: SessionMcpRoute;
  projectPath?: string;
  sessionId?: string;
}): SessionMcpInjection | undefined {
  if (input.deviceId === input.serverDeviceId) return undefined;
  const mcps = input.door?.mcpPort ? input.door.mcps() : [];
  if (mcps.length === 0 && !input.registration?.servers.length) return undefined;
  const injection = sessionMcpServers({
    deviceKey: mcps.length ? input.getDeviceKey() : undefined,
    mcpPort: input.door?.mcpPort,
    mcps,
    registration: input.registration,
    projectPath: input.projectPath,
    sessionId: input.sessionId,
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
