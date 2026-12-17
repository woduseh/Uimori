import { createHash } from 'node:crypto';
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

test('schema 25 backup and migration create all 7 v26 narrative tables, sources_chat_identity, and partial UNIQUE indexes while preserving existing rows and matching fresh schema', () => {
  const stderr = captureStderr();
  const path = databasePath();
  const db = new Store(path);
  db.db.exec(`
    DROP TABLE chat_turn_frame;
    DROP TABLE narrative_ledger_events;
    DROP TABLE narrative_epistemic_holders;
    DROP TABLE narrative_epistemics;
    DROP TABLE narrative_voice_seeds;
    DROP TABLE narrative_relations;
    DROP TABLE narrative_entities;
    DROP INDEX sources_chat_identity;
    INSERT INTO versions(kind,id,revision,body,title,subkind,summary_json)
      VALUES('content','bot-v25',1,'{"id":"bot-v25","revision":1,"kind":"bot","title":"Legacy Bot","description":"","text":"","loading":"pinned","relatedIds":[],"package":{"version":2,"id":"bot-v25","revision":1,"title":"Legacy Bot","description":"","lore":[],"nativeRisu":{"version":1,"card":{"name":"Legacy Bot"},"assets":[],"sourceHash":"abc"}}}','Legacy Bot','bot','{"id":"bot-v25","revision":1}');
    INSERT INTO versions(kind,id,revision,body,title,subkind,summary_json)
      VALUES('content','bot-v25-other',1,'{"id":"bot-v25-other","revision":1,"kind":"bot","title":"Other Bot","description":"","text":"","loading":"pinned","relatedIds":[],"package":{"version":2,"id":"bot-v25-other","revision":1,"title":"Other Bot","description":"","lore":[],"nativeRisu":{"version":1,"card":{"name":"Other Bot"},"assets":[],"sourceHash":"def"}}}','Other Bot','bot','{"id":"bot-v25-other","revision":1}');
    INSERT INTO chats(id,title,settings_revision,settings,created_at)
      VALUES('chat-v25','V25 Chat',1,'{}','${AT}');
    INSERT INTO chats(id,title,settings_revision,settings,created_at)
      VALUES('chat-v25-other','Other Chat',1,'{}','${AT}');
    INSERT INTO runs(id,chat_id,status,request,snapshot,request_key,command,created_at,updated_at)
      VALUES('run-v25','chat-v25','completed','hi','{}','rk-v25','{}','${AT}','${AT}');
    INSERT INTO sources(id,chat_id,run_id,text,hash,created_at)
      VALUES('src-v25','chat-v25','run-v25','Opening scene','h-v25','${AT}');
    PRAGMA user_version=25;
  `);
  db.close();

  const migrated = open(path);
  const fresh = open(databasePath());

  // 1. Version, pre-migration backup, zero skipped-row warnings, exact schema equivalence
  expect(databaseSchemaVersion(migrated.db)).toBe(DATABASE_SCHEMA_VERSION);
  expect(preMigrationBackups(path, 25)).toHaveLength(1);
  expect(stderr).toEqual([]);
  expect(schemaStructure(migrated.db)).toEqual(schemaStructure(fresh.db));
  expect(migrated.db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);

  // 2. Existing rows preserved intact & sources column count unchanged (7 columns)
  expect(migrated.db.prepare('PRAGMA table_info(sources)').all()).toHaveLength(7);
  expect(
    migrated.db.prepare("SELECT id FROM versions WHERE kind='content' ORDER BY id").all()
  ).toEqual([{ id: 'bot-v25' }, { id: 'bot-v25-other' }]);
  expect(migrated.db.prepare('SELECT id, text FROM sources').all()).toEqual([
    { id: 'src-v25', text: 'Opening scene' },
  ]);

  // 3. Constraint & FK verification on migrated DB
  // a) Reject invalid origin, accept origin='reanchored'
  expect(() =>
    migrated.db
      .prepare(
        `INSERT INTO narrative_ledger_events(id,chat_id,source_id,source_hash,seq,kind,op,claim_id,status,origin,payload,created_at)
         VALUES('ev-bad','chat-v25','src-v25','h-v25',1,'fact','assert','c1','confirmed','invalid','{}','${AT}')`
      )
      .run()
  ).toThrow();
  migrated.db
    .prepare(
      `INSERT INTO narrative_ledger_events(id,chat_id,source_id,source_hash,seq,kind,op,claim_id,status,origin,payload,created_at)
       VALUES('ev-reanchored','chat-v25','src-v25','h-v25',1,'fact','assert','c1','confirmed','reanchored','{}','${AT}')`
    )
    .run();

  // b) Reject duplicate (chat_id, source_id, seq) AND duplicate root seq (source_id IS NULL)
  expect(() =>
    migrated.db
      .prepare(
        `INSERT INTO narrative_ledger_events(id,chat_id,source_id,source_hash,seq,kind,op,claim_id,status,origin,payload,created_at)
         VALUES('ev-dup-src','chat-v25','src-v25','h-v25',1,'fact','assert','c2','confirmed','author','{}','${AT}')`
      )
      .run()
  ).toThrow();
  migrated.db
    .prepare(
      `INSERT INTO narrative_ledger_events(id,chat_id,source_id,source_hash,seq,kind,op,claim_id,status,origin,payload,created_at)
       VALUES('ev-root-1','chat-v25',NULL,NULL,1,'fact','assert','c-root','confirmed','handover','{}','${AT}')`
    )
    .run();
  expect(() =>
    migrated.db
      .prepare(
        `INSERT INTO narrative_ledger_events(id,chat_id,source_id,source_hash,seq,kind,op,claim_id,status,origin,payload,created_at)
         VALUES('ev-root-dup','chat-v25',NULL,NULL,1,'fact','assert','c-root-2','confirmed','handover','{}','${AT}')`
      )
      .run()
  ).toThrow();

  // c) Reject cross-chat (chat_id, source_id) on narrative_ledger_events
  expect(() =>
    migrated.db
      .prepare(
        `INSERT INTO narrative_ledger_events(id,chat_id,source_id,source_hash,seq,kind,op,claim_id,status,origin,payload,created_at)
         VALUES('ev-xchat','chat-v25-other','src-v25','h-v25',1,'fact','assert','c-x','confirmed','author','{}','${AT}')`
      )
      .run()
  ).toThrow();

  // d) Reject invalid content_kind or missing versions(kind='content', id)
  expect(() =>
    migrated.db
      .prepare(
        `INSERT INTO narrative_entities(content_kind,content_id,id,slug,kind,name,updated_at)
         VALUES('prompt-preset','bot-v25','e-bad','bad','character','Bad','${AT}')`
      )
      .run()
  ).toThrow();
  expect(() =>
    migrated.db
      .prepare(
        `INSERT INTO narrative_entities(content_id,id,slug,kind,name,updated_at)
         VALUES('nonexistent-bot','e-missing','missing','character','Missing','${AT}')`
      )
      .run()
  ).toThrow();

  // e) Populate entities, relations, voice seeds, epistemics, holders and verify self/cross-content rejection
  migrated.db
    .prepare(
      `INSERT INTO narrative_entities(content_id,id,slug,kind,name,updated_at) VALUES
       ('bot-v25','e1','hero','character','Hero','${AT}'),
       ('bot-v25','e2','rival','character','Rival','${AT}'),
       ('bot-v25-other','e-other','other','character','Other','${AT}')`
    )
    .run();
  expect(() =>
    migrated.db
      .prepare(
        `INSERT INTO narrative_relations(content_id,id,from_entity_id,to_entity_id,relation_kind,updated_at)
         VALUES('bot-v25','r-self','e1','e1','self','${AT}')`
      )
      .run()
  ).toThrow();
  expect(() =>
    migrated.db
      .prepare(
        `INSERT INTO narrative_relations(content_id,id,from_entity_id,to_entity_id,relation_kind,updated_at)
         VALUES('bot-v25','r-cross','e1','e-other','cross','${AT}')`
      )
      .run()
  ).toThrow();

  migrated.db
    .prepare(
      `INSERT INTO narrative_epistemics(content_id,id,slug,subject_entity_id,title,truth_md,updated_at)
       VALUES('bot-v25','ep1','secret-1','e1','Secret','True secret','${AT}')`
    )
    .run();
  migrated.db
    .prepare(
      `INSERT INTO narrative_relations(content_id,id,from_entity_id,to_entity_id,relation_kind,epistemic_id,updated_at)
       VALUES('bot-v25','r1','e1','e2','ally','ep1','${AT}')`
    )
    .run();
  migrated.db
    .prepare(
      `INSERT INTO narrative_voice_seeds(content_id,id,entity_id,text_md,updated_at)
       VALUES('bot-v25','vs1','e1','Sample line','${AT}')`
    )
    .run();
  migrated.db
    .prepare(
      `INSERT INTO narrative_epistemic_holders(content_id,epistemic_id,holder_entity_id,state,updated_at)
       VALUES('bot-v25','ep1','e2','suspects','${AT}')`
    )
    .run();

  // f) DELETE FROM versions cleanly cascades all 5 content-scoped tables with zero FK errors
  migrated.db.prepare("DELETE FROM versions WHERE kind='content' AND id='bot-v25'").run();
  for (const table of [
    'narrative_entities',
    'narrative_relations',
    'narrative_voice_seeds',
    'narrative_epistemics',
    'narrative_epistemic_holders',
  ]) {
    expect(
      migrated.db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE content_id='bot-v25'`).get()!.n,
      table
    ).toBe(0);
  }
  expect(migrated.db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);

  // 4. Re-opening already-migrated DB is idempotent (no second backup created)
  const migratedIndex = opened.indexOf(migrated);
  if (migratedIndex >= 0) opened.splice(migratedIndex, 1);
  migrated.close();
  const reopened = open(path);
  expect(databaseSchemaVersion(reopened.db)).toBe(DATABASE_SCHEMA_VERSION);
  expect(preMigrationBackups(path, 25)).toHaveLength(1);
});

test('schema 26 backup and migration add extracted origin to narrative_ledger_events and upgrade exact legacy lore/JEV defaults without touching custom values', () => {
  const stderr = captureStderr();
  const fresh = open(databasePath());
  const freshObjects = fresh.db
    .prepare(
      "SELECT type,name,tbl_name,sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY name"
    )
    .all() as SchemaObject[];
  const v26Statements = schemaStatements(freshObjects).map((sql) =>
    sql.includes("CHECK(origin IN ('author','mcp','handover','reanchored','extracted'))")
      ? sql.replace(
          "CHECK(origin IN ('author','mcp','handover','reanchored','extracted'))",
          "CHECK(origin IN ('author','mcp','handover','reanchored'))"
        )
      : sql
  );
  const path = databaseFromStatements(
    v26Statements,
    26,
    fresh,
    `INSERT INTO chats(id,title,settings_revision,settings,created_at) VALUES
       ('chat-legacy-28k','Legacy 28K',1,'{}','${AT}'),
       ('chat-custom-16k','Custom 16K',1,'{}','${AT}'),
       ('chat-no-lore','No Lore',1,'{}','${AT}');
     INSERT INTO runs(id,chat_id,status,request,snapshot,request_key,command,created_at,updated_at)
       VALUES('run-v26','chat-legacy-28k','completed','hi','{}','rk-v26','{}','${AT}','${AT}');
     INSERT INTO sources(id,chat_id,run_id,text,hash,created_at)
       VALUES('src-v26','chat-legacy-28k','run-v26','Scene text','h-v26','${AT}');
     INSERT INTO narrative_ledger_events(id,chat_id,source_id,source_hash,seq,kind,op,claim_id,status,origin,payload,created_at)
       VALUES('ev-v26-author','chat-legacy-28k','src-v26','h-v26',1,'fact','assert','c-v26','confirmed','author','{"kind":"fact","factType":"event","textMd":"기존 사건"}','${AT}');
     UPDATE lore_context_defaults
       SET revision=4, body='{"enabled":true,"tokenEstimator":"o200k_base-text-v1","maxRetainedTokens":50000,"maxRetainedEntries":64,"maxPinnedTokens":100000,"judgment":{"threshold":0.65,"maxSelectedTokens":28000,"maxInputTokens":28000}}'
       WHERE id=1;
     INSERT INTO profiles(chat_id,body) VALUES
       ('chat-legacy-28k','{"chatId":"chat-legacy-28k","revision":2,"loreContext":{"enabled":true,"tokenEstimator":"o200k_base-text-v1","maxRetainedTokens":16000,"maxRetainedEntries":64,"maxPinnedTokens":64000,"judgment":{"threshold":0.65,"maxSelectedTokens":8000,"maxInputTokens":28000}}}'),
       ('chat-custom-16k','{"chatId":"chat-custom-16k","revision":3,"loreContext":{"enabled":true,"tokenEstimator":"o200k_base-text-v1","maxRetainedTokens":20000,"maxRetainedEntries":64,"maxPinnedTokens":70000,"judgment":{"threshold":0.7,"maxSelectedTokens":10000,"maxInputTokens":16000}}}'),
       ('chat-no-lore','{"chatId":"chat-no-lore","revision":1,"authorNote":"메모 유지"}');`
  );

  // Second DB: custom maxInputTokens (64000) with untouched legacy retained/pinned/selected defaults
  const customDefaultsPath = databaseFromStatements(
    v26Statements,
    26,
    fresh,
    `UPDATE lore_context_defaults
       SET revision=2, body='{"enabled":true,"tokenEstimator":"o200k_base-text-v1","maxRetainedTokens":16000,"maxRetainedEntries":64,"maxPinnedTokens":64000,"judgment":{"threshold":0.65,"maxSelectedTokens":8000,"maxInputTokens":64000}}'
       WHERE id=1;`
  );

  // Third DB: untouched v26 defaults across all 4 fields (16000/64000/8000/28000)
  const untouchedLegacyDefaultsPath = databaseFromStatements(
    v26Statements,
    26,
    fresh,
    `UPDATE lore_context_defaults
       SET revision=1, body='{"enabled":true,"tokenEstimator":"o200k_base-text-v1","maxRetainedTokens":16000,"maxRetainedEntries":64,"maxPinnedTokens":64000,"judgment":{"threshold":0.65,"maxSelectedTokens":8000,"maxInputTokens":28000}}'
       WHERE id=1;`
  );

  const migrated = open(path);
  const migratedCustomDefaults = open(customDefaultsPath);
  const migratedUntouchedDefaults = open(untouchedLegacyDefaultsPath);

  expect(databaseSchemaVersion(migrated.db)).toBe(DATABASE_SCHEMA_VERSION);
  expect(preMigrationBackups(path, 26)).toHaveLength(1);
  expect(stderr).toEqual([]);
  expect(schemaStructure(migrated.db)).toEqual(schemaStructure(fresh.db));
  expect(migrated.db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);

  // Existing ledger event preserved, new 'extracted' origin accepted, invalid origin rejected
  expect(
    migrated.db
      .prepare("SELECT id, origin FROM narrative_ledger_events WHERE id='ev-v26-author'")
      .get()
  ).toEqual({ id: 'ev-v26-author', origin: 'author' });
  migrated.db
    .prepare(
      `INSERT INTO narrative_ledger_events(id,chat_id,source_id,source_hash,seq,kind,op,claim_id,status,origin,payload,created_at)
       VALUES('ev-v27-extracted','chat-legacy-28k','src-v26','h-v26',2,'fact','assert','c-ext','proposed','extracted','{"kind":"fact","factType":"event","textMd":"추출 제안"}','${AT}')`
    )
    .run();
  expect(() =>
    migrated.db
      .prepare(
        `INSERT INTO narrative_ledger_events(id,chat_id,source_id,source_hash,seq,kind,op,claim_id,status,origin,payload,created_at)
         VALUES('ev-v27-bad','chat-legacy-28k','src-v26','h-v26',3,'fact','assert','c-bad','proposed','bogus','{}','${AT}')`
      )
      .run()
  ).toThrow();

  const readDefaults = (store: Store) =>
    JSON.parse(
      String(
        (
          store.db.prepare('SELECT body FROM lore_context_defaults WHERE id=1').get() as {
            body: string;
          }
        ).body
      )
    ) as {
      maxRetainedTokens: number;
      maxPinnedTokens: number;
      judgment: { maxSelectedTokens: number; maxInputTokens: number };
    };

  // lore_context_defaults: exact 28000 upgraded to 262000 while keeping user's customized 50000/100000/28000 intact
  const migratedDefaults = readDefaults(migrated);
  expect(migratedDefaults.judgment.maxInputTokens).toBe(262_000);
  expect(migratedDefaults.judgment.maxSelectedTokens).toBe(28_000);
  expect(migratedDefaults.maxRetainedTokens).toBe(50_000);
  expect(migratedDefaults.maxPinnedTokens).toBe(100_000);

  // lore_context_defaults: custom maxInputTokens (64000) untouched while legacy 16000/64000/8000 align to 48000/100000/24000
  const keptCustomDefaults = readDefaults(migratedCustomDefaults);
  expect(keptCustomDefaults.judgment.maxInputTokens).toBe(64_000);
  expect(keptCustomDefaults.maxRetainedTokens).toBe(48_000);
  expect(keptCustomDefaults.maxPinnedTokens).toBe(100_000);
  expect(keptCustomDefaults.judgment.maxSelectedTokens).toBe(24_000);

  // lore_context_defaults: untouched legacy defaults (16000/64000/8000/28000) align cleanly to v0.61 defaults
  const alignedDefaults = readDefaults(migratedUntouchedDefaults);
  expect(alignedDefaults.maxRetainedTokens).toBe(48_000);
  expect(alignedDefaults.maxPinnedTokens).toBe(100_000);
  expect(alignedDefaults.judgment.maxSelectedTokens).toBe(24_000);
  expect(alignedDefaults.judgment.maxInputTokens).toBe(262_000);

  // profiles: exact legacy defaults upgraded; custom values and no-lore profile untouched
  const readProfile = (chatId: string) =>
    JSON.parse(
      String(
        (
          migrated.db.prepare('SELECT body FROM profiles WHERE chat_id=?').get(chatId) as {
            body: string;
          }
        ).body
      )
    ) as {
      authorNote?: string;
      loreContext?: {
        maxRetainedTokens: number;
        maxPinnedTokens: number;
        judgment: { maxSelectedTokens: number; maxInputTokens: number; threshold: number };
      };
    };
  expect(readProfile('chat-legacy-28k').loreContext).toMatchObject({
    maxRetainedTokens: 48_000,
    maxPinnedTokens: 100_000,
    judgment: { maxSelectedTokens: 24_000, maxInputTokens: 262_000 },
  });
  expect(readProfile('chat-custom-16k').loreContext).toMatchObject({
    maxRetainedTokens: 20_000,
    maxPinnedTokens: 70_000,
    judgment: { maxSelectedTokens: 10_000, maxInputTokens: 16_000, threshold: 0.7 },
  });
  expect(readProfile('chat-no-lore')).toEqual({
    chatId: 'chat-no-lore',
    revision: 1,
    authorNote: '메모 유지',
  });
});

test('schema 24 backup and migration keep Antigravity sessions bound to their original runner', () => {
  const path = databasePath();
  const db = new Store(path);
  db.db.exec(`
    DROP TABLE acp_session_messages;
    DROP INDEX acp_sessions_remote;
    ALTER TABLE acp_sessions DROP COLUMN remote_id;
    ALTER TABLE acp_sessions DROP COLUMN harness;
    INSERT INTO acp_sessions VALUES ('old','library:a',NULL,'{"kind":"library","workId":"a"}','기존 대화','model','high','a','b');
    PRAGMA user_version=24;
  `);
  db.close();
  const migrated = open(path);
  expect(preMigrationBackups(path, 24)).toHaveLength(1);
  expect(schemaStructure(migrated.db)).toEqual(schemaStructure(open(databasePath()).db));
  expect(rows(migrated, 'acp_sessions')).toMatchObject([
    {
      id: 'old',
      title: '기존 대화',
      model_id: 'model',
      thought_level: 'high',
      harness: 'agy',
      remote_id: null,
    },
  ]);
});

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
  const bytes = Buffer.from([1, 2, 3, 4]);
  const hash = createHash('sha256').update(bytes).digest('hex');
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
  writeBlobToDir(blobDir, hash, bytes);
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

test('the schema 22 migration expands provider_batches for vertex-gemini-v1, keeps historical google-gemini-v1 rows, and strips removed model options', () => {
  const stderr = captureStderr();
  const fresh = open(databasePath());
  const freshObjects = fresh.db
    .prepare(
      "SELECT type,name,tbl_name,sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY name"
    )
    .all() as SchemaObject[];
  const v21Statements = schemaStatements(freshObjects).map((sql) =>
    sql.includes(
      "CHECK(protocol IN ('anthropic-messages-v1','google-gemini-v1','vertex-gemini-v1'))"
    )
      ? sql.replace(
          "CHECK(protocol IN ('anthropic-messages-v1','google-gemini-v1','vertex-gemini-v1'))",
          "CHECK(protocol IN ('anthropic-messages-v1','google-gemini-v1'))"
        )
      : sql
  );
  const path = databaseFromStatements(
    v21Statements,
    21,
    fresh,
    `INSERT INTO chats(id,title,settings_revision,settings,created_at) VALUES('chat-v21','V21',1,'{}','${AT}');
     INSERT INTO runs(id,chat_id,status,request,snapshot,request_key,command,created_at,updated_at)
       VALUES('run-v21','chat-v21','completed','request','{}','key','{}','${AT}','${AT}');
     INSERT INTO attempts(id,chat_id,run_id,role,connection_id,model_id,status,request)
       VALUES('attempt-ais','chat-v21','run-v21','main','conn-ais','gemini-4-carbon','completed','{}');
     INSERT INTO provider_batches(attempt_id,owner_kind,run_id,job_id,protocol,ordinal,batch_id,custom_id,request_sha256,status,result,created_at,updated_at)
       VALUES('attempt-ais','run','run-v21',NULL,'google-gemini-v1',0,'batches/legacy-ais-1','attempt-ais','sha-ais','completed',NULL,'${AT}','${AT}');
     INSERT INTO provider_settings(kind,id,revision,body) VALUES
       ('connection','conn-ais',1,'{"id":"conn-ais","protocol":"google-gemini-v1","endpoint":"https://generativelanguage.googleapis.com/v1beta","enabled":true}'),
       ('connection','conn-vtx',1,'{"id":"conn-vtx","protocol":"vertex-gemini-v1","endpoint":"https://aiplatform.googleapis.com/v1/projects/demo-proj/locations/global/publishers/google/models","enabled":true}'),
       ('model','m-ais-batch',1,'{"id":"m-ais-batch","connectionId":"conn-ais","modelId":"gemini-4-carbon","maxOutputTokens":2048,"temperature":null,"executionMode":"batch"}'),
       ('model','m-ais-flex',1,'{"id":"m-ais-flex","connectionId":"conn-ais","modelId":"gemini-4-carbon","maxOutputTokens":2048,"temperature":null,"serviceTier":"flex"}'),
       ('model','m-vtx-flex',1,'{"id":"m-vtx-flex","connectionId":"conn-vtx","modelId":"gemini-4-carbon","maxOutputTokens":2048,"temperature":null,"thinkingLevel":"MEDIUM","serviceTier":"flex"}');`
  );
  const migrated = open(path);

  expect(databaseSchemaVersion(migrated.db)).toBe(DATABASE_SCHEMA_VERSION);
  expect(schemaStructure(migrated.db)).toEqual(schemaStructure(fresh.db));
  expect(preMigrationBackups(path, 21)).toHaveLength(1);
  expect(stderr).toEqual([]);

  expect(rows(migrated, 'provider_batches')).toHaveLength(1);
  expect((rows(migrated, 'provider_batches')[0] as { protocol: string }).protocol).toBe(
    'google-gemini-v1'
  );

  // New vertex-gemini-v1 rows are now accepted by provider_batches CHECK constraint
  migrated.db.exec(`
    INSERT INTO attempts(id,chat_id,run_id,role,connection_id,model_id,status,request)
      VALUES('attempt-vtx','chat-v21','run-v21','main','conn-vtx','gemini-4-carbon','running','{}');
    INSERT INTO provider_batches(attempt_id,owner_kind,run_id,job_id,protocol,ordinal,batch_id,custom_id,request_sha256,status,result,created_at,updated_at)
      VALUES('attempt-vtx','run','run-v21',NULL,'vertex-gemini-v1',1,'int-deferred-1','attempt-vtx','sha-vtx','queued',NULL,'${AT}','${AT}');
  `);
  expect(rows(migrated, 'provider_batches')).toHaveLength(2);

  const readModelBody = (id: string) =>
    JSON.parse(
      String(
        (
          migrated.db
            .prepare("SELECT body FROM provider_settings WHERE kind='model' AND id=?")
            .get(id) as { body: string }
        ).body
      )
    ) as Record<string, unknown>;
  expect(readModelBody('m-ais-batch')).not.toHaveProperty('executionMode');
  expect(readModelBody('m-ais-flex').serviceTier).toBe('flex');
  expect(readModelBody('m-vtx-flex')).not.toHaveProperty('serviceTier');
  expect(readModelBody('m-vtx-flex').thinkingLevel).toBe('MEDIUM');
});

test('the schema 23 migration drops retired feature tables, cleans image jobs without losing attempt history, strips legacy JSON keys, and marks memo sources dirty', () => {
  const stderr = captureStderr();
  const fresh = open(databasePath());
  const freshObjects = fresh.db
    .prepare(
      "SELECT type,name,tbl_name,sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY name"
    )
    .all() as SchemaObject[];
  const v22LegacyDdl = [
    `CREATE TABLE scene_commands(
      chat_id TEXT PRIMARY KEY REFERENCES chats(id) ON DELETE CASCADE,
      revision INTEGER NOT NULL DEFAULT 0,
      text TEXT NOT NULL DEFAULT '',
      updated_at TEXT NOT NULL
    )`,
    `CREATE TABLE outline_nodes(
      id TEXT PRIMARY KEY,
      chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
      parent_id TEXT REFERENCES outline_nodes(id) ON DELETE CASCADE,
      level TEXT NOT NULL,
      sort_order INTEGER NOT NULL,
      title TEXT NOT NULL,
      intent TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'draft',
      revision INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )`,
    `CREATE TABLE outline_links(
      id TEXT PRIMARY KEY,
      chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
      from_node_id TEXT NOT NULL REFERENCES outline_nodes(id) ON DELETE CASCADE,
      to_node_id TEXT NOT NULL REFERENCES outline_nodes(id) ON DELETE CASCADE,
      kind TEXT NOT NULL,
      note TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL
    )`,
    `CREATE TABLE outline_writings(
      id TEXT PRIMARY KEY,
      node_id TEXT NOT NULL REFERENCES outline_nodes(id) ON DELETE CASCADE,
      source_id TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
      origin TEXT NOT NULL,
      created_at TEXT NOT NULL
    )`,
    `CREATE TABLE outline_focus(
      chat_id TEXT PRIMARY KEY REFERENCES chats(id) ON DELETE CASCADE,
      node_id TEXT NOT NULL REFERENCES outline_nodes(id) ON DELETE CASCADE,
      updated_at TEXT NOT NULL
    )`,
    `CREATE TABLE scene_memos(
      source_id TEXT PRIMARY KEY REFERENCES sources(id) ON DELETE CASCADE,
      memo TEXT NOT NULL DEFAULT '',
      updated_at TEXT NOT NULL
    )`,
    `CREATE TABLE chat_world_state(
      chat_id TEXT PRIMARY KEY REFERENCES chats(id) ON DELETE CASCADE,
      revision INTEGER NOT NULL DEFAULT 0,
      body TEXT NOT NULL DEFAULT '{}',
      updated_at TEXT NOT NULL
    )`,
  ];
  const path = databaseFromStatements(
    [...schemaStatements(freshObjects), ...v22LegacyDdl],
    22,
    fresh,
    `INSERT INTO chats(id,title,settings_revision,settings,created_at) VALUES('chat-v22','V22',1,'{}','${AT}');
     INSERT INTO runs(id,chat_id,status,request,snapshot,request_key,command,created_at,updated_at)
       VALUES('run-v22','chat-v22','completed','request','{}','key','{}','${AT}','${AT}');
     INSERT INTO sources(id,chat_id,run_id,text,hash,created_at)
       VALUES('source-v22','chat-v22','run-v22','Scene','hash','${AT}');
     INSERT INTO profiles(chat_id,body)
       VALUES('chat-v22','{"chatId":"chat-v22","revision":2,"image":true,"imageTranslation":false,"authorNote":"보존할 작가 노트","routes":{"main":null,"translation":null}}');
     INSERT INTO versions(kind,id,revision,body)
       VALUES('content','bot-v22',1,'{"id":"bot-v22","kind":"bot","revision":1,"title":"Bot","package":{"title":"Bot","imageHandoff":{"owner":"jev","reason":"legacy"}}}');
     INSERT INTO jobs(id,chat_id,source_revision,source_hash,kind,status,generation,created_at,updated_at)
       VALUES('job-img','chat-v22','source-v22','hash','image','completed',1,'${AT}','${AT}'),
             ('job-tr','chat-v22','source-v22','hash','translation','completed',1,'${AT}','${AT}');
     INSERT INTO job_results(job_id,generation,result,created_at)
       VALUES('job-img',1,'{"placements":[]}','${AT}'),
             ('job-tr',1,'{"text":"번역"}','${AT}');
     INSERT INTO attempts(id,chat_id,run_id,job_id,role,connection_id,model_id,status,request,cost_usd)
       VALUES('att-img','chat-v22',NULL,'job-img','image','conn-1','model-1','completed','{}',0.05);
     INSERT INTO provider_batches(attempt_id,owner_kind,run_id,job_id,protocol,ordinal,batch_id,custom_id,request_sha256,status,result,created_at,updated_at)
       VALUES('att-img','job',NULL,'job-img','anthropic-messages-v1',0,'batch-img','att-img','sha','completed',NULL,'${AT}','${AT}');
     INSERT INTO execution_tool_diagnostics(run_id,job_id,illustration_job_id,origin,data)
       VALUES(NULL,'job-img',NULL,'tool','{"name":"image.place"}');
     INSERT INTO scene_commands(chat_id,revision,text,updated_at) VALUES('chat-v22',1,'cmd','${AT}');
     INSERT INTO outline_nodes(id,chat_id,parent_id,level,sort_order,title,intent,status,revision,created_at,updated_at)
       VALUES('node-1','chat-v22',NULL,'arc',0,'Arc 1','','draft',1,'${AT}','${AT}');
     INSERT INTO outline_links(id,chat_id,from_node_id,to_node_id,kind,note,created_at)
       VALUES('link-1','chat-v22','node-1','node-1','foreshadows','','${AT}');
     INSERT INTO outline_writings(id,node_id,source_id,origin,created_at)
       VALUES('ow-1','node-1','source-v22','focus','${AT}');
     INSERT INTO outline_focus(chat_id,node_id,updated_at) VALUES('chat-v22','node-1','${AT}');
     INSERT INTO scene_memos(source_id,memo,updated_at) VALUES('source-v22','메모 내용','${AT}');
     INSERT INTO chat_world_state(chat_id,revision,body,updated_at) VALUES('chat-v22',1,'{"location":"부두"}','${AT}');`
  );
  const migrated = open(path);

  expect(databaseSchemaVersion(migrated.db)).toBe(DATABASE_SCHEMA_VERSION);
  expect(schemaStructure(migrated.db)).toEqual(schemaStructure(fresh.db));
  expect(preMigrationBackups(path, 22)).toHaveLength(1);
  expect(stderr).toEqual([]);
  expect(migrated.db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);

  for (const dropped of [
    'scene_commands',
    'outline_nodes',
    'outline_links',
    'outline_writings',
    'outline_focus',
    'scene_memos',
    'chat_world_state',
  ]) {
    expect(
      migrated.db.prepare('SELECT 1 FROM sqlite_schema WHERE name=?').get(dropped),
      dropped
    ).toBeUndefined();
  }

  expect(migrated.db.prepare('SELECT id, kind FROM jobs ORDER BY id').all()).toEqual([
    { id: 'job-tr', kind: 'translation' },
  ]);
  expect(migrated.db.prepare('SELECT job_id FROM job_results ORDER BY job_id').all()).toEqual([
    { job_id: 'job-tr' },
  ]);
  expect(
    migrated.db.prepare('SELECT id, job_id, cost_usd FROM attempts WHERE id=?').get('att-img')
  ).toEqual({ id: 'att-img', job_id: null, cost_usd: 0.05 });
  expect(rows(migrated, 'provider_batches')).toEqual([]);
  expect(rows(migrated, 'execution_tool_diagnostics')).toEqual([]);

  const migratedProfile = JSON.parse(
    String(
      (
        migrated.db.prepare('SELECT body FROM profiles WHERE chat_id=?').get('chat-v22') as {
          body: string;
        }
      ).body
    )
  ) as Record<string, unknown>;
  expect(migratedProfile.authorNote).toBe('보존할 작가 노트');
  expect(migratedProfile).not.toHaveProperty('image');
  expect(migratedProfile).not.toHaveProperty('imageTranslation');

  const migratedContent = JSON.parse(
    String(
      (
        migrated.db
          .prepare("SELECT body FROM versions WHERE kind='content' AND id='bot-v22' AND revision=1")
          .get() as { body: string }
      ).body
    )
  ) as { package: Record<string, unknown> };
  expect(migratedContent.package.title).toBe('Bot');
  expect(migratedContent.package).not.toHaveProperty('imageHandoff');

  expect(
    migrated.db
      .prepare('SELECT source_id FROM search_dirty_sources WHERE source_id=?')
      .get('source-v22')
  ).toEqual({ source_id: 'source-v22' });
});

test('the schema 24 migration drops legacy helper tables, preserves attachment_blobs and attempt history, cleans helper streams and context keys, and creates acp_sessions', () => {
  const stderr = captureStderr();
  const fresh = open(databasePath());
  const freshObjects = fresh.db
    .prepare(
      "SELECT type,name,tbl_name,sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY name"
    )
    .all() as SchemaObject[];
  const v23Statements = schemaStatements(freshObjects)
    .filter((sql) => !/acp_sessions|acp_session_messages/u.test(sql))
    .map((sql) =>
      /CREATE TABLE\s+response_stream_tasks\b/u.test(sql)
        ? `CREATE TABLE response_stream_tasks(
            task_kind TEXT NOT NULL CHECK(task_kind IN ('main','translation','helper')),
            task_id TEXT NOT NULL,
            chat_id TEXT REFERENCES chats(id) ON DELETE CASCADE,
            run_id TEXT REFERENCES runs(id) ON DELETE CASCADE,
            helper_task_id TEXT REFERENCES helper_tasks(id) ON DELETE CASCADE,
            owner TEXT NOT NULL,
            status TEXT NOT NULL CHECK(status IN ('running','completed','failed','cancelled','interrupted','refused','partial')),
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            PRIMARY KEY(task_kind,task_id)
          )`
        : sql
    );
  const v23LegacyDdl = [
    `CREATE TABLE helper_conversations(
      id TEXT PRIMARY KEY,
      scope_key TEXT NOT NULL,
      creation_key TEXT NOT NULL UNIQUE,
      creation_hash TEXT NOT NULL,
      chat_id TEXT REFERENCES chats(id) ON DELETE CASCADE,
      scope TEXT NOT NULL,
      title TEXT NOT NULL,
      auto_title INTEGER NOT NULL DEFAULT 1,
      revision INTEGER NOT NULL DEFAULT 1,
      persona TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )`,
    `CREATE TABLE helper_tasks(
      id TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL REFERENCES helper_conversations(id) ON DELETE CASCADE,
      request_key TEXT NOT NULL,
      request TEXT NOT NULL,
      status TEXT NOT NULL,
      snapshot TEXT NOT NULL,
      usage TEXT NOT NULL DEFAULT '{}',
      error TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )`,
    `CREATE TABLE helper_messages(
      id TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL REFERENCES helper_conversations(id) ON DELETE CASCADE,
      task_id TEXT REFERENCES helper_tasks(id) ON DELETE CASCADE,
      role TEXT NOT NULL,
      text TEXT NOT NULL,
      artifacts TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL
    )`,
    `CREATE TABLE helper_message_attachments(
      message_id TEXT PRIMARY KEY REFERENCES helper_messages(id) ON DELETE CASCADE,
      conversation_id TEXT NOT NULL REFERENCES helper_conversations(id) ON DELETE CASCADE,
      images TEXT NOT NULL DEFAULT '[]',
      files TEXT NOT NULL DEFAULT '[]'
    )`,
    `CREATE TABLE helper_conversation_reads(
      conversation_id TEXT PRIMARY KEY REFERENCES helper_conversations(id) ON DELETE CASCADE,
      read_activity_seq INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL
    )`,
    `CREATE TABLE helper_events(
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      conversation_id TEXT NOT NULL REFERENCES helper_conversations(id) ON DELETE CASCADE,
      task_id TEXT REFERENCES helper_tasks(id) ON DELETE CASCADE,
      kind TEXT NOT NULL,
      data TEXT NOT NULL,
      at TEXT NOT NULL
    )`,
    `CREATE TABLE helper_operations(
      id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL REFERENCES helper_tasks(id) ON DELETE CASCADE,
      tool TEXT NOT NULL,
      result TEXT NOT NULL,
      created_at TEXT NOT NULL
    )`,
    `CREATE TABLE helper_task_attempts(
      task_id TEXT NOT NULL REFERENCES helper_tasks(id) ON DELETE CASCADE,
      attempt_id TEXT PRIMARY KEY REFERENCES attempts(id) ON DELETE CASCADE,
      purpose TEXT NOT NULL,
      segment INTEGER NOT NULL
    )`,
  ];
  const path = databaseFromStatements(
    [...v23Statements, ...v23LegacyDdl],
    23,
    fresh,
    `INSERT INTO chats(id,title,settings_revision,settings,created_at) VALUES('chat-v23','V23',1,'{}','${AT}');
     INSERT INTO runs(id,chat_id,status,request,snapshot,request_key,command,created_at,updated_at)
       VALUES('run-v23','chat-v23','completed','request','{}','key','{}','${AT}','${AT}');
     INSERT INTO attempts(id,chat_id,run_id,role,connection_id,model_id,status,request,cost_usd)
       VALUES('att-helper-v23','chat-v23',NULL,'helper','conn-1','model-1','completed','{}',0.12);
     INSERT INTO helper_conversations(id,scope_key,creation_key,creation_hash,chat_id,scope,title,auto_title,revision,persona,created_at,updated_at)
       VALUES('hconv-1','chat:chat-v23','ck-1','ch-1','chat-v23','{"kind":"chat","chatId":"chat-v23"}','Legacy Helper',0,1,'','${AT}','${AT}');
     INSERT INTO helper_tasks(id,conversation_id,request_key,request,status,snapshot,usage,created_at,updated_at)
       VALUES('htask-1','hconv-1','rk-1','Help','completed','{}','{}','${AT}','${AT}');
     INSERT INTO helper_task_attempts(task_id,attempt_id,purpose,segment)
       VALUES('htask-1','att-helper-v23','helper',0);
     INSERT INTO attachment_blobs(hash,bytes)
       VALUES('deadbeef',X'25504446');
     INSERT INTO response_stream_tasks(task_kind,task_id,chat_id,run_id,helper_task_id,owner,status,created_at,updated_at)
       VALUES('main','run-v23','chat-v23','run-v23',NULL,'owner','completed','${AT}','${AT}'),
             ('helper','htask-1','chat-v23',NULL,'htask-1','owner','completed','${AT}','${AT}');
     INSERT INTO context_checkpoints(id,scope_key,chat_id,revision,hash,origin,plan,created_at,activated)
       VALUES('cp-helper','helper:hconv-1','chat-v23',1,'h1','auto','{}','${AT}',1),
             ('cp-chat','chat:chat-v23','chat-v23',1,'h2','auto','{}','${AT}',1);
     INSERT INTO context_heads(scope_key,chat_id,revision,checkpoint_id)
       VALUES('helper:hconv-1','chat-v23',1,'cp-helper'),
             ('chat:chat-v23','chat-v23',1,'cp-chat');
     INSERT INTO context_commands(scope_key,chat_id,request_key,command_hash,revision)
       VALUES('helper:hconv-1','chat-v23','k1','ch1',1);`
  );
  const migrated = open(path);

  expect(databaseSchemaVersion(migrated.db)).toBe(DATABASE_SCHEMA_VERSION);
  expect(schemaStructure(migrated.db)).toEqual(schemaStructure(fresh.db));
  expect(preMigrationBackups(path, 23)).toHaveLength(1);
  expect(stderr).toEqual([]);
  expect(migrated.db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);

  for (const dropped of [
    'helper_conversations',
    'helper_messages',
    'helper_message_attachments',
    'helper_conversation_reads',
    'helper_tasks',
    'helper_events',
    'helper_operations',
    'helper_task_attempts',
  ]) {
    expect(
      migrated.db.prepare('SELECT 1 FROM sqlite_schema WHERE name=?').get(dropped),
      dropped
    ).toBeUndefined();
  }

  expect(
    migrated.db.prepare("SELECT 1 FROM sqlite_schema WHERE name='acp_sessions'").get()
  ).toBeTruthy();
  expect(
    migrated.db.prepare('SELECT id, role, cost_usd FROM attempts WHERE id=?').get('att-helper-v23')
  ).toEqual({ id: 'att-helper-v23', role: 'helper', cost_usd: 0.12 });
  expect(
    migrated.db.prepare('SELECT hash, length(bytes) AS size FROM attachment_blobs').all()
  ).toEqual([{ hash: 'deadbeef', size: 4 }]);
  expect(migrated.db.prepare('SELECT task_kind, task_id FROM response_stream_tasks').all()).toEqual(
    [{ task_kind: 'main', task_id: 'run-v23' }]
  );
  expect(
    migrated.db.prepare('SELECT scope_key FROM context_heads ORDER BY scope_key').all()
  ).toEqual([{ scope_key: 'chat:chat-v23' }]);
  expect(rows(migrated, 'context_commands')).toEqual([]);
  expect(migrated.db.prepare('SELECT id FROM context_checkpoints ORDER BY id').all()).toEqual([
    { id: 'cp-chat' },
  ]);
});
