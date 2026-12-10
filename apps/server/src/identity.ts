import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { serviceIdentitySchema } from '@cc-desk-tunnel/protocol';
import type { ServiceIdentity } from '@cc-desk-tunnel/protocol';

const file = (directory: string) => join(directory, 'identity.json');

// The service's identity, kept with its sessions; none until the user gives one. A file it cannot read is none.
export function readIdentity(directory: string): ServiceIdentity | undefined {
  try {
    return serviceIdentitySchema.parse(JSON.parse(readFileSync(file(directory), 'utf8')));
  } catch {
    return undefined;
  }
}

export function writeIdentity(directory: string, identity: ServiceIdentity | null) {
  if (!identity) {
    rmSync(file(directory), { force: true });
    return undefined;
  }
  const next = serviceIdentitySchema.parse(identity);
  writeFileSync(`${file(directory)}.new`, JSON.stringify(next, null, 2) + '\n', { mode: 0o600 });
  renameSync(`${file(directory)}.new`, file(directory));
  return next;
}
