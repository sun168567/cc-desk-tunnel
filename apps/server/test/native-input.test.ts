import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import type { SDKMessage, SDKResultMessage } from '@anthropic-ai/claude-agent-sdk';
import type { EventPayload } from '@cc-desk-tunnel/protocol';
import { NativeInput } from '../src/native-input.ts';

function fixture() {
  const events: EventPayload[] = [];
  const sessionId = randomUUID();
  const input = new NativeInput(sessionId, (event) => events.push(event));
  return { events, sessionId, input };
}
function result(ids: string[], queued = 0) {
  return {
    type: 'result',
    subtype: 'success',
    is_error: false,
    user_message_uuid: ids[0],
    user_message_uuids: ids,
    queued_turn_count: queued,
  } as SDKResultMessage;
}

test('streaming additions use the same native session and human message UUIDs', async () => {
  const { input, sessionId, events } = fixture();
  const stream = input.stream();
  const first = randomUUID(),
    second = randomUUID();
  input.submit(first, 'first');
  assert.deepEqual((await stream.next()).value, {
    type: 'user',
    uuid: first,
    parent_tool_use_id: null,
    session_id: sessionId,
    message: { role: 'user', content: 'first' },
    origin: { kind: 'human' },
  });
  const waiting = stream.next();
  input.submit(second, 'second');
  assert.equal((await waiting).value?.uuid, second);
  assert.deepEqual(
    events.filter((event) => event.type === 'message.delivery').map((event) => event.status),
    ['submitted', 'queued', 'submitted', 'queued'],
  );
  input.close();
  assert.equal((await stream.next()).done, true);
});

test('native merged receipts complete multiple sends without inventing additional turns', async () => {
  const { input, events } = fixture();
  const ids = [randomUUID(), randomUUID()];
  const stream = input.stream();
  for (const id of ids) {
    input.submit(id, id);
    await stream.next();
  }
  input.observe({
    type: 'stream_event',
    parent_tool_use_id: null,
    user_message_uuid: ids[0],
  } as SDKMessage);
  input.observe({
    type: 'assistant',
    parent_tool_use_id: null,
    user_message_uuid: ids[0],
  } as SDKMessage);
  const done = result(ids);
  input.observe(done);
  assert.equal(input.endTurn(done), true);
  assert.throws(() => input.submit(randomUUID(), 'too late'), { code: 'run_finishing' });
  assert.deepEqual(
    events.flatMap((event) =>
      event.type === 'message.delivery' && event.status === 'received' ? [event.messageId] : [],
    ),
    ids,
  );
  input.close();
  assert.ok(
    !events.some((event) => event.type === 'message.delivery' && event.status === 'unconfirmed'),
  );
  await stream.next();
});

test('first result cannot discard a submitted input even if its native write is still pending', async () => {
  const { input } = fixture();
  const ids = [randomUUID(), randomUUID()];
  const stream = input.stream();
  input.submit(ids[0], 'first');
  await stream.next();
  input.submit(ids[1], 'second');
  const first = result([ids[0]]);
  input.observe(first);
  assert.equal(input.endTurn(first), false);
  assert.equal((await stream.next()).value?.uuid, ids[1]);
  const second = result([ids[1]]);
  input.observe(second);
  assert.equal(input.endTurn(second), true);
  input.close();
  await stream.next();
});

test('cancel and disconnect distinguish never sent from unconfirmed and do not replay inputs', async () => {
  const { input, events } = fixture();
  const ids = [randomUUID(), randomUUID()];
  const stream = input.stream();
  input.submit(ids[0], 'delivered');
  await stream.next();
  input.submit(ids[1], 'not delivered');
  input.close();
  input.close();
  assert.equal((await stream.next()).done, true);
  assert.deepEqual(events.filter((event) => event.type === 'message.delivery').slice(-2), [
    { type: 'message.delivery', messageId: ids[0], status: 'unconfirmed' },
    { type: 'message.delivery', messageId: ids[1], status: 'not_sent' },
  ]);
  assert.throws(() => input.assertWritable(), { code: 'run_finishing' });
});

test('transport waiters close, bounded backlog rejects, and unrelated or subagent echoes cannot confirm a send', async () => {
  const { input, events } = fixture();
  const stream = input.stream();
  const ids = Array.from({ length: 32 }, () => randomUUID());
  for (const id of ids) input.submit(id, 'test');
  assert.throws(() => input.submit(randomUUID(), 'overflow'), { code: 'input_busy' });
  input.observe({
    type: 'assistant',
    parent_tool_use_id: 'nested',
    user_message_uuid: ids[0],
  } as SDKMessage);
  input.observe({
    type: 'assistant',
    parent_tool_use_id: null,
    user_message_uuid: randomUUID(),
  } as SDKMessage);
  assert.ok(
    !events.some((event) => event.type === 'message.delivery' && event.status === 'received'),
  );
  input.close();
  assert.equal((await stream.next()).done, true);
  const empty = fixture().input;
  const pending = empty.stream().next();
  empty.close();
  assert.equal((await pending).done, true);
});

test('fatal and older native results seal the input while reporting uncertain deliveries', async () => {
  for (const done of [
    { type: 'result', is_error: true, queued_turn_count: 1 },
    { type: 'result', is_error: false, queued_turn_count: 0 },
  ] as SDKResultMessage[]) {
    const { input, events } = fixture();
    const id = randomUUID();
    const stream = input.stream();
    input.submit(id, 'test');
    await stream.next();
    assert.equal(input.endTurn(done), true);
    assert.throws(() => input.assertWritable(), { code: 'run_finishing' });
    input.close();
    assert.ok(
      events.some((event) => event.type === 'message.delivery' && event.status === 'unconfirmed'),
    );
    await stream.next();
  }
});

test('a turn that leaves background tasks running keeps the input open for the turn they start', () => {
  const { input } = fixture();
  assert.equal(input.endTurn(result([]), true), false);
  input.assertWritable();
  assert.equal(input.endTurn({ ...result([]), is_error: true } as SDKResultMessage, true), true);
  assert.throws(() => input.assertWritable());
  const idle = fixture().input;
  assert.equal(idle.endTurn(result([])), true);
});

const lifecycle = (id: string, state: string) =>
  ({ type: 'command_lifecycle', command_uuid: id, state }) as unknown as SDKMessage;
const statuses = (events: EventPayload[], id: string) =>
  events.flatMap((event) =>
    event.type === 'message.delivery' && event.messageId === id ? [event.status] : [],
  );

test('a message sent while Claude works takes effect when the CLI takes it, not at the end of the turn', async () => {
  const { input, events } = fixture();
  const stream = input.stream();
  const [first, joined] = [randomUUID(), randomUUID()];
  input.submit(first, '跑测试');
  await stream.next();
  input.observe(lifecycle(first, 'started'));
  input.submit(joined, '先看日志');
  await stream.next();
  input.observe(lifecycle(joined, 'queued'));
  assert.deepEqual(statuses(events, joined), ['submitted', 'queued']);
  input.observe(lifecycle(joined, 'started'));
  assert.deepEqual(statuses(events, joined), ['submitted', 'queued', 'received']);
  input.observe(result([first, joined]));
  assert.equal(input.endTurn(result([first, joined])), true);
  input.close();
  assert.deepEqual(statuses(events, joined), ['submitted', 'queued', 'received']);
});

test('a message Claude has not taken is withdrawn through the CLI, and one it has stays', async () => {
  const { input, events } = fixture();
  const stream = input.stream();
  const [first, joined, late] = [randomUUID(), randomUUID(), randomUUID()];
  const asked: string[] = [];
  input.recall = async (id) => {
    asked.push(id);
    // The CLI says it dropped the message before it answers.
    input.observe(lifecycle(id, 'cancelled'));
    return true;
  };
  input.submit(first, '跑测试');
  await stream.next();
  input.observe(lifecycle(first, 'started'));
  input.submit(joined, '先看日志');
  await stream.next();
  assert.equal(await input.withdraw(joined), true);
  assert.deepEqual(asked, [joined]);
  assert.deepEqual(statuses(events, joined), ['submitted', 'queued', 'withdrawn']);
  assert.equal(await input.withdraw(first), false);
  // One still with the service never reaches the CLI.
  input.submit(late, '还没交出去');
  assert.equal(await input.withdraw(late), true);
  assert.deepEqual(asked, [joined]);
  assert.deepEqual(statuses(events, late), ['submitted', 'withdrawn']);
  input.close();
});

test('a stopped turn goes on with what was sent meanwhile; with nothing such it ends', async () => {
  const { input } = fixture();
  const stream = input.stream();
  const [first, joined] = [randomUUID(), randomUUID()];
  input.submit(first, '跑测试');
  await stream.next();
  input.observe(lifecycle(first, 'started'));
  input.submit(joined, '改做别的');
  await stream.next();
  input.observe(lifecycle(joined, 'queued'));
  const stopped = { ...result([first]), subtype: 'error_during_execution', is_error: true };
  input.observe(stopped as SDKMessage);
  assert.equal(input.endTurn(stopped as SDKResultMessage, false, true), false);
  input.observe(lifecycle(joined, 'started'));
  input.observe(result([joined]));
  assert.equal(input.endTurn(result([joined])), true);
  const other = fixture();
  const alone = other.input.stream();
  other.input.submit(first, '跑测试');
  await alone.next();
  other.input.observe(lifecycle(first, 'started'));
  other.input.observe(stopped as SDKMessage);
  assert.equal(other.input.endTurn(stopped as SDKResultMessage, false, true), true);
});

test('a CLI that tells what it takes leaves no doubt: what it did not take was not sent', async () => {
  const { input, events } = fixture();
  const stream = input.stream();
  const [first, joined] = [randomUUID(), randomUUID()];
  input.submit(first, '跑测试');
  await stream.next();
  input.observe(lifecycle(first, 'started'));
  input.submit(joined, '先看日志');
  await stream.next();
  input.close();
  assert.deepEqual(statuses(events, joined), ['submitted', 'queued', 'not_sent']);
});

test('a receipt during withdrawal wins, and a second withdrawal cannot race the first', async () => {
  const { input, events } = fixture();
  const id = randomUUID();
  input.submit(id, 'test');
  await input.stream().next();
  let calls = 0;
  input.recall = async () => {
    calls++;
    return true;
  };
  const first = input.withdraw(id);
  const duplicate = input.withdraw(id);
  input.observe(lifecycle(id, 'started'));
  assert.deepEqual(await Promise.all([first, duplicate]), [false, false]);
  assert.equal(calls, 1);
  assert.deepEqual(statuses(events, id), ['submitted', 'queued', 'received']);
  input.close();
});

test('a cancellation observed while the reply is lost cannot remain queued', async () => {
  const { input, events } = fixture();
  const id = randomUUID();
  input.submit(id, 'test');
  await input.stream().next();
  input.recall = async () => {
    input.observe(lifecycle(id, 'cancelled'));
    throw new Error('reply lost');
  };
  assert.equal(await input.withdraw(id), true);
  assert.equal(input.pending, false);
  assert.deepEqual(statuses(events, id), ['submitted', 'queued', 'withdrawn']);
  input.close();
});

test('a missing control reply cannot hold up a withdrawal after cancellation or shutdown', async () => {
  for (const cancelled of [true, false]) {
    const { input, events } = fixture();
    const id = randomUUID();
    input.submit(id, 'test');
    await input.stream().next();
    input.recall = () => new Promise(() => {});
    const withdrawn = input.withdraw(id);
    if (cancelled) input.observe(lifecycle(id, 'cancelled'));
    else input.close();
    assert.equal(await withdrawn, cancelled);
    input.close();
    assert.deepEqual(statuses(events, id), [
      'submitted',
      'queued',
      cancelled ? 'withdrawn' : 'unconfirmed',
    ]);
  }
});

test('a sealed input hands over nothing more and still hears what became of each message', async () => {
  const { input, events } = fixture();
  const stream = input.stream();
  const [first, taken, dropped, unsent] = Array.from({ length: 4 }, () => randomUUID());
  for (const id of [first, taken, dropped]) {
    input.submit(id, 'test');
    await stream.next();
  }
  input.observe(lifecycle(first, 'started'));
  input.submit(unsent, 'test');
  assert.deepEqual(input.untaken, [taken, dropped, unsent]);
  input.seal();
  assert.throws(() => input.submit(randomUUID(), 'too late'), { code: 'run_finishing' });
  const more = stream.next();
  input.observe(lifecycle(taken, 'started'));
  input.observe(lifecycle(dropped, 'cancelled'));
  assert.deepEqual(statuses(events, taken), ['submitted', 'queued', 'received']);
  assert.deepEqual(statuses(events, dropped), ['submitted', 'queued', 'not_sent']);
  // The stream, and with it the CLI's input, ends only once it is closed.
  const open = new Promise((resolve) => setImmediate(resolve, 'open'));
  assert.equal(await Promise.race([more, open]), 'open');
  input.close();
  assert.equal((await more).done, true);
  assert.deepEqual(statuses(events, unsent), ['submitted', 'not_sent']);
  assert.deepEqual(statuses(events, dropped), ['submitted', 'queued', 'not_sent']);
});
