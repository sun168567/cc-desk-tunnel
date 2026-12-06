import { readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { sameService } from './config.mjs';
import { t } from './i18n.mjs';

// `ccdt online`: this computer stays online for Claude's commands without a terminal, as it is while a terminal of
// ccdt is open; on a server without a screen it runs in the background. A lost connection is signed in again, at
// growing intervals up to a minute, until `stop` resolves; a refused token or another release ends it, as they
// would end any other connection of ccdt. Each change is said on a line of its own, with the time, for a log.
// While it carries this computer's commands it says so by `mark` (see `markOnline`).
//
// `connect(again, own)` opens an execution channel when `own` is set, and otherwise only where no desktop client of
// this computer carries the commands already. Without a channel of its own it stays signed in and leaves them to the
// desktop client, and `watch(service)` ends that connection once they reach this computer no longer: it is signed
// in again at once, with a channel of its own.
export async function stayOnline({
  connect,
  say,
  stop,
  mark = () => {},
  watch = () => () => {},
  closeServices = async () => 0,
  wait = (ms) => delay(ms),
  now = () => new Date(),
}) {
  const stamp = () => now().toLocaleString();
  let stopping = false;
  let service = await connect(false, false);
  void stop.then(() => {
    stopping = true;
    void service.close().catch(() => {});
  });
  try {
    for (;;) {
      let unwatch;
      // The desktop client was to carry the commands and did not: taken over at once.
      let own = false;
      try {
        if (service.tunnel === false) {
          await service.channel(5000);
          unwatch = watch(service);
          say(`${stamp()} ${t('cli:online.byDesktop', { host: hostname() })}`);
        } else {
          await service.channel();
          mark(true);
          say(`${stamp()} ${t('cli:online.online', { host: hostname() })}`);
        }
      } catch (error) {
        if (!service.ended && service.tunnel === false) {
          own = true;
          await service.close().catch(() => {});
        } else if (!service.ended) {
          // A connection that ended before its channel was ready is signed in again below.
          await service.close().catch(() => {});
          throw error;
        }
      }
      await service.closed;
      unwatch?.();
      mark(false);
      if (stopping) return 0;
      const taking = own || !!service.handover;
      say(`${stamp()} ${t(taking ? 'cli:online.takingOver' : 'cli:online.reconnecting')}`);
      for (let ms = taking ? 0 : 1000; ; ms = Math.min(Math.max(ms * 2, 1000), 60000)) {
        await Promise.race([wait(ms), stop]);
        if (stopping) return 0;
        try {
          service = await connect(true, taking);
          break;
        } catch (error) {
          if (error.code === 'unauthorized' || error.code === 'version_mismatch') throw error;
        }
      }
      if (stopping) {
        await service.close().catch(() => {});
        return 0;
      }
    }
  } finally {
    const stoppedCount = await closeServices();
    if (stoppedCount > 0) say(`${stamp()} ${t('cli:online.bgStopped', { count: stoppedCount })}`);
  }
}

// Where `ccdt online` says it is online for the service at `url`: a file with its process and the service. Another
// ccdt of this computer for that service then opens no execution channel of its own (see `onlineAt`).
export function markOnline(path, url, pid = process.pid) {
  return (on) => {
    if (on) writeFileSync(path, JSON.stringify({ pid, url }), { mode: 0o600 });
    else {
      // Only its own: another `ccdt online` may have written it since.
      try {
        if (JSON.parse(readFileSync(path, 'utf8')).pid !== pid) return;
      } catch {
        return;
      }
      rmSync(path, { force: true });
    }
  };
}
// Whether a `ccdt online` that is still running said it is online for the service at `url`.
export function onlineAt(path, url) {
  return said(path, (url_) => url_ === url);
}
// Whether a desktop client of this computer that is still running has its execution channel up for the service at
// `url`: it says so in the directory of that connection (see `carrying` in apps/desktop/electron/connections.cjs).
export function desktopCarries(desktop, url) {
  let ids;
  try {
    ids = readdirSync(join(desktop, 'connections'));
  } catch {
    return false;
  }
  return ids.some((id) =>
    said(join(desktop, 'connections', id, 'online.json'), (url_) => sameService(url_, url)),
  );
}
// Whether the process that wrote the mark at `path` is still running, and for a service `matches` takes.
function said(path, matches) {
  try {
    const mark = JSON.parse(readFileSync(path, 'utf8'));
    if (!matches(mark.url) || !Number.isInteger(mark.pid)) return false;
    process.kill(mark.pid, 0);
    return true;
  } catch {
    return false;
  }
}
