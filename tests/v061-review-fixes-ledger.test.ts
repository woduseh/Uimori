import { parseStoryUi } from '#story-ui';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, test } from 'vitest';
import { NATIVE_WORK_FORMAT, type NativeWorkContent } from '../core/content-model.js';
import type { NarrativeEntity } from '../core/narrative-entities.js';
import {
  buildNarrativeExtractionPrompt,
  containsSecretTruthLeak,
  parseAndValidateExtractedCandidates,
  shouldRunNarrativeLedgerExtraction,
} from '../core/narrative-ledger-extractor.js';
import { createEmptyNativeWork } from '../core/native-work.js';
import { createApp } from '../server/app.js';
import { readerDetail } from '../server/chat/reader.js';
import { updateSceneContext } from '../server/chat/scene-context.js';
import { editSource } from '../server/chat/source-editing.js';
import {
  createEntity,
  createEpistemic,
  deleteEntity,
  deleteEpistemic,
  readNarrativeGraph,
  upsertEpistemicHolder,
} from '../server/library/narrative-graph-store.js';
import { saveResource, undoResource } from '../server/library/resource-service.js';
import type { Store } from '../server/store.js';
import { resolveNarrativeContext } from '../server/story/narrative-context.js';
import { NarrativeLedgerExtractorRunner } from '../server/story/narrative-ledger-extractor-runner.js';
import { normalizeStoryUiOutput } from '../server/story/story-ui.js';
import {
  diffEntityPatch,
  parseGraphConflictError,
  resolveEntityConflictVoiceProfile,
} from '../web/features/library/graph-edit-diff.js';
import {
  deriveExtractedProposalItems,
  deriveSceneLedgerStripItems,
} from '../web/features/reader/scene-ledger-strip-model.js';
import { ApiError } from '../web/lib/api.js';
import { createFixtureChat, fixtureBotInput } from './fixtures/chat.js';
import { loopbackProvider, writeSse } from './fixtures/loopback-provider.js';
import { nativeContent } from './fixtures/native-content.js';
import { completedSource, createTestStore } from './fixtures/story.js';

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
  const dir = mkdtempSync(join(tmpdir(), 'uimori-v061-review-ledger-'));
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

function seedWorkAndChat(store: Store) {
  const work = store.product.content({
    format: NATIVE_WORK_FORMAT,
    kind: 'bot',
    title: '안개 등대의 기록',
    description: 'v0.61 리뷰 수정 회귀 테스트 작품',
    work: {
      ...createEmptyNativeWork('novel'),
      premiseMd: '안개 낀 항구 마을의 등대 미스터리.',
    },
  }) as NativeWorkContent;

  const seoha = createEntity(store, work.id, {
    slug: 'seoha',
    kind: 'character',
    name: '서하',
    aliases: ['등대지기'],
    summaryMd: '초기 요약',
  }).entity;
  const yujin = createEntity(store, work.id, {
    slug: 'yujin',
    kind: 'character',
    name: '유진',
    aliases: ['윤 기자'],
    summaryMd: '항구 신문사 기자',
  }).entity;
  const lighthouse = createEntity(store, work.id, {
    slug: 'lighthouse',
    kind: 'location',
    name: '안개 등대',
    aliases: ['등대'],
    summaryMd: '절벽 위의 등대',
  }).entity;
  const harbor = createEntity(store, work.id, {
    slug: 'harbor',
    kind: 'location',
    name: '남쪽 부두',
    aliases: ['부두'],
    summaryMd: '어선이 정박하는 항구',
  }).entity;
  const secretVault = createEntity(store, work.id, {
    slug: 'secret-vault',
    kind: 'location',
    name: '지하 밀실',
    aliases: [],
    summaryMd: '비공개 지하 공간',
  }).entity;

  const secret = createEpistemic(store, work.id, {
    slug: 'burned-letter',
    subjectEntityId: seoha.id,
    title: '가로챈 편지',
    truthMd: 'CANARY_HIDDEN_SECRET_TRUTH_9911',
    revealConditionMd: 'CANARY_HIDDEN_CONDITION_9911',
    disclosurePolicy: 'strict',
    defaultRevealed: false,
  }).epistemic;
  upsertEpistemicHolder(store, work.id, secret.id, seoha.id, { state: 'knows' });
  upsertEpistemicHolder(store, work.id, secret.id, yujin.id, { state: 'unaware' });

  const chat = createFixtureChat(store, 'v0.61 리뷰 수정 테스트 채팅', { botId: work.id });
  return { work, seoha, yujin, lighthouse, harbor, secretVault, secret, chat };
}

function registerContextModel(store: Store, contextEndpoint: string, mainEndpoint?: string) {
  const pwRow = store.db.prepare('SELECT body FROM prompt_workspace WHERE id=1').get() as {
    body: string;
  };
  const pw = JSON.parse(pwRow.body) as {
    modelRoutes: Record<string, { id: string } | null>;
    contextModel?: { id: string } | null;
  };
  const conn = store.product.connection({
    title: 'Context Fixture',
    protocol: 'fixture-sse-v1',
    endpoint: contextEndpoint,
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
  if (mainEndpoint) {
    const mainConn = store.product.connection({
      title: 'Main Fixture',
      protocol: 'fixture-sse-v1',
      endpoint: mainEndpoint,
      enabled: true,
    });
    const mainModel = store.product.model({
      title: 'Main Model',
      connectionId: mainConn.id,
      modelId: 'fixture-main',
      maxOutputTokens: 2048,
      temperature: null,
    });
    pw.modelRoutes.main = { id: mainModel.id };
  }
  store.db.prepare('UPDATE prompt_workspace SET body=? WHERE id=1').run(JSON.stringify(pw));
}

async function waitFor(predicate: () => boolean, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error('Timed out waiting for async condition');
}

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('v0.61 review fixes — Ledger, Visibility, Graph, Reader', () => {
  test('#1 [P0] extractor enforces visibility gate: skips omitted/stale-restricted scenes and strips author-only facts, threads, private locations, and stale restricted previous text', async () => {
    const contextProvider = await loopbackProvider(async (_req, res) => {
      await writeSse(res, [
        { type: 'text_delta', delta: JSON.stringify({ candidates: [] }) },
        { type: 'usage', inputTokens: 60, outputTokens: 10, costUsd: null },
        { type: 'done', reason: 'stop' },
      ]);
    });
    providers.push(contextProvider);

    const { app, store } = await makeApp();
    const { chat, seoha, harbor, secretVault, secret } = seedWorkAndChat(store);
    registerContextModel(store, contextProvider.endpoint);

    const CANARY_AUTHOR_FACT = 'CANARY_AUTHOR_ONLY_FACT_ALPHA';
    const CANARY_AUTHOR_THREAD = 'CANARY_AUTHOR_ONLY_THREAD_BETA';
    const CANARY_KNOWN_BY_FACT = 'CANARY_KNOWN_BY_ONLY_FACT_GAMMA';
    const CANARY_REQ_SECRET_FACT = 'CANARY_REQUIRES_SECRET_FACT_DELTA';
    const CANARY_STALE_RESTRICTED_PREV = 'CANARY_STALE_RESTRICTED_PREV_TEXT';
    const CANARY_OMITTED_TARGET = 'CANARY_OMITTED_TARGET_PROSE';
    const CANARY_HIDDEN_TARGET_RAW = 'CANARY_HIDDEN_TARGET_RAW_PROSE';
    const PUBLIC_FACT = 'PUBLIC_FACT_SAFE_FOR_EXTRACTOR';

    // Seed public + private facts/threads + private location
    store.narrativeLedger.appendEvent(chat.id, {
      sourceId: null,
      kind: 'fact',
      op: 'assert',
      claimId: 'fact.public',
      status: 'confirmed',
      payload: {
        kind: 'fact',
        factType: 'event',
        textMd: PUBLIC_FACT,
        visibility: { kind: 'public' },
      },
    });
    store.narrativeLedger.appendEvent(chat.id, {
      sourceId: null,
      kind: 'fact',
      op: 'assert',
      claimId: 'fact.author-only',
      status: 'confirmed',
      payload: {
        kind: 'fact',
        factType: 'event',
        textMd: CANARY_AUTHOR_FACT,
        visibility: { kind: 'author-only' },
      },
    });
    store.narrativeLedger.appendEvent(chat.id, {
      sourceId: null,
      kind: 'fact',
      op: 'assert',
      claimId: 'fact.known-by',
      status: 'confirmed',
      payload: {
        kind: 'fact',
        factType: 'event',
        textMd: CANARY_KNOWN_BY_FACT,
        visibility: { kind: 'known-by', entityIds: [seoha.id] },
      },
    });
    store.narrativeLedger.appendEvent(chat.id, {
      sourceId: null,
      kind: 'fact',
      op: 'assert',
      claimId: 'fact.req-secret',
      status: 'confirmed',
      payload: {
        kind: 'fact',
        factType: 'event',
        textMd: CANARY_REQ_SECRET_FACT,
        visibility: { kind: 'requires-secret', secretId: secret.id },
      },
    });
    store.narrativeLedger.appendEvent(chat.id, {
      sourceId: null,
      kind: 'fact',
      op: 'assert',
      claimId: 'loc.author-only',
      status: 'confirmed',
      payload: {
        kind: 'fact',
        factType: 'location',
        locationId: secretVault.id,
        textMd: '작가 전용 비공개 위치',
        visibility: { kind: 'author-only' },
      },
    });
    store.narrativeLedger.appendEvent(chat.id, {
      sourceId: null,
      kind: 'thread',
      op: 'assert',
      claimId: 'thread.author-only',
      status: 'confirmed',
      payload: {
        kind: 'thread',
        title: CANARY_AUTHOR_THREAD,
        summaryMd: '작가 전용 비공개 떡밥 요약',
        visibility: { kind: 'author-only' },
      },
    });

    // Previous scene with STALE restricted override (hash mismatch -> must fail closed to omitted!)
    const prevScene = completedSource(store, chat.id, '이전 장면 원문.');
    const oldPrevHash = prevScene.hash;
    editSource(store, prevScene.id, {
      text: '이전 장면이 수정되었다.',
      expectedRevision: 0,
    });

    // Omitted target scene via sceneOverrides
    const omittedScene = completedSource(
      store,
      chat.id,
      `서하가 남쪽 부두에서 비밀을 속삭였다. ${CANARY_OMITTED_TARGET}`
    );
    // Restricted target scene with valid hash
    const restrictedScene = completedSource(
      store,
      chat.id,
      `서하가 등대에서 금지된 말을 했다. ${CANARY_HIDDEN_TARGET_RAW}`
    );
    // Normal public target scene
    const normalScene = completedSource(
      store,
      chat.id,
      '서하가 남쪽 부두에 도착하여 닻을 내렸다. 바닷바람이 불었다.'
    );
    // Scene excluded via sceneContext.sceneEnabled = false
    const disabledContextScene = completedSource(
      store,
      chat.id,
      '서하가 문맥 제외 장면에서 남쪽 부두로 갔다.'
    );
    updateSceneContext(store, disabledContextScene.id, {
      expectedRevision: 0,
      sceneEnabled: false,
    });

    store.narrativeLedger.updateFrame(chat.id, {
      defaults: {
        sceneOverrides: {
          [prevScene.id]: {
            kind: 'restricted',
            visibleText: CANARY_STALE_RESTRICTED_PREV,
            sourceHash: oldPrevHash,
          },
          [omittedScene.id]: { kind: 'omitted' },
          [restrictedScene.id]: {
            kind: 'restricted',
            visibleText: '서하가 등대 근처에 잠시 머물렀다.',
            sourceHash: restrictedScene.hash,
          },
        },
      },
    });

    const headers = { host: '127.0.0.1' };

    // 1a. Omitted target scene -> skipped-omitted with 0 provider calls
    const omitRes = await app.inject({
      method: 'POST',
      url: `/api/chats/${chat.id}/narrative-ledger/extract`,
      headers,
      payload: { sourceId: omittedScene.id },
    });
    expect(omitRes.statusCode).toBe(200);
    expect(omitRes.json().status).toBe('skipped-omitted');
    expect(contextProvider.requests).toHaveLength(0);

    // 1b. sceneContext.sceneEnabled=false -> skipped-omitted with 0 provider calls
    const disabledRes = await app.inject({
      method: 'POST',
      url: `/api/chats/${chat.id}/narrative-ledger/extract`,
      headers,
      payload: { sourceId: disabledContextScene.id },
    });
    expect(disabledRes.statusCode).toBe(200);
    expect(disabledRes.json().status).toBe('skipped-omitted');
    expect(contextProvider.requests).toHaveLength(0);

    // 1c. Restricted target scene -> sends ONLY visibleText, NEVER raw hidden prose, and omits stale restricted prev
    const restrictedRes = await app.inject({
      method: 'POST',
      url: `/api/chats/${chat.id}/narrative-ledger/extract`,
      headers,
      payload: { sourceId: restrictedScene.id },
    });
    expect(restrictedRes.statusCode).toBe(200);
    expect(contextProvider.requests).toHaveLength(1);
    const body1 = contextProvider.requests[0]!.body;
    expect(body1).toContain('서하가 등대 근처에 잠시 머물렀다.');
    expect(body1).toContain(PUBLIC_FACT);
    expect(body1).not.toContain(CANARY_HIDDEN_TARGET_RAW);
    expect(body1).not.toContain(CANARY_OMITTED_TARGET);
    expect(body1).not.toContain(CANARY_AUTHOR_FACT);
    expect(body1).not.toContain(CANARY_AUTHOR_THREAD);
    expect(body1).not.toContain(CANARY_KNOWN_BY_FACT);
    expect(body1).not.toContain(CANARY_REQ_SECRET_FACT);
    expect(body1).not.toContain(CANARY_STALE_RESTRICTED_PREV);
    // Private author-only location MUST NOT be sent as activeLocationId
    expect(body1).not.toContain(`"activeLocationId":"${secretVault.id}"`);

    // 1d. Normal scene whose parent is restrictedScene -> previousSceneExcerpt uses restricted visibleText (not raw)
    const normalRes = await app.inject({
      method: 'POST',
      url: `/api/chats/${chat.id}/narrative-ledger/extract`,
      headers,
      payload: { sourceId: normalScene.id },
    });
    expect(normalRes.statusCode).toBe(200);
    expect(contextProvider.requests).toHaveLength(2);
    const body2 = contextProvider.requests[1]!.body;
    expect(body2).toContain('서하가 등대 근처에 잠시 머물렀다.');
    expect(body2).not.toContain(CANARY_HIDDEN_TARGET_RAW);
    expect(body2).not.toContain(CANARY_AUTHOR_FACT);
    expect(body2).not.toContain(CANARY_AUTHOR_THREAD);

    // 1e. Direct core defense-in-depth: buildNarrativeExtractionPrompt & prefilter strip author-only items
    const directPrompt = buildNarrativeExtractionPrompt({
      sceneText: '서하가 부두로 걸어갔다.',
      entities: [],
      epistemicHints: [],
      activeFacts: [
        {
          claimId: 'c1',
          factType: 'event',
          textMd: CANARY_AUTHOR_FACT,
          visibility: { kind: 'author-only' },
        },
        {
          claimId: 'c2',
          factType: 'event',
          textMd: PUBLIC_FACT,
          visibility: { kind: 'public' },
        },
      ],
      openThreads: [
        {
          claimId: 't1',
          title: CANARY_AUTHOR_THREAD,
          summaryMd: '비공개 떡밥',
          entityIds: [],
          visibility: { kind: 'author-only' },
        },
      ],
    });
    expect(directPrompt.task).toContain(PUBLIC_FACT);
    expect(directPrompt.task).not.toContain(CANARY_AUTHOR_FACT);
    expect(directPrompt.task).not.toContain(CANARY_AUTHOR_THREAD);

    const directPrefilter = shouldRunNarrativeLedgerExtraction({
      sceneText: `길가에서 ${CANARY_AUTHOR_THREAD} 단어가 잠깐 언급되었다.`,
      entities: [],
      epistemicHints: [],
      openThreads: [
        {
          claimId: 't1',
          title: CANARY_AUTHOR_THREAD,
          entityIds: [],
          visibility: { kind: 'author-only' },
        },
      ],
    });
    expect(directPrefilter.shouldExtract).toBe(false);
    expect(harbor.id).toBeTruthy();
  });

  test('#2 [P1] entity conflict resolution re-save preserves merged voiceProfile sub-fields from the other tab', async () => {
    const { app, store } = await makeApp();
    const { work, seoha } = seedWorkAndChat(store);

    // Tab B edits summaryMd + voiceProfile.avoidanceMd and saves first
    const tabBRes = await app.inject({
      method: 'PATCH',
      url: `/api/content/${work.id}/narrative-entities/${seoha.id}`,
      payload: {
        summaryMd: 'B 탭 요약',
        voiceProfile: { avoidanceMd: 'B 탭 피할 표현' },
        expectedUpdatedAt: seoha.updatedAt,
        baseFields: { summaryMd: seoha.summaryMd, voiceProfile: seoha.voiceProfile },
      },
    });
    expect(tabBRes.statusCode, tabBRes.body).toBe(200);
    const serverAfterB = tabBRes.json().entity as NarrativeEntity;

    // Tab A (stale at t0) edits summaryMd + voiceProfile.baselineMd -> 409 on summaryMd ONLY,
    // and server returns mergedFields.voiceProfile containing BOTH baselineMd and avoidanceMd
    const tabALocalCandidate = {
      slug: seoha.slug,
      kind: seoha.kind,
      name: seoha.name,
      aliases: [...seoha.aliases],
      summaryMd: 'A 탭 요약',
      sceneBriefMd: seoha.sceneBriefMd,
      canonDetailMd: seoha.canonDetailMd,
      voiceProfile: { baselineMd: 'A 탭 기본 말투' },
      projection: seoha.projection,
    };
    const initialDiff = diffEntityPatch(seoha, tabALocalCandidate);
    const tabAConflictRes = await app.inject({
      method: 'PATCH',
      url: `/api/content/${work.id}/narrative-entities/${seoha.id}`,
      payload: {
        ...initialDiff.patch,
        expectedUpdatedAt: seoha.updatedAt,
        baseFields: initialDiff.baseFields,
      },
    });
    expect(tabAConflictRes.statusCode).toBe(409);
    const conflictJson = tabAConflictRes.json();
    expect(conflictJson.code).toBe('NARRATIVE_GRAPH_CONFLICT');
    expect(conflictJson.params.conflictingFields).toEqual(['summaryMd']);
    expect(conflictJson.params.mergedFields?.voiceProfile).toEqual({
      baselineMd: 'A 탭 기본 말투',
      avoidanceMd: 'B 탭 피할 표현',
    });

    // Simulate EntityDetailPanel 409 handling -> resolving summaryMd -> re-saving against serverAfterB
    const parsedConflict = parseGraphConflictError<NarrativeEntity>(
      new ApiError('conflict', 409, conflictJson.code, conflictJson.params),
      'entity'
    );
    expect(parsedConflict).not.toBeNull();
    const mergedVoice = resolveEntityConflictVoiceProfile(
      seoha.voiceProfile,
      parsedConflict!.latest.voiceProfile,
      tabALocalCandidate.voiceProfile,
      parsedConflict!.mergedFields
    );
    expect(mergedVoice).toEqual({
      baselineMd: 'A 탭 기본 말투',
      avoidanceMd: 'B 탭 피할 표현',
    });

    const resolvedCandidate = {
      ...tabALocalCandidate,
      summaryMd: 'A + B 통합 요약',
      voiceProfile: mergedVoice,
    };
    const retryDiff = diffEntityPatch(parsedConflict!.latest, resolvedCandidate);
    const retryRes = await app.inject({
      method: 'PATCH',
      url: `/api/content/${work.id}/narrative-entities/${seoha.id}`,
      payload: {
        ...retryDiff.patch,
        expectedUpdatedAt: parsedConflict!.latest.updatedAt,
        baseFields: retryDiff.baseFields,
      },
    });
    expect(retryRes.statusCode, retryRes.body).toBe(200);
    const finalEntity = retryRes.json().entity as NarrativeEntity;
    expect(finalEntity.summaryMd).toBe('A + B 통합 요약');
    expect(finalEntity.voiceProfile).toEqual({
      baselineMd: 'A 탭 기본 말투',
      avoidanceMd: 'B 탭 피할 표현',
    });
    expect(serverAfterB.updatedAt).not.toBe(finalEntity.updatedAt);
  });

  test('#3 [P1] proposal dismiss (onlyIfProposed / onlyProposed=1) protects confirmed events while still allowing explicit confirmed deletion', async () => {
    const { app, store } = await makeApp();
    const { chat } = seedWorkAndChat(store);
    const s1 = completedSource(store, chat.id, '서하가 등대에서 종이를 주웠다.');

    const prop1 = store.narrativeLedger.appendEvent(chat.id, {
      sourceId: s1.id,
      kind: 'fact',
      op: 'assert',
      claimId: 'ext.fact.race',
      status: 'proposed',
      origin: 'extracted',
      payload: {
        kind: 'fact',
        factType: 'event',
        textMd: '서하가 종이를 주웠다.',
        evidenceQuote: '서하가 등대에서 종이를 주웠다.',
      },
    });
    const prop2 = store.narrativeLedger.appendEvent(chat.id, {
      sourceId: s1.id,
      kind: 'fact',
      op: 'assert',
      claimId: 'ext.fact.dismissible',
      status: 'proposed',
      origin: 'extracted',
      payload: {
        kind: 'fact',
        factType: 'event',
        textMd: '무시 가능한 제안',
        evidenceQuote: '서하가 등대에서 종이를 주웠다.',
      },
    });

    // Tab A confirms prop1
    const confirmRes = await app.inject({
      method: 'PATCH',
      url: `/api/chats/${chat.id}/narrative-ledger/events/${prop1.id}`,
      payload: { status: 'confirmed' },
    });
    expect(confirmRes.statusCode).toBe(200);
    expect(store.narrativeLedger.readReplayedState(chat.id, s1.id).state.facts).toHaveLength(1);

    // Tab B clicks [무시] with body onlyIfProposed: true -> MUST NOT delete confirmed event!
    const dismissBodyRes = await app.inject({
      method: 'DELETE',
      url: `/api/chats/${chat.id}/narrative-ledger/events/${prop1.id}`,
      payload: { onlyIfProposed: true },
    });
    expect(dismissBodyRes.statusCode).toBe(409);
    expect(dismissBodyRes.json().code).toBe('REVISION_CONFLICT');
    expect(store.narrativeLedger.readReplayedState(chat.id, s1.id).state.facts).toHaveLength(1);

    // Query parameter ?onlyProposed=1 also protects confirmed event!
    const dismissQueryRes = await app.inject({
      method: 'DELETE',
      url: `/api/chats/${chat.id}/narrative-ledger/events/${prop1.id}?onlyProposed=1`,
    });
    expect(dismissQueryRes.statusCode).toBe(409);
    expect(dismissQueryRes.json().code).toBe('REVISION_CONFLICT');
    expect(store.narrativeLedger.readReplayedState(chat.id, s1.id).state.facts).toHaveLength(1);

    // Still deletes genuinely proposed prop2 when onlyIfProposed: true
    const dismissProp2Res = await app.inject({
      method: 'DELETE',
      url: `/api/chats/${chat.id}/narrative-ledger/events/${prop2.id}`,
      payload: { onlyIfProposed: true },
    });
    expect(dismissProp2Res.statusCode).toBe(200);
    expect(dismissProp2Res.json()).toEqual({ deleted: true, id: prop2.id });

    // Explicit delete WITHOUT onlyIfProposed still deletes confirmed prop1
    const explicitDeleteRes = await app.inject({
      method: 'DELETE',
      url: `/api/chats/${chat.id}/narrative-ledger/events/${prop1.id}`,
    });
    expect(explicitDeleteRes.statusCode).toBe(200);
    expect(store.narrativeLedger.readReplayedState(chat.id, s1.id).state.facts).toHaveLength(0);
  });

  test('#4 [P1] manual extractNow joins identical in-flight auto extraction (1 call), aborts different scene and registers in inFlightByChat, and auto discards off-branch post-provider results', async () => {
    const store = makeStore();
    const { chat, harbor, lighthouse } = seedWorkAndChat(store);

    const gates: Array<ReturnType<typeof deferred<string>>> = [];
    const contextProvider = await loopbackProvider(async (_req, res) => {
      const gate = deferred<string>();
      gates.push(gate);
      const delta = await gate.promise;
      await writeSse(res, [
        { type: 'text_delta', delta },
        { type: 'usage', inputTokens: 50, outputTokens: 20, costUsd: null },
        { type: 'done', reason: 'stop' },
      ]);
    });
    providers.push(contextProvider);
    registerContextModel(store, contextProvider.endpoint);
    store.narrativeLedger.updateFrame(chat.id, { defaults: { autoExtract: true } });

    const pendingWork: Promise<void>[] = [];
    const controller = new AbortController();
    const runner = new NarrativeLedgerExtractorRunner(store, {
      signal: controller.signal,
      resolveCredential: () => undefined,
      track: (work) => {
        pendingWork.push(work);
      },
      publish: () => {},
      idleDebounceMs: 60_000,
    });

    try {
      // 4a. Auto + manual on SAME (chatId, sourceId, sourceHash) -> share 1 provider call!
      const s1 = completedSource(
        store,
        chat.id,
        '비 오는 저녁, 서하가 남쪽 부두에 도착했다. 젖은 외투에서 물방울이 떨어졌다.'
      );
      runner.onRunQueued(chat.id, s1.id, null);
      await waitFor(() => gates.length === 1);

      const manualJoinPromise = runner.extractNow(chat.id, { sourceId: s1.id });
      await new Promise((r) => setTimeout(r, 40));
      expect(contextProvider.requests).toHaveLength(1);

      gates[0]!.resolve(
        JSON.stringify({
          candidates: [
            {
              kind: 'fact',
              factType: 'location',
              locationId: harbor.id,
              textMd: '남쪽 부두로 이동했다.',
              evidenceQuote: '서하가 남쪽 부두에 도착했다.',
            },
          ],
        })
      );
      const joinedRes = await manualJoinPromise;
      await Promise.all(pendingWork.splice(0));
      expect(contextProvider.requests).toHaveLength(1);
      expect(joinedRes.status).toBe('extracted');
      expect(joinedRes.events).toHaveLength(1);

      // 4b. Manual on DIFFERENT scene aborts auto extraction & is itself abortable via onSceneUpdated
      const s2 = completedSource(
        store,
        chat.id,
        '안개가 짙어질 무렵 서하가 안개 등대로 이동했다. 낡은 계단이 삐걱거렸다.'
      );
      const s3 = completedSource(
        store,
        chat.id,
        '잠시 뒤 서하가 남쪽 부두 창고를 열었다. 녹슨 자물쇠가 바닥에 떨어졌다.'
      );
      runner.onRunQueued(chat.id, s2.id, null);
      await waitFor(() => gates.length === 2);

      const manualS3Promise = runner.extractNow(chat.id, { sourceId: s3.id });
      await waitFor(() => gates.length === 3);

      // Resolve aborted s2 gate — s2 must NOT persist anything because it was aborted!
      gates[1]!.resolve(
        JSON.stringify({
          candidates: [
            {
              kind: 'fact',
              factType: 'location',
              locationId: lighthouse.id,
              textMd: '안개 등대로 이동했다.',
              evidenceQuote: '서하가 안개 등대로 이동했다.',
            },
          ],
        })
      );

      // Now edit s3 mid-flight -> onSceneUpdated must abort the manual extraction registered in inFlightByChat!
      runner.onSceneUpdated(s3.id);
      gates[2]!.resolve(JSON.stringify({ candidates: [] }));
      await expect(manualS3Promise).rejects.toMatchObject({
        statusCode: 408,
        code: 'NARRATIVE_EXTRACT_CANCELLED',
      });
      await Promise.all(pendingWork.splice(0));
      expect(store.narrativeLedger.listSourceEvents(chat.id, s2.id)).toEqual([]);
      expect(store.narrativeLedger.listSourceEvents(chat.id, s3.id)).toEqual([]);

      // 4c. Auto extraction discards results if source is no longer in headRevision ancestry when provider finishes
      const sBranch = completedSource(
        store,
        chat.id,
        '새벽녘 서하가 안개 등대 꼭대기에 올랐다. 멀리서 뱃고동 소리가 들렸다.'
      );
      runner.onRunQueued(chat.id, sBranch.id, null);
      await waitFor(() => gates.length === 4);

      // Rewind chat head back to s1 so sBranch is no longer in headRevision ancestry!
      store.db.prepare('UPDATE chats SET head_revision=? WHERE id=?').run(s1.id, chat.id);
      gates[3]!.resolve(
        JSON.stringify({
          candidates: [
            {
              kind: 'fact',
              factType: 'location',
              locationId: lighthouse.id,
              textMd: '안개 등대 꼭대기 이동',
              evidenceQuote: '서하가 안개 등대 꼭대기에 올랐다.',
            },
          ],
        })
      );
      await Promise.all(pendingWork.splice(0));
      expect(store.narrativeLedger.listSourceEvents(chat.id, sBranch.id)).toEqual([]);
    } finally {
      for (const g of gates) g.resolve(JSON.stringify({ candidates: [] }));
      runner.close();
      controller.abort();
    }
  });

  test('#5 [P2] deleting an entity or epistemic prunes its ID from ALL resource_undo_entries snapshots even when current work no longer references it', () => {
    const store = makeStore();
    const { work, seoha, yujin, secret } = seedWorkAndChat(store);
    const currentWork = store.product.available('content', work.id) as NativeWorkContent;

    // Seed a valid image blob for the secret-gated visual asset
    const pngBytes = Buffer.from(
      '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
      'hex'
    );
    const imgHash = createHash('sha256').update(pngBytes).digest('hex');
    store.db
      .prepare('INSERT INTO image_blobs(hash,mime,bytes,byte_length) VALUES(?,?,?,?)')
      .run(imgHash, 'image/png', pngBytes, pngBytes.length);

    // Rev +1: add seoha to defaultCastIds and attach visual asset gated on secret
    const withRefs: NativeWorkContent = {
      ...currentWork,
      work: {
        ...currentWork.work,
        defaultCastIds: [seoha.id, yujin.id],
        images: [
          {
            id: 'secret_cg',
            title: '비밀 장면',
            description: '비밀 장면 설명',
            blobHash: imgHash,
            mime: 'image/png',
            allowedUse: 'inline',
          },
        ],
        visuals: {
          assets: {
            secret_cg: {
              role: 'cg',
              visibility: { kind: 'requires-secret', secretId: secret.id },
            },
          },
        },
      },
    };
    const rev2 = saveResource(store, {
      kind: 'content',
      id: work.id,
      expectedRevision: currentWork.revision,
      model: {
        format: NATIVE_WORK_FORMAT,
        kind: 'bot',
        title: withRefs.title,
        description: withRefs.description,
        work: withRefs.work,
      },
    }).saved as NativeWorkContent;

    // Rev 3: author removes seoha from defaultCastIds (pushes rev2 containing seoha.id onto undo stack)
    const rev3 = saveResource(store, {
      kind: 'content',
      id: work.id,
      expectedRevision: rev2.revision,
      model: {
        format: NATIVE_WORK_FORMAT,
        kind: 'bot',
        title: rev2.title,
        description: rev2.description,
        work: { ...rev2.work, defaultCastIds: [yujin.id] },
      },
    }).saved as NativeWorkContent;

    // Rev 4: author makes another unrelated edit (rev2 is now 2 levels deep in undo stack!)
    const rev4 = saveResource(store, {
      kind: 'content',
      id: work.id,
      expectedRevision: rev3.revision,
      model: {
        format: NATIVE_WORK_FORMAT,
        kind: 'bot',
        title: rev3.title,
        description: '설명 수정',
        work: { ...rev3.work, premiseMd: '수정된 전제' },
      },
    }).saved as NativeWorkContent;
    expect(rev4.work.defaultCastIds).toEqual([yujin.id]);

    // Delete seoha (current work already lacks seoha -> pruned.changed === false!) and delete secret
    const delEntityRes = deleteEntity(store, work.id, seoha.id);
    const delEpistemicRes = deleteEpistemic(store, work.id, secret.id);

    // Undo step 1 undoes deleteEpistemic (atomically restoring secret + secret_cg.visibility!)
    // Undo step 2 undoes deleteEntity (atomically restoring seoha to graph while preserving rev4 defaultCastIds!)
    const afterUndo1 = undoResource(store, 'content', work.id, delEpistemicRes.contentRevision)
      .saved as NativeWorkContent;
    expect(afterUndo1.work.defaultCastIds).toEqual([yujin.id]);
    expect(afterUndo1.work.visuals?.assets?.secret_cg?.visibility).toEqual({
      kind: 'requires-secret',
      secretId: secret.id,
    });
    expect(readNarrativeGraph(store.db, work.id).epistemics.some((ep) => ep.id === secret.id)).toBe(
      true
    );

    const afterUndo2 = undoResource(store, 'content', work.id, afterUndo1.revision)
      .saved as NativeWorkContent;
    expect(afterUndo2.work.defaultCastIds).toEqual([yujin.id]);
    expect(afterUndo2.work.defaultCastIds).not.toContain(seoha.id);
    expect(afterUndo2.work.visuals?.assets?.secret_cg?.visibility).toEqual({
      kind: 'requires-secret',
      secretId: secret.id,
    });
    expect(readNarrativeGraph(store.db, work.id).entities.some((e) => e.id === seoha.id)).toBe(
      true
    );
    expect(delEntityRes.deleted).toBe(true);
  });

  test('#6 [P2] unconfirmed proposed event does not flip hasNarrativeActivity() to true or create policyKey on legacy Risu chat', () => {
    const store = makeStore();
    const risuBot = store.product.content(fixtureBotInput('레거시 리수 봇', '평범한 리수 봇'));
    const chat = createFixtureChat(store, '레거시 리수 채팅', { botId: risuBot.id });
    const s1 = completedSource(store, chat.id, '첫 일반 장면');

    expect(store.narrativeLedger.hasNarrativeActivity(chat.id)).toBe(false);

    // Add a proposed (unconfirmed) MCP event
    const proposed = store.narrativeLedger.appendEvent(chat.id, {
      sourceId: s1.id,
      kind: 'fact',
      op: 'assert',
      claimId: 'mcp.proposed.1',
      status: 'proposed',
      origin: 'mcp',
      payload: { kind: 'fact', factType: 'event', textMd: '미확정 제안 사건' },
    });

    // Must remain FALSE so legacy Risu chat keeps zero-cost passthrough & compaction cache!
    expect(store.narrativeLedger.hasNarrativeActivity(chat.id)).toBe(false);
    const resolvedBeforeConfirm = resolveNarrativeContext(
      store,
      {
        chatId: chat.id,
        parentRevision: s1.id,
        settingsRevision: chat.settingsRevision,
        settings: chat.settings,
        request: '다음 장면',
        history: store.history(s1.id),
        resources: [],
      },
      { consumeDirection: false }
    );
    expect(resolvedBeforeConfirm).toBeUndefined();

    // Once confirmed, hasNarrativeActivity becomes true
    store.narrativeLedger.updateEvent(chat.id, proposed.id, { status: 'confirmed' });
    expect(store.narrativeLedger.hasNarrativeActivity(chat.id)).toBe(true);
  });

  test('#7 [P1] copied/restored normal scenes with transcriptImport or copied-messages are NOT misclassified as skipped-opening', async () => {
    let providerCalls = 0;
    const contextProvider = await loopbackProvider(async (_req, res) => {
      providerCalls++;
      await writeSse(res, [
        {
          type: 'text_delta',
          delta: JSON.stringify({
            candidates: [
              {
                kind: 'fact',
                factType: 'event',
                textMd: '서하가 등대 문을 열었다.',
                evidenceQuote: '서하가 등대 문을 활짝 열었다.',
              },
            ],
          }),
        },
        { type: 'usage', inputTokens: 40, outputTokens: 20, costUsd: null },
        { type: 'done', reason: 'stop' },
      ]);
    });
    providers.push(contextProvider);

    const { app, store } = await makeApp();
    const { chat } = seedWorkAndChat(store);
    registerContextModel(store, contextProvider.endpoint);
    const headers = { host: '127.0.0.1' };

    // Scene 0: root transcript import (parentRevision=null, index=0) -> skipped-opening
    const s0 = completedSource(store, chat.id, '서하가 등대 문을 활짝 열었다. (도입문)');
    const snap0 = JSON.parse(
      String(
        (
          store.db.prepare('SELECT snapshot FROM runs WHERE id=?').get(s0.runId) as {
            snapshot: string;
          }
        ).snapshot
      )
    );
    snap0.transcriptImport = { index: 0, storage: 'source-only-v1' };
    store.db.prepare('UPDATE runs SET snapshot=? WHERE id=?').run(JSON.stringify(snap0), s0.runId);

    // Scene 1: restored normal scene (parentRevision=s0.id, index=1) -> MUST extract!
    const s1 = completedSource(store, chat.id, '서하가 등대 문을 활짝 열었다. (복원 2장)');
    const snap1 = JSON.parse(
      String(
        (
          store.db.prepare('SELECT snapshot FROM runs WHERE id=?').get(s1.runId) as {
            snapshot: string;
          }
        ).snapshot
      )
    );
    snap1.transcriptImport = { index: 1, storage: 'source-only-v1' };
    store.db.prepare('UPDATE runs SET snapshot=? WHERE id=?').run(JSON.stringify(snap1), s1.runId);

    // Scene 2: copied normal scene with nativeRisuAuthored (no greeting: true) -> MUST extract!
    const s2 = completedSource(store, chat.id, '서하가 등대 문을 활짝 열었다. (복제 3장)');
    const snap2 = JSON.parse(
      String(
        (
          store.db.prepare('SELECT snapshot FROM runs WHERE id=?').get(s2.runId) as {
            snapshot: string;
          }
        ).snapshot
      )
    );
    snap2.transcriptImport = { index: 2, storage: 'source-only-v1' };
    snap2.nativeRisuAuthored = {
      version: 1,
      action: 'copied-messages',
      messages: [{ role: 'char', data: s2.text }],
    };
    store.db.prepare('UPDATE runs SET snapshot=? WHERE id=?').run(JSON.stringify(snap2), s2.runId);

    // Scene 3: genuine copied greeting (`nativeRisuAuthored.greeting === true`) -> skipped-opening
    const s3 = completedSource(store, chat.id, '서하가 등대 문을 활짝 열었다. (복제 인사말)');
    const snap3 = JSON.parse(
      String(
        (
          store.db.prepare('SELECT snapshot FROM runs WHERE id=?').get(s3.runId) as {
            snapshot: string;
          }
        ).snapshot
      )
    );
    snap3.nativeRisuAuthored = {
      version: 1,
      action: 'copied-opening',
      greeting: true,
      messages: [{ role: 'char', data: s3.text }],
    };
    store.db.prepare('UPDATE runs SET snapshot=? WHERE id=?').run(JSON.stringify(snap3), s3.runId);

    const r0 = await app.inject({
      method: 'POST',
      url: `/api/chats/${chat.id}/narrative-ledger/extract`,
      headers,
      payload: { sourceId: s0.id },
    });
    expect(r0.json().status).toBe('skipped-opening');
    expect(providerCalls).toBe(0);

    const r1 = await app.inject({
      method: 'POST',
      url: `/api/chats/${chat.id}/narrative-ledger/extract`,
      headers,
      payload: { sourceId: s1.id },
    });
    expect(r1.statusCode).toBe(200);
    expect(r1.json().status).toBe('extracted');
    expect(providerCalls).toBe(1);

    const r2 = await app.inject({
      method: 'POST',
      url: `/api/chats/${chat.id}/narrative-ledger/extract`,
      headers,
      payload: { sourceId: s2.id },
    });
    expect(r2.statusCode).toBe(200);
    expect(r2.json().status).not.toBe('skipped-opening');
    expect(providerCalls).toBe(2);

    const r3 = await app.inject({
      method: 'POST',
      url: `/api/chats/${chat.id}/narrative-ledger/extract`,
      headers,
      payload: { sourceId: s3.id },
    });
    expect(r3.json().status).toBe('skipped-opening');
    expect(providerCalls).toBe(2);
  });

  test('#8 [P2] rapid 2->3->4 progression queues intermediate scene without dropping it, and Story UI actions trigger onRunQueued', async () => {
    // 8a. Rapid 2 -> 3 -> 4 progression test
    const store = makeStore();
    const { chat } = seedWorkAndChat(store);

    const gates: Array<ReturnType<typeof deferred<string>>> = [];
    const seenSceneMarkers: string[] = [];
    const contextProvider = await loopbackProvider(async (req, res) => {
      const markerMatch = req.body.match(/SCENE_MARKER_\d/u);
      if (markerMatch) seenSceneMarkers.push(markerMatch[0]);
      const gate = deferred<string>();
      gates.push(gate);
      const delta = await gate.promise;
      await writeSse(res, [
        { type: 'text_delta', delta },
        { type: 'usage', inputTokens: 30, outputTokens: 10, costUsd: null },
        { type: 'done', reason: 'stop' },
      ]);
    });
    providers.push(contextProvider);
    registerContextModel(store, contextProvider.endpoint);
    store.narrativeLedger.updateFrame(chat.id, { defaults: { autoExtract: true } });

    const pendingWork: Promise<void>[] = [];
    const controller = new AbortController();
    const runner = new NarrativeLedgerExtractorRunner(store, {
      signal: controller.signal,
      resolveCredential: () => undefined,
      track: (work) => {
        pendingWork.push(work);
      },
      publish: () => {},
      idleDebounceMs: 60,
    });

    try {
      const s2 = completedSource(store, chat.id, '서하가 SCENE_MARKER_2 남쪽 부두에 도착했다.');
      runner.afterSource(s2.runId, s2.id);
      // Author moves to turn 3 -> starts extracting s2 immediately
      runner.onRunQueued(chat.id, s2.id, null);
      await waitFor(() => gates.length === 1);

      // While s2 is STILL in flight, s3 finishes and author quickly moves to turn 4!
      const s3 = completedSource(store, chat.id, '서하가 SCENE_MARKER_3 안개 등대로 올라갔다.');
      runner.afterSource(s3.runId, s3.id);
      runner.onRunQueued(chat.id, s3.id, null);

      // s4 finishes and its idle debounce fires while s2 is still in flight
      const s4 = completedSource(store, chat.id, '서하가 SCENE_MARKER_4 남쪽 부두로 돌아왔다.');
      runner.afterSource(s4.runId, s4.id);
      await new Promise((r) => setTimeout(r, 110));

      // Still at most 1 concurrent extraction!
      expect(gates).toHaveLength(1);

      // Release s2 -> queued s3 MUST start automatically!
      gates[0]!.resolve(JSON.stringify({ candidates: [] }));
      await waitFor(() => gates.length === 2);

      // Release s3 -> queued s4 MUST start automatically!
      gates[1]!.resolve(JSON.stringify({ candidates: [] }));
      await waitFor(() => gates.length === 3);

      gates[2]!.resolve(JSON.stringify({ candidates: [] }));
      await Promise.all(pendingWork.splice(0));

      expect(seenSceneMarkers).toEqual(['SCENE_MARKER_2', 'SCENE_MARKER_3', 'SCENE_MARKER_4']);
    } finally {
      for (const g of gates) g.resolve(JSON.stringify({ candidates: [] }));
      runner.close();
      controller.abort();
    }

    // 8b. Story UI action queues a run -> triggers narrativeExtractor.onRunQueued -> extracts parent scene!
    const mainProvider = await loopbackProvider(async (_req, res) => {
      await writeSse(res, [
        { type: 'text_delta', delta: '다음 장면 응답' },
        { type: 'done', reason: 'stop' },
      ]);
    });
    const storyUiContextProvider = await loopbackProvider(async (_req, res) => {
      await writeSse(res, [
        {
          type: 'text_delta',
          delta: JSON.stringify({
            candidates: [
              {
                kind: 'fact',
                factType: 'event',
                textMd: '서하가 등대 문을 두드렸다.',
                evidenceQuote: '서하가 등대 문을 세 번 두드렸다.',
              },
            ],
          }),
        },
        { type: 'done', reason: 'stop' },
      ]);
    });
    providers.push(mainProvider, storyUiContextProvider);

    const { app, store: appStore } = await makeApp({ narrativeExtractIdleDebounceMs: 60_000 });
    const { chat: uiChat } = seedWorkAndChat(appStore);
    registerContextModel(appStore, storyUiContextProvider.endpoint, mainProvider.endpoint);
    appStore.settings(uiChat.id, uiChat.settingsRevision, { ...uiChat.settings, storyUi: true });
    appStore.narrativeLedger.updateFrame(uiChat.id, { defaults: { autoExtract: true } });

    const compiledUi = normalizeStoryUiOutput(
      `서하가 등대 문을 세 번 두드렸다.\n\n<a2ui>\nroot = Column([\n  Button(Text("문을 연다"), action=Event("knock", {}))\n])\n</a2ui>`,
      undefined,
      { allowRegex: false }
    );
    const uiSegment = parseStoryUi(compiledUi).find((part) => part.kind === 'ui');
    if (!uiSegment || uiSegment.kind !== 'ui') throw new Error('expected compiled story-ui block');
    const uiSource = completedSource(appStore, uiChat.id, compiledUi);

    const actionRes = await app.inject({
      method: 'POST',
      url: `/api/chats/${uiChat.id}/story-ui/actions`,
      headers: { host: '127.0.0.1' },
      payload: {
        sourceRevision: uiSource.id,
        sourceHash: uiSource.hash,
        blockId: uiSegment.id,
        surfaceId: 'main',
        eventName: 'knock',
        context: {},
        mode: 'continue',
        idempotencyKey: 'story-ui-extract-trigger-1',
      },
    });
    expect(actionRes.statusCode, actionRes.body).toBe(200);
    // Despite 60s idle debounce, onRunQueued from storyUiRoutes triggers extraction immediately!
    await waitFor(() => storyUiContextProvider.requests.length >= 1);
    expect(storyUiContextProvider.requests[0]!.body).toContain('서하가 등대 문을 세 번 두드렸다.');
  });

  test('#9 [P1] readerDetail exposes hasNarrativeGraph for Risu bots with a graph and native works with legacy Risu modules attached', () => {
    const store = makeStore();

    // 9a. Legacy Risu bot WITHOUT narrative graph -> hasNarrativeGraph undefined
    const plainRisu = store.product.content(fixtureBotInput('일반 리수 봇', '설명'));
    const plainChat = createFixtureChat(store, '일반 리수 채팅', { botId: plainRisu.id });
    completedSource(store, plainChat.id, '일반 장면');
    const plainReader = readerDetail(store, plainChat.id, {});
    expect(plainReader.reader.isNativeWork).toBeUndefined();
    expect(plainReader.reader.hasNarrativeGraph).toBeUndefined();

    // 9b. Legacy Risu bot WITH narrative graph -> hasNarrativeGraph === true even without revealAuthorizations
    const graphRisu = store.product.content(fixtureBotInput('그래프 리수 봇', '설명'));
    createEntity(store, graphRisu.id, {
      slug: 'hero',
      kind: 'character',
      name: '서하',
      summaryMd: '주인공',
    });
    const graphRisuChat = createFixtureChat(store, '그래프 리수 채팅', { botId: graphRisu.id });
    completedSource(store, graphRisuChat.id, '서하가 부두에 도착했다.');
    const graphRisuReader = readerDetail(store, graphRisuChat.id, {});
    expect(graphRisuReader.reader.isNativeWork).toBeUndefined();
    expect(graphRisuReader.reader.hasNarrativeGraph).toBe(true);

    // 9c. Native work WITH a legacy Risu module attached -> isNativeWork undefined (isNativeWorkOnly=false), hasNarrativeGraph === true
    const nativeWork = store.product.content({
      format: NATIVE_WORK_FORMAT,
      kind: 'bot',
      title: '모듈 부착 네이티브 작품',
      description: '',
      work: createEmptyNativeWork('novel'),
    }) as NativeWorkContent;
    const baseModulePkg = nativeContent({}, { id: 'mod-legacy-1' }, 'module');
    const risuModule = store.product.content({
      kind: 'module',
      title: '레거시 리수 모듈',
      description: '',
      text: '',
      loading: 'pinned',
      relatedIds: [],
      package: {
        ...baseModulePkg,
        nativeRisu: {
          ...baseModulePkg.nativeRisu,
          module: {
            id: 'mod-legacy-1',
            name: '레거시 리수 모듈',
            regex: [
              { comment: 'test', in: 'foo', out: 'bar', type: 'editdisplay', ableFlag: false },
            ],
          },
        },
      },
    });
    const hybridChat = createFixtureChat(store, '모듈 부착 네이티브 채팅', {
      botId: nativeWork.id,
    });
    const hybridProf = store.product.profile(hybridChat.id);
    store.product.updateProfile(hybridChat.id, {
      expectedRevision: hybridProf.revision,
      packageAttachments: [
        ...(hybridProf.packageAttachments ?? []),
        { id: risuModule.id, revision: risuModule.revision, role: 'module' },
      ],
    });
    completedSource(store, hybridChat.id, '네이티브 작품 장면');
    const hybridReader = readerDetail(store, hybridChat.id, {});
    expect(hybridReader.reader.isNativeWork).toBeUndefined();
    expect(hybridReader.reader.hasNarrativeGraph).toBe(true);
  });

  test('#10 [P2] SceneLedgerStrip cross-syncs dismiss between $0 reveal chips and extracted epistemic chips', () => {
    const store = makeStore();
    const { work, chat, seoha, yujin, harbor, secret } = seedWorkAndChat(store);
    const s1 = completedSource(store, chat.id, '서하와 유진이 남쪽 부두에서 편지를 보았다.');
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
        evidenceQuote: '서하와 유진이 남쪽 부두에서 편지를 보았다.',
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
        evidenceQuote: '서하와 유진이 남쪽 부두에서 편지를 보았다.',
      },
    });

    const replayed = store.narrativeLedger.readReplayedState(chat.id, s1.id);
    const pairKey = `${secret.id}:${yujin.id}`;

    // Extracted epistemic strip item exposes epistemicPairKey for dismiss persistence
    const extractedItems = deriveExtractedProposalItems({
      sourceId: s1.id,
      entities: graph.entities,
      epistemics: graph.epistemics,
      proposedEvents: replayed.state.proposedEvents,
    });
    const epChip = extractedItems.find((item) => item.eventId === epProposal.id);
    expect(epChip?.epistemicPairKey).toBe(pairKey);

    // Direction A: $0 reveal chip dismissed (`pairKey` in dismissedKeys) -> hides BOTH reveal chip AND extracted epistemic chip!
    const afterRevealDismiss = deriveSceneLedgerStripItems({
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
      dismissedKeys: new Set([pairKey]),
    });
    expect(afterRevealDismiss.map((i) => i.key)).toEqual([`extracted:${locProposal.id}`]);

    // Direction B: extracted epistemic chip dismissed -> event deleted AND pairKey added to dismissedKeys -> $0 reveal chip does NOT reappear!
    store.narrativeLedger.deleteEvent(chat.id, epProposal.id, { onlyIfProposed: true });
    const replayedAfterDelete = store.narrativeLedger.readReplayedState(chat.id, s1.id);
    const afterExtractedDismiss = deriveSceneLedgerStripItems({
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
      ledgerEvents: replayedAfterDelete.events,
      replayedState: replayedAfterDelete.state,
      dismissedKeys: new Set([pairKey]),
    });
    expect(afterExtractedDismiss.map((i) => i.key)).toEqual([`extracted:${locProposal.id}`]);
  });

  test('#11 [P2] containsSecretTruthLeak catches 2~5 syllable Korean short secrets without false positives on unrelated compounds or stopwords', () => {
    const shortSecrets = [
      { epistemicId: 's1', truthMd: '백야', defaultRevealed: false },
      { epistemicId: 's2', truthMd: '독살당했다', defaultRevealed: false },
      { epistemicId: 's3', truthMd: '스파이다', defaultRevealed: false },
      { epistemicId: 's4', truthMd: 'spy', defaultRevealed: false },
      { epistemicId: 's5', truthMd: '그것', defaultRevealed: false }, // stopword
    ];

    // True leaks MUST be blocked
    expect(containsSecretTruthLeak('암호는 백야였다.', shortSecrets)).toBe(true);
    expect(containsSecretTruthLeak('백야가 시작되었다.', shortSecrets)).toBe(true);
    expect(containsSecretTruthLeak('암호가 백야라는 사실이 밝혀졌다.', shortSecrets)).toBe(true);
    expect(containsSecretTruthLeak('왕은 독살당했다.', shortSecrets)).toBe(true);
    expect(containsSecretTruthLeak('왕이 독살당했다는 증거가 나왔다.', shortSecrets)).toBe(true);
    expect(containsSecretTruthLeak('서하는 스파이다.', shortSecrets)).toBe(true);
    expect(containsSecretTruthLeak('그녀는 spy였다.', shortSecrets)).toBe(true);

    // Unrelated compounds & stopwords MUST NOT false-positive
    expect(containsSecretTruthLeak('백야행 열차를 타고 떠났다.', shortSecrets)).toBe(false);
    expect(containsSecretTruthLeak('display 화면을 바라보았다.', shortSecrets)).toBe(false);
    expect(containsSecretTruthLeak('그것은 평범한 열쇠였다.', shortSecrets)).toBe(false);
    expect(containsSecretTruthLeak('서하가 유진에게 창고 열쇠를 건넸다.', shortSecrets)).toBe(
      false
    );

    // End-to-end validator blocks leaked short secret in facts & strips it from perceivedMd
    const store = makeStore();
    const { work, chat, yujin } = seedWorkAndChat(store);
    const shortEp = createEpistemic(store, work.id, {
      slug: 'white-night',
      title: '암호명',
      truthMd: '백야',
      disclosurePolicy: 'strict',
      defaultRevealed: false,
    }).epistemic;
    const s1 = completedSource(store, chat.id, '유진이 암호 쪽지를 집어 들었다.');
    const graph = readNarrativeGraph(store.db, work.id);
    const replayed = store.narrativeLedger.readReplayedState(chat.id, s1.id);

    const validated = parseAndValidateExtractedCandidates(
      JSON.stringify({
        candidates: [
          {
            kind: 'fact',
            factType: 'event',
            textMd: '암호는 백야였다.',
            evidenceQuote: '유진이 암호 쪽지를 집어 들었다.',
          },
          {
            kind: 'epistemic',
            epistemicId: shortEp.id,
            holderEntityId: yujin.id,
            state: 'suspects',
            perceivedMd: '유진은 암호가 백야라고 의심한다.',
            evidenceQuote: '유진이 암호 쪽지를 집어 들었다.',
          },
        ],
      }),
      {
        sceneText: s1.text,
        entities: graph.entities.map((e) => ({
          id: e.id,
          slug: e.slug,
          kind: e.kind,
          name: e.name,
          aliases: e.aliases,
        })),
        epistemicHints: graph.epistemics.map((ep) => ({
          id: ep.id,
          slug: ep.slug,
          title: ep.title,
          defaultRevealed: ep.defaultRevealed,
          holders: ep.holders.map((h) => ({ holderEntityId: h.holderEntityId, state: h.state })),
        })),
        secretTruths: graph.epistemics.map((ep) => ({
          epistemicId: ep.id,
          truthMd: ep.truthMd,
          defaultRevealed: ep.defaultRevealed,
        })),
        replayedState: replayed.state,
      }
    );

    expect(validated.rejected).toEqual([{ index: 0, reason: 'spoiler-truth-leak' }]);
    expect(validated.sanitizedSpoilerCount).toBe(1);
    expect(validated.proposals).toHaveLength(1);
    expect(JSON.stringify(validated.proposals)).not.toContain('백야');
  });

  test('#12 [P2] stale proposed event does not block fresh re-extraction on edited scene and stale extracted duplicate is cleanly replaced', async () => {
    let responseQuote = '서하가 남쪽 부두에 도착했다.';
    const contextProvider = await loopbackProvider(async (_req, res) => {
      await writeSse(res, [
        {
          type: 'text_delta',
          delta: JSON.stringify({
            candidates: [
              {
                kind: 'fact',
                factType: 'location',
                locationId: targetHarborId,
                textMd: '남쪽 부두로 이동했다.',
                evidenceQuote: responseQuote,
              },
            ],
          }),
        },
        { type: 'usage', inputTokens: 40, outputTokens: 20, costUsd: null },
        { type: 'done', reason: 'stop' },
      ]);
    });
    providers.push(contextProvider);

    const { app, store } = await makeApp();
    const { chat, harbor } = seedWorkAndChat(store);
    const targetHarborId = harbor.id;
    registerContextModel(store, contextProvider.endpoint);
    const headers = { host: '127.0.0.1' };

    const s1 = completedSource(store, chat.id, '서하가 남쪽 부두에 도착했다.');

    // Initial extraction creates proposed ev1 with original hash & quote
    const firstRes = await app.inject({
      method: 'POST',
      url: `/api/chats/${chat.id}/narrative-ledger/extract`,
      headers,
      payload: { sourceId: s1.id },
    });
    expect(firstRes.statusCode).toBe(200);
    expect(firstRes.json().events).toHaveLength(1);
    const staleEventId = firstRes.json().events[0].id as string;

    // Edit scene -> ev1 becomes stale
    const updatedQuote = '비바람을 뚫고 서하가 마침내 남쪽 부두에 도착했다.';
    editSource(store, s1.id, { text: updatedQuote, expectedRevision: 0 });
    expect(
      store.narrativeLedger.readReplayedState(chat.id, s1.id).state.staleAuthorEventIds
    ).toContain(staleEventId);

    // Re-extract against edited scene -> MUST NOT discard as duplicate-proposed!
    responseQuote = updatedQuote;
    const secondRes = await app.inject({
      method: 'POST',
      url: `/api/chats/${chat.id}/narrative-ledger/extract`,
      headers,
      payload: { sourceId: s1.id },
    });
    expect(secondRes.statusCode).toBe(200);
    const secondBody = secondRes.json();
    expect(secondBody.status).toBe('extracted');
    expect(secondBody.duplicateCount).toBe(0);
    expect(secondBody.events).toHaveLength(1);
    const freshEventId = secondBody.events[0].id as string;
    expect(freshEventId).not.toBe(staleEventId);
    expect(secondBody.events[0].payload.evidenceQuote).toBe(updatedQuote);

    // Old stale extracted event was cleaned up; only the fresh proposal remains and confirms cleanly
    const sourceEvents = store.narrativeLedger.listSourceEvents(chat.id, s1.id);
    expect(sourceEvents.map((e) => e.id)).toEqual([freshEventId]);
    expect(
      store.narrativeLedger.readReplayedState(chat.id, s1.id).state.staleAuthorEventIds
    ).toEqual([]);

    const confirmFresh = await app.inject({
      method: 'PATCH',
      url: `/api/chats/${chat.id}/narrative-ledger/events/${freshEventId}`,
      headers,
      payload: { status: 'confirmed' },
    });
    expect(confirmFresh.statusCode).toBe(200);
  });
});
