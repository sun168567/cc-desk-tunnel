// What a page said and asked for while Claude has had it: its console messages, its uncaught errors and its
// network requests, kept from the moment Claude's session is on the tab. A developer's first questions about a
// page ("why does this button do nothing", "which request failed") are answered from here, without first setting
// up listeners and making the fault happen again.
//
// Built on the events of Puppeteer's Page. What is kept is bounded; a new load of the page starts a new chapter,
// and the one before it stays readable until its room is needed.

const CONSOLE_LIMIT = 500;
const REQUEST_LIMIT = 1000;
const TEXT_LIMIT = 2000;
// A value the page logged (an object, an array) is written out to about this many characters, and a message
// of such values to about OBJECTS_LIMIT. What the console event itself does not tell is asked of the page,
// for so long at most; meanwhile and failing that, the message reads as the event tells it.
const VALUE_LIMIT = 300;
const OBJECTS_LIMIT = 1000;
const DESCRIBE_WAIT_MS = 500;
// Messages whose values are being asked of the page at once: a page that logs objects in a loop is not
// answered for each.
const DESCRIBING_MOST = 20;
// WebSockets: the last SOCKET_LIMIT sockets, and of all of them together the last FRAME_LIMIT frames or
// FRAMES_TEXT_LIMIT characters of text, whichever is reached first; one frame's text is kept to FRAME_TEXT_LIMIT.
const SOCKET_LIMIT = 50;
const FRAME_LIMIT = 5000;
const FRAMES_TEXT_LIMIT = 2_000_000;
const FRAME_TEXT_LIMIT = 64_000;
// What received() and sent() give unless asked for more, and at most.
const SOCKET_TEXT_LIMIT = 4000;
const SOCKET_TEXT_MOST = 50_000;
const BODY_LIMIT = 6000;
// Response bodies kept whole: those of the last WHOLE_BODIES requests whose body was asked for, and of those
// no more than WHOLE_TEXT characters together (the last one asked for is kept whatever its size). Of any other
// body, and of one read only because its request failed, what requestText shows of it (BODY_LIMIT characters)
// is kept; the whole is read from the browser again when it is asked for.
const WHOLE_BODIES = 8;
const WHOLE_TEXT = 8_000_000;
// Listed one by one; the rest of a page's requests (its scripts, styles, pictures) are counted.
const TELLING = new Set(['document', 'fetch', 'xhr', 'websocket', 'eventsource', 'other']);
// What a step waits for after it (`unfinished`): the requests that bring the page its content, as Playwright MCP
// waits for them after an action (document, stylesheet, script, xhr, fetch). Pictures, fonts, media, sockets,
// event streams and beacons change no text of the page, or never end.
export const AWAITED = new Set(['document', 'stylesheet', 'script', 'xhr', 'fetch']);
// How long a request is waited for, from when it went out: one of the page's own site (by registrable domain, as
// the browser tells it: api.example.com is www.example.com's) long enough for a slow dashboard's data; one of
// another site (a counter's, an advertiser's, a widget's) briefly, and only where it may be data (fetch, XHR):
// another site's script, style sheet or document is not waited for at all.
export const REQUEST_WAIT_MS = 8000;
const OTHER_SITE_WAIT_MS = 2000;
// An answer whose body has stopped coming for so long is not waited for further: a page that looked at the status
// and never read the body leaves its request open for ever, and so does a stream between its messages.
const BODY_IDLE_MS = 500;
// The page's own loop at an address (a long poll): a request there held unanswered this long, and asked again
// within AGAIN_MS of its answer with no step begun in between (a step begins with a mark): the page asked, not
// Claude asking for slow data once more. Requests to such an address are the page's business, not a step's.
const HELD_MS = 5000;
const AGAIN_MS = 1500;
// Headers every request carries, which say nothing about this one.
const ROUTINE =
  /^(sec-|accept-encoding$|accept-language$|connection$|keep-alive$|host$|date$|transfer-encoding$|user-agent$|upgrade-insecure-requests$)/i;
const LEVELS = { error: 'error', warn: 'warning', warning: 'warning', assert: 'error' };

// The start of a text, as a string of its own: in V8 a slice of a string keeps the whole string in memory,
// and what is kept here is kept long.
const startOf = (text, limit) =>
  text.length > limit ? Buffer.from(text.slice(0, limit)).toString() : text;
const cut = (text, limit) => {
  const value = String(text ?? '');
  return value.length > limit
    ? `${startOf(value, limit)}… (+${value.length - limit} characters)`
    : value;
};
// How many bytes, said shortly; and a count of things. Shared with browser-inspect.mjs.
export const size = (bytes) =>
  bytes === undefined || bytes === null
    ? ''
    : bytes < 1000
      ? `${Math.round(bytes)} B`
      : bytes < 1_000_000
        ? `${(bytes / 1000).toFixed(bytes < 10_000 ? 1 : 0)} kB`
        : `${(bytes / 1_000_000).toFixed(1)} MB`;
export const plural = (count, word) => `${count} ${word}${count === 1 ? '' : 's'}`;
const isText = (type = '') =>
  /^text\/|json|xml|javascript|ecmascript|x-www-form-urlencoded|svg|graphql/i.test(type);

// An address of a request as short as it can be said: within the page's own site only the path. (A link of the
// page, in browser-snapshot.mjs, keeps its #place as well.) Shared with browser-inspect.mjs.
export function shortUrl(url, origin, limit = 140) {
  let shown = String(url ?? '');
  try {
    const parsed = new URL(shown);
    if (origin && parsed.origin === origin) shown = parsed.pathname + parsed.search;
  } catch {
    /* As written. */
  }
  return shown.length > limit ? `${shown.slice(0, limit - 1)}…` : shown;
}

// What a terminal would show of the text a program wrote to it, without what only moves the cursor or colours
// it: escape sequences (CSI, OSC ended by BEL or by ESC \, the string sequences, two-character escapes),
// carriage returns (a line written over keeps its last writing), backspaces and other control characters.
// `input`: text typed into a terminal, where a carriage return is Enter.
/* eslint-disable no-control-regex */
export function cleanTerminal(text, { input = false } = {}) {
  let out = String(text ?? '')
    // OSC: a window title, a link, a shell's marks; ended by BEL or ST, or by the end of what came.
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\|$)/g, '')
    // DCS, SOS, PM, APC: ended by ST.
    .replace(/\x1b[P^_X][^\x1b]*(?:\x1b\\|$)/g, '')
    // CSI: colours, cursor moves, modes (bracketed paste among them).
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    // An escape and one character (a character set, keypad mode, saving the cursor).
    .replace(/\x1b[ -/]*[0-~]?/g, '')
    .replace(/\r+\n/g, '\n');
  out = input
    ? out.replace(/\r/g, '\n')
    : out
        .split('\n')
        .map((line) => line.split('\r').findLast((part) => part !== '') ?? '')
        .join('\n');
  for (let pass = 0; pass < 50 && /[^\n\x08]\x08/.test(out); pass += 1)
    out = out.replace(/[^\n\x08]\x08/g, '');
  return out.replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '').replace(/\n{3,}/g, '\n\n');
}
/* eslint-enable no-control-regex */

// A value of a console message as far as the event tells it (DevTools' remote object and its preview):
// a primitive, an error with the first lines of its stack, an element as markup names it, a small flat object
// or array as JSON. `whole: false` where the preview leaves something out (what is inside an inner object,
// properties past the first few, the end of a long string): that is asked of the page.
export function valueSaid(object = {}) {
  const { type, subtype, value, unserializableValue, description = '', preview } = object;
  if (type === 'string') return { text: String(value), whole: true };
  if (unserializableValue !== undefined) return { text: String(unserializableValue), whole: true };
  if (type === 'undefined') return { text: 'undefined', whole: true };
  if (subtype === 'null') return { text: 'null', whole: true };
  if (type !== 'object' && type !== 'function') return { text: String(value), whole: true };
  if (type === 'function') {
    const first = description.split('\n')[0];
    return { text: `ƒ ${first.length > 80 ? `${first.slice(0, 80)}…` : first}`, whole: true };
  }
  if (subtype === 'error') {
    const lines = description.split('\n');
    return {
      text: lines[0],
      whole: true,
      frames: lines
        .filter((line) => /^\s+at /.test(line))
        .slice(0, 3)
        .map((line) => line.trim()),
    };
  }
  if (subtype === 'node') return { text: `<${description}>`, whole: true };
  if (subtype === 'regexp' || subtype === 'date') return { text: description, whole: true };
  const array = subtype === 'array';
  if (!preview || (!array && subtype)) return { text: description || 'Object', whole: false };
  let whole = !preview.overflow;
  const items = (preview.properties ?? []).map((item) => {
    let said = item.value ?? '';
    if (item.type === 'string') {
      // A long string is cut in the preview.
      if (said.endsWith('…')) whole = false;
      said = JSON.stringify(said);
    } else if (item.type === 'object' && item.subtype !== 'null') {
      whole = false;
      said = item.subtype === 'array' ? '[…]' : '{…}';
    } else if (item.type === 'function' || item.type === 'accessor') {
      whole = false;
      said = item.type === 'function' ? 'ƒ' : '(getter)';
    }
    return array ? said : `${JSON.stringify(item.name)}:${said}`;
  });
  const text = array ? `[${items.join(',')}]` : `{${items.join(',')}}`;
  return {
    text: whole ? text : `${text.slice(0, -1)}${preview.overflow ? ',…' : ''}${text.slice(-1)}`,
    whole,
  };
}

// The values of a console message as the console writes them: where the first is a string with format
// specifiers and more follow, %s %d %i %f %o %O take the values after it in turn and %c (a style) takes one and
// writes nothing; what is left over follows. `objects` are the values' remote objects, `texts` how each reads.
export function formatValues(objects, texts) {
  const first = objects[0];
  if (first?.type !== 'string' || objects.length < 2 || !/%[sdifoOc%]/.test(texts[0])) return texts;
  let next = 1;
  const formatted = texts[0].replace(/%([sdifoOc%])/g, (all, kind) => {
    if (kind === '%') return '%';
    if (next >= objects.length) return all;
    const object = objects[next];
    const text = texts[next];
    next += 1;
    if (kind === 'c') return '';
    const plain = object.value ?? object.unserializableValue;
    const primitive = !object.objectId && object.type !== 'symbol';
    if (kind === 'd' || kind === 'i') return String(primitive ? parseInt(plain, 10) : NaN);
    if (kind === 'f') return String(primitive ? parseFloat(plain) : NaN);
    return text;
  });
  return [formatted, ...texts.slice(next)];
}

/* eslint-disable no-undef */
// Asked in the page: a value as JSON, written only as far as `limit` characters (an object too large to write
// whole is not walked whole, for the page waits while it is). Elements are named as in markup and errors by
// their message; what JSON would drop (undefined, a function) is said.
function brief(value, limit) {
  const tag = (node) => {
    if (node.nodeType !== 1) return node.nodeName.toLowerCase();
    const classes =
      typeof node.className === 'string' && node.className.trim()
        ? '.' + node.className.trim().split(/\s+/).slice(0, 3).join('.')
        : '';
    return '<' + node.localName + (node.id ? '#' + node.id : '') + classes + '>';
  };
  let out = '';
  const path = new Set();
  const write = (item, depth) => {
    if (out.length > limit) return;
    if (item === null) return void (out += 'null');
    switch (typeof item) {
      case 'string':
        return void (out += JSON.stringify(
          item.length > limit ? item.slice(0, limit) + '…' : item,
        ));
      case 'number':
      case 'boolean':
        return void (out += String(item));
      case 'undefined':
        return void (out += 'undefined');
      case 'bigint':
        return void (out += item + 'n');
      case 'symbol':
        return void (out += item.toString());
      case 'function':
        return void (out += 'ƒ ' + (item.name || 'anonymous'));
    }
    if (typeof Node === 'function' && item instanceof Node) return void (out += tag(item));
    if (item instanceof Error) return void (out += JSON.stringify(item.name + ': ' + item.message));
    if (item instanceof Date)
      return void (out += JSON.stringify(isNaN(item) ? 'Invalid Date' : item.toISOString()));
    if (item instanceof RegExp) return void (out += String(item));
    if (path.has(item)) return void (out += '"[circular]"');
    const listed = Array.isArray(item) || ArrayBuffer.isView(item);
    if (depth >= 8) return void (out += listed ? '[…]' : '{…}');
    path.add(item);
    try {
      if (listed || item instanceof Set) {
        out += item instanceof Set ? 'Set[' : '[';
        let index = 0;
        for (const entry of listed ? Array.prototype.values.call(item) : item.values()) {
          if (out.length > limit) break;
          if (index++) out += ',';
          write(entry, depth + 1);
        }
        out += ']';
        return;
      }
      const pairs =
        item instanceof Map
          ? item.entries()
          : Object.keys(item).map((key) => {
              try {
                return [key, item[key]];
              } catch (error) {
                return [key, '(' + error + ')'];
              }
            });
      out += item instanceof Map ? 'Map{' : '{';
      let index = 0;
      for (const [key, entry] of pairs) {
        if (out.length > limit) break;
        if (index++) out += ',';
        out += JSON.stringify(String(key)) + ':';
        write(entry, depth + 1);
      }
      out += '}';
    } finally {
      path.delete(item);
    }
  };
  write(value, 0);
  return out;
}
/* eslint-enable no-undef */

export function createRecord() {
  const messages = [];
  const requests = [];
  const byRequest = new WeakMap();
  let serial = 0;
  let requestSerial = 0;
  // The load of the page the entries belong to.
  let chapter = 0;
  let origin = '';
  let pageUrl = '';
  // The browser's own clock for each request (seconds, the same clock for all), by the request's id and how
  // many times it was sent on elsewhere: when it went out, when its answer began, when it ended, and what
  // came over the wire; and whether it is of the site of the page's document, by the browser's own account
  // (`isSameSite`, which knows sites such as co.uk and github.io). Kept when the page's debugging session is
  // given to `attach`.
  const clock = new Map();
  const hops = new Map();
  // Each load of the page: where to, its first request, and when the page said it was ready.
  const loads = new Map();
  // The page's WebSockets, by the browser's id for each, and what came and went over them.
  const sockets = [];
  const socketByKey = new Map();
  const frames = [];
  let socketSerial = 0;
  let frameSerial = 0;
  let framesText = 0;
  // When the page last sent or received anything.
  let stirred = Date.now();
  const tick = (key) => {
    stirred = Date.now();
    let entry = clock.get(key);
    if (!entry) {
      clock.set(key, (entry = {}));
      if (clock.size > 3000) clock.delete(clock.keys().next().value);
    }
    return entry;
  };
  const keyOf = (requestId) => `${requestId}#${hops.get(requestId) ?? 0}`;
  // The page's main frame, once attached; addresses the page keeps asking again (HELD_MS), and when a request
  // held long at each last ended.
  let mainFrame = () => null;
  const loops = new Set();
  const heldEnded = new Map();
  const addressOf = (entry) => `${entry.method} ${entry.url.split(/[?#]/)[0]}`;

  // Between a new page being asked for and its arrival, what is heard is still the old page's.
  let leavingUntil = 0;
  const alike = (one, other) =>
    one.chapter === other.chapter &&
    one.level === other.level &&
    one.text === other.text &&
    one.where === other.where;
  // A message whose text is still being made (`pending`) is not taken for the one before it until it is made.
  function say(entry) {
    const last = messages[messages.length - 1];
    if (last && !last.pending && !entry.pending && alike(last, { chapter, ...entry })) {
      last.times += 1;
      last.seq = ++serial;
      return last;
    }
    const made = {
      seq: ++serial,
      chapter,
      times: 1,
      // Said by the page being left, after the next one was asked for (its requests given up, mostly).
      ...(Date.now() < leavingUntil ? { late: true } : {}),
      ...entry,
    };
    messages.push(made);
    if (messages.length > CONSOLE_LIMIT) messages.splice(0, messages.length - CONSOLE_LIMIT);
    return made;
  }
  // The message at `at` taken into the one before it, where it says the same.
  const fold = (at) => {
    const one = messages[at];
    const before = messages[at - 1];
    if (!one || !before || one.pending || before.pending || !alike(before, one)) return;
    before.times += one.times;
    before.seq = Math.max(before.seq, one.seq);
    messages.splice(at, 1);
  };
  // The values of a message that the console event did not tell whole, asked of the page. The page may have
  // gone on meanwhile (another document, the values gone): the message then stays as the event told it.
  const describing = new Set();
  // `join(texts)`: the message the values make.
  function describe(entry, args, told, join) {
    let timer;
    const work = Promise.race([
      Promise.all(
        told.map((one, index) =>
          one.whole
            ? one.text
            : args[index].evaluate(brief, VALUE_LIMIT).then(
                (text) => (typeof text === 'string' && text ? text : one.text),
                () => one.text,
              ),
        ),
      ),
      new Promise((resolve) => (timer = setTimeout(() => resolve(null), DESCRIBE_WAIT_MS))),
    ])
      .then((texts) => {
        if (texts) entry.text = join(texts);
      })
      .catch(() => {})
      .finally(() => {
        clearTimeout(timer);
        delete entry.pending;
        describing.delete(work);
        // Made, it may be the message before it said again, or the one after it this one.
        const at = messages.indexOf(entry);
        if (at < 0) return;
        fold(at + 1);
        fold(at);
      });
    describing.add(work);
  }
  // `objects`: the values' remote objects, for the format of the first (formatValues).
  const joinValues = (texts, objects = []) =>
    cut(
      formatValues(
        objects,
        texts.map((text) => (text.length > VALUE_LIMIT ? `${text.slice(0, VALUE_LIMIT)}…` : text)),
      ).join(' '),
      OBJECTS_LIMIT,
    );
  const whereOf = (location) =>
    location?.url
      ? `${location.url}${location.lineNumber !== undefined ? `:${location.lineNumber + 1}` : ''}`
      : '';

  function attach(page, cdp) {
    const main = () => page.mainFrame();
    mainFrame = main;
    cdp?.on('Network.requestWillBeSent', (event) => {
      if (event.redirectResponse) {
        // Sent on elsewhere: the request before it ended here.
        tick(keyOf(event.requestId)).ended = event.timestamp;
        hops.set(event.requestId, (hops.get(event.requestId) ?? 0) + 1);
        if (hops.size > 3000) hops.delete(hops.keys().next().value);
      }
      const entry = tick(keyOf(event.requestId));
      entry.sent = event.timestamp;
      entry.sameSite = event.request?.isSameSite;
    });
    cdp?.on('Network.responseReceived', (event) => {
      tick(keyOf(event.requestId)).answered = event.timestamp;
    });
    // When the body last came (this program's clock): not a stir of the page, as a stream would never be still.
    cdp?.on('Network.dataReceived', (event) => {
      const entry = clock.get(keyOf(event.requestId));
      if (entry) entry.heard = Date.now();
    });
    cdp?.on('Network.loadingFinished', (event) => {
      const entry = tick(keyOf(event.requestId));
      entry.ended = event.timestamp;
      entry.transfer = event.encodedDataLength;
    });
    cdp?.on('Network.loadingFailed', (event) => {
      const entry = tick(keyOf(event.requestId));
      entry.ended = event.timestamp;
      // Why, where the error alone does not say (net::ERR_FAILED, net::ERR_BLOCKED_BY_CLIENT): the browser's
      // own reason, as DevTools shows it.
      const cors = event.corsErrorStatus?.corsError;
      if (cors) entry.why = `CORS: ${cors}`;
      else if (event.blockedReason) entry.why = `blocked: ${event.blockedReason}`;
    });
    cdp?.on('Network.webSocketCreated', (event) => {
      const socket = {
        id: ++socketSerial,
        key: event.requestId,
        url: String(event.url ?? ''),
        chapter,
        state: 'connecting',
        received: 0,
        sent: 0,
        dropped: 0,
      };
      sockets.push(socket);
      socketByKey.set(event.requestId, socket);
      if (sockets.length > SOCKET_LIMIT) socketByKey.delete(sockets.shift().key);
    });
    cdp?.on('Network.webSocketHandshakeResponseReceived', (event) => {
      const socket = socketByKey.get(event.requestId);
      if (socket && socket.state === 'connecting') socket.state = 'open';
    });
    cdp?.on('Network.webSocketFrameError', (event) => {
      const socket = socketByKey.get(event.requestId);
      if (socket) socket.error = String(event.errorMessage ?? 'failed');
    });
    cdp?.on('Network.webSocketClosed', (event) => {
      const socket = socketByKey.get(event.requestId);
      if (socket) socket.state = 'closed';
    });
    const frame = (out) => (event) => {
      const socket = socketByKey.get(event.requestId);
      const { opcode, payloadData = '' } = event.response ?? {};
      // Text and binary frames; a close, ping or pong carries nothing of the page's.
      if (!socket || (opcode !== 1 && opcode !== 2)) return;
      stirred = Date.now();
      if (socket.state === 'connecting') socket.state = 'open';
      socket[out ? 'sent' : 'received'] += 1;
      const text = opcode === 1 ? startOf(String(payloadData), FRAME_TEXT_LIMIT) : null;
      // Of a binary frame, its size: base64 says four characters for three bytes.
      const bytes =
        opcode === 2
          ? Math.floor((payloadData.length * 3) / 4) - (payloadData.match(/=*$/)?.[0].length ?? 0)
          : undefined;
      frames.push({ seq: ++frameSerial, socket, out, text, bytes });
      framesText += text?.length ?? 0;
      while (frames.length > FRAME_LIMIT || framesText > FRAMES_TEXT_LIMIT) {
        const gone = frames.shift();
        framesText -= gone.text?.length ?? 0;
        gone.socket.dropped += 1;
      }
    };
    cdp?.on('Network.webSocketFrameReceived', frame(false));
    cdp?.on('Network.webSocketFrameSent', frame(true));
    cdp?.on('Page.domContentEventFired', (event) => {
      const load = loads.get(chapter);
      if (load) load.ready ??= event.timestamp;
    });
    cdp?.on('Page.loadEventFired', (event) => {
      const load = loads.get(chapter);
      if (load) load.loaded ??= event.timestamp;
    });
    pageUrl = page.url();
    try {
      origin = new URL(pageUrl).origin;
    } catch {
      origin = '';
    }
    page.on('framenavigated', (frame) => {
      if (frame === main()) leavingUntil = 0;
    });
    page.on('console', (message) => {
      const type = message.type();
      const level = LEVELS[type] ?? (type === 'debug' || type === 'verbose' ? 'debug' : 'log');
      const where = whereOf(message.location());
      const args = message.args?.() ?? [];
      const objects = args.map((arg) => arg.remoteObject?.() ?? {});
      // Only strings and numbers: the message is the event's own text, in the console's format where it has
      // one. An object reads as what it holds, not as "[object Object]".
      if (!objects.some((object) => object.objectId))
        return void say({
          level,
          text: cut(
            objects.length > 1 && objects[0].type === 'string'
              ? formatValues(
                  objects,
                  objects.map((object) => valueSaid(object).text),
                ).join(' ')
              : message.text(),
            TEXT_LIMIT,
          ),
          where,
        });
      const told = objects.map((object) => valueSaid(object));
      const frames = told.find((one) => one.frames?.length)?.frames;
      const asking = told.some((one) => !one.whole) && describing.size < DESCRIBING_MOST;
      const entry = say({
        level,
        text: joinValues(
          told.map((one) => one.text),
          objects,
        ),
        where,
        ...(frames ? { frames } : {}),
        ...(asking ? { pending: true } : {}),
      });
      if (asking) describe(entry, args, told, (texts) => joinValues(texts, objects));
    });
    // What the page threw and nothing caught. An error is its kind and message, with where it was thrown.
    const uncaught = (text, frames) =>
      say({
        level: 'error',
        uncaught: true,
        text: cut(/^(\w*Error|Uncaught\b)/.test(text) ? text : `Uncaught ${text}`, TEXT_LIMIT),
        where: '',
        frames,
      });
    // Told by the protocol where its session is given: that has the value thrown, of which Puppeteer's
    // pageerror makes an Error whatever it was (a thrown object reads "Object: Object" there).
    if (cdp)
      cdp.on('Runtime.exceptionThrown', ({ exceptionDetails: details = {} }) => {
        const object = details.exception;
        const frames = (details.stackTrace?.callFrames ?? [])
          .slice(0, 4)
          .map(
            (frame) =>
              `at ${frame.functionName || '<anonymous>'} (${frame.url}:${frame.lineNumber + 1}:${frame.columnNumber + 1})`,
          );
        if (object?.subtype === 'error') {
          const lines = String(object.description ?? '').split('\n');
          const written = lines.filter((line) => /^\s+at /.test(line));
          const text = lines
            .filter((line) => !written.includes(line))
            .join(' ')
            .trim();
          return void uncaught(
            text || 'Error',
            frames.length ? frames : written.slice(0, 4).map((line) => line.trim()),
          );
        }
        // Any other value reads as a logged one does, by what the event shows of it (the value itself is
        // let go before the page could be asked for more): after "Uncaught", or "Uncaught (in promise)".
        if (object) {
          const how = /^Uncaught/.test(details.text ?? '') ? details.text : 'Uncaught';
          return void uncaught(`${how} ${valueSaid(object).text}`, frames);
        }
        // At times the protocol gives the text alone ("Uncaught TypeError: …").
        uncaught(
          String(details.text ?? 'Uncaught').replace(/^Uncaught (?=\w*Error\b)/, ''),
          frames,
        );
      });
    else
      page.on('pageerror', (error) => {
        const stack = String(error?.stack ?? '');
        const message = String(error?.message ?? error);
        // The kind of error is in the first line of the stack, not in the message.
        const first = stack.split('\n')[0].trim();
        const text = first.includes(message) && !/^\s+at /.test(first) ? first : message;
        // The first lines of where it was thrown, without the message said twice.
        const frames = stack
          .split('\n')
          .filter((line) => /^\s+at /.test(line))
          .slice(0, 4)
          .map((line) => line.trim());
        uncaught(text, frames);
      });
    page.on('request', (request) => {
      let navigation = false;
      try {
        navigation =
          request.isNavigationRequest() &&
          request.frame() === main() &&
          request.redirectChain().length === 0;
      } catch {
        /* A request of a frame that is gone. */
      }
      if (navigation) {
        chapter += 1;
        leavingUntil = Date.now() + 5000;
        pageUrl = request.url();
        try {
          origin = new URL(pageUrl).origin;
        } catch {
          origin = '';
        }
      }
      let key;
      try {
        key = request.id && `${request.id}#${request.redirectChain().length}`;
      } catch {
        /* Without the browser's clock, then. */
      }
      const entry = {
        id: ++requestSerial,
        chapter,
        method: request.method(),
        url: request.url(),
        type: request.resourceType(),
        started: Date.now(),
        request,
        key,
      };
      // An event stream asked for by fetch is known by what it accepts.
      if (/text\/event-stream/i.test(request.headers?.()?.accept ?? '')) entry.stream = true;
      // Asked again at once where a request was held long, and not by a step: the page's own loop there.
      const address = addressOf(entry);
      const held = heldEnded.get(address) ?? -Infinity;
      if (entry.started - held <= AGAIN_MS && markedAt < held) {
        loops.add(address);
        if (loops.size > 200) loops.delete(loops.values().next().value);
      }
      if (loops.has(address)) entry.loop = true;
      if (navigation) {
        loads.set(chapter, { url: pageUrl, first: entry });
        if (loads.size > 50) loads.delete(loads.keys().next().value);
      }
      byRequest.set(request, entry);
      requests.push(entry);
      if (requests.length > REQUEST_LIMIT) requests.splice(0, requests.length - REQUEST_LIMIT);
    });
    page.on('response', (response) => {
      const entry = byRequest.get(response.request());
      if (!entry) return;
      entry.status = response.status();
      entry.statusText = response.statusText();
      entry.cached = response.fromCache();
      entry.answered = Date.now();
      if (/text\/event-stream/i.test(response.headers()['content-type'] ?? '')) entry.stream = true;
      const length = Number(response.headers()['content-length']);
      if (Number.isFinite(length)) entry.bytes = length;
    });
    // Held unanswered long before it ended: a long poll, if the page asks there again at once.
    const end = (entry) => {
      entry.ended = Date.now();
      if ((entry.answered ?? entry.ended) - entry.started >= HELD_MS) {
        heldEnded.set(addressOf(entry), entry.ended);
        if (heldEnded.size > 200) heldEnded.delete(heldEnded.keys().next().value);
      }
      entry.onEnd?.();
    };
    page.on('requestfinished', (request) => {
      const entry = byRequest.get(request);
      if (!entry) return;
      end(entry);
      // What a failing call to the server answered is the first thing asked about it, and may be gone from
      // the browser by then: what is shown of it is read now.
      if (entry.status >= 400 && TELLING.has(entry.type)) void shownBody(entry);
    });
    page.on('requestfailed', (request) => {
      const entry = byRequest.get(request);
      if (!entry) return;
      end(entry);
      const why = request.failure()?.errorText ?? 'failed';
      // Answered, and the page went away before it had the body: what was answered stands.
      if (entry.status && why === 'net::ERR_ABORTED') entry.left = true;
      else entry.failure = why;
    });
  }

  // A response's body as the browser has it now: its text, or null where it is not text (`binary`), is no
  // longer kept (`gone`; `body` is then null and it is not asked for again) or has not been taken in by the
  // page yet (`unread`: asked for again next time).
  async function readBody(entry) {
    const { request } = entry;
    const response = request.response();
    if (!response) return (entry.body = null);
    try {
      // A redirect's answer has no body: what the browser has under the request's id is the next answer's.
      if (request.redirectChain().includes(request)) throw new Error('A redirect');
      // The browser has the body once the page has taken it in: an answer the page never read (it looked at
      // the status and went on) is not waited for.
      const ended = entry.ended
        ? null
        : (entry.ending ??= new Promise((done) => (entry.onEnd = done)));
      let timer;
      const fetched = await Promise.race([
        Promise.resolve(ended).then(() =>
          // Asked of the browser, not of Puppeteer's response: that keeps every body it was asked for for as
          // long as its request is kept, and the record keeps its last thousand.
          request.client.send('Network.getResponseBody', { requestId: request.id }),
        ),
        new Promise((resolve) => {
          timer = setTimeout(() => resolve(null), entry.ended ? 5000 : 1500);
        }),
      ]).finally(() => clearTimeout(timer));
      if (fetched === null) {
        entry.unread = true;
        return null;
      }
      entry.unread = false;
      const bytes = Buffer.from(fetched.body, fetched.base64Encoded ? 'base64' : 'utf8');
      entry.bytes ??= bytes.length;
      const type = response.headers()['content-type'] ?? '';
      if (isText(type) || bytes.length === 0) return bytes.toString('utf8');
      entry.binary = bytes.length;
      return (entry.body = null);
    } catch {
      // Chromium keeps a response only so long (a redirect's never; a page's until the next load).
      entry.gone = true;
      return (entry.body = null);
    }
  }
  // The requests whose body is kept whole (`body`), the one asked for last at the end; see WHOLE_BODIES.
  const wholes = [];
  let wholeText = 0;
  function keepWhole(entry, text) {
    const at = wholes.indexOf(entry);
    if (at >= 0) wholes.splice(at, 1);
    else {
      entry.body = text;
      wholeText += text.length;
    }
    wholes.push(entry);
    while (wholes.length > WHOLE_BODIES || (wholes.length > 1 && wholeText > WHOLE_TEXT)) {
      const old = wholes.shift();
      wholeText -= old.body.length;
      old.shown = cut(old.body, BODY_LIMIT);
      old.body = undefined;
    }
  }
  // The whole body, for Claude's code and for the lines of a script: kept, or read again.
  async function bodyOf(entry) {
    if (typeof entry.body === 'string') {
      keepWhole(entry);
      return entry.body;
    }
    if (entry.body === null) return null;
    const text = await readBody(entry);
    if (text !== null) keepWhole(entry, text);
    return text;
  }
  // What requestText shows of the body (`shown`), kept for every request whose body was read.
  async function shownBody(entry) {
    if (typeof entry.body === 'string') return cut(entry.body, BODY_LIMIT);
    if (entry.shown !== undefined || entry.body === null) return entry.shown ?? null;
    const text = await readBody(entry);
    if (text === null) return null;
    return (entry.shown = cut(text, BODY_LIMIT));
  }

  const failed = (entry) => !!entry.failure || entry.status >= 400;
  // A request the page gave up by itself (it left, or cancelled a fetch) is no fault.
  const aborted = (entry) => entry.failure === 'net::ERR_ABORTED';
  // By the browser's clock where it is known; by when this program heard of it otherwise.
  const timed = (entry) => (entry.key && clock.get(entry.key)) || null;
  // Of the page's own site. Where the browser did not say, taken to be: what is not known to be another
  // site's is said in full rather than only counted.
  const ownSite = (entry) => timed(entry)?.sameSite !== false;
  // How a request failed, with the browser's reason where it gave one (a CORS check, a blocker).
  const failureOf = (entry) =>
    entry.failure && timed(entry)?.why ? `${entry.failure} (${timed(entry).why})` : entry.failure;
  const ms = (from, to) => (from && to ? Math.max(0, Math.round((to - from) * 1000)) : undefined);
  const lasted = (entry) =>
    ms(timed(entry)?.sent, timed(entry)?.ended) ??
    (entry.ended ? entry.ended - entry.started : undefined);
  // From when it was sent to when its answer began: the server's time, mostly.
  const waited = (entry) => {
    const wait = ms(timed(entry)?.sent, timed(entry)?.answered);
    const whole = lasted(entry);
    return wait !== undefined && whole !== undefined ? Math.min(wait, whole) : wait;
  };
  // From the start of the load of the page it belongs to.
  const startedAt = (entry) => {
    const first = loads.get(entry.chapter)?.first;
    if (first === entry) return timed(entry)?.sent ? 0 : undefined;
    return ms(first && timed(first)?.sent, timed(entry)?.sent);
  };
  const weight = (entry) => timed(entry)?.transfer ?? entry.bytes;
  const took = (entry) =>
    lasted(entry) !== undefined ? `${lasted(entry)} ms` : entry.answered ? 'receiving' : 'pending';

  function requestLine(entry) {
    const outcome = entry.failure
      ? `✗ ${failureOf(entry)}`
      : entry.status
        ? `${entry.status}${entry.cached ? ' (cache)' : ''}`
        : `… ${took(entry)} for ${((Date.now() - entry.started) / 1000).toFixed(1)} s`;
    const at = startedAt(entry);
    const wait = waited(entry);
    const whole = lasted(entry);
    const facts = [
      entry.type,
      at !== undefined ? `at ${at} ms` : '',
      // Where a request's time went, when it took long enough to ask.
      whole !== undefined
        ? `${whole} ms${wait !== undefined && whole >= 100 ? `: ${wait} waiting` : ''}`
        : // Answered, and never ended: the page looked at the answer's status and left its body unread.
          wait !== undefined
          ? `answered in ${wait} ms, its body not read by the page`
          : '',
      size(weight(entry)),
      // Answered by the code of a run (mock), not by the server.
      entry.mocked ? 'mocked' : '',
    ].filter(Boolean);
    return `#${entry.id} ${entry.method} ${shortUrl(entry.url, origin)} → ${outcome} (${facts.join(', ')})`;
  }
  function messageLines(entry) {
    const where = entry.where ? ` (${shortUrl(entry.where, origin, 100)})` : '';
    const times = entry.times > 1 ? ` (×${entry.times})` : '';
    return [
      `[${entry.uncaught ? 'uncaught error' : entry.level}] ${entry.text}${where}${times}`,
      ...(entry.frames ?? []).map((frame) => `    ${frame}`),
    ];
  }

  // Where the record stands now: what comes after is "since".
  // When it was last asked: a step's beginning (see HELD_MS).
  let markedAt = 0;
  const mark = () => {
    markedAt = Date.now();
    return { message: serial, request: requestSerial, frame: frameSerial };
  };

  // The page's sockets: of this load of the page, or all that are kept.
  const socketsOf = ({ all = false } = {}) =>
    sockets.filter((socket) => all || socket.chapter === chapter);
  const socketName = (socket) => `#${socket.id} ${shortUrl(socket.url, '', 100)}`;
  const socketState = (socket) => (socket.error ? `failed: ${socket.error}` : socket.state);
  // What came over the page's sockets (`direction`: 'received' or 'sent'), as text: a terminal's output as it
  // would read on its screen, other messages one a line, the newest kept where it is long.
  function socketText(direction, { socket: which, since, raw = false, limit, all = false } = {}) {
    const out = direction === 'sent';
    const known = socketsOf({ all: all || !!since });
    if (!known.length)
      return sockets.length
        ? 'This load of the page has opened no WebSocket (earlier ones: all: true).'
        : 'This page has opened no WebSocket since Claude first used the tab (one opened before then is not recorded: reload the page to record it).';
    const chosen =
      which === undefined || which === null
        ? known
        : known.filter((socket) =>
            typeof which === 'number' || /^#?\d+$/.test(String(which))
              ? socket.id === Number(String(which).replace('#', ''))
              : socket.url.includes(String(which)),
          );
    if (!chosen.length)
      return `No socket of this page matches ${JSON.stringify(which)}. Its sockets: ${known.map(socketName).join(', ')}.`;
    const after = since?.frame ?? 0;
    const most = Math.max(200, Math.min(SOCKET_TEXT_MOST, Number(limit) || SOCKET_TEXT_LIMIT));
    const parts = [];
    let binary = 0;
    let binaryBytes = 0;
    for (const socket of chosen) {
      const mine = frames.filter(
        (item) => item.socket === socket && item.out === out && item.seq > after,
      );
      const texts = mine.filter((item) => item.text !== null).map((item) => item.text);
      for (const item of mine)
        if (item.text === null) {
          binary += 1;
          binaryBytes += item.bytes;
        }
      if (!texts.length) continue;
      // A terminal's output is one stream cut into frames anywhere; other messages are each a whole, a line
      // of their own, and so is a JSON message among a terminal's output (a heartbeat, a resize).
      // eslint-disable-next-line no-control-regex
      const stream = texts.some((text) => /[\x1b\r]/.test(text));
      let joined = '';
      for (const text of texts) {
        // eslint-disable-next-line no-control-regex
        const message =
          !stream || (/^\s*[[{][\s\S]*[\]}]\s*$/.test(text) && !/[\x1b\r]/.test(text));
        if (message && joined && !joined.endsWith('\n')) joined += '\n';
        joined += text;
        if (message && stream) joined += '\n';
      }
      let said = raw ? joined : cleanTerminal(joined, { input: out });
      // What a program wrote ends in a line end, which says nothing; what was typed ends in Enter, which does.
      if (!out && !raw) said = said.replace(/\n+$/, '');
      parts.push({ socket, text: said, gone: socket.dropped > 0 && !after });
    }
    const binaryNote = binary
      ? `(${binary === 1 ? 'and 1 binary frame' : `and ${binary} binary frames`}, ${size(binaryBytes)}, not shown)`
      : '';
    if (!parts.length) {
      const states = chosen.map((socket) => `${socketName(socket)} is ${socketState(socket)}`);
      return `Nothing ${out ? 'sent' : 'received'}${after ? ' since the mark' : ''}${binary ? ' as text' : ''}. ${states.join('; ')}.${binaryNote ? ` ${binaryNote}` : ''}`;
    }
    const several = parts.length > 1;
    let text = parts
      .map((part) => `${several ? `— ${socketName(part.socket)} —\n` : ''}${part.text}`)
      .join('\n');
    const notes = [];
    if (text.length > most) {
      notes.push(
        `… ${text.length - most} characters before these not shown: { limit: ${Math.min(SOCKET_TEXT_MOST, most * 4)} } for more, or mark() before a step and { since: m } for what the step alone brought`,
      );
      text = text.slice(-most);
    }
    if (parts.some((part) => part.gone)) notes.push('the oldest frames are no longer kept');
    return `${notes.length ? `(${notes.join('; ')})\n` : ''}${text}${binaryNote ? `\n${binaryNote}` : ''}`;
  }
  // The sockets that are open now, in a line for the network tool.
  function socketsLine() {
    const open = socketsOf().filter((socket) => socket.state === 'open' && !socket.error);
    if (!open.length) return '';
    return `Open WebSockets: ${open
      .slice(0, 3)
      .map((socket) => `${socketName(socket)} (${socket.received} in, ${socket.sent} out)`)
      .join(
        ', ',
      )}${open.length > 3 ? ` and ${open.length - 3} more` : ''}. What they carry: received() and sent() in run; sockets() lists them.`;
  }

  // The requests a step waits for (browser-agent.mjs, settle): sent since `from` (a mark) on this load of the
  // page, of a kind that brings it content (AWAITED; of another site, fetch and XHR only), and not ended. Left to
  // the page: an event stream, its loops (HELD_MS), a frame of another origin (an advertisement, an embedded
  // widget) or one gone, and an answer whose body has stopped coming (BODY_IDLE_MS). Requests already on their
  // way before `from` are the page's own business, whatever they are.
  const ofOrigin = (url) => {
    try {
      return new URL(url).origin === origin;
    } catch {
      return false;
    }
  };
  function unfinished(from, now = Date.now()) {
    const main = mainFrame();
    return requests.filter((entry) => {
      if (entry.id <= (from?.request ?? 0) || entry.chapter !== chapter) return false;
      if (entry.ended || entry.failure || entry.stream || entry.loop) return false;
      // The page's own document is the page: the load is waited for apart.
      if (!AWAITED.has(entry.type) || entry === loads.get(chapter)?.first) return false;
      if (!ownSite(entry) && entry.type !== 'fetch' && entry.type !== 'xhr') return false;
      let frame = null;
      try {
        frame = entry.request.frame();
      } catch {
        /* Of no frame: a worker's, the page's. */
      }
      if (frame && frame !== main && (frame.detached || !ofOrigin(frame.url()))) return false;
      return (
        !entry.answered || now - Math.max(entry.answered, timed(entry)?.heard ?? 0) <= BODY_IDLE_MS
      );
    });
  }
  // Of those, the ones still to be waited for now (REQUEST_WAIT_MS).
  const awaited = (from, now = Date.now()) =>
    unfinished(from, now).filter(
      (entry) => now - entry.started < (ownSite(entry) ? REQUEST_WAIT_MS : OTHER_SITE_WAIT_MS),
    );

  // The requests the page made since `from` and were answered in full (fetch and XHR of its own site), said once a
  // load of the page for each address (whatever its query: the pages of a list are one): where the data came from
  // is the way to the whole of it (response(id)), which the page shows only in part. One answered whose body is
  // still coming is on its way (unfinished), not yet said: it is kept for the call after it has ended.
  const toldFetched = new Set();
  let fetchedOf = 0;
  let fetchedLater = new Set();
  function fetchedText(from) {
    if (fetchedOf !== chapter) {
      toldFetched.clear();
      fetchedLater = new Set();
      fetchedOf = chapter;
    }
    const answered = requests.filter(
      (entry) =>
        (entry.id > from.request || fetchedLater.has(entry)) &&
        entry.chapter === chapter &&
        (entry.type === 'fetch' || entry.type === 'xhr') &&
        entry.status >= 200 &&
        entry.status < 400 &&
        !entry.stream &&
        !entry.loop &&
        ownSite(entry) &&
        !toldFetched.has(addressOf(entry)),
    );
    fetchedLater = new Set(answered.filter((entry) => !entry.ended));
    const fresh = answered.filter((entry) => entry.ended && !entry.failure);
    // One of each address, the latest; the largest first, where the data is.
    const byAddress = new Map(fresh.map((entry) => [addressOf(entry), entry]));
    for (const address of byAddress.keys()) toldFetched.add(address);
    const chosen = [...byAddress.values()]
      .sort((a, b) => (weight(b) ?? 0) - (weight(a) ?? 0))
      .slice(0, 3)
      .sort((a, b) => a.id - b.id);
    if (!chosen.length) return '';
    const more = byAddress.size - chosen.length;
    return `Requests answered (the whole body: response(id) in run): ${chosen
      .map(
        (entry) =>
          `#${entry.id} ${entry.method} ${ofOrigin(entry.url) ? pathOf(entry.url) : shortUrl(entry.url, '', 80)} → ${entry.status}${weight(entry) !== undefined ? ` (${size(weight(entry))})` : ''}`,
      )
      .join(', ')}${more ? ` and ${more} more (network tool)` : ''}`;
  }

  // What went wrong since `from`, short enough to be said with every result: the page's errors and the
  // requests that failed. Empty when nothing did.
  // Within one load of the page a trouble is said in full once and after that only counted: what a page does
  // every few seconds is not news every call. What other sites' scripts threw and their requests that failed
  // (an advertiser's, a counter's; a public page has dozens) is seldom the page's business: only counted, once
  // a load. So are the reports a page sends home about itself (a ping), wherever they go.
  const told = new Set();
  let toldOf = 0;
  const pathOf = (url) => {
    try {
      const { pathname, search } = new URL(url);
      return cut(`${pathname}${search}`, 60);
    } catch {
      return cut(url, 60);
    }
  };
  const placeOf = (url) => {
    try {
      const { origin, pathname } = new URL(url);
      return `${origin}${pathname}`;
    } catch {
      return url;
    }
  };
  const counted = ({ c, r }) =>
    [c ? plural(c, 'error') : '', r ? plural(r, 'failed request') : ''].filter(Boolean).join(', ');
  function troubles(from) {
    if (toldOf !== chapter) {
      told.clear();
      toldOf = chapter;
    }
    const since = messages.filter((entry) => entry.seq > from.message && !entry.late);
    // A failed request is in the console as well ("Failed to load resource"): said once, as the request.
    const errors = since.filter(
      (entry) => entry.level === 'error' && !/^Failed to load resource/.test(entry.text),
    );
    const bad = requests.filter(
      (entry) => entry.id > from.request && failed(entry) && !aborted(entry),
    );
    // An error is another site's where the script it was thrown in (or logged from) came by a request of
    // another site's; a script not in the record (loaded before Claude came) is the page's.
    const elsewhere = (entry) => {
      const place = /https?:\/\/[^\s)]+/.exec(entry.frames?.[0] ?? entry.where ?? '')?.[0];
      const url = place?.replace(/(?::\d+)+$/, '');
      const script = url && requests.findLast((item) => item.url === url);
      return !!script && !ownSite(script);
    };
    // The same trouble many times over in this call is one, said with the first of them.
    const kinds = new Map();
    const add = (key, entry, times, far) => {
      if (!kinds.has(key)) kinds.set(key, { key, entry, times: 0, far });
      kinds.get(key).times += times;
    };
    for (const entry of errors)
      add(
        `c|${entry.level}|${entry.text}|${entry.where ?? ''}`,
        entry,
        entry.times,
        elsewhere(entry),
      );
    // A request whatever its query: a page that polls an address (a counter, a feed) asks anew each time.
    for (const entry of bad)
      add(
        `r|${entry.method}|${placeOf(entry.url)}|${entry.status ?? entry.failure}`,
        entry,
        1,
        entry.type === 'ping' || !ownSite(entry),
      );
    const full = { c: [], r: [] };
    const again = { c: 0, r: 0 };
    const far = { c: 0, r: 0 };
    for (const kind of kinds.values()) {
      const what = kind.key[0];
      if (kind.far) {
        if (!told.has(kind.key)) far[what] += 1;
        told.add(kind.key);
      } else if (told.has(kind.key)) again[what] += 1;
      else full[what].push(kind);
    }
    const lines = [];
    // Said in full is told; what did not fit is said in full the next time it comes.
    for (const kind of full.c.slice(0, 3)) {
      told.add(kind.key);
      // The error, and where it was thrown: the rest of the stack is in the console tool.
      const [first, frame] = messageLines({ ...kind.entry, times: kind.times });
      // One thrown on the page this call left is said to be: the page now shown did not throw it.
      const before = kind.entry.chapter === chapter ? '' : 'On the page before this one: ';
      lines.push(cut(before + first, 400), ...(frame ? [cut(frame, 200)] : []));
    }
    if (full.c.length > 3)
      lines.push(`… and ${plural(full.c.length - 3, 'more error')} (console tool)`);
    for (const kind of full.r.slice(0, 4)) {
      told.add(kind.key);
      lines.push(requestLine(kind.entry));
    }
    if (full.r.length > 4) lines.push(`… and ${full.r.length - 4} more that failed (network tool)`);
    if (again.c || again.r)
      lines.push(`Again (said in full before on this page): ${counted(again)}`);
    if (far.c || far.r)
      lines.push(
        `Other sites' scripts and requests, and reports home: ${counted(far)} (counted once a load of the page; console tool, network tool with failed: true)`,
      );
    // What the step was still waiting for when it gave up, and what the page warned of: the page may not be
    // complete yet. Nothing is said of what the wait saw end.
    const now = Date.now();
    // Of other sites' requests, not waited for long, nothing is said: seldom the page's data.
    const going = unfinished(from, now).filter(
      (entry) => now - entry.started > 150 && ownSite(entry),
    );
    if (going.length)
      lines.push(
        `Still on ${going.length === 1 ? 'its' : 'their'} way, so the page may not be complete: ${going
          .slice(0, 3)
          .map(
            (entry) =>
              `#${entry.id} ${entry.method} ${ofOrigin(entry.url) ? pathOf(entry.url) : shortUrl(entry.url, '', 80)} (${((now - entry.started) / 1000).toFixed(1)} s so far)`,
          )
          .join(', ')}${going.length > 3 ? ` and ${going.length - 3} more` : ''}`,
      );
    const warned = since.filter((entry) => {
      const key = `w|${entry.text}|${entry.where ?? ''}`;
      if (entry.level !== 'warning' || told.has(key)) return false;
      told.add(key);
      return true;
    });
    if (warned.length) lines.push(`Console: ${plural(warned.length, 'warning')} (console tool).`);
    return lines.join('\n');
  }

  // Entries of several loads of the page, each load under a line that says which.
  const apart = (entries, all) => {
    if (!all) return entries;
    const out = [];
    let last;
    for (const entry of entries) {
      if (entry.chapter !== last) {
        last = entry.chapter;
        const load = loads.get(entry.chapter);
        const at = load?.first?.started
          ? new Date(load.first.started).toTimeString().slice(0, 8)
          : '';
        out.push(
          load
            ? `— load ${entry.chapter} of ${shortUrl(load.url, '', 100)}${at ? `, at ${at}` : ''} —`
            : '— before the first load recorded —',
        );
      }
      out.push(entry);
    }
    return out;
  };
  function consoleText({ level, all = false, filter } = {}) {
    const wanted =
      level === 'warning' ? ['error', 'warning'] : level === 'error' ? ['error'] : null;
    const words = String(filter ?? '').toLowerCase();
    const shown = messages.filter(
      (entry) =>
        (all || entry.chapter === chapter) &&
        (!wanted || wanted.includes(entry.level)) &&
        (!words || entry.text.toLowerCase().includes(words)),
    );
    const scope = all ? 'kept' : 'since the page loaded';
    if (!shown.length)
      return `No ${wanted ? `${wanted.join(' or ')} ` : ''}console messages ${scope}${words ? ` with "${filter}"` : ''}.`;
    // Counted as said: a message said again at once is one line (×N), and N messages.
    const said = (list) => list.reduce((sum, entry) => sum + (entry.times ?? 1), 0);
    const errors = said(shown.filter((entry) => entry.level === 'error'));
    const warnings = said(shown.filter((entry) => entry.level === 'warning'));
    const head = `Console ${scope}: ${plural(said(shown), 'message')}${errors ? `, ${plural(errors, 'error')}` : ''}${warnings ? `, ${plural(warnings, 'warning')}` : ''}`;
    const cap = 80;
    const lines = apart(shown.slice(-cap), all).flatMap((entry) =>
      typeof entry === 'string' ? [entry] : messageLines(entry),
    );
    return `${head}${shown.length > cap ? ` (the last ${cap} shown)` : ''}\n${lines.join('\n')}`;
  }

  function requestsOf({ filter, failed: onlyFailed = false, type, all = false } = {}) {
    const words = String(filter ?? '').toLowerCase();
    const types = type
      ? new Set(
          String(type)
            .toLowerCase()
            .split(/[\s,]+/)
            .filter(Boolean),
        )
      : null;
    return requests.filter(
      (entry) =>
        (all || entry.chapter === chapter) &&
        (!onlyFailed || failed(entry)) &&
        (!types || types.has(entry.type)) &&
        (!words || entry.url.toLowerCase().includes(words)),
    );
  }
  function networkText(options = {}) {
    const shown = requestsOf(options);
    const narrowed = !!(options.filter || options.failed || options.type);
    const scope = options.all ? 'kept' : 'since the page loaded';
    if (!shown.length)
      return narrowed
        ? `No requests ${scope} match.`
        : `No requests ${scope}. (Requests are recorded from when Claude first used the tab: reload the page to record its load.)`;
    const bytes = shown.reduce((sum, entry) => sum + (weight(entry) ?? 0), 0);
    const bad = shown.filter((entry) => failed(entry) && !aborted(entry)).length;
    const load = options.all ? null : loads.get(chapter);
    const from = load && timed(load.first)?.sent;
    // A page still loading has more to come: the counts are as of now.
    const going = shown.filter((entry) => !entry.ended && !entry.status && !entry.failure).length;
    const marks = [
      ms(from, load?.ready) !== undefined ? `DOMContentLoaded at ${ms(from, load.ready)} ms` : '',
      ms(from, load?.loaded) !== undefined
        ? `load at ${ms(from, load.loaded)} ms`
        : from
          ? 'not loaded yet'
          : '',
    ].filter(Boolean);
    // Of how many, where only some were asked for.
    const whole = narrowed ? requestsOf({ all: options.all }).length : 0;
    const count = narrowed
      ? `${shown.length} of ${plural(whole, 'request')}${options.failed ? ' (those that failed)' : ''}`
      : plural(shown.length, 'request');
    const head = `Network ${scope}: ${count}${bytes ? `, ${size(bytes)} over the wire` : ''}${bad && !options.failed ? `, ${bad} failed` : ''}${going ? `, ${going} still on ${going === 1 ? 'its' : 'their'} way` : ''}${marks.length ? `. ${marks.join(', ')}` : ''}`;
    // The slowest or the largest, whatever kind they are.
    if (options.sort === 'time' || options.sort === 'size') {
      const by = options.sort === 'time' ? (entry) => lasted(entry) ?? waited(entry) : weight;
      const top = Math.max(1, Math.min(100, Number(options.top) || 15));
      const ranked = shown
        .filter((entry) => by(entry) !== undefined)
        .sort((a, b) => by(b) - by(a))
        .slice(0, top);
      return [
        `${head}`,
        `The ${ranked.length} ${options.sort === 'time' ? 'that took longest' : 'largest'}:`,
        ...ranked.map(requestLine),
        'One request in full (headers, body, where its time went): give its id.',
      ].join('\n');
    }
    // Asked for by name, every request is listed; otherwise the ones that tell what the page did, and a count
    // of its scripts, styles and pictures.
    const listed = narrowed
      ? shown
      : shown.filter((entry) => TELLING.has(entry.type) || failed(entry) || !entry.ended);
    const cap = 100;
    // A counter that is not answered fails the same way every few seconds: the first of a run of such, and
    // how many came after it.
    const folded = [];
    const runs = new Map();
    for (const entry of listed.slice(-cap * 4)) {
      const key =
        failed(entry) &&
        `${entry.chapter}|${entry.method}|${entry.url.split('?')[0]}|${entry.status ?? entry.failure}`;
      const run = key && runs.get(key);
      if (run) run.more += 1;
      else {
        const item = { entry, more: 0 };
        if (key) runs.set(key, item);
        folded.push(item);
      }
    }
    const moreOf = new Map(folded.map((item) => [item.entry, item.more]));
    const lines = apart(
      folded.slice(-cap).map((item) => item.entry),
      options.all,
    ).map((entry) =>
      typeof entry === 'string'
        ? entry
        : `${requestLine(entry)}${moreOf.get(entry) ? ` — and ${moreOf.get(entry)} more the same` : ''}`,
    );
    const rest = shown.filter((entry) => !listed.includes(entry));
    const counts = new Map();
    for (const entry of rest) {
      const count = counts.get(entry.type) ?? { count: 0, bytes: 0 };
      count.count += 1;
      count.bytes += weight(entry) ?? 0;
      counts.set(entry.type, count);
    }
    const also = [...counts]
      .map(
        ([kind, count]) =>
          `${plural(count.count, kind)}${count.bytes ? ` ${size(count.bytes)}` : ''}`,
      )
      .join(', ');
    return [
      `${head}${listed.length > cap ? ` (the last ${cap} listed)` : ''}`,
      ...lines,
      ...(also
        ? [
            `Also loaded without fault: ${also}. List them with type (e.g. "script,image") or filter; the slowest or largest with sort.`,
          ]
        : []),
      ...(options.all ? [] : [socketsLine()].filter(Boolean)),
      'One request in full (headers, body, where its time went): give its id.',
    ].join('\n');
  }

  const headerLines = (headers, secret) =>
    Object.entries(headers ?? {})
      .filter(([name]) => !ROUTINE.test(name))
      .map(
        ([name, value]) =>
          `  ${name}: ${secret && /^(cookie|set-cookie|authorization|proxy-authorization)$/i.test(name) ? '(not shown: this site is not opened to Claude)' : cut(value, 300)}`,
      );
  // `mayRead(url)`: whether what the site keeps private (cookies, credentials) may be shown.
  async function requestText(id, { mayRead = () => true } = {}) {
    const entry = requests.find((item) => item.id === Number(id));
    if (!entry)
      return `There is no request #${id} in the record (it keeps the last ${REQUEST_LIMIT}).`;
    const secret = !mayRead(entry.url);
    const response = entry.request.response();
    const lines = [`#${entry.id} ${entry.method} ${entry.url}`];
    lines.push(
      entry.failure
        ? `Failed: ${failureOf(entry)}`
        : entry.status
          ? `Status: ${entry.status} ${entry.statusText ?? ''}`.trim()
          : 'No response yet',
    );
    if (entry.mocked) lines.push('Answered by a mock set in run, not by the server.');
    lines.push(
      `Kind: ${entry.type} · ${took(entry)}${entry.cached ? ' · from cache' : ''}${weight(entry) !== undefined ? ` · ${size(weight(entry))} over the wire` : ''}`,
    );
    // Where the time went, by the browser's own account.
    const phases = response?.timing?.();
    const at = startedAt(entry);
    const span = (from, to) => (from >= 0 && to >= from ? Math.round(to - from) : undefined);
    const spent = [
      at !== undefined ? `sent ${at} ms into the page's load` : '',
      phases && span(phases.dnsStart, phases.dnsEnd)
        ? `DNS ${span(phases.dnsStart, phases.dnsEnd)} ms`
        : '',
      phases && span(phases.connectStart, phases.connectEnd)
        ? `connecting ${span(phases.connectStart, phases.connectEnd)} ms${span(phases.sslStart, phases.sslEnd) ? ` (TLS ${span(phases.sslStart, phases.sslEnd)})` : ''}`
        : '',
      phases && span(phases.sendEnd, phases.receiveHeadersEnd) !== undefined
        ? `waiting for the server ${span(phases.sendEnd, phases.receiveHeadersEnd)} ms`
        : waited(entry) !== undefined
          ? `waiting for the server ${waited(entry)} ms`
          : '',
      ms(timed(entry)?.answered, timed(entry)?.ended) !== undefined
        ? `receiving ${ms(timed(entry).answered, timed(entry).ended)} ms`
        : '',
    ].filter(Boolean);
    if (spent.length) lines.push(`Timing: ${spent.join(', ')}`);
    const chain = entry.request.redirectChain?.() ?? [];
    if (chain.length) lines.push(`Redirected from: ${chain.map((hop) => hop.url()).join(' → ')}`);
    lines.push('Request headers:', ...headerLines(entry.request.headers(), secret));
    const sent = entry.request.postData?.();
    if (sent) lines.push('Request body:', cut(sent, BODY_LIMIT));
    else if (entry.request.hasPostData?.()) {
      const fetched = await entry.request.fetchPostData?.().catch(() => undefined);
      if (fetched) lines.push('Request body:', cut(fetched, BODY_LIMIT));
    }
    if (response) {
      lines.push('Response headers:', ...headerLines(response.headers(), secret));
      const body = await shownBody(entry);
      if (body) lines.push('Response body:', body);
      else if (entry.binary !== undefined)
        lines.push(`Response body: not text (${size(entry.binary)})`);
      else if (entry.unread)
        lines.push(
          'Response body: not there to read (the page has not read it, or it is still arriving).',
        );
      else if (entry.gone) lines.push('Response body: no longer kept by the browser.');
      else lines.push('Response body: empty');
    }
    return lines.join('\n');
  }

  return {
    attach,
    // Once the values of the messages heard so far have been asked of the page (half a second at most).
    settled: () => Promise.all([...describing]).then(() => {}),
    // How long the page's network has been still.
    quietFor: () => Date.now() - stirred,
    // Which load of the page this is: another number, another document.
    load: () => chapter,
    mark,
    unfinished,
    awaited,
    fetchedText,
    troubles,
    consoleText,
    networkText,
    requestText,
    // For Claude's code: the entries themselves, plain.
    messages: (options = {}) =>
      messages
        .filter(
          (entry) =>
            (options.all || options.since || entry.chapter === chapter) &&
            (!options.since || entry.seq > (options.since.message ?? 0)) &&
            (!options.level || entry.level === options.level),
        )
        .map(({ level, text, where, times, uncaught, frames }) => ({
          level,
          text,
          ...(where ? { where } : {}),
          ...(times > 1 ? { times } : {}),
          // Where an error was thrown, or where one logged was made.
          ...(uncaught ? { uncaught, stack: frames } : frames?.length ? { stack: frames } : {}),
        })),
    // The page's WebSockets, and what came and went over them (`options` of socketText).
    sockets: ({ all = false } = {}) =>
      socketsOf({ all }).map((socket) => ({
        id: socket.id,
        url: socket.url,
        state: socketState(socket),
        received: socket.received,
        sent: socket.sent,
      })),
    received: (options) => socketText('received', options),
    sent: (options) => socketText('sent', options),
    // A request answered by a mock is told from one the server answered.
    mocked(request) {
      const entry = byRequest.get(request);
      if (entry) entry.mocked = true;
    },
    requests: (options = {}) =>
      requestsOf({ ...options, all: options.all || !!options.since })
        .filter((entry) => !options.since || entry.id > (options.since.request ?? 0))
        .map((entry) => ({
          id: entry.id,
          method: entry.method,
          url: entry.url,
          type: entry.type,
          ...(entry.status ? { status: entry.status } : {}),
          ...(entry.failure ? { failure: failureOf(entry) } : {}),
          ...(entry.mocked ? { mocked: true } : {}),
          ...(entry.cached ? { cached: true } : {}),
          // start: ms into the page's load; ms: from sent to ended; wait: until the answer began; bytes: over
          // the wire.
          ...(startedAt(entry) !== undefined ? { start: startedAt(entry) } : {}),
          // unread: answered, its body never taken in by the page, so the request never ended.
          ...(lasted(entry) !== undefined
            ? { ms: lasted(entry) }
            : waited(entry) !== undefined
              ? { unread: true }
              : { pending: true }),
          ...(waited(entry) !== undefined ? { wait: waited(entry) } : {}),
          ...(weight(entry) !== undefined ? { bytes: weight(entry) } : {}),
        })),
    async body(id) {
      const entry = requests.find((item) => item.id === Number(id));
      if (!entry) throw new Error(`There is no request #${id} in the record`);
      // Where the browser no longer has it: what was kept of it, which says how much is left out.
      return (await bodyOf(entry)) ?? entry.shown ?? null;
    },
    // The line of a script or page an error points at, as the page was given it. Empty when it is not known.
    async sourceAt(url, line, column = 0) {
      const wanted = String(url).split('#')[0];
      const entry = [...requests]
        .reverse()
        .find((item) => item.url.split('#')[0] === wanted && item.request.response());
      if (!entry) return '';
      const body = await bodyOf(entry);
      const text = body?.split('\n')[Number(line) - 1];
      if (text === undefined) return '';
      // A line of a bundled script is the whole script, and says nothing a reader can use.
      if (text.length > 400) return '';
      return text.trim();
    },
    // The lines of a script or a document around a place, numbered: `context` lines either side.
    async sourceAround(url, line, context = 5, marked = true) {
      const wanted = String(url).split('#')[0];
      const entry = [...requests]
        .reverse()
        .find((item) => item.url.split('#')[0] === wanted && item.request.response());
      if (!entry) return null;
      const body = await bodyOf(entry);
      if (typeof body !== 'string') return null;
      const all = body.split('\n');
      if (marked && Number(line) > all.length)
        return `(${wanted} has ${all.length} lines: there is no line ${line}.)`;
      const at = Math.max(1, Math.min(all.length, Number(line) || 1));
      const span = Math.max(0, Math.min(200, Number(context) || 0));
      const out = [];
      for (
        let number = Math.max(1, at - span);
        number <= Math.min(all.length, at + span);
        number += 1
      ) {
        const text = all[number - 1];
        out.push(
          `${number === at && marked ? '>' : ' '} ${String(number).padStart(4)} | ${text.length > 300 ? `${text.slice(0, 300)}…` : text}`,
        );
      }
      const first = Math.max(1, at - span);
      const last = Math.min(all.length, at + span);
      return `${out.join('\n')}${first > 1 || last < all.length ? `\n(lines ${first}–${last} of ${all.length})` : ''}`;
    },
  };
}
