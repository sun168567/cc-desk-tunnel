import type { MessageQueue, Session } from '@cc-desk-tunnel/protocol';

// Why the session's queue sends nothing yet, where that is not plain to see: paused, until the user goes on; a
// terminal of ccdt holds the session, after which it pauses; background tasks still run, and the run with them. A
// queue behind a turn under way says nothing.
export function queueHold(queue: MessageQueue, session: Session) {
  if (queue.paused) return 'paused';
  if (session.activeRun?.surface === 'terminal') return 'terminal';
  if (session.activeRun?.waiting === 'background') return 'background';
  return undefined;
}
