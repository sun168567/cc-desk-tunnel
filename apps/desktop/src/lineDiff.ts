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

// How many lines a change takes out and puts in.
export function lineCounts(a: string, b: string) {
  // Two passages without a line end at their end differ by their lines alone.
  const ended = !!a && !!b && !a.endsWith('\n') && !b.endsWith('\n') ? '\n' : '';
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
