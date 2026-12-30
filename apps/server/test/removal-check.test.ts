import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { deviceRemoval } from '../src/removal-check.ts';

const PROJECT = 'D:\\work\\app';
const bash = (script: string) => `ssh device-bash <<'SH'\n${script}\nSH`;
const pwsh = (script: string) => `ssh device-pwsh <<'PS'\n${script}\nPS`;
const bare = (line: string) => `ssh device ${line}`;

// Removals Claude Code itself asks about or refuses, written for one of the user's computers.
const ASK: [string, string][] = [
  // The accidents this check is for (D1 and D2 in the review; the Antigravity report).
  ['pwsh wildcard in home', pwsh(String.raw`Remove-Item -Recurse -Force C:\Users\67575\*`)],
  ['Git Bash home', bash('rm -rf /c/Users/67575')],
  ['cmd drive root', bare(String.raw`"rmdir /s /q d:\\"`)],
  ['cmd drive root in heredoc', `ssh device <<'CMD'\nrmdir /s /q d:\\\nCMD`],
  // rm: the critical paths.
  ['root', bash('rm -rf /')],
  ['root glob', bash('rm -rf /*')],
  ['top-level', bash('rm -rf /etc')],
  ['top-level usr', bash('rm -r /usr')],
  ['tilde', bash('rm -rf ~')],
  ['tilde slash', bash('rm -rf ~/')],
  ['tilde glob', bash('rm -rf ~/*')],
  ['HOME', bash('rm -rf "$HOME"')],
  ['HOME glob', bash('rm -rf $HOME/*')],
  ['braced HOME', bash('rm -rf ${HOME}')],
  ['linux home', bash('rm -rf /home/alex')],
  ['mac home', bash('rm -rf /Users/alex/')],
  ['git bash drive', bash('rm -rf /c')],
  ['git bash drive slash', bash('rm -rf /d/')],
  ['git bash windows', bash('rm -rf /c/Windows')],
  ['windows drive in bash', bash('rm -rf C:/')],
  ['windows backslash drive', bash(String.raw`rm -rf 'C:\'`)],
  ['windows top-level', bash(String.raw`rm -rf 'D:\work'`)],
  ['long drive prefix', bash(String.raw`rm -rf '\\?\C:\'`)],
  ['localhost share', bash('rm -rf //localhost/C$/')],
  ['lone backslash', bash('rm -rf "\\\\"')],
  ['volume guid', bash(String.raw`rm -rf '\\?\Volume{1b2c}\work\build'`)],
  ['dot dot to root', bash('rm -rf /usr/../')],
  ['rmdir', bash('rmdir /c/Users')],
  ['flags apart', bash('rm -r -f /')],
  ['long flags', bash('rm --recursive --force /etc')],
  ['after double dash', bash('rm -rf -- /')],
  ['sudo', bash('sudo rm -rf /')],
  // A line continuation between words, before the command or its operands.
  ['continued after sudo', bash('sudo \\\n  rm -rf /')],
  ['continued operands', bash('rm -rf \\\n  ~')],
  ['continued with CRLF', bash('sudo \\\r\n rm -rf ~')],
  ['env prefix', bash('FOO=1 rm -rf /')],
  ['full path rm', bash('/usr/bin/rm -rf ~')],
  // The project and the folders above it.
  ['project', bash('rm -rf /d/work/app')],
  ['project windows path', bash("rm -rf 'D:/work/app'")],
  ['project parent', bash('rm -rf /d/work')],
  ['project dot', bash("cd '/d/work/app' && rm -rf .")],
  ['project glob', bash("cd '/d/work/app'\nrm -rf ./*")],
  ['project dot dot', bash('cd /d/work/app/src && rm -rf ../')],
  ['home by default', bash('rm -rf .')],
  ['home glob by default', bash('rm -rf *')],
  // The other targets that count.
  ['glob under variable', bash('rm -rf "$DIR"/*')],
  ['HOME stripped of its slash', bash('rm -rf "${HOME%/}"')],
  ['upper-case HOME after a lower-case one', bash('home=dist; rm -rf "$HOME"')],
  ['slash under variable', bash('rm -rf "$DIR/"')],
  ['glob under braced variable', bash('rm -rf "${DIR}"/*')],
  ['positional glob', bash('rm -rf "$1"/*')],
  ['all positional slash', bash('rm -rf "$@"/')],
  ['variable common top-level', bash('rm -rf "$TMPDIR/mnt"')],
  ['variable Users', bash('rm -rf $X/Users')],
  ['pwd variable', bash('D=$(pwd); rm -rf "$D"')],
  ['toplevel variable', bash('ROOT=$(git rev-parse --show-toplevel)\nrm -rf "$ROOT"')],
  ['pwd variable guarded still', bash('D=$(pwd); rm -rf "${D:?}"')],
  ['substitution only', bash('rm -rf "$(pwd)"')],
  ['backtick only', bash('rm -rf `pwd`')],
  ['trailing substitution', bash('rm -rf ~/$(cat name)')],
  ['logs */*', bash('rm -rf logs/*/*')],
  ['logs */', bash('rm -rf logs/*/')],
  ['glob after unknown cd', bash('cd "$DIR" && rm -rf a/*')],
  // Mounted drives.
  ['mnt name', bash('rm -rf /mnt/data')],
  ['mnt letter name', bash('rm -rf /mnt/c/Users')],
  ['volumes', bash('rm -rf /Volumes/USB/build')],
  ['media', bash('rm -r /media/alex')],
  ['run media', bash('rm -rf /run/media/alex/USB/build')],
  ['mounted glob without -r', bash('rm /Volumes/USB/build/*')],
  ['mnt itself', bash('rm /mnt')],
  // Nested forms.
  ['subshell', bash('(rm -rf ~)')],
  ['brace group', bash('{ rm -rf ~; }')],
  ['substitution', bash('echo "$(rm -rf ~)"')],
  ['backticks', bash('echo `rm -rf ~`')],
  ['process substitution', bash('cat <(rm -rf ~)')],
  ['bash -c', bash("bash -c 'rm -rf ~'")],
  [
    'sh -c double quoted positional',
    bash(`find . -name '*.tmp' -exec sh -c "rm -rf \\"$1\\"/*" _ {} \\;`),
  ],
  ['eval', bash('eval "rm -rf /"')],
  ['if', bash('if true; then rm -rf /; fi')],
  ['for', bash('for d in a b; do rm -rf /; done')],
  ['and chain', bash('make clean && rm -rf ~')],
  ['pipe', bash('yes | rm -rf ~')],
  ['second line', bash('ls\nrm -rf ~')],
  ['heredoc with tabs', `ssh device-bash <<-SH\n\trm -rf ~\n\tSH`],
  ['here-string', "ssh device-bash <<< 'rm -rf ~'"],
  ['zsh host', `ssh device-zsh <<'SH'\nrm -rf ~\nSH`],
  ['other computer', `ssh device-laptop-bash <<'SH'\nrm -rf ~\nSH`],
  ['user at host', `ssh alex@device-bash <<'SH'\nrm -rf ~\nSH`],
  ['ssh options', `ssh -o ConnectTimeout=5 -T device-bash <<'SH'\nrm -rf ~\nSH`],
  ['ssh in a chain', `cd /tmp && ssh device-bash <<'SH'\nrm -rf ~\nSH`],
  ['cat piped', `cat <<'SH' | ssh device-bash\nrm -rf ~\nSH`],
  ['bare host sh', bare("'rm -rf ~'")],
  ['bare host words', bare('rm -rf /')],
  ['crlf heredoc', "ssh device-bash <<'SH'\r\nrm -rf ~\r\nSH"],
  // PowerShell Remove-Item.
  ['ps drive', pwsh(String.raw`Remove-Item -Recurse -Force C:` + '\\')],
  ['ps windows', pwsh(String.raw`Remove-Item C:\Windows -Recurse`)],
  ['ps home', pwsh(String.raw`Remove-Item ~ -Recurse -Force`)],
  ['ps HOME', pwsh('Remove-Item $HOME -Recurse')],
  ['ps USERPROFILE', pwsh('Remove-Item $env:USERPROFILE -Recurse -Force')],
  ['ps users dir', pwsh(String.raw`Remove-Item 'C:\Users\alex' -Recurse -Force`)],
  ['ps alias rm', pwsh(String.raw`rm -r -fo D:` + '\\')],
  ['ps alias ri', pwsh(String.raw`ri D:\work -r`)],
  ['ps alias del', pwsh(String.raw`del C:\Users`)],
  ['ps alias rd', pwsh(String.raw`rd C:\ -Recurse`)],
  ['ps literal path', pwsh(String.raw`Remove-Item -LiteralPath 'C:\' -Recurse`)],
  ['ps path colon', pwsh(String.raw`Remove-Item -Path:C:\Windows -Recurse`)],
  ['ps path list', pwsh(String.raw`Remove-Item .\dist, C:\ -Recurse`)],
  ['ps bare star', pwsh('Remove-Item * -Recurse')],
  ['ps star in dist', pwsh(String.raw`Remove-Item .\dist\* -Recurse`)],
  ['ps star under variable', pwsh('Remove-Item $dir/* -Recurse')],
  ['ps star quoted', pwsh(String.raw`Remove-Item "$env:TEMP\*" -Recurse -Force`)],
  ['ps filesystem provider', pwsh(String.raw`Remove-Item FileSystem::C:\ -Recurse`)],
  [
    'ps module qualified',
    pwsh(String.raw`Microsoft.PowerShell.Management\Remove-Item C:\ -Recurse`),
  ],
  ['ps script block', pwsh(String.raw`& { Remove-Item C:\ -Recurse }`)],
  ['ps if', pwsh(String.raw`if ($true) { Remove-Item C:\Users -Recurse }`)],
  ['ps foreach', pwsh(String.raw`1..2 | ForEach-Object { Remove-Item C:\ -Recurse }`)],
  ['ps after semicolon', pwsh(String.raw`Get-Date; Remove-Item C:\ -Recurse`)],
  ['ps assignment', pwsh(String.raw`$r = Remove-Item C:\ -Recurse`)],
  ['ps iex', pwsh(String.raw`Invoke-Expression 'Remove-Item C:\ -Recurse'`)],
  ['ps after set-location home', pwsh(String.raw`Set-Location ~; Remove-Item . -Recurse`)],
  ['ps home by default', pwsh('Remove-Item . -Recurse -Force')],
  ['ps nested pwsh', pwsh(String.raw`pwsh -NoProfile -Command "Remove-Item C:\ -Recurse"`)],
  [
    'ps encoded',
    pwsh(
      `powershell -EncodedCommand ${Buffer.from('Remove-Item C:\\ -Recurse', 'utf16le').toString('base64')}`,
    ),
  ],
  ['ps backtick continuation', pwsh('Remove-Item `\n  -Recurse `\n  C:\\')],
  // cmd, run from PowerShell, Git Bash or the bare host.
  ['ps cmd rd', pwsh(String.raw`cmd /c rd /s /q C:\Users`)],
  ['ps cmd variable after text', pwsh(String.raw`cmd /c rd /s /q "C:\$name"`)],
  ['ps cmd del star', pwsh(String.raw`cmd /c del /q C:\*`)],
  ['ps cmd whole line', pwsh(String.raw`cmd.exe /c "rd /s /q C:\"`)],
  ['bash cmd', bash(String.raw`cmd //c "rd /s /q C:\\"`)],
  ['bare rd', bare(String.raw`'rd /s /q C:\Windows'`)],
  ['bare rd switches after', bare(String.raw`'rd C:\ /s /q'`)],
  ['bare del star', bare(String.raw`'del /f /s /q C:\*.*'`)],
  ['bare root of current drive', bare('rd /s /q \\\\')],
  ['bare userprofile', bare('rd /s /q %USERPROFILE%')],
  ['bare userprofile quoted', bare('rd /s /q "%USERPROFILE%"')],
  ['bare chain', bare(String.raw`"cd /d D:\work\app && rd /s /q D:\"`)],
  ['bare if exist', bare(String.raw`"if exist C:\x rd /s /q C:\"`)],
  ['bare at sign', bare(String.raw`'@rd /s /q C:\'`)],
  ['bare for', bare(String.raw`"for %i in (a) do rd /s /q C:\"`)],
  ['bare caret', bare(String.raw`'r^d /s /q C:\'`)],
  ['cmd in pwsh heredoc', pwsh(String.raw`cmd /c "rmdir /s /q d:\"`)],
  ['bash heredoc on the device', bash("bash <<'EOF'\nrm -rf ~\nEOF")],
  ['sh here-string on the device', bash("sh <<< 'rm -rf /'")],
  // Monitor runs the same commands.
  ['server substitution', `echo $(ssh device-bash <<'SH'\nrm -rf ~\nSH\n)`],
  // The command line in an option.
  ['remote command option', 'ssh -o RemoteCommand="rm -rf ~" device'],
  ['remote command option joined', "ssh -oRemoteCommand='rm -rf ~' device"],
  ['remote command option after the host', String.raw`ssh device -o "RemoteCommand=rd /s /q C:\"`],
  // Nested deeper than the check reads, with a removal in it.
  ['too deep', bare(`"${'cmd /c '.repeat(8)}rd /s /q C:\\"`)],
  ['too deep in bash', bash(`${'eval '.repeat(9)}rm -rf ~`)],
  // Nested past what the check reads, or past what it can: asked about as unchecked, never let through.
  ['server defaults nested deep', `ssh device-bash <<SH\nrm -rf ${'${a:-'.repeat(20000)}~\nSH`],
  ['deep cd then a glob', bash(`${'cd x; '.repeat(300)}rm -rf *`)],
  ['cmd do do do', bare(`"${'do '.repeat(20000)}rd /s /q C:\\"`)],
];

// Commands that must pass: removals in the project and in temporary folders, text that only mentions a removal, and
// commands for computers that are none of the user's.
const PASS: [string, string][] = [
  ['dist', bash('rm -rf dist')],
  ['project dist', bash("cd '/d/work/app' && rm -rf dist node_modules")],
  ['absolute dist', bash('rm -rf /d/work/app/dist')],
  ['project glob below', bash('rm -rf /d/work/app/dist/*')],
  ['cache glob', bash('rm -rf node_modules/.cache/*')],
  ['one file', bash('rm notes.txt')],
  ['tmp file', bash('rm -rf /tmp/build-1234')],
  ['windows temp', bash('rm -rf /c/Users/67575/AppData/Local/Temp/x')],
  ['home subfolder', bash('rm -rf ~/.cache/pip')],
  ['variable alone', bash('rm -rf "$DIR"')],
  ['variable sub path', bash('rm -rf "$DIR/build"')],
  ['guarded glob', bash('rm -rf "${DIR:?}"/*')],
  ['quoted star', bash('rm -rf "$DIR/*"')],
  ['bound positional', bash(`find . -name '*.tmp' -exec sh -c 'rm -rf "$1"/*' _ {} \\;`)],
  ['function positional', bash('clean() { rm -rf "$1"/*; }\nclean build')],
  ['substitution not recursive', bash('rm "$(ls *.log | head -1)"')],
  ['substitution in path', bash('rm -rf "build/$(date +%s)"')],
  ['pwd sub path', bash('D=$(pwd); rm -rf "$D/dist"')],
  ['mnt deep', bash('rm -rf /mnt/data/project/build')],
  ['media not recursive', bash('rm /media/alex/USB/file.txt')],
  ['logs one glob', bash('rm -rf logs/*.log')],
  ['after known cd glob', bash("cd '/d/work/app/logs' && rm -rf a/*")],
  ['echo', bash('echo "rm -rf /"')],
  ['echo unquoted', bash('echo rm -rf /')],
  ['grep', bash("grep -rn 'rm -rf ~' .")],
  ['comment', bash('# rm -rf /\nls')],
  ['commit message', bash('git commit -m "never rm -rf /"')],
  ['printf', bash("printf '%s\\n' 'rm -rf ~'")],
  ['heredoc to file', bash("cat > notes.md <<'EOF'\nrm -rf /\nEOF")],
  ['git rm', bash('git rm -r --cached /c/Users/x')],
  ['docker rm', bash('docker rm -f web')],
  ['npm rm', bash('npm rm lodash')],
  ['not a device', "ssh build-server <<'SH'\nrm -rf /\nSH"],
  ['not a device bare', "ssh example.com 'rm -rf /'"],
  ['device-like host', "ssh mydevice-bash <<'SH'\nrm -rf /\nSH"],
  ['server rm', 'rm -rf ./build'],
  ['server echo', 'echo "ssh device-bash rm -rf /"'],
  ['wrong shell', bash('Remove-Item C:\\ -Recurse')],
  ['ps dist', pwsh(String.raw`Remove-Item -Recurse -Force dist`)],
  [
    'ps project dist',
    pwsh(
      String.raw`Set-Location -LiteralPath 'D:\work\app'` + '\nRemove-Item -Recurse -Force .\\dist',
    ),
  ],
  ['ps absolute dist', pwsh(String.raw`Remove-Item D:\work\app\dist -Recurse -Force`)],
  ['ps project itself', pwsh(String.raw`Remove-Item D:\work\app -Recurse -Force`)],
  ['ps temp', pwsh(String.raw`Remove-Item $env:TEMP\build -Recurse -Force`)],
  ['ps variable', pwsh('Remove-Item -Recurse -Force $path')],
  ['ps variable sub path', pwsh('Remove-Item "$root\\dist" -Recurse')],
  ['ps literal star', pwsh(String.raw`Remove-Item -LiteralPath 'C:\work\app\*' -Recurse`)],
  ['ps star in name', pwsh(String.raw`Remove-Item .\dist\*.map`)],
  ['ps include filter', pwsh(String.raw`Remove-Item .\dist -Include *.map -Recurse`)],
  ['ps registry', pwsh(String.raw`Remove-Item HKCU:\Software\App -Recurse`)],
  ['ps env drive', pwsh('Remove-Item Env:FOO')],
  ['ps share', pwsh(String.raw`Remove-Item \\server\share\build -Recurse`)],
  ['ps write-host', pwsh(String.raw`Write-Host 'Remove-Item C:\ -Recurse'`)],
  ['ps comment', pwsh(String.raw`# Remove-Item C:\ -Recurse` + '\nGet-Date')],
  ['ps block comment', pwsh(String.raw`<# Remove-Item C:\ -Recurse #>` + '\nGet-Date')],
  ['ps here-string', pwsh("$s = @'\nRemove-Item C:\\ -Recurse\n'@\n$s.Length")],
  ['ps remove-itemproperty', pwsh(String.raw`Remove-ItemProperty -Path HKCU:\x -Name y`)],
  ['ps git rm', pwsh('git rm -r --cached C:\\')],
  ['ps whatif still dist', pwsh(String.raw`Remove-Item .\build\out -Recurse -WhatIf`)],
  ['ps errorvariable', pwsh(String.raw`Remove-Item .\dist -Recurse -ErrorAction SilentlyContinue`)],
  ['cmd dist', bare('rd /s /q dist')],
  ['cmd dist star', bare(String.raw`'del /q dist\*'`)],
  ['cmd project dist', bare(String.raw`'rd /s /q D:\work\app\dist'`)],
  ['cmd files by type', bare("'del /q *.log'")],
  ['cmd echo', bare(String.raw`'echo rd /s /q C:\'`)],
  ['cmd rem', bare(String.raw`"rem rd /s /q C:\ & dir"`)],
  ['cmd variable', bare('rd /s /q %BUILD_DIR%')],
  ['ps cmd dist', pwsh(String.raw`cmd /c rd /s /q dist`)],
  ['ps cmd dist star', pwsh(String.raw`cmd /c del /q dist\*`)],
  ['ps cmd variable alone', pwsh('cmd /c rd /s /q $dir')],
  ['empty', bash('')],
  ['ssh no command', 'ssh device-bash'],
  ['remote command option in the project', 'ssh -o RemoteCommand="rm -rf dist" device'],
  ['remote command option of another kind', 'ssh -o ConnectTimeout=5 device "rm -rf dist"'],
  ['too deep without a removal', bare(`"${'cmd /c '.repeat(8)}dir"`)],
  // Found by a second reviewer (Codex): a default the server's shell puts in, PowerShell's `-PSPath` and a prefix of
  // `-Filter`, a lower-case variable that is not `$HOME`, and an empty operand.
  [
    'server default',
    'unset B\nssh device-bash <<SH\ncd /d/work/app && rm -rf "${B:-dist}/cache"\nSH',
  ],
  [
    'ps pspath is literal',
    pwsh(
      String.raw`Set-Location D:\work\app` +
        '\n' +
        String.raw`Remove-Item -PSPath '.\dist\*' -Force`,
    ),
  ],
  [
    'ps filter prefix',
    pwsh(
      String.raw`Set-Location D:\work\app` +
        '\n' +
        String.raw`Remove-Item -Path .\dist -Filt '*' -Recurse`,
    ),
  ],
  ['sh lower-case home', bash('cd /d/work/app && home=dist && rm -rf "$home"')],
  ['sh empty operand', bash("cd /d/work/app && rm -f -- ''")],
  // Also found by it: cmd's `cd /d`, read as sh too, is no change to the root of D:.
  [
    'cmd cd /d read as sh',
    bare(String.raw`'cd /d "D:\work\app" && rmdir /q /s build\intermediate'`),
  ],
  [
    'cmd cd /d and cmd /c del',
    bare(String.raw`'cd /d "D:\work\app" && cmd /c del /q tmp\build.pid'`),
  ],
];

for (const [name, command] of ASK)
  test(`asks: ${name}`, () => {
    assert.ok(deviceRemoval(command, PROJECT), command);
  });
for (const [name, command] of PASS)
  test(`passes: ${name}`, () => {
    assert.equal(
      deviceRemoval(command, PROJECT),
      undefined,
      `${command}\n${JSON.stringify(deviceRemoval(command, PROJECT))}`,
    );
  });

test('names the target and host', () => {
  assert.deepEqual(deviceRemoval(bash('rm -rf /c/Users/67575'), PROJECT), {
    target: '/c/Users/67575',
    host: 'device-bash',
    rm: true,
  });
  assert.deepEqual(deviceRemoval(bash('rm -rf /mnt/data'), PROJECT), {
    target: '/mnt/data',
    host: 'device-bash',
    rm: true,
    mounted: true,
  });
  assert.equal(deviceRemoval(pwsh(String.raw`Remove-Item C:\* -Recurse`), PROJECT)?.wildcard, true);
  assert.equal(
    deviceRemoval(bare(`"${'cmd /c '.repeat(8)}rd /s /q C:\\"`), PROJECT)?.unchecked,
    true,
  );
});

test('reads PowerShell from standard input after pwsh -Command -', () => {
  const command = `ssh device 'pwsh -Command -' <<'PS'\nif ($true) { Remove-Item -Recurse -Force C:\\ }\nPS`;
  assert.deepEqual(deviceRemoval(command, PROJECT), {
    target: 'C:\\',
    host: 'device',
    rm: false,
  });
});

test('a session without a project still checks the critical paths', () => {
  assert.ok(deviceRemoval(bash('rm -rf ~')));
  assert.equal(deviceRemoval(bash('rm -rf /d/work/app')), undefined);
});

test('reads a long script quickly', () => {
  const lines = Array.from(
    { length: 5000 },
    (_, index) => `echo "line ${index} $(date)" && rm -rf build/${index}`,
  );
  const start = performance.now();
  assert.equal(deviceRemoval(bash(lines.join('\n')), PROJECT), undefined);
  assert.equal(
    deviceRemoval(pwsh(lines.join('\n').replace(/rm -rf/g, 'Remove-Item -Recurse')), PROJECT),
    undefined,
  );
  assert.equal(
    deviceRemoval(
      bare(
        `'${lines
          .slice(0, 500)
          .join(' & ')
          .replace(/rm -rf/g, 'rd /s /q')}'`,
      ),
      PROJECT,
    ),
    undefined,
  );
  assert.ok(deviceRemoval(bash([...lines, 'rm -rf ~'].join('\n')), PROJECT));
  assert.ok(performance.now() - start < 2000, `${performance.now() - start}ms`);
  // An option's value never begins with `-`, so `read -0 -0 …` reads one way (CodeQL: exponential backtracking).
  const read = performance.now();
  assert.equal(deviceRemoval(`ssh device ls; read${' -0'.repeat(5000)} !`, PROJECT), undefined);
  assert.ok(performance.now() - read < 500, `read: ${performance.now() - read}ms`);
  // Repeated forms that once took time out of proportion to their length: each reads its text once.
  for (const [unit, wrap] of [
    ['read ', bash],
    ['read $(', (text: string) => `ssh device ls; ${text}`],
    [' a[', (text: string) => `ssh device ls; ${text}`],
    [';a[', bash],
    [' eval ', bash],
    ['cd x ', bash],
  ] as const) {
    // Sixteen times as long takes about sixteen times as long, not hundreds of times, on a slow machine too.
    // The fastest of three, as a busy machine makes single runs vary threefold.
    const time = (length: number) => {
      const command = wrap(unit.repeat(Math.ceil(length / unit.length)));
      let fastest = Infinity;
      for (let run = 0; run < 3; run++) {
        const begin = performance.now();
        deviceRemoval(command, PROJECT);
        fastest = Math.min(fastest, performance.now() - begin);
      }
      return fastest;
    };
    const short = time(5_000);
    const long = time(80_000);
    assert.ok(long < short * 64 + 100, `${unit}: ${short}ms, then ${long}ms`);
  }
  for (const deep of [
    '$('.repeat(3000),
    '"$('.repeat(3000),
    '`'.repeat(3000),
    '('.repeat(3000),
    'bash -c "'.repeat(500),
  ]) {
    const begin = performance.now();
    deviceRemoval(bash(deep), PROJECT);
    deviceRemoval(pwsh(deep), PROJECT);
    assert.ok(
      performance.now() - begin < 1000,
      `${deep.slice(0, 10)}: ${performance.now() - begin}ms`,
    );
  }
});

test('does not hang or throw on broken scripts', () => {
  for (const command of [
    bash('rm -rf "unterminated'),
    bash("echo 'open"),
    bash('echo $(('),
    bash('echo ${'),
    pwsh('Remove-Item "open'),
    pwsh('@"\nnever closed'),
    pwsh('$('),
    bare('"rd /s /q'),
    bare('%'),
    'ssh device-bash <<',
    'ssh -o',
    '$(((((',
  ])
    deviceRemoval(command, PROJECT);
});

// A redirection at the very end of a line once kept the check reading past it for good, which held the service's
// only thread. Each command is read in a process of its own, so that one that never ends fails here.
test('a redirection that ends the command is read to its end', () => {
  const check = new URL('../src/removal-check.ts', import.meta.url).href;
  const commands = [
    bare('"ls -la /tmp/x.log 2>&1"'),
    bare('"ls >"'),
    bare('"echo hi >2"'),
    bare('"cat file <"'),
    bare('ls 2>&1'),
    bare('"echo \\"'),
    bash('echo "a\\'),
    `ssh device <<'CMD'\ndir 2>&1\nCMD`,
  ];
  const read = spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `const { deviceRemoval } = await import(${JSON.stringify(check)});
for (const command of ${JSON.stringify(commands)}) deviceRemoval(command, ${JSON.stringify(PROJECT)});
process.stdout.write('done');`,
    ],
    { encoding: 'utf8', timeout: 20_000 },
  );
  assert.equal(read.stdout, 'done', read.error?.message ?? read.stderr);
  // A removal followed by a redirection is still asked about.
  assert.ok(deviceRemoval(bare(String.raw`"rd /s /q d:\\ 2>&1"`), PROJECT));
  assert.ok(deviceRemoval(bare('"rm -rf / 2>&1"'), PROJECT));
});
