// The host names of the user's computers online, as a session's ssh, scp and sftp know them and its replies write
// them: `device-<its name>`, and that with each of its shells after it, as `device` has. Where its name gives
// nothing to make one of, or it would be taken already, by `device` and its shells' or by another computer's, the
// start of the computer's ID tells it apart. The service names the hosts (tunnel.ts) and a window reads them in
// replies with the same rule, over the same computers.
export const SHELL_NAMES = ['pwsh', 'bash', 'zsh'];
export function deviceHosts(devices: { id: string; name: string }[]) {
  const taken = new Set(['device', ...SHELL_NAMES.map((shell) => `device-${shell}`)]);
  const all = (name: string) => [name, ...SHELL_NAMES.map((shell) => `${name}-${shell}`)];
  const hosts = new Map<string, string>();
  for (const device of [...devices].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))) {
    const slug = device.name
      .normalize('NFKD')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .slice(0, 24)
      .replace(/^-+|-+$/g, '');
    const tail = device.id.replaceAll('-', '').slice(0, 6);
    let name = `device-${slug || tail}`;
    if (
      all(name).some((host) => taken.has(host)) ||
      SHELL_NAMES.some((shell) => name.endsWith(`-${shell}`))
    )
      name = `device-${slug ? `${slug}-` : ''}${tail}`;
    for (const host of all(name)) taken.add(host);
    hosts.set(device.id, name);
  }
  return hosts;
}

// A path written after the host it is on, as scp writes it: device-laptop:/D:/notes/a.md, device:D:\x, server:/srv/x.
// The host is given without its shell's name; `server` is the service's own. A drive scp writes after a slash is
// the drive's: /D:/x is D:/x.
export function hostPath(text: string): { host: string; path: string } | null {
  const found = /^(device(?:-[a-z0-9]+(?:-[a-z0-9]+)*)?|server):(?![\\/]{2})(.+)$/.exec(text);
  if (!found) return null;
  const host = found[1]!.replace(new RegExp(`-(?:${SHELL_NAMES.join('|')})$`), '');
  return { host, path: found[2]!.replace(/^\/(?=[a-z]:[\\/])/i, '') };
}
