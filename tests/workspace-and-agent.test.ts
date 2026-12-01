import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, test } from 'vitest';
import { HELPER_PERSONA_MAX_CHARS, RISU_IMPORT_MAX_BYTES, STORY_GUIDE_LIMITS } from '#contracts';
import { outlineWritable } from '../core/outline.js';
import { normalizeStoryGuideCards } from '../core/story-guide.js';
import { emptyTheme, MAX_THEME_ASSETS, validateTheme } from '../core/themes.js';
import { type App, createApp } from '../server/app.js';
import { setSceneMemo, SCENE_MEMO_MAX_CHARS } from '../server/chat/scene-memos.js';
import { updateSceneContext } from '../server/chat/scene-context.js';
import { executeDbQuery } from '../server/db/db-query.js';
import { patchHelperResource } from '../server/helper/helper-resource-editing.js';
import { storeImage } from '../server/illustration/image-storage.js';
import { removeIllustration } from '../server/illustration/illustrations.js';
import { readTheme, saveTheme } from '../server/library/themes.js';
import { CodexRuntime } from '../server/providers/codex-runtime.js';
import { usageReport, usageReportDate } from '../server/providers/usage-report.js';
import { Store } from '../server/store.js';
import { createFixtureChat, fixtureBotInput } from './fixtures/chat.js';

const apps: App[] = [];
const dirs: string[] = [];
const stores: Store[] = [];

afterEach(async () => {
  for (const app of apps.splice(0)) await app.close();
  for (const store of stores.splice(0)) store.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function makeApp(options: { mcpToken?: string } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'uimori-wave-e-'));
  dirs.push(dir);
  const created = await createApp({
    dbPath: join(dir, 'app.sqlite'),
    buildId: 'wave-e-test',
    ...(options.mcpToken
      ? {
          accessToken: 'synthetic-access-token-wave-e-0000000',
          publicOrigin: 'https://story.example.test',
          mcpToken: options.mcpToken,
        }
      : { testMode: true }),
  });
  apps.push(created);
  return created;
}

describe('Wave E — 1-person simplification, limits, themes, usage, db_query & MCP symmetry', () => {
  test('harmonizes arbitrary caps, allows modern CSS theme colors, and supports IANA timezones in usage reports', async () => {
    expect(RISU_IMPORT_MAX_BYTES).toBe(64 * 1024 * 1024);
    expect(HELPER_PERSONA_MAX_CHARS).toBe(32_000);
    expect(SCENE_MEMO_MAX_CHARS).toBe(16_000);
    expect(STORY_GUIDE_LIMITS.reference).toBe(100_000);
    expect(MAX_THEME_ASSETS).toBe(64);
    expect(
      normalizeStoryGuideCards(
        Array.from({ length: 50 }, (_, index) => ({
          name: `인물 ${index}`,
          speechRegister: '차분한 존댓말',
        }))
      )
    ).toHaveLength(50);

    const validated = validateTheme({
      ...emptyTheme('모던 컬러 테마'),
      colors: {
        light: {
          bg: 'oklch(0.98 0.01 90)',
          accent: 'rgb(42, 120, 210)',
          text: 'hsl(220 15% 18%)',
        },
        dark: {
          bg: 'color-mix(in srgb, #101418 90%, #000000)',
          accent: 'rgba(120, 180, 255, 0.9)',
        },
      },
    });
    expect(validated.colors.light.bg).toBe('oklch(0.98 0.01 90)');
    expect(() =>
      validateTheme({
        ...emptyTheme('악성 테마'),
        colors: { light: { bg: 'red; background-image: url(evil)' }, dark: {} },
      })
    ).toThrow(/valid CSS color/);

    const app = await makeApp();
    const store = app.store;
    const chat = createFixtureChat(store, 'Timezone chat');
    const connection = store.product.connection({
      title: 'Conn',
      protocol: 'openai-chat-v1',
      endpoint: 'https://api.example.com/v1',
      credentialRef: 'KEY',
      enabled: true,
    });
    // 2026-07-01T02:00:00Z is 2026-07-01 in Asia/Seoul (+9) and 2026-06-30 in America/New_York (-4)
    const utcTimestamp = '2026-07-01T02:00:00.000Z';
    expect(usageReportDate(utcTimestamp, 'Asia/Seoul').date).toBe('2026-07-01');
    expect(usageReportDate(utcTimestamp, 'America/New_York').date).toBe('2026-06-30');
    store.db
      .prepare(
        `INSERT INTO attempts(id,chat_id,role,connection_id,model_id,status,input_tokens,output_tokens,cost_usd,request,response,is_synthetic,started_at,usage_kind)
         VALUES('att-tz',?,'main',?,'m1','completed',100,50,0.01,'{}','{}',0,?,'main')`
      )
      .run(chat.id, connection.id, utcTimestamp);
    const nyReport = usageReport(store, {
      from: '2026-06-30',
      to: '2026-06-30',
      timeZone: 'America/New_York',
    });
    expect(nyReport.timeZone).toBe('America/New_York');
    expect(nyReport.totals.calls).toBe(1);
    expect(nyReport.days).toHaveLength(1);
    expect(nyReport.days[0]?.day).toBe('2026-06-30');
  });

  test('unlocks scene context editing during active run, all-level writable outline, written node deletion preserving prose, and owning bot replacement', async () => {
    expect(outlineWritable('theme')).toBe(true);
    expect(outlineWritable('mainStory')).toBe(true);
    expect(outlineWritable('arc')).toBe(true);

    const app = await makeApp();
    const store = app.store;
    const chat = createFixtureChat(store, 'Workspace chat');
    const secondBot = store.product.content(fixtureBotInput('두 번째 봇', '새 봇 본문'));

    // Create a completed scene, then start an active run on the same chat
    const createdRun = store.createRun(
      chat.id,
      {
        request: '첫 번째 장면',
        expectedRevision: chat.headRevision,
        expectedSettingsRevision: chat.settingsRevision,
        idempotencyKey: 'wave-e-scene-1',
      },
      (current) => ({
        chatId: chat.id,
        parentRevision: current.headRevision,
        settingsRevision: current.settingsRevision,
        settings: current.settings,
        request: '첫 번째 장면',
        history: store.history(current.headRevision),
        resources: [],
      })
    ).run;
    store.startRun(createdRun.id);
    const source = store.completeRun(createdRun.id, '보존되어야 할 소중한 원고입니다.', {
      modelCalls: 1,
      inputTokens: 10,
      outputTokens: 10,
      costUsd: 0,
    });

    const activeChat = store.chat(chat.id);
    const activeRun = store.createRun(
      chat.id,
      {
        request: '진행 중 장면',
        expectedRevision: activeChat.headRevision,
        expectedSettingsRevision: activeChat.settingsRevision,
        idempotencyKey: 'wave-e-scene-2',
      },
      (current) => ({
        chatId: chat.id,
        parentRevision: current.headRevision,
        settingsRevision: current.settingsRevision,
        settings: current.settings,
        request: '진행 중 장면',
        history: store.history(current.headRevision),
        resources: [],
      })
    ).run;
    store.startRun(activeRun.id);

    // Scene context edit succeeds while a run is active
    const updatedCtx = updateSceneContext(store, source.id, {
      expectedRevision: 0,
      sceneEnabled: false,
    });
    expect(updatedCtx.sceneEnabled).toBe(false);

    // Outline: create an arc node, write command from arc, link source, then delete node without losing prose
    const createdNodes = store.transaction(() =>
      store.outline.applyBatch(chat.id, [
        { op: 'create', level: 'arc', title: '1부 아크', intent: '아크 단위 집필 테스트' },
      ])
    );
    const arcId = createdNodes[0]!.id;
    const cmd = store.outline.sceneCommand(arcId, { idempotencyKey: 'arc-write-key' });
    expect(cmd.id).toBeTruthy();
    store.db
      .prepare(
        "INSERT INTO outline_writings(id,node_id,source_id,origin,created_at) VALUES('ow-1',?,?,'focus',?)"
      )
      .run(arcId, source.id, new Date().toISOString());
    const arcNode = store.outline.node(arcId);
    store.transaction(() => {
      store.outline.applyBatch(chat.id, [
        { op: 'remove', id: arcId, expectedRevision: arcNode.revision },
      ]);
    });
    expect(store.outline.nodes(chat.id)).toHaveLength(0);
    expect(store.source(source.id).text).toBe('보존되어야 할 소중한 원고입니다.');

    // Long multiline scene memo works up to 16,000 chars
    const longMemo = '복선 메모\n'.repeat(300);
    const savedMemo = setSceneMemo(store, source.id, { memo: longMemo });
    expect(savedMemo.memo.length).toBeGreaterThan(1_000);

    // Owning bot replacement updates chat_organization cleanly
    const profile = store.product.profile(chat.id);
    store.product.updateProfile(chat.id, {
      expectedRevision: profile.revision,
      image: profile.image,
      packageAttachments: [{ id: secondBot.id, revision: secondBot.revision, role: 'bot' }],
    });
    expect(store.organization.metadata(chat.id)?.botId).toBe(secondBot.id);
  });

  test('opens resource_patch blacklist + replaceAll, db_query 8 new read-only views, and MCP non-paid write symmetry', async () => {
    const mcpToken = 'synthetic-mcp-token-for-wave-e-000000000';
    const app = await makeApp({ mcpToken });
    const store = app.store;
    const chat = createFixtureChat(store, 'MCP Symmetry Chat');
    const run = store.createRun(
      chat.id,
      {
        request: '장면 1 요청',
        expectedRevision: chat.headRevision,
        expectedSettingsRevision: chat.settingsRevision,
        idempotencyKey: 'wave-e-mcp-1',
      },
      (current) => ({
        chatId: chat.id,
        parentRevision: current.headRevision,
        settingsRevision: current.settingsRevision,
        settings: current.settings,
        request: '장면 1 요청',
        history: store.history(current.headRevision),
        resources: [],
      })
    ).run;
    store.startRun(run.id);
    const source = store.completeRun(run.id, '등대 아래 항구의 밤.', {
      modelCalls: 1,
      inputTokens: 10,
      outputTokens: 10,
      costUsd: 0,
    });

    // resource_patch: patch theme appCss & colors, and replaceAll on content text
    const theme = saveTheme(store, {
      ...emptyTheme('패치 대상 테마'),
      appCss: 'a { color: red; } b { color: red; }',
    });
    const patchedTheme = patchHelperResource(store, 'theme', theme.id, theme.revision, [
      { op: 'replaceText', path: '/appCss', oldText: 'red', newText: 'blue', replaceAll: true },
      { op: 'set', path: '/colors/light/accent', value: 'oklch(0.6 0.15 240)' },
    ]);
    expect(patchedTheme.revision).toBe(theme.revision + 1);
    const savedTheme = readTheme(store, theme.id);
    expect(savedTheme.appCss).toBe('a { color: blue; } b { color: blue; }');
    expect(savedTheme.colors.light.accent).toBe('oklch(0.6 0.15 240)');

    // Protected server root key & prototype keys still blocked
    expect(() =>
      patchHelperResource(store, 'theme', theme.id, savedTheme.revision, [
        { op: 'set', path: '/revision', value: 999 },
      ])
    ).toThrow();

    // db_query exposes new read-only views and still denies secrets/connections
    const schema = executeDbQuery(store.path, {}) as { views: Array<{ name: string }> };
    const viewNames = schema.views.map((view) => view.name);
    for (const expectedView of [
      'agent_translations',
      'agent_outline',
      'agent_notes',
      'agent_bookmarks',
      'agent_world_state',
      'agent_variables',
      'agent_illustrations',
      'agent_themes',
    ]) {
      expect(viewNames).toContain(expectedView);
    }
    const themesQuery = executeDbQuery(store.path, {
      sql: 'SELECT id, title FROM agent_themes WHERE id=?',
      params: [theme.id],
    }) as { rows: Array<{ id: string; title: string }> };
    expect(themesQuery.rows).toEqual([{ id: theme.id, title: '패치 대상 테마' }]);
    expect(() => executeDbQuery(store.path, { sql: 'SELECT * FROM versions' })).toThrow();

    // MCP non-paid writes work symmetrically without creating helper_tasks rows
    const callMcp = async (name: string, args: Record<string, unknown>) => {
      const response = await app.inject({
        method: 'POST',
        url: '/api/mcp',
        headers: {
          host: 'story.example.test',
          authorization: `Bearer ${mcpToken}`,
        },
        payload: {
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name, arguments: args },
        },
      });
      expect(response.statusCode, response.body).toBe(200);
      const result = response.json().result;
      return { isError: result.isError === true, value: JSON.parse(result.content[0].text) };
    };

    const titled = await callMcp('story_edit', {
      action: 'title',
      chatId: chat.id,
      sourceId: source.id,
      expectedTitle: '',
      title: '항구의 첫 밤',
    });
    expect(titled.isError, JSON.stringify(titled.value)).toBe(false);
    expect(titled.value.title).toBe('항구의 첫 밤');

    const bookmarked = await callMcp('chat_manage', {
      action: 'bookmark',
      chatId: chat.id,
      bookmarkAction: 'create',
      sourceId: source.id,
      title: '등대 장면',
      note: '복선 시작',
    });
    expect(bookmarked.isError, JSON.stringify(bookmarked.value)).toBe(false);

    const varsUpdated = await callMcp('context_notes', {
      action: 'variables_update',
      chatId: chat.id,
      expectedRevision: 0,
      updates: { mood: 'hopeful' },
    });
    expect(varsUpdated.isError, JSON.stringify(varsUpdated.value)).toBe(false);

    const varsQuery = executeDbQuery(store.path, {
      sql: 'SELECT values_json FROM agent_variables WHERE chat_id=?',
      params: [chat.id],
    }) as { rows: Array<{ values_json: string }> };
    expect(JSON.parse(varsQuery.rows[0]!.values_json)).toMatchObject({ mood: 'hopeful' });

    // MCP never writes helper_tasks rows
    expect(store.db.prepare('SELECT count(*) AS n FROM helper_tasks').get()!.n).toBe(0);
  });
});

function createTempStore() {
  const dir = mkdtempSync(join(tmpdir(), 'uimori-runtime-'));
  dirs.push(dir);
  const dbPath = join(dir, 'app.sqlite');
  const store = new Store(dbPath);
  stores.push(store);
  return { dir, dbPath, store };
}

describe('Runtime stability & SQLite/Codex hygiene', () => {
  it('executeDbQuery supports COUNT(*) over single-table views, exposes effective_usd, and does not lock process hard_heap_limit', () => {
    const { dbPath, store } = createTempStore();
    const beforeLimit = Number(
      (store.db.prepare('PRAGMA hard_heap_limit').get() as { hard_heap_limit: number })
        .hard_heap_limit
    );
    const countResult = executeDbQuery(dbPath, {
      sql: 'SELECT COUNT(*) AS n FROM agent_outline',
    }) as { rows: { n: bigint | number }[] };
    expect(Number(countResult.rows[0]?.n)).toBe(0);
    expect(() =>
      executeDbQuery(dbPath, { sql: 'SELECT COUNT(*) AS n FROM outline_nodes' })
    ).toThrow(/not authorized/i);

    const usageResult = executeDbQuery(dbPath, {
      sql: 'SELECT effective_usd, estimated_usd, estimate_status FROM agent_usage LIMIT 5',
    }) as { rows: unknown[] };
    expect(Array.isArray(usageResult.rows)).toBe(true);

    const probe = new DatabaseSync(':memory:');
    try {
      const afterLimit = Number(
        (probe.prepare('PRAGMA hard_heap_limit').get() as { hard_heap_limit: number })
          .hard_heap_limit
      );
      expect(afterLimit).toBe(beforeLimit);
    } finally {
      probe.close();
    }
  });

  it('Store.transaction defers changed() notifications until commit and drops them on rollback', () => {
    const { store } = createTempStore();
    const seen: (string | null)[] = [];
    store.observeChanges((chatId) => seen.push(chatId));

    expect(() =>
      store.transaction(() => {
        store.changed('chat-rolled-back');
        throw new Error('force rollback');
      })
    ).toThrow('force rollback');
    expect(seen).toEqual([]);

    store.transaction(() => {
      store.changed('chat-committed');
      expect(seen).toEqual([]);
    });
    expect(seen).toEqual(['chat-committed']);
  });

  it('removeIllustration queues deleted illustration_images hashes for cleanup', () => {
    const { store } = createTempStore();
    const now = new Date().toISOString();
    const chatId = 'chat-ill-cleanup-1';
    store.db
      .prepare(
        `INSERT INTO chats(id,title,created_at,head_revision,settings,settings_revision)
         VALUES(?,'Illustration cleanup chat',?,NULL,'{}',1)`
      )
      .run(chatId, now);
    const runId = 'run-ill-cleanup-1';
    const sourceId = 'src-ill-cleanup-1';
    const sourceHash = createHash('sha256').update('A glowing lantern.').digest('hex');
    store.db
      .prepare(
        `INSERT INTO runs(id,chat_id,parent_revision,request,status,snapshot,request_key,command,created_at,updated_at)
         VALUES(?,?,NULL,'Draw a lantern','completed','{}','req-key-1','{}',?,?)`
      )
      .run(runId, chatId, now, now);
    store.db
      .prepare(
        `INSERT INTO sources(id,chat_id,parent_revision,run_id,text,hash,created_at)
         VALUES(?,?,NULL,?,'A glowing lantern.',?,?)`
      )
      .run(sourceId, chatId, runId, sourceHash, now);
    const bytes = Buffer.from('synthetic-webp-bytes');
    const hash = createHash('sha256').update(bytes).digest('hex');
    storeImage(store.db, { hash, mime: 'image/webp', bytes });

    const jobId = 'ill-job-cleanup-1';
    store.db
      .prepare(
        `INSERT INTO illustration_jobs(id,chat_id,source_revision,source_hash,origin,status,attempt,input,created_at,updated_at)
         VALUES(?,?,?,?,?,'completed',1,?,?,?)`
      )
      .run(
        jobId,
        chatId,
        sourceId,
        sourceHash,
        'manual',
        JSON.stringify({ task: 'render', generator: 'novelai' }),
        now,
        now
      );
    store.db
      .prepare(
        `INSERT INTO illustration_images(id,job_id,chat_id,position,mime,hash,body,created_at)
         VALUES(?,?,?,0,'image/webp',?,'{}',?)`
      )
      .run('ill-img-1', jobId, chatId, hash, now);

    let cleanupRequested = false;
    store.observeImageCleanup(() => {
      cleanupRequested = true;
    });
    removeIllustration(store, jobId, { schedulePlacement: false });

    expect(cleanupRequested).toBe(true);
    const queued = store.db
      .prepare('SELECT hash FROM image_cleanup_candidates WHERE hash=?')
      .get(hash);
    expect(queued).toEqual({ hash });
  });

  it('CodexRuntime.pruneStaleSessions removes old session logs while preserving auth.json and recent files', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'uimori-codex-prune-'));
    dirs.push(dir);
    const dbPath = join(dir, 'app.sqlite');
    const codexHome = `${dbPath}.codex`;
    const oldDir = join(codexHome, 'sessions', '2026', '01');
    const recentDir = join(codexHome, 'sessions', '2026', '12');
    mkdirSync(oldDir, { recursive: true });
    mkdirSync(recentDir, { recursive: true });

    const authFile = join(codexHome, 'auth.json');
    const oldSession = join(oldDir, 'rollout-old.jsonl');
    const recentSession = join(recentDir, 'rollout-new.jsonl');
    writeFileSync(authFile, '{"token":"keep"}');
    writeFileSync(oldSession, '{}');
    writeFileSync(recentSession, '{}');

    const tenDaysAgo = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000);
    utimesSync(oldSession, tenDaysAgo, tenDaysAgo);
    utimesSync(authFile, tenDaysAgo, tenDaysAgo);

    const runtime = new CodexRuntime(dbPath, { enabled: false });
    await runtime.pruneStaleSessions(7 * 24 * 60 * 60 * 1000);
    await runtime.close();

    expect(existsSync(authFile)).toBe(true);
    expect(existsSync(recentSession)).toBe(true);
    expect(existsSync(oldSession)).toBe(false);
    expect(existsSync(oldDir)).toBe(false);
  });
});
