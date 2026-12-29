const {
  app,
  BrowserWindow,
  Menu,
  Notification,
  Tray,
  nativeImage,
  powerMonitor,
  powerSaveBlocker,
  safeStorage,
  session,
  ipcMain,
  dialog,
  shell,
  clipboard,
  ClipboardItem,
  net,
  nativeTheme,
  protocol,
} = require('electron');
const path = require('node:path');
const {
  closeSync,
  existsSync,
  fsyncSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
  writeSync,
} = require('node:fs');
const { copyFile, readFile, stat, writeFile } = require('node:fs/promises');
const { gitBranch } = require('./git-branch.cjs');
const { writeFiles, stillCopied } = require('./clipboard-files.cjs');
const fileLinks = require('./file-links.cjs');
const { asOnDisk } = require('./disk-path.cjs');
const { openLog } = require('./client-log.cjs');
const { hostname } = require('node:os');
const { randomUUID } = require('node:crypto');
const { execFile, spawn } = require('node:child_process');
const { mkdir, readdir, rm, rmdir, unlink } = require('node:fs/promises');
const { pathToFileURL } = require('node:url');
const { promisify } = require('node:util');
let bridge;
// The last connection, kept for its installer download after a service refused this client's version.
let lastBridge;
// Resident local MCP hub owned by this desktop process while connected; individual bridge reconnects borrow it
// so transient network drops never tear down stateful MCP upstreams.
let mcpLease = null;
let mcpIpcController = null;
let bgManager = null;
let connectionGeneration = 0;
async function releaseMcpHub() {
  const lease = mcpLease;
  mcpLease = null;
  mcpIpcController?.syncHub();
  await lease?.release();
}
async function closeBgManager() {
  const manager = bgManager;
  bgManager = null;
  await manager?.close();
}
const connections = require('./connections.cjs');
// See file-links.cjs: the address that pictures on this computer reach the page by.
protocol.registerSchemesAsPrivileged([
  { scheme: 'local-image', privileges: { standard: true, secure: true } },
]);
// See connections.cjs. Every start of the program is a process of its own, and all of them share the program's
// directory as their profile. A process starts with a sign-in window, and becomes a connection's once it signs in
// there: the window of that connection, made then with the storage of its own partition, connects in the background
// while the sign-in window tells how it goes, and is shown once it is connected. A process is one connection's at
// most: signing in to another one, or signing out, goes on in a new process.
const base = app.getPath('userData');
// `--quit-connection` asks a connection's process to go the way the user's own "退出" does, through its control
// pipe (see `listen` in connections.cjs). `--export-token`: see `savedToken`.
const leaving = process.argv.includes('--quit-connection');
const exporting = process.argv.find((item) => item.startsWith('--export-token='))?.slice(15);
const helper = leaving || exporting !== undefined;
const startProblems = [];
if (!helper)
  for (const step of [connections.migrate, connections.tidy])
    try {
      step(base);
    } catch (error) {
      startProblems.push(error);
    }
// What the process was started for (see `startProcess`): a sign-in to make at once, or the one to come back to with
// what ended it; and where the sign-in window was. The token typed there comes this way, and no process started
// from here inherits it.
const asked = (() => {
  try {
    const value = JSON.parse(process.env.CC_DESK_TUNNEL_START ?? 'null');
    return value && typeof value === 'object' ? value : null;
  } catch {
    return null;
  }
})();
delete process.env.CC_DESK_TUNNEL_START;
const requested = connections.role(base, process.argv);
if (exporting !== undefined) app.setPath('userData', connections.directory(base, exporting));
// Chromium keeps the GPU's shader caches at the top of the profile, where one process at a time can open them: a
// process started while another runs would find them held, fail to set them aside and go on without them, saying
// so in its log. It goes without them from the start instead, which is all the difference. The first process is
// the one holding the instance lock, which serves for nothing else, as every start is a process of its own. A
// helper draws nothing.
if (helper || !app.requestSingleInstanceLock())
  app.commandLine.appendSwitch('disable-gpu-shader-disk-cache');
// On Windows Chromium stops drawing a window that other windows cover whole. A page Claude works on out of view
// is drawn on an unseen window of its own (browser-host.mjs), which the user's other programs lie over most of
// the time: with no frames drawn, a click on it waits for ever. Covered windows keep drawing instead.
if (process.platform === 'win32' && !helper)
  app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion');
if (leaving)
  void (
    requested.id === null ? Promise.resolve() : connections.tell(base, requested.id, 'quit')
  ).then(() => app.exit(0));
// The connection this process is, from the moment its sign-in starts; the one whose storage it has opened, which
// it keeps until it ends. The sign-in window, and the connection's window once it is shown (`entered`).
let connectionId = null;
let tried = null;
let launcherWindow = null;
let mainWindow = null;
let entered = false;
// Reload only the lost connection's renderer. Its sign-in handoff stays in this process.
let recovering = false;
let lastRecovery = 0;
let recoveryPrompt = false;
let retryOnShow = false;
let rendererCleanup = Promise.resolve();
function currentConnection(window) {
  return window && mainWindow === window && !quitting && !closing && !window.isDestroyed();
}
function reloadConnection(window) {
  if (!currentConnection(window)) return;
  lastRecovery = Date.now();
  retryOnShow = false;
  recovering = true;
  window.webContents.reload();
}
async function retryConnection(window) {
  if (!currentConnection(window) || recoveryPrompt) return;
  recoveryPrompt = true;
  try {
    const answer = await dialog.showMessageBox(window, {
      type: 'warning',
      message: t('desktop:error.windowExited'),
      buttons: [t('common:retry'), t('common:cancel')],
      cancelId: 1,
    });
    if (answer.response === 0) reloadConnection(window);
    else if (currentConnection(window) && activeTray) {
      retryOnShow = true;
      window.hide();
    }
  } finally {
    recoveryPrompt = false;
  }
}
const shownWindow = () => (entered ? mainWindow : launcherWindow);
function showWindow() {
  const window = shownWindow();
  if (!window || window.isDestroyed()) return;
  if (window.isMinimized()) window.restore();
  window.show();
  if (entered && !recoveryPrompt && (retryOnShow || window.webContents.isCrashed()))
    reloadConnection(window);
  window.focus();
}
// macOS: a click on the Dock icon while the window is hidden.
app.on('activate', showWindow);

// Window preferences and the optional saved sign-in live in the user's profile, outside the install directory.
// A connection's files are in its directory (see connections.cjs).
// The programs that come with the client: beside it once installed, in the source tree while it is developed.
const vendorDirectory = () =>
  process.env.PROXY_VENDOR_DIR ??
  (app.isPackaged ? path.join(process.resourcesPath, 'vendor') : path.join(__dirname, '../vendor'));
const powershellPath = () =>
  app.isPackaged ? path.join(vendorDirectory(), 'pwsh/pwsh.exe') : 'pwsh.exe';
const own = () => {
  if (!connectionId) throw new Error(t('desktop:error.notSignedIn'));
  return connections.directory(base, connectionId);
};
const settingsPath = () => path.join(own(), 'settings.json');
function readSettings(file = settingsPath()) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return {};
  }
}
function writeSettings(values, file = settingsPath()) {
  const settings = { ...readSettings(file), ...values };
  writeFileSync(file, JSON.stringify(settings, null, 2));
  return settings;
}
// What is the computer's and not a connection's stays with the first connection's settings, where it was
// before there were several: which computer this is, the folders of plain sessions, how the window closes.
const computerPath = path.join(base, 'settings.json');
const readComputer = () => readSettings(computerPath);
const writeComputer = (values) => writeSettings(values, computerPath);

// See client-log.cjs: the connection's log, or the program's while no connection is signed in.
let record;
function log(text) {
  const directory = path.join(connectionId ? own() : base, 'logs');
  if (record?.directory !== directory) record = openLog(directory);
  record.write(text);
  return record.directory;
}

// A remote connection carries long unattended runs; the computer must not go to sleep underneath it.
// The display may still turn off.
let awake;
function keepAwake(on) {
  if (on && awake === undefined) awake = powerSaveBlocker.start('prevent-app-suspension');
  if (!on && awake !== undefined) {
    powerSaveBlocker.stop(awake);
    awake = undefined;
  }
}

// These channels answer only the application's own page.
// The words outside the page (words.mjs), in the window's language: loaded with the connection bridge, whose
// bundle holds them, before the first window opens.
let words = null;
const t = (...args) => words.t(...args);
// A request of the page. What a failure says reaches it in words: a phrase is said here.
function handle(channel, listener) {
  ipcMain.handle(channel, async (event, ...args) => {
    if (!event.senderFrame.url.startsWith('file://')) throw new Error('Untrusted renderer');
    try {
      return await listener(event, ...args);
    } catch (error) {
      if (!error?.phrase) throw error;
      throw Object.assign(new Error(words.failureText(error)), { cancelled: error.cancelled });
    }
  });
}

handle('project:choose', async (event) => {
  const window = BrowserWindow.fromWebContents(event.sender);
  const result = await dialog.showOpenDialog(window, {
    title: t('desktop:dialog.addProject'),
    properties: ['openDirectory'],
  });
  return result.canceled ? null : (result.filePaths[0] ?? null);
});
handle('project:spelling', (_event, written) => asOnDisk(String(written)));
// Which of these folders are on this computer: a session that names no computer is here when its folder is.
handle('folders:exist', (_event, folders) =>
  Promise.all(
    (Array.isArray(folders) ? folders : []).slice(0, 500).map((folder) =>
      stat(String(folder)).then(
        (found) => found.isDirectory(),
        () => false,
      ),
    ),
  ),
);
// Files the user wants to mention in a message: only their paths go to the page.
handle('files:choose', async (event) => {
  const result = await dialog.showOpenDialog(BrowserWindow.fromWebContents(event.sender), {
    title: t('desktop:dialog.addFiles'),
    properties: ['openFile', 'multiSelections'],
  });
  return result.canceled ? [] : result.filePaths;
});
// A picture that is only on the clipboard has no file Claude could be pointed at. It is written into the
// profile, from where Claude reads it like any other attached file; a week later it is removed at start. The types
// are those Claude Code's Read takes as pictures; `ccdt acp` saves the pictures of a prompt the same way (acp.mjs).
const pastedDirectory = () => path.join(own(), 'pasted');
const pictureTypes = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
};
handle('image:save', async (_event, type, bytes) => {
  const extension = pictureTypes[String(type)];
  if (!extension || !(bytes instanceof Uint8Array) || !bytes.length || bytes.length > 20 << 20)
    throw new Error(t('desktop:error.imageTooLarge'));
  await mkdir(pastedDirectory(), { recursive: true });
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
  const target = path.join(pastedDirectory(), `${stamp}-${randomUUID().slice(0, 6)}.${extension}`);
  await writeFile(target, bytes);
  return target;
});
async function clearPastedPictures() {
  for (const name of await readdir(pastedDirectory()).catch(() => [])) {
    const file = path.join(pastedDirectory(), name);
    const age = Date.now() - (await stat(file).catch(() => ({ mtimeMs: Date.now() }))).mtimeMs;
    if (age > 7 * 24 * 3600 * 1000) await unlink(file).catch(() => {});
  }
}
// Writes text the page produced (an exported session) where the user chooses.
handle('file:save', async (event, name, text) => {
  const result = await dialog.showSaveDialog(BrowserWindow.fromWebContents(event.sender), {
    title: t('desktop:dialog.export'),
    defaultPath: path.join(app.getPath('downloads'), path.basename(String(name))),
    filters: [{ name: 'Markdown', extensions: ['md'] }],
  });
  if (result.canceled || !result.filePath) return false;
  await writeFile(result.filePath, String(text), 'utf8');
  return true;
});
handle('folder:open', async (_event, directory) => {
  const target = path.resolve(String(directory));
  if (!(await stat(target)).isDirectory()) throw new Error(t('desktop:error.notFolder'));
  const failure = await shell.openPath(target);
  if (failure) throw new Error(failure);
});
handle('log:open', async () => {
  const failure = await shell.openPath(log('The log folder was opened.'));
  if (failure) throw new Error(failure);
});
// The installed program has no menu that opens the developer tools, and none of the page's shortcuts does:
// they open from the settings page, in a window of their own, for looking into a problem of the interface.
handle('devtools:open', (event) => {
  log('The developer tools were opened.');
  event.sender.openDevTools({ mode: 'detach' });
});
handle('git:branch', (_event, directory) => gitBranch(directory));
// The file panel: this computer's files, and over SFTP those of the service and of the user's other computers
// (see files.mjs), through the connection this window has. A new connection is a new set of SFTP sessions.
let panelFiles = null;
async function panel() {
  const { createFiles } = await import(
    pathToFileURL(path.join(__dirname, 'proxy-bridge.mjs')).href
  );
  if (!panelFiles || panelFiles.bridge !== bridge) {
    panelFiles?.files.close();
    const current = bridge;
    panelFiles = {
      bridge: current,
      files: createFiles({
        powershell: powershellPath(),
        open: () => {
          if (!current || bridge !== current) throw new Error(t('desktop:error.notConnected'));
          return current.openFiles();
        },
      }),
    };
  }
  return panelFiles.files;
}
const text = (value) => {
  if (typeof value !== 'string' || !value) throw new Error('Expected a path');
  return value;
};
const texts = (values) => {
  if (!Array.isArray(values) || !values.length) throw new Error('Expected paths');
  return values.map(text);
};
handle('panel:list', async (_event, target, directory) =>
  (await panel()).list(text(target), text(directory)),
);
handle('panel:home', async (_event, target) => (await panel()).home(text(target)));
// Where to save what is downloaded from the panel.
handle('panel:choose-folder', async (event) => {
  const result = await dialog.showOpenDialog(BrowserWindow.fromWebContents(event.sender), {
    title: t('desktop:dialog.saveWhere'),
    properties: ['openDirectory', 'createDirectory'],
  });
  return result.canceled ? null : (result.filePaths[0] ?? null);
});
handle('panel:stat', async (_event, target, file) =>
  (await panel()).stat(text(target), text(file)),
);
handle('panel:read', async (_event, target, file, limit) =>
  (await panel()).read(text(target), text(file), Number(limit) || undefined),
);
handle('panel:mkdir', async (_event, target, directory) =>
  (await panel()).mkdir(text(target), text(directory)),
);
handle('panel:rename', async (_event, target, from, to) =>
  (await panel()).rename(text(target), text(from), text(to)),
);
handle('panel:rename-local', async (_event, from, to) => {
  return (await panel()).renameLocal('local', texts(from), texts(to));
});
handle('panel:remove', async (_event, target, files) =>
  (await panel()).remove(text(target), texts(files)),
);
handle('panel:exists', async (_event, target, directory, names) =>
  (await panel()).exists(text(target), text(directory), texts(names)),
);
const transfers = new Map();
handle('panel:transfer', async (event, id, request) => {
  const controller = new AbortController();
  transfers.set(text(id), controller);
  try {
    return await (
      await panel()
    ).transfer({
      from: { target: text(request?.from?.target), paths: texts(request?.from?.paths) },
      to: { target: text(request?.to?.target), dir: text(request?.to?.dir) },
      conflict: ['replace', 'skip', 'resume', 'exclusive'].includes(request?.conflict)
        ? request.conflict
        : 'exclusive',
      signal: controller.signal,
      progress: (report) => {
        if (!event.sender.isDestroyed()) event.sender.send('panel:progress', id, report);
      },
    });
  } catch (error) {
    // A transfer the panel stopped did not fail.
    if (error?.cancelled) return { files: 0, bytes: 0, cancelled: true };
    throw error;
  } finally {
    transfers.delete(id);
  }
});
handle('panel:cancel', (_event, id) => transfers.get(id)?.abort());
handle('panel:changes', async (_event, directory) => {
  const { gitChanges } = await import(pathToFileURL(path.join(__dirname, 'proxy-bridge.mjs')).href);
  return gitChanges(text(directory));
});
handle('panel:committed', async (_event, file) => {
  const { gitCommitted } = await import(
    pathToFileURL(path.join(__dirname, 'proxy-bridge.mjs')).href
  );
  return gitCommitted(text(file));
});
// Dragging files and folders of this computer out of the panel, to the desktop, a folder window or another program,
// or onto a folder of the panel. It has to start while the drag does, so it is a message, not a request.
ipcMain.on('panel:drag', (event, files) => {
  if (
    !event.senderFrame.url.startsWith('file://') ||
    !Array.isArray(files) ||
    !files.length ||
    files.some((item) => typeof item !== 'string' || !path.isAbsolute(item))
  )
    return;
  event.sender.startDrag({
    file: files[0],
    files,
    icon: nativeImage.createFromPath(path.join(__dirname, 'icon.png')).resize({ width: 32 }),
  });
});
handle('clipboard:write', (_event, text) => {
  if (typeof text !== 'string') throw new Error('Expected clipboard text');
  return clipboard.writeText(text);
});
// Files of this computer copied in the panel: on the system clipboard as files, which a folder window, a chat program
// or the message box pastes.
handle('clipboard:files', async (_event, paths, options) => {
  if (
    !Array.isArray(paths) ||
    !paths.length ||
    paths.some((item) => typeof item !== 'string' || !path.isAbsolute(item))
  )
    throw new Error('Expected file paths');
  return writeFiles(paths, { clipboard, ClipboardItem, cut: options?.cut === true });
});
handle('clipboard:matches', (_event, receipt) => stillCopied(clipboard, receipt));
// Files of another computer copied in the panel are fetched first, each copy into a folder of its own; a week later
// the folder is removed at start.
const copiedDirectory = () => path.join(own(), 'copied');
handle('clipboard:folder', async () => {
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
  const folder = path.join(copiedDirectory(), `${stamp}-${randomUUID().slice(0, 6)}`);
  await mkdir(folder, { recursive: true });
  return folder;
});
async function clearCopiedFiles() {
  for (const name of await readdir(copiedDirectory()).catch(() => [])) {
    const folder = path.join(copiedDirectory(), name);
    const age = Date.now() - (await stat(folder).catch(() => ({ mtimeMs: Date.now() }))).mtimeMs;
    if (age > 7 * 24 * 3600 * 1000)
      await rm(folder, { recursive: true, force: true }).catch(() => {});
  }
}
// The official sign-in page and this project's own page open in the user's browser; nothing else is handed to the
// system.
handle('external:open', async (event, target) => {
  const url = new URL(String(target));
  if (
    url.protocol !== 'https:' ||
    !/(^|\.)(claude\.com|claude\.ai|anthropic\.com)$|^github\.com$/.test(url.hostname)
  )
    throw new Error('Unexpected link');
  await shell.openExternal(url.toString());
});
// Links in replies, which the user clicked. A web address goes to the browser. A file is opened, shown in its
// folder or given to a code editor at its line, as file-links.cjs allows; what is said back is for the user.
handle('link:open', async (_event, target) => {
  const url = new URL(String(target));
  if (!['http:', 'https:', 'mailto:'].includes(url.protocol)) throw new Error('Unexpected link');
  // A web address opens in the built-in browser where the user has chosen that (browser.mjs).
  if (url.protocol !== 'mailto:' && browserMaking && (await browserMaking).openLink(url.href))
    return;
  await shell.openExternal(url.href);
});
// The installed editors, the one chosen last from a link's menu first. Asking the system blocks (on Linux it runs
// xdg-mime for each), so the answer is kept a minute.
let installedEditors = { at: 0, editors: [] };
function linkEditors() {
  if (Date.now() - installedEditors.at > 60_000)
    installedEditors = {
      at: Date.now(),
      editors: fileLinks.editors.filter(({ scheme }) =>
        app.getApplicationNameForProtocol(`${scheme}://`),
      ),
    };
  const installed = installedEditors.editors;
  const chosen = installed.find(({ scheme }) => scheme === readComputer().editor);
  return chosen ? [chosen, ...installed.filter((editor) => editor !== chosen)] : installed;
}
async function linkedPath(target) {
  const file = fileLinks.localPath(target, path.isAbsolute);
  if (!file) throw new Error('Unexpected path');
  const found = await stat(file).catch(() => null);
  if (!found) return { file, kind: 'missing', runs: false, size: 0 };
  const directory = found.isDirectory();
  const runs = fileLinks.runs(file, {
    platform: process.platform,
    directory,
    mode: found.mode,
    pathext: process.env.PATHEXT,
  });
  return { file, kind: directory ? 'directory' : 'file', runs, size: found.size };
}
handle('path:inspect', async (_event, target) => {
  const { kind, runs } = await linkedPath(target);
  return {
    kind,
    runs,
    editors: linkEditors(),
    openWith: ['win32', 'darwin'].includes(process.platform),
  };
});
handle('path:act', async (event, action, target, options) => {
  const { file, kind, runs, size } = await linkedPath(target);
  const { line, column, editor } = options ?? {};
  const position = [line, column].map((value) =>
    Number.isInteger(value) && value > 0 ? value : undefined,
  );
  if (kind === 'missing') return t('desktop:open.missing');
  const open = async () => {
    const failure = await shell.openPath(file);
    return failure ? t('desktop:open.failed', { reason: failure }) : '';
  };
  const edit = async (chosen) => {
    await shell.openExternal(fileLinks.editorUrl(chosen.scheme, file, ...position));
    return '';
  };
  if (action === 'open') {
    const [first] = linkEditors();
    if (kind === 'file' && position[0] && first) return edit(first);
    if (!runs) return open();
    shell.showItemInFolder(file);
    return t('desktop:open.program');
  }
  if (action === 'reveal') {
    shell.showItemInFolder(file);
    return '';
  }
  if (kind !== 'file') throw new Error('Not a file');
  if (action === 'editor') {
    const chosen = linkEditors().find(({ scheme }) => scheme === editor);
    if (!chosen) throw new Error('Unknown editor');
    writeComputer({ editor: chosen.scheme });
    return edit(chosen);
  }
  if (action === 'content') {
    if (size > 1024 * 1024) return t('desktop:open.tooLarge');
    const bytes = await readFile(file);
    if (bytes.includes(0)) return t('desktop:open.notText');
    await clipboard.writeText(bytes.toString('utf8'));
    return t('desktop:open.copied');
  }
  if (action === 'save') {
    const result = await dialog.showSaveDialog(BrowserWindow.fromWebContents(event.sender), {
      title: t('desktop:dialog.saveAs'),
      defaultPath: path.join(app.getPath('downloads'), path.basename(file)),
    });
    if (result.canceled || !result.filePath) return '';
    await copyFile(file, result.filePath);
    return t('desktop:open.saved');
  }
  if (runs) throw new Error('Refused to run');
  if (action === 'default') return open();
  if (action === 'with' && process.platform === 'darwin') {
    const result = await dialog.showOpenDialog(BrowserWindow.fromWebContents(event.sender), {
      title: t('desktop:dialog.openWith', { name: path.basename(file) }),
      defaultPath: '/Applications',
      properties: ['openFile'],
      filters: [{ name: t('desktop:dialog.applications'), extensions: ['app'] }],
    });
    if (result.canceled || !result.filePaths.length) return '';
    await promisify(execFile)('/usr/bin/open', ['-a', result.filePaths[0], file]);
    return '';
  }
  if (action === 'with' && process.platform === 'win32') {
    const chooser = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'OpenWith.exe');
    spawn(chooser, [file], { detached: true, stdio: 'ignore' })
      .on('error', () => {})
      .unref();
    return '';
  }
  throw new Error('Unexpected action');
});
// Only an address announced by the currently authenticated service may leave the application here.
handle('web:open', async (_event, target) => {
  const url = new URL(String(target));
  if (
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    url.hash ||
    url.search ||
    bridge?.webUrl() !== url.href
  )
    throw new Error('Unexpected Web address');
  await shell.openExternal(url.href);
});
// Sessions without a project still need a working directory on this computer; they get one under Documents, grouped by
// day, unless the user chose another folder. Folders used before are remembered: their sessions are still
// sessions without a project.
const defaultRoot = () => path.join(app.getPath('documents'), 'CC Desk Tunnel');
function workspaceRoots() {
  const saved = readComputer().workspaceRoots;
  const roots = [...(Array.isArray(saved) ? saved : []), defaultRoot()].filter(
    (root) => typeof root === 'string' && root,
  );
  // Windows and macOS take a path in any case; Linux tells the cases apart.
  const key = (root) => (process.platform === 'linux' ? root : root.toLowerCase());
  return roots.filter(
    (root, index) => roots.findIndex((item) => key(item) === key(root)) === index,
  );
}
handle('workspace:roots', () => workspaceRoots());
handle('workspace:choose', async (event, reset) => {
  let chosen = defaultRoot();
  if (reset !== true) {
    const result = await dialog.showOpenDialog(BrowserWindow.fromWebContents(event.sender), {
      title: t('desktop:dialog.plainFolder'),
      properties: ['openDirectory', 'createDirectory'],
    });
    if (result.canceled || !result.filePaths[0]) return workspaceRoots();
    chosen = result.filePaths[0];
  }
  writeComputer({ workspaceRoots: [chosen, ...workspaceRoots()] });
  return workspaceRoots();
});
handle('workspace:create', async (event) => {
  const now = new Date();
  const pad = (value) => String(value).padStart(2, '0');
  const day = path.join(
    workspaceRoots()[0],
    `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`,
  );
  await mkdir(day, { recursive: true });
  const name = `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  for (let attempt = 0; ; attempt++) {
    const directory = path.join(day, attempt ? `${name}-${attempt}` : name);
    try {
      await mkdir(directory);
      return directory;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
  }
});
handle('workspace:remove', async (event, directory) => {
  const target = path.resolve(String(directory));
  if (
    !workspaceRoots().some((root) =>
      /^\d{4}-\d{2}-\d{2}[\\/][^\\/]+$/.test(path.relative(root, target)),
    )
  )
    return;
  // rmdir only removes empty directories, so anything the session produced stays.
  try {
    await rmdir(target);
    await rmdir(path.dirname(target));
  } catch {}
});
let unwatchForwards;
// The user's forwards (forward-rules.mjs), for the settings page and for the window that asks the user about one
// Claude requests. The window hears of every change, made here or by ccdt.
const forwardRules = async () =>
  (await import(pathToFileURL(path.join(__dirname, 'proxy-bridge.mjs')).href)).forwardRules;
let forwardsWatched;
handle('forwards:load', async (_event, url) => {
  const rules = await forwardRules();
  forwardsWatched ??= rules.watchForwards(base, () => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('forwards:changed');
  });
  return {
    enabled: rules.readForwards(base).enabled,
    forwards: rules.forwardsOf(base, String(url)),
  };
});
handle('forwards:enable', async (_event, on) =>
  (await forwardRules()).setForwarding(base, on === true),
);
handle('forwards:save', async (_event, url, forward) => {
  const rules = await forwardRules();
  const value = forward && typeof forward === 'object' ? forward : {};
  return rules.saveForward(base, String(url), {
    ...value,
    id: value.id || rules.newForwardId(base, String(url), value.name),
  });
});
handle('forwards:remove', async (_event, url, id) =>
  (await forwardRules()).removeForward(base, String(url), String(id)),
);
// Local MCP servers on this computer (`mcp-ipc.mjs`), for the settings page: all secrets stay in the main process
// and only redacted definitions plus live hub statuses cross IPC.
async function mcpIpc() {
  if (!mcpIpcController) {
    const { createMcpIpc } = await import(
      pathToFileURL(path.join(__dirname, 'proxy-bridge.mjs')).href
    );
    mcpIpcController = createMcpIpc({
      base,
      getHub: () => mcpLease?.hub ?? null,
      knownServices,
      onChanged: () => {
        if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('mcp:changed');
      },
      shouldNotify: () => connections.isPrimaryDesktop(base, connectionId),
      onFailed: (failureInfo) => {
        if (mainWindow && !mainWindow.isDestroyed())
          mainWindow.webContents.send('mcp:failed', failureInfo);
      },
    });
  }
  return mcpIpcController;
}
// The services this computer signs in to, by the desktop client's connections or by ccdt.
function knownServices() {
  const urls = connections.accounts(base).map((entry) => entry.url);
  try {
    const saved = JSON.parse(
      readFileSync(path.join(connections.ccdtConfigDir(), 'config.json'), 'utf8'),
    );
    if (Array.isArray(saved.servers))
      for (const server of saved.servers)
        if (typeof server?.url === 'string') urls.push(server.url);
  } catch {}
  return urls.filter(Boolean);
}
// Each call names the window's service (`url`): what the page shows and changes is the entries as it has them.
handle('mcp:load', async (_event, url) => (await mcpIpc()).load(String(url)));
handle('mcp:save', async (_event, url, name, server) =>
  (await mcpIpc()).save(String(url), name, server),
);
handle('mcp:preview', async (_event, text, singleName) =>
  (await mcpIpc()).previewJson(text, singleName),
);
handle('mcp:import', async (_event, url, text, singleName) =>
  (await mcpIpc()).importJson(String(url), text, singleName),
);
handle('mcp:open', async (_event, url, name, open) =>
  (await mcpIpc()).setOpen(String(url), name, open),
);
handle('mcp:remove', async (_event, name) => (await mcpIpc()).remove(name));
// The built-in browser of this connection's window (see browser.mjs): its pages are this computer's, with a
// storage of their own beside the window's, and Claude reaches them as the MCP server `browser` in front of the
// hub. Made when the window first asks for it or the connection is made.
let browserMaking = null;
function ensureBrowser() {
  const id = connectionId;
  if (!id) throw new Error(t('desktop:error.notSignedIn'));
  browserMaking ??= import(pathToFileURL(path.join(__dirname, 'proxy-bridge.mjs')).href).then(
    ({ createBrowser }) => {
      const made = createBrowser({
        electron: require('electron'),
        getWindow: () => mainWindow,
        partition: `persist:browser-${id}`,
        directory: path.join(connections.directory(base, id), 'browser'),
        device: hostname(),
        version: app.getVersion(),
        log,
        words: t,
        // Run from the source tree, the UI tests wait less for the questions nobody answers.
        ...(!app.isPackaged && Number(process.env.CC_DESK_TUNNEL_BROWSER_ASK_WAIT_MS) > 0
          ? { askWaitMs: Number(process.env.CC_DESK_TUNNEL_BROWSER_ASK_WAIT_MS) }
          : {}),
      });
      const tell = (...args) => {
        if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(...args);
      };
      made.onState((state) => tell('browser:state', state));
      made.host.onAsk((what, detail) => {
        // Asked from a web page, which has the keyboard: the window's own page takes it for its field.
        if (what === 'address' || what === 'find') mainWindow?.webContents.focus();
        tell('browser:ask', what, detail);
      });
      return made;
    },
  );
  return browserMaking;
}
// Run from the source tree, the program lets its UI tests reach the browser's MCP server in this process: the
// simulation service they sign in to has no execution channel for Claude's requests to come by.
if (!app.isPackaged)
  // `session`: the conversation the call comes from, as the service says it; without it, the one shared scope.
  globalThis.browserMcpForTests = async (body, session) => {
    const offered = (await ensureBrowser()).offered();
    if (!offered)
      return JSON.stringify({ error: 'The built-in browser is not offered to Claude.' });
    const response = await offered.fetch(
      new Request('http://mcp.local/mcp/browser', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          ...(session ? { 'x-ccdt-session': session } : {}),
        },
        body,
      }),
    );
    return response.text();
  };
async function closeBrowser() {
  const making = browserMaking;
  browserMaking = null;
  await (await making?.catch(() => null))?.dispose();
}
handle('browser:call', async (event, method, ...args) => {
  if (event.sender !== mainWindow?.webContents) throw new Error('Untrusted renderer');
  return (await ensureBrowser()).call(String(method), args);
});
handle('proxy:connect', async (event, config) => {
  if (!config || typeof config.url !== 'string' || typeof config.fingerprint !== 'string')
    throw new Error('Invalid proxy configuration');
  const generation = ++connectionGeneration;
  const previous = bridge;
  bridge = null;
  await Promise.all([rendererCleanup, previous?.close(recovering)]);
  if (generation !== connectionGeneration) throw new Error('Connection cancelled');
  const {
    openProxyBridge,
    forwardRules: rules,
    mcpHub: mcpHubModule,
    BgServiceManager,
  } = await import(pathToFileURL(path.join(__dirname, 'proxy-bridge.mjs')).href);
  const vendor = vendorDirectory();
  const openssh = process.env.PROXY_OPENSSH_DIR ?? path.join(vendor, 'openssh');
  const id = connectionId;
  // A connection made by the sign-in window alone (a probe) has no window of its own, and so no browser.
  const browser = id && mainWindow ? await ensureBrowser() : null;
  const powershell = powershellPath();
  const scriptDirectory = app.isPackaged
    ? path.join(process.resourcesPath, 'app.asar.unpacked/electron')
    : undefined;
  const ensureBgManager = (serviceUrl) => {
    if (quitting) return undefined;
    if (!bgManager) {
      bgManager = new BgServiceManager({
        baseDir: base,
        serviceUrl,
        binaries: {
          powershell,
          scriptDirectory,
          environment: { CC_DESK_TUNNEL_SCHEDULES: schedulesPath() },
        },
        allowStart: () => readComputer().allowBackgroundServices !== false,
      });
      bgManager.onUnexpectedExit((info) => {
        if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('bg:failed', info);
      });
      void bgManager.init().catch((error) => {
        log(`Background service initialization failed: ${error.message}`);
      });
    }
    return bgManager;
  };
  const connection = await openProxyBridge(
    config,
    {
      openssh,
      powershell,
      scriptDirectory,
      // Where Claude finds the scheduled tasks to edit; the service names the variable, not the path.
      environment: { CC_DESK_TUNNEL_SCHEDULES: schedulesPath() },
      log,
      // The system's proxy settings (manual, script or automatic detection) as Chromium reads them.
      resolveProxy: (url) => session.defaultSession.resolveProxy(url),
      // The user's forwards for this service, while forwarding is on (see forward-rules.mjs).
      forwards: () => rules.offeredFor(base, config.url),
      // Local MCP hub owned by the desktop process (borrowed by each bridge so reconnects keep upstreams alive).
      mcp: {
        base,
        getHub: () => {
          if (quitting) return undefined;
          if (!mcpLease) {
            mcpLease = mcpHubModule.acquireMcpHub(base, { eager: true, log });
            void mcpIpc().then(
              (controller) => controller.syncHub(),
              () => {},
            );
          }
          return browser ? browser.front(mcpLease.hub) : mcpLease.hub;
        },
      },
      // Background services owned by this desktop process across transient network drops and server restarts.
      bg: { getManager: ensureBgManager },
      // This window asks the user about the forwards Claude requests.
      forwardConsent: true,
      // The computer's commands go through this connection's channel while it is there (see `desktop` in the
      // protocol's device frame).
      desktop: true,
      carrying: (on) => {
        if (!id) return;
        try {
          connections.carrying(base, id, config.url, on);
        } catch (error) {
          log(`Could not mark the execution channel ${on ? 'up' : 'down'}: ${error.message}`);
        }
      },
    },
    () => {
      if (bridge !== connection) return;
      bridge = null;
      keepAwake(false);
      if (!event.sender.isDestroyed()) event.sender.send('proxy:closed');
    },
  );
  if (generation !== connectionGeneration) {
    await connection.close();
    throw new Error('Connection cancelled');
  }
  bridge = lastBridge = connection;
  keepAwake(true);
  // Changed here or by ccdt, the forwards are offered again.
  unwatchForwards?.();
  unwatchForwards = rules.watchForwards(base, () => {
    if (bridge === connection) connection.offerForwards();
  });
  return { url: bridge.url };
});
// A service older than this client refuses it at sign-in; it is asked to upgrade over a connection of its own.
handle('service:upgrade', async (event, config) => {
  const { upgradeService } = await import(
    pathToFileURL(path.join(__dirname, 'proxy-bridge.mjs')).href
  );
  // The sign-in window does not read a remembered token: the one its sign-in used is taken.
  return upgradeService(
    { ...config, token: config?.token || attemptToken },
    {
      resolveProxy: (url) => session.defaultSession.resolveProxy(url),
      onUpdate: (update) => {
        if (!event.sender.isDestroyed()) event.sender.send('service:upgrade-progress', update);
      },
    },
  ).then(
    (version) => ({ version }),
    (error) => ({ error: error.message, phrase: error.phrase, code: error.code }),
  );
});
// The ccdt this client's package carries.
const ownCcdt = () =>
  app.isPackaged
    ? path.join(
        process.resourcesPath,
        'ccdt',
        process.platform === 'win32' ? 'ccdt.cmd' : path.join('bin', 'ccdt'),
      )
    : undefined;
handle('ccdt:open', async (_event, request) => {
  const { openSession } = await import(pathToFileURL(path.join(__dirname, 'ccdt.mjs')).href);
  return openSession(request, { version: app.getVersion(), own: ownCcdt() });
});
// The service token is kept only when the user asks, encrypted for the current account of the system (DPAPI on
// Windows, the login keychain on macOS) with the key of the profile all processes share. The address is kept from
// the first sign-in on, for the sign-in window to offer again.
const encrypt = (token) =>
  token && safeStorage.isEncryptionAvailable()
    ? safeStorage.encryptString(String(token)).toString('base64')
    : '';
// The process's own start, the program with the arguments that keep it on the same profile.
const programArguments = () => [
  ...(app.isPackaged ? [] : [app.getAppPath()]),
  ...process.argv.filter(
    (item) =>
      item.startsWith('--user-data-dir=') || item === '--smoke-test' || item === '--no-sandbox',
  ),
];
// The token a connection remembers. Until 0.3.17 each connection's profile had a key of its own: a token encrypted
// with it is read once by a process started on that old profile (`--export-token`), and kept again with the shared
// key. What is left of the old profile goes then (see `shed` in connections.cjs).
function exportToken(id) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [...programArguments(), `--export-token=${id}`], {
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    let text = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => (text += chunk));
    const timer = setTimeout(() => child.kill(), 20_000);
    child.on('error', () => {});
    child.on('close', () => {
      clearTimeout(timer);
      resolve(text.trim());
    });
  });
}
async function savedToken(id) {
  const file = path.join(connections.directory(base, id), 'settings.json');
  const login = readSettings(file).login;
  if (!login?.token) return '';
  let token = '';
  try {
    token = safeStorage.decryptString(Buffer.from(login.token, 'base64'));
  } catch {
    token = await exportToken(id);
    if (token) writeSettings({ login: { ...login, token: encrypt(token) } }, file);
  }
  if (token) connections.shed(base, id);
  return token;
}
// Answers the process started with `--export-token`, on the connection's old profile.
function exportSaved() {
  let text = '';
  try {
    const token = readSettings(path.join(app.getPath('userData'), 'settings.json')).login?.token;
    if (token) text = safeStorage.decryptString(Buffer.from(token, 'base64'));
  } catch {}
  process.stdout.write(text, () => app.exit(0));
}

// What the sign-in window hands to the connection's window: the address, the choices and the token. The token
// also stays for an upgrade of the service the sign-in window may ask for after a refusal.
let handed = null;
let attemptToken = '';
// The sign-in window offers the service it was started for, the one that signs in by itself when nothing else is
// open, or the latest one whose window is not open; with `signIn` it signs in at once. A remembered token is not
// read there but when the sign-in starts (see `launcher:start`). A connection's window has what was handed over.
handle('login:load', (event) => {
  if (event.sender !== mainWindow?.webContents || !handed) return null;
  if (!entered) return { ...handed };
  // Reuse the live token on reload, but respect changes to sign-in settings since the first login.
  return {
    ...handed,
    remember: !!connections.loginOf(base, connectionId)?.token,
    autoLogin: connections.autoLogin(base) === connectionId,
  };
});
handle('launcher:load', (event) => {
  if (event.sender !== launcherWindow?.webContents) return {};
  const accounts = connections.accounts(base);
  const open = accounts.some((entry) => connections.running(base, entry.id));
  const auto = !asked && requested.id === null && !open ? connections.autoLogin(base) : null;
  const id = asked?.id ?? requested.id ?? auto;
  const entry = id
    ? accounts.find((item) => item.id === id)
    : accounts.find((item) => item.url && !connections.running(base, item.id));
  const form =
    asked?.form ??
    (entry && {
      // An earlier version's connection that kept no address takes the one typed in.
      ...(entry.url ? {} : { id: entry.id }),
      url: entry.url,
      fingerprint: entry.fingerprint,
      mode: entry.mode,
      token: '',
      remember: entry.saved,
      autoLogin: entry.autoLogin,
    });
  const signIn =
    !asked?.error && (asked?.signIn === true || ((requested.signIn || auto) && entry?.saved));
  return {
    ...(form ? { form } : {}),
    ...(asked?.error ? { error: String(asked.error) } : {}),
    ...(signIn && form ? { signIn: true } : {}),
  };
});
// Saved once the connection's window has signed in, which makes the connection more than a try (see `create` in
// connections.cjs), and as its choices change. Only one connection signs in by itself, so choosing it here takes it
// from another.
handle('login:save', (event, login) => {
  if (event.sender !== mainWindow?.webContents || !connectionId) return;
  const remember = login?.remember === true && safeStorage.isEncryptionAvailable();
  writeSettings({
    login: {
      url: String(login.url),
      fingerprint: String(login.fingerprint),
      mode: login.mode === 'local' ? 'local' : 'remote',
      ...(remember ? { token: encrypt(login.token) } : {}),
      usedAt: Date.now(),
    },
    pending: undefined,
  });
  connections.setAutoLogin(base, connectionId, remember && login.autoLogin === true);
  takeShared();
});
// The sign-in window signs in to a service. One whose window is open in another process is shown there instead.
// Here the connection's window is made, hidden, with the connection's storage, and connects; its reports go to the
// sign-in window (see `signin:report`). A service new here gets a connection that stays a try until it signs in.
// A process that has opened another connection's storage hands the sign-in to a new process.
handle('launcher:start', async (event, form) => {
  if (event.sender !== launcherWindow?.webContents || mainWindow) return {};
  const login = {
    url: String(form?.url ?? '').trim(),
    fingerprint: String(form?.fingerprint ?? '').trim(),
    mode: form?.mode === 'local' ? 'local' : 'remote',
  };
  // An earlier version's connection that kept no address takes the one given now.
  const legacy = connections
    .list(base)
    .find((entry) => entry.id === form?.id && !connections.loginOf(base, entry.id));
  const found = connections.find(base, login.url) ?? legacy ?? null;
  if (
    found &&
    found.id !== tried &&
    connections.running(base, found.id) &&
    (await connections.tell(base, found.id, 'show'))
  )
    return { shown: connections.labelOf(base, found) || login.url };
  const choices = { remember: form?.remember === true, autoLogin: form?.autoLogin === true };
  if (tried !== null && found?.id !== tried) {
    startProcess([], {
      form: { ...login, token: String(form?.token ?? ''), ...choices },
      signIn: true,
      bounds: launcherWindow.getBounds(),
    });
    app.quit();
    return {};
  }
  const token = String(form?.token ?? '').trim() || (found ? await savedToken(found.id) : '');
  if (!token) return { error: t('desktop:error.noToken') };
  if (mainWindow) return {};
  let id = found?.id;
  if (!id) id = connections.create(base, login);
  else if (found === legacy) connections.writeSettings(base, id, { login, pending: Date.now() });
  tried = connectionId = id;
  connections.mark(base, id, true);
  handed = { ...login, token, ...choices };
  attemptToken = token;
  log(`Signing in to ${login.url}.`);
  const window = createWindow(`persist:${id}`, { width: 1240, height: 850, shown: false });
  mainWindow = window;
  window.on('closed', () => {
    if (mainWindow === window) mainWindow = null;
    // Its pages go with the window, the unseen windows Claude's pages are drawn on among them.
    void closeBrowser();
  });
  window.webContents.on('render-process-gone', (_event, details) => {
    if (!currentConnection(window)) return;
    log(`Connection renderer exited (${details.reason}, ${details.exitCode}).`);
    if (!entered)
      return endAttempt({ status: 'disconnected', error: t('desktop:error.windowExited') });
    if (details.reason === 'clean-exit') return;
    // Let the server keep the running turn across a lost renderer. Closing normally sends leave.
    const lost = bridge;
    bridge = null;
    connectionGeneration++;
    keepAwake(false);
    // Finish clearing the old execution channel's online marker before opening the new one.
    if (lost)
      rendererCleanup = lost.close(true).catch(() => log('Lost renderer bridge cleanup failed.'));
    if (Date.now() - lastRecovery < 60_000) void retryConnection(window);
    else reloadConnection(window);
  });
  window.webContents.on('did-fail-load', (_event, code, _description, _url, mainFrame) => {
    if (!mainFrame || code === -3 || !currentConnection(window)) return;
    log(`Connection page load failed (${code}).`);
    if (entered) void retryConnection(window);
  });
  return {};
});
// The sign-in window is the size of its form, and wider while it shows this computer's settings; back from them, it
// is where it was.
let narrowBounds = null;
handle('launcher:wide', (event, wide) => {
  const window = launcherWindow;
  if (!window || event.sender !== window.webContents) return;
  if (wide === true && !narrowBounds) {
    narrowBounds = window.getBounds();
    const width = 960;
    const height = Math.max(narrowBounds.height, 720);
    window.setBounds({
      x: Math.round(narrowBounds.x + (narrowBounds.width - width) / 2),
      y: narrowBounds.y,
      width,
      height,
    });
  } else if (wide !== true && narrowBounds) {
    window.setBounds(narrowBounds);
    narrowBounds = null;
  }
});
// The sign-in in progress is given up: the connection's window goes with its connection.
handle('launcher:cancel', (event) => {
  if (event.sender === launcherWindow?.webContents && !entered) endAttempt(null);
});
function endAttempt(report) {
  const window = mainWindow;
  mainWindow = null;
  handed = null;
  if (connectionId) connections.mark(base, connectionId, false);
  connectionId = null;
  void closeBridge();
  if (window && !window.isDestroyed()) window.destroy();
  if (report) {
    log(`Signing in failed: ${report.error ?? ''}`);
    launcherWindow?.webContents.send('signin:report', report);
  }
}
// How the connection's window is getting on until it has connected: the sign-in window shows it. Once connected,
// the window is shown and the sign-in window closes; refused or failed, the window goes.
handle('signin:report', (event, report) => {
  if (!mainWindow || event.sender !== mainWindow.webContents) return;
  if (entered) {
    if (recovering && report?.status === 'connected') {
      recovering = false;
      log('Connection renderer recovered.');
    } else if (recovering && report?.status === 'disconnected')
      log('Connection renderer could not reconnect.');
    return;
  }
  const text = (value) => (typeof value === 'string' ? value.slice(0, 4000) : null);
  const clean = {
    status: ['connecting', 'connected', 'disconnected'].includes(report?.status)
      ? report.status
      : 'connecting',
    error: text(report?.error),
    mismatch: report?.mismatch === true,
    service: text(report?.service),
    release: text(report?.release),
    preparing: typeof report?.preparing === 'number' ? report.preparing : null,
  };
  if (clean.status === 'connected') enter();
  else if (clean.status === 'disconnected') endAttempt(clean);
  else launcherWindow?.webContents.send('signin:report', clean);
});
// The connection ended for good, by the user or the service: a new process comes back to its sign-in, with why.
// User-initiated leave already confirmed via `bg:confirmLeave`; service-ended connections leave without prompting
// and stop any running background services with this process.
handle('login:leave', (event, error) => {
  if (event.sender !== mainWindow?.webContents || quitting || closing) return;
  quitConfirmed = true;
  startProcess([], {
    id: connectionId,
    ...(typeof error === 'string' && error ? { error: error.slice(0, 4000) } : {}),
  });
  app.quit();
});
handle('bg:confirmLeave', (event) =>
  allowQuit(BrowserWindow.fromWebContents(event.sender), t('desktop:bg.leaveConfirm')),
);
// Replaces a file whole through a flushed temporary file, so a crash or power loss in the middle of a write
// leaves the previous content in place.
function replaceFile(target, text) {
  const temporary = `${target}.tmp`;
  const file = openSync(temporary, 'w');
  try {
    writeSync(file, text);
    fsyncSync(file);
  } finally {
    closeSync(file);
  }
  renameSync(temporary, target);
}
// Unsent message text, per session.
const draftsPath = () => path.join(own(), 'drafts.json');
handle('drafts:load', () => {
  try {
    return JSON.parse(readFileSync(draftsPath(), 'utf8'));
  } catch {
    return {};
  }
});
handle('drafts:save', (_event, drafts) => replaceFile(draftsPath(), JSON.stringify(drafts)));
// Scheduled tasks are one JSON file that the window, the user and Claude over SSH may all edit. The window
// decides what the text means; here it is only read, written and watched. An editor's byte-order mark is
// dropped.
const schedulesPath = () => path.join(own(), 'schedules.json');
const readSchedules = () => readFileSync(schedulesPath(), 'utf8').replace(/^\uFEFF/, '');
let schedules;
handle('schedules:load', (_event, initial) => {
  if (!existsSync(schedulesPath())) replaceFile(schedulesPath(), String(initial));
  // An edit made outside the window is noticed by looking at the file every two seconds.
  if (schedules === undefined) {
    let stamp = 0;
    setInterval(() => {
      let text;
      try {
        const modified = statSync(schedulesPath()).mtimeMs;
        if (modified === stamp) return;
        stamp = modified;
        text = readSchedules();
      } catch {
        return;
      }
      if (text === schedules) return;
      schedules = text;
      mainWindow?.webContents.send('schedules:changed', text);
    }, 2000);
  }
  schedules = readSchedules();
  return { path: schedulesPath(), text: schedules };
});
handle('schedules:save', (_event, text) => {
  schedules = String(text);
  replaceFile(schedulesPath(), schedules);
});
handle('app:version', () => app.getVersion());
// The notes of a release as its page on GitHub has them, for a version newer than this program, whose notes
// it cannot carry itself.
handle('release:notes', async (_event, version) => {
  if (!/^\d+\.\d+\.\d+$/.test(String(version))) throw new Error('Unexpected version');
  const response = await net.fetch(
    `https://api.github.com/repos/sun168567/cc-desk-tunnel/releases/tags/v${version}`,
    { headers: { Accept: 'application/vnd.github+json' }, signal: AbortSignal.timeout(15000) },
  );
  if (!response.ok) throw new Error(`GitHub ${response.status}`);
  return String((await response.json()).body ?? '').slice(0, 100_000);
});
// Which of the user's computers this is to the service: an ID made once and kept, under the computer's name.
// If ccdt ran here before the desktop client's first launch, adopt its UUID so both share one device record.
handle('device:get', () => ({
  id:
    readComputer().deviceId ??
    writeComputer({ deviceId: connections.readCcdtDeviceId() ?? randomUUID() }).deviceId,
  name: hostname(),
}));
// A connection is named in its window and on its tray icon by its name or its service, and in its notifications
// once there are several.
const label = () => {
  const entry = connections.list(base).find((item) => item.id === connectionId);
  return entry ? connections.labelOf(base, entry) : '';
};
const several = () => connections.accounts(base).length > 1;
const titled = () => (label() ? `CC Desk Tunnel · ${label()}` : 'CC Desk Tunnel');
const others = () => connections.list(base).filter((entry) => entry.id !== connectionId);
const listed = () =>
  connections.accounts(base).map((entry) => ({
    ...entry,
    current: entry.id === connectionId,
    open: entry.id === connectionId || connections.running(base, entry.id),
  }));
// Shows a running connection or opens a fresh sign-in for it.
function launch(id) {
  if (id !== null && connections.running(base, id)) {
    void connections
      .tell(base, id, 'show')
      .then((told) => told || startProcess([`--connection=${id}`, '--sign-in']));
    return;
  }
  startProcess(id === null ? [] : [`--connection=${id}`, '--sign-in']);
}
// `start`: see `asked`.
function startProcess(flags = [], start = null) {
  spawn(process.execPath, [...programArguments(), ...flags], {
    detached: true,
    stdio: 'ignore',
    env: start ? { ...process.env, CC_DESK_TUNNEL_START: JSON.stringify(start) } : process.env,
  }).unref();
}
// The page's choices that are the computer's (see prefs.ts) and the list of connections, as last read. Every
// connection's window looks at the files every two seconds and takes what another one wrote.
const sharedKeys = ['prefs'];
const snapshot = (key) =>
  key === 'connections'
    ? connections.list(base).map((entry) => ({
        ...entry,
        label: connections.labelOf(base, entry),
        identity: connections.identityOf(base, entry.id),
      }))
    : key === 'busy'
      ? connections.busy(base, connectionId)
      : connections.readShared(base, key);
const seen = Object.fromEntries(
  [...sharedKeys, 'connections', 'busy'].map((key) => [key, JSON.stringify(snapshot(key))]),
);
let renamed = () => {};
function takeShared() {
  for (const key of Object.keys(seen)) {
    const value = snapshot(key);
    const text = JSON.stringify(value);
    if (text === seen[key]) continue;
    seen[key] = text;
    if (key === 'connections') renamed();
    if (key === 'prefs') {
      followTheme(value);
      followLanguage(value);
    }
    for (const window of BrowserWindow.getAllWindows())
      window.webContents.send('shared:changed', key, value);
  }
}
// The system's languages, most preferred first, which the window's language follows unless one is chosen in
// the settings (packages/i18n `resolveLanguage`). Chromium's `--lang` sets the language for one run.
const systemLanguages = () => {
  const chosen = app.commandLine.getSwitchValue('lang');
  return chosen ? [chosen] : app.getPreferredSystemLanguages();
};
// What the page needs before it draws anything.
ipcMain.on('boot', (event) => {
  event.returnValue = event.senderFrame.url.startsWith('file://')
    ? {
        connection: event.sender === mainWindow?.webContents ? connectionId : '',
        launcher: event.sender !== mainWindow?.webContents,
        shared: Object.fromEntries(Object.keys(seen).map((key) => [key, snapshot(key)])),
        languages: systemLanguages(),
      }
    : null;
});
handle('shared:save', (_event, key, value) => {
  if (!sharedKeys.includes(key)) throw new Error('Unexpected shared value');
  const text = JSON.stringify(value);
  if (text === seen[key]) return;
  if (text.length > 1 << 20) throw new Error('Shared value too large');
  connections.writeShared(base, key, value);
  seen[key] = text;
  if (key === 'prefs') {
    followTheme(value);
    followLanguage(value);
  }
});
// The project list from before the service kept them, for this connection to hand over (see connections.cjs).
handle('projects:legacy', () =>
  connectionId ? connections.legacyProjects(base, connectionId) : null,
);
handle('projects:moved', () => {
  if (connectionId) connections.projectsMoved(base, connectionId);
});
// The window's own parts, its ground before the page draws and the system's buttons over the title bar, take
// the colours the page chose (`theme` in prefs.ts); the system's menus and dialogs follow the same choice.
// The colours are the title bar's in style.css: `--chrome` and `--text`.
const windowColours = () =>
  nativeTheme.shouldUseDarkColors
    ? { color: '#141518', symbolColor: '#e4e6ea' }
    : { color: '#edf0f6', symbolColor: '#22262e' };
function followTheme(prefs) {
  const theme = prefs?.theme;
  nativeTheme.themeSource = theme === 'light' || theme === 'dark' ? theme : 'system';
}
followTheme(seen.prefs && JSON.parse(seen.prefs));
// The language of the menus, dialogs and failures follows the window's (see words.mjs); what is already built
// is built again in it.
function followLanguage(prefs) {
  if (!words?.followLanguage(prefs?.language, systemLanguages())) return;
  applicationMenu();
  refreshTray();
}
// Shortcuts are the page's, where the user can change them or turn them off; Electron's default menu would
// add its own on top (zoom, reload, close). A run from source keeps reload and the developer tools.
// macOS has one menu bar for every program and takes the keys of copying, pasting, hiding and quitting from
// what is in it: without these entries they do nothing. The page's own menus stay in its title bar.
function applicationMenu() {
  const development = app.isPackaged
    ? []
    : [
        {
          label: t('desktop:menu.develop'),
          submenu: [{ role: 'reload' }, { role: 'toggleDevTools' }],
        },
      ];
  Menu.setApplicationMenu(
    process.platform === 'darwin'
      ? Menu.buildFromTemplate([
          {
            label: app.name,
            submenu: [
              { role: 'about', label: t('desktop:menu.about') },
              { type: 'separator' },
              { role: 'hide', label: t('desktop:menu.hide') },
              { role: 'hideOthers', label: t('desktop:menu.hideOthers') },
              { role: 'unhide', label: t('desktop:menu.unhide') },
              { type: 'separator' },
              { role: 'quit', label: t('desktop:menu.quit') },
            ],
          },
          {
            label: t('desktop:menu.edit'),
            submenu: [
              { role: 'undo', label: t('desktop:menu.undo') },
              { role: 'redo', label: t('desktop:menu.redo') },
              { type: 'separator' },
              { role: 'cut', label: t('desktop:menu.cut') },
              { role: 'copy', label: t('desktop:menu.copy') },
              { role: 'paste', label: t('desktop:menu.paste') },
              { role: 'selectAll', label: t('desktop:menu.selectAll') },
            ],
          },
          { role: 'windowMenu', label: t('desktop:menu.window') },
          ...development,
        ])
      : development.length
        ? Menu.buildFromTemplate(development)
        : null,
  );
}
nativeTheme.on('updated', () => {
  const colours = windowColours();
  for (const window of BrowserWindow.getAllWindows()) {
    window.setBackgroundColor(colours.color);
    if (process.platform !== 'darwin') window.setTitleBarOverlay({ ...colours, height: 40 });
  }
});
// The sessions this connection has running, with their folders: see `busy` in connections.cjs. `ending`: how many of this
// computer's end as the program quits (see `endedByLeaving` in shared.ts), none while it is not connected.
handle('busy:set', (_event, runs, ending) => {
  if (!connectionId) return;
  sessionsEnding = ending ?? {};
  connections.mark(
    base,
    connectionId,
    true,
    (Array.isArray(runs) ? runs : [])
      .slice(0, 200)
      .map((run) => ({ id: String(run?.id), folder: String(run?.folder) })),
  );
});
handle('accounts:list', listed);
// Opened from the settings or the tray: signs in with its remembered token, if it has one.
handle('accounts:open', (_event, id) => {
  if (!connections.list(base).some((entry) => entry.id === id))
    throw new Error(t('desktop:error.connectionGone'));
  launch(id);
});
handle('accounts:rename', (_event, id, name) => {
  connections.rename(base, String(id), name);
  takeShared();
  return listed();
});
// Forgetting a service forgets its connection with what it kept here: see `remove` in connections.cjs.
handle('accounts:forget', (_event, id) => {
  if (id === connectionId) throw new Error(t('desktop:error.connectionInUse'));
  connections.remove(base, String(id));
  takeShared();
  return listed();
});
handle('login:window', () => launch(null));
// What the window's service calls itself, kept with the connection for the other windows, the window's title and
// the tray (see `identityOf` in connections.cjs).
handle('identity:set', (_event, identity) => {
  if (!connectionId) return;
  connections.saveIdentity(base, connectionId, identity ?? null);
  takeShared();
});
handle('app:quit', () => void confirmAndQuit());
let refreshTray = () => {};
handle('window:settings', () => {
  const saved = readComputer();
  return {
    closeToTray: saved.closeToTray !== false,
    allowBackgroundServices: saved.allowBackgroundServices !== false,
  };
});
handle('window:settings:set', (_event, values) => {
  const next = {};
  if (values && typeof values === 'object') {
    if ('closeToTray' in values) next.closeToTray = values.closeToTray !== false;
    if ('allowBackgroundServices' in values)
      next.allowBackgroundServices = values.allowBackgroundServices !== false;
  }
  if (Object.keys(next).length) writeComputer(next);
  refreshTray();
});
// What the user should know while the window is not in front goes through the system's own notifications.
// A notification is kept until it closes, or it could be collected before it is clicked.
const toasts = new Set();
handle('notify:show', (event, notice) => {
  const window = BrowserWindow.fromWebContents(event.sender);
  if (!window || !Notification.isSupported()) return;
  const inFront = window.isVisible() && window.isFocused() && !window.isMinimized();
  if (inFront && notice?.always !== true) return;
  const toast = new Notification({
    title: `${several() && label() ? `${label()} · ` : ''}${String(notice?.title ?? '')}`.slice(
      0,
      80,
    ),
    body: String(notice?.body ?? '').slice(0, 300),
    silent: notice?.silent === true,
    icon: path.join(__dirname, 'icon.png'),
  });
  toasts.add(toast);
  toast.on('close', () => toasts.delete(toast));
  toast.on('click', () => {
    toasts.delete(toast);
    showWindow();
    if (!event.sender.isDestroyed())
      event.sender.send(
        'notify:clicked',
        notice?.sessionId ? String(notice.sessionId) : null,
        notice?.settingsSection ? String(notice.settingsSection) : null,
        notice?.bgService && typeof notice.bgService.name === 'string'
          ? {
              ...(notice.bgService.deviceId ? { deviceId: String(notice.bgService.deviceId) } : {}),
              name: String(notice.bgService.name),
            }
          : null,
      );
  });
  toast.show();
  // What waits for the user also asks for attention in the taskbar or the Dock, from a window left open
  // behind others. The rest is said by the notification alone: an icon that flashes long after the
  // notification went away, or where the system shows none, points at nothing.
  if (notice?.attention === true && window.isVisible() && !inFront) {
    window.flashFrame(true);
    window.once('focus', () => window.flashFrame(false));
  }
});
const updater = require('./desktop-updater.cjs').applicationUpdater({
  app,
  net,
  Notification,
  dialog,
  profile: base,
  otherConnections: others,
  programArguments,
  t,
});
handle('update:cancel', () => updater.cancel());
handle('update:install', async (event, version) => {
  if (!(await allowQuit(BrowserWindow.fromWebContents(event.sender)))) {
    return { cancelled: true };
  }
  let installed;
  try {
    installed = await updater.install(version, {
      bridge: lastBridge,
      report(step) {
        if (event.sender.isDestroyed()) return;
        if (step.reason !== undefined) step = { ...step, reason: words.say(step.reason) };
        event.sender.send('update:progress', step);
      },
    });
    return installed;
  } finally {
    // Without the upgrade the program stays, and quitting it later is asked about anew.
    if (!installed || installed.cancelled) quitConfirmed = false;
  }
});
ipcMain.on('update:ready', (event) => {
  if (BrowserWindow.fromWebContents(event.sender)) updater.onRendererReady?.();
});
// The sign-in window asks a service that refused this client what it says now (see probeService), with the token
// its sign-in used.
handle('service:probe', async (_event, config) => {
  const { probeService } = await import(
    pathToFileURL(path.join(__dirname, 'proxy-bridge.mjs')).href
  );
  return probeService(
    { ...config, token: config?.token || attemptToken },
    { resolveProxy: (url) => session.defaultSession.resolveProxy(url) },
  );
});
async function closeBridge() {
  keepAwake(false);
  connectionGeneration++;
  const previous = bridge;
  bridge = null;
  await previous?.close();
  await releaseMcpHub();
}
ipcMain.handle('proxy:disconnect', closeBridge);

// Windows files notifications under this identity; the installer gives the shortcut the same one.
if (process.platform === 'win32')
  app.setAppUserModelId(app.isPackaged ? 'io.github.ccdesktunnel.desktop' : process.execPath);
// Each window has storage of its own: a sign-in window's is in memory and goes with it; a connection's window has
// its connection's partition (see connections.cjs). Pictures on this computer are served to both; neither may ask
// for a permission.
const prepared = new Set();
function prepare(partition) {
  if (prepared.has(partition)) return;
  prepared.add(partition);
  const target = session.fromPartition(partition);
  target.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  // See file-links.cjs. Nothing but a picture of the right size is served, and nothing is kept.
  target.protocol.handle('local-image', async (request) => {
    const picture = fileLinks.pictureOf(request.url);
    const file = picture && fileLinks.localPath(picture.file, path.isAbsolute);
    const found = file && (await stat(file).catch(() => null));
    if (!found?.isFile() || found.size > fileLinks.pictureLimit)
      return new Response(null, { status: 404 });
    return new Response(await readFile(file), {
      headers: { 'Content-Type': picture.type, 'Cache-Control': 'no-store' },
    });
  });
}
const visible = !process.argv.includes('--smoke-test');
// A test run keeps its windows out of the user's way, yet shown: off the screen, without the focus or a taskbar
// button. A window never shown draws a frame or two a second, and each click of a test waits for two of them.
const offScreen = { x: -20000, y: -20000 };
function present(window) {
  if (visible) window.show();
  else {
    window.setPosition(offScreen.x, offScreen.y);
    window.showInactive();
  }
}
function createWindow(partition, { width, height, shown }) {
  prepare(partition);
  const window = new BrowserWindow({
    width,
    height,
    ...(visible ? {} : { ...offScreen, skipTaskbar: true }),
    minWidth: 380,
    minHeight: 560,
    backgroundColor: windowColours().color,
    title: partition === 'launcher' ? 'CC Desk Tunnel' : titled(),
    // The page draws the title bar; the system adds only its window buttons: over the bar's right end on
    // Windows, at its left end on macOS, where the page leaves them room (see `.titlebar` in style.css).
    titleBarStyle: 'hidden',
    titleBarOverlay: { ...windowColours(), height: 40 },
    trafficLightPosition: { x: 14, y: 13 },
    icon: path.join(__dirname, 'icon.png'),
    autoHideMenuBar: true,
    show: shown && visible,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      partition,
      // A hidden window keeps its connection timers at full rate.
      backgroundThrottling: false,
      preload: path.join(__dirname, 'preload.cjs'),
      // Only a build run from the source tree offers the login page's simulation mode.
      additionalArguments: app.isPackaged ? [] : ['--cc-desk-tunnel-dev'],
    },
  });
  if (shown && !visible) present(window);
  // The page has a title of its own, which would replace the connection's name.
  window.on('page-title-updated', (event) => event.preventDefault());
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  // Electron does not provide an editing menu by default. Native roles keep text selection, undo and paste
  // in the focused input, without exposing clipboard reads to the renderer. Elsewhere selected text gets the
  // copy a browser offers, as where a long press by finger is left to the system; the page's own menus
  // cancel the event, and then none is shown here.
  window.webContents.on('context-menu', (_event, params) => {
    if (!params.isEditable) {
      if (params.selectionText)
        Menu.buildFromTemplate([{ role: 'copy', label: t('desktop:menu.copy') }]).popup({ window });
      return;
    }
    Menu.buildFromTemplate([
      { role: 'undo', label: t('desktop:menu.undo'), enabled: params.editFlags.canUndo },
      { role: 'redo', label: t('desktop:menu.redo'), enabled: params.editFlags.canRedo },
      { type: 'separator' },
      { role: 'cut', label: t('desktop:menu.cut'), enabled: params.editFlags.canCut },
      { role: 'copy', label: t('desktop:menu.copy'), enabled: params.editFlags.canCopy },
      { role: 'paste', label: t('desktop:menu.paste'), enabled: params.editFlags.canPaste },
      { role: 'selectAll', label: t('desktop:menu.selectAll') },
    ]).popup({ window });
  });
  window.webContents.on('will-navigate', (event) => event.preventDefault());
  window.loadFile(path.join(__dirname, '../dist/index.html'));
  return window;
}

let controlServer = null;
let activeTray = null;
// The connection's window has connected: it is shown, the sign-in window closes, and the process is the
// connection's, with its control pipe, its tray icon and its log.
function enter() {
  entered = true;
  const window = mainWindow;
  log(`Client ${app.getVersion()} signed in as connection ${connectionId}.`);
  void clearPastedPictures();
  void clearCopiedFiles();
  controlServer?.close();
  controlServer = connections.listen(base, connectionId, {
    // Brought to the front although another process asked: the system lets a window in front take the focus.
    show: () => {
      showWindow();
      mainWindow?.setAlwaysOnTop(true);
      mainWindow?.setAlwaysOnTop(false);
    },
    // An upgrade asks this of the other connections and is not held up by their sessions, only by services.
    quit: () => void confirmAndQuit(shownWindow(), {}),
  });
  takeShared();
  present(window);
  launcherWindow?.close();
  attend(window);
}
function attend(window) {
  // Long tasks keep running with the window closed: closing hides it, and the tray icon brings it back or quits.
  const closeToTray = () => readComputer().closeToTray !== false;
  activeTray?.destroy();
  // The macOS menu bar takes a small shape in one colour, which it tints itself for light and dark.
  const tray = new Tray(
    process.platform === 'darwin'
      ? require('./tray-icon.cjs').terminalTemplate(nativeImage)
      : nativeImage
          .createFromPath(path.join(__dirname, 'icon.png'))
          .resize({ width: 32, height: 32 }),
  );
  activeTray = tray;
  const buildMenu = () =>
    tray.setContextMenu(
      Menu.buildFromTemplate([
        // Each connection's icon is its own window's: it neither opens nor quits the others.
        { label: t('desktop:tray.show'), click: showWindow },
        { label: t('desktop:tray.newLogin'), click: () => launch(null) },
        {
          label: t('desktop:tray.stayInBackground'),
          type: 'checkbox',
          checked: closeToTray(),
          click: (item) => {
            writeComputer({ closeToTray: item.checked });
            buildMenu();
          },
        },
        { type: 'separator' },
        { label: t('desktop:tray.quit'), click: () => void confirmAndQuit() },
      ]),
    );
  tray.on('click', showWindow);
  renamed = () => {
    window.setTitle(titled());
    tray.setToolTip(titled());
    buildMenu();
  };
  renamed();
  refreshTray = buildMenu;
  window.on('close', (event) => {
    if (quitting || !closeToTray()) {
      if (!quitConfirmed && endedByQuitting().length) {
        event.preventDefault();
        void confirmAndQuit(window);
        return;
      }
      closing = true;
      return;
    }
    event.preventDefault();
    window.hide();
    if (!readComputer().trayHintShown) {
      writeComputer({ trayHintShown: true });
      // Balloons are a thing of the Windows tray.
      if (process.platform === 'win32')
        tray.displayBalloon({
          title: t('desktop:tray.backgroundTitle'),
          content: t('desktop:tray.backgroundBody'),
        });
    }
  });
}
function openLauncherWindow(bounds = undefined) {
  const window = createWindow('launcher', { width: 460, height: 680, shown: true });
  launcherWindow = window;
  if (bounds && ['x', 'y', 'width', 'height'].every((key) => Number.isInteger(bounds[key])))
    window.setBounds(visible ? bounds : { ...bounds, ...offScreen });
  // Closed before its connection's window was shown, the sign-in window takes the process with it.
  window.on('closed', () => {
    if (launcherWindow === window) launcherWindow = null;
    if (!entered) app.quit();
  });
  return window;
}

app.whenReady().then(async () => {
  if (exporting !== undefined) return exportSaved();
  if (leaving) return;
  updater.onAppReady?.();
  // Started for a connection whose window is open, the program shows that window and goes.
  if (
    requested.id !== null &&
    connections.running(base, requested.id) &&
    (await connections.tell(base, requested.id, 'show'))
  )
    return app.exit(0);
  words = await import(pathToFileURL(path.join(__dirname, 'proxy-bridge.mjs')).href);
  followLanguage(seen.prefs && JSON.parse(seen.prefs));
  log(`Client ${app.getVersion()} started.`);
  for (const problem of startProblems) log(`Profile upkeep failed: ${problem.message}`);
  // On macOS and Linux the ccdt this client carries becomes the user's ccdt (see linkCcdt); the Windows installer
  // puts it on the PATH instead.
  if (app.isPackaged && process.platform !== 'win32')
    import(pathToFileURL(path.join(__dirname, 'ccdt.mjs')).href)
      .then(({ linkCcdt }) => {
        const result = linkCcdt({
          own: ownCcdt(),
          application: path.resolve(process.resourcesPath, '..', '..'),
        });
        log(
          result.linked
            ? `ccdt command: ${result.path}`
            : `ccdt command not linked (${result.reason}${result.path ? `: ${result.path}` : ''})`,
        );
      })
      .catch((error) => log(`ccdt command not linked: ${error.message}`));
  setInterval(takeShared, 2000);
  // A system that shuts down is not held up by a question (macOS and Linux; Windows ends the program without asking it).
  powerMonitor.on('shutdown', () => (quitConfirmed = true));
  applicationMenu();
  session.defaultSession.setPermissionRequestHandler((_contents, _permission, callback) =>
    callback(false),
  );
  // A sign-in window is the size of its form; one that takes over from another is where that one was.
  openLauncherWindow(asked?.bounds);
  // Says why an update that did not finish was rolled back; the window goes on meanwhile.
  void updater.onWindowReady?.();
});
let quitting = false;
let exiting = false;
let quitConfirmed = false;
let confirmingQuit = null;
// The connection's window is closing: its page, which goes with it, has not signed out.
let closing = false;
// What the page last said of the sessions that quitting ends.
let sessionsEnding = {};
// What quitting ends, a line for each kind; nothing to ask about where there is none.
function endedByQuitting({ working, waiting } = sessionsEnding) {
  const services = bgManager?.runningCount() ?? 0;
  return [
    services > 0 && t('desktop:bg.quitQuestion', { count: services }),
    working > 0 && t('desktop:bg.quitWorking', { count: working }),
    waiting > 0 && t('desktop:bg.quitWaiting', { count: waiting }),
  ].filter(Boolean);
}
async function allowQuit(
  parentWindow = shownWindow(),
  confirmLabel = t('desktop:bg.quitConfirm'),
  sessions = sessionsEnding,
) {
  const ended = endedByQuitting(sessions);
  if (quitConfirmed || !ended.length) return true;
  if (confirmingQuit) return confirmingQuit;
  confirmingQuit = (async () => {
    const targetWindow =
      parentWindow && !parentWindow.isDestroyed() && parentWindow.isVisible()
        ? parentWindow
        : undefined;
    const options = {
      type: 'warning',
      buttons: [confirmLabel, t('common:cancel')],
      defaultId: 0,
      cancelId: 1,
      noLink: true,
      message: ended.join('\n'),
    };
    const { response } = targetWindow
      ? await dialog.showMessageBox(targetWindow, options)
      : await dialog.showMessageBox(options);
    if (response === 0) {
      quitConfirmed = true;
      return true;
    }
    return false;
  })().finally(() => {
    confirmingQuit = null;
  });
  return confirmingQuit;
}
async function confirmAndQuit(parentWindow = shownWindow(), sessions = sessionsEnding) {
  if (await allowQuit(parentWindow, undefined, sessions)) {
    quitConfirmed = true;
    app.quit();
    return true;
  }
  return false;
}
app.on('before-quit', (event) => {
  if (!quitConfirmed && endedByQuitting().length) {
    event.preventDefault();
    void confirmAndQuit();
    return;
  }
  quitting = true;
  controlServer?.close();
  controlServer = null;
  if (connectionId) connections.mark(base, connectionId, false);
  mcpIpcController?.dispose();
  if (exiting || (!bridge && !mcpLease && !bgManager)) return;
  event.preventDefault();
  exiting = true;
  Promise.resolve(bridge?.close())
    .catch(() => {})
    .then(() => releaseMcpHub())
    .catch(() => {})
    .then(() => closeBgManager())
    .catch(() => {})
    .finally(() => app.quit());
});
app.on('window-all-closed', () => app.quit());
app.on('quit', () => {
  if (connectionId) connections.mark(base, connectionId, false);
});
