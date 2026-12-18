import { randomBytes } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { createProxyServer } from '../apps/server/src/server.ts';

const root = fileURLToPath(new URL('..', import.meta.url));
// Playwright sets FORCE_COLOR. When the parent opted out of colour, passing both
// variables to a fixture plugin adds a Node warning to its actual log output.
if (process.argv.includes('--fresh') && 'NO_COLOR' in process.env) delete process.env.FORCE_COLOR;
async function availablePort(start) {
  for (let port = start; port < start + 20; port++) {
    const probe = createServer();
    const available = await new Promise((resolve, reject) => {
      probe.once('error', (error) =>
        error.code === 'EADDRINUSE' ? resolve(false) : reject(error),
      );
      probe.listen(port, '127.0.0.1', () => probe.close(() => resolve(true)));
    });
    if (available) return port;
  }
  throw new Error('No free local development port');
}
const apiPort = await availablePort(Number(process.env.PROXY_PORT ?? 8787));
const uiPort = await availablePort(Number(process.env.UI_PORT ?? 5173));
const local = process.env.PROXY_RUNTIME_DIR ?? join(root, '.local');
const dataDir = process.env.PROXY_DATA_DIR ?? join(local, 'sessions');
const uiUrl = `http://127.0.0.1:${uiPort}`;
async function simulation(directory, dataDir, port, token = randomBytes(32).toString('base64url')) {
  mkdirSync(directory, { recursive: true });
  if (process.argv.includes('--fresh')) rmSync(dataDir, { recursive: true, force: true });
  const server = createProxyServer({
    token,
    dataDir,
    allowedOrigins: [uiUrl, `http://localhost:${uiPort}`, 'file://', 'null'],
  });
  const serverUrl = await server.listen(port);
  writeFileSync(
    join(directory, 'dev-connection.json'),
    JSON.stringify({ serverUrl: serverUrl.replace('http', 'ws') + '/ws', uiUrl, token }, null, 2) +
      '\n',
    { encoding: 'utf8', mode: 0o600 },
  );
  console.log(`Simulation server: ${serverUrl}`);
  return server;
}
const server = await simulation(local, dataDir, apiPort, process.env.PROXY_TOKEN);
const embedded = process.argv.includes('--browser-tests')
  ? await simulation(join(local, 'embedded'), join(local, 'embedded', 'sessions'), 0)
  : undefined;
console.log(`GUI: ${uiUrl}`);
console.log(`Login details: ${join(local, 'dev-connection.json')} (token is not logged)`);
const vite = spawn(
  process.execPath,
  [
    join(root, 'node_modules/vite/bin/vite.js'),
    '--config',
    join(root, 'apps/desktop/vite.config.ts'),
    '--port',
    String(uiPort),
  ],
  { cwd: root, stdio: 'inherit', windowsHide: true },
);
let stopping = false;
async function stop(code = 0) {
  if (stopping) return;
  stopping = true;
  vite.kill();
  await Promise.all([server.close(), embedded?.close()]);
  process.exitCode = code;
}
vite.on('error', (error) => {
  console.error(error.message);
  void stop(1);
});
vite.on('exit', (code) => {
  if (!stopping) void stop(code ?? 1);
});
process.on('SIGINT', () => {
  void stop();
});
process.on('SIGTERM', () => {
  void stop();
});
