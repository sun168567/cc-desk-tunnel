import { mkdirSync, readFileSync, renameSync, watch, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { MAX_FORWARDS } from '@cc-desk-tunnel/protocol';

// The user's forwards, kept on this computer for every program of it that connects to a service (the desktop client
// and ccdt) in the desktop client's directory: whether forwarding is on, and for each service its forwards. A
// forward is an ID, a name, the port on the service's loopback, and the address it reaches from here, which never
// leaves this computer: the service is told the ID and the port alone (`forward.offer`).
//
//   { "enabled": false, "services": { "<service>": [{ "id", "name", "port", "target": "host:port" }] } }
//
// Forwarding is off until the user turns it on.
export const forwardsFile = (base) => join(base, 'forwards.json');

const idPattern = /^[a-z0-9]{1,16}$/;
// A service as the desktop client and ccdt tell it (see `serviceKey` in connections.cjs and config.mjs).
const keyOf = (url) => {
  const text = String(url ?? '').trim();
  try {
    return new URL(text).href;
  } catch {
    return text;
  }
};

// `host:port`, or `[v6]:port`: an address this computer can reach, such as its loopback or one of its network.
export function parseTarget(text) {
  const match = /^(?:\[([0-9a-fA-F:.]+)\]|([A-Za-z0-9.-]{1,253})):(\d{1,5})$/.exec(
    String(text ?? '').trim(),
  );
  if (!match) return undefined;
  const port = Number(match[3]);
  if (port < 1 || port > 65535) return undefined;
  return { host: match[1] ?? match[2], port };
}
// One forward as kept, or undefined for one that is not.
function forwardOf(value) {
  if (!value || typeof value !== 'object') return undefined;
  const { id, name, port, target } = value;
  if (typeof id !== 'string' || !idPattern.test(id)) return undefined;
  if (!Number.isInteger(port) || port < 1024 || port > 65535) return undefined;
  if (!parseTarget(target)) return undefined;
  return {
    id,
    name: typeof name === 'string' ? name.slice(0, 64) : '',
    port,
    target: String(target).trim(),
  };
}
export function readForwards(base) {
  let saved;
  try {
    saved = JSON.parse(readFileSync(forwardsFile(base), 'utf8'));
  } catch {
    saved = {};
  }
  const services = {};
  for (const [key, list] of Object.entries(saved?.services ?? {}))
    if (Array.isArray(list))
      services[key] = list.map(forwardOf).filter(Boolean).slice(0, MAX_FORWARDS);
  return { enabled: saved?.enabled === true, services };
}
// The forwards of the service at `url`, as kept, whether forwarding is on or not.
export function forwardsOf(base, url) {
  return readForwards(base).services[keyOf(url)] ?? [];
}
// What a connection to the service at `url` offers: its forwards while forwarding is on, none otherwise.
export function offeredFor(base, url) {
  const { enabled, services } = readForwards(base);
  return enabled ? (services[keyOf(url)] ?? []) : [];
}
function write(base, value) {
  mkdirSync(base, { recursive: true });
  const next = `${forwardsFile(base)}.${randomBytes(6).toString('hex')}`;
  writeFileSync(next, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  renameSync(next, forwardsFile(base));
}
export function setForwarding(base, enabled) {
  const value = readForwards(base);
  write(base, { ...value, enabled: !!enabled });
}
// Adds a forward to the service at `url`, or replaces the one with its ID; throws a phrase key where it cannot be.
export function saveForward(base, url, forward) {
  const kept = forwardOf(forward);
  if (!kept) throw Object.assign(new Error('Invalid forward'), { phrase: 'forward.invalid' });
  const value = readForwards(base);
  const key = keyOf(url);
  const list = (value.services[key] ?? []).filter((other) => other.id !== kept.id);
  if (list.some((other) => other.port === kept.port))
    throw Object.assign(new Error('Port in use'), { phrase: 'forward.portUsed' });
  if (list.length >= MAX_FORWARDS)
    throw Object.assign(new Error('Too many forwards'), { phrase: 'forward.tooMany' });
  value.services[key] = [...list, kept];
  write(base, value);
  return kept;
}
export function removeForward(base, url, id) {
  const value = readForwards(base);
  const key = keyOf(url);
  const list = value.services[key] ?? [];
  if (!list.some((forward) => forward.id === id)) return false;
  value.services[key] = list.filter((forward) => forward.id !== id);
  write(base, value);
  return true;
}
// A new ID for a forward of the service at `url`, from its name where that gives one.
export function newForwardId(base, url, name = '') {
  const taken = new Set(forwardsOf(base, url).map((forward) => forward.id));
  const stem =
    String(name)
      .toLowerCase()
      .replace(/[^a-z0-9]/g, '')
      .slice(0, 12) || 'fwd';
  for (let index = 0; ; index++) {
    const id = index ? `${stem}${index}` : stem;
    if (!taken.has(id)) return id;
  }
}
// Calls `changed` soon after the forwards file is written, by whichever program; returns what stops it. The file is
// replaced whole (see `write`), which the directory sees.
export function watchForwards(base, changed) {
  mkdirSync(base, { recursive: true });
  let timer;
  let watcher;
  try {
    watcher = watch(base, (_event, name) => {
      if (name && !String(name).startsWith('forwards.json')) return;
      clearTimeout(timer);
      timer = setTimeout(changed, 100);
    });
    watcher.on('error', () => {});
  } catch {}
  return () => {
    clearTimeout(timer);
    watcher?.close();
  };
}
