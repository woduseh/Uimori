import { randomUUID } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { moveAgentPermissionsOutOfPromptWorkspace } from '../helper/agent-permissions.js';
import { initDatabaseReadIndexes } from './database-performance.js';
import { initExecutionDiagnostics } from '../execution/execution-diagnostics.js';
import { initIllustrations } from '../illustration/illustration-settings.js';
import { initLibraryFolderCovers } from '../library/library-organization.js';
import { initLoreContextDefaults } from '../story/lore-context-defaults.js';
import { initOutline, initOutlineFocus, initOutlineWorkspace } from '../story/outline-store.js';
import { initPushSchema } from '../push-schema.js';
import { initReadingState } from '../chat/reading-state.js';
import { initRequestFilesSchema } from '../execution/request-file-storage.js';
import { initSceneContext } from '../chat/scene-context.js';
import { initManuscriptSearch, initSearchTrigrams } from '../chat/search-schema.js';
import { initStoryGuide } from '../story/story-guide-store.js';
import { initThemeAssets, pruneThemeAssets, themeAssetHashes } from '../library/theme-assets.js';
import { blobStoreDir, hydrateDatabaseBlobs, writeExternalBlob } from './blob-store.js';
import { imageDataHashes, queueImageCleanup } from './unused-data.js';
import { buildVersionMetadata } from './version-summary.js';

export const DATABASE_SCHEMA_VERSION = 18;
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

function initHelperSeeds(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS helper_seed_messages (
    id TEXT PRIMARY KEY,conversation_id TEXT NOT NULL REFERENCES helper_conversations(id) ON DELETE CASCADE,
    ordinal INTEGER NOT NULL,role TEXT NOT NULL CHECK(role IN ('user','assistant')),
    text TEXT NOT NULL,created_at TEXT NOT NULL,UNIQUE(conversation_id,ordinal)
  );
  CREATE TABLE IF NOT EXISTS helper_message_changes (
    message_id TEXT PRIMARY KEY,
    conversation_id TEXT NOT NULL REFERENCES helper_conversations(id) ON DELETE CASCADE,
    text TEXT,deleted INTEGER NOT NULL DEFAULT 0 CHECK(deleted IN (0,1))
  );
  CREATE INDEX IF NOT EXISTS helper_message_changes_conversation ON helper_message_changes(conversation_id);`);
  db.exec(`CREATE TABLE IF NOT EXISTS helper_conversation_groups (
    id TEXT PRIMARY KEY,title TEXT NOT NULL,revision INTEGER NOT NULL,creation_key TEXT NOT NULL UNIQUE,creation_title TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS helper_conversation_memberships (
    conversation_id TEXT PRIMARY KEY REFERENCES helper_conversations(id) ON DELETE CASCADE,
    group_id TEXT NOT NULL REFERENCES helper_conversation_groups(id) ON DELETE CASCADE
  );`);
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

function createV16Tables(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS event_sequence (
      id INTEGER PRIMARY KEY CHECK(id=1),
      seq INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS prompt_workspace_state (
      id INTEGER PRIMARY KEY CHECK(id=1),
      seq INTEGER NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS response_stream_sequence (
      id INTEGER PRIMARY KEY CHECK(id=1),
      seq INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS scene_titles (
      source_id TEXT PRIMARY KEY REFERENCES sources(id) ON DELETE CASCADE,
      title TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS dismissed_reader_runs (
      run_id TEXT PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS illustration_presentations (
      source_id TEXT PRIMARY KEY REFERENCES sources(id) ON DELETE CASCADE,
      body TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS illustration_continuity (
      chat_id TEXT PRIMARY KEY REFERENCES chats(id) ON DELETE CASCADE,
      body TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS activity_acknowledgements (
      chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
      key_hash TEXT NOT NULL,
      activity_key TEXT NOT NULL,
      PRIMARY KEY(chat_id, key_hash)
    );
    CREATE TABLE IF NOT EXISTS helper_conversation_reads (
      conversation_id TEXT PRIMARY KEY REFERENCES helper_conversations(id) ON DELETE CASCADE,
      read_activity_seq INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS bot_defaults (
      bot_id TEXT PRIMARY KEY,
      body TEXT NOT NULL
    );
  `);
}

function createV17Tables(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS scene_memos (
      source_id TEXT PRIMARY KEY REFERENCES sources(id) ON DELETE CASCADE,
      memo TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS chat_world_state (
      chat_id TEXT PRIMARY KEY REFERENCES chats(id) ON DELETE CASCADE,
      revision INTEGER NOT NULL DEFAULT 1,
      body TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);
}

function migrateV16ToV17(db: DatabaseSync) {
  createV17Tables(db);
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

function createV18Tables(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS resource_undo_entries (
      kind TEXT NOT NULL,
      id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      saved_revision INTEGER NOT NULL,
      model TEXT NOT NULL,
      PRIMARY KEY(kind, id, seq)
    );
    CREATE INDEX IF NOT EXISTS resource_undo_entries_revision
      ON resource_undo_entries(kind, id, saved_revision);
  `);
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
  createV18Tables(db);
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
  initStoryGuide(db);
  initHelperSeeds(db);
  initRequestFilesSchema(db);
  initSceneContext(db);
  initSearchTrigrams(db);
  initDatabaseReadIndexes(db);
  initExecutionDiagnostics(db);
  initThemeAssets(db);
  initLibraryFolderCovers(db);
  initOutlineFocus(db);
  dropHelperChangesInTransaction(db);
  moveAgentPermissionsOutOfPromptWorkspace(db);
  createV16Tables(db);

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
  initializeFresh: () => void,
  dbPath?: string
): void {
  const previous = databaseSchemaVersion(db);
  if (previous === DATABASE_SCHEMA_VERSION) {
    pruneThemeAssets(db, 'abandoned');
    return;
  }
  if (previous === 15 || previous === 16 || previous === 17) {
    createPreMigrationBackup(db, dbPath, previous);
    db.exec('PRAGMA foreign_keys=OFF');
    try {
      db.exec('BEGIN IMMEDIATE');
      if (previous === 15) migrateV15ToV16(db);
      if (previous <= 16) migrateV16ToV17(db);
      migrateV17ToV18(db);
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
    initHelperSeeds(db);
    initRequestFilesSchema(db);
    initStoryGuide(db);
    initSceneContext(db);
    initIllustrations(db);
    initExecutionDiagnostics(db);
    initThemeAssets(db);
    initLibraryFolderCovers(db);
    initOutline(db);
    initLoreContextDefaults(db);
    db.exec(`
        CREATE TABLE app_metadata(key TEXT PRIMARY KEY,value TEXT NOT NULL);
        CREATE TABLE image_blobs(hash TEXT PRIMARY KEY,mime TEXT NOT NULL,bytes BLOB,byte_length INTEGER);
        CREATE TABLE chat_lore_state(chat_id TEXT PRIMARY KEY REFERENCES chats(id) ON DELETE CASCADE,source_id TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,body TEXT NOT NULL);
        CREATE TABLE import_operations(key TEXT PRIMARY KEY,digest TEXT NOT NULL,result TEXT NOT NULL);
        CREATE TABLE chat_variable_states(chat_id TEXT PRIMARY KEY REFERENCES chats(id) ON DELETE CASCADE,revision INTEGER NOT NULL,values_json TEXT NOT NULL);
        CREATE TABLE chat_variable_journal(chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,request_key TEXT NOT NULL,payload_hash TEXT NOT NULL,revision INTEGER NOT NULL,created_at TEXT NOT NULL,PRIMARY KEY(chat_id,request_key));
        CREATE TABLE chat_variable_outputs(source_id TEXT PRIMARY KEY REFERENCES sources(id) ON DELETE CASCADE,body TEXT NOT NULL);
        CREATE TABLE maintenance(id INTEGER PRIMARY KEY CHECK(id=1),epoch INTEGER NOT NULL,status TEXT NOT NULL CHECK(status IN ('open','closed')),reason TEXT,updated_at TEXT NOT NULL);
        CREATE TABLE image_cleanup_candidates(hash TEXT PRIMARY KEY);
        CREATE TABLE anthropic_batches(attempt_id TEXT PRIMARY KEY REFERENCES attempts(id),run_id TEXT NOT NULL REFERENCES runs(id),ordinal INTEGER NOT NULL,batch_id TEXT UNIQUE,custom_id TEXT NOT NULL,request_sha256 TEXT NOT NULL,status TEXT NOT NULL,result TEXT,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,UNIQUE(run_id,ordinal));
        CREATE INDEX anthropic_batches_run ON anthropic_batches(run_id,ordinal);
      `);
    createV16Tables(db);
    createV17Tables(db);
    createV18Tables(db);
    db.prepare('INSERT INTO event_sequence(id,seq) VALUES(1,0)').run();
    db.prepare('INSERT OR IGNORE INTO response_stream_sequence(id,seq) VALUES(1,0)').run();
    db.prepare('INSERT INTO app_metadata VALUES(?,?)').run('format', FORMAT);
    db.prepare('INSERT INTO app_metadata VALUES(?,?)').run(
      'usage-coverage-since',
      new Date().toISOString()
    );
    initManuscriptSearch(db);
    initReadingState(db);
    initPushSchema(db);
    initOutlineWorkspace(db);
    initOutlineFocus(db);
    initDatabaseReadIndexes(db);
    db.exec(`PRAGMA user_version=${DATABASE_SCHEMA_VERSION}; COMMIT`);
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw error;
  }
}
