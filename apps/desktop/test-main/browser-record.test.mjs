import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { cleanTerminal, createRecord } from '../electron/browser-record.mjs';
import { parseKeys } from '../electron/browser-toolbox.mjs';

// A page as far as the record reads Puppeteer's: its events, and requests that answer what is asked of them.
function makePage(url = 'https://shop.test/') {
  const page = new EventEmitter();
  const frame = {};
  page.url = () => url;
  page.mainFrame = () => frame;
  page.frame = frame;
  return page;
}
function request(page, url, more = {}) {
  const item = {
    id: more.id,
    method: () => more.method ?? 'GET',
    url: () => url,
    resourceType: () => more.type ?? 'fetch',
    isNavigationRequest: () => !!more.navigation,
    frame: () => more.frame ?? page.frame,
    redirectChain: () => more.redirects ?? [],
    headers: () =>
      more.headers ?? { accept: '*/*', cookie: 'sid=secret', 'sec-fetch-mode': 'cors' },
    postData: () => more.body,
    hasPostData: () => !!more.body,
    response: () => item.answer ?? null,
    failure: () => (more.failure ? { errorText: more.failure } : null),
    // The browser, asked for a body: `reads` counts how often.
    reads: 0,
    client: {
      send: async (method) => {
        assert.equal(method, 'Network.getResponseBody');
        item.reads += 1;
        if (item.gone) throw new Error('No resource with given identifier found');
        return { body: Buffer.from(item.body ?? '').toString('base64'), base64Encoded: true };
      },
    },
  };
  // Of another site than the page, as the browser tells it on the session the test gives (`page.cdp`).
  if (more.sameSite === false)
    page.cdp.emit('Network.requestWillBeSent', {
      requestId: (item.id ??= url),
      request: { url, isSameSite: false },
    });
  page.emit('request', item);
  // The page a navigation asks for arrives.
  if (more.navigation && !more.pending) page.emit('framenavigated', page.frame);
  return item;
}
function respond(page, item, status, body = '', headers = { 'content-type': 'application/json' }) {
  answer(page, item, status, body, headers);
  page.emit('requestfinished', item);
}
// Answered, its body still coming: not ended.
function answer(page, item, status, body = '', headers = { 'content-type': 'application/json' }) {
  item.body = body;
  item.answer = {
    request: () => item,
    status: () => status,
    statusText: () => (status === 200 ? 'OK' : status === 404 ? 'Not Found' : ''),
    fromCache: () => false,
    headers: () => ({ ...headers, 'content-length': String(Buffer.byteLength(body)) }),
  };
  page.emit('response', item.answer);
}
const consoleMessage = (type, text, url, lineNumber) => ({
  type: () => type,
  text: () => text,
  location: () => (url ? { url, lineNumber } : {}),
});

// A console message with values, as DevTools describes them; `answer` is what asking the page for one gives.
const argOf = (object, answer) => ({
  remoteObject: () => object,
  evaluate: async () => {
    if (answer instanceof Error) throw answer;
    return answer === 'never' ? new Promise(() => {}) : answer;
  },
});
const consoleWith = (type, args, url, lineNumber) => ({
  ...consoleMessage(
    type,
    args.map((arg) => `[${arg.remoteObject().type}]`).join(' '),
    url,
    lineNumber,
  ),
  args: () => args,
});
const object = (properties, more = {}) => ({
  type: 'object',
  objectId: 'o1',
  className: 'Object',
  description: 'Object',
  preview: { type: 'object', description: 'Object', overflow: false, properties },
  ...more,
});

test('an object the page logs reads as what it holds, the same in every tool', async () => {
  const page = makePage();
  const record = createRecord();
  record.attach(page);
  request(page, 'https://shop.test/', { navigation: true, type: 'document' });
  const from = record.mark();
  // Flat and small: the event tells it whole.
  page.emit(
    'console',
    consoleWith('error', [
      argOf({ type: 'string', value: 'save failed:' }),
      argOf(
        object([
          { name: 'code', type: 'number', value: '403' },
          { name: 'msg', type: 'string', value: 'denied' },
          { name: 'retry', type: 'boolean', value: 'false' },
          { name: 'next', type: 'object', subtype: 'null', value: 'null' },
        ]),
      ),
    ]),
  );
  // An error with where it was made; an element; an array.
  page.emit(
    'console',
    consoleWith('error', [
      argOf({
        type: 'object',
        subtype: 'error',
        objectId: 'o2',
        description:
          'TypeError: x is undefined\n    at save (https://shop.test/app.js:12:5)\n    at onclick (https://shop.test/:3:1)',
      }),
      argOf({
        type: 'object',
        subtype: 'node',
        objectId: 'o3',
        description: 'button#save.primary',
      }),
      argOf({
        type: 'object',
        subtype: 'array',
        objectId: 'o4',
        preview: {
          overflow: false,
          properties: [
            { name: '0', type: 'number', value: '1' },
            { name: '1', type: 'string', value: 'two' },
          ],
        },
      }),
    ]),
  );
  // Inner objects are asked of the page.
  page.emit(
    'console',
    consoleWith('warn', [
      argOf(
        object([{ name: 'user', type: 'object', value: 'Object' }]),
        '{"user":{"id":7,"roles":["admin"]}}',
      ),
    ]),
  );
  assert.equal(record.messages({ level: 'warning' })[0].text, '{"user":{…}}');
  await record.settled();
  const said = record.troubles(from);
  assert.match(
    said,
    /^\[error\] save failed: \{"code":403,"msg":"denied","retry":false,"next":null\}$/m,
  );
  assert.match(said, /^\[error\] TypeError: x is undefined <button#save\.primary> \[1,"two"\]$/m);
  assert.match(said, /^ {4}at save \(https:\/\/shop\.test\/app\.js:12:5\)$/m);
  const all = record.consoleText();
  assert.match(all, /\[warning\] \{"user":\{"id":7,"roles":\["admin"\]\}\}/);
  assert.match(
    all,
    /\[error\] save failed: \{"code":403,"msg":"denied","retry":false,"next":null\}/,
  );
  // The same text for the code of a run, with where a logged error was made.
  const own = record.messages();
  assert.equal(own[0].text, 'save failed: {"code":403,"msg":"denied","retry":false,"next":null}');
  assert.deepEqual(own[1].stack, [
    'at save (https://shop.test/app.js:12:5)',
    'at onclick (https://shop.test/:3:1)',
  ]);
  assert.equal(own[2].text, '{"user":{"id":7,"roles":["admin"]}}');
});

test('a message with format specifiers reads as the console writes it', async () => {
  const page = makePage();
  const record = createRecord();
  record.attach(page);
  request(page, 'https://shop.test/', { navigation: true, type: 'document' });
  const text = (value) => ({ type: 'string', value });
  const number = (value) => ({ type: 'number', value });
  const log = (...objects) =>
    page.emit(
      'console',
      consoleWith(
        'log',
        objects.map((one) => argOf(one)),
      ),
    );
  // A style is dropped with its value; the words stay.
  log(text('%cWelcome'), text('color: #1677ff; font-weight: bold;'));
  log(text('%c[app]%c ready in %dms'), text('color: red'), text(''), number(41.7));
  log(
    text('%s has %i items at %f each, %o'),
    text('cart'),
    text('3 items'),
    number(2.5),
    object([{ name: 'id', type: 'number', value: '7' }]),
  );
  // Too few values: the specifier stays; more values: they follow; %% is one %.
  log(text('%s and %s'), text('one'));
  log(text('100%% of %d'), number(5), text('extra'), number(6));
  // Not a string first, or a string alone: the event's own text, as it was.
  const own = (said, ...objects) =>
    page.emit('console', {
      ...consoleWith(
        'log',
        objects.map((one) => argOf(one)),
      ),
      text: () => said,
    });
  own('1 %s', number(1), text('%s'));
  own('50%c off', text('50%c off'));
  assert.deepEqual(
    record.messages().map((entry) => entry.text),
    [
      'Welcome',
      '[app] ready in 41ms',
      'cart has 3 items at 2.5 each, {"id":7}',
      'one and %s',
      '100% of 5 extra 6',
      '1 %s',
      '50%c off',
    ],
  );
});

test('what the page throws that is not an error reads as its value', () => {
  const page = makePage();
  const cdp = new EventEmitter();
  const record = createRecord();
  record.attach(page, cdp);
  request(page, 'https://shop.test/', { navigation: true, type: 'document' });
  const frames = {
    callFrames: [
      { functionName: 'save', url: 'https://shop.test/app.js', lineNumber: 11, columnNumber: 4 },
    ],
  };
  const thrown = (exception, text = 'Uncaught') =>
    cdp.emit('Runtime.exceptionThrown', {
      exceptionDetails: { text, exception, stackTrace: frames },
    });
  thrown({
    type: 'object',
    subtype: 'error',
    objectId: 'e1',
    className: 'TypeError',
    description: 'TypeError: x is undefined\n    at make (https://shop.test/app.js:3:1)',
  });
  thrown(
    object([
      { name: 'code', type: 'number', value: '403' },
      { name: 'detail', type: 'object', value: 'Object' },
    ]),
  );
  thrown(object([{ name: 'code', type: 'number', value: '500' }]), 'Uncaught (in promise)');
  thrown({ type: 'string', value: 'oops' });
  // The text alone, as the protocol gives it at times.
  thrown(undefined, 'Uncaught RangeError: too far');
  // Puppeteer's own account of the same is not taken as well.
  const made = new Error('Object');
  made.name = 'Object';
  page.emit('pageerror', made);
  const at = ['at save (https://shop.test/app.js:12:5)'];
  assert.deepEqual(
    record.messages().map((entry) => [entry.text, entry.stack]),
    [
      ['TypeError: x is undefined', at],
      ['Uncaught {"code":403,"detail":{…}}', at],
      ['Uncaught (in promise) {"code":500}', at],
      ['Uncaught oops', at],
      ['RangeError: too far', at],
    ],
  );
});

test('a value the page cannot give in time, or no longer has, leaves the message as the event told it', async () => {
  const page = makePage();
  const record = createRecord();
  record.attach(page);
  request(page, 'https://shop.test/', { navigation: true, type: 'document' });
  const nested = object([{ name: 'inner', type: 'object', value: 'Object' }]);
  page.emit('console', consoleWith('log', [argOf(nested, 'never')]));
  page.emit(
    'console',
    consoleWith('log', [argOf(nested, new Error('Execution context was destroyed'))]),
  );
  page.emit(
    'console',
    consoleWith('log', [
      argOf({ type: 'object', subtype: 'map', objectId: 'o9', description: 'Map(2)' }, ''),
    ]),
  );
  const started = Date.now();
  await record.settled();
  const waited = Date.now() - started;
  assert.ok(waited >= 400 && waited < 1500, `waited ${waited} ms`);
  assert.deepEqual(
    record.messages().map((entry) => [entry.text, entry.times]),
    [
      ['{"inner":{…}}', 2],
      ['Map(2)', undefined],
    ],
  );
  // Long values are cut, each and the whole message; the same value again and again is one line.
  const long = 'x'.repeat(5000);
  page.emit(
    'console',
    consoleWith('log', [
      argOf(object([{ name: 'a', type: 'object', value: 'Object' }]), long),
      argOf(object([{ name: 'b', type: 'object', value: 'Object' }]), long),
      argOf(object([{ name: 'c', type: 'object', value: 'Object' }]), long),
      argOf(object([{ name: 'd', type: 'object', value: 'Object' }]), long),
    ]),
  );
  for (let count = 0; count < 3; count += 1)
    page.emit('console', consoleWith('log', [argOf(nested, '{"inner":{"deep":1}}')]));
  await record.settled();
  const [, , cutShort, repeated] = record.messages();
  assert.match(cutShort.text, /^(x{300}… ){3}x{94}… \(\+207 characters\)$/);
  assert.deepEqual([repeated.text, repeated.times], ['{"inner":{"deep":1}}', 3]);
  // Strings and numbers alone are the event's own text, as before.
  page.emit('console', consoleMessage('log', 'plain words 42'));
  assert.equal(record.messages().at(-1).text, 'plain words 42');
});

test('what a page says and what fails are kept, and said shortly with the step that caused them', async () => {
  const page = makePage();
  const record = createRecord();
  record.attach(page);
  request(page, 'https://shop.test/', { navigation: true, type: 'document' });
  const from = record.mark();
  assert.equal(record.troubles(from), '');

  page.emit('console', consoleMessage('log', 'ready'));
  page.emit('console', consoleMessage('warn', 'old API', 'https://shop.test/app.js', 11));
  const error = new Error('state is not defined');
  error.stack =
    'ReferenceError: state is not defined\n    at add (https://shop.test/app.js:98:36)\n    at HTMLButtonElement.<anonymous> (https://shop.test/app.js:120:3)';
  page.emit('pageerror', error);
  const bad = request(page, 'https://shop.test/api/tasks?filter=done');
  respond(page, bad, 500, '{"error":"no such column"}');
  // The page's own note of that failure is not a second trouble.
  page.emit(
    'console',
    consoleMessage(
      'error',
      'Failed to load resource: the server responded with a status of 500 ()',
      bad.url(),
    ),
  );
  const fine = request(page, 'https://shop.test/api/me');
  respond(page, fine, 200, '{"name":"Sam"}');
  // What the page gave up by itself is not its fault.
  page.emit(
    'requestfailed',
    request(page, 'https://shop.test/api/slow', { failure: 'net::ERR_ABORTED' }),
  );

  assert.deepEqual(record.troubles(from).split('\n'), [
    '[uncaught error] ReferenceError: state is not defined',
    // Where it was thrown; the rest of the stack is in the console tool.
    '    at add (https://shop.test/app.js:98:36)',
    `#2 GET /api/tasks?filter=done → 500 (fetch, ${record.requests({ filter: 'filter=done' })[0].ms} ms, 26 B)`,
    // What the page warned of is counted.
    'Console: 1 warning (console tool).',
  ]);
  // Nothing new since: nothing to say.
  assert.equal(record.troubles(record.mark()), '');
  assert.match(record.consoleText({ level: 'error' }), /HTMLButtonElement/);

  const all = record.consoleText();
  assert.match(all, /^Console since the page loaded: 4 messages, 2 errors, 1 warning\n/);
  assert.match(all, /\[warning\] old API \(\/app\.js:12\)/);
  assert.doesNotMatch(record.consoleText({ level: 'error' }), /old API|ready/);
  assert.match(record.consoleText({ level: 'warning' }), /old API/);
  assert.equal(
    record.consoleText({ filter: 'nothing like it' }),
    'No console messages since the page loaded with "nothing like it".',
  );
  assert.deepEqual(record.messages({ level: 'warning' }), [
    { level: 'warning', text: 'old API', where: 'https://shop.test/app.js:12' },
  ]);

  // The same message again and again is one line.
  for (let count = 0; count < 5; count += 1)
    page.emit('console', consoleMessage('error', 'tick failed'));
  assert.match(record.consoleText(), /\[error\] tick failed \(×5\)/);
  // Counted as said.
  assert.match(
    record.consoleText(),
    /^Console since the page loaded: 9 messages, 7 errors, 1 warning\n/,
  );
});

test('requests are listed by what they tell; one is given in full, without what a closed site keeps private', async () => {
  const page = makePage();
  const record = createRecord();
  record.attach(page);
  assert.match(
    record.networkText(),
    /^No requests since the page loaded\. \(Requests are recorded from/,
  );
  const doc = request(page, 'https://shop.test/', { navigation: true, type: 'document' });
  respond(page, doc, 200, '<html>', { 'content-type': 'text/html' });
  for (const name of ['a.js', 'b.js']) {
    const script = request(page, `https://shop.test/${name}`, { type: 'script' });
    respond(page, script, 200, 'x'.repeat(1500), { 'content-type': 'text/javascript' });
  }
  const image = request(page, 'https://shop.test/logo.png', { type: 'image' });
  respond(page, image, 404, 'no', { 'content-type': 'text/plain' });
  const save = request(page, 'https://shop.test/api/settings', {
    method: 'PUT',
    body: 'name=Sam',
    headers: { 'content-type': 'text/plain', cookie: 'sid=secret' },
  });
  respond(page, save, 415, '{"error":"expected application/json"}', {
    'content-type': 'application/json',
    'set-cookie': 'sid=other',
  });
  request(page, 'https://shop.test/api/stream');

  const list = record.networkText().split('\n');
  // Counted as of now: one is still to come.
  assert.match(
    list[0],
    /^Network since the page loaded: 6 requests, .* 2 failed, 1 still on its way$/,
  );
  // The document, the calls and what failed are listed; the scripts counted.
  assert.match(list[1], /^#1 GET \/ → 200 \(document, \d+ ms, 6 B\)$/);
  assert.match(list[2], /^#4 GET \/logo\.png → 404 \(image, /);
  assert.match(list[3], /^#5 PUT \/api\/settings → 415 \(fetch, /);
  assert.match(list[4], /^#6 GET \/api\/stream → … pending for /);
  assert.equal(
    list[5],
    'Also loaded without fault: 2 scripts 3.0 kB. List them with type (e.g. "script,image") or filter; the slowest or largest with sort.',
  );
  assert.match(
    record.networkText({ type: 'script' }),
    /#2 GET \/a\.js → 200[^\n]*\n#3 GET \/b\.js/,
  );
  // Narrowed, it says of how many.
  assert.match(
    record.networkText({ failed: true }),
    /^Network since the page loaded: 2 of 6 requests \(those that failed\), /,
  );
  assert.equal(
    record.networkText({ filter: 'nowhere' }),
    'No requests since the page loaded match.',
  );
  assert.deepEqual(
    record.requests({ failed: true }).map(({ id, status }) => [id, status]),
    [
      [4, 404],
      [5, 415],
    ],
  );

  const full = await record.requestText(5);
  assert.match(full, /^#5 PUT https:\/\/shop\.test\/api\/settings\nStatus: 415\n/);
  assert.match(
    full,
    /Request headers:\n {2}content-type: text\/plain\n {2}cookie: sid=secret\nRequest body:\nname=Sam\n/,
  );
  assert.match(full, /set-cookie: sid=other/);
  assert.match(full, /Response body:\n\{"error":"expected application\/json"\}$/);
  assert.equal(await record.body(5), '{"error":"expected application/json"}');
  // A site the user has not opened to Claude: its cookies are not shown.
  const closed = await record.requestText(5, { mayRead: () => false });
  assert.doesNotMatch(closed, /sid=secret|sid=other/);
  assert.match(closed, /cookie: \(not shown: this site is not opened to Claude\)/);
  assert.match(await record.requestText(99), /^There is no request #99/);
  await assert.rejects(record.body(99), /no request #99/);
  // A body the browser no longer keeps is said to be gone, not empty.
  doc.gone = true;
  assert.match(await record.requestText(1), /Response body: no longer kept by the browser\.$/);
});

test('of the bodies read, what is shown is kept; whole only the last few asked for whole', async () => {
  const page = makePage();
  const record = createRecord();
  record.attach(page);
  request(page, 'https://shop.test/', { navigation: true, type: 'document' });
  // A page that polls an address answering a 50 kB error page.
  const page500 = (index) => `${String(index).padStart(4, '0')}${'e'.repeat(50_000)}`;
  const polls = Array.from({ length: 30 }, (_item, index) => {
    const poll = request(page, 'https://shop.test/api/poll');
    respond(page, poll, 500, page500(index), { 'content-type': 'text/html' });
    return poll;
  });
  await new Promise((resolve) => setImmediate(resolve));
  // Each read once, as it failed; the request in full says what is shown of it without reading it again.
  assert.deepEqual(
    polls.map((poll) => poll.reads),
    polls.map(() => 1),
  );
  const first = await record.requestText(2);
  assert.match(first, /Response body:\n0000e{5996}… \(\+44004 characters\)$/);
  assert.equal(polls[0].reads, 1);
  // Whole, it is read again: what was read as the request failed is not kept whole.
  assert.equal(await record.body(2), page500(0));
  assert.equal(polls[0].reads, 2);
  // Asked for whole again soon after: kept.
  assert.equal(await record.body(2), page500(0));
  assert.equal(polls[0].reads, 2);
  // The last eight asked for whole are kept whole; the one before them is read again.
  for (let index = 1; index <= 8; index += 1) await record.body(index + 2);
  assert.equal(polls[1].reads, 2);
  await record.body(10);
  assert.equal(polls[8].reads, 2);
  await record.body(2);
  assert.equal(polls[0].reads, 3);
  // The browser no longer has it: what was shown of it is still there to show and to give.
  polls[1].gone = true;
  assert.match(await record.requestText(3), /Response body:\n0001e{5996}… \(\+44004 characters\)$/);
  assert.equal(await record.body(3), `0001${'e'.repeat(5996)}… (+44004 characters)`);
});

test('a new load of the page starts the record anew, and the load before stays readable', () => {
  const page = makePage();
  const record = createRecord();
  record.attach(page);
  request(page, 'https://shop.test/', { navigation: true, type: 'document' });
  page.emit('console', consoleMessage('error', 'first load failed'));
  request(page, 'https://shop.test/api/one');
  // A redirect on the way to a page is not another load.
  request(page, 'https://shop.test/next', { navigation: true, type: 'document' });
  request(page, 'https://shop.test/next/', { navigation: true, type: 'document', redirects: [{}] });
  page.emit('console', consoleMessage('log', 'second load'));
  assert.doesNotMatch(record.consoleText(), /first load failed/);
  assert.match(record.consoleText({ all: true }), /first load failed[\s\S]*second load/);
  assert.deepEqual(
    record.requests().map((entry) => entry.url),
    ['https://shop.test/next', 'https://shop.test/next/'],
  );
  assert.equal(record.requests({ all: true }).length, 4);
});

test('keys to press are a key, or keys held and a key', () => {
  assert.deepEqual(parseKeys('Enter'), { held: [], key: 'Enter' });
  assert.deepEqual(parseKeys('a'), { held: [], key: 'a' });
  assert.deepEqual(parseKeys('+'), { held: [], key: '+' });
  assert.deepEqual(parseKeys('Control+A'), { held: ['Control'], key: 'a' });
  assert.deepEqual(parseKeys('ctrl+shift+Tab'), { held: ['Control', 'Shift'], key: 'Tab' });
  assert.deepEqual(parseKeys('Cmd+K'), { held: ['Meta'], key: 'k' });
  assert.deepEqual(parseKeys('Control++'), { held: ['Control'], key: '+' });
  assert.deepEqual(parseKeys('Shift+ArrowDown'), { held: ['Shift'], key: 'ArrowDown' });
  assert.throws(() => parseKeys('Hyper+A'), /"Hyper" is not a modifier/);
});

test('within a load of the page a trouble is said in full once, then counted; other sites’ are only counted', () => {
  const page = makePage();
  page.cdp = new EventEmitter();
  const record = createRecord();
  record.attach(page, page.cdp);
  request(page, 'https://shop.test/', { navigation: true, type: 'document' });
  // A script of another site, by the browser's account: an error thrown in it is that site's.
  respond(
    page,
    request(page, 'https://ads.example/tag.js', { type: 'script', sameSite: false }),
    200,
  );
  let serial = 0;
  const trouble = () => {
    serial += 1;
    for (let count = 0; count < 5; count += 1)
      page.emit(
        'console',
        consoleMessage('error', 'Mixed Content: blocked', 'https://shop.test/a.js', 3),
      );
    // A counter polled with a new query each time is the same request.
    for (let count = 0; count < 2; count += 1)
      respond(page, request(page, `https://shop.test/track?t=${serial}-${count}`), 500, '');
    page.emit('console', consoleMessage('error', 'ad failed', 'https://ads.example/tag.js', 0));
    page.emit(
      'requestfailed',
      request(page, 'https://ads.example/x.js', {
        type: 'script',
        failure: 'net::ERR_FAILED',
        sameSite: false,
      }),
    );
    // What a page reports home about itself is counted, wherever it goes.
    page.emit(
      'requestfailed',
      request(page, 'https://shop.test/beacon', {
        type: 'ping',
        method: 'POST',
        failure: 'net::ERR_FAILED',
      }),
    );
    page.emit('console', consoleMessage('warn', 'old API'));
  };
  const first = record.mark();
  trouble();
  const said = record.troubles(first).split('\n');
  assert.match(said[0], /^\[error\] Mixed Content: blocked \(\/a\.js:4\) \(×5\)$/);
  assert.match(said[1], /^#\d+ GET \/track\?t=1-0 → 500 /);
  assert.match(said[2], /: 1 error, 2 failed requests \(/);
  assert.equal(said[3], 'Console: 1 warning (console tool).');
  assert.equal(said.length, 4);
  // The same again in this load: the page's own counted; other sites' and the warning not said again.
  const second = record.mark();
  trouble();
  assert.match(record.troubles(second), /^Again [^\n]*: 1 error, 1 failed request$/);
  // Failing another way is another trouble.
  const third = record.mark();
  page.emit(
    'requestfailed',
    request(page, 'https://shop.test/track?t=9', { failure: 'net::ERR_FAILED' }),
  );
  assert.match(record.troubles(third), /^#\d+ GET \/track\?t=9 → ✗ net::ERR_FAILED [^\n]*$/);
  // A new load of the page: all of it is news again.
  request(page, 'https://shop.test/', { navigation: true, type: 'document' });
  const fourth = record.mark();
  trouble();
  assert.equal(record.troubles(fourth).split('\n').length, 4);
  // The tools still give all of it; what failed the same way again within a load is one line.
  assert.match(
    record.networkText({ failed: true, all: true }),
    /GET \/track\?t=1-0 → 500 [^\n]* — and 3 more the same\n/,
  );
});

test('an answer the page left unread stands as answered; a mock’s answer is marked; what came after a mark is given', async () => {
  const page = makePage();
  const record = createRecord();
  record.attach(page);
  request(page, 'https://shop.test/', { navigation: true, type: 'document' });
  respond(page, request(page, 'https://shop.test/api/a'), 200, '{}');
  page.emit('console', consoleMessage('log', 'before'));
  const at = record.mark();
  // Answered 500, then given up with the page before its body was had: a 500, not a request that failed.
  const gone = request(page, 'https://shop.test/api/stats', { failure: 'net::ERR_ABORTED' });
  gone.answer = {
    request: () => gone,
    status: () => 500,
    statusText: () => '',
    fromCache: () => false,
    headers: () => ({ 'content-type': 'application/json' }),
  };
  page.emit('response', gone.answer);
  page.emit('requestfailed', gone);
  // Answered by a mock.
  const mock = request(page, 'https://shop.test/api/profile');
  record.mocked(mock);
  respond(page, mock, 200, '{"name":"Ada"}');
  page.emit('console', consoleMessage('log', 'after'));

  const listed = record.networkText({});
  assert.match(listed, /GET \/api\/stats → 500 \(fetch/);
  assert.doesNotMatch(listed, /ERR_ABORTED/);
  assert.match(listed, /GET \/api\/profile → 200 \(fetch, [^)]*mocked\)/);
  assert.doesNotMatch(listed, /GET \/api\/a → 200 \([^)]*mocked/);
  assert.match(record.troubles(at), /GET \/api\/stats → 500/);
  const profile = record.requests().find((entry) => entry.url.endsWith('/api/profile'));
  assert.match(
    await record.requestText(profile.id),
    /Answered by a mock set in run, not by the server\./,
  );
  // What came after the mark, of requests and of messages.
  assert.deepEqual(
    record
      .requests({ since: at })
      .map((entry) => [new URL(entry.url).pathname, entry.status, entry.mocked]),
    [
      ['/api/stats', 500, undefined],
      ['/api/profile', 200, true],
    ],
  );
  assert.deepEqual(
    record.messages({ since: at }).map((entry) => entry.text),
    ['after'],
  );
  assert.equal(record.messages().length, 2);
});

test('the page being left is not the new page’s trouble; a request still on its way is said', async () => {
  const page = makePage();
  const record = createRecord();
  record.attach(page);
  request(page, 'https://shop.test/', { navigation: true, type: 'document' });
  const from = record.mark();
  // What the page threw before it was left is said: the step did it.
  const thrown = new Error('old page broke');
  thrown.stack = 'Error: old page broke\n    at run (https://shop.test/old.js:1:1)';
  page.emit('pageerror', thrown);
  // Another page is asked for. Until it arrives, what is heard is the old page's: its requests given up.
  request(page, 'https://shop.test/next', { navigation: true, type: 'document', pending: true });
  page.emit('pageerror', new Error('Failed to fetch'));
  page.emit('framenavigated', page.frame);
  page.emit('pageerror', new Error('the new page broke'));
  const slow = request(page, 'https://shop.test/api/stats');
  await new Promise((done) => setTimeout(done, 450));
  const said = record.troubles(from);
  // What the page left threw is said to be of that page; what the new one threw is not.
  assert.match(said, /On the page before this one: \[uncaught error\] Error: old page broke/);
  assert.match(said, /\n\[[^\n]*the new page broke/);
  assert.doesNotMatch(said, /Failed to fetch/);
  assert.match(
    said,
    /^Still on its way, so the page may not be complete: #\d+ GET \/api\/stats \(0\.\d s so far\)$/m,
  );
  // The console keeps all of it.
  assert.match(record.consoleText({ all: true }), /Failed to fetch/);
  // Answered, it is not on its way.
  respond(page, slow, 200, '{}');
  assert.doesNotMatch(record.troubles(from), /Still on/);
});

test('a step waits for the requests for content it set off, not for what the page keeps open by itself', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  const page = makePage('https://shop.test/');
  const cdp = new EventEmitter();
  page.cdp = cdp;
  const record = createRecord();
  record.attach(page, cdp);
  request(page, 'https://shop.test/', { navigation: true, type: 'document' });
  // On its way before the step: the page's own business.
  request(page, 'https://shop.test/api/before');
  const from = record.mark();
  const waited = () => record.unfinished(from).map((entry) => new URL(entry.url).pathname);
  const data = request(page, 'https://shop.test/api/list');
  request(page, 'https://api.elsewhere.test/v1/rows', { type: 'xhr' });
  request(page, 'https://shop.test/chunk.js', { type: 'script' });
  // Not content, or never ending.
  request(page, 'https://shop.test/logo.png', { type: 'image' });
  request(page, 'https://shop.test/beacon', { type: 'ping' });
  request(page, 'https://shop.test/live', { type: 'eventsource' });
  request(page, 'https://shop.test/stream', { headers: { accept: 'text/event-stream' } });
  const told = request(page, 'https://shop.test/told');
  told.answer = {
    request: () => told,
    status: () => 200,
    statusText: () => 'OK',
    fromCache: () => false,
    headers: () => ({ 'content-type': 'text/event-stream' }),
  };
  page.emit('response', told.answer);
  // Of frames: one of another origin (an advertisement), one gone, one of the page's own origin.
  const frame = (url, detached = false) => ({ url: () => url, detached });
  request(page, 'https://ads.test/bid', { frame: frame('https://ads.test/slot') });
  request(page, 'https://shop.test/gone', { frame: frame('https://shop.test/inner', true) });
  request(page, 'https://shop.test/inner-data', { frame: frame('https://shop.test/inner') });
  assert.deepEqual(waited(), ['/api/list', '/v1/rows', '/chunk.js', '/inner-data']);

  // Answered: its body is waited for while it comes, and not once it has stopped coming (a page that never
  // reads it leaves the request open).
  cdp.emit('Network.requestWillBeSent', { requestId: 'B', timestamp: 1 });
  const body = request(page, 'https://shop.test/api/body', { id: 'B' });
  body.answer = {
    request: () => body,
    status: () => 200,
    statusText: () => 'OK',
    fromCache: () => false,
    headers: () => ({}),
  };
  page.emit('response', body.answer);
  t.mock.timers.tick(400);
  cdp.emit('Network.dataReceived', { requestId: 'B' });
  t.mock.timers.tick(400);
  assert.ok(waited().includes('/api/body'));
  t.mock.timers.tick(200);
  assert.ok(!waited().includes('/api/body'));

  // Said with the result while it is still on its way; nothing once it has ended.
  assert.match(
    record.troubles(from),
    /^Still on their way, so the page may not be complete: #\d+ GET \/api\/list \(1\.0 s so far\), #\d+ GET https:\/\/api\.elsewhere\.test\/v1\/rows \(1\.0 s so far\), #\d+ GET \/chunk\.js \(1\.0 s so far\) and 1 more$/m,
  );
  respond(page, data, 200, '[]');
  assert.ok(!waited().includes('/api/list'));
});

test('of another site only data is waited for, and briefly; the data that came is named once a load', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  const page = makePage('https://news.test/');
  const cdp = new EventEmitter();
  page.cdp = cdp;
  const record = createRecord();
  record.attach(page, cdp);
  request(page, 'https://news.test/', { navigation: true, type: 'document' });
  const from = record.mark();
  const paths = (entries) => entries.map((entry) => new URL(entry.url).pathname);
  // Another site's script (a counter's) is not waited for; its data briefly; the page's own site's, long.
  request(page, 'https://ip.counter.test/locate.js', { type: 'script', sameSite: false });
  request(page, 'https://api.other.test/quotes', { sameSite: false });
  const rows = request(page, 'https://api.news.test/rows?page=1');
  assert.deepEqual(paths(record.awaited(from)), ['/quotes', '/rows']);
  t.mock.timers.tick(2100);
  assert.deepEqual(paths(record.awaited(from)), ['/rows']);
  // Of what is still on its way, only the page's own site's is said.
  const said = record.troubles(from);
  assert.match(
    said,
    /^Still on its way, so the page may not be complete: #\d+ GET https:\/\/api\.news\.test\/rows\?page=1 \(2\.1 s so far\)$/m,
  );
  assert.doesNotMatch(said, /counter|quotes/);

  // What came, by size, three at most; another site's, a failed one and one not answered are not named.
  respond(page, rows, 200, 'x'.repeat(12_000));
  for (const [path, length] of [
    ['/api/user', 300],
    ['/api/menu', 900],
    ['/api/tags', 40],
  ])
    respond(page, request(page, `https://news.test${path}`), 200, 'x'.repeat(length));
  respond(page, request(page, 'https://news.test/api/broken'), 500, '{}');
  request(page, 'https://news.test/api/late');
  assert.match(
    record.fetchedText(from),
    /^Requests answered \(the whole body: response\(id\) in run\): #\d+ GET https:\/\/api\.news\.test\/rows\?page=1 → 200 \(12 kB\), #\d+ GET \/api\/user → 200 \(300 B\), #\d+ GET \/api\/menu → 200 \(900 B\) and 1 more \(network tool\)$/,
  );
  // One answered whose body is still coming is on its way, not yet named as answered: never both in one result.
  const step = record.mark();
  const save = request(page, 'https://news.test/api/save', { method: 'POST', body: '{"a":1}' });
  answer(page, save, 200, '{"ok":true}');
  t.mock.timers.tick(300);
  assert.equal(record.fetchedText(step), '');
  assert.match(
    record.troubles(step),
    /^Still on its way, .*#\d+ POST \/api\/save \(0\.3 s so far\)$/m,
  );
  // Ended, it is named by the step after, once.
  page.emit('requestfinished', save);
  const after = record.mark();
  assert.match(
    record.fetchedText(after),
    /^Requests answered \(the whole body: response\(id\) in run\): #\d+ POST \/api\/save → 200 \(11 B\)$/,
  );
  assert.doesNotMatch(record.troubles(after), /\/api\/save/);
  assert.equal(record.fetchedText(after), '');
  // Said once a load of the page for each address, whatever its query.
  const next = record.mark();
  respond(page, request(page, 'https://api.news.test/rows?page=2'), 200, '[]');
  assert.equal(record.fetchedText(next), '');
  request(page, 'https://news.test/', { navigation: true, type: 'document' });
  const again = record.mark();
  respond(page, request(page, 'https://api.news.test/rows?page=1'), 200, '[]');
  assert.match(record.fetchedText(again), /#\d+ GET https:\/\/api\.news\.test\/rows\?page=1 → 200/);
});

test('an address the page asks again by itself as soon as a long-held request there is answered is its loop: not waited for', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  const page = makePage('https://chat.test/');
  const record = createRecord();
  record.attach(page);
  request(page, 'https://chat.test/', { navigation: true, type: 'document' });
  // A long poll, held 20 s; a slow report, held 6 s.
  const poll = request(page, 'https://chat.test/poll?since=1');
  const report = request(page, 'https://chat.test/report');
  t.mock.timers.tick(6000);
  respond(page, report, 200, '{}');
  // A step begins a second later and asks for the report again: slow data asked for, not a loop.
  t.mock.timers.tick(1000);
  const from = record.mark();
  request(page, 'https://chat.test/report');
  request(page, 'https://chat.test/send', { method: 'POST' });
  // The step's message answers the long poll, and the page asks there again at once.
  t.mock.timers.tick(13_000);
  respond(page, poll, 200, '[]');
  request(page, 'https://chat.test/poll?since=2');
  assert.deepEqual(
    record.unfinished(from).map((entry) => new URL(entry.url).pathname),
    ['/report', '/send'],
  );
  // And so it stays, however long the next one is held.
  const after = record.mark();
  request(page, 'https://chat.test/poll?since=3');
  assert.deepEqual(record.unfinished(after), []);
});

test('a request that failed says why, where the error alone does not; a page still loading is said to be', async () => {
  const page = makePage();
  const cdp = new EventEmitter();
  const record = createRecord();
  record.attach(page, cdp);
  cdp.emit('Network.requestWillBeSent', { requestId: 'A', timestamp: 100 });
  const doc = request(page, 'https://shop.test/', { navigation: true, type: 'document', id: 'A' });
  respond(page, doc, 200, '<html>', { 'content-type': 'text/html' });
  cdp.emit('Network.loadingFinished', { requestId: 'A', timestamp: 100.01, encodedDataLength: 6 });
  cdp.emit('Page.domContentEventFired', { timestamp: 100.02 });
  const from = record.mark();
  // Refused by the browser's CORS check: the error is net::ERR_FAILED, the reason is the browser's own.
  cdp.emit('Network.requestWillBeSent', { requestId: 'B', timestamp: 100.03 });
  const cors = request(page, 'https://api.other.test/data', {
    id: 'B',
    failure: 'net::ERR_FAILED',
  });
  cdp.emit('Network.loadingFailed', {
    requestId: 'B',
    timestamp: 100.04,
    errorText: 'net::ERR_FAILED',
    corsErrorStatus: { corsError: 'MissingAllowOriginHeader', failedParameter: '' },
  });
  page.emit('requestfailed', cors);
  // Told the other way round: the page's event first.
  cdp.emit('Network.requestWillBeSent', { requestId: 'C', timestamp: 100.05 });
  const blocked = request(page, 'http://shop.test/old.js', {
    id: 'C',
    type: 'script',
    failure: 'net::ERR_BLOCKED_BY_CLIENT',
  });
  page.emit('requestfailed', blocked);
  cdp.emit('Network.loadingFailed', {
    requestId: 'C',
    timestamp: 100.06,
    errorText: 'net::ERR_BLOCKED_BY_CLIENT',
    blockedReason: 'mixed-content',
  });
  // An error that says it all is left as it is.
  cdp.emit('Network.requestWillBeSent', { requestId: 'D', timestamp: 100.07 });
  const refused = request(page, 'https://shop.test/api/x', {
    id: 'D',
    failure: 'net::ERR_CONNECTION_REFUSED',
  });
  cdp.emit('Network.loadingFailed', {
    requestId: 'D',
    timestamp: 100.08,
    errorText: 'net::ERR_CONNECTION_REFUSED',
  });
  page.emit('requestfailed', refused);
  // Still on its way.
  cdp.emit('Network.requestWillBeSent', { requestId: 'E', timestamp: 100.09 });
  request(page, 'https://shop.test/api/slow', { id: 'E' });

  assert.deepEqual(
    record.requests({ failed: true }).map((entry) => [entry.url, entry.status, entry.failure]),
    [
      [
        'https://api.other.test/data',
        undefined,
        'net::ERR_FAILED (CORS: MissingAllowOriginHeader)',
      ],
      ['http://shop.test/old.js', undefined, 'net::ERR_BLOCKED_BY_CLIENT (blocked: mixed-content)'],
      ['https://shop.test/api/x', undefined, 'net::ERR_CONNECTION_REFUSED'],
    ],
  );
  const text = record.networkText();
  assert.match(
    text,
    /^Network since the page loaded: 5 requests, 6 B over the wire, 3 failed, 1 still on its way\. DOMContentLoaded at 20 ms, not loaded yet\n/,
  );
  assert.match(
    text,
    /GET https:\/\/api\.other\.test\/data → ✗ net::ERR_FAILED \(CORS: MissingAllowOriginHeader\)/,
  );
  assert.match(
    await record.requestText(2),
    /^#2 GET https:\/\/api\.other\.test\/data\nFailed: net::ERR_FAILED \(CORS: MissingAllowOriginHeader\)\n/,
  );
  assert.match(record.troubles(from), /\/api\/x → ✗ net::ERR_CONNECTION_REFUSED /);
  // Loaded, it says when.
  cdp.emit('Page.loadEventFired', { timestamp: 100.1 });
  assert.match(record.networkText(), /DOMContentLoaded at 20 ms, load at 100 ms\n/);
});

test('times are the browser’s own: when a request went out, how long its answer was waited for, what came over the wire', async () => {
  const page = makePage();
  const cdp = new EventEmitter();
  const record = createRecord();
  record.attach(page, cdp);
  cdp.emit('Network.requestWillBeSent', { requestId: 'A', timestamp: 100 });
  const doc = request(page, 'https://shop.test/', { navigation: true, type: 'document', id: 'A' });
  cdp.emit('Network.responseReceived', { requestId: 'A', timestamp: 100.01 });
  respond(page, doc, 200, '<html>\n<script>\nconst payload = state.tags;\n</script>', {
    'content-type': 'text/html',
  });
  cdp.emit('Network.loadingFinished', {
    requestId: 'A',
    timestamp: 100.012,
    encodedDataLength: 5566,
  });
  cdp.emit('Page.domContentEventFired', { timestamp: 100.011 });
  cdp.emit('Page.loadEventFired', { timestamp: 100.012 });
  // A slow call to the server: nearly all of its time is waiting for the answer to begin.
  cdp.emit('Network.requestWillBeSent', { requestId: 'B', timestamp: 100.012 });
  const stats = request(page, 'https://shop.test/api/stats', { id: 'B' });
  cdp.emit('Network.responseReceived', { requestId: 'B', timestamp: 103.229 });
  respond(page, stats, 200, '{}');
  cdp.emit('Network.loadingFinished', {
    requestId: 'B',
    timestamp: 103.23,
    encodedDataLength: 254,
  });

  const text = record.networkText();
  assert.match(
    text,
    /^Network since the page loaded: 2 requests, 5\.8 kB over the wire\. DOMContentLoaded at 11 ms, load at 12 ms\n/,
  );
  assert.match(text, /#1 GET \/ → 200 \(document, at 0 ms, 12 ms, 5\.6 kB\)/);
  assert.match(text, /#2 GET \/api\/stats → 200 \(fetch, at 12 ms, 3218 ms: 3217 waiting, 254 B\)/);
  assert.deepEqual(record.requests({ filter: 'stats' })[0], {
    id: 2,
    method: 'GET',
    url: 'https://shop.test/api/stats',
    type: 'fetch',
    status: 200,
    start: 12,
    ms: 3218,
    wait: 3217,
    bytes: 254,
  });
  // The slowest, the largest.
  assert.match(record.networkText({ sort: 'time', top: 1 }), /The 1 that took longest:\n#2 /);
  assert.match(record.networkText({ sort: 'size', top: 1 }), /The 1 largest:\n#1 /);
  assert.match(
    await record.requestText(2),
    /Timing: sent 12 ms into the page's load, waiting for the server 3217 ms, receiving 1 ms/,
  );
  // A request sent on elsewhere is two, each with its own times.
  cdp.emit('Network.requestWillBeSent', { requestId: 'C', timestamp: 104 });
  const old = request(page, 'https://shop.test/old', { id: 'C' });
  cdp.emit('Network.requestWillBeSent', {
    requestId: 'C',
    timestamp: 104.05,
    redirectResponse: { status: 302 },
  });
  respond(page, old, 302, '');
  const moved = request(page, 'https://shop.test/new', { id: 'C', redirects: [old] });
  cdp.emit('Network.responseReceived', { requestId: 'C', timestamp: 104.25 });
  respond(page, moved, 200, '{}');
  cdp.emit('Network.loadingFinished', { requestId: 'C', timestamp: 104.3, encodedDataLength: 90 });
  const hops = record.requests({ filter: '/old' }).concat(record.requests({ filter: '/new' }));
  assert.deepEqual(
    hops.map(({ url, ms, bytes }) => [url, ms, bytes]),
    [
      ['https://shop.test/old', 50, 0],
      ['https://shop.test/new', 250, 90],
    ],
  );
  // The line an error points at, as the page was given it.
  assert.equal(
    await record.sourceAt('https://shop.test/#top', 3, 16),
    'const payload = state.tags;',
  );
  assert.equal(await record.sourceAt('https://shop.test/', 99), '');
  assert.equal(await record.sourceAt('https://elsewhere.test/a.js', 1), '');
});

test('several loads of the page are told apart when all are asked for', () => {
  const page = makePage();
  const record = createRecord();
  record.attach(page);
  request(page, 'https://shop.test/', { navigation: true, type: 'document' });
  page.emit('console', consoleMessage('error', 'first load failed'));
  request(page, 'https://shop.test/settings', { navigation: true, type: 'document' });
  page.emit('console', consoleMessage('error', 'second load failed'));
  assert.equal(
    // Which load, and when.
    record.consoleText({ all: true }).replace(/at \d\d:\d\d:\d\d/g, 'at 00:00:00'),
    [
      'Console kept: 2 messages, 2 errors',
      '— load 1 of https://shop.test/, at 00:00:00 —',
      '[error] first load failed',
      '— load 2 of https://shop.test/settings, at 00:00:00 —',
      '[error] second load failed',
    ].join('\n'),
  );
  assert.doesNotMatch(record.consoleText(), /load of|first load/);
  assert.match(
    record.networkText({ all: true }),
    /— load 1 of https:\/\/shop\.test\/, at [\d:]+ —\n#1 [\s\S]*— load 2 of https:\/\/shop\.test\/settings, at [\d:]+ —\n#2 /,
  );
});

test('a terminal’s output reads as its screen would: control sequences, carriage returns and backspaces taken out', () => {
  // Colours and other CSI sequences.
  assert.equal(
    cleanTerminal('\x1b[1;32mgreen\x1b[0m and \x1b[38;5;208morange\x1b[m'),
    'green and orange',
  );
  assert.equal(cleanTerminal('\x1b[2J\x1b[H\x1b[?25lready\x1b[?25h'), 'ready');
  // OSC ended by BEL, and by ST (ESC \): a title, a shell's mark, a link.
  assert.equal(cleanTerminal('\x1b]0;user@box: ~\x07$ '), '$ ');
  assert.equal(cleanTerminal('\x1b]633;A\x1b\\$ \x1b]633;B\x1b\\'), '$ ');
  assert.equal(
    cleanTerminal('see \x1b]8;;https://example.com\x1b\\the docs\x1b]8;;\x1b\\ now'),
    'see the docs now',
  );
  // Bracketed paste switched on and off, and its markers.
  assert.equal(cleanTerminal('\x1b[?2004h$ \x1b[200~pasted\x1b[201~\x1b[?2004l'), '$ pasted');
  // Line ends; a line written over (a progress bar) keeps what was written last; a sequence cut off at the end.
  assert.equal(cleanTerminal('one\r\ntwo\r\r\nthree'), 'one\ntwo\nthree');
  assert.equal(cleanTerminal('10%\r50%\r100%\r\ndone'), '100%\ndone');
  assert.equal(cleanTerminal('\x1b(B\x1b=ab\bc\x07\x00'), 'ac');
  assert.equal(cleanTerminal('half\x1b]0;tit'), 'half');
  // Typed: a carriage return is Enter.
  assert.equal(cleanTerminal('ls\rcd /\r', { input: true }), 'ls\ncd /\n');
});

test('what comes over a page’s WebSockets is kept and read back: text joined and cleaned, binary counted, since a mark', () => {
  const page = makePage();
  const cdp = new EventEmitter();
  const record = createRecord();
  record.attach(page, cdp);
  request(page, 'https://shop.test/', { navigation: true, type: 'document' });
  assert.match(
    record.received(),
    /^This page has opened no WebSocket since Claude first used the tab/,
  );
  const frame = (name, id, opcode, payloadData) =>
    cdp.emit(`Network.webSocketFrame${name}`, { requestId: id, response: { opcode, payloadData } });
  cdp.emit('Network.webSocketCreated', { requestId: 'T', url: 'wss://shop.test/terminal' });
  assert.match(
    record.received(),
    /^Nothing received\. #1 wss:\/\/shop\.test\/terminal is connecting\.$/,
  );
  cdp.emit('Network.webSocketHandshakeResponseReceived', {
    requestId: 'T',
    response: { status: 101 },
  });
  // A terminal's output, cut into frames in the middle of a sequence and of a line.
  frame('Received', 'T', 1, '\x1b]0;user@box: ~\x07Welcome to \x1b[1;3');
  frame('Received', 'T', 1, '2mbox\x1b[0m\r\n\x1b[?2004h$ ');
  frame('Received', 'T', 2, 'AAECAw==');
  frame('Sent', 'T', 1, 'l');
  const at = record.mark();
  frame('Sent', 'T', 1, 's');
  frame('Sent', 'T', 1, '\r');
  frame('Received', 'T', 1, 'ls\x1b[?2004l\r\r\nfile-a  file-b\r\n$ ');
  // Another socket: messages, each a whole.
  cdp.emit('Network.webSocketCreated', { requestId: 'Q', url: 'wss://quotes.example/live' });
  frame('Received', 'Q', 1, '{"AAPL":187.2}');
  frame('Received', 'Q', 1, '{"AAPL":187.4}');

  assert.deepEqual(record.sockets(), [
    { id: 1, url: 'wss://shop.test/terminal', state: 'open', received: 4, sent: 3 },
    { id: 2, url: 'wss://quotes.example/live', state: 'open', received: 2, sent: 0 },
  ]);
  assert.equal(
    record.received({ socket: 1 }),
    'Welcome to box\n$ ls\nfile-a  file-b\n$ \n(and 1 binary frame, 4 B, not shown)',
  );
  assert.match(
    record.received({ socket: 1, raw: true }),
    /^\x1b\]0;user@box: ~\x07Welcome to \x1b\[1;32mbox/,
  );
  // What came after the mark: this step's.
  assert.equal(record.received({ socket: 'terminal', since: at }), 'ls\nfile-a  file-b\n$ ');
  assert.equal(record.sent({ socket: 1 }), 'ls\n');
  assert.equal(record.sent({ socket: 1, since: at }), 's\n');
  // Each socket under its name when several are read.
  assert.equal(
    record.received({ since: at }),
    '— #1 wss://shop.test/terminal —\nls\nfile-a  file-b\n$ \n— #2 wss://quotes.example/live —\n{"AAPL":187.2}\n{"AAPL":187.4}',
  );
  assert.match(
    record.sent({ socket: 2 }),
    /^Nothing sent\. #2 wss:\/\/quotes\.example\/live is open\.$/,
  );
  assert.match(
    record.received({ socket: 'nowhere' }),
    /^No socket of this page matches "nowhere"\. Its sockets: #1 wss:\/\/shop\.test\/terminal, #2 /,
  );
  // A terminal's socket that carries messages of its own as well: each of those on a line.
  cdp.emit('Network.webSocketCreated', { requestId: 'M', url: 'wss://shop.test/mixed' });
  frame('Received', 'M', 1, 'Request served by box');
  frame('Received', 'M', 1, '{"type":"ping"}');
  frame('Received', 'M', 1, '\x1b[32mok\x1b[0m\r\n$ ');
  frame('Received', 'M', 1, '{"type":"resize","cols":80}');
  frame('Received', 'M', 1, 'ls\r\n');
  assert.equal(
    record.received({ socket: 'mixed' }),
    'Request served by box\n{"type":"ping"}\nok\n$ \n{"type":"resize","cols":80}\nls',
  );
  cdp.emit('Network.webSocketClosed', { requestId: 'M' });
  // Long: the newest is kept, and it is said how to have more.
  for (let count = 0; count < 500; count += 1) frame('Received', 'Q', 1, `{"tick":${count}}`);
  const long = record.received({ socket: 2 });
  assert.match(
    long,
    /^\(… \d+ characters before these not shown: \{ limit: 16000 \} for more, or mark\(\) before a step/,
  );
  assert.match(long, /\{"tick":499\}$/);
  assert.ok(long.length < 4300);
  assert.match(record.received({ socket: 2, limit: 50_000 }), /^\{"AAPL":187\.2\}/);
  // The network tool says which are open and how to read them; a closed one is not said.
  cdp.emit('Network.webSocketClosed', { requestId: 'Q' });
  assert.equal(record.sockets()[1].state, 'closed');
  respond(page, request(page, 'https://shop.test/api/a'), 200, '{}');
  assert.match(
    record.networkText(),
    /\nOpen WebSockets: #1 wss:\/\/shop\.test\/terminal \(4 in, 3 out\)\. What they carry: received\(\) and sent\(\) in run; sockets\(\) lists them\.\n/,
  );
  // A new load of the page: its sockets are its own; the earlier ones are there with all.
  request(page, 'https://shop.test/next', { navigation: true, type: 'document' });
  assert.deepEqual(record.sockets(), []);
  assert.match(
    record.received(),
    /^This load of the page has opened no WebSocket \(earlier ones: all: true\)\.$/,
  );
  assert.equal(record.received({ socket: 1, all: true }).split('\n')[0], 'Welcome to box');
});

test('what is kept of a long frame or message does not keep the whole of it in memory', () => {
  // A slice of a string keeps the whole string in V8: measured after collecting the garbage.
  setFlagsFromString('--expose-gc');
  const collect = runInNewContext('gc');
  const used = () => {
    collect();
    return process.memoryUsage().heapUsed;
  };
  const page = makePage();
  const cdp = new EventEmitter();
  const record = createRecord();
  record.attach(page, cdp);
  request(page, 'https://shop.test/', { navigation: true, type: 'document' });
  cdp.emit('Network.webSocketCreated', { requestId: 'S', url: 'wss://shop.test/feed' });
  const before = used();
  // Twenty frames and twenty messages of 4 MB each, each made anew as the protocol's message is.
  for (let index = 0; index < 20; index += 1) {
    cdp.emit('Network.webSocketFrameReceived', {
      requestId: 'S',
      response: { opcode: 1, payloadData: `${index}`.padEnd(4_000_000, 'x') },
    });
    page.emit('console', consoleMessage('log', `${index}`.padEnd(4_000_000, 'y')));
  }
  const held = used() - before;
  // What is kept: 64,000 characters of each frame and 2,000 of each message, about 1.3 MB.
  assert.ok(held < 10_000_000, `${(held / 1e6).toFixed(1)} MB held`);
  assert.equal(record.sockets()[0].received, 20);
  assert.equal(record.messages().length, 20);
});
