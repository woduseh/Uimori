import { afterEach, expect, test } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { Store } from '../server/store.js';
import { hasWorkspaceBackupMarker } from '../server/db/workspace-backup.js';
import { createFixtureChat } from './fixtures/chat.js';
import { completedSource } from './fixtures/story.js';
import {
  DATABASE_SCHEMA_VERSION,
  databaseSchemaVersion,
  initializeDatabaseSchema,
} from '../server/db/database-schema.js';
const paths: string[] = [];
afterEach(() => {
  for (const path of paths.splice(0)) rmSync(path, { recursive: true, force: true });
});
function file() {
  const directory = mkdtempSync(join(tmpdir(), 'uimori-schema-'));
  paths.push(directory);
  return join(directory, 'app.sqlite');
}
test('current schema initializes and remains readable after an extra query index', () => {
  const path = file(),
    first = new Store(path);
  expect(databaseSchemaVersion(first.db)).toBe(DATABASE_SCHEMA_VERSION);
  expect(
    first.db.prepare("SELECT name FROM sqlite_schema WHERE name='execution_tool_diagnostics'").get()
  ).toBeTruthy();
  expect(
    first.db.prepare("SELECT name FROM sqlite_schema WHERE name='event_sequence'").get()
  ).toBeTruthy();
  expect(
    first.db.prepare("SELECT name FROM sqlite_schema WHERE name='scene_titles'").get()
  ).toBeTruthy();
  first.db.exec('CREATE INDEX optional_user_index ON sources(created_at)');
  first.close();
  const next = new Store(path);
  try {
    expect(databaseSchemaVersion(next.db)).toBe(DATABASE_SCHEMA_VERSION);
    expect(
      next.db
        .prepare("SELECT name FROM sqlite_schema WHERE name='execution_tool_diagnostics'")
        .get()
    ).toBeTruthy();
    expect(
      next.db.prepare("SELECT name FROM sqlite_schema WHERE name='optional_user_index'").get()
    ).toBeTruthy();
    expect(
      next.db
        .prepare("SELECT name FROM sqlite_schema WHERE name='branches' OR sql LIKE '%branch_id%'")
        .all()
    ).toEqual([]);
  } finally {
    next.close();
  }
});
test('a database and its backup with helper change records open with saved text and drop the records', () => {
  const path = file(),
    first = new Store(path);
  const chat = createFixtureChat(first, 'Existing chat');
  const sourceId = completedSource(first, chat.id, 'Saved scene text.').id;
  const savedText = first.source(sourceId).text;
  const baselineImage = 'a'.repeat(64);
  const baselineThemeAsset = 'b'.repeat(64);
  first.db
    .prepare('INSERT INTO image_blobs(hash,mime,bytes) VALUES(?,?,?)')
    .run(baselineImage, 'image/png', Buffer.from('baseline-only image'));
  first.db
    .prepare('INSERT INTO theme_assets(hash,kind,mime,bytes,created_at) VALUES(?,?,?,?,?)')
    .run(
      baselineThemeAsset,
      'image',
      'image/png',
      Buffer.from('baseline-only asset'),
      new Date().toISOString()
    );
  first.db.exec(`CREATE TABLE helper_changes(
    task_id TEXT NOT NULL,
    domain TEXT NOT NULL,target_id TEXT NOT NULL,chat_id TEXT,source_id TEXT,
    position INTEGER NOT NULL,baseline TEXT,entries TEXT NOT NULL,
    text_removed TEXT CHECK(text_removed IN ('deleted','expired')),updated_at TEXT NOT NULL,
    result TEXT,foreign_edit INTEGER NOT NULL DEFAULT 0,rolled_back_at TEXT,
    PRIMARY KEY(task_id,domain,target_id));
  CREATE INDEX helper_changes_chat ON helper_changes(chat_id);
  CREATE INDEX helper_changes_source ON helper_changes(source_id);`);
  const insert = first.db.prepare(
    'INSERT INTO helper_changes(task_id,domain,target_id,chat_id,source_id,position,baseline,entries,updated_at,result) VALUES(?,?,?,?,?,?,?,?,?,?)'
  );
  const now = new Date().toISOString();
  insert.run(
    'legacy-task-1',
    'scene',
    `${sourceId}:original`,
    chat.id,
    sourceId,
    1,
    JSON.stringify('Earlier text'),
    '[]',
    now,
    'f'.repeat(64)
  );
  insert.run(
    'legacy-task-1',
    'resource',
    'content:bot-1',
    null,
    null,
    2,
    JSON.stringify({ portrait: baselineImage }),
    '[]',
    now,
    null
  );
  insert.run(
    'legacy-task-1',
    'resource',
    'theme:theme-1',
    null,
    null,
    3,
    JSON.stringify({ assets: [{ hash: baselineThemeAsset }] }),
    '[]',
    now,
    null
  );
  first.db.exec('PRAGMA user_version=15');
  first.close();
  const backup = join(dirname(path), 'restored.sqlite');
  writeFileSync(backup, readFileSync(path));

  for (const opened of [backup, path]) {
    const next = new Store(opened);
    try {
      expect(databaseSchemaVersion(next.db)).toBe(DATABASE_SCHEMA_VERSION);
      expect(
        next.db.prepare("SELECT name FROM sqlite_schema WHERE name LIKE 'helper_changes%'").all()
      ).toEqual([]);
      expect(next.chat(chat.id).title).toBe('Existing chat');
      expect(next.source(sourceId).text).toBe(savedText);
      expect(next.db.prepare('SELECT hash FROM image_cleanup_candidates').all()).toEqual([
        { hash: baselineImage },
      ]);
      expect(
        next.db.prepare('SELECT hash FROM theme_assets WHERE hash=?').get(baselineThemeAsset)
      ).toBeUndefined();
    } finally {
      next.close();
    }
  }
});

test('migrating v15 to current creates a VACUUM INTO pre-migration backup and promotes domain app_metadata keys', () => {
  const path = file(),
    first = new Store(path);
  const chat = createFixtureChat(first, 'Legacy v15 chat');
  const source = completedSource(first, chat.id, 'Legacy scene prose.');
  const pinnedAt = '2026-01-02T03:04:05.000Z';
  first.db.prepare('UPDATE chats SET pinned_at=NULL WHERE id=?').run(chat.id);
  first.db.prepare('DELETE FROM dismissed_reader_runs WHERE run_id=?').run(source.runId);
  first.db
    .prepare('INSERT OR REPLACE INTO app_metadata(key,value) VALUES(?,?)')
    .run(`chat-pin:${chat.id}`, pinnedAt);
  first.db
    .prepare('INSERT OR REPLACE INTO app_metadata(key,value) VALUES(?,?)')
    .run(`source-title:${source.id}`, 'Migrated Scene Title');
  first.db
    .prepare('INSERT OR REPLACE INTO app_metadata(key,value) VALUES(?,?)')
    .run(`reader-dismissed-run:v1:${chat.id}:${source.runId}`, '1');
  first.db
    .prepare('INSERT OR REPLACE INTO app_metadata(key,value) VALUES(?,?)')
    .run('helper-read:v1:legacy-conv', '7');
  first.db
    .prepare('INSERT OR REPLACE INTO app_metadata(key,value) VALUES(?,?)')
    .run('bot-defaults:bot-legacy', JSON.stringify({ revision: 2, persona: { mode: 'inherit' } }));
  first.db
    .prepare('INSERT OR REPLACE INTO app_metadata(key,value) VALUES(?,?)')
    .run(
      'events:prompt-workspace.updated:v1',
      JSON.stringify({ seq: 99, at: '2026-01-02T03:04:05.000Z' })
    );
  first.db.exec('PRAGMA user_version=15');
  first.close();

  const migrated = new Store(path);
  try {
    expect(databaseSchemaVersion(migrated.db)).toBe(DATABASE_SCHEMA_VERSION);
    expect(migrated.chat(chat.id).pinnedAt).toBe(pinnedAt);
    expect(
      migrated.db.prepare('SELECT title FROM scene_titles WHERE source_id=?').get(source.id)
    ).toEqual({ title: 'Migrated Scene Title' });
    expect(
      migrated.db
        .prepare('SELECT run_id FROM dismissed_reader_runs WHERE run_id=?')
        .get(source.runId)
    ).toEqual({ run_id: source.runId });
    expect(
      migrated.db.prepare('SELECT body FROM bot_defaults WHERE bot_id=?').get('bot-legacy')
    ).toBeTruthy();
    expect(migrated.db.prepare('SELECT seq FROM event_sequence WHERE id=1').get()).toEqual({
      seq: 99,
    });
    expect(
      migrated.db
        .prepare(
          "SELECT key FROM app_metadata WHERE key LIKE 'chat-pin:%' OR key LIKE 'source-title:%' OR key LIKE 'reader-dismissed-run:v1:%' OR key LIKE 'helper-read:v1:%' OR key LIKE 'bot-defaults:%' OR key='events:prompt-workspace.updated:v1'"
        )
        .all()
    ).toEqual([]);
    expect(migrated.db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    expect(migrated.db.prepare('PRAGMA integrity_check').get()!.integrity_check).toBe('ok');

    const preBackups = readdirSync(dirname(path)).filter((name) =>
      name.startsWith(`app.sqlite.pre-v${DATABASE_SCHEMA_VERSION}-from-v15-`)
    );
    expect(preBackups).toHaveLength(1);
    const snapshotDb = new DatabaseSync(join(dirname(path), preBackups[0]), { readOnly: true });
    try {
      expect(hasWorkspaceBackupMarker(snapshotDb)).toBe(true);
      expect(hasWorkspaceBackupMarker(migrated.db)).toBe(false);
      expect(Number(snapshotDb.prepare('PRAGMA user_version').get()!.user_version)).toBe(15);
      expect(
        snapshotDb
          .prepare('SELECT value FROM app_metadata WHERE key=?')
          .get(`source-title:${source.id}`)
      ).toEqual({ value: 'Migrated Scene Title' });
    } finally {
      snapshotDb.close();
    }
  } finally {
    migrated.close();
  }
});

test('pre-migration backup uses UIMORI_BACKUP_DIR when set and skips redundant backup in probe maintenance mode', () => {
  const backupDir = mkdtempSync(join(tmpdir(), 'uimori-prebackup-dir-'));
  paths.push(backupDir);
  const path = file();
  const first = new Store(path);
  first.db.exec('PRAGMA user_version=15');
  first.close();

  const previousBackupDir = process.env.UIMORI_BACKUP_DIR;
  const previousMaintenance = process.env.UIMORI_MAINTENANCE;
  try {
    process.env.UIMORI_BACKUP_DIR = backupDir;
    delete process.env.UIMORI_MAINTENANCE;
    const migrated = new Store(path);
    migrated.close();
    expect(
      readdirSync(backupDir).filter((name) =>
        name.startsWith(`app.sqlite.pre-v${DATABASE_SCHEMA_VERSION}-from-v15-`)
      )
    ).toHaveLength(1);
    expect(
      readdirSync(dirname(path)).filter((name) =>
        name.startsWith(`app.sqlite.pre-v${DATABASE_SCHEMA_VERSION}-from-v15-`)
      )
    ).toHaveLength(0);

    const probePath = file();
    const probeSeed = new Store(probePath);
    probeSeed.db.exec('PRAGMA user_version=15');
    probeSeed.close();
    process.env.UIMORI_MAINTENANCE = '1';
    const probeOpened = new Store(probePath);
    probeOpened.close();
    expect(
      readdirSync(backupDir).filter((name) =>
        name.startsWith(`app.sqlite.pre-v${DATABASE_SCHEMA_VERSION}-from-v15-`)
      )
    ).toHaveLength(1);
  } finally {
    if (previousBackupDir === undefined) delete process.env.UIMORI_BACKUP_DIR;
    else process.env.UIMORI_BACKUP_DIR = previousBackupDir;
    if (previousMaintenance === undefined) delete process.env.UIMORI_MAINTENANCE;
    else process.env.UIMORI_MAINTENANCE = previousMaintenance;
  }
});

test.each([14, DATABASE_SCHEMA_VERSION + 1])(
  'unsupported schema %s is refused before changing source bytes',
  (version) => {
    const path = file(),
      db = new DatabaseSync(path);
    db.exec(
      `CREATE TABLE app_metadata(key TEXT PRIMARY KEY,value TEXT); INSERT INTO app_metadata VALUES('format','uimori-personal-v1'); CREATE TABLE retained(text TEXT); INSERT INTO retained VALUES('original'); PRAGMA user_version=${version}`
    );
    db.close();
    const before = readFileSync(path);
    expect(() => new Store(path)).toThrow(`DATABASE_VERSION_UNSUPPORTED:${version}`);
    expect(readFileSync(path)).toEqual(before);
  }
);
test('a different format using the current version is refused without writes', () => {
  const version = DATABASE_SCHEMA_VERSION;
  const path = file(),
    db = new DatabaseSync(path);
  db.exec(`CREATE TABLE unrelated(id TEXT); PRAGMA user_version=${version}`);
  db.close();
  const before = readFileSync(path);
  expect(() => new Store(path)).toThrow(`DATABASE_FORMAT_MISMATCH:${version}`);
  expect(readFileSync(path)).toEqual(before);
});
test('unversioned nonempty databases are not inferred or overwritten', () => {
  const db = new DatabaseSync(file());
  try {
    db.exec('CREATE TABLE another_application(id TEXT)');
    expect(() => databaseSchemaVersion(db)).toThrow(/not an empty/);
  } finally {
    db.close();
  }
});
test('failed fresh initialization rolls back its tables and version', () => {
  const db = new DatabaseSync(file());
  try {
    expect(() =>
      initializeDatabaseSchema(db, () => {
        db.exec('CREATE TABLE temporary_data(id TEXT)');
        throw new Error('synthetic failure');
      })
    ).toThrow('synthetic failure');
    expect(databaseSchemaVersion(db)).toBe(0);
    expect(
      db.prepare("SELECT 1 FROM sqlite_schema WHERE name='temporary_data'").get()
    ).toBeUndefined();
  } finally {
    db.close();
  }
});

test('migrating v16 to current creates pre-migration backup, adds story guide cards column, drops retired tables, and backfills forked_from_chat_id', () => {
  const path = file();
  const first = new Store(path);
  const parent = createFixtureChat(first, 'Original timeline');
  const child = createFixtureChat(first, 'Forked timeline');
  const source = completedSource(first, parent.id, 'Opening scene.');
  first.db
    .prepare('UPDATE chats SET forked_from_chat_id=NULL, forked_from_source_id=NULL WHERE id=?')
    .run(child.id);
  first.event(
    child.id,
    'chat.forked',
    JSON.stringify({ chatId: parent.id, fromRevision: source.id, title: child.title })
  );
  first.db.exec('PRAGMA user_version=16');
  first.close();

  const migrated = new Store(path);
  try {
    expect(databaseSchemaVersion(migrated.db)).toBe(DATABASE_SCHEMA_VERSION);
    expect(migrated.chat(child.id).forkedFromChatId).toBe(parent.id);
    expect(migrated.chat(child.id).forkedFromSourceId).toBe(source.id);
    expect(
      migrated.db.prepare("SELECT name FROM sqlite_schema WHERE name='scene_memos'").get()
    ).toBeUndefined();
    expect(
      migrated.db.prepare("SELECT name FROM sqlite_schema WHERE name='chat_world_state'").get()
    ).toBeUndefined();
    expect(
      migrated.db
        .prepare('PRAGMA table_info(chat_story_guides)')
        .all()
        .some((col) => String(col.name) === 'cards')
    ).toBe(true);
    expect(
      readdirSync(dirname(path)).filter((name) =>
        name.startsWith(`app.sqlite.pre-v${DATABASE_SCHEMA_VERSION}-from-v16-`)
      )
    ).toHaveLength(1);
    expect(migrated.db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  } finally {
    migrated.close();
  }
});

function normalizeSql(sql: string | null): string {
  return String(sql ?? '')
    .replace(/\s+/gu, ' ')
    .replace(/\s*\(\s*/gu, '(')
    .replace(/\s*\)\s*/gu, ')')
    .replace(/\s*,\s*/gu, ',')
    .trim();
}

function normalizedSchema(db: DatabaseSync) {
  const objects = db
    .prepare(
      "SELECT type, name, tbl_name, sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name"
    )
    .all() as { type: string; name: string; tbl_name: string; sql: string | null }[];
  const tables = objects
    .filter((row) => row.type === 'table')
    .map((row) => {
      const quoted = `"${row.name.replaceAll('"', '""')}"`;
      const columns = (
        db.prepare(`PRAGMA table_info(${quoted})`).all() as {
          name: string;
          type: string;
          notnull: number;
          dflt_value: string | null;
          pk: number;
        }[]
      )
        .map(({ name, type, notnull, dflt_value, pk }) => ({
          name,
          type,
          notnull: Number(notnull),
          dflt_value: dflt_value === null ? null : String(dflt_value),
          pk: Number(pk),
        }))
        .sort((a, b) => a.name.localeCompare(b.name));
      const foreignKeys = (
        db.prepare(`PRAGMA foreign_key_list(${quoted})`).all() as {
          table: string;
          from: string;
          to: string;
          on_update: string;
          on_delete: string;
        }[]
      )
        .map(({ table, from, to, on_update, on_delete }) => ({
          table,
          from,
          to,
          on_update,
          on_delete,
        }))
        .sort((a, b) =>
          `${a.from}:${a.table}:${a.to}`.localeCompare(`${b.from}:${b.table}:${b.to}`)
        );
      const uniqueConstraints = (
        db.prepare(`PRAGMA index_list(${quoted})`).all() as {
          name: string;
          unique: number;
          origin: string;
        }[]
      )
        .filter((idx) => idx.origin === 'u')
        .map((idx) =>
          (
            db.prepare(`PRAGMA index_info("${idx.name.replaceAll('"', '""')}")`).all() as {
              name: string | null;
            }[]
          ).map((col) => col.name)
        )
        .sort((a, b) => a.join(',').localeCompare(b.join(',')));
      return { name: row.name, columns, foreignKeys, uniqueConstraints };
    });
  const indexes = objects
    .filter((row) => row.type === 'index' && row.sql !== null)
    .map((row) => ({
      name: row.name,
      table: row.tbl_name,
      sql: normalizeSql(row.sql),
    }));
  const triggers = objects
    .filter((row) => row.type === 'trigger')
    .map((row) => ({
      name: row.name,
      table: row.tbl_name,
      sql: normalizeSql(row.sql),
    }));
  const views = objects
    .filter((row) => row.type === 'view')
    .map((row) => ({
      name: row.name,
      sql: normalizeSql(row.sql),
    }));
  return { tables, indexes, triggers, views };
}

test('fresh v27 schema matches migrated v15->v27, v16->v27, v18->v27, v26->v27, and v0.18.0 snapshot schemas', () => {
  const fresh = new Store(file());

  const v15SnapshotPath = file();
  const snapshot = join(import.meta.dirname, 'fixtures', 'backup-horizon-0.18.0', 'snapshot.db.gz');
  writeFileSync(v15SnapshotPath, gunzipSync(readFileSync(snapshot)));
  const migratedFromV018 = new Store(v15SnapshotPath);

  const v15CleanPath = file();
  const v15Seed = new Store(v15CleanPath);
  v15Seed.db.exec(`
    DROP TABLE IF EXISTS scene_memos;
    DROP TABLE IF EXISTS chat_world_state;
    DROP TABLE IF EXISTS event_sequence;
    DROP TABLE IF EXISTS prompt_workspace_state;
    DROP TABLE IF EXISTS response_stream_sequence;
    DROP TABLE IF EXISTS scene_titles;
    DROP TABLE IF EXISTS dismissed_reader_runs;
    DROP TABLE IF EXISTS illustration_presentations;
    DROP TABLE IF EXISTS illustration_continuity;
    DROP TABLE IF EXISTS activity_acknowledgements;
    DROP TABLE IF EXISTS helper_conversation_reads;
    DROP TABLE IF EXISTS bot_defaults;
    ALTER TABLE chats DROP COLUMN pinned_at;
    ALTER TABLE chats DROP COLUMN forked_from_chat_id;
    ALTER TABLE chats DROP COLUMN forked_from_source_id;
    ALTER TABLE chat_story_guides DROP COLUMN cards;
    PRAGMA user_version=15;
  `);
  v15Seed.close();
  const migratedFromCleanV15 = new Store(v15CleanPath);

  const v16Path = file();
  const v16Seed = new Store(v16Path);
  v16Seed.db.exec(`
    DROP TABLE IF EXISTS scene_memos;
    DROP TABLE IF EXISTS chat_world_state;
    ALTER TABLE chats DROP COLUMN forked_from_chat_id;
    ALTER TABLE chats DROP COLUMN forked_from_source_id;
    ALTER TABLE chat_story_guides DROP COLUMN cards;
    PRAGMA user_version=16;
  `);
  v16Seed.close();
  const migratedFromV16 = new Store(v16Path);

  const v18Path = file();
  const v18Seed = new Store(v18Path);
  v18Seed.db.exec('PRAGMA foreign_keys=OFF;');
  v18Seed.db.exec(`
    DROP TABLE IF EXISTS chat_author_notes;
    CREATE TABLE author_notes(id TEXT PRIMARY KEY,chat_id TEXT NOT NULL,entry TEXT NOT NULL,retired_at TEXT,replaces_id TEXT);
    CREATE TABLE author_note_heads(chat_id TEXT PRIMARY KEY,revision INTEGER NOT NULL);
    CREATE TABLE author_note_commands(chat_id TEXT NOT NULL,request_key TEXT NOT NULL,PRIMARY KEY(chat_id,request_key));
    CREATE TABLE chat_folders(id TEXT PRIMARY KEY,bot_id TEXT NOT NULL,name TEXT NOT NULL,sort_position INTEGER NOT NULL);
    CREATE TABLE chat_option_operations(id TEXT PRIMARY KEY,chat_id TEXT NOT NULL);
    CREATE TABLE outline_batches(id TEXT PRIMARY KEY,chat_id TEXT NOT NULL);
    CREATE TABLE helper_artifacts(id TEXT PRIMARY KEY);
    CREATE TABLE helper_artifact_jobs(id TEXT PRIMARY KEY);
    ALTER TABLE chat_organization ADD COLUMN folder_id TEXT;
    CREATE TABLE helper_task_attempts(task_id TEXT NOT NULL,attempt_id TEXT PRIMARY KEY,purpose TEXT NOT NULL,segment INTEGER NOT NULL,artifact_job_id TEXT);
    PRAGMA user_version=18;
  `);
  v18Seed.close();
  const migratedFromV18 = new Store(v18Path);

  const v26Path = file();
  const v26Seed = new Store(v26Path);
  v26Seed.db.exec('PRAGMA foreign_keys=OFF;');
  v26Seed.db.exec(`
    DROP INDEX IF EXISTS narrative_event_source_seq;
    DROP INDEX IF EXISTS narrative_event_root_seq;
    DROP INDEX IF EXISTS narrative_ledger_chat_claim;
    DROP TABLE narrative_ledger_events;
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
      origin TEXT NOT NULL CHECK(origin IN ('author','mcp','handover','reanchored')),
      payload TEXT NOT NULL,
      created_at TEXT NOT NULL,
      FOREIGN KEY(chat_id, source_id) REFERENCES sources(chat_id, id) ON DELETE CASCADE
    );
    CREATE UNIQUE INDEX narrative_event_source_seq
      ON narrative_ledger_events(chat_id, source_id, seq) WHERE source_id IS NOT NULL;
    CREATE UNIQUE INDEX narrative_event_root_seq
      ON narrative_ledger_events(chat_id, seq) WHERE source_id IS NULL;
    CREATE INDEX narrative_ledger_chat_claim
      ON narrative_ledger_events(chat_id, claim_id, created_at, id);
    PRAGMA user_version=26;
  `);
  v26Seed.close();
  const migratedFromV26 = new Store(v26Path);

  try {
    const freshSchema = normalizedSchema(fresh.db);
    expect(normalizedSchema(migratedFromCleanV15.db)).toEqual(freshSchema);
    expect(normalizedSchema(migratedFromV16.db)).toEqual(freshSchema);
    expect(normalizedSchema(migratedFromV18.db)).toEqual(freshSchema);
    expect(normalizedSchema(migratedFromV26.db)).toEqual(freshSchema);
    expect(normalizedSchema(migratedFromV018.db)).toEqual(freshSchema);
  } finally {
    fresh.close();
    migratedFromV018.close();
    migratedFromCleanV15.close();
    migratedFromV16.close();
    migratedFromV18.close();
    migratedFromV26.close();
  }
});

test('migrateV18ToV19 preserves active-branch author notes despite abandoned-branch retirement and preserves visualCanon on completed illustrations', () => {
  const dbPath = file();
  const seed = new Store(dbPath);
  const nowIso = new Date().toISOString();
  seed.db.exec('PRAGMA foreign_keys=OFF;');
  seed.db
    .prepare(
      "INSERT INTO chats(id,title,head_revision,settings_revision,settings,created_at) VALUES('chat-1','Branch Test','s-main',1,'{}',?)"
    )
    .run(nowIso);
  seed.db
    .prepare(
      "INSERT INTO runs(id,chat_id,parent_revision,status,request,snapshot,request_key,command,source_revision,created_at,updated_at) VALUES('run-1','chat-1',NULL,'completed','r1','{}','rk1','{}','s-root',?,?),('run-2','chat-1','s-root','completed','r2','{}','rk2','{}','s-main',?,?),('run-3','chat-1','s-root','completed','r3','{}','rk3','{}','s-alt',?,?)"
    )
    .run(nowIso, nowIso, nowIso, nowIso, nowIso, nowIso);
  seed.db
    .prepare(
      "INSERT INTO sources(id,chat_id,parent_revision,run_id,text,hash,created_at) VALUES('s-root','chat-1',NULL,'run-1','root','h1',?),('s-main','chat-1','s-root','run-2','main','h2',?),('s-alt','chat-1','s-root','run-3','alt','h3',?)"
    )
    .run(nowIso, nowIso, nowIso);
  seed.db.exec(`
    DROP TABLE IF EXISTS chat_author_notes;
    CREATE TABLE author_notes(id TEXT PRIMARY KEY,chat_id TEXT NOT NULL,entry TEXT NOT NULL,retired_at TEXT,replaces_id TEXT);
    CREATE TABLE author_note_heads(chat_id TEXT PRIMARY KEY,revision INTEGER NOT NULL);
    CREATE TABLE author_note_commands(chat_id TEXT NOT NULL,request_key TEXT NOT NULL,PRIMARY KEY(chat_id,request_key));
  `);
  seed.db.prepare("INSERT INTO author_note_heads(chat_id,revision) VALUES('chat-1',3)").run();
  const insertNote = seed.db.prepare(
    'INSERT INTO author_notes(id,chat_id,entry,retired_at,replaces_id) VALUES(?,?,?,?,?)'
  );
  insertNote.run(
    'n-root',
    'chat-1',
    JSON.stringify({
      id: 'n-root',
      chatId: 'chat-1',
      atRevision: 's-root',
      atHash: 'h1',
      kind: 'author-note',
      text: 'Active note on root',
      declaration: { author: 'user', text: 'Active note on root' },
    }),
    null,
    null
  );
  insertNote.run(
    'n-alt-retire',
    'chat-1',
    JSON.stringify({
      id: 'n-alt-retire',
      chatId: 'chat-1',
      atRevision: 's-alt',
      atHash: 'h3',
      kind: 'author-note',
      text: '',
      declaration: { author: 'user', text: '' },
      retired: true,
    }),
    nowIso,
    'n-root'
  );
  seed.db
    .prepare(
      `INSERT INTO illustration_jobs(id,chat_id,source_revision,source_hash,origin,status,input,created_at,updated_at)
       VALUES('ill-1','chat-1','s-main','h2','manual','completed',?,?,?)`
    )
    .run(
      JSON.stringify({
        task: 'render',
        research: { prior: [], packagesHash: 'abc' },
        visualCanon: [{ name: 'Aria', appearance: 'silver hair' }],
        characterProfiles: [{ name: 'Aria', prompt: 'heavy' }],
        sceneAppearanceNotes: [{ summary: 'coat' }],
      }),
      nowIso,
      nowIso
    );
  seed.db.exec('PRAGMA user_version=18;');
  seed.close();

  const migrated = new Store(dbPath);
  try {
    const notesRow = migrated.db
      .prepare("SELECT revision, notes FROM chat_author_notes WHERE chat_id='chat-1'")
      .get() as { revision: number; notes: string };
    expect(notesRow.revision).toBe(3);
    const notes = JSON.parse(notesRow.notes) as { id: string; text: string }[];
    expect(notes.map((n) => n.id)).toEqual(['n-root']);
    expect(notes[0]?.text).toBe('Active note on root');

    const illInput = JSON.parse(
      String(
        migrated.db.prepare("SELECT input FROM illustration_jobs WHERE id='ill-1'").get()!.input
      )
    ) as Record<string, unknown>;
    expect(illInput.visualCanon).toEqual([{ name: 'Aria', appearance: 'silver hair' }]);
    expect(illInput.research).toBeUndefined();
    expect(illInput.characterProfiles).toBeUndefined();
    expect(illInput.sceneAppearanceNotes).toBeUndefined();
  } finally {
    migrated.close();
  }
});

test('schema-ddl.ts defines every CREATE TABLE exactly once', () => {
  const source = readFileSync(
    join(import.meta.dirname, '..', 'server', 'db', 'schema-ddl.ts'),
    'utf8'
  );
  const names = [...source.matchAll(/CREATE TABLE(?:\s+IF NOT EXISTS)?\s+([a-z0-9_]+)/giu)].map(
    (match) => match[1]!.toLowerCase()
  );
  const duplicates = names.filter((name, index) => names.indexOf(name) !== index);
  expect(duplicates).toEqual([]);
  expect(names.filter((name) => name === 'response_stream_sequence')).toHaveLength(1);
});
