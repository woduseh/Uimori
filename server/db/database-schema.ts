import { randomUUID } from 'node:crypto';
import { existsSync, renameSync, rmSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { initManuscriptSearch } from '../chat/search-schema.js';
import { pruneThemeAssets } from '../library/theme-assets.js';
import { databaseBlobDirs, hydrateDatabaseBlobs } from './blob-store.js';
import { initDatabaseReadIndexes } from './database-performance.js';
import { createCanonicalSchema } from './schema-ddl.js';
import { markWorkspaceBackupFile } from './workspace-backup.js';

export const DATABASE_SCHEMA_VERSION = 28;
export const MIN_SUPPORTED_SCHEMA_VERSION = 27;
const FORMAT = 'uimori-personal-v1';

function hasColumn(db: DatabaseSync, table: string, column: string): boolean {
  return db
    .prepare(`PRAGMA table_info(${table})`)
    .all()
    .some((row) => String(row.name) === column);
}

function columnNotNull(db: DatabaseSync, table: string, column: string): boolean {
  const row = db
    .prepare(`PRAGMA table_info(${table})`)
    .all()
    .find((entry) => String(entry.name) === column);
  return Number(row?.notnull ?? 0) === 1;
}

function createPreMigrationBackup(
  db: DatabaseSync,
  dbPath: string | undefined,
  fromVersion: number
): string | null {
  if (!dbPath || dbPath === ':memory:' || !existsSync(dbPath)) return null;
  if (process.env.UIMORI_MAINTENANCE === '1') return null;
  const stamp = new Date().toISOString().replaceAll(/[:.]/g, '-');
  const suffix = `.pre-v${DATABASE_SCHEMA_VERSION}-from-v${fromVersion}-${stamp}-${randomUUID().slice(0, 8)}.sqlite`;
  const configuredDir = process.env.UIMORI_BACKUP_DIR?.trim();
  const backupPath =
    configuredDir && existsSync(configuredDir) && statSync(configuredDir).isDirectory()
      ? join(configuredDir, `${basename(dbPath)}${suffix}`)
      : `${dbPath}${suffix}`;
  const staging = `${backupPath}.partial`;
  try {
    db.exec(`VACUUM INTO '${staging.replaceAll("'", "''")}'`);
    hydrateDatabaseBlobs(staging, databaseBlobDirs(dbPath));
    markWorkspaceBackupFile(staging);
    renameSync(staging, backupPath);
  } catch (error) {
    rmSync(staging, { force: true });
    throw error;
  }
  return backupPath;
}

function migrateV27ToV28(db: DatabaseSync): Map<string, number> {
  const skipped = new Map<string, number>();
  const skip = (reason: string) => skipped.set(reason, (skipped.get(reason) ?? 0) + 1);
  db.exec(`
    CREATE TABLE IF NOT EXISTS image_metadata(
      hash TEXT PRIMARY KEY REFERENCES image_blobs(hash) ON DELETE CASCADE,
      body TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS scene_checkpoints(
      chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
      checkpoint_id TEXT NOT NULL,
      body TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY(chat_id, checkpoint_id)
    );
  `);

  const now = new Date().toISOString();
  const checkpointRows = db
    .prepare("SELECT key,value FROM app_metadata WHERE key LIKE 'scene-checkpoint:%'")
    .all() as { key: string; value: string }[];
  if (checkpointRows.length > 0) {
    const chatExists = db.prepare('SELECT 1 FROM chats WHERE id=?');
    const insertCheckpoint = db.prepare(
      'INSERT OR REPLACE INTO scene_checkpoints(chat_id,checkpoint_id,body,updated_at) VALUES(?,?,?,?)'
    );
    for (const row of checkpointRows) {
      const rest = row.key.slice('scene-checkpoint:'.length);
      const sep = rest.indexOf(':');
      if (sep <= 0 || sep >= rest.length - 1) {
        skip('scene_checkpoints.invalid');
        continue;
      }
      const chatId = rest.slice(0, sep);
      const checkpointId = rest.slice(sep + 1);
      if (!chatExists.get(chatId)) {
        skip('scene_checkpoints.orphan');
        continue;
      }
      let capturedAt = now;
      try {
        const parsed = JSON.parse(row.value) as { capturedAt?: unknown };
        if (typeof parsed?.capturedAt === 'string' && parsed.capturedAt.trim()) {
          capturedAt = parsed.capturedAt;
        }
      } catch {
        skip('scene_checkpoints.invalid');
        continue;
      }
      insertCheckpoint.run(chatId, checkpointId, row.value, capturedAt);
    }
    db.exec("DELETE FROM app_metadata WHERE key LIKE 'scene-checkpoint:%'");
  }

  const imageMetaRows = db
    .prepare("SELECT key,value FROM app_metadata WHERE key LIKE 'image-meta:%'")
    .all() as { key: string; value: string }[];
  if (imageMetaRows.length > 0) {
    const blobExists = db.prepare('SELECT 1 FROM image_blobs WHERE hash=?');
    const insertImageMeta = db.prepare(
      'INSERT OR REPLACE INTO image_metadata(hash,body) VALUES(?,?)'
    );
    for (const row of imageMetaRows) {
      const hash = row.key.slice('image-meta:'.length);
      if (!blobExists.get(hash)) {
        skip('image_metadata.orphan');
        continue;
      }
      insertImageMeta.run(hash, row.value);
    }
    db.exec("DELETE FROM app_metadata WHERE key LIKE 'image-meta:%'");
  }

  if (
    columnNotNull(db, 'sources', 'run_id') ||
    !hasColumn(db, 'sources', 'request_text') ||
    !hasColumn(db, 'sources', 'is_opening')
  ) {
    const hasReq = hasColumn(db, 'sources', 'request_text');
    const hasOpen = hasColumn(db, 'sources', 'is_opening');
    db.exec('PRAGMA legacy_alter_table=ON');
    try {
      db.exec(`
        DROP TRIGGER IF EXISTS search_sources_insert;
        DROP TRIGGER IF EXISTS search_sources_update;
        DROP INDEX IF EXISTS sources_chat_identity;
        DROP INDEX IF EXISTS sources_chat;
        ALTER TABLE sources RENAME TO sources_v27;
        CREATE TABLE sources (
          id TEXT PRIMARY KEY,
          chat_id TEXT NOT NULL REFERENCES chats(id),
          run_id TEXT UNIQUE REFERENCES runs(id),
          parent_revision TEXT REFERENCES sources(id),
          text TEXT NOT NULL,
          hash TEXT NOT NULL,
          created_at TEXT NOT NULL,
          request_text TEXT,
          is_opening INTEGER NOT NULL DEFAULT 0 CHECK(is_opening IN (0,1))
        );
        INSERT INTO sources(id,chat_id,run_id,parent_revision,text,hash,created_at,request_text,is_opening)
          SELECT id,chat_id,run_id,parent_revision,text,hash,created_at,
                 ${hasReq ? 'request_text' : 'NULL'},
                 ${hasOpen ? 'is_opening' : '0'}
          FROM sources_v27;
        DROP TABLE sources_v27;
        CREATE UNIQUE INDEX IF NOT EXISTS sources_chat_identity ON sources(chat_id, id);
      `);
    } finally {
      db.exec('PRAGMA legacy_alter_table=OFF');
    }
    initManuscriptSearch(db);
  }
  return skipped;
}

export class DatabaseSchemaError extends Error {
  readonly code: string;
  readonly version: number;
  constructor(code: string, version: number) {
    super(`${code}:${version}`);
    this.code = code;
    this.version = version;
    this.name = 'DatabaseSchemaError';
  }
}

export function databaseSchemaVersion(db: DatabaseSync): number {
  const version = Number(db.prepare('PRAGMA user_version').get()!.user_version);
  if (version === 0) {
    if (db.prepare("SELECT 1 FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' LIMIT 1").get())
      throw new Error('This is not an empty Uimori database. Choose a new DB path.');
    return 0;
  }
  if (version < MIN_SUPPORTED_SCHEMA_VERSION || version > DATABASE_SCHEMA_VERSION)
    throw new DatabaseSchemaError('DATABASE_VERSION_UNSUPPORTED', version);
  const marker = db
    .prepare("SELECT 1 FROM sqlite_schema WHERE name='app_metadata' AND type='table'")
    .get();
  if (
    !marker ||
    db.prepare("SELECT value FROM app_metadata WHERE key='format'").get()?.value !== FORMAT
  )
    throw new DatabaseSchemaError('DATABASE_FORMAT_MISMATCH', version);
  return version;
}

export function initializeDatabaseSchema(
  db: DatabaseSync,
  initializeFresh: () => void = () => createCanonicalSchema(db),
  dbPath?: string
): void {
  const previous = databaseSchemaVersion(db);
  if (previous === DATABASE_SCHEMA_VERSION) {
    initDatabaseReadIndexes(db);
    pruneThemeAssets(db, 'abandoned');
    return;
  }
  if (previous !== 0) {
    const backupPath = createPreMigrationBackup(db, dbPath, previous);
    db.exec('PRAGMA foreign_keys=OFF');
    let skipped = new Map<string, number>();
    try {
      db.exec('BEGIN IMMEDIATE');
      if (previous <= 27) skipped = migrateV27ToV28(db);
      initDatabaseReadIndexes(db);
      pruneThemeAssets(db, 'abandoned');
      const fkViolations = db.prepare('PRAGMA foreign_key_check').all();
      if (fkViolations.length) {
        throw new Error(`DATABASE_MIGRATION_FOREIGN_KEY_ERROR:${fkViolations.length}`);
      }
      db.exec(`PRAGMA user_version=${DATABASE_SCHEMA_VERSION}; COMMIT`);
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK');
      throw error;
    } finally {
      db.exec('PRAGMA foreign_keys=ON');
    }
    if (skipped.size > 0) {
      const details = [...skipped.entries()].map(([key, count]) => `${key}=${count}`).join(' ');
      process.stderr.write(
        `SCHEMA_MIGRATION_ROWS_SKIPPED from=${previous} to=${DATABASE_SCHEMA_VERSION} backup=${backupPath ?? 'none'} ${details}\n`
      );
    }
    return;
  }
  try {
    db.exec('BEGIN IMMEDIATE');
    initializeFresh();
    db.prepare('INSERT INTO app_metadata VALUES(?,?)').run('format', FORMAT);
    db.prepare('INSERT INTO app_metadata VALUES(?,?)').run(
      'usage-coverage-since',
      new Date().toISOString()
    );
    initManuscriptSearch(db);
    initDatabaseReadIndexes(db);
    db.exec(`PRAGMA user_version=${DATABASE_SCHEMA_VERSION}; COMMIT`);
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw error;
  }
}
