import type { Execution } from './device-terms.ts';
import { msysPath } from './device-terms.ts';

// What auto mode's classifier is told of where the session's project is, through the `autoMode` settings the service
// starts every CLI with. The classifier reads the user's messages, the tool calls and CLAUDE.md, but not the system
// prompt, so it would otherwise take the CLI's working directory on this server for the project. Only that is added,
// and that changes outside the project need the user to have asked for them; the built-in rules ("$defaults") judge
// everything else, the user's other computers as any host reached over SSH. As auto mode does, this judges each
// call and is no boundary the system enforces.
export type AutoModeRules = { environment: string[]; soft_deny: string[] };
export function autoModeRules(
  projectPath: string,
  execution?: Execution,
  workingDirectory?: string,
): AutoModeRules {
  if (!execution)
    return {
      environment: [
        '$defaults',
        ...(workingDirectory && workingDirectory !== projectPath
          ? [
              `**Project**: this session's project is the directory ${JSON.stringify(projectPath)} on this machine; treat it as the working directory.`,
            ]
          : []),
      ],
      soft_deny: ['$defaults'],
    };
  const hosts = ['device', ...execution.shells.map((shell) => `device-${shell}`)]
    .map((host) => `\`${host}\``)
    .join(', ');
  const written =
    execution.platform === 'win32'
      ? ` (Git Bash: ${JSON.stringify(msysPath(projectPath))}; scp and sftp: ${JSON.stringify(projectPath.replaceAll('\\', '/').replace(/^(?=[A-Za-z]:)/, '/'))})`
      : '';
  return {
    environment: [
      '$defaults',
      `**Project on the session's computer**: this session's project is the directory ${JSON.stringify(projectPath)}${written} on the computer reached over SSH as ${hosts}. Treat it as the working directory: through these hosts, work in it is work in the project, and the rest of that computer is outside the project. The same hosts with \`-full\` after their names run the command outside the computer's sandbox, which otherwise keeps it to changing the project.`,
    ],
    soft_deny: [
      '$defaults',
      "Outside the Project: Creating, changing or deleting anything on the session's computer outside its project directory, other than what tools keep for themselves such as caches and temporary files, unless the user asked for it.",
    ],
  };
}

// Settings with the rules added to the `autoMode` they already have, each list once with the built-in rules.
export function withAutoMode(settings: Record<string, unknown>, rules: AutoModeRules) {
  const own =
    settings.autoMode && typeof settings.autoMode === 'object'
      ? (settings.autoMode as Record<string, unknown>)
      : {};
  const merged: Record<string, unknown> = { ...own };
  for (const [key, list] of Object.entries(rules)) {
    const before = Array.isArray(own[key]) ? (own[key] as unknown[]) : [];
    merged[key] = [...new Set([...before, ...list])];
  }
  return { ...settings, autoMode: merged };
}
