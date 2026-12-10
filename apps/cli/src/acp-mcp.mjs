import { createHash, randomUUID } from 'node:crypto';
import { MAX_MCP_SERVERS } from '@cc-desk-tunnel/protocol';
import { isValidMcpName, normalizeMcpServer } from '../../desktop/electron/mcp-config.mjs';
import { t } from './i18n.mjs';

function pairs(entries, lowerCase = false) {
  if (entries === undefined) return undefined;
  if (
    !Array.isArray(entries) ||
    entries.some((entry) => typeof entry?.name !== 'string' || typeof entry.value !== 'string')
  )
    throw invalidConfig();
  return Object.fromEntries(
    entries.map(({ name, value }) => [lowerCase ? name.toLowerCase() : name, value]),
  );
}

function invalidConfig() {
  return Object.assign(new Error(t('cli:acp.mcpInvalid')), { code: -32602 });
}

function mcpConfigs(raw) {
  if (!Array.isArray(raw) || raw.length > MAX_MCP_SERVERS) throw invalidConfig();
  const names = new Set();
  return raw.map((item) => {
    const { name, type = 'stdio' } = item ?? {};
    if (typeof name !== 'string' || !name) throw invalidConfig();
    const localName = isValidMcpName(name)
      ? name
      : `server-${createHash('sha256').update(name).digest('hex').slice(0, 32)}`;
    if (names.has(localName) || !['stdio', 'http', 'sse'].includes(type)) throw invalidConfig();
    names.add(localName);
    const { server } = normalizeMcpServer(
      type === 'stdio'
        ? { type, command: item.command, args: item.args, env: pairs(item.env) }
        : { type, url: item.url, headers: pairs(item.headers, true) },
    );
    if (!server) throw invalidConfig();
    return { name: localName, ...server };
  });
}

// Keeps registrations local and gives the service only the names and the route's generation. A generation
// changes on load so Claude reconnects even if only an upstream's credentials have changed.
export class AcpMcps {
  #entries = new Map();
  #changes = new Map();
  #controller = new AbortController();

  constructor(context) {
    this.context = context;
  }

  supports(service, session) {
    return (
      this.context.openSessionMcp && session?.device && session.device.id !== service.serverDeviceId
    );
  }

  #change(id, action) {
    const next = (this.#changes.get(id) ?? Promise.resolve()).catch(() => {}).then(action);
    this.#changes.set(id, next);
    return next.finally(() => {
      if (this.#changes.get(id) === next) this.#changes.delete(id);
    });
  }

  async #offer(service, sessionId, entry) {
    await service.request({
      type: 'session.mcp',
      sessionId,
      registrationId: entry.id,
      servers: entry.names,
    });
    entry.service = service;
  }

  #withdraw(sessionId, entry) {
    if (entry.service?.ended) return;
    return entry.service
      ?.request({ type: 'session.mcp', sessionId, registrationId: entry.id, servers: [] })
      .catch(() => {});
  }

  replace(service, session, servers, cwd) {
    const sessionId = session.id;
    const signal = this.#controller.signal;
    return this.#change(sessionId, async () => {
      if (signal.aborted || servers === undefined) return;
      const old = this.#entries.get(sessionId);
      if (!this.supports(service, session)) {
        if (servers?.length) this.context.err(t('cli:acp.mcpUnavailable'));
        this.#entries.delete(sessionId);
        if (old) await Promise.all([this.#withdraw(sessionId, old), old.lease.close()]);
        return;
      }
      const configs = mcpConfigs(servers);
      if (!configs.length) {
        await service.request({ type: 'session.mcp', sessionId, servers: [] });
        this.#entries.delete(sessionId);
        await old?.lease.close();
        return;
      }
      const id = randomUUID();
      let lease;
      try {
        lease = await this.context.openSessionMcp(id, configs, { service, cwd, signal });
        signal.throwIfAborted();
        const entry = { id, lease, names: configs.map(({ name }) => name) };
        await this.#offer(service, sessionId, entry);
        this.#entries.set(sessionId, entry);
        void lease.closed
          ?.then(() =>
            this.#change(sessionId, async () => {
              if (this.#entries.get(sessionId) !== entry) return;
              this.#entries.delete(sessionId);
              await this.#withdraw(sessionId, entry);
            }),
          )
          .catch(() => {});
      } catch (error) {
        await lease?.close();
        if (signal.aborted) return;
        if (error.code === 'session_mcp_unsupported' || error.code === 'mcp_server_session') {
          this.context.err(t('cli:acp.mcpUnavailable'));
          return;
        }
        throw new Error(t('cli:acp.mcpFailed'));
      }
      await old?.lease.close();
    });
  }

  sync(service) {
    if (this.#controller.signal.aborted) return;
    return Promise.all(
      [...this.#entries.keys()].map((id) =>
        this.#change(id, async () => {
          const entry = this.#entries.get(id);
          if (
            entry &&
            entry.service !== service &&
            this.supports(service, service.sessions.get(id))
          )
            await this.#offer(service, id, entry).catch(() => {});
        }),
      ),
    );
  }

  close(id) {
    return this.#change(id, async () => {
      const entry = this.#entries.get(id);
      if (!entry) return;
      this.#entries.delete(id);
      await Promise.all([this.#withdraw(id, entry), entry.lease.close()]);
    });
  }

  async end() {
    this.#controller.abort();
    await Promise.all(
      [...new Set([...this.#entries.keys(), ...this.#changes.keys()])].map((id) => this.close(id)),
    );
  }
}
