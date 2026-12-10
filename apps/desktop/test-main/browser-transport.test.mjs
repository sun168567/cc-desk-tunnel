import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { DebuggerTransport } from '../electron/browser-transport.mjs';

// Electron's `webContents.debugger` as far as the transport uses it.
function makeContents() {
  const wire = new EventEmitter();
  wire.sent = [];
  wire.isAttached = () => true;
  wire.attach = () => {};
  wire.detach = () => {};
  wire.sendCommand = async (method, params, sessionId) => {
    wire.sent.push({ method, sessionId });
    return {};
  };
  return { debugger: wire };
}
const pause = (ms) => new Promise((done) => setTimeout(done, ms));

test('a frame held at its start that nothing takes up is let run; one that was let run is left alone', async (t) => {
  // The transport's wait before it lets a frame run, passed at once.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const contents = makeContents();
  const transport = new DebuggerTransport(contents);
  transport.onmessage = () => {};
  const attached = (sessionId, waitingForDebugger = true) =>
    contents.debugger.emit(
      'message',
      {},
      'Target.attachedToTarget',
      {
        sessionId,
        waitingForDebugger,
        targetInfo: { targetId: `target-${sessionId}`, type: 'iframe' },
      },
      'parent',
    );
  // Taken up: Puppeteer lets it run itself.
  attached('taken');
  transport.send(
    JSON.stringify({ id: 1, sessionId: 'taken', method: 'Runtime.runIfWaitingForDebugger' }),
  );
  // Not taken up (the frame a PDF is drawn in), not held at all, and gone before its time.
  attached('forgotten');
  attached('running', false);
  attached('gone');
  contents.debugger.emit(
    'message',
    {},
    'Target.detachedFromTarget',
    { sessionId: 'gone' },
    'parent',
  );
  t.mock.timers.tick(1000);
  const letRun = contents.debugger.sent.filter(
    (entry) => entry.method === 'Runtime.runIfWaitingForDebugger',
  );
  assert.deepEqual(
    letRun.map((entry) => entry.sessionId),
    ['taken', 'forgotten'],
  );
  transport.close();
});

test('another session on the page hears the page’s events, but is not told of the sessions of its frames', async () => {
  const contents = makeContents();
  const transport = new DebuggerTransport(contents);
  const heard = [];
  transport.onmessage = (text) => heard.push(JSON.parse(text));
  // What page.createCDPSession() asks for: one more name for the session with the page.
  transport.send(
    JSON.stringify({
      id: 1,
      method: 'Target.attachToTarget',
      params: { targetId: 'pageTargetId' },
    }),
  );
  await pause(20);
  const alias = heard.find((message) => message.id === 1).result.sessionId;
  heard.length = 0;
  contents.debugger.emit('message', {}, 'Page.frameNavigated', { frame: { id: 'main' } }, '');
  contents.debugger.emit(
    'message',
    {},
    'Target.attachedToTarget',
    {
      sessionId: 'child',
      waitingForDebugger: false,
      targetInfo: { targetId: 'frame', type: 'iframe' },
    },
    '',
  );
  contents.debugger.emit('message', {}, 'Target.detachedFromTarget', { sessionId: 'child' }, '');
  await pause(20);
  const by = (method) =>
    heard.filter((message) => message.method === method).map((message) => message.sessionId);
  assert.deepEqual(by('Page.frameNavigated'), ['pageTargetSessionId', alias]);
  // Told once: told twice, Puppeteer makes a second session in the place of the first, and the first waits
  // for its answers for ever.
  assert.deepEqual(by('Target.attachedToTarget'), ['pageTargetSessionId']);
  assert.deepEqual(by('Target.detachedFromTarget'), ['pageTargetSessionId']);
  transport.close();
});
