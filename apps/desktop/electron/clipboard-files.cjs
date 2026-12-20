// Electron 44 maps text/uri-list to each system's native file list (CF_HDROP on
// Windows). Commit the list and its receipt together, including Explorer's cut
// flag where supported. Never return clipboard contents to the renderer.
const { pathToFileURL } = require('node:url');
const { randomUUID } = require('node:crypto');

const receiptType = 'web application/x-ccdt-file-selection';
const dropEffect = 'electron application/osclipboard;format="Preferred DropEffect"';

async function writeFiles(
  paths,
  { clipboard, ClipboardItem, cut = false, platform = process.platform },
) {
  if (!paths.length) throw new Error('Expected files');
  const receipt = randomUUID();
  const items = {
    'text/uri-list': paths
      .map((file) => pathToFileURL(file, { windows: platform === 'win32' }).href)
      .join('\r\n'),
    [receiptType]: receipt,
  };
  if (cut && platform === 'win32') items[dropEffect] = new Blob([Uint8Array.of(2, 0, 0, 0)]);
  await clipboard.write([new ClipboardItem(items)]);
  return receipt;
}

async function stillCopied(clipboard, receipt) {
  if (typeof receipt !== 'string' || !receipt) return false;
  const items = await clipboard.read();
  for (const item of items) {
    if (
      item.types.includes(receiptType) &&
      item.types.includes('text/uri-list') &&
      (await (await item.getType(receiptType)).text()) === receipt
    )
      return true;
  }
  return false;
}

module.exports = { writeFiles, stillCopied };
