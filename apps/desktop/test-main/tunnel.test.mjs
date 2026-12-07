import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { execFile, spawn } from 'node:child_process';
import { X509Certificate, createHash, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer as createHttpsServer } from 'node:https';
import { connect, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { WebSocket, WebSocketServer } from 'ws';
import { PROTOCOL_VERSION } from '@cc-desk-tunnel/protocol';
import { openProxyBridge } from '../electron/proxy-bridge.mjs';
import { findGitBash } from '../electron/git-bash.mjs';

// The whole execution channel on one machine: the real service over TLS, the real connection bridge, the bundled
// OpenSSH as the device's SSH service and the system's `ssh` as the command the native CLI would run. Only the
// CLI itself is absent. Every connection of the bridge passes a forwarder here, which can cut or stall any of them.
const execute = promisify(execFile);
const vendor = resolve('apps/desktop/vendor');
const available =
  process.platform === 'win32' &&
  (await access(join(vendor, 'openssh/ccdt-sshd.exe')).then(
    () => true,
    () => false,
  ));
const windows = (timeout = 60000) => ({ skip: !available, timeout });
// Run from inside an SSH session, as when Claude runs the tests on this computer, the environment carries the
// state of that session's descriptors for OpenSSH's own children. The `ssh` and `scp` started here are not
// those children, and would wait forever on descriptors they do not have.
for (const name of Object.keys(process.env))
  if (name.endsWith('_POSIX_FD_STATE')) delete process.env[name];
// Named by its identifier: a domain account's name cannot be looked up while the domain is out of reach.
const account =
  available &&
  (
    await execute('pwsh.exe', [
      '-NoLogo',
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      '[Security.Principal.WindowsIdentity]::GetCurrent().User.Value',
    ])
  ).stdout.trim();

async function certificate(directory) {
  const keyPath = join(directory, 'key.pem');
  const certificatePath = join(directory, 'cert.pem');
  // .NET writes both files without touching a certificate store; Windows has no openssl of its own.
  const script = `
$key = [Security.Cryptography.ECDsa]::Create([Security.Cryptography.ECCurve+NamedCurves]::nistP256)
$request = [Security.Cryptography.X509Certificates.CertificateRequest]::new('CN=localhost', $key, 'SHA256')
$certificate = $request.CreateSelfSigned([DateTimeOffset]::Now.AddDays(-1), [DateTimeOffset]::Now.AddDays(1))
[IO.File]::WriteAllText('${keyPath}', $key.ExportPkcs8PrivateKeyPem())
[IO.File]::WriteAllText('${certificatePath}', $certificate.ExportCertificatePem())`;
  await execute('pwsh.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script]);
  return { cert: await readFile(certificatePath), key: await readFile(keyPath) };
}
// Passes TCP connections on to `route(index)`, a port, in the order they arrive. The first of a bridge is its
// control connection, the next the carrier of its execution channel, and any later one a carrier dialed again.
async function forwarder(route) {
  const links = [];
  const server = createServer((client) => {
    const upstream = connect(route(links.length), '127.0.0.1');
    const link = {
      client,
      upstream,
      cut() {
        client.destroy();
        upstream.destroy();
      },
      // Delivers nothing more in either direction, not even that the other side has closed, as a path that
      // silently drops packets does. Each side is left to find out by itself.
      stall() {
        stalled = true;
        client.unpipe(upstream);
        upstream.unpipe(client);
        client.resume();
        upstream.resume();
      },
      get open() {
        return !client.destroyed && !upstream.destroyed;
      },
    };
    let stalled = false;
    links.push(link);
    for (const socket of [client, upstream]) {
      socket.on('error', () => stalled || link.cut());
      socket.on('close', () => stalled || link.cut());
    }
    client.pipe(upstream);
    upstream.pipe(client);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    port: server.address().port,
    links,
    carriers: () => links.slice(1).filter((link) => link.open),
    async close() {
      for (const link of links) link.cut();
      await new Promise((done) => server.close(done));
    },
  };
}
// A native-mode service whose CLI is never started: sign-in, tunnel and probe are real.
async function service() {
  const { createProxyServer } = await import('../../server/src/server.ts');
  const { sshProbe } = await import('../../server/src/tunnel.ts');
  const directory = await mkdtemp(join(tmpdir(), 'tunnel-test-'));
  const tls = await certificate(directory);
  const token = `tunnel-test-${randomUUID()}`;
  const dataDir = join(directory, 'data');
  const server = createProxyServer({
    token,
    dataDir,
    tls,
    claude: { executable: join(directory, 'no-cli') },
    tunnel: {
      // The service is made for Linux, where the login key it writes is private by its file mode. Here it runs
      // on Windows, whose `ssh` refuses a key that inherited access for anyone else from the temporary folder.
      async probe(configPath, host) {
        await execute(
          'icacls.exe',
          [join(dirname(configPath), 'identity'), '/inheritance:r', '/grant:r', `*${account}:F`],
          { windowsHide: true },
        );
        return sshProbe(configPath, host);
      },
    },
  });
  const port = Number(new URL(await server.listen(0)).port);
  return {
    port,
    token,
    dataDir,
    directory,
    fingerprint: new X509Certificate(tls.cert).fingerprint256,
    server,
    async close() {
      await server.close();
      await rm(directory, { recursive: true, force: true });
    },
  };
}
const schedules = 'C:\\任务 目录\\schedules.json';
// A device connected to the service through a forwarder, and what `ssh` on the service's machine can do with it.
// `forward` names a forwarder to share, which the test closes, as the later connections of one program to the same
// service go to the same address.
async function device(
  svc,
  { route = () => svc.port, binaries = {}, config = {}, id = randomUUID(), forward: shared } = {},
) {
  const forward = shared ?? (await forwarder(route));
  let closedByBridge = false;
  const bridge = await openProxyBridge(
    { url: `wss://127.0.0.1:${forward.port}/ws`, fingerprint: svc.fingerprint, ...config },
    {
      openssh: join(vendor, 'openssh'),
      powershell: 'pwsh.exe',
      environment: { CC_DESK_TUNNEL_SCHEDULES: schedules },
      ...binaries,
    },
    () => (closedByBridge = true),
  );
  const local = new WebSocket(bridge.url);
  const messages = [];
  local.on('message', (raw) => messages.push(JSON.parse(raw.toString())));
  await once(local, 'open');
  local.send(
    JSON.stringify({
      type: 'auth',
      protocolVersion: PROTOCOL_VERSION,
      token: svc.token,
      deviceName: '测试设备',
    }),
  );
  local.send(JSON.stringify({ type: 'device', id }));
  async function next(type, seconds = 40) {
    for (const deadline = Date.now() + seconds * 1000; Date.now() < deadline;) {
      const index = messages.findIndex((message) => message.type === type);
      if (index >= 0) return messages.splice(index, 1)[0];
      await delay(20);
    }
    throw new Error(`Timed out waiting for ${type}: ${JSON.stringify(messages)}`);
  }
  return {
    bridge,
    forward,
    local,
    messages,
    next,
    closedByBridge: () => closedByBridge,
    async close() {
      local.terminate();
      await bridge.close();
      if (!shared) await forward.close();
    },
  };
}
const ps = (script) =>
  `"%CC_DESK_TUNNEL_PWSH%" -NoLogo -NoProfile -NonInteractive -EncodedCommand ${Buffer.from(
    `$ProgressPreference='SilentlyContinue';[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false);${script}`,
    'utf16le',
  ).toString('base64')}`;
const configOf = (svc, connectionId) =>
  join(svc.dataDir, 'connections', connectionId, 'ssh_config');
function ssh(svc, connectionId, command, input) {
  return new Promise((done, fail) => {
    const child = execFile(
      'ssh',
      ['-F', configOf(svc, connectionId), 'device', command],
      { timeout: 60000, maxBuffer: 64 * 1024 * 1024, encoding: 'buffer', windowsHide: true },
      (error, stdout, stderr) => (error ? fail(Object.assign(error, { stderr })) : done(stdout)),
    );
    // ssh may be gone before it reads its input (`-O exit`, a refused connection): writing then fails with EPIPE.
    if (input) child.stdin.on('error', () => {}).end(input);
  });
}
// A command that says its process ID and then waits; resolves once it has said it. Both ends are ended with
// the test: the bundled SSH service leaves a command running when its connection goes, with or without a
// tunnel in between, and only ends it with the connection of the whole device.
async function sleeper(t, svc, connectionId) {
  const child = spawn(
    'ssh',
    ['-F', configOf(svc, connectionId), 'device', ps('Write-Output $PID; Start-Sleep 120')],
    { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  const exited = new Promise((done) => child.once('close', (code) => done(code)));
  let output = '';
  child.stdout.on('data', (chunk) => (output += chunk));
  for (let attempt = 0; !/\d+\r?\n/.test(output); attempt++) {
    assert.ok(attempt < 1000, 'the remote command did not start');
    await delay(20);
  }
  const pid = Number(output);
  t.after(() => {
    child.kill();
    if (alive(pid)) process.kill(pid);
  });
  return { child, exited, pid };
}
function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
async function until(check, seconds, what) {
  for (const deadline = Date.now() + seconds * 1000; !(await check());) {
    assert.ok(Date.now() < deadline, `timed out waiting for ${what}`);
    await delay(50);
  }
}
const sha256 = (data) => createHash('sha256').update(data).digest('hex');

// Most tests share one service and one connected device; those that end either make their own.
const shared = {};
function connected() {
  // One attempt for all of them: a connection that fails once would only fail the same way for the next test.
  shared.ready ??= (async () => {
    shared.svc = await service();
    shared.dev = await device(shared.svc);
    const { connectionId } = await shared.dev.next('ready');
    return { svc: shared.svc, dev: shared.dev, connectionId };
  })();
  return shared.ready;
}
after(async () => {
  await shared.dev?.close();
  await shared.svc?.close();
});

test('commands reach the device over the service address alone', windows(), async () => {
  const { svc, dev, connectionId } = await connected();
  assert.equal(
    dev.messages.some((message) => message.type.startsWith('tunnel.')),
    false,
  );
  const output = await ssh(
    svc,
    connectionId,
    ps("Write-Output '通道 成功'; [Console]::Error.Write('err'); exit 0"),
  );
  assert.equal(output.toString().trim(), '通道 成功');
  await assert.rejects(
    ssh(svc, connectionId, ps("[Console]::Error.Write('坏了'); exit 7")),
    (error) => {
      assert.equal(error.code, 7);
      assert.match(error.stderr.toString(), /坏了/);
      return true;
    },
  );
  // What the client gave the SSH service for its commands to read is there for each of them.
  assert.equal(
    (await ssh(svc, connectionId, ps('Write-Output $env:CC_DESK_TUNNEL_SCHEDULES')))
      .toString()
      .trim(),
    schedules,
  );
  // All of them went over the one carrier, which stays, and none is left on it once it has finished.
  assert.equal(dev.forward.links.length, 2);
  assert.equal(dev.forward.carriers().length, 1);
  await until(() => dev.bridge.carried() === 0, 10, 'finished commands to leave the carrier');
});
// A script as the system prompt has Claude send one: on standard input to the host of its shell.
function script(svc, connectionId, host, text) {
  return new Promise((done) => {
    const child = execFile(
      'ssh',
      ['-F', configOf(svc, connectionId), host],
      { timeout: 60000, encoding: 'buffer', windowsHide: true },
      (error, stdout) => done({ code: error?.code ?? 0, stdout: stdout.toString('utf8') }),
    );
    // ssh may be gone before it reads its input (`-O exit`, a refused connection): writing then fails with EPIPE.
    child.stdin.on('error', () => {}).end(text);
  });
}
test(
  'scripts run in PowerShell, and in Git Bash where it is installed, in UTF-8 with their exit code',
  windows(),
  async (t) => {
    const { svc, dev, connectionId } = await connected();
    const bash = await findGitBash();
    const config = await readFile(configOf(svc, connectionId), 'utf8');
    assert.match(config, new RegExp(`^Host device device-pwsh${bash ? ' device-bash' : ''}$`, 'm'));
    // Windows programs a script runs write UTF-8 too, as the console of each command is switched to it.
    assert.deepEqual(
      await script(
        svc,
        connectionId,
        'device-pwsh',
        "Write-Output '通道 pwsh'\ncmd /c echo 中文 cmd\nexit 3\n",
      ),
      { code: 3, stdout: '通道 pwsh\r\n中文 cmd\r\n' },
    );
    // The service tells every window which shells the computer has.
    const listed = dev.messages.findLast((message) => message.type === 'devices');
    assert.deepEqual(listed?.devices.at(-1)?.shells, bash ? ['pwsh', 'bash'] : ['pwsh']);
    if (!bash) {
      t.diagnostic('Git for Windows is not installed: no Git Bash to try');
      return;
    }
    const result = await script(
      svc,
      connectionId,
      'device-bash',
      'printf "%s|" "通道 bash" "$CC_DESK_TUNNEL_SCHEDULES"\ncmd //c echo 中文 cmd\nexit 4\n',
    );
    assert.equal(result.code, 4);
    assert.equal(result.stdout, `通道 bash|${schedules}|中文 cmd\r\n`);
  },
);
test('commands started together each get through', windows(120000), async () => {
  const { svc, dev, connectionId } = await connected();
  // Four times what one address may hold in connections that have not signed in yet.
  const results = await Promise.all(
    Array.from({ length: 16 }, (_, index) => ssh(svc, connectionId, ps(`Write-Output ${index}`))),
  );
  assert.deepEqual(
    results.map((output) => output.toString().trim()),
    Array.from({ length: 16 }, (_, index) => String(index)),
  );
  assert.equal(dev.forward.carriers().length, 1);
  await until(() => dev.bridge.carried() === 0, 10, 'finished commands to leave the carrier');
});
test('large output and input pass unchanged', windows(180000), async () => {
  const { svc, connectionId } = await connected();
  // 48 MiB out of the device, each mebibyte filled with its own number.
  const megabytes = 48;
  const produced = await ssh(
    svc,
    connectionId,
    ps(
      `$out=[Console]::OpenStandardOutput(); $block=[byte[]]::new(1MB); for($i=0;$i -lt ${megabytes};$i++){ [Array]::Fill($block,[byte]($i+1)); $out.Write($block,0,$block.Length) }; $out.Flush()`,
    ),
  );
  const expected = Buffer.alloc(megabytes * 1024 * 1024);
  for (let index = 0; index < megabytes; index++)
    expected.fill(index + 1, index * 1024 * 1024, (index + 1) * 1024 * 1024);
  assert.equal(produced.length, expected.length);
  assert.equal(sha256(produced), sha256(expected));
  // 24 MiB of random bytes into the device, which reports their hash.
  const input = randomBytes(24 * 1024 * 1024);
  const reported = await ssh(
    svc,
    connectionId,
    ps(
      '$hash=[Security.Cryptography.SHA256]::Create().ComputeHash([Console]::OpenStandardInput()); Write-Output ([Convert]::ToHexString($hash).ToLowerInvariant())',
    ),
    input,
  );
  assert.equal(reported.toString().trim(), sha256(input));
});
test('files are copied both ways with scp', windows(180000), async (t) => {
  const { svc, connectionId } = await connected();
  const directory = await mkdtemp(join(tmpdir(), 'tunnel-scp-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const content = randomBytes(12 * 1024 * 1024);
  await writeFile(join(directory, 'source.bin'), content);
  const remote = (name) => `device:${join(directory, name).replaceAll('\\', '/')}`;
  const scp = (from, to) =>
    execute('scp', ['-q', '-F', configOf(svc, connectionId), from, to], {
      timeout: 120000,
      windowsHide: true,
    });
  await scp(join(directory, 'source.bin'), remote('there 副本.bin'));
  await scp(remote('there 副本.bin'), join(directory, 'back.bin'));
  assert.equal(sha256(await readFile(join(directory, 'back.bin'))), sha256(content));
});
test(
  'ending the ssh command ends its connection on the carrier, which stays',
  windows(),
  async (t) => {
    const { svc, dev, connectionId } = await connected();
    await until(() => dev.bridge.carried() === 0, 10, 'earlier commands to leave the carrier');
    const [carrier] = dev.forward.carriers();
    const command = await sleeper(t, svc, connectionId);
    assert.equal(dev.bridge.carried(), 1);
    command.child.kill();
    await command.exited;
    await until(() => dev.bridge.carried() === 0, 10, 'its connection to end');
    assert.deepEqual(dev.forward.carriers(), [carrier]);
  },
);
test(
  'a carrier cut on the way fails the commands on it; the device dials it again and the connection stays',
  windows(),
  async (t) => {
    const { svc, dev, connectionId } = await connected();
    const [carrier] = dev.forward.carriers();
    const first = await sleeper(t, svc, connectionId);
    const second = await sleeper(t, svc, connectionId);
    carrier.cut();
    assert.notEqual(await first.exited, 0);
    assert.notEqual(await second.exited, 0);
    assert.equal(
      (await ssh(svc, connectionId, ps('Write-Output again'))).toString().trim(),
      'again',
    );
    const carriers = dev.forward.carriers();
    assert.equal(carriers.length, 1);
    assert.notEqual(carriers[0], carrier);
    assert.equal(dev.local.readyState, WebSocket.OPEN);
  },
);
test(
  'a carrier that goes silent is given up from both ends instead of hanging for good',
  windows(180000),
  async (t) => {
    const { svc, dev, connectionId } = await connected();
    const command = await sleeper(t, svc, connectionId);
    const [carrier] = dev.forward.carriers();
    const started = Date.now();
    carrier.stall();
    // ssh asks for a sign of life every 10 seconds and gives up after two unanswered ones.
    assert.notEqual(await command.exited, 0);
    const seconds = (Date.now() - started) / 1000;
    assert.ok(seconds > 15 && seconds < 60, `ssh gave up after ${seconds}s`);
    // Each end asks for a sign of life of its own every 15 seconds and gives up after two unanswered ones.
    await until(() => carrier.upstream.destroyed, 60, 'the service to give up the silent carrier');
    await until(() => carrier.client.destroyed, 60, 'the device to give up the silent carrier');
    assert.equal(
      (await ssh(svc, connectionId, ps('Write-Output alive'))).toString().trim(),
      'alive',
    );
    assert.equal(dev.local.readyState, WebSocket.OPEN);
  },
);
test('the carrier takes the system proxy the control connection takes', windows(), async (t) => {
  const svc = await service();
  t.after(() => svc.close());
  const targets = [];
  const proxy = createServer((socket) => {
    socket.once('data', (head) => {
      const target = /^CONNECT (\S+) HTTP/.exec(head.toString())?.[1];
      targets.push(target);
      const upstream = connect(Number(target.split(':')[1]), '127.0.0.1', () => {
        socket.write('HTTP/1.1 200 Connection established\r\n\r\n');
        socket.pipe(upstream);
        upstream.pipe(socket);
      });
      for (const end of [socket, upstream]) {
        end.on('error', () => {});
        end.on('close', () => (end === socket ? upstream : socket).destroy());
      }
    });
  });
  proxy.listen(0, '127.0.0.1');
  await once(proxy, 'listening');
  t.after(() => new Promise((done) => proxy.close(done)));
  const dev = await device(svc, {
    binaries: { resolveProxy: async () => `PROXY 127.0.0.1:${proxy.address().port}; DIRECT` },
  });
  t.after(() => dev.close());
  const { connectionId } = await dev.next('ready');
  assert.equal(
    (await ssh(svc, connectionId, ps('Write-Output proxied'))).toString().trim(),
    'proxied',
  );
  // The control connection and the carrier, each through the proxy.
  const address = `127.0.0.1:${dev.forward.port}`;
  assert.deepEqual(targets, [address, address]);
});
test(
  'a forward reaches an address of the device from the service’s loopback, both ends kept apart',
  windows(),
  async (t) => {
    const svc = await service();
    t.after(() => svc.close());
    // A service of the device's: it reads to the end of what it is sent, then answers and ends.
    const target = createServer({ allowHalfOpen: true }, (socket) => {
      const chunks = [];
      socket.on('data', (chunk) => chunks.push(chunk));
      socket.on('end', () => socket.end(`收到 ${Buffer.concat(chunks).length} 字节`));
    });
    target.listen(0, '127.0.0.1');
    await once(target, 'listening');
    t.after(() => new Promise((done) => target.close(done)));
    const free = createServer().listen(0, '127.0.0.1');
    await once(free, 'listening');
    const port = free.address().port;
    await new Promise((done) => free.close(done));
    let forwards = [
      { id: 'web', name: '测试', port, target: `127.0.0.1:${target.address().port}` },
    ];
    const dev = await device(svc, { binaries: { forwards: () => forwards } });
    t.after(() => dev.close());
    await dev.next('ready');
    assert.deepEqual((await dev.next('forward.state')).forwards, [
      { id: 'web', port, state: 'open' },
    ]);
    const client = connect({ port, host: '127.0.0.1', allowHalfOpen: true });
    const chunks = [];
    client.on('data', (chunk) => chunks.push(chunk));
    await once(client, 'connect');
    // Its end of sending reaches the target as an end; the answer comes back after it.
    client.end(randomBytes(3 * 1024 * 1024));
    await once(client, 'end');
    assert.equal(Buffer.concat(chunks).toString(), `收到 ${3 * 1024 * 1024} 字节`);
    // Turned off, the port closes.
    forwards = [];
    dev.bridge.offerForwards();
    assert.deepEqual((await dev.next('forward.state')).forwards, []);
    const refused = connect(port, '127.0.0.1');
    const [error] = await once(refused, 'error');
    assert.equal(error.code, 'ECONNREFUSED');
  },
);
test(
  'Claude’s forward request reaches the desktop window through the bridge, and the user’s answer goes back',
  windows(),
  async (t) => {
    const svc = await service();
    t.after(() => svc.close());
    const { forwardSocket } = await import('../../server/src/forward-command.ts');
    const free = createServer().listen(0, '127.0.0.1');
    await once(free, 'listening');
    const port = free.address().port;
    await new Promise((done) => free.close(done));
    let forwards = [];
    const id = randomUUID();
    // The desktop client's window says it asks its user; the bridge writes it into the computer's frame.
    const dev = await device(svc, {
      id,
      binaries: { forwards: () => forwards, forwardConsent: true },
    });
    t.after(() => dev.close());
    await dev.next('ready');
    const asked = execute(process.execPath, [
      resolve('apps/server/src/forward-command.ts'),
      forwardSocket(svc.dataDir),
      randomUUID(),
      '--device',
      `device-${id.replaceAll('-', '').slice(0, 6)}`,
      String(port),
      '127.0.0.1:3000',
      'web',
    ]);
    const request = await dev.next('forward.request');
    assert.deepEqual(
      { port: request.port, target: request.target, name: request.name },
      { port, target: '127.0.0.1:3000', name: 'web' },
    );
    // The window keeps the forward, as the user agreed, and answers.
    forwards = [{ id: 'web', name: 'web', port, target: '127.0.0.1:3000' }];
    dev.bridge.offerForwards();
    dev.local.send(
      JSON.stringify({ type: 'forward.answer', requestId: request.requestId, accepted: true }),
    );
    const { stdout } = await asked;
    assert.match(
      stdout,
      new RegExp(`127\\.0\\.0\\.1:${port} on this server now reaches 127\\.0\\.0\\.1:3000`),
    );
  },
);
test(
  'a channel answered by another certificate ends the connection without seeing the secret',
  windows(),
  async (t) => {
    const svc = await service();
    t.after(() => svc.close());
    // Whoever answers the device's later connections in place of the service.
    const directory = await mkdtemp(join(tmpdir(), 'tunnel-impostor-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const impostor = createHttpsServer(await certificate(directory));
    const heard = [];
    new WebSocketServer({ server: impostor }).on('connection', (socket) =>
      socket.on('message', (data) => heard.push(data.toString())),
    );
    impostor.listen(0, '127.0.0.1');
    await once(impostor, 'listening');
    t.after(() => new Promise((done) => impostor.close(done)));
    const dev = await device(svc, {
      route: (index) => (index ? impostor.address().port : svc.port),
    });
    t.after(() => dev.close());
    const failure = await dev.next('connection.error');
    // Not a fault that another attempt would get past.
    assert.equal(failure.code, 'client_failed');
    assert.match(failure.message, /指纹不匹配；未发送任何凭据/);
    await until(() => dev.closedByBridge(), 20, 'the bridge to close');
    assert.deepEqual(heard, []);
    assert.equal(
      dev.messages.some((message) => message.type === 'ready'),
      false,
    );
  },
);
test(
  'disconnecting ends running commands and leaves nothing behind on either side',
  windows(),
  async (t) => {
    const svc = await service();
    t.after(() => svc.close());
    // What the bridge tells of its channel, for ccdt of the computer to leave the commands to it.
    const carrying = [];
    const dev = await device(svc, { binaries: { carrying: (on) => carrying.push(on) } });
    t.after(() => dev.close());
    const { connectionId } = await dev.next('ready');
    assert.deepEqual(carrying, [true]);
    const command = await sleeper(t, svc, connectionId);
    const directory = join(svc.dataDir, 'connections', connectionId);
    assert.equal(existsSync(join(directory, 'identity')), true);
    await dev.bridge.close();
    assert.deepEqual(carrying, [true, false]);
    assert.notEqual(await command.exited, 0);
    await until(() => !alive(command.pid), 20, 'the device command to end');
    await until(() => !existsSync(directory), 10, 'the connection directory to be removed');
    await until(
      () => dev.forward.links.every((link) => !link.open),
      10,
      'every connection to close',
    );
    // The device may connect again at once, and gets a tunnel of its own.
    const again = await device(svc);
    t.after(() => again.close());
    const ready = await again.next('ready');
    assert.notEqual(ready.connectionId, connectionId);
    assert.equal(
      (await ssh(svc, ready.connectionId, ps('Write-Output back'))).toString().trim(),
      'back',
    );
  },
);
test(
  'a command begun while the computer is reconnecting runs once it is back',
  windows(120000),
  async (t) => {
    const svc = await service();
    t.after(() => svc.close());
    const id = randomUUID();
    const forward = await forwarder(() => svc.port);
    t.after(() => forward.close());
    const first = await device(svc, { id, forward });
    t.after(() => first.close());
    await first.next('ready');
    // A window of the same computer, without a channel of its own, keeps its place on the service meanwhile, as
    // a session at work there would.
    const window = await device(svc, { id, config: { tunnel: false } });
    t.after(() => window.close());
    await window.next('ready', 10);
    // The device's place on the service, whose files a session's ssh reads. On Windows `ssh` takes only a key no one
    // else may read: what is written there from now on is given that, as `service` does for a connection's key.
    const door = join(svc.dataDir, 'devices', id);
    await execute('icacls.exe', [door, '/inheritance:r', '/grant:r', `*${account}:(OI)(CI)F`], {
      windowsHide: true,
    });
    await execute(
      'icacls.exe',
      [join(door, 'identity'), '/inheritance:r', '/grant:r', `*${account}:F`],
      { windowsHide: true },
    );
    const keys = async () => [
      await readFile(join(door, 'identity'), 'utf8'),
      await readFile(join(door, 'known_hosts'), 'utf8'),
    ];
    const before = await keys();
    // The connection breaks, every link of it at once, as when the network goes.
    for (const link of forward.links) link.cut();
    await until(() => first.closedByBridge(), 20, 'the bridge to close');
    await delay(500);
    // Claude runs a command before the device is back: the service holds it.
    const held = execute(
      'ssh',
      ['-F', join(door, 'ssh_config'), 'device', ps('Write-Output held')],
      {
        timeout: 90000,
        windowsHide: true,
      },
    );
    await delay(2000);
    // The program connects again to the same address.
    const again = await device(svc, { id, forward });
    t.after(() => again.close());
    await again.next('ready');
    assert.equal((await held).stdout.trim(), 'held');
    // The SSH service of the new connection has the keys of the first.
    assert.deepEqual(await keys(), before);
  },
);
test(
  'a service that stops ends the connection and the commands it carried',
  windows(),
  async (t) => {
    const svc = await service();
    t.after(() => rm(svc.directory, { recursive: true, force: true }));
    const dev = await device(svc);
    t.after(() => dev.close());
    const { connectionId } = await dev.next('ready');
    const command = await sleeper(t, svc, connectionId);
    await svc.server.close();
    assert.notEqual(await command.exited, 0);
    await until(() => dev.closedByBridge(), 20, 'the bridge to close');
    await until(() => !alive(command.pid), 20, 'the device command to end');
    await until(
      () => dev.local.readyState === WebSocket.CLOSED,
      10,
      'the page connection to close',
    );
  },
);

// `ccdt online` carries the computer's commands; a window of ccdt then signs in without a channel of its own.
test(
  'a connection without an execution channel runs its computer’s sessions by another connection’s',
  windows(),
  async (t) => {
    const svc = await service();
    t.after(() => svc.close());
    const id = randomUUID();
    const online = await device(svc, { id });
    t.after(() => online.close());
    await online.next('ready');
    const window = await device(svc, { id, config: { tunnel: false } });
    t.after(() => window.close());
    await window.next('ready', 10);
    assert.equal(
      window.messages.some((message) => message.type.startsWith('tunnel.')),
      false,
    );
    const ask = async (command) => {
      const requestId = randomUUID();
      window.local.send(JSON.stringify({ ...command, requestId }));
      for (const deadline = Date.now() + 20000; Date.now() < deadline;) {
        const reply = window.messages.find(
          (message) => message.requestId === requestId && message.type === 'response',
        );
        if (reply) return reply;
        await delay(20);
      }
      throw new Error(`No answer to ${command.type}`);
    };
    const created = await ask({
      type: 'session.create',
      title: '共用通道',
      projectPath: 'C:\\work',
    });
    assert.equal(created.ok, true);
    const sent = await ask({ type: 'message.send', sessionId: created.sessionId, text: '你好' });
    assert.notEqual(sent.code, 'execution_offline');
    // Without the other connection, nothing carries the computer's commands.
    await online.close();
    await until(
      () =>
        window.messages.some(
          (message) =>
            message.type === 'devices' &&
            message.devices.some((device) => device.id === id && !device.ready),
        ),
      10,
      'the computer to be told unready',
    );
    const late = await ask({ type: 'message.send', sessionId: created.sessionId, text: '还在吗' });
    assert.equal(late.code, 'execution_offline');
  },
);
