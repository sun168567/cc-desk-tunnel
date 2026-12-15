import assert from 'node:assert/strict';
import { test } from 'node:test';
import { codeLink, filesWhere, hostTargets, linkTarget, localPicture } from '../src/links.ts';
import { pictureNote, toolPictures } from '../src/pictures.ts';
import { t } from '../src/i18n.ts';

const windows = { projectPath: 'C:\\Work\\App', here: true, browser: false };
const mac = { projectPath: '/Users/me/app', here: true, browser: false };

test('web addresses open anywhere, other schemes not at all', () => {
  assert.deepEqual(linkTarget('https://example.com/a?b=1', null), {
    kind: 'web',
    url: 'https://example.com/a?b=1',
  });
  assert.equal(linkTarget('mailto:a@b.c', windows).kind, 'web');
  assert.equal(linkTarget('javascript:alert(1)', windows), null);
  assert.equal(linkTarget('ms-msdt:/id', windows), null);
  assert.equal(linkTarget('#section', windows), null);
  // Without a session there is no folder for a path to be in.
  assert.equal(linkTarget('src/a.ts', null), null);
});

test('paths are read as Markdown passed them on, with a line and column at the end', () => {
  // The Markdown parser percent-encodes backslashes, spaces and other letters.
  assert.deepEqual(linkTarget('C:%5Ca%20b%5C%E4%B8%AD%E6%96%87.md', windows), {
    kind: 'path',
    path: 'C:\\a b\\中文.md',
    line: undefined,
    column: undefined,
  });
  assert.deepEqual(linkTarget('C:/x/y.ts:12:3', windows), {
    kind: 'path',
    path: 'C:\\x\\y.ts',
    line: 12,
    column: 3,
  });
  assert.deepEqual(linkTarget('src/a.ts#L12-L20', windows), {
    kind: 'path',
    path: 'C:\\Work\\App\\src\\a.ts',
    line: 12,
    endLine: 20,
    column: undefined,
  });
  assert.deepEqual(linkTarget('src/a.ts:42-50', windows), {
    kind: 'path',
    path: 'C:\\Work\\App\\src\\a.ts',
    line: 42,
    endLine: 50,
    column: undefined,
  });
  assert.deepEqual(linkTarget('src/a.ts:50-42', windows), {
    kind: 'path',
    path: 'C:\\Work\\App\\src\\a.ts',
    line: 42,
    endLine: 50,
    column: undefined,
  });
  assert.equal(linkTarget('./docs/../README.md', windows).path, 'C:\\Work\\App\\README.md');
  assert.equal(linkTarget('file:///C:/a%20b/x.png', windows).path, 'C:\\a b\\x.png');
  assert.equal(linkTarget('../other/x.md', mac).path, '/Users/me/other/x.md');
  assert.equal(linkTarget('file:///Users/me/a%20b.md', mac).path, '/Users/me/a b.md');
  assert.equal(linkTarget('/Users/me/app/src/', mac).path, '/Users/me/app/src/');
  assert.deepEqual(linkTarget('lib/b.py:7', mac), {
    kind: 'path',
    path: '/Users/me/app/lib/b.py',
    line: 7,
    column: undefined,
  });
});

test('a path this window cannot open says why', () => {
  // On a Windows project, a POSIX path is one on the service.
  assert.equal(linkTarget('/data/state/x.txt', windows).reason, 'server');
  assert.equal(linkTarget('C:%5Cx', mac).reason, 'windows');
  assert.equal(linkTarget('file://server/share/a.txt', windows).reason, 'share');
  assert.equal(linkTarget('~/notes.md', windows).reason, 'partial');
  assert.equal(linkTarget('src/a.ts', { ...windows, here: false }).reason, 'away');
  assert.equal(
    linkTarget('src/a.ts', { ...windows, here: false, browser: true }).reason,
    'browser',
  );
  // On a Mac, whether a POSIX path is the service's is for the desktop to find out.
  assert.equal(linkTarget('/data/state/x.txt', mac).kind, 'path');
});

// What a reply writes as code is a link where it can be: a file of this computer once found, and a path of the
// other kind of system than the session's computer's only after a host.
test('a path written as code is a link to be checked here, a link elsewhere, or none', () => {
  assert.equal(codeLink('src/a.ts:12', windows), 'check');
  assert.equal(codeLink('/data/state/x.txt', mac), 'check');
  assert.equal(codeLink('src/a.ts', { ...windows, here: false }), 'link');
  for (const written of ['/mnt/workspace/a.txt', 'device:/mnt/a.txt'])
    assert.equal(codeLink(written, windows), null, written);
  assert.equal(codeLink('C:\\x\\a.ts', mac), null);
  assert.equal(codeLink('server:/srv/app/log.txt', windows), 'link');
});

test('a picture on this computer has an address of its own', () => {
  assert.equal(localPicture('C:\\a b\\x.png'), 'local-image://file/C%3A%5Ca%20b%5Cx.png');
});

test('pictures a tool looked at are taken out of its output', () => {
  const data = 'iVBORw0KGgo=';
  const output = JSON.stringify([
    { type: 'text', text: 'Read 1 image' },
    { type: 'image', source: { type: 'base64', media_type: 'image/png', data } },
  ]);
  assert.deepEqual(toolPictures(output), {
    text: 'Read 1 image',
    pictures: [{ type: 'image/png', data }],
  });
  assert.equal(pictureNote(t, { type: 'image/png', data }), '[图片 image/png · 1 KB]');
  // Anything else is output as it is.
  assert.equal(toolPictures('["image"]'), null);
  assert.equal(toolPictures('plain "image" text'), null);
  assert.equal(
    toolPictures(JSON.stringify([{ type: 'image', source: { type: 'url', url: 'https://x' } }])),
    null,
  );
});

// A click on a path shows it in the file panel among this computer's files, the session's computer's, or the
// service's; one the panel cannot find (a share, a partial path, a path in a browser) is not sent there.
test('a path is looked at in the file panel of the computer it is on, its line kept', () => {
  const away = { projectPath: 'C:\\Work\\App', here: false, browser: false };
  assert.equal(filesWhere(linkTarget('src/a.ts:12', windows)), 'here');
  const there = linkTarget('src/a.ts#L12-L18', away);
  assert.deepEqual(there, {
    kind: 'elsewhere',
    path: 'C:\\Work\\App\\src\\a.ts',
    reason: 'away',
    line: 12,
    endLine: 18,
  });
  assert.equal(filesWhere(there), 'session');
  assert.equal(filesWhere(linkTarget('/data/state/x.txt', windows)), 'server');
  assert.equal(filesWhere(linkTarget('\\\\host\\share\\a.txt', windows)), undefined);
  assert.equal(filesWhere(linkTarget('~/a.txt', windows)), undefined);
  assert.equal(
    filesWhere(
      linkTarget('src/a.ts', { projectPath: 'C:\\Work\\App', here: false, browser: true }),
    ),
    undefined,
  );
  assert.equal(filesWhere(linkTarget('https://example.com', windows)), undefined);
});

// A reply writes a path on another computer, or on the service, after its host as scp does; the host names are
// those the service gives the computers online, and the session's own computer is as if no host were written.
test('a path after its host is on that computer, the service, or none online', () => {
  // Each by the host name the service gave it; the studio has since been named otherwise, and keeps it.
  const devices = [
    {
      id: 'a1000000-0000-4000-8000-000000000000',
      name: 'Laptop',
      host: 'device-laptop',
      platform: 'win32',
    },
    {
      id: 'b2000000-0000-4000-8000-000000000000',
      name: '书房',
      hostname: 'Studio',
      host: 'device-studio',
      platform: 'darwin',
    },
    {
      id: 'c3000000-0000-4000-8000-000000000000',
      name: 'Desk',
      host: 'device-desk',
      platform: 'win32',
    },
    { id: 'f0000000-0000-4000-8000-000000000000', name: 'Server', platform: 'linux', server: true },
  ];
  const [laptop, studio, desk] = devices.map((device) => device.id);
  // This window is on Desk; the session is on Laptop.
  const place = {
    projectPath: 'C:\\Work\\App',
    here: false,
    browser: false,
    host: hostTargets(devices, desk, laptop),
  };
  const studioLink = linkTarget('device-studio:/Users/me/notes.md:3', place);
  assert.deepEqual(studioLink, {
    kind: 'elsewhere',
    path: '/Users/me/notes.md',
    reason: 'other',
    line: 3,
    device: { id: studio, name: '书房' },
  });
  assert.deepEqual(filesWhere(studioLink), { device: studio });
  // This window's own computer opens it; scp's /D:/ is the drive's, a shell's host name the computer's.
  assert.deepEqual(linkTarget('device-desk-pwsh:/D:/notes/a.md', place), {
    kind: 'path',
    path: 'D:\\notes\\a.md',
    line: undefined,
    column: undefined,
  });
  // The session's computer, by its name or as `device`, is where a path without a host is.
  for (const written of ['device-laptop:src/a.ts', 'device:src/a.ts', 'src/a.ts'])
    assert.equal(linkTarget(written, place).reason, 'away', written);
  assert.equal(filesWhere(linkTarget('server:/srv/app/log.txt', place)), 'server');
  const gone = linkTarget('device-nas:/volume1/a.txt', place);
  assert.equal(gone.reason, 'offline');
  assert.equal(filesWhere(gone), undefined);
  assert.equal(linkTarget('device-studio:notes.md', place).reason, 'partial');
});
