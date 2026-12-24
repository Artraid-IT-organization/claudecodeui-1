import assert from 'node:assert/strict';
import { lstat, mkdir, mkdtemp, readFile, readdir, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { gunzipSync, gzipSync } from 'node:zlib';
import Database from 'better-sqlite3';
import { maintainBackups } from '../backup-maintenance.js';

async function fixture(t: TestContext) {
  const root = await mkdtemp(path.join(tmpdir(), 'ship-backups-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = path.join(root, 'backups');
  await mkdir(dir);
  const db = new Database(':memory:');
  db.exec('CREATE TABLE test AS SELECT randomblob(300000) AS data');
  const bytes = db.serialize();
  db.close();
  async function backup(id: number, result = 'ok') {
    const stamp = '20260101-0000' + String(id).padStart(2, '0');
    const audit = path.join(root, 'ship-audit', stamp + '-42');
    await mkdir(audit, { recursive: true });
    await writeFile(path.join(audit, 'result.json'), JSON.stringify({ result }));
    const file = path.join(dir, 'auth-ship-' + stamp + '.db');
    await writeFile(file, bytes);
    await utimes(file, 1, 1);
    return file;
  }
  return { root, dir, bytes, backup };
}

test('compresses a completed release once, with matching bytes and private permissions', async (t) => {
  const { root, bytes, backup } = await fixture(t);
  const file = await backup(1);
  assert.equal((await maintainBackups(root)).compressed, 1);
  await assert.rejects(lstat(file), { code: 'ENOENT' });
  assert.equal((await lstat(file + '.gz')).mode & 0o777, 0o600);
  assert.deepEqual(gunzipSync(await readFile(file + '.gz')), bytes);
  assert.equal((await maintainBackups(root)).compressed, 0);
});

test('preserves unverified, unrelated, recent and colliding backups', async (t) => {
  const { root, dir, bytes, backup } = await fixture(t);
  const bad = await backup(1);
  await writeFile(bad, bytes.subarray(0, -1));
  await utimes(bad, 1, 1);
  const failed = await backup(2, 'failed');
  const collision = await backup(3);
  await writeFile(collision + '.gz', 'existing');
  const recent = await backup(4);
  await utimes(recent, new Date(), new Date());
  const link = await backup(5);
  await rm(link);
  await symlink(failed, link);
  await writeFile(path.join(dir, 'auth.db'), bytes);
  const before = (await readdir(dir)).sort();
  assert.equal((await maintainBackups(root)).compressed, 0);
  assert.deepEqual((await readdir(dir)).sort(), before);
  assert.deepEqual(await readFile(bad), bytes.subarray(0, -1));
  assert.equal(await readFile(collision + '.gz', 'utf8'), 'existing');
});

test('rotation never counts damaged gzip or internally corrupt SQLite among seven protected copies', async (t) => {
  const { root, backup, dir, bytes } = await fixture(t);
  const files: string[] = [];
  for (let i = 1; i <= 10; i++) files.push((await backup(i)) + '.gz');
  const initial = Date.UTC(2026, 0, 2);
  assert.equal((await maintainBackups(root, initial)).compressed, 10);
  await writeFile(files[9], 'damaged');
  const corrupt = Buffer.from(bytes);
  corrupt[100] = 0xff;
  await writeFile(files[8], gzipSync(corrupt));
  for (const file of files) await utimes(file, 1, 1);
  const later = initial + 31 * 86_400_000;
  assert.equal((await maintainBackups(root, initial)).removed, 0);
  assert.equal((await maintainBackups(root, later)).removed, 1);
  assert.deepEqual((await readdir(dir)).sort(), files.slice(1).map(file => path.basename(file)));
  assert.equal((await maintainBackups(root, later)).removed, 0);
});
