import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createBrowserAgent, protocolAccess } from '../electron/browser-agent.mjs';
import { certificateFacts, createBrowserHost, siteOf } from '../electron/browser-host.mjs';
import { importCookies } from '../electron/browser-import.mjs';
import { createBrowserSites } from '../electron/browser-sites.mjs';
import { DebuggerTransport } from '../electron/browser-transport.mjs';
import { ca, defaultCertificate } from '../../server/test/fixtures/web-certificates.ts';

// The controls of the built-in browser where they can be held without a browser: what reaches the page's
// debugger, what the user's choices hold for. browser-guard.spec.ts tries them in the program itself.

test('a command sent without parameters is given an object, which what checks it may fill in', async () => {
  const wire = new EventEmitter();
  const sent = [];
  wire.isAttached = () => true;
  wire.attach = () => {};
  wire.detach = () => {};
  wire.sendCommand = async (method, params) => {
    sent.push({ method, params });
    return {};
  };
  const transport = new DebuggerTransport(
    { debugger: wire },
    {
      intercept: (method, params) => {
        if (method === 'Network.getCookies') params.urls = ['https://shop.test/'];
      },
    },
  );
  transport.onmessage = () => {};
  transport.send(JSON.stringify({ id: 1, method: 'Network.getCookies' }));
  await new Promise((done) => setTimeout(done, 20));
  assert.deepEqual(sent, [
    { method: 'Network.getCookies', params: { urls: ['https://shop.test/'] } },
  ]);
  transport.close();
});

const tempFile = (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ccdt-guard-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, 'sites.json');
};
const noSession = { cookies: { get: async () => [] } };

test('the files of this computer are let to Claude for the call that asked, and never for always', async (t) => {
  const sites = createBrowserSites({ file: tempFile(t), session: noSession, askTimeoutMs: 60 });
  t.after(() => sites.dispose());
  sites.setDefault('allow');
  assert.equal(sites.policy('file://'), 'ask');
  for (const answer of ['once', 'always']) {
    const asked = sites.request('file://');
    sites.decide(sites.prompts()[0].id, answer);
    assert.equal(await asked, 'allow', answer);
    assert.equal(sites.policy('file://'), 'allow', answer);
    // The call is over.
    sites.endOnce('file://');
    assert.equal(sites.policy('file://'), 'ask', answer);
  }
  // Nor by the list of sites.
  sites.set('file://', 'allow');
  assert.equal(sites.policy('file://'), 'ask');
  sites.set('file://', 'block');
  assert.equal(sites.policy('file://'), 'block');
  // Any other site's "this time" lasts for the run of the program.
  sites.setDefault('ask');
  const asked = sites.request('https://shop.test');
  sites.decide(sites.prompts()[0].id, 'once');
  await asked;
  sites.endOnce('file://');
  assert.equal(sites.policy('https://shop.test'), 'allow');
});

test('an address is of the site it shows: the source of a page, a file a page made; the browser’s own are no one’s', () => {
  const cases = [
    ['view-source:https://bank.test/account', 'https://bank.test'],
    ['VIEW-SOURCE:http://localhost:8080/', 'http://localhost:8080'],
    ['blob:https://bank.test/0f0e5d', 'https://bank.test'],
    ['blob:null/0f0e5d', null],
    ['filesystem:https://bank.test/temporary/a.txt', 'https://bank.test'],
    ['wss://bank.test/socket', 'https://bank.test'],
    ['ws://localhost:3000/', 'http://localhost:3000'],
    ['about:blank', null],
    ['about:srcdoc', null],
    ['data:text/html,<p>hi</p>', null],
    ['javascript:void(0)', null],
    ['chrome://gpu', 'chrome:'],
    ['devtools://devtools/bundled/inspector.html', 'devtools:'],
    ['file:///C:/notes.txt', 'file://'],
  ];
  for (const [url, site] of cases) assert.equal(siteOf(url), site, url);
});

test('the browser’s own pages are not Claude’s to use, whatever is set for sites', (t) => {
  const sites = createBrowserSites({ file: tempFile(t), session: noSession });
  t.after(() => sites.dispose());
  sites.setDefault('allow');
  assert.equal(sites.policy('chrome:'), 'block');
  sites.set('chrome:', 'allow');
  assert.equal(sites.policy('chrome:'), 'block');
  assert.equal(sites.policy('https://bank.test'), 'allow');
  assert.equal(sites.policy(null), 'allow');
});

// Electron's classes as far as browser-host.mjs uses them: one session, one window whose views are known.
function fakeElectron() {
  const session = new EventEmitter();
  session.setPermissionRequestHandler = () => {};
  session.setPermissionCheckHandler = () => {};
  const shown = new Set();
  const window = {
    isDestroyed: () => false,
    isVisible: () => true,
    isMinimized: () => false,
    on() {},
    once() {},
    contentView: {
      addChildView: (view) => shown.add(view),
      removeChildView: (view) => shown.delete(view),
    },
  };
  class WebContentsView {
    constructor() {
      const contents = new EventEmitter();
      Object.assign(contents, {
        setWindowOpenHandler() {},
        loadURL: async () => {},
        isDestroyed: () => false,
        getTitle: () => '',
        getURL: () => '',
        close() {},
        navigationHistory: { canGoBack: () => false, canGoForward: () => false },
        // A picture is a moment in coming.
        capturePage: () =>
          new Promise((done) =>
            setTimeout(
              () =>
                done({
                  isEmpty: () => false,
                  getSize: () => ({ width: 400, height: 300 }),
                  toJPEG: () => Buffer.from('picture'),
                }),
              50,
            ),
          ),
      });
      this.webContents = contents;
      this.bounds = { x: 0, y: 0, width: 400, height: 300 };
    }
    setBackgroundColor() {}
    setBounds(bounds) {
      this.bounds = bounds;
    }
    getBounds() {
      return this.bounds;
    }
  }
  return {
    session,
    window,
    shown,
    electron: {
      WebContentsView,
      BaseWindow: class {},
      session: { fromPartition: () => session },
      Menu: {},
      clipboard: {},
      shell: {},
      app: { once() {}, getPath: () => tmpdir() },
      dialog: {},
    },
  };
}
const makeHost = (t, fake) => {
  const dir = mkdtempSync(join(tmpdir(), 'ccdt-host-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return createBrowserHost({
    electron: fake.electron,
    getWindow: () => fake.window,
    partition: 'persist:test',
    storeFile: join(dir, 'tabs.json'),
  });
};

test('a browser made again on the same session leaves nothing of the one before on it', (t) => {
  const fake = fakeElectron();
  makeHost(t, fake).dispose();
  const again = makeHost(t, fake);
  assert.equal(fake.session.listenerCount('will-download'), 1);
  again.dispose();
  assert.equal(fake.session.listenerCount('will-download'), 0);
});

test('a page stopped on its way while Claude’s session on it fails to begin leaves no rejection unhandled', async (t) => {
  const contents = new EventEmitter();
  contents.debugger = Object.assign(new EventEmitter(), {
    isAttached: () => true,
    attach() {},
    detach() {},
    sendCommand: async () => ({}),
  });
  contents.isDestroyed = () => false;
  const tab = {
    id: 't1',
    url: 'https://open.test/',
    busy: 0,
    claude: false,
    ready: Promise.resolve(),
  };
  tab.view = { webContents: contents };
  const tabListeners = new Set();
  const host = {
    setDownloadGate() {},
    setLeftByClaude() {},
    onTab: (listener) => tabListeners.add(listener),
    settings: () => ({ agent: true }),
    find: (id) => (id === tab.id ? tab : null),
    activeTab: () => tab,
    tabs: () => [tab],
    select() {},
    realize() {},
    changed() {},
    contentsOf: () => contents,
    audience: () => null,
    hold: () => {
      tab.busy += 1;
      return () => (tab.busy -= 1);
    },
  };
  const sites = {
    subscribe() {},
    prompts: () => [],
    policy: (site) => (site === 'https://open.test' ? 'allow' : 'ask'),
    request: async (site) => (site === 'https://open.test' ? 'allow' : 'pending'),
    used() {},
    endOnce() {},
  };
  let fail;
  const agent = createBrowserAgent({
    host,
    sites,
    loadPuppeteer: () => new Promise((_resolve, reject) => (fail = reject)),
  });
  t.after(() => agent.dispose());
  for (const listener of tabListeners) listener({ type: 'realized', tab });
  const unhandled = [];
  const note = (error) => unhandled.push(error);
  process.on('unhandledRejection', note);
  t.after(() => process.off('unhandledRejection', note));
  const reading = agent.tools.snapshot({}).catch((error) => error);
  while (!fail) await new Promise((done) => setTimeout(done, 5));
  // The page sets out for a site not opened to Claude, while the session is still being made; then that fails.
  contents.emit('will-navigate', { preventDefault() {} }, 'https://elsewhere.test/', false, true);
  fail(new Error('the page went away'));
  assert.match(String(await reading), /the page went away/);
  await new Promise((done) => setTimeout(done, 50));
  assert.deepEqual(unhandled, []);
});

test('the list of sites finds each cookie its sites at once, however many there are', async (t) => {
  const hosts = Array.from({ length: 2000 }, (_item, index) => `www.site${index}.test`);
  const cookies = [
    ...hosts.flatMap((host, index) =>
      Array.from({ length: 10 }, (_item, count) => ({
        name: `c${count}`,
        domain: count % 2 ? `.site${index}.test` : host,
        httpOnly: count === 0,
        session: false,
      })),
    ),
    // Of a site not listed, and of a domain above two listed hosts.
    { name: 'own', domain: 'elsewhere.test', session: true },
    { name: 'shared', domain: '.shop.test', session: true },
  ];
  const sites = createBrowserSites({
    file: tempFile(t),
    session: { cookies: { get: async () => cookies } },
  });
  t.after(() => sites.dispose());
  const history = [
    ...hosts.map((host, at) => ({ url: `https://${host}/`, at })),
    { url: 'https://a.shop.test/', at: 1 },
    { url: 'http://b.shop.test:8080/x', at: 1 },
  ];
  const started = performance.now();
  const listed = await sites.list(history);
  const took = performance.now() - started;
  const of = (site) => listed.sites.find((entry) => entry.site === site);
  assert.equal(of('https://www.site7.test').cookies, 10);
  assert.equal(of('https://www.site7.test').session, true);
  assert.equal(of('https://elsewhere.test').cookies, 1);
  assert.equal(of('https://a.shop.test').cookies, 1);
  assert.equal(of('http://b.shop.test:8080').cookies, 1);
  assert.equal(of('https://shop.test'), undefined);
  // Each cookie against each site, as it was, took seconds here.
  assert.ok(took < 500, `took ${Math.round(took)} ms`);
});

test('a cancelled or lost page no longer has a question to answer', (t) => {
  const host = makeHost(t, fakeElectron());
  t.after(() => host.dispose());
  const tab = host.open('https://shop.test/');
  const contents = tab.view.webContents;
  for (const event of ['-cancel-dialogs', 'render-process-gone', 'destroyed']) {
    contents.emit('-run-dialog', { dialogType: 'confirm', messageText: 'Still here?' }, () =>
      assert.fail('late answer'),
    );
    const { id } = tab.dialog;
    contents.emit(event);
    assert.equal(tab.dialog, null);
    assert.equal(host.answerDialog(tab.id, id, true, 'user'), false);
  }
});

test('the page let back while its picture is still being taken stays in view', async (t) => {
  const fake = fakeElectron();
  const host = makeHost(t, fake);
  t.after(() => host.dispose());
  host.setPanel({ visible: true, x: 0, y: 0, width: 400, height: 300 });
  host.open('https://shop.test/');
  assert.equal(fake.shown.size, 1);
  // A menu opens over the page and closes before the picture of the page has come.
  const freezing = host.freeze(true);
  await host.freeze(false);
  await freezing;
  assert.equal(fake.shown.size, 1);
});

test('a tab gone to another site with the same picture keeps it; one whose picture cannot be had loses it', async (t) => {
  const fake = fakeElectron();
  fake.session.fetch = async (url) =>
    url.endsWith('/icon.ico')
      ? new Response(Buffer.from('icon'), { headers: { 'content-type': 'image/x-icon' } })
      : new Response('missing', { status: 404, headers: { 'content-type': 'text/html' } });
  const host = makeHost(t, fake);
  t.after(() => host.dispose());
  host.setPanel({ visible: true, x: 0, y: 0, width: 400, height: 300 });
  const tab = host.open('https://a.cloud.test/');
  const contents = tab.view.webContents;
  Object.assign(contents.navigationHistory, { length: () => 1, getActiveIndex: () => 0 });
  const told = async (urls) => {
    contents.emit('page-favicon-updated', {}, urls);
    await new Promise((done) => setTimeout(done, 20));
  };
  contents.emit('did-navigate', {}, 'https://a.cloud.test/');
  await told(['https://cdn.test/icon.ico']);
  const picture = tab.favicon;
  assert.match(picture, /^data:image\/x-icon;base64,/);
  // Chromium says nothing of the next page's pictures: they are the same.
  contents.emit('did-navigate', {}, 'https://b.cloud.test/');
  assert.equal(tab.favicon, picture);
  contents.emit('did-navigate', {}, 'https://plain.test/');
  await told(['https://plain.test/favicon.ico']);
  assert.equal(tab.favicon, null);
  // A slow response on the same site must not replace a newer icon.
  let finish;
  fake.session.fetch = () =>
    new Promise((resolve) => {
      finish = resolve;
    });
  contents.emit('page-favicon-updated', {}, ['https://plain.test/old.ico']);
  await told([picture]);
  finish(new Response('missing', { status: 404 }));
  await new Promise((done) => setImmediate(done));
  assert.equal(tab.favicon, picture);
});

test('sign-ins brought over for a host of plain http are listed under its http site', async () => {
  const session = { cookies: { set: async () => {}, flushStore: async () => {} } };
  const cookie = (domain, more) => ({
    name: 'sid',
    value: 's',
    domain,
    path: '/',
    session: true,
    ...more,
  });
  const result = await importCookies(
    session,
    [
      cookie('intranet.test', { secure: false, sourceScheme: 'NonSecure', sourcePort: 80 }),
      cookie('dev.test', { secure: false, sourceScheme: 'NonSecure', sourcePort: 3000 }),
      cookie('mixed.test', { secure: false, sourceScheme: 'NonSecure', sourcePort: 80 }),
      cookie('mixed.test', { secure: true, sourceScheme: 'Secure', sourcePort: 443 }),
      cookie('unknown.test', { secure: false }),
    ],
    ['intranet.test', 'dev.test', 'mixed.test', 'unknown.test'],
  );
  assert.deepEqual(
    result.hosts.map((entry) => entry.site),
    ['http://intranet.test', 'http://dev.test:3000', 'https://mixed.test', 'https://unknown.test'],
  );
});

test('the service workers of the browser are no page’s to list or work', () => {
  for (const method of [
    'ServiceWorker.enable',
    'ServiceWorker.unregister',
    'ServiceWorker.stopAllWorkers',
  ])
    assert.equal(protocolAccess(method), 'full', method);
});

// A page refused for its certificate, as Electron tells browser-host.mjs of it; says what was answered.
function certificateError(contents, url, error, pem = defaultCertificate.cert) {
  return new Promise((answer) =>
    contents.emit(
      'certificate-error',
      { preventDefault() {} },
      url,
      error,
      { fingerprint: 'sha256/test', data: pem },
      answer,
      true,
    ),
  );
}

// The browser checks HSTS before sending headers. A plain request must be cancelled there.
function plainRequests(fake, strict) {
  let before;
  fake.session.webRequest = {
    onBeforeSendHeaders: (_filter, listener) => {
      before = listener;
    },
  };
  fake.electron.net = {
    request: ({ url, credentials, method }) => {
      const request = new EventEmitter();
      request.abort = () => {};
      request.end = () =>
        queueMicrotask(() => {
          assert.equal(credentials, 'omit');
          assert.equal(method, 'HEAD');
          const host = new URL(url).hostname;
          if (strict.has(host))
            request.emit('redirect', 307, method, url.replace('http:', 'https:'), {
              'non-authoritative-reason': ['HSTS'],
            });
          else if (host === 'timeout.test') return;
          else if (host === 'unknown.test') request.emit('error', new Error('offline'));
          else before({ url }, (result) => assert.deepEqual(result, { cancel: true }));
        });
      return request;
    },
  };
}

test('a certificate warning is gone past only where a browser lets it, said in the address bar, and turned on again', async (t) => {
  const fake = fakeElectron();
  let closed = 0;
  let verify;
  fake.session.closeAllConnections = async () => void closed++;
  fake.session.setCertificateVerifyProc = (proc) => (verify = proc);
  const strict = new Set(['bank.test']);
  plainRequests(fake, strict);
  const host = makeHost(t, fake);
  t.after(() => host.dispose());
  host.setPanel({ visible: true, x: 0, y: 0, width: 400, height: 300 });
  const tab = host.open('https://router.test/');
  const contents = tab.view.webContents;
  Object.assign(contents.navigationHistory, { length: () => 1, getActiveIndex: () => 0 });
  let reloaded = 0;
  contents.reload = () => void reloaded++;
  const shown = () => host.state().tabs.find((item) => item.id === tab.id);
  const settled = () => new Promise((done) => setImmediate(done));
  const refused = async (url, error) => {
    contents.emit('did-start-navigation', {}, url, false, true);
    const answer = certificateError(contents, url, error);
    contents.emit('did-fail-load', {}, -202, error.slice(5), url, true);
    await settled();
    return answer;
  };

  // A device of the local network with a certificate of its own: the user may go on, and the bar says it is not safe.
  assert.equal(await refused('https://router.test/', 'net::ERR_CERT_AUTHORITY_INVALID'), false);
  assert.deepEqual(shown().certificate, {
    error: 'net::ERR_CERT_AUTHORITY_INVALID',
    passable: true,
    why: null,
  });
  assert.equal(shown().security, 'refused');
  host.proceed(tab.id);
  contents.emit('did-start-navigation', {}, 'https://router.test/', false, true);
  assert.equal(
    await certificateError(contents, 'https://router.test/', 'net::ERR_CERT_AUTHORITY_INVALID'),
    true,
  );
  contents.emit('did-navigate', {}, 'https://router.test/');
  assert.equal(shown().certificate, null);
  assert.equal(shown().security, 'passed');
  // The same certificate with a non-overridable error must be checked again.
  assert.equal(
    await certificateError(contents, 'https://router.test/', 'net::ERR_CERT_REVOKED'),
    false,
  );
  contents.emit('did-start-navigation', {}, 'https://router.test/', false, true);
  contents.emit('did-navigate', {}, 'https://router.test/');
  // A trusted certificate checked at another port does not replace the one this page showed.
  verify(
    {
      hostname: 'router.test',
      certificate: { data: ca },
      verificationResult: 'net::OK',
    },
    (result) => assert.equal(result, -3),
  );
  const facts = host.certificateOf(tab.id);
  assert.equal(facts.subject, 'CC Desk Tunnel TEST ONLY default');
  assert.equal(facts.trusted, false);
  // Turned on again: the connections that went past it are closed, and it is refused as at first.
  await host.warnAgain(tab.id);
  assert.equal(closed, 1);
  assert.equal(reloaded, 1);
  assert.equal(shown().security, 'passed');
  assert.equal(await refused('https://router.test/', 'net::ERR_CERT_AUTHORITY_INVALID'), false);

  // A cached exception is no use once the site has a strict policy.
  host.proceed(tab.id);
  strict.add('router.test');
  assert.equal(await refused('https://router.test/', 'net::ERR_CERT_AUTHORITY_INVALID'), false);
  assert.equal(shown().certificate.why, 'strict');
  // A failure to check does not give a page a way through.
  assert.equal(await refused('https://unknown.test/', 'net::ERR_CERT_AUTHORITY_INVALID'), false);
  assert.equal(shown().certificate.passable, false);
  assert.equal(shown().certificate.why, 'unavailable');

  // A site to be reached securely only, or an error no browser lets be gone past: no way on.
  contents.emit('did-start-navigation', {}, 'https://bank.test/', false, true);
  certificateError(contents, 'https://bank.test/', 'net::ERR_CERT_AUTHORITY_INVALID');
  assert.equal(shown().certificate.passable, null);
  await settled();
  assert.deepEqual(shown().certificate, {
    error: 'net::ERR_CERT_AUTHORITY_INVALID',
    passable: false,
    why: 'strict',
  });
  host.proceed(tab.id);
  assert.equal(
    await certificateError(contents, 'https://bank.test/', 'net::ERR_CERT_AUTHORITY_INVALID'),
    false,
  );
  assert.equal(await refused('https://old.test/', 'net::ERR_CERT_REVOKED'), false);
  assert.deepEqual(shown().certificate, {
    error: 'net::ERR_CERT_REVOKED',
    passable: false,
    why: 'invalid',
  });

  contents.emit('did-start-navigation', {}, 'https://router.test:8443/', false, true);
  contents.emit('did-navigate', {}, 'https://router.test:8443/');
  assert.equal(host.certificateOf(tab.id).trusted, true);
  assert.equal(host.certificateOf(tab.id).fingerprint, certificateFacts(ca).fingerprint);
  // A plain page is not safe; one of this computer is not called so.
  contents.emit('did-start-navigation', {}, 'http://shop.test/', false, true);
  contents.emit('did-navigate', {}, 'http://shop.test/');
  assert.equal(shown().security, 'plain');
  contents.emit('did-navigate', {}, 'http://127.example.test/');
  assert.equal(shown().security, 'plain');
  contents.emit('did-navigate', {}, 'http://localhost:3000/');
  assert.equal(shown().security, null);
});

test('an unanswered HSTS probe never offers to continue', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const fake = fakeElectron();
  plainRequests(fake, new Set());
  const host = makeHost(t, fake);
  t.after(() => host.dispose());
  host.setPanel({ visible: true, x: 0, y: 0, width: 400, height: 300 });
  const url = 'https://timeout.test/';
  const tab = host.open(url);
  const contents = tab.view.webContents;
  await certificateError(contents, url, 'net::ERR_CERT_AUTHORITY_INVALID');
  contents.emit('did-fail-load', {}, -202, 'ERR_CERT_AUTHORITY_INVALID', url, true);
  assert.equal(tab.certificate.passable, null);
  t.mock.timers.tick(3000);
  await Promise.resolve();
  assert.equal(tab.certificate.passable, false);
  assert.equal(tab.certificate.why, 'unavailable');
});

test('a certificate says whose it is, who vouched for it, until when, and its fingerprint', () => {
  const facts = certificateFacts(defaultCertificate.cert);
  assert.equal(facts.subject, 'CC Desk Tunnel TEST ONLY default');
  assert.equal(facts.validTo, '2120-01-01T00:00:00.000Z');
  assert.match(facts.fingerprint, /^([0-9A-F]{2}:){31}[0-9A-F]{2}$/);
});
