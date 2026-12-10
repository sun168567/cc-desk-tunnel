import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  coverageText,
  loadText,
  profileTop,
  stepsText,
  stylesText,
} from '../electron/browser-inspect.mjs';

// What CSS.getMatchedStylesForNode says, written short: a declaration is [name, value, important?]; one
// without a place in the file is a longhand the browser filled in from a shorthand.
const declare = ([name, value, important = false], written = true) => ({
  name,
  value: important ? `${value} !important` : value,
  important,
  ...(written ? { range: { startLine: 0, startColumn: 0, endLine: 0, endColumn: 1 } } : {}),
});
const style = (items, filled = []) => ({
  cssProperties: [
    ...items.map((item) => declare(item)),
    ...filled.map((item) => declare(item, false)),
  ],
});
const rule = (
  selector,
  items,
  { sheet = 'app', line = 0, column = 0, origin = 'regular', filled, media } = {},
) => ({
  rule: {
    selectorList: {
      text: selector,
      selectors: [{ text: selector, range: { startLine: line, startColumn: column } }],
    },
    origin,
    styleSheetId: origin === 'regular' ? sheet : undefined,
    style: style(items, filled),
    ...(media ? { media: [{ text: media }] } : {}),
  },
  matchingSelectors: [0],
});
const sheets = new Map([
  ['app', { styleSheetId: 'app', sourceURL: 'https://shop.test/static/css/app.css', startLine: 0 }],
  ['min', { styleSheetId: 'min', sourceURL: 'https://cdn.test/ui.min.css', startLine: 0 }],
  [
    'page',
    { styleSheetId: 'page', sourceURL: 'https://shop.test/', startLine: 20, isInline: true },
  ],
  ['made', { styleSheetId: 'made', sourceURL: '', isConstructed: true, startLine: 0 }],
]);
const box = (computed, more = {}) => ({
  tag: '<button#save.primary>',
  width: 120,
  height: 32,
  x: 300,
  y: 410,
  state: 'visible',
  computed,
  ancestors: ['<div.card>', '<body>', '<html>'],
  ...more,
});

test('the rule that wins each property is said, with where it is written and what it won over', () => {
  const matched = {
    matchedCSSRules: [
      rule(
        'button',
        [
          ['display', 'inline-block'],
          ['color', 'buttontext'],
        ],
        { origin: 'user-agent' },
      ),
      rule(
        '.primary',
        [
          ['display', 'inline-block'],
          ['color', '#fff'],
          ['margin', '0 4px'],
        ],
        {
          line: 11,
          filled: [
            ['margin-top', '0px'],
            ['margin-left', '4px'],
          ],
        },
      ),
      rule('.hidden', [['display', 'none', true]], { line: 39 }),
      // Later, more specific, but not !important: loses to the one that is.
      rule('#save', [['display', 'flex']], { sheet: 'min', column: 2345 }),
      rule('.wide', [['padding', '8px']], { sheet: 'page', line: 3, media: '(min-width: 600px)' }),
      rule('.made', [['cursor', 'pointer']], { sheet: 'made' }),
    ],
    inlineStyle: style([['color', 'red']]),
    inherited: [{ matchedCSSRules: [rule('.card', [['font-family', 'serif']], { line: 2 })] }],
  };
  const said = stylesText({
    box: box({
      display: 'none',
      color: 'rgb(255, 0, 0)',
      margin: '0px 4px',
      'margin-top': '0px',
      padding: '8px',
      cursor: 'pointer',
      'font-family': 'serif',
      width: '120px',
      border: '',
    }),
    matched,
    sheets,
  }).split('\n');
  assert.equal(said[0], '<button#save.primary> 120×32 at (300, 410), visible');
  // The strongest first: the element's own style, then the rules from the last.
  assert.deepEqual(said.slice(1), [
    'color: rgb(255, 0, 0) — style="color: red" (on the element itself)  (over .primary { color: #fff }  app.css:12; the browser\'s default: button { color: buttontext })',
    'cursor: pointer — .made { cursor: pointer }  (a style sheet made by script)',
    "padding: 8px — .wide { padding: 8px }  the page's <style>, line 24  @media (min-width: 600px)",
    'display: none — .hidden { display: none !important }  app.css:40  (over #save { display: flex }  ui.min.css:1:2346; .primary { display: inline-block }  app.css:12; and 1 more)',
    'margin: 0px 4px — .primary { margin: 0 4px }  app.css:12',
  ]);
  // Named: a longhand set by a shorthand is said as the shorthand written; inherited; set by nothing.
  const named = stylesText({
    box: box({ 'margin-top': '0px', 'font-family': 'serif', width: '120px', border: '' }),
    matched,
    sheets,
    properties: ['margin-top', 'font-family', 'width', 'border'],
  }).split('\n');
  assert.deepEqual(named.slice(1), [
    'margin-top: 0px — .primary { margin: 0 4px }  app.css:12',
    'font-family: serif — inherited from <div.card>: .card { font-family: serif }  app.css:3',
    'width: 120px — set by no rule: its initial value',
    'border: (no one value: its parts differ) — set by no rule: its initial value',
  ]);
});

test('an element no rule of the page’s touches, one not shown, and one with more rules than are said', () => {
  const plain = stylesText({
    box: box({}, { tag: '<a#go>', state: 'not displayed: display: none on <div.drawer>' }),
    matched: {
      matchedCSSRules: [rule('a', [['color', '-webkit-link']], { origin: 'user-agent' })],
    },
    sheets,
  });
  assert.equal(
    plain,
    "<a#go> 120×32 at (300, 410), not displayed: display: none on <div.drawer>\nNo rule of the page's sets anything on it: it has the browser's defaults for <a>, and what it inherits. Name properties to see where each comes from: styles(target, { properties: ['color', 'display'] }).",
  );
  const many = Array.from({ length: 30 }, (_item, index) => [`prop-${index}`, '1']);
  const long = stylesText({
    box: box({}),
    matched: { matchedCSSRules: [rule('.busy', many)] },
    sheets,
  }).split('\n');
  assert.equal(long.length, 1 + 25 + 1);
  assert.equal(
    long.at(-1),
    'Also set by its rules: prop-4, prop-3, prop-2, prop-1, prop-0 (styles(target, { properties: [...] }) for those).',
  );
});

test('a display that is not what its rule says, because the box is made a block, says why', () => {
  const button = {
    matchedCSSRules: [rule('button', [['display', 'inline-block']], { origin: 'user-agent' })],
  };
  const item = 'it is an item of the flex container <div.bar>';
  const display = (computed, matched, more) =>
    stylesText({
      box: box({ display: computed }, more),
      matched,
      sheets,
      properties: ['display'],
    }).split('\n')[1];
  assert.equal(
    display('block', button, { blockified: item }),
    "display: block — the browser's default: button { display: inline-block } (block because it is an item of the flex container <div.bar>)",
  );
  // A span no rule sets: inline at first, a block as an item.
  assert.equal(
    display('block', {}, { tag: '<span>', blockified: 'it is position: absolute' }),
    'display: block — set by no rule: its initial value (block because it is position: absolute)',
  );
  const flexed = {
    matchedCSSRules: [rule('.bar', [['display', 'inline-flex', true]], { line: 4 })],
  };
  assert.equal(
    display('flex', flexed, { blockified: 'it floats' }),
    'display: flex — .bar { display: inline-flex !important }  app.css:5 (flex because it floats)',
  );
  // Where it is as the rule says, or nothing makes it a block, nothing more is said.
  assert.equal(
    display('inline-block', button),
    "display: inline-block — the browser's default: button { display: inline-block }",
  );
  assert.equal(
    display('none', { matchedCSSRules: [rule('.x', [['display', 'none']])] }, { blockified: item }),
    'display: none — .x { display: none }  app.css:1',
  );
});

// A CPU profile as Profiler.stop gives it: `self` is each node's samples, every sample `every` µs apart.
function profileOf(functions, every = 1000) {
  const nodes = functions.map(([functionName, url, lineNumber, columnNumber = 0], index) => ({
    id: index + 1,
    callFrame: { functionName, url, lineNumber, columnNumber, scriptId: '1' },
  }));
  const samples = functions.flatMap(([, , , , self = 0], index) => Array(self).fill(index + 1));
  return {
    nodes,
    samples,
    timeDeltas: samples.map(() => every),
    startTime: 0,
    endTime: samples.length * every,
  };
}

test('the functions with the most time of their own, by name and place; not this browser’s, not idle', () => {
  const profile = profileOf([
    ['(root)', '', -1, -1, 0],
    ['(idle)', '', -1, -1, 400],
    ['(garbage collector)', '', -1, -1, 30],
    ['renderRows', 'https://shop.test/static/app.js', 119, 4, 210],
    ['', 'https://shop.test/static/app.js', 40, 0, 12],
    ['format', 'https://cdn.test/vendor.min.js', 0, 23455, 55],
    ['querySelectorAll', '', -1, -1, 8],
    // The helpers' own evaluations.
    ['probe', 'pptr:evaluate;run.js%3A1', 0, 0, 90],
    // Electron's own, in every page.
    ['', 'node:electron/js2c/sandbox_bundle', 1, 400, 70],
  ]);
  const { top, collecting } = profileTop(profile, 5);
  assert.deepEqual(
    top.map(({ name, url, line, column, ms }) => [name, url, line, column, Math.round(ms)]),
    [
      ['renderRows', 'https://shop.test/static/app.js', 120, 5, 210],
      ['format', 'https://cdn.test/vendor.min.js', 1, 23456, 55],
      ['(anonymous)', 'https://shop.test/static/app.js', 41, 1, 12],
      ['querySelectorAll', '', 0, 0, 8],
    ],
  );
  assert.equal(Math.round(collecting), 30);
  const said = stepsText({
    took: 812,
    before: { ScriptDuration: 1, RecalcStyleDuration: 0.5, LayoutDuration: 0.2, TaskDuration: 2 },
    after: {
      ScriptDuration: 1.43,
      RecalcStyleDuration: 0.535,
      LayoutDuration: 0.222,
      TaskDuration: 2.54,
    },
    long: [
      { at: 20, duration: 310 },
      { at: 400, duration: 90 },
    ],
    profile,
    requests: [
      { method: 'GET', url: 'https://shop.test/api/items', type: 'fetch', ms: 420, bytes: 1200 },
      { method: 'GET', url: 'https://shop.test/api/me', type: 'fetch', ms: 30, bytes: 200 },
    ],
    pageUrl: 'https://shop.test/list',
  });
  assert.equal(
    said,
    [
      "The steps took 812 ms. The page's main thread: script 430 ms, style 35 ms, layout 22 ms (busy 540 ms in all).",
      'Long tasks: 2, 400 ms in all, the longest 310 ms at 20 ms; total blocking time 300 ms (needs improvement).',
      'Most time in a function of its own (CPU profile):',
      '    210 ms  renderRows  /static/app.js:120',
      '     55 ms  format  https://cdn.test/vendor.min.js:1:23456',
      '     12 ms  (anonymous)  /static/app.js:41',
      '      8 ms  querySelectorAll  (built in)',
      'Garbage collection: 30 ms.',
      'Requests while they ran: 2, 1.4 kB over the wire: fetch 2 (1.4 kB); the slowest GET /api/items 420 ms.',
    ].join('\n'),
  );
  // A page that went to another document while the steps ran: its long tasks are not known.
  assert.match(
    stepsText({ took: 5, long: null, profile: profileOf([]), requests: [] }),
    /\nLong tasks: not known \(the page went to another document\)\.\nThe CPU profile has no function of the page that took 1 ms or more\.\nRequests while they ran: none\.$/,
  );
});

test('the loading picture of a page: paints and what they were, layout shift by its worst window, blocking time', () => {
  const said = loadText(
    {
      firstByte: 120.4,
      ready: 450,
      loaded: 1230,
      fcp: 380,
      lcp: { at: 2900, element: '<img.hero>', url: 'https://shop.test/img/hero.jpg' },
      // Two windows: 0.05 + 0.04 close together, then 0.2 alone more than a second later.
      shifts: [
        { at: 500, value: 0.05, source: '<div.banner>' },
        { at: 900, value: 0.04, source: '' },
        { at: 3000, value: 0.2, source: '<ul#news>' },
      ],
      // Before the first paint (not blocking a reader yet) and after it.
      long: [
        { at: 100, duration: 200 },
        { at: 600, duration: 410 },
        { at: 1500, duration: 60 },
      ],
    },
    [
      { type: 'document', bytes: 5000 },
      { type: 'script', bytes: 800_000 },
      { type: 'script', bytes: 20_000 },
      { type: 'image', bytes: 0, cached: true },
      { type: 'image', bytes: 300_000 },
      { type: 'fetch' },
    ],
    { pageUrl: 'https://shop.test/' },
  );
  assert.equal(
    said,
    [
      'A reload of https://shop.test/, with what the browser has cached (as a visitor coming back has it):',
      'first byte from the server at 120 ms · first contentful paint 380 ms (good) · largest contentful paint 2,900 ms (needs improvement): <img.hero> /img/hero.jpg',
      'DOMContentLoaded 450 ms · load 1,230 ms',
      'Layout shift (CLS): 0.200 (needs improvement), the largest 0.200 at 3,000 ms moving <ul#news>.',
      'Long tasks: 3, 670 ms in all, the longest 410 ms at 600 ms; total blocking time 370 ms (needs improvement).',
      'Requests: 6, 1.1 MB over the wire (1 from the cache): script 2 (820 kB), image 2 (300 kB), document 1 (5.0 kB), fetch 1.',
      'Where the script time of some steps goes: perf(async () => { ...the steps... }) profiles them.',
    ].join('\n'),
  );
  // The address of what was painted is given whole up to about 200 characters (a picture of another site,
  // with what its server is asked to make of it), and cut after that.
  const picture = `https://img.cdn.test/bfs/archive/${'1537ab'.repeat(12)}.png@336w_190h_1c_!web-popular.avif`;
  const painted = (url) =>
    loadText({ lcp: { at: 900, element: '<img>', url }, shifts: [], long: [] }, [], {
      pageUrl: 'https://shop.test/',
    });
  assert.ok(picture.length > 120 && picture.length < 200);
  assert.ok(painted(picture).includes(`(good): <img> ${picture}\n`));
  assert.ok(painted(`${picture}${'x'.repeat(200)}`).includes(`(good): <img> ${picture}`));
  assert.match(painted(`${picture}${'x'.repeat(200)}`), /x…\n/);
  assert.match(
    loadText({ shifts: [], long: [] }, [], { pageUrl: 'https://shop.test/', unfinished: true }),
    /; it had not finished loading after 30 s:\nfirst byte from the server at not known · no contentful paint · largest contentful paint not known\n[\s\S]*\nLayout shift \(CLS\): 0\.\nLong tasks: none \(no task of the main thread over 50 ms\)\.\nRequests: none\./,
  );
});

test('what was loaded and not used, by file, the most unused first; this browser’s own left out', () => {
  // `used` characters of `length` at the start of the text.
  const entry = (url, length, used) => ({
    url,
    text: 'x'.repeat(length),
    ranges: used ? [{ start: 0, end: used }] : [],
  });
  const said = coverageText({
    js: [
      entry('https://shop.test/static/vendor.js', 900_000, 280_000),
      entry('https://shop.test/static/app.js', 120_000, 119_990),
      // Two scripts written in the page, at the address it had when it loaded.
      entry('https://shop.test/list/', 3000, 1000),
      entry('https://shop.test/list/', 2000, 0),
      // Electron's own, and a script the page made with no address.
      entry('node:electron/js2c/sandbox_bundle', 250_000, 10_000),
      entry('', 5000, 0),
      ...Array.from({ length: 8 }, (_item, index) =>
        entry(`https://cdn.test/widget-${index}.js`, 1000, 500),
      ),
    ],
    css: [
      entry('https://shop.test/static/app.css', 240_000, 40_000),
      entry('https://shop.test/static/print.css', 5000, 0),
    ],
    pageUrl: 'https://shop.test/list',
    documents: ['https://shop.test/list/'],
  }).split('\n');
  assert.deepEqual(said, [
    'Coverage of a reload of the page: JavaScript 1.0 MB in 11 files, 628 kB of it (61%) not run; CSS 245 kB in 2 files, 205 kB of it (84%) matching nothing.',
    'The most unused:',
    '   620 kB of 900 kB  ( 69%)  JS   /static/vendor.js',
    '   200 kB of 240 kB  ( 83%)  CSS  /static/app.css',
    '   5.0 kB of 5.0 kB  (100%)  CSS  /static/print.css',
    '   4.0 kB of 5.0 kB  ( 80%)  JS   /list/ (written in the page)',
    '    500 B of 1.0 kB  ( 50%)  JS   https://cdn.test/widget-0.js',
    '    500 B of 1.0 kB  ( 50%)  JS   https://cdn.test/widget-1.js',
    '    500 B of 1.0 kB  ( 50%)  JS   https://cdn.test/widget-2.js',
    '    500 B of 1.0 kB  ( 50%)  JS   https://cdn.test/widget-3.js',
    '  … and 5 more files with code not used.',
    'Unused means not run, or matching no element, while it was measured: what later steps need (a dialog, another route) is among it. coverage(async () => { ...steps... }) measures steps of your own.',
  ]);
  // Ten characters of 120,000 are not 0%.
  assert.match(
    coverageText({ js: [entry('https://shop.test/app.js', 120_000, 119_990)], what: 'the steps' }),
    /^Coverage of the steps: JavaScript 120 kB in 1 file, 10 B of it \(1%\) not run; no CSS\.\n/,
  );
  assert.equal(
    coverageText({ js: [entry('node:internal', 10, 0)], what: 'the steps' }),
    'Coverage of the steps: no script or style sheet of the page was loaded or run while it was measured.',
  );
});
