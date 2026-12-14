// A Puppeteer connection to one page of the built-in browser, carried by Electron's `webContents.debugger`: the
// DevTools protocol reaches the page inside this process, and no debugging port is opened.
//
// Adapted from Puppeteer's ExtensionTransport (puppeteer-core/src/cdp/ExtensionTransport.ts, Copyright 2024
// Google Inc., Apache-2.0), which does the same over `chrome.debugger` in an extension: both debuggers are attached
// to one page and not to the browser, so the commands by which Puppeteer discovers the browser and its one tab are
// answered here.

const tabTarget = {
  targetId: 'tabTargetId',
  type: 'tab',
  title: 'tab',
  url: 'about:blank',
  attached: false,
  canAccessOpener: false,
};
const pageTarget = {
  targetId: 'pageTargetId',
  type: 'page',
  title: 'page',
  url: 'about:blank',
  attached: false,
  canAccessOpener: false,
};
const TAB_SESSION = 'tabTargetSessionId';
const KEPT_ON = new Set([
  'Network.disable',
  'Page.disable',
  'Runtime.disable',
  'Log.disable',
  'Performance.disable',
]);
const PAGE_SESSION = 'pageTargetSessionId';
// A frame or a worker of the page is held at its start until the debugger lets it run. Puppeteer does that for
// those it takes up; one it does not take up (the frame a PDF is drawn in, inside the viewer's own frame) would
// stay held, drawn as nothing, for as long as the page lives. Any still held after this long is let run.
const LET_RUN_AFTER_MS = 800;

export class DebuggerTransport {
  onmessage;
  onclose;
  #debugger;
  #intercept;
  #filter;
  #answer;
  #closed = false;
  // Further sessions on the page that code asked for (`page.createCDPSession()`). The debugger has one session
  // with the page: each of these is a name for it, with its own life in Puppeteer, so that ending one ends
  // only that one.
  #aliases = new Set();
  #aliasSerial = 0;
  // The sessions of frames and workers that were held at their start and that nothing has let run yet.
  #held = new Set();

  // `intercept(method, params)`, when given, sees each command to the page before it is sent: it may return a
  // promise the command waits for (the pointer is shown arriving before a click lands), or throw to refuse it (a
  // navigation to a site the user has not opened to Claude); the refusal is the command's error.
  // `filter(method, params)`, when given, sees each event of the page first and returns what is passed on.
  // `answer(method, params)`, when given, may answer a command itself, which is then not sent to the page: it
  // returns a promise of the result then, or of undefined to send it after all.
  constructor(contents, { intercept, filter, answer } = {}) {
    this.#debugger = contents.debugger;
    this.#intercept = intercept;
    this.#filter = filter;
    this.#answer = answer;
    if (!this.#debugger.isAttached()) this.#debugger.attach('1.3');
    this.#debugger.on('message', this.#onEvent);
    this.#debugger.on('detach', this.#onDetach);
  }

  #onEvent = (_event, method, given, sessionId) => {
    if (method === 'Target.attachedToTarget' && given?.waitingForDebugger && given.sessionId) {
      const held = given.sessionId;
      this.#held.add(held);
      setTimeout(() => {
        if (this.#closed || !this.#held.delete(held)) return;
        // Let run a second time, a frame only goes on running.
        this.#debugger.sendCommand('Runtime.runIfWaitingForDebugger', {}, held).catch(() => {});
      }, LET_RUN_AFTER_MS).unref?.();
    }
    if (method === 'Target.detachedFromTarget') this.#held.delete(given?.sessionId);
    const params = this.#filter ? this.#filter(method, given) : given;
    this.#dispatch({ sessionId: sessionId || PAGE_SESSION, method, params });
    // The page's events are every name's for it. Not the coming and going of its frames' and workers' own
    // sessions: Puppeteer makes a session of each as it is told of it, and told twice it makes a second in
    // the place of the first, to which the answers then go while the first one waits for them for ever
    // (and with it every frame of the page: none is read, no navigation is seen).
    if (!sessionId && !method.startsWith('Target.'))
      for (const alias of this.#aliases) this.#dispatch({ sessionId: alias, method, params });
  };

  // The page was closed, or the developer tools were opened on it: either ends the session.
  #onDetach = () => {
    if (this.#closed) return;
    this.#closed = true;
    this.#debugger.off('message', this.#onEvent);
    this.#debugger.off('detach', this.#onDetach);
    this.onclose?.();
  };

  // In a task of its own, as the other transports deliver.
  #dispatch(message) {
    setTimeout(() => {
      if (!this.#closed) this.onmessage?.(JSON.stringify(message));
    }, 0);
  }

  send(text) {
    const parsed = JSON.parse(text);
    const reply = (result) =>
      this.#dispatch({
        id: parsed.id,
        sessionId: parsed.sessionId,
        method: parsed.method,
        result,
      });
    const fail = (error) =>
      this.#dispatch({
        id: parsed.id,
        sessionId: parsed.sessionId,
        method: parsed.method,
        error: {
          code: error?.code,
          data: error?.data,
          message: error?.message ?? 'CDP error had no message',
        },
      });
    switch (parsed.method) {
      case 'Browser.getVersion':
        return reply({
          protocolVersion: '1.3',
          product: 'chrome',
          revision: 'unknown',
          userAgent: 'chrome',
          jsVersion: 'unknown',
        });
      case 'Target.getBrowserContexts':
        return reply({ browserContextIds: [] });
      case 'Target.setDiscoverTargets':
        this.#dispatch({ method: 'Target.targetCreated', params: { targetInfo: tabTarget } });
        this.#dispatch({ method: 'Target.targetCreated', params: { targetInfo: pageTarget } });
        return reply({});
      case 'Target.setAutoAttach':
        if (parsed.sessionId === TAB_SESSION) {
          this.#dispatch({
            method: 'Target.attachedToTarget',
            sessionId: TAB_SESSION,
            params: { targetInfo: pageTarget, sessionId: PAGE_SESSION },
          });
          return reply({});
        }
        if (!parsed.sessionId) {
          this.#dispatch({
            method: 'Target.attachedToTarget',
            params: { targetInfo: tabTarget, sessionId: TAB_SESSION },
          });
          return reply({});
        }
        break;
      case 'Target.attachToTarget':
        if (parsed.params?.targetId === pageTarget.targetId) {
          const alias = `${PAGE_SESSION}:${++this.#aliasSerial}`;
          this.#aliases.add(alias);
          this.#dispatch({
            method: 'Target.attachedToTarget',
            sessionId: TAB_SESSION,
            params: { targetInfo: pageTarget, sessionId: alias, waitingForDebugger: false },
          });
          return reply({ sessionId: alias });
        }
        if (parsed.params?.targetId === tabTarget.targetId)
          return reply({ sessionId: TAB_SESSION });
        break;
      case 'Target.detachFromTarget':
        if (this.#aliases.delete(parsed.params?.sessionId)) {
          this.#dispatch({
            method: 'Target.detachedFromTarget',
            sessionId: TAB_SESSION,
            params: { sessionId: parsed.params.sessionId, targetId: pageTarget.targetId },
          });
          return reply({});
        }
        break;
    }
    // A command sent without parameters has none: an object, so that `intercept` can fill in what it means.
    parsed.params ??= {};
    const alias = this.#aliases.has(parsed.sessionId);
    // What Puppeteer's own session on the page keeps on is not turned off from another name for it.
    if (alias && KEPT_ON.has(parsed.method)) return reply({});
    const sessionId = parsed.sessionId === PAGE_SESSION || alias ? undefined : parsed.sessionId;
    if (parsed.method === 'Runtime.runIfWaitingForDebugger') this.#held.delete(sessionId);
    const forward = () => {
      if (this.#closed) return fail(new Error('The page was closed'));
      this.#debugger.sendCommand(parsed.method, parsed.params, sessionId).then(reply, fail);
    };
    const send = () => {
      if (!this.#intercept) return forward();
      let held;
      try {
        held = this.#intercept(parsed.method, parsed.params);
      } catch (error) {
        return fail(error);
      }
      if (held && typeof held.then === 'function') held.then(forward, fail);
      else forward();
    };
    const own = this.#answer?.(parsed.method, parsed.params);
    if (!own) return send();
    own.then((result) => (result === undefined ? send() : reply(result)), fail);
  }

  close() {
    if (this.#closed) return;
    this.#closed = true;
    this.#debugger.off('message', this.#onEvent);
    this.#debugger.off('detach', this.#onDetach);
    try {
      if (this.#debugger.isAttached()) this.#debugger.detach();
    } catch {
      /* The page is gone already. */
    }
  }
}
