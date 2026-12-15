import { said } from './agent.mjs';
import { pad, widthOf } from './picker.mjs';
import { t } from './i18n.mjs';

// `ccdt devices`: the user's computers as the service names them, as the desktop client's “Device names” settings show
// them, and the same change: give one a name of its own, or its host name back. The service keeps the names (see
// device-names.ts there); this reads its lists and asks it.

const dim = (text, tty) => (tty ? `\x1b[2m${text}\x1b[0m` : text);

// The computers the service knows of: those connected, then those of the sessions and projects it keeps; the
// service's own is named by its identity instead and left out.
export function knownComputers(service, deviceId) {
  const byId = new Map();
  const add = (device, online, host) => {
    if (!device || device.server || device.id === service.serverDeviceId || byId.has(device.id))
      return;
    byId.set(device.id, {
      id: device.id,
      name: device.name,
      ...(device.hostname ? { hostname: device.hostname } : {}),
      ...(host ? { host } : {}),
      platform: device.platform ?? 'win32',
      online,
      here: device.id === deviceId,
    });
  };
  for (const device of service.devices) add(device, !!device.ready, device.host);
  for (const session of service.sessions.values()) add(session.device, false);
  for (const project of service.projects) add(project.device, false);
  return [...byId.values()].sort((a, b) => Number(b.here) - Number(a.here));
}

// The computers a word names: the name the service calls it by, its own host name, the host name Claude reaches it
// by, or the start of its ID. Letter case aside.
export function computersNamed(computers, word) {
  const text = word.trim().toLowerCase();
  if (!text) return [];
  const exact = computers.filter((computer) =>
    [computer.name, computer.hostname, computer.host].some((name) => name?.toLowerCase() === text),
  );
  if (exact.length) return exact;
  return text.length >= 4 ? computers.filter((computer) => computer.id.startsWith(text)) : [];
}

function listText(computers, tty) {
  const labels = computers.map((computer) =>
    computer.here ? t('cli:devices.here', { name: computer.name }) : computer.name,
  );
  const width = Math.max(...labels.map(widthOf));
  return computers
    .map((computer, index) => {
      const detail = [
        computer.hostname && t('cli:devices.hostname', { name: computer.hostname }),
        computer.online ? t('cli:devices.online') : t('cli:devices.offline'),
        computer.host,
      ]
        .filter(Boolean)
        .join(' · ');
      return `${pad(labels[index], width)}  ${dim(detail, tty)}`;
    })
    .join('\n');
}

// The service tells a connection its computers after it signs in, and again once this computer is among them: a list
// told before then leaves this one out. Waited for, briefly, until this computer is in it.
function told(service, deviceId, ms = 3000) {
  const here = () => service.devices.some((device) => device.id === deviceId);
  if (here()) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      service.off('message', heard);
      resolve();
    };
    const heard = (message) => {
      if (message.type === 'devices' && here()) done();
    };
    const timer = setTimeout(done, ms);
    service.on('message', heard);
  });
}

// `ccdt devices [rename <computer> [name]]`. `context` gives this computer's ID, a connection, and where to write.
export async function devicesCommand(context, values, [action, ...words]) {
  const { deviceId, out, err } = context;
  if (action === 'help') return (err(t('cli:devices.usage')), 0);
  if (action && action !== 'rename')
    return (err(`${t('cli:devices.unknown', { action })}\n\n${t('cli:devices.usage')}`), 2);
  const service = await context.connect();
  try {
    await told(service, deviceId);
    const computers = knownComputers(service, deviceId);
    if (!action) {
      if (values.json) out(JSON.stringify(computers));
      else if (!computers.length) err(t('cli:devices.none'));
      else out(listText(computers, context.tty));
      return 0;
    }
    const [ref, ...rest] = words;
    if (!ref) throw said(`${t('cli:devices.renameNeeded')}\n${listText(computers, false)}`, 2);
    const found = computersNamed(computers, ref);
    if (found.length !== 1)
      throw said(
        `${t(found.length ? 'cli:devices.ambiguous' : 'cli:devices.noMatch', { ref })}\n${listText(found.length ? found : computers, false)}`,
        2,
      );
    const [computer] = found;
    const name = rest.join(' ').trim();
    await service.request({ type: 'device.rename', deviceId: computer.id, name });
    const own = computer.hostname ?? computer.name;
    err(
      name && name !== own
        ? t('cli:devices.renamed', { name, hostname: own })
        : t('cli:devices.reset', { hostname: own }),
    );
    return 0;
  } finally {
    await service.close().catch(() => {});
  }
}
