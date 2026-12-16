import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { encodeAnthropic } from '../core/anthropic-protocol.js';
import { collectInlineBotAssets } from '../core/bot-asset-placement.js';
import { buildCodexNativeRequest } from '../core/codex-protocol.js';
import { CHAT_BACKUP_FORMAT, CHAT_BACKUP_VERSION, type ChatBackup } from '../core/chat-backup.js';
import {
  isNativeWorkContent,
  NATIVE_WORK_FORMAT,
  type NativeWorkContent,
} from '../core/content-model.js';
import { defaultCreativePolicy } from '../core/creative-policy.js';
import { replayNarrativeLedger } from '../core/narrative-ledger.js';
import {
  evaluateNarrativeVisibility,
  type SceneVisibilityOverride,
} from '../core/narrative-visibility.js';
import { createEmptyNativeWork } from '../core/native-work.js';
import { encodeChat } from '../core/openai-chat-protocol.js';
import { encodeResponses } from '../core/openai-protocol.js';
import type { ModelPreset, PromptPreset } from '../core/product.js';
import { createDefaultRisuPrompt } from '../core/prompt-defaults.js';
import { buildMainInput, executeTool, roleResources } from '../core/provider.js';
import { sha256Hex } from '../core/sha256.js';
import type { StoryGuideBrief } from '../core/story-guide.js';
import type { ProviderRequest, WireRecord } from '../core/transport.js';
import type { RunSnapshot } from '../core/types.js';
import { encodeVertex } from '../core/vertex-protocol.js';
import { importChatBackup } from '../server/chat/chat-backup.js';
import { captureChatCopy } from '../server/chat/chat-copy.js';
import { forkChat } from '../server/chat/chat-fork.js';
import { applyEpisodeHandover } from '../server/chat/episode-handover.js';
import { updateSceneContext } from '../server/chat/scene-context.js';
import { rewindChatBranch, selectChatBranch } from '../server/chat/scene-tree.js';
import { editSource } from '../server/chat/source-editing.js';
import { executeDbQuery } from '../server/db/db-query.js';
import { settleSnapshot } from '../server/execution/execution-snapshot.js';
import { buildMainProviderRequest } from '../server/execution/main-request.js';
import { previewNextRequest } from '../server/execution/request-preview.js';
import { freezeReservationSnapshot } from '../server/execution/reservation-snapshot.js';
import { currentChatTranslationGuide } from '../server/execution/translation-guide.js';
import { storeImage } from '../server/illustration/image-storage.js';
import { defaultIllustrationProfiles } from '../server/illustration/illustration-profile-defaults.js';
import { builtinPromptTemplate } from '../server/library/builtin-prompts.js';
import {
  createEntity,
  createEpistemic,
  createRelation,
  createVoiceSeed,
  readNarrativeGraph,
  upsertEpistemicHolder,
} from '../server/library/narrative-graph-store.js';
import { compileSnapshotPrompt } from '../server/library/prompt-snapshot.js';
import { applyWorkspacePromptPreset, promptWorkspace } from '../server/library/prompt-workspace.js';
import { captureResourceBundle } from '../server/library/resource-bundle.js';
import { nativeRisuPresetPending } from '../server/risu/risu-native-preset.js';
import { nativeRisuPending, prepareNativeRisuRun } from '../server/risu/risu-native-run.js';
import { Store } from '../server/store.js';
import { prepareInputContext } from '../server/story/context-compaction.js';
import { contextDependencyKey } from '../server/story/context-dependency.js';
import { contextSourceRefs, seedContextPlan } from '../server/story/context-planning.js';
import { checkpointHash } from '../server/story/context-store.js';
import {
  resolveNarrativeContext,
  resolveVisibleContextForChat,
} from '../server/story/narrative-context.js';
import { prepareStoryGuide } from '../server/story/story-guide-runtime.js';
import { storyUiAssetResolver } from '../server/story/story-ui-assets.js';
import { createFixtureChat } from './fixtures/chat.js';
import { updateTestProfile } from './fixtures/model-workspace.js';
import { completedSource, queued } from './fixtures/story.js';

const stores: Store[] = [];
const tempDirs: string[] = [];

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64'
);
const FIXED_CLOCK = () => ({ iso: '2026-12-16T00:00:00.000Z', unix: 1_797_379_200 });

const sseResponse = (text: string) =>
  new Response(
    [
      { type: 'text_delta', delta: text },
      { type: 'usage', inputTokens: 11, outputTokens: 7, costUsd: 0 },
      { type: 'done', reason: 'stop' },
    ]
      .map((event) => `data: ${JSON.stringify(event)}\n\n`)
      .join(''),
    { headers: { 'content-type': 'text/event-stream' } }
  );

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  for (const store of stores.splice(0)) store.close();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeStore(): { store: Store; dbPath: string } {
  const dir = mkdtempSync(join(tmpdir(), 'uimori-noninterference-'));
  tempDirs.push(dir);
  const dbPath = join(dir, 'app.sqlite');
  const store = new Store(dbPath);
  stores.push(store);
  return { store, dbPath };
}

function putPng(store: Store, bytes: Buffer): string {
  const hash = sha256Hex(bytes.toString('base64'));
  storeImage(store.db, { hash, mime: 'image/png', bytes });
  return hash;
}

function configureModels(store: Store, chatId: string, usePhemePreset = false) {
  const connection = store.product.connection({
    title: 'Synthetic Fixture',
    protocol: 'fixture-sse-v1',
    endpoint: 'http://127.0.0.1:44998/turn',
    enabled: true,
  });
  const mainModel = store.product.model({
    title: 'Main Writer',
    connectionId: connection.id,
    modelId: 'fixture-main',
    inputTokenLimit: 32_768,
    maxOutputTokens: 2048,
    temperature: null,
  }) as ModelPreset;
  if (usePhemePreset) {
    const pheme = builtinPromptTemplate('pheme-novel')!;
    const preset = store.product.promptPreset({
      title: pheme.title,
      role: 'main',
      program: pheme.program,
      values: pheme.values,
    }) as PromptPreset;
    applyWorkspacePromptPreset(store, {
      role: 'main',
      presetId: preset.id,
      expectedRevision: promptWorkspace(store).revision,
    });
  } else {
    const preset = store.product.promptPreset({
      title: 'Default Main',
      role: 'main',
      program: createDefaultRisuPrompt('Write clearly.'),
      values: {},
    }) as PromptPreset;
    applyWorkspacePromptPreset(store, {
      role: 'main',
      presetId: preset.id,
      expectedRevision: promptWorkspace(store).revision,
    });
  }
  const profile = store.product.profile(chatId);
  updateTestProfile(store.product, chatId, {
    expectedRevision: profile.revision,
    routes: {
      main: { id: mainModel.id },
      translation: null,
    },
  });
  return { connection, mainModel };
}

type SecretVariant = {
  prefix: string;
  epistemicSlug: string;
  epistemicTitle: string;
  truthMd: string;
  revealConditionMd: string;
  secretRelSummary: string;
  secretRelVoiceHint: string;
  gatedVoiceText: string;
  permittedCluesMd: string;
};

type SeededWorld = {
  store: Store;
  dbPath: string;
  workId: string;
  chatId: string;
  yujinId: string;
  seohaId: string;
  minjaeId: string;
  bookshopId: string;
  stationId: string;
  beachId: string;
  epistemicId: string;
  secretRelId: string;
  gatedVoiceId: string;
  scene1Id: string;
  scene2Id: string;
  scene3Id: string;
  publicImageHash: string;
};

function seedWorld(variant: SecretVariant, options: { hybridRisu?: boolean } = {}): SeededWorld {
  const { store, dbPath } = makeStore();
  const storedImgHash = putPng(store, TINY_PNG);

  let workId: string;
  let chatId: string;

  if (options.hybridRisu) {
    const legacy = createFixtureChat(store, '안개 항구 하이브리드');
    chatId = legacy.id;
    workId = legacy.botId;
    const existing = store.product.stored('content', workId);
    if (!isNativeWorkContent(existing)) {
      const { id: _id, revision, ...rest } = existing;
      store.product.content(
        {
          ...rest,
          expectedRevision: revision,
          package: {
            ...existing.package,
            images: [
              ...(existing.package.images ?? []),
              {
                id: 'img-seoha-smile',
                blobHash: storedImgHash,
                mime: 'image/png',
                title: '서하 미소',
                description: '잔잔하게 웃는 서하',
                allowedUse: 'inline',
              },
            ],
          },
        },
        workId
      );
    }
    configureModels(store, chatId, true);
  } else {
    const work = store.product.content({
      format: NATIVE_WORK_FORMAT,
      kind: 'bot',
      title: '안개 항구의 밤',
      description: '항구 도시의 서사',
      work: {
        ...createEmptyNativeWork('novel'),
        premiseMd: '안개 낀 항구 도시 오르카에서 오래된 약속이 흔들린다.',
        worldMd: '석조 부두와 등대, 그리고 밤마다 울리는 안개 고동.',
        defaultPolicy: {
          ...defaultCreativePolicy('novel'),
          context: {
            voice: 'situational',
            epistemicMode: 'strict',
            preloadActiveCast: true,
          },
        },
        images: [
          {
            id: 'img-seoha-smile',
            blobHash: storedImgHash,
            mime: 'image/png',
            title: '서하 미소',
            description: '잔잔하게 웃는 서하',
            allowedUse: 'inline',
          },
        ],
      },
    }) as NativeWorkContent;
    workId = work.id;
    const chat = store.createChat('안개 항구 1화', { botId: workId });
    chatId = chat.id;
    configureModels(store, chatId, false);
  }

  const yujin = createEntity(store, workId, {
    slug: 'yujin',
    kind: 'character',
    name: '유진',
    aliases: ['유진 씨'],
    summaryMd: '항구 기록관으로 일하는 청년',
    sceneBriefMd: '항상 작은 수첩을 들고 다니며 관찰력이 뛰어나다.',
    canonDetailMd:
      '유진은 3년 전 오르카 항구 기록소로 발령받았다. 오래된 선박 일지를 정리하는 것이 일과다.',
    projection: {
      translation: {
        sourceTerm: 'Yujin',
        targetTerm: '유진',
        registerMd: '차분하고 정중한 어투',
      },
      illustration: {
        appearanceMd: '짧은 흑발, 짙은 회색 코트, 가죽 수첩',
        gender: 'male',
      },
    },
  }).entity;

  const seoha = createEntity(store, workId, {
    slug: 'seoha',
    kind: 'character',
    name: '한서하',
    aliases: ['서하'],
    summaryMd: '부두 찻집의 주인',
    sceneBriefMd: '잔잔한 미소 뒤에 단단한 경계심을 품고 있다.',
    canonDetailMd:
      '서하는 부두 끝 2층 목조 찻집을 홀로 운영한다. 홍차 향과 오래된 시계 소리가 찻집을 채운다.',
    projection: {
      translation: {
        sourceTerm: 'Seoha',
        targetTerm: '한서하',
        registerMd: '부드럽지만 거리를 두는 존댓말',
      },
      illustration: {
        appearanceMd: '긴 갈색 머리, 아이보리 앞치마, 은테 안경',
        gender: 'female',
        referenceImageId: 'img-seoha-smile',
      },
      storyUi: {
        assetAliases: [{ alias: 'smile', imageId: 'img-seoha-smile' }],
      },
    },
  }).entity;

  const minjae = createEntity(store, workId, {
    slug: 'minjae',
    kind: 'character',
    name: '민재',
    aliases: ['민재 형'],
    summaryMd: '부두 경비대원',
    sceneBriefMd: '호탕하지만 밤 순찰 때는 꼼꼼하다.',
    canonDetailMd: '민재는 오르카 부두 동쪽 구역을 10년째 지킨다.',
  }).entity;

  const bookshop = createEntity(store, workId, {
    slug: 'bookshop',
    kind: 'location',
    name: '서점',
    summaryMd: '항구 골목의 오래된 헌책방',
  }).entity;

  const station = createEntity(store, workId, {
    slug: 'station',
    kind: 'location',
    name: '항구역',
    summaryMd: '바다 끝 간이 기차역',
  }).entity;

  const beach = createEntity(store, workId, {
    slug: 'beach',
    kind: 'location',
    name: '해변',
    summaryMd: '안개가 자욱한 자갈 해변',
  }).entity;

  if (!options.hybridRisu) {
    const latest = store.product.stored('content', workId) as NativeWorkContent;
    const { id: _id, revision, ...rest } = latest;
    store.product.content(
      {
        ...rest,
        expectedRevision: revision,
        work: {
          ...latest.work,
          defaultLocationId: bookshop.id,
        },
      },
      workId
    );
  }

  createRelation(store, workId, {
    fromEntityId: yujin.id,
    toEntityId: seoha.id,
    relationKind: 'acquaintance',
    direction: 'mutual',
    summaryMd: '자주 찻집에서 마주치는 사이',
    voiceHintMd: '서로 존댓말을 쓰지만 조금씩 편해지고 있다.',
    visibility: 'public',
  });

  const epistemic = createEpistemic(store, workId, {
    slug: variant.epistemicSlug,
    subjectEntityId: seoha.id,
    title: variant.epistemicTitle,
    truthMd: variant.truthMd,
    revealConditionMd: variant.revealConditionMd,
    disclosurePolicy: 'strict',
    defaultRevealed: false,
  }).epistemic;

  upsertEpistemicHolder(store, workId, epistemic.id, seoha.id, {
    state: 'knows',
    perceivedMd: '서하는 그날의 진실을 전부 기억하고 있다.',
    coverStoryMd: '부모님의 옛 친구라고 둘러댄다.',
    observableBehaviorMd: '과거 이야기가 나오면 찻잔 손잡이를 세게 쥔다.',
    permittedCluesMd: variant.permittedCluesMd,
  });

  upsertEpistemicHolder(store, workId, epistemic.id, yujin.id, {
    state: 'believes',
    perceivedMd: '서하는 부모님의 오랜 지인이다.',
    coverStoryMd: '',
    observableBehaviorMd: '',
    permittedCluesMd: variant.permittedCluesMd,
  });

  const secretRel = createRelation(store, workId, {
    fromEntityId: seoha.id,
    toEntityId: yujin.id,
    relationKind: 'blood-tie',
    direction: 'mutual',
    summaryMd: variant.secretRelSummary,
    voiceHintMd: variant.secretRelVoiceHint,
    visibility: 'secret',
    epistemicId: epistemic.id,
  }).relation;

  createVoiceSeed(store, workId, {
    entityId: seoha.id,
    title: '평소 인사',
    channel: 'dialogue',
    partnerIds: [yujin.id],
    situationTags: [],
    intentTags: [],
    textMd: '"오늘도 안개가 짙네요, 유진 씨. 따뜻한 차 한 잔 드실래요?"',
    visibility: { kind: 'public' },
    priority: 10,
  });

  const gatedVoice = createVoiceSeed(store, workId, {
    entityId: seoha.id,
    title: '비밀 고백 말투',
    channel: 'dialogue',
    partnerIds: [yujin.id],
    situationTags: ['tense'],
    intentTags: [],
    textMd: variant.gatedVoiceText,
    visibility: { kind: 'requires-secret', secretId: epistemic.id },
    priority: 50,
  }).voiceSeed;

  // Set durable POV to limited third-person Yujin (unaware/believes)
  store.narrativeLedger.updateFrame(chatId, {
    defaults: {
      defaultPerspective: {
        person: 'third',
        distance: 'limited',
        focalEntityId: yujin.id,
      },
    },
  });

  const scene1 = completedSource(
    store,
    chatId,
    '유진은 안개 낀 부두를 걸어 서하의 찻집으로 들어섰다.'
  );
  const scene2 = completedSource(
    store,
    chatId,
    `서하가 홀로 남았을 때의 비밀 독백: ${variant.truthMd}`
  );
  const scene3 = completedSource(store, chatId, '유진은 찻잔을 내려놓으며 서하를 바라보았다.');

  store.narrativeLedger.appendEvent(chatId, {
    sourceId: scene1.id,
    kind: 'fact',
    op: 'assert',
    claimId: 'wet-coat',
    payload: {
      kind: 'fact',
      factType: 'status',
      entityIds: [yujin.id],
      textMd: '유진의 코트 소매가 안개비에 젖어 있다.',
    },
  });
  store.narrativeLedger.appendEvent(chatId, {
    sourceId: scene3.id,
    kind: 'thread',
    op: 'assert',
    claimId: 'clock-thread',
    payload: {
      kind: 'thread',
      title: '고장 난 등대 시계',
      summaryMd: '멈춰 선 등대 시계의 부품을 찾기로 약속했다.',
      entityIds: [yujin.id, seoha.id],
    },
  });

  return {
    store,
    dbPath,
    workId,
    chatId,
    yujinId: yujin.id,
    seohaId: seoha.id,
    minjaeId: minjae.id,
    bookshopId: bookshop.id,
    stationId: station.id,
    beachId: beach.id,
    epistemicId: epistemic.id,
    secretRelId: secretRel.id,
    gatedVoiceId: gatedVoice.id,
    scene1Id: scene1.id,
    scene2Id: scene2.id,
    scene3Id: scene3.id,
    publicImageHash: storedImgHash,
  };
}

function normalizeIds(value: unknown, world: SeededWorld): unknown {
  const replacements: Array<[string, string]> = [
    [world.workId, '<WORK_ID>'],
    [world.chatId, '<CHAT_ID>'],
    [world.yujinId, '<YUJIN_ID>'],
    [world.seohaId, '<SEOHA_ID>'],
    [world.minjaeId, '<MINJAE_ID>'],
    [world.bookshopId, '<BOOKSHOP_ID>'],
    [world.stationId, '<STATION_ID>'],
    [world.beachId, '<BEACH_ID>'],
    [world.epistemicId, '<EPISTEMIC_ID>'],
    [world.secretRelId, '<SECRET_REL_ID>'],
    [world.gatedVoiceId, '<GATED_VOICE_ID>'],
    [world.scene1Id, '<SCENE1_ID>'],
    [world.scene2Id, '<SCENE2_ID>'],
    [world.scene3Id, '<SCENE3_ID>'],
  ];
  let json = JSON.stringify(value);
  for (const [raw, token] of replacements) {
    json = json.split(raw).join(token);
  }
  json = json.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/giu, '<UUID>');
  json = json.replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z/gu, '<ISO_TS>');
  // Normalize UUID-derived catalog/policy SHA-256 digests when comparing two independent DBs
  // (shared-ID byte-identity of visibilityKey, policyKey & contextDependencyKey is asserted directly).
  json = json.replace(
    /(\\"(?:expectedVersion|version|policyDigest|visibilityKey|policyHash)\\":\\"|"(?:expectedVersion|version|policyDigest|visibilityKey|policyHash)":")[0-9a-f]{64}(\\"|")/giu,
    '$1<SHA256>$2'
  );
  json = json.replace(/kb:[0-9a-f]{64}/giu, 'kb:<SHA256>');
  return JSON.parse(json);
}

async function prepareWorldSnapshot(
  world: SeededWorld,
  request: string,
  sceneOverrides?: Record<string, SceneVisibilityOverride>
): Promise<RunSnapshot> {
  const chat = world.store.chat(world.chatId);
  const profile = world.store.product.snapshot(world.chatId, 'inspect', chat.headRevision);
  const base: RunSnapshot = {
    chatId: world.chatId,
    parentRevision: chat.headRevision,
    settingsRevision: chat.settingsRevision,
    settings: chat.settings,
    request,
    history: world.store.history(chat.headRevision),
    resources: world.store.product.resources(world.chatId, profile),
    profile,
  };
  let frozen = freezeReservationSnapshot(world.store, base, {
    purpose: 'preview-main',
    executionClock: FIXED_CLOCK,
  });
  if (sceneOverrides) {
    const reResolved = resolveNarrativeContext(world.store, frozen, {
      consumeDirection: false,
      audience: 'writer',
      sceneOverrides,
    });
    if (reResolved) {
      frozen = {
        ...frozen,
        narrative: reResolved.narrative,
        narrativeReceipt: reResolved.narrativeReceipt,
      };
    }
  }
  if (nativeRisuPending(frozen) || nativeRisuPresetPending(frozen)) {
    frozen = await prepareNativeRisuRun(frozen);
  }
  frozen = compileSnapshotPrompt(frozen);
  return frozen;
}

function encodeAllProtocols(request: ProviderRequest) {
  const gen = { maxOutputTokens: 2048, temperature: null as number | null };
  return {
    anthropic: encodeAnthropic({ ...request, modelId: 'claude-fable-5-2', generation: gen }).body,
    vertex: encodeVertex(
      { ...request, modelId: 'gemini-4-carbon', generation: gen },
      'vertex-gemini-v1',
      { executionMode: 'realtime' }
    ).body,
    responses: encodeResponses({ ...request, modelId: 'gpt-5.4', generation: gen }).body,
    chat: encodeChat({ ...request, modelId: 'gpt-5.4', generation: gen }, 'openai-chat-v1').body,
    codex: buildCodexNativeRequest({ ...request, modelId: 'gpt-5.4', generation: gen }),
  };
}

const VARIANT_ALPHA: SecretVariant = {
  prefix: 'ALPHA',
  epistemicSlug: 'secret-alpha',
  epistemicTitle: 'CANARY_ALPHA_TITLE',
  truthMd: 'CANARY_ALPHA_SISTER_9F3A',
  revealConditionMd: 'CANARY_ALPHA_COND_7B1C',
  secretRelSummary: 'CANARY_ALPHA_REL',
  secretRelVoiceHint: 'CANARY_ALPHA_HINT',
  gatedVoiceText: 'CANARY_ALPHA_VOICE',
  permittedCluesMd: 'CANARY_ALPHA_CLUE',
};

const VARIANT_BETA: SecretVariant = {
  prefix: 'BETA',
  epistemicSlug: 'secret-beta',
  epistemicTitle: 'CANARY_BETA_TITLE',
  truthMd: 'CANARY_BETA_SISTER_4D8E',
  revealConditionMd: 'CANARY_BETA_COND_2E9F',
  secretRelSummary: 'CANARY_BETA_REL',
  secretRelVoiceHint: 'CANARY_BETA_HINT',
  gatedVoiceText: 'CANARY_BETA_VOICE',
  permittedCluesMd: 'CANARY_BETA_CLUE',
};

describe('PR 5: Formal Non-Interference & Canary Leak Proof', () => {
  describe('Suite A: Formal Non-Interference (Work A vs Work B under unaware limited POV strict)', () => {
    for (const mode of [
      { label: 'NativeWork', hybridRisu: false },
      { label: 'Hybrid Risu + Phēmē V6.1.1', hybridRisu: true },
    ]) {
      test(`${mode.label}: changing withheld secret data produces byte-identical outputs across all 14 surfaces`, async () => {
        const worldA = seedWorld(VARIANT_ALPHA, { hybridRisu: mode.hybridRisu });
        const worldB = seedWorld(VARIANT_BETA, { hybridRisu: mode.hybridRisu });

        const overridesA: Record<string, SceneVisibilityOverride> = {
          [worldA.scene2Id]: { kind: 'omitted' },
        };
        const overridesB: Record<string, SceneVisibilityOverride> = {
          [worldB.scene2Id]: { kind: 'omitted' },
        };

        // 1. Direct VisibleNarrativeContext equality (including visibilityKey & policyKey)
        const graphA = readNarrativeGraph(worldA.store.db, worldA.workId);
        const graphB = readNarrativeGraph(worldB.store.db, worldB.workId);
        const histA = worldA.store.history(worldA.scene3Id);
        const histB = worldB.store.history(worldB.scene3Id);
        const replayA = replayNarrativeLedger(
          { epistemics: graphA.epistemics },
          histA.map((h) => ({
            revision: h.revision,
            contentHash: h.contentHash ?? sha256Hex(h.text),
          })),
          worldA.store.narrativeLedger.listAncestryEvents(worldA.chatId, worldA.scene3Id)
        );
        const replayB = replayNarrativeLedger(
          { epistemics: graphB.epistemics },
          histB.map((h) => ({
            revision: h.revision,
            contentHash: h.contentHash ?? sha256Hex(h.text),
          })),
          worldB.store.narrativeLedger.listAncestryEvents(worldB.chatId, worldB.scene3Id)
        );
        const visA = evaluateNarrativeVisibility(
          graphA,
          replayA,
          {
            focalEntityId: worldA.yujinId,
            audience: 'writer',
            narration: 'limited',
            epistemicMode: 'strict',
            authorizedSecretIds: [],
            branchHead: worldA.scene3Id,
          },
          histA,
          overridesA,
          worldA.bookshopId
        );
        const visB = evaluateNarrativeVisibility(
          graphB,
          replayB,
          {
            focalEntityId: worldB.yujinId,
            audience: 'writer',
            narration: 'limited',
            epistemicMode: 'strict',
            authorizedSecretIds: [],
            branchHead: worldB.scene3Id,
          },
          histB,
          overridesB,
          worldB.bookshopId
        );
        const { visibilityKey: _kA, policyKey: _pA, ...visRestA } = visA;
        const { visibilityKey: _kB, policyKey: _pB, ...visRestB } = visB;
        expect(normalizeIds(visRestA, worldA)).toEqual(normalizeIds(visRestB, worldB));

        // Exact visibilityKey & policyKey byte-identity when entity/scene IDs match and only withheld secrets differ
        const mutatedGraphA = structuredClone(graphA);
        mutatedGraphA.epistemics[0]!.truthMd = VARIANT_BETA.truthMd;
        mutatedGraphA.epistemics[0]!.revealConditionMd = VARIANT_BETA.revealConditionMd;
        mutatedGraphA.epistemics[0]!.title = VARIANT_BETA.epistemicTitle;
        mutatedGraphA.epistemics[0]!.holders[0]!.permittedCluesMd = VARIANT_BETA.permittedCluesMd;
        mutatedGraphA.epistemics[0]!.holders[1]!.permittedCluesMd = VARIANT_BETA.permittedCluesMd;
        const visMutated = evaluateNarrativeVisibility(
          mutatedGraphA,
          replayA,
          {
            focalEntityId: worldA.yujinId,
            audience: 'writer',
            narration: 'limited',
            epistemicMode: 'strict',
            authorizedSecretIds: [],
            branchHead: worldA.scene3Id,
          },
          histA,
          overridesA,
          worldA.bookshopId
        );
        expect(visA.visibilityKey).toBe(visMutated.visibilityKey);
        expect(visA.policyKey).toBe(visMutated.policyKey);
        expect(visA).toEqual(visMutated);

        // Prepare frozen snapshots for both worlds
        const requestText = '유진은 서하에게 차가 맛있다고 말하며 창밖을 보았다.';
        const snapA = await prepareWorldSnapshot(worldA, requestText, overridesA);
        const snapB = await prepareWorldSnapshot(worldB, requestText, overridesB);

        // 2-5. Wire bodies across Anthropic, Vertex, Responses, Chat (and Codex)
        const reqA = buildMainProviderRequest(snapA).request;
        const reqB = buildMainProviderRequest(snapB).request;
        const wiresA = encodeAllProtocols(reqA);
        const wiresB = encodeAllProtocols(reqB);
        expect(normalizeIds(wiresA.anthropic, worldA)).toEqual(
          normalizeIds(wiresB.anthropic, worldB)
        );
        expect(normalizeIds(wiresA.vertex, worldA)).toEqual(normalizeIds(wiresB.vertex, worldB));
        expect(normalizeIds(wiresA.responses, worldA)).toEqual(
          normalizeIds(wiresB.responses, worldB)
        );
        expect(normalizeIds(wiresA.chat, worldA)).toEqual(normalizeIds(wiresB.chat, worldB));
        const codexWireOnly = (c: ReturnType<typeof buildCodexNativeRequest>) => ({
          developerInstructions: c.developerInstructions,
          text: c.text,
          input: c.input,
          tools: c.tools,
        });
        expect(JSON.stringify(codexWireOnly(wiresA.codex))).not.toContain('withheldSecretCount');
        expect(normalizeIds(codexWireOnly(wiresA.codex), worldA)).toEqual(
          normalizeIds(codexWireOnly(wiresB.codex), worldB)
        );

        // 6. knowledge catalog
        const mainInputA = buildMainInput(snapA);
        const mainInputB = buildMainInput(snapB);
        expect(normalizeIds(mainInputA.catalog, worldA)).toEqual(
          normalizeIds(mainInputB.catalog, worldB)
        );
        expect(normalizeIds(roleResources(snapA), worldA)).toEqual(
          normalizeIds(roleResources(snapB), worldB)
        );

        // 7. knowledge.search across ALL 3 modes and 4 queries
        const searchModes = ['search', 'browse', 'relevant'] as const;
        const queries = ['CANARY_ALPHA', 'CANARY_BETA', '서하', ''];
        for (const searchMode of searchModes) {
          for (const query of queries) {
            const args =
              searchMode === 'search'
                ? { mode: searchMode, query }
                : searchMode === 'relevant'
                  ? { mode: searchMode, query: query || '서하' }
                  : { mode: searchMode };
            const resA = executeTool(snapA, {
              callId: 'call-1',
              name: 'knowledge.search',
              args,
            });
            const resB = executeTool(snapB, {
              callId: 'call-1',
              name: 'knowledge.search',
              args,
            });
            expect(normalizeIds(resA, worldA)).toEqual(normalizeIds(resB, worldB));
          }
        }

        // 8. knowledge.read secret ID vs non-existent ID -> indistinguishable RESOURCE_UNAVAILABLE
        const readSecret = executeTool(snapA, {
          callId: 'read-secret',
          name: 'knowledge.read',
          args: { id: `epistemic:${worldA.workId}:${worldA.epistemicId}` },
        });
        const readMissing = executeTool(snapA, {
          callId: 'read-secret',
          name: 'knowledge.read',
          args: { id: 'entity:nonexistent:00000000-0000-4000-8000-000000000000' },
        });
        expect(readSecret.denied).toBe(true);
        expect(readSecret).toEqual(readMissing);

        // 9. story.search & story.read (omitted scene returns RESOURCE_UNAVAILABLE)
        for (const query of ['CANARY_ALPHA', 'CANARY_BETA', '찻집']) {
          const sA = executeTool(snapA, {
            callId: 'story-search',
            name: 'story.search',
            args: { query },
          });
          const sB = executeTool(snapB, {
            callId: 'story-search',
            name: 'story.search',
            args: { query },
          });
          expect(normalizeIds(sA, worldA)).toEqual(normalizeIds(sB, worldB));
        }
        const readOmitted = executeTool(snapA, {
          callId: 'story-read-omitted',
          name: 'story.read',
          args: { sceneNumber: 2 },
        });
        expect(readOmitted).toMatchObject({
          denied: true,
          result: { code: 'RESOURCE_UNAVAILABLE' },
        });

        // 10. Compaction summaryRequest & contextDependencyKey
        const keyA = contextDependencyKey(snapA);
        const snapAMutated: RunSnapshot = {
          ...snapA,
          narrativeReceipt: snapA.narrativeReceipt
            ? {
                ...snapA.narrativeReceipt,
                visibilityKey: visMutated.visibilityKey,
                policyKey: visMutated.policyKey,
              }
            : undefined,
        };
        expect(keyA).toBe(contextDependencyKey(snapAMutated));

        vi.stubGlobal('fetch', async () => sseResponse('요약: 유진은 찻집에 도착했다.'));
        const capturedCompactionA: WireRecord[] = [];
        const capturedCompactionB: WireRecord[] = [];
        const seededA = seedContextPlan(snapA);
        const seededB = seedContextPlan(snapB);
        await prepareInputContext(seededA, {
          signal: new AbortController().signal,
          authorize: (conn) => conn,
          onInput: () => {},
          onToolEvent: () => {},
          onProgress: () => {},
          onAttemptStart: (wire) => {
            capturedCompactionA.push(structuredClone(wire));
            return `a-${capturedCompactionA.length}`;
          },
          onAttemptFinish: () => {},
          summaryModel: seededA.profile!.models.main!,
          reason: 'manual',
          keepRecentScenes: 1,
        });
        await prepareInputContext(seededB, {
          signal: new AbortController().signal,
          authorize: (conn) => conn,
          onInput: () => {},
          onToolEvent: () => {},
          onProgress: () => {},
          onAttemptStart: (wire) => {
            capturedCompactionB.push(structuredClone(wire));
            return `b-${capturedCompactionB.length}`;
          },
          onAttemptFinish: () => {},
          summaryModel: seededB.profile!.models.main!,
          reason: 'manual',
          keepRecentScenes: 1,
        });
        expect(capturedCompactionA.length).toBeGreaterThan(0);
        expect(
          normalizeIds(
            capturedCompactionA.map((w) => w.body),
            worldA
          )
        ).toEqual(
          normalizeIds(
            capturedCompactionB.map((w) => w.body),
            worldB
          )
        );

        // 11. Story Guide request equality
        const guideSnap = (snap: RunSnapshot): RunSnapshot => ({
          ...snap,
          storyGuide: {
            revision: 1,
            config: {
              enabled: true,
              work: '안개 항구',
              reference: '',
              position: '',
              followCanon: true,
              webSearch: false,
            },
            cards: [],
          },
        });
        const capturedGuideA: WireRecord[] = [];
        const capturedGuideB: WireRecord[] = [];
        await prepareStoryGuide(
          guideSnap(snapA),
          {
            signal: new AbortController().signal,
            authorize: (conn) => conn,
            onAttemptStart: (wire) => {
              capturedGuideA.push(structuredClone(wire));
              return `ga-${capturedGuideA.length}`;
            },
            onAttemptFinish: () => {},
          },
          { allowPreviewReuse: false }
        );
        await prepareStoryGuide(
          guideSnap(snapB),
          {
            signal: new AbortController().signal,
            authorize: (conn) => conn,
            onAttemptStart: (wire) => {
              capturedGuideB.push(structuredClone(wire));
              return `gb-${capturedGuideB.length}`;
            },
            onAttemptFinish: () => {},
          },
          { allowPreviewReuse: false }
        );
        expect(capturedGuideA.length).toBe(1);
        expect(
          normalizeIds(
            capturedGuideA.map((w) => w.body),
            worldA
          )
        ).toEqual(
          normalizeIds(
            capturedGuideB.map((w) => w.body),
            worldB
          )
        );

        // 12. Translation guide equality
        const tgA = currentChatTranslationGuide(worldA.store, worldA.chatId);
        const tgB = currentChatTranslationGuide(worldB.store, worldB.chatId);
        expect(normalizeIds(tgA, worldA)).toEqual(normalizeIds(tgB, worldB));

        // 13. Illustration profiles equality
        const illA = defaultIllustrationProfiles(worldA.store, worldA.chatId);
        const illB = defaultIllustrationProfiles(worldB.store, worldB.chatId);
        expect(normalizeIds(illA, worldA)).toEqual(normalizeIds(illB, worldB));

        // 14. Story UI assets & inline bot assets equality
        const resolverA = storyUiAssetResolver(() => snapA);
        const resolverB = storyUiAssetResolver(() => snapB);
        expect(resolverA('smile')).toBe(resolverB('smile'));
        expect(resolverA('seoha/smile')).toBe(resolverB('seoha/smile'));
        expect(collectInlineBotAssets(snapA.profile, snapA.narrative)).toEqual(
          collectInlineBotAssets(snapB.profile, snapB.narrative)
        );
      });
    }
  });

  describe('Suite B: Exhaustive Canary Leak Sweep (All 9 Output Surfaces)', () => {
    const CANARY = 'CANARY_SECRET_X9Q7Z2';

    function assertZeroCanary(surfaceName: string, payload: unknown) {
      const serialized = typeof payload === 'string' ? payload : JSON.stringify(payload);
      expect(serialized, `${surfaceName} leaked raw canary`).not.toContain(CANARY);
      expect(serialized, `${surfaceName} leaked JSON-escaped canary`).not.toContain(
        JSON.stringify(CANARY).slice(1, -1)
      );
    }

    test('zero canary occurrences across all 9 output surfaces + Story Guide cross-POV & strict card gates', async () => {
      const world = seedWorld({
        prefix: 'CANARY',
        epistemicSlug: 'canary-secret',
        epistemicTitle: `Title ${CANARY}`,
        truthMd: `Truth ${CANARY}`,
        revealConditionMd: `Reveal ${CANARY}`,
        secretRelSummary: `Rel ${CANARY}`,
        secretRelVoiceHint: `Hint ${CANARY}`,
        gatedVoiceText: `"${CANARY}라고 속삭였다."`,
        permittedCluesMd: `Clue ${CANARY}`,
      });

      const SCENE2_CANARY = 'PAST_PROSE_SECRET_K8M3P9';
      // Replace scene2 text with an independent past-prose canary so raw runs.snapshot tests
      // structured-secret non-leak strictly while restricted/omitted tests verify past-prose isolation too.
      editSource(world.store, world.scene2Id, {
        text: `서하의 과거 독백: ${SCENE2_CANARY}`,
        expectedRevision: 0,
      });
      // Omit scene2 via scene_context so the raw canary in scene2 is excluded from active context
      updateSceneContext(world.store, world.scene2Id, {
        expectedRevision: 0,
        sceneEnabled: false,
        requestEnabled: false,
        requestText: null,
      });

      // 1. Live queued RunSnapshot serialized in SQLite runs.snapshot (unaware Yujin POV)
      const queuedRun = queued(world.store, world.chatId, '유진은 서하에게 미소 지었다.');
      const rawQueuedRow = world.store.db
        .prepare('SELECT snapshot FROM runs WHERE id=?')
        .get(queuedRun.id) as { snapshot: string };
      assertZeroCanary('1. runs.snapshot (queued)', rawQueuedRow.snapshot);
      expect(JSON.stringify(queuedRun.snapshot.narrative)).not.toContain(SCENE2_CANARY);
      expect(JSON.stringify(queuedRun.snapshot.logicalHistory)).not.toContain(SCENE2_CANARY);

      // 2. Settled RunSnapshot & NarrativeReceipt
      const settled = settleSnapshot(queuedRun.snapshot);
      assertZeroCanary('2. settleSnapshot', settled);
      assertZeroCanary('2. narrativeReceipt', queuedRun.snapshot.narrativeReceipt);
      world.store.finishRun(queuedRun.id, 'cancelled', 'cleanup');

      // Re-enable scene2 in scene_context and apply persisted restricted override via defaults.sceneOverrides (Sia #5)
      updateSceneContext(world.store, world.scene2Id, {
        expectedRevision: 1,
        sceneEnabled: true,
        requestEnabled: true,
        requestText: null,
      });
      world.store.narrativeLedger.updateFrame(world.chatId, {
        defaults: {
          defaultPerspective: {
            person: 'third',
            distance: 'limited',
            focalEntityId: world.yujinId,
          },
          sceneOverrides: {
            [world.scene2Id]: {
              kind: 'restricted',
              visibleText: '서하는 조용히 찻잔을 닦고 있었다.',
            },
          },
        },
      });

      // 3. Compiled ProviderRequest + ALL 5 protocol wire encodings
      const snap = await prepareWorldSnapshot(world, '유진은 서하에게 말을 걸었다.');
      const providerReq = buildMainProviderRequest(snap).request;
      assertZeroCanary('3. ProviderRequest', providerReq);
      expect(JSON.stringify(providerReq)).not.toContain(SCENE2_CANARY);
      const wires = encodeAllProtocols(providerReq);
      assertZeroCanary('3. Anthropic wire', wires.anthropic);
      assertZeroCanary('3. Vertex wire', wires.vertex);
      assertZeroCanary('3. Responses wire', wires.responses);
      assertZeroCanary('3. Chat wire', wires.chat);
      assertZeroCanary('3. Codex wire', wires.codex);
      expect(JSON.stringify(wires)).not.toContain(SCENE2_CANARY);

      // 4. knowledge.search (all 3 modes) & knowledge.read
      for (const mode of ['search', 'browse', 'relevant'] as const) {
        const res = executeTool(snap, {
          callId: `k-${mode}`,
          name: 'knowledge.search',
          args: mode === 'browse' ? { mode } : { mode, query: CANARY },
        });
        assertZeroCanary(`4. knowledge.search(${mode}).result`, res.result);
      }
      for (const res of roleResources(snap)) {
        const readRes = executeTool(snap, {
          callId: 'k-read',
          name: 'knowledge.read',
          args: { id: res.id },
        });
        assertZeroCanary(`4. knowledge.read(${res.id})`, readRes);
      }

      // 5. story.search & story.read (restricted scene uses visibleText, never raw canary!)
      const storySearch = executeTool(snap, {
        callId: 's-search',
        name: 'story.search',
        args: { query: CANARY },
      });
      assertZeroCanary('5. story.search.result', storySearch.result);
      const storySearchPastProse = executeTool(snap, {
        callId: 's-search-2',
        name: 'story.search',
        args: { query: SCENE2_CANARY },
      });
      expect(JSON.stringify(storySearchPastProse.result)).not.toContain(SCENE2_CANARY);
      const storyReadRestricted = executeTool(snap, {
        callId: 's-read-2',
        name: 'story.read',
        args: { sceneNumber: 2 },
      });
      assertZeroCanary('5. story.read(restricted)', storyReadRestricted);
      expect(JSON.stringify(storyReadRestricted)).toContain('서하는 조용히 찻잔을 닦고 있었다.');
      // Confirm original manuscript in sources table is 100% preserved!
      expect(JSON.stringify(storyReadRestricted)).not.toContain(SCENE2_CANARY);
      const latestEdit = world.store.db
        .prepare('SELECT text FROM source_edits WHERE source_id=? ORDER BY revision DESC LIMIT 1')
        .get(world.scene2Id) as { text: string };
      expect(latestEdit.text).toContain(SCENE2_CANARY);

      // 6. previewNextRequest + Story Guide request + cross-POV reuse block + untagged card block
      const preview = await previewNextRequest(
        world.store,
        world.chatId,
        '서하에게 인사를 건넨다.'
      );
      assertZeroCanary('6. previewNextRequest', preview);

      // Simulate a preview brief generated under Seoha POV (knows secret -> different policyHash)
      world.store.narrativeLedger.updateFrame(world.chatId, {
        defaults: {
          defaultPerspective: {
            person: 'third',
            distance: 'limited',
            focalEntityId: world.seohaId,
          },
          sceneOverrides: {
            [world.scene2Id]: {
              kind: 'restricted',
              visibleText: '서하는 조용히 찻잔을 닦고 있었다.',
            },
          },
        },
      });
      const seohaSnap = await prepareWorldSnapshot(world, '서하 시점');
      const seohaPolicyHash = seohaSnap.narrativeReceipt!.visibilityKey!;
      const poisonedPreviewBrief: StoryGuideBrief = {
        fingerprint: 'seoha-fp',
        text: `Seoha preview: ${CANARY}`,
        createdAt: new Date().toISOString(),
        parentRevision: seohaSnap.parentRevision,
        configRevision: 1,
        policyHash: seohaPolicyHash,
        origin: 'preview',
        modelTitle: 'Test Guide',
      };

      // Switch back to unaware Yujin POV
      world.store.narrativeLedger.updateFrame(world.chatId, {
        defaults: {
          defaultPerspective: {
            person: 'third',
            distance: 'limited',
            focalEntityId: world.yujinId,
          },
          sceneOverrides: {
            [world.scene2Id]: {
              kind: 'restricted',
              visibleText: '서하는 조용히 찻잔을 닦고 있었다.',
            },
          },
        },
      });
      const yujinSnap = await prepareWorldSnapshot(world, '유진 시점');
      expect(yujinSnap.narrativeReceipt!.visibilityKey).not.toBe(seohaPolicyHash);

      vi.stubGlobal('fetch', async () => sseResponse('유진 시점 새 가이드'));
      let guideCalls = 0;
      const guideRequests: WireRecord[] = [];
      const guideRes = await prepareStoryGuide(
        {
          ...yujinSnap,
          storyGuide: {
            revision: 1,
            config: {
              enabled: true,
              work: '안개 항구',
              reference: '',
              position: '',
              followCanon: false,
              webSearch: false,
            },
            cards: [
              {
                id: 'untagged-card',
                name: '한서하',
                aliases: ['서하'],
                speechRegister: `Untagged legacy card ${CANARY}`,
                catchphrases: [],
                relationships: '',
                coreTraits: '',
                updatedAt: new Date().toISOString(),
              },
              {
                id: 'seoha-pov-card',
                name: '한서하',
                aliases: ['서하'],
                speechRegister: `Seoha POV card ${CANARY}`,
                catchphrases: [],
                relationships: '',
                coreTraits: '',
                policyHash: seohaPolicyHash,
                updatedAt: new Date().toISOString(),
              },
            ],
          },
        },
        {
          signal: new AbortController().signal,
          authorize: (conn) => conn,
          onAttemptStart: (wire) => {
            guideCalls++;
            guideRequests.push(structuredClone(wire));
            return `g-${guideCalls}`;
          },
          onAttemptFinish: () => {},
        },
        {
          allowPreviewReuse: true,
          cachedBrief: poisonedPreviewBrief,
        }
      );
      expect(guideCalls).toBe(1);
      expect(guideRes.cached).toBe(false);
      assertZeroCanary('6. StoryGuide request', guideRequests);
      assertZeroCanary('6. StoryGuide brief', guideRes.brief);
      expect(guideRes.brief?.policyHash).toBe(yujinSnap.narrativeReceipt!.visibilityKey);

      // 7. Translation guide
      const translationGuide = currentChatTranslationGuide(world.store, world.chatId);
      assertZeroCanary('7. currentChatTranslationGuide', translationGuide);

      // 8. Illustration profiles, Story UI resolver, inline bot assets
      const illProfiles = defaultIllustrationProfiles(world.store, world.chatId);
      assertZeroCanary('8. defaultIllustrationProfiles', illProfiles);
      const resolver = storyUiAssetResolver(() => yujinSnap);
      assertZeroCanary('8. storyUiAssetResolver', {
        smile: resolver('smile'),
        namespaced: resolver('seoha/smile'),
      });
      assertZeroCanary(
        '8. collectInlineBotAssets',
        collectInlineBotAssets(yujinSnap.profile, yujinSnap.narrative)
      );

      // 9. db_query over all 13 agent_* views + direct narrative_epistemics probe (denied)
      const views = [
        'agent_resources',
        'agent_chats',
        'agent_messages',
        'agent_translations',
        'agent_notes',
        'agent_bookmarks',
        'agent_variables',
        'agent_illustrations',
        'agent_themes',
        'agent_usage',
        'agent_narrative_entities',
        'agent_narrative_relations',
        'agent_narrative_voice_seeds',
      ];
      for (const view of views) {
        const query =
          view === 'agent_messages'
            ? `SELECT * FROM ${view} WHERE id != '${world.scene2Id}'`
            : `SELECT * FROM ${view}`;
        const result = executeDbQuery(world.dbPath, { sql: query });
        assertZeroCanary(`9. db_query(${view})`, result);
      }
      expect(() =>
        executeDbQuery(world.dbPath, { sql: 'SELECT * FROM narrative_epistemics' })
      ).toThrow();
    });
  });

  describe('Suite C: Positive Epistemic, Lifecycle & Sia #1/#3/#4/#5 Regressions', () => {
    test('Sia #1 [P0]: private location facts (author-only, requires-secret, known-by) NEVER alter model location, while earlier public location survives and off-screen travel does not hijack scene', async () => {
      for (const visibilityCase of [
        { label: 'author-only', visibility: { kind: 'author-only' as const } },
        { label: 'requires-secret', visibility: 'secret' as const },
        { label: 'known-by-other', visibility: 'known-by-seoha' as const },
      ]) {
        const worldBase = seedWorld(VARIANT_ALPHA);
        const worldPrivate = seedWorld(VARIANT_ALPHA);

        // Both worlds have an earlier public location fact: bookshop -> station
        for (const w of [worldBase, worldPrivate]) {
          w.store.narrativeLedger.appendEvent(w.chatId, {
            sourceId: w.scene1Id,
            kind: 'fact',
            op: 'assert',
            claimId: 'loc-public',
            payload: {
              kind: 'fact',
              factType: 'location',
              locationId: w.stationId,
              textMd: '항구역으로 이동했다.',
              visibility: { kind: 'public' },
            },
          });
          // Off-screen single-character travel: minjae alone goes to beach -> MUST NOT hijack Yujin's scene!
          w.store.narrativeLedger.appendEvent(w.chatId, {
            sourceId: w.scene3Id,
            kind: 'fact',
            op: 'assert',
            claimId: 'minjae-solo-travel',
            payload: {
              kind: 'fact',
              factType: 'location',
              subjectEntityId: w.minjaeId,
              entityIds: [w.minjaeId],
              locationId: w.beachId,
              textMd: '민재 혼자 해변 순찰을 나갔다.',
              visibility: { kind: 'public' },
            },
          });
        }

        // Only worldPrivate gets a later private scene-wide location fact -> beach!
        const privateVisibility =
          visibilityCase.visibility === 'secret'
            ? { kind: 'requires-secret' as const, secretId: worldPrivate.epistemicId }
            : visibilityCase.visibility === 'known-by-seoha'
              ? { kind: 'known-by' as const, entityIds: [worldPrivate.seohaId] }
              : visibilityCase.visibility;
        worldPrivate.store.narrativeLedger.appendEvent(worldPrivate.chatId, {
          sourceId: worldPrivate.scene3Id,
          kind: 'fact',
          op: 'assert',
          claimId: 'loc-private',
          payload: {
            kind: 'fact',
            factType: 'location',
            locationId: worldPrivate.beachId,
            textMd: '해변의 비공개 이동',
            visibility: privateVisibility,
          },
        });

        const snapBase = await prepareWorldSnapshot(worldBase, '서하가 웃었다.', {
          [worldBase.scene2Id]: { kind: 'omitted' },
        });
        const snapPrivate = await prepareWorldSnapshot(worldPrivate, '서하가 웃었다.', {
          [worldPrivate.scene2Id]: { kind: 'omitted' },
        });

        // Must stay at 'station' (NOT drop back to default 'bookshop', and NEVER leak 'beach'!)
        expect(snapBase.narrative?.activeLocationId, visibilityCase.label).toBe(
          worldBase.stationId
        );
        expect(snapPrivate.narrative?.activeLocationId, visibilityCase.label).toBe(
          worldPrivate.stationId
        );
        expect(snapPrivate.narrative?.turnFrameMd, visibilityCase.label).toContain(
          '현재 장소: 항구역'
        );
        expect(snapPrivate.narrative?.turnFrameMd, visibilityCase.label).not.toContain(
          '현재 장소: 해변'
        );

        // Formal A/B wire-body equality
        const wireBase = encodeAllProtocols(buildMainProviderRequest(snapBase).request).vertex;
        const wirePrivate = encodeAllProtocols(
          buildMainProviderRequest(snapPrivate).request
        ).vertex;
        expect(normalizeIds(wireBase, worldBase), visibilityCase.label).toEqual(
          normalizeIds(wirePrivate, worldPrivate)
        );
      }

      // Positive control: public scene-wide location change to beach DOES update model location
      const worldPos = seedWorld(VARIANT_ALPHA);
      worldPos.store.narrativeLedger.appendEvent(worldPos.chatId, {
        sourceId: worldPos.scene3Id,
        kind: 'fact',
        op: 'assert',
        claimId: 'loc-beach-public',
        payload: {
          kind: 'fact',
          factType: 'location',
          locationId: worldPos.beachId,
          textMd: '두 사람은 해변으로 나왔다.',
          visibility: { kind: 'public' },
        },
      });
      const snapPos = await prepareWorldSnapshot(worldPos, '서하가 웃었다.');
      expect(snapPos.narrative?.activeLocationId).toBe(worldPos.beachId);
      expect(snapPos.narrative?.turnFrameMd).toContain('현재 장소: 해변');
    });

    test('Sia #3 [P0]: compaction checkpoint reuses on simple append & 1-shot reveal, invalidates on compacted-scene edit/restrict/POV switch, and agrees with currentState().usable', async () => {
      const world = seedWorld(VARIANT_ALPHA);
      const snapAtS3 = await prepareWorldSnapshot(world, '계속');
      const scopeKey = `chat:${world.chatId}`;
      const depKeyAtS3 = contextDependencyKey(snapAtS3, { compactedCount: 3 });
      const plan = {
        version: 1 as const,
        status: 'ready' as const,
        budget: {
          inputTokenLimit: 8192,
          estimator: 'o200k_base-v1' as const,
        },
        dependencyKey: depKeyAtS3,
        compacted: contextSourceRefs(snapAtS3),
        recentSourceRevisions: [],
        summary: '기존 3장면 요약',
        summaryCalls: 1,
        estimatedInputTokens: 300,
        usage: { modelCalls: 1, inputTokens: 100, outputTokens: 50, costUsd: 0 },
        error: null,
      };
      const checkpoint = {
        id: 'ck-s3',
        revision: 1,
        hash: checkpointHash(scopeKey, 1, plan),
      };
      world.store.db
        .prepare(
          'INSERT INTO context_checkpoints(id,scope_key,chat_id,revision,hash,origin,plan,created_at,activated) VALUES(?,?,?,?,?,?,?,?,1)'
        )
        .run(
          checkpoint.id,
          scopeKey,
          world.chatId,
          checkpoint.revision,
          checkpoint.hash,
          'auto',
          JSON.stringify(plan),
          new Date().toISOString()
        );
      world.store.db
        .prepare(
          'INSERT INTO context_heads(scope_key,chat_id,revision,checkpoint_id) VALUES(?,?,?,?)'
        )
        .run(scopeKey, world.chatId, checkpoint.revision, checkpoint.id);

      const checkReuse = async () => {
        const snap = await prepareWorldSnapshot(world, '다음 장면');
        const prepared = world.store.context.prepareRun(snap);
        const prev = world.store.context.previous(prepared);
        const current = world.store.context.current(world.chatId);
        expect(Boolean(prev)).toBe(current.usable);
        return { prevSummary: prev?.summary ?? null, usable: current.usable };
      };

      // 1. Same head -> reuses
      expect(await checkReuse()).toEqual({ prevSummary: '기존 3장면 요약', usable: true });

      // 2. Append Scene 4 -> STILL REUSES Scene 1..3 summary!
      const s4 = completedSource(
        world.store,
        world.chatId,
        '이윽고 저녁 노을이 항구에 내려앉았다.'
      );
      expect(await checkReuse()).toEqual({ prevSummary: '기존 3장면 요약', usable: true });

      // 3. Stage 1-shot revealAuthorizations on S4 (uncompacted turn) -> STILL REUSES Scene 1..3 summary!
      world.store.narrativeLedger.updateFrame(world.chatId, {
        direction: {
          revealAuthorizations: [{ secretId: world.epistemicId, scope: 'next-generation' }],
        },
      });
      expect(await checkReuse()).toEqual({ prevSummary: '기존 3장면 요약', usable: true });
      world.store.narrativeLedger.updateFrame(world.chatId, { direction: null });

      // 4. Restrict uncompacted Scene 4 -> STILL REUSES Scene 1..3 summary!
      world.store.narrativeLedger.updateFrame(world.chatId, {
        defaults: {
          defaultPerspective: {
            person: 'third',
            distance: 'limited',
            focalEntityId: world.yujinId,
          },
          sceneOverrides: {
            [s4.id]: { kind: 'restricted', visibleText: '노을만 조용히 졌다.' },
          },
        },
      });
      expect(await checkReuse()).toEqual({ prevSummary: '기존 3장면 요약', usable: true });

      // 5. Restrict compacted Scene 2 -> INVALIDATES!
      world.store.narrativeLedger.updateFrame(world.chatId, {
        defaults: {
          defaultPerspective: {
            person: 'third',
            distance: 'limited',
            focalEntityId: world.yujinId,
          },
          sceneOverrides: {
            [world.scene2Id]: { kind: 'restricted', visibleText: '서하는 침묵했다.' },
          },
        },
      });
      expect(await checkReuse()).toEqual({ prevSummary: null, usable: false });

      // 6. Remove restriction (return to original scope) -> REUSES AGAIN!
      world.store.narrativeLedger.updateFrame(world.chatId, {
        defaults: {
          defaultPerspective: {
            person: 'third',
            distance: 'limited',
            focalEntityId: world.yujinId,
          },
        },
      });
      expect(await checkReuse()).toEqual({ prevSummary: '기존 3장면 요약', usable: true });

      // 7. Switch POV to seoha (different policyKey) -> INVALIDATES; return to yujin -> REUSES!
      world.store.narrativeLedger.updateFrame(world.chatId, {
        defaults: {
          defaultPerspective: {
            person: 'third',
            distance: 'limited',
            focalEntityId: world.seohaId,
          },
        },
      });
      expect(await checkReuse()).toEqual({ prevSummary: null, usable: false });
      world.store.narrativeLedger.updateFrame(world.chatId, {
        defaults: {
          defaultPerspective: {
            person: 'third',
            distance: 'limited',
            focalEntityId: world.yujinId,
          },
        },
      });
      expect(await checkReuse()).toEqual({ prevSummary: '기존 3장면 요약', usable: true });

      // 8. Edit compacted Scene 1 raw text -> INVALIDATES!
      editSource(world.store, world.scene1Id, {
        text: '수정된 장면 1 원문',
        expectedRevision: 0,
      });
      expect(await checkReuse()).toEqual({ prevSummary: null, usable: false });
    });

    test('Sia #4 [P0]: epistemic state transitions never resurrect old perceivedMd (believes -> suspects -> unaware -> explicit text -> empty string -> retract -> branch switch)', async () => {
      const world = seedWorld(VARIANT_ALPHA);
      const oldBelief = '서하는 부모님의 오랜 지인이다.';

      // Baseline: believes with oldBelief
      const sBase = await prepareWorldSnapshot(world, '유진이 서하를 본다.');
      expect(sBase.narrative!.turnFrameMd).toContain(oldBelief);

      // Transition 1: believes -> suspects (omitting perceivedMd) -> oldBelief MUST NOT resurrect!
      const evSuspects = world.store.narrativeLedger.appendEvent(world.chatId, {
        sourceId: world.scene3Id,
        kind: 'epistemic',
        op: 'assert',
        claimId: 'ep-suspects',
        payload: {
          kind: 'epistemic',
          epistemicId: world.epistemicId,
          holderEntityId: world.yujinId,
          state: 'suspects',
        },
      });
      const sSuspects = await prepareWorldSnapshot(world, '유진이 고개를 갸웃한다.');
      expect(sSuspects.narrative!.turnFrameMd).not.toContain(oldBelief);

      // Transition 2: suspects -> unaware (omitting perceivedMd) -> oldBelief STILL MUST NOT resurrect!
      const evUnaware = world.store.narrativeLedger.appendEvent(world.chatId, {
        sourceId: world.scene3Id,
        kind: 'epistemic',
        op: 'assert',
        claimId: 'ep-unaware',
        payload: {
          kind: 'epistemic',
          epistemicId: world.epistemicId,
          holderEntityId: world.yujinId,
          state: 'unaware',
        },
      });
      const sUnaware = await prepareWorldSnapshot(world, '유진이 찻잔을 든다.');
      expect(sUnaware.narrative!.turnFrameMd).not.toContain(oldBelief);

      // Transition 3: unaware WITH explicit new misconception text -> preserved!
      world.store.narrativeLedger.appendEvent(world.chatId, {
        sourceId: world.scene3Id,
        kind: 'epistemic',
        op: 'assert',
        claimId: 'ep-unaware-misconception',
        payload: {
          kind: 'epistemic',
          epistemicId: world.epistemicId,
          holderEntityId: world.yujinId,
          state: 'unaware',
          perceivedMd: '유진은 서하가 최근 이사 온 사람이라고 생각한다.',
        },
      });
      const sNewText = await prepareWorldSnapshot(world, '유진이 묻는다.');
      expect(sNewText.narrative!.turnFrameMd).toContain(
        '유진은 서하가 최근 이사 온 사람이라고 생각한다.'
      );
      expect(sNewText.narrative!.turnFrameMd).not.toContain(oldBelief);

      // Transition 4: explicit empty string clears text cleanly
      world.store.narrativeLedger.appendEvent(world.chatId, {
        sourceId: world.scene3Id,
        kind: 'epistemic',
        op: 'assert',
        claimId: 'ep-empty',
        payload: {
          kind: 'epistemic',
          epistemicId: world.epistemicId,
          holderEntityId: world.yujinId,
          state: 'believes',
          perceivedMd: '',
        },
      });
      const sEmpty = await prepareWorldSnapshot(world, '유진이 침묵한다.');
      expect(sEmpty.narrative!.turnFrameMd).not.toContain(oldBelief);
      expect(sEmpty.narrative!.turnFrameMd).not.toContain('최근 이사 온 사람');

      // Retract all overrides on this branch -> restores original baseline belief!
      for (const claimId of [
        'ep-empty',
        'ep-unaware-misconception',
        evUnaware.claimId,
        evSuspects.claimId,
      ]) {
        world.store.narrativeLedger.appendEvent(world.chatId, {
          sourceId: world.scene3Id,
          kind: 'epistemic',
          op: 'retract',
          claimId,
          payload: {
            kind: 'epistemic',
            epistemicId: world.epistemicId,
            holderEntityId: world.yujinId,
            state: 'unaware',
          },
        });
      }
      const sRetracted = await prepareWorldSnapshot(world, '유진이 다시 생각한다.');
      expect(sRetracted.narrative!.turnFrameMd).toContain(oldBelief);

      // Branch switch isolation: rewind to scene1 and create sibling branch
      rewindChatBranch(world.store, world.chatId, {
        toSourceId: world.scene1Id,
        expectedHeadRevision: world.scene3Id,
      });
      const altScene = completedSource(world.store, world.chatId, '다른 분기 장면');
      world.store.narrativeLedger.appendEvent(world.chatId, {
        sourceId: altScene.id,
        kind: 'epistemic',
        op: 'assert',
        claimId: 'alt-unaware',
        payload: {
          kind: 'epistemic',
          epistemicId: world.epistemicId,
          holderEntityId: world.yujinId,
          state: 'unaware',
        },
      });
      const sAlt = await prepareWorldSnapshot(world, '다른 분기');
      expect(sAlt.narrative!.turnFrameMd).not.toContain(oldBelief);
      // Switch back to scene3 branch -> baseline belief intact!
      selectChatBranch(world.store, world.chatId, {
        targetHeadRevision: world.scene3Id,
        expectedHeadRevision: altScene.id,
      });
      const sBack = await prepareWorldSnapshot(world, '원래 분기');
      expect(sBack.narrative!.turnFrameMd).toContain(oldBelief);
    });

    test('Sia #5 [P1]: stale or blank restricted scene override fails closed to omitted (NEVER silently falls back to verbatim prose)', async () => {
      const world = seedWorld(VARIANT_ALPHA);
      const staleHash = '0'.repeat(64);
      world.store.narrativeLedger.updateFrame(world.chatId, {
        defaults: {
          defaultPerspective: {
            person: 'third',
            distance: 'limited',
            focalEntityId: world.yujinId,
          },
          sceneOverrides: {
            [world.scene2Id]: {
              kind: 'restricted',
              visibleText: '대체문이지만 해시가 오래됨',
              sourceHash: staleHash,
            },
          },
        },
      });

      const snapStale = await prepareWorldSnapshot(world, '유진이 문을 닫는다.');
      const reqJson = JSON.stringify(buildMainProviderRequest(snapStale).request);
      expect(reqJson).not.toContain(VARIANT_ALPHA.truthMd);
      expect(reqJson).not.toContain('대체문이지만 해시가 오래됨');
      const readStale = executeTool(snapStale, {
        callId: 'r-stale',
        name: 'story.read',
        args: { sceneNumber: 2 },
      });
      expect(readStale).toMatchObject({ denied: true, result: { code: 'RESOURCE_UNAVAILABLE' } });

      // Blank visibleText also fails closed to omitted!
      world.store.narrativeLedger.updateFrame(world.chatId, {
        defaults: {
          defaultPerspective: {
            person: 'third',
            distance: 'limited',
            focalEntityId: world.yujinId,
          },
          sceneOverrides: {
            [world.scene2Id]: {
              kind: 'restricted',
              visibleText: '   ',
            },
          },
        },
      });
      const snapBlank = await prepareWorldSnapshot(world, '유진이 문을 닫는다.');
      expect(JSON.stringify(buildMainProviderRequest(snapBlank).request)).not.toContain(
        VARIANT_ALPHA.truthMd
      );
    });

    test('hint_only emits permittedCluesMd while withholding truthMd and revealConditionMd', async () => {
      const world = seedWorld(VARIANT_ALPHA);
      world.store.narrativeLedger.updateFrame(world.chatId, {
        defaults: {
          defaultPerspective: {
            person: 'third',
            distance: 'limited',
            focalEntityId: world.yujinId,
          },
          creativeOverrides: {
            context: { voice: 'situational', epistemicMode: 'hint_only', preloadActiveCast: true },
          },
        },
      });
      world.store.db
        .prepare("UPDATE narrative_epistemics SET disclosure_policy='hint_only' WHERE id=?")
        .run(world.epistemicId);

      const snap = await prepareWorldSnapshot(world, '유진은 서하에게 차를 권하며 말을 걸었다.');
      const frame = snap.narrative!.turnFrameMd;
      expect(frame).toContain(VARIANT_ALPHA.permittedCluesMd);
      expect(frame).not.toContain(VARIANT_ALPHA.truthMd);
      expect(frame).not.toContain(VARIANT_ALPHA.revealConditionMd);
    });

    test('dramatic_irony calmly separates truthMd from focal perception with zero lecturing phrases (#22)', async () => {
      const world = seedWorld(VARIANT_ALPHA);
      world.store.db
        .prepare("UPDATE narrative_epistemics SET disclosure_policy='dramatic_irony' WHERE id=?")
        .run(world.epistemicId);
      world.store.narrativeLedger.updateFrame(world.chatId, {
        defaults: {
          defaultPerspective: {
            person: 'third',
            distance: 'limited',
            focalEntityId: world.yujinId,
          },
          creativeOverrides: {
            context: {
              voice: 'situational',
              epistemicMode: 'dramatic_irony',
              preloadActiveCast: true,
            },
          },
        },
      });

      const snap = await prepareWorldSnapshot(world, '유진은 서하와 마주 앉았다.');
      const frame = snap.narrative!.turnFrameMd;
      expect(frame).toContain(VARIANT_ALPHA.truthMd);
      expect(frame).toContain('서하는 부모님의 오랜 지인이다.');
      expect(frame).not.toContain(VARIANT_ALPHA.revealConditionMd);
      expect(frame).not.toMatch(/\b(DO NOT|NEVER|MUST NOT)\b|절대 금지|누설 금지/u);
    });

    test('1-shot revealAuthorizations unlocks truthMd for 1 run only and vanishes on next turn unless ledger records knows', async () => {
      const world = seedWorld(VARIANT_ALPHA);
      world.store.narrativeLedger.updateFrame(world.chatId, {
        direction: {
          revealAuthorizations: [
            {
              secretId: world.epistemicId,
              intendedRecipients: [world.yujinId],
              scope: 'next-generation',
            },
          ],
        },
      });

      const runN = queued(world.store, world.chatId, '서하가 마침내 입을 열었다.');
      expect(runN.snapshot.narrative?.turnFrameMd).toContain(VARIANT_ALPHA.truthMd);
      expect(runN.snapshot.narrativeReceipt?.authorizedSecretIds).toEqual([world.epistemicId]);
      world.store.startRun(runN.id);
      const nextScene = world.store.completeRun(runN.id, '서하가 작은 상자를 꺼내 보였다.', {
        modelCalls: 1,
        inputTokens: 10,
        outputTokens: 10,
        costUsd: 0,
      });

      const snapNext = await prepareWorldSnapshot(world, '유진은 상자를 바라보았다.');
      expect(snapNext.narrative?.turnFrameMd).not.toContain(VARIANT_ALPHA.truthMd);
      expect(snapNext.narrativeReceipt?.authorizedSecretIds).toEqual([]);

      world.store.narrativeLedger.appendEvent(world.chatId, {
        sourceId: nextScene.id,
        kind: 'epistemic',
        op: 'assert',
        payload: {
          kind: 'epistemic',
          epistemicId: world.epistemicId,
          holderEntityId: world.yujinId,
          state: 'knows',
        },
      });
      const snapAfterLedger = await prepareWorldSnapshot(world, '유진은 진실을 되새겼다.');
      expect(snapAfterLedger.narrative?.turnFrameMd).toContain(VARIANT_ALPHA.truthMd);
    });

    test('POV switch seoha (knows) -> yujin (unaware) removes secrets and updates contextDependencyKey while resume-state & legacy chats stay untouched', async () => {
      const { store: legacyStore } = makeStore();
      const legacyChat = createFixtureChat(legacyStore, 'Legacy Parity');
      const legacySnap: RunSnapshot = {
        chatId: legacyChat.id,
        parentRevision: legacyChat.headRevision,
        settingsRevision: legacyChat.settingsRevision,
        settings: legacyChat.settings,
        request: '안녕하세요',
        history: legacyStore.history(legacyChat.headRevision),
        resources: [],
      };
      const legacyFrozen = freezeReservationSnapshot(legacyStore, legacySnap, {
        purpose: 'preview-main',
        executionClock: FIXED_CLOCK,
      });
      expect(legacyFrozen.narrative).toBeUndefined();
      expect(legacyFrozen.narrativeReceipt).toBeUndefined();
      expect(contextDependencyKey(legacyFrozen)).toBe(contextDependencyKey(legacySnap));

      const world = seedWorld(VARIANT_ALPHA);
      world.store.narrativeLedger.updateFrame(world.chatId, {
        defaults: {
          defaultPerspective: {
            person: 'third',
            distance: 'limited',
            focalEntityId: world.seohaId,
          },
        },
      });
      const snapSeoha = await prepareWorldSnapshot(world, '서하는 유진을 바라보며 긴장했다.');
      expect(snapSeoha.narrative!.turnFrameMd).toContain(VARIANT_ALPHA.truthMd);
      expect(snapSeoha.narrative!.turnFrameMd).toContain(VARIANT_ALPHA.secretRelSummary);
      const keySeoha = contextDependencyKey(snapSeoha);

      world.store.narrativeLedger.updateFrame(world.chatId, {
        defaults: {
          defaultPerspective: {
            person: 'third',
            distance: 'limited',
            focalEntityId: world.yujinId,
          },
        },
      });
      const snapYujin = await prepareWorldSnapshot(world, '유진은 서하에게 인사를 건넸다.');
      expect(snapYujin.narrative!.turnFrameMd).not.toContain(VARIANT_ALPHA.truthMd);
      expect(snapYujin.narrative!.turnFrameMd).not.toContain(VARIANT_ALPHA.secretRelSummary);
      expect(snapYujin.narrative!.turnFrameMd).not.toContain(VARIANT_ALPHA.gatedVoiceText);
      const keyYujin = contextDependencyKey(snapYujin);
      expect(keyYujin).not.toBe(keySeoha);

      // resume-state NEVER re-queries mutable DB!
      world.store.narrativeLedger.updateFrame(world.chatId, {
        defaults: {
          defaultPerspective: {
            person: 'third',
            distance: 'limited',
            focalEntityId: world.seohaId,
          },
        },
      });
      const resumed = freezeReservationSnapshot(world.store, snapYujin, {
        purpose: 'resume-state',
      });
      expect(resumed.narrative?.visibilityKey).toBe(snapYujin.narrative?.visibilityKey);
      expect(resumed.narrative?.turnFrameMd).not.toContain(VARIANT_ALPHA.truthMd);
    });

    test('unknown limited POV (Lia L4) and null epistemicId / empty known-by entityIds (Lia S3) fail closed', () => {
      const world = seedWorld(VARIANT_ALPHA);
      const orphanSecretRel = createRelation(world.store, world.workId, {
        fromEntityId: world.seohaId,
        toEntityId: world.minjaeId,
        relationKind: 'secret-pact',
        direction: 'mutual',
        summaryMd: 'NULL_EPISTEMIC_SECRET_REL',
        visibility: 'secret',
        epistemicId: null,
      }).relation;
      const emptyKnownBySeed = createVoiceSeed(world.store, world.workId, {
        entityId: world.seohaId,
        title: '빈 known-by 시드',
        channel: 'dialogue',
        textMd: 'EMPTY_KNOWN_BY_VOICE_SEED',
        visibility: { kind: 'known-by', entityIds: [] },
        priority: 99,
      }).voiceSeed;

      const graph = readNarrativeGraph(world.store.db, world.workId);
      const replay = replayNarrativeLedger({ epistemics: graph.epistemics }, [], []);

      const unknownPov = evaluateNarrativeVisibility(
        graph,
        replay,
        {
          audience: 'writer',
          narration: 'limited',
          epistemicMode: 'strict',
          authorizedSecretIds: [],
          branchHead: null,
        },
        []
      );
      expect(JSON.stringify(unknownPov)).not.toContain(VARIANT_ALPHA.truthMd);
      expect(unknownPov.relations.some((r) => r.id === orphanSecretRel.id)).toBe(false);
      expect(unknownPov.voiceSeeds.some((s) => s.id === emptyKnownBySeed.id)).toBe(false);

      const seohaPov = evaluateNarrativeVisibility(
        graph,
        replay,
        {
          focalEntityId: world.seohaId,
          audience: 'writer',
          narration: 'limited',
          epistemicMode: 'strict',
          authorizedSecretIds: [],
          branchHead: null,
        },
        []
      );
      expect(seohaPov.relations.some((r) => r.id === orphanSecretRel.id)).toBe(false);
      expect(seohaPov.voiceSeeds.some((s) => s.id === emptyKnownBySeed.id)).toBe(false);

      const omniscientPov = evaluateNarrativeVisibility(
        graph,
        replay,
        {
          audience: 'writer',
          narration: 'omniscient',
          epistemicMode: 'strict',
          authorizedSecretIds: [],
          branchHead: null,
        },
        []
      );
      expect(omniscientPov.voiceSeeds.some((s) => s.id === emptyKnownBySeed.id)).toBe(false);
    });

    test('Verifier #1 [P0]: prepareInputContext reuse + publishPrepared() AND store.context.edit() succeed when an uncompacted later scene has restricted override & sceneContext', async () => {
      const world = seedWorld(VARIANT_ALPHA);
      const s4 = completedSource(world.store, world.chatId, '장면 4: 아직 요약되지 않은 최신 장면');
      // Give uncompacted scene 4 BOTH a sceneContext revision AND a restricted override!
      updateSceneContext(world.store, s4.id, {
        expectedRevision: 0,
        sceneEnabled: true,
        requestEnabled: false,
        requestText: null,
      });
      world.store.narrativeLedger.updateFrame(world.chatId, {
        defaults: {
          defaultPerspective: {
            person: 'third',
            distance: 'limited',
            focalEntityId: world.yujinId,
          },
          sceneOverrides: {
            [s4.id]: { kind: 'restricted', visibleText: '장면 4 대체 요약문' },
          },
        },
      });

      // Seed a valid compacted checkpoint covering scenes 1..3 (compactedCount = 3)
      const snapS4 = await prepareWorldSnapshot(world, '다음 장면');
      const scopeKey = `chat:${world.chatId}`;
      const depKey3 = contextDependencyKey(snapS4, { compactedCount: 3 });
      const compacted3 = contextSourceRefs(snapS4).slice(0, 3);
      const plan = {
        version: 1 as const,
        status: 'ready' as const,
        budget: { inputTokenLimit: 32_768, estimator: 'o200k_base-v1' as const },
        dependencyKey: depKey3,
        compacted: compacted3,
        recentSourceRevisions: [s4.id],
        summary: '기존 장면 1-3 요약',
        summaryCalls: 1,
        estimatedInputTokens: 500,
        usage: { modelCalls: 1, inputTokens: 100, outputTokens: 50, costUsd: 0 },
        error: null,
      };
      const checkpoint = { id: 'ck-v1', revision: 1, hash: checkpointHash(scopeKey, 1, plan) };
      world.store.db
        .prepare(
          'INSERT INTO context_checkpoints(id,scope_key,chat_id,revision,hash,origin,plan,created_at,activated) VALUES(?,?,?,?,?,?,?,?,1)'
        )
        .run(
          checkpoint.id,
          scopeKey,
          world.chatId,
          checkpoint.revision,
          checkpoint.hash,
          'auto',
          JSON.stringify(plan),
          new Date().toISOString()
        );
      world.store.db
        .prepare(
          'INSERT INTO context_heads(scope_key,chat_id,revision,checkpoint_id) VALUES(?,?,?,?)'
        )
        .run(scopeKey, world.chatId, checkpoint.revision, checkpoint.id);

      // 1. prepareInputContext early-return reuse + publishPrepared MUST NOT throw INVALID_CONTEXT_PLAN!
      const runBase = world.store.context.prepareRun(snapS4);
      const previous = world.store.context.previous(runBase);
      expect(previous?.summary).toBe('기존 장면 1-3 요약');
      const reused = await prepareInputContext(
        runBase,
        {
          signal: new AbortController().signal,
          authorize: (c) => c,
          onInput: () => {},
          onToolEvent: () => {},
          onProgress: () => {},
          onAttemptStart: () => 'unused',
          onAttemptFinish: () => {},
          summaryModel: snapS4.profile!.models.main!,
        },
        previous
      );
      expect(reused.usage.modelCalls).toBe(0);
      expect(reused.snapshot.contextPlan?.dependencyKey).toBe(depKey3);
      expect(() =>
        world.store.context.publishPrepared(reused.snapshot, { origin: 'automatic' })
      ).not.toThrow();

      // 2. store.context.edit() with uncompacted scene 4 carrying restricted override & sceneContext MUST NOT throw!
      const editedDetail = world.store.context.edit(
        world.chatId,
        {
          expectedRevision: 1,
          expectedHeadRevision: s4.id,
          idempotencyKey: 'edit-summary-with-uncompacted-override',
          summary: '작가가 직접 다듬은 장면 1-3 요약',
        },
        snapS4
      );
      expect(editedDetail.checkpoint?.plan.summary).toBe('작가가 직접 다듬은 장면 1-3 요약');
      expect(editedDetail.usable).toBe(true);
    });

    test('Verifier #2 [P0]: sceneOverrides survive forkChat and backup/restore via atSceneIndex remap (even when ONLY sceneOverrides exist) and strip cleanly on episode handover', async () => {
      const { store } = makeStore();
      const work = store.product.content({
        format: NATIVE_WORK_FORMAT,
        kind: 'bot',
        title: '백업 오버라이드 테스트',
        description: '',
        work: { ...createEmptyNativeWork('novel'), premiseMd: '전제', worldMd: '세계' },
      }) as NativeWorkContent;
      const chat = store.createChat('오버라이드 원본', { botId: work.id });
      configureModels(store, chat.id, false);

      const s1 = completedSource(store, chat.id, '장면 1: 공개 도입');
      const s2 = completedSource(store, chat.id, '장면 2: SECRET_RESTRICTED_PROSE_7711');
      const s3 = completedSource(store, chat.id, '장면 3: SECRET_OMITTED_PROSE_8822');

      // Set ONLY sceneOverrides (no defaultPerspective / creativeOverrides / autoExtract!)
      store.narrativeLedger.updateFrame(chat.id, {
        defaults: {
          sceneOverrides: {
            [s2.id]: { kind: 'restricted', visibleText: '장면 2의 안전한 대체문' },
            [s3.id]: { kind: 'omitted' },
          },
        },
      });

      // 1. forkChat remaps sceneOverrides to new forked sourceIds!
      const forked = forkChat(store, chat.id, {
        fromRevision: s3.id,
        idempotencyKey: 'fork-scene-overrides',
      });
      const forkedHistory = store.history(forked.headRevision);
      expect(forkedHistory).toHaveLength(3);
      expect(forkedHistory[1]!.revision).not.toBe(s2.id);
      const forkedFrame = store.narrativeLedger.readFrame(forked.id);
      expect(forkedFrame.defaults.sceneOverrides).toEqual({
        [forkedHistory[1]!.revision]: { kind: 'restricted', visibleText: '장면 2의 안전한 대체문' },
        [forkedHistory[2]!.revision]: { kind: 'omitted' },
      });

      // Confirm forked chat strictly hides verbatim secret prose through resolveNarrativeContext!
      const forkedProfile = store.product.snapshot(forked.id, 'inspect', forked.headRevision);
      let forkedFrozen = freezeReservationSnapshot(
        store,
        {
          chatId: forked.id,
          parentRevision: forked.headRevision,
          settingsRevision: forked.settingsRevision,
          settings: forked.settings,
          request: '이어 써 주세요.',
          history: forkedHistory,
          resources: store.product.resources(forked.id, forkedProfile),
          profile: forkedProfile,
        },
        { purpose: 'preview-main', executionClock: FIXED_CLOCK }
      );
      if (nativeRisuPending(forkedFrozen) || nativeRisuPresetPending(forkedFrozen)) {
        forkedFrozen = await prepareNativeRisuRun(forkedFrozen);
      }
      const forkedPromptJson = JSON.stringify(
        buildMainProviderRequest(compileSnapshotPrompt(forkedFrozen)).request
      );
      expect(forkedPromptJson).toContain('장면 2의 안전한 대체문');
      expect(forkedPromptJson).not.toContain('SECRET_RESTRICTED_PROSE_7711');
      expect(forkedPromptJson).not.toContain('SECRET_OMITTED_PROSE_8822');

      // 2. JSON backup export + import into fresh Store preserves & remaps sceneOverrides cleanly!
      const jsonCopy = captureChatCopy(store, chat.id);
      expect(jsonCopy.state.narrativeDefaults).toBeUndefined();
      expect(jsonCopy.state.narrativeSceneOverrides).toEqual([
        {
          atSceneIndex: 1,
          override: { kind: 'restricted', visibleText: '장면 2의 안전한 대체문' },
        },
        { atSceneIndex: 2, override: { kind: 'omitted' } },
      ]);
      const resources = captureResourceBundle(
        store,
        [{ kind: 'content', id: work.id }],
        'preserve'
      );
      const jsonBackup: ChatBackup = {
        format: CHAT_BACKUP_FORMAT,
        version: CHAT_BACKUP_VERSION,
        createdAt: new Date().toISOString(),
        title: chat.title,
        resources: resources as ChatBackup['resources'],
        chats: [jsonCopy],
      };
      const { store: targetStore } = makeStore();
      const restored = await importChatBackup(targetStore, {
        backup: jsonBackup,
        idempotencyKey: 'restore-scene-overrides',
      });
      const restoredHistory = targetStore.history(restored.chat.headRevision);
      const restoredFrame = targetStore.narrativeLedger.readFrame(restored.chat.id);
      expect(restoredFrame.defaults.sceneOverrides).toEqual({
        [restoredHistory[1]!.revision]: {
          kind: 'restricted',
          visibleText: '장면 2의 안전한 대체문',
        },
        [restoredHistory[2]!.revision]: { kind: 'omitted' },
      });

      // Invalid out-of-range atSceneIndex in backup is rejected with 400 CHAT_BACKUP_INVALID
      const badBackup = structuredClone(jsonBackup);
      badBackup.chats[0]!.state.narrativeSceneOverrides![0]!.atSceneIndex = 99;
      await expect(
        importChatBackup(targetStore, { backup: badBackup, idempotencyKey: 'bad-scene-override' })
      ).rejects.toMatchObject({ code: 'CHAT_BACKUP_INVALID' });

      // 3. Episode handover strips old-episode sceneOverrides (fresh episode has no old sourceIds)
      const currentBot = store.product.available('content', work.id);
      const handed = applyEpisodeHandover(store, chat.id, {
        mode: 'merge-bot',
        expectedBotRevision: currentBot.revision,
        loreEntries: [{ name: '1부 요약', keys: ['도입'], content: '요약', constant: true }],
        chatTitle: '2부 세션',
      });
      expect(
        store.narrativeLedger.readFrame(handed.chat.id).defaults.sceneOverrides
      ).toBeUndefined();
      expect(s1.id).toBeTruthy();
    });

    test('Verifier #4a [P1]: Legacy Risu chat with 0 graph entities and sceneOverrides still filters Story Guide history via resolveVisibleContextForChat', () => {
      const { store } = makeStore();
      const legacyChat = createFixtureChat(store, '레거시 스토리 가이드 제한');
      const s1 = completedSource(store, legacyChat.id, '공개 장면 1');
      const s2 = completedSource(store, legacyChat.id, 'LEGACY_SECRET_SCENE_PROSE_5544');
      store.narrativeLedger.updateFrame(legacyChat.id, {
        defaults: {
          sceneOverrides: {
            [s2.id]: { kind: 'restricted', visibleText: '대체된 레거시 장면 2' },
          },
        },
      });

      const resolved = resolveVisibleContextForChat(store, legacyChat.id, 'story-guide');
      expect(resolved).toBeDefined();
      const scene2 = resolved!.visible.history.find((h) => h.sourceId === s2.id);
      expect(scene2).toMatchObject({ kind: 'restricted', visibleText: '대체된 레거시 장면 2' });
      expect(JSON.stringify(resolved!.visible.history)).not.toContain(
        'LEGACY_SECRET_SCENE_PROSE_5544'
      );
      expect(s1.id).toBeTruthy();
    });
  });
});
