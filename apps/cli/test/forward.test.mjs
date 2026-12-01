import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { forwardsOf, readForwards } from '../../desktop/electron/forward-rules.mjs';
import { forwardCommand } from '../src/forward.mjs';
import { t } from '../src/i18n.mjs';

const url = 'wss://example.test/ws';
// A terminal that answers the question with `key`, or no terminal.
function terminal(key) {
  const input = new PassThrough();
  input.isTTY = true;
  input.setRawMode = () => {};
  setTimeout(() => input.write(key), 20);
  return input;
}
const noTerminal = Object.assign(new PassThrough(), { isTTY: false });
function run(base, args, input = noTerminal) {
  const said = [];
  let printed = '';
  return forwardCommand(base, url, args, {
    say: (text) => said.push(text),
    out: (text) => (printed += text),
    input,
    output: new PassThrough(),
  }).then((code) => ({ code, said, printed }));
}

test('ccdt forward adds and turns on only with a person at the terminal; removing and turning off ask nothing', async (t_) => {
  const base = mkdtempSync(join(tmpdir(), 'ccdt-forward-'));
  t_.after(() => rmSync(base, { recursive: true, force: true }));
  // Without a terminal, as Claude over ssh, it is refused and nothing is kept.
  await assert.rejects(run(base, ['add', '8080', '127.0.0.1:3000', 'web']), {
    message: t('cli:forward.needsTerminal'),
  });
  await assert.rejects(run(base, ['on']), { message: t('cli:forward.needsTerminal') });
  assert.deepEqual(readForwards(base), { enabled: false, services: {} });
  // A forward that cannot be kept is refused before the question.
  await assert.rejects(run(base, ['add', '80', '127.0.0.1:3000'], terminal('\r')), {
    phrase: { key: 'desktop:forward.invalid' },
  });
  // Declined at the terminal.
  assert.equal((await run(base, ['add', '8080', '127.0.0.1:3000', 'web'], terminal('q'))).code, 1);
  assert.deepEqual(forwardsOf(base, url), []);
  // Agreed: kept, and listed with the execution channel.
  assert.equal((await run(base, ['add', '8080', '127.0.0.1:3000', 'web'], terminal('\r'))).code, 0);
  assert.deepEqual(forwardsOf(base, url), [
    { id: 'web', name: 'web', port: 8080, target: '127.0.0.1:3000' },
  ]);
  const listed = await run(base, []);
  assert.match(listed.printed, /^SSH /m);
  assert.match(listed.printed, /^web +.*127\.0\.0\.1:8080.*127\.0\.0\.1:3000$/m);
  assert.equal((await run(base, ['on'], terminal('\r'))).code, 0);
  assert.equal(readForwards(base).enabled, true);
  assert.equal((await run(base, ['off'])).code, 0);
  assert.equal(readForwards(base).enabled, false);
  assert.equal((await run(base, ['remove', '8080'])).code, 0);
  assert.deepEqual(forwardsOf(base, url), []);
  assert.equal((await run(base, ['what'])).code, 2);
});
