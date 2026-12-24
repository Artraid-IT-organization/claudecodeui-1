import { statfs } from 'node:fs/promises';
import path from 'node:path';
import { diskFull, journalBroken, MiB } from '../../shared/storage-status.js';

export async function freeSpace(directory: string) {
  const { bavail, bsize } = await statfs(directory);
  return Math.max(0, bavail * bsize);
}

export async function journalError(file: string) {
  const available = await freeSpace(path.dirname(file)).catch(() => null);
  if (available === 0) return diskFull;
  if (available !== null && available < 64 * MiB) {
    return journalBroken + ' На диске почти нет места.';
  }
  return journalBroken;
}
