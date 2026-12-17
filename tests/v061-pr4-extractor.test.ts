import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, test } from 'vitest';
import { NATIVE_WORK_FORMAT, type NativeWorkContent } from '../core/content-model.js';
import {
  buildNarrativeExtractionPrompt,
  containsSecretTruthLeak,
  matchesEvidenceQuote,
  parseAndValidateExtractedCandidates,
  shouldRunNarrativeLedgerExtraction,
} from '../core/narrative-ledger-extractor.js';
import { createEmptyNativeWork } from '../core/native-work.js';
import { createApp } from '../server/app.js';
import { editSource } from '../server/chat/source-editing.js';
import {
  createEntity,
  createEpistemic,
  readNarrativeGraph,
  upsertEpistemicHolder,
} from '../server/library/narrative-graph-store.js';
import type { Store } from '../server/store.js';
import { NarrativeLedgerExtractorRunner } from '../server/story/narrative-ledger-extractor-runner.js';
import {
  deriveExtractedProposalItems,
  deriveSceneLedgerStripItems,
} from '../web/features/reader/scene-ledger-strip-model.js';
import { createFixtureChat } from './fixtures/chat.js';
import { loopbackProvider, writeSse } from './fixtures/loopback-provider.js';
import { completedSource, createTestStore } from './fixtures/story.js';

const CANARY_TRUTH = 'CANARY_PR4_SECRET_TRUTH_서하가_3년전_등대_지하에서_편지를_태웠다';
const CANARY_CONDITION = 'CANARY_PR4_REVEAL_CONDITION_유진이_직접_지하실_열쇠를_발견할_때';

const dirs: string[] = [];
const stores: Store[] = [];
const apps: FastifyInstance[] = [];
const providers: { close: () => Promise<void> }[] = [];

afterEach(async () => {
  for (const app of apps.splice(0)) await app.close();
  for (const provider of providers.splice(0)) await provider.close();
  for (const store of stores.splice(0)) store.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeStore(): Store {
  const store = createTestStore();
  stores.push(store);
  return store;
}

async function makeApp(opts: { narrativeExtractIdleDebounceMs?: number } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'uimori-v061-pr4-'));
  dirs.push(dir);
  const app = await createApp({
    dbPath: join(dir, 'app.sqlite'),
    buildId: 'test',
    testMode: true,
    updateCheck: false,
    ...(opts.narrativeExtractIdleDebounceMs !== undefined
      ? { narrativeExtractIdleDebounceMs: opts.narrativeExtractIdleDebounceMs }
      : {}),
  });
  await app.ready();
  apps.push(app);
  return { app, store: app.store };
}

function seedNarrativeWorkAndChat(store: Store) {
  const work = store.product.content({
    format: NATIVE_WORK_FORMAT,
    kind: 'bot',
    title: '안개 등대의 기록',
    description: 'PR 4 서사 원장 추출기 테스트 작품',
    work: {
      ...createEmptyNativeWork('novel'),
      premiseMd: '안개 낀 항구 마을의 등대에서 벌어지는 미스터리.',
    },
  }) as NativeWorkContent;

  const seoha = createEntity(store, work.id, {
    slug: 'seoha',
    kind: 'character',
    name: '서하',
    aliases: ['한 서하', '등대지기'],
    summaryMd: '안개 등대의 관리인',
  }).entity;
  const yujin = createEntity(store, work.id, {
    slug: 'yujin',
    kind: 'character',
    name: '유진',
    aliases: ['윤 유진'],
    summaryMd: '항구 신문사 기자',
  }).entity;
  const lighthouse = createEntity(store, work.id, {
    slug: 'lighthouse',
    kind: 'location',
    name: '안개 등대',
    aliases: ['등대'],
    summaryMd: '절벽 위의 낡은 등대',
  }).entity;
  const harbor = createEntity(store, work.id, {
    slug: 'harbor',
    kind: 'location',
    name: '남쪽 부두',
    aliases: ['부두'],
    summaryMd: '어선이 정박하는 항구',
  }).entity;

  const secret = createEpistemic(store, work.id, {
    slug: 'burned-letter',
    subjectEntityId: seoha.id,
    title: '가로챈 편지',
    truthMd: CANARY_TRUTH,
    revealConditionMd: CANARY_CONDITION,
    disclosurePolicy: 'strict',
    defaultRevealed: false,
  }).epistemic;
  upsertEpistemicHolder(store, work.id, secret.id, seoha.id, { state: 'knows' });
  upsertEpistemicHolder(store, work.id, secret.id, yujin.id, { state: 'unaware' });

  const chat = createFixtureChat(store, 'PR 4 추출 테스트 채팅', { botId: work.id });
  return { work, seoha, yujin, lighthouse, harbor, secret, chat };
}

function registerFixtureModels(
  store: Store,
  endpoints: { mainEndpoint?: string; contextEndpoint?: string }
) {
  const pwRow = store.db.prepare('SELECT body FROM prompt_workspace WHERE id=1').get() as {
    body: string;
  };
  const pw = JSON.parse(pwRow.body) as {
    modelRoutes: Record<string, { id: string } | null>;
    contextModel?: { id: string } | null;
  };

  let mainModelId: string | undefined;
  let contextModelId: string | undefined;

  if (endpoints.mainEndpoint) {
    const conn = store.product.connection({
      title: 'Main Fixture',
      protocol: 'fixture-sse-v1',
      endpoint: endpoints.mainEndpoint,
      enabled: true,
    });
    const model = store.product.model({
      title: 'Main Model',
      connectionId: conn.id,
      modelId: 'fixture-main',
      maxOutputTokens: 2048,
      temperature: null,
    });
    pw.modelRoutes.main = { id: model.id };
    mainModelId = model.id;
  }

  if (endpoints.contextEndpoint) {
    const conn = store.product.connection({
      title: 'Context Fixture',
      protocol: 'fixture-sse-v1',
      endpoint: endpoints.contextEndpoint,
      enabled: true,
    });
    const model = store.product.model({
      title: 'Context Model',
      connectionId: conn.id,
      modelId: 'fixture-context',
      maxOutputTokens: 2048,
      temperature: null,
    });
    pw.contextModel = { id: model.id };
    contextModelId = model.id;
  }

  store.db.prepare('UPDATE prompt_workspace SET body=? WHERE id=1').run(JSON.stringify(pw));
  return { mainModelId, contextModelId };
}

async function waitFor(predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('Timed out waiting for async condition');
}

describe('v0.61 PR 4 — Part 1: Local prefilter & hard extraction guardrails', () => {
  test('0.2ms local prefilter skips ordinary scenes without entity/location/secret/thread mentions', () => {
    const store = makeStore();
    const { work, chat, seoha } = seedNarrativeWorkAndChat(store);
    const graph = readNarrativeGraph(store.db, work.id);

    const openThread = store.narrativeLedger.appendEvent(chat.id, {
      sourceId: null,
      kind: 'thread',
      op: 'assert',
      claimId: 'thread.brass-key',
      status: 'confirmed',
      payload: {
        kind: 'thread',
        title: '황동 열쇠의 행방',
        summaryMd: '창고 문을 여는 열쇠가 사라졌다.',
        entityIds: [seoha.id],
      },
    });
    expect(openThread.status).toBe('confirmed');
    const replayed = store.narrativeLedger.readReplayedState(chat.id);
    const epistemicHints = graph.epistemics.map((ep) => ({
      id: ep.id,
      slug: ep.slug,
      title: ep.title,
      subjectEntityId: ep.subjectEntityId,
      defaultRevealed: ep.defaultRevealed,
      holders: ep.holders.map((h) => ({ holderEntityId: h.holderEntityId, state: h.state })),
    }));

    // Everyday scene mentioning none of the registered names, locations, secrets, or threads
    const ordinaryScene =
      '오후 내내 차가운 바닷바람이 골목 사이를 스쳐 지나갔다. 빵집 창문 너머로 따뜻한 불빛이 번지고, 고양이 한 마리가 담장 위에서 기지개를 켰다.';
    const startMs = performance.now();
    const skipRes = shouldRunNarrativeLedgerExtraction({
      sceneText: ordinaryScene,
      entities: graph.entities,
      epistemicHints,
      openThreads: replayed.state.openThreads,
    });
    const elapsedMs = performance.now() - startMs;
    expect(skipRes.shouldExtract).toBe(false);
    expect(skipRes.matchedEntityIds).toEqual([]);
    expect(skipRes.matchedEpistemicIds).toEqual([]);
    expect(skipRes.matchedThreadClaimIds).toEqual([]);
    expect(elapsedMs).toBeLessThan(50);

    // Scene mentioning character alias + location triggers prefilter
    const activeScene =
      '등대지기가 젖은 외투를 털어내며 남쪽 부두로 걸음을 옮겼다. 파도 소리가 점점 가까워졌다.';
    const matchRes = shouldRunNarrativeLedgerExtraction({
      sceneText: activeScene,
      entities: graph.entities,
      epistemicHints,
      openThreads: replayed.state.openThreads,
    });
    expect(matchRes.shouldExtract).toBe(true);
    expect(matchRes.reasons).toContain('entity-mention');
    expect(matchRes.matchedEntityIds).toContain(seoha.id);

    // Scene mentioning secret keyword triggers prefilter even without character name
    const secretKeywordScene =
      '젖은 봉투 속에서 그을린 편지 한 장이 미끄러져 바닥에 떨어졌다. 오래된 잉크 자국이 번져 있었다.';
    const secretRes = shouldRunNarrativeLedgerExtraction({
      sceneText: secretKeywordScene,
      entities: graph.entities,
      epistemicHints,
      openThreads: replayed.state.openThreads,
    });
    expect(secretRes.shouldExtract).toBe(true);
    expect(secretRes.reasons).toContain('secret-keyword');

    // Scene mentioning open thread keyword triggers prefilter
    const threadKeywordScene =
      '서랍 맨 안쪽을 뒤지자 녹슨 황동 열쇠가 손끝에 닿았다. 먼지가 뽀얗게 날렸다.';
    const threadRes = shouldRunNarrativeLedgerExtraction({
      sceneText: threadKeywordScene,
      entities: graph.entities,
      epistemicHints,
      openThreads: replayed.state.openThreads,
    });
    expect(threadRes.shouldExtract).toBe(true);
    expect(threadRes.reasons).toContain('thread-keyword');
  });

  test('post-validator enforces verbatim evidenceQuote, blocks subjective emotions, strips/blocks truthMd spoilers, and deduplicates', () => {
    const store = makeStore();
    const { work, chat, seoha, yujin, lighthouse, harbor, secret } =
      seedNarrativeWorkAndChat(store);
    const s1 = completedSource(
      store,
      chat.id,
      [
        '비가 내리던 저녁, 서하와 유진은 안개 등대를 떠나 남쪽 부두에 도착했다.',
        '유진은 젖은 봉투를 들어 올리며 “서하 씨, 이 편지를 알고 있었죠?”라고 물었다.',
        '서하는 잠시 망설이다가 고개를 끄덕이며 유진에게 녹슨 창고 열쇠를 건넸다.',
        '“내일 밤 자정에 부두 창고에서 다시 만나요.” 서하가 조용히 약속했다.',
      ].join('\n')
    );

    // Seed an existing confirmed fact & location to test superseding and dedup
    const priorLoc = store.narrativeLedger.appendEvent(chat.id, {
      sourceId: null,
      kind: 'fact',
      op: 'assert',
      claimId: 'loc.initial',
      status: 'confirmed',
      payload: {
        kind: 'fact',
        factType: 'location',
        locationId: lighthouse.id,
        textMd: '초기 위치: 안개 등대',
      },
    });
    const priorThread = store.narrativeLedger.appendEvent(chat.id, {
      sourceId: null,
      kind: 'thread',
      op: 'assert',
      claimId: 'thread.existing',
      status: 'confirmed',
      payload: {
        kind: 'thread',
        title: '창고 열쇠 찾기',
        summaryMd: '녹슨 창고 열쇠의 행방을 알아내야 한다.',
      },
    });

    const graph = readNarrativeGraph(store.db, work.id);
    const replayed = store.narrativeLedger.readReplayedState(chat.id, s1.id);
    const entities = graph.entities.map((e) => ({
      id: e.id,
      slug: e.slug,
      kind: e.kind,
      name: e.name,
      aliases: e.aliases,
    }));
    const epistemicHints = graph.epistemics.map((ep) => ({
      id: ep.id,
      slug: ep.slug,
      title: ep.title,
      subjectEntityId: ep.subjectEntityId,
      defaultRevealed: ep.defaultRevealed,
      holders: ep.holders.map((h) => ({ holderEntityId: h.holderEntityId, state: h.state })),
    }));
    const secretTruths = graph.epistemics.map((ep) => ({
      epistemicId: ep.id,
      truthMd: ep.truthMd,
      defaultRevealed: ep.defaultRevealed,
    }));

    // Prompt input NEVER contains hidden secret truthMd or revealConditionMd
    const prompt = buildNarrativeExtractionPrompt({
      sceneText: s1.text,
      entities,
      epistemicHints,
      activeLocationId: replayed.state.currentLocationId,
      activeFacts: replayed.state.facts,
      openThreads: replayed.state.openThreads,
    });
    expect(prompt.contract + prompt.task).not.toContain(CANARY_TRUTH);
    expect(prompt.contract + prompt.task).not.toContain(CANARY_CONDITION);

    // Check evidenceQuote normalization (straight vs curly quotes & whitespace)
    expect(
      matchesEvidenceQuote(
        s1.text,
        '유진은 젖은 봉투를 들어 올리며 "서하 씨, 이 편지를 알고 있었죠?"라고 물었다.'
      )
    ).toBe(true);
    expect(matchesEvidenceQuote(s1.text, '유진은 화를 내며 편지를 찢어 버렸다.')).toBe(false);

    // Check direct spoiler detector
    expect(containsSecretTruthLeak(CANARY_TRUTH, secretTruths)).toBe(true);
    expect(containsSecretTruthLeak('서하가 3년전 등대 지하에서 편지를 태웠다', secretTruths)).toBe(
      true
    );
    expect(containsSecretTruthLeak('서하가 유진에게 창고 열쇠를 건넸다.', secretTruths)).toBe(
      false
    );

    const mockLlmJson = JSON.stringify({
      candidates: [
        // 1. Valid location move (supersedes prior confirmed scene location)
        {
          kind: 'fact',
          factType: 'location',
          locationId: harbor.id,
          textMd: '장면이 남쪽 부두로 이동했다.',
          evidenceQuote: '서하와 유진은 안개 등대를 떠나 남쪽 부두에 도착했다.',
        },
        // 2. Hallucinated evidenceQuote -> MUST BE REJECTED
        {
          kind: 'fact',
          factType: 'injury',
          subjectEntityId: seoha.id,
          textMd: '서하가 손목을 다쳤다.',
          evidenceQuote: '서하의 손목에서 피가 흘러내렸다.',
        },
        // 3. Subjective emotional interpretation -> MUST BE REJECTED
        {
          kind: 'fact',
          factType: 'status',
          subjectEntityId: yujin.id,
          textMd: '유진은 서하를 더 이상 사랑하지 않는다.',
          evidenceQuote: '서하는 잠시 망설이다가 고개를 끄덕이며',
        },
        // 4. Fact leaking secret truthMd -> MUST BE REJECTED
        {
          kind: 'fact',
          factType: 'event',
          textMd: `비밀 진상: ${CANARY_TRUTH}`,
          evidenceQuote: '유진은 젖은 봉투를 들어 올리며',
        },
        // 5. Epistemic with rogue LLM trying to copy truthMd into perceivedMd -> perceivedMd MUST BE STRIPPED!
        {
          kind: 'epistemic',
          epistemicId: secret.id,
          holderEntityId: yujin.id,
          state: 'suspects',
          perceivedMd: `유진이 알아낸 진실: ${CANARY_TRUTH}`,
          evidenceQuote:
            '유진은 젖은 봉투를 들어 올리며 “서하 씨, 이 편지를 알고 있었죠?”라고 물었다.',
        },
        // 6. Duplicate epistemic (seoha already 'knows' in baseline) -> MUST BE DEDUPED
        {
          kind: 'epistemic',
          epistemicId: secret.id,
          holderEntityId: seoha.id,
          state: 'knows',
          evidenceQuote: '서하는 잠시 망설이다가 고개를 끄덕이며',
        },
        // 7. Valid resolve of existing open thread
        {
          kind: 'thread',
          op: 'resolve',
          existingClaimId: priorThread.claimId,
          resolutionMd: '서하가 유진에게 창고 열쇠를 건넸다.',
          evidenceQuote: '유진에게 녹슨 창고 열쇠를 건넸다.',
        },
        // 8. Valid new thread
        {
          kind: 'thread',
          op: 'assert',
          title: '자정 부두 창고 약속',
          summaryMd: '서하와 유진이 내일 밤 자정에 부두 창고에서 만나기로 했다.',
          entityIds: [seoha.id, yujin.id],
          evidenceQuote: '“내일 밤 자정에 부두 창고에서 다시 만나요.” 서하가 조용히 약속했다.',
        },
      ],
    });

    const validation = parseAndValidateExtractedCandidates(mockLlmJson, {
      sceneText: s1.text,
      entities,
      epistemicHints,
      secretTruths,
      replayedState: replayed.state,
    });

    expect(validation.parseError).toBeUndefined();
    expect(validation.sanitizedSpoilerCount).toBe(1);
    expect(validation.rejected.map((r) => r.reason)).toEqual([
      'evidence-quote-mismatch',
      'subjective-emotion-interpretation',
      'spoiler-truth-leak',
    ]);
    expect(validation.duplicates.map((d) => d.reason)).toEqual(['duplicate-confirmed-epistemic']);
    expect(validation.proposals).toHaveLength(4);

    // 1. Location supersedes priorLoc
    expect(validation.proposals[0]).toMatchObject({
      kind: 'fact',
      op: 'supersede',
      claimId: priorLoc.claimId,
      supersedesEventId: priorLoc.id,
      payload: { kind: 'fact', factType: 'location', locationId: harbor.id },
    });

    // 2. Epistemic proposal has ZERO truthMd in perceivedMd!
    expect(validation.proposals[1]).toMatchObject({
      kind: 'epistemic',
      op: 'assert',
      payload: {
        kind: 'epistemic',
        epistemicId: secret.id,
        holderEntityId: yujin.id,
        state: 'suspects',
      },
    });
    expect(JSON.stringify(validation.proposals)).not.toContain(CANARY_TRUTH);

    // 3. Thread resolve links to priorThread
    expect(validation.proposals[2]).toMatchObject({
      kind: 'thread',
      op: 'resolve',
      claimId: priorThread.claimId,
      supersedesEventId: priorThread.id,
    });

    // 4. New thread has deterministic claimId
    expect(validation.proposals[3]).toMatchObject({
      kind: 'thread',
      op: 'assert',
      payload: { kind: 'thread', title: '자정 부두 창고 약속' },
    });
  });
});

describe('v0.61 PR 4 — Part 2: E2E manual extract, opt-in async runner, flashback skip, and $0 reroll', () => {
  test('manual endpoint refuses without contextModel (never falls back to main), extracts proposed events with contextModel, and skips flashbacks/openings', async () => {
    const mainProvider = await loopbackProvider(async (_req, res) => {
      await writeSse(res, [
        { type: 'text_delta', delta: 'Main model response' },
        { type: 'done', reason: 'stop' },
      ]);
    });
    providers.push(mainProvider);

    let contextResponseJson = JSON.stringify({ candidates: [] });
    const contextProvider = await loopbackProvider(async (_req, res) => {
      await writeSse(res, [
        { type: 'text_delta', delta: contextResponseJson },
        { type: 'usage', inputTokens: 120, outputTokens: 45, costUsd: null },
        { type: 'done', reason: 'stop' },
      ]);
    });
    providers.push(contextProvider);

    const { app, store } = await makeApp();
    const { chat, seoha, yujin, harbor, secret } = seedNarrativeWorkAndChat(store);
    const headers = { host: '127.0.0.1' };

    // Only main model is configured; contextModel is UNSET
    registerFixtureModels(store, { mainEndpoint: mainProvider.endpoint });

    // 0. Empty chat (no head scene yet) -> 409 NARRATIVE_EXTRACT_NO_SCENE
    const noSceneRes = await app.inject({
      method: 'POST',
      url: `/api/chats/${chat.id}/narrative-ledger/extract`,
      headers,
      payload: {},
    });
    expect(noSceneRes.statusCode).toBe(409);
    expect(noSceneRes.json().code).toBe('NARRATIVE_EXTRACT_NO_SCENE');

    const s1 = completedSource(
      store,
      chat.id,
      '서하와 유진은 남쪽 부두에 도착했다. 유진은 봉투를 보며 “서하 씨가 그 편지를 숨겼나요?”라고 물었다.'
    );

    // 1. Manual extraction without contextModel -> 409 NARRATIVE_EXTRACT_CONTEXT_MODEL_REQUIRED & 0 main calls
    const missingModelRes = await app.inject({
      method: 'POST',
      url: `/api/chats/${chat.id}/narrative-ledger/extract`,
      headers,
      payload: { sourceId: s1.id },
    });
    expect(missingModelRes.statusCode).toBe(409);
    expect(missingModelRes.json().code).toBe('NARRATIVE_EXTRACT_CONTEXT_MODEL_REQUIRED');
    expect(mainProvider.requests).toHaveLength(0);

    // 2. Configure contextModel and run manual extraction (even with autoExtract OFF!)
    registerFixtureModels(store, { contextEndpoint: contextProvider.endpoint });
    contextResponseJson = JSON.stringify({
      candidates: [
        {
          kind: 'fact',
          factType: 'location',
          locationId: harbor.id,
          textMd: '남쪽 부두로 이동했다.',
          evidenceQuote: '서하와 유진은 남쪽 부두에 도착했다.',
        },
        {
          kind: 'epistemic',
          epistemicId: secret.id,
          holderEntityId: yujin.id,
          state: 'suspects',
          perceivedMd: CANARY_TRUTH, // Rogue spoiler leak — must be stripped!
          evidenceQuote: '유진은 봉투를 보며 “서하 씨가 그 편지를 숨겼나요?”라고 물었다.',
        },
        {
          kind: 'fact',
          factType: 'event',
          textMd: '환각 사건',
          evidenceQuote: '장면에 전혀 존재하지 않는 인용문이다.',
        },
      ],
    });

    const extractRes = await app.inject({
      method: 'POST',
      url: `/api/chats/${chat.id}/narrative-ledger/extract`,
      headers,
      payload: { sourceId: s1.id },
    });
    expect(extractRes.statusCode, extractRes.body).toBe(200);
    const body = extractRes.json();
    expect(body.status).toBe('extracted');
    expect(body.events).toHaveLength(2);
    expect(body.rejectedCount).toBe(1);
    expect(
      body.events.every(
        (e: { status: string; origin: string }) =>
          e.status === 'proposed' && e.origin === 'extracted'
      )
    ).toBe(true);
    expect(JSON.stringify(body)).not.toContain(CANARY_TRUTH);
    expect(contextProvider.requests).toHaveLength(1);
    expect(mainProvider.requests).toHaveLength(0);
    // Outbound wire payload to contextModel NEVER contains truthMd or revealConditionMd
    expect(contextProvider.requests[0]!.body).not.toContain(CANARY_TRUTH);
    expect(contextProvider.requests[0]!.body).not.toContain(CANARY_CONDITION);

    // Attempt was recorded in DB under role='context', usage_kind='summary'
    const attempt = store.db
      .prepare("SELECT role, usage_kind, status FROM attempts WHERE chat_id=? AND role='context'")
      .get(chat.id) as { role: string; usage_kind: string; status: string } | undefined;
    expect(attempt).toEqual({ role: 'context', usage_kind: 'summary', status: 'completed' });

    // 3. Re-running manual extraction deduplicates pending proposed events (0 new rows!)
    const rerunRes = await app.inject({
      method: 'POST',
      url: `/api/chats/${chat.id}/narrative-ledger/extract`,
      headers,
      payload: { sourceId: s1.id },
    });
    expect(rerunRes.statusCode).toBe(200);
    expect(rerunRes.json().events).toHaveLength(0);
    expect(rerunRes.json().duplicateCount).toBe(2);

    // 4. Flashback scene is strictly skipped with 0 LLM calls
    const flashbackSource = completedSource(
      store,
      chat.id,
      '회상 장면: 서하가 남쪽 부두에서 오래된 기억을 떠올렸다.'
    );
    const fbRow = store.db
      .prepare('SELECT snapshot FROM runs WHERE id=?')
      .get(flashbackSource.runId) as {
      snapshot: string;
    };
    const fbSnap = JSON.parse(fbRow.snapshot);
    fbSnap.readScope = {
      writeParentRevision: s1.id,
      readThroughRevision: s1.id,
      mode: 'flashback',
    };
    store.db
      .prepare('UPDATE runs SET snapshot=? WHERE id=?')
      .run(JSON.stringify(fbSnap), flashbackSource.runId);

    const callsBeforeFlashback = contextProvider.requests.length;
    const fbRes = await app.inject({
      method: 'POST',
      url: `/api/chats/${chat.id}/narrative-ledger/extract`,
      headers,
      payload: { sourceId: flashbackSource.id },
    });
    expect(fbRes.statusCode).toBe(200);
    expect(fbRes.json().status).toBe('skipped-flashback');
    expect(contextProvider.requests).toHaveLength(callsBeforeFlashback);

    // 5. Opening scene (`packageStart`) is strictly skipped with 0 LLM calls
    const openingSource = completedSource(store, chat.id, '서하가 등대에서 아침을 맞았다.');
    const opRow = store.db
      .prepare('SELECT snapshot FROM runs WHERE id=?')
      .get(openingSource.runId) as {
      snapshot: string;
    };
    const opSnap = JSON.parse(opRow.snapshot);
    opSnap.packageStart = {
      packageId: 'pkg-1',
      packageRevision: 1,
      startId: 'open-1',
      mode: 'authored',
      title: '도입문',
      text: openingSource.text,
    };
    store.db
      .prepare('UPDATE runs SET snapshot=? WHERE id=?')
      .run(JSON.stringify(opSnap), openingSource.runId);

    const opRes = await app.inject({
      method: 'POST',
      url: `/api/chats/${chat.id}/narrative-ledger/extract`,
      headers,
      payload: { sourceId: openingSource.id },
    });
    expect(opRes.statusCode).toBe(200);
    expect(opRes.json().status).toBe('skipped-opening');
    expect(contextProvider.requests).toHaveLength(callsBeforeFlashback);

    // Verify accepted proposal confirms cleanly via updateLedgerEvent and persists origin='extracted'
    const firstEventId = body.events[0].id as string;
    const confirmRes = await app.inject({
      method: 'PATCH',
      url: `/api/chats/${chat.id}/narrative-ledger/events/${firstEventId}`,
      headers,
      payload: { status: 'confirmed' },
    });
    expect(confirmRes.statusCode).toBe(200);
    expect(confirmRes.json().event).toMatchObject({
      id: firstEventId,
      status: 'confirmed',
      origin: 'extracted',
    });
    expect(store.narrativeLedger.readReplayedState(chat.id, s1.id).state.currentLocationId).toBe(
      harbor.id
    );
    // Keep unused seoha reference meaningful
    expect(seoha.id).toBeTruthy();
  });

  test('autoExtract $0 reroll strategy: cancels rerolled drafts, triggers on N+1 entry or idle debounce, deduplicates same (sourceId, hash), and skips auto when OFF or without contextModel', async () => {
    const store = makeStore();
    const { chat, lighthouse, harbor } = seedNarrativeWorkAndChat(store);

    let mockCandidates: unknown[] = [
      {
        kind: 'fact',
        factType: 'location',
        locationId: harbor.id,
        textMd: '남쪽 부두로 이동했다.',
        evidenceQuote: '서하가 남쪽 부두에 도착했다.',
      },
    ];
    const contextProvider = await loopbackProvider(async (_req, res) => {
      await writeSse(res, [
        {
          type: 'text_delta',
          delta: JSON.stringify({ candidates: mockCandidates }),
        },
        { type: 'usage', inputTokens: 80, outputTokens: 25, costUsd: null },
        { type: 'done', reason: 'stop' },
      ]);
    });
    providers.push(contextProvider);

    const mainProvider = await loopbackProvider(async (_req, res) => {
      await writeSse(res, [
        { type: 'text_delta', delta: 'unused' },
        { type: 'done', reason: 'stop' },
      ]);
    });
    providers.push(mainProvider);

    const pendingWork: Promise<void>[] = [];
    const publishedChats: string[] = [];
    const controller = new AbortController();
    const runner = new NarrativeLedgerExtractorRunner(store, {
      signal: controller.signal,
      resolveCredential: () => undefined,
      track: (work) => {
        pendingWork.push(work);
      },
      publish: (chatId) => {
        publishedChats.push(chatId);
      },
      idleDebounceMs: 120,
    });

    try {
      // 1. With autoExtract OFF (default), afterSource + onRunQueued make 0 calls even if contextModel is set
      registerFixtureModels(store, {
        mainEndpoint: mainProvider.endpoint,
        contextEndpoint: contextProvider.endpoint,
      });
      const sOff = completedSource(store, chat.id, '서하가 남쪽 부두에 도착했다.');
      runner.afterSource(sOff.runId, sOff.id);
      await new Promise((r) => setTimeout(r, 180));
      expect(contextProvider.requests).toHaveLength(0);

      // 2. Enable autoExtract = true, but clear contextModel first -> MUST NOT fall back to main model!
      store.narrativeLedger.updateFrame(chat.id, { defaults: { autoExtract: true } });
      const pwClearRow = store.db.prepare('SELECT body FROM prompt_workspace WHERE id=1').get() as {
        body: string;
      };
      const pwClear = JSON.parse(pwClearRow.body) as Record<string, unknown>;
      pwClear.contextModel = null;
      store.db
        .prepare('UPDATE prompt_workspace SET body=? WHERE id=1')
        .run(JSON.stringify(pwClear));
      const sNoContext = completedSource(
        store,
        chat.id,
        '서하가 남쪽 부두에 도착했다. (컨텍스트 모델 없음)'
      );
      runner.afterSource(sNoContext.runId, sNoContext.id);
      runner.onRunQueued(chat.id, sNoContext.id, null);
      await new Promise((r) => setTimeout(r, 180));
      expect(mainProvider.requests).toHaveLength(0);
      expect(contextProvider.requests).toHaveLength(0);

      // Restore contextModel for the rest of the autoExtract lifecycle test
      registerFixtureModels(store, { contextEndpoint: contextProvider.endpoint });

      // 3. Ordinary scene failing 0.2ms local prefilter -> 0 LLM calls even after idle debounce
      const sOrdinary = completedSource(
        store,
        chat.id,
        '조용한 저녁 바람이 창문을 두드리고 가로등 불빛만 길게 늘어졌다. 구름 사이로 달이 떠올랐다.'
      );
      runner.afterSource(sOrdinary.runId, sOrdinary.id);
      await new Promise((r) => setTimeout(r, 180));
      expect(contextProvider.requests).toHaveLength(0);

      // 4. Reroll cost $0 test: draft 1 -> rerolled -> draft 2 -> rerolled -> draft 3 accepted by N+1
      const draft1 = completedSource(store, chat.id, '서하가 남쪽 부두에 도착했다. (초안 1)');
      runner.afterSource(draft1.runId, draft1.id);
      // Immediately reroll draft1 before 120ms idle debounce fires
      runner.onRunQueued(chat.id, draft1.parentRevision, draft1.id);
      const draft2 = completedSource(store, chat.id, '서하가 남쪽 부두에 도착했다. (초안 2)');
      runner.afterSource(draft2.runId, draft2.id, draft1.id);
      // Reroll draft2 again before idle debounce fires
      runner.onRunQueued(chat.id, draft2.parentRevision, draft2.id);
      const draft3 = completedSource(store, chat.id, '서하가 남쪽 부두에 도착했다. (확정안 3)');
      runner.afterSource(draft3.runId, draft3.id, draft2.id);

      // Zero calls have happened across all 3 drafts so far!
      expect(contextProvider.requests).toHaveLength(0);

      // Author likes draft3 and enters next turn N+1 -> immediately extracts draft3 (1 call total!)
      runner.onRunQueued(chat.id, draft3.id, null);
      await waitFor(() => contextProvider.requests.length === 1);
      await Promise.all(pendingWork.splice(0));

      expect(contextProvider.requests).toHaveLength(1);
      expect(mainProvider.requests).toHaveLength(0);
      expect(publishedChats).toContain(chat.id);
      const draft3Events = store.narrativeLedger.listSourceEvents(chat.id, draft3.id);
      expect(draft3Events).toHaveLength(1);
      expect(draft3Events[0]).toMatchObject({
        status: 'proposed',
        origin: 'extracted',
        kind: 'fact',
        payload: { kind: 'fact', factType: 'location', locationId: harbor.id },
      });
      // Draft 1 and Draft 2 received ZERO events and ZERO LLM calls
      expect(store.narrativeLedger.listSourceEvents(chat.id, draft1.id)).toEqual([]);
      expect(store.narrativeLedger.listSourceEvents(chat.id, draft2.id)).toEqual([]);

      // 5. Same (sourceId, sourceHash) is NOT re-extracted again on duplicate trigger
      runner.onRunQueued(chat.id, draft3.id, null);
      await new Promise((r) => setTimeout(r, 80));
      expect(contextProvider.requests).toHaveLength(1);

      // 6. Idle debounce fires when head remains unchanged and no active run
      mockCandidates = [
        {
          kind: 'fact',
          factType: 'location',
          locationId: lighthouse.id,
          textMd: '안개 등대로 돌아갔다.',
          evidenceQuote: '서하가 안개 등대로 돌아갔다.',
        },
      ];
      const idleScene = completedSource(
        store,
        chat.id,
        '잠시 뒤, 서하가 안개 등대로 돌아갔다. 파도가 잔잔했다.'
      );
      runner.afterSource(idleScene.runId, idleScene.id);
      await waitFor(() => contextProvider.requests.length === 2);
      await Promise.all(pendingWork.splice(0));
      const idleEvents = store.narrativeLedger.listSourceEvents(chat.id, idleScene.id);
      expect(idleEvents).toHaveLength(1);
      expect(idleEvents[0]).toMatchObject({
        status: 'proposed',
        origin: 'extracted',
        payload: { kind: 'fact', factType: 'location', locationId: lighthouse.id },
      });

      // 7. Editing a scene before debounce fires cancels stale extraction
      const editedScene = completedSource(store, chat.id, '서하가 남쪽 부두에 도착했다.');
      runner.afterSource(editedScene.runId, editedScene.id);
      editSource(store, editedScene.id, {
        text: '수정된 조용한 풍경 묘사만 남겼다. 바람이 잔잔하다.',
        expectedRevision: 0,
      });
      runner.onSceneUpdated(editedScene.id);
      await new Promise((r) => setTimeout(r, 180));
      expect(contextProvider.requests).toHaveLength(2);
    } finally {
      runner.close();
      controller.abort();
    }
  });
});

describe('v0.61 PR 4 — Part 3: SceneLedgerStrip extracted proposal model', () => {
  test('derives quiet 1-line extracted proposal chips without leaking truthMd and coexists cleanly with reveal chips', () => {
    const store = makeStore();
    const { work, chat, seoha, yujin, harbor, secret } = seedNarrativeWorkAndChat(store);
    const s1 = completedSource(store, chat.id, '서하와 유진이 남쪽 부두에 도착했다.');
    const graph = readNarrativeGraph(store.db, work.id);

    const locProposal = store.narrativeLedger.appendEvent(chat.id, {
      sourceId: s1.id,
      kind: 'fact',
      op: 'assert',
      claimId: 'ext.loc.scene',
      status: 'proposed',
      origin: 'extracted',
      payload: {
        kind: 'fact',
        factType: 'location',
        locationId: harbor.id,
        textMd: '남쪽 부두로 이동했다.',
        evidenceQuote: '서하와 유진이 남쪽 부두에 도착했다.',
      },
    });
    const epProposal = store.narrativeLedger.appendEvent(chat.id, {
      sourceId: s1.id,
      kind: 'epistemic',
      op: 'assert',
      claimId: 'ext.ep.yujin',
      status: 'proposed',
      origin: 'extracted',
      payload: {
        kind: 'epistemic',
        epistemicId: secret.id,
        holderEntityId: yujin.id,
        state: 'suspects',
        evidenceQuote: '유진이 고개를 갸웃했다.',
      },
    });
    // Non-extracted MCP proposal must NOT appear as an extracted strip chip
    store.narrativeLedger.appendEvent(chat.id, {
      sourceId: s1.id,
      kind: 'fact',
      op: 'assert',
      claimId: 'mcp.fact.1',
      status: 'proposed',
      origin: 'mcp',
      payload: { kind: 'fact', factType: 'event', textMd: '도우미 제안' },
    });

    const replayed = store.narrativeLedger.readReplayedState(chat.id, s1.id);
    const extractedOnly = deriveExtractedProposalItems({
      sourceId: s1.id,
      entities: graph.entities,
      epistemics: graph.epistemics,
      proposedEvents: replayed.state.proposedEvents,
    });
    expect(extractedOnly).toHaveLength(2);
    expect(extractedOnly[0]).toMatchObject({
      kind: 'extracted-proposal',
      eventId: locProposal.id,
      badgeLabel: '위치 이동',
      summaryText: '남쪽 부두로 이동했다.',
      stale: false,
    });
    expect(extractedOnly[1]).toMatchObject({
      kind: 'extracted-proposal',
      eventId: epProposal.id,
      badgeLabel: '인식 변화',
      summaryText: '유진이 ‘가로챈 편지’ — 의심함',
      stale: false,
    });
    expect(JSON.stringify(extractedOnly)).not.toContain(CANARY_TRUTH);

    // Unified strip avoids duplicating (secret, yujin) between reveal-confirmation and extracted-proposal
    const unified = deriveSceneLedgerStripItems({
      sourceId: s1.id,
      revealAuthorizations: [
        { secretId: secret.id, intendedRecipients: [yujin.id], scope: 'next-generation' },
      ],
      cast: [
        { entityId: seoha.id, role: 'present' },
        { entityId: yujin.id, role: 'focal' },
      ],
      entities: graph.entities,
      epistemics: graph.epistemics,
      ledgerEvents: replayed.events,
      replayedState: replayed.state,
      dismissedKeys: new Set(),
    });
    expect(unified.map((i) => i.kind)).toEqual(['extracted-proposal', 'extracted-proposal']);
  });
});
