import Anser from 'anser';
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

// A log as a program printed it, cut into its plain text, which the viewer shows, searches and copies, and the
// stretches of that text a terminal would draw in colour or weight. The sixteen named colours are the window's own
// `--ansi-*` (file-panel.css), so they read in the light theme and the dark; the 256-colour palette and true colour
// are drawn as given. anser reads only CSI sequences, so any other escape, such as a window title, goes first. A line
// a progress bar rewrote with carriage returns shows as it last stood.
export function parseAnsi(raw: string): { text: string; marks: AnsiMark[] } {
  const settled = raw.includes('\r') ? lastStates(raw) : raw;
  if (!settled.includes('\x1b')) return { text: settled, marks: [] };
  const parts = Anser.ansiToJson(settled.replace(NON_CSI_RE, ''), {
    json: true,
    remove_empty: true,
    use_classes: true,
  });
  let text = '';
  const marks: AnsiMark[] = [];
  for (const part of parts) {
    const style = styleOf(part);
    if (style) marks.push({ from: text.length, to: text.length + part.content.length, style });
    text += part.content;
  }
  return { text, marks };
}

function lastStates(text: string): string {
  return text
    .split('\n')
    .map((line) => {
      const kept = line.replace(/\r+$/, '');
      return kept.slice(kept.lastIndexOf('\r') + 1);
    })
    .join('\n');
}

// eslint-disable-next-line no-control-regex
const NON_CSI_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g;

function colourOf(name: string, truecolor: string): string | null {
  if (!name) return null;
  if (name === 'ansi-truecolor') return `rgb(${truecolor})`;
  if (!name.startsWith('ansi-palette-')) return `var(--${name})`;
  const index = Number(name.slice('ansi-palette-'.length));
  if (index >= 232) {
    const grey = 8 + (index - 232) * 10;
    return `rgb(${grey}, ${grey}, ${grey})`;
  }
  const level = (step: number) => (step ? 55 + step * 40 : 0);
  const cube = index - 16;
  return `rgb(${level(Math.floor(cube / 36))}, ${level(Math.floor(cube / 6) % 6)}, ${level(cube % 6)})`;
}

function styleOf(part: Anser.AnserJsonEntry): string {
  const has = (name: Anser.DecorationName) => part.decorations.includes(name);
  const color = colourOf(part.fg, part.fg_truecolor);
  const background = colourOf(part.bg, part.bg_truecolor);
  const lines = [has('underline') && 'underline', has('strikethrough') && 'line-through'];
  return [
    color && `color: ${color}`,
    background && `background-color: ${background}`,
    has('bold') && 'font-weight: 600',
    has('dim') && 'opacity: 0.65',
    has('italic') && 'font-style: italic',
    lines.some(Boolean) && `text-decoration: ${lines.filter(Boolean).join(' ')}`,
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
