import { platformOf } from '@cc-desk-tunnel/protocol';
import type { Device, Project, Session } from '@cc-desk-tunnel/protocol';
import type { ConnectedDevice } from './client.ts';
import { t as now } from './i18n.ts';
import type { T } from './i18n.ts';
import { pathKey } from './paths.ts';

// Which of the user's computers this is to the service. The desktop keeps the identity with its settings; a
// browser, which only ever meets the simulation service, keeps one of its own.
export async function thisDevice(): Promise<Device> {
  if (window.desktop) {
    const { platform } = window.desktop;
    return { ...(await window.desktop.device()), ...(platform === 'win32' ? {} : { platform }) };
  }
  const id = localStorage.getItem('proxy-device') ?? crypto.randomUUID();
  localStorage.setItem('proxy-device', id);
  return { id, name: now('common:device.browser') };
}
// A computer as the window names it: the service's own by what it is, any other by the name it gave itself.
export const deviceName = (
  t: T,
  device: { id: string; name: string },
  serverDeviceId: string | null,
) => (device.id === serverDeviceId ? t('common:device.server') : device.name);
// A session is on this computer when its project directory is; one from before computers were told apart
// is on whichever uses it first. Until then it is taken to be here, unless its folder was looked for on this
// computer and not found: `absent` holds those folders by pathKey().
export function isHere(session: Session, device: Device | null, absent?: ReadonlySet<string>) {
  // Before computers were told apart they were all Windows ones.
  if (!session.device)
    return platformOf(device) === 'win32' && !absent?.has(pathKey(session.projectPath));
  return session.device.id === device?.id;
}

// `hostname`: the name the computer gives itself, where the user named it otherwise; `host`: the host name Claude
// reaches it by, known of the computers online.
export type KnownDevice = {
  id: string;
  name: string;
  hostname?: string;
  host?: string;
  here: boolean;
  online: boolean;
};

// All computers this client knows of: this one (outside a browser), connected computers, and any seen in
// sessions or projects. Ordered with this computer first, then online ones, then offline ones.
export function knownDevices(
  t: T,
  {
    here,
    devices,
    sessions,
    projects,
    serverDeviceId,
    browser,
  }: {
    here: Device | null;
    devices: readonly ConnectedDevice[];
    sessions: readonly Session[];
    projects: readonly Project[];
    serverDeviceId: string | null;
    browser: boolean;
  },
): KnownDevice[] {
  const byId = new Map<string, KnownDevice>();
  const selfId = browser ? null : (here?.id ?? null);
  if (!browser && here)
    byId.set(here.id, {
      id: here.id,
      name: deviceName(t, here, serverDeviceId),
      here: true,
      online: true,
    });
  for (const device of devices) {
    const isSelf = device.id === selfId;
    byId.set(device.id, {
      id: device.id,
      name: deviceName(t, device, serverDeviceId),
      ...(device.hostname ? { hostname: device.hostname } : {}),
      ...(device.host ? { host: device.host } : {}),
      here: isSelf,
      online: device.ready || isSelf,
    });
  }
  const addSeen = (device?: Device) => {
    if (!device || byId.has(device.id)) return;
    byId.set(device.id, {
      id: device.id,
      name: deviceName(t, device, serverDeviceId),
      ...(device.hostname ? { hostname: device.hostname } : {}),
      here: device.id === selfId,
      online: false,
    });
  };
  for (const session of sessions) addSeen(session.device);
  for (const project of projects) addSeen(project.device);
  const rank = (entry: KnownDevice) => (entry.here ? 0 : entry.online ? 1 : 2);
  return [...byId.values()].sort((a, b) => rank(a) - rank(b));
}
