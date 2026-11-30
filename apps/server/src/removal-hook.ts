// What the service tells Claude Code about a removal on one of the user's computers that its own check would ask
// about there (removal-check.ts): to ask the user first, why, in the words the CLI uses for its own, and on which
// computer. The service's sessions answer from their PreToolUse hook (claude.ts); a terminal's CLI runs this file as
// a command hook (terminal-transcript.ts), which reads the hook's input on its standard input and writes the answer.
// The hook never allows a command and never refuses one; one it cannot read it leaves as it is.
import { readFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { deviceRemoval } from './removal-check.ts';
import type { Removal } from './removal-check.ts';

export function removalReason(removal: Removal) {
  const where = `${removal.target} (on ${removal.host})`;
  if (removal.unchecked)
    return `Dangerous rm operation not ruled out — commands nested too deep to check: ${where}`;
  if (removal.rm)
    return `Dangerous rm operation on ${removal.mounted ? 'mounted drive path' : 'critical path'}: ${where}`;
  return removal.wildcard
    ? `Dangerous Remove-Item operation with a wildcard target: ${where}`
    : `Dangerous removal of a system path: ${where}`;
}

// The answer for a Bash or Monitor call, from the hook's input: `projectPath` is the session's project on its computer.
export function removalAsk(input: unknown, projectPath?: string) {
  const command = (input as { tool_input?: { command?: unknown } } | null)?.tool_input?.command;
  // Every computer's host name begins `device`.
  if (typeof command !== 'string' || !command.includes('device')) return undefined;
  const removal = deviceRemoval(command, projectPath);
  return removal
    ? {
        hookSpecificOutput: {
          hookEventName: 'PreToolUse' as const,
          permissionDecision: 'ask' as const,
          permissionDecisionReason: removalReason(removal),
        },
      }
    : undefined;
}

// The command a terminal's settings run it with. The shell passes over a command that names no computer, so most
// commands start no Node.
export function removalHookCommand(projectPath?: string) {
  const quote = (text: string) => `'${text.replaceAll("'", "'\\''")}'`;
  const run = [
    process.execPath,
    fileURLToPath(import.meta.url),
    ...(projectPath ? [projectPath] : []),
  ];
  return `s=$(cat); case "$s" in *device*) printf '%s' "$s" | ${run.map(quote).join(' ')};; esac`;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const answer = removalAsk(JSON.parse(readFileSync(0, 'utf8')), process.argv[2] || undefined);
    if (answer) process.stdout.write(JSON.stringify(answer));
  } catch {
    // An input it cannot read leaves the command to the CLI.
  }
}
