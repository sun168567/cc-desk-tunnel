// A page as text for Claude: the page's accessibility tree, which is what the page means rather than how it is
// built. One line a block (a paragraph, a list item, a table row, a control), the links inside a block's text
// written in place as [words](e12), and a reference on each element that can be acted on. Claude reads a page
// this way first and asks for a picture only when the look of it matters.
//
// The tree is Puppeteer's `page.accessibility.snapshot({ interestingOnly: false })`: every node, so that
// paragraphs, lists and tables keep their shape; what carries nothing is left out here.

// What a person acts on. These get a reference; the rest is read, and found by its text when it must be.
const ACTIONABLE = new Set([
  'button',
  'link',
  'textbox',
  'searchbox',
  'combobox',
  'listbox',
  'checkbox',
  'radio',
  'switch',
  'slider',
  'spinbutton',
  'tab',
  'menuitem',
  'menuitemcheckbox',
  'menuitemradio',
  'option',
  'treeitem',
  'gridcell',
  'columnheader',
  'DisclosureTriangle',
  'ColorWell',
  'Iframe',
]);
// Said by their parent already, or nothing to read.
const SILENT = new Set(['InlineTextBox', 'ListMarker']);
// Carry nothing by themselves: their children stand in their place, in the same line of text.
const DISSOLVED = new Set([
  'none',
  'presentation',
  'LayoutTable',
  'LayoutTableCell',
  'rowgroup',
  'LabelText',
  'Section',
  'IframePresentational',
  'MenuListPopup',
]);
// Plain containers (a `div`, a row of a table used for layout): no line of their own, but what is in one is
// apart from what is beside it.
const GROUPS = new Set(['generic', 'LayoutTableRow']);
const CELLS = new Set(['cell', 'gridcell', 'columnheader', 'rowheader']);
// Lay out rows of their own: a table within a cell is not part of the row around it.
const TABLES = new Set(['table', 'grid', 'treegrid']);
// Fields: their value is what they hold.
const ENTRY = new Set([
  'textbox',
  'searchbox',
  'spinbutton',
  'slider',
  'Date',
  'DateTime',
  'InputTime',
]);
// Fields the browser draws out of parts of its own (hours, minutes, a button): filled as one field.
const COMPOSED = new Set(['Date', 'DateTime', 'InputTime']);
// Not acted on like a control, yet pointed at: to read one part of the page (a heading stands for its
// section), to take a picture of, to hover or drag. These get a reference too.
const PLACES = new Set([
  'heading',
  'main',
  'navigation',
  'banner',
  'contentinfo',
  'complementary',
  'region',
  'form',
  'search',
  'article',
  'dialog',
  'alertdialog',
  'table',
  'grid',
  'treegrid',
  'tablist',
  'tree',
  'figure',
  'Canvas',
  'Video',
  'Audio',
]);
// Controls that say what kind they are where they stand in a row of a table.
const KINDS = new Set([...ENTRY, 'checkbox', 'radio', 'switch', 'combobox', 'listbox']);
const LEVELLED = new Set(['heading', 'treeitem', 'row']);
// Hold a line of words more often than blocks: a plain container within one is part of the line.
const LEAVES = new Set([
  ...CELLS,
  'listitem',
  'paragraph',
  'heading',
  'caption',
  'Figcaption',
  'DescriptionListTerm',
  'DescriptionListDetail',
  'definition',
  'blockquote',
  'button',
  'tab',
  'menuitem',
  'option',
  'treeitem',
  'status',
  'alert',
  'note',
]);
// Said even when empty: there is something to see that the tree has no words for.
const SHOWN_EMPTY = new Set([
  'Canvas',
  'Video',
  'Audio',
  'EmbeddedObject',
  'PluginObject',
  'progressbar',
  'meter',
  'separator',
  'Iframe',
]);
// Stands between what two wrappers held, so that their words do not run together.
const SPACE = { role: 'LineBreak' };
const EMPTY = { marked: '', plain: '', links: 0 };
// Parts of a sentence: written into the line of the block they are in.
const PHRASE = new Set([
  'emphasis',
  'strong',
  'code',
  'mark',
  'superscript',
  'subscript',
  'insertion',
  'deletion',
  'time',
  'Abbr',
  'term',
  'Ruby',
  'RubyAnnotation',
]);
// Named by what they contain: the name would say the content twice.
const NAMED_BY_CONTENT = new Set([
  ...CELLS,
  'row',
  'listitem',
  'paragraph',
  'LabelText',
  'caption',
  'term',
]);

// What a heading's link to itself is called.
const SELF_LINK =
  /^(?:#|¶|§|🔗|permalink\b.*|anchor(?: link)?\b.*|(?:direct |copy )?link to (?:this )?(?:section|heading)\b.*|copy link\b.*|link for .*)$/i;
// Characters of Unicode's private use areas mean nothing outside the font that draws them: on the web they are
// the pictures of an icon font (Bootstrap Icons, Font Awesome), which the tree gives as the text of the icon.
// They are not words: a link or button that is such an icon alone is called by its name (aria-label) instead.
const ICON_GLYPHS = /[-\u{F0000}-\u{FFFFD}\u{100000}-\u{10FFFD}]/gu;
export const withoutIcons = (text) => String(text ?? '').replace(ICON_GLYPHS, '');
const flat = (text) => withoutIcons(text).replace(/\s+/g, ' ');
const clean = (text) => flat(text).trim();
// A line of words as written: separators that stand between nothing (what they parted is not shown) taken out.
const tidy = (text) =>
  clean(text)
    .replace(/(?:\s*\|){2,}\s*/g, ' | ')
    .replace(/^\|\s*|\s*\|$/g, '')
    // Line breaks kept from text written line by line: one between two lines, none at the ends.
    .replace(/(?:\s*⏎)+\s*/g, ' ⏎ ')
    .replace(/^\s*⏎\s*|\s*⏎\s*$/g, '');
const cut = (text, limit) => (text.length > limit ? `${text.slice(0, limit - 1)}…` : text);
// A link that says nothing, by where it goes.
function linkWord(url) {
  try {
    const parsed = new URL(url);
    const path = parsed.pathname.length > 1 ? parsed.pathname : parsed.host;
    return `→ ${cut(path, 40)}`;
  } catch {
    return 'link';
  }
}

// A link's address as the model needs it: within the page's own site only the path.
function shortUrl(url, origin) {
  if (!url) return '';
  let shown = url;
  try {
    const parsed = new URL(url);
    if (origin && parsed.origin === origin) shown = parsed.pathname + parsed.search + parsed.hash;
  } catch {
    /* As written. */
  }
  return shown.length > 90 ? `${shown.slice(0, 89)}…` : shown;
}

// `refOf(node)` names an element so that it can be found again (see browser-agent.mjs).
// `budget`: the most characters to give; what does not fit is counted and its headings named (`below`), so
//   the caller can say where to look closer.
// `interactive`: only what can be acted on, under the headings and regions it is in.
// `urls`: the address of each link.
// `outline`: only the headings, as a table of contents; on a page with fewer than two (an application), its
//   parts instead (`byParts` is then true).
// `all` is every line as { depth, text, heading, level, ref }, for findInSnapshot, diffSnapshots, sectionOf.
export function renderSnapshot(
  root,
  {
    refOf = () => null,
    budget = 14_000,
    origin = '',
    interactive = false,
    urls = false,
    outline = false,
    clickable = null,
  } = {},
) {
  const given = new Map();
  let refs = 0;
  // The reference of a node, asked for once.
  const ref = (node) => {
    if (given.has(node)) return given.get(node);
    const made = refOf(node) || null;
    if (made) refs += 1;
    given.set(node, made);
    return made;
  };
  // Not a control by its role, yet made to be clicked (see `clickableNodes` in browser-agent.mjs).
  const listened = (node) => !!clickable && clickable.has(node.backendNodeId);
  // What a thing made to be clicked is called where it has no words: an icon, by its title.
  const hintOf = (node) => clean(node.name) || clean(node.description) || clean(node.hint);
  // Pages built as applications wrap a control in layers of plain elements that each listen for clicks. A
  // layer with nothing of its own (no name, no title, no words beside the controls it holds) is no more to
  // click than what it holds: it is a plain container, without a line or a reference.
  const wrappers = new WeakSet();
  {
    const plainBox = (node) => !node.role || node.role === 'generic' || DISSOLVED.has(node.role);
    const acted = (node) =>
      ACTIONABLE.has(node.role) ||
      ENTRY.has(node.role) ||
      (plainBox(node) && node.value !== undefined) ||
      listened(node);
    // Whether what is in `node` holds something acted on, and words that are no control's.
    const look = (node) => {
      let acts = false;
      let says = false;
      for (const child of node.children ?? []) {
        if (SILENT.has(child.role)) continue;
        const inner = look(child);
        if (acted(child)) acts = true;
        else if (child.role === 'StaticText') says ||= !!clean(child.name);
        else {
          acts ||= inner.acts;
          // A label's words are its control's name.
          if (child.role !== 'LabelText')
            says ||=
              inner.says ||
              ((child.role === 'image' || child.role === 'img') && !!clean(child.name));
        }
      }
      if (
        acts &&
        !says &&
        listened(node) &&
        plainBox(node) &&
        !node.pre &&
        node.value === undefined &&
        !hintOf(node)
      )
        wrappers.add(node);
      return { acts, says };
    };
    if (root) look(root);
  }
  const clicks = (node) => listened(node) && !wrappers.has(node);
  // A table whose cells reach over several rows or columns: each row is written with a cell in every column,
  // the one that reaches into it said again, so that a column is the same thing all the way down.
  const spans = new WeakMap();
  {
    // The rows of a table, not those of a table within it, which is laid out by itself.
    const rowsOf = (node, out = []) => {
      for (const child of node.children ?? [])
        if (child.role === 'row') out.push(child);
        else if (!TABLES.has(child.role)) rowsOf(child, out);
      return out;
    };
    const lay = (table) => {
      const rows = rowsOf(table);
      if (!rows.some((row) => (row.children ?? []).some((cell) => cell.rowspan || cell.colspan)))
        return;
      const reaching = [];
      for (const row of rows) {
        // The cells, through what wraps them (a link around the row).
        const cells = [];
        const gather = (node) => {
          for (const child of node.children ?? [])
            if (CELLS.has(child.role)) cells.push(child);
            else if (!TABLES.has(child.role)) gather(child);
        };
        gather(row);
        const places = [];
        let next = 0;
        for (let column = 0; column < 200; column += 1) {
          const above = reaching[column];
          if (above && above.left > 0) {
            above.left -= 1;
            places.push(above.cell);
            continue;
          }
          const cell = cells[next];
          if (!cell) break;
          next += 1;
          for (let over = 0; over < (cell.colspan ?? 1); over += 1) {
            places.push(cell);
            reaching[column + over] = cell.rowspan ? { cell, left: cell.rowspan - 1 } : null;
          }
          column += (cell.colspan ?? 1) - 1;
        }
        if (places.length !== cells.length) spans.set(row, places);
      }
    };
    const look = (node) => {
      if (TABLES.has(node.role)) lay(node);
      for (const child of node.children ?? []) look(child);
    };
    if (root) look(root);
  }
  // The terms of a description list (`dt`): each a line, unlike a term defined in a sentence (`dfn`), which
  // the tree calls the same.
  const listTerms = new WeakSet();
  {
    const mark = (node) => {
      for (const child of node.children ?? []) {
        if (node.role === 'DescriptionList' && child.role === 'term') listTerms.add(child);
        mark(child);
      }
    };
    if (root) mark(root);
  }
  const dissolves = (node) =>
    DISSOLVED.has(node.role) &&
    !node.pre &&
    !clicks(node) &&
    (!clean(node.name) || node.role === 'LayoutTableCell');
  // A plain container: no line of its own, and its content apart from what is beside it.
  const isGroup = (node) =>
    GROUPS.has(node.role) &&
    !node.pre &&
    !clean(node.name) &&
    !clicks(node) &&
    node.value === undefined;

  // The children that say something. A wrapper that carries nothing gives its children in its place, apart
  // from what is beside them by a space; a container that is the only child is the same as its content.
  const partsOf = new Map();
  function parts(node) {
    if (partsOf.has(node)) return partsOf.get(node);
    let out = [];
    for (const child of node.children ?? []) {
      if (SILENT.has(child.role)) continue;
      if (dissolves(child)) {
        const inner = parts(child);
        if (inner.length) out.push(SPACE, ...inner, SPACE);
      } else out.push(child);
    }
    const said = out.filter((child) => child !== SPACE);
    if (said.length === 1 && isGroup(said[0])) out = parts(said[0]);
    partsOf.set(node, out);
    return out;
  }

  // In a snapshot of what can be acted on, words are said only where they are what is acted on.
  let speaking = 0;
  const spoken = (make) => {
    speaking += 1;
    try {
      return make();
    } finally {
      speaking -= 1;
    }
  };
  // A plain container with a name (a `title`; a tooltip's words put on the wrapper of a button) reads as what
  // it holds, in a line and in a table's cell alike: `text`, which reads `plain` without its marks, with the
  // name in brackets where the name says more; the name alone where it holds nothing to read.
  const namedBox = (node) =>
    GROUPS.has(node.role) &&
    !!clean(node.name) &&
    !node.pre &&
    !clicks(node) &&
    node.value === undefined;
  function withName(node, text, plain = text) {
    const name = clean(node.name);
    if (!clean(text)) return interactive && !speaking ? '' : cut(name, 80);
    return interactive || clean(plain).includes(name) ? text : `${text} (${cut(name, 60)})`;
  }

  // A node as part of a line of text: { marked, plain, links }, or null when it is a block of its own.
  // `loose`: plain containers within are parts of the line too (within a cell, a list item, a paragraph, where
  // a container is a styled run of words more often than a line of its own).
  const inlineOf = [new Map(), new Map()];
  function inline(node, loose = false) {
    const memo = inlineOf[loose ? 1 : 0];
    if (memo.has(node)) return memo.get(node);
    const made = makeInline(node, loose);
    memo.set(node, made);
    return made;
  }
  function makeInline(node, loose) {
    if (node !== SPACE && clicks(node) && node.role !== 'link' && node.role !== 'StaticText')
      return null;
    if (node !== SPACE && namedBox(node)) {
      const inner = run(parts(node), true);
      return (
        inner && {
          marked: ` ${withName(node, inner.marked, inner.plain)} `,
          plain: ` ${clean(inner.plain) ? inner.plain : clean(node.name)} `,
          links: inner.links,
        }
      );
    }
    if (loose && isGroup(node)) {
      const inner = run(parts(node), true);
      return (
        inner && { marked: ` ${inner.marked} `, plain: ` ${inner.plain} `, links: inner.links }
      );
    }
    if (node === SPACE || node.role === 'LineBreak') return { marked: ' ', plain: ' ', links: 0 };
    // A time says when exactly, where the words do not ("last week").
    if (node.role === 'time' && node.datetime) {
      const inner = run(parts(node), true);
      const when = cut(clean(node.datetime), 25);
      if (inner && !clean(inner.plain).includes(when.slice(0, 10)))
        return {
          marked: `${inner.marked} (${when})`,
          plain: `${inner.plain} (${when})`,
          links: inner.links,
        };
    }
    if (node.role === 'StaticText') {
      // A line break in the text itself is text written line by line (code, an address, a message): the
      // lines are kept apart.
      const text = flat(String(node.name ?? '').replace(/\s*\n\s*/g, ' ⏎ '));
      // Words that are clicked, in an element the tree has no node for: written as a link is.
      const made = clicks(node) && clean(text) ? ref(node) : null;
      if (made) return { marked: ` [${cut(clean(text), 120)}](${made}) `, plain: text, links: 1 };
      return { marked: interactive && !speaking ? ' ' : text, plain: text, links: 0 };
    }
    if (node.role === 'image' || node.role === 'img') {
      if (parts(node).some((child) => child !== SPACE)) return null;
      const name = clean(node.name);
      return {
        marked: name && !interactive ? `(image: ${cut(name, 80)})` : '',
        plain: '',
        links: 0,
      };
    }
    if (node.role === 'link') {
      const inner = spoken(() => run(parts(node), true));
      if (!inner) return null;
      const plain = clean(inner.plain) || clean(node.name);
      // A link that says nothing is known by where it goes.
      const label =
        plain ||
        clean(inner.marked) ||
        clean(node.description) ||
        clean(node.hint) ||
        (node.url ? linkWord(node.url) : 'link');
      const made = ref(node);
      const where = node.url && urls ? ` -> ${shortUrl(node.url, origin)}` : '';
      return {
        marked: made
          ? `[${cut(label, 120)}](${made}${where})${node.focused ? ' [focused]' : ''}`
          : label,
        plain,
        links: made ? 1 : 0,
      };
    }
    if (PHRASE.has(node.role) && !listTerms.has(node)) return run(parts(node), loose);
    return null;
  }
  // Nodes that all are parts of a line, as that line; null when one is not.
  function run(nodes, loose = false) {
    let marked = '';
    let plain = '';
    let links = 0;
    for (const node of nodes) {
      const piece = inline(node, loose);
      if (!piece) return null;
      // Two links one after the other read as two.
      if (piece.marked.startsWith('[') && /[)\]]$/.test(marked)) marked += ' ';
      marked += piece.marked;
      plain += piece.plain;
      links += piece.links;
    }
    return { marked, plain, links };
  }
  // A line of text no longer than is read at a glance; a line that is mostly links is kept whole longer, since
  // what is cut from it cannot be acted on.
  function shorten(line) {
    const text = tidy(line.marked);
    const limit = line.links && clean(line.plain).length < text.length * 0.6 ? 2400 : 600;
    if (text.length <= limit) return text;
    // Cut after a whole link where there is one, and the links cut are counted: their references went too.
    let at = limit - 1;
    const end = text.lastIndexOf(') ', at);
    if (line.links && end > limit * 0.6) at = end + 1;
    const rest = text.slice(at);
    const links = (rest.match(/\]\(e\d+/g) ?? []).length;
    return `${text.slice(0, at)}… (+${rest.length} characters${links ? `, ${links} links` : ''}: find reads them)`;
  }

  function states(node, brief = false) {
    let line = '';
    if (brief) {
      if (node.checked === true || node.checked === 'true') line += ' [checked]';
      if (node.checked === 'mixed') line += ' [mixed]';
      if (node.pressed === true || node.pressed === 'true') line += ' [pressed]';
      if (node.selected) line += ' [selected]';
      if (node.disabled) line += ' [disabled]';
      if (node.focused) line += ' [focused]';
      if (node.sort) line += ` [sorted ${node.sort}]`;
      return line;
    }
    if (node.level && LEVELLED.has(node.role)) line += ` [level=${node.level}]`;
    if (node.checked === true || node.checked === 'true') line += ' [checked]';
    if (node.checked === 'mixed') line += ' [mixed]';
    if (node.pressed === true || node.pressed === 'true') line += ' [pressed]';
    if (node.selected) line += ' [selected]';
    if (node.expanded === true) line += ' [expanded]';
    if (node.expanded === false) line += ' [collapsed]';
    if (node.disabled) line += ' [disabled]';
    if (node.focused) line += ' [focused]';
    if (node.required) line += ' [required]';
    if (node.readonly && ENTRY.has(node.role)) line += ' [readonly]';
    if (node.invalid && node.invalid !== 'false') line += ' [invalid]';
    if (node.sort) line += ` [sorted ${node.sort}]`;
    if (node.modal) line += ' [modal]';
    return line;
  }

  // The page as entries { depth, text, kept, heading }: `kept` marks what an interactive snapshot shows.
  const entries = [];
  // The name of a modal dialog that is open, which is all that can be acted on while it is.
  let modal = null;
  // `full`: the line with its text whole, where the line given is shortened (find reads that).
  const push = (depth, text, kept, heading = '', full = undefined, more = undefined) =>
    entries.push({
      depth,
      text,
      kept,
      heading,
      ...(full && full !== text ? { full } : {}),
      ...more,
    });
  const hasRef = (text) => /\]\(e\d+|\[e\d+\]/.test(text);
  const nameOf = (node) => (node && node !== SPACE && !isGroup(node) ? clean(node.name) : '');

  // Consecutive parts of a line among `nodes` are one line of text; the rest are blocks of their own.
  // `owner`: the name of what these are in.
  function body(nodes, depth, owner = '') {
    let pending = [];
    let before = null;
    const flush = (after) => {
      if (!pending.length) return;
      const line = run(pending, loose);
      pending = [];
      const text = shorten(line);
      if (!text) return;
      // A label beside its control says what the control's name says already.
      const plain = clean(line.plain);
      if (!line.links && plain && (plain === nameOf(before) || plain === nameOf(after))) return;
      push(depth, `- text: ${text}`, hasRef(text), '', `- text: ${tidy(line.marked)}`);
    };
    // A plain container beside bare words is a styled run of those words (a `span` with an id), not a line of
    // its own; among containers only, each is a line.
    const loose = nodes.some((node) => node !== SPACE && node.role !== 'LineBreak' && inline(node));
    for (const node of nodes) {
      if (inline(node, loose)) {
        pending.push(node);
        continue;
      }
      flush(node);
      // The legend of a group is the group's name.
      if (node.role === 'Legend' && owner && clean(node.name) === owner) continue;
      if (isGroup(node)) body(parts(node), depth, owner);
      else block(node, depth);
      before = node;
    }
    flush(null);
  }

  const actsWithin = (node) =>
    parts(node).some(
      (child) => child !== SPACE && (ACTIONABLE.has(child.role) || actsWithin(child)),
    );
  // A control as it stands among the words of a table's cell: what it says, its reference, its state.
  function brief(node) {
    const inner = COMPOSED.has(node.role) ? EMPTY : run(parts(node), true);
    if (!inner || (!COMPOSED.has(node.role) && actsWithin(node))) return null;
    const words = clean(inner.plain) || clean(node.name);
    let text = KINDS.has(node.role)
      ? `${node.role}${words ? ` ${JSON.stringify(cut(words, 60))}` : node.mark ? ` (unnamed: ${cut(clean(node.mark), 60)})` : ''}`
      : cut(words || node.role, 80);
    const made = ref(node);
    if (made) text += ` [${made}]`;
    text += states(node, true);
    const value = node.value ?? node.valuetext;
    if (value !== undefined && value !== '' && clean(value) !== words)
      text += ` value=${JSON.stringify(cut(clean(value), 60))}`;
    return text;
  }
  // What a cell holds on one line: words, links, and controls that are one thing each.
  function cellLine(nodes) {
    const whole = run(nodes, true);
    if (whole) return tidy(whole.marked);
    const out = [];
    for (const node of nodes) {
      const piece = inline(node, true);
      if (piece) out.push(piece.marked);
      else if (isGroup(node) || node.role === 'paragraph' || namedBox(node)) {
        const inner = cellLine(parts(node));
        if (inner === null) return null;
        out.push(namedBox(node) ? withName(node, inner) : inner);
      } else if (node.role === 'list') {
        // A few short things listed in a cell: one after the other.
        const items = parts(node).filter((item) => item !== SPACE);
        if (items.length > 6 || items.some((item) => item.role !== 'listitem')) return null;
        const said = items.map((item) =>
          cellLine(parts(item).filter((part) => part.role !== 'ListMarker')),
        );
        if (said.some((item) => item === null)) return null;
        out.push(said.join('; '));
      } else if (ACTIONABLE.has(node.role) || ENTRY.has(node.role)) {
        const said = brief(node);
        if (said === null) return null;
        out.push(said);
      } else if (node !== SPACE && clicks(node)) {
        // Something to click in a cell (an icon, a few words): written as a link is, the row kept whole.
        const kids = parts(node).filter((child) => child !== SPACE);
        const inner = kids.length ? run(parts(node), true) : null;
        if (kids.length && (!inner || inner.links)) return null;
        const words = (inner && clean(inner.plain)) || hintOf(node);
        const made = words ? ref(node) : null;
        if (made) out.push(`[${cut(words, 80)}](${made})`);
      } else return null;
    }
    return clean(out.join(' '));
  }
  // A table row on one line. A row is read the same way whatever holds its cells: pages wrap the cells of a
  // row in a link, or in a `div` listened to for clicks, and a row written one cell a line among rows of one
  // line each is a row missed. What wraps the cells says where it is clicked: on the row (`rowMark`) when it
  // holds them all, after the last of its cells when it holds some.
  let rowWhole = '';
  let rowMark = '';
  const holdsCells = (node) =>
    !TABLES.has(node.role) &&
    parts(node).some((child) => child !== SPACE && (CELLS.has(child.role) || holdsCells(child)));
  function rowLine(cells, places) {
    rowMark = '';
    const shown = [];
    const whole = [];
    // Words in a row that are no cell (a row's number written by the style sheet) stand as one.
    const wordsOf = (cell) => {
      if (cell.role === 'StaticText') return clean(cell.name);
      const piece = isGroup(cell) ? run(parts(cell), true) : null;
      return piece && !piece.links ? clean(piece.plain) : null;
    };
    const loose = (cell) => !CELLS.has(cell.role) && wordsOf(cell) !== null;
    // The row's parts with what wraps cells read through, and what of that is clicked with the cells it holds.
    const flat = [];
    const wraps = [];
    const gather = (nodes, outer) => {
      for (const node of nodes) {
        if (node === SPACE) continue;
        if (CELLS.has(node.role) || loose(node) || !holdsCells(node)) {
          flat.push(node);
          for (const wrap of outer) wrap.cells.add(node);
          continue;
        }
        const acted = ACTIONABLE.has(node.role) || clicks(node);
        const here = acted ? [...outer, { node, cells: new Set() }] : outer;
        if (acted) wraps.push(here[here.length - 1]);
        gather(parts(node), here);
      }
    };
    gather(cells, []);
    if (places && flat.some((cell) => !CELLS.has(cell.role) && !loose(cell))) return null;
    let list = flat;
    if (places) {
      const lead = [];
      for (const cell of flat) {
        if (!loose(cell)) break;
        lead.push(cell);
      }
      list = [...lead, ...places];
    }
    const held = list.filter((cell) => !loose(cell));
    const after = new Map();
    for (const wrap of wraps) {
      const made = ref(wrap.node);
      const mark = `${made ? ` [${made}]` : ''}${states(wrap.node, true)}`;
      if (!mark) continue;
      if (held.every((cell) => wrap.cells.has(cell))) rowMark += mark;
      else {
        const last = list.findLastIndex((cell) => wrap.cells.has(cell));
        if (last >= 0) after.set(last, (after.get(last) ?? '') + mark);
      }
    }
    for (const [index, cell] of list.entries()) {
      if (loose(cell)) {
        const words = cut(wordsOf(cell), 240);
        shown.push(words);
        whole.push(words);
        continue;
      }
      // Something in a row that is no cell (a button beside the cells) is read as a cell is.
      const line = cellLine(CELLS.has(cell.role) ? parts(cell) : [cell]);
      if (line === null) return null;
      let text = cut(line, 240);
      let all = cut(line, 4000);
      // A cell of a grid is acted on; a column's heading when it is clicked (to sort by it).
      let mark = '';
      if (cell.role === 'gridcell' || (cell.role === 'columnheader' && clicks(cell))) {
        const made = ref(cell);
        if (made) mark += ` [${made}]`;
        mark += states(cell, true);
      } else if (cell.sort) mark += ` [sorted ${cell.sort}]`;
      mark += after.get(index) ?? '';
      text += mark;
      all += mark;
      shown.push(text);
      whole.push(all);
    }
    // Cells with nothing in them at the end of a row say nothing.
    while (shown.length > 1 && !shown[shown.length - 1]) {
      shown.pop();
      whole.pop();
    }
    // The row with its cells whole, where one was cut short: what find gives, and a page with room to spare.
    rowWhole = whole.join(' | ');
    return shown.length ? shown.join(' | ') : null;
  }

  // The words of an item that are no control's: read past what can be acted on.
  const wordsBeside = (node) => {
    const out = [];
    let size = 0;
    const gather = (item) => {
      if (item === SPACE || size > 100) return;
      if (item.role === 'StaticText') {
        const words = clean(item.name);
        if (words) {
          out.push(words);
          size += words.length;
        }
        return;
      }
      if (ACTIONABLE.has(item.role) || item.role === 'LabelText' || clicks(item)) return;
      for (const child of item.children ?? []) gather(child);
    };
    for (const child of node.children ?? []) gather(child);
    return cut(out.join(' '), 100);
  };

  function block(node, depth) {
    let children = parts(node);
    // The link a heading carries to itself ("Permalink: Install", "#") says nothing of the page.
    if (node.role === 'heading' && children.length > 1)
      children = children.filter(
        (child) => child === SPACE || child.role !== 'link' || !SELF_LINK.test(clean(child.name)),
      );
    const plainBox = !node.role || node.role === 'generic' || DISSOLVED.has(node.role);
    // Text written line by line (a `pre`): called code, which it mostly is, and pointed at to be read exactly.
    const role = node.pre
      ? 'code'
      : plainBox
        ? clicks(node)
          ? 'clickable'
          : node.value !== undefined
            ? 'editable'
            : node.role || 'element'
        : node.role;
    if (role === 'row') {
      const line = spoken(() => rowLine(children, spans.get(node)));
      // A row of nothing (a spacer) says nothing.
      if (line !== null && !line.replace(/[\s|]/g, '')) return;
      if (line !== null)
        return void push(
          depth,
          `- row${rowMark}: ${line}`,
          hasRef(rowMark + line),
          '',
          `- row${rowMark}: ${rowWhole}`,
          {
            role,
            // The row that names the columns.
            head: children.every((cell) => cell === SPACE || cell.role === 'columnheader'),
          },
        );
    }
    const entry = ENTRY.has(role) || role === 'editable';
    const said = children.some((child) => child !== SPACE);
    // A field says its value, not its children, which are that value again.
    const acted = ACTIONABLE.has(role) || role === 'clickable';
    const reads = () => run(children, LEAVES.has(role) || role === 'clickable');
    const content =
      (entry && node.value !== undefined) || COMPOSED.has(role)
        ? EMPTY
        : said
          ? acted
            ? spoken(reads)
            : reads()
          : EMPTY;
    const text = content ? shorten(content) : '';
    const plain = content ? clean(content.plain) : '';
    let name = clean(node.name);
    if ((NAMED_BY_CONTENT.has(role) || role === 'clickable') && (said || !name)) name = '';
    if (role === 'clickable' && !name && !plain) name = hintOf(node);
    // A heading is what it reads: a name made of that and more (the label of a link in it) says it twice.
    if (role === 'heading' && plain && name !== plain) name = content.links ? '' : plain;
    const sameAsName = !!name && (plain === name || !plain);
    const linked = !!content && content.links > 0;
    // A frame is called that, and says where its page is from.
    let line = `- ${role === 'Iframe' ? 'frame' : role}`;
    // The content is said in place of a name that only repeats it, where the content has more: its links.
    if (name && !(sameAsName && linked)) line += ` ${JSON.stringify(cut(name, 160))}`;
    // Named by nothing (an icon alone): what its markup calls it tells it from the next one.
    else if (!name && !plain && node.mark) line += ` (unnamed: ${cut(clean(node.mark), 60)})`;
    let actionable = false;
    let made = null;
    if (ACTIONABLE.has(role) || entry || clicks(node)) {
      made = ref(node);
      if (made) {
        line += ` [${made}]`;
        actionable = true;
      }
    } else if ((PLACES.has(role) || node.pre) && (name || plain || role !== 'heading')) {
      made = ref(node);
      if (made) line += ` [${made}]`;
    }
    line += states(node);
    if (role === 'Iframe' && /^https?:/.test(node.frameUrl ?? ''))
      line += ` (${cut(node.frameUrl.replace(/[?#].*$/, ''), 90)})`;
    const opensModal = !!node.modal && modal === null;
    if (opensModal) modal = { name: name || role, from: entries.length, to: entries.length };
    const value = node.value ?? node.valuetext;
    if (value !== undefined && value !== '' && clean(value) !== name && clean(value) !== plain)
      line += ` value=${JSON.stringify(cut(clean(value), 200))}`;
    // The list of a `select` is chosen from by select(): its choices are said on its line, not one a line.
    const popup = (node.children ?? []).find((child) => child.role === 'MenuListPopup');
    if (role === 'combobox' && popup) {
      // The options, through whatever groups them.
      const choices = [];
      const gather = (parent) => {
        for (const child of parent.children ?? [])
          if (child.role === 'option' || child.role === 'menuitem') {
            if (clean(child.name)) choices.push(clean(child.name));
          } else gather(child);
      };
      gather(popup);
      let listed = '';
      let count = 0;
      for (const choice of choices) {
        if (count >= 8 || listed.length > 140) break;
        listed += `${count ? ', ' : ''}${JSON.stringify(cut(choice, 40))}`;
        count += 1;
      }
      if (count)
        line += ` options: ${listed}${choices.length > count ? `, … (${choices.length} in all)` : ''}`;
      return void push(depth, line, actionable, '', undefined, made ? { ref: made } : undefined);
    }
    if (node.description && clean(node.description) !== name)
      line += ` (${cut(clean(node.description), 120)})`;
    if (role === 'link' && node.url && urls) line += ` -> ${shortUrl(node.url, origin)}`;
    const heading = role === 'heading' ? name || plain : '';
    // Nothing of its own to say: worth a line only for what it holds.
    // (The reference of a place is not something to say by itself.)
    const bare =
      !name &&
      !actionable &&
      !SHOWN_EMPTY.has(role) &&
      line === (made ? `- ${role} [${made}]` : `- ${role}`);
    if (content) {
      // Nothing to say; or something to click with no name and no words, which nothing here tells apart (a
      // picture of the page does).
      if ((bare || (role === 'clickable' && !name)) && !text) return;
      // One line of text within: said on the block's own line, unless the name says it already.
      const said = text && !(sameAsName && !linked);
      const more = {
        role,
        ...(made ? { ref: made } : {}),
        ...(heading ? { level: Number(node.level) || 6 } : {}),
      };
      push(
        depth,
        said ? `${line}: ${text}` : line,
        actionable || linked || !!heading,
        heading,
        said ? `${line}: ${tidy(content.marked)}` : undefined,
        more,
      );
      if (opensModal) modal.to = entries.length;
      return;
    }
    const at = entries.length;
    push(depth, line, actionable || !!heading, heading, undefined, {
      role,
      ...(made ? { ref: made } : {}),
      ...(heading ? { level: Number(node.level) || 6 } : {}),
    });
    // A control with a name is that name; what is inside is shown only where it can be acted on by itself.
    // (A frame is another page: what it holds is always shown.)
    if (COMPOSED.has(role)) return;
    if (ACTIONABLE.has(role) && role !== 'Iframe' && name && !actsWithin(node)) return;
    body(children, depth + 1, name);
    if (opensModal) modal.to = entries.length;
    // Among what can be acted on, an item of a list says its few words too: its control is one of many
    // called the same ("Done", "Delete"), and the words tell which.
    const told =
      interactive && role === 'listitem' && bare && entries.length > at + 1
        ? wordsBeside(node)
        : '';
    if (told) entries[at].text = `${line}: ${told}`;
    // A container that turned out to hold nothing says nothing; nor does something to click that has no name
    // and no words: nothing tells what it is (a picture of the page does).
    if (entries.length === at + 1 && (bare || (role === 'clickable' && !name))) entries.pop();
    // A wrapper around one thing is that thing: a list item that holds a paragraph is its words, one that
    // holds a button is the button.
    else if (entries.length === at + 2 && bare && !made && !told) {
      const only = entries.pop();
      entries.pop();
      const words = /^- (?:paragraph|text): /.exec(only.text);
      if (words && role !== 'generic' && role !== 'group')
        entries.push({
          ...only,
          depth,
          text: `- ${role}: ${only.text.slice(words[0].length)}`,
          ...(only.full ? { full: `- ${role}: ${only.full.slice(words[0].length)}` } : {}),
        });
      else entries.push({ ...only, depth });
    }
  }

  if (root) {
    // The page itself is the first node: its name is the title, given apart.
    if (root.role === 'RootWebArea' || root.role === 'WebArea' || isGroup(root) || dissolves(root))
      body(parts(root), 0);
    else body([root], 0);
  }

  // A dialog that is open is what there is to act on: it is said first, whatever part of the page it is in.
  let ordered = entries;
  if (modal && modal.to > modal.from) {
    const base = entries[modal.from].depth;
    ordered = [
      ...entries
        .slice(modal.from, modal.to)
        .map((entry) => ({ ...entry, depth: entry.depth - base, inModal: true })),
      ...entries.slice(0, modal.from),
      ...entries.slice(modal.to),
    ];
  }
  // Runs of short pieces of text one under the other (the labels of a chart, a row of tags) read as one line.
  let shown = [];
  const short = (entry) =>
    entry.text.startsWith('- text: ') && entry.text.length <= 48 && !entry.full;
  for (let index = 0; index < ordered.length;) {
    let end = index;
    while (
      end < ordered.length &&
      short(ordered[end]) &&
      ordered[end].depth === ordered[index].depth
    )
      end += 1;
    if (end - index < 3) {
      shown.push(ordered[index]);
      index += 1;
      continue;
    }
    let text = '';
    let kept = false;
    const flush = () => {
      if (text)
        shown.push({ depth: ordered[index].depth, text: `- text: ${text}`, kept, heading: '' });
      text = '';
      kept = false;
    };
    for (let at = index; at < end; at += 1) {
      const piece = ordered[at].text.slice(8);
      if (text.length + piece.length > 400) flush();
      text += `${text ? ' · ' : ''}${piece}`;
      kept ||= ordered[at].kept;
    }
    flush();
    index = end;
  }
  let byParts = false;
  if (outline) {
    // The headings of the page: those of a dialog that is open over it are the dialog's, said with it.
    const headings = shown.filter((entry) => entry.heading && !entry.inModal);
    const laid = headings.length < 2 ? pageParts(shown) : [];
    byParts = laid.some((entry) => !entry.heading);
    shown = byParts
      ? laid
      : headings.map((entry) => ({
          ...entry,
          depth: Math.max(0, (entry.level ?? 1) - 1),
          text: `- ${JSON.stringify(cut(entry.heading, 120))}${entry.ref ? ` [${entry.ref}]` : ''}`,
          full: undefined,
        }));
  } else if (interactive) {
    // What can be acted on, and what it is under. Over the lines as shown: an open dialog has been moved to the
    // front and short lines merged, so an index into `entries` is not one into `shown`.
    const keep = new Array(shown.length).fill(false);
    const path = [];
    shown.forEach((entry, index) => {
      path.length = entry.depth;
      path[entry.depth] = index;
      if (entry.kept)
        for (let depth = 0; depth <= entry.depth; depth += 1)
          if (path[depth] !== undefined) keep[path[depth]] = true;
    });
    shown = shown.filter((_entry, index) => keep[index]);
  }
  return {
    ...layOut(shown, budget),
    refs,
    all: shown,
    modal: modal?.name ?? null,
    byParts,
  };
}

// The parts of a page that has no headings to go by (an application, a dashboard): its landmarks and named
// regions, tab lists with their tabs, trees with their first level, tables with the row that names their
// columns, dialogs and forms, each a line with its reference, under the part it is in.
const PARTS = new Set([
  'main',
  'navigation',
  'banner',
  'contentinfo',
  'complementary',
  'region',
  'search',
  'form',
  'dialog',
  'alertdialog',
  'tablist',
  'tree',
  'table',
  'grid',
  'treegrid',
]);
// What of a part is said with it: its tabs, the first level of its items, its first row where that names
// the columns.
const ITEMS = { tablist: 'tab', tree: 'treeitem', table: 'row', grid: 'row', treegrid: 'row' };
function pageParts(all) {
  const out = [];
  // The parts the line is in: { depth, role, at: the depth of the items said with it, headed: its first row
  // was seen }.
  const open = [];
  for (const entry of all) {
    while (open.length && open.at(-1).depth >= entry.depth) open.pop();
    const line = { ...entry, depth: open.length, text: cut(entry.text, 160), full: undefined };
    const inside = open.at(-1);
    if (PARTS.has(entry.role) || entry.heading) {
      out.push(line);
      open.push({ depth: entry.depth, role: entry.role, at: null });
    } else if (inside && entry.role && ITEMS[inside.role] === entry.role) {
      // The first item found is of the first level; those level with it are too.
      inside.at ??= entry.depth;
      if (entry.depth !== inside.at) continue;
      if (entry.role === 'row') {
        // Only the first row, and only where it names the columns.
        if (entry.head && !inside.headed) out.push(line);
        inside.headed = true;
      } else out.push(line);
    }
  }
  return out;
}

// Lines of a snapshot as text within `budget` characters; what does not fit is counted, and its headings named.
export function layOut(shown, budget = 14_000) {
  const lines = [];
  let used = 0;
  let dropped = 0;
  let headings = 0;
  const below = [];
  let cutShort = -1;
  for (const entry of shown) {
    const line = `${'  '.repeat(entry.depth)}${entry.text}`;
    if (!dropped && used + line.length + 1 <= budget) {
      lines.push(line);
      used += line.length + 1;
      continue;
    }
    // A long line where there is room for a good part of it is cut to the room, not left out: a paragraph
    // read by itself with a limit would otherwise be nothing at all.
    const room = budget - used - 1;
    if (!dropped && cutShort < 0 && room >= 200) {
      const whole = `${'  '.repeat(entry.depth)}${entry.full ?? entry.text}`;
      let kept = whole.slice(0, room - 50);
      const space = kept.lastIndexOf(' ');
      if (space > kept.length / 2) kept = kept.slice(0, space);
      lines.push(`${kept}… (+${whole.length - kept.length} characters: find reads them)`);
      cutShort = lines.length - 1;
      used = budget;
      continue;
    }
    dropped += 1;
    if (!entry.heading) continue;
    headings += 1;
    if (below.length < 12) below.push(cut(entry.heading, 60));
  }
  // What room is left goes to the lines that were cut short, from the top: a page or a part that fits whole is
  // given whole.
  let room = budget - used;
  for (let index = 0; index < lines.length && room > 0; index += 1) {
    const entry = shown[index];
    if (!entry.full || index === cutShort) continue;
    const more = entry.full.length - entry.text.length;
    if (more <= 0 || more > room) continue;
    lines[index] = `${'  '.repeat(entry.depth)}${entry.full}`;
    room -= more;
  }
  return { text: lines.join('\n'), lines: lines.length, dropped, below, headings };
}

// The part of a page a heading stands for: from the heading to the next one of its level or above. Null when
// `ref` is not a heading of this snapshot.
export function sectionOf(all, ref) {
  const from = all.findIndex((entry) => entry.heading && entry.ref === ref);
  if (from < 0) return null;
  const level = all[from].level ?? 6;
  let to = from + 1;
  while (to < all.length && !(all[to].heading && (all[to].level ?? 6) <= level)) to += 1;
  // The container the next heading is in opens before that heading does: it is not of this section.
  while (to > from + 1 && all[to - 1].depth < all[from].depth) to -= 1;
  // Each line as deep as the lines it is inside of that are in the section: a heading nested deeper than what
  // follows it (in a banner, before the main part) starts the section at the top, and what is under it stays
  // under it.
  const open = [];
  return all.slice(from, to).map((entry) => {
    while (open.length && open.at(-1) >= entry.depth) open.pop();
    open.push(entry.depth);
    return { ...entry, depth: open.length - 1 };
  });
}

// Lines of a rendered snapshot (`all` above) that say `query` (words, or a /regular expression/), each under
// the lines it is inside of, so that what is found is known for what it is.
// `context`: the lines after each one found that are given with it. Unless said, two after a short line
// (a label, a heading: what it is the label of stands on the next line) and none after a long one.
// What a line reads as, without the marks of its links and references: words that run across a link are found.
const plainOf = (line) => line.replace(/\[([^\]]*)\]\(e\d+\)/g, '$1').replace(/ \[e\d+\]/g, '');
// The line without its references, which are this tool's and not the page's: a number looked for is not
// found in them.
const sansRefs = (line) => line.replace(/\]\(e\d+\)/g, ']').replace(/ \[e\d+\]/g, '');

// The regular expression a query is, where it is one: written /…/ with flags that are flags, and compiling.
// Anything else (an address such as /api/v1/users, a pattern that does not compile) is words to look for.
export function patternOf(query) {
  const written = /^\/(.+)\/([a-z]*)$/.exec(String(query ?? '').trim());
  if (!written) return null;
  try {
    return new RegExp(written[1], written[2]);
  } catch {
    return null;
  }
}

export function findInSnapshot(all, query, { limit = 20, from = 1, context, budget = 7000 } = {}) {
  const source = String(query ?? '').trim();
  if (!source) return { text: '', found: 0, shown: 0 };
  const pattern = patternOf(source);
  let test;
  if (pattern) {
    // `g` and `y` make a test start where the last one ended: each line is tested from its start.
    const matches = (text) => {
      pattern.lastIndex = 0;
      return pattern.test(text);
    };
    test = (text) => matches(sansRefs(text)) || matches(plainOf(text));
  } else {
    const wanted = source.toLowerCase().replace(/\s+/g, ' ');
    test = (text) => {
      const lower = text.toLowerCase();
      return sansRefs(lower).includes(wanted) || plainOf(lower).includes(wanted);
    };
  }
  const show = new Array(all.length).fill(false);
  const hit = new Array(all.length).fill(false);
  // A long line is given around what was found in it.
  const around = (text) => {
    if (text.length <= 1500) return text;
    const at = pattern
      ? Math.max(0, text.search(pattern))
      : Math.max(0, text.toLowerCase().indexOf(source.toLowerCase()));
    const start = Math.max(0, at - 400);
    const to = Math.min(text.length, at + 1000);
    return `${start ? `(${start} characters before) …` : ''}${text.slice(start, to)}${to < text.length ? `… (${text.length - to} characters more)` : ''}`;
  };
  const path = [];
  let found = 0;
  // The last line found that is shown, and what the lines shown come to: a result is no longer than a page.
  let shown = 0;
  let spent = 0;
  let full = false;
  // The heading each line stands under: on a long document that, not the parts it is nested in, says where.
  let heading = -1;
  const after = new Array(all.length).fill(false);
  all.forEach((entry, index) => {
    path.length = entry.depth;
    path[entry.depth] = index;
    if (entry.heading && /^- heading\b/.test(entry.text)) heading = index;
    if (!test(entry.full ?? entry.text)) return;
    found += 1;
    if (found < from || found >= from + limit || full) return;
    if (spent > budget && shown >= from) return void (full = true);
    shown = found;
    spent += Math.min(1500, (entry.full ?? entry.text).length) + entry.depth * 2;
    hit[index] = true;
    if (heading >= 0 && heading !== index) show[heading] = true;
    // Under what it is in: the parts that have a name or a reference. A bare "- list" above it says nothing.
    for (let depth = 0; depth <= entry.depth; depth += 1)
      if (depth === entry.depth || !/^- \w+$/.test(all[path[depth]].text)) show[path[depth]] = true;
    const more = context ?? ((entry.full ?? entry.text).length <= 100 ? 2 : 0);
    for (let next = index + 1; next <= index + more && next < all.length; next += 1) {
      if (all[next].depth < entry.depth) break;
      show[next] = true;
      after[next] = true;
      spent += Math.min(400, all[next].text.length);
    }
  });
  const lines = [];
  let gap = false;
  all.forEach((entry, index) => {
    if (!show[index]) return void (gap = true);
    if (gap && lines.length) lines.push(`${'  '.repeat(entry.depth)}…`);
    gap = false;
    lines.push(
      `${'  '.repeat(entry.depth)}${hit[index] ? around(entry.full ?? entry.text) : cut(entry.text, after[index] ? 400 : 160)}`,
    );
  });
  return { text: lines.join('\n'), found, shown: shown || Math.min(found, from + limit - 1) };
}

// What changed between two rendered snapshots of the same page, as lines under the unchanged lines they are
// inside of: `+` what is new, `~` what is there still but reads differently now, `-` what is gone. Where the
// focus sits is not a change. Null when too much changed for this to be shorter than the page.
export function diffSnapshots(before, after, { limit = 60 } = {}) {
  // An element drawn again (a list filtered, a row re-made) is the same line under a new reference: not a
  // change of the page, and told apart from one.
  const said = (entry) =>
    `${'  '.repeat(entry.depth)}${entry.text
      .replaceAll(' [focused]', '')
      .replace(/\[e\d+\]/g, '[e]')
      .replace(/\]\(e\d+/g, '](e')}`;
  const refsOf = (text) => text.match(/(?<=\[|\]\()e\d+(?=[\] )])/g) ?? [];
  const renumbered = [];
  const same = (was, now) => {
    if (was.text === now.text) return;
    const old = refsOf(was.text);
    const fresh = refsOf(now.text);
    old.forEach((ref, at) => {
      if (fresh[at] && fresh[at] !== ref)
        renumbered.push({ was: ref, now: fresh[at], text: now.text });
    });
  };
  const a = before.map(said);
  const b = after.map(said);
  if (a.length > 4000 || b.length > 4000) return null;
  // Pages mostly change in the middle: the ends that are the same are set aside first.
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) {
    same(before[head], after[head]);
    head += 1;
  }
  let tail = 0;
  while (
    tail < a.length - head &&
    tail < b.length - head &&
    a[a.length - 1 - tail] === b[b.length - 1 - tail]
  ) {
    same(before[a.length - 1 - tail], after[b.length - 1 - tail]);
    tail += 1;
  }
  const x = a.slice(head, a.length - tail);
  const y = b.slice(head, b.length - tail);
  if (!x.length && !y.length) return { text: '', changed: 0, renumbered };
  if (x.length * y.length > 4_000_000) return null;
  // The longest run of lines both have, in order.
  const table = Array.from({ length: x.length + 1 }, () => new Uint16Array(y.length + 1));
  for (let i = x.length - 1; i >= 0; i -= 1)
    for (let j = y.length - 1; j >= 0; j -= 1)
      table[i][j] =
        x[i] === y[j] ? table[i + 1][j + 1] + 1 : Math.max(table[i + 1][j], table[i][j + 1]);
  // Runs of change between lines that stayed: what went and what came, and where in the new page.
  const hunks = [];
  let hunk = null;
  let i = 0;
  let j = 0;
  while (i < x.length || j < y.length) {
    if (i < x.length && j < y.length && x[i] === y[j]) {
      same(before[head + i], after[head + j]);
      hunk = null;
      i += 1;
      j += 1;
      continue;
    }
    if (!hunk) hunks.push((hunk = { at: head + j, gone: [], came: [] }));
    if (j < y.length && (i === x.length || table[i][j + 1] >= table[i + 1][j])) {
      hunk.came.push(after[head + j]);
      j += 1;
    } else {
      hunk.gone.push(before[head + i]);
      i += 1;
    }
  }
  // The same element before and after: by its reference, or by what it is and is called.
  const keyOf = (entry) =>
    `${entry.depth}:${/\[(e\d+)\]/.exec(entry.text)?.[1] ?? entry.text.replace(/ \[[^\]]*\]| value="(?:[^"\\]|\\.)*"|: .*$/g, '')}`;
  const lines = [];
  const context = new Set();
  let changed = 0;
  for (const { at, gone, came } of hunks) {
    const left = new Map();
    for (const entry of gone) left.set(keyOf(entry), [...(left.get(keyOf(entry)) ?? []), entry]);
    const out = [];
    for (const entry of came) {
      const was = left.get(keyOf(entry))?.shift();
      out.push({ sign: was ? '~' : '+', entry });
    }
    const lost = gone.filter((entry) => left.get(keyOf(entry))?.includes(entry));
    lost.slice(0, lost.length > 6 ? 4 : 6).forEach((entry) => out.push({ sign: '-', entry }));
    if (lost.length > 6)
      out.push({
        sign: '-',
        entry: { depth: lost[4].depth, text: `… and ${lost.length - 4} more lines gone` },
      });
    // The unchanged lines the change is inside of, once.
    const first = out[0]?.entry;
    if (!first) continue;
    const parents = [];
    let depth = first.depth;
    for (let index = Math.min(at, after.length) - 1; index >= 0 && depth > 0; index -= 1) {
      if (after[index].depth < depth) {
        depth = after[index].depth;
        parents.unshift(index);
      }
    }
    for (const index of parents) {
      if (context.has(index)) continue;
      context.add(index);
      lines.push(`  ${'  '.repeat(after[index].depth)}${cut(after[index].text, 160)}`);
    }
    came.forEach((_entry, offset) => context.add(at + offset));
    for (const { sign, entry } of out) {
      changed += 1;
      lines.push(`${sign} ${'  '.repeat(entry.depth)}${cut(entry.text, 400)}`);
    }
  }
  if (changed > limit) return null;
  return { text: lines.join('\n'), changed, renumbered };
}
