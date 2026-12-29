import { isWindowsPath } from '@cc-desk-tunnel/protocol';

// A file put in a message is its path in double quotes, where it was put (see MessageInput): Claude reads the file
// from there. The window shows such a path as the file it is; what is sent, kept and copied is still the text.
export type Piece = { text: string } | { path: string };

// The paths of the computer the session's project is on: a drive path on Windows; elsewhere an absolute path of more
// than one part, so that a quoted "/command" stays words.
const quoted = /"([A-Za-z]:\\[^"\r\n]*|\/[^"\r\n/]+\/[^"\r\n]*)"/g;

export function pieces(text: string, windows: boolean): Piece[] {
  const result: Piece[] = [];
  let at = 0;
  for (const match of text.matchAll(quoted)) {
    if (isWindowsPath(match[1]) !== windows) continue;
    if (match.index > at) result.push({ text: text.slice(at, match.index) });
    result.push({ path: match[1] });
    at = match.index + match[0].length;
  }
  if (at < text.length) result.push({ text: text.slice(at) });
  return result;
}
export const quote = (path: string) => `"${path}"`;
// A passage quoted in the message being written, each line marked, with room below it for what is said of it;
// `source` names the file it is from.
export const quotePassage = (draft: string, passage: string, source = '') => {
  const before = draft.trimEnd();
  const lines = passage.replace(/\r\n?/g, '\n').replace(/\n{3,}/g, '\n\n');
  return `${before}${before ? '\n\n' : ''}${source && `${source}\n`}${lines.replace(/^/gm, '> ').replace(/^> $/gm, '>')}\n\n`;
};
export const fileName = (path: string) => path.split(/[\\/]/).filter(Boolean).at(-1) || path;
