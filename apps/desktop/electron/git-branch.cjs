const path = require('node:path');
const { readFile, stat } = require('node:fs/promises');

// The repository a directory is in, read from the repository's own files so that it does not depend on git being
// installed: its git directory, found from the directory or one above it, or null outside a repository.
async function gitDirectory(directory) {
  let current = path.resolve(String(directory));
  for (;;) {
    try {
      const git = path.join(current, '.git');
      // A linked working tree or a submodule has a file here that names the real directory.
      if ((await stat(git)).isFile()) {
        const link = /^gitdir: (.+)$/m.exec(await readFile(git, 'utf8'));
        return link ? path.resolve(current, link[1].trim()) : null;
      }
      return git;
    } catch (error) {
      if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') return null;
    }
    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

// The branch a directory's working tree is on: the name, a short commit for a detached HEAD, or null outside a
// repository.
async function gitBranch(directory) {
  const git = await gitDirectory(directory);
  if (!git) return null;
  try {
    const head = (await readFile(path.join(git, 'HEAD'), 'utf8')).trim();
    const branch = /^ref: refs\/heads\/(.+)$/.exec(head);
    return branch ? branch[1] : head.slice(0, 7);
  } catch {
    return null;
  }
}

// The address of the `origin` remote of a directory's repository as its configuration has it, or null. A linked
// working tree keeps its configuration in the main repository's directory, which its `commondir` names. The desktop
// client and ccdt report it for the service to know a project wherever it is cloned (see proxy-bridge.mjs).
async function gitOrigin(directory) {
  const git = await gitDirectory(directory);
  if (!git) return null;
  let common = git;
  try {
    common = path.resolve(git, (await readFile(path.join(git, 'commondir'), 'utf8')).trim());
  } catch {}
  try {
    return originOf(await readFile(path.join(common, 'config'), 'utf8'));
  } catch {
    return null;
  }
}

// The `url` of `[remote "origin"]` in a git configuration file.
function originOf(config) {
  let origin = false;
  for (const raw of config.split(/\r?\n/)) {
    const line = raw.trim();
    const section = /^\[\s*([^\]\s"]+)(?:\s+"((?:[^"\\]|\\.)*)")?\s*\]/.exec(line);
    if (section) {
      origin = section[1].toLowerCase() === 'remote' && section[2] === 'origin';
      continue;
    }
    const value = origin && /^url\s*=\s*(.*)$/i.exec(line);
    if (!value) continue;
    const quoted = /^"((?:[^"\\]|\\.)*)"/.exec(value[1]);
    const url = quoted ? quoted[1].replace(/\\(.)/g, '$1') : value[1].replace(/\s+[#;].*$/, '');
    return url.trim() || null;
  }
  return null;
}

module.exports = { gitBranch, gitOrigin, originOf };
