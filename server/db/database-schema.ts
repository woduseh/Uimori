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

export const DATABASE_SCHEMA_VERSION = 30;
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

function hasTable(db: DatabaseSync, table: string): boolean {
  return Boolean(
    db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(table)
  );
}

function mergeSkipped(target: Map<string, number>, additions: Map<string, number>): void {
  for (const [key, count] of additions.entries()) {
    target.set(key, (target.get(key) ?? 0) + count);
  }
}

function migrateV28ToV29(db: DatabaseSync): Map<string, number> {
  const skipped = new Map<string, number>();
  const skip = (reason: string) => skipped.set(reason, (skipped.get(reason) ?? 0) + 1);
  const now = new Date().toISOString();

  db.exec(`
    CREATE TABLE IF NOT EXISTS media_blobs(
      hash TEXT PRIMARY KEY,
      kind TEXT NOT NULL CHECK(kind IN ('audio','font')),
      mime TEXT NOT NULL,
      bytes BLOB,
      byte_length INTEGER NOT NULL,
      created_at TEXT NOT NULL
    );
  `);

  if (hasTable(db, 'chat_variable_outputs')) {
    const varRows = db
      .prepare(
        `SELECT o.source_id AS sourceId, o.body AS body, s.chat_id AS chatId, s.created_at AS createdAt
         FROM chat_variable_outputs o
         LEFT JOIN sources s ON s.id = o.source_id`
      )
      .all() as {
      sourceId: string;
      body: string;
      chatId: string | null;
      createdAt: string | null;
    }[];
    if (varRows.length > 0) {
      const readCheckpoint = db.prepare(
        'SELECT body, updated_at AS updatedAt FROM scene_checkpoints WHERE chat_id=? AND checkpoint_id=?'
      );
      const writeCheckpoint = db.prepare(
        'INSERT OR REPLACE INTO scene_checkpoints(chat_id,checkpoint_id,body,updated_at) VALUES(?,?,?,?)'
      );
      for (const row of varRows) {
        if (!row.chatId) {
          skip('chat_variable_outputs.orphan');
          continue;
        }
        let parsedVar: { revision: number; values: Record<string, string> } | null = null;
        try {
          const raw = JSON.parse(row.body) as {
            revision?: unknown;
            values?: Record<string, unknown>;
          };
          if (
            raw &&
            typeof raw === 'object' &&
            typeof raw.revision === 'number' &&
            Number.isSafeInteger(raw.revision) &&
            raw.revision >= 0 &&
            raw.values &&
            typeof raw.values === 'object' &&
            !Array.isArray(raw.values)
          ) {
            const values: Record<string, string> = {};
            for (const [k, v] of Object.entries(raw.values)) {
              if (typeof v === 'string') values[k] = v;
            }
            parsedVar = { revision: raw.revision, values };
          } else {
            skip('chat_variable_outputs.invalid');
            continue;
          }
        } catch {
          skip('chat_variable_outputs.invalid');
          continue;
        }
        const existing = readCheckpoint.get(row.chatId, row.sourceId) as
          | { body: string; updatedAt: string }
          | undefined;
        if (!existing) {
          const capturedAt = row.createdAt || now;
          writeCheckpoint.run(
            row.chatId,
            row.sourceId,
            JSON.stringify({
              variableState: parsedVar,
              capturedAt,
            }),
            capturedAt
          );
        } else {
          try {
            const parsedExisting = JSON.parse(existing.body) as Record<string, unknown>;
            if (parsedExisting.variableState === undefined) {
              parsedExisting.variableState = parsedVar;
              writeCheckpoint.run(
                row.chatId,
                row.sourceId,
                JSON.stringify(parsedExisting),
                existing.updatedAt || now
              );
            }
          } catch {
            // Leave malformed checkpoint untouched rather than clobbering other fields.
          }
        }
      }
    }
  }

  db.exec(`
    DROP TABLE IF EXISTS chat_variable_journal;
    DROP TABLE IF EXISTS chat_variable_outputs;
  `);

  if (hasTable(db, 'context_heads') && hasTable(db, 'scene_checkpoints')) {
    const contextHeads = db
      .prepare(
        `SELECT h.chat_id AS chatId, h.checkpoint_id AS checkpointId, c.head_revision AS headRevision
         FROM context_heads h
         JOIN chats c ON c.id = h.chat_id
         WHERE h.checkpoint_id IS NOT NULL`
      )
      .all() as { chatId: string; checkpointId: string; headRevision: string | null }[];
    if (contextHeads.length > 0) {
      const readCheckpoint = db.prepare(
        'SELECT body, updated_at AS updatedAt FROM scene_checkpoints WHERE chat_id=? AND checkpoint_id=?'
      );
      const writeCheckpoint = db.prepare(
        'INSERT OR REPLACE INTO scene_checkpoints(chat_id,checkpoint_id,body,updated_at) VALUES(?,?,?,?)'
      );
      for (const head of contextHeads) {
        const key = head.headRevision ?? '__root__';
        const existing = readCheckpoint.get(head.chatId, key) as
          | { body: string; updatedAt: string }
          | undefined;
        if (!existing) {
          writeCheckpoint.run(
            head.chatId,
            key,
            JSON.stringify({
              contextCheckpointId: head.checkpointId,
              capturedAt: now,
            }),
            now
          );
        } else {
          try {
            const parsed = JSON.parse(existing.body) as Record<string, unknown>;
            if (parsed.contextCheckpointId === undefined) {
              parsed.contextCheckpointId = head.checkpointId;
              writeCheckpoint.run(
                head.chatId,
                key,
                JSON.stringify(parsed),
                existing.updatedAt || now
              );
            }
          } catch {}
        }
      }
    }
  }

  const ledgerSchema = db
    .prepare("SELECT sql FROM sqlite_schema WHERE type='table' AND name='narrative_ledger_events'")
    .get() as { sql?: string } | undefined;
  if (ledgerSchema?.sql && !ledgerSchema.sql.includes("'writer'")) {
    db.exec('PRAGMA legacy_alter_table=ON');
    try {
      db.exec(`
        DROP INDEX IF EXISTS narrative_event_source_seq;
        DROP INDEX IF EXISTS narrative_event_root_seq;
        DROP INDEX IF EXISTS narrative_ledger_chat_claim;
        ALTER TABLE narrative_ledger_events RENAME TO narrative_ledger_events_v28;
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
          status TEXT NOT NULL DEFAULT 'confirmed' CHECK(status IN ('confirmed','proposed')),
          origin TEXT NOT NULL CHECK(origin IN ('author','mcp','handover','reanchored','extracted','writer')),
          payload TEXT NOT NULL,
          created_at TEXT NOT NULL,
          FOREIGN KEY(chat_id, source_id) REFERENCES sources(chat_id, id) ON DELETE CASCADE
        );
        INSERT INTO narrative_ledger_events(
          id,chat_id,source_id,source_hash,seq,kind,op,claim_id,supersedes_event_id,status,origin,payload,created_at
        )
        SELECT
          id,chat_id,source_id,source_hash,seq,kind,op,claim_id,supersedes_event_id,status,origin,payload,created_at
        FROM narrative_ledger_events_v28;
        DROP TABLE narrative_ledger_events_v28;
        CREATE UNIQUE INDEX IF NOT EXISTS narrative_event_source_seq
          ON narrative_ledger_events(chat_id, source_id, seq) WHERE source_id IS NOT NULL;
        CREATE UNIQUE INDEX IF NOT EXISTS narrative_event_root_seq
          ON narrative_ledger_events(chat_id, seq) WHERE source_id IS NULL;
        CREATE INDEX IF NOT EXISTS narrative_ledger_chat_claim
          ON narrative_ledger_events(chat_id, claim_id, created_at, id);
      `);
    } finally {
      db.exec('PRAGMA legacy_alter_table=OFF');
    }
  }

  return skipped;
}

function migrateV29ToV30(db: DatabaseSync): Map<string, number> {
  const skipped = new Map<string, number>();
  const addSkipped = (reason: string, count: number) => {
    if (count > 0) skipped.set(reason, (skipped.get(reason) ?? 0) + count);
  };

  db.exec(`
    DROP INDEX IF EXISTS acp_sessions_remote;
    DROP INDEX IF EXISTS acp_session_messages_order;
    DROP TABLE IF EXISTS acp_session_messages;
    DROP TABLE IF EXISTS chat_story_guides;
    DROP TABLE IF EXISTS attachment_blobs;
    DROP TABLE IF EXISTS context_job_attempts;
    DROP INDEX IF EXISTS one_active_context_job;
    DROP TABLE IF EXISTS context_jobs;
    DROP TABLE IF EXISTS context_commands;
    DROP TABLE IF EXISTS context_heads;
    DROP TABLE IF EXISTS context_checkpoints;
  `);

  if (hasTable(db, 'scene_checkpoints')) {
    db.exec(`
      UPDATE scene_checkpoints
      SET body = json_remove(body, '$.contextCheckpointId')
      WHERE json_valid(body) AND json_type(body, '$.contextCheckpointId') IS NOT NULL
    `);
  }

  db.exec('PRAGMA legacy_alter_table=ON');
  try {
    if (hasTable(db, 'acp_sessions')) {
      const removedSessions = Number(
        db.prepare("DELETE FROM acp_sessions WHERE harness <> 'agy'").run().changes
      );
      addSkipped('acp_sessions.retired_harness', removedSessions);
      db.exec(`
        DROP INDEX IF EXISTS acp_sessions_scope;
        ALTER TABLE acp_sessions RENAME TO acp_sessions_v29;
        CREATE TABLE acp_sessions(
          id TEXT PRIMARY KEY,
          scope_key TEXT NOT NULL,
          chat_id TEXT REFERENCES chats(id) ON DELETE CASCADE,
          scope TEXT NOT NULL,
          title TEXT NOT NULL,
          model_id TEXT,
          thought_level TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          harness TEXT NOT NULL DEFAULT 'agy' CHECK(harness = 'agy')
        );
        INSERT INTO acp_sessions(
          id,scope_key,chat_id,scope,title,model_id,thought_level,created_at,updated_at,harness
        )
        SELECT
          id,scope_key,chat_id,scope,title,model_id,thought_level,created_at,updated_at,'agy'
        FROM acp_sessions_v29;
        DROP TABLE acp_sessions_v29;
        CREATE INDEX acp_sessions_scope ON acp_sessions(chat_id,updated_at DESC);
      `);
    }

    if (hasTable(db, 'narrative_entities')) {
      db.exec(`
        DROP INDEX IF EXISTS narrative_entities_content_order;
        ALTER TABLE narrative_entities RENAME TO narrative_entities_v29;
        CREATE TABLE narrative_entities (
          content_kind TEXT NOT NULL DEFAULT 'content' CHECK(content_kind='content'),
          content_id TEXT NOT NULL,
          id TEXT NOT NULL,
          slug TEXT NOT NULL,
          kind TEXT NOT NULL CHECK(length(trim(kind)) > 0),
          name TEXT NOT NULL,
          aliases_json TEXT NOT NULL DEFAULT '[]',
          summary_md TEXT NOT NULL DEFAULT '',
          scene_brief_md TEXT NOT NULL DEFAULT '',
          canon_detail_md TEXT NOT NULL DEFAULT '',
          voice_profile_json TEXT NOT NULL DEFAULT '{}',
          projection_json TEXT NOT NULL DEFAULT '{}',
          sort_order INTEGER NOT NULL DEFAULT 0,
          archived INTEGER NOT NULL DEFAULT 0 CHECK(archived IN (0,1)),
          updated_at TEXT NOT NULL,
          PRIMARY KEY(content_id, id),
          UNIQUE(content_id, slug),
          FOREIGN KEY(content_kind, content_id) REFERENCES versions(kind, id) ON DELETE CASCADE
        );
        INSERT INTO narrative_entities(
          content_kind,content_id,id,slug,kind,name,aliases_json,summary_md,scene_brief_md,
          canon_detail_md,voice_profile_json,projection_json,sort_order,archived,updated_at
        )
        SELECT
          content_kind,content_id,id,slug,kind,name,aliases_json,summary_md,scene_brief_md,
          canon_detail_md,voice_profile_json,projection_json,sort_order,archived,updated_at
        FROM narrative_entities_v29;
        DROP TABLE narrative_entities_v29;
        CREATE INDEX narrative_entities_content_order
          ON narrative_entities(content_id, archived, sort_order, id);
      `);
    }

    if (hasTable(db, 'narrative_voice_seeds')) {
      db.exec(`
        DROP INDEX IF EXISTS narrative_voice_seeds_entity;
        ALTER TABLE narrative_voice_seeds RENAME TO narrative_voice_seeds_v29;
        CREATE TABLE narrative_voice_seeds (
          content_id TEXT NOT NULL,
          id TEXT NOT NULL,
          entity_id TEXT NOT NULL,
          title TEXT NOT NULL DEFAULT '',
          channel TEXT NOT NULL DEFAULT 'dialogue' CHECK(length(trim(channel)) > 0),
          partner_ids_json TEXT NOT NULL DEFAULT '[]',
          situation_tags_json TEXT NOT NULL DEFAULT '[]',
          intent_tags_json TEXT NOT NULL DEFAULT '[]',
          visibility_json TEXT NOT NULL DEFAULT '{"kind":"public"}',
          text_md TEXT NOT NULL,
          priority INTEGER NOT NULL DEFAULT 0,
          updated_at TEXT NOT NULL,
          PRIMARY KEY(content_id, id),
          FOREIGN KEY(content_id, entity_id) REFERENCES narrative_entities(content_id, id) ON DELETE CASCADE
        );
        INSERT INTO narrative_voice_seeds(
          content_id,id,entity_id,title,channel,partner_ids_json,situation_tags_json,
          intent_tags_json,visibility_json,text_md,priority,updated_at
        )
        SELECT
          content_id,id,entity_id,title,channel,partner_ids_json,situation_tags_json,
          intent_tags_json,visibility_json,text_md,priority,updated_at
        FROM narrative_voice_seeds_v29;
        DROP TABLE narrative_voice_seeds_v29;
        CREATE INDEX narrative_voice_seeds_entity
          ON narrative_voice_seeds(content_id, entity_id, priority DESC, id);
      `);
    }

    if (hasTable(db, 'narrative_ledger_events')) {
      const removedProposed = Number(
        db.prepare("DELETE FROM narrative_ledger_events WHERE status <> 'confirmed'").run().changes
      );
      addSkipped('narrative_ledger_events.proposed', removedProposed);
      db.exec(`
        DROP INDEX IF EXISTS narrative_event_source_seq;
        DROP INDEX IF EXISTS narrative_event_root_seq;
        DROP INDEX IF EXISTS narrative_ledger_chat_claim;
        ALTER TABLE narrative_ledger_events RENAME TO narrative_ledger_events_v29;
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
          origin TEXT NOT NULL CHECK(origin IN ('author','mcp','handover','reanchored','extracted','writer')),
          payload TEXT NOT NULL,
          created_at TEXT NOT NULL,
          FOREIGN KEY(chat_id, source_id) REFERENCES sources(chat_id, id) ON DELETE CASCADE
        );
        INSERT INTO narrative_ledger_events(
          id,chat_id,source_id,source_hash,seq,kind,op,claim_id,supersedes_event_id,status,origin,payload,created_at
        )
        SELECT
          id,chat_id,source_id,source_hash,seq,kind,op,claim_id,supersedes_event_id,'confirmed',origin,payload,created_at
        FROM narrative_ledger_events_v29;
        DROP TABLE narrative_ledger_events_v29;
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
    const skipped = new Map<string, number>();
    try {
      db.exec('BEGIN IMMEDIATE');
      if (previous <= 27) mergeSkipped(skipped, migrateV27ToV28(db));
      if (previous <= 28) mergeSkipped(skipped, migrateV28ToV29(db));
      if (previous <= 29) mergeSkipped(skipped, migrateV29ToV30(db));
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
