import { execFile, execFileSync, spawn } from 'node:child_process';
import { accessSync, constants, statSync } from 'node:fs';
import { isAbsolute, join, resolve as resolvePath } from 'node:path';
import {
  Client,
  SSEClientTransport,
  StreamableHTTPClientTransport,
  specTypeSchemas,
} from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { phrase } from './failure.cjs';
import { resolveMcpServer, sanitizeMcpError } from './mcp-config.mjs';
import { say } from './words.mjs';

const BLOCKED_INHERITED_ENV = new Set([
  'ELECTRON_RUN_AS_NODE',
  'ELECTRON_NO_ASAR',
  'BASH_ENV',
  'ENV',
]);
const MAX_STDERR_LINES = 20;
const MAX_STDERR_BYTES = 4096;
const DEFAULT_CONNECT_TIMEOUT_MS = 15_000;
const DEFAULT_PROBE_TIMEOUT_MS = 2_500;
const DEFAULT_REQUEST_TIMEOUT_MS = 600_000;
const DEFAULT_RECONNECT_BASE_MS = 1_000;
const DEFAULT_RECONNECT_MAX_MS = 30_000;
const DEFAULT_CLOSE_GRACE_MS = 500;

const WINDOWS_CODEPAGE_MAP = {
  65001: 'utf-8',
  936: 'gb18030',
  54936: 'gb18030',
  950: 'big5',
  932: 'shift_jis',
  949: 'euc-kr',
  866: 'ibm866',
  874: 'windows-874',
  1250: 'windows-1250',
  1251: 'windows-1251',
  1252: 'windows-1252',
  1253: 'windows-1253',
  1254: 'windows-1254',
  1255: 'windows-1255',
  1256: 'windows-1256',
  1257: 'windows-1257',
  1258: 'windows-1258',
  437: 'windows-1252',
  850: 'windows-1252',
  858: 'windows-1252',
};

const utf8StrictDecoder = new TextDecoder('utf-8', { fatal: true });
const fallbackDecoderCache = new Map();
let cachedWindowsEncoding;

function encodingFromLocale(locale = Intl.DateTimeFormat().resolvedOptions().locale) {
  const lower = String(locale ?? '').toLowerCase();
  if (lower.startsWith('zh-tw') || lower.startsWith('zh-hk') || lower.startsWith('zh-mo')) {
    return 'big5';
  }
  if (lower.startsWith('zh')) return 'gb18030';
  if (lower.startsWith('ja')) return 'shift_jis';
  if (lower.startsWith('ko')) return 'euc-kr';
  if (lower.startsWith('ru') || lower.startsWith('uk') || lower.startsWith('bg')) {
    return 'windows-1251';
  }
  return 'windows-1252';
}

// Detects the Windows console OEM code page once via the registry (with locale fallback) so
// non-UTF-8 stderr from cmd.exe / Windows tools decodes cleanly without any third-party dependency.
export function detectWindowsEncoding() {
  if (cachedWindowsEncoding !== undefined) return cachedWindowsEncoding;
  if (process.platform !== 'win32') {
    cachedWindowsEncoding = 'utf-8';
    return cachedWindowsEncoding;
  }
  try {
    const out = execFileSync(
      'reg',
      ['query', 'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Nls\\CodePage', '/v', 'OEMCP'],
      { encoding: 'utf8', windowsHide: true, timeout: 1500 },
    );
    const match = /OEMCP\s+REG_SZ\s+(\d+)/i.exec(out);
    if (match) {
      const mapped = WINDOWS_CODEPAGE_MAP[Number(match[1])];
      if (mapped) {
        cachedWindowsEncoding = mapped;
        return cachedWindowsEncoding;
      }
    }
  } catch {
    /* Fall back to locale heuristic below. */
  }
  cachedWindowsEncoding = encodingFromLocale();
  return cachedWindowsEncoding;
}

function getFallbackDecoder(encoding) {
  let decoder = fallbackDecoderCache.get(encoding);
  if (!decoder) {
    try {
      decoder = new TextDecoder(encoding);
    } catch {
      decoder = new TextDecoder('utf-8');
    }
    fallbackDecoderCache.set(encoding, decoder);
  }
  return decoder;
}

export function encodingForCodePage(codePage) {
  if (codePage === undefined || codePage === null || codePage === '') return undefined;
  const num = Number(codePage);
  return Number.isInteger(num) ? WINDOWS_CODEPAGE_MAP[num] : undefined;
}

// Decodes stderr bytes as strict UTF-8 first; when the bytes are not valid UTF-8, falls back to
// an explicit encoding/codePage if supplied, or to the Windows registry OEM code page at runtime.
export function decodeStderrBytes(buffer, { encoding, codePage } = {}) {
  if (!buffer || buffer.length === 0) return '';
  try {
    return utf8StrictDecoder.decode(buffer);
  } catch {
    const fallback =
      encoding ??
      encodingForCodePage(codePage) ??
      (process.platform === 'win32' ? detectWindowsEncoding() : 'utf-8');
    return getFallbackDecoder(fallback).decode(buffer);
  }
}

function isExecutableFile(filePath, platform) {
  try {
    const info = statSync(filePath);
    if (!info.isFile()) return false;
    if (platform !== 'win32') accessSync(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function envLookup(env, name, platform) {
  if (!env) return undefined;
  if (platform !== 'win32') return env[name];
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(env)) {
    if (key.toLowerCase() === lower && typeof value === 'string') return value;
  }
  return undefined;
}

// Checks whether a stdio command exists before spawning so Windows `.cmd` / `cross-spawn` wrappers
// do not obscure missing executables behind opaque probe-closed errors.
export function commandExists(
  command,
  { cwd, env = process.env, platform = process.platform } = {},
) {
  const trimmed = String(command ?? '').trim();
  if (!trimmed) return false;

  const pathext =
    platform === 'win32'
      ? (envLookup(env, 'PATHEXT', 'win32') || '.COM;.EXE;.BAT;.CMD')
          .split(';')
          .map((ext) => ext.trim())
          .filter(Boolean)
      : [];

  const matchesPathExt = (name) =>
    pathext.some((ext) => name.toLowerCase().endsWith(ext.toLowerCase()));

  const hasSeparator =
    trimmed.includes('/') ||
    trimmed.includes('\\') ||
    (platform === 'win32' && /^[A-Za-z]:/.test(trimmed));

  if (hasSeparator) {
    const candidate = isAbsolute(trimmed) ? trimmed : resolvePath(cwd || process.cwd(), trimmed);
    if (isExecutableFile(candidate, platform)) return true;
    if (platform === 'win32' && !matchesPathExt(candidate)) {
      for (const ext of pathext) {
        if (isExecutableFile(`${candidate}${ext}`, platform)) return true;
      }
    }
    return false;
  }

  const rawPath = envLookup(env, 'PATH', platform);
  if (!rawPath) return true; // Avoid false negatives if PATH was intentionally omitted.
  const sep = platform === 'win32' ? ';' : ':';
  const dirs = rawPath
    .split(sep)
    .map((entry) => entry.trim().replace(/^"(.*)"$/, '$1'))
    .filter(Boolean);
  if (dirs.length === 0) return true;

  const searchDirs = platform === 'win32' && cwd ? [cwd, ...dirs] : dirs;
  const candidates =
    platform === 'win32'
      ? matchesPathExt(trimmed)
        ? [trimmed]
        : [trimmed, ...pathext.map((ext) => `${trimmed}${ext}`)]
      : [trimmed];

  for (const dir of searchDirs) {
    for (const fileName of candidates) {
      if (isExecutableFile(join(dir, fileName), platform)) return true;
    }
  }
  return false;
}

function isStartupCloseError(rawMessage) {
  return (
    /version negotiation failed/i.test(rawMessage) ||
    /server\/discover/i.test(rawMessage) ||
    /connection closed/i.test(rawMessage)
  );
}

function waitMs(ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

function buildChildEnv(baseEnv, overrides) {
  const env = {};
  for (const [key, value] of Object.entries(baseEnv ?? {})) {
    if (typeof value !== 'string') continue;
    if (BLOCKED_INHERITED_ENV.has(key)) continue;
    if (value.startsWith('()')) continue;
    env[key] = value;
  }
  if (overrides) {
    for (const [key, value] of Object.entries(overrides)) {
      if (typeof value === 'string') env[key] = value;
    }
  }
  return env;
}

function taskkillTree(pid) {
  return new Promise((resolve) => {
    execFile(
      'taskkill',
      ['/PID', String(pid), '/T', '/F'],
      { windowsHide: true, timeout: 5000 },
      () => resolve(),
    );
  });
}

function isSessionExpiredError(error, transport, transportType) {
  if (!error) return false;
  const status = error.status ?? error.data?.status;
  if (status !== 404) return false;
  if (transportType === 'http') return Boolean(transport?.sessionId);
  return transportType === 'sse';
}

function signalPosixGroup(pid, signal) {
  try {
    process.kill(-pid, signal);
    return true;
  } catch (error) {
    return signal === 0 && error?.code === 'EPERM';
  }
}

// Dispatches inbound transport messages one per microtask turn. `@modelcontextprotocol/client`
// schedules `Protocol._onnotification` via `Promise.resolve().then(...)` while `Protocol._onresponse`
// synchronously deletes `_progressHandlers`; yielding a microtask between coalesced messages ensures
// notifications (such as a final progress event sharing the same read chunk as the tool result) run
// before the response clears their handler.
function serializeInboundHandler(fn, onError) {
  const queue = [];
  let draining = false;
  async function drain() {
    try {
      while (queue.length > 0) {
        const [message, extra] = queue.shift();
        try {
          fn(message, extra);
        } catch (error) {
          onError?.(error);
        }
        await Promise.resolve();
      }
    } finally {
      draining = false;
      if (queue.length > 0) {
        draining = true;
        void drain();
      }
    }
  }
  return (message, extra) => {
    queue.push([message, extra]);
    if (!draining) {
      draining = true;
      void drain();
    }
  };
}

// Subclassing `StdioClientTransport` achieves two goals:
// 1. In `@modelcontextprotocol/client` v2, subclasses probe `server/discover` in place instead of
//    spawning a disposable sibling process (avoiding double-launching heavy `npx` / `.cmd` servers).
// 2. Teardown reaps the entire child process tree (`taskkill /T /F` on Windows for `.cmd` -> `node`
//    wrappers; detached process group signals on POSIX) rather than only signaling the direct child.
export class ManagedStdioTransport extends StdioClientTransport {
  #closeGraceMs;
  #closePromise;
  #inboundQueue = [];
  #drainingInbound = false;
  lastExitCode = null;

  constructor(server, { closeGraceMs = DEFAULT_CLOSE_GRACE_MS } = {}) {
    super(server);
    this.#closeGraceMs = closeGraceMs;
  }

  async start() {
    if (process.platform === 'win32') {
      await super.start();
      this._process?.once('exit', (code) => {
        this.lastExitCode = code;
      });
      return;
    }
    if (this._process) {
      throw new Error('StdioClientTransport already started!');
    }
    return new Promise((resolve, reject) => {
      const child = spawn(this._serverParams.command, this._serverParams.args ?? [], {
        env: this._serverParams.env,
        stdio: ['pipe', 'pipe', this._serverParams.stderr ?? 'inherit'],
        shell: false,
        detached: true,
        cwd: this._serverParams.cwd,
      });
      this._process = child;
      child.once('exit', (code) => {
        this.lastExitCode = code;
      });
      child.on('error', (error) => {
        reject(error);
        this.onerror?.(error);
      });
      child.on('spawn', () => resolve());
      child.on('close', () => {
        this._process = undefined;
        this.onclose?.();
      });
      child.stdin?.on('error', (error) => this.onerror?.(error));
      child.stdout?.on('data', (chunk) => {
        try {
          this._readBuffer.append(chunk);
          this.processReadBuffer();
        } catch (error) {
          this.onerror?.(error);
          this.close().catch(() => {});
        }
      });
      child.stdout?.on('error', (error) => this.onerror?.(error));
      if (this._stderrStream && child.stderr) child.stderr.pipe(this._stderrStream);
    });
  }

  processReadBuffer() {
    while (true) {
      let message;
      try {
        message = this._readBuffer.readMessage();
      } catch (error) {
        this.onerror?.(error);
        continue;
      }
      if (message === null) break;
      this.#inboundQueue.push(message);
    }
    if (!this.#drainingInbound && this.#inboundQueue.length > 0) {
      this.#drainingInbound = true;
      void this.#drainInbound();
    }
  }

  async #drainInbound() {
    try {
      while (this.#inboundQueue.length > 0) {
        const message = this.#inboundQueue.shift();
        try {
          this.onmessage?.(message);
        } catch (error) {
          this.onerror?.(error);
        }
        // Yield a microtask between coalesced stdout messages so Protocol._onnotification finishes
        // before a back-to-back response synchronously clears `_progressHandlers`.
        await Promise.resolve();
      }
    } finally {
      this.#drainingInbound = false;
      if (this.#inboundQueue.length > 0) {
        this.#drainingInbound = true;
        void this.#drainInbound();
      }
    }
  }

  close() {
    this.#closePromise ??= this.#closeImpl();
    return this.#closePromise;
  }

  async #closeImpl() {
    this.#inboundQueue.length = 0;
    const proc = this._process;
    this._process = undefined;
    if (proc) {
      const pid = proc.pid;
      let closed = false;
      let exited = proc.exitCode !== null || proc.signalCode !== null;
      const onClosed = new Promise((resolve) => {
        if (proc.exitCode !== null && !proc.stdout?.readable && !proc.stderr?.readable) {
          closed = true;
          resolve();
          return;
        }
        proc.once('close', () => {
          closed = true;
          exited = true;
          resolve();
        });
      });
      const onExited = new Promise((resolve) => {
        if (exited) return resolve();
        proc.once('exit', () => {
          exited = true;
          resolve();
        });
      });

      try {
        proc.stdin?.end();
      } catch {
        /* Ignore already-ended stdin. */
      }

      // Give well-behaved servers a brief window to flush and exit cleanly on stdin EOF.
      await Promise.race([onClosed, waitMs(this.#closeGraceMs)]);

      if (!closed && pid) {
        if (process.platform === 'win32') {
          // Kill the full tree BEFORE terminating the direct child; killing cmd.exe alone would
          // orphan grandchild node.exe processes launched by `.cmd` wrappers such as npx.cmd.
          await taskkillTree(pid);
          await Promise.race([onExited, waitMs(2000)]);
          if (!exited) {
            try {
              proc.kill('SIGKILL');
            } catch {
              /* Already gone. */
            }
          }
        } else {
          if (signalPosixGroup(pid, 'SIGTERM')) {
            await Promise.race([onClosed, waitMs(this.#closeGraceMs)]);
          }
          if (!closed || signalPosixGroup(pid, 0)) {
            signalPosixGroup(pid, 'SIGKILL');
            await Promise.race([onExited, waitMs(2000)]);
          }
        }
      }

      for (const stream of [proc.stdin, proc.stdout, proc.stderr]) {
        try {
          stream?.destroy();
        } catch {
          /* Ignore teardown errors. */
        }
      }
    }
    this._readBuffer?.clear();
  }
}

// Manages one persistent upstream MCP server (stdio or Streamable HTTP) for the local hub.
export class McpUpstream {
  #name;
  #rawConfig;
  #env;
  #expandTemplates;
  #getRoots;
  #onStateChange;
  #onNotification;
  #reconnectBaseMs;
  #reconnectMaxMs;
  #connectTimeoutMs;
  #probeTimeoutMs;
  #closeGraceMs;
  #autoReconnect;
  #codePage;

  #state = 'idle';
  #toolsCount = undefined;
  #error = undefined;
  #errorPhrase = undefined;
  #lastSummaryKey = '';
  #stderrLines = [];
  #stderrBytes = 0;
  #stderrChunks = [];
  #stderrChunkBytes = 0;

  #client = undefined;
  #transport = undefined;
  #resolvedConfig = undefined;
  #connectPromise = undefined;
  #connectStartedAt = 0;
  #readyTimedOut = false;
  #expiredClients = new WeakSet();
  #reconnectTimer = undefined;
  #reconnectAttempts = 0;
  #generation = 0;
  #closed = false;

  constructor(
    name,
    rawConfig,
    {
      env = process.env,
      expandTemplates = true,
      getRoots = () => [],
      onStateChange = () => {},
      onNotification = () => {},
      reconnectBaseMs = DEFAULT_RECONNECT_BASE_MS,
      reconnectMaxMs = DEFAULT_RECONNECT_MAX_MS,
      connectTimeoutMs = DEFAULT_CONNECT_TIMEOUT_MS,
      probeTimeoutMs = DEFAULT_PROBE_TIMEOUT_MS,
      closeGraceMs = DEFAULT_CLOSE_GRACE_MS,
      autoReconnect = true,
      codePage,
    } = {},
  ) {
    this.#name = name;
    this.#rawConfig = rawConfig;
    this.#env = env;
    this.#expandTemplates = expandTemplates;
    this.#getRoots = getRoots;
    this.#onStateChange = onStateChange;
    this.#onNotification = onNotification;
    this.#reconnectBaseMs = reconnectBaseMs;
    this.#reconnectMaxMs = reconnectMaxMs;
    this.#connectTimeoutMs = connectTimeoutMs;
    this.#probeTimeoutMs = probeTimeoutMs;
    this.#closeGraceMs = closeGraceMs;
    this.#autoReconnect = autoReconnect;
    this.#codePage = codePage;
    this.#lastSummaryKey = JSON.stringify(this.summary);
  }

  get name() {
    return this.#name;
  }

  get rawConfig() {
    return this.#rawConfig;
  }

  get transportType() {
    return this.#rawConfig.type;
  }

  get state() {
    return this.#state;
  }

  get pid() {
    return this.#transport?.pid ?? null;
  }

  get serverInfo() {
    return this.#client?.getServerVersion() ?? { name: this.#name, version: '0.0.0' };
  }

  get serverCapabilities() {
    return this.#client?.getServerCapabilities() ?? {};
  }

  get instructions() {
    return this.#client?.getInstructions();
  }

  // Wire-safe summary matching `mcp.offer` (`devices[].mcps`).
  get summary() {
    const out = {
      name: this.#name,
      transport: this.#rawConfig.type,
      state: this.#state,
    };
    if (this.#toolsCount !== undefined) out.tools = this.#toolsCount;
    const errorText = this.#currentError();
    if (errorText) out.error = errorText;
    return out;
  }

  #currentError() {
    if (this.#errorPhrase) {
      return sanitizeMcpError(say(this.#errorPhrase), this.#resolvedConfig ?? this.#rawConfig);
    }
    return this.#error;
  }

  // Local diagnostic status including recent sanitized stderr lines.
  get status() {
    return {
      ...this.summary,
      stderr: [...this.#stderrLines],
    };
  }

  setAutoReconnect(enabled) {
    const next = !!enabled;
    if (this.#autoReconnect === next) return;
    this.#autoReconnect = next;
    if (next && !this.#closed) {
      if (this.#state === 'idle') void this.start().catch(() => {});
      else if (this.#state === 'error' && !this.#reconnectTimer) this.#scheduleReconnect();
    } else if (!next) {
      this.#clearReconnectTimer();
    }
  }

  start() {
    if (this.#closed) return Promise.reject(new Error(`MCP upstream ${this.#name} is closed`));
    if (this.#state === 'ready' && this.#client) return Promise.resolve();
    if (this.#connectPromise) return this.#connectPromise;

    this.#clearReconnectTimer();
    const gen = ++this.#generation;
    this.#connectStartedAt = Date.now();
    this.#connectPromise = this.#connect(gen).finally(() => {
      if (this.#generation === gen) this.#connectPromise = undefined;
    });
    return this.#connectPromise;
  }

  async ensureReady({ timeoutMs = 5000, signal } = {}) {
    if (this.#closed) throw new Error(`MCP upstream ${this.#name} is closed`);
    if (this.#state === 'ready' && this.#client) return;
    if (signal?.aborted) throw new Error('Request aborted');

    // Already failed and waiting for background backoff reconnect: fail immediately so a broken
    // upstream never stalls every Claude turn.
    if (this.#state === 'error') {
      if (this.#autoReconnect && !this.#reconnectTimer) this.#scheduleReconnect();
      throw new Error(this.#currentError() || `MCP upstream ${this.#name} is not ready`);
    }

    // Background reconnect after a prior failure, or an initial startup that already exceeded the
    // ready deadline: fail immediately while the background connect attempt keeps running.
    if (this.#state === 'connecting' && (this.#reconnectAttempts > 0 || this.#readyTimedOut)) {
      throw new Error(this.#currentError() || `Timed out waiting for MCP upstream ${this.#name}`);
    }

    const pending = this.#state === 'idle' ? this.start() : this.#connectPromise;
    if (!pending) {
      throw new Error(this.#currentError() || `MCP upstream ${this.#name} is not ready`);
    }

    // Share one deadline from when startup began so multiple requests during a slow startup do not
    // each wait another full `timeoutMs`.
    let remainingMs = timeoutMs;
    if (timeoutMs > 0) {
      remainingMs = this.#connectStartedAt + timeoutMs - Date.now();
      if (remainingMs <= 0) {
        this.#readyTimedOut = true;
        throw new Error(`Timed out waiting for MCP upstream ${this.#name}`);
      }
    }

    let timer;
    let onAbort;
    try {
      await new Promise((resolve, reject) => {
        if (timeoutMs > 0) {
          timer = setTimeout(() => {
            this.#readyTimedOut = true;
            reject(new Error(`Timed out waiting for MCP upstream ${this.#name}`));
          }, remainingMs);
          timer.unref?.();
        }
        if (signal) {
          onAbort = () => reject(new Error('Request aborted'));
          if (signal.aborted) return onAbort();
          signal.addEventListener('abort', onAbort, { once: true });
        }
        pending.then(resolve, reject);
      });
    } finally {
      clearTimeout(timer);
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
    }
    if (this.#state !== 'ready' || !this.#client) {
      throw new Error(this.#currentError() || `MCP upstream ${this.#name} is not ready`);
    }
  }

  // Forces a fresh handshake when a stateful legacy Streamable HTTP or SSE upstream restarts and
  // rejects our stale session ID with HTTP 404. Concurrent callers share the single reconnect.
  #reconnectAfterSessionLoss(staleClient) {
    if (this.#closed) return Promise.reject(new Error(`MCP upstream ${this.#name} is closed`));
    this.#expiredClients.add(staleClient);
    if (this.#client !== staleClient) {
      if (this.#state === 'ready' && this.#client) return Promise.resolve();
      if (this.#connectPromise) return this.#connectPromise;
    }
    this.#clearReconnectTimer();
    const gen = ++this.#generation;
    this.#connectStartedAt = Date.now();
    this.#readyTimedOut = false;
    this.#connectPromise = this.#connect(gen).finally(() => {
      if (this.#generation === gen) this.#connectPromise = undefined;
    });
    return this.#connectPromise;
  }

  async request(method, params, options = {}, { allowSessionRetry = true } = {}) {
    if (this.#state !== 'ready' || !this.#client) {
      throw new Error(this.#currentError() || `MCP upstream ${this.#name} is not ready`);
    }
    const client = this.#client;
    const transport = this.#transport;
    const reqPayload = params === undefined ? { method } : { method, params };
    let result;
    try {
      result = await client.request(reqPayload, specTypeSchemas.Result, {
        timeout: DEFAULT_REQUEST_TIMEOUT_MS,
        resetTimeoutOnProgress: true,
        ...options,
      });
    } catch (error) {
      const siblingExpired = this.#expiredClients.has(client);
      if (
        allowSessionRetry &&
        !this.#closed &&
        !options.signal?.aborted &&
        (siblingExpired || isSessionExpiredError(error, transport, this.#rawConfig.type))
      ) {
        await this.#reconnectAfterSessionLoss(client);
        return this.request(method, params, options, { allowSessionRetry: false });
      }
      throw error;
    }
    if (method === 'tools/list' && Array.isArray(result?.tools) && this.#client === client) {
      if (this.#toolsCount !== result.tools.length) {
        this.#toolsCount = result.tools.length;
        this.#emitState();
      }
    }
    return result;
  }

  notifyRootsChanged() {
    if (this.#state !== 'ready' || !this.#client) return;
    void this.#client.sendRootsListChanged().catch(() => {});
  }

  async close() {
    if (this.#closed) return;
    this.#closed = true;
    this.#generation++;
    this.#clearReconnectTimer();
    const client = this.#client;
    const transport = this.#transport;
    this.#client = undefined;
    this.#transport = undefined;
    await this.#teardown(client, transport);
  }

  #clearReconnectTimer() {
    if (this.#reconnectTimer) {
      clearTimeout(this.#reconnectTimer);
      this.#reconnectTimer = undefined;
    }
  }

  #emitState() {
    const next = this.summary;
    const key = JSON.stringify(next);
    if (key === this.#lastSummaryKey) return;
    this.#lastSummaryKey = key;
    this.#onStateChange(next);
  }

  #pushStderr(chunk) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    if (buf.length === 0) return;

    let start = 0;
    for (let idx = 0; idx < buf.length; idx++) {
      if (buf[idx] !== 0x0a) continue;
      const slice = buf.subarray(start, idx);
      const fullLineBuf =
        this.#stderrChunks.length > 0 ? Buffer.concat([...this.#stderrChunks, slice]) : slice;
      this.#stderrChunks = [];
      this.#stderrChunkBytes = 0;
      this.#recordStderrLine(fullLineBuf);
      start = idx + 1;
    }

    if (start < buf.length) {
      const tail = buf.subarray(start);
      if (this.#stderrChunkBytes + tail.length > MAX_STDERR_BYTES) {
        this.#stderrChunks = [tail.subarray(Math.max(0, tail.length - MAX_STDERR_BYTES))];
        this.#stderrChunkBytes = this.#stderrChunks[0].length;
      } else {
        this.#stderrChunks.push(tail);
        this.#stderrChunkBytes += tail.length;
      }
    }
  }

  #recordStderrLine(lineBuf) {
    const trimmed =
      lineBuf.length > 0 && lineBuf[lineBuf.length - 1] === 0x0d
        ? lineBuf.subarray(0, lineBuf.length - 1)
        : lineBuf;
    const decoded = decodeStderrBytes(trimmed, { codePage: this.#codePage });
    const line = sanitizeMcpError(decoded, this.#resolvedConfig ?? this.#rawConfig);
    if (!line) return;
    this.#stderrLines.push(line);
    this.#stderrBytes += line.length;
    while (this.#stderrLines.length > MAX_STDERR_LINES || this.#stderrBytes > MAX_STDERR_BYTES) {
      const removed = this.#stderrLines.shift();
      if (removed) this.#stderrBytes -= removed.length;
    }
  }

  #lastStderrLine() {
    if (this.#stderrChunks.length > 0) {
      const tail = sanitizeMcpError(
        decodeStderrBytes(Buffer.concat(this.#stderrChunks), { codePage: this.#codePage }),
        this.#resolvedConfig ?? this.#rawConfig,
      );
      if (tail) return tail;
    }
    return this.#stderrLines.at(-1);
  }

  async #teardown(client, transport) {
    try {
      if (client) await client.close();
    } catch {
      /* Ignore close failures on already-dead connections. */
    }
    try {
      if (transport) await transport.close();
    } catch {
      /* Ignore transport teardown errors. */
    }
  }

  #scheduleReconnect() {
    if (this.#closed || !this.#autoReconnect || this.#reconnectTimer) return;
    const delayMs = Math.min(
      this.#reconnectBaseMs * 2 ** this.#reconnectAttempts,
      this.#reconnectMaxMs,
    );
    this.#reconnectAttempts++;
    this.#reconnectTimer = setTimeout(() => {
      this.#reconnectTimer = undefined;
      if (!this.#closed && this.#state === 'error') {
        void this.start().catch(() => {});
      }
    }, delayMs);
    this.#reconnectTimer.unref?.();
  }

  async #refreshToolCount(client, gen) {
    if (!client.getServerCapabilities()?.tools) return;
    try {
      const res = await client.request({ method: 'tools/list' }, specTypeSchemas.Result, {
        timeout: 10_000,
      });
      if (this.#closed || gen !== this.#generation || this.#client !== client) return;
      if (Array.isArray(res?.tools)) {
        this.#toolsCount = res.tools.length;
        this.#emitState();
      }
    } catch {
      /* Keep current tool count if background refresh fails; upstream remains ready. */
    }
  }

  async #connect(gen) {
    this.#state = 'connecting';
    this.#error = undefined;
    this.#errorPhrase = undefined;
    this.#stderrLines = [];
    this.#stderrBytes = 0;
    this.#stderrChunks = [];
    this.#stderrChunkBytes = 0;
    this.#emitState();

    // Tear down any previous connection before starting a fresh one.
    const prevClient = this.#client;
    const prevTransport = this.#transport;
    this.#client = undefined;
    this.#transport = undefined;
    await this.#teardown(prevClient, prevTransport);
    if (this.#closed || gen !== this.#generation) return;

    let resolved;
    let transport;
    let client;
    let stderrEnded = Promise.resolve();
    try {
      resolved = resolveMcpServer(this.#rawConfig, this.#env, { expand: this.#expandTemplates });
      this.#resolvedConfig = resolved;

      if (resolved.type === 'stdio') {
        const childEnv = buildChildEnv(this.#env, resolved.env);
        if (resolved.cwd) {
          let isDir = false;
          try {
            isDir = statSync(resolved.cwd).isDirectory();
          } catch {
            isDir = false;
          }
          if (!isDir) {
            throw Object.assign(new Error(`Working directory not found: ${resolved.cwd}`), {
              code: 'MCP_CWD_NOT_FOUND',
              phrase: phrase('desktop:mcp.cwdNotFound', { cwd: resolved.cwd }),
            });
          }
        }
        if (!commandExists(resolved.command, { cwd: resolved.cwd, env: childEnv })) {
          throw Object.assign(new Error(`Command not found: ${resolved.command}`), {
            code: 'MCP_COMMAND_NOT_FOUND',
            phrase: phrase('desktop:mcp.commandNotFound', { command: resolved.command }),
          });
        }
        transport = new ManagedStdioTransport(
          {
            command: resolved.command,
            args: resolved.args ?? [],
            env: childEnv,
            cwd: resolved.cwd,
            stderr: 'pipe',
          },
          { closeGraceMs: this.#closeGraceMs },
        );
        if (transport.stderr) {
          transport.stderr.on('data', (chunk) => this.#pushStderr(chunk));
          stderrEnded = new Promise((resolveEnd) => {
            transport.stderr.once('end', resolveEnd);
            transport.stderr.once('close', resolveEnd);
          });
        }
      } else if (resolved.type === 'sse') {
        const requestInit = resolved.headers ? { headers: { ...resolved.headers } } : undefined;
        transport = new SSEClientTransport(new URL(resolved.url), { requestInit });
      } else {
        const requestInit = resolved.headers ? { headers: { ...resolved.headers } } : undefined;
        transport = new StreamableHTTPClientTransport(new URL(resolved.url), { requestInit });
      }

      const emitListChange = (method) => {
        if (this.#closed || gen !== this.#generation) return;
        if (method === 'notifications/tools/list_changed' && this.#client) {
          void this.#refreshToolCount(this.#client, gen);
        }
        this.#onNotification({ method });
      };

      // Sampling and elicitation are not advertised; only roots are answered on the device.
      // Legacy HTTP+SSE servers do not speak 2026-07-28 `server/discover`, so connect in legacy mode.
      const versionNegotiation =
        resolved.type === 'sse'
          ? { mode: 'legacy' }
          : { mode: 'auto', probe: { timeoutMs: this.#probeTimeoutMs } };
      client = new Client(
        { name: 'cc-desk-tunnel-hub', version: '1.0.0' },
        {
          capabilities: { roots: { listChanged: true } },
          versionNegotiation,
          listChanged: {
            tools: {
              autoRefresh: false,
              debounceMs: 0,
              onChanged: () => emitListChange('notifications/tools/list_changed'),
            },
            prompts: {
              autoRefresh: false,
              debounceMs: 0,
              onChanged: () => emitListChange('notifications/prompts/list_changed'),
            },
            resources: {
              autoRefresh: false,
              debounceMs: 0,
              onChanged: () => emitListChange('notifications/resources/list_changed'),
            },
          },
        },
      );

      client.setRequestHandler('roots/list', async () => ({
        roots: this.#getRoots(),
      }));

      client.fallbackNotificationHandler = async (notification) => {
        if (this.#closed || gen !== this.#generation) return;
        if (notification.method === 'notifications/resources/updated') {
          this.#onNotification(notification);
        }
      };

      // Track client/transport early so `close()` can reap an in-flight spawn immediately.
      this.#client = client;
      this.#transport = transport;

      let connectTimer;
      try {
        await Promise.race([
          client.connect(transport),
          new Promise((_, reject) => {
            connectTimer = setTimeout(
              () =>
                reject(
                  Object.assign(
                    new Error(`Connection timed out after ${this.#connectTimeoutMs}ms`),
                    {
                      code: 'MCP_CONNECT_TIMEOUT',
                      phrase: phrase('desktop:mcp.connectTimeout'),
                    },
                  ),
                ),
              this.#connectTimeoutMs,
            );
            connectTimer.unref?.();
          }),
        ]);
      } finally {
        clearTimeout(connectTimer);
      }

      if (this.#closed || gen !== this.#generation) {
        await this.#teardown(client, transport);
        return;
      }

      if (resolved.type === 'sse' && typeof transport.onmessage === 'function') {
        transport.onmessage = serializeInboundHandler(transport.onmessage, (error) =>
          transport.onerror?.(error),
        );
      }

      // Detect unexpected upstream disconnects after connect succeeded; attach only on `client` so
      // we do not overwrite the transport hook `client.connect()` installed to reject pending calls.
      client.onclose = () => {
        if (this.#closed || gen !== this.#generation || this.#client !== client) return;
        this.#client = undefined;
        this.#transport = undefined;
        const stderrTail = this.#lastStderrLine();
        this.#state = 'error';
        if (stderrTail) {
          this.#errorPhrase = undefined;
          this.#error = sanitizeMcpError(stderrTail, this.#resolvedConfig ?? this.#rawConfig);
        } else {
          this.#errorPhrase = phrase('desktop:mcp.disconnected');
          this.#error = undefined;
        }
        this.#emitState();
        this.#scheduleReconnect();
      };

      this.#state = 'ready';
      this.#error = undefined;
      this.#errorPhrase = undefined;
      this.#reconnectAttempts = 0;
      this.#readyTimedOut = false;
      await this.#refreshToolCount(client, gen);
      this.#emitState();
    } catch (error) {
      if (this.#client === client) this.#client = undefined;
      if (this.#transport === transport) this.#transport = undefined;
      const exitCode = transport instanceof ManagedStdioTransport ? transport.lastExitCode : null;
      await this.#teardown(client, transport);
      // Wait briefly for buffered stderr bytes from an exited stdio process to flush before reading.
      if (resolved?.type === 'stdio') {
        await Promise.race([stderrEnded, waitMs(50)]);
      }
      if (this.#closed || gen !== this.#generation) return;

      const finalExitCode =
        exitCode ?? (transport instanceof ManagedStdioTransport ? transport.lastExitCode : null);
      const stderrTail = this.#lastStderrLine();
      const rawMessage = error instanceof Error ? error.message : String(error);
      this.#state = 'error';

      if (error?.phrase) {
        this.#errorPhrase = error.phrase;
        this.#error = undefined;
      } else if (error?.code === 'ENOENT' && resolved?.type === 'stdio') {
        this.#errorPhrase = phrase('desktop:mcp.commandNotFound', { command: resolved.command });
        this.#error = undefined;
      } else if (resolved?.type === 'stdio' && isStartupCloseError(rawMessage)) {
        // Hide internal SDK probe / version-negotiation details when a stdio process dies during
        // startup; surface the sanitized last stderr line (or a concise exit message) instead.
        if (stderrTail) {
          this.#errorPhrase = undefined;
          this.#error = sanitizeMcpError(stderrTail, resolved ?? this.#rawConfig);
        } else if (Number.isInteger(finalExitCode)) {
          this.#errorPhrase = phrase('desktop:mcp.exitedWithCode', { code: finalExitCode });
          this.#error = undefined;
        } else {
          this.#errorPhrase = phrase('desktop:mcp.exitedEarly');
          this.#error = undefined;
        }
      } else {
        const cleaned = rawMessage.replace(/\s*\(this transport probed in place[^)]*\)/gi, '');
        const combined =
          stderrTail && !cleaned.includes(stderrTail) ? `${cleaned} (${stderrTail})` : cleaned;
        this.#errorPhrase = undefined;
        this.#error = sanitizeMcpError(combined, resolved ?? this.#rawConfig);
      }

      this.#emitState();
      this.#scheduleReconnect();
      throw new Error(this.#currentError() || rawMessage);
    }
  }
}
