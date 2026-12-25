import { t } from './i18n.mjs';

// The slash commands an ACP client offers for a session, from what Claude Code says it has. The desktop client's own
// list is apps/desktop/src/commands.ts, for its message box: a command added or left out there belongs here too. What
// differs is `compact`, which has a control of its own in the window and none in an editor.
const hidden = new Set([
  'model',
  'effort',
  'fast',
  'permissions',
  'login',
  'logout',
  'config',
  'autocompact',
  'rename',
  'clear',
  'resume',
  'exit',
  'quit',
  'workflow-launch-exec',
]);
const everyday = ['review', 'security-review', 'context', 'usage', 'init'];
const rank = (name) => (everyday.includes(name) ? everyday.indexOf(name) : everyday.length);

// A service of an earlier version gives the names alone.
const detailsOf = ({ commandDetails, commands }) =>
  commandDetails ?? commands.map((name) => ({ name, description: '', argumentHint: '' }));

const describe = ({ name, description }) =>
  everyday.includes(name)
    ? t(`session:command.${name}`)
    : name === 'compact'
      ? t('session:composer.compact')
      : description;

export function availableCommands(capabilities) {
  return detailsOf(capabilities)
    .filter(({ name }) => !hidden.has(name) && !name.startsWith('__'))
    .sort((a, b) => rank(a.name) - rank(b.name) || a.name.localeCompare(b.name))
    .map((command) => ({
      name: command.name,
      description: describe(command),
      ...(command.argumentHint ? { input: { hint: command.argumentHint } } : {}),
    }));
}

// Every word Claude Code takes for a command after the slash, offered or not: the names and their aliases.
export const commandNames = (capabilities) =>
  new Set(detailsOf(capabilities).flatMap(({ name, aliases = [] }) => [name, ...aliases]));
