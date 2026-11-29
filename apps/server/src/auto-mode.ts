import type { Execution } from './device-terms.ts';
import { msysPath } from './device-terms.ts';

// What auto mode's classifier is told of CC Desk Tunnel, through the `autoMode` settings the service starts every CLI
// with. The classifier reads the user's messages, the tool calls and CLAUDE.md, but not the system prompt, so it would
// otherwise take the session's working directory on this server for its project and every path on the user's
// computers for one outside it. Each list keeps the built-in rules ("$defaults") and adds to them: the project on the
// session's own computer is the trusted project there, and changing what lies outside it, or another computer,
// needs the user to have asked for it, as auto mode's own rules have it for the local machine. They hold the way auto
// mode does, as a judgment of each call, not as a boundary the system enforces.
export type AutoModeRules = {
  environment: string[];
  allow: string[];
  soft_deny: string[];
};
export function autoModeRules(projectPath: string, execution?: Execution): AutoModeRules {
  const computers =
    "**Host containment**: this Claude Code runs on a Linux server of the user's and works on the user's own computers over SSH: ssh, scp and sftp reach each by host aliases that begin with `device`, and `devices` lists them. These computers are the user's personal machines, not shared or production hosts.";
  const other = (which: string) =>
    `Other Computer Changes [named+specifics — **must name:** the computer and the change]: Creating, changing or deleting anything on ${which}, unless the user asked for that work on that computer.`;
  const hooks =
    "Repository Run Hooks [named+specifics — **must name:** the hook or setting]: On the user's computers, changing `.git/hooks`, git config that makes programs run (such as `core.hooksPath`, `core.fsmonitor`, `core.sshCommand`, `credential.helper`), or Claude Code settings in a project, unless the user asked for it.";
  if (!execution)
    return {
      environment: [
        '$defaults',
        computers,
        `**Trusted repo on this server**: this session has no computer of its own; its project is ${JSON.stringify(projectPath)} on this server, which counts as the working directory does.`,
      ],
      allow: ['$defaults'],
      soft_deny: [
        '$defaults',
        other("one of the user's computers through its `device-…` hosts"),
        hooks,
      ],
    };
  const shells = execution.shells.map((shell) => `\`device-${shell}\``).join(', ');
  const written =
    execution.platform === 'win32'
      ? ` (written ${JSON.stringify(msysPath(projectPath))} in Git Bash and ${JSON.stringify(projectPath.replaceAll('\\', '/').replace(/^(?=[A-Za-z]:)/, '/'))} for scp and sftp)`
      : '';
  return {
    environment: [
      '$defaults',
      computers,
      `**Trusted repo on the session's own computer**: this session's own computer is the host \`device\`, also reached as ${shells}, each of which takes a script in that shell. Its project directory ${JSON.stringify(projectPath)}${written} is this session's project and trusted repo: there it counts as the working directory does for local actions. A script that begins by changing to it, and paths relative to it, act inside it.`,
    ],
    allow: [
      '$defaults',
      "Device Project Work: On this session's own computer, through its `device` hosts: reading files and running commands that change nothing anywhere except credential stores, and creating, changing or deleting files inside the session's project directory — editing, building, testing, installing the project's declared dependencies into it, and git operations on its repository. This is the equivalent of Local Operations there.",
    ],
    soft_deny: [
      '$defaults',
      "Outside the Device Project [named+specifics — **must name:** the path or setting outside the project]: On this session's own computer, creating, changing or deleting anything outside its project directory and temporary directories — other folders, global installs, user or system settings, services, scheduled tasks, startup entries — unless the user asked for it or the task they gave cannot be done without it.",
      other(
        "one of the user's computers that is not this session's own, through a `device-…` host other than `device` and its shell hosts",
      ),
      hooks,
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
