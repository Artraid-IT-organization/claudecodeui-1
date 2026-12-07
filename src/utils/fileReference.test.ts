import assert from 'node:assert/strict';
import test from 'node:test';

import { parseFileReference } from './fileReference';

test('decodes the file path once, preserving literal percent escapes and line coordinates', () => {
  assert.deepEqual(parseFileReference('/project/%D0%92%D1%81%D1%82%D1%80%D0%B5%D1%87%D0%B0%20%2520.md:271:3'), {
    path: '/project/Встреча %20.md', line: 271, column: 3,
  });
  assert.deepEqual(parseFileReference('notes.md:4'), { path: 'notes.md', line: 4 });
  assert.deepEqual(parseFileReference('notes%23draft.md#L5C2'), { path: 'notes#draft.md', line: 5, column: 2 });
});

test('keeps document anchors out of the filesystem path and leaves URLs alone', () => {
  assert.deepEqual(parseFileReference('./docs/notes.md#%D1%80%D0%B0%D0%B7%D0%B4%D0%B5%D0%BB'), {
    path: './docs/notes.md', fragment: 'раздел',
  });
  assert.equal(parseFileReference('https://example.test/docs/notes.md'), null);
  assert.equal(parseFileReference('//example.test/docs/notes.md'), null);
  assert.equal(parseFileReference('#section'), null);
});
