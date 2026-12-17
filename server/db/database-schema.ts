import { randomUUID } from 'node:crypto';
import { existsSync, renameSync, rmSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { moveAgentPermissionsOutOfPromptWorkspace } from '../helper/agent-permissions.js';
import { initDatabaseReadIndexes } from './database-performance.js';
import { markWorkspaceBackupFile } from './workspace-backup.js';
import { initManuscriptSearch, initSearchTrigrams } from '../chat/search-schema.js';
import { pruneThemeAssets, themeAssetHashes } from '../library/theme-assets.js';
import {
  databaseBlobDirs,
  deleteExternalBlobs,
  hydrateDatabaseBlobs,
  writeExternalBlob,
} from './blob-store.js';
import {
  CHAT_VARIABLE_TABLES,
  createCanonicalSchema,
  initHarnessHistory,
  initNarrativeGraphSchema,
  initProviderBatchesSchema,
  initResponseStreamsSchema,
  initV16MigrationTables,
  initV18MigrationTables,
} from './schema-ddl.js';
import { imageDataHashes, queueImageCleanup } from './unused-data.js';
import { buildVersionMetadata } from './version-summary.js';

export const DATABASE_SCHEMA_VERSION = 27;
const MIN_SUPPORTED_SCHEMA_VERSION = 15;
const FORMAT = 'uimori-personal-v1';

type SkipCounter = (step: string, count?: number) => void;

function createSkipCounter() {
  const counts = new Map<string, number>();
  return {
    skipped(step: string, count = 1) {
      if (count > 0) counts.set(step, (counts.get(step) ?? 0) + count);
    },
    entries: () => [...counts].map(([step, count]) => ({ step, count })),
  };
}

function hasTable(db: DatabaseSync, table: string): boolean {
  return !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(table);
}

function hasColumn(db: DatabaseSync, table: string, column: string): boolean {
  return db
    .prepare(`PRAGMA table_info(${table})`)
    .all()
    .some((row) => String(row.name) === column);
}

function rowCount(db: DatabaseSync, table: string, where = '1'): number {
  return Number(db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`).get()!.n);
}

function parsedJson(text: unknown): { value: unknown } | null {
  try {
    return { value: JSON.parse(String(text)) };
  } catch {
    return null;
  }
}

function parsedObject(text: unknown): Record<string, unknown> | null {
  const value = parsedJson(text)?.value;
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function columnNotNull(db: DatabaseSync, table: string, column: string): boolean {
  const row = db
    .prepare(`PRAGMA table_info(${table})`)
    .all()
    .find((entry) => String(entry.name) === column);
  return Number(row?.notnull ?? 0) === 1;
}

function dropHelperChangesInTransaction(
  db: DatabaseSync,
  skipped: SkipCounter,
  removedBlobs: string[]
) {
  if (!hasTable(db, 'helper_changes')) return;
  const baselines = db
    .prepare('SELECT target_id,baseline FROM helper_changes WHERE baseline IS NOT NULL')
    .all()
    .map((row) => ({ target: String(row.target_id), baseline: String(row.baseline) }));
  db.exec('DROP TABLE helper_changes');
  queueImageCleanup(
    db,
    baselines.flatMap((row) => imageDataHashes(row.baseline))
  );
  const themeAssets = baselines.flatMap((row) => {
    if (!row.target.startsWith('theme:')) return [];
    const baseline = parsedJson(row.baseline);
    if (!baseline) skipped('helper_changes.unparseable_theme_baseline');
    return baseline ? themeAssetHashes(baseline.value) : [];
  });
  if (themeAssets.length) removedBlobs.push(...pruneThemeAssets(db, themeAssets));
}

function migrateV16ToV17(db: DatabaseSync, skipped: SkipCounter) {
  if (!hasColumn(db, 'chats', 'forked_from_chat_id')) {
    db.exec('ALTER TABLE chats ADD COLUMN forked_from_chat_id TEXT');
  }
  if (!hasColumn(db, 'chats', 'forked_from_source_id')) {
    db.exec('ALTER TABLE chats ADD COLUMN forked_from_source_id TEXT');
  }
  if (
    db
      .prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='chat_story_guides'")
      .get() &&
    !hasColumn(db, 'chat_story_guides', 'cards')
  ) {
    db.exec('ALTER TABLE chat_story_guides ADD COLUMN cards TEXT');
  }
  const updateFork = db.prepare(
    'UPDATE chats SET forked_from_chat_id=?, forked_from_source_id=? WHERE id=? AND forked_from_chat_id IS NULL'
  );
  for (const row of db
    .prepare("SELECT chat_id, entity_id FROM events WHERE kind='chat.forked' ORDER BY seq")
    .all() as { chat_id: string; entity_id: string }[]) {
    const payload = parsedObject(row.entity_id);
    if (!payload) {
      skipped('events.unparseable_chat_forked');
    } else if (typeof payload.chatId !== 'string' || !payload.chatId.trim()) {
      skipped('events.malformed_chat_forked');
    } else {
      updateFork.run(
        payload.chatId,
        typeof payload.fromRevision === 'string' ? payload.fromRevision : null,
        row.chat_id
      );
    }
  }
}

function externalizeImageBlobs(db: DatabaseSync) {
  if (!hasTable(db, 'image_blobs')) return;
  const needsRebuild =
    columnNotNull(db, 'image_blobs', 'bytes') || !hasColumn(db, 'image_blobs', 'byte_length');
  if (needsRebuild) {
    db.exec(
      'CREATE TABLE image_blobs_v18(hash TEXT PRIMARY KEY,mime TEXT NOT NULL,bytes BLOB,byte_length INTEGER)'
    );
    const hasLength = hasColumn(db, 'image_blobs', 'byte_length');
    const selectSql = hasLength
      ? 'SELECT hash,mime,bytes,byte_length FROM image_blobs'
      : 'SELECT hash,mime,bytes,NULL AS byte_length FROM image_blobs';
    const insert = db.prepare(
      'INSERT INTO image_blobs_v18(hash,mime,bytes,byte_length) VALUES(?,?,?,?)'
    );
    for (const row of db.prepare(selectSql).iterate() as Iterable<{
      hash: string;
      mime: string;
      bytes: Uint8Array | null;
      byte_length: number | null;
    }>) {
      const hash = String(row.hash);
      if (row.bytes != null) {
        const bytes = Buffer.from(row.bytes);
        const externalized = writeExternalBlob(db, hash, bytes);
        insert.run(hash, String(row.mime), externalized ? null : bytes, bytes.byteLength);
      } else {
        insert.run(hash, String(row.mime), null, row.byte_length ?? null);
      }
    }
    db.exec('DROP TABLE image_blobs; ALTER TABLE image_blobs_v18 RENAME TO image_blobs;');
    return;
  }
  const update = db.prepare('UPDATE image_blobs SET bytes=NULL,byte_length=? WHERE hash=?');
  for (const row of db
    .prepare('SELECT hash,bytes FROM image_blobs WHERE bytes IS NOT NULL')
    .iterate() as Iterable<{ hash: string; bytes: Uint8Array }>) {
    const hash = String(row.hash);
    const bytes = Buffer.from(row.bytes);
    if (writeExternalBlob(db, hash, bytes)) {
      update.run(bytes.byteLength, hash);
    }
  }
}

function externalizeThemeAssets(db: DatabaseSync) {
  if (!hasTable(db, 'theme_assets')) return;
  const needsRebuild =
    columnNotNull(db, 'theme_assets', 'bytes') || !hasColumn(db, 'theme_assets', 'byte_length');
  if (needsRebuild) {
    db.exec(`CREATE TABLE theme_assets_v18(
      hash TEXT PRIMARY KEY,
      kind TEXT NOT NULL CHECK(kind IN ('font','image')),
      mime TEXT NOT NULL,
      bytes BLOB,
      byte_length INTEGER,
      created_at TEXT NOT NULL
    )`);
    const hasLength = hasColumn(db, 'theme_assets', 'byte_length');
    const selectSql = hasLength
      ? 'SELECT hash,kind,mime,bytes,byte_length,created_at FROM theme_assets'
      : 'SELECT hash,kind,mime,bytes,NULL AS byte_length,created_at FROM theme_assets';
    const insert = db.prepare(
      'INSERT INTO theme_assets_v18(hash,kind,mime,bytes,byte_length,created_at) VALUES(?,?,?,?,?,?)'
    );
    for (const row of db.prepare(selectSql).iterate() as Iterable<{
      hash: string;
      kind: string;
      mime: string;
      bytes: Uint8Array | null;
      byte_length: number | null;
      created_at: string;
    }>) {
      const hash = String(row.hash);
      if (row.bytes != null) {
        const bytes = Buffer.from(row.bytes);
        const externalized = writeExternalBlob(db, hash, bytes);
        insert.run(
          hash,
          String(row.kind),
          String(row.mime),
          externalized ? null : bytes,
          bytes.byteLength,
          String(row.created_at)
        );
      } else {
        insert.run(
          hash,
          String(row.kind),
          String(row.mime),
          null,
          row.byte_length ?? null,
          String(row.created_at)
        );
      }
    }
    db.exec('DROP TABLE theme_assets; ALTER TABLE theme_assets_v18 RENAME TO theme_assets;');
    return;
  }
  const update = db.prepare('UPDATE theme_assets SET bytes=NULL,byte_length=? WHERE hash=?');
  for (const row of db
    .prepare('SELECT hash,bytes FROM theme_assets WHERE bytes IS NOT NULL')
    .iterate() as Iterable<{ hash: string; bytes: Uint8Array }>) {
    const hash = String(row.hash);
    const bytes = Buffer.from(row.bytes);
    if (writeExternalBlob(db, hash, bytes)) {
      update.run(bytes.byteLength, hash);
    }
  }
}

function externalizeFontAssets(db: DatabaseSync) {
  if (!hasTable(db, 'font_assets')) return;
  const needsRebuild =
    columnNotNull(db, 'font_assets', 'bytes') || !hasColumn(db, 'font_assets', 'byte_length');
  if (needsRebuild) {
    db.exec(
      'CREATE TABLE font_assets_v18(id TEXT PRIMARY KEY,metadata TEXT NOT NULL,bytes BLOB,byte_length INTEGER)'
    );
    const hasLength = hasColumn(db, 'font_assets', 'byte_length');
    const selectSql = hasLength
      ? 'SELECT id,metadata,bytes,byte_length FROM font_assets'
      : 'SELECT id,metadata,bytes,NULL AS byte_length FROM font_assets';
    const insert = db.prepare(
      'INSERT INTO font_assets_v18(id,metadata,bytes,byte_length) VALUES(?,?,?,?)'
    );
    for (const row of db.prepare(selectSql).iterate() as Iterable<{
      id: string;
      metadata: string;
      bytes: Uint8Array | null;
      byte_length: number | null;
    }>) {
      const id = String(row.id);
      if (row.bytes != null) {
        const bytes = Buffer.from(row.bytes);
        const externalized = writeExternalBlob(db, id, bytes);
        insert.run(id, String(row.metadata), externalized ? null : bytes, bytes.byteLength);
      } else {
        insert.run(id, String(row.metadata), null, row.byte_length ?? null);
      }
    }
    db.exec('DROP TABLE font_assets; ALTER TABLE font_assets_v18 RENAME TO font_assets;');
    return;
  }
  const update = db.prepare('UPDATE font_assets SET bytes=NULL,byte_length=? WHERE id=?');
  for (const row of db
    .prepare('SELECT id,bytes FROM font_assets WHERE bytes IS NOT NULL')
    .iterate() as Iterable<{ id: string; bytes: Uint8Array }>) {
    const id = String(row.id);
    const bytes = Buffer.from(row.bytes);
    if (writeExternalBlob(db, id, bytes)) {
      update.run(bytes.byteLength, id);
    }
  }
}

function migrateResourceUndoToEntries(db: DatabaseSync, skipped: SkipCounter) {
  initV18MigrationTables(db);
  if (!hasTable(db, 'resource_undo')) return;
  const insert = db.prepare(
    'INSERT OR REPLACE INTO resource_undo_entries(kind,id,seq,saved_revision,model) VALUES(?,?,?,?,?)'
  );
  for (const row of db
    .prepare('SELECT kind,id,saved_revision,model FROM resource_undo')
    .iterate() as Iterable<{
    kind: string;
    id: string;
    saved_revision: number;
    model: string;
  }>) {
    const kind = String(row.kind);
    const id = String(row.id);
    const parsed = parsedJson(row.model);
    if (!parsed) {
      skipped('resource_undo.unparseable_model');
      continue;
    }
    const stack =
      parsed.value && typeof parsed.value === 'object'
        ? (parsed.value as Record<string, unknown>)
        : {};
    if (stack.__uimoriUndoStack !== 1 || !Array.isArray(stack.entries)) {
      insert.run(kind, id, 1, Number(row.saved_revision), String(row.model));
      continue;
    }
    const entries = stack.entries.filter(
      (entry): entry is { savedRevision: number; model: Record<string, unknown> } =>
        !!entry &&
        typeof entry === 'object' &&
        typeof (entry as { savedRevision?: unknown }).savedRevision === 'number' &&
        !!(entry as { model?: unknown }).model &&
        typeof (entry as { model?: unknown }).model === 'object'
    );
    skipped('resource_undo.malformed_stack_entry', stack.entries.length - entries.length);
    const total = entries.length;
    for (let i = 0; i < total; i++) {
      const entry = entries[i]!;
      insert.run(kind, id, total - i, entry.savedRevision, JSON.stringify(entry.model));
    }
  }
  db.exec('DROP TABLE resource_undo');
}

function backfillVersionMetadata(db: DatabaseSync, skipped: SkipCounter) {
  if (!hasTable(db, 'versions')) return;
  if (!hasColumn(db, 'versions', 'title')) db.exec('ALTER TABLE versions ADD COLUMN title TEXT');
  if (!hasColumn(db, 'versions', 'subkind'))
    db.exec('ALTER TABLE versions ADD COLUMN subkind TEXT');
  if (!hasColumn(db, 'versions', 'summary_json'))
    db.exec('ALTER TABLE versions ADD COLUMN summary_json TEXT');
  const update = db.prepare(
    'UPDATE versions SET title=?,subkind=?,summary_json=? WHERE kind=? AND id=?'
  );
  for (const row of db
    .prepare(
      "SELECT kind,id,body FROM versions WHERE title IS NULL OR (kind='content' AND summary_json IS NULL)"
    )
    .iterate() as Iterable<{ kind: string; id: string; body: string }>) {
    const parsed = parsedObject(row.body);
    if (!parsed) {
      skipped('versions.unparseable_body');
      continue;
    }
    const meta = buildVersionMetadata(String(row.kind), parsed);
    update.run(meta.title, meta.subkind, meta.summaryJson, String(row.kind), String(row.id));
  }
}

function migrateV17ToV18(db: DatabaseSync, skipped: SkipCounter) {
  externalizeImageBlobs(db);
  externalizeThemeAssets(db);
  externalizeFontAssets(db);
  migrateResourceUndoToEntries(db, skipped);
  backfillVersionMetadata(db, skipped);
}

function migrateAuthorNotesToChatAuthorNotes(db: DatabaseSync, skipped: SkipCounter) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS chat_author_notes(
      chat_id TEXT PRIMARY KEY REFERENCES chats(id) ON DELETE CASCADE,
      revision INTEGER NOT NULL DEFAULT 1,
      notes TEXT NOT NULL DEFAULT '[]',
      updated_at TEXT NOT NULL
    );
  `);
  if (hasTable(db, 'author_notes')) {
    const now = new Date().toISOString();
    const liveChat = 'chat_id IN (SELECT id FROM chats)';
    const revisions = new Map<string, number>();
    if (hasTable(db, 'author_note_heads')) {
      skipped(
        'author_note_heads.orphan',
        rowCount(db, 'author_note_heads') - rowCount(db, 'author_note_heads', liveChat)
      );
      for (const row of db
        .prepare(
          'SELECT chat_id,revision FROM author_note_heads WHERE chat_id IN (SELECT id FROM chats)'
        )
        .all() as { chat_id: string; revision: number }[]) {
        revisions.set(String(row.chat_id), Math.max(1, Number(row.revision) || 1));
      }
    }
    const ancestryForChat = (chatId: string): Set<string> => {
      const rows = db
        .prepare(
          `WITH RECURSIVE ancestry(id) AS (
             SELECT head_revision FROM chats WHERE id = ? AND head_revision IS NOT NULL
             UNION ALL
             SELECT s.parent_revision FROM sources s JOIN ancestry a ON s.id = a.id
             WHERE s.parent_revision IS NOT NULL
           )
           SELECT id FROM ancestry`
        )
        .all(chatId) as { id: string }[];
      return new Set(rows.map((row) => String(row.id)));
    };
    const byChat = new Map<
      string,
      { entry: Record<string, unknown>; retiredAt: string | null; replacesId: string | null }[]
    >();
    skipped(
      'author_notes.orphan',
      rowCount(db, 'author_notes') - rowCount(db, 'author_notes', liveChat)
    );
    for (const row of db
      .prepare(
        'SELECT chat_id,entry,retired_at,replaces_id FROM author_notes WHERE chat_id IN (SELECT id FROM chats) ORDER BY rowid'
      )
      .all() as {
      chat_id: string;
      entry: string;
      retired_at: string | null;
      replaces_id: string | null;
    }[]) {
      const entry = parsedObject(row.entry);
      if (!entry) {
        skipped('author_notes.unparseable_entry');
        continue;
      }
      const chatId = String(row.chat_id);
      const list = byChat.get(chatId) ?? [];
      list.push({
        entry,
        retiredAt: row.retired_at === null ? null : String(row.retired_at),
        replacesId: row.replaces_id === null ? null : String(row.replaces_id),
      });
      byChat.set(chatId, list);
    }
    const chatIds = new Set([...revisions.keys(), ...byChat.keys()]);
    const insert = db.prepare(
      'INSERT OR REPLACE INTO chat_author_notes(chat_id,revision,notes,updated_at) VALUES(?,?,?,?)'
    );
    for (const chatId of chatIds) {
      const activeAncestry = ancestryForChat(chatId);
      const items = byChat.get(chatId) ?? [];
      const visibleItems = items.filter(({ entry }) => {
        const atRev = entry.atRevision;
        return atRev === null || atRev === undefined || activeAncestry.has(String(atRev));
      });
      skipped('author_notes.inactive_branch', items.length - visibleItems.length);
      const replaced = new Set(
        visibleItems.map((item) => item.replacesId).filter((id): id is string => id !== null)
      );
      const current = visibleItems
        .filter((item) => item.retiredAt === null)
        .map((item) => item.entry)
        .filter(
          (entry) =>
            entry.retired !== true && !(typeof entry.id === 'string' && replaced.has(entry.id))
        );
      const active = current.filter((entry) => typeof entry.id === 'string');
      skipped('author_notes.malformed_entry', current.length - active.length);
      insert.run(chatId, revisions.get(chatId) ?? 1, JSON.stringify(active), now);
    }
  }
  db.exec(`
    DROP TABLE IF EXISTS author_note_commands;
    DROP TABLE IF EXISTS author_note_heads;
    DROP TABLE IF EXISTS author_notes;
  `);
}

function migrateV18ToV19(db: DatabaseSync, skipped: SkipCounter) {
  if (
    hasTable(db, 'helper_task_attempts') &&
    hasTable(db, 'helper_tasks') &&
    hasColumn(db, 'helper_task_attempts', 'artifact_job_id')
  ) {
    const before = rowCount(db, 'helper_task_attempts');
    db.exec(`
      CREATE TABLE helper_task_attempts_v19(
        task_id TEXT NOT NULL REFERENCES helper_tasks(id) ON DELETE CASCADE,
        attempt_id TEXT PRIMARY KEY REFERENCES attempts(id) ON DELETE CASCADE,
        purpose TEXT NOT NULL,
        segment INTEGER NOT NULL
      );
      INSERT INTO helper_task_attempts_v19(task_id,attempt_id,purpose,segment)
        SELECT task_id,attempt_id,purpose,segment FROM helper_task_attempts
        WHERE task_id IN (SELECT id FROM helper_tasks)
          AND attempt_id IN (SELECT id FROM attempts);
      DROP TABLE helper_task_attempts;
      ALTER TABLE helper_task_attempts_v19 RENAME TO helper_task_attempts;
    `);
    skipped('helper_task_attempts.orphan', before - rowCount(db, 'helper_task_attempts'));
  }

  db.exec(`
    DROP TABLE IF EXISTS helper_artifacts;
    DROP TABLE IF EXISTS helper_artifact_jobs;
    DROP TABLE IF EXISTS helper_conversation_memberships;
    DROP TABLE IF EXISTS helper_conversation_groups;
    DROP TABLE IF EXISTS helper_message_changes;
    DROP TABLE IF EXISTS helper_seed_messages;
    DROP TABLE IF EXISTS outline_reviews;
    DROP TABLE IF EXISTS chat_override_operations;
    DROP TABLE IF EXISTS chat_lore_overrides;
    DROP TABLE IF EXISTS chat_override_heads;
  `);

  if (
    hasTable(db, 'chat_organization') &&
    (hasColumn(db, 'chat_organization', 'folder_id') || hasTable(db, 'chat_folders'))
  ) {
    const before = rowCount(db, 'chat_organization');
    db.exec(`
      CREATE TABLE chat_organization_v19(
        chat_id TEXT PRIMARY KEY REFERENCES chats(id) ON DELETE CASCADE,
        bot_id TEXT NOT NULL,
        revision INTEGER NOT NULL CHECK(revision>0),
        sort_position INTEGER NOT NULL
      );
      INSERT INTO chat_organization_v19(chat_id,bot_id,revision,sort_position)
        SELECT chat_id,bot_id,revision,sort_position FROM chat_organization
        WHERE chat_id IN (SELECT id FROM chats);
      DROP TABLE chat_organization;
      ALTER TABLE chat_organization_v19 RENAME TO chat_organization;
    `);
    skipped('chat_organization.orphan', before - rowCount(db, 'chat_organization'));
  }
  db.exec(`
    CREATE INDEX IF NOT EXISTS chat_organization_bot ON chat_organization(bot_id,sort_position);
    DROP TABLE IF EXISTS chat_folders;
  `);

  migrateAuthorNotesToChatAuthorNotes(db, skipped);

  db.exec(`
    DROP TABLE IF EXISTS chat_option_operations;
    DROP TABLE IF EXISTS outline_batches;
    CREATE TABLE IF NOT EXISTS font_assets(id TEXT PRIMARY KEY, metadata TEXT NOT NULL, bytes BLOB, byte_length INTEGER);
  `);

  if (hasTable(db, 'access_sessions') && !hasColumn(db, 'access_sessions', 'last_seen_at')) {
    db.exec('ALTER TABLE access_sessions ADD COLUMN last_seen_at INTEGER NOT NULL DEFAULT 0');
  }
  if (hasTable(db, 'access_sessions')) {
    db.prepare('UPDATE access_sessions SET last_seen_at=? WHERE last_seen_at=0').run(Date.now());
  }

  if (hasTable(db, 'events')) {
    db.exec(
      "DELETE FROM events WHERE kind IN ('prompt-workspace.updated','illustration-settings.updated')"
    );
  }
  if (hasTable(db, 'illustration_jobs')) {
    db.exec(`
      UPDATE illustration_jobs
      SET input = json_remove(input, '$.research', '$.characterProfiles', '$.sceneAppearanceNotes')
      WHERE status = 'completed'
        AND json_valid(input)
        AND (
          json_type(input, '$.research') IS NOT NULL
          OR json_type(input, '$.characterProfiles') IS NOT NULL
          OR json_type(input, '$.sceneAppearanceNotes') IS NOT NULL
        )
    `);
  }
}

// https://www.sqlite.org/lang_altertable.html#otheralter (2026-12-02): SQLite table constraint
// updates require rebuilding the table, copying live rows, dropping and renaming, then restoring
// indexes and triggers with foreign_keys=OFF and PRAGMA foreign_key_check before commit.
function rebuildChatVariableTable(
  db: DatabaseSync,
  table: keyof typeof CHAT_VARIABLE_TABLES,
  skipped: SkipCounter
) {
  const replacement = `${table}_v20`;
  const dependents = db
    .prepare(
      "SELECT sql FROM sqlite_schema WHERE tbl_name=? AND type IN ('index','trigger') AND sql IS NOT NULL"
    )
    .all(table)
    .map((row) => String(row.sql));
  db.exec(`CREATE TABLE ${replacement}(${CHAT_VARIABLE_TABLES[table]})`);
  const columns = db
    .prepare(`PRAGMA table_info(${replacement})`)
    .all()
    .map((row) => String(row.name))
    .join(',');
  const liveParent = db
    .prepare(`PRAGMA foreign_key_list(${replacement})`)
    .all()
    .map((key) => `${String(key.from)} IN (SELECT ${String(key.to)} FROM ${String(key.table)})`)
    .join(' AND ');
  const before = rowCount(db, table);
  db.exec(
    `INSERT INTO ${replacement}(rowid,${columns}) SELECT rowid,${columns} FROM ${table} WHERE ${liveParent}`
  );
  skipped(`${table}.orphan`, before - rowCount(db, replacement));
  db.exec(`DROP TABLE ${table}; ALTER TABLE ${replacement} RENAME TO ${table}`);
  for (const sql of dependents) db.exec(sql);
}

function migrateV19ToV20(db: DatabaseSync, skipped: SkipCounter) {
  for (const table of Object.keys(CHAT_VARIABLE_TABLES) as (keyof typeof CHAT_VARIABLE_TABLES)[])
    rebuildChatVariableTable(db, table, skipped);
  if (hasTable(db, 'helper_conversations') && hasColumn(db, 'helper_conversations', 'limits'))
    db.exec('ALTER TABLE helper_conversations DROP COLUMN limits');
}

function migrateV20ToV21(db: DatabaseSync, skipped: SkipCounter) {
  initProviderBatchesSchema(db);
  if (!hasTable(db, 'anthropic_batches')) return;
  const before = rowCount(db, 'anthropic_batches');
  db.exec(`
    INSERT INTO provider_batches(
      attempt_id,owner_kind,run_id,job_id,protocol,ordinal,batch_id,custom_id,
      request_sha256,status,result,created_at,updated_at
    )
    SELECT
      attempt_id,'run',run_id,NULL,'anthropic-messages-v1',ordinal,batch_id,custom_id,
      request_sha256,status,result,created_at,updated_at
    FROM anthropic_batches
    WHERE attempt_id IN (SELECT id FROM attempts)
      AND run_id IN (SELECT id FROM runs)
  `);
  skipped('anthropic_batches.orphan', before - rowCount(db, 'provider_batches'));
  db.exec('DROP TABLE anthropic_batches');
}

function migrateV21ToV22(db: DatabaseSync) {
  const row = db
    .prepare("SELECT sql FROM sqlite_schema WHERE type='table' AND name='provider_batches'")
    .get() as { sql?: string } | undefined;
  if (row?.sql && !row.sql.includes("'vertex-gemini-v1'")) {
    db.exec(`
      DROP INDEX IF EXISTS provider_batches_run_ordinal;
      DROP INDEX IF EXISTS provider_batches_job_ordinal;
      ALTER TABLE provider_batches RENAME TO provider_batches_legacy;
    `);
    initProviderBatchesSchema(db);
    db.exec(`
      INSERT INTO provider_batches(
        attempt_id,owner_kind,run_id,job_id,protocol,ordinal,batch_id,custom_id,
        request_sha256,status,result,created_at,updated_at
      )
      SELECT
        attempt_id,owner_kind,run_id,job_id,protocol,ordinal,batch_id,custom_id,
        request_sha256,status,result,created_at,updated_at
      FROM provider_batches_legacy;
      DROP TABLE provider_batches_legacy;
    `);
  } else {
    initProviderBatchesSchema(db);
  }
  if (hasTable(db, 'provider_settings')) {
    db.exec(`
      UPDATE provider_settings
      SET body=json_remove(body, '$.executionMode')
      WHERE kind='model'
        AND json_valid(body)
        AND json_extract(body, '$.executionMode')='batch'
        AND json_extract(body, '$.connectionId') IN (
          SELECT id FROM provider_settings
          WHERE kind='connection'
            AND json_valid(body)
            AND json_extract(body, '$.protocol')='google-gemini-v1'
        );
      UPDATE provider_settings
      SET body=json_remove(body, '$.serviceTier')
      WHERE kind='model'
        AND json_valid(body)
        AND json_type(body, '$.serviceTier') IS NOT NULL
        AND json_extract(body, '$.connectionId') IN (
          SELECT id FROM provider_settings
          WHERE kind='connection'
            AND json_valid(body)
            AND json_extract(body, '$.protocol')='vertex-gemini-v1'
        );
    `);
  }
}

function migrateV22ToV23(db: DatabaseSync) {
  if (hasTable(db, 'scene_memos') && hasTable(db, 'search_dirty_sources')) {
    db.exec(`
      INSERT INTO search_dirty_sources(source_id,revision)
      SELECT source_id,1 FROM scene_memos WHERE source_id IN (SELECT id FROM sources)
      ON CONFLICT(source_id) DO UPDATE SET revision=revision+1;
    `);
  }
  db.exec(`
    DROP TABLE IF EXISTS outline_focus;
    DROP TABLE IF EXISTS outline_writings;
    DROP TABLE IF EXISTS outline_links;
    DROP TABLE IF EXISTS outline_nodes;
    DROP TABLE IF EXISTS scene_commands;
    DROP TABLE IF EXISTS chat_world_state;
    DROP TABLE IF EXISTS scene_memos;
  `);
  if (hasTable(db, 'jobs')) {
    if (hasTable(db, 'attempts')) {
      db.exec(`
        UPDATE attempts
        SET job_id=NULL
        WHERE job_id IN (SELECT id FROM jobs WHERE kind='image');
      `);
    }
    if (hasTable(db, 'provider_batches')) {
      db.exec(`
        DELETE FROM provider_batches
        WHERE job_id IN (SELECT id FROM jobs WHERE kind='image');
      `);
    }
    if (hasTable(db, 'execution_tool_diagnostics')) {
      db.exec(`
        DELETE FROM execution_tool_diagnostics
        WHERE job_id IN (SELECT id FROM jobs WHERE kind='image');
      `);
    }
    if (hasTable(db, 'job_results')) {
      db.exec(`
        DELETE FROM job_results
        WHERE job_id IN (SELECT id FROM jobs WHERE kind='image');
      `);
    }
    db.exec("DELETE FROM jobs WHERE kind='image'");
  }
  if (hasTable(db, 'profiles')) {
    db.exec(`
      UPDATE profiles
      SET body=json_remove(body, '$.image', '$.imageTranslation')
      WHERE json_valid(body)
        AND (
          json_type(body, '$.image') IS NOT NULL
          OR json_type(body, '$.imageTranslation') IS NOT NULL
        );
    `);
  }
  if (hasTable(db, 'versions')) {
    db.exec(`
      UPDATE versions
      SET body=json_remove(body, '$.package.imageHandoff')
      WHERE kind='content'
        AND json_valid(body)
        AND json_type(body, '$.package.imageHandoff') IS NOT NULL;
    `);
  }
}

function migrateV23ToV24(db: DatabaseSync) {
  if (hasTable(db, 'response_stream_tasks')) {
    if (hasTable(db, 'response_stream_chunks')) {
      db.exec("DELETE FROM response_stream_chunks WHERE task_kind='helper'");
    }
    db.exec("DELETE FROM response_stream_tasks WHERE task_kind='helper'");
    if (hasColumn(db, 'response_stream_tasks', 'helper_task_id')) {
      db.exec(`
        CREATE TABLE response_stream_tasks_v24 (
          task_kind TEXT NOT NULL, task_id TEXT NOT NULL,
          chat_id TEXT REFERENCES chats(id) ON DELETE CASCADE,
          run_id TEXT REFERENCES runs(id) ON DELETE CASCADE,
          owner TEXT NOT NULL, status TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
          PRIMARY KEY(task_kind, task_id)
        );
        INSERT INTO response_stream_tasks_v24(task_kind,task_id,chat_id,run_id,owner,status,created_at,updated_at)
          SELECT task_kind,task_id,chat_id,run_id,owner,status,created_at,updated_at
          FROM response_stream_tasks
          WHERE helper_task_id IS NULL;
        DROP TABLE response_stream_tasks;
        ALTER TABLE response_stream_tasks_v24 RENAME TO response_stream_tasks;
      `);
    }
  }
  if (hasTable(db, 'context_heads')) {
    db.exec("DELETE FROM context_heads WHERE scope_key LIKE 'helper:%'");
  }
  if (hasTable(db, 'context_commands')) {
    db.exec("DELETE FROM context_commands WHERE scope_key LIKE 'helper:%'");
  }
  if (hasTable(db, 'context_checkpoints')) {
    db.exec("DELETE FROM context_checkpoints WHERE scope_key LIKE 'helper:%'");
  }
  db.exec(`
    DROP TABLE IF EXISTS helper_task_attempts;
    DROP TABLE IF EXISTS helper_operations;
    DROP TABLE IF EXISTS helper_events;
    DROP TABLE IF EXISTS helper_messages;
    DROP TABLE IF EXISTS helper_message_attachments;
    DROP TABLE IF EXISTS helper_conversation_reads;
    DROP TABLE IF EXISTS helper_tasks;
    DROP TABLE IF EXISTS helper_conversations;
    CREATE TABLE IF NOT EXISTS acp_sessions(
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
    CREATE INDEX IF NOT EXISTS acp_sessions_scope ON acp_sessions(chat_id,updated_at DESC);
  `);
}

function migrateV24ToV25(db: DatabaseSync): void {
  if (!hasColumn(db, 'acp_sessions', 'harness')) {
    db.exec(`ALTER TABLE acp_sessions ADD COLUMN harness TEXT NOT NULL DEFAULT 'agy'
      CHECK(harness IN ('agy','codex','claude'))`);
  }
  if (!hasColumn(db, 'acp_sessions', 'remote_id')) {
    db.exec('ALTER TABLE acp_sessions ADD COLUMN remote_id TEXT');
  }
  initHarnessHistory(db);
}

function migrateV25ToV26(db: DatabaseSync): void {
  initNarrativeGraphSchema(db);
}

function migrateV26ToV27(db: DatabaseSync): void {
  const row = db
    .prepare("SELECT sql FROM sqlite_schema WHERE type='table' AND name='narrative_ledger_events'")
    .get() as { sql?: string } | undefined;
  if (row?.sql && !row.sql.includes("'extracted'")) {
    db.exec(`
      DROP INDEX IF EXISTS narrative_event_source_seq;
      DROP INDEX IF EXISTS narrative_event_root_seq;
      DROP INDEX IF EXISTS narrative_ledger_chat_claim;
      ALTER TABLE narrative_ledger_events RENAME TO narrative_ledger_events_legacy;
    `);
    initNarrativeGraphSchema(db);
    db.exec(`
      INSERT INTO narrative_ledger_events(
        id, chat_id, source_id, source_hash, seq, kind, op, claim_id,
        supersedes_event_id, status, origin, payload, created_at
      )
      SELECT
        id, chat_id, source_id, source_hash, seq, kind, op, claim_id,
        supersedes_event_id, status, origin, payload, created_at
      FROM narrative_ledger_events_legacy;
      DROP TABLE narrative_ledger_events_legacy;
    `);
  } else {
    initNarrativeGraphSchema(db);
  }
  // Upgrade legacy 1M-era lore/JEV defaults ONLY when stuck at exact legacy defaults;
  // custom user-configured values are never altered.
  if (hasTable(db, 'lore_context_defaults')) {
    db.exec(`
      UPDATE lore_context_defaults
      SET body = json_set(body, '$.judgment.maxInputTokens', 262000)
      WHERE json_valid(body)
        AND json_type(body, '$.judgment.maxInputTokens') IN ('integer', 'real')
        AND json_extract(body, '$.judgment.maxInputTokens') = 28000;
      UPDATE lore_context_defaults
      SET body = json_set(body, '$.maxRetainedTokens', 48000)
      WHERE json_valid(body)
        AND json_type(body, '$.maxRetainedTokens') IN ('integer', 'real')
        AND json_extract(body, '$.maxRetainedTokens') = 16000;
      UPDATE lore_context_defaults
      SET body = json_set(body, '$.maxPinnedTokens', 100000)
      WHERE json_valid(body)
        AND json_type(body, '$.maxPinnedTokens') IN ('integer', 'real')
        AND json_extract(body, '$.maxPinnedTokens') = 64000;
      UPDATE lore_context_defaults
      SET body = json_set(body, '$.judgment.maxSelectedTokens', 24000)
      WHERE json_valid(body)
        AND json_type(body, '$.judgment.maxSelectedTokens') IN ('integer', 'real')
        AND json_extract(body, '$.judgment.maxSelectedTokens') = 8000;
    `);
  }
  if (hasTable(db, 'profiles')) {
    db.exec(`
      UPDATE profiles
      SET body = json_set(body, '$.loreContext.judgment.maxInputTokens', 262000)
      WHERE json_valid(body)
        AND json_type(body, '$.loreContext.judgment.maxInputTokens') IN ('integer', 'real')
        AND json_extract(body, '$.loreContext.judgment.maxInputTokens') = 28000;
      UPDATE profiles
      SET body = json_set(body, '$.loreContext.maxRetainedTokens', 48000)
      WHERE json_valid(body)
        AND json_type(body, '$.loreContext.maxRetainedTokens') IN ('integer', 'real')
        AND json_extract(body, '$.loreContext.maxRetainedTokens') = 16000;
      UPDATE profiles
      SET body = json_set(body, '$.loreContext.maxPinnedTokens', 100000)
      WHERE json_valid(body)
        AND json_type(body, '$.loreContext.maxPinnedTokens') IN ('integer', 'real')
        AND json_extract(body, '$.loreContext.maxPinnedTokens') = 64000;
      UPDATE profiles
      SET body = json_set(body, '$.loreContext.judgment.maxSelectedTokens', 24000)
      WHERE json_valid(body)
        AND json_type(body, '$.loreContext.judgment.maxSelectedTokens') IN ('integer', 'real')
        AND json_extract(body, '$.loreContext.judgment.maxSelectedTokens') = 8000;
    `);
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

function promoteMetadataKeys(
  db: DatabaseSync,
  prefix: string,
  skipped: SkipCounter,
  carry: (suffix: string, value: string) => 'carried' | 'orphan' | 'malformed'
) {
  for (const row of db
    .prepare('SELECT key,value FROM app_metadata WHERE key LIKE ?')
    .all(`${prefix}%`) as { key: string; value: string }[]) {
    const outcome = carry(row.key.slice(prefix.length), row.value);
    if (outcome !== 'carried') skipped(`app_metadata.${prefix}${outcome}`);
  }
  db.prepare('DELETE FROM app_metadata WHERE key LIKE ?').run(`${prefix}%`);
}

function migrateV15ToV16(db: DatabaseSync, skipped: SkipCounter, removedBlobs: string[]) {
  initResponseStreamsSchema(db);
  initV16MigrationTables(db);
  initSearchTrigrams(db);
  initDatabaseReadIndexes(db);
  dropHelperChangesInTransaction(db, skipped, removedBlobs);

  if (!hasColumn(db, 'chats', 'pinned_at')) {
    db.exec('ALTER TABLE chats ADD COLUMN pinned_at TEXT');
  }

  const legacyWorkspaceRow = db
    .prepare("SELECT value FROM app_metadata WHERE key='events:prompt-workspace.updated:v1'")
    .get() as { value: string } | undefined;
  const legacyWorkspaceValue = legacyWorkspaceRow ? parsedObject(legacyWorkspaceRow.value) : null;
  const legacyWorkspace =
    legacyWorkspaceValue &&
    Number.isFinite(legacyWorkspaceValue.seq) &&
    typeof legacyWorkspaceValue.at === 'string'
      ? { seq: Number(legacyWorkspaceValue.seq), at: legacyWorkspaceValue.at }
      : undefined;
  if (legacyWorkspaceRow && !legacyWorkspace)
    skipped('app_metadata.events:prompt-workspace.updated:v1:malformed');
  const maxEventSeq = Number(
    db.prepare('SELECT COALESCE(MAX(seq),0) AS seq FROM events').get()!.seq
  );
  const initialEventSeq = Math.max(maxEventSeq, legacyWorkspace?.seq ?? 0);
  db.prepare(
    'INSERT INTO event_sequence(id,seq) VALUES(1,?) ON CONFLICT(id) DO UPDATE SET seq=MAX(event_sequence.seq,excluded.seq)'
  ).run(initialEventSeq);
  if (legacyWorkspace) {
    db.prepare(
      'INSERT INTO prompt_workspace_state(id,seq,updated_at) VALUES(1,?,?) ON CONFLICT(id) DO UPDATE SET seq=excluded.seq,updated_at=excluded.updated_at'
    ).run(legacyWorkspace.seq, legacyWorkspace.at);
  }
  db.prepare("DELETE FROM app_metadata WHERE key='events:prompt-workspace.updated:v1'").run();

  const maxStreamSeq = Number(
    db.prepare('SELECT COALESCE(MAX(seq),0) AS seq FROM response_stream_chunks').get()!.seq
  );
  const sqliteStreamSeqRow = db
    .prepare("SELECT seq FROM sqlite_sequence WHERE name='response_stream_chunks'")
    .get() as { seq: number } | undefined;
  const initialStreamSeq = Math.max(maxStreamSeq, Number(sqliteStreamSeqRow?.seq ?? 0));
  db.prepare(
    'INSERT INTO response_stream_sequence(id,seq) VALUES(1,?) ON CONFLICT(id) DO UPDATE SET seq=MAX(response_stream_sequence.seq,excluded.seq)'
  ).run(initialStreamSeq);

  const live = (table: string) => {
    const row = db.prepare(`SELECT 1 FROM ${table} WHERE id=?`);
    return (id: string) => !!id && !!row.get(id);
  };
  const liveChat = live('chats');
  const liveSource = live('sources');
  const liveRun = live('runs');

  const updateChatPin = db.prepare('UPDATE chats SET pinned_at=? WHERE id=?');
  promoteMetadataKeys(db, 'chat-pin:', skipped, (chatId, value) => {
    if (!liveChat(chatId)) return 'orphan';
    updateChatPin.run(value, chatId);
    return 'carried';
  });

  const insertDismissedRun = db.prepare(
    'INSERT OR IGNORE INTO dismissed_reader_runs(run_id) VALUES(?)'
  );
  promoteMetadataKeys(db, 'reader-dismissed-run:v1:', skipped, (rest) => {
    const sep = rest.lastIndexOf(':');
    if (sep <= 0) return 'malformed';
    const runId = rest.slice(sep + 1);
    if (!liveRun(runId)) return 'orphan';
    insertDismissedRun.run(runId);
    return 'carried';
  });

  const insertSceneTitle = db.prepare(
    'INSERT OR REPLACE INTO scene_titles(source_id,title) VALUES(?,?)'
  );
  promoteMetadataKeys(db, 'source-title:', skipped, (sourceId, value) => {
    if (!liveSource(sourceId)) return 'orphan';
    insertSceneTitle.run(sourceId, value);
    return 'carried';
  });

  const insertIllustrationPresentation = db.prepare(
    'INSERT OR REPLACE INTO illustration_presentations(source_id,body) VALUES(?,?)'
  );
  promoteMetadataKeys(db, 'illustration-presentation:', skipped, (sourceId, value) => {
    if (!liveSource(sourceId)) return 'orphan';
    insertIllustrationPresentation.run(sourceId, value);
    return 'carried';
  });

  const insertIllustrationContinuity = db.prepare(
    'INSERT OR REPLACE INTO illustration_continuity(chat_id,body) VALUES(?,?)'
  );
  promoteMetadataKeys(db, 'illustration-continuity:', skipped, (chatId, value) => {
    if (!liveChat(chatId)) return 'orphan';
    insertIllustrationContinuity.run(chatId, value);
    return 'carried';
  });

  const insertActivityAck = db.prepare(
    'INSERT OR IGNORE INTO activity_acknowledgements(chat_id,key_hash,activity_key) VALUES(?,?,?)'
  );
  promoteMetadataKeys(db, 'activity-feed:ack:v1:', skipped, (rest, value) => {
    const sep = rest.lastIndexOf(':');
    const keyHash = rest.slice(sep + 1);
    if (sep <= 0 || !keyHash) return 'malformed';
    const chatId = rest.slice(0, sep);
    if (!liveChat(chatId)) return 'orphan';
    insertActivityAck.run(chatId, keyHash, value);
    return 'carried';
  });

  db.prepare("DELETE FROM app_metadata WHERE key LIKE 'helper-read:v1:%'").run();

  const insertBotDefaults = db.prepare(
    'INSERT OR REPLACE INTO bot_defaults(bot_id,body) VALUES(?,?)'
  );
  promoteMetadataKeys(db, 'bot-defaults:', skipped, (botId, value) => {
    if (!botId) return 'malformed';
    insertBotDefaults.run(botId, value);
    return 'carried';
  });

  removedBlobs.push(...pruneThemeAssets(db, 'abandoned'));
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
    const skips = createSkipCounter();
    const removedBlobs: string[] = [];
    db.exec('PRAGMA foreign_keys=OFF');
    try {
      if (previous <= 15) moveAgentPermissionsOutOfPromptWorkspace(db);
      db.exec('BEGIN IMMEDIATE');
      if (previous <= 15) migrateV15ToV16(db, skips.skipped, removedBlobs);
      if (previous <= 16) migrateV16ToV17(db, skips.skipped);
      if (previous <= 17) migrateV17ToV18(db, skips.skipped);
      if (previous <= 18) migrateV18ToV19(db, skips.skipped);
      if (previous <= 19) migrateV19ToV20(db, skips.skipped);
      if (previous <= 20) migrateV20ToV21(db, skips.skipped);
      if (previous <= 21) migrateV21ToV22(db);
      if (previous <= 22) migrateV22ToV23(db);
      if (previous <= 23) migrateV23ToV24(db);
      if (previous <= 24) migrateV24ToV25(db);
      if (previous <= 25) migrateV25ToV26(db);
      if (previous <= 26) migrateV26ToV27(db);
      initDatabaseReadIndexes(db);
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
    if (removedBlobs.length) deleteExternalBlobs(db, removedBlobs);
    const skipped = skips.entries();
    if (skipped.length) {
      process.stderr.write(
        `${[
          'SCHEMA_MIGRATION_ROWS_SKIPPED',
          `from=${previous}`,
          `to=${DATABASE_SCHEMA_VERSION}`,
          `backup=${backupPath ? basename(backupPath) : 'none'}`,
          ...skipped.map(({ step, count }) => `${step}=${count}`),
        ].join(' ')}\n`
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
