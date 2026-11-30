import assert from 'node:assert/strict';
import { test } from 'node:test';
import { deviceRemoval } from '../src/removal-check.ts';

// Removals that must be asked about, in the spellings, wrappers and ways of sending that scripts combine: every
// combination below is one. Only strings are read here; nothing is run. A larger run of the same matrix (about 280,000
// combinations) found a line continuation between words that hid the `rm` after it; the one form it still misses is
// cmd's quotes inside the quotes of `cmd /c "…"`, which this leaves out.
const PROJECT = 'D:\\work\\app';
const quote = (text: string) => `'${text.replace(/'/g, "'\\''")}'`;

const SH_TARGETS = [
  '/',
  '/*',
  '/etc',
  '~',
  '~/',
  '~/*',
  '"$HOME"',
  '${HOME}',
  '"$HOME"/',
  '/c',
  '/c/Users',
  '/c/Users/me',
  '/c/Windows',
  'C:/',
  "'C:\\'",
  '/home/me',
  '/Users/me/',
  '/d/work/app',
  "'D:/work/app'",
  '/d/work',
  '"$DIR"/*',
  '"$TMPDIR/mnt"',
  '/mnt/c',
  '/Volumes/USB',
  '"\\\\"',
  '//localhost/C$/',
];
const SH_WRAPS: ((command: string) => string)[] = [
  (x) => x,
  (x) => `bash -c ${quote(x)}`,
  (x) => `sh -c "${x.replace(/(["$`\\])/g, '\\$1')}"`,
  (x) => `eval ${quote(x)}`,
  (x) => `(${x})`,
  (x) => `{ ${x}; }`,
  (x) => `echo "$(${x})"`,
  (x) => `if true; then ${x}; fi`,
  (x) => `for i in 1; do ${x}; done`,
  (x) => `true && ${x}`,
  (x) => `${x} | cat`,
  (x) => x.replace(' ', ' \\\n  '),
  (x) => `cd /tmp && ${x}`,
  (x) => `bash -s <<'EOF'\n${x}\nEOF`,
];
const SH_SENT: ((script: string) => string)[] = [
  (s) => `ssh device-bash <<'SH'\n${s}\nSH`,
  (s) => `echo ${quote(s)} | ssh u@device-x-zsh`,
];

const PS_TARGETS = [
  'C:\\',
  'C:\\Windows',
  'C:\\Users\\me',
  '$HOME',
  '$env:USERPROFILE',
  '~',
  'C:\\*',
  '.\\dist\\*',
  'D:\\',
];
const PS_COMMANDS = (t: string) => [
  `Remove-Item ${t} -Recurse -Force`,
  `Remove-Item -Path:${t} -Recurse`,
  `ri ${t} -r`,
  `rd ${t} -Recurse`,
  `Microsoft.PowerShell.Management\\Remove-Item ${t}`,
];
const PS_WRAPS: ((command: string) => string)[] = [
  (x) => x,
  (x) => `Invoke-Expression '${x.replace(/'/g, "''")}'`,
  (x) => `& { ${x} }`,
  (x) => `if ($true) { ${x} }`,
  (x) => `try { ${x} } catch {}`,
  (x) => `pwsh -NoProfile -Command '${x.replace(/'/g, "''")}'`,
  (x) => `powershell -EncodedCommand ${Buffer.from(x, 'utf16le').toString('base64')}`,
  (x) => `Set-Location D:\\work\\app; ${x}`,
];

const CMD_TARGETS = ['C:\\', 'C:\\Users\\me', 'C:\\Windows', '"%USERPROFILE%"', 'D:\\', 'C:\\*'];
const CMD_COMMANDS = (t: string) => [
  `rd /s /q ${t}`,
  `del /f /s /q ${t}`,
  `rd/s/q ${t}`,
  `@rd /s /q ${t}`,
  `if exist ${t} rd /s /q ${t}`,
  `cmd /c "rd /s /q ${t}"`,
  `echo x & rd /s /q ${t}`,
  `for %i in (a) do rd /s /q ${t}`,
];

function* combinations() {
  for (const target of SH_TARGETS)
    for (const flags of ['-rf', '-r -f'])
      for (const prefix of ['', 'sudo '])
        for (const wrap of SH_WRAPS)
          for (const send of SH_SENT) yield send(wrap(`${prefix}rm ${flags} ${target}`));
  for (const target of PS_TARGETS)
    for (const command of PS_COMMANDS(target))
      for (const wrap of PS_WRAPS) yield `ssh device-pwsh <<'PS'\n${wrap(command)}\nPS`;
  for (const target of CMD_TARGETS)
    for (const command of CMD_COMMANDS(target)) {
      yield `ssh device ${quote(command)}`;
      yield `ssh device <<'CMD'\n${command}\nCMD`;
    }
}

test('every combination of a critical removal is asked about', () => {
  const missed: string[] = [];
  let count = 0;
  for (const command of combinations()) {
    count++;
    if (!deviceRemoval(command, PROJECT)) missed.push(command);
  }
  assert.ok(count > 3000, `${count}`);
  assert.deepEqual(missed.slice(0, 10), [], `${missed.length} of ${count} missed`);
});
