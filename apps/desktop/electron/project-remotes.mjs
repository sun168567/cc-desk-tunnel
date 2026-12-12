import { normalizeRemote, pathKey } from '@cc-desk-tunnel/protocol';
import gitFiles from './git-branch.cjs';

// The Git remotes of this computer's projects that the service does not have as they are, for `project.remotes`: the
// service knows a project by its remote wherever it is cloned, and lets those with the same one share a memory. Each
// project is looked at once a connection (`checked` holds the folders looked at), so a project registered later is
// reported when it comes, and one registered before when the computer next connects. An address is sent only as
// `normalizeRemote` has it: a user or password in it never leaves the computer.
export async function remotesToReport(projects, deviceId, checked, read = gitFiles.gitOrigin) {
  const fresh = projects.filter(
    (project) => project.device.id === deviceId && !checked.has(pathKey(project.path)),
  );
  for (const project of fresh) checked.add(pathKey(project.path));
  const remotes = [];
  for (const project of fresh) {
    const address = await read(project.path).catch(() => null);
    const remote = (address && normalizeRemote(address)) ?? null;
    if (remote !== (project.remote ?? null)) remotes.push({ path: project.path, remote });
  }
  return remotes;
}

// What is sent, in frames of at most as many as the service takes in one.
export function remoteFrames(remotes) {
  const frames = [];
  for (let at = 0; at < remotes.length; at += 500)
    frames.push({ type: 'project.remotes', remotes: remotes.slice(at, at + 500) });
  return frames;
}
