import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createWriteStream } from 'node:fs';
import { rm } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import { isIP } from 'node:net';
import { connect } from 'node:tls';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { WebSocket, WebSocketServer, createWebSocketStream } from 'ws';
import {
  serverMessageSchema,
  MAX_FRAME_BYTES,
  TUNNEL_TARGETS,
  forwardTarget,
} from '@cc-desk-tunnel/protocol';
import { parseTarget } from './forward-rules.mjs';
import { saveMcpClaudeNames } from './mcp-config.mjs';
import { acquireMcpHub } from './mcp-hub.mjs';
import { remoteFrames, remotesToReport } from './project-remotes.mjs';

// The user's forwards and local MCP configuration/hub as this computer keeps them, for the main process:
// in a package the ESM modules are this bundle, so it reaches them through here (see stageDesktop in
// scripts/package-desktop.mjs).
export * as forwardRules from './forward-rules.mjs';
export * as mcpConfig from './mcp-config.mjs';
export * as mcpHub from './mcp-hub.mjs';
export { createMcpIpc } from './mcp-ipc.mjs';
export { BgServiceManager, sanitizeServiceEnvironment, sweepPosixOrphans } from './bg-manager.mjs';
import { startWindowsSsh } from './windows-ssh.mjs';
import { startPosixSsh } from './posix-ssh.mjs';
import { openCarrier } from './tunnel-carrier.mjs';
import { httpProxy, openSocket } from './system-proxy.mjs';
import { channelFailure, controlFailure, passing } from './connect-errors.mjs';
import { cancelled } from './release-download.mjs';
import { failure, phrase } from './failure.cjs';
import { say } from './words.mjs';
// Loaded by the main process from here, so that the package's bundle of this module holds it.
export { probeService, upgradeService } from './service-upgrade.mjs';
export { createFiles, gitChanges, gitCommitted } from './files.mjs';
export { createBrowser } from './browser.mjs';
export { failureText, followLanguage, say, t } from './words.mjs';

// The SSH service of a connection. The two are started and closed alike and give the same credentials; what
// is behind them differs with the system: see each module.
export const startLocalSsh = process.platform === 'win32' ? startWindowsSsh : startPosixSsh;
// The SSH service's keys for each service, by its address, kept while the program runs. A connection that breaks is
// followed by a new one, with an SSH service of its own; new keys there would turn away the commands Claude began
// in between, which the service held for the computer's return, as ssh read the key it signs in with and the host
// key it expects when it started. They stay in memory, as they stayed in each connection's folder until it ended.
const keptKeys = new Map();

export function certificateMatches(observed, trusted) {
  if (typeof trusted !== 'string' || typeof observed !== 'string') return false;
  const pin = trusted.replaceAll(':', '').toLowerCase();
  return /^[a-f0-9]{64}$/.test(pin) && observed.replaceAll(':', '').toLowerCase() === pin;
}
export function controlTlsOptions(config) {
  if (!config.fingerprint) return { rejectUnauthorized: true };
  if (!certificateMatches(config.fingerprint, config.fingerprint))
    throw failure('desktop:bridge.badPin');
  return { rejectUnauthorized: false };
}
// The waits of connecting, in milliseconds. Whatever is not a sensible number of seconds takes the default, and
// the whole is never shorter than the local SSH service is given plus the rest of the way.
export function connectionWaits(values) {
  const wait = (seconds, fallback) =>
    (Number.isInteger(seconds) && seconds >= 5 && seconds <= 600 ? seconds : fallback) * 1000;
  const ssh = wait(values?.ssh, 10);
  return {
    connect: wait(values?.connect, 15),
    ssh,
    ready: Math.max(wait(values?.ready, 45), ssh + 35000),
  };
}
// Opens a TLS connection to the service, through the system's HTTP proxy when configured. The proxy
// only relays bytes: the certificate is still the service's own and is judged as on a direct connection.
// `route`, when given, is told the proxy that was used, for the words of a failure.
export async function connectService(address, config, resolveProxy, route) {
  const port = Number(address.port || 443);
  const proxy = httpProxy(await resolveProxy?.(`https://${address.hostname}:${port}`));
  if (route) route.proxy = proxy;
  const connectMs = connectionWaits(config.waits).connect;
  const socket = await openSocket(proxy, address.hostname, port, connectMs);
  // Lets the system notice a path that has gone, where something on the way would otherwise drop a quiet
  // connection without a word.
  socket.setKeepAlive(true, 30000);
  const secure = connect({
    socket,
    servername: isIP(address.hostname) ? undefined : address.hostname,
    // The name the certificate is checked against, an address too. Without it Node takes the host the socket was
    // opened to: "localhost" for an address, the proxy's name through a proxy.
    host: address.hostname,
    ...controlTlsOptions(config),
  });
  // A TLS socket wrapping an already connected TCP socket is not marked as connecting.
  // Node can mistake an early TLS handshake record for unsolicited HTTP data if we hand
  // it to the HTTP client before the handshake has finished.
  const timeout = setTimeout(() => secure.destroy(new Error('TLS handshake timed out')), connectMs);
  try {
    await once(secure, 'secureConnect');
    return secure;
  } finally {
    clearTimeout(timeout);
  }
}
// An HTTPS GET carrying the service token. A pinned certificate is checked once the connection stands and before
// the request, and with it the token, is written to it.
export async function authorizedGet(address, config, path, token, resolveProxy) {
  const socket = await connectService(address, config, resolveProxy);
  if (
    config.fingerprint &&
    !certificateMatches(socket.getPeerCertificate().fingerprint256, config.fingerprint)
  ) {
    socket.destroy();
    throw failure('desktop:bridge.pinMismatch');
  }
  return new Promise((resolve, reject) => {
    const download = request(
      {
        host: address.hostname,
        path,
        createConnection: () => socket,
        headers: { Host: address.host, Authorization: `Bearer ${token}` },
      },
      resolve,
    );
    download.on('error', reject);
    download.end();
  });
}
export async function openProxyBridge(
  config,
  binaries,
  onClosed = () => {},
  allowedOrigins = ['null', 'file://', undefined],
) {
  const address = new URL(config.url);
  if (
    address.protocol !== 'wss:' ||
    address.username ||
    address.password ||
    address.search ||
    address.hash
  )
    throw failure('desktop:bridge.wssOnly');
  // A malformed pin is refused here, before anything listens or connects.
  controlTlsOptions(config);
  const waits = connectionWaits(config.waits);
  const log = binaries.log ?? (() => {});
  // Told `true` once the execution channel is ready, and `false` when the connection ends after that.
  const carrying = binaries.carrying ?? (() => {});
  let carried = false;
  // The forwards this connection offers, by the target a stream names: `binaries.forwards()` gives them, each an
  // ID, a port on the service's loopback and the address here it reaches, while forwarding is on. A program that
  // gives none (a command of ccdt) offers nothing. Offered once the channel is ready, and again by `offerForwards`.
  let reachable = new Map();
  function offerForwards() {
    if (!binaries.forwards || !carried || pair?.remote.readyState !== WebSocket.OPEN) return;
    const forwards = binaries.forwards();
    reachable = new Map(
      forwards.flatMap((forward) => {
        const target = parseTarget(forward.target);
        return target ? [[forwardTarget(forward.id), target]] : [];
      }),
    );
    pair.remote.send(
      JSON.stringify({
        type: 'forward.offer',
        forwards: forwards
          .filter((forward) => reachable.has(forwardTarget(forward.id)))
          .map(({ id, port }) => ({ id, port })),
      }),
    );
  }
  // Local MCP hub used while this connection carries the execution channel. Resident programs (the desktop
  // main process and `ccdt online`) own the hub lifecycle and pass `{ hub }` or `{ getHub }` so bridge
  // reconnects borrow the same hub without restarting stateful upstreams; short-lived `ccdt` commands pass
  // `{ base, eager: false }` so this bridge leases and releases it on its own. Only wire-safe summaries from
  // `getOffer()` leave the device — never `getStatuses()`.
  let mcpLease;
  let mcpHub;
  let unsubMcp;
  let mcpOfferTimer;
  let lastMcpOffer;
  let ownDeviceId = null;
  function offerMcps() {
    if (!mcpHub || !carried || pair?.remote.readyState !== WebSocket.OPEN) return;
    const payload = JSON.stringify({
      type: 'mcp.offer',
      servers: mcpHub.getOffer(address.href),
    });
    if (payload === lastMcpOffer) return;
    lastMcpOffer = payload;
    pair.remote.send(payload);
  }
  function scheduleMcpOffer() {
    if (!carried || closed) return;
    clearTimeout(mcpOfferTimer);
    mcpOfferTimer = setTimeout(offerMcps, binaries.mcpOfferDebounceMs ?? 200);
    mcpOfferTimer.unref?.();
  }
  // Client-held background services owned by the resident desktop process or `ccdt online` across reconnects.
  let bgManager;
  let unsubBg;
  let lastBgOffer;
  function resolveBgManager() {
    if (!bgManager && binaries.bg) {
      bgManager =
        binaries.bg.manager ??
        (typeof binaries.bg.getManager === 'function'
          ? binaries.bg.getManager(address.href)
          : undefined);
      if (bgManager) unsubBg = bgManager.subscribe(() => offerBg());
    }
    return bgManager;
  }
  function offerBg(force = false) {
    if (!bgManager || !carried || pair?.remote.readyState !== WebSocket.OPEN) return;
    const payload = JSON.stringify({
      type: 'bg.offer',
      services: bgManager.getOffer(),
    });
    if (!force && payload === lastBgOffer) return;
    lastBgOffer = payload;
    pair.remote.send(payload);
  }
  const heartbeatMs = binaries.heartbeatMs ?? 15000;
  const nonce = randomBytes(32).toString('hex');
  const server = createServer();
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_FRAME_BYTES });
  let pair;
  // Kept for the installer download, which uses the same secret and certificate check as the connection.
  let token = '';
  let release;
  let webUrl = null;
  let closed = false;
  let closing;
  // The window said it is ending the connection on purpose; the service is told, so that it keeps nothing.
  let leaving = false;
  server.on('upgrade', (request, socket, head) => {
    if (
      closed ||
      pair ||
      request.url !== `/bridge/${nonce}` ||
      !allowedOrigins.includes(request.headers.origin)
    ) {
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      return;
    }
    wss.handleUpgrade(request, socket, head, (ws) => wss.emit('connection', ws));
  });
  wss.on('connection', (local) => {
    // CA verification completes at TLS handshake; explicit pins are checked before sending credentials.
    const route = { proxy: null };
    const remote = new WebSocket(address, {
      // Node's HTTP client also takes the connection through this callback once it is ready.
      createConnection: (_options, created) => {
        connectService(address, config, binaries.resolveProxy, route).then(
          (socket) => created(null, socket),
          created,
        );
      },
    });
    pair = {
      local,
      remote,
      controller: new AbortController(),
      ssh: null,
      channels: null,
      preparing: null,
      // The execution channel's name and secret, which the file panel's connections sign in with.
      offer: null,
      dial: null,
      files: new Set(),
    };
    const current = pair;
    const queue = [];
    let verified = false;
    let nativeReady;
    let offerReceived = false;
    const target = `${address.hostname}:${address.port || 443}`;
    const began = Date.now();
    // This computer's projects whose Git remote this connection looked at (see project-remotes.mjs).
    const remotesChecked = new Set();
    function reportRemotes(projects) {
      if (!ownDeviceId) return;
      void remotesToReport(projects, ownDeviceId, remotesChecked).then((remotes) => {
        if (closed || remote.readyState !== WebSocket.OPEN) return;
        for (const frame of remoteFrames(remotes)) remote.send(JSON.stringify(frame));
      });
    }
    log(`Connecting to ${target}.`);
    // The service asks for a sign of life every 15 seconds and gives up after two without an answer. A path
    // that stops delivering without closing would leave this side waiting for good: the page shows a run that
    // the service has long ended. So this side asks as well, and counts whatever arrives from the service.
    let heard = Date.now();
    let heartbeat;
    const alive = () => (heard = Date.now());
    remote.on('ping', alive);
    remote.on('pong', alive);
    const timer = setTimeout(
      () =>
        fail(
          offerReceived
            ? channelFailure(waits.ready / 1000, current.channels?.lastError, target, route.proxy)
            : phrase('desktop:bridge.noAnswer', { seconds: waits.ready / 1000 }),
          'connection_lost',
        ),
      waits.ready,
    );
    // One more connection to the service, for the carrier of the execution channel or for the file panel. It is
    // checked like the control connection before anything is sent on it.
    function dialChannel() {
      return new Promise((resolve, reject) => {
        const channel = new WebSocket(address, {
          handshakeTimeout: waits.connect,
          // SSH traffic is already encrypted and does not compress.
          perMessageDeflate: false,
          createConnection: (_options, created) => {
            connectService(address, config, binaries.resolveProxy).then(
              (socket) => created(null, socket),
              created,
            );
          },
        });
        channel.once('error', (error) => {
          channel.terminate();
          reject(error);
        });
        channel.once('open', () => {
          if (
            config.fingerprint &&
            !certificateMatches(
              channel._socket.getPeerCertificate().fingerprint256,
              config.fingerprint,
            )
          ) {
            channel.terminate();
            reject(failure('desktop:bridge.channelPinMismatch', undefined, { fatal: true }));
          } else resolve(channel);
        });
      });
    }
    // `connection_lost` is a fault on the way, which the window may try again; `client_failed` is something
    // that trying again does not change. `words` are a phrase (failure.cjs), or text from elsewhere.
    function fail(words, code = 'client_failed') {
      const message = say(words);
      if (!closed) log(`Connection given up: ${message}`);
      if (local.readyState === WebSocket.OPEN)
        local.send(
          JSON.stringify({
            type: 'connection.error',
            code,
            message,
            ...(typeof words === 'object' && { phrase: words }),
          }),
        );
      clearTimeout(timer);
      void close(true);
    }
    remote.on('open', () => {
      if (
        config.fingerprint &&
        !certificateMatches(remote._socket.getPeerCertificate().fingerprint256, config.fingerprint)
      ) {
        fail(phrase('desktop:bridge.pinMismatchCheck'));
        return;
      }
      verified = true;
      log(`Reached ${target}${route.proxy ? ' through the system proxy' : ''}.`);
      for (const message of queue) remote.send(message);
      queue.length = 0;
      alive();
      heartbeat = setInterval(() => {
        const silent = Date.now() - heard;
        // Its own question is answered within moments, so the third one unanswered falls just short of three
        // periods of silence.
        if (silent > heartbeatMs * 2.5)
          fail(
            phrase('desktop:bridge.silent', { seconds: Math.round(silent / 1000) }),
            'connection_lost',
          );
        else if (remote.readyState === WebSocket.OPEN) remote.ping();
      }, heartbeatMs);
      current.controller.signal.addEventListener('abort', () => clearInterval(heartbeat));
    });
    local.on('message', (raw) => {
      try {
        const message = JSON.parse(raw.toString('utf8'));
        if (
          message.type?.startsWith('tunnel.') ||
          message.type?.startsWith('mcp.') ||
          message.type === 'bg.offer' ||
          message.type === 'bg.answer' ||
          message.type === 'project.remotes'
        )
          throw new Error('Renderer tunnel message');
        if (message.type === 'leave') {
          leaving = true;
          return;
        }
        // A connection whose computer has its execution channel by another, `ccdt online`, asks for none.
        if (message.type === 'auth') {
          message.tunnel = config.tunnel !== false;
          token = String(message.token);
        }
        // The system this computer runs is said here, not by the page. Windows is what none means.
        // So is whether it puts the forwards Claude requests to its user, and whether it is the desktop client.
        if (message.type === 'device') {
          if (typeof message.id === 'string' && message.id) ownDeviceId = message.id;
          delete message.platform;
          delete message.forwardConsent;
          delete message.desktop;
          if (process.platform !== 'win32') message.platform = process.platform;
          if (binaries.forwardConsent) message.forwardConsent = true;
          if (binaries.desktop) message.desktop = true;
        }
        if (verified && remote.readyState === WebSocket.OPEN) remote.send(JSON.stringify(message));
        else queue.push(JSON.stringify(message));
      } catch {
        fail(phrase('desktop:bridge.badClientMessage'));
      }
    });
    remote.on('message', (raw) => {
      alive();
      let message;
      try {
        message = serverMessageSchema.parse(JSON.parse(raw.toString('utf8')));
      } catch {
        fail(phrase('desktop:bridge.badServiceMessage'));
        return;
      }
      if (message.type === 'web.settings.state')
        webUrl = message.values.enabled ? (message.values.url ?? null) : null;
      if (message.type === 'ready' || message.type === 'projects') reportRemotes(message.projects);
      if (message.type === 'devices' && ownDeviceId) {
        const self = message.devices.find((item) => item.id === ownDeviceId);
        const mcpBase = binaries.mcp?.base ?? mcpHub?.base;
        if (self && mcpBase && (self.ready || (self.mcps?.length ?? 0) > 0)) {
          const names = {};
          for (const entry of self.mcps ?? []) {
            if (typeof entry.ccName === 'string' && entry.ccName) names[entry.name] = entry.ccName;
          }
          try {
            saveMcpClaudeNames(mcpBase, address.href, names);
          } catch {
            /* Best-effort cache for `ccdt mcp get`. */
          }
        }
      }
      // A service of another version refuses the connection but may still offer the installer for its own.
      if (message.type === 'connection.error' && message.client) release = message.client;
      if (message.type === 'connection.error')
        log(`The service refused or ended the connection: ${message.code}.`);
      if (message.type === 'bg.request') {
        const manager = resolveBgManager();
        if (!manager) {
          if (remote.readyState === WebSocket.OPEN) {
            remote.send(
              JSON.stringify({
                type: 'bg.answer',
                requestId: message.requestId,
                ok: false,
                code: 'spawn_failed',
                message:
                  'No resident client (desktop client or ccdt online) is running on that computer to hold background services.',
              }),
            );
          }
          return;
        }
        void manager
          .handleRequest(message)
          .then((result) => {
            if (closed || remote.readyState !== WebSocket.OPEN) return;
            if (message.action !== 'log') offerBg();
            remote.send(
              JSON.stringify({
                type: 'bg.answer',
                requestId: message.requestId,
                ...result,
              }),
            );
          })
          .catch((error) => {
            if (closed || remote.readyState !== WebSocket.OPEN) return;
            remote.send(
              JSON.stringify({
                type: 'bg.answer',
                requestId: message.requestId,
                ok: false,
                code: 'spawn_failed',
                message: error?.message ?? 'Background service request failed.',
              }),
            );
          });
        return;
      }
      if (message.type === 'tunnel.offer') {
        if (offerReceived || !nativeReady || nativeReady.connectionId !== message.connectionId) {
          fail(phrase('desktop:bridge.tunnelMismatch'));
          return;
        }
        offerReceived = true;
        current.offer = { connectionId: message.connectionId, secret: message.secret };
        current.dial = dialChannel;
        const startSsh = binaries.startSsh ?? startLocalSsh;
        current.preparing = startSsh(
          message.connectionId,
          // A command the service runs here knows which service it is, as `ccdt mcp` does to open what it adds to it.
          {
            ...binaries,
            environment: { ...binaries.environment, CC_DESK_TUNNEL_SERVICE: address.href },
          },
          current.controller.signal,
          fail,
          waits.ssh,
          keptKeys.get(address.href),
        )
          .then((ssh) => {
            current.ssh = ssh;
            if (ssh.keys) keptKeys.set(address.href, ssh.keys);
            if (closed || remote.readyState !== WebSocket.OPEN) return;
            if (binaries.mcp && !mcpHub) {
              if (binaries.mcp.hub) {
                mcpHub = binaries.mcp.hub;
              } else if (typeof binaries.mcp.getHub === 'function') {
                mcpHub = binaries.mcp.getHub();
              } else if (binaries.mcp.base) {
                mcpLease = acquireMcpHub(binaries.mcp.base, {
                  eager: binaries.mcp.eager !== false,
                  log,
                  ...(binaries.mcp.options ?? {}),
                });
                mcpHub = mcpLease.hub;
              }
              if (mcpHub) unsubMcp = mcpHub.subscribe(() => scheduleMcpOffer());
            }
            resolveBgManager();
            current.channels = openCarrier(
              message,
              (authority) => {
                if (authority === TUNNEL_TARGETS.ssh) return { host: '127.0.0.1', port: ssh.port };
                // The built-in MCP target bypasses user forwards. The shared hub can serve session
                // registrations from other processes even with an empty device offer, and checks each route.
                if (authority === TUNNEL_TARGETS.mcp && mcpHub)
                  return { accept: (stream) => mcpHub.accept(stream, { service: address.href }) };
                return reachable.get(authority);
              },
              dialChannel,
              fail,
            );
            remote.send(JSON.stringify(ssh.credentials));
          })
          .catch((error) => fail(error.phrase ?? error.message));
      } else if (
        message.type === 'ready' &&
        message.adapter === 'claude-code' &&
        config.tunnel !== false
      ) {
        nativeReady = message;
        release = message.client;
      } else if (message.type === 'tunnel.ready') {
        if (!offerReceived || message.connectionId !== nativeReady?.connectionId) {
          fail(phrase('desktop:bridge.readyMismatch'));
          return;
        }
        clearTimeout(timer);
        log(
          `Connected as ${message.connectionId.slice(0, 8)} to service ${nativeReady.version ?? 'of unknown version'}; commands can run.`,
        );
        if (local.readyState === WebSocket.OPEN) local.send(JSON.stringify(nativeReady));
        carried = true;
        carrying(true);
        offerForwards();
        offerMcps();
        offerBg(true);
      } else if (local.readyState === WebSocket.OPEN) {
        if (message.type === 'ready') clearTimeout(timer);
        local.send(raw.toString('utf8'));
      }
    });
    for (const socket of [local, remote]) {
      socket.on('close', (code) => {
        clearTimeout(timer);
        // Who ended it first is what tells a fault on the way from a decision of this program or the service.
        if (!closed)
          log(
            `${socket === remote ? 'The service side' : 'The window'} closed the connection first, code ${code}, after ${Math.round((Date.now() - began) / 1000)} s.`,
          );
        void close(true);
      });
      socket.on('error', (error) =>
        fail(
          controlFailure(
            error,
            `${address.hostname}:${address.port || 443}`,
            socket === remote ? route.proxy : null,
          ),
          socket === remote && passing(error) ? 'connection_lost' : 'client_failed',
        ),
      );
    }
  });
  async function close(notify = false) {
    if (closing) return closing;
    if (pair && !notify) log('Connection closed from this client.');
    closed = true;
    closing = (async () => {
      pair?.controller.abort();
      pair?.local.close();
      // Ended on purpose, by the window or by this program: the service hears it before the connection goes,
      // and ends what this computer was running instead of keeping it for a return.
      const remote = pair?.remote;
      if (remote?.readyState === WebSocket.OPEN && (leaving || !notify))
        await new Promise((resolve) => {
          remote.once('close', resolve);
          setTimeout(resolve, 1000);
          remote.send(JSON.stringify({ type: 'leave' }), () => remote.close(1000));
        });
      remote?.terminate();
      await pair?.preparing;
      clearTimeout(mcpOfferTimer);
      unsubMcp?.();
      unsubMcp = undefined;
      mcpHub = undefined;
      unsubBg?.();
      unsubBg = undefined;
      bgManager = undefined;
      lastBgOffer = undefined;
      if (carried) carrying((carried = false));
      pair?.channels?.close();
      for (const channel of pair?.files ?? []) channel.terminate();
      await pair?.ssh?.close();
      const lease = mcpLease;
      mcpLease = undefined;
      await lease?.release();
      // What the window was last sent, such as why the connection was given up, reaches it before the end: cut
      // at once, it would be lost with the rest of the socket's buffer.
      const local = pair?.local;
      if (local && local.readyState !== WebSocket.CLOSED)
        await new Promise((resolve) => {
          local.once('close', resolve);
          setTimeout(resolve, 1000);
        });
      for (const socket of wss.clients) socket.terminate();
      await new Promise((resolve) => wss.close(resolve));
      await new Promise((resolve) => server.close(resolve));
      if (notify) onClosed();
    })();
    return closing;
  }
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  // Fetches the installer the service announced and accepts it only if its hash matches. Works after the
  // connection closed, as it does when the service refused this client's version. `progress` hears the bytes
  // received. A service that sends nothing for `stall` milliseconds, before the file or within it, is given up;
  // `signal` stops the download.
  async function downloadInstaller(
    directory,
    { progress = () => {}, signal, stall = 30_000 } = {},
  ) {
    // The service holds the Windows installer only.
    if (process.platform !== 'win32') throw failure('desktop:upgrade.unsupported');
    if (!release || !token) throw failure('desktop:download.noInstaller');
    const expected = release;
    const target = join(directory, `CC-Desk-Tunnel-Setup-${expected.version}-x64.exe`);
    const seconds = Math.round(stall / 1000);
    // `reason` is a phrase, or what a failure from elsewhere said.
    const failed = (reason) => failure('desktop:download.serverFailed', { reason }, { told: true });
    if (signal?.aborted) throw cancelled();
    const asked = authorizedGet(address, config, '/client/installer', token, binaries.resolveProxy);
    let quiet;
    let stop;
    let response;
    try {
      response = await new Promise((resolve, reject) => {
        quiet = setTimeout(
          () => reject(failed(phrase('desktop:download.noResponse', { seconds }))),
          stall,
        );
        stop = () => reject(cancelled());
        signal?.addEventListener('abort', stop);
        asked.then(resolve, (error) => reject(failed(error.phrase ?? error.message)));
      });
    } catch (error) {
      // A reply that comes after all is not read.
      asked.then(
        (late) => late.destroy(),
        () => {},
      );
      throw error;
    } finally {
      clearTimeout(quiet);
      signal?.removeEventListener('abort', stop);
    }
    if (response.statusCode !== 200) {
      response.resume();
      throw failed(
        response.statusCode === 404
          ? phrase('desktop:download.notYet')
          : `HTTP ${response.statusCode}`,
      );
    }
    const hash = createHash('sha256');
    let received = 0;
    const watch = () => {
      clearTimeout(quiet);
      quiet = setTimeout(
        () => response.destroy(failed(phrase('desktop:download.noData', { seconds }))),
        stall,
      );
    };
    stop = () => response.destroy(cancelled());
    signal?.addEventListener('abort', stop);
    watch();
    response.on('data', (chunk) => {
      hash.update(chunk);
      received += chunk.length;
      watch();
      progress(received, expected.size);
    });
    try {
      await pipeline(response, createWriteStream(target));
      if (hash.digest('hex') !== expected.sha256)
        throw failure('desktop:download.badHash', undefined, { told: true });
    } catch (error) {
      await rm(target, { force: true });
      throw error.told || error.cancelled ? error : failed(error.phrase ?? error.message);
    } finally {
      clearTimeout(quiet);
      signal?.removeEventListener('abort', stop);
    }
    return target;
  }
  // One more connection to the service for the file panel, signed in with the execution channel's secret: it
  // carries one SSH connection to the service's SFTP (see files.mjs and the service's files.ts). Resolves to the
  // stream of its bytes. Like a channel it is asked for a sign of life and given up after two missed answers.
  async function openFiles(heartbeatMs = 15000) {
    const current = pair;
    if (closed || !current?.offer || !current.dial) throw failure('desktop:bridge.notReady');
    const channel = await current.dial();
    if (closed) {
      channel.terminate();
      throw failure('desktop:bridge.closed');
    }
    channel.send(JSON.stringify({ type: 'files.attach', ...current.offer }));
    // The stream takes over the connection's frames from here, in the same tick, so no bytes are missed.
    const stream = createWebSocketStream(channel);
    current.files.add(channel);
    let unanswered = 0;
    channel.on('pong', () => (unanswered = 0));
    const heartbeat = setInterval(() => {
      if (unanswered >= 2) return channel.terminate();
      unanswered++;
      channel.ping();
    }, heartbeatMs);
    channel.once('close', () => {
      clearInterval(heartbeat);
      current.files.delete(channel);
    });
    stream.on('error', () => channel.terminate());
    return stream;
  }
  return {
    url: `ws://127.0.0.1:${server.address().port}/bridge/${nonce}`,
    close,
    downloadInstaller,
    openFiles,
    webUrl: () => (closed ? null : webUrl),
    // The installer the service last announced, if any.
    release: () => release,
    // The SSH connections the execution channel's carrier holds now.
    carried: () => pair?.channels?.size ?? 0,
    // The user changed the forwards, or turned forwarding on or off: the service is told the new list.
    offerForwards,
  };
}
