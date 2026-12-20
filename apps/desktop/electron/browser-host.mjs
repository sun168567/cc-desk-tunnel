// The built-in browser of a connection's window: its tabs, each a page of Electron's own Chromium, and where each
// is shown. The page of the tab in view lies over the place the window's side panel keeps for it; a page Claude is
// working on while it is out of view (the panel closed, another tab chosen, the window minimized or in the tray)
// is kept on an unseen window of its own, since Chromium draws no frames for a page that is not on a shown window,
// and a page without frames neither runs its animations nor loads what it loads lazily.
//
// Electron's classes are handed in (`electron`), so that this module loads in the bundle the package makes of the
// main process's modules as it does from source.
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { randomUUID, X509Certificate } from 'node:crypto';
import { isIP } from 'node:net';
import path from 'node:path';

const START = '';
const HISTORY_LIMIT = 800;
const FAVICON_LIMIT = 96 * 1024;
const STAGE_SIZE = { width: 1280, height: 800 };
// A page Claude has just used stays drawn a while: the next step usually follows at once. A download that starts
// in that while is counted as Claude's.
const WARM_MS = 20_000;
// How long the user's close of a tab waits for its page to answer whether it may be left.
const CLOSE_WAIT_MS = 2_000;
// The certificate errors a browser lets the user go on past, as Chrome does (content/browser/ssl/ssl_manager.cc):
// not a certificate revoked, malformed or otherwise invalid, nor any error on a site to be reached securely only
// (HSTS, `strictTransport`).
const PASSABLE = new Set([
  'net::ERR_CERT_COMMON_NAME_INVALID',
  'net::ERR_CERT_DATE_INVALID',
  'net::ERR_CERT_AUTHORITY_INVALID',
  'net::ERR_CERT_WEAK_SIGNATURE_ALGORITHM',
  'net::ERR_CERT_WEAK_KEY',
  'net::ERR_CERT_NAME_CONSTRAINT_VIOLATION',
  'net::ERR_CERT_VALIDITY_TOO_LONG',
  'net::ERR_CERTIFICATE_TRANSPARENCY_REQUIRED',
  'net::ERR_CERT_SYMANTEC_LEGACY',
]);
// How many hosts' certificates are kept for the page's information.
const CERTIFICATE_LIMIT = 200;
// This computer itself: a browser does not call a plain page of it unsafe.
const isLoopback = (host) =>
  host === 'localhost' ||
  host.endsWith('.localhost') ||
  (isIP(host) === 4 && host.startsWith('127.')) ||
  host === '[::1]';

// What a certificate says of itself, as a browser's information on a page shows it.
export function certificateFacts(pem) {
  const certificate = new X509Certificate(pem);
  const field = (text, name) => new RegExp(`^${name}=(.*)$`, 'm').exec(text)?.[1];
  return {
    subject: field(certificate.subject, 'CN') ?? field(certificate.subject, 'O') ?? '',
    organization: field(certificate.subject, 'O') ?? null,
    issuer: field(certificate.issuer, 'CN') ?? field(certificate.issuer, 'O') ?? '',
    issuerOrganization: field(certificate.issuer, 'O') ?? null,
    validFrom: new Date(certificate.validFrom).toISOString(),
    validTo: new Date(certificate.validTo).toISOString(),
    fingerprint: certificate.fingerprint256,
  };
}

export const searchEngines = {
  bing: 'https://www.bing.com/search?q=%s',
  google: 'https://www.google.com/search?q=%s',
  duckduckgo: 'https://duckduckgo.com/?q=%s',
  baidu: 'https://www.baidu.com/s?wd=%s',
};

// What was typed in the address bar: an address, or words to search for.
export function resolveInput(input, engine = 'bing') {
  const text = String(input ?? '').trim();
  if (!text) return START;
  if (/^(https?|file|about|view-source|data|blob):/i.test(text)) return text;
  const local = /^(localhost|\[[0-9a-f:]+\]|\d{1,3}(\.\d{1,3}){3})(:\d+)?([/?#].*)?$/i.test(text);
  if (local) return `http://${text}`;
  if (!/\s/.test(text) && /^[^/?#]+\.[a-z¡-￿]{2,}(:\d+)?([/?#].*)?$/i.test(text))
    return `https://${text}`;
  return (searchEngines[engine] ?? searchEngines.bing).replace('%s', encodeURIComponent(text));
}

// The site a page belongs to, as its permissions and its data are kept: scheme, host and port.
export function siteOf(url) {
  try {
    const text = String(url).trim();
    const parsed = new URL(text);
    const inner = () => text.slice(parsed.protocol.length);
    switch (parsed.protocol) {
      case 'http:':
      case 'https:':
        return parsed.origin;
      case 'file:':
        return 'file://';
      // A socket is of the site of the same host.
      case 'ws:':
      case 'wss:':
        return siteOf(`http${parsed.protocol === 'wss:' ? 's' : ''}:${inner()}`);
      // A page shown as its source, or a file a page made: of the site whose address they wrap.
      case 'view-source:':
      case 'blob:':
      case 'filesystem:':
        return siteOf(inner());
      // No site of their own: an empty page or one a page wrote is the page's that made it, a data: page has an
      // origin of its own that keeps nothing, and a javascript: address runs in the page already open.
      case 'about:':
      case 'data:':
      case 'javascript:':
        return null;
      // The browser's own pages (chrome:, devtools:, an extension's): named by their scheme, a site of no one's
      // that is not Claude's to use (browser-sites.mjs). So is vbscript:, which Chromium does not run.
      case 'vbscript:':
      default:
        return parsed.protocol;
    }
  } catch {
    /* Not an address. */
  }
  return null;
}

function readJson(file, fallback) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}
function writeJson(file, value) {
  mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.tmp`;
  writeFileSync(temporary, JSON.stringify(value, null, 2), { mode: 0o600 });
  renameSync(temporary, file);
}

export function createBrowserHost({
  electron,
  getWindow,
  partition,
  storeFile,
  log = () => {},
  words = (key) => key,
}) {
  const { WebContentsView, BaseWindow, session, Menu, clipboard, shell, app, dialog, net } =
    electron;
  const store = { tabs: [], active: null, history: [], settings: {}, ...readJson(storeFile, {}) };
  // What the user has set for the browser, with what holds until they do. `agentDownloads` and `agentUploads`:
  // whether Claude may bring files down from a page or hand this computer's files to one (`ask`, `allow`,
  // `block`). `fullProtocol`: whether Claude's code may reach the browser's insides (browser-agent.mjs).
  const settings = () => ({
    searchEngine: 'bing',
    agent: true,
    links: 'system',
    localLinks: 'system',
    pickPicture: true,
    downloadDir: '',
    downloadAsk: false,
    agentDownloads: 'ask',
    agentUploads: 'ask',
    fullProtocol: false,
    ...store.settings,
  });
  // Asked before Claude brings a file down, where the user has that asked: resolves whether it may.
  let downloadGate = async () => true;
  // Whether a page that asks to confirm leaving it is being left by Claude's step (browser-agent.mjs says, and
  // tells Claude): that one is left without asking.
  let leftByClaude = () => false;
  const listeners = new Set();
  const tabListeners = new Set();
  const tabs = [];
  let active = null;
  let serial = 0;
  let panel = { visible: false, x: 0, y: 0, width: 0, height: 0 };
  let frozen = false;
  let freezing = 0;
  let closed = false;
  // The program going away takes every page with it: that is not their tabs being closed.
  let quitting = false;
  app.once?.('before-quit', () => (quitting = true));
  let saveTimer = null;
  let stateTimer = null;
  let watched = null;
  const downloads = [];
  // Each exception belongs to an origin, certificate and error. The page keeps what it loaded
  // even when the user removes the exception in another tab.
  const passed = new Map();
  const browserSession = session.fromPartition(partition);
  // Chromium checks the certificate (-3 leaves its verdict alone). This hook only names a host,
  // not the port or the tab. Don't guess between different trusted certificates for one host.
  // For refused and excepted pages we have the exact certificate from certificate-error.
  const certificates = new Map();
  browserSession.setCertificateVerifyProc?.((request, callback) => {
    const { hostname, certificate, verificationResult } = request;
    if (verificationResult === 'net::OK' && certificate?.data) {
      const previous = certificates.get(hostname);
      certificates.delete(hostname);
      certificates.set(
        hostname,
        previous === undefined || previous === certificate.data ? certificate.data : null,
      );
      if (certificates.size > CERTIFICATE_LIMIT)
        certificates.delete(certificates.keys().next().value);
    }
    callback(-3);
  });

  // Chromium upgrades HSTS URLs before sending HTTP headers. Stop our own probes at that
  // boundary, even for hosts without a plain HTTP server. Only an observed plain request
  // permits an exception. A timeout, error or unrecognised redirect proves nothing.
  const probes = new Map();
  const probePath = `/.ccdt-${randomUUID()}/`;
  const requests = browserSession.webRequest;
  requests?.onBeforeSendHeaders({ urls: [`http://*${probePath}*`] }, ({ url }, cancel) => {
    cancel({ cancel: true });
    probes.get(url)?.(false);
  });
  function strictTransport(site) {
    const host = new URL(site).hostname;
    if (isIP(host.replace(/^\[|\]$/g, ''))) return Promise.resolve(false);
    if (!net?.request || !requests || closed) return Promise.resolve(null);
    const url = `http://${host}${probePath}${randomUUID()}`;
    return new Promise((resolve) => {
      let request;
      const done = (strict) => {
        if (!probes.delete(url)) return;
        clearTimeout(timer);
        resolve(strict);
        try {
          request?.abort();
        } catch {
          // The request has already ended.
        }
      };
      probes.set(url, done);
      const timer = setTimeout(() => done(null), 3000);
      try {
        request = net.request({
          url,
          method: 'HEAD',
          redirect: 'manual',
          session: browserSession,
          credentials: 'omit',
        });
        request.on('redirect', (_status, _method, _url, headers) =>
          done(/hsts/i.test(String(headers?.['non-authoritative-reason'] ?? '')) ? true : null),
        );
        request.on('response', () => done(null));
        request.on('error', () => done(null));
        request.end();
      } catch {
        done(null);
      }
    });
  }
  // How safe the connection of the tab's page is, as a browser's address bar says: `secure`, `plain` (not
  // encrypted), `refused` (warned of for its certificate), `passed` (its certificate is not trusted, and the user
  // went on all the same), or nothing to say.
  function securityOf(tab) {
    if (tab.certificate) return 'refused';
    if (tab.error) return null;
    const site = siteOf(tab.url);
    if (tab.url.startsWith('https:'))
      return tab.documentCertificate?.site === site && !tab.documentCertificate.trusted
        ? 'passed'
        : 'secure';
    if (tab.url.startsWith('http:')) return isLoopback(new URL(tab.url).hostname) ? null : 'plain';
    return null;
  }
  // A site asks for the camera, the microphone, the place, notifications: none is given yet. The clipboard a page
  // writes to on a click and the pointer lock of a game are a browser's ordinary manners.
  const granted = (permission) =>
    permission === 'clipboard-sanitized-write' || permission === 'pointerLock';
  browserSession.setPermissionRequestHandler((_contents, permission, callback) =>
    callback(granted(permission)),
  );
  // What a page finds when it looks before it asks (Notification.permission, navigator.permissions.query):
  // without a handler Electron answers every look with yes, and a notification shown on that is never asked.
  browserSession.setPermissionCheckHandler((_contents, permission) => granted(permission));
  // The session outlives this host (another is made on it after a sign-in that failed): what is added to it is
  // taken off in `dispose`. The permission handlers are replaced by the next host's, not added to.
  const onDownload = (event, item, contents) => {
    const { downloadDir, downloadAsk, agentDownloads } = settings();
    // A download that starts while Claude works the page is Claude's; so is one that starts while the page is still
    // kept warm after Claude's step (a site that makes the file first starts it seconds after the click), and one
    // in a tab opened meanwhile (see the window-open handler).
    const tab = tabs.find((one) => one.view?.webContents === contents);
    const byClaude = !!tab && (tab.busy > 0 || tab.warmUntil > Date.now());
    if (byClaude && agentDownloads === 'block') {
      event.preventDefault();
      for (const listener of tabListeners)
        listener({ type: 'download-refused', tab, name: item.getFilename() });
      return;
    }
    const folder = downloadDir && existsSync(downloadDir) ? downloadDir : app.getPath('downloads');
    const parsed = path.parse(item.getFilename() || 'download');
    const free = () => {
      let target = path.join(folder, parsed.base);
      for (let count = 1; count < 1000 && existsSync(target); count += 1)
        target = path.join(folder, `${parsed.name} (${count})${parsed.ext}`);
      return target;
    };
    let target = free();
    // A file the user is asked about is kept aside until they answer, and reaches their folder only if they
    // allow it: a small one has arrived whole before anyone could answer, whatever is done to the download.
    const held = byClaude && agentDownloads === 'ask';
    const aside = held
      ? path.join(mkdtempSync(path.join(app.getPath('temp'), 'browser-download-')), parsed.base)
      : null;
    // The user's own download may ask where to go; Claude's goes to the folder set.
    if (downloadAsk && !byClaude) item.setSaveDialogOptions({ defaultPath: target });
    else item.setSavePath(aside ?? target);
    const verdict = held
      ? downloadGate({ tab, name: parsed.base, url: item.getURL() }).then(
          (allowed) => allowed === true,
          () => false,
        )
      : Promise.resolve(true);
    if (held) {
      item.pause();
      void verdict.then((allowed) => (allowed ? item.resume() : item.cancel()));
    }
    const entry = {
      id: `d${++serial}`,
      name: path.basename(target),
      path: target,
      url: item.getURL(),
      received: 0,
      total: item.getTotalBytes(),
      state: 'progressing',
    };
    downloads.unshift(entry);
    downloads.length = Math.min(downloads.length, 30);
    item.on('updated', () => {
      entry.received = item.getReceivedBytes();
      entry.total = item.getTotalBytes();
      changed();
    });
    item.once('done', async (_done, ended) => {
      let state = ended;
      let saved = item.getSavePath();
      if (held) {
        const allowed = await verdict;
        if (!allowed) state = 'cancelled';
        else if (state === 'completed')
          try {
            target = free();
            try {
              renameSync(aside, target);
            } catch {
              // Another disk than the one temporary files are on.
              copyFileSync(aside, target);
            }
          } catch {
            state = 'interrupted';
          }
        saved = target;
        rmSync(path.dirname(aside), { recursive: true, force: true });
      }
      entry.state = state;
      if (saved) Object.assign(entry, { path: saved, name: path.basename(saved) });
      // Claude is told where its file went.
      if (byClaude)
        for (const listener of tabListeners)
          listener({ type: 'downloaded', tab, name: entry.name, file: entry.path, state });
      entry.received = item.getReceivedBytes();
      changed();
    });
    entry.cancel = () => item.cancel();
    changed();
  };
  browserSession.on('will-download', onDownload);

  const find = (id) => tabs.find((tab) => tab.id === id) ?? null;
  const activeTab = () => find(active);

  function publicTab(tab) {
    return {
      id: tab.id,
      url: tab.url,
      title: tab.title,
      favicon: tab.favicon,
      loading: tab.loading,
      canGoBack: tab.canGoBack,
      canGoForward: tab.canGoForward,
      error: tab.error,
      crashed: tab.crashed,
      // The page was refused for a certificate the browser does not trust: the error, and whether the user may go
      // on past it (null while that is being found out), or why not (`strict`: the site is to be reached securely
      // only; `invalid`: an error no browser lets be gone past; `unavailable`: a failed HSTS check).
      certificate: tab.certificate && {
        error: tab.certificate.error,
        passable: tab.certificate.passable,
        why: tab.certificate.why,
      },
      security: securityOf(tab),
      zoom: tab.zoom,
      found: tab.found,
      // Where the link under the pointer goes.
      target: tab.target,
      // Claude is at work on this page at the moment.
      busy: tab.busy > 0,
      // Claude has used the tab (browser-agent.mjs says when): it is shown among Claude's.
      claude: tab.claude,
      // The page's alert or confirm waiting for an answer, and the site of the frame that shows it.
      dialog: tab.dialog && {
        id: tab.dialog.id,
        type: tab.dialog.type,
        message: tab.dialog.message,
        site: tab.dialog.site,
      },
    };
  }
  function state() {
    return {
      tabs: tabs.map(publicTab),
      active,
      downloads: downloads.map(({ cancel: _cancel, ...entry }) => entry),
      settings: settings(),
    };
  }
  function changed() {
    if (closed || stateTimer) return;
    stateTimer = setTimeout(() => {
      stateTimer = null;
      const current = state();
      for (const listener of listeners) listener(current);
    }, 16);
  }
  function write() {
    store.tabs = tabs
      .filter((tab) => tab.url)
      .map((tab) => ({ url: tab.url, title: tab.title, favicon: tab.favicon }));
    store.active = tabs.filter((tab) => tab.url).findIndex((tab) => tab.id === active);
    try {
      writeJson(storeFile, store);
    } catch (error) {
      log(`Could not save the browser's tabs: ${error.message}`);
    }
  }
  function save() {
    if (closed || saveTimer) return;
    saveTimer = setTimeout(() => {
      saveTimer = null;
      write();
    }, 800);
  }

  function visited(tab) {
    if (!/^https?:/.test(tab.url)) return;
    const known = store.history.find((entry) => entry.url === tab.url);
    if (known) {
      known.title = tab.title || known.title;
      known.at = Date.now();
      known.count += 1;
    } else {
      store.history.push({ url: tab.url, title: tab.title, at: Date.now(), count: 1 });
      if (store.history.length > HISTORY_LIMIT) {
        store.history.sort((a, b) => b.at - a.at);
        store.history.length = HISTORY_LIMIT;
      }
    }
    save();
  }

  // A page Claude works on out of view is drawn on an unseen window of its own (two pages on one window would
  // lie one over the other, and the one beneath is not drawn). The window is shown, or Chromium would draw
  // nothing on it, and fully transparent; it takes neither the focus nor the pointer and is in no task list.
  function stageOf(tab) {
    if (tab.stage && !tab.stage.isDestroyed()) return tab.stage;
    // A window without a page of its own: it only holds the tab's.
    tab.stage = new BaseWindow({
      ...STAGE_SIZE,
      show: false,
      frame: false,
      skipTaskbar: true,
      focusable: false,
      opacity: 0,
      hasShadow: false,
      type: process.platform === 'win32' ? 'toolbar' : undefined,
    });
    tab.stage.setIgnoreMouseEvents(true);
    tab.stage.showInactive();
    return tab.stage;
  }
  const windowShows = () => {
    const window = getWindow();
    return !!window && !window.isDestroyed() && window.isVisible() && !window.isMinimized();
  };
  // Whether the user's own mouse is on the page. Chromium also names the link under the pointer Claude moves,
  // which is in the page alone.
  const mouseOver = (tab) => {
    if (tab.where !== 'window' || !windowShows()) return false;
    const point = electron.screen.getCursorScreenPoint();
    const origin = getWindow().getContentBounds();
    const box = tab.view.getBounds();
    const x = point.x - origin.x - box.x;
    const y = point.y - origin.y - box.y;
    return x >= 0 && y >= 0 && x < box.width && y < box.height;
  };
  const viewSize = () =>
    panel.width > 50 && panel.height > 50
      ? { width: Math.round(panel.width), height: Math.round(panel.height) }
      : STAGE_SIZE;

  function detach(tab) {
    if (tab.view && tab.where) {
      const holder = tab.where === 'window' ? getWindow() : tab.stage;
      if (holder && !holder.isDestroyed()) holder.contentView.removeChildView(tab.view);
    }
    tab.where = null;
    if (tab.stage && !tab.stage.isDestroyed()) tab.stage.destroy();
    tab.stage = null;
  }
  // Puts every page where it belongs now: in the window's panel, on its unseen window, or nowhere.
  function place() {
    if (closed) return;
    const window = getWindow();
    // The tab in view loads its page as soon as the panel shows it: one kept from the last run has none yet, and
    // its place would stay empty, with nothing to say a page is coming.
    const shownTab = activeTab();
    if (shownTab?.pending && panel.visible && !frozen && windowShows()) load(shownTab);
    for (const tab of tabs) {
      if (!tab.view) continue;
      const shown =
        tab.id === active && !!tab.url && panel.visible && !frozen && !tab.error && windowShows();
      const drawn = tab.busy > 0 || tab.kept > 0 || tab.warmUntil > Date.now();
      const wanted = shown ? 'window' : drawn ? 'stage' : null;
      if (wanted !== tab.where) {
        detach(tab);
        if (wanted === 'window') window.contentView.addChildView(tab.view);
        if (wanted === 'stage') stageOf(tab).contentView.addChildView(tab.view);
        tab.where = wanted;
      }
      if (wanted === 'window')
        tab.view.setBounds({
          x: Math.round(panel.x),
          y: Math.round(panel.y),
          width: Math.round(panel.width),
          height: Math.round(panel.height),
        });
      if (wanted === 'stage') {
        const size = viewSize();
        tab.stage.setContentSize(size.width, size.height);
        tab.view.setBounds({ x: 0, y: 0, ...size });
      }
    }
  }
  function watchWindow() {
    const window = getWindow();
    if (!window || window === watched) return;
    watched = window;
    for (const event of ['show', 'hide', 'minimize', 'restore']) window.on(event, place);
    window.once('closed', () => {
      if (watched === window) watched = null;
    });
  }
  // Chromium tells of a page's pictures only when they differ from the page before's: one site may go to
  // another with the same picture (the consoles of a cloud, all on one CDN), and nothing is told. So the picture
  // a tab has stays until it is told of others, and is taken away only when those cannot be had.
  async function loadFavicon(tab, urls) {
    const url = urls.find((item) => /^https?:|^data:image\//.test(item));
    // A picture that comes once the tab has gone to another site is that of the page left.
    const site = siteOf(tab.url);
    const request = Symbol();
    tab.faviconRequest = request;
    const shown = (favicon) => {
      if (tab.faviconRequest !== request || siteOf(tab.url) !== site) return;
      tab.favicon = favicon;
      changed();
      save();
    };
    if (!url) return shown(null);
    if (url.startsWith('data:')) return shown(url.length <= FAVICON_LIMIT * 1.4 ? url : null);
    try {
      const response = await browserSession.fetch(url, { signal: AbortSignal.timeout(8000) });
      const type = response.headers.get('content-type')?.split(';')[0] ?? '';
      const bytes = Buffer.from(await response.arrayBuffer());
      if (!response.ok || !type.startsWith('image/') || bytes.length > FAVICON_LIMIT)
        return shown(null);
      shown(`data:${type};base64,${bytes.toString('base64')}`);
    } catch {
      /* A page without a picture of its own shows the globe. */
      shown(null);
    }
  }

  const shortcut = (input, key, { shift = false, alt = false } = {}) =>
    input.type === 'keyDown' &&
    input.key.toLowerCase() === key &&
    (process.platform === 'darwin' ? input.meta : input.control) === !alt &&
    !!input.shift === shift &&
    !!input.alt === alt;

  // The page of a tab is made when the tab is first shown or used: a tab kept from the last run costs nothing
  // until then.
  // `given`: what Chromium made for a window a page opened (see the window-open handler below).
  function realize(tab, given) {
    if (tab.view) return tab.view;
    const webPreferences = {
      partition,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      spellcheck: false,
      // The browser's own PDF viewer, which is the one plugin there is: without it a PDF is an empty grey page.
      plugins: true,
    };
    const view = new WebContentsView(
      given ? { webContents: given.webContents, webPreferences } : { webPreferences },
    );
    view.setBackgroundColor('#ffffff');
    tab.view = view;
    const contents = view.webContents;
    const refresh = () => {
      if (contents.isDestroyed()) return;
      tab.canGoBack = contents.navigationHistory.canGoBack();
      tab.canGoForward = contents.navigationHistory.canGoForward();
      changed();
    };
    // A window a page opens is a tab, and it is the page Chromium made for it: what the opener sent along (a
    // form's fields, where it came from) arrives, and the two can talk to each other (window.opener, the
    // window object window.open returns), as a sign-in in a pop-up needs.
    contents.setWindowOpenHandler(({ url, disposition }) => {
      const empty = !url || url === 'about:blank';
      if (!empty && !/^https?:/.test(url)) {
        for (const listener of tabListeners) listener({ type: 'popup-refused', tab, url });
        return { action: 'deny' };
      }
      return {
        action: 'allow',
        // A tab does not close with the one it was opened from.
        outlivesOpener: true,
        createWindow: (made) => {
          const opened = adopt(empty ? 'about:blank' : url, made, {
            background: disposition === 'background-tab',
            after: tab.id,
          });
          // Opened while Claude's step is at work on the page, or just after: what comes of it is Claude's too.
          if (tab.busy > 0 || tab.warmUntil > Date.now()) {
            opened.warmUntil = Date.now() + WARM_MS;
            setTimeout(place, WARM_MS + 50).unref?.();
          }
          for (const listener of tabListeners) listener({ type: 'opened', tab: opened, from: tab });
          return opened.view.webContents;
        },
      };
    });
    contents.on('page-title-updated', (_event, title) => {
      tab.title = title;
      // The page was listed as been to before it had its title.
      const known = store.history.find((entry) => entry.url === tab.url);
      if (known) known.title = title;
      changed();
      save();
    });
    contents.on('page-favicon-updated', (_event, urls) => void loadFavicon(tab, urls));
    contents.on('did-start-loading', () => {
      tab.loading = true;
      changed();
    });
    contents.on('did-stop-loading', () => {
      tab.loading = false;
      refresh();
    });
    let navigation = 0;
    contents.on('did-start-navigation', (_event, url, inPlace, mainFrame) => {
      if (!mainFrame || inPlace) return;
      navigation++;
      tab.error = null;
      tab.certificate = null;
      tab.faviconRequest = null;
      tab.crashed = false;
      tab.found = null;
      tab.finding = null;
      place();
    });
    const navigated = (_event, url) => {
      // The empty page an empty tab is given so that it has a page at all (see `realize`).
      if (url === 'about:blank' && !tab.url) return;
      tab.url = url;
      tab.title = contents.getTitle() || url;
      // Going back from the first page of a tab that began empty does not lead to the empty page.
      const past = contents.navigationHistory;
      if (
        past.length() > 1 &&
        past.getActiveIndex() > 0 &&
        past.getEntryAtIndex(0)?.url === 'about:blank'
      )
        past.removeEntryAtIndex(0);
      refresh();
      visited(tab);
      for (const listener of tabListeners) listener({ type: 'navigated', tab });
    };
    // Turning warnings back on does not make a document already loaded over an exception secure.
    contents.on('did-navigate', (event, url) => {
      const site = siteOf(url);
      tab.documentCertificate = url.startsWith('https:')
        ? {
            site,
            trusted: !passed.has(site),
            pem: passed.get(site)?.pem ?? certificates.get(new URL(url).hostname),
          }
        : null;
      navigated(event, url);
    });
    contents.on('did-navigate-in-page', (event, url, mainFrame) => {
      if (mainFrame) navigated(event, url);
    });
    // Comes before `did-fail-load`: the page's own certificate is kept so that the error page can offer to go on,
    // where a browser would.
    contents.on('certificate-error', (event, url, error, certificate, callback, mainFrame) => {
      const site = siteOf(url);
      const key = `${certificate.fingerprint} ${error}`;
      const eligible =
        PASSABLE.has(error) && site?.startsWith('https:') && !!certificate.fingerprint;
      const exception = passed.get(site);
      const retry = eligible && exception?.key === key;
      const at = navigation;
      if (retry) event.preventDefault();
      else callback(false);
      if (!mainFrame && !retry) return;
      const warning = {
        site,
        key,
        pem: certificate.data,
        error,
        passable: eligible ? null : false,
        why: eligible ? null : 'invalid',
      };
      const refuse = () => {
        tab.certificate = warning;
        for (const listener of tabListeners) listener({ type: 'certificate', tab, error });
      };
      if (!retry) refuse();
      if (!eligible) return;
      // An HSTS policy may have arrived since an earlier exception. Check again, including
      // when another tab uses it. A stale result must never change a newer warning.
      void strictTransport(site).then((strict) => {
        if (retry) {
          const current = !closed && !contents.isDestroyed() && at === navigation;
          const allowed = current && strict === false && passed.get(site) === exception;
          if (!allowed && mainFrame && current) refuse();
          callback(allowed);
          if (allowed || !mainFrame || !current) return;
        }
        if (tab.certificate !== warning || closed) return;
        warning.passable = strict === false;
        warning.why = strict === null ? 'unavailable' : strict ? 'strict' : null;
        changed();
      });
    });
    contents.on('did-fail-load', (_event, code, description, url, mainFrame) => {
      // -3 is a load given up for another, as a click on a second link while the first loads.
      if (!mainFrame || code === -3) return;
      tab.error = { code, description, url };
      tab.url = url;
      tab.loading = false;
      place();
      changed();
    });
    contents.on('render-process-gone', () => {
      tab.crashed = true;
      tab.error = { code: 0, description: 'crashed', url: tab.url };
      place();
      changed();
    });
    contents.on('found-in-page', (_event, result) => {
      tab.found = { current: result.activeMatchOrdinal, total: result.matches };
      changed();
    });
    // The link under the user's mouse. Where Claude's pointer rests is not theirs to be told of.
    contents.on('update-target-url', (_event, url) => {
      if (!mouseOver(tab)) url = '';
      if (tab.target === url) return;
      tab.target = url;
      changed();
    });
    contents.on('zoom-changed', (_event, direction) => zoom(tab.id, direction === 'in' ? 1 : -1));
    contents.on('before-input-event', (event, input) => {
      const act = (run) => {
        event.preventDefault();
        run();
      };
      if (shortcut(input, 't')) act(() => select(open(START).id));
      else if (shortcut(input, 'w')) act(() => close(tab.id, { ask: true }));
      else if (shortcut(input, 'r') || input.key === 'F5') {
        if (input.type === 'keyDown') act(() => reload(tab.id));
      } else if (shortcut(input, 'l')) act(() => ask('address'));
      else if (shortcut(input, 'f')) act(() => ask('find'));
      else if (shortcut(input, '=') || shortcut(input, '+')) act(() => zoom(tab.id, 1));
      else if (shortcut(input, '-')) act(() => zoom(tab.id, -1));
      else if (shortcut(input, '0')) act(() => zoom(tab.id, 0));
      else if (shortcut(input, 'arrowleft', { alt: true })) act(() => back(tab.id));
      else if (shortcut(input, 'arrowright', { alt: true })) act(() => forward(tab.id));
      else if (input.type === 'keyDown' && input.key === 'Escape' && tab.picking)
        act(() => ask('picker-cancel'));
    });
    contents.on('context-menu', (_event, params) => pageMenu(tab, params));
    // A page that asks to confirm leaving it (a `beforeunload` handler that cancels: an editor with changes
    // not saved). Unanswered, Electron keeps the page and the navigation fails without a word; a browser asks.
    // The answer must be given before this returns, so the question is the system's own, waited for here.
    contents.on('will-prevent-unload', (event) => {
      // The user's close of the tab is theirs, whoever is at work on its page.
      if ((!tab.closing && leftByClaude(tab)) || confirmLeave(tab))
        return void event.preventDefault();
      // Staying: the tab stays, and the address bar shows the page that stays.
      clearTimeout(tab.closing);
      tab.closing = null;
      tab.url = contents.getURL() || tab.url;
      tab.title = contents.getTitle() || tab.title;
      tab.loading = false;
      changed();
    });
    // A page's alert or confirm is shown in its tab, over the page, as a browser shows it: not as a box of the
    // system's over the whole window, which is what Electron's own is (on its internal `-run-dialog`, taken over
    // here). The user answers it there, or Claude does (`answerDialog`). prompt() Electron does not have at all.
    contents.removeAllListeners('-run-dialog');
    contents.on('-run-dialog', ({ frame, dialogType, messageText }, callback) => {
      if (dialogType !== 'alert' && dialogType !== 'confirm') return void callback(false, '');
      let url = '';
      try {
        url = frame?.url ?? '';
      } catch {
        // The frame is gone.
      }
      tab.dialog = {
        id: ++tab.dialogs,
        type: dialogType,
        message: String(messageText ?? ''),
        site: siteOf(url || tab.url),
        answer: callback,
      };
      for (const waiter of tab.dialogWaiters.splice(0)) waiter();
      changed();
    });
    // The page went on without an answer: it was left, or closed.
    contents.on('-cancel-dialogs', () => {
      if (!tab.dialog) return;
      tab.dialog = null;
      changed();
    });
    contents.on('destroyed', () => {
      tab.view = null;
      tab.where = null;
      clearTimeout(tab.closing);
      // A page that closed itself (window.close(), as a sign-in window does when it is done), or that the user's
      // close was let go by: its tab goes.
      if ((given || tab.closing) && !closed && !quitting && tabs.includes(tab)) close(tab.id);
    });
    for (const listener of tabListeners) listener({ type: 'realized', tab });
    // Chromium starts a page's process with its first load, and a page without a process answers nothing that
    // Claude's session asks of it. So an empty tab loads the empty page (the window draws the start page in its
    // place meanwhile), and a tab kept from the last run loads its page here, whoever takes it up first: the
    // user by looking at it, or Claude.
    if (given) {
      // The page loads itself, from what opened it.
      tab.ready = Promise.resolve();
    } else if (!tab.url) tab.ready = contents.loadURL('about:blank').catch(() => {});
    else {
      tab.pending = false;
      tab.ready = new Promise((resolve) => {
        const timer = setTimeout(resolve, 8000);
        const done = () => {
          clearTimeout(timer);
          resolve();
        };
        contents.once('did-navigate', done);
        contents.once('did-fail-load', done);
        contents.once('destroyed', done);
      });
      void contents.loadURL(tab.url).catch(() => {});
    }
    return view;
  }

  // The page's own menu: what a browser offers on a right click, in the window's language.
  function pageMenu(tab, params) {
    const contents = tab.view.webContents;
    const items = [];
    if (params.linkURL) {
      items.push(
        {
          label: words('browser:page.openLink'),
          click: () => open(params.linkURL, { after: tab.id }),
        },
        {
          label: words('browser:page.copyLink'),
          click: () => clipboard.writeText(params.linkURL),
        },
        { type: 'separator' },
      );
    }
    if (params.mediaType === 'image' && params.srcURL) {
      items.push(
        {
          label: words('browser:page.copyImage'),
          click: () => contents.copyImageAt(params.x, params.y),
        },
        {
          label: words('browser:page.saveImage'),
          click: () => contents.downloadURL(params.srcURL),
        },
        { type: 'separator' },
      );
    }
    if (params.isEditable) {
      items.push(
        { role: 'cut', label: words('desktop:menu.cut'), enabled: params.editFlags.canCut },
        { role: 'copy', label: words('desktop:menu.copy'), enabled: params.editFlags.canCopy },
        { role: 'paste', label: words('desktop:menu.paste'), enabled: params.editFlags.canPaste },
        { role: 'selectAll', label: words('desktop:menu.selectAll') },
        { type: 'separator' },
      );
    } else if (params.selectionText) {
      items.push(
        { role: 'copy', label: words('desktop:menu.copy') },
        {
          label: words('browser:page.search'),
          click: () =>
            open(resolveInput(params.selectionText.slice(0, 200), settings().searchEngine), {
              after: tab.id,
            }),
        },
        { type: 'separator' },
      );
    }
    items.push(
      {
        label: words('browser:page.back'),
        enabled: tab.canGoBack,
        click: () => back(tab.id),
      },
      {
        label: words('browser:page.forward'),
        enabled: tab.canGoForward,
        click: () => forward(tab.id),
      },
      { label: words('browser:page.reload'), click: () => reload(tab.id) },
      { type: 'separator' },
      {
        label: words('browser:page.pick'),
        click: () => ask('pick', { x: params.x, y: params.y }),
      },
    );
    Menu.buildFromTemplate(items).popup({ window: getWindow() ?? undefined });
  }

  // The user is leaving a page that asks them to confirm it: leave, or stay, as a browser asks.
  function confirmLeave(tab) {
    const window = getWindow();
    if (!window || window.isDestroyed()) return true;
    let title = '';
    try {
      title = new URL(tab.url).host;
    } catch {
      /* Not an address. */
    }
    const buttons = [words('browser:leave.leave'), words('browser:leave.stay')];
    return (
      dialog.showMessageBoxSync(window, {
        type: 'question',
        title,
        message: words('browser:leave.message'),
        detail: words('browser:leave.detail'),
        buttons,
        defaultId: 0,
        cancelId: 1,
        noLink: true,
      }) === 0
    );
  }

  // What the page asks of the window's own controls, which the window alone draws: the address bar to take the
  // focus, the find bar to open.
  const askListeners = new Set();
  function ask(what, detail) {
    for (const listener of askListeners) listener(what, detail);
  }

  function addTab(url, saved = {}) {
    const tab = {
      id: `t${++serial}`,
      url,
      title: saved.title ?? '',
      favicon: saved.favicon ?? null,
      loading: false,
      canGoBack: false,
      canGoForward: false,
      error: null,
      crashed: false,
      zoom: 0,
      found: null,
      target: '',
      busy: 0,
      claude: false,
      dialog: null,
      // How many the page has shown: each is known by its number.
      dialogs: 0,
      dialogWaiters: [],
      kept: 0,
      warmUntil: 0,
      picking: false,
      view: null,
      where: null,
      stage: null,
      // A tab kept from the last run has its address and no page yet.
      pending: !!url,
    };
    return tab;
  }
  function load(tab) {
    if (!tab.url) return;
    tab.error = null;
    // Said at once (the tab's spinner, the bar's progress), before the page has started.
    tab.loading = true;
    changed();
    // A tab that has no page yet loads its address as the page is made.
    if (!tab.view) realize(tab);
    else void tab.view.webContents.loadURL(tab.url).catch(() => {});
  }
  function open(url = START, { background = false, after } = {}) {
    const tab = addTab(url);
    const index = after ? tabs.findIndex((item) => item.id === after) : -1;
    tabs.splice(index < 0 ? tabs.length : index + 1, 0, tab);
    if (!background || !active) select(tab.id);
    else if (url) load(tab);
    changed();
    save();
    return tab;
  }
  // The tab of a window a page opened.
  function adopt(url, made, { background = false, after } = {}) {
    const tab = addTab(url);
    tab.pending = false;
    const index = after ? tabs.findIndex((item) => item.id === after) : -1;
    tabs.splice(index < 0 ? tabs.length : index + 1, 0, tab);
    realize(tab, made);
    if (!background || !active) select(tab.id);
    changed();
    save();
    return tab;
  }
  function select(id) {
    const tab = find(id);
    if (!tab) return;
    active = id;
    if (tab.pending) load(tab);
    watchWindow();
    place();
    changed();
    save();
  }
  // `ask`: the user's close, as a browser closes a tab. The page is asked first (`beforeunload`), so one that asks
  // to confirm leaving it has the user asked (will-prevent-unload above); the tab goes when the page is gone, and
  // stays if they stay. Claude's close and the program's end do not ask.
  function close(id, { ask = false } = {}) {
    const index = tabs.findIndex((tab) => tab.id === id);
    if (index < 0) return;
    const contents = tabs[index].view?.webContents;
    if (ask && contents && !contents.isDestroyed()) {
      // Chromium goes on without a page that does not answer within a second, but not while a debugger is
      // attached to it (Claude's is, on each tab it has used): the page is not waited for longer than this.
      clearTimeout(tabs[index].closing);
      tabs[index].closing = setTimeout(() => {
        if (!contents.isDestroyed()) contents.close();
      }, CLOSE_WAIT_MS);
      return void contents.close({ waitForBeforeUnload: true });
    }
    const [tab] = tabs.splice(index, 1);
    for (const listener of tabListeners) listener({ type: 'closed', tab });
    detach(tab);
    if (tab.view && !tab.view.webContents.isDestroyed()) tab.view.webContents.close();
    if (active === id) {
      active = null;
      // The tab beside it in its group of the strip (the user's, or Claude's), or beside it at all.
      const kin = tabs.filter((one) => one.claude === tab.claude);
      const next =
        kin.find((one) => tabs.indexOf(one) >= index) ??
        kin.at(-1) ??
        tabs[Math.min(index, tabs.length - 1)];
      if (next) select(next.id);
    }
    place();
    changed();
    save();
  }
  function move(id, to) {
    const from = tabs.findIndex((tab) => tab.id === id);
    if (from < 0) return;
    const [tab] = tabs.splice(from, 1);
    tabs.splice(Math.max(0, Math.min(tabs.length, to)), 0, tab);
    changed();
    save();
  }
  function navigate(id, input) {
    const tab = find(id);
    if (!tab) return;
    const url = resolveInput(input, settings().searchEngine);
    if (!url) return;
    tab.url = url;
    tab.title = '';
    tab.loading = true;
    load(tab);
    place();
    changed();
  }
  const contentsOf = (id) => {
    const tab = find(id);
    return tab?.view && !tab.view.webContents.isDestroyed() ? tab.view.webContents : null;
  };
  function back(id) {
    const contents = contentsOf(id);
    if (contents?.navigationHistory.canGoBack()) contents.navigationHistory.goBack();
  }
  function forward(id) {
    const contents = contentsOf(id);
    if (contents?.navigationHistory.canGoForward()) contents.navigationHistory.goForward();
  }
  function reload(id) {
    const tab = find(id);
    if (!tab) return;
    if (tab.error || tab.crashed || !tab.view) return load(tab);
    tab.view.webContents.reload();
  }
  // The user's choice alone: Claude's tools have no way to it. Only where a browser would let them.
  function proceed(id) {
    const tab = find(id);
    const warning = tab?.certificate;
    if (!warning?.passable || !tab.error || siteOf(tab.url) !== warning.site) return;
    passed.set(warning.site, { key: warning.key, pem: warning.pem });
    load(tab);
  }
  // The warnings of the tab's site are on again: its certificate is refused as at first. The connections already
  // made to it went past the warning, and are closed, so that the next is checked afresh.
  async function warnAgain(id) {
    const tab = find(id);
    if (!tab) return;
    const site = siteOf(tab.url);
    passed.delete(site);
    await browserSession.closeAllConnections?.().catch?.(() => {});
    changed();
    reload(id);
  }
  // The certificate of the tab's page, as the information on a page shows it, and whether the browser trusted it.
  function certificateOf(id) {
    const tab = find(id);
    if (!tab?.url.startsWith('https:')) return null;
    const known = tab.certificate ?? tab.documentCertificate;
    if (known?.site !== siteOf(tab.url)) return null;
    if (!known?.pem) return null;
    try {
      return {
        ...certificateFacts(known.pem),
        trusted: known.trusted === true,
      };
    } catch {
      return null;
    }
  }
  function stop(id) {
    contentsOf(id)?.stop();
  }
  function zoom(id, direction) {
    const tab = find(id);
    const contents = contentsOf(id);
    if (!tab || !contents) return;
    tab.zoom = direction ? Math.max(-4, Math.min(6, tab.zoom + Math.sign(direction))) : 0;
    contents.setZoomLevel(tab.zoom * 0.5);
    changed();
  }
  // Words looked for in the page. Chromium counts and shows the matches of a search once it has been begun
  // (`findNext: true`, which begins one); the same words asked for again go on to the next match.
  function findInPage(id, text, { forward: onward = true } = {}) {
    const tab = find(id);
    const contents = contentsOf(id);
    if (!tab || !contents) return;
    if (!text) {
      contents.stopFindInPage('clearSelection');
      tab.finding = null;
      tab.found = null;
      return changed();
    }
    contents.findInPage(text, { forward: onward, findNext: tab.finding !== text });
    tab.finding = text;
  }

  // The panel says where its page goes, in the window's own pixels, and whether it is in view at all.
  function setPanel(next) {
    panel = { ...panel, ...next };
    watchWindow();
    place();
  }
  // The answer to a page's alert or confirm (`dialog`, its number), the user's or Claude's (`by`): false when it is
  // not open, answered already by the other of the two. Claude's can come before the dialog does here (the
  // protocol tells of it first), and waits a moment for it.
  async function answerDialog(id, dialog, accept, by) {
    const tab = find(id);
    if (!tab) return false;
    if (tab.dialogs < dialog)
      await new Promise((resolve) => {
        const arrived = () => {
          clearTimeout(timer);
          resolve();
        };
        const timer = setTimeout(() => {
          tab.dialogWaiters = tab.dialogWaiters.filter((waiter) => waiter !== arrived);
          resolve();
        }, 1000);
        tab.dialogWaiters.push(arrived);
      });
    const open = tab.dialog;
    if (open?.id !== dialog) return false;
    tab.dialog = null;
    open.answer(accept === true, '');
    for (const listener of tabListeners)
      listener({ type: 'dialog', tab, dialog: open, accept: accept === true, by });
    changed();
    return true;
  }
  // The number the dialog the protocol tells of now has here, or will have once it is here.
  const nextDialog = (id) => {
    const tab = find(id);
    return tab ? (tab.dialog?.id ?? tab.dialogs + 1) : 0;
  };
  // While something of the window lies over the page's place (a menu, a dialog), the page gives way to a picture
  // of itself the window draws there: a page is a view of its own above the window's, and nothing of the window
  // can be drawn over it.
  async function freeze(on) {
    // The latest word holds: the page is not given way to after it was let back while its picture was taken.
    const turn = ++freezing;
    if (!on) {
      frozen = false;
      place();
      return null;
    }
    const picture = await capture(active);
    if (turn !== freezing) return null;
    frozen = true;
    place();
    return picture;
  }
  // The page as a picture, drawn afresh; null when it has no page or nothing draws it.
  async function capture(id, { quality = 82 } = {}) {
    const tab = find(id);
    const contents = contentsOf(id);
    if (!tab || !contents || tab.error) return null;
    // A page put somewhere just now, or given another size, has yet to draw itself there.
    const live = tab.where === 'window';
    const release = hold(id, { quiet: true });
    try {
      // Its last picture may be of the size it had before: one of the shape it has now is waited for.
      const { width, height } = tab.view.getBounds();
      let image = null;
      for (let tries = 0; tries < (live ? 1 : 12); tries += 1) {
        if (!live) await new Promise((resolve) => setTimeout(resolve, 90));
        image = await Promise.race([
          contents.capturePage(),
          new Promise((resolve) => setTimeout(() => resolve(null), 4000)),
        ]);
        const size = image && !image.isEmpty() ? image.getSize() : null;
        if (size && Math.abs(size.width / size.height - width / height) < 0.03) break;
      }
      if (!image || image.isEmpty()) return null;
      return `data:image/jpeg;base64,${image.toJPEG(quality).toString('base64')}`;
    } catch {
      return null;
    } finally {
      release();
    }
  }

  // Who sees a tab's page: `live` in the window, `drawn` where the panel keeps its place while the window itself
  // is out of view, or nobody.
  function audience(id) {
    const tab = find(id);
    if (!tab || tab.id !== active || !panel.visible) return null;
    return tab.where === 'window' ? 'live' : 'drawn';
  }

  // Claude is at work on a tab's page from here until the release: the page is drawn the whole time, in view or
  // out of it, and the tab says so.
  // `quiet`: the page is only kept drawn (for a picture of it, or while the user points at something on it).
  function hold(id, { quiet = false } = {}) {
    const tab = find(id);
    if (!tab) return () => {};
    realize(tab);
    const count = quiet ? 'kept' : 'busy';
    tab[count] += 1;
    place();
    if (!quiet) changed();
    let released = false;
    return () => {
      if (released) return;
      released = true;
      tab[count] -= 1;
      if (!quiet) {
        tab.target = '';
        tab.warmUntil = Date.now() + WARM_MS;
        setTimeout(place, WARM_MS + 50).unref?.();
        changed();
      }
      place();
    };
  }

  // What the address bar offers for what has been typed so far: pages been to, the most used and latest first.
  function suggest(text, limit = 6) {
    const query = String(text ?? '')
      .trim()
      .toLowerCase();
    if (!query) return [];
    return store.history
      .filter(
        (entry) =>
          entry.url.toLowerCase().includes(query) || entry.title?.toLowerCase().includes(query),
      )
      .sort((a, b) => b.count - a.count || b.at - a.at)
      .slice(0, limit)
      .map(({ url, title }) => ({ url, title }));
  }
  // The start page's tiles: the sites been to most.
  function topSites(limit = 8) {
    const sites = new Map();
    for (const entry of store.history) {
      const site = siteOf(entry.url);
      if (!site) continue;
      const known = sites.get(site) ?? { url: site, title: '', count: 0, at: 0 };
      known.count += entry.count;
      if (entry.at > known.at) {
        known.at = entry.at;
        if (new URL(entry.url).pathname === '/') known.title = entry.title;
      }
      sites.set(site, known);
    }
    return [...sites.values()]
      .sort((a, b) => b.count - a.count || b.at - a.at)
      .slice(0, limit)
      .map(({ url, title }) => ({ url, title: title || new URL(url).hostname }));
  }
  function clearHistory(site) {
    store.history = site ? store.history.filter((entry) => siteOf(entry.url) !== site) : [];
    save();
  }
  function setSettings(values) {
    store.settings = { ...store.settings, ...values };
    save();
    changed();
  }

  // The tabs of the last run come back as they were, each page loaded when first looked at (the one in view
  // once the panel shows it: `place`) or taken up by Claude.
  for (const saved of Array.isArray(store.tabs) ? store.tabs.slice(0, 30) : [])
    if (typeof saved?.url === 'string' && /^https?:/.test(saved.url))
      tabs.push(addTab(saved.url, saved));
  if (tabs.length) active = (tabs[Number.isInteger(store.active) ? store.active : 0] ?? tabs[0]).id;

  return {
    session: browserSession,
    partition,
    state,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    // What becomes of the tabs, for whoever works on their pages: made, gone to another address, closed.
    onTab(listener) {
      tabListeners.add(listener);
      return () => tabListeners.delete(listener);
    },
    onAsk(listener) {
      askListeners.add(listener);
      return () => askListeners.delete(listener);
    },
    ask,
    tabs: () => tabs,
    find,
    activeTab,
    realize,
    contentsOf,
    open,
    select,
    close,
    move,
    navigate,
    back,
    forward,
    reload,
    proceed,
    warnAgain,
    certificateOf,
    stop,
    zoom,
    findInPage,
    setPanel,
    freeze,
    answerDialog,
    nextDialog,
    capture,
    audience,
    hold,
    suggest,
    topSites,
    clearHistory,
    history: () => store.history,
    settings,
    setSettings,
    changed,
    downloadDir: () => {
      const { downloadDir } = settings();
      return downloadDir && existsSync(downloadDir) ? downloadDir : app.getPath('downloads');
    },
    setDownloadGate(gate) {
      downloadGate = gate;
    },
    setLeftByClaude(test) {
      leftByClaude = test;
    },
    clearDownloads() {
      downloads.splice(
        0,
        downloads.length,
        ...downloads.filter((entry) => entry.state === 'progressing'),
      );
      changed();
    },
    cancelDownload(id) {
      downloads.find((entry) => entry.id === id)?.cancel?.();
    },
    showDownload(id) {
      const entry = downloads.find((item) => item.id === id);
      if (entry) shell.showItemInFolder(entry.path);
    },
    dispose() {
      browserSession.off('will-download', onDownload);
      if (saveTimer) write();
      closed = true;
      for (const done of probes.values()) done(null);
      requests?.onBeforeSendHeaders(null);
      clearTimeout(saveTimer);
      clearTimeout(stateTimer);
      for (const tab of tabs) {
        detach(tab);
        if (tab.view && !tab.view.webContents.isDestroyed()) tab.view.webContents.close();
      }
      listeners.clear();
      tabListeners.clear();
      askListeners.clear();
    },
  };
}
