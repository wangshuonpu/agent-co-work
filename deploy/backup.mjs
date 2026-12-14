import { DatabaseSync, backup } from 'node:sqlite';
import { chmodSync, linkSync, mkdtempSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

const [, , source, target] = process.argv;
if (!source || !target) throw new Error('用法：node deploy/backup.mjs 源数据库 备份文件');
process.umask(0o077);
const folder = mkdtempSync(join(dirname(resolve(target)), '.cowork-backup-'));
const staging = join(folder, 'snapshot.sqlite');
try {
  const database = new DatabaseSync(source, { readOnly: true });
  try { await backup(database, staging); }
  finally { database.close(); }
  const snapshot = new DatabaseSync(staging);
  try {
    // A portable snapshot must not require WAL sidecars on the target host.
    snapshot.exec('PRAGMA journal_mode=DELETE');
    if (snapshot.prepare('PRAGMA quick_check').get().quick_check !== 'ok') throw new Error('备份完整性检查失败');
  } finally { snapshot.close(); }
  chmodSync(staging, 0o600);
  // Publish only a verified snapshot, without replacing an existing file.
  linkSync(staging, target);
  console.log('已备份到', target);
} finally {
  rmSync(folder, { recursive: true, force: true });
}
