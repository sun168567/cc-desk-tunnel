import { insideOf } from './paths.ts';

// What a call was asked to do, in the pieces a person reads: a command as it runs, the lines an edit changes, a file's
// text, and everything else by its name. All of the input is in them; nothing of it is judged or summed up here.
export type InputPart =
  // The heading of the call says it whole.
  | { kind: 'described'; text: string }
  | { kind: 'path'; text: string }
  | { kind: 'command' | 'content'; text: string }
  // `set`: what was set for this one of several edits.
  | { kind: 'edit'; before: string; after: string; set?: InputPart[] }
  // What Claude Code's own tools may be set to, said in words.
  | { kind: 'timeout'; ms: number }
  | { kind: 'background' }
  | { kind: 'replaceAll' }
  | { kind: 'field'; name: string; text: string };

const commands = ['Bash', 'PowerShell'];
// Tools of Claude Code's own that name one file.
const files = ['Read', 'Edit', 'MultiEdit', 'Write', 'NotebookEdit'];
type Fields = Record<string, unknown>;
const isFields = (value: unknown): value is Fields =>
  !!value && typeof value === 'object' && !Array.isArray(value);
const allText = (value: Fields, ...names: string[]) =>
  names.every((name) => typeof value[name] === 'string');

// As long as a value may be to stand beside others in a line.
const SHORT = 60;
export const isShort = (part: InputPart) =>
  part.kind === 'field'
    ? part.text.length <= SHORT && !part.text.includes('\n')
    : ['timeout', 'background', 'replaceAll'].includes(part.kind);
function fieldText(field: unknown) {
  if (typeof field === 'string') return field;
  const line = JSON.stringify(field);
  return line.length <= SHORT ? line : JSON.stringify(field, null, 2);
}
const rest = (value: Fields, ...shown: string[]): InputPart[] =>
  Object.entries(value)
    .filter(([name]) => !shown.includes(name))
    .map(([name, field]) => ({ kind: 'field', name, text: fieldText(field) }));
// The settings of Claude Code's own tools that are known here; `false` is what they are without being named. Any
// other value than the ones these can have is shown as it came.
const switches = { run_in_background: 'background', replace_all: 'replaceAll' } as const;
const settings = (value: Fields, ...shown: string[]): InputPart[] =>
  rest(value, ...shown).flatMap((part): InputPart[] => {
    if (part.kind !== 'field') return [part];
    const field = value[part.name];
    if (part.name === 'timeout' && Number.isSafeInteger(field) && (field as number) > 0)
      return [{ kind: 'timeout', ms: field as number }];
    if (Object.hasOwn(switches, part.name) && typeof field === 'boolean')
      return field ? [{ kind: switches[part.name as keyof typeof switches] }] : [];
    return [part];
  });
// A time in the largest unit it is a whole number of: nothing is rounded.
export const timeSpan = (ms: number) =>
  ms % 60_000 === 0
    ? ({ unit: 'minutes', count: ms / 60_000 } as const)
    : ms % 1000 === 0
      ? ({ unit: 'seconds', count: ms / 1000 } as const)
      : ({ unit: 'milliseconds', count: ms } as const);

const edit = (value: Fields) => ({
  kind: 'edit' as const,
  before: value.old_string as string,
  after: value.new_string as string,
});

// Null for what is no set of named values, as while the input is still coming: it is shown as it is.
export function inputParts(tool: string, input: string): InputPart[] | null {
  let value: unknown;
  try {
    value = JSON.parse(input);
  } catch {
    return null;
  }
  if (!isFields(value) || !Object.keys(value).length) return null;
  if (commands.includes(tool) && allText(value, 'command')) {
    const described = typeof value.description === 'string' && !!value.description;
    return [
      { kind: 'command', text: value.command as string },
      ...settings(value, 'command', ...(described ? ['description'] : [])),
      ...(described ? [{ kind: 'described' as const, text: value.description as string }] : []),
    ];
  }
  if (!files.includes(tool)) return rest(value);
  if (!allText(value, 'file_path') && !allText(value, 'notebook_path')) return rest(value);
  const name = allText(value, 'file_path') ? 'file_path' : 'notebook_path';
  const path: InputPart = { kind: 'path', text: value[name] as string };
  if (tool === 'Edit' && allText(value, 'old_string', 'new_string'))
    return [path, edit(value), ...settings(value, name, 'old_string', 'new_string')];
  if (
    tool === 'MultiEdit' &&
    Array.isArray(value.edits) &&
    value.edits.every((one) => isFields(one) && allText(one, 'old_string', 'new_string'))
  )
    return [
      path,
      ...value.edits.map((one) => {
        const set = settings(one, 'old_string', 'new_string');
        return { ...edit(one), ...(set.length ? { set } : {}) };
      }),
      ...rest(value, name, 'edits'),
    ];
  const content = tool === 'Write' ? 'content' : tool === 'NotebookEdit' ? 'new_source' : '';
  if (content && allText(value, content))
    return [
      path,
      { kind: 'content', text: value[content] as string },
      ...rest(value, name, content),
    ];
  return [path, ...rest(value, name)];
}

// The text shown of an input, for a find to look in.
const partTexts = (part: InputPart, root?: string): string[] =>
  part.kind === 'edit'
    ? [part.before, part.after, ...(part.set ?? []).flatMap((one) => partTexts(one))]
    : part.kind === 'path'
      ? [insideOf(part.text, root) ?? part.text]
      : 'text' in part
        ? [part.text]
        : [];
export const inputFind = (parts: InputPart[] | null, input: string, root?: string) =>
  (parts?.flatMap((part) => partTexts(part, root)) ?? [input]).map(
    (text) => ['toolInput', text] as const,
  );

// What plain text would hide, or let pass for something else: control characters, those that take no room or turn
// the direction of writing, spaces that are not the space bar's, and runs of blanks long enough to push what follows
// out of sight. Ordinary source has neither forty blanks within a line nor four empty lines together.
// Emoji are made of several characters, joiners among them, and are left whole.
const emoji =
  '\\p{Extended_Pictographic}\\p{Emoji_Modifier}?\\uFE0F?(?:\\u200D\\p{Extended_Pictographic}\\p{Emoji_Modifier}?\\uFE0F?)*|[0-9#*]\\uFE0F\\u20E3';
const hidden = new RegExp(
  [
    `(?<emoji>${emoji})`,
    '(?<lines>\\n(?:[ \\t]*\\n){4,})',
    '(?<blanks>[ \\t]{40,})',
    '(?![\\n\\t])[\\p{Cc}\\p{Cf}\\p{Cs}\\p{Default_Ignorable_Code_Point}\\u2028\\u2029\\u2800]',
    '(?![ \\u3000])\\p{Zs}',
  ].join('|'),
  'gu',
);
const escapes: Record<string, string> = {
  '\r': '\\r',
  '\b': '\\b',
  '\f': '\\f',
  '\v': '\\v',
  '\0': '\\0',
};
const code = (character: string) =>
  escapes[character] ??
  `\\u{${character.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}}`;

// The text in pieces; one with a `sign` would not be seen for what it is, and the sign stands for it.
export type Seen = { text: string; sign?: string };
export function seen(whole: string): Seen[] {
  const pieces: Seen[] = [];
  let at = 0;
  for (const match of whole.matchAll(hidden)) {
    const { emoji, lines, blanks } = match.groups!;
    if (emoji) continue;
    if (match.index > at) pieces.push({ text: whole.slice(at, match.index) });
    // The line end that begins the next line stays one.
    const text = lines ? lines.slice(0, -1) : match[0];
    pieces.push({
      text,
      sign: lines
        ? `⏎ ×${text.split('\n').length - 1}`
        : blanks
          ? `␣ ×${blanks.length}`
          : code(text),
    });
    at = match.index + text.length;
  }
  if (at < whole.length) pieces.push({ text: whole.slice(at) });
  return pieces;
}
