// Installed in app/launcher. Use the *current* runtime's readers before replacing app/.
import { randomUUID } from 'node:crypto';
import { mkdirSync, realpathSync, renameSync, rmSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  databaseBlobDirs,
  estimateExternalizedBlobBytes,
  hasBackupDiskSpace,
  hydrateDatabaseBlobsAsync,
} from '../dist/server/db/blob-store.js';
import { markWorkspaceBackupFile } from '../dist/server/db/workspace-backup.js';

const app = resolve(import.meta.dirname, '..');
// start-portable.ps1 launches the server from app/, including for relative overrides.
const dbPath = resolve(app, process.env.UIMORI_DB || '../data/uimori.sqlite');
const backups = resolve(app, process.env.UIMORI_BACKUP_DIR || '../backups');

function checkOutsideApp(file) {
  const rel = relative(app, file);
  if (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)) {
    throw new Error(`교체할 app 폴더 안에 작업실이나 백업이 있어요. 폴더 밖으로 옮겨 주세요. ${file}`);
  }
}

async function saveSnapshot(from, to) {
  checkOutsideApp(dbPath);
  checkOutsideApp(backups);
  if (statSync(backups, { throwIfNoEntry: false })) checkOutsideApp(realpathSync(backups));
  const info = statSync(dbPath, { throwIfNoEntry: false });
  if (!info?.size) return;
  checkOutsideApp(realpathSync(dbPath));
  mkdirSync(backups, { recursive: true });
  checkOutsideApp(realpathSync(backups));
  const stamp = new Date().toISOString().replaceAll(':', '-');
  const name = `pre-update-v${from}-to-v${to}-${stamp}-${randomUUID().slice(0, 8)}.sqlite`;
  if (/[\\/]/u.test(name)) throw new Error('앱 버전을 확인할 수 없어요.');
  const output = join(backups, name);
  const partial = `${output}.partial`;
  console.log(`업데이트 전 원고와 첨부 자료를 백업하고 있어요. ${output}`);
  try {
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const bytes = BigInt(info.size) + estimateExternalizedBlobBytes(db);
      if (!(await hasBackupDiskSpace(backups, bytes))) {
        throw new Error('백업 폴더에 작업실과 첨부 자료를 저장할 공간이 부족해요.');
      }
      db.prepare('VACUUM INTO ?').run(partial);
    } finally {
      db.close();
    }
    await hydrateDatabaseBlobsAsync(partial, databaseBlobDirs(dbPath));
    markWorkspaceBackupFile(partial);
    renameSync(partial, output);
  } finally {
    rmSync(partial, { force: true });
  }
}

try {
  await saveSnapshot(process.argv[2], process.argv[3]);
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
