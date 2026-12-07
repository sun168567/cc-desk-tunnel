import { fork } from 'node:child_process';

// Runs `ccdt` command lines the way a separate `ccdt` process would run each of them, in one process that loads
// Node and ccdt's modules once for the test: a fresh process costs most of a second, the command itself a few
// milliseconds. Each call resolves to `{ status, stdout, stderr }`; `env` is added to this process's environment.
// Calls go one at a time, as a test awaits each before looking at what it changed.
export function ccdtProcess(t) {
  const child = fork(new URL('./ccdt-child.mjs', import.meta.url), {
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  });
  let pending;
  child.on('message', (result) => pending?.resolve(result));
  child.on('exit', (code) => pending?.reject(new Error(`ccdt ended with ${code}`)));
  t.after(() => child.kill());
  return (args, { env = {}, input = '' } = {}) =>
    new Promise((resolve, reject) => {
      pending = { resolve, reject };
      child.send({ args, env: { ...process.env, ...env }, input });
    });
}
