import {
  getMcpServer,
  importMcpJson,
  isMcpOpenTo,
  isValidMcpName,
  listMcpServers,
  mcpFile,
  mcpServiceKey,
  readMcpClaudeName,
  redactMcpServer,
  removeMcpServer,
  saveMcpServer,
  setMcpServerEnabled,
  setMcpServerOpen,
} from '../../desktop/electron/mcp-config.mjs';
import { querySharedMcpHub } from '../../desktop/electron/mcp-hub.mjs';
import { t } from './i18n.mjs';
import { pad } from './picker.mjs';

const HELP_FLAGS = new Set(['-h', '--help']);

function mcpError(message, exit = 2) {
  return Object.assign(new Error(message), { exit });
}

function formatConfigError(error, name) {
  switch (error?.code) {
    case 'INVALID_NAME':
      return mcpError(t('cli:mcp.invalidName', { name: name ?? '' }), 2);
    case 'UNSUPPORTED_TRANSPORT':
      return mcpError(
        t('cli:mcp.unsupportedTransport', { transport: String(error.transport ?? '') }),
        2,
      );
    case 'TOO_MANY':
      return mcpError(t('cli:mcp.tooMany', { limit: error.count ?? 32 }), 1);
    case 'INVALID_JSON':
      return mcpError(t('cli:mcp.invalidJson'), 2);
    case 'INVALID_CONFIG':
      switch (error.reason) {
        case 'url':
          return mcpError(t('desktop:mcp.invalidUrl'), 2);
        case 'command':
          return mcpError(t('desktop:mcp.commandRequired'), 2);
        case 'header':
          return mcpError(t('desktop:mcp.invalidHeader'), 2);
        case 'env':
          return mcpError(t('desktop:mcp.invalidEnv'), 2);
        case 'needName':
          return mcpError(t('desktop:mcp.jsonNeedName'), 2);
        default:
          return mcpError(t('cli:mcp.invalidConfig', { detail: error.message }), 2);
      }
    case 'NO_SERVERS':
      return mcpError(t('desktop:mcp.noServers'), 2);
    default:
      return error;
  }
}

function parseKeyValue(raw, separator, onError) {
  const idx = raw.indexOf(separator);
  if (idx <= 0) throw mcpError(onError(raw), 2);
  const key = raw.slice(0, idx).trim();
  if (!key) throw mcpError(onError(raw), 2);
  const value = separator === ':' ? raw.slice(idx + 1).trimStart() : raw.slice(idx + 1);
  return [key, value];
}

// Parses `ccdt mcp add [options] <name> <commandOrUrl> [-- args...]` without involving top-level
// `parseArgs`, so flags after `--` (such as `npx -y`) pass through verbatim to the upstream server.
function parseAddArgs(args) {
  const dashIdx = args.indexOf('--');
  const before = dashIdx >= 0 ? args.slice(0, dashIdx) : args;
  const after = dashIdx >= 0 ? args.slice(dashIdx + 1) : [];

  let transport;
  let cwd;
  let env;
  let headers;
  let allServices = false;
  const positionals = [];

  for (let i = 0; i < before.length; i++) {
    const token = before[i];
    if (HELP_FLAGS.has(token)) return { help: true };

    const takeValue = (flag, inline) => {
      if (inline !== undefined) return inline;
      if (i + 1 >= before.length) throw mcpError(t('cli:mcp.missingValue', { option: flag }), 2);
      return before[++i];
    };

    const matchFlag = (long, short) => {
      if (token === long || (short && token === short)) return { flag: token, inline: undefined };
      if (token.startsWith(`${long}=`)) return { flag: long, inline: token.slice(long.length + 1) };
      if (short && token.startsWith(`${short}=`))
        return { flag: short, inline: token.slice(short.length + 1) };
      return undefined;
    };

    const tFlag = matchFlag('--transport', '-t');
    if (tFlag) {
      transport = takeValue(tFlag.flag, tFlag.inline).trim();
      continue;
    }

    const eFlag = matchFlag('--env', '-e');
    if (eFlag) {
      const raw = takeValue(eFlag.flag, eFlag.inline);
      const [key, value] = parseKeyValue(raw, '=', (bad) => t('cli:mcp.badEnv', { value: bad }));
      env ??= {};
      env[key] = value;
      continue;
    }

    const hFlag = matchFlag('--header', '-H');
    if (hFlag) {
      const raw = takeValue(hFlag.flag, hFlag.inline);
      const [key, value] = parseKeyValue(raw, ':', (bad) => t('cli:mcp.badHeader', { value: bad }));
      headers ??= {};
      headers[key] = value;
      continue;
    }

    if (token === '--all-services') {
      allServices = true;
      continue;
    }

    const cwdFlag = matchFlag('--cwd');
    if (cwdFlag) {
      cwd = takeValue(cwdFlag.flag, cwdFlag.inline);
      continue;
    }

    if (token.startsWith('-') && token !== '-') {
      throw mcpError(t('cli:mcp.unknownOption', { option: token }), 2);
    }

    positionals.push(token);
  }

  const name = positionals[0];
  const targets = [...positionals.slice(1), ...after];
  if (!name || targets.length === 0) {
    throw mcpError(`${t('cli:mcp.missingTarget')}\n\n${t('cli:mcp.usage')}`, 2);
  }

  let resolvedTransport;
  if (transport !== undefined) {
    const lower = transport.toLowerCase();
    if (lower === 'stdio') resolvedTransport = 'stdio';
    else if (lower === 'http' || lower === 'streamable-http') resolvedTransport = 'http';
    else if (lower === 'sse') resolvedTransport = 'sse';
    else throw mcpError(t('cli:mcp.unsupportedTransport', { transport }), 2);
  } else if (targets.length === 1 && /^https?:\/\//i.test(targets[0])) {
    resolvedTransport = 'http';
  } else {
    resolvedTransport = 'stdio';
  }

  if (resolvedTransport === 'stdio') {
    if (headers) throw mcpError(t('cli:mcp.headerOnlyHttp'), 2);
    const [command, ...cmdArgs] = targets;
    const raw = { type: 'stdio', command };
    if (cmdArgs.length > 0) raw.args = cmdArgs;
    if (env) raw.env = env;
    if (cwd !== undefined) raw.cwd = cwd;
    return { name, raw, allServices };
  }

  if (env) throw mcpError(t('cli:mcp.stdioOnlyOption', { option: '--env' }), 2);
  if (cwd !== undefined) throw mcpError(t('cli:mcp.stdioOnlyOption', { option: '--cwd' }), 2);
  if (targets.length > 1) throw mcpError(t('cli:mcp.extraArgs', { arg: targets[1] }), 2);
  const raw = { type: resolvedTransport, url: targets[0] };
  if (headers) raw.headers = headers;
  return { name, raw, allServices };
}

function parseListFlags(args) {
  let json = false;
  for (const token of args) {
    if (HELP_FLAGS.has(token)) return { help: true };
    if (token === '--json') json = true;
    else if (token.startsWith('-'))
      throw mcpError(t('cli:mcp.unknownOption', { option: token }), 2);
    else throw mcpError(t('cli:mcp.extraArgs', { arg: token }), 2);
  }
  return { json };
}

function parseGetArgs(args) {
  let json = false;
  let name;
  for (const token of args) {
    if (HELP_FLAGS.has(token)) return { help: true };
    if (token === '--json') json = true;
    else if (token.startsWith('-'))
      throw mcpError(t('cli:mcp.unknownOption', { option: token }), 2);
    else if (name === undefined) name = token;
    else throw mcpError(t('cli:mcp.extraArgs', { arg: token }), 2);
  }
  if (!name) throw mcpError(`${t('cli:mcp.missingName')}\n\n${t('cli:mcp.usage')}`, 2);
  return { name, json };
}

function parseSingleName(args, { allServices: allowed = false } = {}) {
  let name;
  let allServices = false;
  for (const token of args) {
    if (HELP_FLAGS.has(token)) return { help: true };
    if (allowed && token === '--all-services') allServices = true;
    else if (token.startsWith('-'))
      throw mcpError(t('cli:mcp.unknownOption', { option: token }), 2);
    else if (name === undefined) name = token;
    else throw mcpError(t('cli:mcp.extraArgs', { arg: token }), 2);
  }
  if (!name) throw mcpError(`${t('cli:mcp.missingName')}\n\n${t('cli:mcp.usage')}`, 2);
  return { name, allServices };
}

const shownService = (url) =>
  String(url)
    .replace(/^[a-z][a-z0-9+.-]*:\/\//i, '')
    .replace(/\/$/, '');

// Which services may use the entry, as a short phrase: every service, or how many besides `service`.
function scopeLabel(server, service) {
  if (!Array.isArray(server.services)) return t('settings:mcp.allServices');
  const key = mcpServiceKey(service);
  const others = server.services.filter((other) => other !== key).length;
  return others ? t('settings:mcp.otherServices', { count: others }) : '';
}

// Says where the entry saved as `server` is open now.
function scopeNote(server, service) {
  if (!Array.isArray(server.services)) return t('cli:mcp.scopeAll');
  const key = mcpServiceKey(service);
  if (!service || !server.services.includes(key)) return t('cli:mcp.scopeElsewhere');
  const count = server.services.filter((other) => other !== key).length;
  return count
    ? t('cli:mcp.scopeHereAndOthers', { service: shownService(service), count })
    : t('cli:mcp.scopeHere', { service: shownService(service) });
}

async function readStream(input) {
  let text = '';
  for await (const chunk of input) text += chunk;
  return text;
}

function targetSummary(redacted) {
  if (redacted.type === 'stdio') {
    return [redacted.command, ...(redacted.args ?? [])].join(' ');
  }
  return redacted.url;
}

function liveStatusLabel(enabled, live) {
  if (!enabled) return t('settings:mcp.state.disabled');
  if (!live) return '';
  switch (live.state) {
    case 'ready':
      return live.tools !== undefined
        ? t('settings:mcp.state.readyTools', { count: live.tools })
        : t('settings:mcp.state.ready');
    case 'connecting':
      return t('settings:mcp.state.connecting');
    case 'error':
      return t('settings:mcp.state.error');
    case 'disabled':
      return t('settings:mcp.state.disabled');
    default:
      return t('settings:mcp.state.idle');
  }
}

function attachLiveFields(entry, live) {
  if (!live) return entry;
  const enabled = entry.enabled !== false;
  return {
    ...entry,
    state: enabled ? (live.state ?? 'idle') : 'disabled',
    ...(enabled && live.tools !== undefined ? { tools: live.tools } : {}),
    ...(enabled && live.error ? { error: live.error } : {}),
  };
}

function formatServerDetails(base, name, redacted, live, claudeName, enabled) {
  const statusText = live
    ? liveStatusLabel(enabled, live)
    : enabled
      ? t('cli:mcp.enabledState')
      : t('cli:mcp.disabled');
  const lines = [
    name,
    `  ${t('cli:mcp.fieldType')}: ${redacted.type}`,
    `  ${t('cli:mcp.fieldStatus')}: ${statusText}`,
  ];
  if (redacted.enabled !== false) {
    const services = Array.isArray(redacted.services)
      ? redacted.services.map(shownService).join(', ') || t('cli:mcp.noServices')
      : t('settings:mcp.allServices');
    lines.push(`  ${t('cli:mcp.fieldServices')}: ${services}`);
  }
  if (claudeName) {
    lines.push(`  ${t('cli:mcp.fieldClaudeName')}: ${claudeName}`);
  }
  if (enabled && live?.error) {
    lines.push(`  ${t('cli:mcp.fieldError')}: ${live.error}`);
  }
  if (redacted.type === 'stdio') {
    lines.push(`  ${t('cli:mcp.fieldCommand')}: ${targetSummary(redacted)}`);
    if (redacted.cwd) lines.push(`  ${t('cli:mcp.fieldCwd')}: ${redacted.cwd}`);
    if (redacted.env) {
      lines.push(
        `  ${t('cli:mcp.fieldEnv')}: ${Object.entries(redacted.env)
          .map(([key, value]) => `${key}=${value}`)
          .join(', ')}`,
      );
    }
  } else {
    lines.push(`  ${t('cli:mcp.fieldUrl')}: ${redacted.url}`);
    if (redacted.headers) {
      lines.push(
        `  ${t('cli:mcp.fieldHeaders')}: ${Object.entries(redacted.headers)
          .map(([key, value]) => `${key}: ${value}`)
          .join(', ')}`,
      );
    }
  }
  lines.push(`  ${t('cli:mcp.fieldFile')}: ${mcpFile(base)}`);
  return `${lines.join('\n')}\n`;
}

// `ccdt mcp`: manages this computer's local MCP server definitions in `<base>/mcp.json` (shared with
// the desktop client and picked up live by any running McpHub via `watchMcpConfig`). Works identically
// without a TTY so Claude can manage local MCPs for the user over SSH.
export async function mcpCommand(
  base,
  argv = [],
  { say, out, input = process.stdin, serverUrl, knownServices = () => [] } = {},
) {
  try {
    const [first, ...rest] = argv;
    if (first === 'help' || HELP_FLAGS.has(first)) {
      say(t('cli:mcp.usage'));
      return 0;
    }

    const action = !first || first === '--json' ? 'list' : first;
    const args = first === '--json' ? argv : rest;

    if (action === 'list') {
      const parsed = parseListFlags(args);
      if (parsed.help) return (say(t('cli:mcp.usage')), 0);
      const snapshot = await querySharedMcpHub(base);
      const liveByName = snapshot
        ? new Map(snapshot.statuses.map((item) => [item.name, item]))
        : null;
      const servers = listMcpServers(base).map(({ name, ...server }) => {
        const redacted = {
          name,
          ...redactMcpServer(server),
          ...(serverUrl ? { open: isMcpOpenTo(server, serverUrl) } : {}),
        };
        return liveByName ? attachLiveFields(redacted, liveByName.get(name)) : redacted;
      });
      if (parsed.json) {
        out(`${JSON.stringify(servers, null, 2)}\n`);
        return 0;
      }
      if (servers.length === 0) {
        out(`${t('cli:mcp.none')}\n`);
        return 0;
      }
      // On or off as the current service has it; with where else it is open.
      const lines = servers.map((server) => {
        const on = isMcpOpenTo(server, serverUrl);
        const scope = server.enabled === false ? '' : scopeLabel(server, serverUrl);
        const where = scope ? `  [${scope}]` : '';
        if (liveByName) {
          const status = liveStatusLabel(on, liveByName.get(server.name));
          return `${pad(server.name, 20)}${pad(server.type, 8)}${pad(status, 22)}${targetSummary(server)}${where}`;
        }
        const status = on ? '' : `  [${t('cli:mcp.disabled')}]`;
        return `${pad(server.name, 20)}${pad(server.type, 8)}${targetSummary(server)}${status}${where}`;
      });
      out(`${lines.join('\n')}\n`);
      return 0;
    }

    if (action === 'get') {
      const parsed = parseGetArgs(args);
      if (parsed.help) return (say(t('cli:mcp.usage')), 0);
      const server = getMcpServer(base, parsed.name);
      if (!server) {
        say(t('cli:mcp.unknown', { name: parsed.name }));
        return 1;
      }
      const snapshot = await querySharedMcpHub(base);
      const live = snapshot?.statuses.find((item) => item.name === parsed.name) ?? null;
      const redacted = redactMcpServer(server);
      const open = isMcpOpenTo(server, serverUrl);
      const claudeName = open ? readMcpClaudeName(base, parsed.name, serverUrl) : null;
      if (parsed.json) {
        const basePayload = {
          name: parsed.name,
          ...redacted,
          ...(serverUrl ? { open } : {}),
          ...(claudeName ? { claudeName } : {}),
        };
        const payload = live ? attachLiveFields(basePayload, live) : basePayload;
        out(`${JSON.stringify(payload, null, 2)}\n`);
        return 0;
      }
      out(formatServerDetails(base, parsed.name, redacted, live, claudeName, open));
      return 0;
    }

    if (action === 'add') {
      const parsed = parseAddArgs(args);
      if (parsed.help) return (say(t('cli:mcp.usage')), 0);
      const existed = isValidMcpName(parsed.name) && !!getMcpServer(base, parsed.name);
      let saved;
      try {
        saved = saveMcpServer(base, parsed.name, parsed.raw, {
          service: serverUrl,
          allServices: parsed.allServices,
        });
      } catch (error) {
        throw formatConfigError(error, parsed.name);
      }
      say(
        t(existed ? 'cli:mcp.updated' : 'cli:mcp.added', {
          name: parsed.name,
          scope: scopeNote(saved, serverUrl),
        }),
      );
      return 0;
    }

    if (action === 'add-json') {
      if (args.some((token) => HELP_FLAGS.has(token))) return (say(t('cli:mcp.usage')), 0);
      const allServices = args.includes('--all-services');
      const [name, rawJson, ...extra] = args.filter((token) => token !== '--all-services');
      if (!name || rawJson === undefined) {
        say(`${t('cli:mcp.missingJson')}\n\n${t('cli:mcp.usage')}`);
        return 2;
      }
      if (extra.length > 0) {
        say(t('cli:mcp.extraArgs', { arg: extra[0] }));
        return 2;
      }
      const jsonText = rawJson === '-' ? await readStream(input) : rawJson;
      let result;
      try {
        result = importMcpJson(base, jsonText, {
          singleName: name,
          service: serverUrl,
          allServices,
        });
      } catch (error) {
        throw formatConfigError(error, name);
      }
      say(
        t(result.updated.length > 0 ? 'cli:mcp.updated' : 'cli:mcp.added', {
          name,
          scope: scopeNote(getMcpServer(base, name), serverUrl),
        }),
      );
      return 0;
    }

    if (action === 'remove' || action === 'rm') {
      const parsed = parseSingleName(args);
      if (parsed.help) return (say(t('cli:mcp.usage')), 0);
      if (!removeMcpServer(base, parsed.name)) {
        say(t('cli:mcp.unknown', { name: parsed.name }));
        return 1;
      }
      say(t('cli:mcp.removed', { name: parsed.name }));
      return 0;
    }

    if (action === 'enable' || action === 'disable') {
      // On the current service, as the desktop client's switch is; on every service with --all-services, or when
      // there is no current service.
      const parsed = parseSingleName(args, { allServices: true });
      if (parsed.help) return (say(t('cli:mcp.usage')), 0);
      const enable = action === 'enable';
      const everywhere = parsed.allServices || !serverUrl;
      let updated;
      if (everywhere) {
        updated = setMcpServerEnabled(base, parsed.name, enable);
        if (updated && enable && updated.services)
          updated = saveMcpServer(base, parsed.name, updated, { allServices: true });
      } else {
        updated = setMcpServerOpen(base, parsed.name, serverUrl, enable, knownServices());
      }
      if (!updated) {
        say(t('cli:mcp.unknown', { name: parsed.name }));
        return 1;
      }
      say(
        everywhere
          ? t(enable ? 'cli:mcp.enabled' : 'cli:mcp.disabledDone', { name: parsed.name })
          : t(enable ? 'cli:mcp.enabledHere' : 'cli:mcp.disabledHere', {
              name: parsed.name,
              service: shownService(serverUrl),
            }),
      );
      return 0;
    }

    say(t('cli:mcp.usage'));
    return 2;
  } catch (error) {
    if (error?.exit !== undefined) {
      say(error.message);
      return error.exit;
    }
    throw error;
  }
}
