import { afterEach, expect, test } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Store } from '../server/store.js';
import { HelperWorkspace } from '../server/helper/helper-workspace.js';
import { createFixtureChat } from './fixtures/chat.js';
import { readHelperTaskResults } from '../server/helper/helper-task-results.js';
import { completedSource } from './fixtures/illustration.js';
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
  const workspace = new HelperWorkspace(first);
  const conversation = workspace.open({ kind: 'chat', chatId: chat.id });
  const model = first.product.model({
    title: 'Local test',
    connectionId: first.product.connection({
      title: 'Local test',
      protocol: 'fixture-sse-v1',
      endpoint: 'http://127.0.0.1:9',
      enabled: true,
    }).id,
    modelId: 'fixture-schema',
    temperature: null,
    maxOutputTokens: 1024,
  });
  const task = workspace.enqueue(conversation.id, 'key', 'Edit', {
    scope: conversation.scope,
    model: first.product.modelSnapshot(model.id),
    history: [],
    persona: '',
    limits: { helperCalls: 1, totalCalls: 1 },
  });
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
    task_id TEXT NOT NULL REFERENCES helper_tasks(id) ON DELETE CASCADE,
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
    task.id,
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
    task.id,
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
    task.id,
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
      expect(new HelperWorkspace(next).conversation(conversation.id).id).toBe(conversation.id);
      expect(readHelperTaskResults(next, task.id)).toMatchObject({ taskId: task.id, results: [] });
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

test('migrating v15 to v16 creates a VACUUM INTO pre-migration backup and promotes domain app_metadata keys', () => {
  const path = file(),
    first = new Store(path);
  const chat = createFixtureChat(first, 'Legacy v15 chat');
  const source = completedSource(first, chat.id, 'Legacy scene prose.');
  const workspace = new HelperWorkspace(first);
  const conversation = workspace.open({ kind: 'chat', chatId: chat.id });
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
    .run(`helper-read:v1:${conversation.id}`, '7');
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
      migrated.db
        .prepare('SELECT read_activity_seq FROM helper_conversation_reads WHERE conversation_id=?')
        .get(conversation.id)
    ).toEqual({ read_activity_seq: 7 });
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

test('migrating v16 to v17 creates pre-migration backup, new v17 tables/columns, and backfills forked_from_chat_id', () => {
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
  first.db.exec(
    'DROP TABLE IF EXISTS scene_memos; DROP TABLE IF EXISTS chat_world_state; PRAGMA user_version=16'
  );
  first.close();

  const migrated = new Store(path);
  try {
    expect(databaseSchemaVersion(migrated.db)).toBe(17);
    expect(migrated.chat(child.id).forkedFromChatId).toBe(parent.id);
    expect(migrated.chat(child.id).forkedFromSourceId).toBe(source.id);
    expect(
      migrated.db.prepare("SELECT name FROM sqlite_schema WHERE name='scene_memos'").get()
    ).toBeTruthy();
    expect(
      migrated.db.prepare("SELECT name FROM sqlite_schema WHERE name='chat_world_state'").get()
    ).toBeTruthy();
    expect(
      migrated.db
        .prepare('PRAGMA table_info(chat_story_guides)')
        .all()
        .some((col) => String(col.name) === 'cards')
    ).toBe(true);
    expect(
      readdirSync(dirname(path)).filter((name) => name.startsWith('app.sqlite.pre-v17-from-v16-'))
    ).toHaveLength(1);
    expect(migrated.db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  } finally {
    migrated.close();
  }
});
