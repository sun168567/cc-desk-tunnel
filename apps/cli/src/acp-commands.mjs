import { t } from './i18n.mjs';

// These commands change the CLI's session or are owned by its interactive controls.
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
const localized = new Set(['review', 'security-review', 'context', 'usage', 'init']);
const commandName = /^[\p{L}\p{N}_][\p{L}\p{M}\p{N}_.:-]*$/u;

export function isSlashCommand(text) {
  const [first] = text.split(/\s/, 1);
  return first.startsWith('/') && commandName.test(first.slice(1));
}

export function availableCommands(capabilities) {
  const details = capabilities.commandDetails ?? capabilities.commands.map((name) => ({ name }));
  const rows = new Map();
  const add = (name, command) => {
    const key = name.toLowerCase();
    if (!commandName.test(name) || key.startsWith('__') || hidden.has(key) || rows.has(key)) return;
    const description =
      command.name === 'compact'
        ? t('session:composer.compact')
        : localized.has(command.name)
          ? t(`session:command.${command.name}`)
          : (command.description ?? '');
    rows.set(key, {
      name,
      description,
      ...(command.argumentHint ? { input: { type: 'text', hint: command.argumentHint } } : {}),
    });
  };
  for (const command of details) add(command.name, command);
  // Claude gives a command's own name precedence over another command's alias.
  for (const command of details) {
    if (rows.has(command.name.toLowerCase()))
      for (const alias of command.aliases ?? []) add(alias, command);
  }
  return [...rows.values()];
}
