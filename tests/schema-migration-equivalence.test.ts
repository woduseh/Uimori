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

test('schema 27 -> 28 migration creates VACUUM INTO backup, promotes scene_checkpoints & image_metadata from app_metadata, decouples sources from runs, and matches fresh v28 schema', () => {
  const stderr = captureStderr();
  const path = databasePath();
  const seed = new Store(path);
  const imgBytes = Buffer.from('v27-image-bytes');
  const imgHash = createHash('sha256').update(imgBytes).digest('hex');
  const openingText = 'Opening scene from v27';
  const openingHash = createHash('sha256').update(openingText).digest('hex');

  // Downgrade the fresh DB shape to v27 (run_id NOT NULL on sources, legacy app_metadata keys, no scene_checkpoints / image_metadata tables).
  seed.db.exec('PRAGMA foreign_keys=OFF;');
  seed.db.exec(`
    DROP TABLE scene_checkpoints;
    DROP TABLE image_metadata;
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

  // 1. Version, pre-migration backup, orphan warning diagnostics, and exact DDL equivalence
  expect(databaseSchemaVersion(migrated.db)).toBe(DATABASE_SCHEMA_VERSION);
  expect(DATABASE_SCHEMA_VERSION).toBe(28);
  expect(preMigrationBackups(path, 27)).toHaveLength(1);
  expect(stderr).toHaveLength(1);
  expect(stderr[0]).toContain('SCHEMA_MIGRATION_ROWS_SKIPPED from=27 to=28');
  expect(stderr[0]).toContain('scene_checkpoints.orphan=1');
  expect(stderr[0]).toContain('image_metadata.orphan=1');
  expect(normalizedSchema(migrated.db)).toEqual(normalizedSchema(fresh.db));
  expect(migrated.db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  expect(migrated.db.prepare('PRAGMA integrity_check').get()!.integrity_check).toBe('ok');

  // 2. Promoted app_metadata keys live in canonical tables and are removed from app_metadata
  expect(
    migrated.db
      .prepare(
        'SELECT chat_id, checkpoint_id, body FROM scene_checkpoints ORDER BY chat_id, checkpoint_id'
      )
      .all()
  ).toEqual([
    {
      chat_id: 'chat-v27',
      checkpoint_id: '__root__',
      body: `{"capturedAt":"${AT}","loreContextRevision":1}`,
    },
    {
      chat_id: 'chat-v27',
      checkpoint_id: 'src-v27',
      body: `{"capturedAt":"${AT}","loreContextRevision":2}`,
    },
  ]);
  expect(migrated.db.prepare('SELECT hash, body FROM image_metadata').all()).toEqual([
    { hash: imgHash, body: '{"width":512,"height":768}' },
  ]);
  expect(
    migrated.db
      .prepare(
        "SELECT key FROM app_metadata WHERE key LIKE 'scene-checkpoint:%' OR key LIKE 'image-meta:%'"
      )
      .all()
  ).toEqual([]);

  // 3. Existing run-backed source + ledger FK survived, and standalone run_id IS NULL source inserts cleanly
  expect(migrated.source('src-v27')).toMatchObject({
    id: 'src-v27',
    chatId: 'chat-v27',
    runId: 'run-v27',
    text: 'Opening scene from v27',
  });
  const standalone = migrated.transaction(() =>
    migrated.sources.createStandaloneInTransaction('chat-v27', {
      text: 'Handwritten standalone scene without a backing run.',
      requestText: 'Manual author note',
    })
  );
  expect(standalone.runId).toBeNull();
  expect(standalone.requestText).toBe('Manual author note');
  expect(migrated.history(migrated.chat('chat-v27').headRevision).map((h) => h.revision)).toEqual([
    'src-v27',
    standalone.id,
  ]);
  expect(
    migrated.db
      .prepare('SELECT source_id FROM search_dirty_sources WHERE source_id=?')
      .get(standalone.id)
  ).toEqual({ source_id: standalone.id });

  // 4. Agent read-only permissions work identically on migrated DB
  expect(agentPermissions(migrated.db)).toHaveProperty('mcpAllowDelete');
});
