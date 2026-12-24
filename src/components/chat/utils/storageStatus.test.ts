import assert from 'node:assert/strict';
import test from 'node:test';
import { CRITICAL_SPACE, LOW_SPACE, MiB, diskFull, diskWarning, storageFailure } from '../../../../shared/storage-status';

test('space alerts distinguish critical, low, normal and invalid readings', () => {
  assert.equal(diskWarning(LOW_SPACE), null);
  assert.equal(diskWarning(LOW_SPACE - 1)?.critical, false);
  assert.equal(diskWarning(CRITICAL_SPACE)?.critical, false);
  assert.equal(diskWarning(CRITICAL_SPACE - 1)?.critical, true);
  assert.match(diskWarning(4 * MiB)!.text, /4 МБ/);
  assert.equal(diskWarning(0)?.critical, true);
  assert.equal(diskWarning(NaN), null);
  assert.equal(diskWarning(-1), null);
});

test('storage errors hide raw details, legacy JSON alone does not imply disk exhaustion', () => {
  assert.equal(storageFailure('ENOSPC: write /private/file', false), diskFull);
  assert.equal(storageFailure('SQLITE_FULL', true), diskFull);
  const legacy = "Expected ',' or '}' after property value in JSON at position 59 (line 1 column 60)";
  assert.match(storageFailure(legacy, true)!, /Codex/);
  assert.equal(storageFailure(legacy, false), null);
  assert.equal(storageFailure('API error', true), null);
});
