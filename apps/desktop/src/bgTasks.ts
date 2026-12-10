import type { BgServiceSummary } from '@cc-desk-tunnel/protocol';
import type { ConnectedDevice } from './client.ts';
import type { T } from './i18n.ts';

export type BgServiceTarget = {
  deviceId: string;
  name: string;
};

export type BgDeviceGroup = {
  deviceId: string;
  label: string;
  deviceName: string;
  here: boolean;
  ready: boolean;
  services: BgServiceSummary[];
};

export type SessionBgEntry = {
  deviceId: string;
  deviceName: string;
  service: BgServiceSummary;
};

export type AnsiMark = { from: number; to: number; style: string };

// What a terminal draws the next text with, as the program last set it.
type Pen = {
  fg?: string;
  bg?: string;
  bold?: boolean;
  dim?: boolean;
  italic?: boolean;
  underline?: boolean;
  strike?: boolean;
  reverse?: boolean;
  hidden?: boolean;
};

const NAMED = ['black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white'];
// An escape sequence, or a carriage return that is not part of a line end: CSI (colours are its `m`), OSC such as a
// window title, or another escape such as the character set choice `ESC ( B`; one cut off at the end goes too.
const CONTROL_RE =
  // eslint-disable-next-line no-control-regex
  /\x1b\[([0-?]*)[ -/]*([@-~]|$)|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?|\x1b[ -/]*[0-~]?|\r+(?!\n|\r|$)/g;

// A log as a program printed it, cut into its plain text, which the viewer shows, searches and copies, and the
// stretches of that text a terminal would draw in colour or weight. Only colours and text styles are read; other
// escapes, such as a window title or a cursor move, go. The sixteen named colours are the window's own `--ansi-*`
// (file-panel.css), so they read in the light theme and the dark; the 256-colour palette and true colour are drawn as
// given. A line a progress bar rewrote with carriage returns shows as it last stood, in the colours it was drawn with.
export function parseAnsi(raw: string): { text: string; marks: AnsiMark[] } {
  const input = raw.replace(/\r+\n/g, '\n').replace(/\r+$/, '');
  if (!input.includes('\x1b') && !input.includes('\r')) return { text: input, marks: [] };
  let text = '';
  const marks: AnsiMark[] = [];
  let pen: Pen = {};
  let style = '';
  const put = (part: string) => {
    if (!part) return;
    const from = text.length;
    text += part;
    if (!style) return;
    const last = marks.at(-1);
    if (last && last.to === from && last.style === style) last.to = text.length;
    else marks.push({ from, to: text.length, style });
  };
  let at = 0;
  for (const match of input.matchAll(CONTROL_RE)) {
    put(input.slice(at, match.index));
    at = match.index + match[0].length;
    if (match[0].startsWith('\r')) {
      // Back to the start of the line: what follows is what it ends up showing.
      const start = text.lastIndexOf('\n') + 1;
      text = text.slice(0, start);
      while (marks.length && marks.at(-1)!.from >= start) marks.pop();
      const last = marks.at(-1);
      if (last && last.to > start) last.to = start;
    } else if (match[2] === 'm' && /^[\d;:]*$/.test(match[1])) {
      // Colours and text styles; `ESC [ > 4 ; 0 m` and the like set other things.
      pen = sgr(pen, match[1]);
      style = styleOf(pen);
    }
  }
  put(input.slice(at));
  return { text, marks };
}

// The pen after an SGR sequence (`ESC [ … m`): its parameters in order, `38`/`48` taking the colour after them.
function sgr(before: Pen, params: string): Pen {
  const pen = { ...before };
  const list = params.split(';');
  for (let i = 0; i < list.length; i++) {
    // `38:5:n` and `38:2::r:g:b` carry their colour in one parameter.
    const [head, ...sub] = list[i]!.split(':');
    const code = Number(head || 0);
    if (code === 38 || code === 48) {
      const rest = sub.length ? sub : list.slice(i + 1);
      let used = 0;
      let colour: string | undefined;
      if (rest[0] === '5') {
        colour = paletteColour(Number(rest[1]));
        used = 2;
      } else if (rest[0] === '2') {
        // The colon form may name a colour space before the three values.
        const values = sub.length && rest.length > 4 ? rest.slice(2, 5) : rest.slice(1, 4);
        if (values.length === 3 && values.every((value) => /^\d{1,3}$/.test(value)))
          colour = `rgb(${values.map((value) => Math.min(255, Number(value))).join(', ')})`;
        used = sub.length ? 0 : 4;
      }
      if (!sub.length) i += used;
      if (colour) pen[code === 38 ? 'fg' : 'bg'] = colour;
      continue;
    }
    if (code === 0) Object.keys(pen).forEach((key) => delete pen[key as keyof Pen]);
    else if (code === 1) pen.bold = true;
    else if (code === 2) pen.dim = true;
    else if (code === 3) pen.italic = true;
    else if (code === 4) pen.underline = sub[0] !== '0';
    else if (code === 7) pen.reverse = true;
    else if (code === 8) pen.hidden = true;
    else if (code === 9) pen.strike = true;
    else if (code === 21) pen.underline = true;
    else if (code === 22) pen.bold = pen.dim = false;
    else if (code === 23) pen.italic = false;
    else if (code === 24) pen.underline = false;
    else if (code === 27) pen.reverse = false;
    else if (code === 28) pen.hidden = false;
    else if (code === 29) pen.strike = false;
    else if (code >= 30 && code <= 37) pen.fg = paletteColour(code - 30);
    else if (code === 39) delete pen.fg;
    else if (code >= 40 && code <= 47) pen.bg = paletteColour(code - 40);
    else if (code === 49) delete pen.bg;
    else if (code >= 90 && code <= 97) pen.fg = paletteColour(code - 82);
    else if (code >= 100 && code <= 107) pen.bg = paletteColour(code - 92);
  }
  return pen;
}

// One of the 256 colours: the sixteen named ones as the theme draws them, then the 6×6×6 cube and the greys.
function paletteColour(index: number): string | undefined {
  if (!Number.isInteger(index) || index < 0 || index > 255) return undefined;
  if (index < 16) return `var(--ansi-${index < 8 ? '' : 'bright-'}${NAMED[index % 8]})`;
  if (index >= 232) {
    const grey = 8 + (index - 232) * 10;
    return `rgb(${grey}, ${grey}, ${grey})`;
  }
  const level = (step: number) => (step ? 55 + step * 40 : 0);
  const cube = index - 16;
  return `rgb(${level(Math.floor(cube / 36))}, ${level(Math.floor(cube / 6) % 6)}, ${level(cube % 6)})`;
}

// Reversed text swaps the two colours, the viewer's own standing in for one the program left unset.
function styleOf(pen: Pen): string {
  const fg = pen.reverse ? (pen.bg ?? 'var(--surface)') : pen.fg;
  const bg = pen.reverse ? (pen.fg ?? 'var(--text)') : pen.bg;
  const lines = [pen.underline && 'underline', pen.strike && 'line-through'].filter(Boolean);
  return [
    pen.hidden ? 'color: transparent' : fg && `color: ${fg}`,
    bg && `background-color: ${bg}`,
    pen.bold && 'font-weight: 600',
    pen.dim && 'opacity: 0.65',
    pen.italic && 'font-style: italic',
    lines.length && `text-decoration: ${lines.join(' ')}`,
  ]
    .filter(Boolean)
    .join('; ');
}

export function singleLineCommand(command: string): string {
  return command.replace(/\s*\r?\n\s*/g, ' ').trim();
}

// How long a running service has been up, in whole seconds, worded like the other spans in the window.
export function formatBgDuration(t: T, startedAt: string, nowMs: number): string {
  const startedMs = Date.parse(startedAt);
  if (!Number.isFinite(startedMs)) return '';
  const seconds = Math.max(0, Math.floor((nowMs - startedMs) / 1000));
  if (seconds < 60) return t('common:span.seconds', { s: seconds });
  if (seconds < 3600)
    return t('common:span.minutes', { m: Math.floor(seconds / 60), s: seconds % 60 });
  return t('common:span.hours', {
    h: Math.floor(seconds / 3600),
    m: Math.floor((seconds % 3600) / 60),
  });
}

export function groupBgServices(
  devices: readonly ConnectedDevice[],
  hereId: string | null | undefined,
  localLabel: string,
): BgDeviceGroup[] {
  const groups: BgDeviceGroup[] = [];
  for (const device of devices) {
    if (!device.bg?.length) continue;
    const here = Boolean(hereId && device.id === hereId);
    groups.push({
      deviceId: device.id,
      label: here ? localLabel : device.name,
      deviceName: device.name,
      here,
      ready: device.ready,
      services: device.bg,
    });
  }
  groups.sort(
    (a, b) =>
      Number(b.here) - Number(a.here) ||
      a.deviceName.localeCompare(b.deviceName, 'zh-CN', { numeric: true, sensitivity: 'base' }),
  );
  return groups;
}

export function countRunningBgServices(devices: readonly ConnectedDevice[]): number {
  let count = 0;
  for (const device of devices) {
    if (!device.bg) continue;
    for (const service of device.bg) {
      if (service.state === 'running') count++;
    }
  }
  return count;
}

export function sessionRunningBgServices(
  devices: readonly ConnectedDevice[],
  sessionId: string | null | undefined,
): SessionBgEntry[] {
  if (!sessionId) return [];
  const matches: SessionBgEntry[] = [];
  for (const device of devices) {
    if (!device.bg) continue;
    for (const service of device.bg) {
      if (service.state === 'running' && service.session?.id === sessionId) {
        matches.push({ deviceId: device.id, deviceName: device.name, service });
      }
    }
  }
  return matches;
}
