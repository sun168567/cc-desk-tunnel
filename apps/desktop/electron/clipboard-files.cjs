// Files put on the system clipboard as files, so that a paste in a folder window, a chat program or this window's
// message box takes the files themselves. Electron writes text, pictures and formats of its own; the list of files
// each system pastes from is written here: on Windows by PowerShell, through the DataObject of .NET (the same
// clipboard formats a folder window writes); on macOS as the pasteboard's file names; elsewhere as a list of file
// addresses.
const { spawn } = require('node:child_process');
const { pathToFileURL } = require('node:url');

// The script that puts the files on the clipboard; the paths come in as Base64 of their JSON, so that no path is
// ever read as PowerShell. Cut files carry the drop effect "move" a folder window writes for Ctrl+X, so that a
// paste there moves them.
function windowsScript(paths, cut = false) {
  const list = Buffer.from(JSON.stringify(paths), 'utf8').toString('base64');
  return [
    "$ErrorActionPreference = 'Stop'",
    'Add-Type -AssemblyName System.Windows.Forms',
    `$paths = @([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${list}')) | ConvertFrom-Json)`,
    '$list = [Collections.Specialized.StringCollection]::new()',
    'foreach ($item in $paths) { [void]$list.Add($item) }',
    ...(cut
      ? [
          '$data = [Windows.Forms.DataObject]::new()',
          '$data.SetFileDropList($list)',
          "$data.SetData('Preferred DropEffect', [IO.MemoryStream]::new([byte[]](2, 0, 0, 0)))",
          '[Windows.Forms.Clipboard]::SetDataObject($data, $true)',
        ]
      : ['[Windows.Forms.Clipboard]::SetFileDropList($list)']),
    '',
  ].join('\n');
}

function runWindows(paths, powershell, cut) {
  return new Promise((resolve, reject) => {
    const child = spawn(powershell, ['-NoProfile', '-NonInteractive', '-STA', '-Command', '-'], {
      windowsHide: true,
      stdio: ['pipe', 'ignore', 'pipe'],
    });
    let error = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => (error += chunk));
    child.on('error', reject);
    child.on('exit', (code) =>
      code === 0 ? resolve() : reject(new Error(error.trim() || `PowerShell exited with ${code}`)),
    );
    child.stdin.end(windowsScript(paths, cut));
  });
}

const escapeXml = (text) =>
  text.replace(
    /[&<>"]/g,
    (mark) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[mark],
  );
function macFileNames(paths) {
  return Buffer.from(
    '<?xml version="1.0" encoding="UTF-8"?>\n' +
      '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n' +
      `<plist version="1.0"><array>${paths.map((item) => `<string>${escapeXml(item)}</string>`).join('')}</array></plist>`,
  );
}

async function writeFiles(
  paths,
  { clipboard, platform = process.platform, powershell, cut = false },
) {
  if (!paths.length) return;
  if (platform === 'win32') return runWindows(paths, powershell, cut);
  if (platform === 'darwin')
    return clipboard.writeBuffer('NSFilenamesPboardType', macFileNames(paths));
  clipboard.writeBuffer(
    'text/uri-list',
    Buffer.from(paths.map((item) => pathToFileURL(item, { windows: false }).href).join('\r\n')),
  );
}

module.exports = { writeFiles, windowsScript, macFileNames };
