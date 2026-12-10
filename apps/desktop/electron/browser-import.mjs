// Bringing sign-ins over from the user's own browser, site by site. The cookies are asked of that browser itself,
// over the debugging connection it offers once its user has turned that on (chrome://inspect/#remote-debugging,
// Chrome 144 and later) and which it asks them to allow each time: its cookie file, which it encrypts against
// other programs, is not read. Only the cookies of the sites the user ticks are written here, and they stay on
// this computer.
import { existsSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { WebSocket } from 'ws';

// Where each browser keeps its profile, and so the file that says where its debugging connection is. Chrome
// alone for now: other Chromium browsers are added once their own switch for this has been seen to work.
export function browserSources({
  platform = process.platform,
  env = process.env,
  home = os.homedir(),
} = {}) {
  const local = env.LOCALAPPDATA ?? path.join(home, 'AppData', 'Local');
  const places =
    platform === 'win32'
      ? [['chrome', 'Chrome', path.join(local, 'Google', 'Chrome', 'User Data')]]
      : platform === 'darwin'
        ? [['chrome', 'Chrome', path.join(home, 'Library/Application Support/Google/Chrome')]]
        : [['chrome', 'Chrome', path.join(home, '.config/google-chrome')]];
  return places
    .filter(([, , directory]) => existsSync(directory))
    .map(([id, name, directory]) => ({ id, name, directory }));
}

// The browser writes this file while its debugging connection is open: the port, then the path.
export function endpointOf(directory) {
  try {
    const [port, route] = readFileSync(path.join(directory, 'DevToolsActivePort'), 'utf8')
      .split(/\r?\n/)
      .map((line) => line.trim());
    if (!/^\d+$/.test(port) || !route?.startsWith('/')) return null;
    return `ws://127.0.0.1:${port}${route}`;
  } catch {
    return null;
  }
}

// Every cookie the browser holds. Resolves once its user has allowed the connection; `off`, `refused` and
// `timeout` say why not.
export function readCookies(directory, { timeoutMs = 90_000, signal } = {}) {
  const endpoint = endpointOf(directory);
  if (!endpoint) return Promise.reject(Object.assign(new Error('off'), { reason: 'off' }));
  return new Promise((resolve, reject) => {
    // The browser answers the handshake only after its user has allowed it.
    const socket = new WebSocket(endpoint, {
      handshakeTimeout: timeoutMs,
      perMessageDeflate: false,
    });
    let settled = false;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      socket.terminate();
      if (error) reject(error);
      else resolve(value);
    };
    const fail = (reason) => finish(Object.assign(new Error(reason), { reason }));
    const abort = () => fail('cancelled');
    const timer = setTimeout(() => fail('timeout'), timeoutMs);
    signal?.addEventListener('abort', abort, { once: true });
    socket.on('open', () => socket.send(JSON.stringify({ id: 1, method: 'Storage.getCookies' })));
    socket.on('message', (data) => {
      let message;
      try {
        message = JSON.parse(String(data));
      } catch {
        return;
      }
      if (message.id !== 1) return;
      if (message.error) fail('refused');
      else finish(null, message.result?.cookies ?? []);
    });
    socket.on('unexpected-response', () => fail('refused'));
    socket.on('error', (error) => fail(error?.code === 'ECONNREFUSED' ? 'off' : 'refused'));
    socket.on('close', () => fail('refused'));
  });
}

// The site a cookie's domain belongs to, as a person names it: `mail.example.com` and `.example.com` are both
// example.com's. Without the list of public suffixes, the common two-part ones are told by their shape.
export function siteOfDomain(domain) {
  const host = String(domain ?? '')
    .replace(/^\./, '')
    .toLowerCase();
  if (!host || /^[\d.]+$/.test(host) || host.includes(':')) return host;
  const labels = host.split('.');
  if (labels.length <= 2) return host;
  const twoPart =
    labels.at(-1).length === 2 && /^(com|net|org|gov|edu|ac|co|or|ne|go)$/.test(labels.at(-2));
  return labels.slice(twoPart ? -3 : -2).join('.');
}

// What there is to bring over, a line a site: never the cookies themselves.
export function summarize(cookies) {
  const sites = new Map();
  for (const cookie of cookies) {
    if (cookie.partitionKey) continue;
    const site = siteOfDomain(cookie.domain);
    if (!site) continue;
    const entry = sites.get(site) ?? { site, count: 0, session: false };
    entry.count += 1;
    // Kept after the browser closes and hidden from scripts: how a sign-in looks.
    if (cookie.httpOnly && !cookie.session) entry.session = true;
    sites.set(site, entry);
  }
  return [...sites.values()].sort(
    (a, b) => Number(b.session) - Number(a.session) || a.site.localeCompare(b.site),
  );
}

const sameSite = { Strict: 'strict', Lax: 'lax', None: 'no_restriction' };

// Writes the cookies of the sites chosen into `session` (an Electron session). Those already past their time, and
// those tied to another site's page, are left.
export async function importCookies(session, cookies, chosen) {
  const wanted = new Set(chosen);
  const done = new Map();
  const hosts = new Map();
  let failed = 0;
  for (const cookie of cookies) {
    const site = siteOfDomain(cookie.domain);
    if (!wanted.has(site) || cookie.partitionKey) continue;
    const host = cookie.domain.replace(/^\./, '');
    const expires = Number(cookie.expires);
    if (!cookie.session && expires > 0 && expires * 1000 < Date.now()) continue;
    try {
      await session.cookies.set({
        url: `http${cookie.secure ? 's' : ''}://${host}${cookie.path || '/'}`,
        name: cookie.name,
        value: cookie.value,
        // A cookie for one host alone names no domain.
        ...(cookie.domain.startsWith('.') ? { domain: cookie.domain } : {}),
        path: cookie.path || '/',
        secure: !!cookie.secure,
        httpOnly: !!cookie.httpOnly,
        sameSite: sameSite[cookie.sameSite] ?? 'unspecified',
        ...(!cookie.session && expires > 0 ? { expirationDate: expires } : {}),
      });
      done.set(site, (done.get(site) ?? 0) + 1);
      const kept = hosts.get(host) ?? { count: 0, secure: false, plain: false };
      kept.count += 1;
      kept.secure ||= !!cookie.secure || cookie.sourceScheme === 'Secure';
      if (cookie.sourceScheme === 'NonSecure') {
        kept.plain = true;
        // Set by a page on a port of its own (a server under development): a site of its own here.
        if (cookie.sourcePort > 0 && cookie.sourcePort !== 80) kept.port ??= cookie.sourcePort;
      }
      hosts.set(host, kept);
    } catch {
      failed += 1;
    }
  }
  await session.cookies.flushStore().catch(() => {});
  return {
    sites: [...done].map(([site, count]) => ({ site, count })),
    // The hosts the cookies are kept for, and the site of each that the list of sites here goes by: an http one
    // where the cookies were set over plain http and none is for https alone.
    hosts: [...hosts].map(([host, { count, secure, plain, port }]) => ({
      host,
      count,
      site: plain && !secure ? `http://${host}${port ? `:${port}` : ''}` : `https://${host}`,
    })),
    failed,
  };
}
