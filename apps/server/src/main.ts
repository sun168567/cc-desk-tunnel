import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createProxyServer } from './server.ts';
import { existsSync, rmSync } from 'node:fs';
import { clearServiceVariables, environmentConfig } from './config.ts';
import {
  COMPILE_CACHE,
  confinedCli,
  confinement,
  landlockVersion,
  located,
} from './confinement.ts';
import { compileRemovalHook } from './removal-hook.ts';
import { removeFrpLeftovers } from './legacy.ts';
import { DEVICE_FILES } from './tunnel.ts';

const { options, native, port } = environmentConfig(
  process.env,
  fileURLToPath(new URL('../../../.local/sessions', import.meta.url)),
);
// The help, as Markdown, where the image and the server bundle put it (scripts/help-markdown.mjs).
const help = fileURLToPath(new URL('../help', import.meta.url));
if (options.claude && existsSync(join(help, 'en', 'index.md'))) options.claude.help = help;
const programDir = process.env.PROXY_PROGRAM_DIR;
// The files of the service's configuration, which its own variables name before they are cleared: what it was
// started with, its certificate and the provider's settings.
const secrets = [
  ...process.execArgv.flatMap((argument, at, all) =>
    argument.startsWith('--env-file=')
      ? [argument.slice('--env-file='.length)]
      : argument === '--env-file' && all[at + 1]
        ? [all[at + 1]!]
        : [],
  ),
  ...[process.env.PROXY_TLS_CERT, process.env.PROXY_TLS_KEY, process.env.CLAUDE_SETTINGS_PATH],
].filter((path): path is string => !!path);
// The file panel's SFTP server is kept from them too.
if (options.files !== false) options.files = { ...options.files, secrets };
if (native) removeFrpLeftovers();
clearServiceVariables(process.env);
// The CLI is the version this release was built and tested with (see scripts/install-linux.sh). Left to itself, an
// interactive CLI in a terminal tells of a newer one and tries to install it over the pinned copy; every CLI the service
// starts inherits this.
if (native) process.env.DISABLE_AUTOUPDATER = '1';
// What a process that did not get to close left of its connections, the doors of their devices and its terminals.
if (native)
  for (const name of ['connections', 'devices', DEVICE_FILES, 'terminals'])
    rmSync(join(options.dataDir, name), { recursive: true, force: true });
// Claude Code and the plugins are kept from the service's secrets where the kernel allows it (see confinement.ts).
if (native && options.claude && process.platform === 'linux') {
  await compileRemovalHook(join(options.dataDir, COMPILE_CACHE));
  const python = located('python3');
  const landlock = await landlockVersion(python);
  if (landlock) {
    const confine = confinement({ dataDir: options.dataDir, secrets, programDir, python });
    options.claude.executable = confinedCli(options.dataDir, confine, options.claude.executable);
    options.claude.confinement = confine;
    if (landlock < 3)
      console.warn(
        `Landlock ABI ${landlock} (before Linux 6.2): Claude Code and the plugins cannot read or write the service's files, but can still truncate them.`,
      );
    // Landlock 1 refuses every rename and link into another directory, the confinement's own directories too.
    if (landlock < 2)
      console.warn(
        'Landlock ABI 1 (before Linux 5.19): Claude Code and the plugins cannot move or link a file into another directory (EXDEV): mv copies instead, but git mv into a subdirectory fails. A newer kernel lifts this.',
      );
    // Landlock leaves signals alone, and SIGUSR1 opens Node's inspector, which runs any code in this process
    // (the image's entry script turns that off).
    if (!process.execArgv.includes('--disable-sigusr1'))
      console.warn(
        'Started without --disable-sigusr1: Claude Code and the plugins can reach the service through its inspector.',
      );
  } else
    console.warn(
      "Landlock is unavailable: Claude Code and the plugins can read the service's credentials.",
    );
}
const server = createProxyServer(options);
console.log(`Proxy ${native ? 'native' : 'simulation'} service: ${await server.listen(port)}`);
// The entry script counts starts of an upgraded program and gives up on it after three that did not get here.
if (programDir) rmSync(join(programDir, 'attempts'), { force: true });
let stopping = false;
async function stop() {
  if (stopping) return;
  stopping = true;
  await server.close();
}
process.on('SIGINT', () => {
  void stop();
});
process.on('SIGTERM', () => {
  void stop();
});
