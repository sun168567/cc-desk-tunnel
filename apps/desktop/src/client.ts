import {
  accountReady,
  continues,
  isFragment,
  PROTOCOL_VERSION,
  serverMessageSchema,
} from '@cc-desk-tunnel/protocol';
import type { EventPayload, HistoryPage, SessionNotice } from '@cc-desk-tunnel/protocol';
import { HistoryCache } from './historyCache.ts';
import { say, t } from './i18n.ts';
import type { Range } from './historyCache.ts';
import type {
  AccountState,
  SetupTokenResult,
  Command,
  Device,
  IdleCompaction,
  NativeSettings,
  ServiceIdentity,
  ClaudeVersions,
  NativeCapabilities,
  AccountQuota,
  ServerMessage,
  Plugin,
  MessageQueue,
  Project,
  ServiceUpdate,
  Session,
  SessionEvent,
  SubagentSummary,
} from '@cc-desk-tunnel/protocol';

type Response = Extract<ServerMessage, { type: 'response' }>;
// What a page from the service holds whole: every event of the session in (after, through].
function covered(page: HistoryPage, command?: NewCommand): Range {
  if (command?.type === 'session.subscribe' && page.mode === 'append')
    return [command.afterSequence ?? 0, page.lastSequence];
  if (command?.type === 'session.history' && page.mode === 'prepend')
    return [
      page.hasEarlier ? page.firstSequence - 1 : (command.afterSequence ?? 0),
      command.beforeSequence - 1,
    ];
  if (page.mode === 'replace')
    return [page.hasEarlier ? page.firstSequence - 1 : 0, page.lastSequence];
  return [0, 0];
}
type DataMessage = Extract<
  ServerMessage,
  {
    type:
      | 'subagent.list'
      | 'subagent.page'
      | 'usage.summary'
      | 'usage.page'
      | 'session.stats'
      | 'settings.state'
      | 'compaction.state'
      | 'identity.state'
      | 'claude.versions'
      | 'instructions.state'
      | 'web.settings.state'
      | 'web.totp.setup'
      | 'web.certificate.state'
      | 'plugin.log'
      | 'bg.log';
  }
>;
// Commands answered with a data frame, and the frame each one gets.
type Replies = {
  'subagent.list': 'subagent.list';
  'subagent.history': 'subagent.page';
  'usage.summary': 'usage.summary';
  'usage.query': 'usage.page';
  'session.stats': 'session.stats';
  'settings.get': 'settings.state';
  'settings.update': 'settings.state';
  'compaction.get': 'compaction.state';
  'compaction.update': 'compaction.state';
  'identity.update': 'identity.state';
  'claude.versions.get': 'claude.versions';
  'claude.versions.install': 'claude.versions';
  'claude.versions.remove': 'claude.versions';
  'claude.versions.use': 'claude.versions';
  'instructions.get': 'instructions.state';
  'instructions.update': 'instructions.state';
  'web.settings.get': 'web.settings.state';
  'web.settings.update': 'web.settings.state';
  'web.sessions.revoke': 'web.settings.state';
  'web.totp.setup': 'web.totp.setup';
  'web.totp.enable': 'web.settings.state';
  'web.totp.disable': 'web.settings.state';
  'web.certificate.get': 'web.certificate.state';
  'web.certificate.set': 'web.certificate.state';
  'web.certificate.reset': 'web.certificate.state';
  'plugin.try': 'plugin.log';
  'plugin.log': 'plugin.log';
  'bg.log': 'bg.log';
};

type NewCommand = Command extends infer C
  ? C extends Command
    ? Omit<C, 'requestId'>
    : never
  : never;
// Losing a reply says nothing about whether the operation reached the service. Keep that uncertainty
// separate from the current connection state, which can recover while the warning is still displayed.
export class RequestInterruptedError extends Error {
  readonly readOnly: boolean;
  constructor(type: Command['type']) {
    const readOnly = [
      'session.subscribe',
      'session.history',
      'subagent.list',
      'subagent.history',
      'session.status',
      'account.status',
      'usage.summary',
      'usage.query',
      'quota.watch',
      'presence',
      'session.stats',
      'settings.get',
      'compaction.get',
      'claude.versions.get',
      'instructions.get',
      'web.settings.get',
      'web.certificate.get',
      'service.update.check',
      'plugin.log',
      'bg.log',
    ].includes(type);
    super(readOnly ? t('connection:interrupted.read') : t('connection:interrupted.request'));
    this.name = 'RequestInterruptedError';
    this.readOnly = readOnly;
  }
  describe(connected: boolean) {
    if (!connected) return this.message;
    return this.readOnly ? t('connection:restored.read') : t('connection:restored.request');
  }
}

export type HistoryState = {
  firstSequence: number;
  lastSequence: number;
  hasEarlier: boolean;
  loading: boolean;
  loadingEarlier: boolean;
  // Live events received after a failed snapshot must not advance a cursor past missing history.
  needsReload?: boolean;
};
export type ClientState = {
  status: 'disconnected' | 'connecting' | 'connected' | 'reconnecting';
  connectionId: string | null;
  // The computer this client signed in as; a session's commands run on the one it is on.
  device: Device | null;
  browser: Extract<ServerMessage, { type: 'ready' }>['browser'] | null;
  // The service's own computer, which the window names itself (see `deviceName`).
  serverDeviceId: string | null;
  // The service's files as the file panel reaches them, where it offers them (see FilePanel.tsx).
  files: NonNullable<Extract<ServerMessage, { type: 'ready' }>['files']> | null;
  // The user's computers connected to the service now, and whether commands reach each yet. Another
  // computer's sessions can be worked on from here while it is listed and ready.
  devices: ConnectedDevice[];
  // The service's plugins (see PluginSettings.tsx).
  plugins: Plugin[];
  sessions: Session[];
  // The projects of all the user's computers, as the service keeps them.
  projects: Project[];
  queues: Record<string, MessageQueue>;
  events: Record<string, SessionEvent[]>;
  // Output a run is in the middle of, as far as it has arrived. It has no place in the history yet: the
  // event that records it takes its place.
  live: Record<string, SessionEvent>;
  history: Record<string, HistoryState>;
  selectedId: string | null;
  error: string | null;
  adapter: 'simulation' | 'claude-code';
  // The Windows installer version the service offers, if any.
  release: string | null;
  // The service's version and where it stands against the published releases, if it follows them.
  service: string | null;
  update: ServiceUpdate | null;
  // The service refused this client for its version; it may still hand out an installer.
  mismatch: boolean;
  // How much of the installer of its own version the service has fetched so far, from 0 to 1, while it is
  // still fetching it.
  preparing: number | null;
  model: string | null;
  // The latest capabilities from any session, for views that are not tied to the selected one.
  capabilities: NativeCapabilities | null;
  // The plan quota the service holds for its account, as `ready` and each `quota` since gave it. It is the
  // account's: no session's events carry it. Kept while disconnected, as the last reading.
  quota: AccountQuota | null;
  account: AccountState | null;
  // A newly generated token is held only until its one-time dialog closes or this connection ends.
  setupToken: SetupTokenResult | null;
  // The service's idle compaction setting, as it last said; every window is told when it changes.
  compaction: IdleCompaction | null;
  settings: NativeSettings | null;
  // What the user named the service by, as it last said, to tell it from their others; every window is told when
  // it changes.
  identity: ServiceIdentity | null;
  // The service's Claude Code versions, as it last said; installing goes on in the background and every window
  // follows it.
  claudeVersions: ClaudeVersions | null;
  // What each session's background tasks last said of themselves, by task: kept while the window is open
  // and nowhere else.
  progress: Record<string, Record<string, TaskProgress>>;
  // How the forwards this computer offered stand on the service, as it last said, while this window's connection
  // carries its commands (see ForwardSettings.tsx); and a forward Claude asks for, waiting for the user's answer.
  forwardStates: Extract<ServerMessage, { type: 'forward.state' }>['forwards'] | null;
  forwardRequest: Extract<ServerMessage, { type: 'forward.request' }> | null;
};
export type TaskProgress = Extract<EventPayload, { type: 'native.progress' }>;
export type ConnectedDevice = Extract<ServerMessage, { type: 'devices' }>['devices'][number];

// The renderer's single connection and its state store: components read `state` through subscribe / getSnapshot
// and send commands with request(). A connection that breaks is made again, for as long as it takes, and what
// was missed is read from the service's record; nothing is resent automatically.
export class ProxyClient {
  state: ClientState = {
    status: 'disconnected',
    connectionId: null,
    device: null,
    browser: null,
    serverDeviceId: null,
    files: null,
    devices: [],
    plugins: [],
    sessions: [],
    projects: [],
    queues: {},
    events: {},
    live: {},
    history: {},
    selectedId: null,
    error: null,
    adapter: 'simulation',
    release: null,
    service: null,
    update: null,
    mismatch: false,
    preparing: null,
    model: null,
    capabilities: null,
    quota: null,
    account: null,
    setupToken: null,
    compaction: null,
    settings: null,
    identity: null,
    claudeVersions: null,
    progress: {},
    forwardStates: null,
    forwardRequest: null,
  };
  readonly agentListeners = new Set<(sessionId: string, agent: SubagentSummary) => void>();
  results = new Map<string, DataMessage>();
  listeners = new Set<() => void>();
  socket: WebSocket | null = null;
  credentials: {
    url: string;
    token: string;
    device: Device | null;
    browser?: () => void;
    validate?: () => Promise<boolean>;
    reconnect: boolean;
    // Remote mode: opens the bridge in the main process and resolves to its address. A bridge serves one
    // connection, so every attempt asks for a new one.
    bridge?: () => Promise<string>;
  } | null = null;
  retryTimer: ReturnType<typeof setTimeout> | undefined;
  retryAttempt = 0;
  // Whether this sign-in has stood once. Until then a failure is the user's to look at; after it, a fault on
  // the way is tried again.
  private established = false;
  // Tells the answer of the bridge asked for last from those of earlier attempts.
  private turn = 0;
  // Streamed events and fragments are taken in batches, in the order they came, so a fast reply does not
  // re-render per fragment.
  streamTimer: ReturnType<typeof setTimeout> | undefined;
  streamEvents: (SessionEvent | Extract<ServerMessage, { type: 'session.fragment' }>)[] = [];
  // Event history is kept for the most recently viewed sessions only.
  cacheOrder: string[] = [];
  // When something last came from each session's run, by the service's clock, for telling a run that goes on
  // from one that has been quiet for long. Readings of the context and the quota repeat through a long turn
  // and say nothing of it.
  private activity = new Map<string, number>();
  // How far this computer's clock is ahead of the service's, as near as the fastest event yet shows.
  private ahead = Infinity;
  // While the connection is gone the clock stands: what goes on there is not known here.
  private stood?: number;
  serviceNow = () => (this.stood ?? Date.now()) - (Number.isFinite(this.ahead) ? this.ahead : 0);
  activityAt = (sessionId: string) => this.activity.get(sessionId) ?? 0;
  pending = new Map<
    string,
    {
      resolve: (response: Response) => void;
      reject: (error: Error) => void;
      timer: ReturnType<typeof setTimeout>;
      type: Command['type'];
      sessionId?: string;
      renew: () => void;
      parts?: string[];
      following?: ServerMessage[];
      done?: Promise<Response>;
      command?: NewCommand;
      // A page of history read for a reader that keeps it itself (see `earlierPages`).
      collect?: (page: HistoryPage) => void;
    }
  >();
  // The history read before, kept on disk; and the sessions being shown from it while the service is asked.
  disk = new HistoryCache();
  private opening = new Map<string, Promise<void>>();
  getSnapshot = () => this.state;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
  // What the service tells of a session that it alone sees (see `session.notice`), told to those listening.
  private notices = new Set<(notice: { sessionId: string; kind: SessionNotice }) => void>();
  onNotice = (listener: (notice: { sessionId: string; kind: SessionNotice }) => void) => {
    this.notices.add(listener);
    return () => {
      this.notices.delete(listener);
    };
  };
  update(values: Partial<ClientState>) {
    this.state = { ...this.state, ...values };
    for (const listener of this.listeners) listener();
  }
  connect(
    url: string,
    token: string,
    device: Device,
    reconnect = true,
    bridge?: () => Promise<string>,
  ) {
    const address = new URL(url);
    if (
      !['ws:', 'wss:'].includes(address.protocol) ||
      address.username ||
      address.password ||
      address.search ||
      address.hash
    )
      throw new Error(t('connection:invalidUrl'));
    if (
      !['127.0.0.1', 'localhost', '[::1]'].includes(address.hostname) ||
      address.protocol !== 'ws:'
    )
      throw new Error(t('connection:loopbackOnly'));
    if (token.trim().length < 24) throw new Error(t('connection:tokenTooShort'));
    this.disconnect();
    this.credentials = { url: address.toString(), token: token.trim(), device, reconnect, bridge };
    this.established = false;
    this.cacheOrder = [];
    this.update({
      status: 'connecting',
      device,
      browser: null,
      files: null,
      devices: [],
      plugins: [],
      error: null,
      release: null,
      service: null,
      update: null,
      mismatch: false,
      preparing: null,
      sessions: [],
      queues: {},
      events: {},
      live: {},
      history: {},
      selectedId: null,
      capabilities: null,
      quota: null,
      account: null,
      compaction: null,
      settings: null,
      identity: null,
      claudeVersions: null,
    });
    this.open();
  }
  // The browser has an HttpOnly session, not a desktop identity or execution channel.
  connectBrowser(url: string, expired: () => void, validate?: () => Promise<boolean>) {
    const address = new URL(url);
    const expected = location.protocol === 'https:' ? 'wss:' : 'ws:';
    if (
      address.protocol !== expected ||
      address.host !== location.host ||
      address.username ||
      address.password ||
      address.search ||
      address.hash
    )
      throw new Error(t('connection:browserSameService'));
    this.disconnect();
    this.credentials = {
      url: address.href,
      token: '',
      device: null,
      reconnect: true,
      browser: expired,
      validate,
    };
    this.established = false;
    this.cacheOrder = [];
    this.update({
      status: 'connecting',
      device: null,
      browser: null,
      files: null,
      devices: [],
      plugins: [],
      error: null,
      sessions: [],
      queues: {},
      events: {},
      live: {},
      history: {},
      selectedId: null,
    });
    this.open();
  }
  private open() {
    const credentials = this.credentials;
    if (!credentials) return;
    if (credentials.browser && credentials.validate) {
      const turn = ++this.turn;
      const current = () => this.credentials === credentials && this.turn === turn;
      void credentials.validate().then(
        (authenticated) => {
          if (!current()) return;
          if (authenticated) this.attach(credentials);
          else {
            this.credentials = null;
            this.update({ status: 'disconnected', connectionId: null });
            credentials.browser!();
          }
        },
        () => {
          if (!current()) return;
          this.update({
            status: 'reconnecting',
            connectionId: null,
            plugins: [],
            error: t('connection:retrying'),
          });
          this.retryTimer = setTimeout(
            () => {
              this.retryTimer = undefined;
              this.open();
            },
            Math.min(1000 * 2 ** this.retryAttempt++, 5000),
          );
        },
      );
      return;
    }
    if (!credentials.bridge) {
      this.attach(credentials);
      return;
    }
    const turn = ++this.turn;
    const current = () => this.credentials === credentials && this.turn === turn;
    credentials.bridge().then(
      (url) => {
        if (!current()) return;
        credentials.url = url;
        this.attach(credentials);
      },
      // The bridge could not even be set up on this computer: nothing a later attempt would change.
      (error) => {
        if (!current()) return;
        this.credentials = null;
        this.update({
          status: 'disconnected',
          connectionId: null,
          error: error instanceof Error ? error.message : t('connection:localFailed'),
        });
      },
    );
  }
  private attach(credentials: NonNullable<ProxyClient['credentials']>) {
    const socket = new WebSocket(credentials.url);
    this.socket = socket;
    const timeout = setTimeout(() => socket.close(), 50000);
    socket.onopen = () => {
      if (credentials.browser) {
        socket.send(JSON.stringify({ type: 'web.auth', protocolVersion: PROTOCOL_VERSION }));
        return;
      }
      socket.send(
        JSON.stringify({
          type: 'auth',
          protocolVersion: PROTOCOL_VERSION,
          token: credentials.token,
          deviceName: credentials.device!.name,
        }),
      );
      socket.send(JSON.stringify({ type: 'device', id: credentials.device!.id }));
    };
    socket.onmessage = ({ data }) => {
      if (this.socket !== socket) return;
      let message: ServerMessage;
      try {
        message = serverMessageSchema.parse(JSON.parse(data));
      } catch {
        this.update({ error: t('connection:incompatibleMessage') });
        this.credentials = null;
        socket.close();
        return;
      }
      receive(message);
    };
    const receive = (message: ServerMessage) => {
      if (message.type === 'session.history.part') {
        const request = this.pending.get(message.requestId);
        if (!request || request.sessionId !== message.sessionId) return;
        request.renew();
        request.parts ??= [];
        request.parts.push(message.data);
        socket.send(JSON.stringify({ type: 'session.history.next', requestId: message.requestId }));
        if (!message.last) return;
        const following = request.following ?? [];
        let page: ServerMessage[];
        try {
          page = JSON.parse(request.parts.join('')).map((value: unknown) =>
            serverMessageSchema.parse(value),
          );
        } catch {
          this.update({ error: t('connection:incompatibleHistory') });
          this.credentials = null;
          socket.close();
          return;
        }
        request.parts = undefined;
        request.following = undefined;
        for (const item of [...page, ...following]) receive(item);
        return;
      }
      if (message.type === 'session.deleted') this.cancelHistory(message.sessionId);
      // A subscribing snapshot replaces live state. Preserve the events which followed its
      // captured boundary until the whole snapshot and its unfinished fragment have arrived.
      const sessionId =
        message.type === 'session.event'
          ? message.event.sessionId
          : message.type === 'session.updated'
            ? message.session.id
            : message.type === 'session.fragment' || message.type === 'session.queue'
              ? message.sessionId
              : undefined;
      if (sessionId) {
        const reading = [...this.pending.values()].find(
          (request) =>
            request.type === 'session.subscribe' &&
            request.sessionId === sessionId &&
            request.parts,
        );
        if (reading) {
          (reading.following ??= []).push(message);
          return;
        }
      }
      if (message.type === 'ready') {
        if (message.adapter === 'claude-code' && !credentials.bridge && !credentials.browser)
          credentials.reconnect = false;
        this.established = true;
        clearTimeout(timeout);
        this.retryAttempt = 0;
        const selectedId = message.sessions.some((session) => session.id === this.state.selectedId)
          ? this.state.selectedId
          : null;
        this.stood = undefined;
        this.update({
          status: 'connected',
          connectionId: message.connectionId,
          browser: message.browser ?? null,
          serverDeviceId: message.serverDeviceId,
          files: message.files ?? null,
          sessions: message.sessions,
          projects: message.projects,
          selectedId,
          error: null,
          adapter: message.adapter,
          release: message.client?.version ?? null,
          service: message.version,
          update: message.update ?? null,
          model: message.model ?? null,
          settings: message.settings ?? null,
          quota: message.quota ?? null,
          identity: message.identity ?? null,
        });
        if (message.historyId) {
          this.disk.use(message.historyId);
          this.disk.retain(message.sessions.map((session) => session.id));
        }
        if (selectedId) this.present(selectedId);
      } else if (message.type === 'response') {
        const request = this.pending.get(message.requestId);
        if (!request) return;
        clearTimeout(request.timer);
        this.pending.delete(message.requestId);
        if (message.ok) request.resolve(message);
        else {
          this.results.delete(message.requestId);
          // With the service's code, for a caller to tell one failure from another.
          request.reject(
            Object.assign(
              new Error(
                message.phrase
                  ? say(message.phrase, message.message)
                  : (message.message ?? t('connection:requestFailed')),
              ),
              { code: message.code },
            ),
          );
        }
      } else if (message.type === 'connection.error') {
        this.update({
          error: message.phrase ? say(message.phrase, message.message) : message.message,
        });
        if (message.code === 'unauthorized' && credentials.browser) credentials.browser();
        if (message.code === 'version_mismatch')
          this.update({
            mismatch: true,
            service: message.service ?? null,
            release: message.client?.version ?? null,
            preparing: message.preparing
              ? message.preparing.size
                ? message.preparing.received / message.preparing.size
                : 0
              : null,
          });
        if (
          [
            'unauthorized',
            'version_mismatch',
            'tunnel_failed',
            'ssh_failed',
            'connection_lost',
            'client_failed',
          ].includes(message.code)
        ) {
          // The way to the service broke, or the service could not reach back: the next attempt may do.
          const passing =
            this.established &&
            credentials.reconnect &&
            ['tunnel_failed', 'ssh_failed', 'connection_lost'].includes(message.code);
          if (!passing) this.credentials = null;
          socket.close();
        }
      } else if (message.type === 'subagent.updated') {
        for (const listener of this.agentListeners) listener(message.sessionId, message.agent);
      } else if (
        message.type === 'subagent.list' ||
        message.type === 'subagent.page' ||
        message.type === 'usage.summary' ||
        message.type === 'usage.page' ||
        message.type === 'session.stats' ||
        message.type === 'instructions.state' ||
        message.type === 'web.settings.state' ||
        message.type === 'web.totp.setup' ||
        message.type === 'web.certificate.state' ||
        message.type === 'plugin.log' ||
        message.type === 'bg.log'
      ) {
        if (this.pending.has(message.requestId)) this.results.set(message.requestId, message);
      } else if (message.type === 'identity.state') {
        if (message.requestId && this.pending.has(message.requestId))
          this.results.set(message.requestId, message);
        this.update({ identity: message.identity });
      } else if (message.type === 'settings.state') {
        if (message.requestId && this.pending.has(message.requestId))
          this.results.set(message.requestId, message);
        this.update({ settings: message.values });
      } else if (message.type === 'compaction.state') {
        if (message.requestId && this.pending.has(message.requestId))
          this.results.set(message.requestId, message);
        this.update({ compaction: message.values });
      } else if (message.type === 'claude.versions') {
        const { type: _type, requestId, ...versions } = message;
        if (requestId && this.pending.has(requestId)) this.results.set(requestId, message);
        this.update({ claudeVersions: versions });
      } else if (message.type === 'service.update') {
        const { type: _type, client, ...update } = message;
        this.update(
          update.state === 'restarting'
            ? { update, error: t('connection:serviceRestarting', { version: update.latest ?? '' }) }
            : { update, ...(client && { release: client.version }) },
        );
      } else if (message.type === 'account.token.created') {
        const { type: _type, ...setupToken } = message;
        this.update({ setupToken });
      } else if (message.type === 'account.state') {
        const { type: _type, ...account } = message;
        // A signed-out account must not keep showing the previous one's identity and quota.
        this.update(
          accountReady(account) ? { account } : { account, capabilities: null, quota: null },
        );
      } else if (message.type === 'quota') {
        const { type: _type, ...quota } = message;
        this.update({ quota });
      } else if (message.type === 'devices') {
        this.update({ devices: message.devices });
      } else if (message.type === 'forward.state') {
        this.update({ forwardStates: message.forwards });
      } else if (message.type === 'forward.request') {
        this.update({ forwardRequest: message });
      } else if (message.type === 'forward.withdrawn') {
        if (this.state.forwardRequest?.requestId === message.requestId)
          this.update({ forwardRequest: null });
      } else if (message.type === 'plugins') {
        this.update({ plugins: message.plugins });
      } else if (message.type === 'projects') {
        this.update({ projects: message.projects });
      } else if (message.type === 'session.updated') {
        this.upsert(message.session);
      } else if (message.type === 'session.notice') {
        for (const listener of this.notices) listener(message);
      } else if (message.type === 'session.queue') {
        this.update({ queues: { ...this.state.queues, [message.sessionId]: message.queue } });
      } else if (message.type === 'session.deleted') {
        const queues = { ...this.state.queues };
        delete queues[message.sessionId];
        this.disk.drop(message.sessionId);
        const events = { ...this.state.events };
        const live = { ...this.state.live };
        const history = { ...this.state.history };
        delete events[message.sessionId];
        delete live[message.sessionId];
        delete history[message.sessionId];
        this.streamEvents = this.streamEvents.filter(
          (event) => event.sessionId !== message.sessionId,
        );
        this.cacheOrder = this.cacheOrder.filter((id) => id !== message.sessionId);
        const sessions = this.state.sessions.filter((session) => session.id !== message.sessionId);
        const selectedId =
          this.state.selectedId === message.sessionId ? null : this.state.selectedId;
        this.update({ sessions, events, live, history, queues, selectedId });
      } else if (message.type === 'session.snapshot') {
        this.flushStream();
        const request = this.pending.get(message.requestId);
        // A page read for a reader of its own goes on disk as any page does, and is shown nowhere.
        if (request?.collect) {
          this.disk.write(message.session.id, message.events, covered(message, request.command));
          clearTimeout(request.timer);
          this.pending.delete(message.requestId);
          request.collect(message);
          request.resolve({
            type: 'response',
            requestId: message.requestId,
            ok: true,
            sessionId: message.session.id,
          });
          return;
        }
        if (
          !request ||
          !this.cacheOrder.includes(message.session.id) ||
          !this.state.sessions.some((session) => session.id === message.session.id)
        )
          return;
        this.upsert(message.session);
        const id = message.session.id;
        // History up to now ends where unfinished output begins; the service sends that again, whole.
        if (message.mode !== 'prepend' && this.state.live[id]) {
          const { [id]: _stale, ...live } = this.state.live;
          this.update({ live });
        }
        const previous = this.state.history[id];
        // A page fetched above what is kept on disk goes on there.
        const above =
          request.command?.type === 'session.history' && !!request.command.afterSequence;
        const history = {
          ...(message.mode === 'prepend' && previous?.needsReload ? { needsReload: true } : {}),
          firstSequence:
            message.mode === 'append'
              ? (previous?.firstSequence ?? message.firstSequence)
              : message.firstSequence,
          lastSequence:
            message.mode === 'prepend'
              ? (previous?.lastSequence ?? message.lastSequence)
              : message.lastSequence,
          hasEarlier:
            message.mode === 'append'
              ? (previous?.hasEarlier ?? false)
              : message.hasEarlier || above,
          loading: false,
          loadingEarlier: false,
        };
        this.merge(id, message.events, history, message.mode === 'replace');
        if (message.reset) this.disk.drop(id);
        this.disk.write(id, message.events, covered(message, request.command));
        if (request.type === 'session.history') {
          clearTimeout(request.timer);
          this.pending.delete(message.requestId);
          request.resolve({
            type: 'response',
            requestId: message.requestId,
            ok: true,
            sessionId: id,
          });
        }
      } else if (message.type === 'session.event') {
        const payload = message.event.payload;
        const at = Date.parse(message.event.createdAt);
        this.ahead = Math.min(this.ahead, Date.now() - at);
        if (!['native.metrics', 'native.capabilities', 'native.context'].includes(payload.type))
          this.activity.set(message.event.sessionId, at);
        if (payload.type === 'native.capabilities') this.update({ capabilities: payload });
        // The service streams the shown session's events, and may send some of another one's: one of those in a cached
        // history would move its cursor past what was never received, and showing that session again would not fetch it.
        if (message.event.sessionId !== this.state.selectedId) return;
        this.streamEvents.push(message.event);
        this.streamTimer ??= setTimeout(() => this.flushStream(), 32);
      } else if (message.type === 'session.fragment') {
        this.activity.set(message.sessionId, this.serviceNow());
        if (!this.cacheOrder.includes(message.sessionId)) return;
        this.streamEvents.push(message);
        this.streamTimer ??= setTimeout(() => this.flushStream(), 32);
      }
    };
    socket.onclose = (event) => {
      clearTimeout(timeout);
      if (this.socket !== socket) return;
      this.socket = null;
      if (credentials.browser && event.code === 4001) {
        this.credentials = null;
        credentials.browser();
      }
      this.flushStream();
      this.rejectPending();
      // The service forgets a request and the forwards of a connection that ended.
      this.update({ forwardRequest: null, forwardStates: null });
      if (
        !this.credentials ||
        !this.credentials.reconnect ||
        (this.credentials.bridge && !this.established)
      ) {
        const nativeClosed = !!this.credentials;
        this.credentials = null;
        this.update({
          status: 'disconnected',
          connectionId: null,
          error: this.state.error ?? (nativeClosed ? t('connection:nativeEnded') : null),
          setupToken: null,
        });
        return;
      }
      // The user's other computers stay as they were last known: it is this connection that ended, not theirs.
      this.stood ??= Date.now();
      this.update({ status: 'reconnecting', connectionId: null, setupToken: null });
      this.retryTimer = setTimeout(
        () => {
          this.retryTimer = undefined;
          this.open();
        },
        Math.min(1000 * 2 ** this.retryAttempt++, credentials.bridge ? 10000 : 5000),
      );
    };
    socket.onerror = () => {
      /* onclose owns reconnect and pending request cleanup. */
    };
  }
  // Makes the attempt that is waiting for its turn now: the network just came back.
  retryNow() {
    if (this.state.status !== 'reconnecting' || this.retryTimer === undefined) return;
    clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
    this.open();
  }
  disconnect() {
    this.flushStream();
    const browser = this.credentials?.browser;
    this.credentials = null;
    this.turn++;
    clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
    const socket = this.socket;
    this.socket = null;
    // Said before closing, so that the service does not keep this computer's runs for it to come back to.
    if (!browser && socket?.readyState === WebSocket.OPEN)
      socket.send(JSON.stringify({ type: 'leave' }));
    socket?.close();
    this.rejectPending();
    this.retryAttempt = 0;
    this.update({ status: 'disconnected', connectionId: null, setupToken: null });
  }
  private rejectPending() {
    for (const [requestId, request] of this.pending) {
      clearTimeout(request.timer);
      this.results.delete(requestId);
      request.reject(new RequestInterruptedError(request.type));
    }
    this.pending.clear();
  }
  private upsert(session: Session) {
    this.update({
      sessions: [...this.state.sessions.filter((item) => item.id !== session.id), session].sort(
        (a, b) => b.updatedAt.localeCompare(a.updatedAt),
      ),
    });
  }
  private flushStream() {
    clearTimeout(this.streamTimer);
    this.streamTimer = undefined;
    const grouped = new Map<string, SessionEvent[]>();
    const live = { ...this.state.live };
    let moved = false;
    let progress = this.state.progress;
    for (const item of this.streamEvents) {
      const open = live[item.sessionId];
      // A list of background tasks ends what the tasks no longer on it had said.
      if (!('type' in item) && item.payload.type === 'native.tasks' && progress[item.sessionId]) {
        const listed = item.payload.tasks.map((task) => task.id);
        progress = {
          ...progress,
          [item.sessionId]: Object.fromEntries(
            Object.entries(progress[item.sessionId]).filter(([id]) => listed.includes(id)),
          ),
        };
      }
      if ('type' in item) {
        const { sessionId, runId, payload } = item;
        if (payload.type === 'native.progress') {
          progress = {
            ...progress,
            [sessionId]: { ...progress[sessionId], [payload.taskId]: payload },
          };
          continue;
        }
        if (!isFragment(payload)) continue;
        const last = open?.runId === runId ? open.payload : undefined;
        live[sessionId] =
          open && last && isFragment(last) && continues(last, payload)
            ? { ...open, payload: { ...payload, text: last.text + payload.text } }
            : { sessionId, runId, sequence: 0, createdAt: new Date().toISOString(), payload };
        moved = true;
        continue;
      }
      // Whatever the run records next comes after its unfinished output, which is recorded first.
      if (open?.runId === item.runId) {
        delete live[item.sessionId];
        moved = true;
      }
      const events = grouped.get(item.sessionId) ?? [];
      events.push(item);
      grouped.set(item.sessionId, events);
    }
    this.streamEvents = [];
    if (progress !== this.state.progress) this.update({ progress });
    if (moved) this.update({ live });
    for (const [id, events] of grouped) {
      const held = this.state.history[id];
      this.merge(id, events);
      // Once its page is in, the shown session's events follow what it holds without a gap.
      if (held && !held.loading && !held.needsReload)
        this.disk.write(id, events, [held.lastSequence, this.state.history[id]!.lastSequence]);
    }
  }
  private merge(
    sessionId: string,
    events: SessionEvent[],
    history?: HistoryState,
    replace = false,
  ) {
    const bySequence = new Map(
      (replace ? [] : (this.state.events[sessionId] ?? [])).map((event) => [event.sequence, event]),
    );
    for (const event of events) bySequence.set(event.sequence, event);
    const combined = [...bySequence.values()].sort((a, b) => a.sequence - b.sequence);
    const replay =
      !this.state.capabilities && (!this.state.account || accountReady(this.state.account))
        ? events.findLast((event) => event.payload.type === 'native.capabilities')?.payload
        : undefined;
    const previous = history ??
      this.state.history[sessionId] ?? {
        firstSequence: combined[0]?.sequence ?? 0,
        lastSequence: 0,
        hasEarlier: false,
        loading: false,
        loadingEarlier: false,
      };
    this.update({
      ...(replay?.type === 'native.capabilities' ? { capabilities: replay } : {}),
      events: {
        ...this.state.events,
        [sessionId]: combined,
      },
      history: {
        ...this.state.history,
        [sessionId]: {
          ...previous,
          lastSequence: Math.max(previous.lastSequence, combined.at(-1)?.sequence ?? 0),
        },
      },
    });
  }
  // A session's events as they are shown: what is recorded, then the output still arriving, where the event
  // that records it will be.
  shown(sessionId: string): SessionEvent[] {
    const recorded = this.state.events[sessionId] ?? [];
    const unfinished = this.state.live[sessionId];
    return unfinished
      ? [...recorded, { ...unfinished, sequence: (recorded.at(-1)?.sequence ?? 0) + 1 }]
      : recorded;
  }
  private load(sessionId: string) {
    const previous = this.state.history[sessionId];
    const afterSequence = previous?.needsReload ? 0 : (previous?.lastSequence ?? 0);
    this.update({
      history: {
        ...this.state.history,
        [sessionId]: {
          ...(previous ?? {
            firstSequence: 0,
            lastSequence: 0,
            hasEarlier: false,
            loadingEarlier: false,
          }),
          loading: true,
        },
      },
    });
    // The service checks that the history held still ends with the event it has there.
    const last = this.state.events[sessionId]?.at(-1);
    void this.request({
      type: 'session.subscribe',
      sessionId,
      afterSequence,
      ...(afterSequence && last?.sequence === afterSequence
        ? { afterCreatedAt: last.createdAt }
        : {}),
    }).catch((error: Error) => {
      if (error.name === 'AbortError' || this.state.selectedId !== sessionId) return;
      const history = this.state.history[sessionId];
      if (history)
        this.update({
          error: error.message,
          history: {
            ...this.state.history,
            [sessionId]: { ...history, loading: false, needsReload: true },
          },
        });
    });
  }
  async loadEarlier(sessionId: string) {
    const history = this.state.history[sessionId];
    if (!history?.hasEarlier || history.loadingEarlier || history.loading) return;
    this.update({
      history: { ...this.state.history, [sessionId]: { ...history, loadingEarlier: true } },
    });
    try {
      const before = history.firstSequence;
      const held = this.disk.ready ? await this.disk.earlier(sessionId, before) : null;
      if (held && 'events' in held) {
        const current = this.state.history[sessionId];
        if (current?.loadingEarlier && current.firstSequence === before)
          this.merge(sessionId, held.events, {
            ...current,
            firstSequence: held.events[0]!.sequence,
            hasEarlier: held.hasEarlier,
            loadingEarlier: false,
          });
        return;
      }
      await this.request({
        type: 'session.history',
        sessionId,
        beforeSequence: before,
        afterSequence: held?.after ?? 0,
      });
    } catch (error) {
      const current = this.state.history[sessionId];
      if (current)
        this.update({
          history: { ...this.state.history, [sessionId]: { ...current, loadingEarlier: false } },
        });
      throw error;
    }
  }
  // The pages of a session's history before `before`, newest first, for a reader that keeps what it reads itself,
  // such as an export: the disk's where it holds them, the service's for the rest, which go on disk as any page does.
  // None of it is shown, so a long history is read without the conversation being laid out again at every page.
  async *earlierPages(sessionId: string, before: number): AsyncGenerator<SessionEvent[]> {
    for (;;) {
      const held = this.disk.ready ? await this.disk.earlier(sessionId, before) : null;
      let page: { events: SessionEvent[]; hasEarlier: boolean } | undefined;
      if (held && 'events' in held) page = held;
      else {
        const after = held?.after ?? 0;
        await this.request(
          { type: 'session.history', sessionId, beforeSequence: before, afterSequence: after },
          (read) => {
            page = { events: read.events, hasEarlier: read.hasEarlier || !!after };
          },
        );
      }
      if (!page?.events.length) return;
      yield page.events;
      if (!page.hasEarlier) return;
      before = page.events[0]!.sequence;
    }
  }
  select(sessionId: string) {
    if (this.state.selectedId === sessionId && this.state.history[sessionId]?.loading) return;
    this.cancelHistory();
    this.flushStream();
    this.cacheOrder = [...this.cacheOrder.filter((id) => id !== sessionId), sessionId];
    const events = { ...this.state.events };
    const live = { ...this.state.live };
    const history = { ...this.state.history };
    const queues = { ...this.state.queues };
    while (this.cacheOrder.length > 4) {
      const evicted = this.cacheOrder.shift()!;
      delete events[evicted];
      delete live[evicted];
      delete history[evicted];
      delete queues[evicted];
    }
    this.update({ selectedId: sessionId, events, live, history, queues });
    this.present(sessionId);
  }
  // A session not in memory shows what is kept of it at once; the service is then asked for what came since.
  private present(sessionId: string) {
    if (this.state.history[sessionId] || !this.disk.ready) {
      if (this.state.status === 'connected') this.load(sessionId);
      return;
    }
    const reading: HistoryState = {
      firstSequence: 0,
      lastSequence: 0,
      hasEarlier: false,
      loading: true,
      loadingEarlier: false,
    };
    this.update({ history: { ...this.state.history, [sessionId]: reading } });
    const opening = this.disk.latest(sessionId).then((page) => {
      // Shown elsewhere, read again or loaded in the meantime: what the disk had is not wanted.
      if (this.state.history[sessionId] !== reading) return;
      if (page?.events.length)
        this.merge(
          sessionId,
          page.events,
          {
            firstSequence: page.events[0]!.sequence,
            lastSequence: page.events.at(-1)!.sequence,
            hasEarlier: page.hasEarlier,
            loading: false,
            loadingEarlier: false,
          },
          true,
        );
      else {
        const { [sessionId]: _none, ...history } = this.state.history;
        this.update({ history });
      }
      if (this.state.selectedId === sessionId && this.state.status === 'connected')
        this.load(sessionId);
    });
    this.opening.set(sessionId, opening);
    void opening.finally(() => {
      if (this.opening.get(sessionId) === opening) this.opening.delete(sessionId);
    });
  }
  // Read a session, or all of them, from the service again: what is kept of it goes, from disk and memory.
  resync(sessionId?: string) {
    this.flushStream();
    this.cancelHistory(sessionId);
    if (sessionId) this.disk.drop(sessionId);
    else this.disk.clear();
    const keep = <T>(map: Record<string, T>) =>
      sessionId ? Object.fromEntries(Object.entries(map).filter(([id]) => id !== sessionId)) : {};
    this.cacheOrder = sessionId ? this.cacheOrder.filter((id) => id !== sessionId) : [];
    this.update({
      events: keep(this.state.events),
      live: keep(this.state.live),
      history: keep(this.state.history),
    });
    const selected = this.state.selectedId;
    if (selected && (!sessionId || selected === sessionId)) this.select(selected);
  }

  // The user's answer to the forward Claude asked for; the request is gone from the window either way.
  answerForward(requestId: string, accepted: boolean) {
    if (this.state.forwardRequest?.requestId === requestId) this.update({ forwardRequest: null });
    if (this.socket?.readyState === WebSocket.OPEN)
      this.socket.send(JSON.stringify({ type: 'forward.answer', requestId, accepted }));
  }

  // A browser's user is still there; its login's idle time starts over.
  markActive() {
    if (!this.state.browser || this.socket?.readyState !== WebSocket.OPEN) return false;
    this.socket.send(JSON.stringify({ type: 'web.activity' }));
    return true;
  }

  // Data replies arrive just before their response frame.
  async fetch<T extends keyof Replies>(command: Extract<NewCommand, { type: T }>) {
    const response = await this.request(command);
    const result = this.results.get(response.requestId);
    this.results.delete(response.requestId);
    if (!result) throw new Error(t('connection:noData'));
    return result as Extract<ServerMessage, { type: Replies[T] }>;
  }
  async request(command: NewCommand, collect?: (page: HistoryPage) => void): Promise<Response> {
    if (this.state.status !== 'connected' || this.socket?.readyState !== WebSocket.OPEN)
      throw new Error(t('connection:notConnected'));
    const requestId = crypto.randomUUID();
    const done = new Promise<Response>((resolve, reject) => {
      const history = command.type === 'session.subscribe' || command.type === 'session.history';
      const expire = () => {
        this.pending.delete(requestId);
        this.results.delete(requestId);
        if (history)
          this.socket?.send(JSON.stringify({ type: 'session.history.cancel', requestId }));
        reject(new Error(history ? t('connection:historyStalled') : t('connection:timeout')));
      };
      const wait =
        history ||
        command.type === 'session.status' ||
        command.type === 'subagent.list' ||
        command.type === 'subagent.history' ||
        command.type.startsWith('account.') ||
        command.type.startsWith('service.')
          ? 30000
          : // A trial waits for the plugin's commands, which it lets run for a minute.
            command.type === 'plugin.try'
            ? 70000
            : 10000;
      const request = {
        resolve,
        reject,
        timer: setTimeout(expire, wait),
        type: command.type,
        command,
        collect,
        sessionId: history ? command.sessionId : undefined,
        renew: () => {
          clearTimeout(request.timer);
          request.timer = setTimeout(expire, wait);
        },
      };
      this.pending.set(requestId, request);
      this.socket!.send(JSON.stringify({ ...command, requestId }));
    });
    this.pending.get(requestId)!.done = done;
    return done;
  }
  async waitForHistory(sessionId: string) {
    const opening = this.opening.get(sessionId);
    if (opening) await opening;
    await Promise.all(
      [...this.pending.values()]
        .filter((request) => request.sessionId === sessionId)
        .map((request) => request.done),
    );
    if (this.state.selectedId !== sessionId) throw new Error(t('connection:switched'));
    if (this.state.history[sessionId]?.needsReload)
      throw new Error(t('connection:historyIncomplete'));
  }
  private cancelHistory(sessionId?: string) {
    for (const [requestId, request] of this.pending) {
      if (request.type !== 'session.subscribe' && request.type !== 'session.history') continue;
      if (sessionId && request.sessionId !== sessionId) continue;
      clearTimeout(request.timer);
      this.pending.delete(requestId);
      if (this.socket?.readyState === WebSocket.OPEN)
        this.socket.send(JSON.stringify({ type: 'session.history.cancel', requestId }));
      const id = request.sessionId!;
      const history = this.state.history[id];
      if (history)
        this.update({
          history: {
            ...this.state.history,
            [id]: {
              ...history,
              loading: false,
              loadingEarlier: false,
              ...(request.type === 'session.subscribe' ? { needsReload: true } : {}),
            },
          },
        });
      request.reject(
        Object.assign(new Error(t('connection:historyCancelled')), { name: 'AbortError' }),
      );
    }
  }
}
