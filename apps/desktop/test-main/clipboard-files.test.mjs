import assert from 'node:assert/strict';
import test from 'node:test';
import { writeFiles, stillCopied } from '../electron/clipboard-files.cjs';

// The desktop interaction test also uses Electron's real ClipboardItem constructor.
class Item {
  constructor(data) {
    this.data = data;
    this.types = Object.keys(data);
  }
  async getType(type) {
    return new Blob([this.data[type]]);
  }
}
test('one native file list and a receipt for this cut only', async () => {
  let items = [];
  const clipboard = {
    write: async (value) => {
      items = value;
    },
    read: async () => items,
  };
  const options = { clipboard, ClipboardItem: Item, platform: 'win32' };
  const paths = ['C:\\工作\\a #1.txt', 'C:\\b%.txt'];
  const receipt = await writeFiles(paths, { ...options, cut: true });
  assert.equal(items.length, 1);
  assert.equal(
    items[0].data['text/uri-list'],
    'file:///C:/%E5%B7%A5%E4%BD%9C/a%20%231.txt\r\nfile:///C:/b%25.txt',
  );
  const effect = 'electron application/osclipboard;format="Preferred DropEffect"';
  assert.deepEqual([...new Uint8Array(await items[0].data[effect].arrayBuffer())], [2, 0, 0, 0]);
  assert.ok(await stillCopied(clipboard, receipt));
  await writeFiles(paths, options);
  assert.ok(!items[0].types.includes(effect));
  assert.equal(await stillCopied(clipboard, receipt), false);
});
test('macOS and Linux use the Electron file-list API', async () => {
  for (const platform of ['darwin', 'linux']) {
    let written;
    await writeFiles(['/a b', '/c'], {
      platform,
      ClipboardItem: Item,
      clipboard: {
        write: async (items) => {
          written = items;
        },
      },
    });
    assert.equal(written[0].data['text/uri-list'], 'file:///a%20b\r\nfile:///c');
  }
});
