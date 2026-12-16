import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { readBuild, confirmedUpdate } from './appUpdate';

test('only offers a newer, different build confirmed by both responses', () => {
  const current = { file: 'index-current.js', builtAt: 200 };
  const fresh = { file: 'index-next.js', builtAt: 300 };
  const old = { file: 'index-old.js', builtAt: 100 };
  assert.deepEqual(readBuild('<meta name="cc2-built-at" content="300"><script src="/assets/index-next.js"></script>'), fresh);
  assert.equal(readBuild('<script src="/assets/index-old.js"></script>'), null);
  assert.equal(confirmedUpdate(current, fresh, fresh), true);
  for (const candidate of [current, old, { ...current, builtAt: 400 }]) {
    assert.equal(confirmedUpdate(current, candidate, candidate), false);
  }
  for (const second of [null, old, current, { ...fresh, builtAt: 400 }, { ...fresh, file: 'other' }]) {
    assert.equal(confirmedUpdate(current, fresh, second), false);
  }
});

test('service worker reports a stale page without navigating clients', () => {
  const source = readFileSync(new URL('../../public/sw.js', import.meta.url), 'utf8');

  assert.doesNotMatch(source, /client\.navigate\(client\.url\)/);
  assert.doesNotMatch(source, /setInterval\(/);
  assert.match(source, /postMessage\(\{ type: 'sw:stale-page' \}\)/);
});
