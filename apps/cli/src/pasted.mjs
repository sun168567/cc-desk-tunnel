import { randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// Pictures have no file on this computer yet, nor does what makes a prompt longer than a message may be: like the
// desktop client's clipboard paste, they are written into ccdt's own `pasted` folder and quoted in the message so
// Claude reads them through the execution channel (and the desktop client shows pictures as thumbnails, other files
// as paths to open); a week later they are removed on the next save. The image types are those Claude Code's Read
// takes as pictures; the desktop client saves its pastes the same way (image:save in apps/desktop/electron/main.cjs).
export const IMAGE_TYPES = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
};
export const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp']);
// The largest file written, a picture or text.
export const PASTED_LIMIT = 20 << 20;
const PASTED_TTL_MS = 7 * 24 * 3600 * 1000;

// `name` ends the file's name, the extension with it: a picture's type, or the name of the file a text came from.
export function writePasted(directory, data, name) {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
  const target = join(directory, `${stamp}-${randomUUID().slice(0, 6)}${name}`);
  writeFileSync(target, data, { mode: 0o600, flag: 'wx' });
  return target;
}

export function clearPastedImages(directory, now = Date.now()) {
  const cutoff = now - PASTED_TTL_MS;
  let names;
  try {
    names = readdirSync(directory);
  } catch {
    return;
  }
  for (const name of names) {
    const file = join(directory, name);
    try {
      const info = lstatSync(file);
      if (info.isFile() && info.mtimeMs < cutoff) unlinkSync(file);
    } catch {
      // Another ccdt process may have removed it meanwhile.
    }
  }
}

export const quotePastedPath = (file, where = '') => `"${file}"${where}`;
