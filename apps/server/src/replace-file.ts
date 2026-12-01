import { randomBytes } from 'node:crypto';
import { renameSync, rmSync, writeFileSync } from 'node:fs';

// Replaces a file whole: the text goes to a new file beside it, which then takes its place. The CLI's directories
// are ones Claude Code may write to, so the new file has a random name and is made only where nothing has that
// name: under a fixed name a link could be waiting, and the service, which Landlock does not confine, would write
// through it to whatever it points at.
export function replaceFile(path: string, text: string) {
  const next = `${path}.${randomBytes(6).toString('hex')}`;
  try {
    writeFileSync(next, text, { mode: 0o600, flag: 'wx' });
    renameSync(next, path);
  } catch (error) {
    rmSync(next, { force: true });
    throw error;
  }
}
