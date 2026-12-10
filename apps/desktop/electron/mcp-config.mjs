import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  watch,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { MAX_MCP_ERROR_LENGTH, MAX_MCP_SERVERS } from '@cc-desk-tunnel/protocol';

// Local MCP server definitions kept once per computer in the desktop client's user data directory,
// shared by the desktop app and ccdt across every service this computer connects to. The file
// follows Claude Code's `.mcp.json` shape (`{ "mcpServers": { ... } }`) so it can be edited by
// hand, pasted from docs, or maintained by Claude through `ccdt mcp`.
//
// Template variables (`${VAR}` and `${VAR:-default}`) are kept verbatim on disk and expanded only
// when starting an upstream on this computer; secrets never leave the device.
export { MAX_MCP_ERROR_LENGTH, MAX_MCP_SERVERS };
export const MAX_MCP_NAME_LENGTH = 48;
export const mcpFile = (base) => join(base, 'mcp.json');

// Tool names exposed to Claude are `mcp__<server>__<tool>` and split on `__`, so server names may
// contain only ASCII identifier characters and must never include consecutive underscores.
const NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,47}$/;
const HEADER_NAME_PATTERN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const TEMPLATE_PATTERN = /\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g;
const URL_IN_TEXT_PATTERN = /\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]+/gi;
const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const KNOWN_SERVER_KEYS = new Set([
  'type',
  'command',
  'args',
  'env',
  'cwd',
  'url',
  'headers',
  'enabled',
  'services',
]);
// How many services one entry may name as those it is open to.
const MAX_MCP_SERVICES = 64;

const sleepBuffer =
  typeof SharedArrayBuffer === 'function' ? new Int32Array(new SharedArrayBuffer(4)) : null;

function sleepSync(ms) {
  if (sleepBuffer) {
    try {
      Atomics.wait(sleepBuffer, 0, 0, ms);
      return;
    } catch {
      /* Fall back below if Atomics.wait is disallowed on this thread. */
    }
  }
  const end = Date.now() + ms;
  while (Date.now() < end) {
    /* Bounded fallback wait for transient Windows rename locks. */
  }
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function configError(code, message, extra) {
  return Object.assign(new Error(message), { code }, extra);
}

export function isValidMcpName(name) {
  return typeof name === 'string' && NAME_PATTERN.test(name) && !name.includes('__');
}

function isValidResolvedHttpUrl(value) {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed || /[\0\r\n\s]/.test(trimmed)) return false;
  try {
    const parsed = new URL(trimmed);
    return (parsed.protocol === 'http:' || parsed.protocol === 'https:') && parsed.hostname !== '';
  } catch {
    return false;
  }
}

function isValidHttpUrlTemplate(value) {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed || /[\0\r\n\s]/.test(trimmed)) return false;
  // Replace template expressions before parsing so static config checks allow templated hosts or
  // ports while still rejecting non-http(s) schemes and malformed URLs.
  const sample = trimmed.replace(TEMPLATE_PATTERN, (_match, _name, fallback) =>
    fallback !== undefined && fallback.length > 0 ? fallback : '1',
  );
  return isValidResolvedHttpUrl(sample);
}

function normalizeStringMap(raw, { headerNames = false } = {}) {
  if (raw === undefined) return { value: undefined };
  const reason = headerNames ? 'header' : 'env';
  if (!isPlainObject(raw))
    return { error: configError('INVALID_CONFIG', 'Expected an object map', { reason }) };
  const result = {};
  for (const [key, val] of Object.entries(raw)) {
    if (UNSAFE_KEYS.has(key) || !key) {
      return { error: configError('INVALID_CONFIG', 'Invalid map key', { reason }) };
    }
    if (headerNames) {
      if (!HEADER_NAME_PATTERN.test(key)) {
        return {
          error: configError('INVALID_CONFIG', `Invalid HTTP header name: ${key}`, { reason }),
        };
      }
      if (typeof val !== 'string' || /[\0\r\n]/.test(val)) {
        return {
          error: configError('INVALID_CONFIG', `Invalid HTTP header value for ${key}`, { reason }),
        };
      }
    } else {
      if (/[\0=]/.test(key)) {
        return {
          error: configError('INVALID_CONFIG', `Invalid environment variable name: ${key}`, {
            reason,
          }),
        };
      }
      if (typeof val !== 'string' || val.includes('\0')) {
        return {
          error: configError('INVALID_CONFIG', `Invalid environment variable value for ${key}`, {
            reason,
          }),
        };
      }
    }
    result[key] = val;
  }
  return { value: Object.keys(result).length > 0 ? result : undefined };
}

function extractExtraFields(raw) {
  const extras = {};
  for (const [key, value] of Object.entries(raw)) {
    if (UNSAFE_KEYS.has(key) || KNOWN_SERVER_KEYS.has(key)) continue;
    if (value !== undefined) extras[key] = value;
  }
  return extras;
}

// Validates and normalizes one server entry, keeping fields it does not know so that a newer version's
// settings survive an edit here. Returns `{ server }` or `{ error }`.
export function normalizeMcpServer(raw) {
  if (!isPlainObject(raw)) {
    return { error: configError('INVALID_CONFIG', 'MCP server definition must be an object') };
  }
  if (raw.enabled !== undefined && typeof raw.enabled !== 'boolean') {
    return { error: configError('INVALID_CONFIG', 'enabled must be a boolean') };
  }

  let transport;
  if (raw.type !== undefined) {
    if (typeof raw.type !== 'string') {
      return { error: configError('INVALID_CONFIG', 'type must be a string') };
    }
    const kind = raw.type.trim().toLowerCase();
    if (kind === 'stdio') transport = 'stdio';
    else if (kind === 'http' || kind === 'streamable-http') transport = 'http';
    else if (kind === 'sse') transport = 'sse';
    else {
      return {
        error: configError('UNSUPPORTED_TRANSPORT', `Unsupported MCP transport: ${raw.type}`, {
          transport: raw.type,
        }),
      };
    }
  } else if (typeof raw.command === 'string' && raw.command.trim() !== '') {
    transport = 'stdio';
  } else if (typeof raw.url === 'string' && raw.url.trim() !== '') {
    transport = 'http';
  } else {
    return {
      error: configError('INVALID_CONFIG', 'MCP server must specify either command or url'),
    };
  }

  const enabled = raw.enabled ?? true;
  const extras = extractExtraFields(raw);
  const services = normalizeServices(raw.services);
  if (services.error) return { error: services.error };

  if (transport === 'stdio') {
    if (typeof raw.command !== 'string') {
      return {
        error: configError('INVALID_CONFIG', 'stdio MCP server requires a command', {
          reason: 'command',
        }),
      };
    }
    const command = raw.command.trim();
    if (!command || /[\0\r\n]/.test(command)) {
      return {
        error: configError('INVALID_CONFIG', 'Invalid stdio command', { reason: 'command' }),
      };
    }
    let args;
    if (raw.args !== undefined) {
      if (!Array.isArray(raw.args)) {
        return { error: configError('INVALID_CONFIG', 'args must be an array of strings') };
      }
      for (const item of raw.args) {
        if (typeof item !== 'string' || item.includes('\0')) {
          return { error: configError('INVALID_CONFIG', 'args must contain valid strings') };
        }
      }
      if (raw.args.length > 0) args = [...raw.args];
    }
    const env = normalizeStringMap(raw.env);
    if (env.error) return { error: env.error };

    let cwd;
    if (raw.cwd !== undefined) {
      if (typeof raw.cwd !== 'string' || /[\0\r\n]/.test(raw.cwd)) {
        return { error: configError('INVALID_CONFIG', 'Invalid cwd') };
      }
      const trimmedCwd = raw.cwd.trim();
      if (trimmedCwd) cwd = trimmedCwd;
    }

    const server = { ...extras, type: 'stdio', command };
    if (args) server.args = args;
    if (env.value) server.env = env.value;
    if (cwd) server.cwd = cwd;
    server.enabled = enabled;
    if (services.value) server.services = services.value;
    return { server };
  }

  if (!isValidHttpUrlTemplate(raw.url)) {
    return {
      error: configError('INVALID_CONFIG', `${transport} MCP server requires a valid http(s) URL`, {
        reason: 'url',
      }),
    };
  }
  const headers = normalizeStringMap(raw.headers, { headerNames: true });
  if (headers.error) return { error: headers.error };

  const server = { ...extras, type: transport, url: raw.url.trim() };
  if (headers.value) server.headers = headers.value;
  server.enabled = enabled;
  if (services.value) server.services = services.value;
  return { server };
}

// The services an entry is open to, by address (`mcpServiceKey`); none written means every service.
function normalizeServices(raw) {
  if (raw === undefined) return {};
  if (!Array.isArray(raw) || raw.length > MAX_MCP_SERVICES) {
    return { error: configError('INVALID_CONFIG', 'services must be a list of service addresses') };
  }
  const value = [];
  for (const item of raw) {
    if (typeof item !== 'string' || !item.trim()) {
      return {
        error: configError('INVALID_CONFIG', 'services must be a list of service addresses'),
      };
    }
    const key = mcpServiceKey(item);
    if (!value.includes(key)) value.push(key);
  }
  return { value };
}

// One service whatever way its address is written, as connections and forwards key it.
export function mcpServiceKey(url) {
  const text = String(url ?? '').trim();
  if (!text) return '';
  try {
    return new URL(text).href;
  } catch {
    return text;
  }
}

// Whether the service at `service` may use the entry: it is on, and open to every service or to that one. Without a
// service, whether any service may.
export function isMcpOpenTo(server, service) {
  if (!server || server.enabled === false) return false;
  if (!Array.isArray(server.services)) return true;
  if (service === undefined || service === null) return server.services.length > 0;
  return server.services.includes(mcpServiceKey(service));
}

// Single-pass `${VAR}` and `${VAR:-default}` expansion matching Claude Code's `.mcp.json` syntax.
// Expanded results are only used in memory and are never written back to disk.
export function expandTemplate(text, env = process.env) {
  if (typeof text !== 'string') return text;
  return text.replace(TEMPLATE_PATTERN, (_match, name, fallback) => {
    const value = Object.hasOwn(env, name) ? env[name] : undefined;
    if (typeof value === 'string' && (fallback === undefined || value !== '')) return value;
    return fallback ?? '';
  });
}

// Resolves all template placeholders in a validated server entry against `env` for runtime use.
export function resolveMcpServer(server, env = process.env, { expand = true } = {}) {
  const checked = normalizeMcpServer(server);
  if (checked.error) throw checked.error;
  const normalized = checked.server;
  const resolveTemplate = (value) => (expand ? expandTemplate(value, env) : value);

  if (normalized.type === 'stdio') {
    const command = resolveTemplate(normalized.command).trim();
    if (!command || /[\0\r\n]/.test(command)) {
      throw configError('INVALID_CONFIG', 'Resolved stdio command is empty or invalid', {
        reason: 'command',
      });
    }
    const resolved = { ...normalized, command };
    if (normalized.args) {
      resolved.args = normalized.args.map(resolveTemplate);
    }
    if (normalized.env) {
      const expandedEnv = {};
      for (const [key, val] of Object.entries(normalized.env)) {
        const next = resolveTemplate(val);
        if (next.includes('\0')) {
          throw configError('INVALID_CONFIG', `Resolved env value for ${key} contains NUL`, {
            reason: 'env',
          });
        }
        expandedEnv[key] = next;
      }
      resolved.env = expandedEnv;
    }
    if (normalized.cwd) {
      const cwd = resolveTemplate(normalized.cwd).trim();
      if (/[\0\r\n]/.test(cwd)) {
        throw configError('INVALID_CONFIG', 'Resolved cwd is invalid');
      }
      if (cwd) resolved.cwd = cwd;
      else delete resolved.cwd;
    }
    return resolved;
  }

  const url = resolveTemplate(normalized.url).trim();
  if (!isValidResolvedHttpUrl(url)) {
    throw configError('INVALID_CONFIG', 'Resolved http MCP URL is not a valid http(s) URL', {
      reason: 'url',
    });
  }
  const resolved = { ...normalized, url };
  if (normalized.headers) {
    const expandedHeaders = {};
    for (const [key, val] of Object.entries(normalized.headers)) {
      const next = resolveTemplate(val);
      if (/[\0\r\n]/.test(next)) {
        throw configError('INVALID_CONFIG', `Resolved header value for ${key} is invalid`, {
          reason: 'header',
        });
      }
      expandedHeaders[key] = next;
    }
    resolved.headers = expandedHeaders;
  }
  return resolved;
}

function stripUrlSecrets(rawUrl) {
  // Trim trailing sentence punctuation so URLs embedded in error prose still parse cleanly.
  const match = /^(.*?)([.,;:!?)\]}]*)$/.exec(rawUrl);
  const candidate = match ? match[1] : rawUrl;
  const trailing = match ? match[2] : '';
  try {
    const parsed = new URL(candidate);
    parsed.username = '';
    parsed.password = '';
    parsed.search = '';
    parsed.hash = '';
    return parsed.href + trailing;
  } catch {
    return candidate.replace(/\/\/[^/@\s]+@/, '//').replace(/[?#].*$/, '') + trailing;
  }
}

function collectSecrets(config) {
  const secrets = new Set();
  const addSecret = (value) => {
    if (typeof value !== 'string') return;
    const trimmed = value.trim();
    if (trimmed.length >= 4) secrets.add(trimmed);
    // Also collect individual tokens inside header values like "Bearer <token>" or "Basic <b64>".
    for (const part of trimmed.split(/\s+/)) {
      if (part.length >= 6 && !/^(?:bearer|basic|token|apikey)$/i.test(part)) {
        secrets.add(part);
      }
    }
  };
  if (!config || typeof config !== 'object') return [];
  if (isPlainObject(config.headers)) {
    for (const value of Object.values(config.headers)) addSecret(value);
  }
  if (isPlainObject(config.env)) {
    for (const value of Object.values(config.env)) addSecret(value);
  }
  if (typeof config.url === 'string') {
    try {
      const parsed = new URL(config.url);
      if (parsed.password) addSecret(decodeURIComponent(parsed.password));
      if (parsed.username) addSecret(decodeURIComponent(parsed.username));
      for (const val of parsed.searchParams.values()) addSecret(val);
    } catch {
      /* URL may contain unexpanded templates or be malformed; regex redaction still runs. */
    }
  }
  return [...secrets].sort((a, b) => b.length - a.length);
}

// Sanitizes an upstream error before it is placed in `mcp.offer` and broadcast to clients:
// strips URL credentials/query strings, redacts configured header/env values and auth tokens,
// collapses whitespace, and caps length at `MAX_MCP_ERROR_LENGTH`.
export function sanitizeMcpError(error, config) {
  // Only the message is ever shown: never a stack, nor whatever else a thrown value would turn into.
  let text = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  text = text.replace(/\s+/g, ' ').trim();
  if (!text) return '';

  text = text.replace(URL_IN_TEXT_PATTERN, stripUrlSecrets);
  for (const secret of collectSecrets(config)) {
    if (text.includes(secret)) text = text.replaceAll(secret, '[redacted]');
  }
  text = text.replace(
    /(\bauthorization\s*[:=]\s*)(?:(?:bearer|basic|token)\s+)?[^\s,;'"}\]]+/gi,
    '$1[redacted]',
  );
  text = text.replace(/\b(bearer|basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, '$1 [redacted]');

  if (text.length > MAX_MCP_ERROR_LENGTH) {
    text = `${text.slice(0, MAX_MCP_ERROR_LENGTH - 1)}…`;
  }
  return text;
}

// Masks URL credentials, query parameter values, and fragments for display/JSON output while
// preserving the host, path, and template placeholders like `${PORT}`.
export function redactMcpUrl(rawUrl) {
  if (typeof rawUrl !== 'string') return '';
  const redactQuery = (search) => {
    if (!search || search === '?') return '';
    const body = search.slice(1);
    const parts = body.split('&').map((part) => {
      if (!part) return part;
      const eq = part.indexOf('=');
      return eq >= 0 ? `${part.slice(0, eq)}=***` : '***';
    });
    return `?${parts.join('&')}`;
  };
  try {
    const parsed = new URL(rawUrl);
    const auth = parsed.username || parsed.password ? '***@' : '';
    const query = redactQuery(parsed.search);
    const hash = parsed.hash ? '#***' : '';
    return `${parsed.protocol}//${auth}${parsed.host}${parsed.pathname}${query}${hash}`;
  } catch {
    const hashIdx = rawUrl.indexOf('#');
    const beforeHash = hashIdx >= 0 ? rawUrl.slice(0, hashIdx) : rawUrl;
    const hash = hashIdx >= 0 ? '#***' : '';
    const queryIdx = beforeHash.indexOf('?');
    const base = queryIdx >= 0 ? beforeHash.slice(0, queryIdx) : beforeHash;
    const query = queryIdx >= 0 ? redactQuery(beforeHash.slice(queryIdx)) : '';
    return `${base.replace(/(\/\/)[^/@\s]+@/, '$1***@')}${query}${hash}`;
  }
}

// Returns a copy of a server definition safe for terminal or `--json` output: environment variable
// values, HTTP header values, and URL credentials/query values are replaced with `***`.
export function redactMcpServer(server) {
  if (!isPlainObject(server)) return server;
  const copy = { ...server };
  if (typeof copy.url === 'string') {
    copy.url = redactMcpUrl(copy.url);
  }
  if (isPlainObject(copy.env)) {
    copy.env = Object.fromEntries(Object.keys(copy.env).map((key) => [key, '***']));
  }
  if (isPlainObject(copy.headers)) {
    copy.headers = Object.fromEntries(Object.keys(copy.headers).map((key) => [key, '***']));
  }
  return copy;
}

function readRawFile(base) {
  try {
    const parsed = JSON.parse(readFileSync(mcpFile(base), 'utf8'));
    return isPlainObject(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

export function readMcpConfig(base, { onSkip } = {}) {
  const saved = readRawFile(base);
  const rawServers = isPlainObject(saved.mcpServers) ? saved.mcpServers : {};
  const mcpServers = {};
  let count = 0;

  for (const [name, entry] of Object.entries(rawServers)) {
    if (UNSAFE_KEYS.has(name) || !isValidMcpName(name)) {
      onSkip?.(name, 'INVALID_NAME');
      continue;
    }
    if (count >= MAX_MCP_SERVERS) {
      onSkip?.(name, 'TOO_MANY');
      continue;
    }
    const normalized = normalizeMcpServer(entry);
    if (normalized.error) {
      onSkip?.(name, normalized.error.code);
      continue;
    }
    mcpServers[name] = normalized.server;
    count++;
  }
  return { mcpServers };
}

export function listMcpServers(base) {
  return Object.entries(readMcpConfig(base).mcpServers).map(([name, server]) => ({
    name,
    ...server,
  }));
}

export function getMcpServer(base, name) {
  if (!isValidMcpName(name)) return undefined;
  return readMcpConfig(base).mcpServers[name];
}

function writeMcpServers(base, mcpServers) {
  mkdirSync(base, { recursive: true });
  const existing = readRawFile(base);
  const doc = {};
  for (const [key, value] of Object.entries(existing)) {
    if (UNSAFE_KEYS.has(key) || key === 'mcpServers') continue;
    doc[key] = value;
  }
  doc.mcpServers = mcpServers;

  const target = mcpFile(base);
  const temp = `${target}.${randomBytes(6).toString('hex')}`;
  writeFileSync(temp, `${JSON.stringify(doc, null, 2)}\n`, { mode: 0o600 });

  // On Windows, a concurrent reader or file indexer can briefly lock the target during rename.
  for (let attempt = 0; ; attempt++) {
    try {
      renameSync(temp, target);
      return;
    } catch (error) {
      const transient = error?.code === 'EPERM' || error?.code === 'EBUSY';
      if (!transient || attempt >= 5) {
        try {
          unlinkSync(temp);
        } catch {
          /* Best-effort cleanup of temp file. */
        }
        throw error;
      }
      sleepSync((attempt + 1) * 15);
    }
  }
}

function validateForSave(current, name, raw) {
  if (!isValidMcpName(name)) {
    throw configError('INVALID_NAME', `Invalid MCP server name: ${String(name ?? '')}`);
  }
  const normalized = normalizeMcpServer(raw);
  if (normalized.error) throw normalized.error;
  const exists = Object.hasOwn(current, name);
  if (!exists && Object.keys(current).length >= MAX_MCP_SERVERS) {
    throw configError('TOO_MANY', `Cannot exceed ${MAX_MCP_SERVERS} MCP servers`, {
      count: MAX_MCP_SERVERS,
    });
  }
  return normalized.server;
}

export function checkMcpServer(base, name, raw) {
  const { mcpServers } = readMcpConfig(base);
  return validateForSave(mcpServers, name, raw);
}

// Where an entry saved without `services` is open: a new one to `service` alone when one is given, else to every
// service; one already there stays as open as it was. `allServices` opens it to every service either way.
function scoped(server, previous, { service, allServices } = {}) {
  if (allServices) {
    const { services: _all, ...open } = server;
    return open;
  }
  if (server.services) return server;
  if (previous) return previous.services ? { ...server, services: previous.services } : server;
  const key = mcpServiceKey(service);
  return key ? { ...server, services: [key] } : server;
}

export function saveMcpServer(base, name, raw, scope) {
  const { mcpServers } = readMcpConfig(base);
  const server = scoped(validateForSave(mcpServers, name, raw), mcpServers[name], scope);
  mcpServers[name] = server;
  writeMcpServers(base, mcpServers);
  return server;
}

export function removeMcpServer(base, name) {
  if (!isValidMcpName(name)) return false;
  const { mcpServers } = readMcpConfig(base);
  if (!Object.hasOwn(mcpServers, name)) return false;
  delete mcpServers[name];
  writeMcpServers(base, mcpServers);
  return true;
}

export function setMcpServerEnabled(base, name, enabled) {
  if (!isValidMcpName(name)) return undefined;
  const { mcpServers } = readMcpConfig(base);
  if (!Object.hasOwn(mcpServers, name)) return undefined;
  const updated = { ...mcpServers[name], enabled: !!enabled };
  mcpServers[name] = updated;
  writeMcpServers(base, mcpServers);
  return updated;
}

// Opens the entry to the service at `service` or closes it there. One open to every service and closed here stays
// open to the other services in `known`; one that was off is turned on for this service alone.
export function setMcpServerOpen(base, name, service, open, known = []) {
  if (!isValidMcpName(name)) return undefined;
  const key = mcpServiceKey(service);
  if (!key) return undefined;
  const { mcpServers } = readMcpConfig(base);
  if (!Object.hasOwn(mcpServers, name)) return undefined;
  const current = mcpServers[name];
  const updated = { ...current };
  if (open) {
    if (current.enabled === false) {
      updated.enabled = true;
      updated.services = [key];
    } else if (current.services && !current.services.includes(key)) {
      updated.services = [...current.services, key];
    }
  } else {
    const others = current.services ?? known.map(mcpServiceKey);
    updated.services = [...new Set(others)].filter((other) => other && other !== key);
  }
  mcpServers[name] = updated;
  writeMcpServers(base, mcpServers);
  return updated;
}

// Parses a pasted JSON snippet or `ccdt mcp add-json` payload into validated MCP server entries.
// Accepts `{ "mcpServers": { ... } }`, a bare `{ "<name>": { ... } }` map, or (when `singleName`
// is provided) a single server object.
export function parseMcpJson(input, { singleName } = {}) {
  let parsed = input;
  if (typeof input === 'string') {
    try {
      parsed = JSON.parse(input);
    } catch {
      throw configError('INVALID_JSON', 'Invalid JSON');
    }
  }
  if (!isPlainObject(parsed)) {
    throw configError('INVALID_JSON', 'Expected a JSON object');
  }

  if (singleName !== undefined) {
    if (!isValidMcpName(singleName)) {
      throw configError('INVALID_NAME', `Invalid MCP server name: ${String(singleName ?? '')}`);
    }
    const normalized = normalizeMcpServer(parsed);
    if (normalized.error) throw normalized.error;
    return { servers: { [singleName]: normalized.server }, skipped: [] };
  }

  let candidateMap;
  if (parsed.mcpServers !== undefined) {
    if (!isPlainObject(parsed.mcpServers)) {
      throw configError('INVALID_CONFIG', 'mcpServers must be an object');
    }
    candidateMap = parsed.mcpServers;
  } else if (
    typeof parsed.command !== 'string' &&
    typeof parsed.url !== 'string' &&
    typeof parsed.type !== 'string'
  ) {
    candidateMap = parsed;
  } else {
    throw configError(
      'INVALID_CONFIG',
      'Paste a { "mcpServers": { ... } } object or provide a server name',
      { reason: 'needName' },
    );
  }

  const servers = {};
  const skipped = [];
  for (const [name, entry] of Object.entries(candidateMap)) {
    if (UNSAFE_KEYS.has(name) || !isValidMcpName(name)) {
      skipped.push({ name, code: 'INVALID_NAME', reason: 'Invalid server name' });
      continue;
    }
    const normalized = normalizeMcpServer(entry);
    if (normalized.error) {
      skipped.push({
        name,
        code: normalized.error.code,
        reason: normalized.error.message,
      });
      continue;
    }
    servers[name] = normalized.server;
  }
  return { servers, skipped };
}

export function importMcpJson(base, input, { singleName, service, allServices } = {}) {
  const { servers, skipped } = parseMcpJson(input, { singleName });
  const names = Object.keys(servers);
  if (names.length === 0) {
    throw configError('NO_SERVERS', 'No valid MCP servers found in JSON', { skipped });
  }
  const { mcpServers } = readMcpConfig(base);
  const added = [];
  const updated = [];
  for (const name of names) {
    if (Object.hasOwn(mcpServers, name)) updated.push(name);
    else added.push(name);
  }
  if (Object.keys(mcpServers).length + added.length > MAX_MCP_SERVERS) {
    throw configError('TOO_MANY', `Cannot exceed ${MAX_MCP_SERVERS} MCP servers`, {
      count: MAX_MCP_SERVERS,
    });
  }
  for (const name of names)
    mcpServers[name] = scoped(servers[name], mcpServers[name], { service, allServices });
  writeMcpServers(base, mcpServers);
  return { added, updated, skipped, servers };
}

// Watches the directory holding `mcp.json` so atomic temp-file renames from any process (desktop
// app, ccdt, or manual edits) trigger `changed` after a short debounce. Returns a stop function.
export function watchMcpConfig(base, changed, { debounceMs = 150 } = {}) {
  mkdirSync(base, { recursive: true });
  let timer;
  let watcher;
  try {
    watcher = watch(base, (_event, name) => {
      if (name && !String(name).startsWith('mcp.json')) return;
      clearTimeout(timer);
      timer = setTimeout(changed, debounceMs);
    });
    watcher.on('error', () => {});
  } catch {
    /* Directory watching is best-effort on filesystems that do not support it. */
  }
  return () => {
    clearTimeout(timer);
    watcher?.close();
  };
}

const MCP_CC_NAME_PATTERN = /^[a-z0-9][A-Za-z0-9_-]{0,59}$/;

export const mcpNamesFile = (base) => join(base, 'mcp-names.json');

const serviceKeyOf = mcpServiceKey;

function isValidCcMcpName(value) {
  return typeof value === 'string' && MCP_CC_NAME_PATTERN.test(value) && !value.includes('__');
}

function sanitizeNamesMap(raw) {
  if (!isPlainObject(raw)) return {};
  const entries = [];
  for (const [name, ccName] of Object.entries(raw)) {
    if (!UNSAFE_KEYS.has(name) && isValidMcpName(name) && isValidCcMcpName(ccName)) {
      entries.push([name, ccName]);
    }
  }
  entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return Object.fromEntries(entries);
}

function readMcpNamesMap(base) {
  try {
    const parsed = JSON.parse(readFileSync(mcpNamesFile(base), 'utf8'));
    if (!isPlainObject(parsed) || !isPlainObject(parsed.services)) return {};
    const out = {};
    for (const [serviceUrl, map] of Object.entries(parsed.services)) {
      const service = serviceKeyOf(serviceUrl);
      if (!service) continue;
      const clean = sanitizeNamesMap(map);
      if (Object.keys(clean).length > 0) out[service] = clean;
    }
    return out;
  } catch {
    return {};
  }
}

// Persists the server-assigned Claude MCP server names (`devices[].mcps[].ccName`) per service URL
// in `<base>/mcp-names.json` so `ccdt mcp get` shows the exact server-computed name without
// duplicating truncation logic on the client.
export function saveMcpClaudeNames(base, serviceUrl, names) {
  if (!base || !serviceUrl) return false;
  const service = serviceKeyOf(serviceUrl);
  if (!service) return false;
  const clean = sanitizeNamesMap(names);
  const services = readMcpNamesMap(base);
  const previous = services[service] ?? {};
  if (JSON.stringify(previous) === JSON.stringify(clean)) return false;
  if (Object.keys(clean).length > 0) services[service] = clean;
  else delete services[service];
  mkdirSync(base, { recursive: true });
  const target = mcpNamesFile(base);
  const temporary = `${target}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  writeFileSync(temporary, `${JSON.stringify({ services }, null, 2)}\n`, { mode: 0o600 });
  if (process.platform !== 'win32') {
    try {
      chmodSync(temporary, 0o600);
    } catch {
      /* Best-effort permission hardening. */
    }
  }
  let renamed = false;
  try {
    for (let attempt = 0; attempt < 6; attempt++) {
      try {
        renameSync(temporary, target);
        renamed = true;
        break;
      } catch (error) {
        if (attempt === 5 || (error?.code !== 'EPERM' && error?.code !== 'EBUSY')) {
          throw error;
        }
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10 * (attempt + 1));
      }
    }
  } finally {
    if (!renamed) {
      try {
        rmSync(temporary, { force: true });
      } catch {
        /* Ignore cleanup errors. */
      }
    }
  }
  return true;
}

// Returns the server-assigned Claude MCP name for `serverName` on `serviceUrl`, or if `serviceUrl`
// is omitted and all recorded services agree on one unique name, returns that name.
export function readMcpClaudeName(base, serverName, serviceUrl) {
  if (!base || !isValidMcpName(serverName)) return null;
  const services = readMcpNamesMap(base);
  if (serviceUrl) {
    return services[serviceKeyOf(serviceUrl)]?.[serverName] ?? null;
  }
  const unique = new Set(
    Object.values(services)
      .map((map) => map[serverName])
      .filter((value) => typeof value === 'string' && value.length > 0),
  );
  return unique.size === 1 ? [...unique][0] : null;
}
