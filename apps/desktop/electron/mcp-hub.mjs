import { once } from 'node:events';
import http from 'node:http';
import { basename, isAbsolute } from 'node:path';
import { Duplex } from 'node:stream';
import { pathToFileURL } from 'node:url';
import { Server, createMcpHandler } from '@modelcontextprotocol/server';
import {
  MAX_MCP_SERVERS,
  isMcpOpenTo,
  isValidMcpName,
  mcpServiceKey,
  readMcpConfig,
  resolveMcpServer,
  sanitizeMcpError,
  watchMcpConfig,
} from './mcp-config.mjs';
import {
  MCP_SERVICE,
  SHARED_HUB_VERSION,
  canonicalBase,
  createSharedMcpHub,
  hubKeyPath,
  ipcEndpointOf,
  querySharedMcpHub,
} from './mcp-hub-shared.mjs';
import { McpUpstream } from './mcp-upstream.mjs';

export { MCP_SERVICE, SHARED_HUB_VERSION, hubKeyPath, ipcEndpointOf, querySharedMcpHub };

const MAX_BODY_BYTES = 4 * 1024 * 1024;
const MAX_ROOTS_PER_UPSTREAM = 32;
const ROOT_TTL_MS = 30 * 60 * 1000;
const DEFAULT_READY_TIMEOUT_MS = 5_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 600_000;
const DEFAULT_KEEPALIVE_MS = 15_000;
const ROUTE_PATTERN = /^\/mcp\/([A-Za-z0-9][A-Za-z0-9_-]{0,47})\/?$/;
const SESSION_REGISTRATION_ID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const SESSION_ROUTE_PATTERN = /^\/mcp\/session\/([^/]+)\/([A-Za-z0-9][A-Za-z0-9_-]{0,47})\/?$/;
const UPSTREAM_UNAVAILABLE = 'MCP upstream unavailable';

const singletons = new Map();

function configSignature(server) {
  return JSON.stringify({
    type: server.type,
    command: server.command,
    args: server.args,
    env: server.env,
    cwd: server.cwd,
    url: server.url,
    headers: server.headers,
  });
}

function decodeRootHeader(raw) {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 4096) return undefined;
  let decoded;
  try {
    decoded = Buffer.from(trimmed, 'base64url').toString('utf8').trim();
  } catch {
    return undefined;
  }
  if (!decoded || /[\0\r\n]/.test(decoded)) return undefined;
  const looksAbsolute =
    isAbsolute(decoded) || /^[A-Za-z]:[\\/]/.test(decoded) || decoded.startsWith('/');
  if (!looksAbsolute) return undefined;
  try {
    const uri = pathToFileURL(decoded).href;
    const name = basename(decoded.replace(/[\\/]+$/, '')) || decoded;
    return { uri, name };
  } catch {
    return undefined;
  }
}

// Strips 2026-07-28 per-request envelope keys and downstream `progressToken` before forwarding
// params to an upstream; custom `_meta` keys pass through untouched.
function sanitizeForwardedParams(params) {
  if (!params || typeof params !== 'object') return params;
  const copy = { ...params };
  if (copy._meta && typeof copy._meta === 'object') {
    const nextMeta = {};
    for (const [key, value] of Object.entries(copy._meta)) {
      if (key.startsWith('io.modelcontextprotocol/') || key === 'progressToken') continue;
      nextMeta[key] = value;
    }
    if (Object.keys(nextMeta).length > 0) copy._meta = nextMeta;
    else delete copy._meta;
  }
  return copy;
}

function buildDownstreamCapabilities(upstreamCaps) {
  const caps = {};
  if (upstreamCaps && typeof upstreamCaps === 'object') {
    for (const [key, value] of Object.entries(upstreamCaps)) {
      if (value && typeof value === 'object' && !Array.isArray(value)) {
        caps[key] = { ...value };
      } else if (value !== undefined) {
        caps[key] = value;
      }
    }
  }
  // Advertise listChanged on tools whenever tools exist so 2026-07-28 clients can subscribe to
  // change notifications pushed across upstream config restarts as well as upstream notifications.
  if (caps.tools) caps.tools = { ...caps.tools, listChanged: true };
  return caps;
}

function jsonRpcError(res, status, code, message) {
  if (res.destroyed || res.writableEnded) return;
  const body = JSON.stringify({
    jsonrpc: '2.0',
    id: null,
    error: { code, message },
  });
  res.writeHead(status, {
    'content-type': 'application/json',
    'content-length': String(Buffer.byteLength(body)),
  });
  res.end(body);
}

async function readNodeBody(req, maxBytes) {
  if (req.method === 'GET' || req.method === 'HEAD') return { body: undefined };
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) return { tooLarge: true };
    chunks.push(chunk);
  }
  return { body: chunks.length > 0 ? Buffer.concat(chunks) : undefined };
}

// Bridges Node `IncomingMessage`/`ServerResponse` to a Web-standard `fetch(Request) => Response`
// handler without pulling `@modelcontextprotocol/node` or `hono`. Supports JSON responses, SSE
// streaming with immediate header flush, backpressure, and client disconnect cancellation.
export async function serveWithFetch(req, res, fetchFn) {
  const controller = new AbortController();
  const abort = () => {
    if (!controller.signal.aborted) controller.abort();
  };
  req.once('aborted', abort);
  res.once('close', () => {
    if (!res.writableEnded) abort();
  });

  let body;
  try {
    const read = await readNodeBody(req, MAX_BODY_BYTES);
    if (read.tooLarge) {
      jsonRpcError(res, 413, -32000, 'Request body too large');
      return;
    }
    body = read.body;
  } catch {
    if (!res.destroyed && !res.writableEnded) {
      jsonRpcError(res, 400, -32700, 'Failed to read request body');
    }
    return;
  }

  if (res.destroyed || res.writableEnded || controller.signal.aborted) return;

  const headers = new Headers();
  for (const [key, value] of Object.entries(req.headers)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      for (const item of value) headers.append(key, item);
    } else {
      headers.set(key, value);
    }
  }

  const host = req.headers.host || 'mcp.local';
  const webReq = new Request(`http://${host}${req.url || '/'}`, {
    method: req.method,
    headers,
    body,
    signal: controller.signal,
  });

  let webRes;
  try {
    webRes = await fetchFn(webReq);
  } catch (error) {
    if (res.destroyed || res.writableEnded) return;
    jsonRpcError(res, 500, -32603, sanitizeMcpError(error));
    return;
  }

  if (res.destroyed || res.writableEnded) {
    webRes.body?.cancel().catch(() => {});
    return;
  }

  res.statusCode = webRes.status;
  for (const [key, value] of webRes.headers.entries()) {
    if (key.toLowerCase() === 'transfer-encoding') continue;
    res.setHeader(key, value);
  }
  const contentType = webRes.headers.get('content-type') || '';
  if (contentType.includes('text/event-stream')) {
    res.flushHeaders();
  }

  if (!webRes.body) {
    res.end();
    return;
  }

  const reader = webRes.body.getReader();
  const cancelReader = () => reader.cancel().catch(() => {});
  res.once('close', cancelReader);
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done || res.destroyed || res.writableEnded) break;
      if (!res.write(value)) {
        await Promise.race([once(res, 'drain'), once(res, 'close')]);
      }
    }
  } catch {
    /* Client disconnected or stream reset mid-response. */
  } finally {
    res.off('close', cancelReader);
    if (!res.destroyed && !res.writableEnded) res.end();
  }
}

// Wraps an incoming Http2Stream in a plain JS Duplex that writes single Buffers (never calling
// `Http2Stream._writev`). In Node 24, feeding a raw ServerHttp2Stream straight to
// `http.Server.emit('connection', stream)` triggers a C++ buffer corruption bug when
// `http.ServerResponse` flushes mixed-encoding `utf8` + empty `latin1` string chunks via
// `cork()`/`uncork()`. This adapter avoids `_writev` completely while remaining purely in-process
// with zero listening ports or sockets.
export function bridgeStream(stream) {
  let drainCleanup;
  const proxy = new Duplex({
    read() {
      stream.resume();
    },
    write(chunk, encoding, callback) {
      if (stream.destroyed || stream.closed) {
        callback(new Error('Stream closed'));
        return;
      }
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, encoding);
      if (buf.length === 0) {
        callback();
        return;
      }
      if (stream.write(buf)) {
        callback();
        return;
      }
      const onDrain = () => {
        cleanup();
        callback();
      };
      const onClose = () => {
        cleanup();
        callback(new Error('Stream closed'));
      };
      const cleanup = () => {
        drainCleanup = undefined;
        stream.off('drain', onDrain);
        stream.off('close', onClose);
      };
      drainCleanup = cleanup;
      stream.once('drain', onDrain);
      stream.once('close', onClose);
    },
    final(callback) {
      if (!stream.destroyed && !stream.closed) stream.end(callback);
      else callback();
    },
    destroy(error, callback) {
      drainCleanup?.();
      if (!stream.destroyed) stream.destroy(error ?? undefined);
      callback(error);
    },
  });
  stream.on('data', (chunk) => {
    if (!proxy.push(chunk)) stream.pause();
  });
  stream.on('end', () => {
    if (!proxy.destroyed) proxy.push(null);
  });
  stream.on('error', (error) => {
    if (!proxy.destroyed) proxy.destroy(error);
  });
  stream.on('close', () => {
    drainCleanup?.();
    if (!proxy.destroyed) proxy.destroy();
  });
  return proxy;
}

// Local device MCP hub: keeps configured upstream MCP servers resident, hot-reloads `<base>/mcp.json`
// with incremental diffing, and exposes `/mcp/<name>` over an unlistening `http.Server` fed directly
// by HTTP/2 CONNECT streams via `accept(stream)` — never binding any TCP or loopback port.
export class McpHub {
  #base;
  #env;
  #eager;
  #readyTimeoutMs;
  #requestTimeoutMs;
  #keepAliveMs;
  #upstreamOptions;
  #watchDebounceMs;

  #allConfigs = {};
  #entries = new Map();
  #sessionRegistrations = new Map();
  #listeners = new Set();
  #streams = new Set();
  #closing = new Set();
  #httpServer;
  #stopWatch;
  #closed = false;

  constructor(
    base,
    {
      env = process.env,
      eager = true,
      watch = true,
      watchDebounceMs = 150,
      readyTimeoutMs = DEFAULT_READY_TIMEOUT_MS,
      requestTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
      keepAliveMs = DEFAULT_KEEPALIVE_MS,
      upstreamOptions = {},
    } = {},
  ) {
    this.#base = base;
    this.#env = env;
    this.#eager = !!eager;
    this.#readyTimeoutMs = readyTimeoutMs;
    this.#requestTimeoutMs = requestTimeoutMs;
    this.#keepAliveMs = keepAliveMs;
    this.#upstreamOptions = upstreamOptions;
    this.#watchDebounceMs = watchDebounceMs;

    // Never call `.listen()`: streams arrive in-process via `accept(stream)` from tunnel-carrier.
    this.#httpServer = http.createServer((req, res) => {
      void this.handleHttp(req, res);
    });
    this.#httpServer.on('clientError', (_error, socket) => {
      if (socket.writable && !socket.destroyed) {
        socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
      }
    });

    this.reload();
    if (watch) {
      this.#stopWatch = watchMcpConfig(this.#base, () => this.reload(), {
        debounceMs: this.#watchDebounceMs,
      });
    }
  }

  get base() {
    return this.#base;
  }

  get eager() {
    return this.#eager;
  }

  get listening() {
    return this.#httpServer.listening;
  }

  // Whether a server is there for the service at `service`, or for any service without one.
  hasEnabled(service) {
    if (this.#closed) return false;
    for (const entry of this.#entries.values())
      if (isMcpOpenTo(entry.rawConfig, service)) return true;
    return false;
  }

  // Feeds an execution-channel CONNECT stream (or test Duplex) into the unlistening HTTP server
  // through `bridgeStream()` without opening any listening port or socket. A stream of the service at
  // `service` reaches only the servers open to it.
  accept(stream, { service } = {}) {
    if (this.#closed || stream.closed || stream.destroyed) {
      stream.destroy();
      return;
    }
    const proxy = bridgeStream(stream);
    if (service) proxy[MCP_SERVICE] = service;
    this.#streams.add(proxy);
    proxy.once('close', () => this.#streams.delete(proxy));
    this.#httpServer.emit('connection', proxy);
  }

  // Wire-safe summary list for `mcp.offer`: the servers open to the service at `service`, or to any without one.
  getOffer(service) {
    return [...this.#entries.values()]
      .filter((entry) => isMcpOpenTo(entry.rawConfig, service))
      .map((entry) => entry.upstream.summary);
  }

  // Local diagnostic list for desktop Settings IPC and ccdt (includes disabled servers).
  getStatuses() {
    return Object.entries(this.#allConfigs).map(([name, config]) => {
      const entry = this.#entries.get(name);
      if (!entry) {
        return {
          name,
          transport: config.type,
          enabled: false,
          state: 'disabled',
          config,
        };
      }
      return {
        ...entry.upstream.status,
        enabled: true,
        config,
      };
    });
  }

  openSessionMcp(registrationId, servers, { service, cwd, signal } = {}) {
    signal?.throwIfAborted();
    if (
      this.#closed ||
      typeof registrationId !== 'string' ||
      !SESSION_REGISTRATION_ID.test(registrationId) ||
      this.#sessionRegistrations.has(registrationId) ||
      typeof service !== 'string' ||
      !service.trim() ||
      !Array.isArray(servers) ||
      servers.length === 0 ||
      servers.length > MAX_MCP_SERVERS
    ) {
      throw new Error('Invalid session MCP registration');
    }
    const configs = new Map();
    for (const raw of servers) {
      if (!isValidMcpName(raw?.name) || configs.has(raw.name))
        throw new Error('Invalid session MCP registration');
      const { name, type, command, args, env, url, headers } = raw;
      if (!['stdio', 'http', 'sse'].includes(type))
        throw new Error('Invalid session MCP registration');
      try {
        const config =
          type === 'stdio' ? { type, command, args, env, cwd } : { type, url, headers };
        configs.set(name, resolveMcpServer(config, this.#env, { expand: false }));
      } catch {
        throw new Error('Invalid session MCP registration');
      }
    }
    const entries = new Map();
    for (const [name, config] of configs) {
      entries.set(name, this.#createEntry(name, config, true));
    }
    const { promise: closed, resolve } = Promise.withResolvers();
    const close = () => {
      if (this.#sessionRegistrations.get(registrationId) !== registration) return;
      this.#sessionRegistrations.delete(registrationId);
      signal?.removeEventListener('abort', close);
      for (const entry of entries.values()) this.#closeEntry(entry);
      resolve();
    };
    const registration = { service: mcpServiceKey(service), entries, close, closed };
    this.#sessionRegistrations.set(registrationId, registration);
    signal?.addEventListener('abort', close, { once: true });
    return { close, closed };
  }

  subscribe(listener) {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  setEager(eager) {
    const next = !!eager;
    if (this.#eager === next) return;
    this.#eager = next;
    for (const entry of this.#entries.values()) {
      entry.upstream.setAutoReconnect(next);
    }
  }

  reload() {
    if (this.#closed) return;
    const { mcpServers } = readMcpConfig(this.#base);
    const prevAll = JSON.stringify(this.#allConfigs);
    this.#allConfigs = mcpServers;

    const activeNames = new Set();
    let changed = JSON.stringify(mcpServers) !== prevAll;

    for (const [name, config] of Object.entries(mcpServers)) {
      if (!isMcpOpenTo(config)) continue;
      activeNames.add(name);
      const signature = configSignature(config);
      const existing = this.#entries.get(name);

      if (existing && existing.signature === signature) {
        existing.rawConfig = config;
        continue;
      }

      changed = true;
      if (existing) {
        // Config changed: keep `existing.handler` alive so open `subscriptions/listen` streams
        // receive `toolsChanged()` once the restarted upstream comes up.
        const oldUpstream = existing.upstream;
        existing.signature = signature;
        existing.rawConfig = config;
        existing.notifyOnReady = true;
        existing.upstream = this.#createUpstream(name, config, existing);
        this.#trackClose(oldUpstream.close());
        if (this.#eager) void existing.upstream.start().catch(() => {});
      } else {
        const entry = this.#createEntry(name, config);
        this.#entries.set(name, entry);
        if (this.#eager) void entry.upstream.start().catch(() => {});
      }
    }

    for (const [name, entry] of [...this.#entries.entries()]) {
      if (activeNames.has(name)) continue;
      changed = true;
      this.#entries.delete(name);
      this.#closeEntry(entry);
    }

    if (changed) this.#emitChange();
  }

  async close() {
    if (this.#closed) return;
    this.#closed = true;
    this.#stopWatch?.();
    this.#stopWatch = undefined;

    for (const stream of this.#streams) {
      try {
        stream.destroy();
      } catch {
        /* Ignore already-destroyed streams. */
      }
    }
    this.#streams.clear();
    this.#httpServer.close();

    for (const registration of this.#sessionRegistrations.values()) registration.close();
    const entries = [...this.#entries.values()];
    this.#entries.clear();
    for (const entry of entries) this.#closeEntry(entry);
    await Promise.allSettled([...this.#closing]);
    this.#listeners.clear();
  }

  #trackClose(promise) {
    const tracked = Promise.resolve(promise).catch(() => {});
    this.#closing.add(tracked);
    tracked.finally(() => this.#closing.delete(tracked));
  }

  #closeEntry(entry) {
    this.#trackClose(entry.handler.close());
    this.#trackClose(entry.upstream.close());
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

  #pruneRoots(entry) {
    const cutoff = Date.now() - ROOT_TTL_MS;
    let removed = false;
    for (const [uri, info] of entry.roots.entries()) {
      if (info.seenAt < cutoff) {
        entry.roots.delete(uri);
        removed = true;
      }
    }
    while (entry.roots.size > MAX_ROOTS_PER_UPSTREAM) {
      let oldestUri;
      let oldestTime = Infinity;
      for (const [uri, info] of entry.roots.entries()) {
        if (info.seenAt < oldestTime) {
          oldestTime = info.seenAt;
          oldestUri = uri;
        }
      }
      if (!oldestUri) break;
      entry.roots.delete(oldestUri);
      removed = true;
    }
    return removed;
  }

  #recordRoot(entry, headerValue) {
    const parsed = decodeRootHeader(headerValue);
    const pruned = this.#pruneRoots(entry);
    let added = false;
    if (parsed) {
      added = !entry.roots.has(parsed.uri);
      entry.roots.set(parsed.uri, { ...parsed, seenAt: Date.now() });
      this.#pruneRoots(entry);
    }
    if (added || pruned) {
      entry.upstream?.notifyRootsChanged();
    }
  }

  #getRoots(entry) {
    this.#pruneRoots(entry);
    return [...entry.roots.values()].map(({ uri, name }) => ({ uri, name }));
  }

  #createEntry(name, config, session = false) {
    const entry = {
      name,
      signature: session ? undefined : configSignature(config),
      rawConfig: config,
      session,
      roots: new Map(),
      notifyOnReady: false,
      upstream: undefined,
      handler: undefined,
    };
    entry.handler = this.#createHandler(entry);
    entry.upstream = this.#createUpstream(name, config, entry);
    return entry;
  }

  #createUpstream(name, config, entry) {
    const upstream = new McpUpstream(name, config, {
      ...this.#upstreamOptions,
      env: this.#env,
      expandTemplates: !entry.session,
      autoReconnect: entry.session || this.#eager,
      getRoots: () => this.#getRoots(entry),
      onStateChange: (summary) => {
        if (entry.upstream !== upstream) return;
        if (summary.state === 'ready' && entry.notifyOnReady) {
          entry.notifyOnReady = false;
          const caps = upstream.serverCapabilities;
          if (caps.tools) entry.handler.notify.toolsChanged();
          if (caps.resources) entry.handler.notify.resourcesChanged();
          if (caps.prompts) entry.handler.notify.promptsChanged();
        }
        if (!entry.session) this.#emitChange();
      },
      onNotification: (notification) => {
        if (entry.upstream !== upstream) return;
        switch (notification.method) {
          case 'notifications/tools/list_changed':
            entry.handler.notify.toolsChanged();
            break;
          case 'notifications/prompts/list_changed':
            entry.handler.notify.promptsChanged();
            break;
          case 'notifications/resources/list_changed':
            entry.handler.notify.resourcesChanged();
            break;
          case 'notifications/resources/updated':
            if (typeof notification.params?.uri === 'string') {
              entry.handler.notify.resourceUpdated(notification.params.uri);
            }
            break;
        }
      },
    });
    return upstream;
  }

  #createHandler(entry) {
    return createMcpHandler(
      () => {
        const upstream = entry.upstream;
        const server = new Server(upstream.serverInfo, {
          capabilities: buildDownstreamCapabilities(upstream.serverCapabilities),
          instructions: upstream.instructions,
        });
        server.fallbackRequestHandler = async (request, ctx) => {
          const current = entry.upstream;
          if (!current) throw new Error(`MCP server ${entry.name} is unavailable`);
          const progressToken = ctx.mcpReq._meta?.progressToken;
          const params = sanitizeForwardedParams(request.params);
          const options = {
            signal: ctx.mcpReq.signal,
            timeout: this.#requestTimeoutMs,
            resetTimeoutOnProgress: true,
          };
          let notifyChain = Promise.resolve();
          if (progressToken !== undefined) {
            options.onprogress = (progress) => {
              // Serialize progress emissions and flush them before returning the terminal result so
              // the final SSE frame cannot close the response ahead of the last progress event.
              notifyChain = notifyChain.then(() =>
                ctx.mcpReq
                  .notify({
                    method: 'notifications/progress',
                    params: { ...progress, progressToken },
                  })
                  .catch(() => {}),
              );
            };
          }
          try {
            await current.ensureReady({
              timeoutMs: this.#readyTimeoutMs,
              signal: ctx.mcpReq.signal,
            });
            const result = await current.request(request.method, params, options);
            await notifyChain;
            return result;
          } catch (error) {
            if (entry.session) throw new Error(UPSTREAM_UNAVAILABLE);
            throw error;
          }
        };
        return server;
      },
      {
        legacy: 'stateless',
        responseMode: 'auto',
        keepAliveMs: this.#keepAliveMs,
      },
    );
  }

  async handleHttp(req, res) {
    if (this.#closed) {
      jsonRpcError(res, 503, -32000, 'MCP hub is closed');
      return;
    }

    let pathname;
    try {
      pathname = new URL(req.url || '/', 'http://mcp.local').pathname;
    } catch {
      jsonRpcError(res, 400, -32600, 'Invalid request URL');
      return;
    }

    const sessionRoute = SESSION_ROUTE_PATTERN.exec(pathname);
    const name = sessionRoute?.[2] ?? ROUTE_PATTERN.exec(pathname)?.[1];
    if (!name || !isValidMcpName(name)) {
      jsonRpcError(res, 404, -32000, 'MCP server not found');
      return;
    }
    const service = req.socket?.[MCP_SERVICE];
    const lookup = () => {
      if (sessionRoute) {
        const registration = this.#sessionRegistrations.get(sessionRoute[1]);
        return registration?.service === mcpServiceKey(service)
          ? registration.entries.get(name)
          : undefined;
      }
      const entry = this.#entries.get(name);
      return isMcpOpenTo(entry?.rawConfig, service) ? entry : undefined;
    };
    const entry = lookup();
    if (!entry) {
      jsonRpcError(res, 404, -32000, `MCP server not found: ${name}`);
      return;
    }

    const rootHeader = req.headers['x-ccdt-root'];
    this.#recordRoot(entry, Array.isArray(rootHeader) ? rootHeader[0] : rootHeader);

    await serveWithFetch(req, res, async (webReq) => {
      try {
        await entry.upstream.ensureReady({
          timeoutMs: this.#readyTimeoutMs,
          signal: webReq.signal,
        });
      } catch (error) {
        const message = entry.session ? undefined : sanitizeMcpError(error, entry.rawConfig);
        return new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            id: null,
            error: { code: -32000, message: message || UPSTREAM_UNAVAILABLE },
          }),
          {
            status: 503,
            headers: { 'content-type': 'application/json' },
          },
        );
      }
      if (this.#closed || lookup() !== entry) {
        return new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            id: null,
            error: { code: -32000, message: `MCP server not found: ${name}` },
          }),
          {
            status: 404,
            headers: { 'content-type': 'application/json' },
          },
        );
      }
      return entry.handler.fetch(webReq);
    });
  }
}

export function createMcpHub(base, options = {}) {
  return new McpHub(base, options);
}

// Process-wide refcounted singleton keyed by canonical config directory `<base>`, backed by
// `SharedMcpHub` so all processes sharing `<base>` on the same computer run only one set of MCP
// upstreams (one holder listening on a local pipe/UDS, all other processes borrowing from it).
// Multiple connections in the same process share one lease; closing the last holder tears down
// the listener (or borrower connection) and upstreams cleanly.
export function acquireMcpHub(base, options = {}) {
  const key = canonicalBase(base);
  const { eager = true, shared = true, ...hubOptions } = options;
  let slot = singletons.get(key);
  if (!slot) {
    const hub = shared
      ? createSharedMcpHub(base, {
          ...hubOptions,
          eager,
          createHub: createMcpHub,
          wrapStream: bridgeStream,
        })
      : new McpHub(base, { ...hubOptions, eager });
    slot = {
      hub,
      holders: new Set(),
    };
    singletons.set(key, slot);
  }
  const holder = { eager: !!eager };
  slot.holders.add(holder);
  slot.hub.setEager([...slot.holders].some((item) => item.eager));

  let released = false;
  return {
    hub: slot.hub,
    async release() {
      if (released) return;
      released = true;
      slot.holders.delete(holder);
      if (slot.holders.size === 0) {
        if (singletons.get(key) === slot) singletons.delete(key);
        await slot.hub.close();
      } else {
        slot.hub.setEager([...slot.holders].some((item) => item.eager));
      }
    },
  };
}
