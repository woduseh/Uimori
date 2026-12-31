import { setWorkFocus } from './fixtures/native-policy.js';
import { attachWorkScriptProjectContext } from '../server/work-scripts/work-script-context.js';
import { createFixtureChat } from './fixtures/chat.js';
import type { NativeWork } from '../core/native-work.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { readerRuns } from '../server/chat/reader.js';
import { selectActiveCast } from '../core/cast-selection.js';
import { NATIVE_WORK_FORMAT } from '../core/content-model.js';
import {
  contextBudgetForModel,
  DEFAULT_INPUT_TOKEN_LIMIT,
  MAX_INPUT_TOKEN_LIMIT,
} from '../core/context-budget.js';
import { createEmptyNativeWork } from '../core/native-work.js';
import {
  buildCanonEntityIndex,
  MAX_CANON_ENTITY_INDEX_TOKENS,
  MAX_CANON_INDEX_ALIASES,
  selectCanonIndexAliases,
} from '../core/entity-index.js';
import { replayNarrativeLedger } from '../core/narrative-ledger.js';
import { evaluateNarrativeVisibility } from '../core/narrative-visibility.js';
import { executeTool } from '../core/writer-tools.js';
import { searchStorySources } from '../core/source-history.js';
import { MAX_VOICE_TOKENS } from '../core/voice-selection.js';
import {
  extractTrailingNarrativeWriteback,
  parseWriterWritebackArg,
  STORY_WRITEBACK_GUIDANCE,
  STREAM_WRITEBACK_GUIDANCE,
} from '../core/writer-writeback.js';
import {
  resolveWorkControlsAtRevision,
  resolveWorkStateAtRevision,
} from '../server/chat/scene-tree.js';
import { Controls } from '../server/controls.js';
import { buildMainProviderRequest } from '../server/execution/main-request.js';
import { runMain } from '../server/execution/model-runner.js';
import { freezeReservationSnapshot } from '../server/execution/reservation-snapshot.js';
import { executeAgentTool } from '../server/helper/agent-tools.js';
import type { AgentActionContext } from '../server/helper/agent-action-types.js';
import { DEFAULT_READ_FIT } from '../server/helper/helper-read-fit.js';
import {
  createEntity,
  createEpistemic,
  readNarrativeGraph,
  upsertEpistemicHolder,
} from '../server/library/narrative-graph-store.js';
import { compileSnapshotPrompt } from '../server/library/prompt-snapshot.js';
import { modelWorkspace, updateModelWorkspace } from '../server/library/prompt-workspace.js';
import { prepareNativeRisuRun } from '../server/risu/risu-native-run.js';
import { seedContextPlan, withContextProjection } from '../server/story/context-planning.js';
import { undoWriterWriteback } from '../server/story/writer-writeback.js';
import { Store } from '../server/store.js';

const tempDirs: string[] = [];
const stores: Store[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  for (const store of stores.splice(0)) store.close();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function createStore(): Store {
  const dir = mkdtempSync(join(tmpdir(), 'uimori-pr2-'));
  tempDirs.push(dir);
  const store = new Store(join(dir, 'app.sqlite'));
  stores.push(store);
  return store;
}

function makeMcpCtx(store: Store): AgentActionContext {
  return {
    mode: 'mcp',
    store,
    signal: new AbortController().signal,
    readFit: DEFAULT_READ_FIT,
    schedulePlacement: false,
    effects: {
      chatChanged: () => {},
      chatDeleted: () => {},
      sceneChanged: () => {},
    },
    cancelTask: () => ({}),
    requireChatId: (args) => {
      if (!args.chatId) throw new Error('chatId required');
      return args.chatId;
    },
    optionalChatId: (args) => args.chatId,
    deliverImage: (r) => r.result,
    runMutation: (_tool, _raw, _chatId, apply) => apply(),
  };
}

describe('PR 2: Writer Auto-Writeback, Session-Invariant Prefix Cache, Ranked story.search & 450K Budget', () => {
  test('450K default input budget, 24K auto summary ceiling, one reference list for ensemble turns, and adaptive full-summary <entity_index>', () => {
    expect(DEFAULT_INPUT_TOKEN_LIMIT).toBe(450_000);
    expect(MAX_INPUT_TOKEN_LIMIT).toBe(1_000_000);
    expect(
      contextBudgetForModel({
        modelId: 'gemini-4-carbon',
        connection: { protocol: 'vertex-gemini-v1' },
      }).inputTokenLimit
    ).toBe(450_000);
    expect(
      contextBudgetForModel({
        modelId: 'gemini-4-carbon',
        inputTokenLimit: 900_000,
        connection: { protocol: 'vertex-gemini-v1' },
      }).inputTokenLimit
    ).toBe(900_000);

    expect(MAX_VOICE_TOKENS).toBe(10_000);
    expect(MAX_CANON_ENTITY_INDEX_TOKENS).toBe(16_000);

    const store = createStore();
    const bot = store.product.content({
      kind: 'bot',
      title: '군상극 학원',
      description: '군상극 학원 설명',
      format: NATIVE_WORK_FORMAT,
      work: createEmptyNativeWork(),
    });
    const characters: ReturnType<typeof createEntity>['entity'][] = [];
    for (let i = 1; i <= 40; i++) {
      const ent = createEntity(store, bot.id, {
        slug: `char_${String(i).padStart(2, '0')}`,
        kind: 'character',
        name: `학원생${String(i).padStart(2, '0')}`,
        aliases: [`별칭A_${i}`, `별칭B_${i}`, `별칭C_${i}`],
        summaryMd: `${i}번째 등장인물 소개입니다. 예전에는 26명만 넘어도 60자로 잘렸지만 이제 예산 안에서 한 줄 전체 요약이 온전히 유지됩니다.`,
        sortOrder: i,
      }).entity;
      characters.push(ent);
    }

    const graph = readNarrativeGraph(store.db, bot.id);
    const vis = evaluateNarrativeVisibility(
      graph,
      replayNarrativeLedger({ epistemics: [] }, [], []),
      {
        audience: 'writer',
        narration: 'omniscient',
        epistemicMode: 'strict',
        authorizedSecretIds: [],
        branchHead: null,
      },
      []
    );
    const index = buildCanonEntityIndex(vis);
    expect(index.indexedEntityIds).toHaveLength(40);
    // All 40 characters keep 100% of their 70+ char summaries without premature 48/60-char clipping,
    // while <entity_index> caps rendered aliases to at most 1 representative non-duplicate alias.
    expect(index.fullySummarizedIds).toHaveLength(40);
    expect(MAX_CANON_INDEX_ALIASES).toBe(1);
    expect(index.markdown).toContain('별칭A_40');
    expect(index.markdown).not.toContain('별칭B_40');
    expect(index.markdown).not.toContain('별칭C_40');
    expect(index.markdown).toContain('온전히 유지됩니다.');

    // selectCanonIndexAliases skips duplicates embedded in name, prefers cross-script alias, and caps at 1
    expect(
      selectCanonIndexAliases('시마무라 우즈키', [
        '우즈키',
        'Shimamura Uzuki',
        '島村卯月',
        '시마무',
      ])
    ).toEqual(['Shimamura Uzuki']);
    expect(
      selectCanonIndexAliases('S.C.H.A.L.E (샬레)', ['샬레', 'S.C.H.A.L.E', 'SCHALE'])
    ).toEqual([]);
    expect(
      selectCanonIndexAliases('General Student Council (총학생회)', [
        '총학생회',
        '連邦生徒会',
        'GSC',
      ])
    ).toEqual(['GSC']);
    expect(
      selectCanonIndexAliases('Hakurei Reimu (하쿠레이 레이무)', [
        '하쿠레이 레이무',
        'Hakurei Reimu',
        '博麗霊夢',
      ])
    ).toEqual(['博麗霊夢']);
    expect(
      selectCanonIndexAliases('Senkawa Chihiro', ['Chihiro', '센카와 치히로', '千川ちひろ'])
    ).toEqual(['센카와 치히로']);

    // Full aliases remain active for auto-casting even though <entity_index> renders only 1
    const aliasCastResult = selectActiveCast(vis, {
      request: '별칭C_40이 창문 밖을 바라봤다.',
      autoInfer: true,
    });
    expect(aliasCastResult.cast.some((c) => c.entityId === characters[39]!.id)).toBe(true);

    // One list preserves the first 24 unique names in request order, even across the old role limits.
    const named = [...characters].reverse();
    const castResult = selectActiveCast(vis, {
      request: named.map((c) => `${c.name}는 고개를 끄덕이며 말했다.`).join(' '),
    });
    expect(castResult.cast.map((entry) => entry.entityId)).toEqual(
      named.slice(0, 24).map((c) => c.id)
    );
    expect(castResult.cast.every((entry) => entry.role === 'reference')).toBe(true);
    const staged = selectActiveCast(vis, {
      request: named.map((c) => c.name).join(', '),
      openingStaging: { presentIds: [characters[0]!.id], absentIds: [characters[1]!.id] },
    });
    expect(staged.cast.slice(0, 2)).toMatchObject([
      { entityId: characters[0]!.id, role: 'present' },
      { entityId: characters[1]!.id, role: 'absent' },
    ]);
    expect(staged.cast).toHaveLength(24);
  });

  test('Korean particle stemming, partial-term BM25 ranking, requestText matching, and best-cluster excerpting in story.search', () => {
    const scope = {
      chatId: 'chat-search',
      history: [
        {
          revision: 's1',
          text: '항구 시장에서 상인들이 사과와 포도를 팔고 있었다.',
          requestText: '시장을 둘러본다.',
        },
        {
          revision: 's2',
          text: '미라는 오래된 등대에서 녹슨 황동 열쇠를 찾아냈다. 그 옆에는 해도가 놓여 있었다.',
          requestText: '등대 내부를 수색한다.',
        },
        {
          revision: 's3',
          text: '조나는 선착장에서 등대 불빛만 멀리서 바라보았다.',
          requestText: '선착장으로 간다.',
        },
      ],
    };

    // Query uses different Korean particles ("미라가 등대의 열쇠를 찾았던 밤") + one absent word ("밤")
    const res = searchStorySources(scope, {
      query: '미라가 등대의 열쇠를 찾았던 밤',
      limit: 5,
    });
    expect(res.total).toBeGreaterThanOrEqual(2);
    // s2 matches 미라 + 등대 + 열쇠 + 찾 -> ranks #1 ahead of s3 (which only mentions 등대)!
    expect(res.results[0]?.revision).toBe('s2');
    expect(res.results[0]?.text).toContain('황동 열쇠');
    expect((res.results[0] as { score?: number }).score).toBeGreaterThan(
      (res.results[1] as { score?: number }).score ?? 0
    );

    // requestText matching also surfaces scenes when queried
    const reqRes = searchStorySources(scope, { query: '내부를 수색한다' });
    expect(reqRes.total).toBe(1);
    expect(reqRes.results[0]?.revision).toBe('s2');
  });

  function createWriterStore() {
    const store = createStore();
    const conn = store.product.connection({
      title: 'Cache Conn',
      protocol: 'fixture-sse-v1',
      endpoint: 'http://127.0.0.1:43198/v1/stream',
      credentialRef: 'TEST_KEY',
      enabled: true,
    });
    const model = store.product.model({
      title: 'Cache Writer',
      connectionId: conn.id,
      modelId: 'gemini-4-carbon',
      maxOutputTokens: 4096,
      temperature: null,
      enabled: true,
    });
    const mw = modelWorkspace(store);
    updateModelWorkspace(store, {
      expectedRevision: mw.revision,
      routes: { ...mw.routes, main: { id: model.id } },
      translationPolicy: mw.translationPolicy,
    });

    return store;
  }

  test('offers only the writeback fields supported by this work in both stream and tool modes', async () => {
    const store = createWriterStore();
    async function requestFor(work?: NativeWork, graph = false) {
      const botId = work
        ? store.product.content({
            kind: 'bot',
            format: NATIVE_WORK_FORMAT,
            title: '서점 이야기',
            description: '',
            work,
          }).id
        : undefined;
      if (graph && botId)
        createEntity(store, botId, {
          kind: 'character',
          slug: 'hero',
          name: '서하',
          summaryMd: '서점 주인',
        });
      const chat = createFixtureChat(store, '기록 검증', { botId });
      const profile = store.profiles.snapshot(chat.id, 'main', null);
      const snapshot = freezeReservationSnapshot(
        store,
        {
          profile,
          chatId: chat.id,
          parentRevision: null,
          settingsRevision: chat.settingsRevision,
          settings: chat.settings,
          request: '서점에 도착한다.',
          history: [],
          resources: store.profiles.resources(chat.id, profile),
        },
        {
          purpose: 'preview-main',
          executionClock: () => ({ iso: '2026-12-17T09:00:00.000Z', unix: 1797498000 }),
        }
      );
      const projected = await attachWorkScriptProjectContext(
        store,
        await prepareNativeRisuRun(snapshot, { preview: true })
      );
      const ready = compileSnapshotPrompt(projected);
      expect(ready.promptCompilation?.compilerVersion).toBe('uimori-semantic-ir-1');
      const stream = buildMainProviderRequest(ready).request.stable;
      const terminal = buildMainProviderRequest({
        ...ready,
        promptCompilation: { ...ready.promptCompilation!, execution: { storySubmission: true } },
      }).request.stable;
      const submit = terminal.tools.find((tool) => tool.name === 'story.submit');
      expect(submit).toBeDefined();
      expect(submit?.inputSchema).toHaveProperty('required', ['content']);
      if (ready.narrative) {
        // Neither a new cast nor a transient ledger count should invalidate the prefix.
        const later = {
          ...ready,
          narrative: {
            ...ready.narrative,
            factCount: 7,
            openThreadCount: 2,
            activeCastSummary: [],
            scriptContextMd: '변경된 상태',
          },
        };
        expect(buildMainProviderRequest(later).request.stable).toEqual(stream);
      }
      return { stream: stream.contract, terminal, submit };
    }
    const controls: NativeWork['controls'] = [
      { id: 'lamp', label: '등불', type: 'boolean', default: false, intent: '켜진 등불' },
    ];
    const script = (source: string) => ({ modules: [{ id: 'main.js', source }] });
    const commits = script('export function onTurnCommitted() { return {state:{key:1}} }');
    for (const { stream, terminal } of [
      await requestFor(),
      await requestFor(createEmptyNativeWork()),
      await requestFor({ ...createEmptyNativeWork(), controls, scripts: commits }),
    ]) {
      expect(stream).not.toContain('narrative_writeback');
      expect(JSON.stringify(terminal)).not.toMatch(/writeback/iu);
    }
    const plainControls = await requestFor({ ...createEmptyNativeWork(), controls });
    expect(plainControls.stream).toContain('sceneState:{controls?:');
    expect(plainControls.stream).not.toContain('facts:[');
    expect(plainControls.submit?.inputSchema).toHaveProperty(
      'properties.writeback.properties.sceneState.properties.controls'
    );
    expect(plainControls.submit?.inputSchema).not.toHaveProperty(
      'properties.writeback.properties.facts'
    );
    const both = await requestFor({ ...createEmptyNativeWork(), controls, scripts: commits }, true);
    expect(both.stream).toContain('facts:[');
    expect(both.stream).toContain('sceneState:{location?}');
    expect(both.stream).not.toContain('controls?:');
    expect(both.stream).not.toContain('valueJson');
    expect(both.submit?.inputSchema).toHaveProperty('properties.writeback.properties.threads');
    expect(both.submit?.inputSchema).not.toHaveProperty(
      'properties.writeback.properties.sceneState.properties.controls'
    );
    expect(both.submit?.inputSchema).not.toHaveProperty(
      'properties.writeback.properties.sceneState.properties.state'
    );
    const delegated = await requestFor({
      ...createEmptyNativeWork(),
      scripts: script('export function projectContext() { return "기록" }'),
    });
    expect(delegated.stream).toContain('state?:');
    expect(delegated.submit?.inputSchema).toHaveProperty(
      'properties.writeback.properties.sceneState.properties.appendState'
    );
    expect(delegated.stream).not.toContain('facts:[');
  });

  test('Semantic IR keeps stable.tools and stable.contract byte-for-byte invariant from Turn 1 across compaction', async () => {
    const store = createWriterStore();
    const work = createEmptyNativeWork();
    work.premiseMd = '등대지기 이야기';
    const bot = store.product.content({
      kind: 'bot',
      title: '불변 캐시 작품',
      description: '불변 캐시 작품 설명',
      format: NATIVE_WORK_FORMAT,
      work,
    });
    createEntity(store, bot.id, {
      slug: 'mira',
      kind: 'character',
      name: '미라',
      summaryMd: '등대지기',
      canonDetailMd: '오래전부터 등대를 지켜온 인물.',
    });

    const chat = store.createChat('캐시 불변성 테스트', { botId: bot.id });

    const buildForState = async (headRev: string | null, compacted = false) => {
      const profile = store.profiles.snapshot(chat.id, 'main', headRev);
      let snap = freezeReservationSnapshot(
        store,
        {
          chatId: chat.id,
          parentRevision: headRev,
          settingsRevision: store.chat(chat.id).settingsRevision,
          settings: store.chat(chat.id).settings,
          request: '다음 장면을 이어간다.',
          history: store.history(headRev),
          resources: store.profiles.resources(chat.id, profile),
          profile,
        },
        {
          purpose: 'preview-main',
          executionClock: () => ({ iso: '2026-12-17T09:00:00.000Z', unix: 1_797_498_000 }),
        }
      );
      snap = await prepareNativeRisuRun(snap, { preview: true });
      if (compacted && snap.history.length > 0) {
        const plan = seedContextPlan(snap).contextPlan!;
        snap.contextPlan = {
          ...plan,
          status: 'ready',
          compacted: [{ revision: snap.history[0]!.revision, hash: snap.history[0]!.contentHash! }],
          recentSourceRevisions: snap.history.slice(1).map((h) => h.revision),
          summary: '1장 요약본',
        };
      }
      snap = compileSnapshotPrompt(snap);
      return { snap, req: buildMainProviderRequest(snap).request };
    };

    // Turn 1: empty history (default live-streaming Semantic IR mode)
    const t1 = await buildForState(null, false);
    expect(t1.req.stable.tools.map((t) => t.name)).toEqual([
      'knowledge.search',
      'knowledge.read',
      'story.search',
      'story.read',
    ]);
    expect(t1.req.stable.contract).toContain(STREAM_WRITEBACK_GUIDANCE);

    // Turn 2: 2 live scenes, BEFORE compaction
    const s1 = store.transaction(() =>
      store.sources.createStandaloneInTransaction(chat.id, { text: '1장: 폭풍우 치는 밤이었다.' })
    );
    const s2 = store.transaction(() =>
      store.sources.createStandaloneInTransaction(chat.id, {
        text: '2장: 등대 불빛이 깜빡였다.',
        parentRevision: s1.id,
      })
    );
    const t2 = await buildForState(s2.id, false);
    expect(t2.req.stable).toEqual(t1.req.stable);

    // Calling story.search before compaction works seamlessly on live scenes
    const liveSearch = executeTool(
      t2.snap,
      { callId: 'c1', name: 'story.search', args: { query: '폭풍우' } },
      undefined,
      'main',
      undefined,
      t2.req.stable.tools.map((t) => t.name)
    );
    expect(liveSearch.denied).toBe(false);
    expect((liveSearch.result as { total: number }).total).toBe(1);

    // Turn 3: AFTER compaction triggers for the first time -> stable.tools and stable.contract stay 100% IDENTICAL!
    const t3 = await buildForState(s2.id, true);
    expect(t3.req.stable).toEqual(t1.req.stable);
  });

  test('story.submit auto-writeback commits confirmed writer ledger events + controls/state, skips redundant auto-extract, tolerates unknown slugs, skips flashbacks, and supports 1-click Undo', async () => {
    const store = createStore();
    const conn = store.product.connection({
      title: 'Fixture SSE',
      protocol: 'fixture-sse-v1',
      endpoint: 'http://127.0.0.1:43199/v1/stream',
      credentialRef: null,
      enabled: true,
    });
    const model = store.product.model({
      title: 'Writer Model',
      connectionId: conn.id,
      modelId: 'writer-v1',
      maxOutputTokens: 4096,
      temperature: null,
      enabled: true,
    });
    const mw = modelWorkspace(store);
    updateModelWorkspace(store, {
      expectedRevision: mw.revision,
      routes: { ...mw.routes, main: { id: model.id } },
      translationPolicy: mw.translationPolicy,
    });

    const work = createEmptyNativeWork();
    work.premiseMd = '등대의 비밀 전제';
    work.controls = [
      {
        id: 'alert',
        label: '경계 태세',
        type: 'boolean',
        default: false,
        intent: '등대 전체에 경계 태세를 유지한다.',
      },
      {
        id: 'weather',
        label: '날씨',
        type: 'select',
        default: 'calm',
        options: [
          { id: 'calm', label: '맑음' },
          { id: 'storm', label: '폭풍', intent: '거센 폭풍우가 몰아친다.' },
        ],
      },
    ];
    const bot = store.product.content({
      kind: 'bot',
      title: '등대의 비밀',
      description: '등대의 비밀 설명',
      format: NATIVE_WORK_FORMAT,
      work,
    });
    const mira = createEntity(store, bot.id, {
      slug: 'mira',
      kind: 'character',
      name: '미라',
      summaryMd: '등대지기',
    }).entity;
    const jonah = createEntity(store, bot.id, {
      slug: 'jonah',
      kind: 'character',
      name: '조나',
      summaryMd: '순찰대원',
    }).entity;
    const cellar = createEntity(store, bot.id, {
      slug: 'cellar',
      kind: 'location',
      name: '지하 서고',
      summaryMd: '등대 아래 비밀 서고',
    }).entity;
    const secret = createEpistemic(store, bot.id, {
      slug: 'hidden_logbook',
      subjectEntityId: mira.id,
      title: '숨겨진 항해일지',
      truthMd: '미라가 항해일지를 지하 서고에 숨겼다.',
      disclosurePolicy: 'strict',
    }).epistemic;
    upsertEpistemicHolder(store, bot.id, secret.id, jonah.id, {
      state: 'unaware',
    });

    const chat = store.createChat('Writeback 테스트', { botId: bot.id });

    const opening = store.transaction(() =>
      store.sources.createStandaloneInTransaction(chat.id, {
        text: '등대의 밤이 깊어졌다.',
        isOpening: true,
      })
    );

    const submitPayload = {
      content: '조나는 지하 서고의 문을 열고 숨겨진 항해일지와 은빛 열쇠를 발견했다.',
      writeback: {
        facts: [
          {
            claimId: 'fact.silver_key',
            factType: 'possession',
            subject: 'jonah',
            entities: ['mira', 'nonexistent_ghost_slug'],
            location: '지하 서고',
            textMd: '조나가 지하 서고에서 은빛 열쇠를 손에 넣었다.',
          },
          // Malformed fact (known-by with unresolvable entity) -> skipped safely without failing prose!
          {
            factType: 'event',
            textMd: '해석 불가능한 비공개 사실',
            visibility: 'known-by',
            knownBy: ['nobody_at_all'],
          },
        ],
        epistemics: [
          {
            secret: 'hidden_logbook',
            holder: '조나',
            state: 'knows',
            perceivedMd: '지하 서고에서 항해일지 실물을 직접 확인했다.',
          },
        ],
        threads: [
          {
            op: 'open',
            claimId: 'thread.logbook_cipher',
            title: '항해일지의 마지막 암호',
            summaryMd: '마지막 페이지의 해독되지 않은 좌표가 남아 있다.',
            entities: ['jonah', 'mira'],
          },
        ],
        sceneState: {
          location: 'cellar',
          outfits: [{ entity: 'mira', outfit: 'raincoat' }],
          bgm: 'theme_mystery',
          controls: [
            { key: 'alert', value: 'true' },
            { key: 'weather', value: 'storm' },
          ],
          state: [{ key: 'clueCount', valueJson: '2' }],
        },
      },
    };

    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      const callChunk = JSON.stringify({
        type: 'tool_delta',
        index: 0,
        id: 'sub-1',
        name: 'story.submit',
        argumentsDelta: JSON.stringify(submitPayload),
      });
      const usageChunk = JSON.stringify({
        type: 'usage',
        inputTokens: 1200,
        outputTokens: 180,
        costUsd: 0,
      });
      const doneChunk = JSON.stringify({ type: 'done', reason: 'tool_calls' });
      return new Response(`data: ${callChunk}\n\ndata: ${usageChunk}\n\ndata: ${doneChunk}\n\n`, {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      });
    });

    const { run } = store.createRun(
      chat.id,
      {
        idempotencyKey: 'wb-run-1',
        expectedRevision: opening.id,
        expectedSettingsRevision: store.chat(chat.id).settingsRevision,
        request: '지하 서고를 조사한다.',
        turnDirection: {
          revealAuthorizations: [{ secretId: secret.id, scope: 'next-generation' }],
        },
      },
      (c) => {
        const prof = store.profiles.snapshot(chat.id, 'main', c.headRevision);
        return {
          chatId: chat.id,
          parentRevision: c.headRevision,
          settingsRevision: c.settingsRevision,
          settings: c.settings,
          request: '지하 서고를 조사한다.',
          history: store.history(c.headRevision),
          resources: store.profiles.resources(chat.id, prof),
          profile: prof,
        };
      }
    );
    store.startRun(run.id);
    let execSnap = await prepareNativeRisuRun(run.snapshot);
    if (execSnap.contextPlan?.status === 'pending') {
      execSnap = withContextProjection(execSnap, [], null);
    }
    execSnap = compileSnapshotPrompt(execSnap);
    execSnap = {
      ...execSnap,
      promptCompilation: {
        ...execSnap.promptCompilation!,
        execution: { storySubmission: true },
      },
    };
    expect(buildMainProviderRequest(execSnap).request.stable.contract).toContain(
      STORY_WRITEBACK_GUIDANCE
    );
    const mainRes = await runMain(execSnap, {
      signal: new AbortController().signal,
      authorize: () => conn,
      onInput: () => {},
      onToolEvent: (ev) => store.tool(run.id, ev),
      onAttemptStart: () => 'att-wb-1',
      onAttemptFinish: () => {},
    });
    expect(mainRes.status).toBe('completed');
    expect(mainRes.writeback).toBeDefined();

    const committed = store.transaction(() =>
      store.completeRunInTransaction(run.id, mainRes.text, mainRes.usage, new Controls(), {
        writerWriteback: mainRes.writeback,
      })
    );
    expect(committed.parentRevision).toBe(opening.id);
    const headHasWriteback = () => readerRuns(store, chat.id, [run.id])[0]?.hasWriterWriteback;
    expect(headHasWriteback()).toBe(true);

    // Verify ledger state updated atomically with origin: 'writer' & status: 'confirmed'
    const ledger = store.narrativeLedger.readReplayedState(chat.id);
    expect(ledger.state.currentLocationId).toBe(cellar.id);
    expect(ledger.state.facts.find((f) => f.claimId === 'fact.silver_key')).toMatchObject({
      origin: 'writer',
      subjectEntityId: jonah.id,
      locationId: cellar.id,
      entityIds: [mira.id],
    });
    // Unresolvable known-by fact was safely dropped (never broadened to public!)
    expect(ledger.state.facts.some((f) => f.textMd.includes('해석 불가능한 비공개 사실'))).toBe(
      false
    );
    expect(ledger.state.epistemicStates[secret.id]?.[jonah.id]).toMatchObject({
      state: 'knows',
    });
    expect(
      ledger.state.openThreads.find((t) => t.claimId === 'thread.logbook_cipher')
    ).toMatchObject({
      title: '항해일지의 마지막 암호',
      origin: 'writer',
    });
    expect(ledger.headWriteback).toMatchObject({
      sourceId: committed.id,
      eventCount: 4, // location + silver_key + epistemic + thread
      controlsUpdated: true,
      stateUpdated: true,
      undoneAt: null,
    });

    // Verify workControls & workState updated on committed scene checkpoint
    expect(resolveWorkControlsAtRevision(store, chat.id, committed.id)).toEqual({
      alert: true,
      weather: 'storm',
    });
    expect(resolveWorkStateAtRevision(store, chat.id, committed.id).values).toEqual({
      outfits: { [mira.id]: 'raincoat' },
      bgm: 'theme_mystery',
      clueCount: 2,
    });

    // Verify 1-click Undo via context_notes(action='writeback_undo') restores everything while keeping prose!
    const ctx = makeMcpCtx(store);
    const undoRes = (await executeAgentTool(
      'context_notes',
      { action: 'writeback_undo', chatId: chat.id },
      ctx
    )) as {
      undone: boolean;
      removedEventCount: number;
      controlsRestored: boolean;
      stateRestored: boolean;
    };
    expect(undoRes).toEqual({
      chatId: chat.id,
      sourceId: committed.id,
      undone: true,
      removedEventCount: 4,
      controlsRestored: true,
      stateRestored: true,
    });

    // Prose scene remains intact, ledger/controls/workState reverted cleanly, second undo is idempotent
    expect(store.source(committed.id).text).toBe(submitPayload.content);
    const afterUndo = store.narrativeLedger.readReplayedState(chat.id);
    expect(afterUndo.state.facts).toHaveLength(0);
    expect(afterUndo.state.openThreads).toHaveLength(0);
    expect(afterUndo.state.epistemicStates[secret.id]?.[jonah.id]?.state).toBe('unaware');
    expect(afterUndo.headWriteback?.undoneAt).toBeTruthy();
    expect(headHasWriteback()).toBe(false);
    expect(resolveWorkControlsAtRevision(store, chat.id, committed.id)).toEqual({
      alert: false,
      weather: 'calm',
    });
    expect(resolveWorkStateAtRevision(store, chat.id, committed.id).values).toEqual({});
    expect(undoWriterWriteback(store, chat.id).undone).toBe(false);

    // Tolerant parseWriterWritebackArg and live-streamed <narrative_writeback> extraction
    expect(parseWriterWritebackArg('not-an-object')).toEqual({
      submission: undefined,
      droppedCount: 1,
    });
    const streamExtracted = extractTrailingNarrativeWriteback(
      '달빛이 등대 창문을 비추었다.\n<narrative_writeback>{"sceneState":{"bgm":"theme_night"}}</narrative_writeback>'
    );
    expect(streamExtracted.proseText).toBe('달빛이 등대 창문을 비추었다.');
    expect(streamExtracted.submission).toEqual({
      sceneState: { bgm: 'theme_night' },
    });
  });

  test('enforces strict epistemic & ledger visibility non-interference, SSE chunk holdback, partial salvage strip, workState consumption, NFKC offsets, and zero-entity tool invariance', async () => {
    const store = createStore();
    const conn = store.product.connection({
      title: 'Fixture SSE 2',
      protocol: 'fixture-sse-v1',
      endpoint: 'http://127.0.0.1:43197/v1/stream',
      credentialRef: null,
      enabled: true,
    });
    const model = store.product.model({
      title: 'Writer Model 2',
      connectionId: conn.id,
      modelId: 'gemini-4-carbon',
      maxOutputTokens: 4096,
      temperature: null,
      enabled: true,
    });
    const mw = modelWorkspace(store);
    updateModelWorkspace(store, {
      expectedRevision: mw.revision,
      routes: { ...mw.routes, main: { id: model.id } },
      translationPolicy: mw.translationPolicy,
    });

    // 1) Zero-entity Native Work STILL exposes knowledge.* + story.* invariantly from Turn 1
    const emptyWork = createEmptyNativeWork();
    emptyWork.premiseMd = '빈 세계관 시작';
    const emptyBot = store.product.content({
      kind: 'bot',
      title: '빈 세계관 작품',
      description: '설명',
      format: NATIVE_WORK_FORMAT,
      work: emptyWork,
    });
    const emptyChat = store.createChat('빈 세계관 채팅', { botId: emptyBot.id });
    const emptyProf = store.profiles.snapshot(emptyChat.id, 'main', null);
    let emptySnap = freezeReservationSnapshot(
      store,
      {
        chatId: emptyChat.id,
        parentRevision: null,
        settingsRevision: store.chat(emptyChat.id).settingsRevision,
        settings: store.chat(emptyChat.id).settings,
        request: '시작한다.',
        history: [],
        resources: store.profiles.resources(emptyChat.id, emptyProf),
        profile: emptyProf,
      },
      {
        purpose: 'preview-main',
        executionClock: () => ({ iso: '2026-12-18T00:00:00.000Z', unix: 1_797_552_000 }),
      }
    );
    emptySnap = await prepareNativeRisuRun(emptySnap, { preview: true });
    emptySnap = compileSnapshotPrompt(emptySnap);
    expect(buildMainProviderRequest(emptySnap).request.stable.tools.map((t) => t.name)).toEqual([
      'knowledge.search',
      'knowledge.read',
      'story.search',
      'story.read',
    ]);

    // 2) Epistemic & Ledger Visibility Non-Interference
    const work = createEmptyNativeWork();
    work.policy = {
      perspective: { person: 'third', distance: 'limited' },
      context: { epistemicMode: 'dramatic_irony' },
    };
    const bot = store.product.content({
      kind: 'bot',
      title: '비가시성 보안 테스트',
      description: '보안 설명',
      format: NATIVE_WORK_FORMAT,
      work,
    });
    const focal = createEntity(store, bot.id, {
      slug: 'jonah',
      kind: 'character',
      name: '조나',
      summaryMd: '시점 인물',
    }).entity;
    const villain = createEntity(store, bot.id, {
      slug: 'vex',
      kind: 'character',
      name: '벡스',
      summaryMd: '비밀 보유자',
    }).entity;
    const strictSecret = createEpistemic(store, bot.id, {
      slug: 'strict_vault_code',
      subjectEntityId: villain.id,
      title: '금고 암호',
      truthMd: '암호는 9412다.',
      disclosurePolicy: 'strict',
    }).epistemic;
    upsertEpistemicHolder(store, bot.id, strictSecret.id, focal.id, { state: 'unaware' });

    const ironySecret = createEpistemic(store, bot.id, {
      slug: 'irony_ambush',
      subjectEntityId: villain.id,
      title: '매복 계획',
      truthMd: '벡스가 선착장에 매복해 있다.',
      disclosurePolicy: 'dramatic_irony',
    }).epistemic;
    upsertEpistemicHolder(store, bot.id, ironySecret.id, focal.id, { state: 'unaware' });

    const chat = store.createChat('보안 채팅', { botId: bot.id });
    setWorkFocus(store, bot.id, focal.id);
    const s0 = store.transaction(() =>
      store.sources.createStandaloneInTransaction(chat.id, { text: '도입 장면', isOpening: true })
    );
    // Seed an author-only hidden fact and a villain-only hidden thread
    store.narrativeLedger.appendEvent(chat.id, {
      sourceId: s0.id,
      kind: 'fact',
      op: 'assert',
      claimId: 'fact.hidden_mastermind',
      status: 'confirmed',
      origin: 'author',
      payload: {
        kind: 'fact',
        factType: 'status',
        textMd: '작가 전용 숨겨진 흑막 메모',
        visibility: { kind: 'author-only' },
      },
    });
    store.narrativeLedger.appendEvent(chat.id, {
      sourceId: s0.id,
      kind: 'thread',
      op: 'assert',
      claimId: 'thread.villain_plot',
      status: 'confirmed',
      origin: 'author',
      payload: {
        kind: 'thread',
        title: '벡스의 단독 음모',
        summaryMd: '벡스만 아는 음모',
        visibility: { kind: 'known-by', entityIds: [villain.id] },
      },
    });

    // Streamed run with chunk-split `<narr` + `ative_writeback>` AND Turkish `'İ'` before tag
    const streamedChunks = [
      'İस्तां 항구의 조나는 발자국 소리를 들었다.<narr',
      'ative_writeback>' +
        JSON.stringify({
          facts: [
            // Attempt to retract author-only hidden fact -> must be ignored!
            { op: 'retract', claimId: 'fact.hidden_mastermind', factType: 'status' },
          ],
          epistemics: [
            // Attempt to guess strict withheld secret -> must be completely ignored!
            { secret: 'strict_vault_code', holder: 'jonah', state: 'knows' },
            // Escalating dramatic_irony secret without revealAuthorization -> recorded as 'proposed'!
            {
              secret: 'irony_ambush',
              holder: 'jonah',
              state: 'suspects',
              perceived: '수상한 낌새',
            },
          ],
          threads: [
            // Attempt to resolve villain-only hidden thread -> must be ignored!
            { op: 'resolve', claimId: 'thread.villain_plot', title: '벡스의 단독 음모' },
          ],
          sceneState: {
            outfits: { jonah: 'coat_dark' },
            bgm: 'harbor_tension',
          },
        }) +
        '</narrative_writeback>',
    ];

    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      const body =
        streamedChunks
          .map((c) => `data: ${JSON.stringify({ type: 'text_delta', delta: c })}\n\n`)
          .join('') +
        `data: ${JSON.stringify({ type: 'usage', inputTokens: 800, outputTokens: 90, costUsd: 0 })}\n\n` +
        `data: ${JSON.stringify({ type: 'done', reason: 'stop' })}\n\n`;
      return new Response(body, {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      });
    });

    const { run } = store.createRun(
      chat.id,
      {
        idempotencyKey: 'sec-run-1',
        expectedRevision: s0.id,
        expectedSettingsRevision: store.chat(chat.id).settingsRevision,
        request: '항구를 살핀다.',
      },
      (c) => {
        const prof = store.profiles.snapshot(chat.id, 'main', c.headRevision);
        return {
          chatId: chat.id,
          parentRevision: c.headRevision,
          settingsRevision: c.settingsRevision,
          settings: c.settings,
          request: '항구를 살핀다.',
          history: store.history(c.headRevision),
          resources: store.profiles.resources(chat.id, prof),
          profile: prof,
        };
      }
    );
    store.startRun(run.id);
    let execSnap = await prepareNativeRisuRun(run.snapshot);
    if (execSnap.contextPlan?.status === 'pending') {
      execSnap = withContextProjection(execSnap, [], null);
    }
    execSnap = compileSnapshotPrompt(execSnap);

    const progressTexts: string[] = [];
    const mainRes = await runMain(execSnap, {
      signal: new AbortController().signal,
      authorize: () => conn,
      onInput: () => {},
      onToolEvent: (ev) => store.tool(run.id, ev),
      onAttemptStart: () => 'att-sec-1',
      onAttemptFinish: () => {},
      onResponseProgress: (p) => {
        progressTexts.push(p.text);
      },
    });
    expect(mainRes.status).toBe('completed');
    // SSE progress NEVER leaked `<narr` across chunk boundary and kept exact UTF-16 offset after `'İ'`!
    expect(progressTexts.join('')).toBe('İस्तां 항구의 조나는 발자국 소리를 들었다.');
    expect(mainRes.text).toBe('İस्तां 항구의 조나는 발자국 소리를 들었다.');

    const committed = store.transaction(() =>
      store.completeRunInTransaction(run.id, mainRes.text, mainRes.usage, new Controls(), {
        writerWriteback: mainRes.writeback,
      })
    );

    const replayed = store.narrativeLedger.readReplayedState(chat.id);
    // Strict secret remained completely untouched (`unaware`, 0 events)
    expect(replayed.state.epistemicStates[strictSecret.id]?.[focal.id]?.state).toBe('unaware');
    expect(
      replayed.events.some(
        (ev) => ev.payload.kind === 'epistemic' && ev.payload.epistemicId === strictSecret.id
      )
    ).toBe(false);
    // Dramatic-irony escalation without revealAuthorization is recorded as `confirmed` (revertible via writeback_undo)
    const ironyEv = replayed.events.find(
      (ev) => ev.payload.kind === 'epistemic' && ev.payload.epistemicId === ironySecret.id
    );
    expect(ironyEv?.status).toBe('confirmed');
    expect(ironyEv?.origin).toBe('writer');
    // Author-only hidden fact and villain-only hidden thread remained completely intact!
    expect(replayed.state.facts.some((f) => f.claimId === 'fact.hidden_mastermind')).toBe(true);
    expect(replayed.state.openThreads.some((t) => t.claimId === 'thread.villain_plot')).toBe(true);

    // Persisted workState (`bgm`, `outfits`) appears in next turn's `<turn_frame>` `## 현재 장면 상태`!
    const nextProf = store.profiles.snapshot(chat.id, 'main', committed.id);
    const nextSnap = freezeReservationSnapshot(
      store,
      {
        chatId: chat.id,
        parentRevision: committed.id,
        settingsRevision: store.chat(chat.id).settingsRevision,
        settings: store.chat(chat.id).settings,
        request: '계속 나아간다.',
        history: store.history(committed.id),
        resources: store.profiles.resources(chat.id, nextProf),
        profile: nextProf,
      },
      {
        purpose: 'preview-main',
        executionClock: () => ({ iso: '2026-12-18T00:05:00.000Z', unix: 1_797_552_300 }),
      }
    );
    expect(nextSnap.narrative?.turnFrameMd).toContain('## 현재 장면 상태');
    expect(nextSnap.narrative?.turnFrameMd).toContain('현재 BGM: harbor_tension');
    expect(nextSnap.narrative?.turnFrameMd).toContain('조나: coat_dark');

    // Partial salvage strips incomplete trailing `<narrative_writeback>{...`
    const { sanitizePartialStoryText } = await import('../core/partial-run-recovery.js');
    expect(
      sanitizePartialStoryText(
        '폭풍이 몰아치던 밤이었다.\n<narrative_writeback>{"facts":[{"textMd":"미완성'
      )
    ).toBe('폭풍이 몰아치던 밤이었다.');

    // story.search NFKC expansion (`…` -> `...`, `'İ'`) and surrogate emoji offset safety
    const nfkcSearch = searchStorySources(
      {
        chatId: 'nfkc-chat',
        history: [
          {
            revision: 'u1',
            text: `${'…'.repeat(30)} 🔑🗝️ İस्तां 비밀의 황금나침반이 이곳에 잠들어 있었다.`,
          },
        ],
      },
      { query: '황금나침반', excerptChars: 40 }
    );
    expect(nfkcSearch.total).toBe(1);
    expect(nfkcSearch.results[0]?.text).toContain('황금나침반');
    // Verify quote matches exact raw slice [start, end] with no broken surrogates
    const hit = nfkcSearch.results[0]!;
    expect(
      `${'…'.repeat(30)} 🔑🗝️ İस्तां 비밀의 황금나침반이 이곳에 잠들어 있었다.`.slice(
        hit.source.start,
        hit.source.end
      )
    ).toBe(hit.text);
  });
});
