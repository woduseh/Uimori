import { randomUUID } from 'node:crypto';
import { existsSync, renameSync, rmSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { NATIVE_WORK_FORMAT } from '../../core/content-model.js';
import { normalizeLegacyWorkPolicy } from '../../core/native-work-policy-compat.js';
import { initManuscriptSearch } from '../chat/search-schema.js';
import { pruneThemeAssets } from '../library/theme-assets.js';
import { databaseBlobDirs, hydrateDatabaseBlobs } from './blob-store.js';
import { initDatabaseReadIndexes } from './database-performance.js';
import { createCanonicalSchema } from './schema-ddl.js';
import { migrateWorkHistory } from './undo-history.js';
import { markWorkspaceBackupFile } from './workspace-backup.js';

export const DATABASE_SCHEMA_VERSION = 33;
export const MIN_SUPPORTED_SCHEMA_VERSION = 30;
const FORMAT = 'uimori-personal-v1';

const LEGACY_V1_STORY_UI_STYLE_MAP: Readonly<Record<string, string>> = {
  fantasy: 'editorial',
  period: 'editorial',
  romance: 'editorial',
  'blue-archive': 'modern',
  idol: 'modern',
  pop: 'modern',
  horror: 'neon',
};

function hasTable(db: DatabaseSync, table: string): boolean {
  return Boolean(
    db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(table)
  );
}

/**
 * Idempotently strips residual data left by the retired experimental auto-BGM
 * feature (PR #668/#669) so prompt workspace validation and usage reports keep
 * working without data loss.
 */
function cleanupRetiredBgmState(db: DatabaseSync): void {
  if (hasTable(db, 'prompt_workspace')) {
    db.exec(`
      UPDATE prompt_workspace
      SET body = json_remove(body, '$.bgmModel')
      WHERE id = 1 AND json_valid(body) AND json_type(body, '$.bgmModel') IS NOT NULL;
    `);
  }
  if (hasTable(db, 'attempts')) {
    db.exec(`UPDATE attempts SET usage_kind = 'unclassified' WHERE usage_kind = 'bgm';`);
  }
  if (hasTable(db, 'app_metadata')) {
    db.exec(`
      DELETE FROM app_metadata
      WHERE key IN ('bgm-settings', 'bgm-search-cache')
         OR key LIKE 'chat-bgm-state:%';
    `);
  }
  if (hasTable(db, 'credentials')) {
    db.exec(`DELETE FROM credentials WHERE id IN ('bgm:jamendo', 'bgm:youtube');`);
  }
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

function migrateV30ToV31(db: DatabaseSync): void {
  db.exec('PRAGMA legacy_alter_table=ON');
  try {
    if (hasTable(db, 'acp_sessions')) {
      db.exec(`
        DROP INDEX IF EXISTS acp_sessions_scope;
        ALTER TABLE acp_sessions RENAME TO acp_sessions_v30;
        CREATE TABLE acp_sessions(
          id TEXT PRIMARY KEY,
          scope_key TEXT NOT NULL,
          chat_id TEXT REFERENCES chats(id) ON DELETE CASCADE,
          scope TEXT NOT NULL,
          title TEXT NOT NULL,
          model_id TEXT,
          thought_level TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        INSERT INTO acp_sessions(
          id,scope_key,chat_id,scope,title,model_id,thought_level,created_at,updated_at
        )
        SELECT
          id,scope_key,chat_id,scope,title,model_id,thought_level,created_at,updated_at
        FROM acp_sessions_v30;
        DROP TABLE acp_sessions_v30;
        CREATE INDEX acp_sessions_scope ON acp_sessions(chat_id,updated_at DESC);
      `);
    }

    if (hasTable(db, 'narrative_ledger_events')) {
      db.exec(`
        DROP INDEX IF EXISTS narrative_event_source_seq;
        DROP INDEX IF EXISTS narrative_event_root_seq;
        DROP INDEX IF EXISTS narrative_ledger_chat_claim;
        ALTER TABLE narrative_ledger_events RENAME TO narrative_ledger_events_v30;
        CREATE TABLE narrative_ledger_events (
          id TEXT PRIMARY KEY,
          chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
          source_id TEXT,
          source_hash TEXT,
          seq INTEGER NOT NULL,
          kind TEXT NOT NULL CHECK(kind IN ('fact','epistemic','thread')),
          op TEXT NOT NULL CHECK(op IN ('assert','supersede','resolve','retract')),
          claim_id TEXT NOT NULL,
          supersedes_event_id TEXT,
          status TEXT NOT NULL DEFAULT 'confirmed' CHECK(status = 'confirmed'),
          origin TEXT NOT NULL CHECK(origin IN ('author','mcp','reanchored','writer')),
          payload TEXT NOT NULL,
          created_at TEXT NOT NULL,
          FOREIGN KEY(chat_id, source_id) REFERENCES sources(chat_id, id) ON DELETE CASCADE
        );
        INSERT INTO narrative_ledger_events(
          id,chat_id,source_id,source_hash,seq,kind,op,claim_id,supersedes_event_id,status,origin,payload,created_at
        )
        SELECT
          id,chat_id,source_id,source_hash,seq,kind,op,claim_id,supersedes_event_id,'confirmed',
          CASE WHEN origin IN ('author','mcp','reanchored','writer') THEN origin ELSE 'author' END,
          payload,created_at
        FROM narrative_ledger_events_v30;
        DROP TABLE narrative_ledger_events_v30;
        CREATE UNIQUE INDEX narrative_event_source_seq
          ON narrative_ledger_events(chat_id, source_id, seq) WHERE source_id IS NOT NULL;
        CREATE UNIQUE INDEX narrative_event_root_seq
          ON narrative_ledger_events(chat_id, seq) WHERE source_id IS NULL;
        CREATE INDEX narrative_ledger_chat_claim
          ON narrative_ledger_events(chat_id, claim_id, created_at, id);
      `);
    }
  } finally {
    db.exec('PRAGMA legacy_alter_table=OFF');
  }

  // Normalize retired Story UI v1 genre style aliases in chats & themes.
  const updateChatStyle = db.prepare(
    `UPDATE chats
     SET settings = json_set(settings, '$.storyUiStyle', ?)
     WHERE json_valid(settings) AND json_extract(settings, '$.storyUiStyle') = ?`
  );
  const updateThemeStyle = db.prepare(
    `UPDATE versions
     SET body = json_set(body, '$.storyUi.baseStyle', ?)
     WHERE kind = 'theme' AND json_valid(body) AND json_extract(body, '$.storyUi.baseStyle') = ?`
  );
  for (const [legacyStyle, nextStyle] of Object.entries(LEGACY_V1_STORY_UI_STYLE_MAP)) {
    updateChatStyle.run(nextStyle, legacyStyle);
    updateThemeStyle.run(nextStyle, legacyStyle);
  }

  // Strip retired legacy fields from prompt_workspace, profiles, and provider_settings.
  db.exec(`
    UPDATE prompt_workspace
    SET body = json_remove(
      body,
      '$.helperTaskTimeoutMinutes',
      '$.summaryLength',
      '$.modelRoutes.status',
      '$.judgment.pricing'
    )
    WHERE id = 1 AND json_valid(body);

    UPDATE profiles
    SET body = json_remove(body, '$.image', '$.imageTranslation')
    WHERE json_valid(body)
      AND (json_type(body, '$.image') IS NOT NULL OR json_type(body, '$.imageTranslation') IS NOT NULL);

    UPDATE provider_settings
    SET body = json_remove(body, '$.evaluationTools')
    WHERE kind = 'model' AND json_valid(body) AND json_type(body, '$.evaluationTools') IS NOT NULL;
  `);

  // Strip retired autoExtract and restricted scene overrides from chat_turn_frame.
  if (hasTable(db, 'chat_turn_frame')) {
    const rows = db
      .prepare('SELECT chat_id AS chatId, defaults_json AS defaultsJson FROM chat_turn_frame')
      .all() as { chatId: string; defaultsJson: string }[];
    const updateFrame = db.prepare(
      'UPDATE chat_turn_frame SET defaults_json = ? WHERE chat_id = ?'
    );
    for (const row of rows) {
      let parsed: Record<string, unknown>;
      try {
        const candidate = JSON.parse(row.defaultsJson);
        if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) continue;
        parsed = candidate as Record<string, unknown>;
      } catch {
        // Leave non-JSON row untouched.
        continue;
      }
      let changed = false;
      if ('autoExtract' in parsed) {
        delete parsed.autoExtract;
        changed = true;
      }
      if (
        parsed.sceneOverrides &&
        typeof parsed.sceneOverrides === 'object' &&
        !Array.isArray(parsed.sceneOverrides)
      ) {
        const overrides = parsed.sceneOverrides as Record<string, unknown>;
        for (const [sourceId, ov] of Object.entries(overrides)) {
          if (
            ov &&
            typeof ov === 'object' &&
            !Array.isArray(ov) &&
            (ov as { kind?: unknown }).kind === 'restricted'
          ) {
            delete overrides[sourceId];
            changed = true;
          }
        }
        if (Object.keys(overrides).length === 0) {
          delete parsed.sceneOverrides;
          changed = true;
        }
      }
      if (changed) updateFrame.run(JSON.stringify(parsed), row.chatId);
    }
  }

  // Prune completed one-time migration markers from app_metadata.
  db.exec(`
    DELETE FROM app_metadata
    WHERE key IN (
      'ended-run-snapshots-released',
      'completed-execution-inputs-pruned:v1',
      'resource-undo-compressed:v1',
      'migration:native-persona-and-module:v1'
    )
    OR key LIKE 'translation-progress:%';
  `);
}

function migrateV32ToV33(db: DatabaseSync): void {
  // Only fetch the small policy pair. A work can contain megabytes of assets, and
  // unfinished runs can retain a separate copy with an already compiled prompt.
  for (const [table, column, root, filter] of [
    ['versions', 'body', '$', "kind='content'"],
    ['runs', 'snapshot', '$.profile.nativeWork', `snapshot GLOB '*"nativeWork"*'`],
  ] as const) {
    const rows = db
      .prepare(
        `SELECT rowid, json_extract(${column}, '${root}.work.defaultPolicy',
                 '${root}.work.policyInheritance') AS pair
         FROM ${table} WHERE ${filter} AND json_valid(${column})
           AND json_extract(${column}, '${root}.format') = ?
           AND json_type(${column}, '${root}.work.defaultPolicy') = 'object'`
      )
      .all(NATIVE_WORK_FORMAT);
    const patch = db.prepare(
      `UPDATE ${table} SET ${column} = json_patch(${column}, ?) WHERE rowid = ?`
    );
    for (const { rowid, pair } of rows) {
      const [defaultPolicy, policyInheritance] = JSON.parse(String(pair));
      const normalized = normalizeLegacyWorkPolicy({
        defaultPolicy,
        ...(policyInheritance != null ? { policyInheritance } : {}),
      });
      const work = { defaultPolicy: null, policyInheritance: null, ...(normalized as object) };
      const change = table === 'runs' ? { profile: { nativeWork: { work } } } : { work };
      patch.run(JSON.stringify(change), rowid);
    }
  }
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
    cleanupRetiredBgmState(db);
    pruneThemeAssets(db, 'abandoned');
    return;
  }
  if (previous !== 0) {
    createPreMigrationBackup(db, dbPath, previous);
    db.exec('PRAGMA foreign_keys=OFF');
    try {
      db.exec('BEGIN IMMEDIATE');
      if (previous <= 30) migrateV30ToV31(db);
      if (previous <= 31) migrateWorkHistory(db);
      if (previous <= 32) migrateV32ToV33(db);
      initDatabaseReadIndexes(db);
      cleanupRetiredBgmState(db);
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
    // Fresh workspaces start with automatic daily backups enabled (03:00 KST, retain 2).
    // Existing upgraded DBs without this key retain BackupService's legacy off/retain-7 fallback.
    db.prepare('INSERT OR IGNORE INTO app_metadata VALUES(?,?)').run(
      'scheduled-backup-settings',
      JSON.stringify({
        revision: 0,
        enabled: true,
        hour: 3,
        minute: 0,
        retain: 2,
        nextRunAt: null,
      })
    );
    initManuscriptSearch(db);
    initDatabaseReadIndexes(db);
    db.exec(`PRAGMA user_version=${DATABASE_SCHEMA_VERSION}; COMMIT`);
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw error;
  }
}
