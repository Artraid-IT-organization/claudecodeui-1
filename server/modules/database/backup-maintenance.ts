import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream, type Stats } from 'node:fs';
import { link, lstat, mkdtemp, open, rm, readFile, readdir, realpath, unlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { createGunzip, createGzip } from 'node:zlib';
import { freeSpace } from '@/shared/storage-status.js';
import { CRITICAL_SPACE } from '../../../shared/storage-status.js';

const DAY = 86_400_000;
const pattern = /^auth-ship-(\d{8}-\d{6})\.db(\.gz)?$/;

async function unchanged(file: string, original: Stats) {
  const stat = await lstat(file);
  return stat.isFile() && stat.ino === original.ino && stat.dev === original.dev &&
    stat.size === original.size && stat.mtimeMs === original.mtimeMs;
}

// Verify the entire gzip stream (including CRC), the SQLite header and file length.
// Compare to the raw backup while streaming. The working database is never opened.
async function inspectArchive(file: string, source?: string, expectedSize?: number) {
  const original = source ? await open(source, 'r') : null;
  const header = Buffer.alloc(100);
  let size = 0;
  try {
    await pipeline(createReadStream(file), createGunzip({ chunkSize: 128 * 1024 }), async (chunks) => {
      for await (const chunk of chunks) {
        if (original) {
          const bytes = Buffer.allocUnsafe(chunk.length);
          let offset = 0;
          while (offset < bytes.length) {
            const { bytesRead } = await original.read(bytes, offset, bytes.length - offset);
            if (!bytesRead) throw new Error('Unexpected end of backup');
            offset += bytesRead;
          }
          if (!bytes.equals(chunk)) throw new Error('Backup differs');
        }
        if (size < header.length) chunk.copy(header, size, 0, header.length - size);
        size += chunk.length;
      }
    });
  } finally {
    await original?.close();
  }
  if (expectedSize !== undefined && size !== expectedSize) throw new Error('Incomplete backup');
  const pageSize = header.readUInt16BE(16) === 1 ? 65536 : header.readUInt16BE(16);
  if (header.toString('latin1', 0, 16) !== 'SQLite format 3\0' || pageSize < 512 ||
      (pageSize & (pageSize - 1)) !== 0 || size !== pageSize * header.readUInt32BE(28)) {
    throw new Error('Invalid backup');
  }
  return size;
}

// Only when an archive can expire, restore the protected copies one at a time.
// Run SQLite off the event loop and fail closed on insufficient space or timeout.
async function checkRestorable(file: string, size: number) {
  const directory = path.dirname(file);
  if (await freeSpace(directory) < size + CRITICAL_SPACE) throw new Error('Low space');
  const scratch = await mkdtemp(path.join(directory, '.restore-check-'));
  const copy = path.join(scratch, 'copy.db');
  try {
    await pipeline(createReadStream(file), createGunzip(), createWriteStream(copy, { flags: 'wx', mode: 0o600 }));
    if ((await lstat(copy)).size !== size) throw new Error('Backup changed');
    await promisify(execFile)(process.execPath, ['-e', `
      const db = require('better-sqlite3')(process.argv[1], { readonly: true, fileMustExist: true });
      try {
        if (db.pragma('integrity_check', { simple: true }) !== 'ok') process.exitCode = 1;
      } finally {
        db.close();
      }
    `, copy], { timeout: 120_000 });
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

async function compress(file: string, original: Stats) {
  const directory = path.dirname(file);
  if (await freeSpace(directory) < original.size + CRITICAL_SPACE) throw new Error('Low space');
  const target = file + '.gz';
  const temp = target + '.' + randomUUID() + '.part';
  try {
    const input = createReadStream(file);
    await pipeline(input, createGzip({ level: 3 }), createWriteStream(temp, { flags: 'wx', mode: 0o600 }));
    const handle = await open(temp, 'r');
    try { await handle.sync(); } finally { await handle.close(); }
    await inspectArchive(temp, file, original.size);
    if (!await unchanged(file, original)) {
      throw new Error('Backup changed');
    }
    // Publish without overwriting an existing archive, then durably commit the
    // directory entry before removing the verified source.
    await link(temp, target);
    const dir = await open(directory, 'r');
    try { await dir.sync(); } finally { await dir.close(); }
    if (await unchanged(file, original)) await unlink(file);
  } finally {
    await unlink(temp).catch(() => {});
  }
}

async function successfulReleases(root: string) {
  const audit = path.join(root, 'ship-audit');
  const complete = new Set<string>();
  const entries = await readdir(audit, { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isDirectory() || !/^\d{8}-\d{6}-\d+$/.test(entry.name)) continue;
    try {
      const result = JSON.parse(await readFile(path.join(audit, entry.name, 'result.json'), 'utf8'));
      if (result?.result === 'ok') complete.add(entry.name.slice(0, 15));
    } catch { /* No completed audit, no maintenance. */ }
  }
  return complete;
}

const retention = { days: 30, keep: 7 };

export async function maintainBackups(root: string, now = Date.now()) {
  const dir = path.join(root, 'backups');
  if (await realpath(dir) !== dir) throw new Error('Unexpected backup path');
  const completed = await successfulReleases(root);
  const names = (await readdir(dir)).filter((name) => pattern.test(name)).sort().reverse();
  const report = { compressed: 0, removed: 0, skipped: 0 };
  for (const name of names) {
    const match = pattern.exec(name)!;
    if (!completed.has(match[1]) || match[2]) continue;
    const file = path.join(dir, name);
    try {
      const stat = await lstat(file);
      if (!stat.isFile() || stat.nlink !== 1 || now - stat.mtimeMs < 60_000 || names.includes(name + '.gz')) continue;
      await compress(file, stat);
      report.compressed++;
    } catch { report.skipped++; }
  }
  // Only count distinct, completed, regular gzip backups. Never expire a file
  // while its original still exists or based solely on a copied file's mtime.
  const archives = names.filter((name) => {
    const match = pattern.exec(name)!;
    return match[2] && completed.has(match[1]) && !names.includes(name.slice(0, -3));
  });
  const expiry = now - retention.days * DAY;
  const cutoff = new Date(expiry).toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
  if (!archives[retention.keep] || archives[retention.keep].slice(10, 25) >= cutoff) return report;
  const protectedFiles = new Map<string, Stats>();
  for (const name of archives) {
    const file = path.join(dir, name);
    try {
      const stat = await lstat(file);
      if (!stat.isFile() || stat.nlink !== 1) continue;
      const expired = name.slice(10, 25) < cutoff && stat.mtimeMs < expiry;
      if (!expired && protectedFiles.size >= retention.keep) continue;
      const size = await inspectArchive(file);
      if (protectedFiles.size < retention.keep) await checkRestorable(file, size);
      if (!await unchanged(file, stat)) continue;
      if (protectedFiles.size < retention.keep) {
        protectedFiles.set(file, stat);
        continue;
      }
      if (!expired) continue;
      for (const [saved, snapshot] of protectedFiles) {
        if (!await unchanged(saved, snapshot)) return report;
      }
      if (await unchanged(file, stat)) {
        await unlink(file);
        report.removed++;
      }
    } catch { report.skipped++; }
  }
  return report;
}

export function scheduleBackupMaintenance(database: string) {
  const root = path.join(os.homedir(), 'cc2');
  if (database !== path.join(root, 'data', 'auth.db')) return;
  const run = async () => {
    try {
      const report = await maintainBackups(root);
      console.info('[backup-maintenance]', report);
    } catch {
      console.warn('[backup-maintenance] Проверка копий отложена');
    } finally {
      setTimeout(run, DAY / 4).unref();
    }
  };
  setTimeout(run, 90_000).unref();
}
