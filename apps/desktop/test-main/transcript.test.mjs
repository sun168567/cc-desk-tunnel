import { test } from 'node:test';
import assert from 'node:assert/strict';
import { conversation as convert, pendingMessages } from '../src/transcript.ts';
import { t } from '../src/i18n.ts';

const conversation = (events) => convert(events, t);

let sequence = 0;
const at = (second) => new Date(Date.UTC(2026, 9, 26, 12, 0, second)).toISOString();
const event = (runId, second, payload) => ({
  sessionId: 'session',
  runId,
  sequence: ++sequence,
  createdAt: at(second),
  payload,
});
const said = (runId, second, messageId, text) =>
  event(runId, second, { type: 'text.delta', messageId, text });

test('an automatic compaction is one mark among the steps, with what came after it under it', () => {
  const turns = conversation([
    event('run', 0, { type: 'message.user', messageId: 'question', text: '做事' }),
    said('run', 1, 'before', '压缩前'),
    event('run', 2, { type: 'native.notice', text: 'compacting' }),
    event('run', 3, { type: 'native.notice', text: 'compacting' }),
    event('run', 4, { type: 'native.notice', text: 'compacting' }),
    event('run', 5, { type: 'native.notice', text: 'status' }),
    event('run', 6, { type: 'native.compact', trigger: 'auto', previousTokens: 468496 }),
    said('run', 7, 'after', '压缩后'),
  ]);
  assert.equal(turns.length, 1);
  assert.deepEqual(
    turns[0].steps.map((step) => step.kind),
    ['assistant', 'compact', 'assistant'],
  );
  const mark = turns[0].steps[1];
  assert.equal(mark.at, at(2));
  assert.equal(mark.endedAt, at(6));
  assert.equal(mark.previousTokens, 468496);
  assert.deepEqual(turns[0].notices, []);
});

test('"continue" takes the stopped turn up again instead of starting one of its own', () => {
  const stats = (messageId, outputTokens, outputPerSecond) => ({
    type: 'turn.stats',
    messageId,
    requests: 1,
    inputTokens: 1,
    outputTokens,
    cacheReadTokens: 0,
    cacheCreationTokens: 0,
    modelMs: 1000,
    ttftMs: 100,
    outputPerSecond,
    partial: false,
  });
  const turns = conversation([
    event('first', 0, { type: 'message.user', messageId: 'question', text: '做事' }),
    said('first', 1, 'one', '第一段'),
    event('first', 2, { type: 'run.status', status: 'cancelled', reason: '用户停止' }),
    event('first', 2, stats('question', 100, 100)),
    event('second', 62, {
      type: 'message.user',
      messageId: 'again',
      text: '继续',
      continued: true,
    }),
    said('second', 63, 'two', '第二段'),
    event('second', 64, { type: 'run.status', status: 'completed' }),
    event('second', 64, stats('again', 300, 100)),
  ]);
  assert.equal(turns.length, 1);
  const [turn] = turns;
  assert.equal(turn.question.text, '做事');
  assert.deepEqual(
    turn.steps.map((step) => step.kind),
    ['assistant', 'notice'],
  );
  assert.equal(turn.answer.text, '第二段');
  assert.equal(turn.outcome, undefined);
  assert.equal(turn.pausedMs, 60000);
  assert.equal(turn.stats.outputTokens, 400);
  assert.equal(turn.stats.outputPerSecond, 100);
});

test("a terminal's turns are marked, and each ends with the last thing recorded of it, not with the terminal", () => {
  const turns = conversation([
    event('terminal', 0, {
      type: 'run.status',
      status: 'running',
      surface: 'terminal',
      connectionId: 'c',
    }),
    event('terminal', 10, {
      type: 'message.user',
      messageId: 'first',
      text: '终端里问的',
      scenario: 'chat',
    }),
    said('terminal', 12, 'one', '第一个回答'),
    event('terminal', 20, {
      type: 'message.user',
      messageId: 'second',
      text: '再问',
      scenario: 'chat',
    }),
    said('terminal', 25, 'two', '第二个回答'),
    event('terminal', 59, {
      type: 'run.status',
      status: 'completed',
      surface: 'terminal',
      connectionId: 'c',
    }),
    event('chat', 59, {
      type: 'message.user',
      messageId: 'chat',
      text: '图形界面里问的',
      scenario: 'chat',
    }),
  ]);
  assert.deepEqual(
    turns.map((turn) => [turn.question.terminal ?? false, turn.endedAt, turn.answer?.text]),
    [
      [true, at(12), '第一个回答'],
      [true, at(25), '第二个回答'],
      [false, undefined, undefined],
    ],
  );
});

// Which turns are folded as the events come, each named by its question: what is shown, whenever it changes.
const folding = (events) => {
  const views = [];
  for (let count = 1; count <= events.length; count++) {
    const view = conversation(events.slice(0, count))
      .map((turn) => `${turn.question.text} ${turn.open ? 'open' : 'folded'}`)
      .join(', ');
    if (view && view !== views.at(-1)) views.push(view);
  }
  return views;
};
const asked = (second, text, runId = 'run') =>
  event(runId, second, { type: 'message.user', messageId: text, text, scenario: 'chat' });
const worked = (second) => said('run', second, `text-${second}`, '一段话');
const chat = (second, status = 'running', waiting) =>
  event('run', second, {
    type: 'run.status',
    status,
    connectionId: 'c',
    ...(waiting ? { waiting } : {}),
  });
const terminal = (second, activity, waiting) =>
  event('run', second, {
    type: 'run.status',
    status: 'running',
    surface: 'terminal',
    connectionId: 'c',
    activity,
    ...(waiting ? { waiting } : {}),
  });

test('a turn folds once, when it is over: in a chat', () => {
  // Background tasks go on after the answer, and Claude with them.
  const background = [
    asked(0, 'one'),
    chat(0),
    worked(1),
    chat(2, 'running', 'background'),
    chat(10),
    worked(11),
    chat(12, 'running', 'background'),
  ];
  assert.deepEqual(folding(background), ['one open']);
  assert.equal(conversation(background)[0].answer.text, '一段话');
  assert.deepEqual(folding([...background, chat(20, 'completed')]), ['one open', 'one folded']);
  // The next question ends it while a task still goes on, and it stays folded.
  assert.deepEqual(
    folding([...background, asked(20, 'two'), chat(20), worked(21), chat(22, 'completed')]),
    ['one open', 'one folded, two open', 'one folded, two folded'],
  );
  // One put in once Claude had gone on after a task holds both open.
  assert.deepEqual(
    folding([...background.slice(0, 6), asked(12, 'two'), worked(13), chat(14, 'completed')]),
    ['one open', 'one open, two open', 'one folded, two folded'],
  );
});

test('a turn folds once, when it is over: in a terminal', () => {
  const start = [terminal(0, 'idle'), terminal(5, 'working'), asked(5, 'one'), worked(6)];
  // The CLI rested and went on by itself, as after a hook that has Claude go on: the turn opens again.
  assert.deepEqual(
    folding([
      ...start,
      terminal(7, 'idle'),
      terminal(8, 'working'),
      worked(9),
      terminal(10, 'idle'),
    ]),
    ['one open', 'one folded', 'one open', 'one folded'],
  );
  // With background tasks left it is known to go on.
  const background = [...start, terminal(7, 'idle', 'background')];
  assert.deepEqual(
    folding([...background, terminal(20, 'working'), worked(21), terminal(22, 'idle')]),
    ['one open', 'one folded'],
  );
  assert.deepEqual(
    folding([...background, terminal(20, 'working'), asked(20, 'two'), worked(21)]),
    ['one open', 'one folded, two open'],
  );
  // A prompt typed while the CLI works belongs to the turn; one typed after it does not.
  const typed = [...start, asked(7, 'two'), worked(8), terminal(9, 'idle')];
  assert.deepEqual(folding(typed), ['one open', 'one open, two open', 'one folded, two folded']);
  assert.equal(conversation(typed)[1].joined, true);
  const next = [...start, terminal(7, 'idle'), terminal(8, 'working'), asked(8, 'two'), worked(9)];
  // The terminal says it works before the question is read, which opens nothing.
  assert.deepEqual(folding(next), ['one open', 'one folded', 'one folded, two open']);
  assert.equal(conversation(next)[1].joined, false);
  // A /compact at the prompt does not have the terminal say it works: the next question is no part of it.
  const compacted = [
    ...start,
    terminal(7, 'idle'),
    asked(8, '/compact'),
    event('run', 9, { type: 'native.compact', trigger: 'manual', previousTokens: 1000 }),
    terminal(10, 'working'),
    asked(10, 'two'),
    worked(11),
  ];
  assert.deepEqual(
    conversation(compacted).map((turn) => [turn.question.text, turn.open, turn.joined]),
    [
      ['one', undefined, false],
      ['/compact', undefined, false],
      ['two', true, false],
    ],
  );
});

// A reply is the turn's answer once the turn is over, and one of its steps before.
const replied = (turn, text) =>
  [...turn.steps, turn.answer].some((step) => step?.kind === 'assistant' && step.text === text);

test('messages sent while Claude works wait out of the conversation, and take their place where Claude took them', () => {
  const delivery = (second, messageId, status, here) =>
    event('run', second, {
      type: 'message.delivery',
      messageId,
      status,
      ...(here ? { here } : {}),
    });
  const sent = [
    event('run', 0, { type: 'message.user', messageId: 'question', text: '跑测试' }),
    delivery(0, 'question', 'received', true),
    event('run', 1, { type: 'tool.requested', toolId: 't1', name: 'Bash', input: '{}' }),
    event('run', 2, { type: 'message.user', messageId: 'joined', text: '先看日志' }),
    delivery(2, 'joined', 'queued'),
    event('run', 3, { type: 'message.user', messageId: 'gone', text: '算了' }),
    delivery(3, 'gone', 'queued'),
  ];
  // The question that began the run is not waiting; the two sent after it are.
  assert.deepEqual(
    pendingMessages(sent, 'run').map((message) => message.id),
    ['joined', 'gone'],
  );
  assert.deepEqual(pendingMessages(sent, undefined), []);
  const waiting = convert(sent, t, new Set(['joined', 'gone']));
  assert.deepEqual(
    waiting.map((turn) => turn.question?.id),
    ['question'],
  );
  // Taken back, one is gone; the other, taken after the command was stopped, comes after the stop.
  const turns = conversation([
    ...sent,
    delivery(4, 'gone', 'withdrawn'),
    event('run', 5, {
      type: 'tool.result',
      toolId: 't1',
      status: 'cancelled',
      output: '',
      exitCode: null,
    }),
    event('run', 6, { type: 'turn.stopped', reason: '用户停止' }),
    delivery(7, 'joined', 'received', true),
    said('run', 8, 'answer', '好，先看日志。'),
  ]);
  assert.deepEqual(
    turns.map((turn) => turn.question?.id),
    ['question', 'joined'],
  );
  assert.equal(turns[0].outcome, 'cancelled');
  assert.deepEqual(
    turns[0].notices.map((notice) => notice.text),
    ['用户停止'],
  );
  assert.ok(replied(turns[1], '好，先看日志。'));
});

test('a receipt without a place, as earlier services sent at the end of the turn, leaves the message where it was sent', () => {
  const turns = conversation([
    event('old', 0, { type: 'message.user', messageId: 'question', text: '跑测试' }),
    event('old', 1, { type: 'message.user', messageId: 'joined', text: '先看日志' }),
    said('old', 2, 'answer', '看过了。'),
    event('old', 3, { type: 'message.delivery', messageId: 'joined', status: 'received' }),
  ]);
  assert.deepEqual(
    turns.map((turn) => turn.question?.id),
    ['question', 'joined'],
  );
  assert.ok(replied(turns[1], '看过了。'));
});
