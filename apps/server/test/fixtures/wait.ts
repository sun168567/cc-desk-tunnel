import { setTimeout as delay } from 'node:timers/promises';

// Waits until `read` gives something other than `undefined` or `false`, and gives that. A test that passes is done as
// soon as it may be; the time allowed is for a slow machine, and runs out well before the test's own timeout, so that
// a test that fails says what it waited for.
export async function until<T>(
  read: () => T | undefined | false | Promise<T | undefined | false>,
  what: string | (() => string),
  timeoutMs = 20_000,
): Promise<T> {
  for (const deadline = Date.now() + timeoutMs; ;) {
    const value = await read();
    if (value !== undefined && value !== false) return value;
    if (Date.now() > deadline)
      throw new Error(`Waited in vain for ${typeof what === 'string' ? what : what()}`);
    await delay(10);
  }
}

// Takes the first of the messages received so far that matches, once one does.
export function take<M, T extends M = M>(
  messages: M[],
  matches: ((message: M) => message is T) | ((message: M) => boolean),
  what: string,
): Promise<T> {
  return until(
    () => {
      const index = messages.findIndex(matches);
      return index >= 0 && (messages.splice(index, 1)[0] as T);
    },
    () => `${what}; received: ${JSON.stringify(messages)}`,
  );
}
