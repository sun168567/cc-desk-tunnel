import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { delimiter, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// Claude Code runs as the Linux user of the service, and so could read what the service keeps: the service token,
// with which it could pass for a client of the user's and approve its own requests, the database, the certificates,
// the installers the service hands to clients, and the program the service starts from. Where the kernel offers
// Landlock, every CLI the service starts — for a session, a terminal or the account — and every command of a
// plugin, which Claude may have written, runs confined by landlock-run.py: the data directory is closed but for
// what they work in, the files of the service's own configuration are closed, and the installed program may only
// be read. Everything else, the home directory and the projects among it, stays as it is. Without Landlock they run
// as before, and the service says so when it starts.
export const LAUNCHER = fileURLToPath(new URL('landlock-run.py', import.meta.url));

// The entries of the data directory that Claude Code, its commands and the plugins work in: the sessions' native
// directories and the memory groups of projects share, their SSH configurations and the doors of the devices they
// reach, the terminals' hooks and settings, and the plugins with their data. The service makes them before anything is
// confined, as one made later would be out of reach.
export const OPEN_IN_DATA = [
  'native',
  'memory',
  'session-ssh',
  'devices',
  'terminals',
  'plugins',
  'plugin-data',
];

// What they may read but not change: the compiled code of the removal check that a terminal's CLI runs for each of
// its commands, which the service compiles as it starts (see removal-hook.ts). Changed, it could make the check
// pass anything.
export const COMPILE_CACHE = 'compile-cache';

export type Confinement = {
  // The absolute paths of python3 and of the CLI, found on the service's own PATH when it started: a session's
  // PATH starts with a directory the session may write to.
  python: string;
  rules: string[];
};

// A program as found on the PATH, or as it was given when it is a path already or not found.
export function located(name: string, path = process.env.PATH ?? '') {
  if (isAbsolute(name) || name.includes('/')) return name;
  for (const directory of path.split(delimiter))
    if (directory && existsSync(join(directory, name))) return join(directory, name);
  return name;
}

export async function landlockAvailable(python = located('python3')) {
  return (await landlockVersion(python)) > 0;
}

// The Landlock ABI the kernel offers, 0 without Landlock. Before ABI 3 (Linux 6.2) a confined program may still
// truncate a file it cannot write.
export function landlockVersion(python = located('python3')) {
  return new Promise<number>((done) =>
    execFile(python, ['-I', LAUNCHER, '--probe'], { timeout: 10_000 }, (error, stdout) =>
      done(error ? 0 : Number.parseInt(stdout, 10) || 0),
    ),
  );
}

// `secrets`, files of the service's configuration, such as the environment file it was started with and its
// certificate; `programDir`, where the service installs the programs it upgrades to.
export function confinement({
  dataDir,
  secrets,
  programDir,
  python = located('python3'),
}: {
  dataDir: string;
  secrets: string[];
  programDir?: string;
  python?: string;
}): Confinement {
  for (const name of [...OPEN_IN_DATA, COMPILE_CACHE])
    mkdirSync(join(dataDir, name), { recursive: true, mode: 0o700 });
  return {
    python,
    rules: [
      ...(programDir ? ['--read-only', programDir] : []),
      '--read-only',
      join(dataDir, COMPILE_CACHE),
      ...OPEN_IN_DATA.flatMap((name) => ['--open', join(dataDir, name)]),
      dataDir,
      ...secrets,
    ],
  };
}

// The command line that runs `argv` confined. Its program is an absolute path.
export function confined({ python, rules }: Confinement, argv: string[]) {
  return [python, '-I', LAUNCHER, ...rules, '--', ...argv];
}

// The program the service starts Claude Code with when it is confined: a script that runs the CLI found now, in a
// directory of the data directory closed to what it starts. `name` tells apart the launchers of several versions.
export function confinedCli(
  dataDir: string,
  confinement: Confinement,
  executable: string,
  name = 'claude',
) {
  const directory = join(dataDir, 'launchers');
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
  const path = join(directory, name);
  const next = `${path}.${randomBytes(6).toString('hex')}`;
  writeFileSync(
    next,
    `#!/bin/sh\nexec ${confined(confinement, [located(executable)])
      .map(quote)
      .join(' ')} "$@"\n`,
    { mode: 0o700 },
  );
  renameSync(next, path);
  return path;
}
