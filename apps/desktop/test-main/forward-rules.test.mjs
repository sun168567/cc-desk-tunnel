import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  forwardsFile,
  forwardsOf,
  newForwardId,
  offeredFor,
  parseTarget,
  readForwards,
  removeForward,
  saveForward,
  setForwarding,
} from '../electron/forward-rules.mjs';

const url = 'wss://example.invalid/ws';
function base(t) {
  const directory = mkdtempSync(join(tmpdir(), 'forward-rules-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

test('targets are a host or an IP address with a port', () => {
  assert.deepEqual(parseTarget('127.0.0.1:3000'), { host: '127.0.0.1', port: 3000 });
  assert.deepEqual(parseTarget(' nas.lan:5432 '), { host: 'nas.lan', port: 5432 });
  assert.deepEqual(parseTarget('[::1]:8080'), { host: '::1', port: 8080 });
  for (const wrong of ['', 'localhost', ':80', 'host:0', 'host:70000', 'a b:80', 'http://x:80'])
    assert.equal(parseTarget(wrong), undefined, wrong);
});

test('forwards are kept per service and offered only while forwarding is on', (t) => {
  const directory = base(t);
  assert.deepEqual(readForwards(directory), { enabled: false, services: {} });
  const web = { id: 'web', name: '开发', port: 18080, target: '127.0.0.1:3000' };
  saveForward(directory, url, web);
  saveForward(directory, 'wss://other.invalid/ws', { ...web, id: 'db', target: '10.0.0.2:5432' });
  assert.deepEqual(forwardsOf(directory, url), [web]);
  // Off until the user turns it on.
  assert.deepEqual(offeredFor(directory, url), []);
  setForwarding(directory, true);
  assert.deepEqual(offeredFor(directory, url), [web]);
  assert.equal(offeredFor(directory, 'wss://EXAMPLE.invalid:443/ws').length, 1);
  // The same ID replaces; another port already used for the service is refused.
  saveForward(directory, url, { ...web, target: '127.0.0.1:3001' });
  assert.equal(forwardsOf(directory, url)[0].target, '127.0.0.1:3001');
  assert.throws(
    () => saveForward(directory, url, { ...web, id: 'web2' }),
    (error) => error.phrase.key === 'desktop:forward.portUsed',
  );
  assert.throws(
    () => saveForward(directory, url, { ...web, id: 'x', port: 80 }),
    (error) => error.phrase.key === 'desktop:forward.invalid',
  );
  assert.equal(newForwardId(directory, url, 'Web'), 'web1');
  assert.equal(newForwardId(directory, url, '数据库'), 'fwd');
  assert.equal(removeForward(directory, url, 'web'), true);
  assert.equal(removeForward(directory, url, 'web'), false);
  assert.deepEqual(forwardsOf(directory, url), []);
});

test('a file edited by hand keeps what is valid in it and drops the rest', (t) => {
  const directory = base(t);
  writeFileSync(
    forwardsFile(directory),
    JSON.stringify({
      enabled: 'yes',
      services: {
        [url]: [
          { id: 'ok', port: 20000, target: 'localhost:22' },
          { id: 'Bad ID', port: 20001, target: 'localhost:22' },
          { id: 'low', port: 22, target: 'localhost:22' },
          { id: 'nowhere', port: 20002, target: 'localhost' },
        ],
      },
    }),
  );
  const read = readForwards(directory);
  assert.equal(read.enabled, false);
  assert.deepEqual(
    read.services[url].map((forward) => forward.id),
    ['ok'],
  );
  writeFileSync(forwardsFile(directory), 'not json');
  assert.deepEqual(readForwards(directory), { enabled: false, services: {} });
  setForwarding(directory, true);
  assert.equal(JSON.parse(readFileSync(forwardsFile(directory), 'utf8')).enabled, true);
});
