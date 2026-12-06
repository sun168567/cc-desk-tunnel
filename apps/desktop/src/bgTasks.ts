import type { BgServiceSummary } from '@cc-desk-tunnel/protocol';
import type { ConnectedDevice } from './client.ts';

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

const ANSI_ESCAPE_RE =
  // eslint-disable-next-line no-control-regex
  /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g;

export function stripAnsi(text: string): string {
  return text.replace(ANSI_ESCAPE_RE, '');
}

export function singleLineCommand(command: string): string {
  return command.replace(/\s*\r?\n\s*/g, ' ').trim();
}

export function formatBgDuration(startedAt: string, nowMs: number): string {
  const startedMs = Date.parse(startedAt);
  if (!Number.isFinite(startedMs)) return '';
  const elapsedSec = Math.max(0, Math.floor((nowMs - startedMs) / 1000));
  if (elapsedSec < 60) return `${elapsedSec}s`;
  const totalMin = Math.floor(elapsedSec / 60);
  const remSec = elapsedSec % 60;
  if (totalMin < 60) return `${totalMin}m ${remSec}s`;
  const totalHours = Math.floor(totalMin / 60);
  const remMin = totalMin % 60;
  if (totalHours < 24) return remMin > 0 ? `${totalHours}h ${remMin}m` : `${totalHours}h`;
  const days = Math.floor(totalHours / 24);
  const remHours = totalHours % 24;
  return remHours > 0 ? `${days}d ${remHours}h` : `${days}d`;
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
