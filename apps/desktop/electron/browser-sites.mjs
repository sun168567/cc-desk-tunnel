// What Claude may use of the built-in browser, site by site, and what each site has kept here. A site is a scheme,
// host and port; the choice for one is `allow`, `ask` or `block`. The choices, and which sites' cookies were
// brought from another browser, are on this computer only.
//
// This is not the approval of what Claude does (that is Claude Code's own, tool call by tool call): it is which
// of this computer's sites, and so which of its sign-ins, are open to Claude at all.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const STORAGES = [
  'indexdb',
  'localstorage',
  'cachestorage',
  'serviceworkers',
  'websql',
  'filesystem',
];
const LOCAL_HOST = /^(localhost|127\.\d+\.\d+\.\d+|\[::1\]|[^.]+\.localhost)$/i;

export const hostOf = (site) => {
  try {
    // Files of this computer have no host: they are called what they are.
    return new URL(site).host || site;
  } catch {
    return site;
  }
};
// A page under development on this computer: Claude made it, or is asked to look at it.
export const isLocalSite = (site) => {
  try {
    return LOCAL_HOST.test(new URL(site).hostname) || site === 'file://';
  } catch {
    return false;
  }
};
// A site of the web, or the files of this computer; not one of the browser's own pages (see siteOf).
export const isWebSite = (site) => /^(https?:\/\/[^/]|file:\/\/$)/.test(String(site ?? ''));
// Whether a cookie kept for `domain` is sent to `host`.
export const cookieMatches = (domain, host) => {
  const bare = String(domain ?? '').replace(/^\./, '');
  return !!bare && (host === bare || host.endsWith(`.${bare}`));
};

export function createBrowserSites({ file, session, log = () => {}, askTimeoutMs = 45_000 }) {
  // `local`: whether pages on this computer itself are Claude's to use without asking.
  let store = { default: 'ask', local: true, sites: {}, imported: {}, used: {} };
  try {
    store = { ...store, ...JSON.parse(readFileSync(file, 'utf8')) };
  } catch {
    /* Nothing chosen yet. */
  }
  // Allowed for this run of the program only.
  const once = new Set();
  const pending = new Map();
  const listeners = new Set();
  let serial = 0;
  let saveTimer = null;

  function write() {
    try {
      mkdirSync(path.dirname(file), { recursive: true });
      const temporary = `${file}.${process.pid}.tmp`;
      writeFileSync(temporary, JSON.stringify(store, null, 2), { mode: 0o600 });
      renameSync(temporary, file);
    } catch (error) {
      log(`Could not save the browser's site choices: ${error.message}`);
    }
  }
  function save() {
    if (saveTimer) return;
    saveTimer = setTimeout(() => {
      saveTimer = null;
      write();
    }, 300);
  }
  function changed() {
    for (const listener of listeners) listener();
  }

  // What holds for a site now.
  function policy(site) {
    if (!site) return 'allow';
    // The browser's own pages (chrome:, devtools:, an extension's) are no one's site, and not Claude's to use.
    if (!isWebSite(site)) return 'block';
    const chosen = store.sites[site]?.access;
    // The files of this computer are not a site like others: Claude reads them here only when the user said so,
    // each time. Their "this time" lasts for the call of Claude's that asked (`endOnce`), and none is for always.
    if (site === 'file://') return chosen === 'block' ? 'block' : once.has(site) ? 'allow' : 'ask';
    if (chosen === 'allow' || chosen === 'block') return chosen;
    if (once.has(site)) return 'allow';
    if (chosen !== 'ask' && store.local !== false && isLocalSite(site)) return 'allow';
    return chosen ?? store.default;
  }
  const prompts = () =>
    [...pending.values()].map(({ id, site, at }) => ({ id, site, host: hostOf(site), at }));

  // Claude is about to use `site`. Resolves `allow`, `block`, or `deny` (not this time); `pending` when the
  // user has not answered in time, the question staying up for them: an answer given later holds for the next try.
  function request(site) {
    const current = policy(site);
    if (current !== 'ask') return Promise.resolve(current);
    let entry = [...pending.values()].find((item) => item.site === site);
    if (!entry) {
      entry = { id: `p${++serial}`, site, at: Date.now(), waiters: new Set() };
      pending.set(entry.id, entry);
      changed();
    }
    return new Promise((resolve) => {
      const waiter = (answer) => {
        clearTimeout(timer);
        resolve(answer);
      };
      const timer = setTimeout(() => {
        entry.waiters.delete(waiter);
        resolve('pending');
      }, askTimeoutMs);
      timer.unref?.();
      entry.waiters.add(waiter);
    });
  }
  // The user's answer: `once` for this run, `always`, `deny` for this request alone, or `block` from now on.
  function decide(id, answer) {
    const entry = pending.get(id);
    if (!entry) return;
    pending.delete(id);
    if (answer === 'once' || (answer === 'always' && entry.site === 'file://'))
      once.add(entry.site);
    else if (answer !== 'deny') set(entry.site, answer === 'always' ? 'allow' : 'block');
    const result = answer === 'block' || answer === 'deny' ? answer : 'allow';
    for (const waiter of entry.waiters) waiter(result);
    changed();
  }
  function set(site, access) {
    once.delete(site);
    if (access === 'default') delete store.sites[site];
    else store.sites[site] = { access, at: Date.now() };
    save();
    changed();
  }
  function setDefault(access) {
    store.default = access === 'allow' ? 'allow' : 'ask';
    save();
    changed();
  }
  function setLocal(allowed) {
    store.local = allowed !== false;
    save();
    changed();
  }
  // Claude's call that was let use the site "this time" has ended (for the files of this computer, whose "this
  // time" is no longer).
  function endOnce(site) {
    if (once.delete(site)) changed();
  }
  // Claude used the site just now.
  function used(site) {
    if (!site) return;
    store.used[site] = Date.now();
    save();
  }
  function noteImport(site, from, count) {
    store.imported[site] = { from, count, at: Date.now() };
    save();
    changed();
  }

  // Every site there is something to say of: a choice made, cookies kept, used by Claude.
  async function list(history = []) {
    const sites = new Map();
    const entry = (site) => {
      if (!sites.has(site))
        sites.set(site, {
          site,
          host: hostOf(site),
          access: store.sites[site]?.access ?? 'default',
          effective: policy(site),
          cookies: 0,
          session: false,
          imported: store.imported[site] ?? null,
          usedAt: store.used[site] ?? null,
          visitedAt: null,
        });
      return sites.get(site);
    };
    for (const site of Object.keys(store.sites)) entry(site);
    for (const site of Object.keys(store.used)) entry(site);
    for (const site of Object.keys(store.imported)) entry(site);
    for (const visit of history) {
      let site;
      try {
        site = new URL(visit.url).origin;
      } catch {
        continue;
      }
      const known = entry(site);
      known.visitedAt = Math.max(known.visitedAt ?? 0, visit.at ?? 0);
    }
    // The listed sites by each domain a cookie can be kept for that reaches them: the host and every domain above
    // it (cookieMatches), so that a cookie finds its sites at once.
    const under = new Map();
    const index = (item) => {
      let host;
      try {
        host = new URL(item.site).hostname;
      } catch {
        return;
      }
      for (let at = 0; at >= 0; at = host.indexOf('.', at) + 1 || -1) {
        const domain = host.slice(at);
        if (!under.has(domain)) under.set(domain, []);
        under.get(domain).push(item);
      }
    };
    for (const item of sites.values()) index(item);
    const cookies = await session.cookies.get({}).catch(() => []);
    for (const cookie of cookies) {
      const bare = String(cookie.domain ?? '').replace(/^\./, '');
      if (!bare) continue;
      // A cookie belongs to a domain, and so to each site listed under it; one of no listed site lists its own.
      let targets = under.get(bare);
      if (!targets) {
        const own = entry(`https://${bare}`);
        index(own);
        targets = [own];
      }
      for (const target of targets) {
        target.cookies += 1;
        // A cookie that is kept after the browser closes and is not for scripts to read is how a sign-in looks.
        if (cookie.httpOnly && !cookie.session) target.session = true;
      }
    }
    return {
      default: store.default,
      local: store.local !== false,
      sites: [...sites.values()].sort(
        (a, b) =>
          Math.max(b.usedAt ?? 0, b.visitedAt ?? 0) - Math.max(a.usedAt ?? 0, a.visitedAt ?? 0) ||
          a.host.localeCompare(b.host),
      ),
    };
  }

  // Forgets what a site has kept here: its cookies (those of its domain included, as they sign it in) and its
  // storage. The choice made for it stays.
  async function clearData(site) {
    const host = new URL(site).hostname;
    const cookies = await session.cookies.get({}).catch(() => []);
    let removed = 0;
    for (const cookie of cookies) {
      if (!cookieMatches(cookie.domain, host)) continue;
      const bare = cookie.domain.replace(/^\./, '');
      const url = `${cookie.secure ? 'https' : 'http'}://${bare}${cookie.path ?? '/'}`;
      await session.cookies.remove(url, cookie.name).catch(() => {});
      removed += 1;
    }
    await session.clearStorageData({ origin: site, storages: STORAGES }).catch(() => {});
    delete store.imported[site];
    save();
    changed();
    return removed;
  }
  async function clearAll() {
    await session.clearStorageData().catch(() => {});
    await session.clearCache().catch(() => {});
    store.imported = {};
    save();
    changed();
  }
  function forget(site) {
    delete store.sites[site];
    delete store.used[site];
    delete store.imported[site];
    once.delete(site);
    save();
    changed();
  }

  return {
    policy,
    request,
    decide,
    set,
    setDefault,
    setLocal,
    endOnce,
    used,
    noteImport,
    prompts,
    list,
    clearData,
    clearAll,
    forget,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    dispose() {
      if (saveTimer) {
        clearTimeout(saveTimer);
        write();
      }
      for (const entry of pending.values()) for (const waiter of entry.waiters) waiter('pending');
      pending.clear();
      listeners.clear();
    },
  };
}
