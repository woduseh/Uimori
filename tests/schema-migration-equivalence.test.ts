import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { gunzipSync } from 'node:zlib';
import { afterEach, expect, test, vi } from 'vitest';
import { blobFilePath, blobStoreDir, writeBlobToDir } from '../server/db/blob-store.js';
import { DATABASE_SCHEMA_VERSION, databaseSchemaVersion } from '../server/db/database-schema.js';
import { agentPermissions } from '../server/helper/agent-permissions.js';
import { Store } from '../server/store.js';
import {
  createDatabaseFromStatements,
  type SchemaObject,
  schemaStatements,
  schemaStructure,
} from './fixtures/schema-structure.js';

const fixtures = join(import.meta.dirname, 'fixtures');
const production = JSON.parse(
  readFileSync(join(fixtures, 'production-schema-v19.json'), 'utf8')
) as { userVersion: number; schema: SchemaObject[] };
const AT = '2026-01-01T00:00:00.000Z';

const directories: string[] = [];
const opened: Store[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const store of opened.splice(0)) store.close();
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

function databasePath() {
  const directory = mkdtempSync(join(tmpdir(), 'uimori-schema-equiv-'));
  directories.push(directory);
  return join(directory, 'app.sqlite');
}

function open(path: string) {
  const store = new Store(path);
  opened.push(store);
  return store;
}

function databaseFromStatements(
  statements: readonly string[],
  userVersion: number,
  firstStartRows: Store,
  seed = ''
) {
  const path = databasePath();
  createDatabaseFromStatements(path, statements, userVersion);
  const db = new DatabaseSync(path);
  const columns = (schema: 'main' | 'fresh', table: string) =>
    (
      db.prepare('SELECT name FROM pragma_table_info(?,?)').all(table, schema) as {
        name: string;
      }[]
    ).map((column) => column.name);
  try {
    db.exec(`ATTACH DATABASE '${firstStartRows.path.replaceAll("'", "''")}' AS fresh`);
    for (const { name } of db
      .prepare(
        "SELECT name FROM pragma_table_list WHERE schema='fresh' AND type='table' AND name NOT LIKE 'sqlite_%'"
      )
      .all() as { name: string }[]) {
      const present = new Set(columns('main', name));
      const shared = columns('fresh', name)
        .filter((column) => present.has(column))
        .map((column) => `"${column}"`)
        .join(',');
      if (shared)
        db.exec(`INSERT INTO main."${name}"(${shared}) SELECT ${shared} FROM fresh."${name}"`);
    }
    db.exec(`DETACH DATABASE fresh; PRAGMA foreign_keys=OFF; ${seed}`);
  } finally {
    db.close();
  }
  return path;
}

function captureStderr() {
  const lines: string[] = [];
  vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
    lines.push(String(chunk));
    return true;
  });
  return lines;
}

function preMigrationBackups(path: string, fromVersion: number) {
  return readdirSync(dirname(path)).filter((name) =>
    name.startsWith(`app.sqlite.pre-v${DATABASE_SCHEMA_VERSION}-from-v${fromVersion}-`)
  );
}

function rows(store: Store, table: string) {
  return store.db.prepare(`SELECT * FROM ${table} ORDER BY 1,2`).all();
}

test('the production schema 19 database migrates to the same schema as a freshly created database', () => {
  expect(production.userVersion).toBe(19);
  const stderr = captureStderr();
  const fresh = open(databasePath());
  const path = databaseFromStatements(
    schemaStatements(production.schema),
    production.userVersion,
    fresh
  );
  const migrated = open(path);

  expect(databaseSchemaVersion(migrated.db)).toBe(DATABASE_SCHEMA_VERSION);
  expect(schemaStructure(migrated.db)).toEqual(schemaStructure(fresh.db));
  expect(preMigrationBackups(path, 19)).toHaveLength(1);
  expect(stderr).toEqual([]);
});

test('the v0.18.0 schema 15 snapshot migrates to the same schema as a freshly created database and preserves agent permissions', () => {
  const path = databasePath();
  writeFileSync(
    path,
    gunzipSync(readFileSync(join(fixtures, 'backup-horizon-0.18.0', 'snapshot.db.gz')))
  );
  const seed = new DatabaseSync(path);
  try {
    seed.exec(
      "UPDATE prompt_workspace SET body=json_set(body,'$.helperConfirmPaidGeneration',json('true')) WHERE id=1"
    );
  } finally {
    seed.close();
  }
  const migrated = open(path);
  const fresh = open(databasePath());

  expect(databaseSchemaVersion(migrated.db)).toBe(DATABASE_SCHEMA_VERSION);
  expect(schemaStructure(migrated.db)).toEqual(schemaStructure(fresh.db));
  expect(agentPermissions(migrated.db)).toEqual({
    helperConfirmPaidGeneration: true,
    mcpAllowDelete: false,
  });
});

test('the schema 20 rebuild keeps live variable rows, reports orphan rows on stderr, preserves them in the backup, and cascades later deletes', () => {
  const stderr = captureStderr();
  const fresh = open(databasePath());
  const path = databaseFromStatements(
    schemaStatements(production.schema),
    production.userVersion,
    fresh,
    `INSERT INTO chats(id,title,settings_revision,settings,created_at) VALUES('chat-live','Live',1,'{}','${AT}');
     INSERT INTO runs(id,chat_id,status,request,snapshot,request_key,command,created_at,updated_at)
       VALUES('run-live','chat-live','completed','request','{}','key','{}','${AT}','${AT}');
     INSERT INTO sources(id,chat_id,run_id,text,hash,created_at)
       VALUES('source-live','chat-live','run-live','Scene','hash','${AT}');
     INSERT INTO chat_variable_states(chat_id,revision,values_json)
       VALUES('chat-gone',1,'{"hp":"1"}'),('chat-live',3,'{"hp":"7"}');
     INSERT INTO chat_variable_journal(chat_id,request_key,payload_hash,revision,created_at)
       VALUES('chat-live','key-1','hash-1',2,'${AT}'),('chat-gone','key-1','hash-0',1,'${AT}'),
             ('chat-live','key-2','hash-2',3,'${AT}');
     INSERT INTO chat_variable_outputs(source_id,body)
       VALUES('source-gone','{"gone":true}'),('source-live','{"out":1}');`
  );
  const migrated = open(path);

  expect(schemaStructure(migrated.db)).toEqual(schemaStructure(fresh.db));
  expect(rows(migrated, 'chat_variable_states')).toEqual([
    { chat_id: 'chat-live', revision: 3, values_json: '{"hp":"7"}' },
  ]);
  expect(rows(migrated, 'chat_variable_journal')).toEqual([
    {
      chat_id: 'chat-live',
      request_key: 'key-1',
      payload_hash: 'hash-1',
      revision: 2,
      created_at: AT,
    },
    {
      chat_id: 'chat-live',
      request_key: 'key-2',
      payload_hash: 'hash-2',
      revision: 3,
      created_at: AT,
    },
  ]);
  expect(rows(migrated, 'chat_variable_outputs')).toEqual([
    { source_id: 'source-live', body: '{"out":1}' },
  ]);

  const [backupFile] = preMigrationBackups(path, 19);
  expect(stderr).toEqual([
    `SCHEMA_MIGRATION_ROWS_SKIPPED from=19 to=${DATABASE_SCHEMA_VERSION} backup=${backupFile} chat_variable_states.orphan=1 chat_variable_journal.orphan=1 chat_variable_outputs.orphan=1\n`,
  ]);
  const backup = new DatabaseSync(join(dirname(path), backupFile!), { readOnly: true });
  try {
    expect(
      backup
        .prepare(
          `SELECT (SELECT COUNT(*) FROM chat_variable_states WHERE chat_id='chat-gone')
                + (SELECT COUNT(*) FROM chat_variable_journal WHERE chat_id='chat-gone')
                + (SELECT COUNT(*) FROM chat_variable_outputs WHERE source_id='source-gone') AS kept`
        )
        .get()
    ).toEqual({ kept: 3 });
  } finally {
    backup.close();
  }

  migrated.db.exec("DELETE FROM sources WHERE id='source-live'");
  expect(rows(migrated, 'chat_variable_outputs')).toEqual([]);
  migrated.db.exec("DELETE FROM runs WHERE id='run-live'; DELETE FROM chats WHERE id='chat-live'");
  expect(rows(migrated, 'chat_variable_states')).toEqual([]);
  expect(rows(migrated, 'chat_variable_journal')).toEqual([]);
});

test('v15 migration unlinks pruned external theme asset blobs after commit', () => {
  const path = databasePath();
  writeFileSync(
    path,
    gunzipSync(readFileSync(join(fixtures, 'backup-horizon-0.18.0', 'snapshot.db.gz')))
  );
  const hash = 'a'.repeat(64);
  const seed = new DatabaseSync(path);
  try {
    seed.exec(`
      CREATE TABLE IF NOT EXISTS theme_assets(
        hash TEXT PRIMARY KEY,
        kind TEXT NOT NULL CHECK(kind IN ('font','image')),
        mime TEXT NOT NULL,
        bytes BLOB NOT NULL,
        created_at TEXT NOT NULL
      );
      INSERT INTO theme_assets(hash,kind,mime,bytes,created_at)
        VALUES('${hash}','image','image/webp',X'01020304','2020-01-01T00:00:00.000Z');
    `);
  } finally {
    seed.close();
  }
  const blobDir = blobStoreDir(path);
  writeBlobToDir(blobDir, hash, Buffer.from([1, 2, 3, 4]));
  const blobPath = blobFilePath(blobDir, hash);
  expect(existsSync(blobPath)).toBe(true);

  const migrated = open(path);

  expect(migrated.db.prepare('SELECT 1 FROM theme_assets WHERE hash=?').get(hash)).toBeUndefined();
  expect(existsSync(blobPath)).toBe(false);
});

test('the schema 21 migration moves live anthropic_batches into provider_batches, reports orphans, and drops the legacy table', () => {
  const stderr = captureStderr();
  const fresh = open(databasePath());
  const path = databaseFromStatements(
    schemaStatements(production.schema),
    production.userVersion,
    fresh,
    `INSERT INTO chats(id,title,settings_revision,settings,created_at) VALUES('chat-live','Live',1,'{}','${AT}');
     INSERT INTO runs(id,chat_id,status,request,snapshot,request_key,command,created_at,updated_at)
       VALUES('run-live','chat-live','running','request','{}','key','{}','${AT}','${AT}');
     INSERT INTO attempts(id,chat_id,run_id,role,connection_id,model_id,status,request)
       VALUES('attempt-live','chat-live','run-live','main','conn','claude-opus-5-5','running','{}');
     INSERT INTO anthropic_batches(attempt_id,run_id,ordinal,batch_id,custom_id,request_sha256,status,result,created_at,updated_at)
       VALUES('attempt-live','run-live',0,'batch-live','attempt-live','sha-live','in_progress',NULL,'${AT}','${AT}'),
             ('attempt-gone','run-gone',0,'batch-gone','attempt-gone','sha-gone','in_progress',NULL,'${AT}','${AT}');`
  );
  const migrated = open(path);

  expect(schemaStructure(migrated.db)).toEqual(schemaStructure(fresh.db));
  expect(
    migrated.db.prepare("SELECT 1 FROM sqlite_schema WHERE name='anthropic_batches'").get()
  ).toBeUndefined();
  expect(rows(migrated, 'provider_batches')).toEqual([
    {
      attempt_id: 'attempt-live',
      owner_kind: 'run',
      run_id: 'run-live',
      job_id: null,
      protocol: 'anthropic-messages-v1',
      ordinal: 0,
      batch_id: 'batch-live',
      custom_id: 'attempt-live',
      request_sha256: 'sha-live',
      status: 'in_progress',
      result: null,
      created_at: AT,
      updated_at: AT,
    },
  ]);
  const [backupFile] = preMigrationBackups(path, 19);
  expect(stderr).toEqual([
    `SCHEMA_MIGRATION_ROWS_SKIPPED from=19 to=${DATABASE_SCHEMA_VERSION} backup=${backupFile} anthropic_batches.orphan=1\n`,
  ]);
});
