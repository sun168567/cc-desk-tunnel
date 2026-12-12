import { pathKey } from '@cc-desk-tunnel/protocol';
import type { Project } from '@cc-desk-tunnel/protocol';

// A project's memory as the service keeps it (see docs/research/shared-memory.md), for the desktop client and ccdt
// alike: the service decides; these read what it says.

const same = (a: Project, b: Project) =>
  a.device.id === b.device.id && pathKey(a.path) === pathKey(b.path);

// The other projects that share a project's memory, each with why: the same remote as this one, or a link.
export function sharers(
  project: Project,
  projects: readonly Project[],
): { project: Project; reason: 'remote' | 'manual' }[] {
  const group = project.memory?.group;
  if (!group) return [];
  return projects
    .filter((other) => other.memory?.group === group && !same(other, project))
    .map((other) => ({
      project: other,
      reason: project.remote && other.remote === project.remote ? 'remote' : 'manual',
    }));
}

// The service puts projects with the same Git remote in one memory by itself. When that happens to a project of this
// computer, the desktop window says so once, in the bell's list, and the notice opens the project's memory dialog,
// where the user can undo it. What a link of the user's own does is no news.

// What has been told: the project, by computer and folder, and the group it was told of. A project told of one
// group and later moved into another by the same remote is told again; one whose group only grows is not.
export const toldKey = (project: Project) =>
  `${project.device.id}\n${pathKey(project.path)}\n${project.memory?.group ?? ''}`;

// The projects of this computer that share their memory because of their remote and have not been told of yet,
// each with those it shares it with for that reason. A project the user linked, or took out of a group, is marked
// `manual`, on either side: so is one linked back by hand to a project of the same remote.
export function sharedByRemote(
  projects: readonly Project[],
  deviceId: string | null | undefined,
  told: ReadonlySet<string>,
): { project: Project; others: Project[] }[] {
  if (!deviceId) return [];
  return projects.flatMap((project) => {
    if (project.device.id !== deviceId || !project.memory || project.memory.manual) return [];
    if (told.has(toldKey(project))) return [];
    const others = sharers(project, projects)
      .filter(({ project: other, reason }) => reason === 'remote' && !other.memory?.manual)
      .map(({ project: other }) => other);
    return others.length ? [{ project, others }] : [];
  });
}

// The record lives in the window's own storage: each connection has a window and a profile of its own, and groups
// belong to one service, so a record per connection is what is wanted. The newest entries are kept.
const storageKey = 'memory-told';
const kept = 200;
export function readTold(): Set<string> {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(storageKey) ?? '[]');
    return new Set(
      Array.isArray(saved) ? saved.filter((item): item is string => typeof item === 'string') : [],
    );
  } catch {
    return new Set();
  }
}
export function saveTold(keys: readonly string[]) {
  const told = [...readTold()].filter((key) => !keys.includes(key)).concat(keys);
  try {
    localStorage.setItem(storageKey, JSON.stringify(told.slice(-kept)));
  } catch {
    // Without storage, the notice may come again in a later window; nothing else depends on it.
  }
}
