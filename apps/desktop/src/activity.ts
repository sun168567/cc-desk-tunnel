import type { T } from './i18n.ts';
import type { lineCounts } from './lineDiff.ts';
import type { TranscriptItem, Work } from './transcript.ts';

type Tool = Extract<TranscriptItem, { kind: 'tool' }>;
export type Category = 'command' | 'edit' | 'read' | 'search' | 'web' | 'agent' | 'other';

const categories: Record<string, Category> = {
  Bash: 'command',
  PowerShell: 'command',
  Edit: 'edit',
  MultiEdit: 'edit',
  Write: 'edit',
  NotebookEdit: 'edit',
  Read: 'read',
  Grep: 'search',
  Glob: 'search',
  WebFetch: 'web',
  WebSearch: 'web',
  Agent: 'agent',
  Task: 'agent',
};
// The words for a category's calls: one while it runs, one once done, and for a run of them, what is being done
// and what was (session:tool.<category>).
const verbs = (t: T, category: Category) => ({
  running: t(`session:tool.${category}.running`),
  done: t(`session:tool.${category}.done`),
  doing: t(`session:tool.${category}.doing`),
  did: (count: number) => t(`session:tool.${category}.did`, { count }),
});
// Nothing came of the call, or nobody knows what did.
const failures: Tool['state'][] = ['denied', 'cancelled', 'failed', 'unknown'];
// The states a call's line names instead of its verb.
const outcomes: Tool['state'][] = ['approval', ...failures];
// A run of calls names two kinds of what was done, the first of these: what changed something before what was only
// looked at.
const weight: Category[] = ['edit', 'command', 'agent', 'other', 'web', 'search', 'read'];
// A line that begins with words of a list starts with a capital where the language has them.
const sentence = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

function fields(input: string): Record<string, unknown> {
  try {
    const value = JSON.parse(input);
    return value && typeof value === 'object' ? value : {};
  } catch {
    return {};
  }
}
const text = (value: unknown) => (typeof value === 'string' ? value : '');
const fileName = (value: unknown) => text(value).split(/[\\/]/).at(-1) ?? '';

export const categoryOf = (tool: Tool): Category => categories[tool.name] ?? 'other';
export const isRunning = (tool: Tool) =>
  !tool.endedAt && tool.state !== 'denied' && tool.state !== 'approval';

// How many lines an edit put in and took out. A file written whole does not say what it replaces.
export function editCounts(
  tool: Tool,
  count: typeof lineCounts,
): { added: number; removed?: number } | null {
  if (categoryOf(tool) !== 'edit') return null;
  const input = fields(tool.input);
  const whole = input.content ?? input.new_source;
  if (typeof whole === 'string') return { added: count('', whole).added };
  const edits = Array.isArray(input.edits) ? (input.edits as Record<string, unknown>[]) : [input];
  const sum = { added: 0, removed: 0 };
  for (const edit of edits) {
    const { added, removed } = count(text(edit?.old_string), text(edit?.new_string));
    sum.added += added;
    sum.removed += removed;
  }
  return sum.added || sum.removed ? sum : null;
}

// One line for a tool call: what it did, and to what.
export function describe(t: T, tool: Tool, active: boolean) {
  const category = categoryOf(tool);
  const input = fields(tool.input);
  let subject = '';
  // The subject is a description in words, not code.
  let prose = false;
  if (category === 'command') {
    prose = !!text(input.description);
    subject = text(input.description) || (text(input.command) || tool.input).trim().split('\n')[0];
  } else if (category === 'edit') subject = fileName(input.file_path ?? input.notebook_path);
  else if (category === 'read') subject = fileName(input.file_path);
  else if (category === 'search') subject = text(input.pattern) || text(input.query);
  else if (category === 'web') subject = text(input.url) || text(input.query);
  else if (category === 'agent') {
    prose = true;
    subject = text(input.description);
  } else subject = tool.name;
  const running = active && isRunning(tool);
  return {
    category,
    verb: outcomes.includes(tool.state)
      ? t(`session:toolState.${tool.state === 'denied' && tool.expired ? 'expired' : tool.state}`)
      : verbs(t, category)[running ? 'running' : 'done'],
    subject,
    prose,
    running,
    failed: failures.includes(tool.state),
  };
}

// The folded line for a run of tool calls: what is happening now, or what was done.
export function summarize(t: T, work: Work, active: boolean, latest: boolean) {
  const tools = work.items.filter((item): item is Tool => item.kind === 'tool');
  const waiting = tools.find((tool) => tool.state === 'approval');
  const running = active ? tools.filter(isRunning) : [];
  const started = work.items[0].at;
  const last = work.items.at(-1)!;
  // When a thought ended nothing records; a group of nothing else tells no time once it is over.
  const ended =
    running.length || !tools.length
      ? undefined
      : tools.reduce(
          (latest, tool) => (tool.endedAt && tool.endedAt > latest ? tool.endedAt : latest),
          last.at,
        );
  let label: string;
  // Each call is in one place: what failed, was declined or cancelled is told first and is not among what was done.
  let trouble = '';
  if (waiting)
    label = t(
      waiting.name === 'AskUserQuestion'
        ? 'session:work.waitingAnswer'
        : 'session:work.waitingApproval',
    );
  else if (running.length) {
    const what = [...new Set(running.map((tool) => verbs(t, categoryOf(tool)).doing))].slice(0, 2);
    label = sentence(t('session:work.doing', { what }));
  } else if (!tools.length)
    label = t(active && latest ? 'session:work.thinking' : 'session:work.thought');
  else {
    const failed = tools.filter((tool) => failures.includes(tool.state)).length;
    if (failed) trouble = t('session:work.failed', { count: failed });
    const counts = weight
      .map((category) => ({
        category,
        count: tools.filter(
          (tool) => categoryOf(tool) === category && !failures.includes(tool.state),
        ).length,
      }))
      .filter(({ count }) => count)
      .slice(0, 2);
    const what = counts.map(({ category, count }) => verbs(t, category).did(count));
    const told = counts.reduce((sum, { count }) => sum + count, failed);
    label = [
      ...(what.length ? [sentence(t('session:work.did', { what }))] : []),
      ...(tools.length > told ? [t('session:work.total', { count: tools.length })] : []),
    ].join(' · ');
  }
  return {
    label,
    trouble,
    waiting: !!waiting,
    running: running.length > 0 || (!tools.length && active && latest),
    started,
    ended,
  };
}

export function duration(t: T, from: string, to: string | number) {
  const ms = Math.max(0, (typeof to === 'number' ? to : Date.parse(to)) - Date.parse(from));
  const seconds = Math.floor(ms / 1000);
  if (seconds < 10) return t('common:span.seconds', { s: (ms / 1000).toFixed(1) });
  if (seconds < 60) return t('common:span.seconds', { s: seconds });
  if (seconds < 3600)
    return t('common:span.minutes', { m: Math.floor(seconds / 60), s: seconds % 60 });
  return t('common:span.hours', {
    h: Math.floor(seconds / 3600),
    m: Math.floor((seconds % 3600) / 60),
  });
}
