// The `ccdt` of a test's command lines, loaded once: each message is a command line it runs as `ccdt` runs in a
// process of its own, with the environment given, a standard input that is no terminal and holds the text given, and
// its output and exit code taken apart. See ccdt.mjs.
import { Readable } from 'node:stream';
import { main } from '../../src/main.mjs';

const streams = ['stdout', 'stderr'];
process.on('message', async ({ args, env, input }) => {
  for (const name of Object.keys(process.env)) delete process.env[name];
  Object.assign(process.env, env);
  const stdin = Readable.from(input ? [Buffer.from(input)] : []);
  stdin.isTTY = false;
  Object.defineProperty(process, 'stdin', { configurable: true, get: () => stdin });
  const said = { stdout: '', stderr: '' };
  const writes = {};
  for (const name of streams) {
    writes[name] = process[name].write;
    process[name].write = (chunk, encoding, done) => {
      said[name] += Buffer.isBuffer(chunk) ? chunk.toString() : chunk;
      (typeof encoding === 'function' ? encoding : done)?.();
      return true;
    };
  }
  let status;
  try {
    status = await main(args);
  } catch (error) {
    said.stderr += `${error?.stack ?? error}\n`;
    status = 1;
  } finally {
    for (const name of streams) process[name].write = writes[name];
  }
  process.send({ status, ...said });
});
