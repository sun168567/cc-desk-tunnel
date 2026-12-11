// What the conversation's find looks for, and where. Matching is on the text as drawn, so the words a reader sees
// are what is found, also across inline Markdown formatting; separate paragraphs, cells and lines of a list do not
// join into one match. The DOM part marks matches with Ranges, which highlight without changing React's DOM.

// What a piece of the conversation is, as marked by `data-search-content` on what draws it. Plans and the run's
// own notices go with Claude's replies: they are read among them.
export type FindKind = 'user' | 'assistant' | 'thinking' | 'toolInput' | 'toolOutput';
export const findKinds: FindKind[] = ['user', 'assistant', 'thinking', 'toolInput', 'toolOutput'];
// The conversation itself; what Claude did along the way is added by choice.
export const defaultScope: FindKind[] = ['user', 'assistant'];
export type FindOptions = { caseSensitive: boolean; wholeWord: boolean; regexp: boolean };

// More would be slow to draw and nobody steps through them.
export const MATCH_LIMIT = 5000;

// A word character of a language that puts spaces between its words. Chinese and Japanese do not, so a whole word
// cannot be told there: a Han, Hiragana or Katakana character is taken as a word of its own, and so is bounded on
// either side. "中文" is found whole in "测试中文内容", "API" in "调用API接口", but "PI" not in "API".
const word = String.raw`(?![\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}])[\p{L}\p{N}\p{M}_]`;
// A place between two characters that are not both such word characters.
const edge = `(?:(?<!${word})|(?!${word}))`;

// The pattern for a query, or why it cannot be one (a regular expression as written may be broken). Flags: g, u;
// i unless case matters; m so that ^ and $ hold at each line of a block, as in an editor.
export function findPattern(
  query: string,
  options: FindOptions,
): { pattern: RegExp } | { error: string } | null {
  if (!query) return null;
  const source = options.regexp ? query : query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const flags = `gmu${options.caseSensitive ? '' : 'i'}`;
  try {
    // Checked on its own first, so that an error names the query, not the edges put around it.
    new RegExp(source, flags);
    return {
      pattern: new RegExp(options.wholeWord ? `${edge}(?:${source})${edge}` : source, flags),
    };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

// Where the pattern matches in a text, as [start, end) pairs; a match of nothing (^, a*) is not one.
export function matchSpans(text: string, pattern: RegExp, limit = MATCH_LIMIT): [number, number][] {
  const spans: [number, number][] = [];
  pattern.lastIndex = 0;
  for (let match = pattern.exec(text); match; match = pattern.exec(text)) {
    if (!match[0]) {
      // Past the character, not the code unit: in Unicode mode a pair of surrogates is one.
      pattern.lastIndex += (text.codePointAt(pattern.lastIndex) ?? 0) > 0xffff ? 2 : 1;
      if (pattern.lastIndex > text.length) break;
      continue;
    }
    spans.push([match.index, match.index + match[0].length]);
    if (spans.length >= limit) break;
  }
  return spans;
}

// Markdown as written is not quite the text drawn: `**a** b` reads "a b". Without its emphasis and code marks it is
// close enough to tell whether a folded step could hold a match, before it is drawn to be searched.
const marks = /[*_`~]/g;
// Asked again at every drawing of the conversation, for the same texts: kept for as long as the pattern is.
const known = new WeakMap<RegExp, Map<string, boolean>>();
export function mayMatch(text: string, pattern: RegExp) {
  let answers = known.get(pattern);
  if (!answers) known.set(pattern, (answers = new Map()));
  let answer = answers.get(text);
  if (answer === undefined) {
    const plain = text.replace(marks, '');
    answer =
      matchSpans(text, pattern, 1).length > 0 ||
      (plain !== text && matchSpans(plain, pattern, 1).length > 0);
    // Text that grows as it streams leaves every length it had.
    if (answers.size > 4000) answers.clear();
    answers.set(text, answer);
  }
  return answer;
}

// What a find looks for, given to what is drawn of the conversation.
export type FindTarget = { pattern: RegExp; scope: ReadonlySet<FindKind> };
// Whether a fold holding these pieces opens for a find: one of them is of a kind searched and could match. A fold
// with nothing to find stays as the reader left it, and is not drawn.
export function reveals(
  parts: readonly (readonly [FindKind, string | undefined])[],
  find: FindTarget | null,
) {
  return (
    !!find &&
    parts.some(([kind, text]) => find.scope.has(kind) && !!text && mayMatch(text, find.pattern))
  );
}
// The marked pieces of the kinds searched.
export const scopeSelector = (scope: Iterable<FindKind>) =>
  [...scope].map((kind) => `[data-search-content="${kind}"]`).join(', ');

// The matches in a block whose text is in pieces (its text nodes, split by inline formatting), each as the piece and
// offset it starts at and the piece and offset it ends at.
export type PieceSpan = { from: [number, number]; to: [number, number]; at: number };
export function pieceSpans(pieces: string[], pattern: RegExp, limit = MATCH_LIMIT): PieceSpan[] {
  const starts: number[] = [];
  let text = '';
  for (const piece of pieces) {
    starts.push(text.length);
    text += piece;
  }
  // The last piece starting at or before an offset: the piece it falls in, or the end of the one before.
  const pieceAt = (offset: number, ending: boolean) => {
    let low = 0;
    let high = pieces.length - 1;
    while (low < high) {
      const middle = (low + high + 1) >> 1;
      if (ending ? starts[middle] < offset : starts[middle] <= offset) low = middle;
      else high = middle - 1;
    }
    return low;
  };
  return matchSpans(text, pattern, limit).map(([start, end]) => {
    const first = pieceAt(start, false);
    const last = pieceAt(end, true);
    return { from: [first, start - starts[first]], to: [last, end - starts[last]], at: start };
  });
}

export type BlockMatch = { range: Range; at: number };
const lineBlocks = 'p, li, pre, td, th, h1, h2, h3, h4, h5, h6, blockquote, dt, dd';
// Text that is there but not read: a button's label, a formula's copy for screen readers.
const unread = 'button, [data-search-ignore], .katex-mathml';

// The matches in one marked piece of the conversation.
export function blockMatches(content: HTMLElement, pattern: RegExp, limit = MATCH_LIMIT) {
  const found: BlockMatch[] = [];
  const walker = document.createTreeWalker(content, NodeFilter.SHOW_TEXT, {
    acceptNode: (node) =>
      node.parentElement?.closest(unread) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT,
  });
  let line: Element | null = null;
  let nodes: Text[] = [];
  // Offsets count through the whole block, for a match to be known again after it is searched anew.
  let before = 0;
  let base = 0;
  const collect = () => {
    if (nodes.length && found.length < limit)
      for (const span of pieceSpans(
        nodes.map((node) => node.data),
        pattern,
        limit - found.length,
      )) {
        const range = document.createRange();
        range.setStart(nodes[span.from[0]], span.from[1]);
        range.setEnd(nodes[span.to[0]], span.to[1]);
        found.push({ range, at: base + span.at });
      }
    nodes = [];
    base = before;
  };
  while (walker.nextNode()) {
    const node = walker.currentNode as Text;
    const block = node.parentElement?.closest(lineBlocks) ?? content;
    if (block !== line) {
      collect();
      line = block;
    }
    nodes.push(node);
    before += node.length;
  }
  collect();
  return found;
}

// Brings a match into view: within every box between it and the conversation that scrolls on its own (a command's
// output, a long thought, a wide table), innermost first, then the conversation itself. A box scrolls only when the
// match is outside it, and puts it in the middle; the conversation also when it is near an edge.
export function reveal(range: Range, scroller: HTMLElement) {
  const boxes: HTMLElement[] = [];
  for (
    let element = range.startContainer.parentElement;
    element && element !== scroller && scroller.contains(element);
    element = element.parentElement
  ) {
    const style = getComputedStyle(element);
    const scrolls = (overflow: string) => overflow === 'auto' || overflow === 'scroll';
    if (
      (scrolls(style.overflowY) && element.scrollHeight > element.clientHeight) ||
      (scrolls(style.overflowX) && element.scrollWidth > element.clientWidth)
    )
      boxes.push(element);
  }
  boxes.push(scroller);
  for (const box of boxes) {
    const match = range.getBoundingClientRect();
    const outer = box.getBoundingClientRect();
    const top = outer.top + box.clientTop;
    const left = outer.left + box.clientLeft;
    const height = box.clientHeight;
    const width = box.clientWidth;
    const margin = box === scroller ? height * 0.15 : 0;
    if (match.top < top + margin || match.bottom > top + height - margin)
      box.scrollTop += match.top - top - (height - match.height) / 2;
    if (match.left < left || match.right > left + width)
      box.scrollLeft += match.left - left - (width - match.width) / 2;
  }
}

// Whether a match is drawn where it can be seen: inside the window and every box that clips it.
export function inSight(range: Range) {
  const match = range.getBoundingClientRect();
  if (!match.width || !match.height) return false;
  let clip = { top: 0, left: 0, bottom: innerHeight, right: innerWidth };
  for (let element = range.startContainer.parentElement; element; element = element.parentElement) {
    const style = getComputedStyle(element);
    if (style.overflowX === 'visible' && style.overflowY === 'visible') continue;
    const outer = element.getBoundingClientRect();
    const top = outer.top + element.clientTop;
    const left = outer.left + element.clientLeft;
    clip = {
      top: Math.max(clip.top, top),
      left: Math.max(clip.left, left),
      bottom: Math.min(clip.bottom, top + element.clientHeight),
      right: Math.min(clip.right, left + element.clientWidth),
    };
  }
  return (
    match.top >= clip.top - 1 &&
    match.bottom <= clip.bottom + 1 &&
    match.left >= clip.left - 1 &&
    match.right <= clip.right + 1
  );
}
