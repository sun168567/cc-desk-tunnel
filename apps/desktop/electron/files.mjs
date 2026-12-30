import { execFile } from 'node:child_process';
import { constants, createReadStream, createWriteStream } from 'node:fs';
import {
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  open as openFile,
  readdir,
  rm,
  stat,
} from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { FILES_TARGET_ENV } from '@cc-desk-tunnel/protocol';
import { failure, failureOf } from './failure.cjs';

// A transfer that was stopped: the panel shows it as stopped, not as a failure.
const cancelled = () => failure('desktop:files.cancelled', undefined, { cancelled: true });

// The file panel's files, wherever they are: `local` is this computer's, read here; `server` is the service's,
// and any other target is one of the user's computers by its ID, both reached over SFTP. The SFTP sessions go
// through one SSH connection to the service, which `open` makes (see `openFiles` in proxy-bridge.mjs) and which
// is made again when it has gone; the service hands each session to the SFTP server of its target.
//
// Paths are as the target names them: this computer's own, the service's POSIX ones, and those of a Windows
// computer as its OpenSSH writes them (`/C:/Users/...`, see `sftpPath`). A transfer is a copy from one target to
// another: SFTP's own parallel transfer where this computer is one end, through a file here between two others.
// An unfinished copy stays as far as it got, and may be resumed.

const S_IFMT = 0o170000;
const kindOf = (mode) =>
  ({ 0o040000: 'directory', 0o100000: 'file', 0o120000: 'link' })[mode & S_IFMT] ?? 'other';
// How far the panel reads a file to show it.
export const PREVIEW_LIMIT = 2 * 1024 * 1024;
export const IMAGE_LIMIT = 10 * 1024 * 1024;

// A Windows path as the computer's OpenSSH names it.
export function sftpPath(file, platform) {
  return platform === 'win32' ? '/' + String(file).replaceAll('\\', '/') : String(file);
}
const join = (target, directory, name) =>
  target === 'local' ? path.join(directory, name) : path.posix.join(directory, name);
const parent = (target, file) =>
  target === 'local' ? path.dirname(file) : path.posix.dirname(file);
const baseName = (target, file) =>
  target === 'local' ? path.basename(file) : path.posix.basename(file);

const call = (run) =>
  new Promise((resolve, reject) => run((error, value) => (error ? reject(error) : resolve(value))));

// The same few operations on this computer's files and over SFTP.
const localFiles = {
  async list(directory) {
    const names = await readdir(directory);
    const entries = await Promise.all(
      names.map(async (name) => {
        try {
          const info = await lstat(path.join(directory, name));
          const entry = {
            name,
            kind: info.isDirectory()
              ? 'directory'
              : info.isSymbolicLink()
                ? 'link'
                : info.isFile()
                  ? 'file'
                  : 'other',
            size: info.size,
            mtime: info.mtimeMs,
          };
          if (entry.kind === 'link')
            entry.target = await stat(path.join(directory, name)).then(
              (to) => (to.isDirectory() ? 'directory' : 'file'),
              () => null,
            );
          return entry;
        } catch {
          return null;
        }
      }),
    );
    return entries.filter(Boolean);
  },
  async stat(file) {
    const info = await stat(file);
    return {
      kind: info.isDirectory() ? 'directory' : 'file',
      size: info.size,
      mtime: info.mtimeMs,
    };
  },
  async read(file, limit) {
    const { size } = await stat(file);
    const chunks = [];
    let length = 0;
    for await (const chunk of createReadStream(file, { end: limit - 1 })) {
      chunks.push(chunk);
      length += chunk.length;
    }
    return { bytes: Buffer.concat(chunks, length), size };
  },
  mkdir: (directory) => mkdir(directory),
  lstat,
  remove: (file) => rm(file, { recursive: true, force: false }),
};

// The drives of this Windows computer, which the panel shows above their roots as `\`: each letter asked about at
// once, those that answer ready. A drive that has not answered in a while (a network drive gone away) is shown all
// the same, and says why when opened; one that answers it is not ready (a card reader without a card) is left out.
const DRIVE_WAIT_MS = 1500;
export async function drives(look = stat) {
  const letters = [...'ABCDEFGHIJKLMNOPQRSTUVWXYZ'];
  const found = await Promise.all(
    letters.map((letter) => {
      let timer;
      const waited = new Promise((resolve) => {
        timer = setTimeout(resolve, DRIVE_WAIT_MS, { mtimeMs: 0 });
      });
      return Promise.race([look(`${letter}:\\`), waited])
        .then(
          (info) => ({ name: `${letter}:`, kind: 'directory', size: 0, mtime: info.mtimeMs }),
          () => null,
        )
        .finally(() => clearTimeout(timer));
    }),
  );
  return found.filter(Boolean);
}
const isDriveList = (target, directory) =>
  target === 'local' && process.platform === 'win32' && /^[\\/]$/.test(directory);

// A file is read over SFTP in pieces asked for all at once, each put where it belongs: one after another, every
// piece would wait for a round trip. 2MB on the way fills the windows of the SSH connections between, and more is no
// faster; the pieces are as big as OpenSSH's sftp and ssh2's fastGet ask for, under the least any server takes.
const READ_PIECE = 32 * 1024;
const READS_AT_ONCE = 64;

// Up to `limit` bytes from the start of a file, with its size. A file that turns out shorter than it was ends there.
export async function sftpRead(sftp, file, limit) {
  const [info, opened] = await Promise.allSettled([
    call((done) => sftp.stat(file, done)),
    call((done) => sftp.open(file, 'r', done)),
  ]);
  if (opened.status === 'rejected') throw opened.reason;
  // Closing is not waited for: its answer tells the read nothing, and may never come if the connection goes.
  const close = () => sftp.close(opened.value, () => {});
  if (info.status === 'rejected') {
    close();
    throw info.reason;
  }
  const { size } = info.value;
  // What the system makes up as it is read (a file in /proc) says it is empty: it is read piece after piece to its end.
  if (!size) {
    const pieces = [];
    let length = 0;
    try {
      for (let count = 1; count && length < limit; length += count) {
        const piece = Buffer.allocUnsafe(Math.min(READ_PIECE, limit - length));
        count = await call((done) => sftp.read(opened.value, piece, 0, piece.length, length, done));
        pieces.push(piece.subarray(0, count));
      }
    } finally {
      close();
    }
    return { bytes: Buffer.concat(pieces), size };
  }
  const bytes = Buffer.allocUnsafe(Math.min(size, limit));
  let end = bytes.length;
  try {
    await new Promise((resolve, reject) => {
      let next = 0;
      let waiting = 0;
      let failed = false;
      const ask = (at, length) => {
        waiting++;
        sftp.read(opened.value, bytes, at, length, at, (error, count) => {
          waiting--;
          if (failed) return;
          if (error) {
            failed = true;
            return reject(error);
          }
          // Nothing there: the file ends here. Less than asked for: the rest is asked for again.
          if (count === 0) end = Math.min(end, at);
          else if (count < length && at + count < end) ask(at + count, length - count);
          more();
        });
      };
      const more = () => {
        for (; waiting < READS_AT_ONCE && next < end; next += READ_PIECE)
          ask(next, Math.min(READ_PIECE, end - next));
        if (!waiting) resolve();
      };
      more();
    });
  } finally {
    close();
  }
  return { bytes: bytes.subarray(0, end), size };
}

function sftpFiles(sftp) {
  const files = {
    async list(directory) {
      const items = await call((done) => sftp.readdir(directory, done));
      return Promise.all(
        items.map(async ({ filename, attrs }) => {
          const entry = {
            name: filename,
            kind: kindOf(attrs.mode),
            size: attrs.size,
            mtime: attrs.mtime * 1000,
          };
          if (entry.kind === 'link')
            entry.target = await call((done) =>
              sftp.stat(path.posix.join(directory, filename), done),
            ).then(
              (to) => (kindOf(to.mode) === 'directory' ? 'directory' : 'file'),
              () => null,
            );
          return entry;
        }),
      );
    },
    async stat(file) {
      const info = await call((done) => sftp.stat(file, done));
      return {
        kind: kindOf(info.mode) === 'directory' ? 'directory' : 'file',
        size: info.size,
        mtime: info.mtime * 1000,
      };
    },
    lstat: (file) => call((done) => sftp.lstat(file, done)),
    read: (file, limit) => sftpRead(sftp, file, limit),
    mkdir: (directory) => call((done) => sftp.mkdir(directory, done)),
    rename: (from, to) => call((done) => sftp.rename(from, to, done)),
    // SFTP removes one entry at a time: a directory goes after what is in it.
    async remove(file) {
      const info = await call((done) => sftp.lstat(file, done));
      if (kindOf(info.mode) !== 'directory') return call((done) => sftp.unlink(file, done));
      for (const entry of await files.list(file))
        await files.remove(path.posix.join(file, entry.name));
      await call((done) => sftp.rmdir(file, done));
    },
  };
  return files;
}

// Says what went wrong in the user's words: a failure with its phrase. SFTP's status codes come as `code`.
export function fileError(error, target) {
  const code = error?.code;
  const said = (key) => failure(key, undefined, { cause: error });
  if (code === 2 || code === 'ENOENT') return said('desktop:files.missing');
  if (code === 3 || code === 'EACCES' || code === 'EPERM')
    return said(target === 'server' ? 'desktop:files.protected' : 'desktop:files.denied');
  if (code === 'EEXIST' || code === 'ENOTEMPTY') return said('desktop:files.exists');
  if (error?.phrase) return failureOf(error.phrase, { cause: error });
  return new Error(error?.message || String(error), { cause: error });
}

// A missing name is available. Denied access and disconnected sessions are not evidence of absence.
async function entryAt(files, file) {
  try {
    return await files.lstat(file);
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 2) return null;
    throw error;
  }
}

// fs.rename can silently replace an existing file. Use a no-clobber move on the
// host instead. PowerShell is shipped with the Windows desktop. Its .NET
// Directory.Move uses MoveFile without replace or cross-volume copy for both
// files and folders. Paths go over stdin as data. One process per selection.
async function renameLocal(powershell, from, to) {
  if (
    !from.length ||
    from.length !== to.length ||
    ![...from, ...to].every((p) => path.isAbsolute(p))
  )
    throw new Error('Expected absolute file paths');
  if (process.platform === 'win32') {
    const script = [
      '$ErrorActionPreference="Stop"',
      '[Console]::InputEncoding=[Text.Encoding]::UTF8',
      '[Console]::OutputEncoding=[Text.Encoding]::UTF8',
      '$batch=ConvertFrom-Json -InputObject ([Console]::In.ReadToEnd())',
      'foreach($item in $batch.items){',
      '  try { [IO.Directory]::Move($item.source,$item.destination); "ok" }',
      '  catch {',
      '    $e=$_.Exception.GetBaseException()',
      '    if(($e.HResult -band 65535) -eq 17) { "EXDEV" }',
      '    else { $e.Message.Replace([char]10,[char]32).Replace([char]13,[char]32) }',
      '  }',
      '}',
    ].join('\n');
    return new Promise((resolve, reject) => {
      const child = execFile(
        powershell,
        ['-NoProfile', '-NonInteractive', '-Command', script],
        { windowsHide: true },
        (error, out) => {
          if (error) return reject(error);
          const lines = out.trimEnd().split(/\r?\n/);
          if (lines.length !== from.length) return reject(new Error('Incomplete move result'));
          resolve(lines);
        },
      );
      child.stdin.on('error', reject);
      child.stdin.end(
        JSON.stringify({ items: from.map((source, i) => ({ source, destination: to[i] })) }),
      );
    });
  }
  const results = [];
  for (const [i, source] of from.entries()) {
    const destination = to[i];
    try {
      if (await entryAt(localFiles, destination)) throw new Error('EEXIST');
      if ((await lstat(source)).dev !== (await stat(path.dirname(destination))).dev) {
        results.push('EXDEV');
        continue;
      }
      const flags = process.platform === 'linux' ? ['-nT'] : ['-n'];
      await new Promise((resolve, reject) =>
        execFile('/bin/mv', [...flags, source, destination], (err) =>
          err ? reject(err) : resolve(),
        ),
      );
      if (await entryAt(localFiles, source)) throw new Error('EEXIST');
      results.push('ok');
    } catch (error) {
      results.push(error.message);
    }
  }
  return results;
}

export function createFiles({ open, powershell = 'pwsh.exe' }) {
  let client = null;
  let connecting = null;
  // The SFTP session of each target the panel looks at; transfers open their own, which end with them.
  const sessions = new Map();
  let closed = false;
  function connection() {
    if (client) return Promise.resolve(client);
    connecting ??= (async () => {
      // Loaded when the panel first reaches the service, not with every connection's main process.
      const { default: ssh2 } = await import('ssh2');
      const stream = await open();
      const created = new ssh2.Client();
      await new Promise((resolve, reject) => {
        created.once('ready', resolve);
        created.once('error', reject);
        // The connection was signed in to the service already, and its certificate checked: SSH asks no more.
        created.connect({
          sock: stream,
          username: 'files',
          hostVerifier: () => true,
          readyTimeout: 20000,
        });
      }).catch((error) => {
        stream.destroy();
        throw error;
      });
      created.on('error', () => {});
      created.once('close', () => {
        if (client === created) client = null;
        sessions.clear();
      });
      if (closed) {
        created.end();
        throw failure('desktop:files.closed');
      }
      client = created;
      return created;
    })().finally(() => (connecting = null));
    return connecting;
  }
  async function openSftp(target) {
    const ssh = await connection();
    return new Promise((resolve, reject) =>
      ssh.sftp({ [FILES_TARGET_ENV]: target }, (error, sftp) =>
        error
          ? reject(
              failure(target === 'server' ? 'desktop:files.noServer' : 'desktop:files.unreachable'),
            )
          : // Requests still out when the connection goes fail on their own; the session has nothing more to say.
            resolve(sftp.on('error', () => {})),
      ),
    );
  }
  function session(target) {
    let opened = sessions.get(target);
    if (!opened) {
      opened = openSftp(target);
      sessions.set(target, opened);
      opened.then(
        (sftp) =>
          sftp.once('close', () => sessions.get(target) === opened && sessions.delete(target)),
        () => sessions.get(target) === opened && sessions.delete(target),
      );
    }
    return opened;
  }
  async function on(target) {
    return target === 'local' ? localFiles : sftpFiles(await session(target));
  }
  const operations = {
    list: async (target, directory) =>
      isDriveList(target, directory) ? drives() : (await on(target)).list(directory),
    stat: async (target, file) => (await on(target)).stat(file),
    read: async (target, file, limit = PREVIEW_LIMIT) => {
      const { bytes, size } = await (await on(target)).read(file, Math.min(limit, IMAGE_LIMIT));
      return { bytes, size, truncated: size > bytes.length };
    },
    // Where a target starts: the home directory of the user it runs as.
    home: async (target) => {
      if (target === 'local') return homedir();
      const sftp = await session(target);
      return call((done) => sftp.realpath('.', done));
    },
    mkdir: async (target, directory) => (await on(target)).mkdir(directory),
    rename: async (target, from, to) => {
      if (target !== 'local') return (await on(target)).rename(from, to);
      const [result] = await renameLocal(powershell, [from], [to]);
      if (result !== 'ok') throw Object.assign(new Error(result), { code: result });
    },
    renameLocal: async (_target, from, to) => renameLocal(powershell, from, to),
    remove: async (target, files) => {
      const on_ = await on(target);
      for (const file of files) await on_.remove(file);
    },
    // Whether each name is taken in a directory, to ask before a copy replaces anything.
    exists: async (target, directory, names) => {
      const files = await on(target);
      return Promise.all(
        names.map((name) => entryAt(files, join(target, directory, name)).then(Boolean)),
      );
    },
  };
  // Copies files and directories from one target into a directory of another. `conflict` says what happens to a
  // file the destination has already: `replace` it, `skip` it, or `resume` a copy that stopped part way (a
  // shorter file is taken to be its beginning). `progress` hears of the bytes done; `signal` stops the copy, and
  // what was written so far stays.
  function transfer(options) {
    const { signal } = options;
    if (!signal) return copy(options);
    // A stopped copy ends at once. Stopping ends its SFTP sessions, and ssh2 may never answer a request cut off as
    // its session ends, such as the close of a file fastPut leaves open: waiting for that would wait for good.
    const work = copy(options);
    work.catch(() => {});
    let abort;
    const stopped = new Promise((_resolve, reject) => {
      abort = () => reject(cancelled());
      if (signal.aborted) abort();
      else signal.addEventListener('abort', abort, { once: true });
    });
    stopped.catch(() => {});
    return Promise.race([work, stopped]).finally(() => signal.removeEventListener('abort', abort));
  }
  async function copy({ from, to, conflict = 'replace', progress = () => {}, signal }) {
    if (signal?.aborted) throw cancelled();
    const own = [];
    // The copy's own SFTP sessions, which stopping it ends.
    async function own_(target) {
      if (target === 'local') return null;
      const sftp = await openSftp(target);
      own.push(sftp);
      return sftp;
    }
    const stop = () => own.forEach((sftp) => sftp.end());
    signal?.addEventListener('abort', stop, { once: true });
    let temporary;
    try {
      const source = await own_(from.target);
      const destination = await own_(to.target);
      const read = source ? sftpFiles(source) : localFiles;
      const write = destination ? sftpFiles(destination) : localFiles;
      // What is to be copied, files with their sizes, each with where it goes.
      const plan = [];
      async function walk(file, into) {
        const info = await read.stat(file);
        const target = join(to.target, into, baseName(from.target, file));
        if (info.kind === 'directory') {
          plan.push({ directory: target });
          for (const entry of await read.list(file))
            if (entry.kind === 'directory' || entry.kind === 'file' || entry.target)
              await walk(join(from.target, file, entry.name), target);
        } else plan.push({ file, target, size: info.size });
      }
      for (const file of from.paths) await walk(file, to.dir);
      const total = plan.reduce((sum, item) => sum + (item.size ?? 0), 0);
      let done = 0;
      let last = 0;
      const tell = (name, force) => {
        const now = Date.now();
        if (!force && now - last < 100) return;
        last = now;
        progress({ done, total, name });
      };
      for (const item of plan) {
        if (signal?.aborted) throw cancelled();
        if (item.directory) {
          const existing = await entryAt(write, item.directory);
          if (!existing) await write.mkdir(item.directory);
          else if (conflict === 'exclusive' || !existing.isDirectory())
            throw failure('desktop:files.exists');
          continue;
        }
        // ssh2 fastGet/fastPut always open their output with 'w'. For a new
        // upload/download claim the name exclusively before that open, retaining
        // parallel transfer and the visible partial file for an interrupted copy.
        const exclusive = conflict === 'exclusive';
        const existing = exclusive ? null : await entryAt(write, item.target);
        if (!existing && destination) {
          const handle = await call((done) => destination.open(item.target, 'wx', done));
          await call((done) => destination.close(handle, done));
        } else if (!existing && source) await (await openFile(item.target, 'wx')).close();
        let start = 0;
        if (existing) {
          if (!existing.isFile()) throw failure('desktop:files.exists');
          if (conflict === 'skip') {
            done += item.size;
            continue;
          }
          if (conflict === 'resume') {
            if (existing.size > item.size) throw failure('desktop:files.exists');
            start = existing.size;
          }
        }
        const name = baseName(from.target, item.file);
        const step = (count) => {
          done += count;
          tell(name);
        };
        // Zero bytes is a valid file to create (or to truncate on an explicit replace).
        if (existing && conflict === 'resume' && start === item.size) {
          done += item.size;
        } else if (start > 0 || (source && destination)) {
          // Resuming, or between two targets that are not this computer: the stream's way, from where it stopped.
          if (source && destination && start === 0) {
            // Through a file here, so that both legs go at SFTP's parallel speed.
            temporary ??= await mkdtemp(path.join(tmpdir(), 'cc-desk-tunnel-copy-'));
            const between = path.join(temporary, 'part');
            await call((done_) =>
              source.fastGet(item.file, between, { step: (_all, chunk) => step(chunk / 2) }, done_),
            );
            await call((done_) =>
              destination.fastPut(
                between,
                item.target,
                { step: (_all, chunk) => step(chunk / 2) },
                done_,
              ),
            );
            await rm(between, { force: true });
          } else {
            done += start;
            const input = source
              ? source.createReadStream(item.file, { start })
              : createReadStream(item.file, { start });
            const output = destination
              ? destination.createWriteStream(item.target, { flags: start ? 'r+' : 'w', start })
              : createWriteStream(item.target, { flags: start ? 'r+' : 'w', start });
            input.on('data', (chunk) => step(chunk.length));
            await pipeline(input, output, { signal });
          }
        } else if (source) {
          await call((done_) =>
            source.fastGet(item.file, item.target, { step: (_all, chunk) => step(chunk) }, done_),
          );
        } else if (destination) {
          await call((done_) =>
            destination.fastPut(
              item.file,
              item.target,
              { step: (_all, chunk) => step(chunk) },
              done_,
            ),
          );
        } else {
          await copyFile(item.file, item.target, existing ? 0 : constants.COPYFILE_EXCL);
          done += item.size;
        }
        tell(name, true);
      }
      return { files: plan.filter((item) => item.file).length, bytes: total };
    } catch (error) {
      if (signal?.aborted) throw cancelled();
      throw fileError(error, to.target);
    } finally {
      signal?.removeEventListener('abort', stop);
      stop();
      if (temporary) await rm(temporary, { recursive: true, force: true });
    }
  }
  return {
    ...Object.fromEntries(
      Object.entries(operations).map(([name, run]) => [
        name,
        async (target, ...args) => {
          try {
            return await run(target, ...args);
          } catch (error) {
            throw fileError(error, target);
          }
        },
      ]),
    ),
    transfer,
    parent,
    close() {
      closed = true;
      client?.end();
      client = null;
      sessions.clear();
    },
  };
}

// The changes git sees in a project of this computer, each a path from the project's folder with its status
// letter (`M` changed, `A` added, `D` removed, `R` renamed, `?` new and untracked); null outside a
// repository or without git. Untracked folders count as one entry, as `git status` shows them.
export async function gitChanges(directory) {
  const git = (...args) =>
    new Promise((resolve) =>
      execFile(
        'git',
        ['-C', String(directory), ...args],
        { maxBuffer: 16 * 1024 * 1024, timeout: 15000, windowsHide: true },
        (error, stdout) => resolve(error ? null : stdout),
      ),
    );
  // Git names the paths from the repository's top folder, which a project inside it is not.
  const [prefix, status] = await Promise.all([
    git('rev-parse', '--show-prefix'),
    git('status', '--porcelain=v1', '-z', '--no-renames', '--', '.'),
  ]);
  if (prefix === null || status === null) return null;
  const above = prefix.replace(/\r?\n$/, '');
  const changes = [];
  for (const record of status.split('\0')) {
    const file = record.slice(3);
    // The project's folder itself, when all of it is untracked, has no name of its own.
    if (!file.startsWith(above) || file.length === above.length) continue;
    const letters = record.slice(0, 2);
    const letter = letters === '??' ? '?' : (letters.trim()[0] ?? 'M');
    changes.push({ path: file.slice(above.length), status: letter });
  }
  return changes.slice(0, 2000);
}

// A file of this computer as the last commit of its repository has it, and whether it is gone from the disk since;
// null where there is no such version, or it is larger than the panel compares. Only what the repository holds here
// is read: nothing is fetched, and no program the repository names is run.
export async function gitCommitted(file) {
  const target = String(file);
  const found = await lstat(target).catch((error) => error);
  const gone = found?.code === 'ENOENT' || found?.code === 'ENOTDIR';
  // Of a link, git holds where it leads, not what is read through it.
  if (!gone && !(found.isFile?.() ?? false)) return null;
  // Git starts in a folder that exists, and the file's own may be gone with it.
  let folder = path.dirname(target);
  while (!(await stat(folder).catch(() => null))?.isDirectory()) {
    const up = path.dirname(folder);
    if (up === folder) return null;
    folder = up;
  }
  const name = path.relative(folder, target).split(path.sep).join('/');
  return new Promise((resolve) =>
    execFile(
      'git',
      ['-C', folder, 'cat-file', 'blob', `HEAD:./${name}`],
      {
        encoding: 'buffer',
        maxBuffer: PREVIEW_LIMIT,
        timeout: 5000,
        windowsHide: true,
        env: { ...process.env, GIT_NO_LAZY_FETCH: '1' },
      },
      (error, bytes) => resolve(error ? null : { bytes, gone }),
    ),
  );
}
