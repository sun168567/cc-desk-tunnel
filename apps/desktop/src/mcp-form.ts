export type McpTransport = 'stdio' | 'http' | 'sse';

export const MAX_MCP_NAME_LENGTH = 48;

const NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,47}$/;
const TEMPLATE_PATTERN = /\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g;
const ENV_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;

const GENERIC_NAMES = new Set([
  'mcp',
  'mcp-server',
  'mcp_server',
  'server',
  'cli',
  'mcp-cli',
  'mcp_cli',
]);
const GENERIC_SCRIPT_STEMS = new Set([
  'index',
  'main',
  'server',
  'cli',
  'app',
  'mcp',
  'mcp-server',
  'mcp_server',
  'run',
  'start',
  'entry',
]);
const GENERIC_DIRS = new Set([
  'dist',
  'build',
  'out',
  'src',
  'lib',
  'bin',
  'scripts',
  'target',
  'release',
  'debug',
  '.',
  '..',
]);
const SYSTEM_DIRS = new Set([
  'usr',
  'local',
  'opt',
  'home',
  'users',
  'tmp',
  'temp',
  'var',
  'program files',
  'program files (x86)',
  'appdata',
  'roaming',
]);
const GENERIC_HOST_PREFIXES = new Set(['www', 'mcp', 'api', 'sse', 'app']);
const SECOND_LEVEL_TLDS = new Set(['co', 'com', 'org', 'net', 'gov', 'edu', 'ac']);
const GENERIC_URL_SEGMENTS = new Set([
  'mcp',
  'sse',
  'api',
  'v1',
  'v2',
  'v3',
  'rpc',
  'http',
  'stream',
  'events',
  'message',
  'messages',
  'endpoint',
  'server',
]);

const PACKAGE_RUNNERS = new Set(['npx', 'pnpx', 'bunx']);
const SCRIPT_RUNNERS = new Set([
  'node',
  'bun',
  'deno',
  'python',
  'python3',
  'py',
  'ruby',
  'perl',
  'php',
  'tsx',
  'ts-node',
]);

const NPX_VALUE_FLAGS = new Set(['-p', '--package', '-c', '--call', '--prefix']);
const UVX_VALUE_FLAGS = new Set([
  '--from',
  '--with',
  '--with-requirements',
  '--python',
  '-p',
  '--index-url',
  '-i',
  '--extra-index-url',
]);
const UV_VALUE_FLAGS = new Set([...UVX_VALUE_FLAGS, '--directory', '--project']);
const SCRIPT_VALUE_FLAGS = new Set([
  '-r',
  '--require',
  '--import',
  '--env-file',
  '--conditions',
  '-C',
  '-W',
  '-X',
]);
const DOCKER_VALUE_FLAGS = new Set([
  '-e',
  '--env',
  '--env-file',
  '-v',
  '--volume',
  '--mount',
  '-p',
  '--publish',
  '--name',
  '--network',
  '--net',
  '-w',
  '--workdir',
  '-u',
  '--user',
  '--entrypoint',
  '--platform',
  '--label',
  '-l',
  '--add-host',
  '--hostname',
  '-h',
  '--cpus',
  '-m',
  '--memory',
  '--ipc',
  '--pid',
]);

export function transportLabel(transport: McpTransport): string {
  return transport === 'stdio' ? 'stdio' : transport === 'sse' ? 'SSE' : 'Streamable HTTP';
}

export function isValidMcpName(name: string): boolean {
  return NAME_PATTERN.test(name) && !name.includes('__');
}

// Splits a command line into tokens, honouring single and double quotes while keeping Windows
// backslashes intact (`"C:\Program Files\My MCP\server.exe"` or `C:\Users\me\mcp.exe`). Only a
// run of backslashes immediately before `"` inside double quotes escapes the quote, matching
// standard Windows argv quoting so both `"say \"hi\""` and `"C:\My Folder\\"` work cleanly.
export function splitArgs(input: string): string[] {
  const args: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  let hasToken = false;

  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (quote) {
      if (quote === '"' && ch === '\\') {
        let slashes = 1;
        while (i + slashes < input.length && input[i + slashes] === '\\') slashes++;
        if (i + slashes < input.length && input[i + slashes] === '"') {
          current += '\\'.repeat(Math.floor(slashes / 2));
          if (slashes % 2 === 1) {
            current += '"';
          } else {
            quote = null;
          }
          i += slashes;
          continue;
        }
      }
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      hasToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (hasToken) {
        args.push(current);
        current = '';
        hasToken = false;
      }
      continue;
    }
    current += ch;
    hasToken = true;
  }
  if (hasToken) args.push(current);
  return args;
}

// Normalizes arbitrary text into a valid lowercase MCP server name (ASCII `[a-z0-9_-]`, starting
// with a letter or digit, no consecutive `__`, max 48 chars), or `''` if nothing usable remains.
export function normalizeMcpName(raw: string): string {
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/_{2,}/g, '_')
    .replace(/-{2,}/g, '-')
    .replace(/^[^a-z0-9]+/, '')
    .replace(/[-_]+$/, '');
  if (!cleaned) return '';
  return cleaned.slice(0, MAX_MCP_NAME_LENGTH).replace(/[-_]+$/, '');
}

function stripMcpAffixes(raw: string): string {
  const lower = raw.toLowerCase();
  if (GENERIC_NAMES.has(lower)) return '';
  const stripped = lower
    .replace(/^(?:mcp[-_]server[-_]|server[-_]|mcp[-_])/, '')
    .replace(/(?:[-_]mcp[-_]server|[-_]server[-_]mcp|[-_]mcp|[-_]server)$/, '');
  return GENERIC_NAMES.has(stripped) ? '' : stripped;
}

function executableBase(token: string): string {
  const parts = token.split(/[\\/]/).filter(Boolean);
  const last = (parts[parts.length - 1] ?? '').toLowerCase();
  return last.replace(/\.(?:exe|cmd|bat|ps1|sh)$/, '');
}

function nextPositional(
  tokens: string[],
  start: number,
  valueFlags: Set<string>,
): string | undefined {
  for (let i = start; i < tokens.length; i++) {
    const token = tokens[i];
    if (token === '--') return tokens[i + 1];
    if (token.startsWith('-')) {
      const flag = token.includes('=') ? token.slice(0, token.indexOf('=')) : token;
      if (!token.includes('=') && valueFlags.has(flag)) i++;
      continue;
    }
    return token;
  }
  return undefined;
}

function extractPackageName(rawToken: string): string {
  const token = rawToken.replace(/^(?:npm|jsr):/i, '');
  if (/^(?:git\+)?https?:\/\//i.test(token)) {
    const parts = token
      .replace(/\.git$/i, '')
      .split('/')
      .filter(Boolean);
    const tail = parts[parts.length - 1] ?? '';
    return normalizeMcpName(stripMcpAffixes(tail) || tail);
  }
  if (token.startsWith('@') && token.includes('/')) {
    const slash = token.indexOf('/');
    const scope = token.slice(1, slash);
    const pkgRaw = token.slice(slash + 1).replace(/@.*$/, '');
    const pkg = stripMcpAffixes(pkgRaw);
    if (pkg) return normalizeMcpName(pkg);
    return normalizeMcpName(stripMcpAffixes(scope) || scope);
  }
  const bare = token.replace(/(?:@|==|>=|<=|~=|!=|<|>|\[).*$/, '');
  return normalizeMcpName(stripMcpAffixes(bare) || bare);
}

function extractPathName(token: string): string {
  const segments = token.split(/[\\/]/).filter(Boolean);
  if (segments.length === 0) return '';
  const file = segments[segments.length - 1];
  const stem = file.replace(/\.(?:m?js|cjs|m?ts|cts|py|rb|sh|ps1|exe|cmd|bat|bin)$/i, '');
  const lowerStem = stem.toLowerCase();
  if (!GENERIC_SCRIPT_STEMS.has(lowerStem)) {
    return normalizeMcpName(stripMcpAffixes(stem) || stem);
  }
  for (let i = segments.length - 2; i >= 0; i--) {
    const dir = segments[i];
    const lower = dir.toLowerCase();
    if (/^[a-zA-Z]:$/.test(dir) || SYSTEM_DIRS.has(lower)) break;
    if (GENERIC_DIRS.has(lower)) continue;
    const candidate = normalizeMcpName(stripMcpAffixes(dir) || dir);
    if (candidate) return candidate;
    break;
  }
  return normalizeMcpName(stem);
}

function unwrapCommand(tokens: string[]): string[] {
  let current = tokens;
  for (let depth = 0; depth < 4 && current.length > 0; depth++) {
    const base = executableBase(current[0]);
    if (base === 'env') {
      let i = 1;
      while (i < current.length) {
        const tok = current[i];
        if (tok === '-u' || tok === '--unset') {
          i += 2;
        } else if (tok.startsWith('-') || ENV_ASSIGNMENT.test(tok)) {
          i++;
        } else {
          break;
        }
      }
      current = current.slice(i);
      continue;
    }
    if (base === 'cmd') {
      const idx = current.findIndex((tok, i) => i > 0 && /^\/[ck]$/i.test(tok));
      if (idx > 0 && idx + 1 < current.length) {
        const rest = current.slice(idx + 1);
        current = rest.length === 1 && /\s/.test(rest[0]) ? splitArgs(rest[0]) : rest;
        continue;
      }
      break;
    }
    if (base === 'sh' || base === 'bash' || base === 'zsh') {
      const idx = current.findIndex((tok, i) => i > 0 && tok === '-c');
      if (idx > 0 && idx + 1 < current.length) {
        current = splitArgs(current[idx + 1]);
        continue;
      }
      break;
    }
    if (base === 'powershell' || base === 'pwsh') {
      const idx = current.findIndex((tok, i) => i > 0 && /^-c(?:ommand)?$/i.test(tok));
      if (idx > 0 && idx + 1 < current.length) {
        const rest = current.slice(idx + 1);
        current = rest.length === 1 && /\s/.test(rest[0]) ? splitArgs(rest[0]) : rest;
        continue;
      }
      break;
    }
    break;
  }
  return current;
}

function suggestFromTokens(rawTokens: string[]): string {
  const tokens = unwrapCommand(rawTokens);
  if (tokens.length === 0) return '';
  const base = executableBase(tokens[0]);
  if (!base) return '';

  if (PACKAGE_RUNNERS.has(base)) {
    const pkg = nextPositional(tokens, 1, NPX_VALUE_FLAGS);
    return pkg ? extractPackageName(pkg) : '';
  }

  if (
    (base === 'npm' && (tokens[1] === 'exec' || tokens[1] === 'x')) ||
    (base === 'pnpm' && (tokens[1] === 'dlx' || tokens[1] === 'exec')) ||
    (base === 'yarn' && tokens[1] === 'dlx') ||
    (base === 'bun' && tokens[1] === 'x') ||
    (base === 'pipx' && tokens[1] === 'run')
  ) {
    const pkg = nextPositional(tokens, 2, NPX_VALUE_FLAGS);
    return pkg ? extractPackageName(pkg) : '';
  }

  if (base === 'uvx') {
    const pkg = nextPositional(tokens, 1, UVX_VALUE_FLAGS);
    return pkg ? extractPackageName(pkg) : '';
  }

  if (base === 'uv') {
    let start = 1;
    if (tokens[1] === 'tool' && tokens[2] === 'run') start = 3;
    else if (tokens[1] === 'run') start = 2;
    else return '';
    for (let i = start; i < tokens.length; i++) {
      const tok = tokens[i];
      if (tok === '--') {
        const next = tokens.slice(i + 1);
        return next.length > 0 ? suggestFromTokens(next) : '';
      }
      if (tok.startsWith('-')) {
        const flag = tok.includes('=') ? tok.slice(0, tok.indexOf('=')) : tok;
        if (!tok.includes('=') && UV_VALUE_FLAGS.has(flag)) i++;
        continue;
      }
      if (SCRIPT_RUNNERS.has(executableBase(tok))) return suggestFromTokens(tokens.slice(i));
      return /[\\/]|\.[a-z0-9]+$/i.test(tok) ? extractPathName(tok) : extractPackageName(tok);
    }
    return '';
  }

  if (base === 'docker' || base === 'podman') {
    if (tokens[1] !== 'run') return '';
    const image = nextPositional(tokens, 2, DOCKER_VALUE_FLAGS);
    if (!image) return '';
    const noDigest = image.split('@')[0];
    const parts = noDigest.split('/').filter(Boolean);
    if (parts.length === 0) return '';
    const last = parts[parts.length - 1].replace(/:[^/]*$/, '');
    const cleaned = stripMcpAffixes(last);
    if (cleaned) return normalizeMcpName(cleaned);
    if (parts.length >= 2) {
      const prev = parts[parts.length - 2];
      if (!prev.includes('.')) return normalizeMcpName(stripMcpAffixes(prev) || prev);
    }
    return normalizeMcpName(last);
  }

  if (SCRIPT_RUNNERS.has(base)) {
    let start = 1;
    if (base === 'deno' && tokens[1] === 'run') start = 2;
    for (let i = start; i < tokens.length; i++) {
      const tok = tokens[i];
      if (tok === '--') {
        const target = tokens[i + 1];
        return target ? extractPathName(target) : '';
      }
      if ((base === 'python' || base === 'python3' || base === 'py') && tok === '-m') {
        const mod = tokens[i + 1];
        if (!mod) return '';
        const tail = mod.split('.').filter(Boolean).pop() ?? mod;
        return normalizeMcpName(stripMcpAffixes(tail) || tail);
      }
      if (tok === '-e' || tok === '--eval' || tok === '-c') return '';
      if (tok.startsWith('-')) {
        const flag = tok.includes('=') ? tok.slice(0, tok.indexOf('=')) : tok;
        if (!tok.includes('=') && SCRIPT_VALUE_FLAGS.has(flag)) i++;
        continue;
      }
      if (/^(?:npm|jsr):/i.test(tok)) return extractPackageName(tok);
      return extractPathName(tok);
    }
    return '';
  }

  return extractPathName(tokens[0]);
}

// Suggests a valid MCP server name from a stdio launch command line (e.g.
// `npx -y @playwright/mcp@latest` -> `playwright`, `uvx mcp-server-fetch` -> `fetch`).
export function suggestNameFromCommand(commandLine: string): string {
  return suggestFromTokens(splitArgs(commandLine));
}

// Suggests a valid MCP server name from an HTTP/SSE URL (e.g. `https://docs.example.com/mcp` ->
// `docs`, `https://mcp.figma.com/mcp` -> `figma`, `http://127.0.0.1:3845/mcp` -> `mcp-3845`).
export function suggestNameFromUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed || /\s/.test(trimmed)) return '';

  const sample = trimmed.replace(TEMPLATE_PATTERN, (_match, _name, fallback) =>
    fallback !== undefined && fallback.length > 0 ? fallback : '1',
  );
  let parsed: URL;
  try {
    parsed = new URL(sample);
  } catch {
    return '';
  }
  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !parsed.hostname) return '';

  const host = parsed.hostname.toLowerCase();
  const isLoopbackOrIp =
    host === 'localhost' || /^\d+(?:\.\d+){3}$/.test(host) || host.includes(':');

  if (isLoopbackOrIp) {
    // Check path segments from the raw URL (skipping templated segments) for a meaningful service name.
    const rawPath = trimmed.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/?#]*/i, '').replace(/[?#].*$/, '');
    for (const part of rawPath.split('/').filter(Boolean)) {
      if (part.includes('${')) continue;
      let decoded = part;
      try {
        decoded = decodeURIComponent(part);
      } catch {
        // Keep raw segment if percent-encoding is incomplete while typing.
      }
      if (GENERIC_URL_SEGMENTS.has(decoded.toLowerCase())) continue;
      const candidate = normalizeMcpName(stripMcpAffixes(decoded) || decoded);
      if (candidate) return candidate;
    }
    // Check whether the port is a literal number (not a `${PORT}` template placeholder).
    const authority = trimmed.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '').split(/[/?#]/)[0] ?? '';
    const hostPort = authority.includes('@')
      ? authority.slice(authority.lastIndexOf('@') + 1)
      : authority;
    const portMatch = /:(\d+)$/.exec(hostPort);
    if (portMatch) return normalizeMcpName(`mcp-${portMatch[1]}`);
    return host === 'localhost' ? 'localhost' : 'local';
  }

  const labels = host.split('.').filter(Boolean);
  if (labels.length === 0) return '';
  let idx = 0;
  while (
    labels.length - idx >= 3 &&
    GENERIC_HOST_PREFIXES.has(labels[idx]) &&
    !(labels.length - idx === 3 && SECOND_LEVEL_TLDS.has(labels[idx + 1]))
  ) {
    idx++;
  }
  const chosen = labels[idx] ?? labels[0];
  return normalizeMcpName(stripMcpAffixes(chosen) || chosen);
}
