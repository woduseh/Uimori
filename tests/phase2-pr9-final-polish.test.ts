import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { selectActiveCast } from '../core/cast-selection.js';
import { NATIVE_WORK_FORMAT, type NativeWorkContent } from '../core/content-model.js';
import { defaultCreativePolicy } from '../core/creative-policy.js';
import { buildCanonEntityIndex, renderNarrativeTurnFrame } from '../core/entity-projection.js';
import { replayNarrativeLedger } from '../core/narrative-ledger.js';
import {
  computeDurableCardPolicyHash,
  evaluateNarrativeVisibility,
  isStoryGuideCardEligible,
  resolveVisibleHistoryBasis,
  selectLatestEligibleStoryGuideCards,
} from '../core/narrative-visibility.js';
import { createEmptyNativeWork } from '../core/native-work.js';
import { buildMainInput } from '../core/provider.js';
import {
  normalizeStoryGuideCards,
  STORY_GUIDE_MAX_CARDS,
  type StoryGuideCharacterCard,
} from '../core/story-guide.js';
import { selectVoicesForCast } from '../core/voice-selection.js';
import { createApp } from '../server/app.js';
import { selectChatBranch } from '../server/chat/scene-tree.js';
import { buildSemanticHostContext } from '../server/execution/main-host-context.js';
import { freezeReservationSnapshot } from '../server/execution/reservation-snapshot.js';
import {
  createEntity,
  createEpistemic,
  readNarrativeGraph,
  upsertEpistemicHolder,
} from '../server/library/narrative-graph-store.js';
import { compileSnapshotPrompt } from '../server/library/prompt-snapshot.js';
import { modelWorkspace, updateModelWorkspace } from '../server/library/prompt-workspace.js';
import { prepareNativeRisuRun } from '../server/risu/risu-native-run.js';
import { contextDependencyKey } from '../server/story/context-dependency.js';
import { contextSourceRefs, withContextProjection } from '../server/story/context-planning.js';
import { resolveVisibleContextForChat } from '../server/story/narrative-context.js';
import { prepareStoryGuide } from '../server/story/story-guide-runtime.js';
import type { Store } from '../server/store.js';
import { completedSource, createTestStore } from './fixtures/story.js';

const dirs: string[] = [];
const stores: Store[] = [];
const apps: FastifyInstance[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const app of apps.splice(0)) await app.close();
  for (const store of stores.splice(0)) store.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function makeApp() {
  const dir = mkdtempSync(join(tmpdir(), 'uimori-pr9-app-'));
  dirs.push(dir);
  const app = await createApp({
    dbPath: join(dir, 'app.sqlite'),
    buildId: 'test',
    testMode: true,
    updateCheck: false,
  });
  await app.ready();
  apps.push(app);
  const store = (app as FastifyInstance & { store: Store }).store;
  const conn = store.product.connection({
    title: 'Test Fixture SSE',
    protocol: 'fixture-sse-v1',
    endpoint: 'http://127.0.0.1:41999/v1/stream',
    credentialRef: 'TEST_KEY',
    enabled: true,
  });
  const model = store.product.model({
    title: 'Test Main Model',
    connectionId: conn.id,
    modelId: 'fixture-pr9-model',
    maxOutputTokens: 1024,
    temperature: null,
    enabled: true,
  });
  const mw = modelWorkspace(store);
  updateModelWorkspace(store, {
    expectedRevision: mw.revision,
    routes: { ...mw.routes, main: { id: model.id } },
    translationPolicy: mw.translationPolicy,
  });
  return { app, store, dir };
}

function makeNativeWork(store: Store, title: string): NativeWorkContent {
  const work = createEmptyNativeWork('novel');
  work.premiseMd = '안개 항구에서 펼쳐지는 인물 중심 서사.';
  work.worldMd = '오래된 항구 서점과 구도심.';
  return store.product.content({
    format: NATIVE_WORK_FORMAT,
    kind: 'bot',
    title,
    description: title,
    work,
  }) as NativeWorkContent;
}

function mockFixtureCardSse(cards: Record<string, unknown>[]) {
  const text = JSON.stringify({ cards });
  return new Response(
    [
      { type: 'text_delta', delta: text },
      { type: 'usage', inputTokens: 10, outputTokens: 10, costUsd: 0 },
      { type: 'done', reason: 'stop' },
    ]
      .map((event) => `data: ${JSON.stringify(event)}\n\n`)
      .join(''),
    { status: 200, headers: { 'content-type': 'text/event-stream' } }
  );
}

function mockFixtureTextSse(text: string) {
  return new Response(
    [
      { type: 'text_delta', delta: text },
      { type: 'usage', inputTokens: 10, outputTokens: 10, costUsd: 0 },
      { type: 'done', reason: 'stop' },
    ]
      .map((event) => `data: ${JSON.stringify(event)}\n\n`)
      .join(''),
    { status: 200, headers: { 'content-type': 'text/event-stream' } }
  );
}

function buildFrozenGuideSnapshot(
  store: Store,
  chatId: string,
  request: string,
  options: { followCanon?: boolean; timeAnchor?: { sourceId: string; sourceHash: string } } = {}
) {
  const chat = store.chat(chatId);
  const profile = store.product.snapshot(chatId, 'main', chat.headRevision);
  const guide = store.storyGuide.get(chatId);
  const base = freezeReservationSnapshot(
    store,
    {
      chatId,
      parentRevision: chat.headRevision,
      settingsRevision: chat.settingsRevision,
      settings: chat.settings,
      request,
      history: store.history(chat.headRevision),
      resources: store.product.resources(chatId, profile),
      profile,
      ...(options.timeAnchor ? { turnDirection: { timeAnchor: options.timeAnchor } } : {}),
    },
    {
      purpose: 'preview-main',
      executionClock: () => ({ iso: '2026-12-17T06:00:00.000Z', unix: 1_797_487_200 }),
    }
  );
  return {
    ...base,
    storyGuide: {
      revision: guide.revision,
      config: {
        ...guide.config,
        enabled: true,
        work: '안개 항구',
        followCanon: options.followCanon ?? false,
        webSearch: false,
      },
      cards: guide.cards,
    },
  };
}

describe('PR 9 — Lia Max Final Polish (P1-1, P1-2, Polish #1/#2/#3)', () => {
  test('[P1-1] generating cards at Scene 5 and Scene 10 yields only 1 latest card per character in brief & existingCards, manual edit refreshes updatedAt, and >120 trim drops oldest cards first', async () => {
    const { app, store } = await makeApp();
    const work = makeNativeWork(store, '캐해 카드 중복 방지 작품');
    createEntity(store, work.id, {
      slug: 'harin',
      kind: 'character',
      name: '하린',
      summaryMd: '항구 서점 주인',
    });
    const chat = store.createChat('카드 재생성 중복 방지 채팅', { botId: work.id });

    // Seed an older manual/legacy card without basis (like pre-upgrade cards)
    store.storyGuide.saveCards(chat.id, [
      {
        id: 'card-legacy-harin',
        name: '하린',
        aliases: [],
        speechRegister: '예전 반말',
        catchphrases: [],
        relationships: 'LEGACY_PRE_UPGRADE_REL_0001',
        coreTraits: '업그레이드 전 무근거 카드',
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
    ]);

    // Advance to Scene 5 and generate 하린 card
    let scene5Id = '';
    for (let i = 1; i <= 5; i++) {
      const src = completedSource(store, chat.id, `장면 ${i}: 하린이 항구 서점을 지켰다.`);
      if (i === 5) scene5Id = src.id;
    }

    const capturedGenerateBodies: string[] = [];
    let currentGenPayload = [
      {
        name: '하린',
        aliases: ['서점 주인'],
        speechRegister: '차분한 존댓말 (5장)',
        catchphrases: ['어서 오세요'],
        relationships: 'SCENE5_REL_TOKEN_5555: 아직 낯선 손님 사이',
        coreTraits: '5장 기준 하린',
      },
    ];
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      capturedGenerateBodies.push(String(init?.body ?? ''));
      return mockFixtureCardSse(currentGenPayload);
    });

    const gen5 = await app.inject({
      method: 'POST',
      url: `/api/chats/${chat.id}/story-guide/cards/generate`,
      payload: { names: ['하린'] },
    });
    expect(gen5.statusCode).toBe(200);

    // Advance to Scene 10 and regenerate 하린 card
    let scene10Id = '';
    for (let i = 6; i <= 10; i++) {
      const src = completedSource(store, chat.id, `장면 ${i}: 하린과 깊은 신뢰를 쌓았다.`);
      if (i === 10) scene10Id = src.id;
    }

    currentGenPayload = [
      {
        name: '하린',
        aliases: ['서점 주인'],
        speechRegister: '다정한 반말 (10장)',
        catchphrases: ['오늘도 왔네'],
        relationships: 'SCENE10_REL_TOKEN_1010: 서로를 믿는 든든한 동료',
        coreTraits: '10장 기준 하린',
      },
    ];
    const gen10 = await app.inject({
      method: 'POST',
      url: `/api/chats/${chat.id}/story-guide/cards/generate`,
      payload: { names: ['하린'] },
    });
    expect(gen10.statusCode).toBe(200);

    // Trigger one more generation inspect to verify `existingCards` sent to model has ONLY Scene 10 card (no Scene 5 or legacy dup!)
    capturedGenerateBodies.length = 0;
    await app.inject({
      method: 'POST',
      url: `/api/chats/${chat.id}/story-guide/cards/generate`,
      payload: { names: ['하린'] },
    });
    expect(capturedGenerateBodies).toHaveLength(1);
    expect(capturedGenerateBodies[0]).toContain('SCENE10_REL_TOKEN_1010');
    expect(capturedGenerateBodies[0]).not.toContain('SCENE5_REL_TOKEN_5555');
    expect(capturedGenerateBodies[0]).not.toContain('LEGACY_PRE_UPGRADE_REL_0001');
    fetchSpy.mockRestore();

    // All three scoped cards remain stored for rewind safety, yet runtime brief MUST include ONLY 1 card (Scene 10)!
    expect(store.storyGuide.get(chat.id).cards.length).toBeGreaterThanOrEqual(3);

    const snap10 = buildFrozenGuideSnapshot(store, chat.id, '하린에게 인사를 건넨다.');
    let guideCalls = 0;
    const brief10 = await prepareStoryGuide(snap10, {
      signal: new AbortController().signal,
      authorize: (conn) => conn,
      onAttemptStart: () => {
        guideCalls++;
        return `a-${guideCalls}`;
      },
      onAttemptFinish: () => {},
    });
    expect(guideCalls).toBe(0);
    expect(brief10.cached).toBe(true);
    const briefText = brief10.brief?.text ?? '';
    expect(briefText.match(/^### /gmu)?.length).toBe(1);
    expect(briefText).toContain('SCENE10_REL_TOKEN_1010');
    expect(briefText).not.toContain('SCENE5_REL_TOKEN_5555');
    expect(briefText).not.toContain('LEGACY_PRE_UPGRADE_REL_0001');

    // Also verify guideRequest (`followCanon: true`) sends ONLY the single latest Scene 10 card in `cachedCharacterCards`!
    const capturedGuideWires: string[] = [];
    const guideFetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      capturedGuideWires.push(String(init?.body ?? ''));
      return mockFixtureTextSse('원작 가이드 응답');
    });
    const snap10FollowCanon = buildFrozenGuideSnapshot(store, chat.id, '하린에게 인사를 건넨다.', {
      followCanon: true,
    });
    const followCanonRes = await prepareStoryGuide(snap10FollowCanon, {
      signal: new AbortController().signal,
      authorize: (conn) => conn,
      onAttemptStart: () => 'guide-follow-canon-1',
      onAttemptFinish: () => {},
    });
    guideFetchSpy.mockRestore();
    expect(followCanonRes.error).toBeNull();
    expect(capturedGuideWires).toHaveLength(1);
    expect(capturedGuideWires[0]).toContain('SCENE10_REL_TOKEN_1010');
    expect(capturedGuideWires[0]).not.toContain('SCENE5_REL_TOKEN_5555');
    expect(capturedGuideWires[0]).not.toContain('LEGACY_PRE_UPGRADE_REL_0001');

    // Manual edit of the legacy/manual card refreshes updatedAt and immediately takes precedence over Scene 10!
    const storedBeforeEdit = store.storyGuide.get(chat.id).cards;
    const editedPayload = storedBeforeEdit.map((card) =>
      card.id === 'card-legacy-harin'
        ? { ...card, relationships: 'MANUAL_EDITED_REL_9999: 작가가 직접 다듬은 관계' }
        : card
    );
    const putRes = await app.inject({
      method: 'PUT',
      url: `/api/chats/${chat.id}/story-guide/cards`,
      payload: { cards: editedPayload },
    });
    expect(putRes.statusCode).toBe(200);
    const storedAfterEdit = store.storyGuide.get(chat.id).cards;
    const editedCard = storedAfterEdit.find((c) => c.id === 'card-legacy-harin')!;
    const scene10Card = storedAfterEdit.find((c) => c.basis?.sourceId === scene10Id)!;
    expect(Date.parse(editedCard.updatedAt)).toBeGreaterThan(Date.parse(scene10Card.updatedAt));

    const snapAfterManualEdit = buildFrozenGuideSnapshot(store, chat.id, '하린과 대화한다.');
    const briefAfterEdit = await prepareStoryGuide(snapAfterManualEdit, {
      signal: new AbortController().signal,
      authorize: (conn) => conn,
      onAttemptStart: () => 'unused',
      onAttemptFinish: () => {},
    });
    expect(briefAfterEdit.brief?.text.match(/^### /gmu)?.length).toBe(1);
    expect(briefAfterEdit.brief?.text).toContain('MANUAL_EDITED_REL_9999');
    expect(briefAfterEdit.brief?.text).not.toContain('SCENE10_REL_TOKEN_1010');

    // Rewinding to Scene 5 excludes Scene 10 card cleanly via basis!
    selectChatBranch(store, chat.id, {
      targetHeadRevision: scene5Id,
      expectedHeadRevision: scene10Id,
    });
    const vis5 = resolveVisibleContextForChat(store, chat.id, 'story-guide')!;
    const eligibleAt5 = selectLatestEligibleStoryGuideCards(
      storedBeforeEdit,
      vis5.policyHash,
      vis5.visible.history
    );
    expect(eligibleAt5).toHaveLength(1);
    expect(eligibleAt5[0]!.relationships).toContain('SCENE5_REL_TOKEN_5555');

    // >120 cards trimming drops the OLDEST cards first so newly created cards are never truncated!
    const manyCards: StoryGuideCharacterCard[] = [];
    for (let i = 0; i < STORY_GUIDE_MAX_CARDS + 5; i++) {
      manyCards.push({
        id: `c-${i}`,
        name: `인물-${i}`,
        aliases: [],
        speechRegister: '존댓말',
        catchphrases: [],
        relationships: '',
        coreTraits: '',
        updatedAt: new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString(),
      });
    }
    const trimmed = normalizeStoryGuideCards(manyCards);
    expect(trimmed).toHaveLength(STORY_GUIDE_MAX_CARDS);
    // Oldest 5 (c-0..c-4) dropped; newest 5 (c-120..c-124) preserved!
    expect(trimmed.some((c) => c.id === 'c-0')).toBe(false);
    expect(trimmed.some((c) => c.id === 'c-4')).toBe(false);
    expect(trimmed.some((c) => c.id === 'c-5')).toBe(true);
    expect(trimmed.some((c) => c.id === `c-${STORY_GUIDE_MAX_CARDS + 4}`)).toBe(true);
  });

  test('[P1-2] committing a flashback (auto-omitted) preserves manual & generated Story Guide cards on next present-day turn with 0 guide calls, and works without secrets omit cardPolicyHash', async () => {
    const { store } = await makeApp();

    // (A) Work WITH secrets: manual + Scene 2 generated cards survive Scene 3 flashback commit (auto-omitted) with 0 guide calls!
    const secretWork = makeNativeWork(store, '비밀 있는 회상 카드 유지 작품');
    const seoha = createEntity(store, secretWork.id, {
      slug: 'seoha',
      kind: 'character',
      name: '서하',
      summaryMd: '서점 주인',
    }).entity;
    const yujin = createEntity(store, secretWork.id, {
      slug: 'yujin',
      kind: 'character',
      name: '유진',
      summaryMd: '대학생',
    }).entity;
    const secret = createEpistemic(store, secretWork.id, {
      slug: 'key-secret',
      title: '열쇠 비밀',
      truthMd: '서하가 지하실 열쇠를 숨겼다.',
      disclosurePolicy: 'strict',
    }).epistemic;
    upsertEpistemicHolder(store, secretWork.id, secret.id, seoha.id, { state: 'knows' });
    upsertEpistemicHolder(store, secretWork.id, secret.id, yujin.id, { state: 'unaware' });

    const chat = store.createChat('회상 후 카드 유지 채팅', { botId: secretWork.id });
    store.narrativeLedger.updateFrame(chat.id, {
      defaults: {
        defaultPerspective: { person: 'third', distance: 'limited', focalEntityId: yujin.id },
      },
    });
    const s1 = completedSource(store, chat.id, '장면 1: 서하와 유진이 차를 마셨다.');
    const s2 = completedSource(store, chat.id, '장면 2: 유진이 서하에게 안부를 물었다.');

    const visS2 = resolveVisibleContextForChat(store, chat.id, 'story-guide')!;
    expect(visS2.policyHash).toBeTruthy();
    const basisS2 = resolveVisibleHistoryBasis(visS2.visible.history)!;
    // computeDurableCardPolicyHash ignores nonVerbatim scenes
    expect(computeDurableCardPolicyHash(visS2.visible.policyKey)).toBe(visS2.visible.policyKey);

    store.storyGuide.saveCards(chat.id, [
      {
        id: 'card-manual-seoha',
        name: '서하',
        aliases: [],
        speechRegister: '차분한 존댓말 (수동)',
        catchphrases: [],
        relationships: 'MANUAL_SEOHA_SURVIVES_FLASHBACK',
        coreTraits: '수동 저장 서하 카드',
        updatedAt: '2026-12-16T01:00:00.000Z',
        policyHash: visS2.policyHash,
      },
      {
        id: 'card-gen-yujin',
        name: '유진',
        aliases: [],
        speechRegister: '밝은 반말 (생성)',
        catchphrases: [],
        relationships: 'GENERATED_YUJIN_SURVIVES_FLASHBACK',
        coreTraits: '2장 생성 유진 카드',
        updatedAt: '2026-12-16T02:00:00.000Z',
        policyHash: visS2.policyHash,
        basis: basisS2,
      },
    ]);

    // Commit Scene 3 as a flashback anchored to Scene 1 -> auto-omitted in sceneOverrides!
    store.narrativeLedger.updateFrame(chat.id, {
      direction: { timeAnchor: { sourceId: s1.id, sourceHash: s1.hash } },
    });
    const fbProfile = store.product.snapshot(chat.id, 'main', s2.id);
    const { run: fbRun } = store.transaction(() =>
      store.createRunInTransaction(
        chat.id,
        {
          request: '회상 장면 쓰기',
          expectedRevision: s2.id,
          expectedSettingsRevision: chat.settingsRevision,
          expectedProfileRevision: fbProfile.revision,
          idempotencyKey: 'pr9-fb-run',
        },
        (current) => ({
          chatId: chat.id,
          parentRevision: s2.id,
          settingsRevision: current.settingsRevision,
          settings: current.settings,
          request: '회상 장면 쓰기',
          history: store.history(s2.id),
          resources: store.product.resources(chat.id, fbProfile),
          profile: fbProfile,
        })
      )
    );
    store.startRun(fbRun.id);
    const s3 = store.completeRun(fbRun.id, '회상 장면 3: 그날 오후의 기억.', {
      modelCalls: 1,
      inputTokens: 10,
      outputTokens: 10,
      costUsd: 0,
    });
    expect(store.narrativeLedger.readFrame(chat.id).defaults.sceneOverrides?.[s3.id]).toEqual({
      kind: 'omitted',
    });

    // Scene 4 (present-day): BOTH manual & Scene 2 generated cards MUST stay active with 0 guide model calls!
    const snap4 = buildFrozenGuideSnapshot(store, chat.id, '현재로 돌아와 서하와 유진이 마주한다.');
    let guideCalls = 0;
    const guideRes4 = await prepareStoryGuide(snap4, {
      signal: new AbortController().signal,
      authorize: (conn) => conn,
      onAttemptStart: () => {
        guideCalls++;
        return `g-${guideCalls}`;
      },
      onAttemptFinish: () => {},
    });
    expect(guideCalls).toBe(0);
    expect(guideRes4.cached).toBe(true);
    expect(guideRes4.usage.modelCalls).toBe(0);
    expect(guideRes4.brief?.text).toContain('MANUAL_SEOHA_SURVIVES_FLASHBACK');
    expect(guideRes4.brief?.text).toContain('GENERATED_YUJIN_SURVIVES_FLASHBACK');

    // Safety check: if Scene 2 itself (which yujin's generated card basis covers!) is later restricted,
    // yujin's generated card IS STILL rejected via basis.historyDigest!
    store.narrativeLedger.updateFrame(chat.id, {
      defaults: {
        defaultPerspective: { person: 'third', distance: 'limited', focalEntityId: yujin.id },
        sceneOverrides: {
          [s3.id]: { kind: 'omitted' },
          [s2.id]: { kind: 'restricted', visibleText: '축약된 장면 2' },
        },
      },
    });
    const visRestricted = resolveVisibleContextForChat(store, chat.id, 'story-guide')!;
    const yujinCard = store.storyGuide.get(chat.id).cards.find((c) => c.id === 'card-gen-yujin')!;
    expect(
      isStoryGuideCardEligible(yujinCard, visRestricted.policyHash, visRestricted.visible.history)
    ).toBe(false);

    // (B) Work WITHOUT secrets: cardPolicyHash is omitted (undefined), so hash-less existing manual cards
    // stay active when first adopting POV/public ledger facts!
    const plainWork = makeNativeWork(store, '비밀 없는 일반 작품');
    const minjae = createEntity(store, plainWork.id, {
      slug: 'minjae',
      kind: 'character',
      name: '민재',
      summaryMd: '항구 안내인',
    }).entity;
    const plainChat = store.createChat('무비밀 무해시 카드 유지', { botId: plainWork.id });
    const p1 = completedSource(store, plainChat.id, '민재가 항구에서 배를 기다렸다.');
    // Pre-existing hash-less manual card
    store.storyGuide.saveCards(plainChat.id, [
      {
        id: 'card-hashless-minjae',
        name: '민재',
        aliases: [],
        speechRegister: '시원시원한 사투리',
        catchphrases: [],
        relationships: 'HASHLESS_LEGACY_CARD_ACTIVE',
        coreTraits: '비밀 없는 작품의 무해시 수동 카드',
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
    ]);
    // User turns on POV and adds a public ledger fact
    store.narrativeLedger.updateFrame(plainChat.id, {
      defaults: {
        defaultPerspective: { person: 'third', distance: 'limited', focalEntityId: minjae.id },
      },
    });
    store.narrativeLedger.appendEvent(plainChat.id, {
      sourceId: p1.id,
      kind: 'fact',
      op: 'assert',
      payload: { kind: 'fact', factType: 'event', textMd: '민재가 우산을 챙겼다.' },
    });

    const plainVis = resolveVisibleContextForChat(store, plainChat.id, 'story-guide')!;
    expect(plainVis.policyHash).toBeUndefined();

    const plainSnap = buildFrozenGuideSnapshot(store, plainChat.id, '민재가 인사를 건넨다.');
    expect(plainSnap.narrative?.storyGuidePolicyKey).toBeUndefined();
    let plainGuideCalls = 0;
    const plainGuideRes = await prepareStoryGuide(plainSnap, {
      signal: new AbortController().signal,
      authorize: (conn) => conn,
      onAttemptStart: () => {
        plainGuideCalls++;
        return `p-${plainGuideCalls}`;
      },
      onAttemptFinish: () => {},
    });
    expect(plainGuideCalls).toBe(0);
    expect(plainGuideRes.cached).toBe(true);
    expect(plainGuideRes.brief?.cardPolicyHash).toBeUndefined();
    expect(plainGuideRes.brief?.text).toContain('HASHLESS_LEGACY_CARD_ACTIVE');
  });

  test('[Polish #1] avoidanceMd is prefixed with 피하는 표현: and never double-prefixed', () => {
    const store = createTestStore();
    stores.push(store);
    const work = makeNativeWork(store, '말투 피하는 표현 라벨 작품');
    const a = createEntity(store, work.id, {
      slug: 'a',
      kind: 'character',
      name: '서하',
      summaryMd: '정중한 서점 주인',
      voiceProfile: {
        baselineMd: '차분하고 정중한 존댓말.',
        avoidanceMd: '비속어, 과한 감탄',
      },
    }).entity;
    const b = createEntity(store, work.id, {
      slug: 'b',
      kind: 'character',
      name: '유진',
      summaryMd: '이미 라벨을 적은 인물',
      voiceProfile: {
        baselineMd: '담백한 반말.',
        avoidanceMd: '피하는 표현: 과장된 존칭',
      },
    }).entity;
    const c = createEntity(store, work.id, {
      slug: 'c',
      kind: 'character',
      name: '민재',
      summaryMd: '목록형 피하는 표현',
      voiceProfile: {
        baselineMd: '짧은 문장.',
        avoidanceMd: '- 유행어\n- 과도한 말줄임표',
      },
    }).entity;

    const graph = readNarrativeGraph(store.db, work.id);
    const visible = evaluateNarrativeVisibility(
      graph,
      replayNarrativeLedger({ epistemics: [] }, [], []),
      {
        focalEntityId: a.id,
        audience: 'writer',
        narration: 'limited',
        epistemicMode: 'strict',
        authorizedSecretIds: [],
        branchHead: null,
      },
      []
    );
    const policy = defaultCreativePolicy('novel');
    const castResult = selectActiveCast(visible, {
      request: '서하, 유진, 민재가 한자리에 모였다.',
      history: [],
      direction: { includeIds: [a.id, b.id, c.id] },
      autoInfer: true,
    });
    const voices = selectVoicesForCast(visible, castResult.cast, {
      policy,
      request: '서하, 유진, 민재가 한자리에 모였다.',
    });
    const { turnFrameMd } = renderNarrativeTurnFrame(visible, castResult, voices, policy, work.id);

    expect(turnFrameMd).toContain('피하는 표현: 비속어, 과한 감탄');
    expect(turnFrameMd).toContain('피하는 표현: 과장된 존칭');
    expect(turnFrameMd).not.toContain('피하는 표현: 피하는 표현:');
    expect(turnFrameMd).toContain('피하는 표현:\n- 유행어\n- 과도한 말줄임표');
  });

  test('[Polish #2] volatile catalog deduplicates ONLY exact entity IDs rendered inside <entity_index> so overflow secondary entities stay visible in catalog', async () => {
    const { store } = await makeApp();
    const work = makeNativeWork(store, '대규모 조연 카탈로그 보존 작품');

    const createdIds: string[] = [];
    for (let i = 1; i <= 500; i++) {
      const entity = createEntity(store, work.id, {
        slug: `npc-${String(i).padStart(3, '0')}`,
        kind: 'character',
        name: `조연인물${String(i).padStart(3, '0')}`,
        summaryMd: `항구 구도심 ${i}번 구역에서 오랜 세월 기록과 물자를 관리하며 상인들과 교류하는 현장 담당자.`,
        canonDetailMd: `조연인물${i}의 상세 배경 설정 문서.`,
        sortOrder: i,
      }).entity;
      createdIds.push(entity.id);
    }

    const chat = store.createChat('대규모 색인 테스트', { botId: work.id });
    const s1 = completedSource(store, chat.id, '항구에 안개가 깔렸다.');
    const profile = store.product.snapshot(chat.id, 'main', s1.id);
    let snap = freezeReservationSnapshot(
      store,
      {
        chatId: chat.id,
        parentRevision: s1.id,
        settingsRevision: chat.settingsRevision,
        settings: chat.settings,
        request: '항구 풍경을 살핀다.',
        history: store.history(s1.id),
        resources: store.product.resources(chat.id, profile),
        profile,
      },
      {
        purpose: 'preview-main',
        executionClock: () => ({ iso: '2026-12-17T06:00:00.000Z', unix: 1_797_487_200 }),
      }
    );
    snap = await prepareNativeRisuRun(snap, { preview: true });
    snap = compileSnapshotPrompt(snap);

    const indexedResourceIds = snap.narrative?.indexedEntityResourceIds ?? [];
    expect(indexedResourceIds.length).toBeGreaterThan(0);
    expect(indexedResourceIds.length).toBeLessThan(createdIds.length);

    // Cross-check buildCanonEntityIndex matches indexedEntityResourceIds 1:1
    const directIndex = buildCanonEntityIndex(
      evaluateNarrativeVisibility(
        readNarrativeGraph(store.db, work.id),
        replayNarrativeLedger({ epistemics: [] }, [], []),
        {
          audience: 'writer',
          narration: 'limited',
          epistemicMode: 'strict',
          authorizedSecretIds: [],
          branchHead: s1.id,
        },
        store.history(s1.id)
      )
    );
    expect(directIndex.indexedEntityIds.map((id) => `entity:${work.id}:${id}`)).toEqual(
      indexedResourceIds
    );

    const indexedSet = new Set(indexedResourceIds);
    const firstIndexedResId = indexedResourceIds[0]!;
    const overflowEntityId = createdIds.find((id) => !indexedSet.has(`entity:${work.id}:${id}`))!;
    const overflowResId = `entity:${work.id}:${overflowEntityId}`;
    expect(snap.narrative!.canonEntityIndexMd).not.toContain(
      `조연인물${String(createdIds.indexOf(overflowEntityId) + 1).padStart(3, '0')}`
    );

    // 1) Writer MainInput catalog excludes indexed entities but KEEPS overflow secondary entities!
    const writerInput = buildMainInput(snap, [], undefined, { delivery: 'writer' });
    expect(writerInput.catalog.some((item) => item.id === firstIndexedResId)).toBe(false);
    expect(writerInput.catalog.some((item) => item.id === overflowResId)).toBe(true);

    // 2) Semantic Host dynamicHost.catalog ALSO preserves overflow secondary entities while excluding indexed ones!
    const host = buildSemanticHostContext(snap, writerInput, { hasCanonEntityIndex: true });
    const hostCatalog = (host.dynamicHost?.catalog as { id: string }[] | undefined) ?? [];
    expect(hostCatalog.some((item) => item.id === firstIndexedResId)).toBe(false);
    expect(hostCatalog.some((item) => item.id === overflowResId)).toBe(true);

    // 3) Story Guide direct delivery still retains indexed entities too!
    const guideInput = buildMainInput(snap, [], undefined, {
      delivery: 'direct',
      narrativeAudience: 'story-guide',
      excludeIndexedEntityCatalog: false,
    });
    expect(guideInput.catalog.some((item) => item.id === firstIndexedResId)).toBe(true);
  });

  test('[Cache Hygiene] 38-entity medium-large work fits entirely inside cached <entity_index> without leaking entity catalog into volatile host-dynamic', async () => {
    const { store } = await makeApp();
    const work = makeNativeWork(store, '동아리 38인 작품');

    for (let i = 1; i <= 38; i++) {
      createEntity(store, work.id, {
        slug: `member-${String(i).padStart(2, '0')}`,
        kind: i <= 33 ? 'character' : 'location',
        name: `부원${String(i).padStart(2, '0')} (Member ${i}) · "별명${i}"`,
        aliases: [`부원${i}`, `별명${i}`, `선배${i}`, `Member${i}`, `닉네임${i}`],
        summaryMd: `청남대학교 만화경 동아리 ${i}번 부원. 평소에는 차분하게 원고를 그리지만 마감 전날이면 누구보다 빠르게 톤을 붙이고 배경을 정리하며 동아리방 분위기를 살리는 핵심 멤버로 알려져 있다. 주변 부원들과의 호흡이 좋고 세심한 관찰력을 지녔다.`,
        canonDetailMd: `부원${i}의 상세 설정 문서.`,
        sortOrder: i,
      });
    }

    const chat = store.createChat('38인 동아리 테스트', { botId: work.id });
    const s1 = completedSource(store, chat.id, '동아리방 문이 열렸다.');
    const profile = store.product.snapshot(chat.id, 'main', s1.id);
    let snap = freezeReservationSnapshot(
      store,
      {
        chatId: chat.id,
        parentRevision: s1.id,
        settingsRevision: chat.settingsRevision,
        settings: chat.settings,
        request: '동아리방을 둘러본다.',
        history: store.history(s1.id),
        resources: store.product.resources(chat.id, profile),
        profile,
      },
      {
        purpose: 'preview-main',
        executionClock: () => ({ iso: '2026-12-17T06:00:00.000Z', unix: 1_797_487_200 }),
      }
    );
    snap = await prepareNativeRisuRun(snap, { preview: true });
    snap = compileSnapshotPrompt(snap);

    const indexedResourceIds = snap.narrative?.indexedEntityResourceIds ?? [];
    expect(indexedResourceIds).toHaveLength(38);
    expect(snap.narrative!.canonEntityIndexMd).not.toContain('knowledge.search로 조회 가능');

    const writerInput = buildMainInput(snap, [], undefined, { delivery: 'writer' });
    const host = buildSemanticHostContext(snap, writerInput, { hasCanonEntityIndex: true });
    const hostCatalog = (host.dynamicHost?.catalog as { id: string }[] | undefined) ?? [];
    expect(hostCatalog.filter((item) => item.id.startsWith(`entity:${work.id}:`))).toEqual([]);
  });

  test('[Polish #3] timeAnchor stays in visibilityKey & compaction guard while durable policyKey keeps manual speech cards active in flashbacks without leaking Scene 2 secrets or Scene 2 generated cards', async () => {
    const { store } = await makeApp();

    // (1) Work WITHOUT secrets: manual speech card stays active during flashback; Scene 2 generated card
    //     is excluded via basis; present-day compaction checkpoint covering [s1] is NOT reused in flashback!
    const plainWork = makeNativeWork(store, '회상 중 수동 말투 카드 유지 작품');
    createEntity(store, plainWork.id, {
      slug: 'seoha',
      kind: 'character',
      name: '서하',
      summaryMd: '서점 주인',
    });
    const plainChat = store.createChat('회상 수동 카드 채팅', { botId: plainWork.id });
    const p1 = completedSource(store, plainChat.id, '1장: 서하가 차를 내어주었다.');
    const p2 = completedSource(store, plainChat.id, '2장: 서하가 편지를 보냈다.');
    const visP2 = resolveVisibleContextForChat(store, plainChat.id, 'story-guide')!;
    const basisP2 = resolveVisibleHistoryBasis(visP2.visible.history)!;
    store.storyGuide.saveCards(plainChat.id, [
      {
        id: 'card-manual-speech',
        name: '서하',
        aliases: [],
        speechRegister: 'MANUAL_SPEECH_ACTIVE_IN_FLASHBACK: 차분한 존댓말',
        catchphrases: [],
        relationships: '서점 주인',
        coreTraits: '수동 말투 카드',
        updatedAt: '2026-12-16T01:00:00.000Z',
      },
      {
        id: 'card-scene2-gen',
        name: '서하',
        aliases: [],
        speechRegister: 'SCENE2_GEN_BLOCKED_IN_FLASHBACK',
        catchphrases: [],
        relationships: '2장 이후 관계',
        coreTraits: '2장 생성 카드',
        updatedAt: '2026-12-16T02:00:00.000Z',
        basis: basisP2,
      },
    ]);

    // Publish a present-day compaction checkpoint covering ONLY [p1] (length 1 == flashback history length!)
    const presentSnap = buildFrozenGuideSnapshot(store, plainChat.id, '현재 장면');
    const preparedPresent = store.context.prepareRun(presentSnap);
    const p1Ref = contextSourceRefs(preparedPresent).slice(0, 1);
    store.context.publishPrepared(
      {
        ...preparedPresent,
        contextPlan: {
          ...preparedPresent.contextPlan!,
          status: 'ready',
          dependencyKey: contextDependencyKey(preparedPresent, { compactedCount: 1 }),
          estimatedInputTokens: 100,
          compacted: p1Ref,
          recentSourceRevisions: [p2.id],
          summary: 'PRESENT_DAY_SUMMARY_MUST_NOT_REUSE_IN_FLASHBACK',
        },
      },
      { origin: 'manual' }
    );

    // Flashback anchored to Scene 1
    const fbSnap = buildFrozenGuideSnapshot(store, plainChat.id, '회상 속 서하와 대화한다.', {
      timeAnchor: { sourceId: p1.id, sourceHash: p1.hash },
    });
    expect(fbSnap.narrative!.visibilityKey).not.toBe(presentSnap.narrative!.visibilityKey);
    expect(fbSnap.narrative!.policyKey).toBe(presentSnap.narrative!.policyKey);
    // Compaction guard: present-day checkpoint covering [p1] MUST NOT be reused in flashback!
    expect(store.context.previous(store.context.prepareRun(fbSnap))).toBeUndefined();

    // Story Guide in flashback: manual speech card stays active (0 model calls!), Scene 2 generated card blocked!
    let fbGuideCalls = 0;
    const fbGuide = await prepareStoryGuide(fbSnap, {
      signal: new AbortController().signal,
      authorize: (conn) => conn,
      onAttemptStart: () => {
        fbGuideCalls++;
        return `fb-${fbGuideCalls}`;
      },
      onAttemptFinish: () => {},
    });
    expect(fbGuideCalls).toBe(0);
    expect(fbGuide.cached).toBe(true);
    expect(fbGuide.brief?.text).toContain('MANUAL_SPEECH_ACTIVE_IN_FLASHBACK');
    expect(fbGuide.brief?.text).not.toContain('SCENE2_GEN_BLOCKED_IN_FLASHBACK');

    // (2) Work WITH a secret learned at Scene 2: Scene 2 manual card (stamped with Scene 2 policyKey)
    //     MUST STILL be rejected during Scene 1 flashback (zero secret leak!), while a Scene 1 manual card
    //     (before the secret was known) stays active in Scene 1 flashback!
    const secretWork = makeNativeWork(store, '회상 비밀 격리 검증 작품');
    const yujin = createEntity(store, secretWork.id, {
      slug: 'yujin',
      kind: 'character',
      name: '유진',
      summaryMd: '초점 인물',
    }).entity;
    const secret = createEpistemic(store, secretWork.id, {
      slug: 's2-secret',
      title: '2장 비밀',
      truthMd: 'CANARY_SCENE2_SECRET_NEVER_IN_FLASHBACK',
      disclosurePolicy: 'strict',
    }).epistemic;
    upsertEpistemicHolder(store, secretWork.id, secret.id, yujin.id, { state: 'unaware' });

    const secretChat = store.createChat('회상 비밀 카드 격리 채팅', { botId: secretWork.id });
    store.narrativeLedger.updateFrame(secretChat.id, {
      defaults: {
        defaultPerspective: { person: 'third', distance: 'limited', focalEntityId: yujin.id },
      },
    });
    const s1 = completedSource(store, secretChat.id, '1장: 아직 비밀을 모르는 유진.');
    const visS1 = resolveVisibleContextForChat(store, secretChat.id, 'story-guide')!;

    const s2 = completedSource(store, secretChat.id, '2장: 유진이 비밀을 알게 되었다.');
    store.narrativeLedger.appendEvent(secretChat.id, {
      sourceId: s2.id,
      kind: 'epistemic',
      op: 'assert',
      payload: {
        kind: 'epistemic',
        epistemicId: secret.id,
        holderEntityId: yujin.id,
        state: 'knows',
      },
    });
    const visS2 = resolveVisibleContextForChat(store, secretChat.id, 'story-guide')!;
    expect(visS2.policyHash).toBeTruthy();
    expect(visS2.policyHash).not.toBe(visS1.policyHash);

    store.storyGuide.saveCards(secretChat.id, [
      {
        id: 'card-s1-safe',
        name: '유진',
        aliases: [],
        speechRegister: 'SCENE1_SAFE_MANUAL_SPEECH',
        catchphrases: [],
        relationships: '1장 기준',
        coreTraits: '비밀을 모를 때 작성된 수동 카드',
        updatedAt: '2026-12-16T01:00:00.000Z',
        policyHash: visS1.policyHash,
      },
      {
        id: 'card-s2-secret',
        name: '유진',
        aliases: [],
        speechRegister: 'CANARY_SCENE2_SECRET_NEVER_IN_FLASHBACK',
        catchphrases: [],
        relationships: '비밀을 안 뒤의 관계',
        coreTraits: '2장 기준 수동 카드',
        updatedAt: '2026-12-16T02:00:00.000Z',
        policyHash: visS2.policyHash,
      },
    ]);

    const secretFbSnap = buildFrozenGuideSnapshot(
      store,
      secretChat.id,
      '회상 속 유진이 평온하게 걷는다.',
      { timeAnchor: { sourceId: s1.id, sourceHash: s1.hash } }
    );
    let secretFbCalls = 0;
    const secretFbGuide = await prepareStoryGuide(secretFbSnap, {
      signal: new AbortController().signal,
      authorize: (conn) => conn,
      onAttemptStart: () => {
        secretFbCalls++;
        return `sf-${secretFbCalls}`;
      },
      onAttemptFinish: () => {},
    });
    expect(secretFbCalls).toBe(0);
    expect(secretFbGuide.cached).toBe(true);
    expect(secretFbGuide.brief?.text).toContain('SCENE1_SAFE_MANUAL_SPEECH');
    expect(secretFbGuide.brief?.text).not.toContain('CANARY_SCENE2_SECRET_NEVER_IN_FLASHBACK');

    // Present-day snapshot (after Scene 2) picks the Scene 2 card (latest eligible) and never duplicates!
    const secretPresentSnap = buildFrozenGuideSnapshot(
      store,
      secretChat.id,
      '현재 시점의 유진이 결심한다.'
    );
    const presentWithContext = secretPresentSnap.contextPlan
      ? withContextProjection(secretPresentSnap, [], null)
      : secretPresentSnap;
    const secretPresentGuide = await prepareStoryGuide(presentWithContext, {
      signal: new AbortController().signal,
      authorize: (conn) => conn,
      onAttemptStart: () => 'unused',
      onAttemptFinish: () => {},
    });
    expect(secretPresentGuide.brief?.text.match(/^### /gmu)?.length).toBe(1);
    expect(secretPresentGuide.brief?.text).toContain('CANARY_SCENE2_SECRET_NEVER_IN_FLASHBACK');
  });
});
