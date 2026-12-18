// The host name of one of the user's computers, as a session's ssh, scp and sftp know it and its replies write it:
// `device-<its name>`, and that with each of its shells after it, as `device` has. Where its name gives nothing to
// make one of, or it would be taken already, by `device` and its shells' or by another computer's (`taken`), the
// start of the computer's ID tells it apart. The service gives a computer its host name the first time it meets it
// and keeps it, whatever the computer or the user names it later (see `SessionStore.seeDevice`): what Claude
// wrote of it before still reaches it. Windows read the host names from the service's list of computers.
export const SHELL_NAMES = ['pwsh', 'bash', 'zsh'];
const variants = (name: string) => [name, ...SHELL_NAMES.map((shell) => `${name}-${shell}`)];
export function deviceHost(device: { id: string; name: string }, taken: Iterable<string> = []) {
  const used = new Set(variants('device'));
  for (const host of taken) for (const variant of variants(host)) used.add(variant);
  const slug = device.name
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .slice(0, 24)
    .replace(/^-+|-+$/g, '');
  const tail = device.id.replaceAll('-', '').slice(0, 6);
  const name = `device-${slug || tail}`;
  const available = (candidate: string) => variants(candidate).every((host) => !used.has(host));
  if (available(name) && !SHELL_NAMES.some((shell) => name.endsWith(`-${shell}`))) return name;
  // A computer's own name can already be the fallback, and IDs can share their first six digits.
  const fallback = `device-${slug ? `${slug}-` : ''}${tail}`;
  let candidate = fallback;
  for (let n = 2; !available(candidate); n++) candidate = `${fallback}-${n}`;
  return candidate;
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
