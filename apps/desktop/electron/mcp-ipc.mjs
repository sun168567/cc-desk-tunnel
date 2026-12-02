import {
  MAX_MCP_NAME_LENGTH,
  MAX_MCP_SERVERS,
  importMcpJson,
  isMcpOpenTo,
  mcpFile,
  mcpServiceKey,
  parseMcpJson,
  readMcpConfig,
  redactMcpServer,
  removeMcpServer,
  sanitizeMcpError,
  saveMcpServer,
  setMcpServerOpen,
  watchMcpConfig,
} from './mcp-config.mjs';
import { failure } from './failure.cjs';

// Projects a validated server definition plus optional live hub status into a renderer-safe view
// object. Every secret (env values, HTTP header values, URL userinfo/query/hash) is stripped via
// `redactMcpServer` before crossing IPC; only env/header key names and redacted targets leave the
// main process. `enabled` says whether the service at `service` may use it, and `otherServices` how many other
// services may, when it is not open to every service.
function projectServer(name, rawConfig, live, service) {
  const safe = redactMcpServer(rawConfig);
  const enabled = isMcpOpenTo(rawConfig, service);
  const key = mcpServiceKey(service);
  const others =
    rawConfig.enabled !== false && Array.isArray(rawConfig.services)
      ? rawConfig.services.filter((other) => other !== key).length
      : undefined;
  const state = enabled ? (live?.state ?? 'idle') : 'disabled';
  const error =
    enabled && live?.error ? sanitizeMcpError(live.error, rawConfig) || undefined : undefined;
  return {
    name,
    transport: safe.type,
    enabled,
    ...(others === undefined && rawConfig.enabled !== false ? { allServices: true } : {}),
    ...(others !== undefined ? { otherServices: others } : {}),
    state,
    ...(enabled && live?.tools !== undefined ? { tools: live.tools } : {}),
    ...(error ? { error } : {}),
    ...(safe.command !== undefined ? { command: safe.command } : {}),
    ...(safe.args?.length ? { args: [...safe.args] } : {}),
    ...(safe.cwd ? { cwd: safe.cwd } : {}),
    ...(safe.url !== undefined ? { url: safe.url } : {}),
    ...(safe.env ? { envKeys: Object.keys(safe.env) } : {}),
    ...(safe.headers ? { headerKeys: Object.keys(safe.headers) } : {}),
  };
}

function projectPreviewEntry(name, rawConfig) {
  const safe = redactMcpServer(rawConfig);
  return {
    name,
    transport: safe.type,
    ...(safe.command !== undefined ? { command: safe.command } : {}),
    ...(safe.args?.length ? { args: [...safe.args] } : {}),
    ...(safe.cwd ? { cwd: safe.cwd } : {}),
    ...(safe.url !== undefined ? { url: safe.url } : {}),
    ...(safe.env ? { envKeys: Object.keys(safe.env) } : {}),
    ...(safe.headers ? { headerKeys: Object.keys(safe.headers) } : {}),
  };
}

// Translates `mcp-config.mjs` validation errors into localized desktop phrases (`failure.cjs`) so
// the settings page shows clear feedback in the window's language without echoing raw secret input.
function translateMcpError(error) {
  if (error?.phrase) return error;
  switch (error?.code) {
    case 'INVALID_NAME':
      return failure('desktop:mcp.invalidName', { max: MAX_MCP_NAME_LENGTH });
    case 'TOO_MANY':
      return failure('desktop:mcp.tooMany', { count: error.count ?? MAX_MCP_SERVERS });
    case 'UNSUPPORTED_TRANSPORT':
      return failure('desktop:mcp.unsupportedTransport', {
        transport: String(error.transport ?? ''),
      });
    case 'INVALID_JSON':
      return failure('desktop:mcp.invalidJson');
    case 'NO_SERVERS':
      return failure('desktop:mcp.noServers');
    case 'INVALID_CONFIG':
      switch (error.reason) {
        case 'url':
          return failure('desktop:mcp.invalidUrl');
        case 'command':
          return failure('desktop:mcp.commandRequired');
        case 'header':
          return failure('desktop:mcp.invalidHeader');
        case 'env':
          return failure('desktop:mcp.invalidEnv');
        case 'needName':
          return failure('desktop:mcp.jsonNeedName');
        default:
          return failure('desktop:mcp.invalidConfig');
      }
    default:
      return error;
  }
}

const cleanName = (value) => String(value ?? '').trim();
const optionalName = (value) => {
  if (value === undefined || value === null) return undefined;
  const trimmed = String(value).trim();
  return trimmed || undefined;
};

// Tracks per-server MCP health transitions to decide when the desktop client should notify once:
// - Seeds existing servers on the first snapshot without arming booting/already-failed ones so
//   startup/initial-connecting never causes false alarms.
// - Arms a server once it reaches `ready`, is newly added, or transitions from `disabled` to enabled.
// - Emits a single failure event on transition to `error`, and suppresses repeated notifications
//   (including error message changes or reconnect retries) until the server recovers to `ready`
//   or is disabled/removed.
export function createMcpFailureTracker() {
  let seeded = false;
  // name -> { state, armed, notified }
  const tracked = new Map();

  return {
    observe(servers) {
      const currentNames = new Set();
      const failures = [];

      for (const server of servers) {
        currentNames.add(server.name);
        const state = server.enabled === false ? 'disabled' : (server.state ?? 'idle');
        const prev = tracked.get(server.name);

        if (!seeded) {
          tracked.set(server.name, {
            state,
            armed: state === 'ready',
            notified: state === 'error',
          });
          continue;
        }

        let entry = prev;
        if (!entry) {
          // Newly added after startup: arm immediately if enabled.
          entry = {
            state,
            armed: state !== 'disabled',
            notified: false,
          };
          tracked.set(server.name, entry);
        } else {
          if (state === 'disabled') {
            entry.armed = false;
            entry.notified = false;
          } else if (entry.state === 'disabled') {
            // Re-enabled by the user or `ccdt mcp enable`.
            entry.armed = true;
            entry.notified = false;
          } else if (state === 'ready') {
            entry.armed = true;
            entry.notified = false;
          }
          entry.state = state;
        }

        if (state === 'error' && entry.armed && !entry.notified) {
          entry.notified = true;
          failures.push({
            name: server.name,
            error: server.error || undefined,
          });
        } else if (state === 'error' && !entry.armed) {
          // Initial boot failure for a pre-existing broken server: remember so retries stay quiet.
          entry.notified = true;
        }
      }

      for (const name of [...tracked.keys()]) {
        if (!currentNames.has(name)) tracked.delete(name);
      }

      seeded = true;
      return failures;
    },
  };
}

// In-process controller behind the desktop settings page's `mcp:*` IPC channels. Reads/writes
// `<base>/mcp.json` via `mcp-config.mjs`, overlays live status from the process's `McpHub` when
// active, redacts all secrets before returning, and notifies the window on disk or hub changes.
export function createMcpIpc({
  base,
  getHub = () => null,
  // The addresses of the services this computer signs in to, which an entry open to all stays open to when it is
  // closed to one of them.
  knownServices = () => [],
  onChanged,
  onFailed,
  shouldNotify = () => true,
  notifyDebounceMs = 50,
}) {
  let stopWatch;
  let subscribedHub = null;
  let unsubHub;
  let notifyTimer;
  let disposed = false;
  const failureTracker = createMcpFailureTracker();

  function inspectFailures() {
    if (disposed || !onFailed) return;
    const { mcpServers } = readMcpConfig(base);
    const live = liveStatusMap();
    const projected = Object.entries(mcpServers).map(([name, config]) =>
      projectServer(name, config, live.get(name)),
    );
    const newlyFailed = failureTracker.observe(projected);
    if (newlyFailed.length === 0 || !shouldNotify()) return;
    for (const item of newlyFailed) {
      onFailed(item);
    }
  }

  function scheduleNotify() {
    if (disposed) return;
    inspectFailures();
    if (!onChanged) return;
    clearTimeout(notifyTimer);
    if (notifyDebounceMs <= 0) {
      onChanged();
      return;
    }
    notifyTimer = setTimeout(() => {
      notifyTimer = undefined;
      if (!disposed) onChanged();
    }, notifyDebounceMs);
  }

  function syncHub() {
    if (disposed) return;
    ensureWatching();
    const hub = getHub?.() ?? null;
    if (hub === subscribedHub) return;
    unsubHub?.();
    unsubHub = undefined;
    subscribedHub = hub;
    if (hub) {
      unsubHub = hub.subscribe(() => scheduleNotify());
      scheduleNotify();
    }
  }

  function ensureWatching() {
    if (disposed || stopWatch) return;
    stopWatch = watchMcpConfig(base, () => {
      // Keep the hub aligned with external edits (e.g. `ccdt mcp`) before notifying the renderer.
      getHub?.()?.reload();
      scheduleNotify();
    });
  }

  function liveStatusMap() {
    const hub = getHub?.();
    if (!hub) return new Map();
    const map = new Map();
    for (const item of hub.getStatuses()) {
      map.set(item.name, item);
    }
    return map;
  }

  // The entries as the service at `service`, the window's, has them.
  function load(service) {
    ensureWatching();
    syncHub();
    const { mcpServers } = readMcpConfig(base);
    const live = liveStatusMap();
    const servers = Object.entries(mcpServers).map(([name, config]) =>
      projectServer(name, config, live.get(name), service),
    );
    return { file: mcpFile(base), servers };
  }

  // A new entry is open to the window's service alone.
  function save(service, name, rawServer) {
    try {
      const serverName = cleanName(name);
      const saved = saveMcpServer(base, serverName, rawServer, { service });
      const hub = getHub?.();
      hub?.reload();
      scheduleNotify();
      const live = liveStatusMap().get(serverName);
      return projectServer(serverName, saved, live, service);
    } catch (error) {
      throw translateMcpError(error);
    }
  }

  function previewJson(text, singleName) {
    try {
      const parsed = parseMcpJson(String(text ?? ''), { singleName: optionalName(singleName) });
      return {
        servers: Object.entries(parsed.servers).map(([name, config]) =>
          projectPreviewEntry(name, config),
        ),
        skipped: parsed.skipped.map(({ name, code }) => ({ name, code })),
      };
    } catch (error) {
      throw translateMcpError(error);
    }
  }

  function importJson(service, text, singleName) {
    try {
      const result = importMcpJson(base, String(text ?? ''), {
        singleName: optionalName(singleName),
        service,
      });
      getHub?.()?.reload();
      scheduleNotify();
      return {
        added: result.added,
        updated: result.updated,
        skipped: result.skipped.map(({ name, code }) => ({ name, code })),
      };
    } catch (error) {
      throw translateMcpError(error);
    }
  }

  // Opens the entry to the window's service or closes it there.
  function setOpen(service, name, open) {
    try {
      const updated = setMcpServerOpen(
        base,
        cleanName(name),
        service,
        open === true,
        knownServices(),
      );
      if (updated) {
        getHub?.()?.reload();
        scheduleNotify();
      }
      return Boolean(updated);
    } catch (error) {
      throw translateMcpError(error);
    }
  }

  function remove(name) {
    try {
      const removed = removeMcpServer(base, cleanName(name));
      if (removed) {
        getHub?.()?.reload();
        scheduleNotify();
      }
      return removed;
    } catch (error) {
      throw translateMcpError(error);
    }
  }

  function dispose() {
    disposed = true;
    clearTimeout(notifyTimer);
    notifyTimer = undefined;
    stopWatch?.();
    stopWatch = undefined;
    unsubHub?.();
    unsubHub = undefined;
    subscribedHub = null;
  }

  return {
    load,
    save,
    previewJson,
    importJson,
    setOpen,
    remove,
    syncHub,
    dispose,
  };
}
