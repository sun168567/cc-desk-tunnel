import assert from 'node:assert/strict';
import { test } from 'node:test';
import { toolPictures } from '../src/pictures.ts';

test('toolPictures parses Claude and MCP image blocks with optional text', () => {
  const output = JSON.stringify([
    { type: 'text', text: 'Screenshot' },
    { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } },
    { type: 'image', source: { type: 'base64', media_type: 'image/webp', data: 'BBBB' } },
  ]);
  assert.deepEqual(toolPictures(output), {
    text: 'Screenshot',
    pictures: [
      { type: 'image/png', data: 'AAAA' },
      { type: 'image/webp', data: 'BBBB' },
    ],
  });
});

test('toolPictures leaves plain text, non-image arrays and unsupported sources untouched', () => {
  assert.equal(toolPictures('plain text'), null);
  assert.equal(toolPictures(JSON.stringify([{ type: 'text', text: 'image' }])), null);
  assert.equal(
    toolPictures(JSON.stringify([{ type: 'image', source: { type: 'url', url: 'https://x' } }])),
    null,
  );
  assert.equal(
    toolPictures(
      JSON.stringify([
        { type: 'image', source: { type: 'base64', media_type: 'image/svg+xml', data: 'AAAA' } },
      ]),
    ),
    null,
  );
});
