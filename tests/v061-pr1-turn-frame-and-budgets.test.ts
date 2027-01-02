import {
  MAX_TURN_FRAME_DISCLOSURE_TOKENS,
  MAX_TURN_FRAME_DISCLOSURES,
  MAX_TURN_FRAME_FACT_TOKENS,
  MAX_TURN_FRAME_FACTS,
  MAX_TURN_FRAME_THREAD_TOKENS,
  MAX_TURN_FRAME_THREADS,
} from '../core/turn-frame-ledger.js';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { selectActiveCast } from '../core/cast-selection.js';
import { NATIVE_WORK_FORMAT, type NativeWorkContent } from '../core/content-model.js';
import { DEFAULT_INPUT_TOKEN_LIMIT } from '../core/context-budget.js';
import { resolveCreativePolicy } from '../core/creative-policy.js';
import { buildCanonEntityIndex, MAX_CANON_ENTITY_INDEX_TOKENS } from '../core/entity-index.js';
import { renderNarrativeTurnFrame } from '../core/entity-projection.js';
import { IMAGE_PLACEMENT_INLINE_MAX_CHARS } from '../core/image-names.js';
import { DEFAULT_JEV_JUDGMENT } from '../core/judgment.js';
import { KNOWLEDGE_BROWSE_MAX_TOKENS } from '../core/knowledge-browse.js';
import { DEFAULT_LORE_CONTEXT } from '../core/lore-context.js';
import { LORE_SELECTION_LIMITS } from '../core/lore-selection.js';
import { replayNarrativeLedger } from '../core/narrative-ledger.js';
import { evaluateNarrativeVisibility } from '../core/narrative-visibility.js';
import {
  NATIVE_VISUAL_PALETTE_MAX_BACKDROPS,
  NATIVE_VISUAL_PALETTE_MAX_CGS,
  NATIVE_VISUAL_PALETTE_MAX_CHARS,
  projectWriterVisualPalette,
  selectVisualScene,
} from '../core/native-visual-scene.js';
import { buildNativeVisualCatalog, renderNativeWorkVisualGuide } from '../core/native-visuals.js';
import { createEmptyNativeWork } from '../core/native-work.js';
import type { PackageImage } from '../core/package-images.js';
import {
  buildMainInput,
  CATALOG_SUMMARY_TOKENS,
  CATALOG_TOKENS,
  executeTool,
  KNOWLEDGE_ITEM_MAX_TOKENS,
  KNOWLEDGE_ITEM_TOKENS,
  KNOWLEDGE_READ_MAX_CHARS,
  KNOWLEDGE_READ_MAX_TOKENS,
  KNOWLEDGE_READ_TOKENS,
  KNOWLEDGE_SEARCH_TOKENS,
} from '../core/writer-tools.js';
import { isSemanticProviderPrompt } from '../core/provider-prompt.js';
import { sha256Hex } from '../core/sha256.js';
import {
  STORY_READ_DEFAULT_TOKENS,
  STORY_READ_MAX_CHARS,
  STORY_READ_MAX_TOKENS,
} from '../core/source-history.js';
import {
  executeStoryRead,
  STORY_RESULT_MAX_BYTES,
  STORY_RESULT_MAX_TOKENS,
} from '../core/story-context.js';
import { STORY_READ_TOOLS } from '../core/story-read-tools.js';
import { countTextTokens } from '../core/text-tokens.js';
import {
  TRANSLATION_READ_MAX_CHARS,
  TRANSLATION_READ_MAX_TOKENS,
  translationReader,
} from '../core/translation-context.js';
import { emptyUsage, type RunSnapshot } from '../core/types.js';
import {
  MAX_VOICE_SEEDS_PER_ENTITY,
  MAX_VOICE_TOKENS,
  selectVoicesForCast,
} from '../core/voice-selection.js';
import { createApp } from '../server/app.js';
import { buildSemanticHostContext } from '../server/execution/main-host-context.js';
import { buildMainProviderRequest } from '../server/execution/main-request.js';
import { runMain, type MainHooks } from '../server/execution/model-runner.js';
import { previewNextRequest } from '../server/execution/request-preview.js';
import { requestReceipt } from '../server/execution/request-receipt.js';
import { freezeReservationSnapshot } from '../server/execution/reservation-snapshot.js';
import { putImageBlob } from '../server/illustration/package-images.js';
import {
  createEntity,
  createEpistemic,
  createRelation,
  createVoiceSeed,
  readNarrativeGraph,
  upsertEpistemicHolder,
} from '../server/library/narrative-graph-store.js';
import { createPackageStart } from '../server/library/package-start.js';
import { TRANSLATION_READ_TOOLS } from '../server/execution/translation-job-helpers.js';
import { compileSnapshotPrompt } from '../server/library/prompt-snapshot.js';
import {
  defaultPromptWorkspace,
  modelWorkspace,
  updateModelWorkspace,
} from '../server/library/prompt-workspace.js';
import { prepareNativeRisuRun } from '../server/risu/risu-native-run.js';
import { prepareLoreSelection } from '../server/story/lore-selection.js';
import type { Store } from '../server/store.js';
import { nativeContent } from './fixtures/native-content.js';
import { completedSource, createTestStore } from './fixtures/story.js';

const FIXED_CLOCK = () => ({ iso: '2026-12-17T09:00:00.000Z', unix: 1_797_498_000 });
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
  const dir = mkdtempSync(join(tmpdir(), 'uimori-v061-pr1-'));
  dirs.push(dir);
  const app = await createApp({
    dbPath: join(dir, 'app.sqlite'),
    buildId: 'test-v061-pr1',
    testMode: true,
    updateCheck: false,
  });
  await app.ready();
  apps.push(app);
  const store = (app as FastifyInstance & { store: Store }).store;
  const conn = store.product.connection({
    title: 'Fixture Main',
    protocol: 'fixture-sse-v1',
    endpoint: 'http://127.0.0.1:42111/v1/stream',
    credentialRef: 'TEST_KEY',
    enabled: true,
  });
  const model = store.product.model({
    title: 'Fixture Main Model',
    connectionId: conn.id,
    modelId: 'fixture-v061-model',
    maxOutputTokens: 2048,
    temperature: null,
    enabled: true,
  });
  const mw = modelWorkspace(store);
  updateModelWorkspace(store, {
    expectedRevision: mw.revision,
    routes: { ...mw.routes, main: { id: model.id } },
    translationPolicy: mw.translationPolicy,
  });
  return { app, store, dir, model };
}

function makeNativeWork(
  store: Store,
  title: string,
  configure?: (work: ReturnType<typeof createEmptyNativeWork>) => void
): NativeWorkContent {
  const work = createEmptyNativeWork();
  work.premiseMd = `${title} 전제.`;
  work.worldMd = `${title} 세계관.`;
  work.policy = {
    perspective: { person: 'third', distance: 'limited', unreliableNarrator: false },
    context: { voice: 'situational', epistemicMode: 'strict', preloadActiveCast: true },
  };
  configure?.(work);
  return store.product.content({
    kind: 'bot',
    title,
    description: `${title} 설명`,
    format: NATIVE_WORK_FORMAT,
    work,
  }) as NativeWorkContent;
}

describe('v0.61 PR 1 — Axis 2 Turn Frame scoping & telemetry', () => {
  test('reproduces Sia 15.2 KB pattern (3 on-stage + 13 off-stage secret holders + off-stage/duplicate mutual relations): eliminates off-stage waste, preserves on-stage secrets & voice seeds, scopes interiority, deduplicates cached summaries, shortens loaded_references, and records telemetry', async () => {
    const { store } = await makeApp();
    const work = makeNativeWork(store, '만화경 309호 패턴 회귀');

    // 3 on-stage cast + 1 mentioned character + 1 active location + 13 off-stage members
    const room309 = createEntity(store, work.id, {
      slug: 'room_309',
      kind: 'location',
      name: '309호 동아리방',
      summaryMd: 'CACHED_LOC_SUMMARY_309: 오후 햇빛이 길게 드는 만화경 동아리방.',
      sceneBriefMd: '책상 위엔 잉크병과 콘티가 어지럽게 널려 있다.',
      canonDetailMd: '309호 동아리방의 상세 배치와 창고 열쇠 기록.',
      sortOrder: 1,
    }).entity;

    const focal = createEntity(store, work.id, {
      slug: 'seoha',
      kind: 'character',
      name: '서하',
      summaryMd: '만화경 동아리 부장.',
      sceneBriefMd: '마감표를 쥔 채 부원들을 다독이는 3학년 부장.',
      canonDetailMd: '서하의 깊은 과거와 공모전 탈락 기록.',
      voiceProfile: {
        baselineMd: '부드러운 반존대, 차분한 정리형 어조.',
        interiorityMd: 'FOCAL_INTERIORITY_ALLOWED: 겉으로는 웃지만 마감 지연을 속으로 계산한다.',
      },
      sortOrder: 2,
    }).entity;

    const presentA = createEntity(store, work.id, {
      slug: 'yujin',
      kind: 'character',
      name: '유진',
      summaryMd: '배경 담당 2학년.',
      sceneBriefMd: '펜촉을 갈며 농담을 던지는 2학년 부원.',
      canonDetailMd: '유진의 가족 배경 상세.',
      voiceProfile: {
        baselineMd: '경쾌한 반말, 짧은 감탄사.',
        interiorityMd: 'NON_FOCAL_INTERIORITY_FORBIDDEN_A: 유진의 숨겨진 내면 독백 지침.',
      },
      sortOrder: 3,
    }).entity;

    const presentB = createEntity(store, work.id, {
      slug: 'minjae',
      kind: 'character',
      name: '민재',
      summaryMd: '채색 담당 1학년.',
      sceneBriefMd: '스케치북 모서리를 만지작거리는 신입 부원.',
      voiceProfile: {
        baselineMd: '조심스러운 존댓말.',
        interiorityMd: 'NON_FOCAL_INTERIORITY_FORBIDDEN_B: 민재의 내면 서술 지침.',
      },
      sortOrder: 4,
    }).entity;

    const mentionedChar = createEntity(store, work.id, {
      slug: 'hana',
      kind: 'character',
      name: '하나',
      summaryMd: 'CACHED_MENTIONED_SUMMARY_HANA: 졸업을 앞둔 전직 동아리 회장.',
      sortOrder: 5,
    }).entity;

    const offStageIds: string[] = [];
    for (let i = 1; i <= 13; i++) {
      const off = createEntity(store, work.id, {
        slug: `offstage_${String(i).padStart(2, '0')}`,
        kind: 'character',
        name: `비등장부원${i}`,
        summaryMd: `동아리 외부 프로젝트팀 소속 ${i}번 인물.`,
        sortOrder: 10 + i,
      }).entity;
      offStageIds.push(off.id);
    }

    // 4 high-efficiency voice seeds (~554 B asset) — MUST be 100% preserved!
    const seeds = [
      createVoiceSeed(store, work.id, {
        entityId: focal.id,
        title: '마감 조율',
        channel: 'dialogue',
        partnerIds: [presentA.id],
        textMd: '"유진아, 배경 톤은 오늘 초저녁까지만 넘겨 주면 충분해."',
        priority: 10,
      }).voiceSeed,
      createVoiceSeed(store, work.id, {
        entityId: focal.id,
        title: '속마음 정리',
        channel: 'interior',
        textMd: '연필 끝이 멈춘 자리마다 밤샘의 흔적이 묻어 있었다.',
        priority: 9,
      }).voiceSeed,
      createVoiceSeed(store, work.id, {
        entityId: presentA.id,
        title: '농담 받아치기',
        channel: 'dialogue',
        partnerIds: [focal.id],
        textMd: '"선배, 그 충분하다는 말 작년에는 밤새자는 뜻이었잖아요!"',
        priority: 10,
      }).voiceSeed,
      createVoiceSeed(store, work.id, {
        entityId: presentB.id,
        title: '신입 인사',
        channel: 'dialogue',
        partnerIds: [focal.id],
        textMd: '"저, 채색 레이어 정리 끝냈습니다… 혹시 이상한 데 있으면 말씀해 주세요."',
        priority: 10,
      }).voiceSeed,
    ];

    // Relations: 13 off-stage relations FIRST (would previously fill 12-cap via ORDER BY id!),
    // PLUS 2 on-stage mutual relations + 1 mentioned-partner relation with voiceHintMd!
    for (let i = 0; i < offStageIds.length; i++) {
      createRelation(store, work.id, {
        fromEntityId: focal.id,
        toEntityId: offStageIds[i]!,
        relationKind: '동아리 지인',
        direction: 'mutual',
        summaryMd: `OFFSTAGE_REL_NOISE_${i + 1}: 전혀 장면에 없는 외부 지인과의 길고 장황한 과거 인연 설명.`,
        voiceHintMd: `OFFSTAGE_VOICE_HINT_${i + 1}: 격식 없는 인사말.`,
      });
    }
    createRelation(store, work.id, {
      fromEntityId: focal.id,
      toEntityId: presentA.id,
      relationKind: '선후배 파트너',
      direction: 'mutual',
      summaryMd: 'ONSTAGE_MUTUAL_REL_AB: 서로 눈빛만 봐도 마감 일정을 맞추는 호흡.',
      voiceHintMd: 'ONSTAGE_MUTUAL_VOICE_AB: 가벼운 장난을 섞어 편하게 주고받는다.',
    });
    createRelation(store, work.id, {
      fromEntityId: focal.id,
      toEntityId: presentB.id,
      relationKind: '부장과 신입',
      direction: 'directed',
      summaryMd: 'ONSTAGE_DIRECTED_REL_AC: 긴장한 민재를 부드럽게 이끌어 준다.',
      voiceHintMd: 'ONSTAGE_VOICE_AC: 천천히 또박또박 안심시킨다.',
    });
    createRelation(store, work.id, {
      fromEntityId: focal.id,
      toEntityId: mentionedChar.id,
      relationKind: '전임 회장',
      direction: 'directed',
      summaryMd: 'MENTIONED_REL_SUMMARY_HANA: 졸업 전 동아리 열쇠를 물려준 선배.',
      voiceHintMd: 'MENTIONED_VOICE_HINT_FORBIDDEN: 선배님이라고 깍듯하게 존칭한다.',
    });

    // Secrets (7 strict surface-only secrets):
    // - Secrets 1..3 have BOTH an on-stage holder AND 13 off-stage holders (huge bloat if unscoped!)
    // - Secrets 4..6 have ONLY off-stage holders (score <= 0 -> must be dropped!)
    // - Secret 7 has an on-stage holder (previously crowded out when off-stage holders exhausted 900 tokens!)
    for (let s = 1; s <= 3; s++) {
      const ep = createEpistemic(store, work.id, {
        slug: `shared-secret-${s}`,
        title: `비공개 비밀 ${s}`,
        truthMd: `HIDDEN_TRUTH_${s}`,
        disclosurePolicy: 'strict',
      }).epistemic;
      const onStageHolder = s === 1 ? focal.id : s === 2 ? presentA.id : presentB.id;
      upsertEpistemicHolder(store, work.id, ep.id, onStageHolder, {
        state: s === 1 ? 'believes' : 'knows',
        ...(s === 1
          ? { perceivedMd: 'FOCAL_BELIEF_PRESERVED_1: 출품 원고는 아직 안전하다고 믿는다.' }
          : {}),
        coverStoryMd: `ONSTAGE_SURFACE_PRESERVED_${s}: 평소처럼 태연하게 콘티를 정리한다.`,
        observableBehaviorMd: `손끝이 미세하게 멈칫한다(${s}).`,
      });
      for (let offIdx = 0; offIdx < offStageIds.length; offIdx++) {
        upsertEpistemicHolder(store, work.id, ep.id, offStageIds[offIdx]!, {
          state: 'knows',
          coverStoryMd:
            `OFFSTAGE_SURFACE_LEAK_${s}_${offIdx + 1}: 장면에 없는 인물의 아주 긴 위장 서사 설명이 반복됩니다.`.repeat(
              3
            ),
          observableBehaviorMd: `비등장 인물 ${offIdx + 1}이 멀리서 시선을 피한다.`,
        });
      }
    }
    for (let s = 4; s <= 6; s++) {
      const ep = createEpistemic(store, work.id, {
        slug: `offstage-only-secret-${s}`,
        title: `비등장 전용 비밀 ${s}`,
        truthMd: `HIDDEN_OFFSTAGE_TRUTH_${s}`,
        disclosurePolicy: 'strict',
      }).epistemic;
      upsertEpistemicHolder(store, work.id, ep.id, offStageIds[s]!, {
        state: 'knows',
        coverStoryMd: `OFFSTAGE_ONLY_SURFACE_${s}: 장면에 아예 나오지 않는 인물의 비밀 표면.`,
      });
    }
    const fourthOnStageSecret = createEpistemic(store, work.id, {
      slug: 'onstage-fourth-secret',
      title: '네 번째 현장 비밀',
      truthMd: 'HIDDEN_TRUTH_4TH',
      disclosurePolicy: 'strict',
    }).epistemic;
    upsertEpistemicHolder(store, work.id, fourthOnStageSecret.id, presentB.id, {
      state: 'knows',
      coverStoryMd: 'ONSTAGE_SURFACE_PRESERVED_4TH: 민재가 가방 안쪽 공모전 봉투를 몰래 감춘다.',
      observableBehaviorMd: '봉투 이야기가 나오면 급히 스케치북을 덮는다.',
    });

    const staging = {
      focalEntityId: focal.id,
      presentIds: [focal.id, presentA.id, presentB.id],
      locationId: room309.id,
    };
    const opening = {
      id: 'club',
      title: '309호',
      textMd: '309호 동아리방에서 서하, 유진, 민재가 둘러앉았다.',
      staging,
    };
    const staged = store.product.content(
      {
        expectedRevision: store.product.stored('content', work.id).revision,
        kind: work.kind,
        format: work.format,
        title: work.title,
        description: work.description,
        work: { ...work.work, openings: [opening] },
      },
      work.id
    );
    const chat = store.createChat('309호 장면 테스트', { botId: work.id });
    const started = await createPackageStart(store, chat.id, {
      packageId: work.id,
      packageRevision: staged.revision,
      startId: opening.id,
      expectedSettingsRevision: chat.settingsRevision,
      expectedProfileRevision: store.profiles.get(chat.id).revision,
      idempotencyKey: 'club-opening',
    });
    const s1 = store.source(started.run.sourceRevision!);

    const profile = store.profiles.snapshot(chat.id, 'main', s1.id);
    const requestText = '서하는 유진과 민재에게 하나의 안부를 잠시 언급하며 마감표를 펼쳤다.';
    const snap = freezeReservationSnapshot(
      store,
      {
        chatId: chat.id,
        parentRevision: s1.id,
        settingsRevision: chat.settingsRevision,
        settings: chat.settings,
        request: requestText,
        history: store.history(s1.id),
        resources: store.profiles.resources(chat.id, profile),
        profile,
      },
      { purpose: 'preview-main', executionClock: FIXED_CLOCK }
    );

    const turnFrameMd = snap.narrative!.turnFrameMd;
    const telemetry = snap.narrative!.turnFrameTelemetry!;

    // 1) All 13 off-stage secret holders and off-stage-only secrets are eliminated, while ALL 4 on-stage surfaces survive!
    expect(turnFrameMd).not.toContain('OFFSTAGE_SURFACE_LEAK_');
    expect(turnFrameMd).not.toContain('OFFSTAGE_ONLY_SURFACE_');
    expect(turnFrameMd).toContain('FOCAL_BELIEF_PRESERVED_1');
    expect(turnFrameMd).toContain('ONSTAGE_SURFACE_PRESERVED_1');
    expect(turnFrameMd).toContain('ONSTAGE_SURFACE_PRESERVED_2');
    expect(turnFrameMd).toContain('ONSTAGE_SURFACE_PRESERVED_3');
    expect(turnFrameMd).toContain('ONSTAGE_SURFACE_PRESERVED_4TH');
    expect(telemetry.counts.renderedSurfaceHolders).toBe(4);

    // 2) Off-stage ORDER BY id relations are eliminated; on-stage mutual relation appears EXACTLY ONCE (both summary & voiceHint)!
    expect(turnFrameMd).not.toContain('OFFSTAGE_REL_NOISE_');
    expect(turnFrameMd).not.toContain('OFFSTAGE_VOICE_HINT_');
    expect(turnFrameMd.split('ONSTAGE_MUTUAL_REL_AB').length - 1).toBe(1);
    expect(turnFrameMd.split('ONSTAGE_MUTUAL_VOICE_AB').length - 1).toBe(1);
    expect(turnFrameMd).toContain('ONSTAGE_DIRECTED_REL_AC');
    expect(turnFrameMd).toContain('ONSTAGE_VOICE_AC');
    // Mentioned partner relation summary may appear, but its voiceHintMd MUST be omitted!
    expect(turnFrameMd).toContain('MENTIONED_REL_SUMMARY_HANA');
    expect(turnFrameMd).not.toContain('MENTIONED_VOICE_HINT_FORBIDDEN');

    // 3) Limited POV keeps focal interiorityMd and omits non-focal interiorityMd!
    expect(turnFrameMd).toContain('FOCAL_INTERIORITY_ALLOWED');
    expect(turnFrameMd).not.toContain('NON_FOCAL_INTERIORITY_FORBIDDEN_A');
    expect(turnFrameMd).not.toContain('NON_FOCAL_INTERIORITY_FORBIDDEN_B');

    // Omniscient POV includes all characters' interiorityMd!
    const graph = readNarrativeGraph(store.db, work.id);
    const replayed = replayNarrativeLedger({ epistemics: graph.epistemics }, [], []);
    const omniVisible = evaluateNarrativeVisibility(
      graph,
      replayed,
      {
        audience: 'writer',
        narration: 'omniscient',
        epistemicMode: 'strict',
        authorizedSecretIds: [],
        branchHead: s1.id,
      },
      store.history(s1.id)
    );
    const omniPolicy = {
      ...resolveCreativePolicy(undefined, work.work.policy),
      perspective: {
        person: 'third' as const,
        distance: 'omniscient' as const,
        unreliableNarrator: false,
      },
    };
    const omniCast = selectActiveCast(omniVisible, {
      openingStaging: staging,
      request: requestText,
      work: work.work,
    });
    const omniVoices = selectVoicesForCast(omniVisible, omniCast.cast, {
      policy: omniPolicy,
      request: requestText,
    });
    const omniFrame = renderNarrativeTurnFrame(
      omniVisible,
      omniCast,
      omniVoices,
      omniPolicy,
      work.id
    );
    expect(omniFrame.turnFrameMd).toContain('FOCAL_INTERIORITY_ALLOWED');
    expect(omniFrame.turnFrameMd).toContain('NON_FOCAL_INTERIORITY_FORBIDDEN_A');
    expect(omniFrame.turnFrameMd).toContain('NON_FOCAL_INTERIORITY_FORBIDDEN_B');

    // 4) Cached <entity_index> summaries for location & mentioned character are NOT duplicated in Turn Frame!
    expect(snap.narrative!.canonEntityIndexMd).toContain('CACHED_LOC_SUMMARY_309');
    expect(snap.narrative!.canonEntityIndexMd).toContain('CACHED_MENTIONED_SUMMARY_HANA');
    expect(turnFrameMd).toContain('- 현재 장소: 309호 동아리방');
    expect(turnFrameMd).not.toContain('CACHED_LOC_SUMMARY_309');
    expect(turnFrameMd).not.toContain('CACHED_MENTIONED_SUMMARY_HANA');

    // 5) Short stable <loaded_references> keys (entity:<slug>) with 100% knowledge.read backward & short-key compatibility!
    expect(turnFrameMd).toContain('`entity:room_309`');
    expect(turnFrameMd).toContain('`entity:seoha`');
    expect(turnFrameMd).toContain('`entity:yujin`');
    expect(turnFrameMd).not.toContain(`entity:${work.id}:${focal.id}`);
    expect(turnFrameMd).not.toContain('`entity:minjae`'); // no canonDetailMd -> no key emitted

    const shortRead = executeTool(
      snap,
      {
        callId: 'read-short',
        name: 'knowledge.read',
        args: { ids: ['entity:seoha', 'entity:room_309'] },
      },
      undefined,
      'main'
    );
    expect(shortRead.denied).toBe(false);
    expect(JSON.stringify(shortRead.result)).toContain('서하의 깊은 과거와 공모전 탈락 기록');
    expect(JSON.stringify(shortRead.result)).toContain('309호 동아리방의 상세 배치');

    const canonicalRead = executeTool(
      snap,
      {
        callId: 'read-canon',
        name: 'knowledge.read',
        args: { ids: [`entity:${work.id}:${focal.id}`] },
      },
      undefined,
      'main'
    );
    expect(canonicalRead.denied).toBe(false);
    expect(JSON.stringify(canonicalRead.result)).toContain('서하의 깊은 과거와 공모전 탈락 기록');

    // 6) All 4 high-efficiency voice seeds are 100% preserved!
    for (const seed of seeds) {
      expect(turnFrameMd).toContain(seed.textMd);
    }
    expect(telemetry.counts.renderedVoiceSeeds).toBe(4);

    // 7) TurnFrameTelemetry populates accurate section bytes/tokens and integrates into RequestPreview & ContextReceipt!
    expect(telemetry.totalBytes).toBe(Buffer.byteLength(turnFrameMd, 'utf8'));
    expect(telemetry.totalTokens).toBe(countTextTokens(turnFrameMd));
    expect(telemetry.totalBytes).toBeLessThan(6_500);
    expect(telemetry.sections.activeCast.bytes).toBeGreaterThan(0);
    expect(telemetry.sections.epistemics.bytes).toBeGreaterThan(0);
    expect(telemetry.sections.loadedReferences.bytes).toBeGreaterThan(0);

    const preview = await previewNextRequest(store, chat.id, requestText);
    expect(preview.narrative?.turnFrameTelemetry?.totalBytes).toBe(telemetry.totalBytes);
    expect(preview.narrative?.turnFrameTelemetry?.counts.renderedSurfaceHolders).toBe(4);

    const receipt = requestReceipt(snap, { body: {}, modelId: 'fixture-v061-model' });
    expect(receipt.turnFrame?.totalBytes).toBe(telemetry.totalBytes);
    expect(receipt.turnFrame?.sections.epistemics.tokens).toBeGreaterThan(0);
  });

  test('omits <work_visual_guide> and visual palette when effective visual density is off (both static defaultDensity and variant-resolved)', async () => {
    const { store } = await makeApp();
    const pngMagic = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
    const bgBlob = putImageBlob(store.product, {
      mime: 'image/png',
      base64: Buffer.concat([pngMagic, Buffer.from('bg-off-test', 'utf8')]).toString('base64'),
    });
    const spriteBlob = putImageBlob(store.product, {
      mime: 'image/png',
      base64: Buffer.concat([pngMagic, Buffer.from('sprite-off-test', 'utf8')]).toString('base64'),
    });
    const images: PackageImage[] = [
      {
        id: 'bg_room',
        title: '교실 배경',
        description: '조용한 교실',
        blobHash: bgBlob.hash,
        mime: bgBlob.mime,
        allowedUse: 'inline',
      },
      {
        id: 'seoha_default',
        title: '서하 기본',
        description: '서하 스탠딩',
        blobHash: spriteBlob.hash,
        mime: spriteBlob.mime,
        allowedUse: 'inline',
      },
    ];

    const work = makeNativeWork(store, '비주얼 오프 테스트', (w) => {
      w.images = images;
      w.controls = [
        {
          id: 'visual_mode',
          type: 'select',
          label: '비주얼 모드',
          default: 'text-only',
          options: [
            { id: 'text-only', label: '텍스트 전용' },
            { id: 'illustrated', label: '삽화 포함' },
          ],
        },
      ];
      w.visuals = {
        defaultDensity: 'off',
        guideMd: 'VISUAL_GUIDE_MARKER_OFF_CHECK',
        assets: {
          bg_room: { role: 'background', use: 'ambient', locationId: 'loc-placeholder' },
          seoha_default: { role: 'cutout', use: 'ambient', expression: 'default' },
        },
        variants: [
          {
            when: { field: 'visual_mode', equals: 'illustrated' },
            defaultDensity: 'expressive',
          },
        ],
      };
    });

    const room = createEntity(store, work.id, {
      slug: 'classroom',
      kind: 'location',
      name: '교실',
      summaryMd: '오후의 교실',
    }).entity;
    const seoha = createEntity(store, work.id, {
      slug: 'seoha',
      kind: 'character',
      name: '서하',
      summaryMd: '주인공',
    }).entity;

    // Bind assets to actual entity IDs
    const updatedWork = structuredClone(work.work);
    updatedWork.defaultLocationId = room.id;
    updatedWork.defaultCastIds = [seoha.id];
    updatedWork.visuals!.assets!.bg_room!.locationId = room.id;
    updatedWork.visuals!.assets!.seoha_default!.entityId = seoha.id;
    const latestRev = store.product.stored('content', work.id).revision;
    store.product.content(
      {
        expectedRevision: latestRev,
        kind: 'bot',
        title: work.title,
        description: work.description,
        format: NATIVE_WORK_FORMAT,
        work: updatedWork,
      },
      work.id
    );

    // Direct helper check
    expect(renderNativeWorkVisualGuide(updatedWork)).toBeUndefined();
    expect(renderNativeWorkVisualGuide(updatedWork, { effectiveDensity: 'expressive' })).toContain(
      'VISUAL_GUIDE_MARKER_OFF_CHECK'
    );

    const chat = store.createChat('비주얼 밀도 테스트', { botId: work.id });
    const s1 = completedSource(store, chat.id, '서하가 교실 창가에 서 있었다.');
    const profile = store.profiles.snapshot(chat.id, 'main', s1.id);

    // Case A: defaultDensity === 'off' -> ZERO <work_visual_guide>, ZERO visual palette!
    let snapOff = freezeReservationSnapshot(
      store,
      {
        chatId: chat.id,
        parentRevision: s1.id,
        settingsRevision: chat.settingsRevision,
        settings: { ...chat.settings, botAssets: true },
        request: '서하가 창문을 연다.',
        history: store.history(s1.id),
        resources: store.profiles.resources(chat.id, profile),
        profile,
        workDirection: { values: { visual_mode: 'text-only' }, digest: sha256Hex('text-only') },
      },
      { purpose: 'preview-main', executionClock: FIXED_CLOCK }
    );
    snapOff = await prepareNativeRisuRun(snapOff, { preview: true });
    snapOff = compileSnapshotPrompt(snapOff);
    const reqOff = buildMainProviderRequest(snapOff).request;
    expect(isSemanticProviderPrompt(reqOff.prompt)).toBe(true);
    const allOffText = isSemanticProviderPrompt(reqOff.prompt)
      ? reqOff.prompt.messages
          .flatMap((m) => m.content.map((p) => (p.type === 'text' ? p.text : '')))
          .join('\n')
      : '';
    expect(allOffText).not.toContain('<work_visual_guide>');
    expect(allOffText).not.toContain('VISUAL_GUIDE_MARKER_OFF_CHECK');
    expect(reqOff.stable.tools.map((t) => t.name)).not.toContain('assets.search');
    expect(snapOff.narrative!.turnFrameMd).not.toContain('## 장면 그림 · 선택 사항');
    expect(snapOff.narrative!.turnFrameTelemetry!.sections.visualPalette.bytes).toBe(0);

    // Case B: variant overrides density to 'expressive' -> BOTH <work_visual_guide> and palette appear!
    let snapOn = freezeReservationSnapshot(
      store,
      {
        chatId: chat.id,
        parentRevision: s1.id,
        settingsRevision: chat.settingsRevision,
        settings: { ...chat.settings, botAssets: true },
        request: '서하가 창문을 연다.',
        history: store.history(s1.id),
        resources: store.profiles.resources(chat.id, profile),
        profile,
        workDirection: {
          values: { visual_mode: 'illustrated' },
          digest: sha256Hex('illustrated'),
        },
      },
      { purpose: 'preview-main', executionClock: FIXED_CLOCK }
    );
    snapOn = await prepareNativeRisuRun(snapOn, { preview: true });
    snapOn = compileSnapshotPrompt(snapOn);
    const reqOn = buildMainProviderRequest(snapOn).request;
    const allOnText = isSemanticProviderPrompt(reqOn.prompt)
      ? reqOn.prompt.messages
          .flatMap((m) => m.content.map((p) => (p.type === 'text' ? p.text : '')))
          .join('\n')
      : '';
    expect(allOnText).toContain('<work_visual_guide>');
    expect(allOnText).toContain('VISUAL_GUIDE_MARKER_OFF_CHECK');
    expect(reqOn.stable.tools.map((t) => t.name)).toContain('assets.search');
    expect(snapOn.narrative!.turnFrameMd).toContain('## 장면 그림 · 선택 사항');
    expect(snapOn.narrative!.turnFrameTelemetry!.sections.visualPalette.bytes).toBeGreaterThan(0);
  });
});

describe('v0.61 PR 1 — 1M Era Token & Context Budgets (P0~P2)', () => {
  test('P0: story.read reads 18K+ Korean prose in a single call at maxTokens=24576 and <=2 calls at default 8192 without 24KB byte-truncation contradiction', () => {
    expect(STORY_READ_DEFAULT_TOKENS).toBe(8_192);
    expect(STORY_READ_MAX_TOKENS).toBe(24_576);
    expect(STORY_READ_MAX_CHARS).toBe(48_000);
    expect(STORY_RESULT_MAX_TOKENS).toBe(24_576);
    expect(STORY_RESULT_MAX_BYTES).toBe(131_072);

    const readSchema = STORY_READ_TOOLS.find((t) => t.name === 'story.read')!.inputSchema as {
      properties: { limit: { maximum: number }; maxTokens: { maximum: number; default: number } };
    };
    expect(readSchema.properties.limit.maximum).toBe(48_000);
    expect(readSchema.properties.maxTokens.maximum).toBe(24_576);
    expect(readSchema.properties.maxTokens.default).toBe(8_192);

    // 18,000+ Korean characters (> 54 KB UTF-8 — previously brutally cut at ~7,500 chars by 24 KB limit!)
    const paragraph =
      '비가 잦아든 항구 골목에 젖은 소금 냄새가 번졌다. 서하는 가로등 아래에서 오래된 항해 일지를 펼치고 유진의 발소리를 기다렸다. ';
    const longKoreanScene = `${paragraph.repeat(260)}마지막_장면_마침표_검증.`;
    expect(longKoreanScene.length).toBeGreaterThan(17_000);
    expect(Buffer.byteLength(longKoreanScene, 'utf8')).toBeGreaterThan(45_000);

    const snapshot: RunSnapshot = {
      chatId: 'chat-long-ko',
      parentRevision: 's1',
      settingsRevision: 1,
      settings: { maxCalls: 8, storyUi: false },
      request: '계속',
      history: [{ revision: 's1', text: longKoreanScene, contentHash: sha256Hex(longKoreanScene) }],
      resources: [],
    };

    // Single call with maxTokens=24576 completes the entire 18K+ Korean scene!
    const singleCall = executeStoryRead(snapshot, {
      callId: 'story-max',
      name: 'story.read',
      args: { sceneNumber: 1, maxTokens: 24_576 },
    });
    expect(singleCall.denied).toBe(false);
    const singleResult = singleCall.result as { text: string; nextOffset: number | null };
    expect(singleResult.nextOffset).toBeNull();
    expect(singleResult.text).toBe(longKoreanScene);

    // Default maxTokens=8192 reads > 10K Korean chars per call and finishes in <= 2 calls!
    let offset: number | null = 0;
    let calls = 0;
    let reconstructed = '';
    while (offset !== null && calls < 5) {
      const page = executeStoryRead(snapshot, {
        callId: `story-def-${calls}`,
        name: 'story.read',
        args: { sceneNumber: 1, offset },
      });
      expect(page.denied).toBe(false);
      const res = page.result as { text: string; nextOffset: number | null };
      if (calls === 0) {
        expect(res.text.length).toBeGreaterThan(10_000);
      }
      reconstructed += res.text;
      offset = res.nextOffset;
      calls++;
    }
    expect(calls).toBeLessThanOrEqual(2);
    expect(reconstructed).toBe(longKoreanScene);

    // Explicit limit=48000 is accepted by runtime!
    const charCapCall = executeStoryRead(snapshot, {
      callId: 'story-limit',
      name: 'story.read',
      args: { sceneNumber: 1, limit: 48_000 },
    });
    expect(charCapCall.denied).toBe(false);
    expect((charCapCall.result as { text: string }).text).toBe(longKoreanScene);
  });

  test('P0: risu-keyword scans full untruncated scene text (detects opening-sentence keyword 15K+ chars before end) while JEV honors 6,000 messageTokens and dynamic maxInputTokens budget', async () => {
    expect(LORE_SELECTION_LIMITS.messageTokens).toBe(6_000);

    const openingKeyword = '은빛열쇠_초입단서';
    const filler =
      '잔잔한 파도가 방파제 아래로 부서졌고 등대 불빛이 수평선 너머로 천천히 회전하며 긴 밤을 밝혔다. ';
    const longScene = `${openingKeyword}가 책상 서랍에서 발견되었다. ${filler.repeat(320)}`;
    expect(longScene.length).toBeGreaterThan(16_000);

    const basePkg = {
      ...nativeContent(
        {
          name: '키워드 로어팩',
          character_book: {
            scan_depth: 5,
            entries: [
              {
                keys: [openingKeyword],
                comment: '은빛열쇠 설정',
                content: '은빛열쇠는 북쪽 등대 지하실로 통하는 고대 유물이다.',
              },
            ],
          },
        },
        {},
        'module'
      ),
      id: 'pkg-kw',
      revision: 1,
      title: '키워드 로어팩',
      loreActivation: { mode: 'risu-keyword' as const },
    };

    const keywordSnapshot: RunSnapshot = {
      chatId: 'chat-kw',
      parentRevision: 's1',
      settingsRevision: 1,
      settings: { maxCalls: 8, storyUi: false },
      request: '방파제를 걸으며 밤바람을 쐰다.',
      history: [{ revision: 's1', text: longScene, contentHash: sha256Hex(longScene) }],
      resources: [],
      profile: {
        chatId: 'chat-kw',
        revision: 1,
        routes: { main: null, translation: null },
        models: {},
        packageAttachments: [{ id: 'pkg-kw', revision: 1, role: 'module' }],
        packages: [basePkg],
        loreContext: { ...DEFAULT_LORE_CONTEXT },
      },
    };

    const dummyHooks: MainHooks = {
      signal: new AbortController().signal,
      authorize: (c) => c,
      onInput: () => {},
      onToolEvent: () => {},
      onAttemptStart: () => 'unused',
      onAttemptFinish: () => {},
    };

    const kwResult = await prepareLoreSelection(keywordSnapshot, dummyHooks, { reserveCalls: 1 });
    expect(kwResult.usage.modelCalls).toBe(0);
    expect(kwResult.snapshot.loreSelection?.entries[0]?.selected).toEqual(['lore-0']);

    // JEV dynamic maxInputTokens compliance: 6 long messages (each ~10K tokens) + tight maxInputTokens=12,000
    // MUST shrink conversation dynamically instead of failing with JEV_INPUT_BUDGET!
    const jevPkg = {
      ...basePkg,
      id: 'pkg-jev',
      loreActivation: { mode: 'model' as const },
    };
    const manyLongHistory = Array.from({ length: 6 }, (_, idx) => {
      const text = `장면 ${idx + 1} 시작. ${filler.repeat(260)}장면 ${idx + 1} 끝.`;
      return { revision: `s-${idx + 1}`, text, contentHash: sha256Hex(text) };
    });
    const jevSnapshot: RunSnapshot = {
      ...keywordSnapshot,
      parentRevision: 's-6',
      history: manyLongHistory,
      profile: {
        ...keywordSnapshot.profile!,
        packageAttachments: [{ id: 'pkg-jev', revision: 1, role: 'module' }],
        packages: [jevPkg],
        loreContext: {
          ...DEFAULT_LORE_CONTEXT,
          judgment: { threshold: 0.65, maxSelectedTokens: 24_000, maxInputTokens: 12_000 },
        },
      },
    };

    const sendJev = vi.fn(async (_url: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as {
        state: { conversation: { text: string }[] };
      };
      expect(body.state.conversation.length).toBeGreaterThan(0);
      return new Response(
        JSON.stringify({
          model: 'jev-latest',
          answers: { entry_0: { type: 'noul', noul: 0.92 } },
          usage: { input_tokens: 1000, output_tokens: 10 },
        }),
        { status: 200 }
      );
    });
    const jevResult = await prepareLoreSelection(jevSnapshot, dummyHooks, {
      reserveCalls: 1,
      judgment: { credential: () => 'test-key', fetch: sendJev },
    });
    expect(sendJev).toHaveBeenCalledTimes(1);
    expect(jevResult.snapshot.loreSelection?.entries[0]?.error).toBeUndefined();
    expect(jevResult.snapshot.loreSelection?.entries[0]?.selected).toEqual(['lore-0']);
  });

  test('P1: Zone 2 static <entity_index> accommodates 233+ entities (Oracle largest work scale) with ZERO overflow into volatile host-dynamic.catalog', async () => {
    expect(MAX_CANON_ENTITY_INDEX_TOKENS).toBe(16_000);
    const { store } = await makeApp();
    const work = makeNativeWork(store, '233인 군상극 캐시 수용');

    for (let i = 1; i <= 233; i++) {
      createEntity(store, work.id, {
        slug: `student_${String(i).padStart(3, '0')}`,
        kind: i <= 210 ? 'character' : 'location',
        name: `학생${String(i).padStart(3, '0')}`,
        aliases: [`별명${i}`, `코드${i}`],
        summaryMd: `키보토스 학원 ${i}번 구역 소속 학생. 방과 후 동아리 활동과 학원 도시 순찰 임무를 맡고 있으며 차분한 판단력으로 신뢰를 받는다.`,
        canonDetailMd: `학생${i}의 상세 배경.`,
        sortOrder: i,
      });
    }

    const chat = store.createChat('233인 캐시 테스트', { botId: work.id });
    const s1 = completedSource(store, chat.id, '학원 광장에 종이 울렸다.');
    const profile = store.profiles.snapshot(chat.id, 'main', s1.id);
    let snap = freezeReservationSnapshot(
      store,
      {
        chatId: chat.id,
        parentRevision: s1.id,
        settingsRevision: chat.settingsRevision,
        settings: chat.settings,
        request: '광장을 둘러본다.',
        history: store.history(s1.id),
        resources: store.profiles.resources(chat.id, profile),
        profile,
      },
      { purpose: 'preview-main', executionClock: FIXED_CLOCK }
    );
    snap = await prepareNativeRisuRun(snap, { preview: true });
    snap = compileSnapshotPrompt(snap);

    expect(snap.narrative!.indexedEntityResourceIds).toHaveLength(233);
    expect(snap.narrative!.canonEntityIndexMd).not.toContain('knowledge.search로 조회 가능');
    expect(countTextTokens(snap.narrative!.canonEntityIndexMd)).toBeLessThanOrEqual(
      MAX_CANON_ENTITY_INDEX_TOKENS
    );

    const writerInput = buildMainInput(snap, [], undefined, { delivery: 'writer' });
    const host = buildSemanticHostContext(snap, writerInput, { hasCanonEntityIndex: true });
    const hostCatalog = (host.dynamicHost?.catalog as { id: string }[] | undefined) ?? [];
    expect(hostCatalog.filter((item) => item.id.startsWith(`entity:${work.id}:`))).toEqual([]);

    // Direct helper also confirms 233 indexed summary IDs
    const graph = readNarrativeGraph(store.db, work.id);
    const visible = evaluateNarrativeVisibility(
      graph,
      replayNarrativeLedger({ epistemics: [] }, [], []),
      {
        audience: 'writer',
        narration: 'limited',
        epistemicMode: 'strict',
        authorizedSecretIds: [],
        branchHead: s1.id,
      },
      store.history(s1.id)
    );
    const built = buildCanonEntityIndex(visible);
    expect(built.indexedEntityIds).toHaveLength(233);
    expect(built.indexedSummaryEntityIds.length).toBeGreaterThanOrEqual(230);
  });

  test('P1: visual palette preserves 16 expressions, 6 backdrops, and 6 CGs within 3,600-char budget', () => {
    expect(NATIVE_VISUAL_PALETTE_MAX_CHARS).toBe(3_600);
    expect(NATIVE_VISUAL_PALETTE_MAX_BACKDROPS).toBe(6);
    expect(NATIVE_VISUAL_PALETTE_MAX_CGS).toBe(6);

    const expressions = [
      'default',
      'smile',
      'blush',
      'curious',
      'smug',
      'surprised',
      'worried',
      'pout',
      'annoyed',
      'serious',
      'sad',
      'angry',
      'tired',
      'relieved',
      'cry',
      'wink',
    ];
    const images: PackageImage[] = [];
    const assets: NonNullable<ReturnType<typeof createEmptyNativeWork>['visuals']>['assets'] = {};

    for (const expr of expressions) {
      const id = `hinano_school_${expr}`;
      images.push({
        id,
        title: `히나노 ${expr}`,
        description: '',
        blobHash: sha256Hex(id),
        mime: 'image/webp',
        allowedUse: 'inline',
      });
      assets[id] = {
        role: 'cutout',
        use: 'ambient',
        entityId: 'ent-hinano',
        outfitId: 'school',
        expression: expr,
      };
    }

    for (let i = 1; i <= 6; i++) {
      const id = `bg_club_${i}`;
      images.push({
        id,
        title: `동아리방 배경 ${i}`,
        description: '',
        blobHash: sha256Hex(id),
        mime: 'image/webp',
        allowedUse: 'inline',
      });
      assets[id] = { role: 'background', use: 'ambient', locationId: 'loc-club' };
    }

    for (let i = 1; i <= 6; i++) {
      const id = `cg_moment_${i}`;
      images.push({
        id,
        title: `이벤트 컷 ${i}`,
        description: '',
        blobHash: sha256Hex(id),
        mime: 'image/webp',
        allowedUse: 'inline',
      });
      assets[id] = {
        role: 'cg',
        use: 'cue',
        entityId: 'ent-hinano',
        locationId: 'loc-club',
        event: `컷신${i}`,
      };
    }

    const entities = [
      {
        id: 'ent-hinano',
        slug: 'hinano',
        kind: 'character' as const,
        name: '히나노',
        aliases: [],
        projection: {
          illustration: {
            activeOutfitId: 'school',
            outfits: [{ id: 'school', name: '교복', promptMd: '' }],
          },
        },
      },
      {
        id: 'loc-club',
        slug: 'club',
        kind: 'location' as const,
        name: '동아리방',
        aliases: [],
        projection: {},
      },
    ];

    const catalog = buildNativeVisualCatalog({
      images,
      visuals: { assets },
      entities,
      audience: 'writer',
      botAssetsEnabled: true,
    });
    const scene = selectVisualScene({
      catalog,
      visuals: { assets },
      entities,
      cast: [
        {
          entityId: 'ent-hinano',
          role: 'focal',
          reason: 'author-focal',
        },
      ],
      activeLocationId: 'loc-club',
    });

    const palette = projectWriterVisualPalette(catalog, scene, entities);
    expect(palette.length).toBeGreaterThan(0);
    expect(palette.length).toBeLessThanOrEqual(NATIVE_VISUAL_PALETTE_MAX_CHARS);

    // Primary cue + all 15 alternate expressions = all 16 expressions preserved!
    expect(palette).toContain('hinano_school_default');
    for (const expr of expressions.slice(1)) {
      expect(palette).toContain(expr);
    }
    // All 6 backdrops and all 6 CGs preserved!
    for (let i = 1; i <= 6; i++) {
      expect(palette).toContain(`bg_club_${i}`);
      expect(palette).toContain(`cg_moment_${i}`);
    }
    // Effective density 'off' returns empty string!
    expect(projectWriterVisualPalette(catalog, scene, entities, { effectiveDensity: 'off' })).toBe(
      ''
    );
  });

  test('P1~P2: single-ID knowledge.read auto-expands with headroom, all P1~P2 constants & schemas align, and intentional safety lines stay untouched', async () => {
    // Verify P0~P2 constants
    expect(MAX_TURN_FRAME_DISCLOSURE_TOKENS).toBe(4_000);
    expect(MAX_TURN_FRAME_DISCLOSURES).toBe(32);
    expect(MAX_TURN_FRAME_FACT_TOKENS).toBe(2_400);
    expect(MAX_TURN_FRAME_FACTS).toBe(32);
    expect(MAX_TURN_FRAME_THREAD_TOKENS).toBe(1_600);
    expect(MAX_TURN_FRAME_THREADS).toBe(24);
    expect(CATALOG_TOKENS).toBe(4_800);
    expect(CATALOG_SUMMARY_TOKENS).toBe(64);
    expect(KNOWLEDGE_READ_TOKENS).toBe(6_000);
    expect(KNOWLEDGE_ITEM_TOKENS).toBe(6_000);
    expect(KNOWLEDGE_ITEM_MAX_TOKENS).toBe(16_000);
    expect(KNOWLEDGE_READ_MAX_CHARS).toBe(32_768);
    expect(KNOWLEDGE_READ_MAX_TOKENS).toBe(40_000);
    expect(KNOWLEDGE_SEARCH_TOKENS).toBe(12_000);
    expect(KNOWLEDGE_BROWSE_MAX_TOKENS).toBe(12_000);
    expect(MAX_VOICE_TOKENS).toBe(10_000);
    expect(MAX_VOICE_SEEDS_PER_ENTITY).toBe(5);
    expect(DEFAULT_LORE_CONTEXT.maxRetainedTokens).toBe(48_000);
    expect(DEFAULT_LORE_CONTEXT.maxPinnedTokens).toBe(100_000);
    expect(DEFAULT_JEV_JUDGMENT.maxSelectedTokens).toBe(24_000);
    expect(TRANSLATION_READ_MAX_TOKENS).toBe(12_000);
    expect(TRANSLATION_READ_MAX_CHARS).toBe(32_768);
    expect(defaultPromptWorkspace().translationPolicy.previousSceneTokens).toBe(6_144);

    // Verify translation.read tool schema & runtime parity
    const trSchema = TRANSLATION_READ_TOOLS.find((t) => t.name === 'translation.read')!
      .inputSchema as {
      properties: { limit: { maximum: number }; maxTokens: { maximum: number } };
    };
    expect(trSchema.properties.limit.maximum).toBe(32_768);
    expect(trSchema.properties.maxTokens.maximum).toBe(12_000);

    const longTr = '번역 원문 참고 문장입니다. '.repeat(900); // ~14,400 chars (~8K tokens)
    const trSnap: RunSnapshot = {
      chatId: 'chat-tr',
      parentRevision: 's1',
      settingsRevision: 1,
      settings: { maxCalls: 8, storyUi: false },
      request: '',
      history: [{ revision: 's1', text: 'Source scene', contentHash: sha256Hex('Source scene') }],
      resources: [],
    };
    const reader = translationReader(trSnap, [
      {
        id: 'tr-1',
        revision: 1,
        sourceRevision: 's1',
        sourceHash: sha256Hex('Source scene'),
        text: longTr,
        manual: false,
      },
    ]);
    const trRead = reader({
      callId: 'tr-call',
      name: 'translation.read',
      args: { id: 'tr-1' },
    });
    expect(trRead.denied).toBe(false);
    expect((trRead.result as { text: string; nextOffset: number | null }).nextOffset).toBeNull();
    expect((trRead.result as { text: string }).text).toBe(longTr);

    // Verify single-ID knowledge.read auto-expansion inside runMain when headroom allows!
    const longLoreText =
      '오래된 항구 도시의 성벽과 등대의 역사, 상인 길드의 규정과 세관 조약이 상세히 기록되어 있다. '.repeat(
        260
      ); // ~12,740 chars (~8,500+ tokens, exceeds 6,000 default item budget, fits within 16,000 auto-expanded single item!)
    expect(countTextTokens(longLoreText)).toBeGreaterThan(KNOWLEDGE_ITEM_TOKENS);
    expect(countTextTokens(longLoreText)).toBeLessThan(KNOWLEDGE_ITEM_MAX_TOKENS);

    const store = createTestStore();
    stores.push(store);
    const conn = store.product.connection({
      title: 'Expand Conn',
      protocol: 'fixture-sse-v1',
      endpoint: 'http://127.0.0.1:42112/v1/stream',
      credentialRef: null,
      enabled: true,
    });
    const model = store.product.model({
      title: 'Expand Model',
      connectionId: conn.id,
      modelId: 'expand-model',
      maxOutputTokens: 2048,
      temperature: null,
      enabled: true,
      inputTokenLimit: 272_000,
    });

    const toolEvents: { name: string; result: unknown }[] = [];
    let turn = 0;
    const fakeFetch: typeof fetch = async () => {
      turn++;
      if (turn === 1) {
        const callChunk = JSON.stringify({
          type: 'tool_delta',
          index: 0,
          id: 'k-single-1',
          name: 'knowledge.read',
          argumentsDelta: JSON.stringify({ ids: ['lore-giant'] }),
        });
        const usageChunk = JSON.stringify({
          type: 'usage',
          inputTokens: 1000,
          outputTokens: 20,
          costUsd: 0,
        });
        const finishChunk = JSON.stringify({
          type: 'done',
          reason: 'tool_calls',
        });
        return new Response(
          `data: ${callChunk}\n\ndata: ${usageChunk}\n\ndata: ${finishChunk}\n\n`,
          {
            status: 200,
            headers: { 'content-type': 'text/event-stream' },
          }
        );
      }
      const textChunk = JSON.stringify({ type: 'text_delta', delta: '단일 로어 완독 완료.' });
      const usageChunk = JSON.stringify({
        type: 'usage',
        inputTokens: 10000,
        outputTokens: 30,
        costUsd: 0,
      });
      const finishChunk = JSON.stringify({
        type: 'done',
        reason: 'stop',
      });
      return new Response(`data: ${textChunk}\n\ndata: ${usageChunk}\n\ndata: ${finishChunk}\n\n`, {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      });
    };

    const runSnapshot: RunSnapshot = {
      chatId: 'chat-expand',
      parentRevision: null,
      settingsRevision: 1,
      settings: { maxCalls: 4, storyUi: false },
      request: '성벽의 역사를 읽어줘.',
      history: [],
      resources: [
        {
          id: 'lore-giant',
          chatId: 'chat-expand',
          kind: 'lore',
          revision: 1,
          title: '항구 성벽 연대기',
          description: '장문 로어',
          text: longLoreText,
          loading: 'discoverable',
        },
      ],
      contextPlan: {
        version: 1,
        status: 'ready',
        dependencyKey: 'dep-1',
        estimatedInputTokens: 2_000,
        budget: {
          inputTokenLimit: 272_000,
          estimator: 'model-local-v1',
          tokenizer: 'openai-o200k',
        },
        compacted: [],
        recentSourceRevisions: [],
        summary: null,
        summaryCalls: 0,
        usage: emptyUsage(),
        error: null,
      },
      profile: {
        chatId: 'chat-expand',
        revision: 1,
        routes: { main: { id: model.id }, translation: null },
        models: {
          main: {
            id: model.id,
            revision: model.revision,
            title: model.title,
            connectionId: conn.id,
            modelId: model.modelId,
            maxOutputTokens: model.maxOutputTokens,
            temperature: model.temperature,
            inputTokenLimit: 272_000,
            connection: conn,
          },
        },
      },
    };

    vi.spyOn(globalThis, 'fetch').mockImplementation(fakeFetch);
    const runResult = await runMain(runSnapshot, {
      signal: new AbortController().signal,
      authorize: () => conn,
      onInput: () => {},
      onToolEvent: (ev) => {
        toolEvents.push({ name: ev.name, result: ev.result });
      },
      onAttemptStart: () => randomUUID(),
      onAttemptFinish: () => {},
    });

    expect(runResult.error).toBeNull();
    expect(runResult.status).toBe('completed');
    expect(toolEvents).toHaveLength(1);
    const readItem = (
      toolEvents[0]!.result as {
        items: { denied: boolean; read: { text: string; nextOffset: number | null } }[];
      }
    ).items[0]!;
    expect(readItem.denied).toBe(false);
    // Single-ID read with omitted tokenLimit auto-expanded and read the FULL 12.7K-char Korean lore in ONE call!
    expect(readItem.read.nextOffset).toBeNull();
    expect(readItem.read.text).toBe(longLoreText);

    // Verify intentional safety lines stay untouched
    expect(DEFAULT_INPUT_TOKEN_LIMIT).toBe(450_000);
    expect(IMAGE_PLACEMENT_INLINE_MAX_CHARS).toBe(12_000);
  });
});
