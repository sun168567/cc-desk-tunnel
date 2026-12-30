import assert from 'node:assert/strict';
import test from 'node:test';

// A window's storage as the module finds it when it loads; each load is a new window.
let windows = 0;
async function windowWith(saved) {
  const items = new Map(Object.entries(saved));
  globalThis.localStorage = {
    getItem: (key) => items.get(key) ?? null,
    setItem: (key, value) => items.set(key, String(value)),
  };
  const layout = await import(`../src/layout.ts?window=${++windows}`);
  return { layout, items };
}

test('a window keeps the panel it had with the shared choices of earlier versions, as its own', async () => {
  const { layout, items } = await windowWith({
    'proxy-prefs': JSON.stringify({
      theme: 'dark',
      filePreview: true,
      filePanel: { open: true, width: 640 },
      elsewhereOpen: true,
    }),
  });
  assert.deepEqual(layout.getLayout(), {
    sidebarWidth: 284,
    filePanel: { open: true, width: 640 },
    elsewhereOpen: true,
    filePreview: true,
  });
  assert.deepEqual(JSON.parse(items.get('proxy-layout')), layout.getLayout());
  // Its own from then on: a change is kept with it, not with the choices.
  layout.setLayout((value) => ({ ...value, filePanel: { ...value.filePanel, open: false } }));
  assert.equal(JSON.parse(items.get('proxy-layout')).filePanel.open, false);
  assert.equal(JSON.parse(items.get('proxy-prefs')).filePanel.open, true);
  layout.openPanel();
  assert.equal(layout.getLayout().filePanel.open, true);
});

test('each connection migrates the preview preference once without losing its own panel width', async () => {
  const { layout, items } = await windowWith({
    'proxy-layout': JSON.stringify({ filePanel: { open: true, width: 744 } }),
    'proxy-prefs': JSON.stringify({ filePreview: true }),
  });
  assert.equal(layout.getLayout().filePreview, true);
  assert.equal(layout.getLayout().filePanel.width, 744);
  layout.setLayout((l) => ({ ...l, filePreview: false }));
  const reopened = await windowWith(Object.fromEntries(items));
  assert.equal(reopened.layout.getLayout().filePreview, false);
});

test('a window with a layout of its own reads that one; odd values fall back to the defaults', async () => {
  const { layout } = await windowWith({
    'proxy-prefs': JSON.stringify({ filePanel: { open: true, width: 900 } }),
    'proxy-layout': JSON.stringify({
      filePanel: { open: false, width: 100 },
      elsewhereOpen: 'yes',
    }),
  });
  assert.deepEqual(layout.getLayout(), {
    sidebarWidth: 284,
    filePanel: { open: false, width: 420 },
    elsewhereOpen: false,
    filePreview: false,
  });
  assert.deepEqual(layout.readLayout({ filePanel: { open: true, width: 9000 } }).filePanel, {
    open: true,
    width: 3000,
  });
  assert.deepEqual((await windowWith({})).layout.getLayout(), {
    sidebarWidth: 284,
    filePanel: { open: false, width: 420 },
    elsewhereOpen: false,
    filePreview: false,
  });
});

test('sidebar widths are rounded and capped, and invalid preferences use the default', async () => {
  const { layout } = await windowWith({});
  const width = (sidebarWidth) => layout.readLayout({ sidebarWidth }).sidebarWidth;
  for (const invalid of [undefined, null, '400', NaN, Infinity, -1, 219.9])
    assert.equal(width(invalid), 284);
  assert.equal(width(220), 220);
  assert.equal(width(399.5), 400);
  assert.equal(width(520), 520);
  assert.equal(width(999), 520);
});

test('an existing proxy-layout without a sidebar width keeps its other choices', async () => {
  const saved = { filePanel: { open: true, width: 612 }, elsewhereOpen: true, filePreview: true };
  const { layout, items } = await windowWith({ 'proxy-layout': JSON.stringify(saved) });
  assert.deepEqual(layout.getLayout(), { ...saved, sidebarWidth: 284 });
  layout.setLayout((value) => ({ ...value, sidebarWidth: 400 }));
  const reopened = await windowWith(Object.fromEntries(items));
  assert.deepEqual(reopened.layout.getLayout(), { ...saved, sidebarWidth: 400 });
});
