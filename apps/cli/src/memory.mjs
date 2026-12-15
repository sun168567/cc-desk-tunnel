import { resolve } from 'node:path';
import { isWindowsPath, normalizeRemote, pathKey } from '@cc-desk-tunnel/protocol';
import gitFiles from '../../desktop/electron/git-branch.cjs';
import { sharers } from '../../desktop/src/shared-memory.ts';
import { findSession, said } from './agent.mjs';
import { pad, pick, widthOf } from './picker.mjs';
import { t } from './i18n.mjs';

// `ccdt memory`: the memory of the project this folder is in, as the desktop client's “Memory…” shows it, and the
// same changes: link it to another project's, unlink it, or have one session use another project's. The service
// decides who shares what (see docs/research/shared-memory.md); this reads its list of projects and asks it.

const dim = (text, tty) => (tty ? `\x1b[2m${text}\x1b[0m` : text);
const folderName = (path) =>
  path
    .split(/[\\/]+/)
    .filter(Boolean)
    .at(-1) ?? path;
const nameOf = (project) => project.name || folderName(project.path);
const same = (a, b) => a.device.id === b.device.id && pathKey(a.path) === pathKey(b.path);

// The computer as the desktop client names it: the service's own by that word.
export const computerOf = (device, serverDeviceId) =>
  device.id === serverDeviceId ? t('common:device.server') : device.name;
// A project as the user may write it back: computer, colon, path.
const placeOf = (project, serverDeviceId) =>
  `${computerOf(project.device, serverDeviceId)}:${project.path}`;
const labelOf = (project, serverDeviceId) =>
  t('session:memory.member', {
    computer: computerOf(project.device, serverDeviceId),
    name: nameOf(project),
  });

// The project of this computer this folder is in: the folder itself, or the nearest one it is inside.
export function projectHere(projects, deviceId, here) {
  const key = pathKey(here);
  return projects
    .filter((project) => {
      if (project.device.id !== deviceId) return false;
      const root = pathKey(project.path);
      const separator = isWindowsPath(project.path) ? '\\' : '/';
      return key === root || key.startsWith(root.endsWith(separator) ? root : root + separator);
    })
    .sort((a, b) => pathKey(b.path).length - pathKey(a.path).length)[0];
}

// The projects a word names: `computer:path` or `computer:name`, a path of any computer, a path of this computer
// relative to the folder, or a project's name. All that match, for the caller to refuse to guess between them.
export function projectsNamed(projects, ref, { here, deviceId, serverDeviceId }) {
  const text = ref.trim();
  const lower = text.toLowerCase();
  const colon = text.indexOf(':');
  if (colon > 0) {
    const computer = text.slice(0, colon).toLowerCase();
    const rest = text.slice(colon + 1).trim();
    const on = projects.filter(
      (project) =>
        project.device.name.toLowerCase() === computer ||
        project.device.hostname?.toLowerCase() === computer ||
        computerOf(project.device, serverDeviceId).toLowerCase() === computer,
    );
    // A drive letter is no computer, unless one is called so.
    if (on.length && rest)
      return on.filter(
        (project) =>
          pathKey(project.path) === pathKey(rest) ||
          nameOf(project).toLowerCase() === rest.toLowerCase(),
      );
  }
  const local = pathKey(resolve(here, text));
  return projects.filter(
    (project) =>
      pathKey(project.path) === pathKey(text) ||
      (project.device.id === deviceId && pathKey(project.path) === local) ||
      nameOf(project).toLowerCase() === lower,
  );
}

// The projects listed, as they may be written: `computer:path` and what they are called.
function listOf(projects, serverDeviceId) {
  const places = projects.map((project) => placeOf(project, serverDeviceId));
  const width = Math.max(...places.map(widthOf));
  return projects
    .map((project, index) => `  ${pad(places[index], width)}  ${nameOf(project)}`)
    .join('\n');
}

// The one project a word names, or a failure that lists those it might mean, or else those it could have named.
function oneNamed(projects, ref, where, choices = projects) {
  const found = projectsNamed(projects, ref, where);
  if (found.length === 1) return found[0];
  const shown = found.length ? found : choices;
  throw said(
    [
      t(found.length ? 'cli:memory.ambiguous' : 'cli:memory.noMatch', { ref }),
      shown.length ? listOf(shown, where.serverDeviceId) : t('cli:memory.noOthers'),
    ].join('\n'),
  );
}

// The project's remote, once the connection has told the service of it: a remote the service does not have yet is
// on its way (see project-remotes.mjs), and the list of projects comes again with it.
async function settled(service, project, readOrigin) {
  const address = await readOrigin(project.path).catch(() => null);
  const remote = (address && normalizeRemote(address)) ?? undefined;
  const current = () => service.projects.find((other) => same(other, project)) ?? project;
  if (!remote || current().remote === remote) return current();
  await new Promise((done) => {
    const timer = setTimeout(finish, 3000);
    function finish() {
      clearTimeout(timer);
      service.off('message', check);
      done();
    }
    function check(message) {
      if (message.type === 'projects' && current().remote === remote) finish();
    }
    service.on('message', check);
  });
  return current();
}

// What `ccdt memory` prints of a project, or gives as JSON.
export function memoryState(project, projects, serverDeviceId) {
  const others = sharers(project, projects);
  return {
    project: { computer: project.device.name, name: nameOf(project), path: project.path },
    remote: project.remote ?? null,
    memory: others.length ? 'shared' : 'own',
    ...(project.memory?.manual && !others.length ? { unlinked: true } : {}),
    shared_with: others.map(({ project: other, reason }) => ({
      computer: computerOf(other.device, serverDeviceId),
      name: nameOf(other),
      path: other.path,
      reason,
    })),
    index_too_long: !!project.memory?.overfull,
  };
}

export function memoryText(state, tty = false) {
  const lines = [
    `${t('cli:memory.project', { name: state.project.name })}  ${dim(state.project.path, tty)}`,
    state.remote ? t('cli:memory.remote', { remote: state.remote }) : t('cli:memory.noRemote'),
  ];
  if (state.shared_with.length) {
    lines.push(t('cli:memory.shared', { count: state.shared_with.length }));
    const labels = state.shared_with.map((member) =>
      t('session:memory.member', { computer: member.computer, name: member.name }),
    );
    const reasons = state.shared_with.map((member) => t(`session:memory.reason.${member.reason}`));
    const width = Math.max(...labels.map(widthOf));
    const reasonWidth = Math.max(...reasons.map(widthOf));
    state.shared_with.forEach((member, index) =>
      lines.push(
        `  ${pad(labels[index], width)}  ${pad(reasons[index], reasonWidth)}  ${dim(member.path, tty)}`,
      ),
    );
  } else
    lines.push(
      `${t('cli:memory.alone')}${state.unlinked ? `\n${t('session:memory.aloneUnlinked')}` : ''}`,
    );
  if (state.index_too_long)
    lines.push(
      '',
      t('session:memory.full.title'),
      t('session:memory.full.text'),
      `  ${t('session:memory.full.prompt')}`,
    );
  lines.push(
    '',
    dim(t(state.shared_with.length ? 'cli:memory.hintShared' : 'cli:memory.hintAlone'), tty),
  );
  return lines.join('\n');
}

// The line a terminal of ccdt starts with when the session's memory is not the project's alone: shared with other
// projects, or another project's chosen for the session. None otherwise.
export function sessionMemoryLine(session, projects, serverDeviceId) {
  const own = projects.find(
    (project) =>
      project.device.id === session.device?.id &&
      pathKey(project.path) === pathKey(session.projectPath),
  );
  if (session.memory) {
    const chosen = projects.find(
      (project) =>
        project.device.id === session.memory.device &&
        pathKey(project.path) === pathKey(session.memory.path),
    );
    if (chosen && (!own || !same(chosen, own)))
      return t('cli:memory.sessionChosen', {
        project: labelOf(chosen, serverDeviceId),
        id: session.id.slice(0, 8),
      });
  }
  const others = own ? sharers(own, projects) : [];
  if (!others.length) return undefined;
  return t('cli:memory.sessionShared', {
    projects: others
      .map(({ project }) => labelOf(project, serverDeviceId))
      .join(t('cli:memory.separator')),
  });
}

// `ccdt memory [link <project> | unlink | use <project|default> --session <ID>]`. `context` gives the folder, this
// computer's ID, a connection, where to write, and the terminal for choosing from a list.
export async function memoryCommand(context, values, [action, ...words]) {
  const { here, deviceId, out, err } = context;
  if (action === 'help') return (err(t('cli:memory.usage')), 0);
  if (action && !['link', 'unlink', 'use'].includes(action))
    return (err(`${t('cli:memory.unknown', { action })}\n\n${t('cli:memory.usage')}`), 2);
  const service = await context.connect();
  try {
    const { serverDeviceId } = service;
    const where = { here, deviceId, serverDeviceId };
    const ref = words.join(' ').trim();
    if (action === 'use') {
      if (!values.session) throw said(t('cli:memory.sessionNeeded'), 2);
      if (!ref) throw said(t('cli:memory.useNeeded'), 2);
      const session = findSession([...service.sessions.values()], values.session);
      const to = ref === 'default' ? null : oneNamed(service.projects, ref, where);
      await service.request({
        type: 'session.memory',
        sessionId: session.id,
        project: to && { deviceId: to.device.id, path: to.path },
      });
      err(
        to
          ? t('cli:memory.used', { title: session.title, project: labelOf(to, serverDeviceId) })
          : t('cli:memory.usedDefault', { title: session.title }),
      );
      return 0;
    }
    let project = projectHere(service.projects, deviceId, here);
    if (!project) {
      if (!action && values.json) out(JSON.stringify({ project: null, folder: here }));
      else err(t('cli:memory.notProject', { here }));
      return action ? 1 : 0;
    }
    if (!action) {
      project = await settled(service, project, context.readOrigin ?? gitFiles.gitOrigin);
      const state = memoryState(project, service.projects, serverDeviceId);
      out(values.json ? JSON.stringify(state) : memoryText(state, context.tty));
      return 0;
    }
    if (action === 'unlink') {
      if (!sharers(project, service.projects).length)
        throw said(t('cli:memory.notShared', { name: nameOf(project) }));
      await service.request({
        type: 'project.memory.unlink',
        deviceId: project.device.id,
        path: project.path,
      });
      err(t('cli:memory.unlinked', { name: nameOf(project) }));
      return 0;
    }
    // link: to the project named, or one chosen from those it does not share with yet.
    const group = project.memory?.group;
    const others = service.projects.filter(
      (other) => !same(other, project) && (!group || other.memory?.group !== group),
    );
    let to;
    if (ref) to = oneNamed(service.projects, ref, where, others);
    else if (!others.length) throw said(t('cli:memory.noOthers'));
    else if (!context.input?.isTTY)
      throw said(`${t('cli:memory.targetNeeded')}\n${listOf(others, serverDeviceId)}`, 2);
    else {
      const width = Math.max(...others.map((other) => widthOf(labelOf(other, serverDeviceId))));
      const chosen = await pick(
        t('cli:memory.pick', { name: nameOf(project) }),
        others.map(
          (other) =>
            `${pad(labelOf(other, serverDeviceId), width)}  ${dim(other.path, context.tty)}`,
        ),
        context.input,
        context.output,
      );
      if (chosen === undefined) return 0;
      to = others[chosen];
    }
    if (same(to, project)) throw said(t('cli:memory.self'));
    await service.request({
      type: 'project.memory.link',
      deviceId: project.device.id,
      path: project.path,
      to: { deviceId: to.device.id, path: to.path },
    });
    err(t('cli:memory.linked', { name: nameOf(project), project: labelOf(to, serverDeviceId) }));
    return 0;
  } finally {
    await service.close().catch(() => {});
  }
}
