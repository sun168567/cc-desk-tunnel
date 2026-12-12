import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  diffSnapshots,
  findInSnapshot,
  layOut,
  renderSnapshot,
  sectionOf,
} from '../electron/browser-snapshot.mjs';

// The accessibility tree as Puppeteer gives it with every node kept: built here by hand, in the shapes pages
// have (see the roles Chromium uses for a `div`, a `span`, a table used for layout).
let serial = 0;
const node = (role, name, children = [], more = {}) => ({
  role,
  ...(name ? { name } : {}),
  ...(children.length ? { children } : {}),
  backendNodeId: ++serial,
  ...more,
});
const words = (text) => ({ role: 'StaticText', name: text, backendNodeId: ++serial });
const link = (text, url = `https://shop.test/${text}`) =>
  node('link', text, [words(text)], { url });
const page = (...children) => ({ role: 'RootWebArea', name: 'Page', children });
const render = (tree, options = {}) => {
  const refs = new Map();
  const rendered = renderSnapshot(tree, {
    origin: 'https://shop.test',
    refOf: (item) => {
      if (!refs.has(item)) refs.set(item, `e${refs.size + 1}`);
      return refs.get(item);
    },
    ...options,
  });
  return rendered;
};
const lines = (...text) => text.join('\n');

test('a paragraph is one line, with its links written in place', () => {
  const tree = page(
    node('paragraph', '', [
      words('Welcome to '),
      link('Wikipedia'),
      words(', the '),
      node('emphasis', '', [words('free')]),
      words(' encyclopedia that '),
      link('anyone can edit'),
      words('.'),
    ]),
  );
  const rendered = render(tree);
  assert.equal(
    rendered.text,
    '- paragraph: Welcome to [Wikipedia](e1), the free encyclopedia that [anyone can edit](e2).',
  );
  assert.equal(rendered.refs, 2);
});

test('controls carry a reference and their state; what only repeats a name is not said twice', () => {
  const tree = page(
    node('heading', 'Results', [words('Results')], { level: 1 }),
    node('generic', '', [
      node('textbox', 'Search', [node('generic', '', [words('mouse')])], {
        value: 'mouse',
        focused: true,
      }),
      // A label beside its control.
      node('LabelText', '', [words('In stock')]),
      node('checkbox', 'In stock', [], { checked: true }),
      node('button', 'Go', [words('Go')], { disabled: true }),
      node('button', 'Icon Save', [words('Icon'), words(' '), words('Save')]),
      node(
        'combobox',
        'Sort',
        [
          // As Chromium gives it: the options in a wrapper of no role.
          node('MenuListPopup', '', [
            node('none', '', [
              node('option', 'Relevance', [], { selected: true }),
              node('option', 'Price'),
            ]),
          ]),
        ],
        { value: 'Relevance', expanded: false },
      ),
    ]),
  );
  assert.equal(
    render(tree).text,
    lines(
      '- heading "Results" [e1] [level=1]',
      '- textbox "Search" [e2] [focused] value="mouse"',
      '- checkbox "In stock" [e3] [checked]',
      '- button "Go" [e4] [disabled]',
      '- button "Icon Save" [e5]',
      // The choices of a `select` are chosen by select(), not clicked: said on its line.
      '- combobox "Sort" [e6] [collapsed] value="Relevance" options: "Relevance", "Price"',
    ),
  );
});

test('a table keeps its rows and cells; a list its items', () => {
  const tree = page(
    node('table', '', [
      node('rowgroup', '', [
        node('row', 'Name Price', [
          node('columnheader', 'Name', [words('Name')]),
          node('columnheader', 'Price', [words('Price')]),
        ]),
      ]),
      node('row', 'Mouse $10', [
        node('cell', 'Mouse', [node('generic', '', [link('Mouse')])]),
        node('cell', '$10', [words('$'), node('generic', '', [words('10')])]),
      ]),
      // A row of nothing (a spacer) says nothing.
      node('row', '', [node('cell', '')]),
    ]),
    node('list', '', [
      node('listitem', '', [node('ListMarker', '• '), words('one '), link('more')], { level: 1 }),
      node('listitem', '', [
        node('ListMarker', '• '),
        node('generic', '', [words('two')]),
        node('generic', '', [words('deux')]),
      ]),
    ]),
  );
  assert.equal(
    render(tree).text,
    lines(
      '- table [e1]',
      // A column's heading has a reference when it is clicked (to sort by it): see the next test.
      '  - row: Name | Price',
      '  - row: [Mouse](e2) | $ 10',
      '- list',
      '  - listitem: one [more](e3)',
      '  - listitem: two deux',
    ),
  );
});

test('plain containers are lines of their own; a container beside bare words is part of their line', () => {
  const tree = page(
    // Two blocks.
    node('generic', '', [words('Price')]),
    node('generic', '', [words('$10')]),
    // Words with a styled run among them (a `span` with an id is a container to the tree).
    node('banner', '', [words('Signed in as '), node('generic', '', [words('Guest')])]),
    // A table used for layout: a row of it is a line.
    node('LayoutTable', '', [
      node('LayoutTableRow', '', [
        node('LayoutTableCell', 'new', [link('new')]),
        node('LayoutTableCell', '|', [words('|')]),
        node('LayoutTableCell', 'past', [link('past')]),
      ]),
      node('LayoutTableRow', '', [node('LayoutTableCell', '12 points', [words('12 points')])]),
    ]),
  );
  assert.equal(
    render(tree).text,
    lines(
      '- text: Price',
      '- text: $10',
      '- banner [e1]',
      '  - text: Signed in as Guest',
      '- text: [new](e2) | [past](e3)',
      '- text: 12 points',
    ),
  );
});

test('a link that says nothing is known by where it goes; addresses of the others only when asked', () => {
  const tree = page(
    node('paragraph', '', [
      node('link', '', [node('image', '')], { url: 'https://shop.test/vote?id=1' }),
      link('Docs', 'https://docs.test/start'),
    ]),
  );
  assert.equal(render(tree).text, '- paragraph: [→ /vote](e1) [Docs](e2)');
  assert.equal(
    render(tree, { urls: true }).text,
    '- paragraph: [→ /vote](e1 -> /vote?id=1) [Docs](e2 -> https://docs.test/start)',
  );
});

test('the picture of an icon font is no words: a link or button that is one alone is called by its name', () => {
  // As a map's controls are written (OpenStreetMap): a link with an aria-label and an icon of Bootstrap Icons in
  // it, whose ::before the tree gives as text, a character of the private use area.
  const icon = (glyph) =>
    node('generic', '', [
      node('generic', '', [node('StaticText', glyph, [node('InlineTextBox', glyph)])]),
    ]);
  const control = (role, name, glyph, url) => node(role, name, [icon(glyph)], url ? { url } : {});
  const tree = page(
    node('generic', '', [
      node('generic', '', [
        control('link', '放大', '', 'https://shop.test/#'),
        control('link', '缩小', '', 'https://shop.test/#'),
      ]),
      node('generic', '', [control('button', '显示我的位置', '')]),
    ]),
    // Words beside an icon are kept; an icon alone with no name is known by where it goes.
    node('paragraph', '', [
      node('link', '', [icon(''), words(' Next page')], { url: 'https://shop.test/2' }),
      node('link', '', [icon('\u{F0101}')], { url: 'https://shop.test/vote' }),
    ]),
  );
  assert.equal(
    render(tree).text,
    lines(
      '- text: [放大](e1) [缩小](e2)',
      '- button "显示我的位置" [e3]',
      '- paragraph: [Next page](e4) [→ /vote](e5)',
    ),
  );
});

test('a control with blocks inside is its name; one with controls inside shows them', () => {
  const card = node('link', 'Card title Card description', [
    node('heading', 'Card title', [words('Card title')], { level: 3 }),
    node('paragraph', '', [words('Card description')]),
  ]);
  assert.equal(render(page(card)).text, '- link "Card title Card description" [e1]');
  const row = node('listitem', '', [
    node('button', 'Remove', [words('Remove')]),
    node('paragraph', '', [words('Buy milk')]),
  ]);
  assert.equal(
    render(page(row)).text,
    lines('- listitem', '  - button "Remove" [e1]', '  - paragraph: Buy milk'),
  );
});

test('what is made to be clicked without being a control gets a reference', () => {
  const box = node('generic', '', [words('Close')]);
  const text = words('Next');
  const tree = page(box, node('generic', '', [words('Prev '), text]));
  const plain = render(tree);
  assert.equal(plain.text, lines('- text: Close', '- text: Prev Next'));
  assert.equal(plain.refs, 0);
  // An element the tree has a node for; and words in an element it has none for.
  const marked = render(tree, { clickable: new Set([box.backendNodeId, text.backendNodeId]) });
  assert.equal(marked.text, lines('- clickable [e1]: Close', '- text: Prev [Next](e2)'));
});

test('an editable region, an open dialog, and things with no words are said', () => {
  const tree = page(
    node('generic', '', [node('paragraph', '', [words('Draft')])], { value: 'Draft' }),
    node('dialog', 'Confirm', [node('button', 'OK', [words('OK')])], { modal: true }),
    node('Canvas', ''),
    node('image', 'A chart'),
    node('image', ''),
  );
  const rendered = render(tree);
  assert.equal(
    rendered.text,
    lines(
      // The dialog that is open first: it is what can be acted on.
      '- dialog "Confirm" [e2] [modal]',
      '  - button "OK" [e3]',
      '- editable [e1] value="Draft"',
      '- Canvas [e4]',
      '- text: (image: A chart)',
    ),
  );
  assert.equal(rendered.modal, 'Confirm');
});

test('a long page is cut at the budget, and the headings of what was cut are named', () => {
  const tree = page(
    ...Array.from({ length: 40 }, (_item, index) => [
      node('heading', `Section ${index}`, [words(`Section ${index}`)], { level: 2 }),
      node('paragraph', '', [words(`Text of section ${index}. `.repeat(6))]),
    ]).flat(),
  );
  const whole = render(tree, { budget: Infinity });
  assert.equal(whole.dropped, 0);
  assert.equal(whole.lines, 80);
  const cut = render(tree, { budget: 1000 });
  assert.ok(cut.text.length <= 1000);
  assert.equal(cut.lines + cut.dropped, 80);
  // Nothing is given out of order after the cut, and the cut is where the next headings are.
  assert.equal(cut.below[0], `Section ${Math.ceil(cut.lines / 2)}`);
  assert.equal(cut.below.length, 12);
  // All the headings cut are counted, so that it can be said that those named are not all.
  assert.equal(cut.headings, 40 - Math.ceil(cut.lines / 2));
  assert.equal(cut.all.length, 80);
});

test('a line of prose is shortened and says by how much; a line of links is kept', () => {
  // Where there is not room for all of it.
  const prose = render(page(node('paragraph', '', [words('word '.repeat(400))])), { budget: 900 });
  assert.match(prose.text, /… \(\+\d+ characters: find reads them\)$/);
  assert.ok(prose.text.length < 700);
  // Where there is, it is given whole.
  const whole = render(page(node('paragraph', '', [words('word '.repeat(400))])));
  assert.equal(whole.text, `- paragraph: ${'word '.repeat(400).trim()}`);
  const menu = render(
    page(
      node(
        'navigation',
        'All',
        Array.from({ length: 60 }, (_item, index) => link(`Item ${index}`)),
      ),
    ),
  );
  assert.match(menu.text, /\[Item 59\]\(e60\)$/);
  // Cut at last, it is cut after a whole link, and the links cut are counted.
  const long = render(
    page(
      node(
        'paragraph',
        '',
        Array.from({ length: 300 }, (_item, index) => link(`Item ${index}`)),
      ),
    ),
    { budget: 3000 },
  );
  const cutAt = /^(.*\))… \(\+\d+ characters, (\d+) links: find reads them\)$/.exec(long.text);
  assert.ok(cutAt);
  assert.equal((cutAt[1].match(/\]\(e\d+\)/g) ?? []).length + Number(cutAt[2]), 300);
});

test('an interactive snapshot keeps what can be acted on, under its headings', () => {
  const tree = page(
    node('main', '', [
      node('heading', 'Sign in', [words('Sign in')], { level: 1 }),
      node('paragraph', '', [words('Use the account your administrator gave you.')]),
      node('paragraph', '', [words('Forgot it? '), link('Reset'), words(' it here.')]),
      node('form', 'Sign in', [
        node('textbox', 'Name'),
        node('paragraph', '', [words('At least eight characters.')]),
        node('button', 'Continue', [words('Continue')]),
      ]),
    ]),
    node('contentinfo', '', [node('paragraph', '', [words('© Shop')])]),
  );
  assert.equal(
    render(tree, { interactive: true }).text,
    lines(
      '- main [e1]',
      '  - heading "Sign in" [e2] [level=1]',
      '  - paragraph: [Reset](e3)',
      '  - form "Sign in" [e4]',
      '    - textbox "Name" [e5]',
      '    - button "Continue" [e6]',
    ),
  );
});

test('an interactive snapshot keeps the right lines where a dialog is moved first and short lines are merged', () => {
  const dialog = () =>
    node(
      'dialog',
      'Confirm',
      [node('paragraph', '', [words('Sure?')]), node('button', 'OK', [words('OK')])],
      { modal: true },
    );
  const tags = () => ['a', 'b', 'c', 'd'].map((tag) => node('generic', '', [link(tag)]));
  const regions = () => [
    node('region', 'Promo', [node('paragraph', '', [words('Sale.')])]),
    node('region', 'News', [node('paragraph', '', [words('None.')])]),
  ];
  const menu = () => node('navigation', 'Menu', [node('button', 'Go', [words('Go')])]);
  // A dialog last in the page is said first: it and its button are kept, the regions with nothing to act on
  // are not.
  assert.equal(
    render(page(...regions(), menu(), dialog()), { interactive: true }).text,
    lines(
      '- dialog "Confirm" [e5] [modal]',
      '  - button "OK" [e6]',
      '- navigation "Menu" [e3]',
      '  - button "Go" [e4]',
    ),
  );
  // Links one a line, merged into one line: what comes after them is kept by what it is.
  assert.equal(
    render(page(...tags(), ...regions(), menu()), { interactive: true }).text,
    lines(
      '- text: [a](e1) · [b](e2) · [c](e3) · [d](e4)',
      '- navigation "Menu" [e7]',
      '  - button "Go" [e8]',
    ),
  );
  // Both.
  assert.equal(
    render(page(...tags(), ...regions(), menu(), dialog()), { interactive: true }).text,
    lines(
      '- dialog "Confirm" [e9] [modal]',
      '  - button "OK" [e10]',
      '- text: [a](e1) · [b](e2) · [c](e3) · [d](e4)',
      '- navigation "Menu" [e7]',
      '  - button "Go" [e8]',
    ),
  );
});

test('only a part of the page, when its root is given', () => {
  const table = node('table', '', [node('row', '', [node('cell', 'a', [words('a')])])]);
  assert.equal(render(table).text, lines('- table [e1]', '  - row: a'));
  assert.equal(render(null).lines, 0);
});

test('find gives the lines that match under what they are in, and the words around a match', () => {
  const tree = page(
    node('main', '', [
      node('heading', 'Install', [words('Install')], { level: 2 }),
      node('paragraph', '', [words('Run the installer.')]),
      node('heading', 'Configure', [words('Configure')], { level: 2 }),
      node('list', '', [
        node('listitem', '', [words('Set the PORT variable.')]),
        node('listitem', '', [words('Set the host.')]),
      ]),
      node('paragraph', '', [
        words(`${'filler '.repeat(300)}the needle is here ${'filler '.repeat(300)}`),
      ]),
    ]),
  );
  const { all } = render(tree, { budget: Infinity });
  const port = findInSnapshot(all, 'port', { context: 0 });
  assert.equal(port.found, 1);
  assert.equal(
    port.text,
    // Under the heading it stands under, and what it is in where that has a name or a reference: a bare
    // "- list" says nothing.
    lines(
      '- main [e1]',
      '  …',
      '  - heading "Configure" [e3] [level=2]',
      '    …',
      '    - listitem: Set the PORT variable.',
    ),
  );
  // With the lines after it, unless said otherwise: what a label is the label of often stands there. Not
  // what is outside of what the line is in.
  assert.equal(
    findInSnapshot(all, 'port').text,
    lines(
      '- main [e1]',
      '  …',
      '  - heading "Configure" [e3] [level=2]',
      '    …',
      '    - listitem: Set the PORT variable.',
      '    - listitem: Set the host.',
    ),
  );
  assert.equal(
    findInSnapshot(all, '/"Install"/', { context: 1 }).text,
    lines(
      '- main [e1]',
      '  - heading "Install" [e2] [level=2]',
      '  - paragraph: Run the installer.',
    ),
  );
  const many = findInSnapshot(all, '/^- heading/');
  assert.equal(many.found, 2);
  // A long line is given around what was found in it, and says how much more there is of it.
  const deep = findInSnapshot(all, 'needle');
  assert.equal(deep.found, 1);
  assert.match(
    deep.text,
    /\(\d+ characters before\) …[^\n]*the needle is here[^\n]*… \(\d+ characters more\)/,
  );
  assert.ok(deep.text.length < 1600);
  // Words that run across a link are found as they read.
  const linked = render(
    page(
      node('paragraph', '', [
        words('The '),
        link('maxlength'),
        words(' and '),
        link('minlength'),
        words(' attributes'),
      ]),
    ),
    { budget: Infinity },
  );
  assert.equal(findInSnapshot(linked.all, 'maxlength and minlength attributes').found, 1);
  assert.equal(findInSnapshot(linked.all, '/the maxlength and/i').found, 1);
  assert.deepEqual(findInSnapshot(all, 'absent'), { text: '', found: 0, shown: 0 });
  assert.deepEqual(findInSnapshot(all, '  '), { text: '', found: 0, shown: 0 });
  // No more than the limit are shown; all are counted.
  const rows = render(
    page(
      ...Array.from({ length: 50 }, (_item, index) =>
        node('paragraph', '', [words(`row ${index}`)]),
      ),
    ),
  ).all;
  const capped = findInSnapshot(rows, 'row', { limit: 5, context: 0 });
  assert.equal(capped.found, 50);
  assert.equal(capped.text.split('\n').filter((line) => line.startsWith('- paragraph')).length, 5);
  // The next lot of them.
  const next = findInSnapshot(rows, 'row', { limit: 5, from: 6, context: 0 });
  assert.equal(next.found, 50);
  assert.equal(next.text, lines(...[5, 6, 7, 8, 9].map((index) => `- paragraph: row ${index}`)));
});

test('find takes a query for a regular expression only when it is one', () => {
  const { all } = render(
    page(
      node('paragraph', '', [words('GET /api/v1/users answered 200')]),
      node('paragraph', '', [words('Calls to api/v1 are logged')]),
      node('paragraph', '', [words('Smile (: or frown /(/')]),
      node('paragraph', '', [words('first line ⏎ Second line')]),
    ),
    { budget: Infinity },
  );
  const one = (query) => findInSnapshot(all, query, { context: 0 });
  // An address is an address: not the expression `api/v1` with the "flags" `users`.
  assert.equal(one('/api/v1/users').found, 1);
  assert.equal(one('/api/v1/users').text, '- paragraph: GET /api/v1/users answered 200');
  // An expression that does not compile is looked for as written, not thrown at the model.
  assert.equal(one('/(/').text, '- paragraph: Smile (: or frown /(/');
  // The flags given are the flags used: not only `i`.
  assert.equal(one('/line.*second/').found, 0);
  assert.equal(one('/line.*second/i').found, 1);
  assert.equal(one('/^- paragraph: \\p{Lu}{3} /u').found, 1);
  // `g` is a flag too, and every line is still tested whole.
  assert.equal(one('/api/g').found, 2);
});

test('what a step changed is said as lines new, changed and gone, under where they are', () => {
  const before = (extra = []) =>
    page(
      node('banner', '', [words('Shop')]),
      node('main', '', [
        node('textbox', 'New task', [], { backendNodeId: 9001, focused: true }),
        node('button', 'Add', [words('Add')], { backendNodeId: 9002 }),
        node('list', 'Tasks', [
          node('listitem', '', [node('generic', '', [words('one')])]),
          node('listitem', '', [words('two')]),
          ...extra,
        ]),
      ]),
    );
  const refOf = (item) => (item.backendNodeId > 9000 ? `e${item.backendNodeId - 9000}` : null);
  const first = renderSnapshot(before(), { refOf }).all;
  // The same page: nothing to say. Where the focus sits is not a change, nor does it change the layout.
  const same = before();
  same.children[1].children[0].focused = false;
  same.children[1].children[2].children[0].children[0].focused = true;
  assert.deepEqual(diffSnapshots(first, renderSnapshot(same, { refOf }).all), {
    text: '',
    changed: 0,
    renumbered: [],
  });
  // A field filled, an item added, a message shown.
  const after = before([node('listitem', '', [words('three')])]);
  after.children[1].children[0].value = 'three';
  after.children.push(node('status', '', [words('Saved')]));
  const diff = diffSnapshots(first, renderSnapshot(after, { refOf }).all);
  assert.equal(diff.changed, 3);
  assert.equal(
    diff.text,
    lines(
      '  - main',
      '~   - textbox "New task" [e1] [focused] value="three"',
      '    - list "Tasks"',
      '+     - listitem: three',
      '+ - status: Saved',
    ),
  );
  // Much gone: the first of it, and how much more.
  const emptied = before();
  emptied.children[1].children[2].children = [];
  const full = renderSnapshot(
    before(
      Array.from({ length: 10 }, (_item, index) => node('listitem', '', [words(`more ${index}`)])),
    ),
    { refOf },
  ).all;
  const gone = diffSnapshots(full, renderSnapshot(emptied, { refOf }).all);
  assert.match(gone.text, /- {5}- listitem: one\n/);
  assert.match(gone.text, /… and 8 more lines gone$/);
  // Another page altogether is not said as a list of changes.
  const other = page(
    ...Array.from({ length: 80 }, (_item, index) =>
      node('paragraph', '', [words(`other ${index}`)]),
    ),
  );
  assert.equal(diffSnapshots(first, renderSnapshot(other, { refOf }).all), null);
});

test('a row of a table is one line when its cells hold controls, each with its reference and state', () => {
  const tree = page(
    node('table', '', [
      node('row', '', [
        node('cell', '', [words('Chrome')]),
        node('cell', '', [
          node('button', 'Chrome – Full support 114', [words('114')], { expanded: false }),
        ]),
        node('cell', '', [node('checkbox', 'Pick', [], { checked: true })]),
        node('cell', '', [node('textbox', 'Qty', [], { value: '2' })]),
        // Cells with nothing in them at the end say nothing.
        node('cell', ''),
        node('cell', ''),
      ]),
      // The day chosen in a calendar.
      node('row', '', [
        node('gridcell', '15', [words('15')], { selected: true }),
        node('gridcell', '16', [words('16')], { disabled: true }),
      ]),
    ]),
  );
  assert.equal(
    render(tree).text,
    lines(
      '- table [e1]',
      '  - row: Chrome | 114 [e2] | checkbox "Pick" [e3] [checked] | textbox "Qty" [e4] value="2"',
      '  - row: 15 [e5] [selected] | 16 [e6] [disabled]',
    ),
  );
});

test('the headings alone are the table of contents; a heading stands for its section', () => {
  const tree = page(
    node('main', '', [
      node('heading', 'Guide', [words('Guide')], { level: 1 }),
      node('paragraph', '', [words('About this guide.')]),
      node('region', 'Install', [
        node('heading', 'Install', [words('Install')], { level: 2 }),
        node('paragraph', '', [words('Run it.')]),
        node('heading', 'Options', [words('Options')], { level: 3 }),
        node('paragraph', '', [words('Many.')]),
      ]),
      node('region', 'Use', [
        node('heading', 'Use', [words('Use')], { level: 2 }),
        node('paragraph', '', [words('Use it.')]),
      ]),
    ]),
  );
  assert.equal(
    render(tree, { outline: true }).text,
    lines('- "Guide" [e2]', '  - "Install" [e4]', '    - "Options" [e5]', '  - "Use" [e7]'),
  );
  const { all } = render(tree, { budget: Infinity });
  // Up to the next heading of its level or above; the container that one is in is not of this section.
  assert.equal(
    layOut(sectionOf(all, 'e4')).text,
    lines(
      '- heading "Install" [e4] [level=2]',
      '- paragraph: Run it.',
      '- heading "Options" [e5] [level=3]',
      '- paragraph: Many.',
    ),
  );
  assert.equal(
    layOut(sectionOf(all, 'e5')).text,
    lines('- heading "Options" [e5] [level=3]', '- paragraph: Many.'),
  );
  assert.equal(sectionOf(all, 'e2').length, all.length - 1);
  // Not a heading: not a section.
  assert.equal(sectionOf(all, 'e3'), null);
  assert.equal(sectionOf(all, 'e99'), null);
  // A heading nested deeper than what follows it (the site's name in a banner): the section starts at the
  // top, what follows is under what it is in, and words are found in it.
  const site = render(
    page(
      node('banner', '', [node('heading', 'Site', [words('Site')], { level: 1 })]),
      node('main', '', [node('paragraph', '', [words('Body text.')])]),
    ),
    { budget: Infinity },
  ).all;
  const part = sectionOf(site, 'e2');
  assert.equal(
    layOut(part).text,
    lines('- heading "Site" [e2] [level=1]', '- main [e3]', '  - paragraph: Body text.'),
  );
  assert.equal(
    findInSnapshot(part, 'Site', { context: 0 }).text,
    '- heading "Site" [e2] [level=1]',
  );
  assert.equal(
    findInSnapshot(part, 'Body', { context: 0 }).text,
    lines('- heading "Site" [e2] [level=1]', '- main [e3]', '  - paragraph: Body text.'),
  );
});

test('what says a thing twice says it once', () => {
  const tree = page(
    // A heading named by its words and the label of the link in it.
    node(
      'heading',
      'view.getBounds() Direct link to viewgetbounds',
      [
        words('view.getBounds()'),
        node('link', 'Direct link to viewgetbounds', [words('#')], { url: 'https://shop.test/#b' }),
      ],
      { level: 4 },
    ),
    // A time with its exact date in a title: both, on the line.
    node('table', '', [
      node('row', '', [
        node('cell', '', [link('src')]),
        node('cell', '', [node('generic', 'Nov 17, 2026, 02:36', [words('3 weeks ago')])]),
      ]),
    ]),
    // Separators between things that are not shown.
    node('paragraph', '', [
      link('a'),
      words(' | '),
      words('| '),
      words(' | '),
      link('b'),
      words(' |'),
    ]),
    // Many short pieces one under the other (the labels of a chart) are one line.
    ...['Hi:3', 'Lo:-2', 'Wed', 'Thu'].map((text) => node('generic', '', [words(text)])),
    // A wrapper around one thing is that thing.
    node('list', '', [
      node('listitem', '', [node('button', 'Products', [words('Products')], { expanded: false })]),
      node('listitem', '', [node('paragraph', '', [words('Plain words.')])]),
    ]),
  );
  assert.equal(
    render(tree).text,
    lines(
      '- heading [e2] [level=4]: view.getBounds() [#](e1)',
      '- table [e3]',
      '  - row: [src](e4) | 3 weeks ago (Nov 17, 2026, 02:36)',
      '- paragraph: [a](e5) | [b](e6)',
      '- text: Hi:3 · Lo:-2 · Wed · Thu',
      '- list',
      '  - button "Products" [e7] [collapsed]',
      '  - listitem: Plain words.',
    ),
  );
});

test('fields the browser builds of parts are one field; a frame shows what it holds', () => {
  const tree = page(
    node(
      'InputTime',
      'Delivery time',
      [node('spinbutton', 'Hours'), node('spinbutton', 'Minutes'), node('button', 'Show picker')],
      { value: '18:30' },
    ),
    node('Iframe', 'Rich Text Area', [
      node('RootWebArea', '', [
        node('generic', 'Editor', [node('paragraph', '', [words('Hello')])], { value: 'Hello' }),
      ]),
    ]),
  );
  assert.equal(
    render(tree).text,
    lines(
      '- InputTime "Delivery time" [e1] value="18:30"',
      '- frame "Rich Text Area" [e2]',
      '  - editable "Editor" [e3] value="Hello"',
    ),
  );
});

test('an interactive snapshot says the words of what is clicked, and of the rows controls are in', () => {
  const box = node('generic', '', [words('Elements')]);
  const tree = page(
    node('paragraph', '', [words('Pick a section.')]),
    box,
    node('table', '', [
      node('row', '', [
        node('cell', '', [words('Smith')]),
        node('cell', '', [link('edit', 'https://shop.test/edit/1')]),
      ]),
      node('row', '', [node('cell', '', [words('No controls here')])]),
    ]),
  );
  assert.equal(
    render(tree, { interactive: true, clickable: new Set([box.backendNodeId]) }).text,
    lines('- clickable [e1]: Elements', '- table [e2]', '  - row: Smith | [edit](e3)'),
  );
});

test('text written line by line keeps its lines; a time says when exactly', () => {
  const tree = page(
    // Code as a highlighter leaves it: pieces, some of them only the break between two lines.
    node('generic', '', [
      words('npm install  # the tools\n'),
      words('npm test'),
      words('\n  '),
      words('exit 0\n'),
    ]),
    node('paragraph', '', [
      words('Posted '),
      { role: 'time', name: '', datetime: '2026-11-30T08:15:00Z', children: [words('last week')] },
      words(' and edited '),
      { role: 'time', name: '', datetime: '2026-12-01', children: [words('2026-12-01')] },
    ]),
  );
  assert.equal(
    render(tree).text,
    lines(
      '- text: npm install # the tools ⏎ npm test ⏎ exit 0',
      '- paragraph: Posted last week (2026-11-30T08:15:00Z) and edited 2026-12-01',
    ),
  );
});

test('tables and lists as pages write them: a heading that sorts, cells of paragraphs, terms and their descriptions, a heading’s link to itself', () => {
  const sorts = node('columnheader', 'Price', [words('Price')]);
  const tree = page(
    node('table', '', [
      node('row', '', [node('columnheader', 'Plan', [words('Plan')]), sorts]),
      node('row', '', [
        node('cell', '', [node('paragraph', '', [words('Free')])]),
        node('cell', '', [
          node('paragraph', '', [words('$0')]),
          node('paragraph', '', [words('forever')]),
        ]),
      ]),
      node('row', '', [
        node('cell', '', [words('Team')]),
        node('cell', '', [
          node('list', '', [
            node('listitem', '', [node('ListMarker', '• '), words('10 users')]),
            node('listitem', '', [node('ListMarker', '• '), words('SSO')]),
          ]),
        ]),
      ]),
    ]),
    node('DescriptionList', '', [
      node('term', 'Size', [words('Size')]),
      node('term', 'Dimensions', [words('Dimensions')]),
      node('definition', '', [words('30 × 20 cm')]),
    ]),
    // A term defined in a sentence stays in its sentence.
    node('paragraph', '', [
      words('A '),
      node('term', 'widget', [words('widget')]),
      words(' is a part.'),
    ]),
    node('heading', 'Install Permalink: Install', [words('Install '), link('Permalink: Install')], {
      level: 2,
    }),
    node('heading', 'Usage #', [words('Usage '), link('#')], { level: 2 }),
    // A heading that is a link to somewhere keeps it.
    node('heading', 'Big story', [link('Big story')], { level: 3 }),
  );
  assert.equal(
    render(tree, { clickable: new Set([sorts.backendNodeId]) }).text,
    lines(
      '- table [e1]',
      '  - row: Plan | Price [e2]',
      '  - row: Free | $0 forever',
      '  - row: Team | 10 users; SSO',
      '- DescriptionList',
      '  - term: Size',
      '  - term: Dimensions',
      '  - definition: 30 × 20 cm',
      '- paragraph: A widget is a part.',
      '- heading "Install" [e3] [level=2]',
      '- heading "Usage" [e4] [level=2]',
      '- heading [e6] [level=3]: [Big story](e5)',
    ),
  );
});

test('a row stays one line when a button in a cell is wrapped in a named element (a tooltip on a sort button)', () => {
  // A data grid's heading after a click sorted by it: it has the focus (a mark, nothing more), and shows a sort
  // button whose tooltip names the button's wrapper.
  const plain = (text) => node('none', '', [node('generic', '', [words(text)])]);
  const id = node('columnheader', 'ID', [plain('ID')]);
  const age = node(
    'columnheader',
    'Age Sort Age column menu',
    [
      plain('Age'),
      node('none', '', [node('generic', 'Sort', [node('button', 'Sort Age in descending order')])]),
      node('none', '', [node('button', 'Age column menu')]),
      node('generic', ''),
    ],
    { focused: true },
  );
  // A wrapper whose name says more than what it holds keeps its name.
  const note = node('cell', '', [node('generic', 'Sorted oldest first', [node('button', 'Sort')])]);
  // One whose name is all there is to read: its name.
  const mark = node('generic');
  const badge = node('cell', '', [node('generic', 'Verified', [mark])]);
  const tree = page(
    node('grid', '', [
      node('row', '', [id, age]),
      node('row', '', [node('cell', '', [words('7')]), note]),
      node('row', '', [node('cell', '', [words('8')]), badge]),
    ]),
  );
  assert.equal(
    render(tree, {
      clickable: new Set([id.backendNodeId, age.backendNodeId, mark.backendNodeId]),
    }).text,
    lines(
      '- grid [e1]',
      '  - row: ID [e2] | Age Sort Age in descending order [e3] Age column menu [e4] [e5] [focused]',
      '  - row: 7 | Sort [e6] (Sorted oldest first)',
      '  - row: 8 | Verified',
    ),
  );
});

test('a table whose cells reach over rows and columns has a cell in every column of every row; a column says how it is sorted', () => {
  const cell = (text, more) => node('cell', text, [words(text)], more);
  const head = (text, more) => node('columnheader', text, [words(text)], more);
  const tree = page(
    node('table', '', [
      node('row', '', [
        head('Rank', { rowspan: 2 }),
        head('Height', { colspan: 2, sort: 'descending' }),
        head('City', { rowspan: 2 }),
      ]),
      node('row', '', [head('m'), head('ft')]),
      node('row', '', [cell('8', { rowspan: 2 }), cell('530'), cell('1,740'), cell('Guangzhou')]),
      // Level with the row above: it has neither a rank of its own nor, here, another height.
      node('row', '', [cell('530'), cell('1,740'), cell('Tianjin')]),
      node('row', '', [cell('10'), cell('527.7'), cell('1,731'), cell('Beijing')]),
    ]),
  );
  assert.equal(
    render(tree).text,
    lines(
      '- table [e1]',
      '  - row: Rank | Height [sorted descending] | Height [sorted descending] | City',
      '  - row: Rank | m | ft | City',
      '  - row: 8 | 530 | 1,740 | Guangzhou',
      '  - row: 8 | 530 | 1,740 | Tianjin',
      '  - row: 10 | 527.7 | 1,731 | Beijing',
    ),
  );
  // The rows of a table within it (a tree grid, a grid) are not the outer table's: the cell reaching down
  // goes on in the outer table's next row.
  for (const inner of ['treegrid', 'grid'])
    assert.equal(
      render(
        page(
          node('table', '', [
            node('row', '', [cell('A', { rowspan: 2 }), cell('B')]),
            node('generic', '', [
              node(inner, 'Files', [node('row', '', [node('gridcell', 'src', [words('src')])])]),
            ]),
            node('row', '', [cell('C')]),
          ]),
        ),
      ).text,
      lines(
        '- table [e1]',
        '  - row: A | B',
        `  - ${inner} "Files" [e2]`,
        '    - row: src [e3]',
        '  - row: A | C',
      ),
    );
});

test('text written line by line in a block of its own is called code and can be pointed at; find says the heading and keeps to a page', () => {
  const tree = page(
    node('heading', 'Install', [words('Install')], { level: 2 }),
    node('generic', '', [words('npm install\n'), words('npm test')], { pre: true }),
    node('heading', 'Usage', [words('Usage')], { level: 2 }),
    ...Array.from({ length: 30 }, (_item, index) =>
      node('paragraph', '', [words(`Step ${index + 1}: ${'run the tool with care '.repeat(20)}`)]),
    ),
  );
  const { text, all } = render(tree, { budget: Infinity });
  assert.match(
    text,
    /^- heading "Install" \[e1\] \[level=2\]\n- code \[e2\]: npm install ⏎ npm test\n/,
  );
  const code = findInSnapshot(all, 'npm test', { context: 0 });
  assert.equal(
    code.text,
    lines('- heading "Install" [e1] [level=2]', '- code [e2]: npm install ⏎ npm test'),
  );
  // Thirty long lines are more than a result holds: as many as fit, and where to go on from.
  const steps = findInSnapshot(all, 'run the tool', { context: 0, limit: 100 });
  assert.equal(steps.found, 30);
  assert.ok(steps.shown > 5 && steps.shown < 25, String(steps.shown));
  assert.match(steps.text, /^- heading "Usage" \[e3\] \[level=2\]\n- paragraph: Step 1:/);
  assert.ok(steps.text.length < 9000);
  const rest = findInSnapshot(all, 'run the tool', {
    context: 0,
    limit: 100,
    from: steps.shown + 1,
  });
  assert.match(rest.text, new RegExp(`- paragraph: Step ${steps.shown + 1}:`));
});

test('elements drawn again are the same lines under new references, told apart from what changed', () => {
  const entry = (depth, text) => ({ depth, text });
  const before = [
    entry(0, '- list'),
    entry(1, '- listitem'),
    entry(2, '- checkbox "Done" [e1]'),
    entry(2, '- text: Write the notes'),
    entry(1, '- listitem'),
    entry(2, '- checkbox "Done" [e2] [checked]'),
    entry(2, '- text: Ship it'),
    entry(0, '- paragraph: [Help](e3)'),
  ];
  // The list filtered: the item that was done is gone, the other was made again.
  const after = [
    entry(0, '- list'),
    entry(1, '- listitem'),
    entry(2, '- checkbox "Done" [e7]'),
    entry(2, '- text: Write the notes'),
    entry(0, '- paragraph: [Help](e3)'),
  ];
  const diff = diffSnapshots(before, after);
  assert.equal(diff.changed, 3);
  assert.doesNotMatch(diff.text, /e7/);
  assert.match(diff.text, /checkbox "Done" \[e2\] \[checked\]\n.*text: Ship it/);
  assert.deepEqual(
    diff.renumbered.map((one) => [one.was, one.now]),
    [['e1', 'e7']],
  );
});

test('an icon that is clicked is called by its title, and does not take a table row apart', () => {
  const icon = (id, more) => ({
    role: 'generic',
    name: '',
    backendNodeId: id,
    children: [],
    ...more,
  });
  const tree = page(
    node('table', '', [
      node('row', '', [
        node('cell', 'Alpha', [words('Alpha')]),
        node('cell', '', [
          icon(901, { hint: 'Delete' }),
          icon(902, { description: 'Edit' }),
          // One that says nothing of itself cannot be told from another: not written.
          icon(903),
        ]),
      ]),
    ]),
    icon(904, { hint: 'Refresh' }),
  );
  const { text } = render(tree, { clickable: new Set([901, 902, 903, 904]) });
  assert.match(
    text,
    /^- table \[e\d+\]\n {2}- row: Alpha \| \[Delete\]\(e\d+\) \[Edit\]\(e\d+\)\n- clickable "Refresh" \[e\d+\]$/,
  );
});

test('among what can be acted on, an item of a list says its words, and a control named by nothing what its markup calls it', () => {
  const item = (text) =>
    node('listitem', '', [
      node('checkbox', 'Done'),
      words(text),
      node('button', 'Delete', [words('Delete')]),
    ]);
  const tree = page(
    node('list', 'Tasks', [item('Write the notes'), item('Fix the redirect')]),
    node('button', '', [], { mark: '#gen .fa-refresh' }),
    node('button', 'Copy', [words('Copy')], { mark: '#copy' }),
  );
  assert.equal(
    render(tree, { interactive: true }).text,
    lines(
      '- list "Tasks"',
      '  - listitem: Write the notes',
      '    - checkbox "Done" [e1]',
      '    - button "Delete" [e2]',
      '  - listitem: Fix the redirect',
      '    - checkbox "Done" [e3]',
      '    - button "Delete" [e4]',
      '- button (unnamed: #gen .fa-refresh) [e5]',
      '- button "Copy" [e6]',
    ),
  );
  // Read whole, the words are a line of their own as before.
  assert.match(
    render(tree).text,
    /- listitem\n {4}- checkbox "Done" \[e\d+\]\n {4}- text: Write the notes/,
  );
});

test('find reads the page, not the references this tool gives its elements', () => {
  const tree = page(
    ...Array.from({ length: 30 }, (_item, index) => node('paragraph', '', [link(`Part ${index}`)])),
    node('heading', '15.5.19. 418 (Unused)', [words('15.5.19. 418 (Unused)')], { level: 3 }),
    node('paragraph', '', [words('The 418 status code is reserved.')]),
  );
  const refs = new Map();
  // References that hold the number looked for: e418, e1418 ...
  const { all } = renderSnapshot(tree, {
    origin: 'https://shop.test',
    refOf: (item) => {
      if (!refs.has(item)) refs.set(item, `e${refs.size + 410}`);
      return refs.get(item);
    },
    budget: Infinity,
  });
  assert.ok(all.some((entry) => /\(e418\)/.test(entry.text)));
  const found = findInSnapshot(all, '418', { context: 0 });
  assert.equal(found.found, 2);
  assert.doesNotMatch(found.text, /Part/);
  assert.equal(findInSnapshot(all, '/e4\\d\\d/', { context: 0 }).found, 0);
  // The marks of a line are still there to anchor on.
  assert.equal(findInSnapshot(all, '/^- heading.*418/', { context: 0 }).found, 1);
});

test('layers of plain elements made to be clicked around one thing are that thing: one line, one reference', () => {
  const clickable = new Set();
  // A `div` that listens for clicks.
  const box = (children, more = {}) => {
    const made = node('generic', '', children, more);
    clickable.add(made.backendNodeId);
    return made;
  };
  const sites = words('Sites 6');
  const tree = page(
    // Layers around two links and a field, as a menu bar of an application is built.
    box([
      box([
        box([link('Monitor')]),
        box([link('Firms')]),
        box([node('textbox', 'Company or function', [], { readonly: true })]),
        // A label beside its box says what the box's name says.
        box([node('LabelText', '', [words('Live')]), node('checkbox', 'Live')]),
      ]),
    ]),
    // A layer around words that are clicked: the inner one, whose words they are.
    box([box([sites])]),
    // A layer around one with a title of its own.
    box([box([box([words('Home, welcome back!')], { description: 'Home' })])]),
    // Words beside what it holds: a card with a title and a button keeps its line.
    box([
      node('generic', '', [words('Quarterly report')]),
      node('button', 'Open', [words('Open')]),
    ]),
    // Named, by an attribute or a title: kept.
    box([link('Export')], { hint: 'Download all' }),
    box([node('button', 'Gear', [words('Gear')])], { name: 'Settings' }),
    // A picture with words is something of its own.
    box([node('image', 'Logo'), link('Start')]),
    // In a cell of a table, the row stays one line.
    node('table', '', [
      node('row', '', [
        node('cell', '', [words('Alpha')]),
        node('cell', '', [box([link('Edit')])]),
      ]),
    ]),
  );
  const rendered = render(tree, { clickable, budget: Infinity });
  assert.equal(
    rendered.text,
    lines(
      '- text: [Monitor](e1)',
      '- text: [Firms](e2)',
      '- textbox "Company or function" [e3] [readonly]',
      '- checkbox "Live" [e4]',
      '- clickable [e5]: Sites 6',
      '- clickable [e6] (Home): Home, welcome back!',
      '- clickable [e7]',
      '  - text: Quarterly report',
      '  - button "Open" [e8]',
      '- clickable [e10]: [Export](e9)',
      '- clickable "Settings" [e11]',
      '  - button "Gear" [e12]',
      '- clickable [e14]: (image: Logo) [Start](e13)',
      '- table [e15]',
      '  - row: Alpha | [Edit](e16)',
    ),
  );
  // Only what can be acted on: the same lines, the card under its line.
  assert.equal(
    render(tree, { clickable, interactive: true }).text,
    lines(
      '- text: [Monitor](e1)',
      '- text: [Firms](e2)',
      '- textbox "Company or function" [e3] [readonly]',
      '- checkbox "Live" [e4]',
      '- clickable [e5]: Sites 6',
      '- clickable [e6] (Home): Home, welcome back!',
      '- clickable [e7]',
      '  - button "Open" [e8]',
      '- clickable [e10]: [Export](e9)',
      '- clickable "Settings" [e11]',
      '  - button "Gear" [e12]',
      '- clickable [e14]: [Start](e13)',
      '- table [e15]',
      '  - row: Alpha | [Edit](e16)',
    ),
  );
  // Found, and said to have changed, by the line that is left.
  assert.equal(
    findInSnapshot(rendered.all, 'Sites', { context: 0 }).text,
    '- clickable [e5]: Sites 6',
  );
  sites.name = 'Sites 7';
  assert.equal(
    diffSnapshots(rendered.all, render(tree, { clickable, budget: Infinity }).all).text,
    '~ - clickable [e5]: Sites 7',
  );
  // A part read by itself from a layer: what it holds.
  assert.equal(render(tree.children[1], { clickable }).text, '- clickable [e1]: Sites 7');
  // Without the layers known to be clicked, they are plain containers as before.
  assert.match(render(tree).text, /^- text: \[Monitor\]\(e1\)\n/);
});

test('a page with fewer than two headings is outlined by its parts', () => {
  const item = (name, children = [], more = {}) =>
    node('treeitem', name, children, { level: 1, ...more });
  const app = (...top) =>
    page(
      ...top,
      node('banner', '', [words('Shop')]),
      node('navigation', 'Main', [
        node('tree', 'Menu', [
          item(
            'Reports',
            [words('Reports'), node('group', '', [item('Daily', [], { level: 2 })])],
            {
              expanded: true,
            },
          ),
          item('Alerts'),
        ]),
      ]),
      node('main', '', [
        // What is read is not a part.
        node('paragraph', '', [words('Welcome back.')]),
        node('generic', '', [words('Signed in')]),
        node('tablist', 'Views', [
          node('tab', 'Overview', [words('Overview')], { selected: true }),
          node('tab', 'Details', [words('Details')]),
        ]),
        node('table', 'Holdings', [
          node('row', '', [
            node('columnheader', 'Name', [words('Name')]),
            node('columnheader', 'Price', [words('Price')]),
          ]),
          node('row', '', [node('cell', '', [words('Alpha')]), node('cell', '', [words('10')])]),
        ]),
        // A table without a row that names its columns: the table alone.
        node('table', 'Log', [node('row', '', [node('cell', '', [words('started')])])]),
        node('form', 'Filter', [
          node('textbox', 'Code'),
          node('button', 'Apply', [words('Apply')]),
        ]),
      ]),
      node('dialog', 'Notice', [words('Markets close at 15:00')]),
    );
  const outlined = render(app(), { outline: true });
  assert.equal(outlined.byParts, true);
  assert.equal(
    outlined.text,
    lines(
      '- banner [e1]: Shop',
      '- navigation "Main" [e2]',
      '  - tree "Menu" [e3]',
      '    - treeitem "Reports" [e4] [level=1] [expanded]',
      '    - treeitem "Alerts" [e6] [level=1]',
      '- main [e7]',
      '  - tablist "Views" [e8]',
      '    - tab "Overview" [e9] [selected]',
      '    - tab "Details" [e10]',
      '  - table "Holdings" [e11]',
      '    - row: Name | Price',
      '  - table "Log" [e12]',
      '  - form "Filter" [e13]',
      '- dialog "Notice" [e16]: Markets close at 15:00',
    ),
  );
  // Each part is there to be read by its reference; the page read whole is as before.
  assert.match(
    render(app()).text,
    /- tablist "Views" \[e8\]\n {4}- tab "Overview" \[e9\] \[selected\]/,
  );
  // One heading is among the parts.
  const one = render(app(node('heading', 'Board', [words('Board')], { level: 1 })), {
    outline: true,
  });
  assert.match(one.text, /^- heading "Board" \[e1\] \[level=1\]\n- banner \[e2\]: Shop\n/);
  // Two headings are a table of contents, as ever.
  const two = render(
    app(
      node('heading', 'Board', [words('Board')], { level: 1 }),
      node('heading', 'Today', [words('Today')], { level: 2 }),
    ),
    { outline: true },
  );
  assert.equal(two.byParts, false);
  assert.equal(two.text, lines('- "Board" [e1]', '  - "Today" [e2]'));
  // Neither headings nor parts: nothing, for the caller to say so.
  const bare = render(page(node('paragraph', '', [words('Just words.')])), { outline: true });
  assert.equal(bare.lines, 0);
  assert.equal(bare.byParts, false);
  // A long list of parts is cut where the budget ends, as headings are.
  const many = render(
    page(...Array.from({ length: 60 }, (_x, index) => node('region', `Panel ${index}`))),
    { outline: true, budget: 500 },
  );
  assert.ok(many.text.length <= 500 && many.dropped > 0);
});

test('words in a row that are no cell stand as one; a row cut short is whole for find; a link that says nothing is called by a title in it', () => {
  const long = 'A long answer. '.repeat(40).trim();
  const tree = page(
    node('table', '', [
      node('row', '', [
        // A number the style sheet writes before the row: text in a box, not a cell.
        { role: 'generic', name: '', backendNodeId: 7001, children: [words('17')] },
        node('cell', 'Indonesia', [link('Indonesia')]),
        node('cell', '1,479,954', [words('1,479,954')]),
      ]),
      node('row', '', [node('cell', 'q', [words('Why?')]), node('cell', 'a', [words(long)])]),
      node('row', '', [
        node('cell', '', [
          node('link', '', [], { url: 'https://shop.test/vote?id=1', hint: 'upvote' }),
        ]),
        node('cell', '', [node('link', '', [], { url: 'https://shop.test/hide?id=1' })]),
      ]),
    ]),
  );
  const { text, all } = render(tree, { budget: 400 });
  assert.match(text, /- row: 17 \| \[Indonesia\]\(e\d+\) \| 1,479,954\n/);
  assert.match(text, /- row: Why\? \| A long answer\. .{200,230}…\n/);
  assert.match(text, /- row: \[upvote\]\(e\d+\) \| \[→ \/hide\]\(e\d+\)/);
  const found = findInSnapshot(all, 'Why?', { context: 0 });
  assert.ok(found.text.includes(long), found.text);
});

test('a row is one line when its cells are wrapped in something to click, which says where it is clicked', () => {
  const cell = (text) => node('cell', text, [words(text)]);
  // A list of people built of `div`s: each row a link, or a `div` listened to around the cells, or around one.
  const around = node('generic', '', [cell('Bob'), cell('41')]);
  const one = node('generic', '', [cell('Dan')]);
  const tree = page(
    node('table', '', [
      node('row', '', [
        node('columnheader', 'Name', [words('Name')]),
        node('columnheader', 'Age', [words('Age')]),
      ]),
      node('row', '', [
        node('link', 'Alice 30', [cell('Alice'), cell('30')], { url: 'https://shop.test/u/1' }),
      ]),
      node('row', '', [around]),
      node('row', '', [cell('Carol'), cell('52')]),
      node('row', '', [one, cell('63')]),
    ]),
  );
  const clickable = new Set([around.backendNodeId, one.backendNodeId]);
  assert.equal(
    render(tree, { clickable }).text,
    lines(
      '- table [e1]',
      '  - row: Name | Age',
      '  - row [e2]: Alice | 30',
      '  - row [e3]: Bob | 41',
      '  - row: Carol | 52',
      '  - row: Dan [e4] | 63',
    ),
  );
  // Rows are what can be acted on there.
  assert.match(render(tree, { clickable, interactive: true }).text, /- row \[e\d+\]: Alice \| 30/);
});

test('a line longer than the room left is cut to it, and says so, not left out', () => {
  const terms = 'By using this service you agree to tell us when your password is lost. '.repeat(
    16,
  );
  const tree = page(
    node('region', 'Terms', [
      node('heading', 'Terms', [words('Terms')], { level: 2 }),
      node('paragraph', '', [words(terms)]),
    ]),
  );
  const cut = render(tree, { budget: 400 });
  assert.equal(cut.dropped, 0);
  assert.equal(cut.lines, 3);
  assert.ok(cut.text.length <= 400, cut.text);
  assert.match(
    cut.text,
    /\n {2}- paragraph: By using this service .+ \(\+\d+ characters: find reads them\)$/,
  );
  // The line by itself, longer than all the room there is.
  const alone = render(node('paragraph', '', [words(terms)]), { budget: 300 });
  assert.equal(alone.lines, 1);
  assert.ok(alone.text.length <= 300, alone.text);
});
