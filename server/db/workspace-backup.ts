import { DatabaseSync } from 'node:sqlite';

// Work pending in a snapshot may already have finished on the original server.
const BACKUP_MARKER = 'workspace-backup';

export function hasWorkspaceBackupMarker(db: DatabaseSync): boolean {
  return !!db.prepare('SELECT 1 FROM app_metadata WHERE key=?').get(BACKUP_MARKER);
}

export function markWorkspaceBackup(db: DatabaseSync): void {
  db.prepare("INSERT OR IGNORE INTO app_metadata(key,value) VALUES(?,'1')").run(BACKUP_MARKER);
}

export function markWorkspaceBackupFile(path: string): void {
  const copy = new DatabaseSync(path);
  try {
    markWorkspaceBackup(copy);
  } finally {
    copy.close();
  }
}

export function consumeWorkspaceBackup(db: DatabaseSync): boolean {
  return db.prepare('DELETE FROM app_metadata WHERE key=?').run(BACKUP_MARKER).changes === 1;
}
