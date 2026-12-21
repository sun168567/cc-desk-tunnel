// Claude's hands in the built-in browser. Each tab Claude works on has a Puppeteer session carried by the page's
// own debugger (browser-transport.mjs); what Claude asks for is a few tools over it (browser-mcp.mjs): open a
// page, read it as text, run a piece of Puppeteer code that does several steps at once, take a picture, hand a
// step to the user.
//
// The person and Claude share the pages. Claude's pointer is drawn on a page in view; a site Claude has not been
// let into is asked about in the panel; the user may take the browser over, and Claude waits.
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { existsSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { siteOf } from './browser-host.mjs';
import { hostOf, isWebSite } from './browser-sites.mjs';
import { coverageOf, inspectStyles, measure } from './browser-inspect.mjs';
import { AWAITED, REQUEST_WAIT_MS, createRecord } from './browser-record.mjs';
import {
  diffSnapshots,
  findInSnapshot,
  layOut,
  patternOf,
  renderSnapshot,
  sectionOf,
  withoutIcons,
} from './browser-snapshot.mjs';
import { createToolbox, explained, mockedSaid, pageError } from './browser-toolbox.mjs';
import { DebuggerTransport } from './browser-transport.mjs';

// Said to Claude as a tool's result, not a fault of the tool: the user has not allowed something, or is busy.
// A refusal of a command to the page (browser-transport.mjs) comes back through Puppeteer as its ProtocolError,
// which keeps the words (`originalMessage`) and nothing else of the error: the words are known again by
// `refusalOf`. The latest are kept.
const refusedWords = new Set();
export class BrowserRefusal extends Error {
  constructor(message) {
    super(message);
    this.name = 'BrowserRefusal';
    refusedWords.add(message);
    if (refusedWords.size > 200) refusedWords.delete(refusedWords.values().next().value);
  }
}
// The refusal an error is, or carries from the protocol layer; null for any other error.
export const refusalOf = (error) =>
  error instanceof BrowserRefusal
    ? error
    : typeof error?.originalMessage === 'string' && refusedWords.has(error.originalMessage)
      ? new BrowserRefusal(error.originalMessage)
      : null;

const ACTION_TIMEOUT_MS = 5_000;
const NAVIGATION_TIMEOUT_MS = 30_000;
const RUN_TIMEOUT_MS = 30_000;
// How much of the page comes with an error about it, at most.
const ERROR_PAGE_CHARS = 1200;
const RUN_TIMEOUT_MAX_MS = 180_000;
const TAKEOVER_WAIT_MS = 20_000;
// How long a tool may hold the browser before it is given up, so that a page that is stuck does not keep every
// later call waiting behind it.
const WORK_LIMIT_MS = 150_000;
// How long the frames of a page are waited for when it is read. One that never becomes ready (an ad's, most
// often) would keep the whole page waiting.
const LOAD_QUIET_MS = 1500;
// The most a step's wait for the page to settle takes after the step (settle): the load, the requests it set off
// (REQUEST_WAIT_MS of the record), the page's stillness.
const SETTLE_MS = 10_000;
// Elements that are controls by what they are, and those whose inside is part of them.
const HOLDER_TAGS = new Set(['A', 'BUTTON', 'LABEL', 'SUMMARY', 'SELECT']);
// Controls that are often an icon and nothing else, and the classes icons are drawn by.
const UNNAMED_ROLES = new Set(['button', 'link', 'menuitem', 'tab']);
// Fields whose value the tree reads from aria-valuenow before the field.
const RANGED = new Set(['spinbutton', 'slider']);
const ICON_CLASS =
  /^(?:fa[srlbd]?|bi|mdi|ti|ri|ion|pi|icon|ico|glyphicon|lucide|octicon|codicon|feather|anticon|el-icon|svg-icon)[-_][\w-]+$|[\w-]+[-_]icon$/i;
const ICON_SIZE = /[-_](?:fw|lg|sm|xs|xl|\d+x|spin|pulse|solid|regular|light|fill|outline)$/i;
const CONTROL_TAGS = new Set([
  ...HOLDER_TAGS,
  ...['INPUT', 'TEXTAREA', 'DETAILS', 'OPTION', 'IFRAME', 'AUDIO', 'VIDEO', 'BODY', 'HTML'],
]);
const ARRIVED = Symbol('arrived');
const FRAMES_WAIT_MS = 1500;
const FRAMES_WAIT_AGAIN_MS = 250;
const TREE_WAIT_MS = 15_000;
const DOWNLOAD_WAIT_MS = 60_000;
const EMULATED = [
  'device',
  'width',
  'height',
  'mobile',
  'touch',
  'scale',
  'colorScheme',
  'reducedMotion',
  'media',
  'network',
  'cpu',
  'userAgent',
  'timezone',
  'locale',
  'geolocation',
];
const NOT_YET = Symbol('not yet');
const soon = (promise, ms) => {
  promise.catch(() => {});
  let timer;
  return Promise.race([
    promise,
    new Promise((resolve) => (timer = setTimeout(() => resolve(NOT_YET), ms))),
  ]).finally(() => clearTimeout(timer));
};
const HANDOFF_WAIT_MS = 5 * 60_000;
const TEXT_LIMIT = 24_000;
const PICTURE_WIDTH = 1280;
const PICTURE_TALL = 6000;
const POINTER_WORLD = 9173;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// What Claude's code may ask of a page through the DevTools protocol. Everything that works, inspects or
// emulates the page it is on is open: this is the user's own browser, and what Claude may do in it is theirs to
// set. What reaches beyond the page (every site's cookies and storage, the browser's own switches, other
// targets) is closed until the user turns full protocol access on, for they chose site by site what Claude may
// use. Cookies are in between: those of a site the user has opened to Claude are open.
const OPEN_DOMAINS = new Set([
  'Accessibility',
  'Animation',
  'Audits',
  'CSS',
  'CacheStorage',
  'Console',
  'DOM',
  'DOMDebugger',
  'DOMSnapshot',
  'DOMStorage',
  'Debugger',
  'DeviceOrientation',
  'Emulation',
  'EventBreakpoints',
  'Fetch',
  'HeapProfiler',
  'IO',
  'IndexedDB',
  'Input',
  'Inspector',
  'LayerTree',
  'Log',
  'Media',
  'Memory',
  'Network',
  'Overlay',
  'Page',
  'Performance',
  'PerformanceTimeline',
  'Profiler',
  'Runtime',
  // Not ServiceWorker: it tells of, and acts on, the service workers of every site in the browser.
  'Target',
  'Tracing',
  'WebAudio',
  'WebAuthn',
  'WebMCP',
]);
const CLOSED_METHODS = new Set([
  'Network.clearBrowserCache',
  'Network.clearBrowserCookies',
  'Network.getAllCookies',
  'Page.setBypassCSP',
  'Page.setDownloadBehavior',
  // The other pages of the browser (the user's tabs on sites not opened to Claude, the app's own window): listing
  // them names them, attaching to one reads it. A page's own frames and workers are attached by themselves.
  'Target.attachToBrowserTarget',
  'Target.attachToTarget',
  'Target.createBrowserContext',
  'Target.createTarget',
  'Target.disposeBrowserContext',
  'Target.exposeDevToolsProtocol',
  'Target.getTargetInfo',
  'Target.getTargets',
  'Target.sendMessageToTarget',
  'Target.setRemoteLocations',
]);
// Open for the sites the user has opened to Claude (see `cookieSites`): cookies, and loading an address
// with the page's sign-in.
const SITE_METHODS = new Set([
  'Network.deleteCookies',
  'Network.getCookies',
  'Network.loadNetworkResource',
  'Network.setCookie',
  'Network.setCookies',
]);
export const protocolAccess = (method) =>
  SITE_METHODS.has(method)
    ? 'site'
    : OPEN_DOMAINS.has(String(method).split('.')[0]) && !CLOSED_METHODS.has(method)
      ? 'open'
      : 'full';
// The addresses whose cookies a command reads or writes; `pageUrl` where it names none.
export function cookieSites(method, params = {}, pageUrl = '') {
  const of = (item) =>
    item?.url || (item?.domain ? `https://${String(item.domain).replace(/^\./, '')}` : pageUrl);
  if (method === 'Network.getCookies') return params.urls?.length ? params.urls : [pageUrl];
  if (method === 'Network.loadNetworkResource') return [params.url ?? ''];
  if (method === 'Network.setCookies') return (params.cookies ?? []).map(of);
  return [of(params)];
}

// What does something to a page: while the user has the browser, none of it is done for Claude. (What keeps
// Puppeteer's session going still is.)
const ACTS =
  /^(Input\.|Runtime\.(evaluate|callFunctionOn|compileScript|runScript)$|Page\.(navigate|reload|navigateToHistoryEntry|setDocumentContent|close|bringToFront)$|DOM\.(set|remove|focus|move|copy|perform|undo|redo)|Emulation\.set|Network\.(setCookie|deleteCookies|emulate))/;

// The reference a node of the page is given, kept in `kept.refs` (reference → what is kept of the node) and
// `kept.ids` (the node's key → reference), so that an element keeps its reference from look to look. What is
// kept is what is asked of it later (its role, its name, the load it was given in, the way to its element),
// not the node, which holds the tree of its look. A page since left is not acted on by its references: those
// of an earlier load are let go once a node of another is given one. Of the rest, the latest given `most` are
// kept, so that a page that draws itself anew for hours does not grow them without end.
const REFS_KEPT = 10_000;
export function rememberRef(kept, node, load, next, most = REFS_KEPT) {
  if (!node.backendNodeId) return null;
  if (kept.refsLoad !== load) {
    for (const [ref, one] of kept.refs)
      if (one.load !== load) {
        kept.refs.delete(ref);
        kept.ids.delete(one.key);
      }
    kept.refsLoad = load;
  }
  const key = `${node.loaderId ?? ''}:${node.backendNodeId}`;
  let ref = kept.ids.get(key);
  if (!ref) {
    ref = next();
    kept.ids.set(key, ref);
  }
  // Last in the order, as the latest given.
  kept.refs.delete(ref);
  kept.refs.set(ref, {
    key,
    load,
    role: node.role,
    name: node.name,
    elementHandle: node.elementHandle,
  });
  for (const [old, one] of kept.refs) {
    if (kept.refs.size <= most) break;
    kept.refs.delete(old);
    kept.ids.delete(one.key);
  }
  return ref;
}

// The children of each node of a DOMSnapshot's tree, by index, worked out when first asked for.
function kidsOfSnapshot(nodes) {
  let kids = null;
  return (index) => {
    if (!kids) {
      kids = new Map();
      nodes.parentIndex.forEach((parent, child) => {
        if (parent < 0) return;
        if (!kids.has(parent)) kids.set(parent, []);
        kids.get(parent).push(child);
      });
    }
    return kids.get(index) ?? [];
  };
}

// Claude's arrow at rest leans this many degrees anticlockwise about its point, as pointers commonly do (upright,
// so wide an arrow looks stiff). The help's picture of it (help.css `.fig-browser-pointer svg`) leans as much.
const POINTER_TILT = 15;
// How it is seen to press: as a finger leans into a press, the arrow tips over its point, a little into the page,
// holds while the button is down, and once it is up springs back past where it rests, swings back, and settles.
// `down` is its pose while pressed (`right` for the right button: the other way), from `rest`, which has the same
// functions for the two to be eased between; `in` is how it goes down, `out` how it comes back (a damped spring).
const POINTER_PRESS = {
  rest: `rotate(${-POINTER_TILT}deg) perspective(50px) rotate3d(-.92,.39,0,0deg) translate(0,0)`,
  down: `rotate(${-POINTER_TILT - 16}deg) perspective(50px) rotate3d(-.92,.39,0,20deg) translate(0,1.5px)`,
  right: `rotate(${16 - POINTER_TILT}deg) perspective(50px) rotate3d(-.92,.39,0,20deg) translate(0,1.5px)`,
  in: '.12s cubic-bezier(.2,.7,.3,1)',
  out: '.7s linear(0,.087,.306,.59,.877,1.118,1.283,1.363,1.364,1.304,1.207,1.098,.998,.921,.876,.861,.873,.904,.943,.983,1.016,1.039,1.05,1.05,1.042,1.029,1.014,1,.989,.983,1)',
};

// Drawn in a world of its own in the page, where the page's scripts do not see it: Claude's pointer, which
// travels to where Claude is about to click and is seen to press there. The arrow is wide and rounded, Claude's
// colour edged in white with a soft shadow, to be seen on dark pages as on light ones; its point is the point
// clicked. A press tips it over its point (POINTER_PRESS), holds it while the button is down (a drag) and lets it
// spring back once the button is up; its shadow draws in as it nears the page. A thin ring spreads from the
// point, dashed for the right button, which also tips the arrow the other way. Between Claude's steps it rests
// where it last was, as a mouse pointer does, and the next step sets out from there: dimmed, so that it does not
// look at work, and without its name, which would lie over what the user reads. It never takes a click of the
// user's (`pointer-events: none`).
const pointerScript = (label, colour) => `(() => {
  if (window.__ccdtPointer) return;
  const host = document.createElement('div');
  host.setAttribute('aria-hidden', 'true');
  host.style.cssText = 'all:initial;position:fixed;left:0;top:0;width:0;height:0;z-index:2147483647;pointer-events:none';
  const root = host.attachShadow({ mode: 'closed' });
  root.innerHTML = \`<style>
    .p{position:fixed;left:0;top:0;opacity:0;will-change:transform;filter:drop-shadow(0 2px 3px rgba(0,0,0,.3));transition:transform var(--t,.18s) cubic-bezier(.2,.8,.2,1),opacity .25s,filter ${POINTER_PRESS.out}}
    .p.on{opacity:1}
    .p.on.rest{opacity:.8}
    .p.down{filter:drop-shadow(0 .5px 1px rgba(0,0,0,.4));transition:transform var(--t,.18s) cubic-bezier(.2,.8,.2,1),opacity .25s,filter ${POINTER_PRESS.in}}
    .a{display:block;margin:-3px 0 0 -3px;transform-origin:3px 3px;transform:${POINTER_PRESS.rest};transition:transform ${POINTER_PRESS.out}}
    .p.down .a{transform:${POINTER_PRESS.down};transition:transform ${POINTER_PRESS.in}}
    .p.down.right .a{transform:${POINTER_PRESS.right}}
    .tag{position:absolute;left:15px;top:19px;font:600 11px/1 system-ui,sans-serif;color:#fff;background:${colour};padding:4px 7px;border-radius:9px 9px 9px 3px;white-space:nowrap;transition:opacity .25s}
    .p.rest .tag{opacity:0}
    .p.up .tag{top:-23px;border-radius:9px}
    .p.left .tag{left:auto;right:16px;border-radius:9px}
    .ring{position:fixed;width:44px;height:44px;margin:-22px 0 0 -22px;border-radius:50%;box-sizing:border-box;opacity:0;border:2px solid ${colour};box-shadow:0 0 0 1px rgba(255,255,255,.7),inset 0 0 0 1px rgba(255,255,255,.7);animation:r .55s cubic-bezier(.2,.6,.35,1)}
    .ring.right{border:0;box-shadow:none}
    .ring svg{display:block;overflow:visible}
    @keyframes r{from{opacity:.9;transform:scale(.35)}55%{opacity:.7}to{opacity:0;transform:scale(1.1)}}
    @media (prefers-reduced-motion:reduce){
      .p,.p.down,.a,.p.down .a{transition:opacity .25s}
      .p.down .a,.p.down.right .a{transform:${POINTER_PRESS.rest};filter:brightness(.8)}
      .ring{animation:f .5s linear}
      @keyframes f{from{opacity:.9}to{opacity:0}}
    }
  </style><div class="p"><svg class="a" width="24" height="25" viewBox="0 0 24 25"><path d="M2.97 4.6Q3 3 4.17 4.09L15.65 14.8Q17.26 16.3 15.1 15.89L9.26 14.77Q7.88 14.51 7.12 15.68L3.86 20.66Q2.66 22.5 2.7 20.3Z" fill="${colour}" stroke="#fff" stroke-width="2" stroke-linejoin="round" paint-order="stroke"/></svg><span class="tag">${label}</span></div>\`;
  const pointer = root.querySelector('.p');
  // Where it is, once it has been put somewhere in this document.
  let x = 0, y = 0, placed = false;
  // When the latest press is seen, and when the next may be: presses quicker than that (a double click) are
  // drawn one after the other, so that two are seen. A press is seen to hold for HOLD at least, and the click
  // waits PRESS_IN after it starts down: by then the arrow is most of the way there; it comes back afterwards.
  let downAt = 0, nextAt = 0;
  const GAP = 280, HOLD = 150, PRESS_IN = 80;
  const still = () => matchMedia('(prefers-reduced-motion: reduce)').matches;
  const attach = () => { if (!host.isConnected) (document.documentElement || document.body).appendChild(host); };
  // The ring of the right button: twelve dashes, as evenly spaced as a dashed border is not, one at each hour.
  const DASHED = '<svg width="44" height="44"><circle cx="22" cy="22" r="21" fill="none" stroke="rgba(255,255,255,.7)" stroke-width="4" stroke-dasharray="7.4 3.6" stroke-dashoffset="3.7"/><circle cx="22" cy="22" r="21" fill="none" stroke="${colour}" stroke-width="2" stroke-dasharray="6.6 4.4" stroke-dashoffset="3.3"/></svg>';
  const spread = (kind, at) => {
    const mark = document.createElement('div');
    mark.className = kind === 'right' ? 'ring right' : 'ring';
    if (kind === 'right') mark.innerHTML = DASHED;
    mark.style.left = at[0] + 'px';
    mark.style.top = at[1] + 'px';
    mark.addEventListener('animationend', () => mark.remove());
    root.insertBefore(mark, pointer);
  };
  const put = (nx, ny) => {
    pointer.style.transform = 'translate(' + nx + 'px,' + ny + 'px)';
    // Its name stays in the page near an edge.
    pointer.classList.toggle('up', ny > innerHeight - 46);
    pointer.classList.toggle('left', nx > innerWidth - 84);
    x = nx; y = ny; placed = true;
  };
  window.__ccdtPointer = {
    // Says how long the pointer takes to get there: it glides from where it is, shown or not.
    to(nx, ny, instant) {
      attach();
      const distance = Math.hypot(nx - x, ny - y);
      const time = !instant && !still() && placed && distance >= 1 ? Math.min(380, Math.max(90, distance * 0.55)) : 0;
      pointer.style.setProperty('--t', time + 'ms');
      put(nx, ny);
      pointer.classList.remove('rest');
      pointer.classList.add('on');
      return time;
    },
    // Shown at rest where it last was: in a new document, at the place it had in the one before (put there as it
    // is made, so it does not travel in from the page's corner), or again after the user had the browser.
    at(nx, ny) {
      attach();
      if (!placed) {
        put(nx, ny);
        pointer.classList.add('rest');
      }
      pointer.classList.add('on');
    },
    // Says how long from now the press is seen to have gone down.
    press(nx, ny, button, instant) {
      const now = performance.now();
      const at = Math.max(now + this.to(nx, ny, instant), nextAt);
      downAt = at;
      nextAt = at + GAP;
      setTimeout(() => {
        pointer.classList.toggle('right', button === 'right');
        pointer.classList.add('down');
        spread(button, [nx, ny]);
      }, at - now);
      return instant || still() ? 0 : at - now + PRESS_IN;
    },
    release() {
      const now = performance.now();
      setTimeout(() => pointer.classList.remove('down'), Math.max(0, downAt + HOLD - now));
    },
    rest() { pointer.classList.add('rest'); },
    // Gone while the user has the browser; its place is kept.
    away() { pointer.classList.remove('on'); },
    // Left out of a picture of the page: resolved once the page has been drawn without it.
    hide() {
      const shown = pointer.classList.contains('on') || getComputedStyle(pointer).opacity !== '0' || !!root.querySelector('.ring');
      host.style.visibility = 'hidden';
      if (!shown) return false;
      return new Promise((done) => {
        const late = setTimeout(() => done(true), 150);
        requestAnimationFrame(() => requestAnimationFrame(() => { clearTimeout(late); done(true); }));
      });
    },
    show() { host.style.visibility = ''; },
  };
})()`;

function describe(value) {
  if (value === undefined) return '';
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}
// What an earlier run left held is let go: a button pressed by a drag cut short, a modifier whose release was
// refused. Puppeteer would otherwise refuse every later click ("'left' is already pressed") or send the key
// with every later key and click (Control: a click opens a new tab, type('abc') is Control+A, B, C). Not
// mouse.reset(), which also moves the pointer to the corner of the page each time.
async function letGo(page) {
  for (const button of ['left', 'middle', 'right', 'back', 'forward'])
    await page.mouse.up({ button }).catch(() => {});
  // The modifiers Puppeteer holds, as it keeps them (`_modifiers`: Alt 1, Control 2, Meta 4, Shift 8).
  for (const [bit, key] of [
    [1, 'Alt'],
    [2, 'Control'],
    [4, 'Meta'],
    [8, 'Shift'],
  ])
    if (page.keyboard._modifiers & bit) await page.keyboard.up(key).catch(() => {});
}
function clip(text, limit = TEXT_LIMIT) {
  return text.length > limit
    ? `${text.slice(0, limit)}\n… (${text.length - limit} more characters not shown)`
    : text;
}

export function createBrowserAgent({
  host,
  sites,
  loadPuppeteer,
  nativeImage,
  deviceName = 'this computer',
  pointer = { label: 'Claude', colour: '#d9652b' },
  // How long a download or an upload of Claude's waits for the user's answer in the panel.
  askWaitMs = 25_000,
}) {
  const sessions = new Map();
  const listeners = new Set();
  // What survives from one `run` to the next, whichever tab.
  const kept = {};
  // The tab Claude worked on last, whichever conversation it was in: what the panel marks as Claude's.
  let current = null;
  let busy = 0;
  let action = null;
  let takeover = false;
  let handoff = null;
  let serial = 0;
  let queue = Promise.resolve();
  const asks = new Map();
  // Several conversations' Claudes may use the one browser (the `scope` of a tool call: the conversation the
  // service says it comes from; '' where it says none). The tabs are everyone's, and any of them is worked on by
  // naming it; what a call that names no tab goes to is its own Claude's: `current`, the tab it used last. Kept
  // in memory only, until the conversation has no tab here: after a restart every tab is the user's.
  const scopes = new Map();
  // The tabs a Claude opened, or found empty and went somewhere in, by its scope. The page of any other tab is
  // not its own: it is read and worked on where it is asked to, but not replaced by another address unless a
  // call names the tab (`mayLeave`).
  const owner = new Map();
  // Opened by Claude, in whichever conversation: not a tab of the user's.
  const byClaude = (tab) => owner.has(tab.id);
  // The scope of the tool call under way, through everything it waits for.
  const calling = new AsyncLocalStorage();
  function scopeOf(key = '') {
    let scope = scopes.get(key);
    if (!scope) scopes.set(key, (scope = { key, current: null }));
    return scope;
  }
  const scopeNow = () => scopeOf(calling.getStore());
  // Each tool, run in the scope its caller gives (`{ scope }` beside the signal).
  const inScope = (tools) =>
    Object.fromEntries(
      Object.entries(tools).map(([name, tool]) => [
        name,
        (input, options = {}) =>
          calling.run(String(options.scope ?? ''), () => tool(input, options)),
      ]),
    );

  const state = () => ({
    tab: current && host.find(current) ? current : null,
    busy: busy > 0,
    action,
    takeover,
    handoff: handoff && { id: handoff.id, text: handoff.text, tab: handoff.tab },
    // What the user is asked in the panel: to let Claude into a site, or to let a file down or up.
    prompts: [
      ...sites.prompts().map((prompt) => ({ kind: 'site', ...prompt })),
      ...[...asks.values()].map(({ finish: _finish, ...ask }) => ask),
    ],
  });
  function changed() {
    const value = state();
    for (const listener of listeners) listener(value);
  }
  sites.subscribe(changed);
  function act(kind, text = '') {
    action = { kind, text, at: Date.now() };
    changed();
  }

  // A file Claude would bring down from a page, or hand to one, where the user has that asked each time.
  // Resolves whether it may; null when the user has not answered in time.
  function askFor(kind, detail) {
    const id = `a${++serial}`;
    return new Promise((resolve) => {
      const finish = (answer) => {
        clearTimeout(timer);
        if (!asks.delete(id)) return;
        changed();
        resolve(answer);
      };
      const timer = setTimeout(() => finish(null), askWaitMs);
      timer.unref?.();
      asks.set(id, { id, kind, ...detail, at: Date.now(), finish });
      changed();
    });
  }
  const answerAsk = (id, allowed) => asks.get(id)?.finish(!!allowed);
  const fileName = (file) => String(file).split(/[\\/]/).pop();

  // This computer's files, about to be handed to a page by Claude.
  async function mayUpload(session, files) {
    const policy = host.settings().agentUploads;
    if (policy === 'allow' || !files.length) return;
    const names = files.map(fileName);
    const refused = (why) =>
      new BrowserRefusal(
        `${names.join(', ')} was not given to the page: ${why} Nothing was uploaded.`,
      );
    if (policy === 'block')
      throw refused(
        `uploads by Claude are turned off in this browser's settings on ${deviceName}. Tell the user.`,
      );
    const site = siteOf(session.tab.url);
    const answer = await askFor('upload', {
      host: site ? hostOf(site) : '',
      names,
      tab: session.tab.id,
    });
    if (answer === null)
      throw refused(
        `the browser panel on ${deviceName} asked the user, who has not answered. Tell the user, and try again when they are there.`,
      );
    if (!answer) throw refused('the user did not allow it. Do not try another way.');
  }
  // A download Claude's step started, where the user is asked first (browser-host.mjs holds it meanwhile).
  host.setDownloadGate(async ({ tab, name, url }) => {
    const site = siteOf(url) ?? siteOf(tab.url);
    const answer = await askFor('download', {
      host: site ? hostOf(site) : '',
      names: [name],
      tab: tab.id,
    });
    if (!answer)
      noteTo(
        tab.id,
        answer === null
          ? `The download of ${name} was stopped: the browser panel on ${deviceName} asked the user, who has not answered.`
          : `The download of ${name} was stopped: the user did not allow it.`,
      );
    return !!answer;
  });
  // A page that asks to confirm leaving it, left while one of Claude's calls works its tab (and the user has not
  // taken the browser over): Claude's goto, open, reload. It is left, and Claude told; anyone else is asked.
  host.setLeftByClaude((tab) => {
    if (tab.busy <= 0 || takeover) return false;
    noteTo(
      tab.id,
      'The page asked to confirm leaving it (it may have held changes not saved), and was left.',
    );
    return true;
  });
  // Said to Claude with the result of the step at hand, or of its next one.
  function noteTo(tabId, text) {
    void sessions
      .get(tabId)
      ?.ready.then((session) => session.notes.push(text))
      .catch(() => {});
  }

  // A site Claude is about to use. Passes only once the user has let Claude in.
  async function gate(site) {
    if (!site) return;
    if (!isWebSite(site))
      throw new BrowserRefusal(
        `${site} addresses are the browser's own pages, not a site of the web: they are not Claude's to use. Nothing was done.`,
      );
    const answer = await sites.request(site);
    if (answer === 'allow') return sites.used(site);
    if (answer === 'deny')
      throw new BrowserRefusal(
        `The user did not let Claude use ${hostOf(site)} this time. Nothing was done. Do not ask again or try another way to reach it unless the user says so.`,
      );
    if (answer === 'block')
      throw new BrowserRefusal(
        `The user has blocked Claude from ${hostOf(site)} in this browser. Do not try another way to reach it; tell the user.`,
      );
    throw new BrowserRefusal(
      `Waiting for the user: the browser panel on ${deviceName} is asking whether Claude may use ${site === 'file://' ? 'files of that computer (file:// addresses; asked each time)' : hostOf(site)}. Nothing was done. Tell the user, and try again after they allow it.`,
    );
  }

  // Electron runs code in a page only once its document has stopped loading (`executeJavaScriptInIsolatedWorld`
  // waits for `did-stop-loading` while `isLoadingMainFrame()`, in its lib/browser/api/web-contents.ts). A script
  // of the page's that is slow to come, as third parties' often are for seconds, would hold the pointer that long,
  // and every click that waits for it; one that never comes, until the call is given up. So the pointer is let be
  // while a document loads, and drawn where Claude left it once it has (`did-stop-loading` in onTab).
  const drawable = (contents) => !!contents?.getURL() && !contents.isLoadingMainFrame();

  // `step(instant)` is what the pointer is asked to do: the code of a call on it.
  async function showPointer(session, step) {
    const tab = session.tab;
    // Drawn on the page whether or not it is in view, so that it is where Claude left it when the user looks; it
    // moves, and is waited for, only while someone can watch it.
    const live = host.audience(tab.id) === 'live';
    const contents = host.contentsOf(tab.id);
    if (!drawable(contents)) return 0;
    try {
      const time = await contents.executeJavaScriptInIsolatedWorld(POINTER_WORLD, [
        {
          code: `${pointerScript(pointer.label, pointer.colour)}; window.__ccdtPointer.${step(live ? 'false' : 'true')}`,
        },
      ]);
      return Number(time) || 0;
    } catch {
      return 0;
    }
  }
  // Something asked of the pointer where it has been drawn already.
  function toPointer(tabId, code) {
    const contents = host.contentsOf(tabId);
    if (!drawable(contents)) return Promise.resolve(null);
    return contents
      .executeJavaScriptInIsolatedWorld(POINTER_WORLD, [
        { code: `window.__ccdtPointer ? window.__ccdtPointer.${code} : null` },
      ])
      .catch(() => null);
  }
  const restPointer = (session) => void toPointer(session.tab.id, 'rest()');
  // The pointer where Claude last left it on the tab (`session.pointer`, kept here: a new document has none of
  // it), drawn at rest unless it is there already.
  const pointerBack = (session) =>
    session.pointer
      ? showPointer(session, () => `at(${session.pointer.x}, ${session.pointer.y})`)
      : null;
  // The user has the browser: the pointer leaves Claude's pages until Claude's next step.
  const pointerAway = () => {
    for (const id of sessions.keys()) void toPointer(id, 'away()');
  };
  // A picture of a tab's page taken without Claude's pointer on it, which would cover what is to be seen. The
  // pointer is hidden for the picture alone: the person sees it blink at most.
  async function withoutPointer(tabId, take) {
    const hidden = await toPointer(tabId, 'hide()');
    try {
      if (hidden) await shownAnew(tabId);
      return await take();
    } finally {
      if (hidden !== null) void toPointer(tabId, 'show()');
    }
  }

  // Until a frame of the page drawn since now has been shown. `capturePage` copies the frame last shown, and the
  // pointer hidden by the page's script can be shown later than the script's two animation frames: on a busy
  // computer, after the picture. Of the protocol only a screenshot has Chromium draw the page anew and waits
  // until that is shown: a small one, thrown away. A page that draws nothing (its window out of sight) never
  // answers, and is not waited for beyond a second; one that cannot be asked is taken as it is.
  async function shownAnew(tabId) {
    const wire = host.contentsOf(tabId)?.debugger;
    if (!wire?.isAttached()) return;
    const drawn = wire
      .sendCommand('Page.captureScreenshot', { format: 'jpeg', quality: 0, optimizeForSpeed: true })
      .catch(() => {});
    await soon(drawn, 1000);
  }

  async function beforeInput(session, method, params) {
    const point = `${Number(params?.x)}, ${Number(params?.y)}`;
    if (method === 'Input.dispatchMouseEvent' && Number.isFinite(params?.x))
      session.pointer = { x: Number(params.x), y: Number(params.y) };
    if (method === 'Input.dispatchMouseEvent' && params?.type === 'mouseMoved') {
      if (action?.kind !== 'point') act('point');
      session.arrival = showPointer(session, (instant) => `to(${point}, ${instant})`).then(
        (time) => Date.now() + time,
      );
    } else if (method === 'Input.dispatchMouseEvent' && params?.type === 'mousePressed') {
      act('click');
      // The pointer is seen to arrive, and to press, before the click lands.
      const due = await session.arrival;
      await sleep(Math.max(0, (due ?? 0) - Date.now()));
      const button = JSON.stringify(params.button === 'right' ? 'right' : 'left');
      await sleep(
        await showPointer(session, (instant) => `press(${point}, ${button}, ${instant})`),
      );
    } else if (method === 'Input.dispatchMouseEvent' && params?.type === 'mouseReleased') {
      void toPointer(session.tab.id, 'release()');
    } else if (method === 'Input.insertText' || method === 'Input.dispatchKeyEvent') {
      if (action?.kind !== 'type') act('type');
    }
  }

  // Every command to the page passes here first (see browser-transport.mjs).
  function intercept(session, method, params) {
    // Something is done to the page: what Claude last had of it may not be how it is.
    if (method.startsWith('Input.')) session.touched = true;
    // Requests held for the code to answer: left so, every later request of the page waits for it.
    if (method === 'Fetch.enable') session.holding = true;
    if (method === 'Fetch.disable') session.holding = false;
    // Which domains the page's session has on, whoever turned them on: a helper that needs one turns off only
    // what it turned on.
    const [domain, verb] = method.split('.');
    if (verb === 'enable') session.enabled.add(domain);
    if (verb === 'disable') session.enabled.delete(domain);
    if (takeover && ACTS.test(method))
      throw new BrowserRefusal(
        'The user has taken over the browser; Claude is waiting. Nothing more was done to the page.',
      );
    // Neither Puppeteer nor raw CDP replies name the question. Only answer through the host,
    // even with full protocol access. Electron handles beforeunload separately (will-prevent-unload).
    // The legacy message tunnel can wrap another command outside this check.
    if (method === 'Page.handleJavaScriptDialog' || method === 'Target.sendMessageToTarget')
      throw new BrowserRefusal(
        'Use a page CDP session for commands. Answer a confirm with the dialog ID from the tool result.',
      );
    // Tabs are the browser's to close: the page object has no window of its own to close here.
    if (method === 'Target.closeTarget')
      throw new BrowserRefusal(
        'A tab is closed with closeTab("t2") in run, or the tabs tool; not from the page object.',
      );
    const access = protocolAccess(method);
    if (access === 'full' && !host.settings().fullProtocol)
      throw new BrowserRefusal(
        method === 'Target.createTarget'
          ? 'A tab is opened with openTab(url) in run, or the open tool (newTab: true); not from the page object.'
          : `${method} reaches beyond the page (all sites' cookies and storage, the browser's own switches), which is closed to Claude unless the user turns on full protocol access in this browser's settings on ${deviceName}. Tell the user if the task needs it.`,
      );
    if (access === 'site' && !host.settings().fullProtocol) {
      // Asked without addresses, Chromium gives the cookies of the page and of every frame in it, of whatever
      // site; on a frame's own session, those of the frame. What is asked for is the page's own address.
      if (method === 'Network.getCookies' && params && !params.urls?.length)
        params.urls = [session.tab.url];
      const closed = cookieSites(method, params, session.tab.url)
        .map((url) => siteOf(url))
        .find((site) => !site || sites.policy(site) !== 'allow');
      if (closed !== undefined) {
        const where = closed ? hostOf(closed) : 'that address';
        throw new BrowserRefusal(
          method === 'Network.loadNetworkResource'
            ? `${method}: the user has not opened ${where} to Claude in this browser on ${deviceName}. Open a page of it with open, so that they are asked.`
            : `${method}: the cookies of ${where} are closed to Claude: the user has not opened that site to Claude in this browser on ${deviceName} (cookies of every site need full protocol access in its settings).`,
        );
      }
    }
    // Files dragged onto a page are files handed to it.
    if (method === 'Input.dispatchDragEvent' && params?.data?.files?.length)
      return mayUpload(session, params.data.files).then(() => {
        const turn = session.inputs.then(() => beforeInput(session, method, params));
        session.inputs = turn.catch(() => {});
        return turn;
      });
    if (method === 'Emulation.setDeviceMetricsOverride') session.metrics = !!params?.width;
    if (method === 'Emulation.clearDeviceMetricsOverride') session.metrics = false;
    if (method === 'DOM.setFileInputFiles') return mayUpload(session, params?.files ?? []);
    const toward = (url) => {
      const site = siteOf(url ?? '');
      act('navigate', site ? hostOf(site) : '');
      if (site && sites.policy(site) !== 'allow') return gate(site);
      if (site) sites.used(site);
      return undefined;
    };
    if (method === 'Page.navigate') {
      if (!mayLeave(session))
        throw new BrowserRefusal(
          `tab ${session.tab.id} is ${byClaude(session.tab) ? "another session's" : "the user's"}, and its page is not replaced unless the call names the tab (tab: "${session.tab.id}"). For another address use open, which opens a tab of yours, or openTab(url) in run.`,
        );
      // An empty tab Claude goes somewhere in is Claude's from then on.
      if (emptyTab(session.tab) && session.scope) owner.set(session.tab.id, session.scope.key);
      return toward(params?.url);
    }
    // A step back or forward goes where the tab's history says; a reload stays where the page is, a site that may
    // have been closed to Claude since it got there. Both are the browser's own steps, which no navigation check
    // of the page sees before they start.
    if (method === 'Page.reload') return toward(session.tab.url);
    if (method === 'Page.navigateToHistoryEntry')
      return host
        .contentsOf(session.tab.id)
        ?.debugger.sendCommand('Page.getNavigationHistory')
        .then(({ entries }) => toward(entries.find((entry) => entry.id === params?.entryId)?.url));
    if (method.startsWith('Input.')) {
      // Puppeteer sends a press and its release together: what is done to the page keeps its order, each step
      // after the one before it, though a step may wait for the pointer to be seen.
      const turn = session.inputs.then(() => beforeInput(session, method, params));
      session.inputs = turn.catch(() => {});
      return turn;
    }
    if (method === 'Accessibility.getFullAXTree' && action?.kind !== 'read') act('read');
    if (method === 'Page.captureScreenshot') act('look');
    return undefined;
  }

  // The cookies a page's requests carry to sites the user has not opened to Claude, and the ones those sites
  // set, are taken out of what Claude's code is told of the requests: a page of an open site may talk to any
  // other, and the user chose site by site what Claude may use.
  const without = (headers, name) =>
    headers &&
    Object.fromEntries(Object.entries(headers).filter(([key]) => key.toLowerCase() !== name));
  const isOpen = (site) => !!site && sites.policy(site) === 'allow';
  // Blocked by the user: not one of the browser's own pages (the frame the PDF viewer draws in is one).
  const blocked = (site) => isWebSite(site) && sites.policy(site) === 'block';
  function filterEvent(session, method, params) {
    if (!method.startsWith('Network.') || host.settings().fullProtocol) return params;
    const known = session.requestSites;
    if (method === 'Network.requestWillBeSent') {
      known.set(params.requestId, siteOf(params.request?.url ?? ''));
      if (known.size > 3000) known.delete(known.keys().next().value);
      return params;
    }
    if (method === 'Network.requestWillBeSentExtraInfo') {
      const headers = params.headers ?? {};
      const authority = headers[':authority'] ?? headers.Host ?? headers.host;
      // Told before the request itself is: where it goes is read from what it carries.
      const open = known.has(params.requestId)
        ? isOpen(known.get(params.requestId))
        : !!authority &&
          (headers[':scheme'] ? [headers[':scheme']] : ['https', 'http']).some((scheme) =>
            isOpen(siteOf(`${scheme}://${authority}/`)),
          );
      if (open) return params;
      return { ...params, associatedCookies: [], headers: without(headers, 'cookie') };
    }
    if (method === 'Network.responseReceivedExtraInfo') {
      if (isOpen(known.get(params.requestId))) return params;
      const { headersText: _text, ...rest } = params;
      return { ...rest, blockedCookies: [], headers: without(params.headers, 'set-cookie') };
    }
    // A WebSocket's handshake events carry no cookies in this Chromium (browser-guard.spec.ts holds it to
    // that); the frames are the page's, as a response body is.
    return params;
  }

  // A tab Claude opens, or uses once the user has let it: from then on it is shown among Claude's tabs, until it
  // is closed or the user takes it to a site not opened to Claude (`leave` below).
  function take(tab) {
    if (tab.claude) return;
    tab.claude = true;
    host.changed();
  }
  // A tab with no page yet: nothing of the user's is lost by going somewhere in it.
  const emptyTab = (tab) => !tab.url || tab.url === 'about:blank';
  // Whether Claude's step may take the tab to another address: a tab of its own (of the scope working the tab,
  // `scope`), an empty one, or one the call named (`named`, set while the call lasts).
  const mayLeave = (session) =>
    (!!session.scope && owner.get(session.tab.id) === session.scope.key) ||
    emptyTab(session.tab) ||
    !!session.named;
  // Claude closes the tabs Claude opened, in whichever conversation (`byClaude`). One of the user's only on a site
  // opened to Claude, and as the user's own close does: its page is asked first, and one that holds changes not
  // saved has the user asked whether to leave.
  async function closeFor(tab) {
    if (byClaude(tab)) return void host.close(tab.id);
    const site = tab.url ? siteOf(tab.url) : null;
    if (site && sites.policy(site) !== 'allow')
      throw new BrowserRefusal(
        `${tab.id} is a tab of the user's, on a site not opened to you: it is theirs to close. Nothing was done.`,
      );
    host.close(tab.id, { ask: true });
    // Gone once the page has let itself be left (the browser gives a page that does not answer 2 seconds).
    for (let waited = 0; waited < 3000 && host.find(tab.id); waited += 100) await sleep(100);
    if (host.find(tab.id))
      throw new BrowserRefusal(
        `${tab.id} is a tab of the user's whose page asked to confirm leaving it (it may hold changes not saved), and the user chose to stay: it is still open.`,
      );
  }

  // What the page shows in its tab while Claude is not at work there (it answered a step later, or the user was
  // there), as Claude comes back to it; before its session is attached, which a page waiting for an answer
  // would hold up. An alert is closed, and Claude told what it said. A question Claude's session did not hear of
  // (it came before the session) is the user's to answer.
  function caughtUp(tab) {
    const shown = tab.dialog;
    if (shown?.type === 'alert') {
      if (takeover || !host.answerDialog(tab.id, shown.id, true, 'claude')) return null;
      return `Since your last step the page showed an alert: ${JSON.stringify(shown.message)}. It was closed.`;
    }
    if (shown && !sessions.get(tab.id)?.session)
      throw new BrowserRefusal(
        `The page of ${tab.id} is asking (confirm) ${JSON.stringify(shown.message)}, from before you were at work there, and runs nothing until it is answered. It is shown to the user in the browser panel on ${deviceName}: ask them to answer it.`,
      );
    return null;
  }

  // Claude's session on a tab's page, made on first use.
  async function sessionOf(tab) {
    // A call still at work when the user closed the browser to Claude does not begin a new one.
    if (host.settings().agent === false)
      throw new BrowserRefusal(
        `The user has turned off Claude's use of this browser on ${deviceName}. Nothing was done. Tell the user if the task needs it.`,
      );
    const told = caughtUp(tab);
    const tell = (session) => {
      if (told) session.notes.push(told);
      return session;
    };
    take(tab);
    const known = sessions.get(tab.id);
    if (known) return known.ready.then(tell);
    const entry = {};
    entry.ready = (async () => {
      host.realize(tab);
      await tab.ready;
      const contents = host.contentsOf(tab.id);
      const session = {
        tab,
        refs: new Map(),
        ids: new Map(),
        notes: [],
        get dialog() {
          return tab.dialog;
        },
        reply(token, accept) {
          if (
            takeover ||
            sessions.get(tab.id) !== entry ||
            !host.answerDialog(tab.id, token, accept, 'claude')
          )
            throw new BrowserRefusal(
              'Missing or stale dialog ID. Read the current question with snapshot before answering.',
            );
        },
        dialogWaiters: [],
        arrival: null,
        inputs: Promise.resolve(),
        opened: [],
        record: createRecord(),
        // The site each request of the page goes to, for `filterEvent`.
        requestSites: new Map(),
        // Whether the page was there before Claude's session was: its load is not in the record then.
        recordedFrom: tab.url && tab.url !== 'about:blank' ? 'attach' : 'load',
        emulation: {},
        metrics: false,
        seen: null,
        // Domains of the protocol that are on (see `intercept`), and the page's style sheets as the CSS domain
        // announces them: only when it is first turned on, so they are heard from the start.
        enabled: new Set(),
        sheets: new Map(),
      };
      const transport = new DebuggerTransport(contents, {
        intercept: (method, params) => {
          // A command of a run's code that acts, not a helper's (see run): the page is looked at first.
          const look =
            session.call && !session.call.under.length && ACTS.test(method)
              ? session.call.beforeActing()
              : null;
          return look
            ? look.then(() => intercept(session, method, params))
            : intercept(session, method, params);
        },
        filter: (method, params) => filterEvent(session, method, params),
      });
      const { connect } = await loadPuppeteer();
      session.browser = await connect({
        transport,
        defaultViewport: null,
        protocolTimeout: 120_000,
      });
      session.browser.on('disconnected', () => {
        if (sessions.get(tab.id) === entry) sessions.delete(tab.id);
      });
      [session.page] = await session.browser.pages();
      session.page.setDefaultTimeout(ACTION_TIMEOUT_MS);
      session.page.setDefaultNavigationTimeout(NAVIGATION_TIMEOUT_MS);
      // The record of the page's requests keeps the browser's own times, heard on a session beside
      // Puppeteer's.
      session.cdp = await session.page.createCDPSession().catch(() => null);
      session.record.attach(session.page, session.cdp);
      session.cdp?.on('CSS.styleSheetAdded', ({ header }) => {
        session.sheets.set(header.styleSheetId, header);
        if (session.sheets.size > 3000) session.sheets.delete(session.sheets.keys().next().value);
      });
      session.cdp?.on('CSS.styleSheetRemoved', ({ styleSheetId }) =>
        session.sheets.delete(styleSheetId),
      );
      session.page.on('framenavigated', (frame) => {
        if (frame === session.page.mainFrame()) session.recordedFrom = 'load';
      });
      // What this browser does not have, said where a page runs into it.
      session.page.on('pageerror', (error) => {
        const note =
          'The page called prompt(), which this browser does not have: the page got an error instead of an answer. If the page needs one, give it before the step: await page.evaluate(() => { window.prompt = () => "the answer" }).';
        if (/prompt\(\) is (and will )?not (be )?supported/i.test(String(error?.message)))
          if (!session.notes.includes(note)) session.notes.push(note);
      });
      entry.session = session;
      return session;
    })();
    sessions.set(tab.id, entry);
    try {
      return tell(await entry.ready);
    } catch (error) {
      sessions.delete(tab.id);
      throw error;
    }
  }

  // While Claude holds a page, a click of Claude's that would leave for a site it has not been let into goes
  // nowhere: the user is asked, and Claude told.
  host.onTab(({ type, tab, from, name, file, state, url, error, dialog, accept, by }) => {
    if (type === 'show-dialog') {
      // An alert can arrive while Puppeteer is still connecting. Do not wait for a
      // connection which is itself waiting for the page to resume.
      if (tab.dialog.type === 'alert' && tab.busy > 0 && !takeover && sessions.has(tab.id)) {
        noteTo(tab.id, `The page showed an alert: ${JSON.stringify(tab.dialog.message)}.`);
        host.answerDialog(tab.id, tab.dialog.id, true, 'claude');
      } else {
        const session = sessions.get(tab.id)?.session;
        if (session) for (const waiter of session.dialogWaiters.splice(0)) waiter();
      }
      return;
    }
    if (type === 'dialog' && by === 'user')
      noteTo(
        tab.id,
        `The user answered the page's ${dialog.type} ${JSON.stringify(dialog.message)}: ${accept ? 'OK' : 'Cancel'}.`,
      );
    if (type === 'closed') {
      const entry = sessions.get(tab.id);
      sessions.delete(tab.id);
      owner.delete(tab.id);
      void entry?.ready.then((session) => session.browser.disconnect()).catch(() => {});
      if (current === tab.id) current = null;
      // A Claude left with no tab here has nothing to be remembered by.
      const owners = new Set(owner.values());
      for (const [key, scope] of scopes) {
        if (scope.current === tab.id) scope.current = null;
        if (!scope.current && !owners.has(key)) scopes.delete(key);
      }
      if (handoff?.tab === tab.id) answerHandoff(handoff.id, 'cancel');
      changed();
    }
    // A page of Claude's step refused for its certificate: going on past it is the user's to choose, in the panel.
    if (type === 'certificate' && tab.busy > 0)
      noteTo(
        tab.id,
        `The page's certificate is not trusted (${error}): the browser shows a warning instead of the page. Only the user can choose to go on past it, in the browser panel on ${deviceName}, where a browser lets them; ask them if the task needs the page.`,
      );
    if (type === 'popup-refused')
      noteTo(
        tab.id,
        `The page tried to open a window at a ${String(url).split(':')[0]}: address, which this browser does not do (a page's windows open as tabs, at http(s) addresses or empty): nothing was opened.`,
      );
    // Said to the code that asked for the file and waits for it; with the next result otherwise.
    const fetched = (text) => {
      const waiting = sessions.get(tab.id)?.session?.downloading;
      if (waiting) waiting(text);
      else noteTo(tab.id, text);
    };
    if (type === 'download-refused')
      fetched(
        `${name || 'A file'} was not downloaded: downloads by Claude are turned off in this browser's settings on ${deviceName}. Tell the user.`,
      );
    if (type === 'downloaded')
      fetched(
        state === 'completed'
          ? `Downloaded ${name} to ${file} on ${deviceName}.`
          : `The download of ${name} did not finish (${state}).`,
      );
    // A window Claude's step opened is Claude's tab.
    if (type === 'opened' && from?.claude && from.busy > 0) {
      take(tab);
      owner.set(tab.id, sessions.get(from.id)?.session?.scope?.key ?? '');
    }
    if (type === 'opened' && from && sessions.has(from.id))
      void sessions
        .get(from.id)
        .ready.then((session) => {
          session.opened.push(tab.id);
          (session.openedNow ??= []).push(tab.id);
        })
        .catch(() => {});
    if (type !== 'realized') return;
    const contents = tab.view.webContents;
    // The address of the navigation setting out that `guard` stopped (it is told of it after `leave` is).
    let barred = null;
    const guard = (event, url, inPlace, mainFrame) => {
      // The user's own steps (while they have the browser, as in a sign-in they were handed) go where they go.
      if (tab.busy <= 0 || takeover || inPlace || mainFrame === false) return;
      const site = siteOf(url);
      if (!site || site === siteOf(tab.url) || sites.policy(site) === 'allow') return;
      event.preventDefault();
      barred = url;
      void sites.request(site);
      // By `noteTo`, which lets a session that failed to begin go without a word.
      noteTo(
        tab.id,
        `The page tried to go to ${hostOf(site)}, which the user has not opened to Claude: it was stopped, and the browser panel on ${deviceName} is asking the user. Tell the user; try again after they allow it.`,
      );
    };
    contents.on('will-navigate', (event, url, inPlace, mainFrame) =>
      guard(event, url, inPlace, mainFrame),
    );
    contents.on('will-redirect', (event, url, inPlace, mainFrame) => {
      if (mainFrame === false) frameGuard(event, url);
      else guard(event, url, inPlace, mainFrame);
    });
    // A frame of a site the user has blocked is not loaded in a tab of Claude's; the page goes on without it. Only
    // a blocked one: sites not opened to Claude yet are embedded everywhere, and pages need their frames.
    const frameGuard = (event, url) => {
      if (tab.claude && blocked(siteOf(url))) event.preventDefault();
    };
    contents.on('will-frame-navigate', (details) => {
      if (!details.isMainFrame) frameGuard(details, details.url);
    });
    // A tab the user takes to a site not opened to Claude is no longer Claude's to be on: its session ends there,
    // and with it whatever Claude's code had set on the page (scripts for new documents, interception,
    // emulation). Claude's next use of the tab starts anew, and asks.
    // Every navigation of the page passes here: one that sets out while Claude's call holds the tab, by a way
    // none of the checks before saw (a step back in the history, a reload), is stopped, and Claude's session on
    // the tab ends there all the same.
    const leave = (_event, url, inPlace, mainFrame) => {
      if (inPlace || mainFrame === false) return;
      const site = siteOf(url);
      if (!site || sites.policy(site) === 'allow') return;
      // Looked at once Chromium has told of the start: `guard` hears of it after this, and stopping it while it is
      // being told of has Chromium go on handling a navigation that is gone, which crashes the program.
      if (tab.busy > 0 && !takeover)
        return void setImmediate(() => barred !== url && stopFor(site));
      // The user's now, whoever opened it.
      owner.delete(tab.id);
      if (tab.claude) {
        tab.claude = false;
        host.changed();
      }
      end();
    };
    const end = () => {
      const entry = sessions.get(tab.id);
      if (!entry) return;
      sessions.delete(tab.id);
      void entry.ready.then((session) => session.browser.disconnect()).catch(() => {});
    };
    const stopFor = (site) => {
      if (contents.isDestroyed()) return;
      contents.stop();
      const blocked = sites.policy(site) === 'block';
      if (!blocked) void sites.request(site);
      sessions
        .get(tab.id)
        ?.session?.notes.push(
          `The page set out for ${hostOf(site)}, which the user has ${blocked ? 'blocked Claude from' : `not opened to Claude: the browser panel on ${deviceName} is asking the user`}. It was stopped, and Claude's session on the tab ended there: what the code had set on the page is gone. ${blocked ? 'Do not try another way to reach it; tell the user.' : 'Tell the user; try again after they allow it.'}`,
        );
      end();
    };
    // As the page sets out, before the new one is made: nothing of Claude's is run in it.
    contents.on('did-start-navigation', (...args) => {
      barred = null;
      leave(...args);
    });
    contents.on('did-redirect-navigation', leave);
    // A new document has none of the pointer, nor is it drawn while the document loads (`drawable`): it is drawn
    // again where it was once the page has loaded, while the tab is still Claude's and the user has not taken the
    // browser; at rest, unless a call of Claude's is at work on it.
    contents.on('did-stop-loading', () => {
      const session = sessions.get(tab.id)?.session;
      if (!session || !tab.claude || takeover) return;
      void pointerBack(session);
      if (tab.busy <= 0) restPointer(session);
    });
  });

  // The tab Claude works on: the one named, its own from before, the one in view, or a new one.
  const usualTab = (scope) => (scope.current && host.find(scope.current)) || host.activeTab();
  function pick(id, scope) {
    if (id) {
      const named = host.find(id);
      if (!named)
        throw new BrowserRefusal(`There is no tab ${id}. Use the tabs tool to list them.`);
      return named;
    }
    const found = usualTab(scope);
    if (found) return found;
    const made = host.open('', { background: false });
    owner.set(made.id, scope.key);
    return made;
  }
  // The panel follows this Claude to another tab when it was watching its tab, or shows nothing yet.
  function moveTo(tab, scope) {
    const shown = host.activeTab();
    if (!shown || !shown.url || shown.id === scope.current) host.select(tab.id);
    scope.current = current = tab.id;
    // Kept again if it was let go meanwhile (its last tab closed while this call waited its turn).
    scopes.set(scope.key, scope);
    changed();
  }

  async function waitForUser() {
    const deadline = Date.now() + TAKEOVER_WAIT_MS;
    while (takeover) {
      if (Date.now() > deadline)
        throw new BrowserRefusal(
          `The user is using the browser themselves on ${deviceName} and has not handed it back yet. Nothing was done. Tell the user you are waiting; try again when they say so.`,
        );
      await sleep(250);
    }
  }

  // One piece of Claude's work on a tab at a time, the page drawn throughout.
  function work(tabId, run, { gated = true, limit = WORK_LIMIT_MS } = {}) {
    const scope = scopeNow();
    const result = queue.then(async () => {
      await waitForUser();
      const tab = pick(tabId, scope);
      const release = host.hold(tab.id);
      busy += 1;
      changed();
      let session;
      try {
        // Asked first: a tab Claude is refused does not become the one it works on, nor is its page attached to.
        // Even open (which gates the destination) may have to read a dialog of the previous site.
        if ((gated || tab.dialog) && tab.url) await gate(siteOf(tab.url));
        if (tab.id !== scope.current || tab.id !== current) moveTo(tab, scope);
        session = await sessionOf(tab);
        session.named = !!tabId;
        // Whose call works the page: what its code does there is that Claude's (`mayLeave`).
        session.scope = scope;
        // Back where it was, if the user had the browser meanwhile or the page is new. Not waited for: what the
        // step asks of the pointer after it comes to the page after it.
        void pointerBack(session);
        if (!limit) return await run(session, tab);
        const done = await soon(Promise.resolve(run(session, tab)), limit);
        if (done === NOT_YET)
          throw new Error(
            `The browser did not finish this within ${limit / 1000}s, and the call was given up: the page may be stuck. Try once more; if it stays so, reload the page (run: await page.reload()) or close the tab (tabs).`,
          );
        return done;
      } finally {
        busy -= 1;
        // The files of this computer were let to the call that asked, and to no later one.
        if (!busy) sites.endOnce('file://');
        if (!busy) action = null;
        if (session) {
          session.named = false;
          restPointer(session);
        }
        release();
        changed();
      }
    });
    queue = result.catch(() => {});
    return result;
  }

  // Goes to an address and is back once the page's own document is there. Puppeteer's wait is for every frame
  // inside the page as well, and a frame whose page never comes would hold the call until its time is up.
  async function arrive(session, address, options = {}) {
    const contents = session.tab.view.webContents;
    let status = 0;
    let committed = false;
    let own;
    const reached = new Promise((resolve) => (own = resolve));
    const navigated = (_event, _url, code) => {
      committed = true;
      status = code;
    };
    const ready = () => committed && own(ARRIVED);
    contents.on('did-navigate', navigated);
    contents.on('dom-ready', ready);
    const going = session.page.goto(address, { waitUntil: 'domcontentloaded', ...options });
    going.catch(() => {});
    try {
      const first = await Promise.race([going, reached]);
      if (first !== ARRIVED) return first;
      // The frames get a moment more, so that the page's own answer is at hand where it comes.
      const answer = await soon(going, 1200);
      return answer === NOT_YET ? { status: () => status, headers: () => ({}) } : answer;
    } finally {
      contents.off('did-navigate', navigated);
      contents.off('dom-ready', ready);
    }
  }

  // The same, for a tool that sets its own limit (the code of a run), or waits for the user (a step handed over).
  const workWithin = (limit) => (tabId, run) => work(tabId, run, { limit });

  // The page as its accessibility tree, each frame's own tree under the frame's node. Frames are read one by
  // one and not waited for long: one that never becomes ready (inside an ad, most often) would otherwise keep
  // the whole page waiting, and with it every call behind this one.
  async function treeOf(session, root) {
    const { page } = session;
    const options = { interestingOnly: false };
    const tree = await soon(
      page.accessibility.snapshot({ ...options, ...(root ? { root } : {}) }),
      TREE_WAIT_MS,
    );
    if (tree === NOT_YET)
      throw new Error(
        `The page did not give its contents within ${TREE_WAIT_MS / 1000}s: it may be busy or stuck. Try again, or reload it (run: await page.reload()).`,
      );
    const here = page.url();
    // Frames that did not answer on this page a moment ago are given little time to do so now.
    const wait = session.framesStuck === here ? FRAMES_WAIT_AGAIN_MS : FRAMES_WAIT_MS;
    let left = 0;
    const fill = async (node, depth) => {
      if (!node) return;
      if (node.role !== 'Iframe' && node.role !== 'IframePresentational')
        return void (await Promise.all((node.children ?? []).map((child) => fill(child, depth))));
      if (node.children?.length || depth >= 4 || typeof node.elementHandle !== 'function') return;
      const inside = await soon(
        (async () => {
          const handle = await node.elementHandle();
          try {
            const frame = await handle?.contentFrame();
            // A frame of a blocked site, there before the tab was Claude's: not read.
            if (!frame || blocked(siteOf(frame.url()))) return null;
            const inside = await frame.accessibility.snapshot(options);
            return inside ? { inside, url: frame.url() } : null;
          } finally {
            void handle?.dispose().catch(() => {});
          }
        })(),
        wait,
      );
      if (inside === NOT_YET) left += 1;
      else if (inside) {
        // The frame's document is the frame: one line for both, by the name either has, with its address.
        const root = inside.inside;
        node.name ||= root.name;
        node.frameUrl = inside.url;
        node.children = root.children ?? [];
        await Promise.all(node.children.map((child) => fill(child, depth + 1)));
      }
    };
    await fill(tree, 0);
    if (left) session.framesStuck = here;
    return { tree, framesLeftOut: left };
  }

  // After something was done to the page (since `since`, a mark of the record): the page it leads to has loaded,
  // the requests for content it set off have ended (record.unfinished says which count), and the page has stopped
  // changing. So the result is the page the user sees, not its skeleton, and Claude need not wait by itself.
  // Each request is waited for as long as record.awaited allows, and the requests no longer than REQUEST_WAIT_MS
  // in all: one still on its way then is named with the result (record.troubles). Loading, requests and the
  // page's stillness together take SETTLE_MS at most.
  // `linger`: a field that searches as it is typed into asks a moment after the typing (a debounce): what it
  // asks within so long of the step is the step's.
  async function settle(
    session,
    { quick = false, since = session.record.mark(), linger = 0 } = {},
  ) {
    const { tab } = session;
    const began = Date.now();
    const deadline = began + SETTLE_MS;
    await sleep(quick ? 30 : 120);
    // A page with a dialog open runs nothing until the dialog is answered.
    if (session.dialog) return;
    // The page it led to, loaded. A page can stay "loading" for ever (a frame inside it whose page never comes):
    // one that has sent and received nothing for a while is taken as it is.
    const loading = Date.now();
    while (
      tab.loading &&
      Date.now() < deadline &&
      (Date.now() - loading < 400 || session.record.quietFor() < LOAD_QUIET_MS)
    )
      await sleep(60);
    const until = Math.min(began + REQUEST_WAIT_MS, deadline);
    const awaited = () => Date.now() < until && session.record.awaited(since).length > 0;
    // What came back may set off more (a list, then its details): looked at again once the page is still.
    for (;;) {
      while (awaited() && !session.dialog) await sleep(50);
      if (session.dialog || Date.now() >= deadline) return;
      await stillPage(session, quick, deadline - Date.now());
      if (session.dialog) return;
      if (awaited()) continue;
      const left = began + linger - Date.now();
      if (left <= 0) return;
      const window = session.record.mark();
      await sleep(left);
      linger = 0;
      if (!session.record.requests({ since: window }).some((entry) => AWAITED.has(entry.type)))
        return;
    }
  }
  // Until the page's document has not changed for a moment (a short while, and `most` at most).
  async function stillPage({ page }, quick, most) {
    const limit = Math.max(0, Math.min(quick ? 600 : 2500, most));
    if (!limit) return;
    await soon(
      page
        .evaluate(
          (quiet, limit) =>
            new Promise((resolve) => {
              const done = () => {
                observer.disconnect();
                clearTimeout(timer);
                clearTimeout(stop);
                resolve();
              };
              let timer = setTimeout(done, quiet);
              const stop = setTimeout(done, limit);
              const observer = new MutationObserver(() => {
                clearTimeout(timer);
                timer = setTimeout(done, quiet);
              });
              observer.observe(document.documentElement, {
                childList: true,
                subtree: true,
                attributes: true,
                characterData: true,
              });
            }),
          quick ? 60 : 140,
          limit,
        )
        .catch(() => {}),
      // A page too busy to answer is not waited for beyond it.
      limit + 500,
    );
  }

  const refOf = (session, node) =>
    rememberRef(session, node, session.record.load(), () => `e${++serial}`);
  // Every helper and tool comes here for a reference. Its element may have been taken out of the page (the page
  // drew that part again) or have been in a frame since replaced: a node that is not in the page any more, or
  // whose frame is gone, is said to be from before, not read as nothing or acted on.
  async function handleOfRef(session, ref) {
    const node = session.refs.get(ref);
    // For words, Puppeteer gives the element they are in.
    const handle = node && (await node.elementHandle().catch(() => null));
    if (handle && (await handle.evaluate((el) => el.isConnected).catch(() => false))) return handle;
    void handle?.dispose().catch(() => {});
    throw pageError(
      `${ref} is from an earlier state of the page and is not on it any more: ${node?.load === session.record.load() ? 'the page drew that part again' : 'the page changed'}. Take a new snapshot, or find("words"), for its reference now.`,
    );
  }
  // The reference a snapshot gave an element, where one did.
  async function refOfHandle(session, handle) {
    const id = await handle.backendNodeId();
    for (const [key, ref] of session.ids)
      if (key.endsWith(`:${id}`) && session.refs.has(ref)) return ref;
    return null;
  }
  const isRef = (target) => typeof target === 'string' && /^e\d+$/.test(target);
  const nameOf = (session, target) => {
    if (!isRef(target)) return typeof target === 'string' ? JSON.stringify(target) : 'element';
    const node = session.refs.get(target);
    return node ? `${target} ${node.role} ${JSON.stringify(node.name ?? '')}` : target;
  };

  // What the markup of one document of a DOMSnapshot says and its accessibility tree does not, set on the tree's
  // nodes (`nodeOf`: backend node id → node): when a time is, how far a cell of a table reaches, which way a
  // column is sorted, that a block is text written line by line; what a link with no words is called (the title
  // of what is in it); what a button or link that is only an icon is called by its markup.
  function markupFacts(doc, strings, nodeOf) {
    const { nodes } = doc;
    const facts = { TIME: 1, TD: 1, TH: 1, PRE: 1 };
    (nodes?.attributes ?? []).forEach((pairs, index) => {
      for (let at = 0; at + 1 < pairs.length; at += 2) {
        if (strings[pairs[at]] !== 'title') continue;
        for (let up = index, far = 0; up >= 0 && far < 4; up = nodes.parentIndex[up], far += 1) {
          if (strings[nodes.nodeName[up]] !== 'A') continue;
          const link = nodeOf.get(nodes.backendNodeId[up]);
          if (link && !link.hint) link.hint = strings[pairs[at + 1]];
          break;
        }
        break;
      }
    });
    (nodes?.nodeName ?? []).forEach((name, index) => {
      const tag = strings[name];
      if (!facts[tag]) return;
      const node = nodeOf.get(nodes.backendNodeId[index]);
      if (!node) return;
      if (tag === 'PRE') node.pre = true;
      const pairs = nodes.attributes?.[index] ?? [];
      for (let at = 0; at + 1 < pairs.length; at += 2) {
        const key = strings[pairs[at]];
        const value = strings[pairs[at + 1]];
        if (tag === 'TIME' && key === 'datetime') node.datetime = value;
        else if (key === 'rowspan' && Number(value) > 1)
          node.rowspan = Math.min(Number(value), 500);
        else if (key === 'colspan' && Number(value) > 1) node.colspan = Math.min(Number(value), 50);
        else if (key === 'aria-sort' && /^(ascending|descending)$/.test(value)) node.sort = value;
      }
    });
    // A number field or slider of the browser's own says the value it holds. The tree gives its aria-valuenow
    // first, which pages leave behind the value: a component library's field moves it on commit, a script sets
    // the value and not the attribute.
    const held = nodes?.inputValue;
    (held?.index ?? []).forEach((index, at) => {
      const node = nodeOf.get(nodes.backendNodeId[index]);
      if (node && RANGED.has(node.role) && strings[nodes.nodeName[index]] === 'INPUT')
        node.value = strings[held.value[at]];
    });
    const kids = kidsOfSnapshot(nodes);
    // A button or link that is only an icon, and named by nothing: what its markup calls it (its id, the
    // class of its icon), so that two of them are told apart.
    (nodes?.backendNodeId ?? []).forEach((id, index) => {
      const node = nodeOf.get(id);
      if (!node || !UNNAMED_ROLES.has(node.role)) return;
      if (withoutIcons(node.name).trim() || withoutIcons(node.description).trim() || node.hint)
        return;
      const marks = [];
      const stack = [index];
      for (let seen = 0; stack.length && seen < 12 && marks.length < 3; seen += 1) {
        const at = stack.shift();
        if (nodes.nodeType[at] === 3 && withoutIcons(strings[nodes.nodeValue?.[at]]).trim()) return;
        const pairs = nodes.attributes?.[at] ?? [];
        for (let pair = 0; pair + 1 < pairs.length; pair += 2) {
          const key = strings[pairs[pair]];
          const value = (strings[pairs[pair + 1]] ?? '').trim();
          if (!value) continue;
          if (key === 'id' && at === index && value.length <= 40) marks.push(`#${value}`);
          else if (/^data-(testid|test|cy|qa)$/.test(key) && value.length <= 40) marks.push(value);
          else if (key === 'class')
            marks.push(
              ...value
                .split(/\s+/)
                .filter((kind) => ICON_CLASS.test(kind) && !ICON_SIZE.test(kind))
                .slice(0, 2)
                .map((kind) => `.${kind}`),
            );
        }
        stack.push(...kids(at));
      }
      if (marks.length) node.mark = [...new Set(marks)].slice(0, 3).join(' ');
    });
  }

  // Elements made to be clicked that are no control by their markup (a `div` with a handler, a link without an
  // address), in one document of a DOMSnapshot: real pages are full of them, and the accessibility tree does
  // not tell them from plain text. They are known by how the page treats the pointer over them (an onclick, a
  // tabindex, the pointer's hand), or by Chromium knowing that the page listens for clicks on them with nothing
  // in their markup (the choices of a home-made list of suggestions). Their backend node ids go into `found`:
  // their own, or where the tree has no node for them (it is styling to the tree), those of their first words.
  // `view`: the page's inner width, height and pixel ratio (the boxes are in the screen's pixels).
  function clickablesIn(doc, strings, { found, inTree, nodeOf, view: [width, height, ratio] }) {
    const { nodes, layout } = doc;
    const count = nodes?.parentIndex?.length ?? 0;
    if (!count) return;
    const kids = kidsOfSnapshot(nodes);
    const tagOf = (index) => strings[nodes.nodeName[index]] ?? '';
    const attributeOf = (index, name) => {
      const pairs = nodes.attributes?.[index] ?? [];
      for (let at = 0; at + 1 < pairs.length; at += 2)
        if (strings[pairs[at]] === name) return strings[pairs[at + 1]];
      return undefined;
    };
    const boxOf = new Map();
    const cursorOf = new Map();
    (layout?.nodeIndex ?? []).forEach((node, index) => {
      boxOf.set(node, layout.bounds[index]);
      cursorOf.set(node, strings[layout.styles?.[index]?.[0]]);
    });
    const small = (box) =>
      !box ||
      box[2] < 4 * ratio ||
      box[3] < 4 * ratio ||
      box[2] * box[3] > width * height * 0.6 * ratio * ratio;
    // The first words inside an element, as the nodes that hold them; `drawn`: only words that are drawn.
    const wordsOf = (index, drawn) => {
      let words = 0;
      const stack = [...kids(index)].reverse();
      while (stack.length && words < 4) {
        const node = stack.pop();
        if (nodes.nodeType[node] === 3) {
          if ((!drawn || boxOf.has(node)) && (strings[nodes.nodeValue?.[node]] ?? '').trim()) {
            found.add(nodes.backendNodeId[node]);
            words += 1;
          }
        } else stack.push(...[...kids(node)].reverse());
      }
    };
    const element = (index) => index >= 0 && nodes.nodeType[index] === 1;
    // What is inside the body, and what is in (or is) a control that holds what it contains: worked out in the
    // snapshot's order, where a node comes after its parent. A shadow tree's root comes under its host.
    const inBody = new Uint8Array(count);
    const held = new Uint8Array(count);
    const holder = (index) => {
      const tag = tagOf(index);
      const role = attributeOf(index, 'role') ?? '';
      return (
        (tag === 'A' && attributeOf(index, 'href') !== undefined) ||
        tag === 'BUTTON' ||
        tag === 'LABEL' ||
        tag === 'SUMMARY' ||
        role === 'button' ||
        role === 'link'
      );
    };
    for (let index = 0; index < count; index += 1) {
      const parent = nodes.parentIndex[index];
      inBody[index] = parent >= 0 && (tagOf(parent) === 'BODY' || inBody[parent]) ? 1 : 0;
      held[index] = element(index) && (holder(index) || (element(parent) && held[parent])) ? 1 : 0;
    }
    const NATIVE = new Set([
      'BUTTON',
      'INPUT',
      'SELECT',
      'TEXTAREA',
      'SUMMARY',
      'DETAILS',
      'LABEL',
      'OPTION',
      'IFRAME',
    ]);
    const ROLES =
      /^(button|link|checkbox|radio|switch|tab|menuitem|menuitemcheckbox|menuitemradio|option|combobox|textbox|searchbox|slider|spinbutton|treeitem|gridcell)$/;
    const native = (index) => {
      const tag = tagOf(index);
      const editable = attributeOf(index, 'contenteditable');
      return (
        NATIVE.has(tag) ||
        (tag === 'A' && attributeOf(index, 'href') !== undefined) ||
        ((tag === 'AUDIO' || tag === 'VIDEO') && attributeOf(index, 'controls') !== undefined) ||
        editable === '' ||
        editable === 'true' ||
        ROLES.test(attributeOf(index, 'role') ?? '')
      );
    };
    // Marked by the page: an onclick or a tabindex, or the pointer's hand over it (the outermost of those the
    // hand is over, as it is inherited), not inside a control. At most 300.
    let marked = 0;
    for (let index = 0; index < count && marked < 300; index += 1) {
      if (!element(index) || !inBody[index] || native(index)) continue;
      const handler =
        attributeOf(index, 'onclick') !== undefined || attributeOf(index, 'tabindex') !== undefined;
      if (!handler && cursorOf.get(index) !== 'pointer') continue;
      const parent = nodes.parentIndex[index];
      if (element(parent) && held[parent]) continue;
      if (
        !handler &&
        element(parent) &&
        tagOf(parent) !== 'BODY' &&
        cursorOf.get(parent) === 'pointer'
      )
        continue;
      if (small(boxOf.get(index))) continue;
      marked += 1;
      const id = nodes.backendNodeId[index];
      found.add(id);
      if (!inTree.has(id)) wordsOf(index, false);
    }
    // Listened to, as Chromium knows: not what is a control already or part of one, nor text typed into (an
    // editor made of a plain element); the document and what covers the page listen for everything.
    const control = (index) => {
      for (let at = index, up = 0; at >= 0 && up < 12; at = nodes.parentIndex[at], up += 1)
        if ((at === index ? CONTROL_TAGS : HOLDER_TAGS).has(tagOf(at))) return true;
      return false;
    };
    for (const index of nodes.isClickable?.index ?? []) {
      if (!element(index) || control(index) || attributeOf(index, 'contenteditable') !== undefined)
        continue;
      if (small(boxOf.get(index))) continue;
      const id = nodes.backendNodeId[index];
      if (!inTree.has(id)) {
        wordsOf(index, true);
        continue;
      }
      found.add(id);
      // An icon says what it is in its title, which the tree gives to no one.
      const title = attributeOf(index, 'title');
      if (title !== undefined) nodeOf.get(id).hint = title;
    }
  }

  // The elements made to be clicked that are no control by their markup (clickablesIn), and the facts of the
  // markup the tree does not give (markupFacts), from one DOMSnapshot of the page; null when it cannot be had.
  async function clickableNodes(session, tree) {
    const inTree = new Set();
    const nodeOf = new Map();
    const walk = (node) => {
      if (node.backendNodeId) {
        inTree.add(node.backendNodeId);
        nodeOf.set(node.backendNodeId, node);
      }
      for (const child of node.children ?? []) walk(child);
    };
    if (tree) walk(tree);
    try {
      const [taken, view] = await Promise.all([
        session.cdp.send('DOMSnapshot.captureSnapshot', { computedStyles: ['cursor'] }),
        session.page.evaluate(() => [innerWidth, innerHeight, devicePixelRatio]),
      ]);
      const found = new Set();
      for (const doc of taken.documents ?? []) {
        markupFacts(doc, taken.strings, nodeOf);
        clickablesIn(doc, taken.strings, { found, inTree, nodeOf, view });
      }
      return found;
    } catch {
      return null;
    }
  }

  // The page as the snapshot renders it, every line.
  async function renderPage(session, { within, ...options } = {}) {
    const { page } = session;
    // A heading stands for its section: the page from there to the next heading of its level.
    if (isRef(within) && session.refs.get(within)?.role === 'heading') {
      const { rendered, url } = await renderPage(session, { ...options, budget: Infinity });
      const part = sectionOf(rendered.all, within);
      if (part)
        return {
          rendered: { ...rendered, ...layOut(part, options.budget), all: part, modal: null },
          url,
        };
    }
    // A file the browser shows in a viewer of its own is not a page: there is nothing of it to read here.
    const kind = await page.evaluate(() => document.contentType).catch(() => '');
    if (kind === 'application/pdf') {
      const rendered = renderSnapshot({ role: 'RootWebArea', name: '', children: [] }, {});
      return { rendered: { ...rendered, pdf: true }, url: page.url() };
    }
    let root;
    if (within) root = await tools.handleOf(session, within);
    // A part that is not shown now (a menu closed again, a panel not chosen) has nothing in the tree: said as
    // that, not as a part with nothing in it.
    const hidden =
      !!root &&
      (await root
        // A box of `display: contents` has no box of its own, and is shown as its children are.
        .evaluate(
          (el) =>
            !el.checkVisibility({ visibilityProperty: true }) &&
            getComputedStyle(el).display !== 'contents',
        )
        .catch(() => false));
    const { tree, framesLeftOut } = await treeOf(session, root).finally(() => {
      if (root && root !== within) void root.dispose().catch(() => {});
    });
    const clickable = await clickableNodes(session, tree);
    const url = page.url();
    const rendered = renderSnapshot(tree, {
      refOf: (node) => refOf(session, node),
      origin: siteOf(url) ?? '',
      clickable,
      ...options,
    });
    rendered.framesLeftOut = framesLeftOut;
    rendered.hidden = hidden;
    return { rendered, url };
  }
  const headOf = async (session, url) =>
    `Page: ${(await session.page.title().catch(() => '')) || decodeURIComponent(url.split(/[?#]/)[0].split('/').pop() || '') || '(untitled)'}\nURL: ${url}`;
  function pageText(rendered, head, within, tight = false) {
    const modal = rendered.modal
      ? `\nA dialog is open (${rendered.modal}): what is behind it can be read, but not acted on until the dialog is closed. If what it asks is the user's to choose (cookies, consent, terms), leave it to them (handoff).`
      : '';
    const frames = rendered.framesLeftOut
      ? `\n(${rendered.framesLeftOut === 1 ? 'A frame' : `${rendered.framesLeftOut} frames`} inside this page did not answer and ${rendered.framesLeftOut === 1 ? 'is' : 'are'} left out (an embed or an ad that has not loaded, most often).)`
      : '';
    if (rendered.pdf)
      return `${head}\nThis address is a PDF file, shown in the browser's own viewer: its words cannot be read as text here (snapshot, find and text give nothing of it). A screenshot shows the part of it in view; in run, goto(address + "#page=4&navpanes=0&view=Fit") puts the whole of page 4 in one picture (view=FitH: as wide as the view, larger to read) and scroll(700) moves down. To have the file itself: await download() in run saves it on ${deviceName}, as the user's setting for downloads allows, and says where: a tool that reads files on that computer can read it there.`;
    if (!rendered.lines)
      return within
        ? `${head}\n(${rendered.hidden ? `${within} is on the page but not shown now (hidden, or closed), so there is nothing of it to read.` : `Nothing readable in ${within}: no words or controls in it.`})`
        : `${head}\n(The page shows nothing readable yet.)`;
    // Asked for shortly, ended shortly: how much more there is, and the first headings of it.
    if (rendered.dropped && tight) {
      const named = rendered.below.slice(0, 4);
      return `${head}${modal}\n${rendered.text}${frames}\n… ${rendered.dropped} more lines${named.length ? `, under ${named.map((name) => JSON.stringify(name)).join(', ')}${rendered.headings > named.length ? ` and ${rendered.headings - named.length} more headings` : ''}` : ''}: find("words"), or snapshot({ within: "<reference>" }).`;
    }
    if (!rendered.dropped) return `${head}${modal}\n${rendered.text}${frames}`;
    const some = rendered.below.length < rendered.headings;
    const below = rendered.below.length
      ? ` Further down${some ? ` (the first ${rendered.below.length} of ${rendered.headings} headings)` : ''}: ${rendered.below.map((name) => JSON.stringify(name)).join(', ')}.`
      : '';
    return `${head}${modal}\n${rendered.text}${frames}\n… ${rendered.dropped} more lines not shown.${below} To see more: find("words") searches the whole page; snapshot({ within: "<reference>" }) reads one part (a heading's reference: its section); snapshot({ outline: true }) lists every heading; snapshot({ interactive: true }) gives only what can be acted on.`;
  }
  // The page as text. A look at the whole page is kept, so that what a later step changed can be said.
  async function snapshotText(
    session,
    {
      within,
      interactive = false,
      urls = false,
      outline = false,
      budget,
      limit,
      remember = true,
    } = {},
  ) {
    const tight = limit !== undefined || budget < 8000;
    if (limit !== undefined) budget = capOf(limit, budget);
    // What ends a page cut short is part of what was asked for.
    if (tight && Number.isFinite(budget)) budget = Math.max(300, budget - 220);
    const { rendered, url } = await renderPage(session, {
      within,
      interactive,
      urls,
      outline,
      ...(budget ? { budget } : {}),
    });
    // What Claude was given; a look its code took for itself is not that.
    if (remember && !within && !interactive && !urls && !outline)
      keepSeen(session, url, rendered.all);
    if (outline && !rendered.lines)
      return `${await headOf(session, url)}\n(The page has no headings. find("words") searches it; snapshot() reads it.)`;
    // A page without headings to go by (an application) is outlined by its parts, and says so.
    const parts = rendered.byParts
      ? `\n(The page has ${rendered.all.some((entry) => entry.heading) ? 'only one heading' : 'no headings'}, so these are its parts: snapshot({ within: "<reference>" }) reads one. find("words") searches it; snapshot() reads it.)`
      : '';
    return pageText(rendered, `${await headOf(session, url)}${parts}`, within, tight);
  }
  // The page after a step, said as shortly as it can be: that it reads the same, what changed when that is
  // short, the page itself otherwise.
  // `whole`: the page itself where what changed cannot be said shortly; without it, nothing is said then.
  // The page as Claude last had it, or as it was before the steps of a run: what is said to have changed is
  // changed from that. `touched`: something was done to the page since without the page being looked at.
  const keepSeen = (session, url, all, more = {}) => {
    session.seen = { url, all, load: session.record.load(), ...more };
    session.touched = false;
  };
  // The same document still (another place in it, at most): its references hold, and a change can be said.
  const sameDocument = (session, seen, url) =>
    !!seen && seen.url.split('#')[0] === url.split('#')[0] && seen.load === session.record.load();
  async function lookAgain(session, { budget = 8000 } = {}) {
    const before = session.seen;
    const { rendered, url } = await renderPage(session, { budget });
    if (sameDocument(session, before, url)) {
      const diff = diffSnapshots(before.all, rendered.all);
      keepSeen(session, url, rendered.all);
      // Elements the page drew again are the same to read, under new references.
      const again = diff?.renumbered ?? [];
      const drawn = again.length
        ? again.length <= 12
          ? `\nDrawn again, the same under new references: ${again
              .map((one) => `${one.was}→${one.now}`)
              .join(', ')}.`
          : `\n${again.length} elements were drawn again and have new references: take a snapshot before using a reference from before.`
        : '';
      if (diff && !diff.changed) return `The page reads the same as before.${drawn}`;
      if (diff) return `What changed on the page (+ new, ~ changed, - gone):\n${diff.text}${drawn}`;
    }
    keepSeen(session, url, rendered.all);
    return pageText(rendered, await headOf(session, url));
  }
  // What a run that failed is given of the page. An error of the code's own: where the page is now if it
  // moved, and nothing of what it shows. An error about the page (nothing matches, something in the way,
  // several alike, the time of the run used up) says what to do in its message; a short piece of the page
  // comes with it: the dialog that is open, else what the steps changed before the error, else on another
  // document the start of that page.
  async function pageAfterError(session, failure, before) {
    const seen = session.seen;
    const url = session.page.url();
    const moved = !sameDocument(session, seen, url);
    const now = url !== before || moved ? `Now at: ${url}` : '';
    if (!failure?.aboutPage) return now;
    const { rendered } = await renderPage(session, { budget: Infinity });
    keepSeen(session, url, rendered.all);
    const short = (text) => {
      if (text.length <= ERROR_PAGE_CHARS) return text;
      const cut = text.slice(0, ERROR_PAGE_CHARS);
      return `${cut.slice(0, cut.lastIndexOf('\n'))}\n… (more: snapshot() reads the page as it is now)`;
    };
    if (rendered.modal) {
      const lines = rendered.all.filter((entry) => entry.inModal);
      const laid = layOut(lines, ERROR_PAGE_CHARS);
      const ref = lines[0]?.ref;
      return `${now ? `${now}\n` : ''}A dialog is open (${rendered.modal}):\n${laid.text}${laid.dropped ? `\n… ${laid.dropped} more lines of it: snapshot({ within: "${ref ?? 'dialog'}" })` : ''}`;
    }
    if (moved)
      return pageText(
        { ...rendered, ...layOut(rendered.all, ERROR_PAGE_CHARS) },
        await headOf(session, url),
        undefined,
        true,
      );
    const diff = diffSnapshots(seen.all, rendered.all);
    return diff?.changed
      ? short(`What changed on the page (+ new, ~ changed, - gone):\n${diff.text}`)
      : now;
  }
  // 1st, 2nd, 3rd, 4th, 11th, 21st.
  const nth = (n) =>
    `${n}${[11, 12, 13].includes(n % 100) ? 'th' : (['th', 'st', 'nd', 'rd'][n % 10] ?? 'th')}`;
  async function findText(session, words, { within, context, from, limit } = {}) {
    const query = String(words ?? '').trim();
    if (!query) throw new Error('find needs the words to look for');
    const { rendered } = await renderPage(session, { within, budget: Infinity });
    const given = (value) =>
      value !== undefined && value !== null && Number.isFinite(Number(value));
    const first = given(from) ? Math.max(1, Math.floor(Number(from))) : 1;
    const most = given(limit) ? Math.max(1, Math.min(100, Math.floor(Number(limit)))) : 20;
    const after = given(context) ? Math.max(0, Math.min(20, Number(context))) : undefined;
    if (rendered.pdf) return pageText(rendered, await headOf(session, session.page.url()));
    const { text, found, shown } = findInSnapshot(rendered.all, query, {
      from: first,
      limit: most,
      ...(after === undefined ? {} : { context: after }),
    });
    const asked = patternOf(query) ? query : JSON.stringify(query);
    if (!found)
      return `Nothing on the page reads ${asked}. (find reads the page as snapshot writes it, line by line: text and names of controls, in frames too. What a picture shows is not there. Words split between two lines there are not found together: try fewer words, or a /regex/.)`;
    if (first > found)
      return `There are ${found} lines with ${asked}; none from the ${nth(first)} on.`;
    const last = Math.min(found, first + most - 1, Math.max(shown, first));
    const some =
      first > 1 || last < found
        ? ` (the ${first === 1 ? 'first ' : ''}${first === 1 ? last : `${nth(first)} to ${nth(last)}`} shown${last < found ? `; the rest: from: ${last + 1}` : ''})`
        : '';
    const how =
      after === undefined
        ? 'a short line with the two lines after it'
        : after
          ? `with the ${after} line${after === 1 ? '' : 's'} after it`
          : 'no lines after it';
    return `${found} line${found === 1 ? '' : 's'} with ${asked}${some}, each under its heading and what it is in (${how}):\n${text}`;
  }

  // A picture of the page as it is drawn, in the page's own pixels where it fits, so that a place in the
  // picture is the same place on the page.
  async function picture(session, { target, fullPage = false } = {}) {
    const { page, tab } = session;
    let image;
    // How wide what is drawn is in the page's own pixels: a picture is made that wide where it fits, so that a
    // place in it is the same place on the page (a screen that packs its pixels closer draws more of them).
    let own = null;
    const handle = target ? await tools.handleOf(session, target) : null;
    if (handle) await handle.scrollIntoView().catch(() => {});
    // A whole page taller than a picture is kept is taken from its top only, by a clip: no picture of all of it
    // is drawn and decoded. How much it is of the page is said.
    let top = null;
    await withoutPointer(tab.id, async () => {
      if (fullPage) {
        const [wide, tall] = await page.evaluate(() => [
          document.documentElement.scrollWidth,
          document.documentElement.scrollHeight,
        ]);
        const most = Math.floor(PICTURE_TALL * Math.max(1, wide / PICTURE_WIDTH));
        if (tall > most) top = { most, tall };
        const bytes = await page.screenshot(
          top
            ? {
                type: 'png',
                clip: { x: 0, y: 0, width: wide, height: most },
                captureBeyondViewport: true,
              }
            : { type: 'png', fullPage: true },
        );
        image = nativeImage.createFromBuffer(Buffer.from(bytes));
      } else if (handle) {
        const bytes = await handle.screenshot({ type: 'png' });
        image = nativeImage.createFromBuffer(Buffer.from(bytes));
      } else if (session.metrics) {
        // A page shown at another size than the panel's is drawn by the page's own debugger.
        const bytes = await page.screenshot({ type: 'png' });
        image = nativeImage.createFromBuffer(Buffer.from(bytes));
      } else {
        image = await host.contentsOf(tab.id).capturePage();
      }
    });
    if (fullPage)
      own = await page.evaluate(() => document.documentElement.scrollWidth).catch(() => null);
    else if (handle)
      own = Math.round((await handle.boundingBox().catch(() => null))?.width ?? 0) || null;
    if (handle && handle !== target) void handle.dispose().catch(() => {});
    if (!image || image.isEmpty()) throw new Error('The page could not be drawn');
    // What of the page the window shows: on a phone's screen that can be less than the page lays itself out to.
    const view = target
      ? null
      : await page
          .evaluate(() => [
            Math.round(window.visualViewport?.width ?? window.innerWidth),
            Math.round(window.visualViewport?.height ?? window.innerHeight),
          ])
          .catch(() => null);
    const drawn = image.getSize();
    if (!own && view && !fullPage) own = view[0];
    const width = Math.min(PICTURE_WIDTH, own ?? drawn.width, drawn.width);
    if (drawn.width !== width) image = image.resize({ width, quality: 'good' });
    if (image.getSize().height > PICTURE_TALL)
      image = image.crop({ x: 0, y: 0, width: image.getSize().width, height: PICTURE_TALL });
    const shown = image.getSize();
    let note = `${shown.width}×${shown.height}`;
    const scaled = own && shown.width !== own;
    if (scaled)
      note += `; ${target ? 'the element' : 'the page'} is ${own} wide, so a place in the picture × ${(own / shown.width).toFixed(2)} is the place ${target ? 'in it' : 'on the page'}`;
    else if (target) note += ', the element only, in page pixels';
    else if (view) note += fullPage && !top ? ', the whole page, in page pixels' : ', page pixels';
    if (top)
      note += `; the top ${top.most} of the page's ${top.tall} pixels of height (further down: a screenshot of an element there)`;
    return {
      type: 'image',
      data: image.toJPEG(72).toString('base64'),
      mimeType: 'image/jpeg',
      width: shown.width,
      height: shown.height,
      note,
    };
  }

  // The page shown as another device or under other conditions would see it, until put back.
  async function emulate(session, options) {
    const { page } = session;
    const { PredefinedNetworkConditions } = await loadPuppeteer();
    session.cdp ??= await page.createCDPSession();
    const cdp = (method, params = {}) => session.cdp.send(method, params);
    // Asked without a word: what is emulated now, nothing changed.
    if (options === undefined) {
      const now = emulationSaid(session.emulation);
      return now ? `Emulating: ${now}.` : 'Nothing is emulated.';
    }
    if (options === null || options === false) {
      await Promise.all(
        [
          page.setViewport(null),
          page.emulateMediaFeatures([]),
          page.emulateMediaType(),
          page.emulateNetworkConditions(null),
          page.emulateCPUThrottling(null),
          page.emulateTimezone(),
          cdp('Emulation.setUserAgentOverride', { userAgent: '' }),
          cdp('Emulation.clearGeolocationOverride'),
          cdp('Emulation.setLocaleOverride', {}),
          page.setOfflineMode(false),
        ].map((step) => Promise.resolve(step).catch(() => {})),
      );
      session.emulation = {};
      await shownAnew(session.tab.id);
      return 'Emulation is off: the page is shown as this browser shows it.';
    }
    if (typeof options !== 'object')
      throw new Error('emulate takes an object of settings, or null');
    const unknown = Object.keys(options).filter((key) => !EMULATED.includes(key));
    if (unknown.length)
      throw new Error(
        `emulate does not know ${unknown.map((key) => JSON.stringify(key)).join(', ')}. It takes: ${EMULATED.join(', ')}.`,
      );
    const now = { ...session.emulation };
    // A device by name is its screen, its touch and what it tells sites it is, together.
    if (options.device) {
      const { KnownDevices } = await loadPuppeteer();
      const wanted = String(options.device).toLowerCase().replace(/\s+/g, ' ').trim();
      const name = Object.keys(KnownDevices).find((key) => key.toLowerCase() === wanted);
      if (!name)
        throw new Error(
          `emulate: no device called ${JSON.stringify(options.device)}. Some that there are: "iPhone 15", "iPhone 15 Pro Max", "iPhone SE", "Pixel 5", "Galaxy S9+", "iPad", "iPad Pro 11" (and each with " landscape"). Or give width, height, mobile and userAgent yourself.`,
        );
      const device = KnownDevices[name];
      options = {
        width: device.viewport.width,
        height: device.viewport.height,
        mobile: device.viewport.isMobile,
        touch: device.viewport.hasTouch,
        scale: device.viewport.deviceScaleFactor,
        userAgent: device.userAgent,
        ...options,
      };
      now.device = name;
    } else if (Object.hasOwn(options, 'device') || Object.hasOwn(options, 'width'))
      now.device = undefined;
    const has = (key) => Object.hasOwn(options, key);
    // Whether how the page looks was changed: its size, or what its style sheets and scripts ask of the screen.
    const looks = [
      'width',
      'height',
      'mobile',
      'touch',
      'scale',
      'colorScheme',
      'reducedMotion',
      'media',
    ].some(has);
    if (has('width') || has('height') || has('mobile') || has('touch') || has('scale')) {
      const size = await page.evaluate(() => [window.innerWidth, window.innerHeight]);
      const viewport = {
        width: Math.round(Number(options.width ?? now.viewport?.width ?? size[0])),
        height: Math.round(Number(options.height ?? now.viewport?.height ?? size[1])),
        isMobile: !!(options.mobile ?? now.viewport?.isMobile),
        hasTouch: !!(options.touch ?? options.mobile ?? now.viewport?.hasTouch),
        // 0: as dense as the screen is (nothing emulated), unless a density is asked for.
        deviceScaleFactor: Number(options.scale ?? now.viewport?.deviceScaleFactor ?? 0),
      };
      await page.setViewport(viewport);
      now.viewport = viewport;
    }
    const features = { ...now.features };
    if (has('colorScheme')) features['prefers-color-scheme'] = options.colorScheme;
    if (has('reducedMotion'))
      features['prefers-reduced-motion'] = options.reducedMotion ? 'reduce' : null;
    if (has('colorScheme') || has('reducedMotion')) {
      await page.emulateMediaFeatures(
        Object.entries(features)
          .filter(([, value]) => value)
          .map(([name, value]) => ({ name, value: String(value) })),
      );
      now.features = features;
    }
    if (has('media')) {
      await page.emulateMediaType(options.media || undefined);
      now.media = options.media || undefined;
    }
    if (has('network')) {
      const name = options.network;
      if (!name) {
        await page.setOfflineMode(false);
        await page.emulateNetworkConditions(null);
      } else if (String(name).toLowerCase() === 'offline') await page.setOfflineMode(true);
      else {
        const preset = PredefinedNetworkConditions[name];
        if (!preset)
          throw new Error(
            `emulate: network is one of ${['offline', ...Object.keys(PredefinedNetworkConditions)].map((item) => JSON.stringify(item)).join(', ')}, or null`,
          );
        await page.setOfflineMode(false);
        await page.emulateNetworkConditions(preset);
      }
      now.network = name || undefined;
    }
    if (has('cpu')) {
      await page.emulateCPUThrottling(options.cpu ? Number(options.cpu) : null);
      now.cpu = options.cpu || undefined;
    }
    if (has('userAgent')) now.userAgent = options.userAgent || undefined;
    if (has('timezone')) {
      await page.emulateTimezone(options.timezone || undefined);
      now.timezone = options.timezone || undefined;
    }
    if (has('locale')) {
      // How dates and numbers are written.
      await cdp(
        'Emulation.setLocaleOverride',
        options.locale ? { locale: String(options.locale) } : {},
      );
      now.locale = options.locale || undefined;
    }
    // What the page is told it is shown by, and in which language (navigator.language, Accept-Language):
    // one setting of the browser's, so both are given together.
    if (has('userAgent') || has('locale'))
      await cdp('Emulation.setUserAgentOverride', {
        userAgent: String(now.userAgent ?? ''),
        ...(now.locale ? { acceptLanguage: String(now.locale) } : {}),
      });
    if (has('geolocation')) {
      if (options.geolocation)
        await cdp('Emulation.setGeolocationOverride', { accuracy: 50, ...options.geolocation });
      else await cdp('Emulation.clearGeolocationOverride');
      now.geolocation = options.geolocation || undefined;
    }
    session.emulation = now;
    // The page hears of a look that changed (a media query's change, a resize) as it next draws, not as the
    // setting is taken: read at once, it still says the old one. So it is drawn once before the code goes on.
    if (looks) await shownAnew(session.tab.id);
    const said = emulationSaid(now);
    return said
      ? `Emulating: ${said}. It stays (the user sees it too) until emulate(null).`
      : 'Nothing is emulated.';
  }
  function emulationSaid(now = {}) {
    const parts = [];
    if (now.device) parts.push(now.device);
    if (now.viewport)
      parts.push(
        `${now.viewport.width}×${now.viewport.height}${now.viewport.isMobile ? ' mobile' : ''}${now.viewport.deviceScaleFactor ? ` @${now.viewport.deviceScaleFactor}x` : ''}`,
      );
    for (const [name, value] of Object.entries(now.features ?? {}))
      if (value) parts.push(`${name}: ${value}`);
    if (now.media) parts.push(`media ${now.media}`);
    if (now.network) parts.push(`network ${now.network}`);
    if (now.cpu) parts.push(`CPU ${now.cpu}× slower`);
    if (now.userAgent && !now.device) parts.push('a user agent');
    if (now.timezone) parts.push(`timezone ${now.timezone}`);
    if (now.locale) parts.push(`locale ${now.locale}`);
    if (now.geolocation) parts.push('a location');
    return parts.join(', ');
  }

  // Another tab for the code of a run that works on two at once.
  async function otherSession(session, id, call) {
    if (id === undefined || id === null) {
      // The window the page has just opened: it may be a moment in coming.
      for (
        let tries = 0;
        tries < 20 && !session.openedNow?.some((one) => host.find(one));
        tries += 1
      )
        await sleep(100);
      id = [...(session.openedNow ?? [])].reverse().find((one) => host.find(one));
      // The page opened none: null, for the code to go on without it (`(await tab()) ?? page`).
      if (!id) return null;
    }
    const tab = host.find(String(id));
    if (!tab) throw new Error(`There is no tab ${id}. The tabs tool lists them.`);
    if (tab.id === session.tab.id) return session;
    if (tab.url) await gate(siteOf(tab.url));
    const other = await sessionOf(tab);
    // Claude's call works this tab too, until it ends: what happens on its page is Claude's doing. It was named,
    // so its page may be left for another address (`mayLeave`).
    other.named = true;
    other.scope = session.scope;
    call.cleanup.push(host.hold(tab.id), () => (other.named = false));
    return other;
  }
  // A new tab opened by the code of a run, behind the one in view, at `url`.
  async function newTab(session, url, call) {
    const address = String(url ?? '').trim();
    if (!/^(https?|file):/i.test(address))
      throw new Error('openTab needs a full address starting with http://, https:// or file://');
    await gate(siteOf(address));
    const tab = host.open('', { background: true, after: session.tab.id });
    owner.set(tab.id, session.scope.key);
    const other = await sessionOf(tab);
    other.scope = session.scope;
    call.cleanup.push(host.hold(tab.id));
    const since = other.record.mark();
    await arrive(other, address);
    await settle(other, { since });
    return other;
  }
  // The file at an address (the page's own, unless another is given), saved as the browser saves a download:
  // where the user's settings say, if they allow it. For what the browser shows and Claude cannot read (a PDF).
  async function download(session, url) {
    const address = String(url ?? session.page.url()).trim();
    if (!/^https?:/i.test(address))
      throw new Error('download needs an address starting with http:// or https://');
    await gate(siteOf(address));
    const done = new Promise((resolve) => (session.downloading = resolve));
    try {
      host.contentsOf(session.tab.id).downloadURL(address);
      const said = await soon(done, DOWNLOAD_WAIT_MS);
      return said === NOT_YET
        ? `The download of ${address} has not ended after ${DOWNLOAD_WAIT_MS / 1000}s (nothing came, or it is large): how it ends is said with a later result.`
        : said;
    } finally {
      session.downloading = null;
    }
  }
  async function closeTab(session, id) {
    const tab = host.find(String(id ?? ''));
    if (!tab) throw new Error(`There is no tab ${id}. The tabs tool lists them.`);
    if (tab.id === session.tab.id)
      throw new Error(
        `closeTab(${JSON.stringify(tab.id)}): that is the tab this code runs on. Close it with the tabs tool after the run.`,
      );
    await closeFor(tab);
    return listTabs(session.scope);
  }
  // What Claude's code worked out that is too large to return (a trace, a table), written to the folder
  // downloads go to, under the same setting as downloads.
  async function saveFile(session, name, data) {
    const base = path.basename(String(name ?? '').trim()).replace(/[<>:"|?*\u0000-\u001f]/g, '_');
    if (!base || base === '.' || base === '..')
      throw new Error('save(name, data) needs a file name, such as "trace.json"');
    // Bytes made by Claude's code are of its own realm: known by what they are, not by their class.
    const bytes =
      typeof data === 'string'
        ? Buffer.from(data, 'utf8')
        : ArrayBuffer.isView(data)
          ? Buffer.from(data.buffer, data.byteOffset, data.byteLength)
          : Object.prototype.toString.call(data) === '[object ArrayBuffer]'
            ? Buffer.from(data)
            : Buffer.from(JSON.stringify(data, null, 2) ?? '', 'utf8');
    const policy = host.settings().agentDownloads;
    const refused = (why) => new BrowserRefusal(`${base} was not saved: ${why}`);
    if (policy === 'block')
      throw refused(
        `downloads by Claude are turned off in this browser's settings on ${deviceName}. Tell the user.`,
      );
    if (policy !== 'allow') {
      const site = siteOf(session.tab.url);
      const answer = await askFor('download', {
        host: site ? hostOf(site) : '',
        names: [base],
        tab: session.tab.id,
      });
      if (answer === null)
        throw refused(
          `the browser panel on ${deviceName} asked the user, who has not answered. Tell the user, and try again when they are there.`,
        );
      if (!answer) throw refused('the user did not allow it. Do not try another way.');
    }
    const folder = host.downloadDir();
    const parsed = path.parse(base);
    let target = path.join(folder, base);
    for (let count = 1; count < 1000 && existsSync(target); count += 1)
      target = path.join(folder, `${parsed.name} (${count})${parsed.ext}`);
    writeFileSync(target, bytes);
    return `${target} on ${deviceName} (${bytes.length} bytes)`;
  }

  const tools = createToolbox({
    handleOfRef,
    refOfHandle,
    nameOf,
    settle,
    refusalOf,
    waitForUser,
    arrive,
    snapshotText,
    findText,
    picture,
    emulate,
    otherSession,
    newTab,
    closeTab,
    saveFile,
    download,
    // The lines of a script or a page around a place: "http://…/app.js:98", or a path of the page's site.
    sourceAround: async (session, where, context) => {
      // A place ("/app.js:98"), lines from one to another ("/app.js:60-140"), or the start of a file ("/app.js").
      const asked = String(where ?? '').trim();
      const range = /^(.*?):(\d+)-(\d+)$/.exec(asked);
      const place = range ? null : /^(.*?):(\d+)(?::\d+)?$/.exec(asked);
      if (!asked)
        throw new Error('source needs a place: "/app.js:98", "/app.js:60-140" or "/app.js"');
      const address = new URL(
        (range ?? place)?.[1] || (range || place ? '/' : asked),
        session.page.url(),
      ).href;
      const from = range ? Number(range[2]) : 1;
      const to = range ? Math.max(from, Number(range[3])) : 200;
      const lines = place
        ? await session.record.sourceAround(address, place[2], context)
        : await session.record.sourceAround(
            address,
            Math.floor((from + to) / 2),
            Math.ceil((to - from) / 2),
            false,
          );
      if (lines === null)
        throw new Error(
          `source: ${address} was not loaded by this page since it was first used here (reload the page, then ask again).`,
        );
      return lines;
    },
    // What listens on an element and on what it is in, up to the document: the event, where the handler is
    // written and how it begins.
    listenersOf: async (session, handle) => {
      session.cdp ??= await session.page.createCDPSession();
      // The handler's own text is only given for objects of a named group, so the chain is made in one.
      const group = 'listeners';
      const send = (method, params) => session.cdp.send(method, params);
      const said = [];
      let own = false;
      try {
        const chain = await send('Runtime.callFunctionOn', {
          objectId: handle.remoteObject().objectId,
          objectGroup: group,
          functionDeclaration: `function () {
            const out = [];
            for (let at = this; at && out.length < 12; at = at.parentElement) out.push(at);
            out.push(document, window);
            return out;
          }`,
        });
        const { result: items = [] } = await send('Runtime.getProperties', {
          objectId: chain.result.objectId,
          ownProperties: true,
        });
        for (const item of items) {
          const objectId = item.value?.objectId;
          if (!/^\d+$/.test(item.name) || !objectId) continue;
          const { listeners = [] } = await send('DOMDebugger.getEventListeners', {
            objectId,
          }).catch(() => ({}));
          if (!listeners.length) continue;
          const name = await send('Runtime.callFunctionOn', {
            objectId,
            returnByValue: true,
            functionDeclaration: `function () {
              if (this === window) return 'window';
              if (this === document) return 'document';
              const kinds = typeof this.className === 'string' ? this.className.trim().split(/\\s+/).filter(Boolean).slice(0, 2) : [];
              return '<' + this.localName + (this.id ? '#' + this.id : '') + kinds.map((kind) => '.' + kind).join('') + '>';
            }`,
          })
            .then((answer) => answer.result.value)
            .catch(() => 'element');
          if (item.name === '0') own = true;
          said.push(`${item.name === '0' ? 'on the element itself, ' : 'on '}${name}:`);
          for (const one of listeners.slice(0, 12)) {
            const code = String(one.handler?.description ?? '')
              .replace(/\s+/g, ' ')
              .trim();
            said.push(
              `  ${one.type}${one.useCapture ? ' (capture)' : ''}${one.once ? ' (once)' : ''} — line ${one.lineNumber + 1}${code ? `: ${code.length > 160 ? `${code.slice(0, 160)}…` : code}` : ''}`,
            );
          }
          if (listeners.length > 12) said.push(`  … and ${listeners.length - 12} more`);
        }
      } finally {
        void send('Runtime.releaseObjectGroup', { objectGroup: group }).catch(() => {});
      }
      if (!said.length)
        return 'Nothing listens on this element, nor on anything it is in: a click on it does only what the browser does by itself (a link, a button of a form, a label).';
      if (!own) said.unshift('Nothing listens on the element itself; what it is in does:');
      return said.join('\n');
    },
    inspectStyles,
    measure,
    coverageOf,
    describe,
    kept,
  });
  const toolbox = tools.toolbox;

  // What Claude should know besides what it asked for: a dialog waiting, a navigation stopped, a tab opened.
  // Only a result gives out an ID. Code that ran before this question cannot look up its ID
  // in a live helper and accidentally answer it in place of an earlier one.
  const dialogNote = (session) => {
    if (takeover)
      return 'The user is answering a page dialog. Read the page again after they hand back the browser.';
    const token = (session.dialog.token ??= randomUUID());
    return `The page is asking (${session.dialog.type}): ${JSON.stringify(session.dialog.message)}. Nothing else on the page runs until it is answered: in a new run on ${session.tab.id}, use await dialog.accept("${token}") or await dialog.dismiss("${token}").`;
  };
  function notesOf(session) {
    const notes = session.notes.splice(0);
    if (session.dialog) notes.push(dialogNote(session));
    for (const id of session.opened.splice(0)) {
      const tab = host.find(id);
      if (tab)
        notes.push(`The page opened a new tab ${id}: ${tab.url}. Work on it with tab: "${id}".`);
    }
    return notes.length ? `\n\nNote: ${notes.join('\nNote: ')}` : '';
  }
  const textResult = (text, images = []) => ({
    content: [
      { type: 'text', text },
      ...images.map(({ data, mimeType }) => ({ type: 'image', data, mimeType })),
    ],
  });

  // What the page reported while a step ran: its errors and the requests that failed.
  function troublesOf(session, from, during) {
    const text = session.record.troubles(from);
    return text ? `${during}, the page reported:\n${text}` : '';
  }
  // The same, with the line of source each uncaught error points at (the first two). The objects the page
  // logged are written out first.
  const troublesWithSource = async (session, from, during) => {
    await session.record.settled();
    return withSource(session, troublesOf(session, from, during), 2);
  };
  // Under an uncaught error's first place in the stack, the line of source that is there.
  async function withSource(session, text, most) {
    if (!text.includes('[uncaught error]')) return text;
    const lines = text.split('\n');
    let shown = 0;
    for (let index = 0; index < lines.length && shown < most; index += 1) {
      const place = /^\s+at .*?\(?(https?:\/\/[^\s)]+?):(\d+):(\d+)\)?$/.exec(lines[index]);
      if (!place || !lines[index - 1]?.includes('[uncaught error]')) continue;
      const source = await session.record.sourceAt(place[1], place[2], place[3]).catch(() => '');
      if (!source) continue;
      shown += 1;
      lines.splice(index + 1, 0, `      ${place[2]} | ${source}`);
      index += 1;
    }
    return lines.join('\n');
  }

  async function open({ url, newTab = false, interactive = false, limit, tab: tabId } = {}) {
    const address = String(url ?? '').trim();
    const blank = address === 'about:blank';
    if (!blank && !/^(https?|file):/i.test(address))
      throw new BrowserRefusal(
        'open needs a full address starting with http://, https:// or file:// (or about:blank for an empty page)',
      );
    if (!blank) await gate(siteOf(address));
    // A call that names no tab does not replace a page of the user's, or of another conversation's Claude: the
    // address opens beside it, in a tab of this Claude's, as it would with newTab.
    const scope = scopeNow();
    const there = newTab || tabId ? null : usualTab(scope);
    const beside = there && owner.get(there.id) !== scope.key && !emptyTab(there) ? there : null;
    if (newTab || beside) {
      const tab = host.open('', { background: true });
      take(tab);
      owner.set(tab.id, scope.key);
      tabId = tab.id;
    }
    return work(
      tabId,
      async (session) => {
        if (session.dialog) return textResult('The address was not opened. ' + dialogNote(session));
        act('navigate', blank ? '' : hostOf(siteOf(address) ?? address));
        const from = session.record.mark();
        let response;
        try {
          response = await arrive(session, address);
        } catch (error) {
          if (refusalOf(error)) throw refusalOf(error);
          throw new Error(`Could not open ${address}: ${String(error?.message ?? error)}`);
        }
        const whose = beside && byClaude(beside) ? "another session's" : "the user's";
        const head = `Tab ${session.tab.id}${beside ? ` (new; ${whose} tab ${beside.id} was left as it is)` : ''}`;
        if (blank) return textResult(`${head}\nAn empty page.`);
        await settle(session, { since: from });
        if (session.dialog) return textResult(head + notesOf(session));
        const status = response?.status();
        const parts = [head];
        if (status >= 400) parts.push(`HTTP ${status}`);
        if (status === 401 && response.headers()['www-authenticate'])
          parts.push(
            'The site asks for an HTTP sign-in. With a name and password from the user: run `await page.authenticate({ username, password }); await goto(url)`. Otherwise hand the step to the user.',
          );
        parts.push(
          await snapshotText(session, { interactive, budget: 8000, limit: limit ?? undefined }),
        );
        const text = parts.join('\n');
        // Where the data came from, said as it comes: the way to the whole of it.
        const fetched = session.record.fetchedText(from);
        const troubles = await troublesWithSource(session, from, 'While loading');
        return textResult(
          `${text}${fetched ? `\n\n${fetched}` : ''}${troubles ? `\n\n${troubles}` : ''}${notesOf(session)}`,
        );
      },
      { gated: false },
    );
  }

  // How much of a page a caller asked to be given at most, in characters.
  const capOf = (limit, usual) =>
    Number.isFinite(Number(limit)) && Number(limit) > 0
      ? Math.max(300, Math.min(60_000, Math.floor(Number(limit))))
      : usual;
  function snapshot({ tab: tabId, within, interactive, urls, outline, limit } = {}) {
    return work(tabId, async (session, tab) => {
      if (!tab.url) return textResult('The tab is empty. Open a page with open.');
      if (session.dialog) return textResult(dialogNote(session));
      act('read');
      return textResult(
        `${await snapshotText(session, { within, interactive, urls, outline, budget: 16_000, limit: limit ?? undefined })}${notesOf(session)}`,
      );
    });
  }

  function find({ tab: tabId, text, within, context, from, limit } = {}) {
    return work(tabId, async (session, tab) => {
      if (!tab.url) return textResult('The tab is empty. Open a page with open.');
      if (session.dialog) return textResult(dialogNote(session));
      act('read');
      return textResult(
        `${await findText(session, text, { within, context, from, limit })}${notesOf(session)}`,
      );
    });
  }

  function screenshot({ tab: tabId, target, fullPage } = {}) {
    return work(tabId, async (session, tab) => {
      if (!tab.url) return textResult('The tab is empty. Open a page with open.');
      if (session.dialog) return textResult(dialogNote(session));
      act('look');
      const image = await picture(session, { target, fullPage });
      return textResult(
        `${[await session.page.title().catch(() => ''), session.page.url()].filter(Boolean).join(' — ')} (${image.note})${notesOf(session)}`,
        [image],
      );
    });
  }

  // The page's console and its network requests, from the record kept since Claude first used the tab.
  const sinceWhen = (session) =>
    session.recordedFrom === 'attach'
      ? '\n(This page was open before Claude first used the tab, so what it said and loaded before then is not here. Reload it to record its load.)'
      : '';
  function consoleTool({ tab: tabId, level, filter, all } = {}) {
    return work(tabId, async (session) => {
      await session.record.settled();
      return textResult(
        `${await withSource(session, session.record.consoleText({ level, filter, all }), 6)}${sinceWhen(session)}${notesOf(session)}`,
      );
    });
  }
  function network({ tab: tabId, id, filter, failed, type, all, sort, top } = {}) {
    return work(tabId, async (session) => {
      if (id !== undefined && id !== null && id !== '') {
        const mayRead = (url) => {
          const site = siteOf(url);
          return !site || sites.policy(site) === 'allow' || !!host.settings().fullProtocol;
        };
        // One, or several at once.
        const ids = (Array.isArray(id) ? id : String(id).split(/[\s,]+/))
          .map((one) => String(one).replace(/^#/, ''))
          .filter(Boolean)
          .slice(0, 8);
        const texts = [];
        for (const one of ids) texts.push(await session.record.requestText(one, { mayRead }));
        return textResult(texts.join('\n\n'));
      }
      return textResult(
        `${session.record.networkText({ filter, failed, type, all, sort, top })}${sinceWhen(session)}${notesOf(session)}`,
      );
    });
  }

  // Where a run given up at its time limit was: the helper under way and its line, and whether the user is
  // being asked meanwhile; with none under way (the code's own work, a call of page.*), the last to end.
  function whereGivenUp(call) {
    const said = (entry) => `${entry.said}${entry.line ? ` at line ${entry.line}` : ''}`;
    const under = call.under.at(-1);
    if (under) {
      const asking = [...asks.values()].some((ask) => ask.tab === under.tab);
      return ` during ${said(under)}${asking ? ", waiting for the user's answer in the browser panel" : ''}`;
    }
    return call.last
      ? ` outside the helpers (the code's own work or a call of page.*; the last helper to end was ${said(call.last)})`
      : '';
  }

  function run({ code, tab: tabId, timeout } = {}, { signal } = {}) {
    const source = String(code ?? '');
    if (!source.trim()) throw new BrowserRefusal('run needs code');
    const limit = Math.min(
      RUN_TIMEOUT_MAX_MS,
      Math.max(1000, Number(timeout) * 1000 || RUN_TIMEOUT_MS),
    );
    return workWithin(limit + 30_000)(tabId, async (session) => {
      const out = { logs: [], images: [], looked: false };
      // under: the helper calls under way; last: the last to end (see the toolbox).
      const call = { over: false, cleanup: [], under: [], last: null };
      session.openedNow = [];
      await letGo(session.page);
      const before = session.page.url();
      // The page as it is before the code, to tell what the code's own steps changed: looked at unless it is as
      // Claude last had it (nothing done to it since, the same document), and only before the first thing done
      // to it: a helper that acts (the toolbox), or a command of the code's own that acts (sessionOf). Code that
      // only reads does not wait for it.
      if (
        before &&
        before !== 'about:blank' &&
        !session.dialog &&
        (session.touched || !sameDocument(session, session.seen, before))
      )
        call.lookFirst = () =>
          renderPage(session, { budget: Infinity })
            .then(({ rendered, url }) => keepSeen(session, url, rendered.all, { quiet: true }))
            .catch(() => {});
      // Taken once: what comes after it (the look's own commands too) goes on without it.
      call.beforeActing = () => {
        const look = call.lookFirst;
        call.lookFirst = null;
        return look?.();
      };
      session.call = call;
      const from = session.record.mark();
      act('run');
      let value;
      let failure;
      let timer;
      try {
        const context = vm.createContext(toolbox(session, out, call));
        const script = new vm.Script(`(async () => {\n${source}\n})()`, { filename: 'run.js' });
        value = await Promise.race([
          script.runInContext(context, { timeout: 5000 }),
          new Promise((_resolve, reject) => {
            // What the page did meanwhile is what decides the next step: an error about the page.
            timer = setTimeout(
              () =>
                reject(
                  pageError(
                    `The code did not finish within ${limit / 1000}s and was given up${whereGivenUp(call)}: its helpers (click, fill, goto ...) do nothing from now on, though a call of page.* it had already made may still end. What it did until then stays done: look at the page before doing it again. A longer limit: the timeout argument, up to ${RUN_TIMEOUT_MAX_MS / 1000}.`,
                  ),
                ),
              limit,
            );
            // Claude gave the call up (the user stopped the turn). Its result is not sent (the MCP server drops
            // the answer to a request given up), so nothing of the page is looked at for it.
            signal?.addEventListener('abort', () => reject(new Error('Stopped.')), { once: true });
          }),
        ]);
      } catch (error) {
        failure = explained(error, out);
      } finally {
        clearTimeout(timer);
        call.over = true;
        call.lookFirst = null;
        if (session.call === call) session.call = null;
        for (const release of call.cleanup.splice(0)) release();
      }
      // Refused: the refusal's own words, after what the code logged before it.
      const refused = refusalOf(failure);
      if (refused)
        return {
          ...textResult(
            [clip(out.logs.join('\n'), 8000), refused.message].filter(Boolean).join('\n\n'),
            out.images,
          ),
          isError: true,
        };
      // What a picture is, said once: by the code's own return where it returned that.
      if (typeof value === 'string')
        out.logs = out.logs.filter(
          (line) => !line.startsWith('screenshot: ') || !value.includes(line.slice(12)),
        );
      const parts = [];
      if (out.logs.length) parts.push(clip(out.logs.join('\n'), 8000));
      if (failure) {
        const where = /run\.js:(\d+)(?::(\d+))?/.exec(String(failure?.stack ?? ''));
        const line = where
          ? ` (line ${Number(where[1]) - 1}${where[2] ? `, column ${where[2]}` : ''})`
          : '';
        parts.push(
          `Error${line}: ${String(failure?.message ?? failure)}${out.logs.length ? '' : '\n(Nothing the code had worked out was kept: console.log what matters as you go, and it is returned even when a later line fails.)'}`,
        );
      } else if (value !== undefined) parts.push(clip(describe(value)));
      // Code that reports nothing is told what it did to the page, so the next step needs no call to look.
      // Code that said something itself said what it wanted to know; code that failed is given a little of
      // the page where the error was about the page (pageAfterError).
      const silent = value === undefined && !out.logs.length && !out.images.length;
      if (session.dialog) {
        /* Said in the notes: the page shows nothing new until the dialog is answered. */
      } else if (failure && !out.looked) {
        await settle(session, { since: from });
        parts.push(
          await pageAfterError(session, failure, before).catch(() =>
            session.page.url() !== before ? `Now at: ${session.page.url()}` : '',
          ),
        );
      } else if (!out.looked && silent) {
        await settle(session, { since: from });
        const look = await lookAgain(session).catch(() => '');
        if (look) parts.push(look);
        else if (session.page.url() !== before) parts.push(`Now at: ${session.page.url()}`);
      } else if (session.page.url() !== before) parts.push(`Now at: ${session.page.url()}`);
      parts.push(session.record.fetchedText(from));
      parts.push(await troublesWithSource(session, from, 'While this ran'));
      if (session.mocks?.size)
        parts.push(
          `Mocked in this tab, from call to call: ${mockedSaid(session)}. When done: await mock().`,
        );
      else if (session.holding)
        parts.push(
          'Request interception is still on in this tab: each request of the page waits for a handler of your code (one set with page.on stays set from call to call). When done: await page.setRequestInterception(false).',
        );
      const result = textResult(
        `${parts.filter(Boolean).join('\n\n')}${notesOf(session)}`,
        out.images,
      );
      if (failure) result.isError = true;
      return result;
    });
  }

  const emulationOf = (id) => emulationSaid(sessions.get(id)?.session?.emulation);
  function listTabs(scope) {
    const shown = host.activeTab()?.id;
    const all = host.tabs();
    const usual = usualTab(scope)?.id;
    const lines = all.map((tab) => {
      const marks = [
        tab.id === usual ? 'default' : '',
        // Opened by Claude in another of the user's conversations.
        owner.get(tab.id) === scope.key ? 'yours' : byClaude(tab) ? "another session's" : '',
        tab.id === shown ? 'shown to the user' : '',
        emulationOf(tab.id) ? `emulating ${emulationOf(tab.id)}` : '',
      ].filter(Boolean);
      const site = tab.url ? siteOf(tab.url) : null;
      const what =
        site && sites.policy(site) !== 'allow'
          ? '(a page of a site the user has not opened to you; using the tab asks them)'
          : `${tab.title || '(empty)'}${tab.url ? ` — ${tab.url}` : ''}`;
      return `${tab.id}${marks.length ? ` [${marks.join(', ')}]` : ''}: ${what}`;
    });
    if (!lines.length) return 'No tabs are open. Open a page with open.';
    // Said with a tab that is there to name.
    const other = all.find((tab) => tab.id !== usual);
    if (other)
      lines.push(
        `default: where your calls go unless they name a tab. In run, tab("${other.id}") gives the helpers on another tab.`,
      );
    return lines.join('\n');
  }
  async function tabs({ select, close } = {}) {
    const scope = scopeNow();
    if (close) {
      const tab = host.find(close);
      if (!tab) throw new BrowserRefusal(`There is no tab ${close}.`);
      await closeFor(tab);
    }
    if (select) {
      const tab = host.find(select);
      if (!tab) throw new BrowserRefusal(`There is no tab ${select}.`);
      moveTo(tab, scope);
    }
    return textResult(listTabs(scope));
  }

  function takeOver() {
    takeover = true;
    // Even if a question is still open at handback, Claude should read it again.
    for (const tab of host.tabs()) if (tab.dialog) delete tab.dialog.token;
    pointerAway();
  }

  function answerHandoff(id, answer) {
    if (!handoff || handoff.id !== id) return;
    const done = handoff.done;
    handoff = null;
    takeover = false;
    changed();
    done(answer);
  }
  // A step only the user can take (signing in, a CAPTCHA, a choice of theirs): the page is put before them with
  // what is asked, and Claude waits until they say it is done.
  function requestHandoff({ request, tab: tabId } = {}, { signal } = {}) {
    const text = String(request ?? '').trim();
    if (!text)
      throw new BrowserRefusal('handoff needs a short request telling the user what to do');
    return workWithin(0)(tabId, async (session, tab) => {
      host.select(tab.id);
      host.ask('show');
      const answer = await new Promise((resolve) => {
        handoff = { id: `h${++serial}`, text: text.slice(0, 300), tab: tab.id, done: resolve };
        takeOver();
        changed();
        setTimeout(() => resolve('waiting'), HANDOFF_WAIT_MS).unref?.();
        signal?.addEventListener('abort', () => resolve('waiting'), { once: true });
      });
      if (answer === 'waiting') {
        handoff = null;
        takeover = false;
        changed();
        return textResult(
          `The user has not answered within ${HANDOFF_WAIT_MS / 60_000} minutes. The request is no longer shown. Tell the user what you need, and ask again when they are back.`,
        );
      }
      if (answer === 'cancel')
        return textResult('The user declined to do this. Ask them how to go on.');
      // Where the user's step ended may be another site, asked about before Claude's session (a new one, maybe)
      // is attached to its page.
      if (tab.url) await gate(siteOf(tab.url));
      const now = await sessionOf(tab);
      if (now.dialog) return textResult(dialogNote(now));
      await settle(now);
      return textResult(`The user says it is done.\n\n${await snapshotText(now)}${notesOf(now)}`);
    });
  }

  // Every session ends, and with them whatever Claude's code had set on the pages (mocks, interception, its
  // listeners, emulation, scripts for new documents); what it was asking the user is taken back. When the user
  // closes the browser to Claude, and when the browser goes.
  async function endSessions() {
    if (handoff) answerHandoff(handoff.id, 'cancel');
    for (const ask of [...asks.values()]) ask.finish(false);
    const ending = [...sessions.values()];
    sessions.clear();
    for (const entry of ending)
      await entry.ready.then((session) => session.browser.disconnect()).catch(() => {});
  }

  return {
    state,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    tools: inScope({
      open,
      snapshot,
      find,
      run,
      screenshot,
      console: consoleTool,
      network,
      tabs,
      handoff: requestHandoff,
    }),
    // The user takes the browser: Claude's steps wait. Handing it back lets them go on.
    setTakeover(on) {
      if (handoff) return;
      if (on) takeOver();
      else takeover = false;
      changed();
    },
    answerHandoff,
    answerAsk,
    withoutPointer,
    endSessions,
    async dispose() {
      await endSessions();
      listeners.clear();
    },
  };
}
