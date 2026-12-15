// The built-in browser of a connection's window, put together: the pages (browser-host.mjs), the user's choices
// about sites (browser-sites.mjs), Claude's hands (browser-agent.mjs) and the MCP server Claude reaches them by
// (browser-mcp.mjs); and what the window's own page may ask of them.
import path from 'node:path';
import { createBrowserAgent } from './browser-agent.mjs';
import { createBrowserHost, resolveInput, searchEngines, siteOf } from './browser-host.mjs';
import {
  browserSources,
  endpointOf,
  importCookies,
  readCookies,
  summarize,
} from './browser-import.mjs';
import { createBrowserMcp, frontMcpHub } from './browser-mcp.mjs';
import { createBrowserSites, hostOf, isLocalSite } from './browser-sites.mjs';

const ACCENT = { r: 217, g: 101, b: 43 };

// Run in the page on the element the user pointed at: what it is, in the words Claude can find it by again.
const describeElement = `function () {
  const element = this.nodeType === 1 ? this : this.parentElement;
  if (!element) return null;
  const escape = (value) => (window.CSS && CSS.escape ? CSS.escape(value) : value);
  const unique = (selector) => { try { return document.querySelectorAll(selector).length === 1; } catch { return false; } };
  const step = (node) => {
    const tag = node.localName;
    if (node.id && unique('#' + escape(node.id))) return { text: '#' + escape(node.id), done: true };
    for (const name of ['data-testid', 'data-test', 'name', 'aria-label']) {
      const value = node.getAttribute(name);
      if (value && value.length < 60) {
        const selector = tag + '[' + name + '=' + JSON.stringify(value) + ']';
        if (unique(selector)) return { text: selector, done: true };
      }
    }
    const classes = [...node.classList].filter((item) => /^[A-Za-z][\\w-]*$/.test(item) && item.length < 30).slice(0, 2);
    let text = tag + classes.map((item) => '.' + escape(item)).join('');
    const siblings = node.parentElement ? [...node.parentElement.children].filter((item) => item.localName === tag) : [];
    if (siblings.length > 1 && !(classes.length && node.parentElement.querySelectorAll(':scope > ' + text).length === 1))
      text = tag + ':nth-of-type(' + (siblings.indexOf(node) + 1) + ')';
    return { text, done: false };
  };
  const parts = [];
  for (let node = element; node && node.nodeType === 1 && node !== document.documentElement; node = node.parentElement) {
    const part = step(node);
    parts.unshift(part.text);
    if (part.done || unique(parts.join(' > '))) break;
    if (parts.length > 6) break;
  }
  const flat = (value) => String(value || '').replace(/\\s+/g, ' ').trim();
  const label = flat(element.getAttribute('aria-label') || element.getAttribute('alt') || element.getAttribute('title') || element.getAttribute('placeholder') || element.innerText || element.value);
  const box = element.getBoundingClientRect();
  return {
    selector: parts.join(' > '),
    tag: element.localName,
    role: element.getAttribute('role') || '',
    label: label.length > 120 ? label.slice(0, 119) + '…' : label,
    html: element.outerHTML.length > 400 ? element.outerHTML.slice(0, 399) + '…' : element.outerHTML,
    rect: { x: box.x, y: box.y, width: box.width, height: box.height },
  };
}`;

export function createBrowser({
  electron,
  getWindow,
  partition,
  directory,
  device,
  version,
  log = () => {},
  words = (key) => key,
  askWaitMs,
}) {
  const host = createBrowserHost({
    electron,
    getWindow,
    partition,
    storeFile: path.join(directory, 'tabs.json'),
    log,
    words,
  });
  const sites = createBrowserSites({
    file: path.join(directory, 'sites.json'),
    session: host.session,
    log,
  });
  const agent = createBrowserAgent({
    host,
    sites,
    nativeImage: electron.nativeImage,
    deviceName: device,
    askWaitMs,
    loadPuppeteer: () => import('puppeteer-core/lib/puppeteer/puppeteer-core-browser.js'),
    // A page's own alert or question, opened by what the user did there.
    askUser: async ({ type, message, url }) => {
      const window = getWindow();
      if (!window || window.isDestroyed()) return { accept: false };
      const buttons =
        type === 'alert'
          ? [words('browser:dialog.ok')]
          : [words('browser:dialog.ok'), words('common:cancel')];
      const { response } = await electron.dialog.showMessageBox(window, {
        type: 'none',
        title: hostOf(siteOf(url) ?? url),
        message: String(message).slice(0, 2000),
        buttons,
        defaultId: 0,
        cancelId: buttons.length - 1,
        noLink: true,
      });
      return { accept: response === 0 };
    },
  });
  const mcp = createBrowserMcp({ agent, device, version });

  // Open to Claude unless the user has closed it.
  const enabled = () => host.settings().agent !== false;
  const offerListeners = new Set();
  const fronts = new WeakMap();
  // The hub the execution channel is given: this browser in front of the configured servers.
  function front(hub) {
    if (!hub) return hub;
    if (!fronts.has(hub))
      fronts.set(
        hub,
        frontMcpHub(hub, {
          builtIn: () => (enabled() ? mcp : null),
          onChange: (listener) => {
            offerListeners.add(listener);
            return () => offerListeners.delete(listener);
          },
        }),
      );
    return fronts.get(hub);
  }

  const snapshot = () => ({ ...host.state(), agent: agent.state(), enabled: enabled() });
  const stateListeners = new Set();
  const push = () => {
    const value = snapshot();
    for (const listener of stateListeners) listener(value);
  };
  host.subscribe(push);
  agent.subscribe(push);

  // The user points at something on the page for Claude: the page's own inspector highlights what is under the
  // pointer, and the element clicked is described.
  let picking = null;
  async function pick(id) {
    cancelPick();
    const tab = host.find(id);
    const contents = host.contentsOf(id);
    if (!tab || !contents || tab.error) return null;
    const wire = contents.debugger;
    if (!wire.isAttached()) wire.attach('1.3');
    await wire.sendCommand('DOM.enable');
    await wire.sendCommand('Overlay.enable');
    await wire.sendCommand('Overlay.setInspectMode', {
      mode: 'searchForNode',
      highlightConfig: {
        showInfo: false,
        contentColor: { ...ACCENT, a: 0.16 },
        borderColor: { ...ACCENT, a: 0.95 },
        paddingColor: { ...ACCENT, a: 0.08 },
      },
    });
    tab.picking = true;
    contents.focus();
    const release = host.hold(tab.id, { quiet: true });
    // The page is itself again: nothing of the pointing is left drawn on it, and a click is a click.
    const restore = async () => {
      if (!wire.isAttached()) return;
      for (const [method, params] of [
        ['Overlay.setInspectMode', { mode: 'none' }],
        ['Overlay.hideHighlight'],
        ['Overlay.disable'],
      ])
        await wire.sendCommand(method, params).catch(() => {});
    };
    return new Promise((resolve) => {
      const finish = (value) => {
        if (picking?.finish !== finish) return;
        picking = null;
        tab.picking = false;
        wire.off('message', onMessage);
        void restore().finally(release);
        resolve(value);
      };
      const onMessage = async (_event, method, params) => {
        if (method !== 'Overlay.inspectNodeRequested') return;
        try {
          const { object } = await wire.sendCommand('DOM.resolveNode', {
            backendNodeId: params.backendNodeId,
          });
          const { result } = await wire.sendCommand('Runtime.callFunctionOn', {
            objectId: object.objectId,
            functionDeclaration: describeElement,
            returnByValue: true,
          });
          const found = result?.value;
          if (!found) return finish(null);
          // The picture is of the element as the page draws it, without the tint of the pointing or Claude's
          // pointer.
          await restore();
          const { rect } = found;
          let picture = null;
          if (rect.width > 2 && rect.height > 2) {
            const zoom = contents.getZoomFactor();
            const image = await agent
              .withoutPointer(tab.id, () =>
                contents.capturePage({
                  x: Math.max(0, Math.round(rect.x * zoom) - 6),
                  y: Math.max(0, Math.round(rect.y * zoom) - 6),
                  width: Math.round(Math.min(rect.width * zoom, 900)) + 12,
                  height: Math.round(Math.min(rect.height * zoom, 600)) + 12,
                }),
              )
              .catch(() => null);
            if (image && !image.isEmpty())
              picture = `data:image/png;base64,${image.toPNG().toString('base64')}`;
          }
          finish({ ...found, tab: tab.id, url: tab.url, title: tab.title, picture });
        } catch (error) {
          log(`Could not describe the element pointed at: ${error.message}`);
          finish(null);
        }
      };
      picking = { finish, tab };
      wire.on('message', onMessage);
    });
  }
  function cancelPick() {
    picking?.finish(null);
  }
  host.onTab(({ type, tab }) => {
    if (picking?.tab === tab && (type === 'closed' || type === 'navigated')) cancelPick();
  });

  // Sign-ins brought over from the user's own browser (browser-import.mjs). What was read from it is held here,
  // in memory, until the user has chosen the sites to keep or has turned away; the page is told only which
  // sites there are.
  let reading = null;
  let read = null;
  const forgetRead = () => {
    reading?.abort();
    reading = null;
    read = null;
  };

  // What the window's page may ask for, by name.
  const calls = {
    importSources: () =>
      browserSources().map(({ id, name, directory }) => ({
        id,
        name,
        on: !!endpointOf(directory),
      })),
    importRead: async (id) => {
      forgetRead();
      const source = browserSources().find((item) => item.id === id);
      if (!source) return { error: 'off' };
      const mine = (reading = new AbortController());
      try {
        const cookies = await readCookies(source.directory, { signal: mine.signal });
        if (reading !== mine) return { error: 'cancelled' };
        read = { from: source.name, cookies };
        return { sites: summarize(cookies) };
      } catch (error) {
        return { error: error?.reason ?? 'refused' };
      } finally {
        if (reading === mine) reading = null;
      }
    },
    importApply: async (chosen) => {
      if (!read) return { sites: [], hosts: [], failed: 0 };
      const { from, cookies } = read;
      read = null;
      const result = await importCookies(
        host.session,
        cookies,
        (Array.isArray(chosen) ? chosen : []).map(String),
      );
      for (const { site, count } of result.hosts) sites.noteImport(site, from, count);
      log(`Brought the sign-ins of ${result.sites.length} sites over from ${from}.`);
      return result;
    },
    importCancel: forgetRead,
    state: () => snapshot(),
    open: (input) => host.open(input ? resolveInput(input, host.settings().searchEngine) : '').id,
    select: (id) => host.select(String(id)),
    // A page opened from elsewhere in the window, which then turns to the browser.
    show: (url) => {
      if (url) host.open(String(url));
      host.ask('show');
    },
    close: (id) => host.close(String(id), { ask: true }),
    move: (id, to) => host.move(String(id), Number(to)),
    navigate: (id, input) => host.navigate(String(id), String(input ?? '')),
    back: (id) => host.back(String(id)),
    forward: (id) => host.forward(String(id)),
    reload: (id) => host.reload(String(id)),
    proceed: (id) => host.proceed(String(id)),
    warnAgain: (id) => host.warnAgain(String(id)),
    certificate: (id) => host.certificateOf(String(id)),
    stop: (id) => host.stop(String(id)),
    zoom: (id, direction) => host.zoom(String(id), Number(direction)),
    find: (id, text, options) => host.findInPage(String(id), String(text ?? ''), options ?? {}),
    panel: (rect) =>
      host.setPanel({
        visible: rect?.visible === true,
        x: Number(rect?.x) || 0,
        y: Number(rect?.y) || 0,
        width: Number(rect?.width) || 0,
        height: Number(rect?.height) || 0,
      }),
    freeze: (on) => host.freeze(on === true),
    capture: (id) => host.capture(String(id)),
    focus: (id) => host.contentsOf(String(id))?.focus(),
    suggest: (text) => host.suggest(text),
    topSites: () => host.topSites(),
    pick: (id) => pick(String(id)),
    cancelPick,
    takeover: (on) => agent.setTakeover(on === true),
    handoff: (id, answer) => agent.answerHandoff(String(id), answer === 'done' ? 'done' : 'cancel'),
    // The user's answer to what the panel asks: to a site, or (ids of `a…`) to a file going down or up.
    decide: (id, answer) =>
      String(id).startsWith('a')
        ? agent.answerAsk(String(id), answer === 'once')
        : sites.decide(String(id), ['once', 'always', 'block'].includes(answer) ? answer : 'deny'),
    sites: () => sites.list(host.history()),
    setSite: (site, access) => {
      const origin = siteOf(String(site));
      if (origin && ['allow', 'ask', 'block', 'default'].includes(access))
        sites.set(origin, access);
    },
    setDefault: (access) => sites.setDefault(access),
    setLocal: (allowed) => sites.setLocal(allowed === true),
    clearSite: async (site) => {
      const origin = siteOf(String(site));
      if (!origin) return 0;
      host.clearHistory(origin);
      return sites.clearData(origin);
    },
    forgetSite: async (site) => {
      const origin = siteOf(String(site));
      if (!origin) return;
      host.clearHistory(origin);
      await sites.clearData(origin);
      sites.forget(origin);
    },
    clearAll: async () => {
      host.clearHistory();
      await sites.clearAll();
    },
    // Everything the browser has kept of where the user has been: history, what sites stored, the cache (both
    // by `sites.clearAll`), the names and passwords given to sites that ask for them (HTTP authentication), the
    // list of downloads (the files themselves stay). The choices made for sites stay too.
    clearBrowsing: async () => {
      host.clearHistory();
      host.clearDownloads();
      await sites.clearAll();
      await host.session.clearAuthCache().catch(() => {});
    },
    clearHistory: () => host.clearHistory(),
    history: () =>
      [...host.history()]
        .sort((a, b) => b.at - a.at)
        .slice(0, 200)
        .map(({ url, title, at }) => ({ url, title, at })),
    settings: (values) => {
      const next = {};
      const choices = {
        searchEngine: Object.keys(searchEngines),
        links: ['system', 'inside'],
        localLinks: ['system', 'inside'],
        agentDownloads: ['ask', 'allow', 'block'],
        agentUploads: ['ask', 'allow', 'block'],
      };
      for (const [key, allowed] of Object.entries(choices))
        if (allowed.includes(values?.[key])) next[key] = values[key];
      for (const key of ['agent', 'pickPicture', 'downloadAsk', 'fullProtocol'])
        if (typeof values?.[key] === 'boolean') next[key] = values[key];
      if (values?.downloadDir === '') next.downloadDir = '';
      const before = enabled();
      host.setSettings(next);
      if (before === enabled()) return;
      for (const listener of offerListeners) listener();
      // Closed to Claude: nothing its code set on the pages keeps running.
      if (!enabled()) void agent.endSessions();
    },
    // Where downloads go: a folder the user picks.
    chooseDownloadDir: async () => {
      const chosen = await electron.dialog.showOpenDialog(getWindow(), {
        defaultPath: host.downloadDir(),
        properties: ['openDirectory', 'createDirectory'],
      });
      if (!chosen.canceled && chosen.filePaths[0])
        host.setSettings({ downloadDir: chosen.filePaths[0] });
      return host.downloadDir();
    },
    downloadDir: () => host.downloadDir(),
    download: (id, action) =>
      action === 'cancel' ? host.cancelDownload(String(id)) : host.showDownload(String(id)),
  };

  return {
    host,
    sites,
    agent,
    mcp,
    // The MCP server while the browser is open to Claude, and nothing while the user has closed it.
    offered: () => (enabled() ? mcp : null),
    front,
    snapshot,
    hostOf,
    // A link of the conversation the user clicked: opened here when they have chosen so for its kind (a page on
    // this computer, or the web). Says whether it was.
    openLink(url) {
      const site = siteOf(url);
      // Pages of the web and files; not the address of one shown as its source, nor the browser's own pages.
      if (!site || !/^(https?|file):/i.test(String(url))) return false;
      const { links, localLinks } = host.settings();
      if ((isLocalSite(site) ? localLinks : links) !== 'inside') return false;
      host.open(url);
      host.ask('show');
      return true;
    },
    call(method, args) {
      if (!Object.hasOwn(calls, method)) throw new Error(`Unknown browser call: ${method}`);
      return calls[method](...args);
    },
    onState(listener) {
      stateListeners.add(listener);
      return () => stateListeners.delete(listener);
    },
    async dispose() {
      forgetRead();
      cancelPick();
      stateListeners.clear();
      offerListeners.clear();
      await agent.dispose();
      sites.dispose();
      host.dispose();
    },
  };
}
