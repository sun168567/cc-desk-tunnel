// What `run` gives Claude's code besides Puppeteer's own `page`: short ways to the common steps. Each takes a
// reference from a snapshot ("e12") or a selector, waits for the element to be ready, says plainly why when it is
// not (nothing matches, hidden, disabled, covered by what), and waits for the page afterwards.
//
// The steps are Puppeteer's (ElementHandle.click, keyboard, mouse); what is added is finding the element (in
// frames too), checking it before acting, and the few steps Puppeteer's own do in a way pages take badly
// (filling a field a framework controls, choosing an option by what it says).

import { types } from 'node:util';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const FIND_TIMEOUT_MS = 3_000;
const READY_TIMEOUT_MS = 5_000;
const FRAME_LOOK_MS = 1_000;
const dialogOpen = Symbol('dialog open');
// A field that searches as it is typed into asks after a pause in the typing (300 ms in Element Plus' remote
// search, a common debounce): so long after typing into one, what it asks is the step's (settle's `linger`).
const SEARCH_LINGER_MS = 500;
// Whether the field with the focus searches as it is typed into, by its markup: a combobox or in one, a search
// field, one with suggestions (list, aria-autocomplete) or a list it opens (aria-expanded). Run in the page.
/* eslint-disable no-undef */
export function searching() {
  let el = document.activeElement;
  while (el?.shadowRoot?.activeElement) el = el.shadowRoot.activeElement;
  if (!el || el === document.body) return false;
  return (
    el.matches(
      'input[type=search], input[list], [role=searchbox], [aria-expanded], [aria-autocomplete]:not([aria-autocomplete=none])',
    ) || !!el.closest('[role=combobox]')
  );
}
/* eslint-enable no-undef */
const isRef = (target) => typeof target === 'string' && /^e\d+$/.test(target);
// What `run` lends its code besides the helpers: JavaScript's own, not steps on the page.
const UNTRACED = new Set([
  'setTimeout',
  'clearTimeout',
  'URL',
  'URLSearchParams',
  'TextDecoder',
  'TextEncoder',
  'Buffer',
  'atob',
  'btoa',
  'structuredClone',
]);
// An error about the page (what a target matches, what is in the way), told apart from an error of the code
// itself: the result of `run` gives a little of the page with the first and nothing of it with the second.
export const pageError = (message) => Object.assign(new Error(message), { aboutPage: true });

// Asked in the page of an element about to be acted on. Says whether it can be, and if not, why.
/* eslint-disable no-undef */
function probe(el, hitTest) {
  if (!el.isConnected) return { state: 'gone' };
  const tag = el.localName;
  // The element as a person would point it out in the markup.
  const say = (node) => {
    const classes =
      typeof node.className === 'string' && node.className.trim()
        ? '.' + node.className.trim().split(/\s+/).slice(0, 2).join('.')
        : '';
    const words = (node.innerText || node.getAttribute('aria-label') || node.value || '')
      .toString()
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 50);
    return (
      '<' +
      node.localName +
      (node.id ? '#' + node.id : '') +
      classes +
      '>' +
      (words ? ' ("' + words + '")' : '')
    );
  };
  const is = say(el);
  if (tag === 'option' || tag === 'optgroup') return { state: 'option', is };
  const style = getComputedStyle(el);
  const rects = el.getClientRects();
  const rect = rects.length > 1 ? rects[0] : el.getBoundingClientRect();
  if (!rects.length || rect.width < 1 || rect.height < 1 || style.visibility !== 'visible') {
    // A checkbox or radio drawn by its label, itself kept out of sight.
    const label =
      (tag === 'input' &&
        el.labels &&
        [...el.labels].find((item) => item.getClientRects().length)) ||
      null;
    if (label) return { state: 'label' };
    return {
      state: 'hidden',
      is,
      why: !rects.length
        ? 'it is not drawn (display: none, or inside something that is)'
        : style.visibility !== 'visible'
          ? 'it has visibility: ' + style.visibility
          : 'it has no size',
    };
  }
  if (el.matches(':disabled') || el.closest('[aria-disabled="true"]'))
    return { state: 'disabled', is };
  const left = Math.max(rect.left, 0),
    right = Math.min(rect.right, innerWidth);
  const top = Math.max(rect.top, 0),
    bottom = Math.min(rect.bottom, innerHeight);
  const box = [
    Math.round(rect.left),
    Math.round(rect.top),
    Math.round(rect.width),
    Math.round(rect.height),
  ].join();
  if (right - left < 1 || bottom - top < 1) return { state: 'offscreen', box, is };
  if (!hitTest) return { state: 'ok', box };
  const x = (left + right) / 2,
    y = (top + bottom) / 2;
  const root = el.getRootNode();
  let hit = (root.elementFromPoint ? root : document).elementFromPoint(x, y);
  while (hit && hit !== el && hit.shadowRoot) {
    const inner = hit.shadowRoot.elementFromPoint(x, y);
    if (!inner || inner === hit) break;
    hit = inner;
  }
  if (!hit) return { state: 'ok', box };
  const within = (a, b) => {
    for (let node = b; node; node = node.parentNode || node.host) if (node === a) return true;
    return false;
  };
  if (hit === el || within(el, hit) || within(hit, el)) return { state: 'ok', box };
  if (el.labels && [...el.labels].some((label) => within(label, hit))) return { state: 'ok', box };
  return { state: 'covered', box, is, by: say(hit) };
}
/* eslint-enable no-undef */

// What lies over an element at the point a click would land: not the innermost thing there (a line of text in
// a sign-in box) but the whole of what is in the way: a frame, a dialog, or else the outermost layer laid over
// the page (fixed, absolute or sticky) that the element is not in and that is itself at the point. A layer is
// not taken for what it holds where that hangs out of its box: a pop-over opened under a header bar lies over
// the page below the bar, and is the cover; the bar is not. A small positioned part of an overlay (its close
// button) is inside the overlay, which is at the point too, and outer: the overlay is the cover.
/* eslint-disable no-undef */
function coverOf(el) {
  // The point probe tested.
  const rects = el.getClientRects();
  const rect = rects.length > 1 ? rects[0] : el.getBoundingClientRect();
  const x = (Math.max(rect.left, 0) + Math.min(rect.right, innerWidth)) / 2;
  const y = (Math.max(rect.top, 0) + Math.min(rect.bottom, innerHeight)) / 2;
  const root = el.getRootNode();
  let hit = (root.elementFromPoint ? root : document).elementFromPoint(x, y);
  while (hit?.shadowRoot) {
    const inner = hit.shadowRoot.elementFromPoint(x, y);
    if (!inner || inner === hit) break;
    hit = inner;
  }
  if (!hit) return null;
  const up = (node) => node.parentElement ?? node.getRootNode().host ?? null;
  const holds = (outer, node) => {
    for (; node; node = up(node)) if (node === outer) return true;
    return false;
  };
  const chain = [];
  for (let node = hit; node && !holds(node, el) && node !== document.body; node = up(node))
    chain.push(node);
  if (!chain.length) return hit;
  const atPoint = (node) => {
    const box = node.getBoundingClientRect();
    return (
      box.width > 0 &&
      box.height > 0 &&
      box.left <= x &&
      x <= box.right &&
      box.top <= y &&
      y <= box.bottom
    );
  };
  return (
    chain.find((node) => /^i?frame$/.test(node.localName)) ??
    chain.find(
      (node) =>
        (node.localName === 'dialog' && node.open) ||
        /^(dialog|alertdialog)$/.test(node.getAttribute('role') ?? '') ||
        node.getAttribute('aria-modal') === 'true',
    ) ??
    chain.findLast(
      (node) => atPoint(node) && /^(fixed|absolute|sticky)$/.test(getComputedStyle(node).position),
    ) ??
    chain.findLast(atPoint) ??
    hit
  );
}
/* eslint-enable no-undef */

// A few words on what covers an element: its tag and id, its role and name, its first words (of a frame: its
// title and the site it is from), and how much of the view it takes.
/* eslint-disable no-undef */
function coverSaid(el) {
  const flat = (text) => (text ?? '').toString().replace(/\s+/g, ' ').trim();
  const cut = (text, most) => (text.length > most ? text.slice(0, most - 1) + '…' : text);
  const classes =
    typeof el.className === 'string' && el.className.trim()
      ? '.' + el.className.trim().split(/\s+/).slice(0, 2).join('.')
      : '';
  const tag = '<' + el.localName + (el.id ? '#' + el.id : '') + classes + '>';
  const frame = /^i?frame$/.test(el.localName);
  const role =
    el.getAttribute('role') || (el.localName === 'dialog' ? 'dialog' : frame ? 'frame' : '');
  const name = flat(
    el.getAttribute('aria-label') ||
      (el.getAttribute('aria-labelledby') ?? '')
        .split(/\s+/)
        .map((id) => document.getElementById(id)?.innerText ?? '')
        .join(' ') ||
      el.title,
  );
  let words = '';
  let site = '';
  if (frame) {
    try {
      const address = new URL(el.src || 'about:srcdoc', location.href);
      site = address.origin === location.origin ? 'this site' : address.host;
      words = flat(el.contentDocument?.body?.innerText);
    } catch {
      /* A frame of another site keeps its words to itself. */
    }
  } else words = flat(el.innerText);
  // The view without its scroll bars.
  const viewWidth = document.documentElement.clientWidth || innerWidth;
  const viewHeight = document.documentElement.clientHeight || innerHeight;
  const box = el.getBoundingClientRect();
  const width = Math.max(0, Math.min(box.right, viewWidth) - Math.max(box.left, 0));
  const height = Math.max(0, Math.min(box.bottom, viewHeight) - Math.max(box.top, 0));
  const share = Math.round((100 * width * height) / (viewWidth * viewHeight));
  return {
    tag,
    selector: el.id ? '#' + el.id : '',
    said: [
      [role, name && `"${cut(name, 40)}"`].filter(Boolean).join(' '),
      site && `from ${site}`,
      words && `reading "${cut(words, 60)}"`,
      `over ${share < 1 ? 'less than 1' : share}% of the view`,
    ]
      .filter(Boolean)
      .join(', '),
  };
}
/* eslint-enable no-undef */

// What an element reads: its visible text; of a field, what it holds. Shadow trees are read in their place
// (`innerText` leaves them out).
/* eslint-disable no-undef */
function deepText(el) {
  const root = el ?? document.body ?? document.documentElement;
  if (!root) return '';
  if (root.localName === 'input' || root.localName === 'textarea') return root.value ?? '';
  if (root.localName === 'select')
    return [...root.selectedOptions].map((option) => option.label || option.text).join(', ');
  let shadows = !!root.shadowRoot;
  if (!shadows && root.querySelectorAll)
    for (const node of root.querySelectorAll('*'))
      if (node.shadowRoot) {
        shadows = true;
        break;
      }
  if (!shadows) return root.innerText ?? root.textContent ?? '';
  // With shadow trees among it, the text is gathered as it is drawn: each tree where its host stands.
  let out = '';
  const walk = (node) => {
    if (node.nodeType === 3) {
      // Text written line by line (code) keeps its lines and its indentation.
      const kept = /^pre/.test(
        getComputedStyle(node.parentElement ?? node.parentNode?.host ?? root).whiteSpace,
      );
      out += kept
        ? node.data.replace(/ /g, '\u0001').replace(/\t/g, '\u0003').replace(/\n/g, '\u0002')
        : node.data.replace(/\s+/g, ' ');
      return;
    }
    if (node.nodeType === 11) {
      for (const kid of node.childNodes) walk(kid);
      return;
    }
    if (node.nodeType !== 1) return;
    const tag = node.localName;
    if (tag === 'script' || tag === 'style' || tag === 'template' || tag === 'noscript') return;
    if (tag === 'br') {
      out += '\n';
      return;
    }
    const style = getComputedStyle(node);
    if (style.display === 'none' || style.visibility === 'hidden') return;
    const cell = style.display === 'table-cell';
    const block = !cell && !/^(inline|contents)/.test(style.display);
    if (block) out += '\n';
    if ((tag === 'input' || tag === 'textarea') && node.type !== 'hidden') out += node.value ?? '';
    const kids = node.shadowRoot
      ? node.shadowRoot.childNodes
      : tag === 'slot' && node.assignedNodes({ flatten: true }).length
        ? node.assignedNodes({ flatten: true })
        : node.childNodes;
    for (const kid of kids) walk(kid);
    out += block ? '\n' : cell ? '\t' : '';
  };
  walk(root);
  return out
    .replace(/[ \t]*\n[ \t]*/g, '\n')
    .replace(/ {2,}/g, ' ')
    .replace(/\t+$/gm, '')
    .replace(/\u0001/g, ' ')
    .replace(/\u0002/g, '\n')
    .replace(/\u0003/g, '\t');
}
/* eslint-enable no-undef */

// How well an element fits what a selector was written for: one that is seen before one that is not, one
// that says exactly the words before one that only has them in it. SEEN: what being seen counts for in it.
const SEEN = 10;
// A part of the page named by its role, as a snapshot writes it: the element that has the role by what it is,
// or is given it.
const LANDMARKS = {
  main: 'main, [role="main"]',
  navigation: 'nav, [role="navigation"]',
  nav: 'nav, [role="navigation"]',
  banner: '[role="banner"], body > header',
  header: 'header, [role="banner"]',
  contentinfo: '[role="contentinfo"], body > footer',
  footer: 'footer, [role="contentinfo"]',
  complementary: 'aside, [role="complementary"]',
  aside: 'aside, [role="complementary"]',
  search: 'search, [role="search"]',
  form: 'form, [role="form"]',
  article: 'article, [role="article"]',
  dialog: 'dialog[open], [role="dialog"], [role="alertdialog"]',
  table: 'table, [role="table"], [role="grid"]',
};
// What the helpers have that is not a helper to call.
const NOT_CALLED = new Set(['page', 'id', 'state', 'dialog', 'console']);
// The helpers of another tab, on their way: awaited, they are the helpers; a helper called on them before that
// (the await forgotten) is called once they are there. What is not a helper is not there before they are: read
// then, it is the await forgotten, kept so that the error it leads to says so (explained).
const soonBox = (name, promise, out) =>
  new Proxy(promise, {
    get(target, key) {
      if (key === 'then' || key === 'catch' || key === 'finally') return target[key].bind(target);
      if (typeof key !== 'string') return target[key];
      if (NOT_CALLED.has(key)) {
        out.unawaited ??= { name, key };
        return undefined;
      }
      return (...args) =>
        target.then((box) => {
          if (!box)
            throw new Error(
              `${name}(...).${key}: ${name}() gave null: the page opened no new tab. Await it to have the null: (await ${name}()) ?? <the tab to use instead>.`,
            );
          if (typeof box[key] !== 'function')
            throw new Error(
              `tab(...).${key} is not there before the tab is: const other = await tab("t2"), then other.${key}`,
            );
          return box[key](...args);
        });
    },
  });
// What a helper gives back, on its way. A promise has nothing to read but its own methods: anything else read
// off it is the await forgotten, kept for the error it leads to (explained).
const promised = (name, promise, out) =>
  new Proxy(promise, {
    get(target, key) {
      if (typeof key === 'string' && !(key in target)) out.unawaited ??= { name, key };
      const value = Reflect.get(target, key);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
// What a page has and the code of a run does not: it runs in the desktop app, beside the page.
const PAGE_ONLY =
  /^(document|window|fetch|localStorage|sessionStorage|navigator|location|history|getComputedStyle|XMLHttpRequest) is not defined$/;
// An error of the code of a run, with what it most likely came of: a helper's promise read as its value, or
// the page's own names used outside the page.
export function explained(error, out) {
  const page = error?.name === 'ReferenceError' && PAGE_ONLY.exec(error.message);
  if (page)
    error.message += ` (${page[1]} is only in the page: use it inside page.evaluate(() => …).)`;
  else if (error?.name === 'TypeError' && out.unawaited) {
    const { name, key } = out.unawaited;
    error.message += ` (${name}(...) was not awaited: it is a promise, and its .${key} was read. Write (await ${name}(...)).${key}.)`;
  }
  return error;
}
// An element as a list of several matches says it: what it is, its words, and where it is (the region and the
// heading it is under, whether it is in view), so that the one meant can be told from the others.
/* eslint-disable no-undef */
function placeOf(el) {
  const flat = (text) => (text ?? '').toString().replace(/\s+/g, ' ').trim();
  const cut = (text, most) => (text.length > most ? text.slice(0, most - 1) + '…' : text);
  const classes =
    typeof el.className === 'string' && el.className.trim()
      ? '.' + el.className.trim().split(/\s+/).slice(0, 2).join('.')
      : '';
  const tag = '<' + el.localName + (el.id ? '#' + el.id : '') + classes + '>';
  const words = cut(
    flat(el.innerText || el.getAttribute('aria-label') || el.value || el.title || el.alt),
    50,
  );
  const up = (node) => node.parentElement ?? node.getRootNode().host ?? null;
  const where = [];
  // The part of the page it is in: a dialog or a menu, or a region with a name (a navigation, a form).
  for (let node = up(el); node && node !== document.body; node = up(node)) {
    const role =
      node.getAttribute('role') ||
      { dialog: 'dialog', nav: 'navigation', aside: 'complementary', form: 'form' }[
        node.localName
      ] ||
      '';
    const label = flat(
      node.getAttribute('aria-label') ||
        (node.getAttribute('aria-labelledby') ?? '')
          .split(/\s+/)
          .map((id) => document.getElementById(id)?.innerText ?? '')
          .join(' '),
    );
    const told =
      /^(dialog|alertdialog|menu|listbox)$/.test(role) ||
      (/^(navigation|complementary|form|region|tabpanel)$/.test(role) && !!label);
    if (!told) continue;
    where.push(`in ${role}${label ? ` "${cut(label, 40)}"` : ''}`);
    break;
  }
  // The nearest heading before it in the page, as a reader would place it.
  const isHeading = (node) =>
    (/^h[1-6]$/.test(node.localName) || node.getAttribute('role') === 'heading') &&
    node.getClientRects().length > 0;
  let heading = null;
  for (let from = el, steps = 0; from && !heading && steps < 20000;) {
    const root = from.getRootNode();
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
    walker.currentNode = from;
    for (let node = walker.previousNode(); node && steps < 20000; node = walker.previousNode()) {
      steps += 1;
      if (!node.contains(el) && isHeading(node)) {
        heading = node;
        break;
      }
    }
    from = root.host ?? null;
  }
  if (heading) where.push(`under "${cut(flat(heading.innerText), 40)}"`);
  const rects = el.getClientRects();
  const box = el.getBoundingClientRect();
  where.push(
    !rects.length
      ? 'not shown'
      : box.bottom <= 0
        ? 'above the view'
        : box.top >= innerHeight
          ? 'below the view'
          : box.right <= 0 || box.left >= innerWidth
            ? 'beside the view'
            : 'in view',
  );
  return { tag, words, where: where.join(', ') };
}
/* eslint-enable no-undef */

// Whether elements are in a part of the page: inside an element, or in the section a heading heads (from the
// heading to the next heading of its level or above), as snapshot({ within }) reads one.
/* eslint-disable no-undef */
function inPart(part, ...els) {
  const contains = (outer, node) => {
    for (; node; node = node.parentNode || node.host) if (node === outer) return true;
    return false;
  };
  const levelOf = (node) =>
    Number(node.getAttribute('aria-level')) || Number(node.localName.slice(1)) || 2;
  const heading =
    /^h[1-6]$/.test(part.localName) || part.getAttribute('role') === 'heading' ? part : null;
  if (!heading) return els.map((el) => contains(part, el));
  const level = levelOf(heading);
  const all = [...document.querySelectorAll('h1, h2, h3, h4, h5, h6, [role="heading"]')];
  const end = all
    .slice(all.indexOf(heading) + 1)
    .find(
      (node) =>
        !heading.contains(node) && node.getClientRects().length > 0 && levelOf(node) <= level,
    );
  return els.map(
    (el) =>
      el === heading ||
      heading.contains(el) ||
      (!!(heading.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING) &&
        !el.contains(heading) &&
        (!end ||
          (!el.contains(end) &&
            !!(el.compareDocumentPosition(end) & Node.DOCUMENT_POSITION_FOLLOWING)))),
  );
}
/* eslint-enable no-undef */

/* eslint-disable no-undef */
// Elements are scored together, in one evaluation: `first` and `rest` are all of them.
function fits(first, words, ...rest) {
  // A dialog that is open is where the next step is: what is behind it cannot be acted on.
  const open = [...document.querySelectorAll('dialog:modal, [aria-modal="true"]')].filter(
    (dialog) => dialog.getClientRects().length > 0,
  );
  const fit = (el) => {
    const style = getComputedStyle(el);
    const seen =
      el.getClientRects().length > 0 && style.visibility === 'visible' && el.localName !== 'option';
    const flat = (text) => (text ?? '').replace(/\s+/g, ' ').trim().toLowerCase();
    const isField =
      /^(input|textarea|select)$/.test(el.localName) ||
      el.isContentEditable ||
      /^(textbox|combobox|searchbox|spinbutton|slider|listbox|checkbox|radio|switch)$/.test(
        el.getAttribute('role') ?? '',
      );
    // What it says: its words; of a field, what it is labelled.
    const said = isField
      ? [el.getAttribute('aria-label'), el.labels?.[0]?.innerText, el.placeholder, el.title].map(
          flat,
        )
      : [flat(el.innerText ?? el.textContent)];
    // Being seen outweighs the rest together (SEEN): an element out of sight is meant only when none is in it.
    let score = (seen ? 10 : 0) + (words && said.includes(words.toLowerCase()) ? 1 : 0);
    if (open.length && !open.some((dialog) => dialog.contains(el))) score -= 1.5;
    return score;
  };
  return [first, ...rest].map(fit);
}
/* eslint-enable no-undef */

// The markup of a part of the page, cut down to what a selector is written from: tags, the attributes that
// name things, and a few words of text.
/* eslint-disable no-undef */
function markup(el, budget) {
  const root = el ?? document.body ?? document.documentElement;
  const KEEP = [
    'id',
    'class',
    'name',
    'type',
    'role',
    'href',
    'for',
    'value',
    'placeholder',
    'title',
    'alt',
    'aria-label',
    'data-testid',
    'data-test',
    'data-id',
    'draggable',
    'contenteditable',
    'disabled',
    'checked',
    'hidden',
    'src',
  ];
  // How it looks and what it runs, not what it is.
  const SKIP =
    /^(style|on\w+|srcset|sizes|d|points|transform|nonce|integrity|crossorigin|loading|decoding|referrerpolicy|fetchpriority|tabindex|rel|target|width|height|viewbox|fill|stroke.*|xmlns.*|autocomplete|spellcheck)$/i;
  const lines = [];
  let left = budget;
  let cut = false;
  const add = (depth, text) => {
    const line = '  '.repeat(depth) + text;
    if (left - line.length < 0) return void (cut = true);
    left -= line.length + 1;
    lines.push(line);
  };
  const short = (text, limit) => (text.length > limit ? text.slice(0, limit - 1) + '…' : text);
  const open = (node) => {
    let text = '<' + node.localName;
    // Those that name things first; then what else the element carries (a datetime, a data- attribute, a
    // width), a few of them and shortly: a selector or a fact may be in any.
    const others = node
      .getAttributeNames()
      .filter((name) => !KEEP.includes(name) && !SKIP.test(name))
      .slice(0, 5);
    for (const name of [...KEEP, ...others]) {
      if (!node.hasAttribute(name)) continue;
      let value = node.getAttribute(name) ?? '';
      if (name === 'class') value = value.trim().split(/\s+/).slice(0, 4).join(' ');
      text +=
        value === ''
          ? ' ' + name
          : ' ' +
            name +
            '="' +
            short(value, KEEP.includes(name) ? 60 : 40).replace(/"/g, '&quot;') +
            '"';
    }
    return text + '>';
  };
  const walk = (node, depth) => {
    if (cut) return;
    if (node.nodeType === 3) {
      const text = node.data.replace(/\s+/g, ' ').trim();
      if (text) add(depth, short(text, 70));
      return;
    }
    if (node.nodeType !== 1) return;
    const tag = node.localName;
    if (tag === 'script' || tag === 'style' || tag === 'noscript' || tag === 'template') return;
    // What is drawn in the element's place: its shadow tree; in a slot, what the page put there.
    const given = tag === 'slot' ? node.assignedNodes({ flatten: true }) : [];
    const kids = [
      ...(node.shadowRoot ? node.shadowRoot.childNodes : given.length ? given : node.childNodes),
    ].filter((kid) => kid.nodeType === 1 || (kid.nodeType === 3 && kid.data.trim()));
    if (tag === 'svg') return void add(depth, open(node) + (kids.length ? ' …' : ''));
    if (kids.length === 1 && kids[0].nodeType === 3)
      return void add(depth, open(node) + short(kids[0].data.replace(/\s+/g, ' ').trim(), 70));
    add(depth, open(node) + (node.shadowRoot ? ' (shadow root)' : ''));
    for (const kid of kids) walk(kid, depth + 1);
  };
  walk(root, 0);
  return { text: lines.join('\n'), cut };
}
/* eslint-enable no-undef */

// Sets what a field holds the way a person's typing would be seen by the page. Returns what kind it was.
/* eslint-disable no-undef */
function prepareFill(el, value) {
  const tag = el.localName;
  if (tag === 'select') return { kind: 'select' };
  if (tag === 'iframe' || tag === 'frame') return { kind: 'frame' };
  if (el.matches(':disabled')) return { kind: 'disabled' };
  if (el.readOnly) return { kind: 'readonly' };
  const fire = () => {
    el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  };
  if (tag === 'input') {
    const type = (el.getAttribute('type') || 'text').toLowerCase();
    if (['checkbox', 'radio', 'file', 'button', 'submit', 'reset', 'image'].includes(type))
      return { kind: 'unfillable', type };
    if (['color', 'date', 'time', 'datetime-local', 'month', 'week', 'range'].includes(type)) {
      // No caret to type at: the value is set as the page's own framework would see a person set it.
      el.focus();
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, value);
      fire();
      return { kind: 'set', now: el.value };
    }
  }
  if (tag === 'input' || tag === 'textarea') {
    el.focus();
    el.select();
    return { kind: 'typed' };
  }
  if (el.isContentEditable) {
    el.focus();
    const range = document.createRange();
    range.selectNodeContents(el);
    const selection = getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
    return { kind: 'typed' };
  }
  return { kind: 'unfillable', type: tag };
}
/* eslint-enable no-undef */
/* eslint-disable no-undef */
function valueNow(el) {
  return el.isContentEditable ? el.innerText : el.value;
}
/* eslint-enable no-undef */

// The editor a target is, is inside or holds: an element whose editing is done by an input of its own (a
// textarea kept out of sight, an element with an EditContext, a region typed into), as code editors are made
// (Ace, Monaco, CodeMirror). Gives { input, root }: what takes the typing, and what shows the text; or
// { many } where the target holds several; or null.
/* eslint-disable no-undef */
function editorOf(el) {
  const drawn = (node) => node.getClientRects().length > 0;
  const unseen = (node) => {
    if (node.localName !== 'textarea' || !drawn(node)) return false;
    const style = getComputedStyle(node);
    const box = node.getBoundingClientRect();
    if (
      Number(style.opacity) < 0.1 ||
      box.width < 4 ||
      box.height < 4 ||
      /^transparent$|^rgba\(.*,\s*0\)$/.test(style.color)
    )
      return true;
    // Kept inside a box too small to show it.
    for (let up = node.parentElement, at = 0; up && at < 3; up = up.parentElement, at += 1) {
      const outer = up.getBoundingClientRect();
      if ((outer.width < 4 || outer.height < 4) && getComputedStyle(up).overflow !== 'visible')
        return true;
    }
    return false;
  };
  const host = (node) => node.isContentEditable && !node.parentElement?.isContentEditable;
  const isInput = (node) => drawn(node) && (!!node.editContext || host(node) || unseen(node));
  // A region typed into shows its own text; an input out of sight, the first box around it with room for lines.
  const rootOf = (input) => {
    if (input.isContentEditable) return input;
    for (let node = input.parentElement; node; node = node.parentElement) {
      const box = node.getBoundingClientRect();
      if (box.width >= 40 && box.height >= 12) return node;
    }
    return input;
  };
  // What belongs to an editor around its text (a gutter beside it): its root, or for a region typed into, the
  // boxes just around it that are hardly larger.
  const areaOf = (root) => {
    if (!root.isContentEditable) return root;
    const box = root.getBoundingClientRect();
    let area = root;
    for (
      let node = root.parentElement, at = 0;
      node && at < 2;
      node = node.parentElement, at += 1
    ) {
      const outer = node.getBoundingClientRect();
      if (outer.width > box.width + 120 || outer.height > box.height + 24) break;
      area = node;
    }
    return area;
  };
  // One editor to a root: one may have two inputs (an EditContext, and a textarea for input methods).
  const editors = (node) => {
    const byRoot = new Map();
    const rank = (input) => (input.editContext ? 0 : input.isContentEditable ? 1 : 2);
    for (const input of node.querySelectorAll(
      'textarea, [contenteditable], [tabindex], [role="textbox"]',
    )) {
      if (!isInput(input)) continue;
      const root = rootOf(input);
      if (!byRoot.has(root) || rank(input) < rank(byRoot.get(root))) byRoot.set(root, input);
    }
    return [...byRoot].map(([root, input]) => ({ root, input }));
  };
  const tag = el.localName;
  if (tag === 'input' || tag === 'select' || (tag === 'textarea' && !unseen(el))) return null;
  if (isInput(el)) return { input: el, root: rootOf(el) };
  if (el.isContentEditable) {
    let node = el;
    while (!host(node)) node = node.parentElement;
    return { input: node, root: node };
  }
  const held = editors(el);
  if (held.length) return held.length === 1 ? held[0] : { many: held.length };
  // A line of its text, its gutter: the editor around.
  for (
    let node = el.parentElement, at = 0;
    node && node !== document.body && at < 10;
    node = node.parentElement, at += 1
  ) {
    const around = editors(node).find((one) => areaOf(one.root).contains(el));
    if (around) return around;
  }
  return null;
}
/* eslint-enable no-undef */

// Gives the text to the focused editor as a paste gives it: in one piece, which editors take as it is (no
// indenting of new lines, no closing of brackets). Says whether the editor took it up.
/* eslint-disable no-undef */
function pasteInto(input, text, root) {
  const focused = document.activeElement;
  const target = focused && root.contains(focused) ? focused : input;
  const data = new DataTransfer();
  data.setData('text/plain', text);
  const event = new ClipboardEvent('paste', {
    clipboardData: data,
    bubbles: true,
    cancelable: true,
    composed: true,
  });
  target.dispatchEvent(event);
  return event.defaultPrevented;
}
/* eslint-enable no-undef */

// After the select-all keys, an editor written in place (a contenteditable) that selected less than all of its
// text (some select the block the caret is in first): all of it is selected as a hand would select it, which the
// editor takes up as it takes up a drag. Says whether it had to.
/* eslint-disable no-undef */
function selectAllOf(el) {
  if (!el.isContentEditable) return false;
  const selection = el.getRootNode().getSelection?.() ?? getSelection();
  const texts = [];
  const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode())
    if (node.data.trim()) texts.push(node);
  const range = selection.rangeCount ? selection.getRangeAt(0) : null;
  const first = texts[0];
  const last = texts.at(-1);
  if (
    !first ||
    (range &&
      range.comparePoint(first, first.data.search(/\S/)) === 0 &&
      range.comparePoint(last, last.data.trimEnd().length) === 0)
  )
    return false;
  const all = document.createRange();
  all.selectNodeContents(el);
  selection.removeAllRanges();
  selection.addRange(all);
  return true;
}
/* eslint-enable no-undef */

// What a field reads after text was written into it, when the writing did not take: still empty, or still
// what it was. Null when it took (a field that writes the text its own way, a date or a number, took it).
export function notTaken(before, now, text) {
  if (!String(text).trim()) return null;
  if (!String(now).trim()) return 'is still empty';
  if (now === before && before !== text) return `still reads ${JSON.stringify(now)}`;
  return null;
}

// Chooses options of a <select> by what they say or by their value.
/* eslint-disable no-undef */
function choose(el, wanted) {
  if (el.localName !== 'select')
    return { error: 'not-select', tag: el.localName, role: el.getAttribute('role') || '' };
  if (el.disabled) return { error: 'disabled' };
  const options = [...el.options];
  const said = (option) => (option.label || option.text || '').replace(/\s+/g, ' ').trim();
  const picked = [];
  for (const want of wanted) {
    const found =
      options.find((option) => option.value === want) ||
      options.find((option) => said(option) === want.trim()) ||
      options.find((option) => said(option).toLowerCase() === want.trim().toLowerCase());
    if (!found)
      return {
        error: 'no-option',
        want,
        options: options
          .slice(0, 40)
          .map((option) =>
            said(option) === option.value
              ? option.value
              : said(option) + ' (value ' + JSON.stringify(option.value) + ')',
          ),
      };
    if (found.disabled) return { error: 'option-disabled', want };
    picked.push(found);
  }
  if (!el.multiple && picked.length > 1) return { error: 'single' };
  for (const option of options) option.selected = picked.includes(option);
  el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  return { chosen: picked.map(said) };
}
/* eslint-enable no-undef */

const MODIFIERS = {
  control: 'Control',
  ctrl: 'Control',
  shift: 'Shift',
  alt: 'Alt',
  option: 'Alt',
  meta: 'Meta',
  cmd: 'Meta',
  command: 'Meta',
};
// "Control+A", "Shift+Tab", "Control++": the keys held, and the key pressed.
export function parseKeys(combo) {
  const text = String(combo);
  if (text.length === 1) return { held: [], key: text };
  const parts = text.endsWith('++') ? [...text.slice(0, -2).split('+'), '+'] : text.split('+');
  const key = parts.pop();
  const held = parts.map((part) => {
    const name = MODIFIERS[part.trim().toLowerCase()];
    if (!name)
      throw new Error(
        `press(${JSON.stringify(text)}): ${JSON.stringify(part)} is not a modifier. Use Control, Shift, Alt or Meta, as in "Control+A".`,
      );
    return name;
  });
  // A letter with a modifier is its key, whichever case it was written in.
  return { held, key: held.length && /^[A-Za-z]$/.test(key) ? key.toLowerCase() : key };
}

// Elements a target fits alike, a line each (`placeOf` above, with the reference a snapshot gave it).
export function matchesSaid(found, count) {
  const lines = found.map(
    (one) =>
      `- ${one.ref ? `${one.ref} ` : ''}${one.tag}${one.words ? ` "${one.words}"` : ''} — ${one.where}`,
  );
  if (count > found.length) lines.push(`- … and ${count - found.length} more`);
  return lines.join('\n');
}

// What a step is told when something lies over its element. `cover`: coverSaid's account of it; `ref`: its
// reference in a snapshot, where it has one.
export function coveredSaid(what, cover, ref) {
  const named = ref ? `"${ref}"` : cover.selector ? `"${cover.selector}"` : '';
  const read = named
    ? `Read it with snapshot({ within: ${named} }) to see what it is and how it closes`
    : 'Find it in a snapshot to see what it is and how it closes';
  return `${what}: the element is covered by ${cover.tag}${ref ? ` [${ref}]` : ''}${cover.said ? ` (${cover.said})` : ''}, which would take the click. ${read}; if what it asks is the user's to answer (signing in, consent), handoff.`;
}

// Answers put in the place of the server's, by address: what the page does with a slow, failing or
// different answer, without a server that gives one. Kept from call to call until mock() ends it.
const isRegExp = (value) => Object.prototype.toString.call(value) === '[object RegExp]';
function answerOf(given) {
  if (typeof given === 'number') return { status: given };
  if (typeof given === 'string') return { body: given };
  if (!given || typeof given !== 'object' || Array.isArray(given)) return { json: given ?? null };
  const known = ['status', 'json', 'body', 'headers', 'contentType', 'delay', 'fail'];
  // An object that is none of these is the JSON to answer with.
  return Object.keys(given).some((key) => known.includes(key)) ? given : { json: given };
}
// What a mock answers with, in a few words.
function answerSaid(given) {
  if (typeof given === 'function') return 'what your function returns';
  const made = answerOf(given);
  const late = made.delay ? `after ${made.delay} ms, ` : '';
  if (made.fail) return `${late}no answer (the request fails)`;
  if (made.delay && ['status', 'json', 'body'].every((name) => made[name] === undefined))
    return `${late}the server's own answer`;
  const body =
    made.json !== undefined
      ? `JSON ${JSON.stringify(made.json)}`
      : made.body === undefined || made.body === ''
        ? ''
        : JSON.stringify(String(made.body));
  return `${late}${made.status ?? 200}${body ? ` ${body.length > 60 ? `${body.slice(0, 60)}…` : body}` : ''}`;
}
export function mockedSaid(session, counted = true) {
  const mocks = [...(session.mocks?.values() ?? [])];
  return mocks
    .map(
      (mock) =>
        `${mock.key} → ${answerSaid(mock.answer)}${counted ? ` (${mock.times} answered)` : ''}`,
    )
    .join('; ');
}
async function mockRequests(session, pattern, answer) {
  const { page } = session;
  session.mocks ??= new Map();
  const end = async () => {
    session.mocks.clear();
    if (!session.mocking) return;
    page.off('request', session.mocking);
    session.mocking = null;
    await page.setRequestInterception(false).catch(() => {});
  };
  if (pattern === undefined || pattern === null) {
    await end();
    return 'Nothing is mocked: requests go to their servers.';
  }
  if (typeof pattern !== 'string' && !isRegExp(pattern))
    throw new Error(
      'mock takes part of an address ("/api/profile", "POST /api/order") or a /regex/, then the answer: mock("/api/profile", { status: 500 }). mock() ends all of it.',
    );
  const key = isRegExp(pattern) ? String(pattern) : JSON.stringify(pattern);
  if (answer === undefined)
    throw new Error(
      `mock(${key}) needs the answer to give: a status (500), JSON ({ json: { name: "Ada" } }), a body, { delay: 3000 } to answer late, { fail: true } for no answer at all; null takes this mock away.`,
    );
  if (answer === null) {
    session.mocks.delete(key);
    if (!session.mocks.size) await end();
    return session.mocks.size ? `Mocked: ${mockedSaid(session)}.` : 'Nothing is mocked.';
  }
  const replaced = session.mocks.has(key);
  const method = typeof pattern === 'string' && /^([A-Z]+) (.+)$/.exec(pattern);
  const part = method ? method[2] : pattern;
  session.mocks.set(key, {
    key,
    times: 0,
    answer,
    matches: (request) =>
      (!method || request.method() === method[1]) &&
      (isRegExp(part) ? part.test(request.url()) : request.url().includes(part)),
  });
  if (!session.mocking) {
    session.mocking = (request) => {
      if (request.isInterceptResolutionHandled()) return;
      const mock = [...session.mocks.values()].reverse().find((one) => one.matches(request));
      if (!mock) return void request.continue().catch(() => {});
      mock.times += 1;
      // Told apart, in the record, from what a server answered.
      session.record.mocked(request);
      void (async () => {
        const given = typeof mock.answer === 'function' ? await mock.answer(request) : mock.answer;
        const made = answerOf(given);
        if (made.delay) await sleep(Math.min(Number(made.delay) || 0, 120_000));
        if (made.fail) return request.abort('failed');
        // With nothing of its own to say, a late answer is the server's own, late.
        if (made.delay && ['status', 'json', 'body'].every((name) => made[name] === undefined))
          return request.continue();
        const json = made.json !== undefined;
        return request.respond({
          status: made.status ?? 200,
          contentType: made.contentType ?? (json ? 'application/json' : 'text/plain'),
          // A page of another site may read it, as it may read what it asked a server like this for.
          headers: { 'access-control-allow-origin': '*', ...made.headers },
          body: json ? JSON.stringify(made.json) : String(made.body ?? ''),
        });
      })().catch(() => request.continue().catch(() => {}));
    };
    page.on('request', session.mocking);
    await page.setRequestInterception(true);
  }
  return `Mocked${replaced ? ' (in place of the mock of the same address before)' : ''}: ${mockedSaid(session, false)}. It stays from call to call, reloads too, until mock() ends it; the requests it answers are marked "mocked" in network.`;
}

// `deps`: what the browser's agent (browser-agent.mjs) lends: handleOfRef, refOfHandle, nameOf, settle,
// refusalOf, waitForUser, arrive, snapshotText, findText, picture, emulate, otherSession, newTab, closeTab,
// saveFile, download, sourceAround, listenersOf, inspectStyles, measure, coverageOf, describe, kept.
export function createToolbox(deps) {
  const { handleOfRef, nameOf, settle, refusalOf, waitForUser, refOfHandle } = deps;

  // Several elements a target fits alike, each as placeOf says it, with its reference where it has one.
  const described = (session, handles) =>
    Promise.all(
      handles.map(async (handle) => ({
        ...(await handle
          .evaluate(placeOf)
          .catch(() => ({ tag: '(an element)', words: '', where: 'gone since' }))),
        ref: await refOfHandle(session, handle).catch(() => null),
      })),
    );

  // The element a target names: a reference, a selector (looked for in the page and its frames), or a handle.
  // `within`: only in that part of the page (a reference or a selector; a heading's reference: its section).
  // `strict`: for a step that acts. Several elements that fit alike are an error naming them, not a guess;
  // otherwise the best is taken and the result says so. `say`: the step, as its errors begin. `alive`: throws
  // once the run it is for has ended, so that a search under way does not go on to act after it.
  async function handleOf(
    session,
    target,
    { timeout = FIND_TIMEOUT_MS, within, strict = false, say, alive } = {},
  ) {
    // While the user has the browser themselves, a helper waits for it to be handed back.
    await waitForUser();
    if (isRef(target)) return handleOfRef(session, target);
    if (target && typeof target.evaluate === 'function') return target;
    if (typeof target !== 'string' || !target.trim())
      throw new Error('Expected a reference from a snapshot (such as "e12") or a selector');
    const asked = target;
    target = LANDMARKS[target.trim()] ?? target;
    // The part looked in, itself found as a target is (and as strictly).
    const part =
      within === undefined || within === null || within === ''
        ? null
        : await handleOf(session, within, {
            timeout,
            strict,
            say: `${say ?? JSON.stringify(asked)}, within ${JSON.stringify(within)}`,
            alive,
          });
    // A heading's reference stands for its section, as in snapshot. A heading is not around its section: the
    // section is looked for in the heading's document, and sorted.
    const section =
      isRef(within) &&
      (await part
        .evaluate((el) => /^h[1-6]$/.test(el.localName) || el.getAttribute('role') === 'heading')
        .catch(() => false));
    const inPartOnly = async (handles) => {
      if (!section || !handles.length) return handles;
      const kept = await part.evaluate(inPart, ...handles).catch(() => handles.map(() => false));
      handles.forEach((handle, at) => {
        if (!kept[at]) void handle.dispose().catch(() => {});
      });
      return handles.filter((_handle, at) => kept[at]);
    };
    // A region the page does not mark will not come by waiting long.
    const allowed = LANDMARKS[asked.trim()] ? Math.min(timeout, 800) : timeout;
    const deadline = Date.now() + allowed;
    // Words a selector asks for: of several matches, the one that says just those is the one meant.
    const words = /^(?:text|aria)\//.test(target) ? target.replace(/^\w+\//, '').trim() : '';
    const best = words ? SEEN + 1 : SEEN;
    const bad = (error) => {
      if (/not a valid selector|SyntaxError|Failed to execute/i.test(String(error?.message)))
        throw new Error(
          `${JSON.stringify(target)} is not a valid selector. Use a reference from a snapshot ("e12"), CSS, or "aria/Name", "text/words", "xpath/...".`,
        );
      /* Otherwise a frame on its way out. */
    };
    const frames = part ? [part.frame] : session.page.frames();
    // How well each of a frame's candidates fits, in one evaluation (fits).
    const scored = (handles) =>
      handles.length
        ? handles[0].evaluate(fits, words, ...handles.slice(1)).catch(() => handles.map(() => -1))
        : [];
    // What fits in a frame: the first 60 candidates with their scores, and how many more there are.
    const lookIn = async (frame) => {
      let all;
      if (!strict && !words && !part) {
        // By CSS, the first that is seen is the one; only when it is not are the others looked at.
        const first = await frame.$(target);
        if (!first) return { found: [], more: 0 };
        const [got] = await scored([first]);
        if (got >= best) return { found: [[first, got]], more: 0 };
        void first.dispose().catch(() => {});
        all = await frame.$$(target);
      } else all = await inPartOnly(await (part && !section ? part : frame).$$(target));
      for (const handle of all.slice(60)) void handle.dispose().catch(() => {});
      const looked = all.slice(0, 60);
      const got = await scored(looked);
      return {
        found: looked.map((handle, at) => [handle, got[at]]),
        more: all.length - looked.length,
      };
    };
    const letGoOf = (looking) =>
      void looking.then(
        (got) => got?.found.forEach(([handle]) => void handle.dispose().catch(() => {})),
        () => {},
      );
    // The frames are looked in at once. One whose page has not come (an embed that never loads) is not waited
    // for long: what it finds later is let go.
    const quick = (frame) => {
      const looking = lookIn(frame);
      if (frame === session.page.mainFrame()) return looking;
      let timer;
      return Promise.race([
        looking.finally(() => clearTimeout(timer)),
        new Promise((resolve) => {
          timer = setTimeout(() => {
            letGoOf(looking);
            resolve(null);
          }, FRAME_LOOK_MS);
        }),
      ]);
    };
    for (;;) {
      alive?.();
      let score = -1;
      // Those that fit best so far (the first few, to be named) and how many they are.
      let ties = [];
      let alike = 0;
      const take = (handle, got) => {
        if (got > score) {
          for (const old of ties) void old.dispose().catch(() => {});
          ties = [handle];
          score = got;
          alike = 1;
        } else if (got === score) {
          alike += 1;
          if (ties.length < 5) ties.push(handle);
          else void handle.dispose().catch(() => {});
        } else void handle.dispose().catch(() => {});
      };
      const looks = frames.map(quick);
      for (const [at, looking] of looks.entries()) {
        let got = null;
        try {
          got = await looking;
        } catch (error) {
          // Refused (the user took the browser over meanwhile): that is the answer, not "nothing matches".
          if (refusalOf(error)) {
            looks.slice(at + 1).forEach(letGoOf);
            throw refusalOf(error);
          }
          try {
            bad(error);
          } catch (said) {
            looks.slice(at + 1).forEach(letGoOf);
            throw said;
          }
        }
        for (const [handle, fit] of got?.found ?? []) take(handle, fit);
        // Not looked at one by one, but counted: they are as many more that may be meant.
        if (strict && score > SEEN / 2) alike += got?.more ?? 0;
        // Reading takes the best there is; acting needs to know that no other fits as well.
        if (!strict && score >= best) {
          looks.slice(at + 1).forEach(letGoOf);
          break;
        }
      }
      if (ties.length) {
        const [found, ...rest] = ties;
        if (alike > 1 && score > SEEN / 2 && (strict || words)) {
          const listed = await described(session, ties);
          for (const other of rest) void other.dispose().catch(() => {});
          if (strict) {
            void found.dispose().catch(() => {});
            throw pageError(
              `${say ?? JSON.stringify(asked)}: ${alike} elements match ${JSON.stringify(asked)} equally well, and which is meant is not clear:\n${matchesSaid(listed, alike)}\nUse the reference of the one meant, or say where it is with { within: "<reference or selector>" } as the step's last argument (a heading's reference means its section).`,
            );
          }
          const note = `${JSON.stringify(asked)} matched ${alike} elements alike, and the first was taken: ${matchesSaid(listed.slice(0, 1), 1).slice(2)}. Where that may be the wrong one, use its reference from a snapshot, or say where with { within }.`;
          if (!session.notes.includes(note)) session.notes.push(note);
        } else for (const other of rest) void other.dispose().catch(() => {});
        if (part) void part.dispose().catch(() => {});
        return found;
      }
      if (Date.now() >= deadline) break;
      await sleep(100);
    }
    let role = '';
    if (LANDMARKS[asked]) role = ` (This page marks no ${asked} region.)`;
    else if (/^[a-z]+$/.test(asked))
      role = ` (A word like "${asked}" in a snapshot is a role, not a tag: use the reference written beside it, or "aria/Its name".)`;
    else if (!isRef(asked) && !/^(aria|text|xpath|pierce)\//.test(asked)) {
      // A CSS selector stops at a shadow root: said when the page has any.
      const shadows = await session.page
        .evaluate(() => {
          let seen = 0;
          for (const el of document.querySelectorAll('*')) {
            if (el.shadowRoot) return true;
            if ((seen += 1) > 20000) break;
          }
          return false;
        })
        .catch(() => false);
      if (shadows)
        role =
          ' (This page has shadow roots, which a CSS selector does not reach into: use a reference from a snapshot, "aria/Name" or "text/words".)';
    }
    if (part) void part.dispose().catch(() => {});
    throw pageError(
      part
        ? `Nothing within ${JSON.stringify(within)}${section ? ' (the section of that heading)' : ''} matches ${JSON.stringify(asked)} (looked for ${allowed / 1000}s). Take a snapshot({ within: ${JSON.stringify(within)} }) to see what is there.`
        : `Nothing on the page matches ${JSON.stringify(asked)} (looked for ${allowed / 1000}s, in frames too).${role} Take a snapshot, or find("words"), to see what is there.`,
    );
  }

  // Waits until the element can be acted on; throws saying why when it cannot.
  async function ready(
    session,
    verb,
    target,
    handle,
    { timeout = READY_TIMEOUT_MS, hit = true, force = false, alive } = {},
  ) {
    const deadline = Date.now() + timeout;
    let last = null;
    let scrolled = false;
    let uncovered = false;
    let state;
    for (;;) {
      alive?.();
      state = await handle.evaluate(probe, hit && !force).catch((error) => {
        if (refusalOf(error)) throw refusalOf(error);
        return { state: 'gone', error: String(error?.message ?? error) };
      });
      if (state.state === 'label') {
        const label = await handle.evaluateHandle((el) =>
          [...el.labels].find((item) => item.getClientRects().length),
        );
        return ready(session, verb, target, label.asElement(), { timeout, hit, force, alive });
      }
      if (state.state === 'ok') {
        // Still for two looks: not on its way somewhere (a menu sliding open).
        if (last === state.box) return handle;
        last = state.box;
      } else last = null;
      if (state.state === 'option' || state.state === 'gone') break;
      if (state.state === 'offscreen' && !scrolled) {
        scrolled = true;
        await handle.scrollIntoView().catch(() => {});
      }
      // Under a bar that stays put as the page scrolls: the middle of the page is clear of those.
      if (state.state === 'covered' && !uncovered) {
        uncovered = true;
        await handle
          .evaluate((el) =>
            el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' }),
          )
          .catch(() => {});
      }
      if (Date.now() >= deadline) break;
      await sleep(state.state === 'ok' ? 60 : 150);
    }
    // A selector may have matched something else than was meant: what it matched is said.
    const matched =
      typeof target === 'string' && !isRef(target) && state.is ? `, which matched ${state.is}` : '';
    const what = `${verb}(${nameOf(session, target)})${matched}`;
    if (state.state === 'ok') return handle;
    if (state.state === 'option')
      throw pageError(
        `${what}: an option of a <select> cannot be clicked. Choose it with select(theSelect, "Its text").`,
      );
    if (state.state === 'gone')
      throw pageError(`${what}: the element is not on the page any more. Take a new snapshot.`);
    if (state.state === 'hidden')
      throw pageError(
        `${what}: the element is on the page but cannot be seen: ${state.why}. Something may have to be opened first (a menu, a tab, a dialog).`,
      );
    if (state.state === 'disabled')
      throw pageError(
        `${what}: the element is disabled. Something else on the page has to be done first.`,
      );
    if (state.state === 'offscreen')
      throw pageError(
        `${what}: the element is outside what the page shows and could not be scrolled to.`,
      );
    // Said for what it is, so that the next step is plain: a sign-in box to close or hand over, a banner.
    const cover = await handle
      .evaluateHandle(coverOf)
      .then((found) => found.asElement())
      .catch(() => null);
    const said = cover && (await cover.evaluate(coverSaid).catch(() => null));
    const ref = said ? await refOfHandle(session, cover).catch(() => null) : null;
    void cover?.dispose().catch(() => {});
    throw pageError(coveredSaid(what, said ?? { tag: state.by, said: '', selector: '' }, ref));
  }

  function toolbox(session, out, call) {
    const { page } = session;
    const alive = () => {
      if (call.over) throw new Error('This run has ended (it timed out or was stopped).');
    };
    // A handle a helper took itself is let go once used, or the page keeps its element for as long as the page
    // lives; one the code gave is the code's.
    const letGo = (handle, given) => {
      if (handle && handle !== given) void handle.dispose().catch(() => {});
    };
    // The element a target names, used, then let go.
    const used = async (where, options, use) => {
      const handle = await handleOf(session, where, options);
      try {
        return await use(handle);
      } finally {
        letGo(handle, where);
      }
    };
    // A step on an element. One that opens a confirm or a prompt does not come back until the dialog is
    // answered: the step ends there, and the code goes on to answer it.
    const step =
      (verb, run, { quiet = false } = {}) =>
      async (target, ...rest) => {
        alive();
        // The page before the run's first step, to tell what the steps changed (run, in browser-agent.mjs).
        await call.beforeActing?.();
        // What the code looked at before this step is not how the page is after it.
        out.looked = false;
        session.touched = true;
        let waiter;
        const opened = new Promise((resolve) => {
          waiter = () => resolve(dialogOpen);
          session.dialogWaiters.push(waiter);
        });
        // The step did what it was for, and the page closed with it (a sign-in window's last button). Which shows
        // first is a race: the step's error that the page is closed, or its return after the page's session has
        // ended or the tab has gone. Either way, once the tab is gone (a moment after its page), it is said and
        // the step returns. Only waited for on those signs, not after every step.
        const closedWith = async () => {
          for (let waited = 0; session.tab.view && waited < 400; waited += 50) await sleep(50);
          if (session.tab.view) return false;
          out.logs.push(
            `${verb}: tab ${session.tab.id} closed with this step (its page closed itself).`,
          );
          return true;
        };
        try {
          await waitForUser();
          // What the step sets off is waited for after it.
          const since = session.record.mark();
          const done = Promise.resolve(run(target, ...rest));
          const value = await Promise.race([done, opened]);
          if (value === dialogOpen) {
            done.catch(() => {});
            return undefined;
          }
          // Typed into a field that searches as it is typed into: what it asks a moment later is the step's.
          const linger =
            (verb === 'type' || verb === 'fill') &&
            (await page.evaluate(searching).catch(() => false))
              ? SEARCH_LINGER_MS
              : 0;
          await settle(session, { quick: quiet, since, linger });
          if (!session.tab.view || session.cdp?.detached) await closedWith();
          return value;
        } catch (error) {
          if (refusalOf(error)) throw refusalOf(error);
          const message = String(error?.message ?? error);
          if (
            /Target closed|Session closed|page was closed|detached/i.test(message) &&
            (await closedWith())
          )
            return undefined;
          // Said by this module already, with the step and the element named.
          if (
            /^\w+\(|^Nothing (on the page|within)|is from an earlier state of the page|is not a valid selector|^Expected a reference/.test(
              message,
            )
          )
            throw error;
          if (/not clickable or not an Element/i.test(message))
            throw pageError(
              `${verb}(${nameOf(session, target)}): the element has no box to click right now.`,
            );
          // What the page did to the step (an element gone as it was clicked, a frame that went away).
          throw pageError(`${verb}(${nameOf(session, target)}): ${message}`);
        } finally {
          const index = session.dialogWaiters.indexOf(waiter);
          if (index >= 0) session.dialogWaiters.splice(index, 1);
        }
      };
    // The element a step acts on: one, and ready for it, while the run is still on.
    const target = async (verb, value, options = {}) => {
      const found = await handleOf(session, value, {
        ...options,
        strict: true,
        say: `${verb}(${nameOf(session, value)})`,
        alive,
      });
      const handle = await ready(session, verb, value, found, { ...options, alive });
      // A checkbox drawn by its label is acted on as the label.
      if (handle !== found) letGo(found, value);
      alive();
      return handle;
    };
    // A step's own options after what it is given (select's options, upload's files), told apart from those.
    const optionsLast = (given) => {
      const last = given.at(-1);
      return last && typeof last === 'object' && !Array.isArray(last)
        ? [given.slice(0, -1), last]
        : [given, {}];
    };
    // Waits for an editor to draw what it was given: they draw at the next frame.
    const drawn = (handle) =>
      handle
        .evaluate(
          () =>
            new Promise((resolve) => {
              requestAnimationFrame(() => setTimeout(resolve, 30));
              setTimeout(resolve, 300);
            }),
        )
        .catch(() => {});

    // An editor (editorOf above) is written whole, as a paste: typing into it would meet its indenting and
    // its closing of brackets, or its formatting as you type. Read back as text() reads it, and judged as a
    // field is.
    async function fillEditor(what, where, input, root, text, options) {
      await ready(session, 'fill', where, root, { ...options, hit: false, alive });
      alive();
      const before = await root.evaluate(deepText).catch(() => '');
      const write = async (pasting) => {
        await input.evaluate((el) => el.focus());
        // All of it, by the editor's own keys (a select-all of the browser would select its hidden input, and
        // only the lines a long code editor has drawn).
        const all = process.platform === 'darwin' ? 'Meta' : 'Control';
        await page.keyboard.down(all);
        try {
          await page.keyboard.press('a');
        } finally {
          await page.keyboard.up(all);
        }
        if (await input.evaluate(selectAllOf).catch(() => false)) await drawn(root);
        if (!text) await page.keyboard.press('Delete');
        // An editor that takes no paste is given the text as an input method gives it, in one piece.
        else if (!pasting || !(await input.evaluate(pasteInto, text, root).catch(() => false)))
          await page.keyboard.sendCharacter(text);
        await drawn(root);
        return String(await root.evaluate(deepText).catch(() => ''));
      };
      let now = await write(true);
      // A paste the page turned away (some refuse pastes) leaves the editor as it was: typed in once more.
      if (notTaken(before, now, text)) now = await write(false);
      const said = (value) =>
        JSON.stringify(value.length > 300 ? `${value.slice(0, 300)}…` : value);
      if (notTaken(before, now, text))
        throw pageError(
          `${what}: the editor ${now.trim() ? `still reads ${said(now)}` : 'is still empty'} after ${said(text)} was written into it. Click it, press('Control+A') and type() the words.`,
        );
      // As a field: written, and read as it now reads (an editor's gutter, its own way of setting the words).
      if (now.replace(/\s+/g, ' ').trim() !== text.replace(/\s+/g, ' ').trim())
        out.logs.push(`${what}: the editor now reads ${said(now)}.`);
      return now;
    }

    async function fill(where, value, options = {}) {
      const what = `fill(${nameOf(session, where)})`;
      const handle = await handleOf(session, where, {
        ...options,
        strict: true,
        say: what,
        alive,
      });
      try {
        return await fillFound(what, where, handle, String(value ?? ''), options);
      } finally {
        letGo(handle, where);
      }
    }
    async function fillFound(what, where, handle, text, options) {
      const editor = await handle.evaluateHandle(editorOf).catch(() => null);
      const kind = await editor
        ?.evaluate((found) => (found ? (found.many ? `many ${found.many}` : 'one') : ''))
        .catch(() => '');
      if (kind?.startsWith('many'))
        throw pageError(
          `${what}: it holds ${kind.slice(5)} editors. Fill the one meant by its own reference or selector.`,
        );
      if (kind === 'one') {
        const input = (await editor.getProperty('input')).asElement();
        const root = (await editor.getProperty('root')).asElement();
        void editor.dispose().catch(() => {});
        try {
          return await fillEditor(what, where, input, root, text, options);
        } finally {
          letGo(input);
          letGo(root);
        }
      }
      void editor?.dispose().catch(() => {});
      letGo(await ready(session, 'fill', where, handle, { ...options, hit: false, alive }), handle);
      alive();
      const before = String((await handle.evaluate(valueNow).catch(() => '')) ?? '');
      const made = await handle.evaluate(prepareFill, text);
      if (made.kind === 'select') return select(where, text, options);
      if (made.kind === 'frame')
        throw new Error(
          `${what}: that is a frame, not a field. Fill a field inside it by its own reference, or click the frame and type().`,
        );
      if (made.kind === 'disabled') throw pageError(`${what}: the field is disabled.`);
      if (made.kind === 'readonly') throw pageError(`${what}: the field is read-only.`);
      if (made.kind === 'unfillable')
        throw new Error(
          `${what}: a ${made.type} cannot be filled. ${['checkbox', 'radio'].includes(made.type) ? 'Click it.' : made.type === 'file' ? 'Use upload().' : 'Click it, then type().'}`,
        );
      if (made.kind === 'typed') {
        // What was there is selected: the text replaces it, as when a person types over a selection.
        if (text) await page.keyboard.sendCharacter(text);
        else await page.keyboard.press('Delete');
      }
      const now = String((await handle.evaluate(valueNow).catch(() => text)) ?? '');
      // A field of the browser's own for a date or a time takes one way of writing it.
      const form = {
        date: 'a date as YYYY-MM-DD',
        time: 'a time as HH:MM',
        month: 'a month as YYYY-MM',
        week: 'a week as YYYY-Www',
        'datetime-local': 'a date and time as YYYY-MM-DDTHH:MM',
        number: 'a number',
        color: 'a colour as #rrggbb',
        range: 'a number within its range',
      }[await handle.evaluate((el) => el.type).catch(() => '')];
      // Written and not taken (a field that keeps its own value, and takes only keys or a choice from a list).
      const left = notTaken(before, now, text);
      if (left)
        throw pageError(
          `${what}: the field ${left} after ${JSON.stringify(text)} was written into it. ${form ? `This field takes ${form}.` : 'It does not take text written this way: click it, type() the words, then pick from what it offers.'}`,
        );
      // A field may write the text its own way (a date, a phone number): said, not failed.
      if (now.replace(/\s+/g, ' ').trim() !== text.replace(/\s+/g, ' ').trim())
        out.logs.push(
          `${what}: the field now reads ${JSON.stringify(now)}, not ${JSON.stringify(text)}.${form ? ` (This field takes ${form}.)` : ''}`,
        );
      return now;
    }
    async function select(where, ...given) {
      const [values, options] = optionsLast(given);
      const handle = await handleOf(session, where, {
        ...options,
        strict: true,
        say: `select(${nameOf(session, where)})`,
        alive,
      });
      alive();
      const wanted = values.flat().map(String);
      const made = await handle.evaluate(choose, wanted).finally(() => letGo(handle, where));
      const what = `select(${nameOf(session, where)})`;
      if (made.error === 'not-select')
        throw new Error(
          `${what}: that is a <${made.tag}>${made.role ? ` with role ${made.role}` : ''}, not a <select>. Click it to open its list, then click the option.`,
        );
      if (made.error === 'disabled') throw pageError(`${what}: the select is disabled.`);
      if (made.error === 'option-disabled')
        throw pageError(`${what}: the option ${JSON.stringify(made.want)} is disabled.`);
      if (made.error === 'single')
        throw new Error(`${what}: this select takes one option; several were given.`);
      if (made.error === 'no-option')
        throw pageError(
          `${what}: there is no option ${JSON.stringify(made.want)}. Its options: ${made.options.join(', ')}.`,
        );
      return made.chosen;
    }

    // The middle of an element a drag starts or ends at, with the element.
    const centre = async (where, { within, timeout }) => {
      const handle = await target('drag', where, { hit: false, within, timeout });
      const box = await handle.boundingBox();
      if (!box)
        throw new Error(`drag(${nameOf(session, where)}): the element has no place on the page.`);
      return { handle, x: box.x + box.width / 2, y: box.y + box.height / 2 };
    };

    const self = {
      page,
      state: deps.kept,
      click: step('click', async (where, options = {}) => {
        const handle = await target('click', where, options);
        const { timeout: _timeout, force: _force, within: _within, ...rest } = options;
        // What lies over it was looked for by ready() already (forced: not at all, and the click lands at the
        // element's point on whatever lies over it, as a person's would): Puppeteer does not look again.
        await handle.click({ ...rest, checkCoverage: false }).finally(() => letGo(handle, where));
      }),
      hover: step('hover', async (where, options = {}) => {
        const handle = await target('hover', where, { ...options, hit: false });
        await handle.hover().finally(() => letGo(handle, where));
      }),
      fill: step('fill', fill),
      select: step('select', select),
      upload: step('upload', async (where, ...given) => {
        const [files, options] = optionsLast(given);
        const handle = await handleOf(session, where, {
          ...options,
          strict: true,
          say: `upload(${nameOf(session, where)})`,
          alive,
        });
        alive();
        const kind = await handle
          .evaluate((el) => (el.localName === 'input' ? el.type : el.localName))
          .catch(() => 'file');
        if (kind !== 'file') {
          letGo(handle, where);
          throw new Error(
            `upload(${nameOf(session, where)}): that is ${/^[aeiou]/.test(kind) ? 'an' : 'a'} ${kind}, not a file input. Give the <input type="file"> itself (it may be hidden behind a button: html() of the form shows it).`,
          );
        }
        await handle.uploadFile(...files.flat().map(String)).finally(() => letGo(handle, where));
      }),
      drag: step('drag', async (from, to, { steps = 12, within, timeout } = {}) => {
        const point = (value) =>
          value &&
          typeof value === 'object' &&
          Number.isFinite(value.x) &&
          Number.isFinite(value.y);
        if (
          !point(to) &&
          !point(to?.by) &&
          typeof to !== 'string' &&
          typeof to?.evaluate !== 'function'
        )
          throw new Error(
            'drag(from, to): to is an element (reference or selector), a place on the page { x, y }, or a distance { by: { x, y } }.',
          );
        // Both ends are found before the button is pressed: an end that is not there leaves nothing held down.
        const start = await centre(from, { within, timeout });
        const end = point(to?.by)
          ? { x: start.x + to.by.x, y: start.y + to.by.y }
          : point(to)
            ? { x: to.x, y: to.y }
            : await centre(to, { within, timeout });
        await page.mouse.move(start.x, start.y);
        await page.mouse.down();
        try {
          // A page takes a drag for one only when the pointer is seen to travel.
          await page.mouse.move(start.x + 6, start.y + 6, { steps: 2 });
          // The element dragged to, where it is now: the others of a list may make room as a drag begins.
          const now = await end.handle?.boundingBox().catch(() => null);
          if (now) Object.assign(end, { x: now.x + now.width / 2, y: now.y + now.height / 2 });
          await page.mouse.move(end.x, end.y, { steps });
          await sleep(60);
        } catch (error) {
          await page.mouse.up().catch(() => {});
          throw error;
        }
        await page.mouse.up();
        letGo(start.handle, from);
        letGo(end.handle, to);
        await sleep(60);
        // Where what was dragged is now, when it is still there.
        const box = await used(from, { timeout: 300, within }, (handle) =>
          handle.boundingBox(),
        ).catch(() => null);
        const round = (value) => Math.round(value);
        return {
          from: { x: round(start.x), y: round(start.y) },
          to: { x: round(end.x), y: round(end.y) },
          now: box && {
            x: round(box.x),
            y: round(box.y),
            width: round(box.width),
            height: round(box.height),
          },
        };
      }),
      // Keys go to whatever has the focus; one the page answers with a confirm ends there, as a click does.
      type: step(
        'type',
        async (text, options) => {
          await page.keyboard.type(String(text), options);
        },
        { quiet: true },
      ),
      press: step(
        'press',
        async (keys, options) => {
          const { held, key } = parseKeys(keys);
          for (const name of held) await page.keyboard.down(name);
          try {
            await page.keyboard.press(key, options);
          } finally {
            for (const name of held.reverse()) await page.keyboard.up(name);
          }
        },
        { quiet: true },
      ),
      async scroll(where, { within, timeout } = {}) {
        alive();
        await call.beforeActing?.();
        out.looked = false;
        if (typeof where === 'number') {
          // A file shown in the browser's viewer (a PDF) scrolls under the pointer, not as a page does.
          const viewer = await page
            .evaluate(() =>
              document.contentType === 'application/pdf' ? [innerWidth, innerHeight] : null,
            )
            .catch(() => null);
          if (viewer) await page.mouse.move(Math.round(viewer[0] * 0.6), Math.round(viewer[1] / 2));
          await page.mouse.wheel({ deltaY: where });
        } else await used(where, { within, timeout, alive }, (handle) => handle.scrollIntoView());
        await sleep(150);
      },
      async goto(url, options) {
        alive();
        await call.beforeActing?.();
        out.looked = false;
        // Ready to read and work on, as `open` waits; a page whose last picture never arrives is not waited for.
        const from = page.url();
        const since = session.record.mark();
        const response = await deps.arrive(session, String(url), options);
        await settle(session, { since });
        const pdf = await page
          .evaluate(() => document.contentType === 'application/pdf')
          .catch(() => false);
        if (pdf) {
          // Another place in the same PDF (#page=4): the viewer reads where to be only as it loads.
          if (from.split('#')[0] === page.url().split('#')[0] && from !== page.url()) {
            const again = session.record.mark();
            await page.reload().catch(() => {});
            await settle(session, { since: again });
          }
          // The viewer draws its page a moment after it has loaded: a picture taken at once would be of nothing.
          await sleep(1200);
          if (!session.pdfSaid || session.pdfSaid !== page.url().split('#')[0]) {
            session.pdfSaid = page.url().split('#')[0];
            out.logs.push(
              'goto: this address is a PDF file, shown in the viewer: find and text give nothing of it. A screenshot shows what is in view: goto(address + "#page=4&navpanes=0&view=Fit") puts the whole of page 4 in one picture (view=FitH: as wide as the view, larger to read, scroll(700) for the rest of the page). download() saves the file.',
            );
          }
        }
        return response?.status();
      },
      async wait(what, options = {}) {
        alive();
        // The page goes on meanwhile.
        out.looked = false;
        if (typeof what === 'number') return sleep(Math.min(what, 60_000));
        // The page's default (a step's 5 s) is not the 30 s a condition is given.
        if (typeof what === 'function')
          return page.waitForFunction(what, { timeout: 30_000, ...options }).catch((error) => {
            if (!/Waiting failed|exceeded/i.test(String(error?.message))) throw error;
            throw new Error(
              `wait: the condition was not true within ${(options.timeout ?? 30_000) / 1000} s. It is evaluated in the page, so it sees the page's own variables and not those of this code.`,
            );
          });
        if (isRef(what)) return handleOfRef(session, what);
        return handleOf(session, String(what), {
          timeout: options.timeout ?? 10_000,
          within: options.within,
        });
      },
      async text(where, { within, timeout } = {}) {
        alive();
        const tidy = (value) =>
          String(value ?? '')
            .replace(/\n{3,}/g, '\n\n')
            .trim();
        if (where) {
          return tidy(
            await used(where, { within, timeout }, async (handle) => {
              // A frame reads as the page in it.
              const inner = await handle.contentFrame().catch(() => null);
              return inner ? inner.evaluate(deepText) : handle.evaluate(deepText);
            }),
          );
        }
        // The page, and the pages in its frames after it, read at once; a frame that does not answer soon (an
        // embed that never loads) is left out, as when an element is looked for.
        const main = page.mainFrame();
        const parts = await Promise.all(
          page.frames().map((frame) => {
            const reading = frame.evaluate(deepText).catch(() => '');
            return frame === main
              ? reading
              : Promise.race([reading, sleep(FRAME_LOOK_MS).then(() => '')]);
          }),
        );
        return parts.map(tidy).filter(Boolean).join('\n\n');
      },
      // The markup of a part of the page, for writing a selector to what a snapshot gives no reference to.
      async html(where, { budget = 6000, within, timeout } = {}) {
        alive();
        const limit = Math.max(500, Math.min(40_000, Number(budget) || 6000));
        const made = where
          ? await used(where, { within, timeout }, (handle) => handle.evaluate(markup, limit))
          : await page.evaluate(markup, null, limit);
        return made.cut
          ? `${made.text}\n… (cut at ${limit} characters: html of a narrower part, or html(target, { budget }), gives the rest)`
          : made.text;
      },
      async snapshot(options) {
        alive();
        out.looked = true;
        return deps.snapshotText(session, {
          ...(typeof options === 'string' ? { within: options } : options),
          remember: false,
        });
      },
      async find(words, options) {
        alive();
        return deps.findText(session, words, options);
      },
      async screenshot(options) {
        alive();
        out.looked = true;
        const image = await deps.picture(
          session,
          typeof options === 'string' ? { target: options } : options,
        );
        out.images.push(image);
        // What the picture is of and how large, whatever the code does with this.
        out.logs.push(`screenshot: ${image.note}`);
        return `(screenshot attached: ${image.note})`;
      },
      // What the page said and asked for (browser-record.mjs).
      logs: (options) =>
        session.record.messages(typeof options === 'string' ? { level: options } : options),
      requests: (options) =>
        session.record.requests(typeof options === 'string' ? { filter: options } : options),
      response: (id) => session.record.body(id),
      mock: (pattern, answer) => {
        alive();
        return mockRequests(session, pattern, answer);
      },
      // What is mocked now, without changing it.
      mocked: () =>
        session.mocks?.size ? `Mocked: ${mockedSaid(session)}.` : 'Nothing is mocked.',
      // A place in what the page says and asks for: logs({ since }) and requests({ since }) give what came after.
      mark: () => session.record.mark(),
      // The page's WebSockets, and the text that came and went over them: what a page draws rather than writes
      // (a terminal on a canvas) is read here. A socket may be named by its number or part of its address.
      sockets: (options) => session.record.sockets(options),
      received: (options) =>
        session.record.received(
          typeof options === 'number' || typeof options === 'string'
            ? { socket: options }
            : options,
        ),
      sent: (options) =>
        session.record.sent(
          typeof options === 'number' || typeof options === 'string'
            ? { socket: options }
            : options,
        ),
      // What listens on an element, and on what it is in (a click is often handled higher up).
      listeners: async (where, { within } = {}) => {
        alive();
        return used(where, { within }, (handle) => deps.listenersOf(session, handle));
      },
      // Why an element looks as it does: its box, and for each property the rule that won (browser-inspect.mjs).
      styles: async (where, options) => {
        alive();
        return used(where, { within: options?.within }, (handle) =>
          deps.inspectStyles(
            session,
            handle,
            typeof options === 'string' || Array.isArray(options)
              ? { properties: options }
              : options,
          ),
        );
      },
      // Where the time goes: of a reload of the page, or of the steps given (browser-inspect.mjs).
      perf: async (steps) => {
        alive();
        await call.beforeActing?.();
        out.looked = false;
        return deps.measure(session, steps);
      },
      // What was loaded and not used: of a reload of the page, or of the steps given (browser-inspect.mjs).
      coverage: async (steps) => {
        alive();
        await call.beforeActing?.();
        out.looked = false;
        return deps.coverageOf(session, steps);
      },
      source: async (where, options) => {
        alive();
        return deps.sourceAround(
          session,
          where,
          typeof options === 'number' ? options : options?.context,
        );
      },
      emulate: async (options) => {
        alive();
        await call.beforeActing?.();
        return deps.emulate(session, options);
      },
      // Another tab, with these same helpers on it (`.page` is its Puppeteer page, `.id` its name).
      // Null where tab() names no tab and the page opened none: `(await tab()) ?? fallback` reads as meant.
      tab: (id) =>
        soonBox(
          'tab',
          (async () => {
            alive();
            const other = await deps.otherSession(session, id, call);
            if (!other) return null;
            return other === session ? self : { ...toolbox(other, out, call), id: other.tab.id };
          })(),
          out,
        ),
      openTab: (url) =>
        soonBox(
          'openTab',
          (async () => {
            alive();
            const other = await deps.newTab(session, url, call);
            return { ...toolbox(other, out, call), id: other.tab.id };
          })(),
          out,
        ),
      closeTab: async (id) => {
        alive();
        return deps.closeTab(session, id);
      },
      id: session.tab.id,
      download: async (url) => {
        alive();
        return deps.download(session, url);
      },
      save: async (name, data) => {
        alive();
        return deps.saveFile(session, name, data);
      },
      dialog: {
        get message() {
          return session.dialog?.message() ?? null;
        },
        get type() {
          return session.dialog?.type() ?? null;
        },
        async accept(text) {
          const open = session.dialog;
          if (!open) throw new Error('dialog.accept(): no dialog is open on the page.');
          session.dialog = null;
          out.looked = false;
          const since = session.record.mark();
          await open.accept(text);
          await settle(session, { since });
        },
        async dismiss() {
          const open = session.dialog;
          if (!open) throw new Error('dialog.dismiss(): no dialog is open on the page.');
          session.dialog = null;
          out.looked = false;
          const since = session.record.mark();
          await open.dismiss();
          await settle(session, { since });
        },
      },
      console: {
        log: (...args) => out.logs.push(args.map(deps.describe).join(' ')),
        error: (...args) => out.logs.push(args.map(deps.describe).join(' ')),
        warn: (...args) => out.logs.push(args.map(deps.describe).join(' ')),
        info: (...args) => out.logs.push(args.map(deps.describe).join(' ')),
      },
      sleep: (ms) => sleep(Math.min(Number(ms) || 0, 60_000)),
      setTimeout,
      clearTimeout,
      URL,
      URLSearchParams,
      TextDecoder,
      TextEncoder,
      Buffer,
      atob,
      btoa,
      structuredClone,
    };
    // Each call of a helper is noted while it is under way, with its line in the code, and the last to end is
    // kept: a run given up at its time limit says where it was (call.under, call.last).
    const said = (value) => {
      if (value === undefined) return '';
      if (typeof value === 'number') return String(value);
      if (typeof value === 'function') return '…';
      if (typeof value === 'string') {
        const name = nameOf(session, value);
        return name.length > 80 ? `${name.slice(0, 79)}…` : name;
      }
      return typeof value?.evaluate === 'function' ? 'element' : '{…}';
    };
    for (const [name, helper] of Object.entries(self)) {
      if (typeof helper !== 'function' || UNTRACED.has(name)) continue;
      self[name] = (...args) => {
        const line = /run\.js:(\d+)/.exec(new Error().stack ?? '')?.[1];
        const entry = {
          said: `${name}(${said(args[0])})`,
          line: line ? Number(line) - 1 : null,
          tab: session.tab.id,
        };
        call.under.push(entry);
        const end = () => {
          const at = call.under.indexOf(entry);
          if (at >= 0) call.under.splice(at, 1);
          call.last = entry;
        };
        let value;
        try {
          value = helper(...args);
        } catch (error) {
          end();
          throw error;
        }
        // Another tab's helpers on their way are given as they are: a promise that is also the helpers.
        if (types.isProxy(value)) {
          Promise.resolve(value).then(end, end);
          return value;
        }
        if (!(value instanceof Promise)) {
          end();
          return value;
        }
        // Awaited here rather than watched: an error keeps, in its stack, the line of the code that called.
        return promised(
          name,
          (async () => {
            try {
              return await value;
            } finally {
              end();
            }
          })(),
          out,
        );
      };
    }
    return self;
  }

  return { toolbox, handleOf };
}
