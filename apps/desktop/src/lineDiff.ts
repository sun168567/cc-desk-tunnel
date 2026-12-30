import { Change, diff, presentableDiff } from '@codemirror/merge';

// Compares two texts as Git does, line by line, and then word by word within the lines that changed. The editor's own
// comparison goes by character over the whole file: a file of some size with scattered changes takes it seconds, or
// is given up on and shown as changed throughout.

// Within a longer run of changed lines there is little to gain from telling words apart.
const WORDS_LIMIT = 4000;
// As many different lines as there are characters to stand for them, those of surrogate pairs left out.
const LINES_LIMIT = 0xf800;

const linesOf = (text: string) => text.match(/[^\n]*\n|[^\n]+$/g) ?? [];

// Where each line starts, and where the last one ends.
function startsOf(lines: readonly string[]) {
  const starts = [0];
  for (const line of lines) starts.push(starts.at(-1)! + line.length);
  return starts;
}

// The runs of lines that differ, as offsets of the two texts' lines; null when there are too many to tell.
function changedLines(before: readonly string[], after: readonly string[]) {
  // One character for each different line makes the comparison of lines one of two short strings.
  const codes = new Map<string, string>();
  const coded = (lines: readonly string[]) =>
    lines
      .map((line) => {
        let code = codes.get(line);
        if (code === undefined) {
          const next = codes.size;
          code = String.fromCharCode(next < 0xd800 ? next : next + 0x800);
          codes.set(line, code);
        }
        return code;
      })
      .join('');
  const [codedBefore, codedAfter] = [coded(before), coded(after)];
  return codes.size > LINES_LIMIT ? null : diff(codedBefore, codedAfter, { timeout: 500 });
}

// Two passages that both stop short of a line end differ by their lines alone.
const lineEnd = (a: string, b: string) =>
  a && b && !a.endsWith('\n') && !b.endsWith('\n') ? '\n' : '';

// How many lines a change takes out and puts in.
export function lineCounts(a: string, b: string) {
  const ended = lineEnd(a, b);
  const [before, after] = [linesOf(a + ended), linesOf(b + ended)];
  const changes = changedLines(before, after);
  if (!changes) return { removed: before.length, added: after.length };
  return changes.reduce(
    (sum, change) => ({
      removed: sum.removed + change.toA - change.fromA,
      added: sum.added + change.toB - change.fromB,
    }),
    { removed: 0, added: 0 },
  );
}

// Two passages as one, line by line: the lines that stay, those taken out and then those put in, each with its line
// end. `marks` are the words within it that changed, as offsets of its text.
export type DiffRow = {
  kind: 'same' | 'removed' | 'added';
  text: string;
  marks: [from: number, to: number][];
};
// Marks are for finding the few words that changed; of lines mostly written anew they would mark nearly all.
function wordsChanged(from: string, to: string): readonly Change[] {
  if (!from || !to || from.length + to.length > WORDS_LIMIT) return [];
  const words = presentableDiff(from, to);
  const taken = words.reduce((sum, part) => sum + part.toA - part.fromA, 0);
  const put = words.reduce((sum, part) => sum + part.toB - part.fromB, 0);
  return taken * 2 > from.length || put * 2 > to.length ? [] : words;
}
export function diffRows(a: string, b: string): DiffRow[] {
  const ended = lineEnd(a, b);
  const [before, after] = [linesOf(a + ended), linesOf(b + ended)];
  const rows: DiffRow[] = [];
  const put = (kind: DiffRow['kind'], lines: readonly string[], marks: DiffRow['marks'] = []) => {
    let start = 0;
    for (const text of lines) {
      const end = start + text.length;
      rows.push({
        kind,
        text,
        marks: marks.flatMap(([from, to]): DiffRow['marks'] =>
          from < end && to > start
            ? [[Math.max(from, start) - start, Math.min(to, end) - start]]
            : [],
        ),
      });
      start = end;
    }
  };
  let at = 0;
  for (const change of changedLines(before, after) ?? [
    new Change(0, before.length, 0, after.length),
  ]) {
    put('same', before.slice(at, change.fromA));
    const removed = before.slice(change.fromA, change.toA);
    const added = after.slice(change.fromB, change.toB);
    const [from, to] = [removed.join(''), added.join('')];
    const words = wordsChanged(from, to);
    put(
      'removed',
      removed,
      words.map((part) => [part.fromA, part.toA]),
    );
    put(
      'added',
      added,
      words.map((part) => [part.fromB, part.toB]),
    );
    at = change.toA;
  }
  put('same', before.slice(at));
  return rows;
}

export function lineDiff(a: string, b: string): readonly Change[] {
  const before = linesOf(a);
  const after = linesOf(b);
  const changes = changedLines(before, after);
  if (!changes) return diff(a, b, { scanLimit: 500 });
  const [startsA, startsB] = [startsOf(before), startsOf(after)];
  return changes.flatMap((change) => {
    const fromA = startsA[change.fromA]!;
    const toA = startsA[change.toA]!;
    const fromB = startsB[change.fromB]!;
    const toB = startsB[change.toB]!;
    if (fromA === toA || fromB === toB || toA - fromA + toB - fromB > WORDS_LIMIT)
      return new Change(fromA, toA, fromB, toB);
    return presentableDiff(a.slice(fromA, toA), b.slice(fromB, toB)).map(
      (part) =>
        new Change(part.fromA + fromA, part.toA + fromA, part.fromB + fromB, part.toB + fromB),
    );
  });
}
