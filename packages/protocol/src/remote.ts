// The address of a project's Git remote as every clone of the repository knows it: the host and the path, without the
// protocol, a user or password, a port, a trailing `.git` or slash, the host in lowercase. So `git@host:a/b`,
// `ssh://git@host:22/a/b.git` and `https://host/a/b/` all come to `host/a/b`. A local path or a `file://` address names
// nothing another computer shares, and comes to none. A device reports a project's remote this way (credentials in an
// address never leave it); the service takes what it is told with `reportedRemote`.
export function normalizeRemote(address: string): string | undefined {
  const text = address.trim();
  let host: string;
  let path: string;
  const scheme = /^([a-z][a-z0-9+.-]*):\/\//i.exec(text);
  if (scheme) {
    if (scheme[1]!.toLowerCase() === 'file') return undefined;
    try {
      const url = new URL(text);
      host = url.hostname;
      path = decodeURIComponent(url.pathname);
    } catch {
      return undefined;
    }
  } else {
    // scp's form, `[user@]host:path`. A single letter before the colon is a Windows drive.
    const scp = /^(?:[^@/\\]+@)?([^:/\\]+):(.+)$/.exec(text);
    if (!scp || /^[a-z]$/i.test(scp[1]!)) return undefined;
    host = scp[1]!;
    path = scp[2]!;
  }
  host = host.toLowerCase().replace(/^\[|\]$/g, '');
  path = path
    .replaceAll('\\', '/')
    .replace(/^\/+|\/+$/g, '')
    .replace(/\.git$/i, '')
    .replace(/\/+$/, '');
  if (!host || !path) return undefined;
  const remote = `${host}/${path}`;
  return remote.length <= 2048 ? remote : undefined;
}

// The address a device reported: one `normalizeRemote` gave, which is what devices send and which read as Git's own
// would come to none (`host/a/b` is no address to Git); or one still as Git has it, read the same way.
export function reportedRemote(text: string): string | undefined {
  return normalizeRemote(`ssh://${text}`) === text ? text : normalizeRemote(text);
}
