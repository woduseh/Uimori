import { randomUUID } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { moveAgentPermissionsOutOfPromptWorkspace } from '../helper/agent-permissions.js';
import { initDatabaseReadIndexes } from './database-performance.js';
import { initManuscriptSearch, initSearchTrigrams } from '../chat/search-schema.js';
import { pruneThemeAssets, themeAssetHashes } from '../library/theme-assets.js';
import { blobStoreDir, hydrateDatabaseBlobs, writeExternalBlob } from './blob-store.js';
import {
  createCanonicalSchema,
  initV16MigrationTables,
  initV17MigrationTables,
  initV18MigrationTables,
} from './schema-ddl.js';
import { imageDataHashes, queueImageCleanup } from './unused-data.js';
import { buildVersionMetadata } from './version-summary.js';

export const DATABASE_SCHEMA_VERSION = 19;
const MIN_SUPPORTED_SCHEMA_VERSION = 15;
const FORMAT = 'uimori-personal-v1';

function hasTable(db: DatabaseSync, table: string): boolean {
  return !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(table);
}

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

function dropHelperChangesInTransaction(db: DatabaseSync) {
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='helper_changes'").get())
    return;
  const baselines = db
    .prepare('SELECT target_id,baseline FROM helper_changes WHERE baseline IS NOT NULL')
    .all()
    .map((row) => ({ target: String(row.target_id), baseline: String(row.baseline) }));
  db.exec('DROP TABLE helper_changes');
  queueImageCleanup(
    db,
    baselines.flatMap((row) => imageDataHashes(row.baseline))
  );
  const themeAssets = baselines.flatMap((row) =>
    row.target.startsWith('theme:') ? themeAssetHashes(JSON.parse(row.baseline)) : []
  );
  if (themeAssets.length) pruneThemeAssets(db, themeAssets);
}

function migrateV16ToV17(db: DatabaseSync) {
  initV17MigrationTables(db);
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
    try {
      const payload = JSON.parse(row.entity_id) as {
        chatId?: unknown;
        fromRevision?: unknown;
      };
      if (typeof payload.chatId === 'string' && payload.chatId.trim()) {
        updateFork.run(
          payload.chatId,
          typeof payload.fromRevision === 'string' ? payload.fromRevision : null,
          row.chat_id
        );
      }
    } catch {}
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

function migrateResourceUndoToEntries(db: DatabaseSync) {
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
    const fallbackRev = Number(row.saved_revision);
    try {
      const parsed = JSON.parse(String(row.model)) as Record<string, unknown>;
      if (
        parsed &&
        typeof parsed === 'object' &&
        parsed.__uimoriUndoStack === 1 &&
        Array.isArray(parsed.entries)
      ) {
        const entries = parsed.entries.filter(
          (entry): entry is { savedRevision: number; model: Record<string, unknown> } =>
            !!entry &&
            typeof entry === 'object' &&
            typeof (entry as { savedRevision?: unknown }).savedRevision === 'number' &&
            !!(entry as { model?: unknown }).model &&
            typeof (entry as { model?: unknown }).model === 'object'
        );
        const total = entries.length;
        for (let i = 0; i < total; i++) {
          const entry = entries[i]!;
          insert.run(kind, id, total - i, entry.savedRevision, JSON.stringify(entry.model));
        }
      } else {
        insert.run(kind, id, 1, fallbackRev, String(row.model));
      }
    } catch {}
  }
  db.exec('DROP TABLE resource_undo');
}

function backfillVersionMetadata(db: DatabaseSync) {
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
    try {
      const parsed = JSON.parse(String(row.body)) as Record<string, unknown>;
      const meta = buildVersionMetadata(String(row.kind), parsed);
      update.run(meta.title, meta.subkind, meta.summaryJson, String(row.kind), String(row.id));
    } catch {}
  }
}

function migrateV17ToV18(db: DatabaseSync) {
  externalizeImageBlobs(db);
  externalizeThemeAssets(db);
  externalizeFontAssets(db);
  migrateResourceUndoToEntries(db);
  backfillVersionMetadata(db);
}

function migrateAuthorNotesToChatAuthorNotes(db: DatabaseSync) {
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
    const revisions = new Map<string, number>();
    if (hasTable(db, 'author_note_heads')) {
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
      try {
        const entry = JSON.parse(String(row.entry)) as Record<string, unknown>;
        const chatId = String(row.chat_id);
        const list = byChat.get(chatId) ?? [];
        list.push({
          entry,
          retiredAt: row.retired_at === null ? null : String(row.retired_at),
          replacesId: row.replaces_id === null ? null : String(row.replaces_id),
        });
        byChat.set(chatId, list);
      } catch {}
    }
    const chatIds = new Set([...revisions.keys(), ...byChat.keys()]);
    const insert = db.prepare(
      'INSERT OR REPLACE INTO chat_author_notes(chat_id,revision,notes,updated_at) VALUES(?,?,?,?)'
    );
    for (const chatId of chatIds) {
      const activeAncestry = ancestryForChat(chatId);
      const visibleItems = (byChat.get(chatId) ?? []).filter(({ entry }) => {
        const atRev = entry.atRevision;
        return atRev === null || atRev === undefined || activeAncestry.has(String(atRev));
      });
      const replaced = new Set(
        visibleItems.map((item) => item.replacesId).filter((id): id is string => id !== null)
      );
      const active = visibleItems
        .filter((item) => item.retiredAt === null)
        .map((item) => item.entry)
        .filter(
          (entry) =>
            entry.retired !== true && typeof entry.id === 'string' && !replaced.has(entry.id)
        );
      insert.run(chatId, revisions.get(chatId) ?? 1, JSON.stringify(active), now);
    }
  }
  db.exec(`
    DROP TABLE IF EXISTS author_note_commands;
    DROP TABLE IF EXISTS author_note_heads;
    DROP TABLE IF EXISTS author_notes;
  `);
}

function migrateV18ToV19(db: DatabaseSync) {
  if (
    hasTable(db, 'helper_task_attempts') &&
    hasColumn(db, 'helper_task_attempts', 'artifact_job_id')
  ) {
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
  }
  db.exec(`
    CREATE INDEX IF NOT EXISTS chat_organization_bot ON chat_organization(bot_id,sort_position);
    DROP TABLE IF EXISTS chat_folders;
  `);

  migrateAuthorNotesToChatAuthorNotes(db);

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

  initDatabaseReadIndexes(db);
}

function createPreMigrationBackup(
  db: DatabaseSync,
  dbPath: string | undefined,
  fromVersion: number
) {
  if (!dbPath || dbPath === ':memory:' || !existsSync(dbPath)) return;
  if (process.env.UIMORI_MAINTENANCE === '1') return;
  const stamp = new Date().toISOString().replaceAll(/[:.]/g, '-');
  const suffix = `.pre-v${DATABASE_SCHEMA_VERSION}-from-v${fromVersion}-${stamp}-${randomUUID().slice(0, 8)}.sqlite`;
  const configuredDir = process.env.UIMORI_BACKUP_DIR?.trim();
  const backupPath =
    configuredDir && existsSync(configuredDir) && statSync(configuredDir).isDirectory()
      ? join(configuredDir, `${basename(dbPath)}${suffix}`)
      : `${dbPath}${suffix}`;
  db.exec(`VACUUM INTO '${backupPath.replaceAll("'", "''")}'`);
  const blobsDir = blobStoreDir(dbPath);
  if (existsSync(blobsDir)) {
    hydrateDatabaseBlobs(backupPath, [blobsDir]);
  }
}

function migrateV15ToV16(db: DatabaseSync) {
  initV16MigrationTables(db);
  initSearchTrigrams(db);
  initDatabaseReadIndexes(db);
  dropHelperChangesInTransaction(db);
  moveAgentPermissionsOutOfPromptWorkspace(db);

  if (!hasColumn(db, 'chats', 'pinned_at')) {
    db.exec('ALTER TABLE chats ADD COLUMN pinned_at TEXT');
  }

  const legacyWorkspaceRow = db
    .prepare("SELECT value FROM app_metadata WHERE key='events:prompt-workspace.updated:v1'")
    .get() as { value: string } | undefined;
  const legacyWorkspace = legacyWorkspaceRow
    ? (JSON.parse(legacyWorkspaceRow.value) as { seq: number; at: string })
    : undefined;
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
    db.prepare("DELETE FROM app_metadata WHERE key='events:prompt-workspace.updated:v1'").run();
  }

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

  const liveChat = db.prepare('SELECT 1 FROM chats WHERE id=?');
  const liveSource = db.prepare('SELECT 1 FROM sources WHERE id=?');
  const liveHelperConversation = db.prepare('SELECT 1 FROM helper_conversations WHERE id=?');

  const updateChatPin = db.prepare('UPDATE chats SET pinned_at=? WHERE id=?');
  for (const row of db
    .prepare("SELECT key,value FROM app_metadata WHERE key LIKE 'chat-pin:%'")
    .all() as { key: string; value: string }[]) {
    const chatId = row.key.slice('chat-pin:'.length);
    if (chatId && liveChat.get(chatId)) updateChatPin.run(row.value, chatId);
  }
  db.prepare("DELETE FROM app_metadata WHERE key LIKE 'chat-pin:%'").run();

  const liveRun = db.prepare('SELECT 1 FROM runs WHERE id=?');
  const insertDismissedRun = db.prepare(
    'INSERT OR IGNORE INTO dismissed_reader_runs(run_id) VALUES(?)'
  );
  for (const row of db
    .prepare("SELECT key FROM app_metadata WHERE key LIKE 'reader-dismissed-run:v1:%'")
    .all() as { key: string }[]) {
    const rest = row.key.slice('reader-dismissed-run:v1:'.length);
    const sep = rest.lastIndexOf(':');
    if (sep > 0) {
      const runId = rest.slice(sep + 1);
      if (runId && liveRun.get(runId)) insertDismissedRun.run(runId);
    }
  }
  db.prepare("DELETE FROM app_metadata WHERE key LIKE 'reader-dismissed-run:v1:%'").run();

  const insertSceneTitle = db.prepare(
    'INSERT OR REPLACE INTO scene_titles(source_id,title) VALUES(?,?)'
  );
  for (const row of db
    .prepare("SELECT key,value FROM app_metadata WHERE key LIKE 'source-title:%'")
    .all() as { key: string; value: string }[]) {
    const sourceId = row.key.slice('source-title:'.length);
    if (sourceId && liveSource.get(sourceId)) insertSceneTitle.run(sourceId, row.value);
  }
  db.prepare("DELETE FROM app_metadata WHERE key LIKE 'source-title:%'").run();

  const insertIllustrationPresentation = db.prepare(
    'INSERT OR REPLACE INTO illustration_presentations(source_id,body) VALUES(?,?)'
  );
  for (const row of db
    .prepare("SELECT key,value FROM app_metadata WHERE key LIKE 'illustration-presentation:%'")
    .all() as { key: string; value: string }[]) {
    const sourceId = row.key.slice('illustration-presentation:'.length);
    if (sourceId && liveSource.get(sourceId))
      insertIllustrationPresentation.run(sourceId, row.value);
  }
  db.prepare("DELETE FROM app_metadata WHERE key LIKE 'illustration-presentation:%'").run();

  const insertIllustrationContinuity = db.prepare(
    'INSERT OR REPLACE INTO illustration_continuity(chat_id,body) VALUES(?,?)'
  );
  for (const row of db
    .prepare("SELECT key,value FROM app_metadata WHERE key LIKE 'illustration-continuity:%'")
    .all() as { key: string; value: string }[]) {
    const chatId = row.key.slice('illustration-continuity:'.length);
    if (chatId && liveChat.get(chatId)) insertIllustrationContinuity.run(chatId, row.value);
  }
  db.prepare("DELETE FROM app_metadata WHERE key LIKE 'illustration-continuity:%'").run();

  const insertActivityAck = db.prepare(
    'INSERT OR IGNORE INTO activity_acknowledgements(chat_id,key_hash,activity_key) VALUES(?,?,?)'
  );
  for (const row of db
    .prepare("SELECT key,value FROM app_metadata WHERE key LIKE 'activity-feed:ack:v1:%'")
    .all() as { key: string; value: string }[]) {
    const rest = row.key.slice('activity-feed:ack:v1:'.length);
    const sep = rest.lastIndexOf(':');
    if (sep > 0) {
      const chatId = rest.slice(0, sep);
      const keyHash = rest.slice(sep + 1);
      if (chatId && keyHash && liveChat.get(chatId)) {
        insertActivityAck.run(chatId, keyHash, row.value);
      }
    }
  }
  db.prepare("DELETE FROM app_metadata WHERE key LIKE 'activity-feed:ack:v1:%'").run();

  const insertHelperRead = db.prepare(
    'INSERT OR REPLACE INTO helper_conversation_reads(conversation_id,read_activity_seq) VALUES(?,?)'
  );
  for (const row of db
    .prepare("SELECT key,value FROM app_metadata WHERE key LIKE 'helper-read:v1:%'")
    .all() as { key: string; value: string }[]) {
    const conversationId = row.key.slice('helper-read:v1:'.length);
    const seq = Number(row.value);
    if (conversationId && Number.isFinite(seq) && liveHelperConversation.get(conversationId)) {
      insertHelperRead.run(conversationId, seq);
    }
  }
  db.prepare("DELETE FROM app_metadata WHERE key LIKE 'helper-read:v1:%'").run();

  const insertBotDefaults = db.prepare(
    'INSERT OR REPLACE INTO bot_defaults(bot_id,body) VALUES(?,?)'
  );
  for (const row of db
    .prepare("SELECT key,value FROM app_metadata WHERE key LIKE 'bot-defaults:%'")
    .all() as { key: string; value: string }[]) {
    const botId = row.key.slice('bot-defaults:'.length);
    if (botId) insertBotDefaults.run(botId, row.value);
  }
  db.prepare("DELETE FROM app_metadata WHERE key LIKE 'bot-defaults:%'").run();

  pruneThemeAssets(db, 'abandoned');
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
  if (previous === 15 || previous === 16 || previous === 17 || previous === 18) {
    createPreMigrationBackup(db, dbPath, previous);
    db.exec('PRAGMA foreign_keys=OFF');
    try {
      db.exec('BEGIN IMMEDIATE');
      if (previous === 15) migrateV15ToV16(db);
      if (previous <= 16) migrateV16ToV17(db);
      if (previous <= 17) migrateV17ToV18(db);
      migrateV18ToV19(db);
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
    initManuscriptSearch(db);
    initDatabaseReadIndexes(db);
    db.exec(`PRAGMA user_version=${DATABASE_SCHEMA_VERSION}; COMMIT`);
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw error;
  }
}
