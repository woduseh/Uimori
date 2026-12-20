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

const RETIRED_V29_TABLES_DDL = `
  CREATE TABLE attachment_blobs(hash TEXT PRIMARY KEY,mime TEXT NOT NULL,bytes BLOB NOT NULL,byte_length INTEGER NOT NULL,created_at TEXT NOT NULL);
  CREATE TABLE acp_session_messages(id TEXT PRIMARY KEY,session_id TEXT NOT NULL REFERENCES acp_sessions(id) ON DELETE CASCADE,seq INTEGER NOT NULL,role TEXT NOT NULL,text TEXT NOT NULL,meta TEXT,created_at TEXT NOT NULL);
  CREATE TABLE chat_story_guides(chat_id TEXT PRIMARY KEY REFERENCES chats(id),revision INTEGER NOT NULL DEFAULT 0,config TEXT NOT NULL,brief TEXT,cards TEXT NOT NULL DEFAULT '[]');
  CREATE TABLE context_checkpoints(id TEXT PRIMARY KEY,scope_key TEXT NOT NULL,chat_id TEXT NOT NULL REFERENCES chats(id),revision INTEGER NOT NULL,hash TEXT NOT NULL,parent_checkpoint_id TEXT,origin TEXT NOT NULL,plan TEXT NOT NULL,created_at TEXT NOT NULL,activated INTEGER NOT NULL DEFAULT 0);
  CREATE TABLE context_heads(scope_key TEXT PRIMARY KEY,chat_id TEXT NOT NULL REFERENCES chats(id),revision INTEGER NOT NULL,checkpoint_id TEXT REFERENCES context_checkpoints(id));
  CREATE TABLE context_commands(chat_id TEXT NOT NULL REFERENCES chats(id),request_key TEXT NOT NULL,kind TEXT NOT NULL,payload_hash TEXT NOT NULL,result TEXT NOT NULL,created_at TEXT NOT NULL,PRIMARY KEY(chat_id,request_key));
  CREATE TABLE context_jobs(id TEXT PRIMARY KEY,scope_key TEXT NOT NULL,chat_id TEXT NOT NULL REFERENCES chats(id),origin TEXT NOT NULL,status TEXT NOT NULL,owner TEXT,generation INTEGER NOT NULL DEFAULT 0,expected_head_revision INTEGER NOT NULL,base_checkpoint_id TEXT,input TEXT NOT NULL,snapshot TEXT,checkpoint_id TEXT,error TEXT,created_at TEXT NOT NULL,started_at TEXT,finished_at TEXT,updated_at TEXT NOT NULL,revision INTEGER NOT NULL DEFAULT 0,cancel_requested_at TEXT);
  CREATE TABLE context_job_attempts(job_id TEXT NOT NULL REFERENCES context_jobs(id) ON DELETE CASCADE,attempt_id TEXT NOT NULL UNIQUE REFERENCES attempts(id) ON DELETE CASCADE,ord INTEGER NOT NULL,PRIMARY KEY(job_id,ord));
`;

test('schema 29 -> 30 migration creates VACUUM INTO backup, drops 8 retired tables, strips contextCheckpointId, opens entity kind & voice seed channel slugs, filters non-agy acp_sessions & proposed ledger events, and matches fresh v30 schema', () => {
  const stderr = captureStderr();
  const path = databasePath();
  const seed = new Store(path);
  const openingText = 'Opening scene from v29';
  const openingHash = createHash('sha256').update(openingText).digest('hex');

  seed.db.exec('PRAGMA foreign_keys=OFF;');
  seed.db.exec(`
    ${RETIRED_V29_TABLES_DDL}

    DROP INDEX IF EXISTS acp_sessions_scope;
    DROP INDEX IF EXISTS acp_sessions_remote;
    DROP TABLE acp_sessions;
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
      harness TEXT NOT NULL DEFAULT 'agy' CHECK(harness IN ('agy','codex','claude')),
      remote_id TEXT
    );
    CREATE UNIQUE INDEX acp_sessions_remote ON acp_sessions(harness,remote_id) WHERE remote_id IS NOT NULL;
    CREATE INDEX acp_sessions_scope ON acp_sessions(chat_id,updated_at DESC);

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
      origin TEXT NOT NULL CHECK(origin IN ('author','mcp','handover','reanchored','extracted','writer')),
      payload TEXT NOT NULL,
      created_at TEXT NOT NULL,
      FOREIGN KEY(chat_id, source_id) REFERENCES sources(chat_id, id) ON DELETE CASCADE
    );

    INSERT INTO versions(kind,id,revision,body,title,subkind,summary_json)
      VALUES('content','bot-v29',1,'{"id":"bot-v29","revision":1,"kind":"bot","title":"V29 Bot","description":"","text":"","loading":"pinned","relatedIds":[],"package":{"version":2,"id":"bot-v29","revision":1,"title":"V29 Bot","description":"","lore":[],"nativeRisu":{"version":1,"card":{"name":"V29 Bot"},"assets":[],"sourceHash":"abc"}}}','V29 Bot','bot','{"id":"bot-v29","revision":1}');
    INSERT INTO chats(id,title,head_revision,settings_revision,settings,created_at)
      VALUES('chat-v29','V29 Chat','src-1',1,'{"maxCalls":8}','${AT}');
    INSERT INTO chat_organization(chat_id,bot_id,revision,sort_position)
      VALUES('chat-v29','bot-v29',1,0);
    INSERT INTO sources(id,chat_id,run_id,parent_revision,text,hash,created_at,is_opening)
      VALUES('src-1','chat-v29',NULL,NULL,'${openingText}','${openingHash}','${AT}',1);
    INSERT INTO scene_checkpoints(chat_id,checkpoint_id,body,updated_at)
      VALUES('chat-v29','src-1','{"contextCheckpointId":"ctx-old","workControls":{"mood":"calm"},"capturedAt":"${AT}"}','${AT}');
    INSERT INTO acp_sessions(id,scope_key,chat_id,scope,title,created_at,updated_at,harness,remote_id)
      VALUES
        ('acp-agy','chat:chat-v29','chat-v29','chat','AGY Session','${AT}','${AT}','agy',NULL),
        ('acp-codex','chat:chat-v29','chat-v29','chat','Codex Session','${AT}','${AT}','codex','rem-2'),
        ('acp-claude','workspace',NULL,'workspace','Claude Session','${AT}','${AT}','claude','rem-3');
    INSERT INTO narrative_ledger_events(id,chat_id,source_id,source_hash,seq,kind,op,claim_id,status,origin,payload,created_at)
      VALUES
        ('ev-confirmed','chat-v29','src-1','${openingHash}',1,'fact','assert','claim-1','confirmed','writer','{"kind":"fact","factType":"event","textMd":"Confirmed"}','${AT}'),
        ('ev-proposed','chat-v29','src-1','${openingHash}',2,'fact','assert','claim-2','proposed','extracted','{"kind":"fact","factType":"event","textMd":"Proposed"}','${AT}');

    PRAGMA user_version=29;
    PRAGMA foreign_keys=ON;
  `);
  seed.close();

  const migrated = open(path);
  const fresh = open(databasePath());

  expect(databaseSchemaVersion(migrated.db)).toBe(30);
  expect(DATABASE_SCHEMA_VERSION).toBe(30);
  expect(preMigrationBackups(path, 29)).toHaveLength(1);
  expect(normalizedSchema(migrated.db)).toEqual(normalizedSchema(fresh.db));
  expect(migrated.db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  expect(migrated.db.prepare('PRAGMA integrity_check').get()!.integrity_check).toBe('ok');

  // All 8 retired tables are dropped
  expect(
    migrated.db
      .prepare(
        `SELECT name FROM sqlite_schema WHERE type='table' AND name IN (
          'attachment_blobs','acp_session_messages','chat_story_guides',
          'context_checkpoints','context_heads','context_commands','context_jobs','context_job_attempts'
        )`
      )
      .all()
  ).toEqual([]);

  // contextCheckpointId is stripped while other checkpoint fields remain intact
  const cp = JSON.parse(
    String(
      (
        migrated.db
          .prepare('SELECT body FROM scene_checkpoints WHERE chat_id=? AND checkpoint_id=?')
          .get('chat-v29', 'src-1') as { body: string }
      ).body
    )
  );
  expect(cp.contextCheckpointId).toBeUndefined();
  expect(cp.workControls).toEqual({ mood: 'calm' });

  // Only 'agy' ACP session and 'confirmed' ledger event survived, with skipped counts logged
  expect(migrated.db.prepare('SELECT id, harness FROM acp_sessions').all()).toEqual([
    { id: 'acp-agy', harness: 'agy' },
  ]);
  expect(migrated.db.prepare('SELECT id, status FROM narrative_ledger_events').all()).toEqual([
    { id: 'ev-confirmed', status: 'confirmed' },
  ]);
  expect(stderr).toHaveLength(1);
  expect(stderr[0]).toContain('SCHEMA_MIGRATION_ROWS_SKIPPED from=29 to=30');
  expect(stderr[0]).toContain('acp_sessions.retired_harness=2');
  expect(stderr[0]).toContain('narrative_ledger_events.proposed=1');

  // Custom slug entity kind and voice seed channel are accepted in v30
  migrated.db
    .prepare(
      `INSERT INTO narrative_entities(id,content_id,slug,kind,name,updated_at)
       VALUES('ent-custom','bot-v29','clockwork-core','mechanism','태엽 코어',?)`
    )
    .run(AT);
  migrated.db
    .prepare(
      `INSERT INTO narrative_voice_seeds(id,content_id,entity_id,channel,text_md,updated_at)
       VALUES('vs-custom','bot-v29','ent-custom','telepathy','[공명음]',?)`
    )
    .run(AT);
  expect(
    migrated.db.prepare('SELECT kind FROM narrative_entities WHERE id=?').get('ent-custom')
  ).toEqual({ kind: 'mechanism' });
  expect(
    migrated.db.prepare('SELECT channel FROM narrative_voice_seeds WHERE id=?').get('vs-custom')
  ).toEqual({ channel: 'telepathy' });
});

test('chained schema 28 -> 30 migration backfills chat_variable_outputs into scene_checkpoints, drops v28/v29 retired tables, and matches fresh v30 schema', () => {
  const path = databasePath();
  const seed = new Store(path);
  const openingText = 'Opening scene from v28';
  const openingHash = createHash('sha256').update(openingText).digest('hex');
  const secondText = 'Second scene from v28';
  const secondHash = createHash('sha256').update(secondText).digest('hex');

  seed.db.exec('PRAGMA foreign_keys=OFF;');
  seed.db.exec(`
    DROP TABLE media_blobs;
    ${RETIRED_V29_TABLES_DDL}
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

  expect(databaseSchemaVersion(migrated.db)).toBe(30);
  expect(DATABASE_SCHEMA_VERSION).toBe(30);
  expect(preMigrationBackups(path, 28)).toHaveLength(1);
  expect(normalizedSchema(migrated.db)).toEqual(normalizedSchema(fresh.db));
  expect(migrated.db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  expect(migrated.db.prepare('PRAGMA integrity_check').get()!.integrity_check).toBe('ok');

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

  const cp2 = JSON.parse(
    String(
      (
        migrated.db
          .prepare('SELECT body FROM scene_checkpoints WHERE chat_id=? AND checkpoint_id=?')
          .get('chat-v28', 'src-2') as { body: string }
      ).body
    )
  );
  expect(cp2.contextCheckpointId).toBeUndefined();
  expect(cp2.loreState).toBeNull();
});

test('chained schema 27 -> 30 migration upgrades cleanly and matches fresh v30 schema', () => {
  const stderr = captureStderr();
  const path = databasePath();
  const seed = new Store(path);
  const imgBytes = Buffer.from('v27-image-bytes');
  const imgHash = createHash('sha256').update(imgBytes).digest('hex');
  const openingText = 'Opening scene from v27';
  const openingHash = createHash('sha256').update(openingText).digest('hex');

  seed.db.exec('PRAGMA foreign_keys=OFF;');
  seed.db.exec(`
    DROP TABLE media_blobs;
    DROP TABLE scene_checkpoints;
    DROP TABLE image_metadata;
    ${RETIRED_V29_TABLES_DDL}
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
  expect(DATABASE_SCHEMA_VERSION).toBe(30);
  expect(preMigrationBackups(path, 27)).toHaveLength(1);
  expect(stderr).toHaveLength(1);
  expect(stderr[0]).toContain('SCHEMA_MIGRATION_ROWS_SKIPPED from=27 to=30');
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
