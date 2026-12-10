// What the service calls itself (see `serviceIdentitySchema`), shown where several services' terminals stand side by
// side: in the line that opens a session and in the window's or tab's title.

// The strong shades of the identity colours, as the desktop client draws them in a light window (see style.css).
const RGB = {
  violet: [124, 92, 255],
  blue: [47, 111, 222],
  cyan: [14, 159, 189],
  green: [31, 157, 107],
  lime: [111, 154, 18],
  yellow: [201, 138, 0],
  orange: [224, 122, 31],
  red: [217, 72, 95],
  pink: [192, 79, 194],
  gray: [107, 114, 128],
};

export const markOf = (identity) =>
  identity.mark ??
  (
    Array.from(new Intl.Segmenter().segment(identity.name.trim()), (part) => part.segment)[0] ?? ''
  ).toUpperCase();

// The mark on the identity's colour and the name beside it; plain where the output takes no colour.
export function badge(identity, colour = true) {
  const mark = markOf(identity);
  if (!colour) return `[${mark}] ${identity.name}`;
  const [r, g, b] = RGB[identity.color] ?? RGB.gray;
  return `\x1b[48;2;${r};${g};${b}m\x1b[38;2;255;255;255m ${mark} \x1b[0m \x1b[1m${identity.name}\x1b[22m`;
}

// The title a terminal program sets, with the service's name in front: only the sequences that set the title (OSC 0
// and 2) are rewritten, everything else passes as it came. A sequence split between two pieces of output waits for the
// rest, a few kilobytes at most.
const TITLE = /\x1b\](0|2);([^\x07\x1b]*)(\x07|\x1b\\)/g;
const HELD = 4096;
export function titler(name) {
  let carry = '';
  return (text) => {
    let data = carry + text;
    carry = '';
    const open = data.lastIndexOf('\x1b');
    if (open !== -1 && data.length - open <= HELD) {
      const tail = data.slice(open);
      // The start of one that may set the title and has not ended: ESC, ESC ], ESC ]0 or ESC ]2, and what follows.
      if (/^\x1b(?:\](?:[02](?:;[^\x07\x1b]*)?)?)?$/.test(tail)) {
        carry = tail;
        data = data.slice(0, open);
      }
    }
    return data.replace(TITLE, (_all, kind, title, end) =>
      title.startsWith(name)
        ? `\x1b]${kind};${title}${end}`
        : `\x1b]${kind};${title ? `${name} · ${title}` : name}${end}`,
    );
  };
}
