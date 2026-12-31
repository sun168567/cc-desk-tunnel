import { execFile } from 'node:child_process';
import { extname, isAbsolute } from 'node:path';
import { t } from './i18n.mjs';
import {
  IMAGE_EXTENSIONS,
  IMAGE_TYPES,
  PASTED_LIMIT,
  clearPastedImages,
  quotePastedPath,
  writePasted,
} from './pasted.mjs';

const TEXT_MAX_BUFFER = 32 << 20;
const BINARY_MAX_BUFFER = PASTED_LIMIT + 1024;
const CLIPBOARD_TIMEOUT_MS = 5000;
const LINUX_MIMES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'];

// Extended key sequence as kitty keyboard protocol (CSI u) and xterm modifyOtherKeys send it.
const extended =
  /^\x1b\[(?:(\d+)(?::[\d:]*)?(?:;(\d+)(?::([123]))?)?(?:;[\d:]*)?u|27;(\d+);(\d+)~)$/;

// Matches standalone Ctrl+V or Alt+V (the shortcuts native Claude Code uses to paste clipboard images on macOS/Linux
// and Windows respectively), in plain encoding as well as kitty keyboard protocol and xterm modifyOtherKeys.
export function isPasteImageKey(chunk) {
  if (chunk === '\x16' || chunk === '\x1bv' || chunk === '\x1bV') return true;
  const found = extended.exec(chunk);
  if (!found || found[3] === '3') return false;
  const code = Number(found[1] ?? found[5]);
  if (code !== 118 && code !== 86) return false;
  const modifiers = (Number(found[2] ?? found[4] ?? 1) - 1) & 15;
  return modifiers === 4 || modifiers === 2;
}

const runAsync = (file, args, options = {}) =>
  new Promise((resolve, reject) => {
    execFile(
      file,
      args,
      { windowsHide: true, timeout: CLIPBOARD_TIMEOUT_MS, ...options },
      (error, stdout) => (error ? reject(error) : resolve(stdout)),
    );
  });

export const WINDOWS_SCRIPT = [
  '$ErrorActionPreference = "Stop"',
  '[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)',
  'Add-Type -AssemblyName System.Windows.Forms, System.Drawing',
  'if ([System.Windows.Forms.Clipboard]::ContainsImage()) {',
  '  $img = [System.Windows.Forms.Clipboard]::GetImage()',
  '  if ($img) {',
  '    $ms = New-Object System.IO.MemoryStream',
  '    try {',
  '      $img.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)',
  `      if ($ms.Length -gt ${PASTED_LIMIT}) { [Console]::Out.Write("TOO_LARGE") } else { [Console]::Out.Write("PNG:" + [Convert]::ToBase64String($ms.ToArray())) }`,
  '    } finally { $ms.Dispose(); $img.Dispose() }',
  '  }',
  '} elseif ([System.Windows.Forms.Clipboard]::ContainsFileDropList()) {',
  '  $files = @([System.Windows.Forms.Clipboard]::GetFileDropList() | Where-Object { Test-Path -LiteralPath $_ -PathType Leaf })',
  '  if ($files.Count -gt 0) { [Console]::Out.Write("FILES:" + (ConvertTo-Json -InputObject $files -Compress)) }',
  '}',
].join('\n');
// Passed via -EncodedCommand (UTF-16LE base64) so Windows command-line quoting rules never strip double quotes inside
// the PowerShell script, and lines are joined with newlines so `; else` syntax errors cannot occur.
const WINDOWS_ARGS = [
  '-NoLogo',
  '-NoProfile',
  '-NonInteractive',
  '-STA',
  '-EncodedCommand',
  Buffer.from(WINDOWS_SCRIPT, 'utf16le').toString('base64'),
];

export const MACOS_SCRIPT = `(() => {
  ObjC.import('AppKit');
  ObjC.import('Foundation');
  const pb = $.NSPasteboard.generalPasteboard;
  const fm = $.NSFileManager.defaultManager;
  const limit = ${PASTED_LIMIT};
  function format(prefix, data) {
    if (!data || data.isNil() || data.length === 0) return '';
    if (data.length > limit) return 'TOO_LARGE';
    return prefix + ':' + ObjC.unwrap(data.base64EncodedStringWithOptions(0));
  }
  // Check file copies before public.tiff: Finder places a TIFF file-icon preview on NSPasteboard alongside
  // NSFilenamesPboardType, so checking TIFF first would paste Finder's icon instead of the copied file(s).
  const files = pb.propertyListForType('NSFilenamesPboardType');
  if (files && !files.isNil()) {
    const list = ObjC.deepUnwrap(files);
    if (Array.isArray(list) && list.length) {
      const regular = list.filter((p) => {
        if (typeof p !== 'string') return false;
        const isDir = Ref();
        return fm.fileExistsAtPathIsDirectory(p, isDir) && !isDir[0];
      });
      return regular.length ? 'FILES:' + JSON.stringify(regular) : '';
    }
  }
  const types = [
    ['public.png', 'PNG'],
    ['public.jpeg', 'JPG'],
    ['com.compuserve.gif', 'GIF'],
    ['org.webmproject.webp', 'WEBP'],
  ];
  for (const [uti, ext] of types) {
    const out = format(ext, pb.dataForType(uti));
    if (out) return out;
  }
  const tiff = pb.dataForType('public.tiff');
  if (tiff && !tiff.isNil()) {
    const rep = $.NSBitmapImageRep.imageRepWithData(tiff);
    if (rep && !rep.isNil()) {
      const png = rep.representationUsingTypeProperties($.NSBitmapImageFileTypePNG, $({}));
      return format('PNG', png);
    }
  }
  return '';
})()`;

const CONTROL_OR_QUOTE = /["\x00-\x1f\x7f-\x9f]/;
const safeImagePaths = (items) => {
  const list = Array.isArray(items) ? items : typeof items === 'string' ? [items] : [];
  return list.filter(
    (item) =>
      typeof item === 'string' &&
      item.length > 0 &&
      isAbsolute(item) &&
      !CONTROL_OR_QUOTE.test(item) &&
      IMAGE_EXTENSIONS.has(extname(item).toLowerCase()),
  );
};

// Parses the tagged text emitted by the Windows and macOS clipboard helpers.
export function parseClipboardOutput(stdout) {
  const text = String(stdout ?? '').trim();
  if (!text) return null;
  if (text === 'TOO_LARGE') throw new Error(t('cli:paste.tooLarge'));
  if (text.startsWith('FILES:')) {
    try {
      const paths = safeImagePaths(JSON.parse(text.slice('FILES:'.length)));
      return paths.length ? { kind: 'files', paths } : null;
    } catch {
      return null;
    }
  }
  const colon = text.indexOf(':');
  if (colon <= 0) return null;
  const extension = text.slice(0, colon).toLowerCase();
  if (!['png', 'jpg', 'gif', 'webp'].includes(extension)) return null;
  const encoded = text.slice(colon + 1).replace(/\s+/g, '');
  if (!encoded) return null;
  const bytes = Buffer.from(encoded, 'base64');
  if (!bytes.length) return null;
  if (bytes.length > PASTED_LIMIT) throw new Error(t('cli:paste.tooLarge'));
  return { kind: 'bytes', bytes, extension };
}

async function readLinuxClipboard(env, run) {
  const wayland = Boolean(env.WAYLAND_DISPLAY);
  const x11 = !wayland && Boolean(env.DISPLAY);
  if (!wayland && !x11) return null;
  let listed;
  try {
    listed = String(
      await run(
        wayland ? 'wl-paste' : 'xclip',
        wayland ? ['--list-types'] : ['-selection', 'clipboard', '-t', 'TARGETS', '-o'],
        { encoding: 'utf8', maxBuffer: 64 * 1024 },
      ),
    );
  } catch {
    return null;
  }
  const offered = new Set(
    listed
      .split(/\r?\n/)
      .map((line) => line.trim().toLowerCase())
      .filter(Boolean),
  );
  const mime = LINUX_MIMES.find((type) => offered.has(type));
  if (!mime) return null;
  try {
    const bytes = await run(
      wayland ? 'wl-paste' : 'xclip',
      wayland ? ['--no-newline', '--type', mime] : ['-selection', 'clipboard', '-t', mime, '-o'],
      { encoding: 'buffer', maxBuffer: BINARY_MAX_BUFFER },
    );
    if (!bytes?.length) return null;
    if (bytes.length > PASTED_LIMIT) throw new Error(t('cli:paste.tooLarge'));
    return { kind: 'bytes', bytes: Buffer.from(bytes), extension: IMAGE_TYPES[mime] };
  } catch (error) {
    if (error?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER')
      throw new Error(t('cli:paste.tooLarge'));
    if (error?.message === t('cli:paste.tooLarge')) throw error;
    return null;
  }
}

// Reads an image from this computer's clipboard without blocking the event loop; returns null when the clipboard holds
// no image or clipboard tools are unavailable.
export async function readClipboardImage({
  platform = process.platform,
  env = process.env,
  run = runAsync,
} = {}) {
  if (platform === 'win32') {
    let stdout;
    try {
      stdout = await run('powershell.exe', WINDOWS_ARGS, {
        encoding: 'utf8',
        maxBuffer: TEXT_MAX_BUFFER,
      });
    } catch {
      return null;
    }
    return parseClipboardOutput(stdout);
  }
  if (platform === 'darwin') {
    let stdout;
    try {
      stdout = await run('osascript', ['-l', 'JavaScript', '-e', MACOS_SCRIPT], {
        encoding: 'utf8',
        maxBuffer: TEXT_MAX_BUFFER,
      });
    } catch {
      return null;
    }
    return parseClipboardOutput(stdout);
  }
  return await readLinuxClipboard(env, run);
}

// Saves a clipboard image to `pastedDir` (with 7-day expiry cleanup) and formats its quoted path(s) for Claude Code.
export async function pasteClipboardImage({
  pastedDir,
  where = '',
  read = readClipboardImage,
  clear = clearPastedImages,
  write = writePasted,
}) {
  const result = await read();
  if (!result) return null;
  if (result.kind === 'files') {
    const paths = safeImagePaths(result.paths);
    if (!paths.length) return null;
    return {
      text: paths.map((file) => quotePastedPath(file, where)).join(' '),
      count: paths.length,
    };
  }
  if (!result.bytes?.length) return null;
  if (result.bytes.length > PASTED_LIMIT) throw new Error(t('cli:paste.tooLarge'));
  clear(pastedDir);
  const file = write(pastedDir, result.bytes, `.${result.extension}`);
  return { text: quotePastedPath(file, where), count: 1 };
}
