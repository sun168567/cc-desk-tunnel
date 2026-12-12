import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path, { join, resolve } from 'node:path';
import { isMcpOpenTo, readMcpConfig, redactMcpServer } from './mcp-config.mjs';

export const SHARED_HUB_VERSION = 2;
// The service whose requests come over a connection to the hub, which reach only the servers open to it.
export const MCP_SERVICE = Symbol('ccdt.mcpService');

const STATE_PATH = '/_ccdt/hub/state';
// Says which service the rest of a borrower's forwarded connection comes from.
const SCOPE_PATH = '/_ccdt/hub/scope';
const MAX_SCOPE_RESPONSE = 4096;
const RELOAD_PATH = '/_ccdt/hub/reload';
const BYE_PATH = '/_ccdt/hub/bye';
const SESSION_MCP_PATH = '/_ccdt/hub/session-mcp';
const AUTH_HEADER = 'x-ccdt-hub-auth';
const PROOF_HEADER = 'x-ccdt-hub-proof';
const HUB_KEY_FILE = 'mcp-hub.key';
const KEY_PATTERN = /^[a-f0-9]{64,}$/;
const NONCE_PATTERN = /^[a-f0-9]{16,64}$/;
const MAX_POSIX_SOCKET_BYTES = 100;
const MAX_ELECTION_ATTEMPTS = 8;
const MAX_AUTH_ROTATION_RETRIES = 4;
const AUTH_RETRY_DELAY_MS = 40;
const DEFAULT_POLL_TIMEOUT_MS = 25_000;
const DEFAULT_BORROWER_GRACE_MS = 1_500;
const PROBE_TIMEOUT_MS = 1_000;
// How long after a socket refused a connection it is tried again before it is taken for stale (see tryBindServer).
const STALE_RECHECK_MS = 50;
const PENDING_STREAM_TIMEOUT_MS = 5_000;
const SESSION_MCP_OPEN_TIMEOUT_MS = 5_000;
const MAX_SESSION_MCP_BYTES = 4 * 1024 * 1024;

export function hubKeyPath(base) {
  return join(resolve(base), HUB_KEY_FILE);
}

function hmacHex(secret, message) {
  return createHmac('sha256', secret).update(message).digest('hex');
}

function constantTimeHexEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length || a.length === 0) {
    return false;
  }
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  return bufA.length === bufB.length && timingSafeEqual(bufA, bufB);
}

function verifyDirectionalHmac(secret, label, nonce, provided) {
  if (!secret || !NONCE_PATTERN.test(nonce ?? '') || typeof provided !== 'string') return false;
  const expected = hmacHex(secret, `${label}:${nonce}`);
  return constantTimeHexEqual(expected, provided);
}

function writeHubKeyAtomic(base, secret) {
  const dir = resolve(base);
  mkdirSync(dir, { recursive: true });
  const target = hubKeyPath(base);
  const temp = `${target}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  writeFileSync(temp, `${secret}\n`, { mode: 0o600 });
  if (process.platform !== 'win32') {
    try {
      chmodSync(temp, 0o600);
    } catch {
      /* Best-effort permission hardening. */
    }
  }
  let renamed = false;
  try {
    for (let attempt = 0; attempt < 6; attempt++) {
      try {
        renameSync(temp, target);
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
      rmSync(temp, { force: true });
    }
  }
}

function readHubKey(base) {
  try {
    const raw = readFileSync(hubKeyPath(base), 'utf8').trim();
    return KEY_PATTERN.test(raw) ? raw : null;
  } catch {
    return null;
  }
}

function removeOwnHubKey(base, secret) {
  if (!secret) return;
  const target = hubKeyPath(base);
  try {
    const current = readFileSync(target, 'utf8').trim();
    if (constantTimeHexEqual(current, secret)) {
      rmSync(target, { force: true });
    }
  } catch {
    /* Key file already replaced or removed. */
  }
}

function pathFor(platform) {
  return platform === 'win32' ? path.win32 : path.posix;
}

export function canonicalBase(base, platform = process.platform) {
  const resolved = pathFor(platform).resolve(base);
  return platform === 'win32' ? resolved.toLowerCase() : resolved;
}

// Computes the per-`<base>` local IPC endpoint (no TCP ports):
// - Windows: named pipe `\\.\pipe\cc-desk-tunnel-mcp-<sha256(lowercased resolve(base))[0..16]>`
//   (matching `controlPath` in `connections.cjs`).
// - POSIX: `<base>/mcp-hub.sock` (0600), keeping it out of shared tmpdir; only if `sun_path`
//   would exceed 100 bytes does it fall back to a private 0700 per-uid subdirectory.
export function ipcEndpointOf(
  base,
  {
    platform = process.platform,
    tmpDir = tmpdir(),
    uid,
    maxPosixBytes = MAX_POSIX_SOCKET_BYTES,
  } = {},
) {
  const pathOps = pathFor(platform);
  if (platform === 'win32') {
    const hash = createHash('sha256')
      .update(canonicalBase(base, 'win32'))
      .digest('hex')
      .slice(0, 16);
    return {
      endpoint: `\\\\.\\pipe\\cc-desk-tunnel-mcp-${hash}`,
      kind: 'pipe',
      dir: null,
      privateDir: false,
    };
  }

  const norm = pathOps.resolve(base);
  const direct = pathOps.join(norm, 'mcp-hub.sock');
  if (Buffer.byteLength(direct, 'utf8') <= maxPosixBytes) {
    return {
      endpoint: direct,
      kind: 'uds',
      dir: norm,
      privateDir: false,
    };
  }

  const ownerUid = uid ?? (typeof process.getuid === 'function' ? process.getuid() : 'user');
  const dir = pathOps.join(tmpDir, `cc-desk-tunnel-mcp-${ownerUid}`);
  const hash = createHash('sha256').update(norm).digest('hex').slice(0, 16);
  return {
    endpoint: pathOps.join(dir, `${hash}.sock`),
    kind: 'uds',
    dir,
    privateDir: true,
  };
}

function statSafe(filePath) {
  try {
    return lstatSync(filePath);
  } catch {
    return null;
  }
}

// Whether two looks at a path saw the same file. The number of a file alone does not say so: Linux gives the
// number of a socket just removed to the next one made, so a socket another process has bound since would pass
// for the stale one it replaced, be removed, and leave two holders. The time it was last changed tells them apart.
export function sameFile(a, b) {
  return Boolean(a && b && a.ino === b.ino && a.dev === b.dev && a.ctimeMs === b.ctimeMs);
}

function prepareUdsDirectory({ dir, privateDir }) {
  mkdirSync(dir, { recursive: true, ...(privateDir ? { mode: 0o700 } : {}) });
  if (!privateDir) return;
  const info = lstatSync(dir);
  if (!info.isDirectory() || info.isSymbolicLink()) {
    throw new Error(`Refusing to use non-directory socket folder: ${dir}`);
  }
  if (typeof process.getuid === 'function' && info.uid !== process.getuid()) {
    throw new Error(`Socket folder is not owned by current user: ${dir}`);
  }
  chmodSync(dir, 0o700);
}

function sleepAbortable(ms, signal) {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolveSleep) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolveSleep();
    }, ms);
    timer.unref?.();
    const onAbort = () => {
      clearTimeout(timer);
      resolveSleep();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function probeSocket(endpoint, timeoutMs = PROBE_TIMEOUT_MS) {
  return new Promise((resolveProbe) => {
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolveProbe(result);
    };
    const socket = net.createConnection(endpoint);
    const timer = setTimeout(() => finish('unknown'), timeoutMs);
    timer.unref?.();
    socket.once('connect', () => finish('alive'));
    socket.once('error', (error) => {
      if (error?.code === 'ECONNREFUSED' || error?.code === 'ENOENT') finish('stale');
      else finish('unknown');
    });
  });
}

function listenOnce(server, endpoint) {
  return new Promise((resolveListen) => {
    const onListening = () => {
      server.off('error', onError);
      resolveListen({ ok: true });
    };
    const onError = (error) => {
      server.off('listening', onListening);
      resolveListen({ ok: false, error });
    };
    server.once('listening', onListening);
    server.once('error', onError);
    server.listen(endpoint);
  });
}

async function tryBindServer(
  server,
  endpointInfo,
  { maxAttempts = MAX_ELECTION_ATTEMPTS, signal } = {},
) {
  if (endpointInfo.kind === 'uds') {
    try {
      prepareUdsDirectory(endpointInfo);
    } catch (error) {
      return { outcome: 'fallback', error };
    }
  }

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    if (signal?.aborted) return { outcome: 'aborted' };

    const bound = await listenOnce(server, endpointInfo.endpoint);
    if (bound.ok) {
      if (endpointInfo.kind === 'uds') {
        try {
          chmodSync(endpointInfo.endpoint, 0o600);
        } catch {
          /* Best-effort permission hardening on filesystems that support chmod. */
        }
      }
      const boundStat = endpointInfo.kind === 'uds' ? statSafe(endpointInfo.endpoint) : null;
      return { outcome: 'holder', boundStat };
    }

    const code = bound.error?.code;
    // Someone else has the endpoint. Where two processes bind a socket path at once, as the borrowers of a holder
    // that died do, macOS may tell the one that lost by EEXIST.
    const contention =
      code === 'EADDRINUSE' ||
      (endpointInfo.kind === 'uds' && code === 'EEXIST') ||
      (endpointInfo.kind === 'pipe' && code === 'EACCES');
    if (!contention) {
      return { outcome: 'fallback', error: bound.error };
    }

    const beforeStat = endpointInfo.kind === 'uds' ? statSafe(endpointInfo.endpoint) : null;
    const probe = await probeSocket(endpointInfo.endpoint);
    if (signal?.aborted) return { outcome: 'aborted' };

    if (probe === 'alive') {
      return { outcome: 'borrower' };
    }

    if (probe === 'stale') {
      if (endpointInfo.kind === 'uds') {
        // A process that has just bound the socket refuses connections until it listens, a moment
        // later; taken for a stale socket, it would be deleted and both would hold. The socket is
        // looked at again shortly and removed only if it still refuses.
        await sleepAbortable(STALE_RECHECK_MS, signal);
        if (signal?.aborted) return { outcome: 'aborted' };
        const again = await probeSocket(endpointInfo.endpoint);
        if (signal?.aborted) return { outcome: 'aborted' };
        if (again === 'alive') return { outcome: 'borrower' };
        // Only unlink if the socket file's inode has not changed since before our probe, so a
        // racing process that already won election cannot have its fresh socket deleted.
        const currentStat = statSafe(endpointInfo.endpoint);
        if (again === 'stale' && sameFile(beforeStat, currentStat) && currentStat?.isSocket()) {
          try {
            unlinkSync(endpointInfo.endpoint);
          } catch {
            /* Another racer may have already removed it. */
          }
        }
      }
      await sleepAbortable(15 + Math.floor(Math.random() * 35), signal);
      continue;
    }

    return { outcome: 'borrower' };
  }

  if (signal?.aborted) return { outcome: 'aborted' };
  const finalProbe = await probeSocket(endpointInfo.endpoint);
  if (finalProbe === 'alive') return { outcome: 'borrower' };
  return { outcome: 'fallback', error: new Error('Exceeded MCP hub election retries') };
}

function diskSnapshot(base) {
  const { mcpServers } = readMcpConfig(base);
  const offer = [];
  const statuses = [];
  for (const [name, config] of Object.entries(mcpServers)) {
    const safeConfig = redactMcpServer(config);
    if (!isMcpOpenTo(config)) {
      statuses.push({
        name,
        transport: config.type,
        enabled: false,
        state: 'disabled',
        config: safeConfig,
      });
    } else {
      offer.push({ name, transport: config.type, state: 'idle' });
      statuses.push({
        name,
        transport: config.type,
        enabled: true,
        state: 'idle',
        config: safeConfig,
      });
    }
  }
  return { hasEnabled: offer.length > 0, offer, statuses };
}

function sendJson(res, status, payload) {
  if (res.destroyed || res.writableEnded) return;
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json',
    'content-length': String(Buffer.byteLength(body)),
  });
  res.end(body);
}

// Cross-process shared MCP hub handle for one `<base>` directory.
// Exactly one process per `<base>` wins the local IPC pipe/UDS and runs the real `McpHub`
// ("holder"); every other process acts as a "borrower" that pipes `accept(stream)` traffic to the
// holder and stays synchronized via long-polling on `/_ccdt/hub/state`. When the holder exits or
// crashes, borrowers automatically race to take over so subsequent calls continue seamlessly.
export class SharedMcpHub {
  #base;
  #createHub;
  #wrapStream;
  #hubOptions;
  #endpointInfo;
  #log;
  #pollTimeoutMs;
  #borrowerGraceMs;

  #mode = 'starting'; // 'starting' | 'holder' | 'borrower' | 'local' | 'closed'
  #closed = false;
  #localEager;
  #controller = new AbortController();
  #electionPromise = null;

  // Holder / local-fallback fields.
  #holderSecret = null;
  #localHub = null;
  #unsubLocalHub = null;
  #ipcServer = null;
  #boundStat = null;
  #rev = 1;
  #pollWaiters = new Set();
  #borrowers = new Map(); // clientId -> { eager, activeWaiters, graceTimer }

  // Borrower fields.
  #borrowerActive = false;
  #borrowerSecret = null;
  #borrowerSessionMcp = false;
  #handshakeAuthRetries = 0;
  #clientId = randomUUID().slice(0, 12);
  #remoteRev = 0;
  #cached;
  #pollReq = null;
  #pollRestartRequested = false;
  #failoverPending = false;
  #forwardedStreams = new Set();

  // Shared fields.
  #listeners = new Set();
  #pendingStreams = new Set();
  #sessionMcpControllers = new Set();

  constructor(
    base,
    {
      createHub,
      wrapStream,
      eager = true,
      log,
      pollTimeoutMs = DEFAULT_POLL_TIMEOUT_MS,
      borrowerGraceMs = DEFAULT_BORROWER_GRACE_MS,
      endpointInfo,
      ...hubOptions
    },
  ) {
    this.#base = base;
    this.#createHub = createHub;
    this.#wrapStream = wrapStream;
    this.#localEager = !!eager;
    this.#log = typeof log === 'function' ? log : (message) => console.warn(`[mcp-hub] ${message}`);
    this.#pollTimeoutMs = pollTimeoutMs;
    this.#borrowerGraceMs = borrowerGraceMs;
    this.#hubOptions = hubOptions;
    this.#endpointInfo = endpointInfo ?? ipcEndpointOf(base);
    this.#cached = diskSnapshot(base);

    this.#startElection();
  }

  get base() {
    return this.#base;
  }

  get eager() {
    return this.#localEager;
  }

  get listening() {
    return false;
  }

  get role() {
    return this.#mode;
  }

  get endpoint() {
    return this.#endpointInfo.endpoint;
  }

  hasEnabled(service) {
    if (this.#closed) return false;
    if (this.#localHub) return this.#localHub.hasEnabled(service);
    if (service === undefined) return this.#cached.hasEnabled;
    return this.getOffer(service).length > 0;
  }

  getOffer(service) {
    if (this.#localHub) return this.#localHub.getOffer(service);
    if (service === undefined) return this.#cached.offer;
    const configs = new Map(this.#cached.statuses.map((item) => [item.name, item.config]));
    return this.#cached.offer.filter((item) => isMcpOpenTo(configs.get(item.name), service));
  }

  getStatuses() {
    if (this.#localHub) return this.#localHub.getStatuses();
    return this.#cached.statuses;
  }

  subscribe(listener) {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  async openSessionMcp(registrationId, servers, { service, cwd, signal } = {}) {
    if (this.#closed) throw new Error('MCP hub is closed');
    signal?.throwIfAborted();
    const controller = new AbortController();
    this.#sessionMcpControllers.add(controller);
    const lifetime = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
    const { promise: opened, resolve, reject } = Promise.withResolvers();
    const timer = setTimeout(() => controller.abort(), SESSION_MCP_OPEN_TIMEOUT_MS);
    timer.unref?.();
    const closed = this.#holdSessionMcp(
      registrationId,
      servers,
      { service, cwd },
      lifetime,
      resolve,
    )
      .catch((error) =>
        reject(
          Object.assign(new Error('Could not register session MCP services'), {
            code: error?.code === 'session_mcp_unsupported' ? error.code : undefined,
          }),
        ),
      )
      .finally(() => this.#sessionMcpControllers.delete(controller));
    try {
      await opened;
      return { close: () => controller.abort(), closed };
    } finally {
      clearTimeout(timer);
    }
  }

  async #holdSessionMcp(registrationId, servers, scope, signal, opened) {
    while (!signal.aborted) {
      if (this.#mode === 'starting') {
        await new Promise((resolve) => {
          const ready = () => {
            unsubscribe();
            signal.removeEventListener('abort', ready);
            resolve();
          };
          const unsubscribe = this.subscribe(ready);
          signal.addEventListener('abort', ready, { once: true });
        });
        continue;
      }
      if (this.#localHub) {
        const registration = this.#localHub.openSessionMcp(registrationId, servers, {
          ...scope,
          signal,
        });
        opened();
        await registration.closed;
        return;
      }
      if (!this.#borrowerSessionMcp)
        throw Object.assign(new Error(), { code: 'session_mcp_unsupported' });
      await this.#borrowSessionMcp(registrationId, servers, scope, signal, opened);
      if (!signal.aborted) this.#triggerFailover();
    }
    signal.throwIfAborted();
  }

  setEager(eager) {
    const next = !!eager;
    if (this.#localEager === next) return;
    this.#localEager = next;
    if (this.#mode === 'holder') {
      this.#syncHolderEager();
    } else if (this.#mode === 'local') {
      this.#localHub?.setEager(next);
    } else if (this.#mode === 'borrower') {
      this.#restartBorrowerPoll();
    }
  }

  reload() {
    if (this.#closed) return;
    if (this.#localHub) {
      this.#localHub.reload();
      return;
    }
    if (this.#mode === 'borrower') {
      this.#sendBorrowerPost(RELOAD_PATH);
      return;
    }
    this.#cached = diskSnapshot(this.#base);
  }

  accept(stream, options = {}) {
    if (this.#closed || stream.closed || stream.destroyed) {
      stream.destroy();
      return;
    }
    if (this.#localHub) {
      this.#localHub.accept(stream, options);
      return;
    }
    if (this.#mode === 'borrower') {
      this.#forwardToHolder(stream, options.service);
      return;
    }
    // Election or failover is in flight: hold the stream briefly until a holder/borrower is ready.
    const pending = {
      stream,
      options,
      timer: setTimeout(() => {
        this.#pendingStreams.delete(pending);
        if (!stream.destroyed) stream.destroy();
      }, PENDING_STREAM_TIMEOUT_MS),
    };
    pending.timer.unref?.();
    this.#pendingStreams.add(pending);
    stream.once('close', () => {
      clearTimeout(pending.timer);
      this.#pendingStreams.delete(pending);
    });
  }

  async close() {
    if (this.#closed) return;
    const wasBorrower = this.#borrowerActive && !this.#localHub;
    this.#borrowerActive = false;
    this.#closed = true;
    this.#mode = 'closed';
    this.#controller.abort();
    for (const controller of this.#sessionMcpControllers) controller.abort();

    for (const pending of this.#pendingStreams) {
      clearTimeout(pending.timer);
      if (!pending.stream.destroyed) pending.stream.destroy();
    }
    this.#pendingStreams.clear();

    if (this.#pollReq) {
      try {
        this.#pollReq.destroy();
      } catch {
        /* Ignore already-closed poll request. */
      }
      this.#pollReq = null;
    }

    for (const entry of [...this.#forwardedStreams]) {
      if (!entry.proxy.destroyed) entry.proxy.destroy();
      if (!entry.pipe.destroyed) entry.pipe.destroy();
    }
    this.#forwardedStreams.clear();

    if (this.#electionPromise) {
      await this.#electionPromise.catch(() => {});
      this.#electionPromise = null;
    }

    // Best-effort goodbye when a borrower releases so the holder drops our eager vote immediately.
    if (wasBorrower) {
      await this.#sendBorrowerPost(`${BYE_PATH}?client=${encodeURIComponent(this.#clientId)}`, 150);
    }

    // Stop local upstreams BEFORE releasing the IPC endpoint so a borrower taking over after a
    // graceful exit never races with still-exiting upstreams (e.g. browser profile locks).
    await this.#teardownLocalHub();
    await this.#teardownHolder();
    this.#listeners.clear();
  }

  #startElection() {
    if (this.#closed) return;
    this.#mode = 'starting';
    const promise = this.#elect().finally(() => {
      if (this.#electionPromise === promise) this.#electionPromise = null;
    });
    this.#electionPromise = promise;
  }

  async #elect() {
    if (this.#closed) return;

    const server = http.createServer((req, res) => {
      void this.#handleIpcHttp(req, res);
    });
    server.on('clientError', (_error, socket) => {
      if (socket.writable && !socket.destroyed) {
        socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
      }
    });

    const result = await tryBindServer(server, this.#endpointInfo, {
      signal: this.#controller.signal,
    });

    if (this.#closed || result.outcome === 'aborted') {
      if (result.outcome === 'holder') {
        await this.#closeServerAndUnlink(server, result.boundStat);
      }
      return;
    }

    if (result.outcome === 'holder') {
      const secret = randomBytes(32).toString('hex');
      try {
        writeHubKeyAtomic(this.#base, secret);
      } catch (error) {
        await this.#closeServerAndUnlink(server, result.boundStat);
        this.#log(
          `Could not write shared MCP hub key (${error?.message ?? 'unknown error'}); falling back to in-process hub.`,
        );
        this.#enterLocalFallback();
        return;
      }
      this.#holderSecret = secret;
      this.#ipcServer = server;
      this.#boundStat = result.boundStat;
      this.#rev = 1;
      this.#mode = 'holder';
      this.#localHub = this.#createHub(this.#base, {
        ...this.#hubOptions,
        eager: this.#effectiveHolderEager(),
      });
      this.#unsubLocalHub = this.#localHub.subscribe(() => {
        this.#rev++;
        this.#flushPollWaiters();
        this.#emitChange();
      });
      this.#flushPendingStreams();
      this.#emitChange();
      return;
    }

    if (result.outcome === 'borrower') {
      // Keep `#mode === 'starting'` until the first `/_ccdt/hub/state` handshake completes mutual
      // HMAC authentication and verifies `v`, so queued `accept()` streams are never
      // forwarded to an unauthenticated or incompatible peer.
      this.#borrowerActive = true;
      this.#borrowerSecret = null;
      this.#handshakeAuthRetries = 0;
      this.#remoteRev = 0;
      this.#failoverPending = false;
      this.#startBorrowerPoll();
      return;
    }

    // Bind failed for a non-contention reason (e.g. filesystem/permission restriction): stay usable
    // via a process-local hub without touching any IPC socket.
    this.#log(
      `Could not bind shared MCP hub (${result.error?.message ?? 'unknown error'}); falling back to in-process hub.`,
    );
    this.#enterLocalFallback();
  }

  #enterLocalFallback() {
    if (this.#closed) return;
    this.#mode = 'local';
    if (this.#pollReq) {
      try {
        this.#pollReq.destroy();
      } catch {
        /* Ignore. */
      }
      this.#pollReq = null;
    }
    this.#localHub = this.#createHub(this.#base, {
      ...this.#hubOptions,
      eager: this.#localEager,
    });
    this.#unsubLocalHub = this.#localHub.subscribe(() => this.#emitChange());
    this.#flushPendingStreams();
    this.#emitChange();
  }

  #flushPendingStreams() {
    const queued = [...this.#pendingStreams];
    this.#pendingStreams.clear();
    for (const item of queued) {
      clearTimeout(item.timer);
      if (this.#closed || item.stream.closed || item.stream.destroyed) {
        if (!item.stream.destroyed) item.stream.destroy();
        continue;
      }
      this.accept(item.stream, item.options);
    }
  }

  #emitChange() {
    if (this.#closed) return;
    const offer = this.getOffer();
    for (const listener of this.#listeners) {
      try {
        listener(offer);
      } catch {
        /* Isolate listener errors. */
      }
    }
  }

  // --- Holder implementation ---

  #effectiveHolderEager() {
    if (this.#localEager) return true;
    for (const entry of this.#borrowers.values()) {
      if (entry.eager) return true;
    }
    return false;
  }

  #syncHolderEager() {
    if (this.#mode !== 'holder' || !this.#localHub) return;
    this.#localHub.setEager(this.#effectiveHolderEager());
  }

  #noteBorrowerStart(clientId, eager) {
    if (!clientId) return null;
    let entry = this.#borrowers.get(clientId);
    if (!entry) {
      entry = { eager: !!eager, activeWaiters: 0, graceTimer: undefined };
      this.#borrowers.set(clientId, entry);
    }
    clearTimeout(entry.graceTimer);
    entry.graceTimer = undefined;
    entry.eager = !!eager;
    entry.activeWaiters++;
    this.#syncHolderEager();
    return entry;
  }

  #noteBorrowerEnd(clientId) {
    if (!clientId) return;
    const entry = this.#borrowers.get(clientId);
    if (!entry) return;
    entry.activeWaiters = Math.max(0, entry.activeWaiters - 1);
    if (entry.activeWaiters === 0 && !entry.graceTimer) {
      // Short grace period bridges the ~1ms gap between sequential long-poll requests so the
      // holder's eager flag never flaps while a resident borrower is still connected.
      entry.graceTimer = setTimeout(() => {
        entry.graceTimer = undefined;
        if (entry.activeWaiters === 0) {
          this.#borrowers.delete(clientId);
          this.#syncHolderEager();
        }
      }, this.#borrowerGraceMs);
      entry.graceTimer.unref?.();
    }
  }

  #dropBorrower(clientId) {
    if (!clientId) return;
    const entry = this.#borrowers.get(clientId);
    if (!entry) return;
    clearTimeout(entry.graceTimer);
    this.#borrowers.delete(clientId);
    this.#syncHolderEager();
  }

  #buildStatePayload() {
    const offer = this.#localHub.getOffer();
    // Redact config fields even on the local IPC pipe so forwarded tunnel connections can never
    // read raw env/header/URL secrets through the internal state route.
    const statuses = this.#localHub.getStatuses().map((item) => ({
      ...item,
      config: redactMcpServer(item.config),
    }));
    return {
      v: SHARED_HUB_VERSION,
      rev: this.#rev,
      hasEnabled: this.#localHub.hasEnabled(),
      offer,
      statuses,
      sessionMcp: typeof this.#localHub.openSessionMcp === 'function',
    };
  }

  #flushPollWaiters() {
    if (this.#pollWaiters.size === 0 || !this.#localHub || !this.#holderSecret) return;
    const basePayload = this.#buildStatePayload();
    for (const waiter of [...this.#pollWaiters]) {
      waiter.finish(200, {
        ...basePayload,
        proof: hmacHex(this.#holderSecret, `holder:${waiter.nonce}`),
      });
    }
  }

  async #handleIpcHttp(req, res) {
    if (this.#closed || !this.#localHub || !this.#holderSecret) {
      sendJson(res, 503, { v: SHARED_HUB_VERSION, error: 'MCP hub is closed' });
      return;
    }

    let parsedUrl;
    try {
      parsedUrl = new URL(req.url || '/', 'http://mcp.local');
    } catch {
      sendJson(res, 400, { v: SHARED_HUB_VERSION, error: 'Invalid URL' });
      return;
    }

    const isInternalPath =
      parsedUrl.pathname === SCOPE_PATH ||
      parsedUrl.pathname === STATE_PATH ||
      parsedUrl.pathname === RELOAD_PATH ||
      parsedUrl.pathname === BYE_PATH ||
      parsedUrl.pathname === SESSION_MCP_PATH;

    if (isInternalPath) {
      const nonce = parsedUrl.searchParams.get('nonce') ?? '';
      const rawAuth = req.headers[AUTH_HEADER];
      const auth = Array.isArray(rawAuth) ? rawAuth[0] : rawAuth;
      if (parsedUrl.pathname === SESSION_MCP_PATH) {
        if (
          req.method !== 'POST' ||
          req.socket[MCP_SERVICE] ||
          !verifyDirectionalHmac(this.#holderSecret, 'session-mcp', nonce, auth)
        ) {
          sendJson(res, 401, { error: 'Unauthorized' });
          return;
        }
        await this.#handleSessionMcp(req, res, nonce);
        return;
      }
      if (!verifyDirectionalHmac(this.#holderSecret, 'borrower', nonce, auth)) {
        sendJson(res, 401, { v: SHARED_HUB_VERSION, error: 'Unauthorized' });
        return;
      }

      if (parsedUrl.pathname === STATE_PATH && req.method === 'GET') {
        const afterRaw = Number(parsedUrl.searchParams.get('after') ?? '0');
        const after = Number.isInteger(afterRaw) && afterRaw >= 0 ? afterRaw : 0;
        const eagerParam = parsedUrl.searchParams.get('eager');
        const eager = eagerParam === '1' || eagerParam === 'true';
        const clientId = (parsedUrl.searchParams.get('client') ?? '').slice(0, 64) || null;
        // How long a poll waits is the holder's to decide; a borrower does not choose it.
        const waitMs = this.#pollTimeoutMs;

        this.#noteBorrowerStart(clientId, eager);

        if (this.#rev > after) {
          sendJson(res, 200, {
            ...this.#buildStatePayload(),
            proof: hmacHex(this.#holderSecret, `holder:${nonce}`),
          });
          this.#noteBorrowerEnd(clientId);
          return;
        }

        let finished = false;
        const waiter = {
          nonce,
          finish: (status, payload) => {
            if (finished) return;
            finished = true;
            clearTimeout(timer);
            this.#pollWaiters.delete(waiter);
            req.off('close', onClose);
            res.off('close', onClose);
            if (payload !== undefined) sendJson(res, status, payload);
            else if (!res.destroyed && !res.writableEnded) res.destroy();
            this.#noteBorrowerEnd(clientId);
          },
        };
        const onClose = () => waiter.finish(0, undefined);
        const timer = setTimeout(() => {
          if (!this.#closed && this.#localHub && this.#holderSecret) {
            waiter.finish(200, {
              ...this.#buildStatePayload(),
              proof: hmacHex(this.#holderSecret, `holder:${nonce}`),
            });
          } else {
            waiter.finish(503, { v: SHARED_HUB_VERSION, error: 'MCP hub is closed' });
          }
        }, waitMs);
        timer.unref?.();
        this.#pollWaiters.add(waiter);
        req.once('close', onClose);
        res.once('close', onClose);
        return;
      }

      if (parsedUrl.pathname === SCOPE_PATH && req.method === 'POST') {
        const service = parsedUrl.searchParams.get('service');
        if (service) req.socket[MCP_SERVICE] = service;
        if (!res.destroyed && !res.writableEnded) {
          res.writeHead(204);
          res.end();
        }
        return;
      }

      if (parsedUrl.pathname === RELOAD_PATH && req.method === 'POST') {
        this.#localHub.reload();
        sendJson(res, 200, {
          v: SHARED_HUB_VERSION,
          rev: this.#rev,
          proof: hmacHex(this.#holderSecret, `holder:${nonce}`),
        });
        return;
      }

      if (parsedUrl.pathname === BYE_PATH && req.method === 'POST') {
        const clientId = (parsedUrl.searchParams.get('client') ?? '').slice(0, 64) || null;
        this.#dropBorrower(clientId);
        if (!res.destroyed && !res.writableEnded) {
          res.writeHead(204);
          res.end();
        }
        return;
      }
    }

    // All `/mcp/<name>` requests run through the exact same HTTP handler as in-process `accept()`.
    await this.#localHub.handleHttp(req, res);
  }

  async #handleSessionMcp(req, res, nonce) {
    let registration;
    try {
      const chunks = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > MAX_SESSION_MCP_BYTES) throw new Error();
        chunks.push(chunk);
      }
      if (res.destroyed || !this.#localHub) return;
      const { registrationId, servers, service, cwd } = JSON.parse(Buffer.concat(chunks));
      registration = this.#localHub.openSessionMcp(registrationId, servers, { service, cwd });
    } catch {
      sendJson(res, 400, { error: 'Invalid session MCP registration' });
      return;
    }
    // Keep a response open on the registration socket. Its closure is the holder's notice that
    // the registering process has exited, including when it could not send an explicit goodbye.
    res.once('close', registration.close);
    res.writeHead(200, { [PROOF_HEADER]: hmacHex(this.#holderSecret, `session-holder:${nonce}`) });
    res.flushHeaders();
  }

  async #closeServerAndUnlink(server, boundStat) {
    try {
      server.closeAllConnections?.();
    } catch {
      /* Ignore. */
    }
    await new Promise((resolveClose) => {
      try {
        server.close(() => resolveClose());
      } catch {
        resolveClose();
      }
    });
    if (this.#endpointInfo.kind === 'uds' && boundStat) {
      const current = statSafe(this.#endpointInfo.endpoint);
      if (sameFile(boundStat, current)) {
        try {
          unlinkSync(this.#endpointInfo.endpoint);
        } catch {
          /* Ignore already-removed socket file. */
        }
      }
    }
  }

  async #teardownHolder() {
    for (const waiter of [...this.#pollWaiters]) {
      waiter.finish(503, { v: SHARED_HUB_VERSION, error: 'MCP hub is closed' });
    }
    this.#pollWaiters.clear();
    for (const entry of this.#borrowers.values()) {
      clearTimeout(entry.graceTimer);
    }
    this.#borrowers.clear();

    const server = this.#ipcServer;
    const boundStat = this.#boundStat;
    const secret = this.#holderSecret;
    this.#ipcServer = null;
    this.#boundStat = null;
    this.#holderSecret = null;
    if (server) {
      await this.#closeServerAndUnlink(server, boundStat);
    }
    removeOwnHubKey(this.#base, secret);
  }

  async #teardownLocalHub() {
    this.#unsubLocalHub?.();
    this.#unsubLocalHub = null;
    const hub = this.#localHub;
    this.#localHub = null;
    if (hub) {
      await hub.close();
    }
  }

  // --- Borrower implementation ---

  #borrowSessionMcp(registrationId, servers, { service, cwd }, signal, opened) {
    const secret = this.#borrowerSecret;
    const nonce = randomBytes(16).toString('hex');
    const body = JSON.stringify({ registrationId, servers, service, cwd });
    const length = Buffer.byteLength(body);
    if (length > MAX_SESSION_MCP_BYTES) throw new Error('Session MCP registration is too large');
    return new Promise((resolve, reject) => {
      const req = http.request(
        {
          socketPath: this.#endpointInfo.endpoint,
          path: `${SESSION_MCP_PATH}?nonce=${nonce}`,
          method: 'POST',
          headers: {
            [AUTH_HEADER]: hmacHex(secret, `session-mcp:${nonce}`),
            'content-type': 'application/json',
            'content-length': length,
          },
          agent: false,
          signal,
          timeout: SESSION_MCP_OPEN_TIMEOUT_MS,
        },
        (res) => {
          res.once('error', resolve);
          res.resume();
          if (
            res.statusCode !== 200 ||
            !verifyDirectionalHmac(secret, 'session-holder', nonce, res.headers[PROOF_HEADER])
          ) {
            reject(new Error('MCP hub rejected session registration'));
            req.destroy();
            return;
          }
          req.setTimeout(0);
          res.once('close', resolve);
          opened();
        },
      );
      req.once('timeout', () => req.destroy());
      req.once('error', resolve);
      req.once('close', resolve);
      req.end(body);
    });
  }

  // Pipes the stream's bytes to the holder; one of a service first says which, and its bytes follow once the holder
  // has taken that in.
  #forwardToHolder(stream, service) {
    const proxy = this.#wrapStream(stream);
    const pipe = net.createConnection({
      path: this.#endpointInfo.endpoint,
      allowHalfOpen: true,
    });
    const entry = { proxy, pipe };
    this.#forwardedStreams.add(entry);

    const cleanup = () => {
      if (!this.#forwardedStreams.delete(entry)) return;
      if (!proxy.destroyed) proxy.destroy();
      if (!pipe.destroyed) pipe.destroy();
    };
    proxy.once('close', cleanup);
    pipe.once('close', cleanup);
    proxy.on('error', cleanup);
    pipe.on('error', (error) => {
      cleanup();
      if (
        this.#mode === 'borrower' &&
        (error?.code === 'ENOENT' || error?.code === 'ECONNREFUSED' || error?.code === 'EPIPE')
      ) {
        this.#triggerFailover();
      }
    });

    const join = () => {
      proxy.pipe(pipe);
      pipe.pipe(proxy);
    };
    if (!service) {
      join();
      return;
    }
    const secret = this.#borrowerSecret;
    if (!secret) {
      cleanup();
      return;
    }
    const nonce = randomBytes(16).toString('hex');
    pipe.write(
      `POST ${SCOPE_PATH}?nonce=${nonce}&service=${encodeURIComponent(service)} HTTP/1.1\r\n` +
        `Host: mcp.local\r\n${AUTH_HEADER}: ${hmacHex(secret, `borrower:${nonce}`)}\r\n` +
        'Content-Length: 0\r\n\r\n',
    );
    let head = Buffer.alloc(0);
    const answered = (chunk) => {
      head = Buffer.concat([head, chunk]);
      const end = head.indexOf('\r\n\r\n');
      if (end < 0) {
        if (head.length > MAX_SCOPE_RESPONSE) cleanup();
        return;
      }
      pipe.off('data', answered);
      pipe.pause();
      if (!head.subarray(0, end).toString('latin1').startsWith('HTTP/1.1 204 ')) {
        cleanup();
        return;
      }
      const rest = head.subarray(end + 4);
      if (rest.length) proxy.write(rest);
      join();
    };
    pipe.on('data', answered);
  }

  #sendBorrowerPost(reqPath, timeoutMs = 500) {
    const secret = this.#borrowerSecret;
    if (!secret) return Promise.resolve();
    const nonce = randomBytes(16).toString('hex');
    const sep = reqPath.includes('?') ? '&' : '?';
    return new Promise((resolvePost) => {
      const req = http.request(
        {
          socketPath: this.#endpointInfo.endpoint,
          path: `${reqPath}${sep}nonce=${nonce}`,
          method: 'POST',
          headers: { [AUTH_HEADER]: hmacHex(secret, `borrower:${nonce}`) },
          agent: false,
          timeout: timeoutMs,
        },
        (res) => {
          res.resume();
          res.once('end', () => resolvePost());
        },
      );
      req.on('timeout', () => {
        req.destroy();
        resolvePost();
      });
      req.on('error', () => resolvePost());
      req.end();
    });
  }

  #restartBorrowerPoll() {
    if (!this.#borrowerActive || this.#mode !== 'borrower' || this.#closed) return;
    if (this.#pollReq) {
      this.#pollRestartRequested = true;
      this.#pollReq.destroy();
    }
  }

  #triggerFailover() {
    if (this.#closed || !this.#borrowerActive || this.#failoverPending) return;
    this.#borrowerActive = false;
    this.#borrowerSecret = null;
    this.#handshakeAuthRetries = 0;
    this.#failoverPending = true;
    this.#mode = 'starting';
    this.#remoteRev = 0;

    if (this.#pollReq) {
      try {
        this.#pollReq.destroy();
      } catch {
        /* Ignore. */
      }
      this.#pollReq = null;
    }

    const delayMs = 15 + Math.floor(Math.random() * 35);
    void sleepAbortable(delayMs, this.#controller.signal).then(() => {
      if (this.#closed) return;
      this.#failoverPending = false;
      this.#startElection();
    });
  }

  #handleHandshakeAuthFailure(reason) {
    if (this.#closed || !this.#borrowerActive) return;
    // Allow a brief retry window during initial handshake in case a legitimate new holder won
    // `listen()` and is still finishing its atomic `mcp-hub.key` replacement.
    if (this.#mode !== 'borrower' && this.#handshakeAuthRetries < MAX_AUTH_ROTATION_RETRIES) {
      this.#handshakeAuthRetries++;
      this.#borrowerSecret = null;
      void sleepAbortable(AUTH_RETRY_DELAY_MS, this.#controller.signal).then(() => {
        if (this.#closed || !this.#borrowerActive) return;
        this.#startBorrowerPoll();
      });
      return;
    }
    this.#log(
      `Shared MCP hub authentication failed (${reason}); falling back to in-process hub without forwarding traffic.`,
    );
    this.#borrowerActive = false;
    this.#borrowerSecret = null;
    this.#enterLocalFallback();
  }

  #startBorrowerPoll() {
    if (this.#closed || !this.#borrowerActive) return;

    const secret = this.#borrowerSecret ?? readHubKey(this.#base);
    if (!secret) {
      this.#handleHandshakeAuthFailure('missing or unreadable hub key file');
      return;
    }
    this.#borrowerSecret = secret;

    const nonce = randomBytes(16).toString('hex');
    const query = new URLSearchParams({
      after: String(this.#remoteRev),
      eager: this.#localEager ? '1' : '0',
      client: this.#clientId,
      nonce,
    });
    let settled = false;
    const onDisconnected = () => {
      if (settled) return;
      settled = true;
      if (this.#pollReq === req) this.#pollReq = null;
      if (this.#closed || !this.#borrowerActive) return;
      if (this.#pollRestartRequested) {
        this.#pollRestartRequested = false;
        this.#startBorrowerPoll();
        return;
      }
      this.#triggerFailover();
    };

    const req = http.request(
      {
        socketPath: this.#endpointInfo.endpoint,
        path: `${STATE_PATH}?${query.toString()}`,
        method: 'GET',
        headers: { [AUTH_HEADER]: hmacHex(secret, `borrower:${nonce}`) },
        agent: false,
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('error', onDisconnected);
        res.once('close', () => {
          if (!res.complete) onDisconnected();
        });
        res.on('end', () => {
          if (!res.complete || settled) return;
          settled = true;
          if (this.#pollReq === req) this.#pollReq = null;
          if (this.#closed || !this.#borrowerActive) return;

          if (res.statusCode === 503) {
            this.#triggerFailover();
            return;
          }

          let data = null;
          if (res.statusCode === 200 || res.statusCode === 401) {
            try {
              data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            } catch {
              data = null;
            }
          }

          if (res.statusCode === 401) {
            this.#handleHandshakeAuthFailure('peer rejected hub key');
            return;
          }

          if (
            res.statusCode !== 200 ||
            !data ||
            typeof data !== 'object' ||
            data.v !== SHARED_HUB_VERSION ||
            !Number.isInteger(data.rev) ||
            !Array.isArray(data.offer) ||
            !Array.isArray(data.statuses)
          ) {
            const detail =
              data && typeof data === 'object' && 'v' in data
                ? `version ${String(data.v)}`
                : `HTTP ${String(res.statusCode ?? 'error')}`;
            this.#log(
              `Incompatible shared MCP hub (${detail}, expected v${SHARED_HUB_VERSION}); falling back to in-process hub.`,
            );
            this.#borrowerActive = false;
            this.#borrowerSecret = null;
            this.#enterLocalFallback();
            return;
          }

          // Mutual authentication: verify the holder proved possession of `<base>/mcp-hub.key`
          // using our fresh nonce before accepting state or forwarding any `accept(stream)` bytes.
          if (!verifyDirectionalHmac(secret, 'holder', nonce, data.proof)) {
            this.#handleHandshakeAuthFailure('invalid holder HMAC proof');
            return;
          }

          const firstHandshake = this.#mode !== 'borrower';
          const prevRev = this.#remoteRev;
          const prevSerialized = JSON.stringify(this.#cached);
          this.#mode = 'borrower';
          this.#handshakeAuthRetries = 0;
          this.#remoteRev = data.rev;
          this.#borrowerSessionMcp = data.sessionMcp === true;
          this.#cached = {
            hasEnabled: !!data.hasEnabled,
            offer: data.offer,
            statuses: data.statuses,
          };
          if (firstHandshake) {
            this.#flushPendingStreams();
          }
          if (
            firstHandshake ||
            prevRev === 0 ||
            prevRev !== data.rev ||
            JSON.stringify(this.#cached) !== prevSerialized
          ) {
            this.#emitChange();
          }

          this.#pollRestartRequested = false;
          this.#startBorrowerPoll();
        });
      },
    );

    this.#pollReq = req;
    req.on('error', onDisconnected);
    req.once('close', onDisconnected);
    req.end();
  }
}

export function createSharedMcpHub(base, options) {
  return new SharedMcpHub(base, options);
}

// Performs a read-only authenticated snapshot query against a running shared MCP hub holder for
// `<base>` without taking ownership, binding a pipe, or starting any upstreams. Returns `null`
// when no authenticated compatible holder is reachable.
export function querySharedMcpHub(base, { timeoutMs = 400, endpointInfo } = {}) {
  const secret = readHubKey(base);
  if (!secret) return Promise.resolve(null);

  const target = endpointInfo ?? ipcEndpointOf(base);
  const nonce = randomBytes(16).toString('hex');
  const query = new URLSearchParams({ after: '0', eager: '0', nonce });

  return new Promise((resolveQuery) => {
    let done = false;
    const finish = (value) => {
      if (done) return;
      done = true;
      resolveQuery(value);
    };

    const req = http.request(
      {
        socketPath: target.endpoint,
        path: `${STATE_PATH}?${query.toString()}`,
        method: 'GET',
        headers: { [AUTH_HEADER]: hmacHex(secret, `borrower:${nonce}`) },
        agent: false,
        timeout: timeoutMs,
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('error', () => finish(null));
        res.on('end', () => {
          if (!res.complete || res.statusCode !== 200) {
            finish(null);
            return;
          }
          try {
            const data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            if (
              !data ||
              typeof data !== 'object' ||
              data.v !== SHARED_HUB_VERSION ||
              !Number.isInteger(data.rev) ||
              !Array.isArray(data.offer) ||
              !Array.isArray(data.statuses) ||
              !verifyDirectionalHmac(secret, 'holder', nonce, data.proof)
            ) {
              finish(null);
              return;
            }
            finish({
              rev: data.rev,
              hasEnabled: !!data.hasEnabled,
              offer: data.offer,
              statuses: data.statuses,
            });
          } catch {
            finish(null);
          }
        });
      },
    );
    req.on('timeout', () => {
      req.destroy();
      finish(null);
    });
    req.on('error', () => finish(null));
    req.end();
  });
}
