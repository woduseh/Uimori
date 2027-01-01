import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, expect, test } from 'vitest';
import { NATIVE_WORK_FORMAT } from '../core/content-model.js';
import { defaultCreativePolicy } from '../core/creative-policy.js';
import { createEmptyNativeWork } from '../core/native-work.js';
import { readSceneContext } from '../server/chat/scene-context.js';
import { DATABASE_SCHEMA_VERSION, databaseSchemaVersion } from '../server/db/database-schema.js';
import { Store } from '../server/store.js';
import { createFixtureChat } from './fixtures/chat.js';
import { completedSource } from './fixtures/story.js';

const AT = '2026-12-20T00:00:00.000Z';

const directories: string[] = [];
const opened: Store[] = [];
afterEach(() => {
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

test.each([30, 31, 32])(
  'schema %i upgrades work settings once without pinning generated defaults or rewriting frozen requests',
  (version) => {
    const path = databasePath();
    const seed = new Store(path);
    const work = { ...createEmptyNativeWork(), premiseMd: '기록 그대로\n  한 줄 더' };
    const changed = {
      frame: 'ensemble',
      form: 'epistolary',
      perspective: { person: 'second', focalEntityId: 'reader' },
      context: { epistemicMode: 'strict', preloadActiveCast: false },
    } as const;
    const rp = defaultCreativePolicy('roleplay');
    const custom = {
      ...rp,
      ...changed,
      perspective: { ...rp.perspective, ...changed.perspective },
      context: { ...rp.context, ...changed.context },
    };
    const model = (id: string, fields: object) => ({
      id,
      revision: 17,
      title: id,
      description: '',
      kind: 'bot',
      format: NATIVE_WORK_FORMAT,
      work: { ...work, ...fields },
    });
    const legacy = model('custom', { defaultPolicy: custom });
    const frozen = {
      profile: { nativeWork: legacy },
      narrative: { effectivePolicy: custom },
      promptCompilation: { messages: [{ text: '  original contract\n' }] },
    };
    try {
      const insert = seed.db.prepare(
        "INSERT INTO versions(kind,id,revision,body) VALUES('content',?,17,?)"
      );
      for (const row of [
        model('novel', { defaultPolicy: defaultCreativePolicy('novel') }),
        model('rp', { defaultPolicy: rp }),
        legacy,
        model('inherit', {
          defaultPolicy: custom,
          policyInheritance: { authorship: true, context: true },
        }),
      ])
        insert.run(row.id, JSON.stringify(row));
      seed.db
        .prepare(
          "INSERT INTO chats(id,title,settings_revision,settings,created_at) VALUES('c','c',1,'{}',?)"
        )
        .run(AT);
      seed.db
        .prepare(`INSERT INTO runs(id,chat_id,status,request,snapshot,request_key,command,created_at,updated_at)
          VALUES('r','c','queued','scene',?,'key','{}',?,?)`)
        .run(JSON.stringify(frozen), AT, AT);
      seed.db.exec(`PRAGMA user_version=${version}`);
    } finally {
      seed.close();
    }

    const migrated = open(path);
    const customModel = model('custom', { policy: changed });
    for (const id of ['rp', 'novel'])
      expect(migrated.product.stored('content', id)).toEqual(model(id, {}));
    expect(migrated.product.stored('content', 'custom')).toEqual(customModel);
    expect(migrated.product.stored('content', 'inherit')).toEqual(
      model('inherit', { policy: { perspective: changed.perspective, form: changed.form } })
    );
    const run = migrated.db.prepare("SELECT status,snapshot FROM runs WHERE id='r'").get()!;
    expect(run.status).toBe('queued');
    expect(JSON.parse(String(run.snapshot))).toEqual({
      ...frozen,
      profile: { nativeWork: customModel },
    });
    expect(normalizedSchema(migrated.db)).toEqual(normalizedSchema(open(databasePath()).db));
    const backups = preMigrationBackups(path, version);
    expect(backups).toHaveLength(1);
    const backup = new DatabaseSync(join(dirname(path), backups[0]!), { readOnly: true });
    try {
      expect(databaseSchemaVersion(backup)).toBe(version);
      expect(
        backup.prepare("SELECT body FROM versions WHERE kind='content' AND id='custom'").get()?.body
      ).toBe(JSON.stringify(legacy));
    } finally {
      backup.close();
    }
  }
);

test.each([30, 31, 32, 33])(
  'schema %i keeps scene exclusions, flashbacks and scoped reveals, without modifying prior run receipts',
  (version) => {
    const path = databasePath();
    const seed = new Store(path);
    const chat = createFixtureChat(seed, '숨긴 장면');
    const old = createFixtureChat(seed, '은퇴한 연출만 지정');
    const scene = completedSource(seed, chat.id, '숨긴 원문');
    const head = completedSource(seed, chat.id, '이후 장면');
    const oldHead = completedSource(seed, old.id, '다른 채팅');
    const mask = { kind: 'restricted', visibleText: '대체문', sourceHash: scene.hash };
    const defaults = {
      autoExtract: true,
      defaultPerspective: { person: 'first' },
      creativeOverrides: { mode: 'novel' },
    };
    const retired = {
      includeIds: ['a'],
      excludeIds: ['b'],
      locationId: 'loc',
      perspective: { distance: 'deep' },
      situationTags: ['night'],
    };
    const retained = {
      timeAnchor: { sourceId: scene.id, sourceHash: scene.hash },
      revealAuthorizations: [
        { secretId: 'secret', intendedRecipients: ['a'], scope: 'next-generation' },
      ],
    };
    const historicalRun = (store: Store) =>
      store.db
        .prepare('SELECT command, snapshot, status, usage, request_key FROM runs WHERE id=?')
        .get(head.runId);
    const insert = seed.db.prepare(
      'INSERT INTO chat_turn_frame(chat_id,head_source_id,defaults_json,direction_json,revision,updated_at) VALUES(?,?,?,?,7,?)'
    );
    insert.run(
      chat.id,
      head.id,
      JSON.stringify({ ...defaults, sceneOverrides: { [scene.id]: mask } }),
      JSON.stringify({ ...retired, ...retained }),
      AT
    );
    insert.run(old.id, oldHead.id, JSON.stringify(defaults), JSON.stringify(retired), AT);
    seed.db
      .prepare(`UPDATE runs SET command=json_set(command, '$.turnDirection', json(?)),
       snapshot=json_set(snapshot,'$.narrativeReceipt',json(?)) WHERE id=?`)
      .run(JSON.stringify(retired), JSON.stringify({ consumedDirection: retired }), head.runId);
    const original = historicalRun(seed);
    seed.db.exec(`PRAGMA user_version=${version}`);
    seed.close();

    const migrated = open(path);
    expect(preMigrationBackups(path, version)).toHaveLength(1);
    expect(migrated.narrativeLedger.readFrame(chat.id)).toMatchObject({
      headSourceId: head.id,
      revision: 7,
      updatedAt: AT,
      directionActiveForHead: true,
      defaults: {},
      direction: retained,
    });
    expect(readSceneContext(migrated.db, scene.id).sceneEnabled).toBe(false);
    expect(migrated.narrativeLedger.readFrame(old.id)).toMatchObject({
      headSourceId: null,
      revision: 7,
      updatedAt: AT,
      directionActiveForHead: false,
      direction: null,
      defaults: {},
    });
    expect(migrated.source(scene.id).text).toBe('숨긴 원문');
    expect(historicalRun(migrated)).toEqual(original);
  }
);

test('schema 30 -> current migration creates VACUUM INTO backup, drops acp_sessions.harness, narrows ledger origin, normalizes v1 Story UI styles, strips retired JSON fields, prunes old app_metadata markers, and matches fresh schema', () => {
  const path = databasePath();
  const seed = new Store(path);
  const openingText = 'Opening scene from v30';
  const openingHash = createHash('sha256').update(openingText).digest('hex');

  try {
    seed.db.exec('PRAGMA foreign_keys=OFF;');
    // Rebuild v30 table shapes for acp_sessions (with harness column) and narrative_ledger_events (wider origin CHECK).
    seed.db.exec(`
      DROP INDEX IF EXISTS acp_sessions_scope;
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
        harness TEXT NOT NULL DEFAULT 'agy'
      );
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
        status TEXT NOT NULL DEFAULT 'confirmed' CHECK(status = 'confirmed'),
        origin TEXT NOT NULL CHECK(origin IN ('author','mcp','handover','extracted','reanchored','writer')),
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
    `);

    // Seed v30 rows with legacy fields & aliases.
    seed.db
      .prepare(
        `INSERT INTO chats(id,title,head_revision,settings_revision,settings,created_at)
         VALUES('chat-1','Legacy Chat 1','src-1',1,?,?),
               ('chat-2','Legacy Chat 2',NULL,1,?,?)`
      )
      .run(
        JSON.stringify({ storyUi: true, storyUiStyle: 'blue-archive', autoTranslate: false }),
        AT,
        JSON.stringify({ storyUi: true, storyUiStyle: 'fantasy', autoTranslate: false }),
        AT
      );
    seed.db
      .prepare(
        `INSERT INTO sources(id,chat_id,parent_revision,run_id,text,hash,is_opening,created_at)
         VALUES('src-1','chat-1',NULL,NULL,?,?,1,?),
               ('src-2','chat-1','src-1',NULL,?,?,0,?)`
      )
      .run(openingText, openingHash, AT, 'Restricted scene from v30', openingHash, AT);
    seed.db
      .prepare(
        `INSERT INTO acp_sessions(id,scope_key,chat_id,scope,title,model_id,thought_level,created_at,updated_at,harness)
         VALUES('acp-1','chat:chat-1','chat-1','{"kind":"chat","chatId":"chat-1"}','Helper','gemini-4-neon','high',?,?,'agy')`
      )
      .run(AT, AT);
    seed.db
      .prepare(
        `INSERT INTO narrative_ledger_events(id,chat_id,source_id,source_hash,seq,kind,op,claim_id,supersedes_event_id,status,origin,payload,created_at)
         VALUES('ev-handover','chat-1','src-1',?,1,'fact','assert','c-1',NULL,'confirmed','handover','{"kind":"fact","factType":"world","textMd":"h"}',?),
               ('ev-extracted','chat-1','src-1',?,2,'fact','assert','c-2',NULL,'confirmed','extracted','{"kind":"fact","factType":"world","textMd":"e"}',?),
               ('ev-writer','chat-1','src-1',?,3,'fact','assert','c-3',NULL,'confirmed','writer','{"kind":"fact","factType":"world","textMd":"w"}',?)`
      )
      .run(openingHash, AT, openingHash, AT, openingHash, AT);
    seed.db
      .prepare(
        `INSERT INTO versions(kind,id,revision,body)
         VALUES('theme','theme-v30',1,?)`
      )
      .run(
        JSON.stringify({
          id: 'theme-v30',
          revision: 1,
          title: 'Legacy Romance Theme',
          storyUi: { baseStyle: 'romance', css: '' },
        })
      );
    const existingWs = JSON.parse(
      (seed.db.prepare('SELECT body FROM prompt_workspace WHERE id=1').get() as { body: string })
        .body
    ) as Record<string, unknown>;
    seed.db.prepare('UPDATE prompt_workspace SET body=? WHERE id=1').run(
      JSON.stringify({
        ...existingWs,
        helperTaskTimeoutMinutes: 10,
        summaryLength: 'medium',
        modelRoutes: { main: null, translation: null, status: { id: 'm-1' } },
        judgment: { provider: 'typesafe', pricing: { input: 1, output: 2 } },
      })
    );
    seed.db.prepare(`INSERT INTO profiles(chat_id,body) VALUES('chat-1',?)`).run(
      JSON.stringify({
        chatId: 'chat-1',
        revision: 2,
        image: true,
        imageTranslation: false,
        routes: { main: null, translation: null },
      })
    );
    seed.db
      .prepare(
        `INSERT INTO provider_settings(kind,id,revision,body) VALUES('model','m-legacy',1,?)`
      )
      .run(
        JSON.stringify({
          id: 'm-legacy',
          revision: 1,
          title: 'Legacy Model',
          evaluationTools: { contextMode: 'preloaded' },
        })
      );
    seed.db
      .prepare(
        `INSERT INTO chat_turn_frame(chat_id,revision,defaults_json,direction_json,updated_at)
         VALUES('chat-1',1,?,'{}',?),
               ('chat-2',1,?,'{}',?)`
      )
      .run(
        JSON.stringify({
          autoExtract: true,
          sceneOverrides: {
            'src-1': { kind: 'omitted' },
            'src-2': { kind: 'restricted', visibleText: 'legacy summary' },
          },
        }),
        AT,
        JSON.stringify({
          autoExtract: false,
          sceneOverrides: {
            'src-only-restricted': { kind: 'restricted', visibleText: 'removed' },
          },
        }),
        AT
      );
    seed.db.exec(`
      INSERT OR REPLACE INTO app_metadata(key,value) VALUES
        ('ended-run-snapshots-released','1'),
        ('completed-execution-inputs-pruned:v1','1'),
        ('resource-undo-compressed:v1','1'),
        ('migration:native-persona-and-module:v1','1'),
        ('translation-progress:job-1','75');
      PRAGMA user_version=30;
    `);
  } finally {
    seed.close();
  }

  const migrated = open(path);
  expect(databaseSchemaVersion(migrated.db)).toBe(DATABASE_SCHEMA_VERSION);
  expect(preMigrationBackups(path, 30)).toHaveLength(1);
  expect(migrated.db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  expect(migrated.db.prepare('PRAGMA integrity_check').get()!.integrity_check).toBe('ok');

  // 1. acp_sessions dropped harness column while retaining session data
  const acpCols = (
    migrated.db.prepare('PRAGMA table_info(acp_sessions)').all() as { name: string }[]
  ).map((c) => c.name);
  expect(acpCols).not.toContain('harness');
  expect(migrated.db.prepare('SELECT id, title, model_id FROM acp_sessions').all()).toEqual([
    { id: 'acp-1', title: 'Helper', model_id: 'gemini-4-neon' },
  ]);

  // 2. narrative_ledger_events coerced handover/extracted -> author and narrowed CHECK constraint
  expect(
    migrated.db.prepare('SELECT id, origin FROM narrative_ledger_events ORDER BY seq').all()
  ).toEqual([
    { id: 'ev-handover', origin: 'author' },
    { id: 'ev-extracted', origin: 'author' },
    { id: 'ev-writer', origin: 'writer' },
  ]);
  expect(() =>
    migrated.db
      .prepare(
        `INSERT INTO narrative_ledger_events(id,chat_id,source_id,source_hash,seq,kind,op,claim_id,supersedes_event_id,status,origin,payload,created_at)
         VALUES('ev-bad','chat-1','src-1',?,4,'fact','assert','c-4',NULL,'confirmed','handover','{}',?)`
      )
      .run(openingHash, AT)
  ).toThrow(/CHECK constraint/);

  // 3. Story UI v1 aliases normalized in chats and themes
  const chat1Settings = JSON.parse(
    (
      migrated.db.prepare("SELECT settings FROM chats WHERE id='chat-1'").get() as {
        settings: string;
      }
    ).settings
  );
  const chat2Settings = JSON.parse(
    (
      migrated.db.prepare("SELECT settings FROM chats WHERE id='chat-2'").get() as {
        settings: string;
      }
    ).settings
  );
  expect(chat1Settings.storyUiStyle).toBe('modern');
  expect(chat2Settings.storyUiStyle).toBe('editorial');
  const themeBody = JSON.parse(
    (
      migrated.db
        .prepare("SELECT body FROM versions WHERE kind='theme' AND id='theme-v30'")
        .get() as { body: string }
    ).body
  );
  expect(themeBody.storyUi.baseStyle).toBe('editorial');

  // 4. Retired JSON fields stripped in prompt_workspace, profiles, and provider_settings
  const wsBody = JSON.parse(
    (migrated.db.prepare('SELECT body FROM prompt_workspace WHERE id=1').get() as { body: string })
      .body
  );
  expect(wsBody).not.toHaveProperty('helperTaskTimeoutMinutes');
  expect(wsBody).not.toHaveProperty('summaryLength');
  expect(wsBody.modelRoutes).not.toHaveProperty('status');
  expect(wsBody.judgment).not.toHaveProperty('pricing');

  const profileBody = JSON.parse(
    (
      migrated.db.prepare("SELECT body FROM profiles WHERE chat_id='chat-1'").get() as {
        body: string;
      }
    ).body
  );
  expect(profileBody).not.toHaveProperty('image');
  expect(profileBody).not.toHaveProperty('imageTranslation');

  const modelBody = JSON.parse(
    (
      migrated.db
        .prepare("SELECT body FROM provider_settings WHERE kind='model' AND id='m-legacy'")
        .get() as { body: string }
    ).body
  );
  expect(modelBody).not.toHaveProperty('evaluationTools');

  // 5. Both legacy hiding modes migrate into scene_context.scene_enabled = 0 and clear defaults_json.
  const frame1 = JSON.parse(
    (
      migrated.db
        .prepare("SELECT defaults_json FROM chat_turn_frame WHERE chat_id='chat-1'")
        .get() as { defaults_json: string }
    ).defaults_json
  );
  expect(frame1).toEqual({});
  expect(readSceneContext(migrated.db, 'src-1').sceneEnabled).toBe(false);
  expect(readSceneContext(migrated.db, 'src-2').sceneEnabled).toBe(false);
  const frame2 = JSON.parse(
    (
      migrated.db
        .prepare("SELECT defaults_json FROM chat_turn_frame WHERE chat_id='chat-2'")
        .get() as { defaults_json: string }
    ).defaults_json
  );
  expect(frame2).toEqual({});

  // 6. Completed one-time migration markers & translation-progress keys pruned from app_metadata
  const remainingMeta = (
    migrated.db.prepare('SELECT key FROM app_metadata ORDER BY key').all() as { key: string }[]
  ).map((r) => r.key);
  expect(remainingMeta).toContain('format');
  expect(remainingMeta).toContain('usage-coverage-since');
  expect(remainingMeta).not.toContain('ended-run-snapshots-released');
  expect(remainingMeta).not.toContain('completed-execution-inputs-pruned:v1');
  expect(remainingMeta).not.toContain('resource-undo-compressed:v1');
  expect(remainingMeta).not.toContain('migration:native-persona-and-module:v1');
  expect(remainingMeta.some((k) => k.startsWith('translation-progress:'))).toBe(false);

  // 7. Full schema object equivalence against a freshly initialized database
  const fresh = open(databasePath());
  expect(normalizedSchema(migrated.db)).toEqual(normalizedSchema(fresh.db));
});

test('schema 34 -> current migration adds chat_input_suggestions and matches fresh schema', () => {
  const path = databasePath();
  const seed = new Store(path);
  try {
    seed.db.exec('DROP TABLE chat_input_suggestions; PRAGMA user_version=34;');
  } finally {
    seed.close();
  }

  const migrated = open(path);
  expect(databaseSchemaVersion(migrated.db)).toBe(DATABASE_SCHEMA_VERSION);
  expect(preMigrationBackups(path, 34)).toHaveLength(1);
  expect(migrated.db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  expect(migrated.db.prepare('PRAGMA integrity_check').get()!.integrity_check).toBe('ok');
  expect(normalizedSchema(migrated.db)).toEqual(normalizedSchema(open(databasePath()).db));
});

test('schema 35 keeps batch identities, results and constraints when enabling OpenAI', () => {
  const path = databasePath();
  const seed = new Store(path);
  let before: Record<string, unknown>[];
  try {
    const chat = createFixtureChat(seed, '배치 복구');
    const { runId } = completedSource(seed, chat.id);
    const ddl = String(
      seed.db.prepare("SELECT sql FROM sqlite_schema WHERE name='provider_batches'").get()!.sql
    );
    seed.db.exec('DROP TABLE provider_batches');
    seed.db.exec(ddl.replace(",'openai-responses-v1','openai-chat-v1'", ''));
    const insert = seed.db.prepare(`
      INSERT INTO provider_batches VALUES(?, 'run', ?, NULL, ?, ?, ?, ?, 'sha', ?, ?, ?, ?)
    `);
    for (const [ordinal, protocol] of [
      'google-gemini-v1',
      'anthropic-messages-v1',
      'vertex-gemini-v1',
    ].entries()) {
      const attempt = 'old-' + ordinal;
      seed.db
        .prepare(`INSERT INTO attempts(id,chat_id,run_id,role,connection_id,model_id,status,request)
        VALUES(?,?,?,'main','fixture','fixture','completed','{}')`)
        .run(attempt, chat.id, runId);
      insert.run(
        attempt,
        runId,
        protocol,
        ordinal,
        'remote-' + ordinal,
        attempt,
        ordinal === 2 ? 'in_progress' : 'ended',
        ordinal === 2 ? null : '{"text":"저장된 원고"}',
        AT,
        AT
      );
    }
    expect(() => seed.db.exec("UPDATE provider_batches SET protocol='openai-chat-v1'")).toThrow(
      /CHECK constraint/
    );
    before = seed.db.prepare('SELECT * FROM provider_batches ORDER BY ordinal').all();
    seed.db.exec('PRAGMA user_version=35');
  } finally {
    seed.close();
  }
  const migrated = open(path);
  expect(databaseSchemaVersion(migrated.db)).toBe(DATABASE_SCHEMA_VERSION);
  expect(preMigrationBackups(path, 35)).toHaveLength(1);
  expect(migrated.db.prepare('SELECT * FROM provider_batches ORDER BY ordinal').all()).toEqual(
    before
  );
  expect(migrated.db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  expect(migrated.db.prepare('PRAGMA integrity_check').get()!.integrity_check).toBe('ok');
  expect(normalizedSchema(migrated.db)).toEqual(normalizedSchema(open(databasePath()).db));
  migrated.db.exec("UPDATE provider_batches SET protocol='openai-responses-v1' WHERE ordinal=0");
  migrated.db.exec("UPDATE provider_batches SET protocol='openai-chat-v1' WHERE ordinal=1");
  expect(() => migrated.db.exec("UPDATE provider_batches SET protocol='other'")).toThrow(
    /CHECK constraint/
  );
  expect(() => migrated.db.exec('UPDATE provider_batches SET ordinal=0')).toThrow(
    /UNIQUE constraint/
  );
});
