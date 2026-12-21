import { execFile, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import {
  chmod,
  mkdir,
  open,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import {
  BG_LOG_FILE_LIMIT,
  MAX_BG_COMMAND_LENGTH,
  MAX_BG_CWD_LENGTH,
  MAX_BG_LOG_BYTES,
  MAX_BG_LOG_LINES,
  MAX_BG_OFFER_BYTES,
  MAX_BG_RUNNING,
  MAX_BG_SERVICES,
  bgServiceNameSchema,
  jsonByteLength,
  truncateBgCommandPreview,
  truncateBgLogTail,
} from '@cc-desk-tunnel/protocol';
import { findGitBash } from './git-bash.mjs';
import { ProcessSupervisor } from './process-supervisor.mjs';
import { captureShellEnvironment, resolvePosixShell } from './shell-environment.mjs';

const PRIVATE_ENV_EXACT = new Set([
  'CC_DESK_TUNNEL_START',
  'CC_DESK_TUNNEL_PWSH',
  'CC_DESK_TUNNEL_BASH',
  'CC_DESK_TUNNEL_SHELL',
  'CC_DESK_TUNNEL_FILES',
  'CCDT_TOKEN',
  'CCDT_CONFIG_DIR',
  'CCDT_LOG',
  'CCDT_ARGUMENTS_AS_WRITTEN',
  'PROXY_TOKEN',
  'PROXY_VENDOR_DIR',
  'PROXY_OPENSSH_DIR',
  'SSH_TEST_ENVIRONMENT',
  'BASH_ENV',
  'ENV',
  'MSYS_NO_PATHCONV',
  'MSYS2_ARG_CONV_EXCL',
  'ELECTRON_RUN_AS_NODE',
  'ELECTRON_NO_ATTACH_CONSOLE',
  '__CC_BG_CMD',
]);

const PWSH_BG_RUNNER =
  '[Console]::InputEncoding=[Text.UTF8Encoding]::new($false);' +
  '[Console]::OutputEncoding=[Console]::InputEncoding;' +
  '$PSStyle.OutputRendering=[Management.Automation.OutputRendering]::PlainText;' +
  '$global:LASTEXITCODE=$null;' +
  // The command's last statement says how it ended, as `pwsh -Command` takes it: `$?` is noted after it, inside the
  // command's own block, for the call of a block succeeds whatever failed in it (a program not found, say). A
  // program that ended last gives its own exit code; another failure gives 1; `exit` and `throw` end it as ever.
  "& (& {$c=[Environment]::GetEnvironmentVariable('__CC_BG_CMD');[Environment]::SetEnvironmentVariable('__CC_BG_CMD',$null);[scriptblock]::Create($c+[char]10+'$global:__ccBgOk=$?')});" +
  'if($global:__ccBgOk -ne $false){exit 0};if($LASTEXITCODE){exit $LASTEXITCODE};exit 1';

export function sanitizeServiceEnvironment(baseEnv = process.env, extra = {}) {
  const clean = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (typeof value !== 'string' || !key || /[\0=]/.test(key) || value.includes('\0')) continue;
    const upper = key.toUpperCase();
    if (PRIVATE_ENV_EXACT.has(upper)) continue;
    if (
      upper.startsWith('ELECTRON_') ||
      upper.startsWith('CHROME_CRASHPAD') ||
      upper.endsWith('_POSIX_FD_STATE')
    )
      continue;
    clean[key] = value;
  }
  for (const [key, value] of Object.entries(extra)) {
    if (value === undefined || value === null) {
      delete clean[key];
    } else if (typeof value === 'string' && !/[\0=]/.test(key) && !value.includes('\0')) {
      clean[key] = value;
    }
  }
  return clean;
}

export function normalizeServiceKey(serviceUrl) {
  try {
    const parsed = new URL(serviceUrl);
    const protocol =
      parsed.protocol === 'ws:' ? 'http:' : parsed.protocol === 'wss:' ? 'https:' : parsed.protocol;
    const pathname = parsed.pathname.replace(/\/ws\/?$/, '') || '/';
    return `${protocol}//${parsed.host.toLowerCase()}${pathname}`;
  } catch {
    return String(serviceUrl || 'default');
  }
}

// Reads a kernel/OS process start-time token for PID-reuse verification before orphan cleanup on POSIX.
export async function readPosixProcessStart(pid, platform = process.platform) {
  if (!Number.isInteger(pid) || pid <= 1) return null;
  if (platform === 'linux') {
    try {
      const statLine = await readFile(`/proc/${pid}/stat`, 'utf8');
      const closeParen = statLine.lastIndexOf(')');
      if (closeParen < 0) return null;
      const fields = statLine
        .slice(closeParen + 2)
        .trim()
        .split(/\s+/);
      // Field 22 of /proc/[pid]/stat (index 19 after comm + ') ') is starttime in clock ticks since boot.
      return fields[19] ? `linux:${fields[19]}` : null;
    } catch {
      return null;
    }
  }
  return new Promise((resolveToken) => {
    execFile(
      'ps',
      ['-o', 'lstart=', '-p', String(pid)],
      { timeout: 3000, windowsHide: true },
      (error, stdout) => {
        const trimmed = String(stdout ?? '').trim();
        resolveToken(!error && trimmed ? `ps:${trimmed}` : null);
      },
    );
  });
}

function defaultKillGroup(pgid, signal) {
  try {
    process.kill(-pgid, signal);
    return true;
  } catch (error) {
    if (signal === 0 && error?.code === 'EPERM') return true;
    return false;
  }
}

// Sweeps orphan process groups left behind after an abrupt POSIX client crash, verifying PID + start time
// so an unrelated process that received the recycled PID is never touched.
export async function sweepPosixOrphans(
  runningPath,
  { readProcessStart = readPosixProcessStart, killGroup = defaultKillGroup, graceMs = 1500 } = {},
) {
  let entries;
  try {
    entries = JSON.parse(await readFile(runningPath, 'utf8'));
  } catch {
    await rm(runningPath, { force: true }).catch(() => {});
    return [];
  }
  const reclaimed = [];
  if (Array.isArray(entries)) {
    for (const item of entries) {
      const pid = item?.pid;
      const pgid = item?.pgid ?? pid;
      const expected = item?.startToken;
      if (
        !Number.isInteger(pid) ||
        pid <= 1 ||
        !Number.isInteger(pgid) ||
        pgid <= 1 ||
        typeof expected !== 'string' ||
        !expected
      )
        continue;
      const actual = await readProcessStart(pid);
      if (!actual || actual !== expected) continue;
      reclaimed.push(item.name ?? String(pid));
      if (!killGroup(pgid, 'SIGTERM')) continue;
      const deadline = Date.now() + graceMs;
      while (Date.now() < deadline && killGroup(pgid, 0)) {
        await delay(50);
      }
      if (killGroup(pgid, 0)) killGroup(pgid, 'SIGKILL');
    }
  }
  await rm(runningPath, { force: true }).catch(() => {});
  return reclaimed;
}

function createRotatingLogWriter(logPath, rotateBytes) {
  let handle = null;
  let size = 0;
  let closed = false;
  let chain = Promise.resolve();

  const ensureOpen = async (truncate = false) => {
    if (handle) return;
    handle = await open(logPath, truncate ? 'w' : 'a', 0o600);
    if (!truncate) {
      const info = await handle.stat();
      size = info.size;
    } else {
      size = 0;
    }
  };

  const writeChunk = (chunk) => {
    if (closed || !chunk?.length) return;
    const copy = Buffer.from(chunk);
    // Queued before the writer closed, a chunk is still written: the last lines a service prints matter most.
    chain = chain
      .then(async () => {
        await ensureOpen(false);
        await handle.write(copy);
        size += copy.length;
        if (rotateBytes > 0 && size >= rotateBytes) {
          await handle.close();
          handle = null;
          await rename(logPath, `${logPath}.1`);
          size = 0;
        }
      })
      .catch(() => {});
  };

  const close = async () => {
    closed = true;
    await chain;
    if (handle) {
      const current = handle;
      handle = null;
      await current.close().catch(() => {});
    }
  };

  return { writeChunk, close };
}

async function readTailFromFile(path, maxBytes) {
  let handle;
  try {
    handle = await open(path, constants.O_RDONLY);
    const info = await handle.stat();
    if (info.size === 0) return { buffer: Buffer.alloc(0), partial: false };
    const length = Math.min(info.size, maxBytes);
    const offset = info.size - length;
    const buffer = Buffer.alloc(length);
    let readTotal = 0;
    while (readTotal < length) {
      const { bytesRead } = await handle.read(
        buffer,
        readTotal,
        length - readTotal,
        offset + readTotal,
      );
      if (bytesRead === 0) break;
      readTotal += bytesRead;
    }
    return { buffer: buffer.subarray(0, readTotal), partial: offset > 0 };
  } catch {
    return { buffer: Buffer.alloc(0), partial: false };
  } finally {
    await handle?.close().catch(() => {});
  }
}

async function readServiceLogTail(logPath, tailLines, maxJsonBytes = MAX_BG_LOG_BYTES) {
  const windowBytes = Math.max(maxJsonBytes * 4, 512 * 1024);
  const current = await readTailFromFile(logPath, windowBytes);
  const countNewlines = (buf) => {
    let count = 0;
    for (let i = 0; i < buf.length; i++) if (buf[i] === 0x0a) count++;
    return count;
  };
  let combined = current.buffer;
  if (!current.partial && countNewlines(current.buffer) <= tailLines) {
    const previous = await readTailFromFile(`${logPath}.1`, windowBytes);
    if (previous.buffer.length > 0) {
      combined = Buffer.concat([previous.buffer, current.buffer]);
    }
  }
  if (combined.length === 0) return { content: '', truncated: false };
  const decoded = combined.toString('utf8');
  const hasTrailingNewline = decoded.endsWith('\n');
  const rawLines = decoded.split(/\r?\n/);
  if (hasTrailingNewline) rawLines.pop();
  const sliced = rawLines.length > tailLines ? rawLines.slice(-tailLines) : rawLines;
  const joined = sliced.length === 0 ? '' : `${sliced.join('\n')}${hasTrailingNewline ? '\n' : ''}`;
  const bounded = truncateBgLogTail(joined, maxJsonBytes);
  return {
    content: bounded.text,
    truncated: bounded.truncated,
  };
}

class WindowsBgHost {
  #powershell;
  #scriptPath;
  #logDirectory;
  #ownerPid;
  #child = null;
  #readyPromise = null;
  #pendingStarts = new Map();
  #pendingStops = new Map();
  #exitHandlers = new Map();
  #closed = false;

  constructor({ powershell, scriptPath, logDirectory, ownerPid = process.pid }) {
    this.#powershell = powershell;
    this.#scriptPath = scriptPath;
    this.#logDirectory = logDirectory;
    this.#ownerPid = ownerPid;
  }

  async #ensureHost() {
    if (this.#closed) throw new Error('Background host is closed.');
    if (this.#readyPromise) return this.#readyPromise;
    this.#readyPromise = new Promise((resolveReady, rejectReady) => {
      const child = spawn(
        this.#powershell,
        [
          '-NoLogo',
          '-NoProfile',
          '-NonInteractive',
          '-File',
          this.#scriptPath,
          '-LogDirectory',
          this.#logDirectory,
          '-OwnerProcessId',
          String(this.#ownerPid),
        ],
        {
          windowsHide: true,
          stdio: ['pipe', 'pipe', 'pipe'],
        },
      );
      this.#child = child;
      let stdoutBuf = '';
      let stderrBuf = '';
      let initialized = false;

      child.stderr.on('data', (chunk) => {
        stderrBuf = (stderrBuf + chunk.toString('utf8')).slice(-4096);
      });
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk) => {
        stdoutBuf += chunk;
        let idx;
        while ((idx = stdoutBuf.indexOf('\n')) >= 0) {
          const line = stdoutBuf.slice(0, idx).trim();
          stdoutBuf = stdoutBuf.slice(idx + 1);
          if (!line) continue;
          let msg;
          try {
            msg = JSON.parse(line);
          } catch {
            continue;
          }
          if (msg.type === 'ready' && !initialized) {
            initialized = true;
            resolveReady();
          } else if (msg.type === 'started') {
            const pending = this.#pendingStarts.get(msg.id);
            if (pending) {
              this.#pendingStarts.delete(msg.id);
              pending(msg);
            }
          } else if (msg.type === 'exited') {
            const onExit = this.#exitHandlers.get(msg.id);
            if (onExit) {
              this.#exitHandlers.delete(msg.id);
              onExit(typeof msg.exitCode === 'number' ? msg.exitCode : 1);
            }
          } else if (msg.type === 'stopped' || msg.type === 'shutdown') {
            const pending = this.#pendingStops.get(msg.reqId);
            if (pending) {
              this.#pendingStops.delete(msg.reqId);
              pending();
            }
          }
        }
      });

      const handleHostExit = () => {
        if (this.#child === child) {
          this.#child = null;
          this.#readyPromise = null;
        }
        if (!initialized) {
          rejectReady(
            new Error(stderrBuf.trim() || 'Background service host exited during startup.'),
          );
        }
        for (const [, pending] of this.#pendingStarts) {
          pending({ ok: false, error: stderrBuf.trim() || 'Background host exited.' });
        }
        this.#pendingStarts.clear();
        for (const [, onExit] of this.#exitHandlers) {
          onExit(1);
        }
        this.#exitHandlers.clear();
        for (const [, pending] of this.#pendingStops) {
          pending();
        }
        this.#pendingStops.clear();
      };
      child.once('error', (err) => {
        if (!initialized) rejectReady(err);
        handleHostExit();
      });
      child.once('close', handleHostExit);
    });
    return this.#readyPromise;
  }

  #send(payload) {
    if (this.#child?.stdin && !this.#child.stdin.destroyed) {
      this.#child.stdin.write(`${JSON.stringify(payload)}\n`);
    }
  }

  async start({ id, executable, commandLine, cwd, env, logPath, rotateBytes, onExit }) {
    await this.#ensureHost();
    this.#exitHandlers.set(id, onExit);
    const envList = Object.entries(env).map(([k, v]) => `${k}=${v}`);
    const result = await new Promise((resolveStart) => {
      this.#pendingStarts.set(id, resolveStart);
      this.#send({
        action: 'start',
        id,
        executable,
        commandLine,
        cwd,
        env: envList,
        logPath,
        rotateBytes,
      });
    });
    if (!result.ok) {
      this.#exitHandlers.delete(id);
      throw new Error(result.error || 'Failed to start process in Windows Job.');
    }
    return {
      pid: result.pid,
      stop: (graceMs) => this.stop(id, graceMs),
    };
  }

  async stop(id, graceMs = 3000) {
    if (!this.#child) return;
    const reqId = randomUUID();
    await new Promise((resolveStop) => {
      const timer = setTimeout(() => {
        this.#pendingStops.delete(reqId);
        resolveStop();
      }, graceMs + 6000);
      this.#pendingStops.set(reqId, () => {
        clearTimeout(timer);
        resolveStop();
      });
      this.#send({ action: 'stop', reqId, id, graceMs });
    });
  }

  async close(graceMs = 2000) {
    this.#closed = true;
    const child = this.#child;
    if (!child) return;
    const exited = new Promise((resolveExit) => child.once('close', resolveExit));
    const reqId = randomUUID();
    this.#send({ action: 'shutdown', reqId, graceMs });
    try {
      child.stdin.end();
    } catch {}
    const killTimer = setTimeout(() => {
      if (child.exitCode === null && child.pid) {
        execFile(
          'taskkill.exe',
          ['/PID', String(child.pid), '/T', '/F'],
          { windowsHide: true },
          () => {},
        );
      }
    }, graceMs + 5000);
    try {
      await exited;
    } finally {
      clearTimeout(killTimer);
    }
  }
}

export class BgServiceManager {
  #baseDir;
  #serviceUrl;
  #dir;
  #logsDir;
  #runningFile;
  #platform;
  #powershell;
  #gitBashOption;
  #scriptDirectory;
  #extraEnvironment;
  #allowStart;
  #graceMs;
  #rotateBytes;
  #maxLogBytes;
  #maxOfferBytes;
  #maxRunning;
  #readProcessStart;
  #killGroup;
  #skipLoginEnv;
  #posixShellOverride;

  #initPromise = null;
  #records = new Map();
  #starting = new Set();
  #subscribers = new Set();
  #unexpectedListeners = new Set();
  #winHost = null;
  #posixEnvPromise = null;
  #posixShellPath = null;
  #writingRunning = Promise.resolve();
  #closed = false;

  constructor({
    baseDir,
    serviceUrl,
    binaries = {},
    allowStart = () => true,
    graceMs = 3000,
    rotateBytes = BG_LOG_FILE_LIMIT,
    maxLogBytes = MAX_BG_LOG_BYTES,
    maxOfferBytes = MAX_BG_OFFER_BYTES,
    maxRunning = MAX_BG_RUNNING,
    platform = process.platform,
    ownerPid = process.pid,
    readProcessStart = readPosixProcessStart,
    killGroup = defaultKillGroup,
    skipLoginEnv = false,
    posixShellPath = undefined,
  }) {
    this.#baseDir = resolve(baseDir);
    this.#serviceUrl = serviceUrl;
    const hash = createHash('sha256')
      .update(normalizeServiceKey(serviceUrl))
      .digest('hex')
      .slice(0, 16);
    this.#dir = join(this.#baseDir, 'bg', hash);
    this.#logsDir = join(this.#dir, 'logs');
    this.#runningFile = join(this.#dir, 'running.json');
    this.#platform = platform;
    this.#powershell = binaries.powershell ?? 'pwsh.exe';
    this.#gitBashOption = binaries.gitBash;
    this.#scriptDirectory = binaries.scriptDirectory;
    this.#extraEnvironment = {
      ...binaries.environment,
      ...(serviceUrl ? { CC_DESK_TUNNEL_SERVICE: serviceUrl } : {}),
    };
    this.#allowStart = allowStart;
    this.#graceMs = graceMs;
    this.#rotateBytes = rotateBytes;
    this.#maxLogBytes = maxLogBytes;
    this.#maxOfferBytes = maxOfferBytes;
    this.#maxRunning = maxRunning;
    this.#readProcessStart = readProcessStart;
    this.#killGroup = killGroup;
    this.#skipLoginEnv = skipLoginEnv;
    this.#posixShellOverride = posixShellPath;
    this._ownerPid = ownerPid;
  }

  get directory() {
    return this.#dir;
  }

  get logsDirectory() {
    return this.#logsDir;
  }

  async init() {
    if (this.#initPromise) return this.#initPromise;
    this.#initPromise = (async () => {
      await mkdir(this.#logsDir, { recursive: true, mode: 0o700 });
      if (this.#platform !== 'win32') {
        await chmod(this.#dir, 0o700).catch(() => {});
        await chmod(this.#logsDir, 0o700).catch(() => {});
        await sweepPosixOrphans(this.#runningFile, {
          readProcessStart: this.#readProcessStart,
          killGroup: this.#killGroup,
        });
      }
      // Clear log files left over from previous client runs now that any orphans have been reclaimed.
      const existingLogs = await readdir(this.#logsDir).catch(() => []);
      await Promise.all(
        existingLogs.map((file) => rm(join(this.#logsDir, file), { force: true }).catch(() => {})),
      );
    })();
    return this.#initPromise;
  }

  #logPathFor(name) {
    if (!bgServiceNameSchema.safeParse(name).success) {
      throw new Error('Invalid service name');
    }
    const target = resolve(this.#logsDir, `${name}.log`);
    if (dirname(target) !== resolve(this.#logsDir)) {
      throw new Error('Log path escaped directory');
    }
    return target;
  }

  #toSummary(entry) {
    const preview = truncateBgCommandPreview(entry.command);
    return {
      name: entry.name,
      command: preview.command,
      ...(preview.truncated ? { commandTruncated: true } : {}),
      shell: entry.shell,
      cwd: entry.cwd,
      ...(entry.session ? { session: entry.session } : {}),
      state: entry.state,
      pid: entry.state === 'running' ? entry.pid : null,
      startedAt: entry.startedAt,
      endedAt: entry.endedAt,
      exitCode: entry.exitCode,
    };
  }

  #oldestExited() {
    let oldest = null;
    for (const entry of this.#records.values()) {
      if (entry.state === 'running' || this.#starting.has(entry.name)) continue;
      if (
        !oldest ||
        (entry.endedAtMs ?? entry.startedAtMs) < (oldest.endedAtMs ?? oldest.startedAtMs)
      ) {
        oldest = entry;
      }
    }
    return oldest;
  }

  #deleteLogFiles(name) {
    const oldLog = this.#logPathFor(name);
    return Promise.all([
      rm(oldLog, { force: true }).catch(() => {}),
      rm(`${oldLog}.1`, { force: true }).catch(() => {}),
    ]);
  }

  getOffer() {
    let summaries = [...this.#records.values()].map((entry) => this.#toSummary(entry));
    while (jsonByteLength({ type: 'bg.offer', services: summaries }) > this.#maxOfferBytes) {
      const oldest = this.#oldestExited();
      if (!oldest) break;
      this.#records.delete(oldest.name);
      void this.#deleteLogFiles(oldest.name);
      summaries = [...this.#records.values()].map((entry) => this.#toSummary(entry));
    }
    return summaries;
  }

  runningCount() {
    let count = this.#starting.size;
    for (const entry of this.#records.values()) {
      if (entry.state === 'running') count++;
    }
    return count;
  }

  subscribe(listener) {
    this.#subscribers.add(listener);
    return () => this.#subscribers.delete(listener);
  }

  onUnexpectedExit(listener) {
    this.#unexpectedListeners.add(listener);
    return () => this.#unexpectedListeners.delete(listener);
  }

  #notifyChange() {
    const snapshot = this.getOffer();
    for (const listener of this.#subscribers) {
      try {
        listener(snapshot);
      } catch {}
    }
  }

  async #persistPosixRunning() {
    if (this.#platform === 'win32') return;
    const items = [];
    for (const entry of this.#records.values()) {
      if (entry.state === 'running' && entry.pid && entry.startToken) {
        items.push({
          name: entry.name,
          pid: entry.pid,
          pgid: entry.pid,
          startToken: entry.startToken,
          startedAt: entry.startedAt,
        });
      }
    }
    this.#writingRunning = this.#writingRunning
      .then(async () => {
        if (items.length === 0) {
          await rm(this.#runningFile, { force: true }).catch(() => {});
          return;
        }
        const tmp = `${this.#runningFile}.${randomUUID().slice(0, 8)}`;
        await writeFile(tmp, JSON.stringify(items), { mode: 0o600 });
        await rename(tmp, this.#runningFile);
      })
      .catch(() => {});
    return this.#writingRunning;
  }

  async #resolveShells() {
    if (this.#platform === 'win32') {
      const bash = this.#gitBashOption === undefined ? await findGitBash() : this.#gitBashOption;
      return {
        shells: bash ? ['pwsh', 'bash'] : ['pwsh'],
        gitBash: bash ?? null,
      };
    }
    if (!this.#posixShellPath) {
      this.#posixShellPath = await resolvePosixShell(
        this.#posixShellOverride ? { shellPath: this.#posixShellOverride } : {},
      );
    }
    const name = basename(this.#posixShellPath) === 'zsh' ? 'zsh' : 'bash';
    return { shells: [name], posixShell: this.#posixShellPath };
  }

  async #prepareEnvironment() {
    if (this.#platform === 'win32' || this.#skipLoginEnv) {
      return sanitizeServiceEnvironment(process.env, this.#extraEnvironment);
    }
    if (!this.#posixEnvPromise) {
      this.#posixEnvPromise = (async () => {
        const { posixShell } = await this.#resolveShells();
        const supervisor = new ProcessSupervisor();
        try {
          return await captureShellEnvironment(posixShell, supervisor);
        } finally {
          await supervisor.close();
        }
      })().catch((error) => {
        this.#posixEnvPromise = null;
        throw error;
      });
    }
    const loginEnv = await this.#posixEnvPromise;
    return sanitizeServiceEnvironment(loginEnv, this.#extraEnvironment);
  }

  async #evictIfNeeded(incomingName) {
    if (this.#records.has(incomingName)) return;
    while (this.#records.size >= MAX_BG_SERVICES) {
      const oldest = this.#oldestExited();
      if (!oldest) break;
      this.#records.delete(oldest.name);
      await this.#deleteLogFiles(oldest.name);
    }
  }

  async #spawnProcess({ runId, name, command, shell, cwd, env, logPath, onExit }) {
    if (this.#platform === 'win32') {
      if (!this.#winHost) {
        const scriptPath = this.#scriptDirectory
          ? join(this.#scriptDirectory, 'bg-host.ps1')
          : fileURLToPath(new URL('bg-host.ps1', import.meta.url));
        this.#winHost = new WindowsBgHost({
          powershell: this.#powershell,
          scriptPath,
          logDirectory: this.#logsDir,
          ownerPid: this._ownerPid,
        });
      }
      let executable;
      let commandLine;
      const launchEnv = { ...env, __CC_BG_CMD: command };
      if (shell === 'bash') {
        const { gitBash } = await this.#resolveShells();
        if (!gitBash) throw new Error('Git Bash is not installed.');
        executable = gitBash;
        // The service's console, one without a window, is first switched to UTF-8, as for `device-bash` and as
        // PWSH_BG_RUNNER does by [Console]::OutputEncoding: Windows programs the command runs, cmd.exe and ping
        // among them, write in its code page, which is otherwise the system's, GBK on a Chinese Windows, and the
        // log is read as UTF-8.
        commandLine = `"${gitBash}" -c "chcp.com 65001 >/dev/null 2>&1; __cc_bg_cmd=\\"$__CC_BG_CMD\\"; unset __CC_BG_CMD; eval \\"$__cc_bg_cmd\\""`;
      } else {
        executable = this.#powershell;
        commandLine = `"${this.#powershell}" -NoLogo -NoProfile -NonInteractive -Command "${PWSH_BG_RUNNER}"`;
      }
      return this.#winHost.start({
        id: runId,
        executable,
        commandLine,
        cwd,
        env: launchEnv,
        logPath,
        rotateBytes: this.#rotateBytes,
        onExit: (code) => onExit(code, false),
      });
    }

    const { posixShell } = await this.#resolveShells();
    const args =
      basename(posixShell) === 'bash'
        ? ['--noprofile', '--norc', '-c', command]
        : ['-f', '-c', command];
    const writer = createRotatingLogWriter(logPath, this.#rotateBytes);
    const child = spawn(posixShell, args, {
      cwd,
      env,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    if (!child.pid) {
      await writer.close();
      const spawnErr = await new Promise((resolveErr) => child.once('error', resolveErr));
      throw spawnErr;
    }
    const pid = child.pid;
    child.stdout.on('data', (chunk) => writer.writeChunk(chunk));
    child.stderr.on('data', (chunk) => writer.writeChunk(chunk));

    let stopPromise = null;
    const stopGroup = (graceMs = this.#graceMs) => {
      if (stopPromise) return stopPromise;
      stopPromise = (async () => {
        if (!this.#killGroup(pid, 'SIGTERM')) return;
        const deadline = Date.now() + graceMs;
        while (Date.now() < deadline) {
          if ((child.exitCode !== null || child.signalCode !== null) && !this.#killGroup(pid, 0)) {
            return;
          }
          await delay(50);
        }
        this.#killGroup(pid, 'SIGKILL');
      })();
      return stopPromise;
    };

    child.once('close', async (code, signal) => {
      // Ensure no detached grandchild lingers in the service's process group after the shell exits.
      await stopGroup(200);
      await writer.close();
      onExit(typeof code === 'number' ? code : null, Boolean(signal));
    });
    child.once('error', async () => {
      await writer.close();
      onExit(1, false);
    });

    // Only now its start time is read (by `ps` on macOS, which takes a while): a service that ends at once must not
    // end unseen while this waits, so the listeners above come first.
    const startToken = await this.#readProcessStart(pid);
    return {
      pid,
      startToken,
      stop: stopGroup,
    };
  }

  async handleRequest(req) {
    switch (req.action) {
      case 'run':
        return this.run(req);
      case 'stop':
        return this.stop(req.name);
      case 'restart':
        return this.restart(req.name, { byUser: req.byUser === true });
      case 'log':
        return this.log(req.name, req.tail, { command: req.command === true });
      case 'rm':
        return this.rm(req.name);
      default:
        return { ok: false, code: 'invalid_request', message: 'Unsupported action' };
    }
  }

  async run({ name, command, shell, cwd, session }, { restarting = false, byUser = false } = {}) {
    if (this.#closed)
      return { ok: false, code: 'spawn_failed', message: 'Client is shutting down' };
    await this.init();
    if (this.#closed)
      return { ok: false, code: 'spawn_failed', message: 'Client is shutting down' };

    if (!bgServiceNameSchema.safeParse(name).success) {
      return { ok: false, code: 'invalid_request', message: 'Invalid service name' };
    }
    const trimmedCmd = typeof command === 'string' ? command.trim() : '';
    if (
      !trimmedCmd ||
      trimmedCmd.length > MAX_BG_COMMAND_LENGTH ||
      /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(trimmedCmd) ||
      !trimmedCmd.isWellFormed()
    ) {
      return { ok: false, code: 'invalid_request', message: 'Invalid command' };
    }
    if (!byUser && !this.#allowStart()) {
      return { ok: false, code: 'disabled' };
    }

    const existing = this.#records.get(name);
    if (this.#starting.has(name) || existing?.state === 'running') {
      return { ok: false, code: 'already_running' };
    }
    if (this.runningCount() >= this.#maxRunning) {
      return { ok: false, code: 'limit_reached' };
    }

    // Synchronously claim the name and running slot before awaiting shell/cwd/log preparation so concurrent
    // `run()` requests cannot start two processes under the same name or exceed the running limit.
    this.#starting.add(name);
    let entry;
    let resolvedCwd;
    let chosenShell;
    let env;
    let logPath;
    let runId;
    let onProcessExit;
    try {
      const { shells } = await this.#resolveShells();
      chosenShell = shell ?? shells[0];
      if (!shells.includes(chosenShell)) {
        return { ok: false, code: 'invalid_shell', message: String(chosenShell) };
      }

      const rawCwd = typeof cwd === 'string' && cwd.trim() ? cwd.trim() : homedir();
      if (
        rawCwd.length > MAX_BG_CWD_LENGTH ||
        /[\x00-\x1f\x7f]/.test(rawCwd) ||
        !rawCwd.isWellFormed()
      ) {
        return { ok: false, code: 'invalid_cwd', message: 'Path is invalid' };
      }
      resolvedCwd = resolve(rawCwd);
      try {
        const info = await stat(resolvedCwd);
        if (!info.isDirectory()) {
          return { ok: false, code: 'invalid_cwd', message: 'Not a directory' };
        }
      } catch (error) {
        return { ok: false, code: 'invalid_cwd', message: error.code ?? error.message };
      }

      try {
        env = await this.#prepareEnvironment();
      } catch (error) {
        return { ok: false, code: 'spawn_failed', message: error.message };
      }

      await this.#evictIfNeeded(name);
      logPath = this.#logPathFor(name);
      if (restarting) {
        // Preserve pre-restart output as `.1` when non-empty, starting the new run with a clean `.log`.
        try {
          const prevStat = await stat(logPath);
          if (prevStat.size > 0) await rename(logPath, `${logPath}.1`);
          else await rm(logPath, { force: true });
        } catch {}
      } else {
        await Promise.all([
          rm(logPath, { force: true }).catch(() => {}),
          rm(`${logPath}.1`, { force: true }).catch(() => {}),
        ]);
      }

      if (this.#closed) {
        return { ok: false, code: 'spawn_failed', message: 'Client is shutting down' };
      }

      runId = randomUUID();
      const startedAtMs = Date.now();
      entry = {
        runId,
        name,
        command: trimmedCmd,
        shell: chosenShell,
        cwd: resolvedCwd,
        session: session ? { id: session.id, title: session.title } : undefined,
        state: 'running',
        pid: null,
        startToken: null,
        startedAt: new Date(startedAtMs).toISOString(),
        startedAtMs,
        endedAt: null,
        endedAtMs: null,
        exitCode: null,
        stoppingReason: null,
        handle: null,
        exitPromise: null,
        resolveExit: null,
      };
      entry.exitPromise = new Promise((res) => {
        entry.resolveExit = res;
      });

      onProcessExit = (code, signalled) => {
        if (entry.state !== 'running') return;
        const reason = entry.stoppingReason;
        entry.pid = null;
        entry.endedAtMs = Date.now();
        entry.endedAt = new Date(entry.endedAtMs).toISOString();
        if (reason === 'stop' || reason === 'restart' || reason === 'shutdown') {
          entry.state = 'stopped';
          entry.exitCode = !signalled && code === 0 ? 0 : null;
        } else {
          entry.state = 'exited';
          entry.exitCode = typeof code === 'number' ? code : 1;
        }
        entry.resolveExit();
        void this.#persistPosixRunning();
        if (this.#records.get(name) === entry) {
          this.#notifyChange();
        }
        if (!reason && entry.exitCode !== 0 && !this.#closed) {
          const summary = this.#toSummary(entry);
          for (const listener of this.#unexpectedListeners) {
            try {
              listener({
                name: entry.name,
                exitCode: entry.exitCode,
                sessionId: entry.session?.id ?? null,
                service: summary,
              });
            } catch {}
          }
        }
      };

      this.#starting.delete(name);
      this.#records.set(name, entry);
    } finally {
      this.#starting.delete(name);
    }

    try {
      const handle = await this.#spawnProcess({
        runId,
        name,
        command: trimmedCmd,
        shell: chosenShell,
        cwd: resolvedCwd,
        env,
        logPath,
        onExit: onProcessExit,
      });
      entry.startToken = handle.startToken ?? null;
      entry.handle = handle;
      if (entry.state === 'running') {
        entry.pid = handle.pid;
        if (entry.stoppingReason) {
          void handle.stop(this.#graceMs);
        }
      }
    } catch (error) {
      if (this.#records.get(name) === entry) this.#records.delete(name);
      return { ok: false, code: 'spawn_failed', message: error.message };
    }

    await this.#persistPosixRunning();
    this.#notifyChange();
    return { ok: true, service: this.#toSummary(entry) };
  }

  async stop(name) {
    await this.init();
    const entry = this.#records.get(name);
    if (!entry) return { ok: false, code: 'not_found' };
    if (entry.state !== 'running') {
      return { ok: true, service: this.#toSummary(entry) };
    }
    entry.stoppingReason ??= 'stop';
    await entry.handle?.stop(this.#graceMs);
    await entry.exitPromise;
    return { ok: true, service: this.#toSummary(entry) };
  }

  async restart(name, { byUser = false } = {}) {
    await this.init();
    if (!byUser && !this.#allowStart()) {
      return { ok: false, code: 'disabled' };
    }
    if (this.#starting.has(name)) {
      return { ok: false, code: 'already_running' };
    }
    const entry = this.#records.get(name);
    if (!entry) return { ok: false, code: 'not_found' };
    const { command, shell, cwd, session } = entry;
    if (entry.state === 'running') {
      entry.stoppingReason = 'restart';
      await entry.handle?.stop(this.#graceMs);
      await entry.exitPromise;
    }
    return this.run({ name, command, shell, cwd, session }, { restarting: true, byUser });
  }

  async log(name, tail = 100, { command = false } = {}) {
    await this.init();
    const entry = this.#records.get(name);
    if (!entry) return { ok: false, code: 'not_found' };
    const lines = Math.min(Math.max(1, Number(tail) || 100), MAX_BG_LOG_LINES);
    const logPath = this.#logPathFor(name);
    const commandBytes = command ? jsonByteLength(entry.command) : 0;
    const logBudget = Math.max(2, this.#maxLogBytes - commandBytes);
    const { content, truncated } = await readServiceLogTail(logPath, lines, logBudget);
    return {
      ok: true,
      log: content,
      truncated,
      ...(command ? { command: entry.command } : {}),
    };
  }

  async rm(name) {
    await this.init();
    if (this.#starting.has(name)) return { ok: false, code: 'still_running' };
    const entry = this.#records.get(name);
    if (!entry) return { ok: false, code: 'not_found' };
    if (entry.state === 'running') return { ok: false, code: 'still_running' };
    this.#records.delete(name);
    const logPath = this.#logPathFor(name);
    await Promise.all([
      rm(logPath, { force: true }).catch(() => {}),
      rm(`${logPath}.1`, { force: true }).catch(() => {}),
    ]);
    this.#notifyChange();
    return { ok: true };
  }

  async close(graceMs = 2000) {
    this.#closed = true;
    const running = [...this.#records.values()].filter((entry) => entry.state === 'running');
    for (const entry of running) {
      entry.stoppingReason ??= 'shutdown';
    }
    if (this.#winHost) {
      const host = this.#winHost;
      this.#winHost = null;
      await host.close(graceMs);
    } else {
      await Promise.all(
        running.map(async (entry) => {
          await entry.handle?.stop(graceMs);
          await entry.exitPromise;
        }),
      );
    }
    await this.#persistPosixRunning();
  }
}
