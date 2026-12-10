// Three of the questions a developer asks of a page, answered from what the DevTools protocol and Puppeteer
// already measure: why an element looks as it does (`styles`: the CSS domain's matched rules), where the time
// goes (`perf`: the page's own performance entries, the renderer's metrics and the CPU profiler), and what was
// loaded and not used (`coverage`: Puppeteer's coverage). What is worked out here is the reading of their
// answers, kept short for a model to act on; each leaves nothing it turned on running.

import { plural, shortUrl, size } from './browser-record.mjs';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const ms = (value) => `${Math.round(value).toLocaleString('en-US')} ms`;
const originOf = (url) => {
  try {
    return new URL(url).origin;
  } catch {
    return '';
  }
};

// The domains of the protocol a helper needs, turned on for it and off again after: only those that were not
// on already (`session.enabled`, kept by the agent's intercept), for someone else may be using them.
export async function withDomains(session, domains, work) {
  session.cdp ??= await session.page.createCDPSession();
  const mine = domains.filter((domain) => !session.enabled.has(domain));
  try {
    for (const domain of mine) await session.cdp.send(`${domain}.enable`);
    return await work(mine);
  } finally {
    for (const domain of [...mine].reverse())
      await session.cdp.send(`${domain}.disable`).catch(() => {});
  }
}

// ---- styles ----

// Properties an element takes from what it is in, when nothing sets them on it.
const INHERITED = new Set(
  `border-collapse border-spacing caption-side caret-color color color-scheme cursor direction empty-cells
  fill fill-opacity fill-rule font font-family font-feature-settings font-kerning font-size font-size-adjust
  font-stretch font-style font-variant font-variant-caps font-variant-numeric font-variation-settings
  font-weight hyphens image-rendering letter-spacing line-break line-height list-style list-style-image
  list-style-position list-style-type orphans overflow-wrap paint-order pointer-events quotes stroke
  stroke-dasharray stroke-linecap stroke-linejoin stroke-opacity stroke-width tab-size text-align
  text-align-last text-indent text-rendering text-shadow text-transform text-underline-position visibility
  white-space widows word-break word-spacing word-wrap writing-mode -webkit-font-smoothing
  -webkit-text-fill-color`.split(/\s+/),
);
const STYLES_MOST = 25;

/* eslint-disable no-undef */
// Asked in the page: the element's box and whether it can be seen, the values computed for `names`, and the
// elements it is in (as CSS inherits: through slots and shadow roots), for saying where a value came from.
function boxOf(el, names) {
  const tag = (node) => {
    const classes =
      typeof node.className === 'string' && node.className.trim()
        ? '.' + node.className.trim().split(/\s+/).slice(0, 3).join('.')
        : '';
    return '<' + node.localName + (node.id ? '#' + node.id : '') + classes + '>';
  };
  const parentOf = (node) =>
    node.assignedSlot || node.parentElement || (node.parentNode && node.parentNode.host) || null;
  const style = getComputedStyle(el);
  const rect = el.getBoundingClientRect();
  let state = 'visible';
  if (!el.getClientRects().length) {
    let by = null;
    for (let at = el; at; at = parentOf(at))
      if (getComputedStyle(at).display === 'none') {
        by = at;
        break;
      }
    state =
      style.display === 'contents'
        ? 'display: contents (no box of its own)'
        : 'not displayed: display: none' + (by && by !== el ? ' on ' + tag(by) : '');
  } else if (style.visibility !== 'visible') state = 'hidden: visibility: ' + style.visibility;
  else {
    let clear = null;
    for (let at = el; at; at = parentOf(at))
      if (getComputedStyle(at).opacity === '0') {
        clear = at;
        break;
      }
    if (clear) state = 'transparent: opacity: 0' + (clear !== el ? ' on ' + tag(clear) : '');
    else if (rect.width < 1 || rect.height < 1) state = 'drawn with no size';
    else if (
      rect.right <= 0 ||
      rect.bottom <= 0 ||
      rect.left >= innerWidth ||
      rect.top >= innerHeight
    )
      state = 'visible, outside the view (the view is ' + innerWidth + '×' + innerHeight + ')';
  }
  const computed = {};
  for (const name of names) computed[name] = style.getPropertyValue(name).trim();
  // What makes its box a block whatever its display says (CSS calls it blockification): being an item of a
  // flex or grid container, floating, being taken out of the flow, being the root.
  let container = parentOf(el);
  while (
    container &&
    container.nodeType === 1 &&
    getComputedStyle(container).display === 'contents'
  )
    container = parentOf(container);
  const outer = container && container.nodeType === 1 ? getComputedStyle(container).display : '';
  const blockified =
    el === document.documentElement
      ? 'it is the root element'
      : /^(absolute|fixed)$/.test(style.position)
        ? 'it is position: ' + style.position
        : style.float !== 'none'
          ? 'it floats'
          : /flex|grid/.test(outer)
            ? 'it is an item of the ' +
              (outer.includes('grid') ? 'grid' : 'flex') +
              ' container ' +
              tag(container)
            : '';
  const ancestors = [];
  for (let at = parentOf(el); at && ancestors.length < 60; at = parentOf(at))
    ancestors.push(tag(at));
  return {
    tag: tag(el),
    width: Math.round(rect.width),
    height: Math.round(rect.height),
    x: Math.round(rect.left),
    y: Math.round(rect.top),
    state,
    computed,
    ancestors,
    blockified,
  };
}
/* eslint-enable no-undef */

// Where a rule is written: the file by its name (as DevTools says it) and the line; in a file written on one
// line (minified), the column too.
function placeOf(rule, sheets) {
  const header = sheets.get(rule.styleSheetId);
  // Where its selector begins; the block of declarations after it may start on another line.
  const range = rule.selectorList?.selectors?.[0]?.range ?? rule.style?.range;
  if (!header) return '';
  if (!header.sourceURL || header.isConstructed) return '(a style sheet made by script)';
  // A <style> in the document: its rules are counted from where it starts.
  if (header.isInline)
    return range ? `the page's <style>, line ${header.startLine + range.startLine + 1}` : '';
  let name = header.sourceURL;
  try {
    const { pathname, host } = new URL(header.sourceURL);
    name = pathname.split('/').filter(Boolean).pop() || host;
  } catch {
    /* As written. */
  }
  if (name.length > 60) name = `${name.slice(0, 59)}…`;
  if (!range) return name;
  return `${name}:${range.startLine + 1}${range.startLine === 0 && range.startColumn > 0 ? `:${range.startColumn + 1}` : ''}`;
}
const clipped = (text, limit) => (text.length > limit ? `${text.slice(0, limit - 1)}…` : text);

// The declarations of a style, each with where it comes from; in the order of the cascade when the styles are
// taken in the order the protocol gives them (the browser's own, then the page's, then the element's own).
function declarationsOf(style, source) {
  const all = (style?.cssProperties ?? []).filter(
    (item) => !item.disabled && item.parsedOk !== false && item.value,
  );
  // A property written is given again as the browser read it (without a range): the written one stands.
  const kept = all.filter(
    (item) => item.range || !all.some((other) => other.range && other.name === item.name),
  );
  return kept.map((item) => {
    // A longhand the browser filled in from a shorthand: what was written is the shorthand.
    const shorthand =
      !item.range && all.find((other) => other.range && item.name.startsWith(`${other.name}-`));
    const written = shorthand || item;
    return {
      name: item.name,
      important: !!item.important,
      authored: !!item.range,
      value: String(item.value)
        .replace(/\s*!important\s*$/i, '')
        .trim(),
      text: clipped(`${written.name}: ${written.value}`, 100),
      source,
    };
  });
}

function sourcesOf(matched, sheets) {
  const out = [];
  if (matched.attributesStyle)
    out.push(...declarationsOf(matched.attributesStyle, { kind: 'attributes' }));
  for (const { rule, matchingSelectors = [] } of matched.matchedCSSRules ?? []) {
    const selectors = rule.selectorList?.selectors ?? [];
    // Of a list of selectors, those that matched.
    const selector = clipped(
      matchingSelectors
        .map((index) => selectors[index]?.text)
        .filter(Boolean)
        .join(', ') ||
        rule.selectorList?.text ||
        '',
      120,
    );
    const media = rule.media?.length ? rule.media[rule.media.length - 1].text : '';
    out.push(
      ...declarationsOf(rule.style, {
        kind: rule.origin === 'regular' ? 'rule' : 'default',
        selector,
        where: rule.origin === 'regular' ? placeOf(rule, sheets) : '',
        media,
      }),
    );
  }
  if (matched.inlineStyle) out.push(...declarationsOf(matched.inlineStyle, { kind: 'inline' }));
  return out;
}

// The declaration that wins of several, in the order of the cascade: the last !important one, or the last.
const winnerOf = (list) => list.filter((item) => item.important).at(-1) ?? list.at(-1);
const declared = (item) => {
  const { kind, selector, where, media } = item.source;
  if (kind === 'inline') return `style="${item.text}" (on the element itself)`;
  if (kind === 'attributes') return `an attribute of the element (${item.text})`;
  if (kind === 'default') return `the browser's default: ${selector} { ${item.text} }`;
  return `${selector} { ${item.text} }${where ? `  ${where}` : ''}${media ? `  @media ${media}` : ''}`;
};

// What a display becomes in a box made a block (see `blockified` in boxOf): not what the rule says.
const BLOCK_OF = {
  inline: 'block',
  'inline-block': 'block',
  'inline-flex': 'flex',
  'inline-grid': 'grid',
  'inline-table': 'table',
  'inline-flow-root': 'flow-root',
};
const madeBlock = (box, name, said, value) =>
  name === 'display' && box.blockified && BLOCK_OF[said] === value
    ? ` (${value} because ${box.blockified})`
    : '';

// The lines `styles` gives, from what the protocol and the page answered: `box` is boxOf's, `matched` is
// CSS.getMatchedStylesForNode's, `sheets` the style sheets by id as CSS.styleSheetAdded told them.
export function stylesText({ box, matched, sheets = new Map(), properties }) {
  const own = sourcesOf(matched, sheets);
  const lines = [`${box.tag} ${box.width}×${box.height} at (${box.x}, ${box.y}), ${box.state}`];
  const asked = properties?.length ? properties : null;
  // What the page's own styles set on it, the strongest first.
  const authored = [
    ...new Set(
      own
        .filter((item) => item.authored && item.source.kind !== 'default')
        .reverse()
        .map((item) => item.name)
        .filter((name) => !name.startsWith('--')),
    ),
  ];
  const names = asked ?? authored.slice(0, STYLES_MOST);
  if (!asked && !authored.length)
    lines.push(
      `No rule of the page's sets anything on it: it has the browser's defaults for ${box.tag.replace(/[#.].*$/, '>')}, and what it inherits. Name properties to see where each comes from: styles(target, { properties: ['color', 'display'] }).`,
    );
  for (const name of names) {
    // A shorthand whose parts differ (border, margin) has no one computed value.
    const value = clipped(box.computed?.[name] || '(no one value: its parts differ)', 80);
    const mine = own.filter((item) => item.name === name);
    if (mine.length) {
      const winner = winnerOf(mine);
      const over = mine.filter((item) => item !== winner).reverse();
      lines.push(
        `${name}: ${value} — ${declared(winner)}${madeBlock(box, name, winner.value, value)}${over.length ? `  (over ${over.slice(0, 2).map(declared).join('; ')}${over.length > 2 ? `; and ${over.length - 2} more` : ''})` : ''}`,
      );
      continue;
    }
    // Taken from what it is in: the nearest that sets it.
    const levels = matched.inherited ?? [];
    let from = null;
    if (INHERITED.has(name) || name.startsWith('--'))
      for (let at = 0; at < levels.length && !from; at += 1) {
        const there = sourcesOf(
          { inlineStyle: levels[at].inlineStyle, matchedCSSRules: levels[at].matchedCSSRules },
          sheets,
        ).filter((item) => item.name === name);
        if (there.length) from = { winner: winnerOf(there), element: box.ancestors?.[at] };
      }
    lines.push(
      from
        ? `${name}: ${value} — inherited from ${from.element ?? 'what it is in'}: ${declared(from.winner)}`
        : `${name}: ${value} — set by no rule: ${INHERITED.has(name) ? 'inherited, as the browser sets it by default' : 'its initial value'}${madeBlock(box, name, 'inline', value)}`,
    );
  }
  if (!asked && authored.length > STYLES_MOST)
    lines.push(
      `Also set by its rules: ${authored.slice(STYLES_MOST, STYLES_MOST + 30).join(', ')}${authored.length > STYLES_MOST + 30 ? ', …' : ''} (styles(target, { properties: [...] }) for those).`,
    );
  return lines.join('\n');
}

// Why an element looks as it does: its box, and for each property its value and the rule that won.
export async function inspectStyles(session, handle, { properties } = {}) {
  const asked = properties === undefined ? null : [properties].flat().map(String);
  return withDomains(session, ['DOM', 'CSS'], async (mine) => {
    const send = (method, params) => session.cdp.send(method, params);
    const objectId = handle.remoteObject().objectId;
    let matched;
    // The node is named by an id of the DOM domain's, which needs the document asked for first. Asking for it
    // again would take their ids from whoever had the domain on, so that is done only when it is needed.
    if (mine.includes('DOM')) await send('DOM.getDocument', { depth: 0 });
    try {
      const { nodeId } = await send('DOM.requestNode', { objectId });
      matched = await send('CSS.getMatchedStylesForNode', { nodeId });
    } catch (error) {
      if (!/find node|Document needs/i.test(String(error?.message))) throw error;
      await send('DOM.getDocument', { depth: 0 });
      const { nodeId } = await send('DOM.requestNode', { objectId });
      matched = await send('CSS.getMatchedStylesForNode', { nodeId });
    }
    const own = sourcesOf(matched, session.sheets);
    const names = asked ?? [
      ...new Set(own.filter((item) => item.authored).map((item) => item.name)),
    ];
    const box = await handle.evaluate(boxOf, names);
    return stylesText({
      box,
      matched,
      sheets: session.sheets,
      properties: asked,
    });
  });
}

// ---- perf ----

// Google's lines between good, needs improvement and poor (web.dev/vitals).
const RATINGS = {
  fcp: [1800, 3000],
  lcp: [2500, 4000],
  cls: [0.1, 0.25],
  tbt: [200, 600],
};
const rated = (kind, value) =>
  value <= RATINGS[kind][0] ? 'good' : value <= RATINGS[kind][1] ? 'needs improvement' : 'poor';
// A place in a script, as source() takes it; on the first line of one (minified), with the column.
const scriptPlace = (url, line, column, origin) =>
  `${shortUrl(url, origin, 70)}:${line}${line === 1 && column > 1 ? `:${column}` : ''}`;

/* eslint-disable no-undef */
// Asked in the page once it has loaded: what its own performance entries say of the load. Entries of the
// kinds the browser keeps are had at once (buffered); the observers are let go before this returns.
function loadEntries() {
  const tag = (node) => {
    if (!node || node.nodeType !== 1) return '';
    const classes =
      typeof node.className === 'string' && node.className.trim()
        ? '.' + node.className.trim().split(/\s+/).slice(0, 2).join('.')
        : '';
    return '<' + node.localName + (node.id ? '#' + node.id : '') + classes + '>';
  };
  const got = {};
  for (const type of ['largest-contentful-paint', 'layout-shift', 'longtask']) {
    got[type] = [];
    try {
      const observer = new PerformanceObserver(() => {});
      observer.observe({ type, buffered: true });
      got[type] = observer.takeRecords();
      observer.disconnect();
    } catch {
      /* Not kept by this browser. */
    }
  }
  const navigation = performance.getEntriesByType('navigation')[0];
  const paint = performance
    .getEntriesByType('paint')
    .find((entry) => entry.name === 'first-contentful-paint');
  const lcp = got['largest-contentful-paint'].at(-1);
  return {
    firstByte: navigation?.responseStart,
    ready: navigation?.domContentLoadedEventEnd,
    loaded: navigation?.loadEventEnd,
    fcp: paint?.startTime,
    lcp: lcp && { at: lcp.startTime, element: tag(lcp.element), url: lcp.url || '' },
    shifts: got['layout-shift']
      .filter((entry) => !entry.hadRecentInput)
      .map((entry) => ({
        at: entry.startTime,
        value: entry.value,
        source: tag(entry.sources?.[0]?.node),
      })),
    long: got.longtask.map((entry) => ({ at: entry.startTime, duration: entry.duration })),
  };
}
/* eslint-enable no-undef */

// Cumulative layout shift as the web's vitals count it: the worst window of shifts less than a second apart,
// five seconds at most.
function layoutShift(shifts) {
  let worst = 0;
  let windowSum = 0;
  let first = 0;
  let last = 0;
  for (const shift of shifts) {
    if (windowSum && (shift.at - last > 1000 || shift.at - first > 5000)) windowSum = 0;
    if (!windowSum) first = shift.at;
    windowSum += shift.value;
    last = shift.at;
    worst = Math.max(worst, windowSum);
  }
  return worst;
}
const blocking = (long, after = 0) =>
  long
    .filter((task) => task.at >= after)
    .reduce((sum, task) => sum + Math.max(0, task.duration - 50), 0);
const longLine = (long, after) => {
  if (!long.length) return 'Long tasks: none (no task of the main thread over 50 ms).';
  const longest = long.reduce((one, other) => (other.duration > one.duration ? other : one));
  const total = long.reduce((sum, task) => sum + task.duration, 0);
  const tbt = blocking(long, after);
  return `Long tasks: ${long.length}, ${ms(total)} in all, the longest ${ms(longest.duration)} at ${ms(longest.at)}; total blocking time ${ms(tbt)} (${rated('tbt', tbt)}).`;
};
// The requests of a stretch of time by kind: how many, how much over the wire; the kinds that weigh most.
function requestsLine(requests, head) {
  if (!requests.length) return `${head}: none.`;
  const kinds = new Map();
  let bytes = 0;
  for (const request of requests) {
    const kind = kinds.get(request.type) ?? { count: 0, bytes: 0 };
    kind.count += 1;
    kind.bytes += request.bytes ?? 0;
    bytes += request.bytes ?? 0;
    kinds.set(request.type, kind);
  }
  const listed = [...kinds]
    .sort((one, other) => other[1].bytes - one[1].bytes || other[1].count - one[1].count)
    .slice(0, 6)
    .map(([type, kind]) => `${type} ${kind.count}${kind.bytes ? ` (${size(kind.bytes)})` : ''}`);
  // A page loaded again takes much from the cache: its bytes over the wire are not what a first visit costs.
  const cached = requests.filter((request) => request.cached).length;
  return `${head}: ${requests.length}, ${size(bytes)} over the wire${cached ? ` (${cached} from the cache)` : ''}: ${listed.join(', ')}${kinds.size > 6 ? `, and ${kinds.size - 6} more kinds` : ''}.`;
}

// The loading picture of a page, from loadEntries and the requests of its load.
export function loadText(entries, requests, { pageUrl = '', unfinished = false } = {}) {
  const origin = originOf(pageUrl);
  const at = (value) => (Number.isFinite(value) ? ms(value) : 'not known');
  const lines = [
    `A reload of ${shortUrl(pageUrl, '', 100)}, with what the browser has cached (as a visitor coming back has it)${unfinished ? '; it had not finished loading after 30 s' : ''}:`,
  ];
  const lcp = entries.lcp;
  lines.push(
    [
      `first byte from the server at ${at(entries.firstByte)}`,
      Number.isFinite(entries.fcp)
        ? `first contentful paint ${ms(entries.fcp)} (${rated('fcp', entries.fcp)})`
        : 'no contentful paint',
      lcp
        ? `largest contentful paint ${ms(lcp.at)} (${rated('lcp', lcp.at)}): ${lcp.element || 'an element no longer there'}${lcp.url ? ` ${shortUrl(lcp.url, origin, 200)}` : ''}`
        : 'largest contentful paint not known',
    ].join(' · '),
  );
  lines.push(`DOMContentLoaded ${at(entries.ready)} · load ${at(entries.loaded)}`);
  const cls = layoutShift(entries.shifts);
  const biggest = entries.shifts.reduce(
    (one, other) => (!one || other.value > one.value ? other : one),
    null,
  );
  lines.push(
    biggest
      ? `Layout shift (CLS): ${cls.toFixed(3)} (${rated('cls', cls)}), the largest ${biggest.value.toFixed(3)} at ${ms(biggest.at)}${biggest.source ? ` moving ${biggest.source}` : ''}.`
      : 'Layout shift (CLS): 0.',
  );
  lines.push(longLine(entries.long, entries.fcp ?? 0));
  lines.push(requestsLine(requests, 'Requests'));
  lines.push(
    'Where the script time of some steps goes: perf(async () => { ...the steps... }) profiles them.',
  );
  return lines.join('\n');
}

// The functions that took the most time of their own in a profile of the Profiler domain: by function and
// place, in ms. What is not the page's (the helpers' evaluations, Electron's own bundles at node: addresses) is
// left out; idle time and the garbage collector are told apart.
export function profileTop(profile, most = 5) {
  const nodes = new Map((profile?.nodes ?? []).map((node) => [node.id, node]));
  const time = new Map();
  const samples = profile?.samples ?? [];
  const deltas = profile?.timeDeltas ?? [];
  if (samples.length)
    samples.forEach((id, index) =>
      time.set(id, (time.get(id) ?? 0) + (deltas[index + 1] ?? deltas[index] ?? 0) / 1000),
    );
  else {
    const per = (profile?.endTime - profile?.startTime) / 1000 || 0;
    const hits = [...nodes.values()].reduce((sum, node) => sum + (node.hitCount ?? 0), 0) || 1;
    for (const node of nodes.values()) time.set(node.id, ((node.hitCount ?? 0) * per) / hits);
  }
  const functions = new Map();
  let collecting = 0;
  for (const [id, spent] of time) {
    const frame = nodes.get(id)?.callFrame;
    if (!frame) continue;
    const name = frame.functionName;
    if (name === '(garbage collector)') collecting += spent;
    if (/^\(.*\)$/.test(name) || /^(pptr|node):/.test(frame.url)) continue;
    const key = `${name}|${frame.url}|${frame.lineNumber}|${frame.columnNumber}`;
    const entry = functions.get(key) ?? {
      name: name || '(anonymous)',
      url: frame.url,
      line: frame.lineNumber + 1,
      column: frame.columnNumber + 1,
      ms: 0,
    };
    entry.ms += spent;
    functions.set(key, entry);
  }
  return {
    top: [...functions.values()]
      .filter((entry) => entry.ms >= 0.5)
      .sort((one, other) => other.ms - one.ms)
      .slice(0, most),
    collecting,
  };
}

// What steps cost: how long they took, the main thread's work by kind (Performance.getMetrics before and
// after), its long tasks, and where script time went.
export function stepsText({
  took,
  before = {},
  after = {},
  long,
  profile,
  requests,
  pageUrl = '',
}) {
  const origin = originOf(pageUrl);
  const spent = (name) => Math.max(0, ((after[name] ?? 0) - (before[name] ?? 0)) * 1000);
  const lines = [
    `The steps took ${ms(took)}. The page's main thread: script ${ms(spent('ScriptDuration'))}, style ${ms(spent('RecalcStyleDuration'))}, layout ${ms(spent('LayoutDuration'))} (busy ${ms(spent('TaskDuration'))} in all).`,
  ];
  lines.push(
    long ? longLine(long, 0) : 'Long tasks: not known (the page went to another document).',
  );
  const { top, collecting } = profileTop(profile);
  if (top.length) {
    lines.push('Most time in a function of its own (CPU profile):');
    for (const entry of top)
      lines.push(
        `  ${ms(entry.ms).padStart(8)}  ${entry.name}  ${entry.url ? scriptPlace(entry.url, entry.line, entry.column, origin) : '(built in)'}`,
      );
  } else lines.push('The CPU profile has no function of the page that took 1 ms or more.');
  if (collecting >= 10) lines.push(`Garbage collection: ${ms(collecting)}.`);
  const slowest = requests
    .filter((request) => request.ms !== undefined)
    .sort((one, other) => other.ms - one.ms)[0];
  lines.push(
    requests.length
      ? `${requestsLine(requests, 'Requests while they ran').slice(0, -1)}${slowest ? `; the slowest ${slowest.method} ${shortUrl(slowest.url, origin, 80)} ${ms(slowest.ms)}` : ''}.`
      : 'Requests while they ran: none.',
  );
  return lines.join('\n');
}

// Reloads the page and waits for it to load and go quiet (30 s at most for the load, 5 s more for quiet).
async function reload(session) {
  let unfinished = false;
  await session.page.reload({ waitUntil: 'load', timeout: 30_000 }).catch((error) => {
    if (!/timeout/i.test(String(error?.message))) throw error;
    unfinished = true;
  });
  for (let waited = 0; waited < 5000 && session.record.quietFor() < 1000; waited += 100)
    await sleep(100);
  return unfinished;
}

const stepsOf = (steps, name) => {
  if (steps !== undefined && typeof steps !== 'function')
    throw new Error(
      `${name} takes the steps to measure as a function: ${name}(async () => { await click('e12'); await wait('#result'); }); or nothing, to measure a reload of the page.`,
    );
  return steps;
};

// Where the time goes: of a reload of the page, or of the steps given.
export async function measure(session, steps) {
  stepsOf(steps, 'perf');
  const { page } = session;
  const from = session.record.mark();
  if (!steps) {
    const unfinished = await reload(session);
    const entries = await page.evaluate(loadEntries);
    return loadText(entries, session.record.requests({ since: from }), {
      pageUrl: page.url(),
      unfinished,
    });
  }
  return withDomains(session, ['Profiler'], async () => {
    const send = (method, params) => session.cdp.send(method, params);
    // The renderer's counters, which Puppeteer keeps on for its page.
    const metrics = () => page.metrics().catch(() => ({}));
    const before = await metrics();
    // Long tasks as they happen: an observer held by a handle (nothing is left on the page's window).
    const watch = await page
      .evaluateHandle(() => {
        const got = [];
        const observer = new PerformanceObserver((list) => {
          for (const entry of list.getEntries())
            got.push({ at: entry.startTime, duration: entry.duration });
        });
        observer.observe({ type: 'longtask' });
        return { observer, got, start: performance.now() };
      })
      .catch(() => null);
    let started = Date.now();
    let profile = null;
    let long = null;
    let took = 0;
    try {
      await send('Profiler.setSamplingInterval', { interval: 200 });
      await send('Profiler.start');
      started = Date.now();
      await steps();
    } finally {
      took = Date.now() - started;
      profile = (await send('Profiler.stop').catch(() => null))?.profile ?? null;
      long = await watch
        ?.evaluate(({ observer, got, start }) => {
          for (const entry of observer.takeRecords())
            got.push({ at: entry.startTime, duration: entry.duration });
          observer.disconnect();
          return got.map((task) => ({ ...task, at: task.at - start }));
        })
        .catch(() => null);
      void watch?.dispose().catch(() => {});
    }
    return stepsText({
      took,
      before,
      after: await metrics(),
      long,
      profile,
      requests: session.record.requests({ since: from }),
      pageUrl: page.url(),
    });
  });
}

// ---- coverage ----

const COVERAGE_MOST = 8;
// A share in whole percents that says 100 or 0 only when it is all or nothing.
const share = (part, whole) =>
  Math.max(part > 0 ? 1 : 0, Math.min(part < whole ? 99 : 100, Math.round((part / whole) * 100)));

// What was loaded and not used, by file, from Puppeteer's coverage entries ({ url, text, ranges of what was
// used }). The scripts and styles written into a page are counted together under the page's address
// (`documents`: the addresses of the pages loaded). Only the page's own are counted: not this browser's
// (Electron's own bundles, at node: addresses).
export function coverageText({
  js = [],
  css = [],
  pageUrl = '',
  documents = [],
  what = 'a reload of the page',
}) {
  const origin = originOf(pageUrl);
  const pages = new Set([pageUrl, ...documents].map((url) => String(url).split('#')[0]));
  const files = new Map();
  const count = (kind, entries) => {
    for (const entry of entries) {
      if (!/^(https?|file):/i.test(entry.url ?? '') || !entry.text) continue;
      const key = `${kind} ${entry.url}`;
      const file = files.get(key) ?? { kind, url: entry.url, bytes: 0, used: 0 };
      file.bytes += Buffer.byteLength(entry.text);
      for (const range of entry.ranges ?? [])
        file.used += Buffer.byteLength(entry.text.slice(range.start, range.end));
      files.set(key, file);
    }
  };
  count('JS', js);
  count('CSS', css);
  if (!files.size)
    return `Coverage of ${what}: no script or style sheet of the page was loaded or run while it was measured.`;
  const all = [...files.values()];
  const total = (kind) => {
    const of = all.filter((file) => file.kind === kind);
    const bytes = of.reduce((sum, file) => sum + file.bytes, 0);
    const unused = bytes - of.reduce((sum, file) => sum + file.used, 0);
    return { files: of.length, bytes, unused };
  };
  const part = (kind, label, verb) => {
    const { files: many, bytes, unused } = total(kind);
    return many
      ? `${label} ${size(bytes)} in ${plural(many, 'file')}, ${size(unused)} of it (${share(unused, bytes)}%) ${verb}`
      : `no ${label}`;
  };
  const ranked = all
    .map((file) => ({ ...file, unused: file.bytes - file.used }))
    .filter((file) => file.unused > 0)
    .sort((one, other) => other.unused - one.unused);
  const lines = [
    `Coverage of ${what}: ${part('JS', 'JavaScript', 'not run')}; ${part('CSS', 'CSS', 'matching nothing')}.`,
  ];
  if (ranked.length) {
    lines.push('The most unused:');
    for (const file of ranked.slice(0, COVERAGE_MOST))
      lines.push(
        `  ${size(file.unused).padStart(7)} of ${size(file.bytes).padEnd(7)} (${String(share(file.unused, file.bytes)).padStart(3)}%)  ${file.kind.padEnd(3)}  ${shortUrl(file.url, origin, 90)}${pages.has(file.url.split('#')[0]) ? ` (written in the page)` : ''}`,
      );
    if (ranked.length > COVERAGE_MOST)
      lines.push(`  … and ${ranked.length - COVERAGE_MOST} more files with code not used.`);
  }
  lines.push(
    `Unused means not run, or matching no element, while it was measured: what later steps need (a dialog, another route) is among it.${what === 'a reload of the page' ? ' coverage(async () => { ...steps... }) measures steps of your own.' : ''}`,
  );
  return lines.join('\n');
}

// What was loaded and not used: during a reload of the page, or the steps given.
export async function coverageOf(session, steps) {
  stepsOf(steps, 'coverage');
  const { coverage } = session.page;
  // Kept across loads of the page, so that a reload is measured whole.
  await coverage.startJSCoverage({ resetOnNavigation: false });
  let js = [];
  let css = [];
  try {
    await coverage.startCSSCoverage({ resetOnNavigation: false });
    if (steps) await steps();
    else await reload(session);
  } finally {
    [js, css] = await Promise.all([
      coverage.stopJSCoverage().catch(() => []),
      coverage.stopCSSCoverage().catch(() => []),
    ]);
  }
  return coverageText({
    js,
    css,
    pageUrl: session.page.url(),
    documents: session.record
      .requests({ all: true, type: 'document' })
      .map((request) => request.url),
    what: steps ? 'the steps' : 'a reload of the page',
  });
}
