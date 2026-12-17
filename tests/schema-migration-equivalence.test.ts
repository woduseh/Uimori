import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, expect, test, vi } from 'vitest';
import { DATABASE_SCHEMA_VERSION, databaseSchemaVersion } from '../server/db/database-schema.js';
import { agentPermissions } from '../server/helper/agent-permissions.js';
import { Store } from '../server/store.js';

const AT = '2026-12-18T00:00:00.000Z';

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

test('schema 28 -> 29 migration creates VACUUM INTO backup, backfills chat_variable_outputs & context_heads into scene_checkpoints, drops legacy variable journal/outputs, adds media_blobs and writer ledger origin, and matches fresh v29 schema', () => {
  const path = databasePath();
  const seed = new Store(path);
  const openingText = 'Opening scene from v28';
  const openingHash = createHash('sha256').update(openingText).digest('hex');
  const secondText = 'Second scene from v28';
  const secondHash = createHash('sha256').update(secondText).digest('hex');

  // Downgrade fresh v29 DB shape to exact v28 shape.
  seed.db.exec('PRAGMA foreign_keys=OFF;');
  seed.db.exec(`
    DROP TABLE media_blobs;
    CREATE TABLE chat_variable_journal(
      chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
      request_key TEXT NOT NULL,
      payload_hash TEXT NOT NULL,
      revision INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY(chat_id,request_key)
    );
    CREATE TABLE chat_variable_outputs(
      source_id TEXT PRIMARY KEY REFERENCES sources(id) ON DELETE CASCADE,
      body TEXT NOT NULL
    );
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
      origin TEXT NOT NULL CHECK(origin IN ('author','mcp','handover','reanchored','extracted')),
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

    INSERT INTO versions(kind,id,revision,body,title,subkind,summary_json)
      VALUES('content','bot-v28',1,'{"id":"bot-v28","revision":1,"kind":"bot","title":"V28 Bot","description":"","text":"","loading":"pinned","relatedIds":[],"package":{"version":2,"id":"bot-v28","revision":1,"title":"V28 Bot","description":"","lore":[],"nativeRisu":{"version":1,"card":{"name":"V28 Bot"},"assets":[],"sourceHash":"abc"}}}','V28 Bot','bot','{"id":"bot-v28","revision":1}');
    INSERT INTO chats(id,title,head_revision,settings_revision,settings,created_at)
      VALUES('chat-v28','V28 Chat','src-2',1,'{"maxCalls":8}','${AT}');
    INSERT INTO chat_organization(chat_id,bot_id,revision,sort_position)
      VALUES('chat-v28','bot-v28',1,0);
    INSERT INTO sources(id,chat_id,run_id,parent_revision,text,hash,created_at,is_opening)
      VALUES
        ('src-1','chat-v28',NULL,NULL,'${openingText}','${openingHash}','${AT}',1),
        ('src-2','chat-v28',NULL,'src-1','${secondText}','${secondHash}','${AT}',0);
    INSERT INTO chat_variable_journal(chat_id,request_key,payload_hash,revision,created_at)
      VALUES('chat-v28','rk-1','ph-1',1,'${AT}');
    INSERT INTO chat_variable_outputs(source_id,body)
      VALUES('src-1','{"revision":1,"values":{"hp":"90"}}');
    INSERT INTO scene_checkpoints(chat_id,checkpoint_id,body,updated_at)
      VALUES('chat-v28','src-2','{"loreState":null,"illustrationContinuity":null,"capturedAt":"${AT}"}','${AT}');
    INSERT INTO context_checkpoints(id,scope_key,chat_id,revision,hash,origin,plan,created_at,activated)
      VALUES('ctx-cp-1','chat:chat-v28','chat-v28',1,'${'a'.repeat(64)}','automatic','{"compacted":[{"revision":"src-1","hash":"${openingHash}"}],"summary":"Summary"}','${AT}',1);
    INSERT INTO context_heads(scope_key,chat_id,revision,checkpoint_id)
      VALUES('chat:chat-v28','chat-v28',1,'ctx-cp-1');
    INSERT INTO narrative_ledger_events(id,chat_id,source_id,source_hash,seq,kind,op,claim_id,status,origin,payload,created_at)
      VALUES('ev-v28','chat-v28','src-1','${openingHash}',1,'fact','assert','claim-v28','confirmed','extracted','{"kind":"fact","factType":"event","textMd":"Fact"}','${AT}');

    PRAGMA user_version=28;
    PRAGMA foreign_keys=ON;
  `);
  seed.close();

  const migrated = open(path);
  const fresh = open(databasePath());

  expect(databaseSchemaVersion(migrated.db)).toBe(29);
  expect(DATABASE_SCHEMA_VERSION).toBe(29);
  expect(preMigrationBackups(path, 28)).toHaveLength(1);
  expect(normalizedSchema(migrated.db)).toEqual(normalizedSchema(fresh.db));
  expect(migrated.db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  expect(migrated.db.prepare('PRAGMA integrity_check').get()!.integrity_check).toBe('ok');

  // Legacy tables are gone
  expect(
    migrated.db
      .prepare(
        "SELECT name FROM sqlite_schema WHERE type='table' AND name IN ('chat_variable_journal','chat_variable_outputs')"
      )
      .all()
  ).toEqual([]);

  // Backfilled variableState on src-1 and contextCheckpointId on head src-2
  const cp1 = JSON.parse(
    String(
      (
        migrated.db
          .prepare('SELECT body FROM scene_checkpoints WHERE chat_id=? AND checkpoint_id=?')
          .get('chat-v28', 'src-1') as { body: string }
      ).body
    )
  );
  expect(cp1.variableState).toEqual({ revision: 1, values: { hp: '90' } });
  expect(cp1.loreState).toBeUndefined();
  expect(cp1.illustrationContinuity).toBeUndefined();

  const cp2 = JSON.parse(
    String(
      (
        migrated.db
          .prepare('SELECT body FROM scene_checkpoints WHERE chat_id=? AND checkpoint_id=?')
          .get('chat-v28', 'src-2') as { body: string }
      ).body
    )
  );
  expect(cp2.contextCheckpointId).toBe('ctx-cp-1');
  expect(cp2.loreState).toBeNull();

  // Writer origin is now accepted on narrative_ledger_events, and existing row survived
  expect(
    migrated.db.prepare('SELECT id, origin FROM narrative_ledger_events WHERE id=?').get('ev-v28')
  ).toEqual({ id: 'ev-v28', origin: 'extracted' });
  migrated.db
    .prepare(
      `INSERT INTO narrative_ledger_events(id,chat_id,source_id,source_hash,seq,kind,op,claim_id,status,origin,payload,created_at)
       VALUES('ev-writer','chat-v28','src-2',?,1,'fact','assert','claim-writer','confirmed','writer','{"kind":"fact","factType":"event","textMd":"Writer fact"}',?)`
    )
    .run(secondHash, AT);
  expect(
    migrated.db.prepare('SELECT origin FROM narrative_ledger_events WHERE id=?').get('ev-writer')
  ).toEqual({ origin: 'writer' });
});

test('chained schema 27 -> 29 migration upgrades cleanly and matches fresh v29 schema', () => {
  const stderr = captureStderr();
  const path = databasePath();
  const seed = new Store(path);
  const imgBytes = Buffer.from('v27-image-bytes');
  const imgHash = createHash('sha256').update(imgBytes).digest('hex');
  const openingText = 'Opening scene from v27';
  const openingHash = createHash('sha256').update(openingText).digest('hex');

  // Downgrade fresh DB shape all the way to v27.
  seed.db.exec('PRAGMA foreign_keys=OFF;');
  seed.db.exec(`
    DROP TABLE media_blobs;
    DROP TABLE scene_checkpoints;
    DROP TABLE image_metadata;
    CREATE TABLE chat_variable_journal(
      chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
      request_key TEXT NOT NULL,
      payload_hash TEXT NOT NULL,
      revision INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY(chat_id,request_key)
    );
    CREATE TABLE chat_variable_outputs(
      source_id TEXT PRIMARY KEY REFERENCES sources(id) ON DELETE CASCADE,
      body TEXT NOT NULL
    );
    DROP TRIGGER IF EXISTS search_sources_insert;
    DROP TRIGGER IF EXISTS search_sources_update;
    DROP INDEX IF EXISTS sources_chat_identity;
    DROP INDEX IF EXISTS sources_chat;
    DROP TABLE sources;
    CREATE TABLE sources(
      id TEXT PRIMARY KEY,
      chat_id TEXT NOT NULL REFERENCES chats(id),
      run_id TEXT NOT NULL UNIQUE REFERENCES runs(id),
      parent_revision TEXT REFERENCES sources(id),
      text TEXT NOT NULL,
      hash TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX sources_chat ON sources(chat_id,created_at);
    CREATE UNIQUE INDEX sources_chat_identity ON sources(chat_id,id);

    INSERT INTO versions(kind,id,revision,body,title,subkind,summary_json)
      VALUES('content','bot-v27',1,'{"id":"bot-v27","revision":1,"kind":"bot","title":"V27 Bot","description":"","text":"","loading":"pinned","relatedIds":[],"package":{"version":2,"id":"bot-v27","revision":1,"title":"V27 Bot","description":"","lore":[],"nativeRisu":{"version":1,"card":{"name":"V27 Bot"},"assets":[],"sourceHash":"abc"}}}','V27 Bot','bot','{"id":"bot-v27","revision":1}');
    INSERT INTO chats(id,title,head_revision,settings_revision,settings,created_at)
      VALUES('chat-v27','V27 Chat','src-v27',1,'{"maxCalls":8}','${AT}');
    INSERT INTO chat_organization(chat_id,bot_id,revision,sort_position)
      VALUES('chat-v27','bot-v27',1,0);
    INSERT INTO runs(id,chat_id,status,request,snapshot,request_key,command,source_revision,created_at,updated_at)
      VALUES('run-v27','chat-v27','completed','Write opening','{}','rk-v27','{}','src-v27','${AT}','${AT}');
    INSERT INTO sources(id,chat_id,run_id,text,hash,created_at)
      VALUES('src-v27','chat-v27','run-v27','${openingText}','${openingHash}','${AT}');
    INSERT INTO narrative_ledger_events(id,chat_id,source_id,source_hash,seq,kind,op,claim_id,status,origin,payload,created_at)
      VALUES('ev-v27','chat-v27','src-v27','${openingHash}',1,'fact','assert','claim-1','confirmed','extracted','{"summary":"Fact"}','${AT}');
    INSERT INTO image_blobs(hash,mime,bytes,byte_length)
      VALUES('${imgHash}','image/png',X'89504E47',4);

    INSERT INTO app_metadata(key,value) VALUES
      ('scene-checkpoint:chat-v27:__root__', '{"capturedAt":"${AT}","loreContextRevision":1}'),
      ('scene-checkpoint:chat-v27:src-v27', '{"capturedAt":"${AT}","loreContextRevision":2}'),
      ('scene-checkpoint:deleted-chat:src-orphan', '{"capturedAt":"${AT}"}'),
      ('image-meta:${imgHash}', '{"width":512,"height":768}'),
      ('image-meta:${'f'.repeat(64)}', '{"width":64,"height":64}');

    PRAGMA user_version=27;
    PRAGMA foreign_keys=ON;
  `);
  seed.close();

  const migrated = open(path);
  const fresh = open(databasePath());

  expect(databaseSchemaVersion(migrated.db)).toBe(DATABASE_SCHEMA_VERSION);
  expect(DATABASE_SCHEMA_VERSION).toBe(29);
  expect(preMigrationBackups(path, 27)).toHaveLength(1);
  expect(stderr).toHaveLength(1);
  expect(stderr[0]).toContain('SCHEMA_MIGRATION_ROWS_SKIPPED from=27 to=29');
  expect(stderr[0]).toContain('scene_checkpoints.orphan=1');
  expect(stderr[0]).toContain('image_metadata.orphan=1');
  expect(normalizedSchema(migrated.db)).toEqual(normalizedSchema(fresh.db));
  expect(migrated.db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  expect(migrated.db.prepare('PRAGMA integrity_check').get()!.integrity_check).toBe('ok');

  expect(migrated.source('src-v27')).toMatchObject({
    id: 'src-v27',
    chatId: 'chat-v27',
    runId: 'run-v27',
    text: 'Opening scene from v27',
  });
  expect(agentPermissions(migrated.db)).toHaveProperty('mcpAllowDelete');
});
