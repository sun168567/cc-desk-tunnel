import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';

const { writeFiles, windowsScript, macFileNames } = createRequire(import.meta.url)(
  '../electron/clipboard-files.cjs',
);

test('on Windows the paths reach PowerShell only as Base64 of their JSON, never as its code', () => {
  const paths = ['C:\\工作\\说明 $(Remove-Item x).txt', 'C:\\a\'b"c`d\\图.png'];
  const script = windowsScript(paths);
  for (const path of paths) assert.equal(script.includes(path), false);
  for (const mark of ['$(Remove-Item', "a'b", '`d']) assert.equal(script.includes(mark), false);
  const [, encoded] = /FromBase64String\('([A-Za-z0-9+/=]+)'\)/.exec(script);
  assert.deepEqual(JSON.parse(Buffer.from(encoded, 'base64').toString('utf8')), paths);
  assert.match(script, /SetFileDropList\(\$list\)/);
});

test('on macOS the file names are a property list, its text escaped; elsewhere file addresses', async () => {
  const plist = macFileNames(['/Users/u/a & <b>.txt']).toString();
  assert.match(plist, /<array><string>\/Users\/u\/a &amp; &lt;b&gt;\.txt<\/string><\/array>/);
  const written = [];
  const clipboard = { writeBuffer: (format, buffer) => written.push([format, buffer.toString()]) };
  await writeFiles(['/Users/u/a.txt'], { clipboard, platform: 'darwin' });
  await writeFiles(['/home/u/文件 1.txt', '/home/u/b.txt'], { clipboard, platform: 'linux' });
  await writeFiles([], { clipboard, platform: 'linux' });
  assert.equal(written[0][0], 'NSFilenamesPboardType');
  assert.match(written[0][1], /<string>\/Users\/u\/a\.txt<\/string>/);
  assert.deepEqual(written[1], [
    'text/uri-list',
    'file:///home/u/%E6%96%87%E4%BB%B6%201.txt\r\nfile:///home/u/b.txt',
  ]);
  assert.equal(written.length, 2);
});

test('cut files carry the drop effect "move" a folder window writes for Ctrl+X; copied ones none', () => {
  const cut = windowsScript(['C:\\a.txt'], true);
  assert.match(
    cut,
    /SetData\('Preferred DropEffect', \[IO\.MemoryStream\]::new\(\[byte\[\]\]\(2, 0, 0, 0\)\)\)/,
  );
  assert.match(cut, /SetDataObject\(\$data, \$true\)/);
  assert.doesNotMatch(windowsScript(['C:\\a.txt']), /DropEffect/);
});
