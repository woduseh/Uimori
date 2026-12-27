import { afterEach, expect, test } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Store } from '../server/store.js';
import { hasWorkspaceBackupMarker } from '../server/db/workspace-backup.js';
import { createFixtureChat } from './fixtures/chat.js';
import { completedSource } from './fixtures/story.js';
import {
  DATABASE_SCHEMA_VERSION,
  MIN_SUPPORTED_SCHEMA_VERSION,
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
    first.db.prepare("SELECT name FROM sqlite_schema WHERE name='scene_checkpoints'").get()
  ).toBeTruthy();
  expect(
    first.db.prepare("SELECT name FROM sqlite_schema WHERE name='image_metadata'").get()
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

test('migrating v30 to current creates a VACUUM INTO pre-migration backup and cleans retired v30 columns, aliases, and markers', () => {
  const path = file(),
    first = new Store(path);
  const chat = createFixtureChat(first, 'V30 workspace chat');
  const source = completedSource(first, chat.id, 'Existing v30 prose.');
  first.db
    .prepare(
      "UPDATE chats SET settings = json_set(settings, '$.storyUiStyle', 'blue-archive') WHERE id=?"
    )
    .run(chat.id);
  first.db
    .prepare('INSERT OR REPLACE INTO app_metadata(key,value) VALUES(?,?)')
    .run('translation-progress:legacy-job', '50');
  first.db
    .prepare('INSERT OR REPLACE INTO app_metadata(key,value) VALUES(?,?)')
    .run('migration:native-persona-and-module:v1', 'done');
  first.db.exec('PRAGMA user_version=30');
  first.close();

  const migrated = new Store(path);
  try {
    expect(databaseSchemaVersion(migrated.db)).toBe(DATABASE_SCHEMA_VERSION);
    expect(migrated.source(source.id).text).toBe('Existing v30 prose.');
    expect(migrated.chat(chat.id).settings.storyUiStyle).toBe('modern');
    expect(
      migrated.db
        .prepare(
          "SELECT key FROM app_metadata WHERE key = 'migration:native-persona-and-module:v1' OR key LIKE 'translation-progress:%'"
        )
        .all()
    ).toEqual([]);
    expect(migrated.db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    expect(migrated.db.prepare('PRAGMA integrity_check').get()!.integrity_check).toBe('ok');

    const preBackups = readdirSync(dirname(path)).filter((name) =>
      name.startsWith(`app.sqlite.pre-v${DATABASE_SCHEMA_VERSION}-from-v30-`)
    );
    expect(preBackups).toHaveLength(1);
    const snapshotDb = new DatabaseSync(join(dirname(path), preBackups[0]!), { readOnly: true });
    try {
      expect(hasWorkspaceBackupMarker(snapshotDb)).toBe(true);
      expect(hasWorkspaceBackupMarker(migrated.db)).toBe(false);
      expect(Number(snapshotDb.prepare('PRAGMA user_version').get()!.user_version)).toBe(30);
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
  first.db.exec('PRAGMA user_version=30');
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
        name.startsWith(`app.sqlite.pre-v${DATABASE_SCHEMA_VERSION}-from-v30-`)
      )
    ).toHaveLength(1);
    expect(
      readdirSync(dirname(path)).filter((name) =>
        name.startsWith(`app.sqlite.pre-v${DATABASE_SCHEMA_VERSION}-from-v30-`)
      )
    ).toHaveLength(0);

    const probePath = file();
    const probeSeed = new Store(probePath);
    probeSeed.db.exec('PRAGMA user_version=30');
    probeSeed.close();
    process.env.UIMORI_MAINTENANCE = '1';
    const probeOpened = new Store(probePath);
    probeOpened.close();
    expect(
      readdirSync(backupDir).filter((name) =>
        name.startsWith(`app.sqlite.pre-v${DATABASE_SCHEMA_VERSION}-from-v30-`)
      )
    ).toHaveLength(1);
  } finally {
    if (previousBackupDir === undefined) delete process.env.UIMORI_BACKUP_DIR;
    else process.env.UIMORI_BACKUP_DIR = previousBackupDir;
    if (previousMaintenance === undefined) delete process.env.UIMORI_MAINTENANCE;
    else process.env.UIMORI_MAINTENANCE = previousMaintenance;
  }
});

test.each([MIN_SUPPORTED_SCHEMA_VERSION - 1, DATABASE_SCHEMA_VERSION + 1])(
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

test('reopening a current database cleans up retired experimental BGM fields without losing attempts', () => {
  const path = file();
  const initial = new Store(path);
  initial.db
    .prepare(
      "UPDATE prompt_workspace SET body = json_set(body, '$.bgmModel', json(?)) WHERE id = 1"
    )
    .run(JSON.stringify({ id: 'model-1' }));
  initial.db
    .prepare(
      "INSERT INTO app_metadata(key, value) VALUES('bgm-settings', '{}'), ('bgm-search-cache', '[]'), ('chat-bgm-state:c1', '{}')"
    )
    .run();
  initial.db
    .prepare(
      "INSERT INTO credentials(id, revision, value) VALUES('bgm:jamendo', 1, 'k1'), ('bgm:youtube', 1, 'k2')"
    )
    .run();
  initial.db
    .prepare(
      `INSERT INTO attempts(id, chat_id, run_id, job_id, role, connection_id, model_id, status, request, usage_kind, started_at)
       VALUES('att-bgm-1', NULL, NULL, NULL, 'bgm', 'conn-1', 'model-1', 'completed', '{}', 'bgm', '2026-12-26T14:25:00.000Z')`
    )
    .run();
  initial.close();

  const reopened = new Store(path);
  try {
    expect(
      reopened.db
        .prepare("SELECT json_type(body, '$.bgmModel') AS t FROM prompt_workspace WHERE id = 1")
        .get()?.t
    ).toBeNull();
    expect(
      reopened.db
        .prepare(
          "SELECT COUNT(*) AS n FROM app_metadata WHERE key LIKE 'bgm-%' OR key LIKE 'chat-bgm-state:%'"
        )
        .get()?.n
    ).toBe(0);
    expect(
      reopened.db.prepare("SELECT COUNT(*) AS n FROM credentials WHERE id LIKE 'bgm:%'").get()?.n
    ).toBe(0);
    expect(
      reopened.db.prepare("SELECT usage_kind FROM attempts WHERE id = 'att-bgm-1'").get()
        ?.usage_kind
    ).toBe('unclassified');
  } finally {
    reopened.close();
  }
});
