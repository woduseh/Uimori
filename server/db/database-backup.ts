import { backup } from 'node:sqlite';
import { createReadStream } from 'node:fs';
import { chmod, readdir, rm, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { Store } from '../store.js';
import { markWorkspaceBackupFile } from './workspace-backup.js';
import { HttpError } from '../request-validation.js';
import {
  databaseBlobDirs,
  estimateExternalizedBlobBytes,
  hasBackupDiskSpace,
  hydrateDatabaseBlobsAsync,
} from './blob-store.js';

const snapshots = new WeakMap<Store, Promise<void>>();
const onDemandLocks = new WeakMap<Store, Promise<void>>();

export async function assertBackupDiskSpace(directory: string, requiredBytes: bigint) {
  if (!(await hasBackupDiskSpace(directory, requiredBytes))) {
    throw Object.assign(new HttpError(507, 'BACKUP_DISK_FULL'), { code: 'ENOSPC' });
  }
}

export function estimateDatabaseBytes(store: Pick<Store, 'db'>, includeExternalBlobs = false) {
  const pages = BigInt(Number(store.db.prepare('PRAGMA page_count').get()!.page_count));
  const pageSize = BigInt(Number(store.db.prepare('PRAGMA page_size').get()!.page_size));
  return pages * pageSize + (includeExternalBlobs ? estimateExternalizedBlobBytes(store.db) : 0n);
}

export async function pruneOrphanBackupTempFiles(dbPath: string, backupDirectory?: string) {
  const targets = [
    { dir: dirname(dbPath), pattern: /\.backup-[0-9a-f-]{36}\.sqlite$/u },
    ...(backupDirectory
      ? [
          {
            dir: backupDirectory,
            pattern: /^(?:\.download-.+-[0-9a-f-]{36}\.sqlite|\.partial-backup-.+)$/u,
          },
        ]
      : []),
  ];
  for (const { dir, pattern } of targets) {
    let entries: string[];
    try {
      entries = await readdir(dir);
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!pattern.test(entry)) continue;
      await rm(join(dir, entry), { recursive: true, force: true }).catch(() => {});
    }
  }
}

export async function createDatabaseSnapshot(store: Store, path: string) {
  const prior = snapshots.get(store) ?? Promise.resolve();
  const current = prior
    .catch(() => {})
    .then(async () => {
      await backup(store.db, path, { rate: 100 });
      markWorkspaceBackupFile(path);
    });
  snapshots.set(store, current);
  try {
    await current;
  } finally {
    if (snapshots.get(store) === current) snapshots.delete(store);
  }
}

export async function databaseBackupStream(store: Store) {
  const releaseBackupRead = store.beginBackupRead();
  const prior = onDemandLocks.get(store) ?? Promise.resolve();
  let releaseLock!: () => void;
  const gate = new Promise<void>((resolve) => {
    releaseLock = resolve;
  });
  onDemandLocks.set(store, gate);
  await prior.catch(() => {});

  const path = `${store.path}.backup-${randomUUID()}.sqlite`;
  const releaseBlobHold = store.holdBlobUnlinks();
  try {
    await assertBackupDiskSpace(dirname(store.path), estimateDatabaseBytes(store, true));
    await createDatabaseSnapshot(store, path);
    await chmod(path, 0o600);
    await hydrateDatabaseBlobsAsync(path, databaseBlobDirs(store.path));
  } catch (error) {
    await unlink(path).catch(() => {});
    releaseBackupRead();
    throw error;
  } finally {
    releaseBlobHold();
    releaseLock();
    if (onDemandLocks.get(store) === gate) onDemandLocks.delete(store);
  }
  const stream = createReadStream(path);
  const cleanup = () => {
    releaseBackupRead();
    void unlink(path).catch(() => {});
  };
  stream.once('close', cleanup);
  stream.once('error', releaseBackupRead);
  return stream;
}
