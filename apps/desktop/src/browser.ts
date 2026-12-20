import { useSyncExternalStore } from 'react';
import type { SessionEvent } from '@cc-desk-tunnel/protocol';

// The built-in browser as the window's page sees it (see electron/browser.mjs): the pages are the main process's,
// and what is drawn here is their tabs, the controls around the page in view, and what Claude is doing there.
export type BrowserTab = {
  id: string;
  url: string;
  title: string;
  favicon: string | null;
  loading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  error: { code: number; description: string; url: string } | null;
  crashed: boolean;
  // Refused for a certificate the browser does not trust (`error`, as Chromium names it): whether the user may go on
  // past it, as a browser lets them (null while that is found out), or why not: `strict`, the site is to be reached
  // securely only (HSTS); `invalid`, an error no browser lets be gone past.
  certificate: {
    error: string;
    passable: boolean | null;
    why: 'strict' | 'invalid' | 'unavailable' | null;
  } | null;
  // How safe the connection of the page is, as a browser's address bar says: `plain` is not encrypted, `refused` is
  // warned of for its certificate, `passed` has a certificate not trusted that the user went on past.
  security: 'secure' | 'plain' | 'refused' | 'passed' | null;
  zoom: number;
  found: { current: number; total: number } | null;
  // Where the link under the pointer goes.
  target: string;
  // Claude is at work on this page at the moment.
  busy: boolean;
  // Claude has used the tab (opened it, or used it once let): the strip shows it among Claude's.
  claude: boolean;
  // The page's alert or confirm waiting for an answer, and the site of the frame that shows it (null for a page
  // that has none, such as a file's).
  dialog: { id: number; type: 'alert' | 'confirm'; message: string; site: string | null } | null;
};
// The certificate of a page, as the information on a page shows it (electron/browser-host.mjs).
export type BrowserCertificate = {
  subject: string;
  organization: string | null;
  issuer: string;
  issuerOrganization: string | null;
  validFrom: string;
  validTo: string;
  fingerprint: string;
  // The browser trusted it.
  trusted: boolean;
};
export type BrowserDownload = {
  id: string;
  name: string;
  path: string;
  url: string;
  received: number;
  total: number;
  state: 'progressing' | 'completed' | 'cancelled' | 'interrupted';
};
export type BrowserAccess = 'allow' | 'ask' | 'block';
// What the user has set for the browser (electron/browser-host.mjs has what holds until they do).
export type BrowserSettings = {
  searchEngine: string;
  // Open to Claude at all.
  agent: boolean;
  // Where a link of the conversation opens: the system's browser, or here. Pages on this computer apart.
  links: 'system' | 'inside';
  localLinks: 'system' | 'inside';
  // An element pointed out to Claude comes with its picture.
  pickPicture: boolean;
  downloadDir: string;
  downloadAsk: boolean;
  // Files Claude brings down from a page, and this computer's files it hands to one.
  agentDownloads: BrowserAccess;
  agentUploads: BrowserAccess;
  // Claude's code may reach the browser's insides: every site's cookies, its storage, its security switches.
  fullProtocol: boolean;
};
export type BrowserAction = 'navigate' | 'point' | 'click' | 'type' | 'read' | 'look' | 'run';
export type BrowserState = {
  tabs: BrowserTab[];
  active: string | null;
  downloads: BrowserDownload[];
  settings: BrowserSettings;
  // Open to Claude at all.
  enabled: boolean;
  agent: {
    // The tab Claude works on.
    tab: string | null;
    busy: boolean;
    action: { kind: BrowserAction; text: string; at: number } | null;
    // The user has taken the browser, and Claude's steps wait.
    takeover: boolean;
    // A step Claude asks the user to take.
    handoff: { id: string; text: string; tab: string } | null;
    // What Claude asks of the user: to be let into a site, to bring a file down, to hand one to a page.
    prompts: {
      id: string;
      kind: 'site' | 'download' | 'upload';
      // The site asked about (`file://` for the files of this computer, which are asked about each time).
      site?: string;
      host: string;
      names?: string[];
      at: number;
    }[];
  };
};
export type BrowserSite = {
  site: string;
  host: string;
  access: BrowserAccess | 'default';
  effective: BrowserAccess;
  cookies: number;
  // Signed in there, as far as its cookies tell.
  session: boolean;
  imported: { from: string; count: number; at: number } | null;
  usedAt: number | null;
  visitedAt: number | null;
};
export type BrowserSites = {
  default: 'allow' | 'ask';
  // Pages on this computer itself are Claude's to use without asking.
  local: boolean;
  sites: BrowserSite[];
};
// An element the user pointed at for Claude.
export type BrowserPick = {
  tab: string;
  url: string;
  title: string;
  selector: string;
  tag: string;
  role: string;
  label: string;
  html: string;
  picture: string | null;
};
export type BrowserAsk = 'address' | 'find' | 'show' | 'pick' | 'picker-cancel';

const api = () => window.desktop?.browser;
export const hasBrowser = () => !!api() && window.desktop?.boot.launcher !== true;
// One request to the browser, by name (the names are `calls` in electron/browser.mjs).
export const browserCall = <T = void>(method: string, ...args: unknown[]) =>
  api()!.call(method, ...args) as Promise<T>;

// The browser's state, kept up to date for the whole window by one subscription; null until it is first read,
// and where there is no browser. It is pushed many times a second while Claude works or a file comes down: what
// needs only a part of it reads that part (useBrowser), and is drawn again only when that part changes.
let current: BrowserState | null = null;
const listeners = new Set<() => void>();
let listening = false;
// Whether Claude's present work in the browser began after a pause (QUIET_MS), as against its next call of the
// same task: only then do the dots that say it is at work draw the eye (BusyDot), not at each call.
const QUIET_MS = 20_000;
let idleSince = 0;
let freshStart = false;
const told = (next: BrowserState) => {
  const was = !!current?.agent.busy;
  if (was && !next.agent.busy) idleSince = Date.now();
  if (!was && next.agent.busy) freshStart = Date.now() - idleSince >= QUIET_MS;
  current = next;
  for (const listener of listeners) listener();
};
const subscribe = (listener: () => void) => {
  if (!listening && hasBrowser()) {
    listening = true;
    api()!.onState((next) => told(next as BrowserState));
    void browserCall<BrowserState>('state').then(
      (first) => current ?? told(first),
      () => {},
    );
  }
  listeners.add(listener);
  return () => void listeners.delete(listener);
};
export const useBrowserState = (): BrowserState | null =>
  useSyncExternalStore(subscribe, () => current);
// A part of the state, compared by identity: a value (a flag, a string made of it), or a part as it was pushed.
export const useBrowser = <T>(select: (state: BrowserState | null) => T): T =>
  useSyncExternalStore(subscribe, () => select(current));
// The state as it is now, for what reads it at a moment (a click) rather than drawing it.
export const browserState = () => current;
// Told of each change of the state as it comes, for what acts on it rather than draws it.
export const onBrowserState = subscribe;
export const browserFreshStart = () => freshStart;

// The calls of a built-in browser among a session's events, and whether each has not ended yet: tools named
// `mcp__<computer>-browser__<tool>`, as the service names a computer's MCP servers (apps/server/src/mcp.ts). The
// name does not tell which computer's browser it is.
const BROWSER_TOOL = /^mcp__[a-z0-9-]+-browser__/;
export function browserCalls(events: readonly SessionEvent[]) {
  const ended = new Set<string>();
  const calls: { tool: string; run: string }[] = [];
  for (const { payload, runId } of events)
    if (payload.type === 'tool.result') ended.add(payload.toolId);
    else if (payload.type === 'tool.requested' && BROWSER_TOOL.test(payload.name))
      calls.push({ tool: payload.toolId, run: runId });
  return calls.map((call) => ({ ...call, running: !ended.has(call.tool) }));
}

export const hostOf = (url: string) => {
  try {
    return new URL(url).host || url;
  } catch {
    return url;
  }
};
export const siteOf = (url: string) => {
  try {
    const parsed = new URL(url);
    return /^https?:$/.test(parsed.protocol) ? parsed.origin : null;
  } catch {
    return null;
  }
};
// An address as the address bar shows it while it is not being edited: without what everyone takes for granted.
export const shownAddress = (url: string) =>
  url
    .replace(/^https:\/\/(www\.)?/, '')
    .replace(/^http:\/\/(?=localhost[:/]|127\.|\[::1\])/, '')
    .replace(/\/$/, '');
