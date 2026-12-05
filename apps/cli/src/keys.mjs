// Keys from the terminal one chunk at a time, until `handle` returns something other than undefined. The input is
// put back as it was afterwards and left open: reading it with `for await` would end the stream on the way out, and
// the terminal shown next would get no keys. It ends after the key's own callback: on Windows, a console read stopped
// from inside it, once Claude Code's terminal had been shown, left ccdt unable to end (seen in a ConPTY).
export function readKeys(input, handle) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const done = (finish) => {
      input.off('data', data);
      input.off('end', ended);
      input.setRawMode?.(false);
      input.pause();
      finish();
    };
    const data = (chunk) => {
      if (settled) return;
      try {
        const result = handle(String(chunk));
        if (result === undefined) return;
        settled = true;
        setImmediate(done, () => resolve(result));
      } catch (error) {
        settled = true;
        setImmediate(done, () => reject(error));
      }
    };
    const ended = () => {
      if (settled) return;
      settled = true;
      done(() => resolve(undefined));
    };
    input.setRawMode?.(true);
    input.setEncoding('utf8');
    input.on('data', data);
    input.once('end', ended);
    input.resume();
  });
}
