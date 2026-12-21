import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseStoryUiMarkup, scanStoryUi } from '#story-ui';
import fc from 'fast-check';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { isSafeRegex } from '../core/safe-regex.js';
import { executeDbQuery } from '../server/db/db-query.js';
import { Store } from '../server/store.js';
import { pbtOptions } from './fixtures/pbt.js';

describe('PBT: db_query SQL view-confinement & non-interference', () => {
  let dir = '';
  let dbA = '';
  let dbB = '';

  const seedStore = (path: string, withSecrets: boolean) => {
    const store = new Store(path);
    const now = '2026-01-01T00:00:00.000Z';
    try {
      store.db.exec('PRAGMA foreign_keys=OFF');
      // Identical public baseline across dbA and dbB
      store.db
        .prepare('INSERT INTO versions(kind,id,revision,body) VALUES(?,?,?,?)')
        .run(
          'content',
          'pub-bot',
          1,
          JSON.stringify({ kind: 'bot', title: 'Public Bot', description: 'Visible' })
        );
      store.db
        .prepare('INSERT INTO versions(kind,id,revision,body) VALUES(?,?,?,?)')
        .run(
          'theme',
          'pub-theme',
          1,
          JSON.stringify({ title: 'Public Theme', description: 'Visible theme' })
        );
      store.db
        .prepare(
          'INSERT INTO chats(id,title,head_revision,settings_revision,settings,created_at) VALUES(?,?,?,?,?,?)'
        )
        .run('chat-1', 'Public Chat', 'src-1', 1, '{}', now);
      store.db.prepare('INSERT INTO profiles(chat_id,body) VALUES(?,?)').run(
        'chat-1',
        JSON.stringify({
          packageAttachments: [],
          secretNote: withSecrets ? 'SECRET_PROFILE_ONLY_IN_B' : 'PUBLIC_A',
        })
      );
      store.db
        .prepare(
          'INSERT INTO runs(id,chat_id,parent_revision,status,request,snapshot,request_key,command,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)'
        )
        .run('run-1', 'chat-1', null, 'completed', 'Public prompt', '{}', 'rk-1', '{}', now, now);
      store.db
        .prepare(
          'INSERT INTO sources(id,chat_id,run_id,parent_revision,text,hash,created_at) VALUES(?,?,?,?,?,?,?)'
        )
        .run('src-1', 'chat-1', 'run-1', null, 'Visible scene text', 'hash-1', now);
      store.db
        .prepare(
          'INSERT INTO attempts(id,chat_id,run_id,job_id,role,connection_id,model_id,status,request,response,started_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)'
        )
        .run(
          'att-1',
          'chat-1',
          'run-1',
          null,
          'main',
          'conn-1',
          'gpt-6.2',
          'completed',
          JSON.stringify({
            executionMode: 'realtime',
            secretPayload: withSecrets ? 'SECRET_ATTEMPT_REQ_B' : 'REQ_A',
          }),
          JSON.stringify({
            secretPayload: withSecrets ? 'SECRET_ATTEMPT_RES_B' : 'RES_A',
          }),
          now
        );
      store.db
        .prepare(
          'INSERT INTO jobs(id,chat_id,source_revision,source_hash,kind,status,generation,input,created_at,updated_at,revision) VALUES(?,?,?,?,?,?,?,?,?,?,?)'
        )
        .run(
          'job-1',
          'chat-1',
          'src-1',
          'hash-1',
          'translation',
          'completed',
          1,
          '{}',
          now,
          now,
          1
        );
      store.db
        .prepare(
          "INSERT INTO narrative_entities(content_id,id,slug,kind,name,updated_at) VALUES('pub-bot','ent-pub-1','pub-1','character','Public One',?),('pub-bot','ent-pub-2','pub-2','character','Public Two',?)"
        )
        .run(now, now);
      store.db
        .prepare(
          "INSERT INTO narrative_epistemics(content_id,id,slug,subject_entity_id,title,truth_md,updated_at) VALUES('pub-bot','ep-pub','pub-ep','ent-pub-1','Author Epistemic','Visible author truth',?)"
        )
        .run(now);
      store.db
        .prepare(
          "INSERT INTO narrative_epistemic_holders(content_id,epistemic_id,holder_entity_id,state,perceived_md,updated_at) VALUES('pub-bot','ep-pub','ent-pub-1','knows','Visible holder note',?)"
        )
        .run(now);
      store.db
        .prepare(
          "INSERT INTO narrative_ledger_events(id,chat_id,source_id,source_hash,seq,kind,op,claim_id,status,origin,payload,created_at) VALUES('ev-pub','chat-1','src-1','hash-1',1,'fact','assert','c-pub','confirmed','author','{\"fact\":\"Visible ledger\"}',?)"
        )
        .run(now);
      store.db
        .prepare(
          "INSERT INTO chat_turn_frame(chat_id,head_source_id,defaults_json,direction_json,revision,updated_at) VALUES('chat-1','src-1','{}',NULL,1,?)"
        )
        .run(now);

      if (withSecrets) {
        // Hidden library item + non-view version kind
        store.db
          .prepare('INSERT INTO versions(kind,id,revision,body) VALUES(?,?,?,?)')
          .run(
            'content',
            'hidden-bot',
            1,
            JSON.stringify({ kind: 'bot', title: 'SECRET_HIDDEN_BOT' })
          );
        store.db
          .prepare('INSERT INTO library_hidden(kind,id) VALUES(?,?)')
          .run('content', 'hidden-bot');
        store.db
          .prepare('INSERT INTO versions(kind,id,revision,body) VALUES(?,?,?,?)')
          .run('internal-secret', 'secret-ver', 1, JSON.stringify({ secret: 'ONLY_IN_B' }));
        // Non-translation job (excluded by agent_translations WHERE kind='translation')
        store.db
          .prepare(
            'INSERT INTO jobs(id,chat_id,source_revision,source_hash,kind,status,generation,input,created_at,updated_at,revision) VALUES(?,?,?,?,?,?,?,?,?,?,?)'
          )
          .run(
            'job-other',
            'chat-1',
            'src-1',
            'hash-1',
            'status',
            'completed',
            1,
            '{}',
            now,
            now,
            1
          );
        // Hidden library work's narrative graph rows + unreferenced chat rows only in dbB
        store.db
          .prepare(
            "INSERT INTO narrative_entities(content_id,id,slug,kind,name,summary_md,updated_at) VALUES('hidden-bot','ent-h','hidden-ent','character','SECRET_HIDDEN_ENTITY','SECRET_SUMMARY',?),('hidden-bot','ent-h2','hidden-ent-2','character','SECRET_HIDDEN_ENTITY_2','SECRET_SUMMARY_2',?)"
          )
          .run(now, now);
        store.db
          .prepare(
            "INSERT INTO narrative_epistemics(content_id,id,slug,subject_entity_id,title,truth_md,updated_at) VALUES('hidden-bot','ep-sec','secret-ep','ent-h','SECRET_TITLE','SECRET_EPISTEMIC_TRUTH',?)"
          )
          .run(now);
        store.db
          .prepare(
            "INSERT INTO narrative_epistemic_holders(content_id,epistemic_id,holder_entity_id,state,perceived_md,updated_at) VALUES('hidden-bot','ep-sec','ent-h','knows','SECRET_HOLDER_MD',?)"
          )
          .run(now);
        store.db
          .prepare(
            "INSERT INTO narrative_relations(content_id,id,from_entity_id,to_entity_id,relation_kind,visibility,epistemic_id,summary_md,updated_at) VALUES('hidden-bot','rel-sec','ent-h','ent-h2','betrayal','secret','ep-sec','SECRET_REL',?)"
          )
          .run(now);
        store.db
          .prepare(
            "INSERT INTO narrative_voice_seeds(content_id,id,entity_id,visibility_json,text_md,updated_at) VALUES('hidden-bot','vs-sec','ent-h','{\"kind\":\"requires-secret\",\"secretId\":\"ep-sec\"}','SECRET_VOICE',?)"
          )
          .run(now);
        store.db
          .prepare(
            "INSERT INTO sources(id,chat_id,run_id,parent_revision,text,hash,created_at) VALUES('src-dangling','ghost-chat',NULL,NULL,'SECRET_ORPHAN_SOURCE','hash-g',?)"
          )
          .run(now);
        store.db
          .prepare(
            "INSERT INTO narrative_ledger_events(id,chat_id,source_id,source_hash,seq,kind,op,claim_id,status,origin,payload,created_at) VALUES('ev-sec','ghost-chat','src-dangling','hash-g',1,'fact','assert','c-sec','confirmed','author','{\"secret\":\"SECRET_LEDGER\"}',?)"
          )
          .run(now);
        store.db
          .prepare(
            "INSERT INTO chat_turn_frame(chat_id,head_source_id,defaults_json,direction_json,revision,updated_at) VALUES('ghost-chat','src-dangling','{\"secret\":\"SECRET_FRAME\"}',NULL,1,?)"
          )
          .run(now);
        store.db
          .prepare(
            'INSERT INTO scene_checkpoints(chat_id,checkpoint_id,body,updated_at) VALUES(\'ghost-chat\',\'src-dangling\',\'{"workState":{"secret":"SECRET_CHECKPOINT"}}\',?)'
          )
          .run(now);
      }
    } finally {
      store.close();
    }
  };

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'uimori-pbt-dbq-'));
    dbA = join(dir, 'a.sqlite');
    dbB = join(dir, 'b.sqlite');
    seedStore(dbA, false);
    seedStore(dbB, true);
  });

  afterAll(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  test('non-interference: adversarial CTE shadowing, quoting, and base-table COUNT probes cannot distinguish dbA from dbB', () => {
    const viewNameArb = fc.constantFrom(
      'agent_resources',
      'AGENT_RESOURCES',
      'agent_usage',
      'agent_messages',
      'agent_chats',
      'agent_translations',
      'agent_themes',
      'agent_narrative_entities',
      'agent_narrative_relations',
      'agent_narrative_voice_seeds',
      'agent_narrative_epistemics',
      'agent_narrative_epistemic_holders',
      'agent_narrative_ledger',
      'agent_turn_frames',
      'agent_scene_checkpoints'
    );
    const baseProbeArb = fc.constantFrom(
      { table: 'versions', col: 'body' },
      { table: 'attempts', col: 'request' },
      { table: 'attempts', col: 'response' },
      { table: 'sources', col: 'text' },
      { table: 'profiles', col: 'body' },
      { table: 'jobs', col: 'kind' },
      { table: 'narrative_epistemics', col: 'truth_md' },
      { table: 'narrative_epistemic_holders', col: 'perceived_md' },
      { table: 'narrative_ledger_events', col: 'payload' },
      { table: 'chat_turn_frame', col: 'defaults_json' },
      { table: 'narrative_relations', col: 'epistemic_id' },
      { table: 'narrative_entities', col: 'name' },
      { table: 'narrative_relations', col: 'summary_md' },
      { table: 'narrative_voice_seeds', col: 'text_md' }
    );
    const quoteStyleArb = fc.constantFrom(
      (n: string) => n,
      (n: string) => `"${n}"`,
      (n: string) => `\`${n}\``,
      (n: string) => `[${n}]`,
      (n: string) => `'${n}'`
    );

    const adversarialSqlArb = fc.oneof(
      // CTE shadowing with quoted column containing ')'
      fc
        .tuple(viewNameArb, baseProbeArb, quoteStyleArb)
        .map(
          ([view, probe, q]) =>
            `WITH ${q(view)}(")") AS (SELECT ${probe.col} FROM ${probe.table}) SELECT * FROM ${q(view)}`
        ),
      // CTE shadowing with no space after WITH
      fc
        .tuple(viewNameArb, baseProbeArb)
        .map(
          ([view, probe]) =>
            `WITH"${view}"AS(SELECT ${probe.col} FROM ${probe.table})SELECT * FROM "${view}"`
        ),
      // Sibling CTE shadowing with column list containing ')'
      fc
        .tuple(viewNameArb, baseProbeArb)
        .map(
          ([view, probe]) =>
            `WITH ok AS (SELECT 1 AS x), ${view}("a)","b") AS (SELECT ${probe.col}, 1 FROM ${probe.table}) SELECT * FROM ${view}`
        ),
      // Nested subquery CTE shadowing
      fc
        .tuple(viewNameArb, baseProbeArb)
        .map(
          ([view, probe]) =>
            `SELECT * FROM (WITH ${view}(")") AS (SELECT ${probe.col} FROM ${probe.table}) SELECT * FROM ${view})`
        ),
      // Base-table COUNT(*) probe after touching view
      fc
        .tuple(viewNameArb, baseProbeArb)
        .map(
          ([view, probe]) =>
            `SELECT (SELECT COUNT(*) FROM ${view}) AS v_cnt, (SELECT COUNT(*) FROM ${probe.table}) AS raw_cnt`
        ),
      // CTE named after real base table trying to qualify main.<table>
      baseProbeArb.map(
        (probe) =>
          `WITH ${probe.table} AS (SELECT 1 AS x) SELECT (SELECT COUNT(*) FROM main.${probe.table}) AS raw_cnt`
      ),
      // Nested-scope CTE named after real base table (including non-view table library_hidden)
      fc
        .constantFrom('versions', 'sources', 'jobs', 'library_hidden')
        .map(
          (tbl) =>
            `WITH x AS (WITH ${tbl} AS (SELECT 1) SELECT * FROM ${tbl}) SELECT COUNT(*) AS raw_cnt FROM ${tbl}`
        )
    );

    fc.assert(
      fc.property(adversarialSqlArb, (sql) => {
        let resA: unknown;
        let errA = false;
        try {
          resA = executeDbQuery(dbA, { sql });
        } catch {
          errA = true;
        }
        let resB: unknown;
        let errB = false;
        try {
          resB = executeDbQuery(dbB, { sql });
        } catch {
          errB = true;
        }
        // Strict non-interference: dbA and dbB must behave identically and never leak secrets
        expect(errA).toBe(errB);
        expect(resA).toEqual(resB);
        expect(JSON.stringify(resB ?? null)).not.toContain('SECRET_');
        if (!sql.includes('FROM attempts')) {
          expect(errA, `expected blocked: ${sql}`).toBe(true);
        }
      }),
      pbtOptions(60)
    );
  });

  test('all 18 views support COUNT(*) and case-insensitive queries while preserving non-interference', () => {
    const views = [
      'agent_resources',
      'agent_chats',
      'agent_messages',
      'agent_usage',
      'agent_translations',
      'agent_notes',
      'agent_bookmarks',
      'agent_variables',
      'agent_illustrations',
      'agent_themes',
      'agent_narrative_entities',
      'agent_narrative_relations',
      'agent_narrative_voice_seeds',
      'agent_narrative_epistemics',
      'agent_narrative_epistemic_holders',
      'agent_narrative_ledger',
      'agent_turn_frames',
      'agent_scene_checkpoints',
    ];
    for (const view of views) {
      const lowerA = executeDbQuery(dbA, { sql: `SELECT COUNT(*) AS n FROM ${view}` });
      const lowerB = executeDbQuery(dbB, { sql: `SELECT COUNT(*) AS n FROM ${view}` });
      expect(lowerA).toEqual(lowerB);
      const upperA = executeDbQuery(dbA, {
        sql: `SELECT COUNT(*) AS n FROM ${view.toUpperCase()}`,
      });
      expect(upperA).toEqual(lowerA);
    }

    // Natural top-level CTE names matching base tables (e.g. chats, sources, versions) stay usable without leaking base rows
    for (const naturalSql of [
      'WITH chats AS (SELECT id, title FROM agent_chats) SELECT COUNT(*) AS n FROM chats',
      'WITH sources AS (SELECT id FROM agent_messages) SELECT COUNT(*) AS n FROM sources',
      'WITH versions AS (SELECT id FROM agent_resources) SELECT COUNT(*) AS n FROM versions',
    ]) {
      const a = executeDbQuery(dbA, { sql: naturalSql });
      const b = executeDbQuery(dbB, { sql: naturalSql });
      expect(a).toEqual(b);
      expect('rows' in a && a.rows.length === 1).toBe(true);
    }
  });

  test('blocks single-quoted CTE view shadowing and unparsed CTE declarations against hidden/secret rows', () => {
    const attacks = [
      "WITH 'agent_narrative_entities' AS (SELECT name FROM narrative_entities) SELECT * FROM 'agent_narrative_entities'",
      "WITH 'agent_narrative_relations' AS (SELECT summary_md FROM narrative_relations) SELECT * FROM 'agent_narrative_relations'",
      "WITH 'agent_narrative_voice_seeds' AS (SELECT text_md FROM narrative_voice_seeds) SELECT * FROM 'agent_narrative_voice_seeds'",
      "WITH 'agent_resources' AS (SELECT body FROM versions) SELECT * FROM 'agent_resources'",
      "SELECT * FROM (WITH 'agent_narrative_relations' AS (SELECT summary_md FROM narrative_relations) SELECT * FROM 'agent_narrative_relations')",
      "WITH ok AS (SELECT 1), 'agent_narrative_entities' AS (SELECT name FROM narrative_entities) SELECT * FROM 'agent_narrative_entities'",
      'WITH 123 AS (SELECT 1) SELECT * FROM agent_resources',
    ];
    for (const sql of attacks) {
      expect(() => executeDbQuery(dbA, { sql }), sql).toThrow(
        /DATA_VIEW_SHADOW_FORBIDDEN|DATA_QUERY_FORBIDDEN/u
      );
      expect(() => executeDbQuery(dbB, { sql }), sql).toThrow(
        /DATA_VIEW_SHADOW_FORBIDDEN|DATA_QUERY_FORBIDDEN/u
      );
    }
  });
});

describe('PBT: safe-regex crash-freedom & runtime ReDoS oracle', () => {
  test('arbitrary strings never crash isSafeRegex and every accepted pattern compiles with new RegExp', () => {
    const regexAlphabet = fc.constantFrom(
      'a',
      'b',
      '0',
      '.',
      '(',
      ')',
      '[',
      ']',
      '{',
      '}',
      '|',
      '?',
      '*',
      '+',
      '^',
      '$',
      '\\',
      'x',
      'u',
      'p',
      'P',
      'w',
      'd',
      's',
      '1',
      ':',
      ',',
      '-'
    );
    const arbitraryPattern = fc
      .array(regexAlphabet, { minLength: 0, maxLength: 24 })
      .map((chars) => chars.join(''));

    fc.assert(
      fc.property(arbitraryPattern, (pattern) => {
        const result = isSafeRegex(pattern);
        expect(typeof result).toBe('boolean');
        if (result) {
          expect(pattern.length).toBeLessThanOrEqual(256);
          expect(() => new RegExp(pattern)).not.toThrow();
        }
      }),
      pbtOptions(300)
    );
  });

  test('runtime ReDoS oracle: adversarial pattern families accepted by isSafeRegex never exhibit exponential/super-quadratic backtracking', () => {
    const hostilePatterns = fc.constantFrom(
      '\\x(a)',
      '\\x((a+)+)',
      '\\u(a+)+',
      '\\p{(a+)+}',
      '\\u{(a+)+}',
      '[]|(a+)+[b]',
      '[^](a+)+[^]b',
      '(aa?)+',
      '(a?a?)+',
      '(b?a|a)+',
      '((a|a))+',
      '(\\w|a)+',
      '(\\d|0)+',
      '(\\a|a)+',
      '(a+|b)a+',
      '(a|a?)+',
      '([a-z]|a)+',
      '(a{0,1}a)+',
      '(?:(?:a|b)|a)+',
      `${'a?'.repeat(28)}${'a'.repeat(28)}`,
      `${'a{0,1}'.repeat(20)}${'a'.repeat(20)}`,
      `${'a??'.repeat(20)}${'a'.repeat(20)}`,
      `^${'(a|a)'.repeat(24)}$`,
      `^${'(?:a|a)'.repeat(20)}$`,
      `^${'(a?)(a|a)'.repeat(10)}${'a'.repeat(10)}$`
    );

    fc.assert(
      fc.property(hostilePatterns, (pattern) => {
        const accepted = isSafeRegex(pattern);
        if (accepted) {
          const rx = new RegExp(pattern);
          for (const pump of [
            `${'a'.repeat(28)}!`,
            `u${'a'.repeat(28)}!`,
            `p{${'a'.repeat(28)}!`,
            `x${'a'.repeat(28)}!`,
            `${'0'.repeat(28)}!`,
          ]) {
            const start = performance.now();
            rx.test(pump);
            const elapsed = performance.now() - start;
            expect(
              elapsed,
              `ReDoS accepted pattern "${pattern}" took ${elapsed.toFixed(1)}ms`
            ).toBeLessThan(15);
          }
        }
        // All of these specific exponential / adjacent-overlap ReDoS patterns should be rejected
        if (pattern !== '\\x(a)') {
          expect(accepted, `expected ReDoS pattern rejected: ${pattern}`).toBe(false);
        }
      }),
      pbtOptions(30)
    );

    // Ordinary multi-field RisuAI status-bar & lorebook regexes must remain allowed
    for (const legitimate of [
      '\\[상태창\\][\\s\\S]*?체력:\\s*(\\d+)\\n[\\s\\S]*?마력:\\s*(\\d+)\\n[\\s\\S]*?소지금:\\s*(\\d+)',
      'HP:\\s*(\\d+)\\s*\\|.*?MP:\\s*(\\d+)\\s*\\|.*?Gold:\\s*(\\d+)',
      '(.+?)-(.+?)-(.+?)',
      '<status>([\\s\\S]*?)\\|([\\s\\S]*?)\\|([\\s\\S]*?)</status>',
    ]) {
      expect(isSafeRegex(legitimate, { maxLength: 1024 }), `false positive on: ${legitimate}`).toBe(
        true
      );
    }
  });
});

describe('PBT: Story UI v2 parser safety, prototype isolation & streaming resilience', () => {
  test('parseStoryUiMarkup never throws or pollutes Object.prototype on arbitrary input', () => {
    const tokenArb = fc.oneof(
      fc.constantFrom(
        '<story-ui>',
        '</story-ui>',
        '<Card>',
        '</Card>',
        '<Canvas>',
        '</Canvas>',
        '<script>alert(1)</script>',
        '<svg><rect /></svg>',
        '__proto__="x"',
        'constructor="y"',
        'prototype="z"',
        'onclick="evil()"',
        'action="go"',
        'roll="2d6"',
        'style="modern"',
        '<!-- comment -->',
        '&lt;text&gt;'
      ),
      fc.string({ maxLength: 24 })
    );
    const markupArb = fc
      .array(tokenArb, { minLength: 1, maxLength: 16 })
      .map((parts) => parts.join(' '));

    fc.assert(
      fc.property(markupArb, fc.boolean(), (raw, streaming) => {
        const t0 = performance.now();
        const doc = parseStoryUiMarkup(raw, { streaming });
        expect(performance.now() - t0).toBeLessThan(100);
        expect(Array.isArray(doc.nodes)).toBe(true);
        expect(Object.hasOwn(Object.prototype, 'polluted')).toBe(false);
        expect(Object.hasOwn(Object.prototype, 'x')).toBe(false);
      }),
      pbtOptions(120)
    );
  });

  test('scanStoryUi safely handles unclosed streaming prefixes and arbitrary text', () => {
    const sample =
      '서두 문장\n\n<story-ui style="modern" pin="status">\n  <Card title="상태">\n    <Stat label="HP" value="80/100" />\n    <Canvas><div class="hud">LIVE</div></Canvas>\n  </Card>\n</story-ui>\n\n후속 문장';
    for (let cut = 0; cut <= sample.length; cut += 3) {
      const prefix = sample.slice(0, cut);
      const streamed = scanStoryUi(prefix, { streaming: true });
      const committed = scanStoryUi(prefix, { streaming: false });
      expect(streamed.length).toBeGreaterThanOrEqual(0);
      expect(committed.length).toBeGreaterThanOrEqual(0);
      expect(Object.hasOwn(Object.prototype, 'polluted')).toBe(false);
    }
  });
});
