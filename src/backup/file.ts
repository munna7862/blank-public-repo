import { closeSync, constants, fstatSync, openSync, readSync, writeFileSync } from 'node:fs';
import type { WorkspaceBackup } from './service.js';

export const MAX_BACKUP_BYTES = 32 * 1024 * 1024;

/** Private, new file only. Never overwrite an existing backup or follow its symlink. */
export function writeBackupFile(path: string, backup: WorkspaceBackup): void {
  const contents = Buffer.from(`${JSON.stringify(backup)}\n`, 'utf8');
  if (contents.length > MAX_BACKUP_BYTES) throw new Error('Backup exceeds 32 MiB.');
  const fd = openSync(path, 'wx', 0o600);
  try {
    writeFileSync(fd, contents);
  } finally {
    closeSync(fd);
  }
}

/** Read a bounded regular file, reject links/special devices and malformed UTF-8. */
export function readBackupFile(path: string): unknown {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_BACKUP_BYTES)
      throw new Error('Backup must be a regular file of at most 32 MiB.');
    const data = Buffer.alloc(Math.min(stat.size + 1, MAX_BACKUP_BYTES + 1));
    let offset = 0;
    while (offset < data.length) {
      const n = readSync(fd, data, offset, data.length - offset, null);
      if (n === 0) break;
      offset += n;
    }
    if (offset !== stat.size) throw new Error('Backup changed during read.');
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(data.subarray(0, offset)));
  } finally {
    closeSync(fd);
  }
}
