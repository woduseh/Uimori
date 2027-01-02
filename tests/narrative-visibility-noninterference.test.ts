import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { encodeAnthropic } from '../core/anthropic-protocol.js';
import { collectInlineBotAssets } from '../core/bot-asset-placement.js';
import { buildCodexNativeRequest } from '../core/codex-protocol.js';
import { CHAT_BACKUP_FORMAT, CHAT_BACKUP_VERSION } from '../core/chat-backup.js';
import {
  isLegacyRisuContent,
  isNativeWorkContent,
  NATIVE_WORK_FORMAT,
  type NativeWorkContent,
} from '../core/content-model.js';
import type { EpistemicMode } from '../core/creative-policy.js';
import { isNativeCreativeProgram } from '../core/creative-preset.js';
import {
  nativeWorkSelectedVisualCandidates,
  nativeWorkSelectedVoiceCandidates,
} from '../core/lore-selection.js';
import { replayNarrativeLedger } from '../core/narrative-ledger.js';
import { evaluateNarrativeVisibility } from '../core/narrative-visibility.js';
import { createEmptyNativeWork } from '../core/native-work.js';
import { encodeChat } from '../core/openai-chat-protocol.js';
import { encodeResponses } from '../core/openai-protocol.js';
import type { ModelPreset, PromptPreset } from '../core/product.js';
import { createDefaultRisuPrompt } from '../core/prompt-defaults.js';
import { buildMainInput, executeTool, roleResources } from '../core/writer-tools.js';
import { sha256Hex } from '../core/sha256.js';
import { translationReader } from '../core/translation-context.js';
import type { ProviderRequest } from '../core/transport.js';
import type { RunSnapshot } from '../core/types.js';
import { encodeVertex } from '../core/vertex-protocol.js';
import { importCraftedChatArchive } from './fixtures/chat-archive.js';
import { captureChatCopy } from '../server/chat/chat-copy.js';
import { forkChat } from '../server/chat/chat-fork.js';
import { captureNativeMessageChanges } from '../server/chat/native-message-changes.js';
import { updateSceneContext } from '../server/chat/scene-context.js';
import { rewindChatBranch, selectChatBranch } from '../server/chat/scene-tree.js';
import { editSource } from '../server/chat/source-editing.js';
import { executeDbQuery } from '../server/db/db-query.js';
import { executionSnapshot, settleSnapshot } from '../server/execution/execution-snapshot.js';
import { buildSemanticHostContext, requestInput } from '../server/execution/main-host-context.js';
import { buildMainProviderRequest } from '../server/execution/main-request.js';
import { previewNextRequest } from '../server/execution/request-preview.js';
import { freezeReservationSnapshot } from '../server/execution/reservation-snapshot.js';
import { captureTranslationReferences } from '../server/execution/translation-context.js';
import { currentChatTranslationGuide } from '../server/execution/translation-guide.js';
import { storeImage } from '../server/illustration/image-storage.js';
import { planInputContext, seedContextPlan } from '../server/story/context-planning.js';
import { selectLoreContext } from '../server/story/lore-context.js';
import { defaultIllustrationProfiles } from '../server/illustration/illustration-profile-defaults.js';
import { builtinPromptTemplate } from '../server/library/builtin-prompts.js';
import {
  createEntity,
  createEpistemic,
  createRelation,
  createVoiceSeed,
  readNarrativeGraph,
  updateEntity,
  updateEpistemic,
  updateRelation,
  updateVoiceSeed,
  upsertEpistemicHolder,
} from '../server/library/narrative-graph-store.js';
import { sourceTimeContext } from '../server/execution/translation-job-helpers.js';
import { compileSnapshotPrompt } from '../server/library/prompt-snapshot.js';
import { applyWorkspacePromptPreset, promptWorkspace } from '../server/library/prompt-workspace.js';
import { captureResourceBundle } from '../server/library/resource-bundle.js';
import { nativeRisuPresetPending } from '../server/risu/risu-native-preset.js';
import { nativeRisuPending, prepareNativeRisuRun } from '../server/risu/risu-native-run.js';
import { Store } from '../server/store.js';
import { contextDependencyKey } from '../server/story/context-dependency.js';
import { loreSelectionInputHash, loreSelectionTargets } from '../server/story/lore-selection.js';
import { resolveVisibleContextForChat } from '../server/story/narrative-context.js';
import { storyUiAssetResolver } from '../server/story/story-ui-assets.js';
import { createFixtureChat } from './fixtures/chat.js';
import { selectWithMockJev } from './fixtures/lore-selection.js';
import { updateTestProfile } from './fixtures/model-workspace.js';
import { completedSource, queued } from './fixtures/story.js';

const stores: Store[] = [];
const tempDirs: string[] = [];

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64'
);
const FIXED_CLOCK = () => ({ iso: '2026-12-16T00:00:00.000Z', unix: 1_797_379_200 });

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

function configureModels(store: Store, chatId: string, phemeFocusName?: string) {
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
  if (phemeFocusName) {
    const pheme = builtinPromptTemplate('pheme-novel')!;
    const program = structuredClone(pheme.program);
    if (!isNativeCreativeProgram(program)) throw new Error('expected a native writing prompt');
    program.defaultPolicy.context.epistemicMode = 'strict';
    program.defaultPolicy.perspective = {
      person: 'third',
      distance: 'limited',
      focalCharacterName: phemeFocusName,
      unreliableNarrator: false,
    };
    const preset = store.product.promptPreset({
      title: pheme.title,
      role: 'main',
      program,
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
  const profile = store.profiles.get(chatId);
  updateTestProfile(store, chatId, {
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

function setWorkScene(
  { store, workId, bookshopId }: Pick<SeededWorld, 'store' | 'workId' | 'bookshopId'>,
  focalEntityId: string,
  epistemicMode: EpistemicMode = 'strict'
) {
  const latest = store.product.stored('content', workId);
  if (!isNativeWorkContent(latest)) throw new Error('expected a native work');
  const { id, revision, ...rest } = latest;
  store.product.content(
    {
      ...rest,
      expectedRevision: revision,
      work: {
        ...latest.work,
        defaultLocationId: bookshopId,
        policy: {
          perspective: { person: 'third', distance: 'limited', focalEntityId },
          context: { epistemicMode },
        },
      },
    },
    id
  );
}

function seedWorld(
  variant: SecretVariant,
  options: { hybridRisu?: boolean; pheme?: boolean } = {}
): SeededWorld {
  const { store, dbPath } = makeStore();
  const storedImgHash = putPng(store, TINY_PNG);

  let workId: string;
  let chatId: string;

  if (options.hybridRisu) {
    const legacy = createFixtureChat(store, '안개 항구 하이브리드');
    chatId = legacy.id;
    workId = legacy.botId;
    const existing = store.product.stored('content', workId);
    if (isLegacyRisuContent(existing)) {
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
  } else {
    const work = store.product.content({
      format: NATIVE_WORK_FORMAT,
      kind: 'bot',
      title: '안개 항구의 밤',
      description: '항구 도시의 서사',
      work: {
        ...createEmptyNativeWork(),
        premiseMd: '안개 낀 항구 도시 오르카에서 오래된 약속이 흔들린다.',
        worldMd: '석조 부두와 등대, 그리고 밤마다 울리는 안개 고동.',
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

  // A hybrid Risu card has no work policy. Exercise the same limited, strict
  // perspective via its active writing prompt and via the native work itself.
  if (!options.hybridRisu) setWorkScene({ store, workId, bookshopId: bookshop.id }, yujin.id);
  configureModels(store, chatId, options.hybridRisu || options.pheme ? yujin.name : undefined);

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

async function prepareWorldSnapshot(world: SeededWorld, request: string): Promise<RunSnapshot> {
  const chat = world.store.chat(world.chatId);
  const profile = world.store.profiles.snapshot(world.chatId, 'inspect', chat.headRevision);
  const base: RunSnapshot = {
    chatId: world.chatId,
    parentRevision: chat.headRevision,
    settingsRevision: chat.settingsRevision,
    settings: chat.settings,
    request,
    history: world.store.history(chat.headRevision),
    resources: world.store.profiles.resources(world.chatId, profile),
    profile,
  };
  let frozen = freezeReservationSnapshot(world.store, base, {
    purpose: 'preview-main',
    executionClock: FIXED_CLOCK,
  });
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
    test('Native Work JEV preserves candidate order and request bytes across hidden changes and writer-only relation reveals', async () => {
      const world = seedWorld(VARIANT_ALPHA, { pheme: true });
      const { store, workId, chatId, scene2Id, seohaId, yujinId, epistemicId, secretRelId } = world;
      const seoha = `entity:${workId}:${seohaId}`;
      const detail = '찻집의 오래된 시계와 홍차 보관함에 관한 기록. '.repeat(50);
      updateEntity(store, workId, seohaId, { canonDetailMd: detail });
      updateSceneContext(store, scene2Id, { expectedRevision: 0, sceneEnabled: false });

      // Reuse the same IDs so even the unmodified fetch body can be compared byte for byte.
      async function captureJev(writerOnlyRelation?: string) {
        const snapshot = await prepareWorldSnapshot(world, '유진은 서하에게 차를 청했다.');
        const writer = snapshot.narrative!.visibleResources.find((r) => r.id === seoha)!;
        expect(writer.text).toContain(detail.trim());
        if (writerOnlyRelation) expect(writer.text).toContain(writerOnlyRelation);
        else expect(writer.text).not.toContain('CANARY_');
        const ids = loreSelectionTargets(snapshot).flatMap((target) =>
          target.package.lore.map((entry) => entry.id)
        );
        expect(ids).toEqual(expect.arrayContaining([seoha, `entity:${workId}:${yujinId}`]));

        const { body, questions } = await selectWithMockJev(snapshot);
        expect(body).not.toContain('CANARY_');
        const entries = questions.map((q) => q.entry);
        expect(entries.map((entry) => entry.id)).toEqual(ids);
        const compact = entries.find((entry) => entry.id === seoha)!.text!;
        expect(compact).toContain('찻집의 오래된 시계');
        expect(compact.length).toBeLessThan(detail.length);
        return { ids, body, compact };
      }

      const baseline = await captureJev();
      updateEpistemic(store, workId, epistemicId, {
        title: VARIANT_BETA.epistemicTitle,
        truthMd: VARIANT_BETA.truthMd,
        revealConditionMd: VARIANT_BETA.revealConditionMd,
      });
      updateRelation(store, workId, secretRelId, {
        summaryMd: VARIANT_BETA.secretRelSummary,
        voiceHintMd: VARIANT_BETA.secretRelVoiceHint,
      });
      editSource(store, scene2Id, { text: VARIANT_BETA.truthMd });
      expect(await captureJev()).toEqual(baseline);

      store.narrativeLedger.updateFrame(chatId, {
        direction: { revealAuthorizations: [{ secretId: epistemicId, scope: 'next-generation' }] },
      });
      expect(await captureJev(VARIANT_BETA.secretRelSummary)).toEqual(baseline);
      updateRelation(store, workId, secretRelId, { summaryMd: VARIANT_ALPHA.secretRelSummary });
      expect(await captureJev(VARIANT_ALPHA.secretRelSummary)).toEqual(baseline);

      // The writer may also gain new cast and loaded references on a one-shot reveal.
      store.narrativeLedger.updateFrame(chatId, { direction: null });
      store.narrativeLedger.appendEvent(chatId, {
        sourceId: world.scene3Id,
        kind: 'thread',
        op: 'assert',
        claimId: 'private-investigation',
        payload: {
          kind: 'thread',
          title: 'CANARY_PRIVATE_THREAD',
          summaryMd: '민재와 항구역에서 만날 예정.',
          entityIds: [yujinId, world.minjaeId, world.stationId],
          visibility: { kind: 'requires-secret', secretId: epistemicId },
        },
      });
      expect(await captureJev()).toEqual(baseline);

      store.narrativeLedger.updateFrame(chatId, {
        direction: { revealAuthorizations: [{ secretId: epistemicId, scope: 'next-generation' }] },
      });
      expect(await captureJev(VARIANT_ALPHA.secretRelSummary)).toEqual(baseline);
      const longRelation = VARIANT_BETA.secretRelSummary + ' x'.repeat(2_800);
      updateRelation(store, workId, secretRelId, { summaryMd: longRelation });
      expect(await captureJev(longRelation)).toEqual(baseline);
      const large = await prepareWorldSnapshot(world, '유진은 서하에게 차를 청했다.');
      const { receipts } = await selectWithMockJev(large);
      expect(receipts[0]!.omitted).toContainEqual({ id: seoha, reason: 'budget' });
      store.narrativeLedger.updateFrame(chatId, { direction: null });

      const publicRelation = readNarrativeGraph(store.db, workId).relations.find(
        (relation) => relation.visibility === 'public'
      )!;
      const clue = '등대 시계를 함께 고치는 사이';
      updateRelation(store, workId, publicRelation.id, { summaryMd: clue });
      const changed = await captureJev();
      expect(changed.body).not.toBe(baseline.body);
      expect(changed.compact).toContain(clue);
    });

    test('JEV keeps public CG and voice questions byte-identical across secret edits and one-shot palette and alias collisions', async () => {
      const world = seedWorld(VARIANT_ALPHA, { pheme: true });
      const { store, workId, chatId, scene2Id, seohaId, epistemicId, gatedVoiceId } = world;
      updateSceneContext(store, scene2Id, { expectedRevision: 0, sceneEnabled: false });
      // Together with the normal greeting these leave exactly one public slot.
      for (let i = 0; i < 3; i++) {
        createVoiceSeed(store, workId, {
          entityId: seohaId,
          title: '차 주문 ' + i,
          channel: 'dialogue',
          partnerIds: [],
          situationTags: ['차를'],
          intentTags: [],
          textMd: '찻잔을 데워 둘게요. ' + i,
          visibility: { kind: 'public' },
          priority: 20,
        });
      }
      const voice = createVoiceSeed(store, workId, {
        entityId: seohaId,
        title: '공개 말투 제목',
        channel: 'dialogue',
        partnerIds: [],
        situationTags: ['hesitant'],
        intentTags: ['stall'],
        textMd: '잠깐만요. 물이 아직 끓지 않아서요.',
        visibility: { kind: 'public' },
        priority: 10,
      }).voiceSeed;

      const original = store.product.stored('content', workId);
      if (!isNativeWorkContent(original)) throw new Error('expected a native work');
      const { id, revision: _revision, work, ...rest } = original;
      const shelves = Array.from({ length: 7 }, (_, i) => `shelf-${i + 1}`);
      const images = [...shelves, 'dusk', 'private-cg'].map((imageId) => ({
        id: imageId,
        // Aliases only collide across different image URLs.
        blobHash: putPng(store, Buffer.concat([TINY_PNG, Buffer.from(imageId)])),
        mime: 'image/png',
        title: imageId,
        description: '',
        allowedUse: 'inline',
      }));
      function writeSecrets(variant: SecretVariant, collide: boolean) {
        const marker = `CANARY_${variant.prefix}`;
        const { contentRevision } = updateVoiceSeed(store, workId, gatedVoiceId, {
          title: `${marker}_TITLE`,
          textMd: variant.gatedVoiceText,
          // The higher-priority gated seed must never replace the public tag representative.
          situationTags: collide ? voice.situationTags : ['유진', `${marker}_TAG`],
          intentTags: collide ? voice.intentTags : [],
        });
        store.product.content(
          {
            ...rest,
            expectedRevision: contentRevision,
            work: {
              ...work,
              images: [...work.images, ...images],
              documents: [
                {
                  id: 'private-doc',
                  mode: 'on-demand',
                  title: marker + '_DOC',
                  textMd: marker + '_DOCUMENT_BODY',
                  visibility: { kind: 'requires-secret', secretId: epistemicId },
                },
              ],
              visuals: {
                assets: {
                  ...Object.fromEntries(
                    shelves.map((key) => [key, { role: 'cg', use: 'ambient' }])
                  ),
                  dusk: {
                    role: 'cg',
                    use: 'cue',
                    aliases: ['afterglow'],
                    tags: ['노을'],
                    alt: '저녁 하늘',
                  },
                  'private-cg': {
                    role: 'cg',
                    use: 'cue',
                    aliases: [collide ? 'afterglow' : `${marker}_ALIAS`],
                    tags: [collide ? '유진' : `${marker}_TAG`],
                    alt: `${marker}_ALT`,
                    visibility: { kind: 'requires-secret', secretId: epistemicId },
                  },
                },
              },
            },
          },
          id
        );
      }

      async function captureJev(state: 'hidden' | 'revealed' | 'collision') {
        const snapshot = await prepareWorldSnapshot(world, '유진은 서하에게 차를 청했다.');
        const narrative = snapshot.narrative!;
        expect(narrative.allowedVisualImageIds?.includes('private-cg')).toBe(state !== 'hidden');
        expect(narrative.storyUiAssetUrls.afterglow === null).toBe(state === 'collision');
        expect(narrative.turnFrameMd.includes('{{img::shelf-6}}')).toBe(state !== 'collision');
        expect(narrative.turnFrameMd.includes(VARIANT_ALPHA.gatedVoiceText)).toBe(
          state === 'revealed'
        );
        const visuals = narrative.visualJevCandidates!;
        const voices = narrative.voiceJevCandidates!;
        expect(visuals.map((v) => v.imageId)).toEqual(['shelf-7', 'dusk']);
        expect(voices.map((v) => v.seed.id)).toEqual([voice.id]);
        expect(voices[0]!.seed.textMd).toBe(voice.textMd);
        const { body, questions, receipts, prepared } = await selectWithMockJev(snapshot);
        expect(body).not.toContain('CANARY_');
        expect(body).not.toContain(voice.textMd);
        const entries = questions.map((q) => q.entry);
        expect(entries).toContainEqual({
          entityName: '한서하',
          tags: ['hesitant', 'stall'],
          situation: voice.title,
        });
        expect(entries).toContainEqual(
          expect.objectContaining({
            role: 'cg',
            title: '저녁 하늘',
            description: expect.stringContaining('노을'),
          })
        );
        // Equal mock scores preserve request order, including questions with no wire ID.
        const ids = receipts.flatMap((r) => r.judgment!.scores.map((s) => s.id));
        expect(ids).toEqual(expect.arrayContaining([...visuals, ...voices].map((v) => v.id)));
        expect(nativeWorkSelectedVisualCandidates(prepared).map((v) => v.canonicalAlias)).toEqual(
          state === 'collision' ? ['shelf-7'] : ['shelf-7', 'afterglow']
        );
        expect(nativeWorkSelectedVoiceCandidates(prepared).map((v) => v.seed.id)).toEqual(
          state === 'revealed' ? [] : [voice.id]
        );
        return { ids, body };
      }

      writeSecrets(VARIANT_ALPHA, false);
      const baseline = await captureJev('hidden');
      writeSecrets(VARIANT_BETA, true);
      expect(await captureJev('hidden')).toEqual(baseline);
      store.narrativeLedger.updateFrame(chatId, {
        direction: { revealAuthorizations: [{ secretId: epistemicId, scope: 'next-generation' }] },
      });
      expect(await captureJev('collision')).toEqual(baseline);
      writeSecrets(VARIANT_ALPHA, false);
      expect(await captureJev('revealed')).toEqual(baseline);
    });

    test('P1-1a: prior knowledge.read retention stays JEV-invariant when a 1-shot reveal changes writer entity hash', async () => {
      const world = seedWorld(VARIANT_ALPHA, { pheme: true });
      const { store, workId, chatId, scene2Id, seohaId, epistemicId } = world;
      updateSceneContext(store, scene2Id, { expectedRevision: 0, sceneEnabled: false });
      const seohaIdFull = `entity:${workId}:${seohaId}`;

      const baselineSnap = await prepareWorldSnapshot(world, '유진은 서하에게 차를 청했다.');
      const publicSeoha = baselineSnap.narrative!.visibleResources.find(
        (r) => r.id === seohaIdFull
      )!;
      const scene3Entry = baselineSnap.history.find((h) => h.revision === world.scene3Id)!;
      const priorRead = {
        id: publicSeoha.id,
        title: publicSeoha.title,
        revision: publicSeoha.revision,
        hash: sha256Hex(publicSeoha.text),
        text: publicSeoha.text,
        start: 0,
        end: publicSeoha.text.length,
        lastUsed: world.scene3Id,
        origin: {
          sourceRevision: world.scene3Id,
          sourceHash: scene3Entry.contentHash ?? sha256Hex(scene3Entry.text),
          runId: 'prev-run',
          callId: 'read-1',
        },
      };

      const withPriorNoReveal = selectLoreContext(baselineSnap, {
        canonHash: 'v1-detached',
        parent: { canonHash: 'v1-detached', entries: [] },
        parentEligible: true,
        parentReads: [priorRead],
      });
      const before = await selectWithMockJev(withPriorNoReveal);
      expect(before.questions.some((q) => q.entry.id === seohaIdFull)).toBe(false);

      store.narrativeLedger.updateFrame(chatId, {
        direction: { revealAuthorizations: [{ secretId: epistemicId, scope: 'next-generation' }] },
      });
      const revealedSnap = await prepareWorldSnapshot(world, '유진은 서하에게 차를 청했다.');
      const writerSeoha = revealedSnap.narrative!.visibleResources.find(
        (r) => r.id === seohaIdFull
      )!;
      expect(writerSeoha.text).toContain(VARIANT_ALPHA.secretRelSummary);
      const withPriorRevealed = selectLoreContext(revealedSnap, {
        canonHash: 'v1-detached',
        parent: { canonHash: 'v1-detached', entries: [] },
        parentEligible: true,
        parentReads: [priorRead],
      });
      // Writer drops stale hash from loreContext.entries, yet readerRetained preserves JEV invariance.
      expect(withPriorRevealed.loreContext!.entries).toEqual([]);
      const after = await selectWithMockJev(withPriorRevealed);
      expect(after.body).toBe(before.body);
      expect(after.questions.some((q) => q.entry.id === seohaIdFull)).toBe(false);
    });

    test('P1-1b: writer-side context compaction triggered by a large 1-shot secret keeps JEV state.conversation byte-identical', async () => {
      const world = seedWorld(VARIANT_ALPHA, { pheme: true });
      const { store, workId, chatId, scene1Id, scene2Id, scene3Id, epistemicId } = world;
      updateSceneContext(store, scene2Id, { expectedRevision: 0, sceneEnabled: false });
      editSource(store, scene1Id, { text: '항구의 첫 번째 공개 장면 기록. '.repeat(140) });
      editSource(store, scene3Id, { text: '항구의 두 번째 공개 장면 기록. '.repeat(140) });
      const bigSecret = `CANARY_SECRET_BODY ${'숨겨진 진실의 장문 기록. '.repeat(180)}`;
      updateEpistemic(store, workId, epistemicId, { truthMd: bigSecret });

      // Configure tight 12,288 input limit so adding the large 1-shot secret forces writer compaction.
      const profile = store.profiles.get(chatId);
      const mainId = profile.routes.main!.id;
      const existingModel = store.product.stored('model', mainId);
      store.product.model(
        {
          title: existingModel.title,
          connectionId: existingModel.connectionId,
          modelId: existingModel.modelId,
          inputTokenLimit: 12_288,
          maxOutputTokens: existingModel.maxOutputTokens,
          temperature: existingModel.temperature,
          expectedRevision: existingModel.revision,
        },
        mainId
      );

      const snapNoReveal = planInputContext(
        seedContextPlan(await prepareWorldSnapshot(world, '유진은 서하에게 차를 청했다.'))
      );
      const before = await selectWithMockJev(snapNoReveal);

      store.narrativeLedger.updateFrame(chatId, {
        direction: { revealAuthorizations: [{ secretId: epistemicId, scope: 'next-generation' }] },
      });
      const snapRevealed = planInputContext(
        seedContextPlan(await prepareWorldSnapshot(world, '유진은 서하에게 차를 청했다.'))
      );
      expect(snapRevealed.contextPlan!.compacted.length).toBeGreaterThan(
        snapNoReveal.contextPlan!.compacted.length
      );
      const after = await selectWithMockJev(snapRevealed);
      expect(after.body).toBe(before.body);
      expect(after.body).not.toContain('CANARY_');
    });

    for (const mode of [
      { label: 'NativeWork', hybridRisu: false },
      { label: 'Hybrid Risu + Phēmē V6.1.1', hybridRisu: true },
    ]) {
      test(`${mode.label}: changing withheld secret data produces byte-identical outputs across all 14 surfaces`, async () => {
        const worldA = seedWorld(VARIANT_ALPHA, { hybridRisu: mode.hybridRisu });
        const worldB = seedWorld(VARIANT_BETA, { hybridRisu: mode.hybridRisu });

        updateSceneContext(worldA.store, worldA.scene2Id, {
          expectedRevision: 0,
          sceneEnabled: false,
        });
        updateSceneContext(worldB.store, worldB.scene2Id, {
          expectedRevision: 0,
          sceneEnabled: false,
        });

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
          worldA.bookshopId
        );
        expect(visA.visibilityKey).toBe(visMutated.visibilityKey);
        expect(visA.policyKey).toBe(visMutated.policyKey);
        expect(visA).toEqual(visMutated);

        // Prepare frozen snapshots for both worlds
        const requestText = '유진은 서하에게 차가 맛있다고 말하며 창밖을 보았다.';
        const snapA = await prepareWorldSnapshot(worldA, requestText);
        const snapB = await prepareWorldSnapshot(worldB, requestText);
        for (const [snapshot, world] of [
          [snapA, worldA],
          [snapB, worldB],
        ] as const) {
          expect(snapshot.narrative?.effectivePolicy).toMatchObject({
            perspective: { person: 'third', distance: 'limited', focalEntityId: world.yujinId },
            context: { epistemicMode: 'strict' },
          });
        }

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

        // 10. contextDependencyKey equality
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

      // Re-enable scene2 in scene_context and apply persisted omitted override via defaults.sceneOverrides
      updateSceneContext(world.store, world.scene2Id, {
        expectedRevision: 1,
        sceneEnabled: true,
        requestEnabled: true,
        requestText: null,
      });
      world.store.narrativeLedger.updateFrame(world.chatId, {
        defaults: {
          sceneOverrides: {
            [world.scene2Id]: { kind: 'omitted' },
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

      // 5. story.search & story.read (omitted scene is hidden and never returns raw canary!)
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
      const storyReadOmitted = executeTool(snap, {
        callId: 's-read-2',
        name: 'story.read',
        args: { sceneNumber: 2 },
      });
      assertZeroCanary('5. story.read(omitted)', storyReadOmitted);
      expect(storyReadOmitted).toMatchObject({
        denied: true,
        result: { code: 'RESOURCE_UNAVAILABLE' },
      });
      // Confirm original manuscript in sources table is 100% preserved!
      expect(JSON.stringify(storyReadOmitted)).not.toContain(SCENE2_CANARY);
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
      setWorkScene(world, world.seohaId);
      const seohaSnap = await prepareWorldSnapshot(world, '서하 시점');
      const seohaPolicyHash = seohaSnap.narrativeReceipt!.visibilityKey!;

      // Switch back to unaware Yujin POV
      setWorkScene(world, world.yujinId);
      const yujinSnap = await prepareWorldSnapshot(world, '유진 시점');
      expect(yujinSnap.narrativeReceipt!.visibilityKey).not.toBe(seohaPolicyHash);
      expect(JSON.stringify(yujinSnap.narrative)).not.toContain(SCENE2_CANARY);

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

      // 9. db_query over non-secret views + author secret views + direct base-table probes (denied)
      const nonSecretViews = [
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
        'agent_turn_frames',
        'agent_scene_checkpoints',
      ];
      for (const view of nonSecretViews) {
        const query =
          view === 'agent_messages'
            ? `SELECT * FROM ${view} WHERE id != '${world.scene2Id}'`
            : `SELECT * FROM ${view}`;
        const result = executeDbQuery(world.dbPath, { sql: query });
        assertZeroCanary(`9. db_query(${view})`, result);
      }
      const publicOnlyRelations = executeDbQuery(world.dbPath, {
        sql: "SELECT * FROM agent_narrative_relations WHERE visibility='public'",
      });
      assertZeroCanary('9. db_query(agent_narrative_relations public)', publicOnlyRelations);
      const publicOnlySeeds = executeDbQuery(world.dbPath, {
        sql: "SELECT * FROM agent_narrative_voice_seeds WHERE json_extract(visibility_json,'$.kind')='public'",
      });
      assertZeroCanary('9. db_query(agent_narrative_voice_seeds public)', publicOnlySeeds);
      for (const authorView of [
        'agent_narrative_epistemics',
        'agent_narrative_epistemic_holders',
        'agent_narrative_ledger',
      ]) {
        const res = executeDbQuery(world.dbPath, {
          sql: `SELECT COUNT(*) AS n FROM ${authorView}`,
        });
        expect('rows' in res && res.rows.length === 1).toBe(true);
      }
      expect(() =>
        executeDbQuery(world.dbPath, { sql: 'SELECT * FROM narrative_epistemics' })
      ).toThrow();
      expect(() =>
        executeDbQuery(world.dbPath, { sql: 'SELECT * FROM narrative_ledger_events' })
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

        updateSceneContext(worldBase.store, worldBase.scene2Id, {
          expectedRevision: 0,
          sceneEnabled: false,
        });
        updateSceneContext(worldPrivate.store, worldPrivate.scene2Id, {
          expectedRevision: 0,
          sceneEnabled: false,
        });

        const snapBase = await prepareWorldSnapshot(worldBase, '서하가 웃었다.');
        const snapPrivate = await prepareWorldSnapshot(worldPrivate, '서하가 웃었다.');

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

    test('Sia #5 [P1]: omitted scene override hides prose and denies story.read, while retired restricted kind is rejected', async () => {
      const world = seedWorld(VARIANT_ALPHA);
      expect(() =>
        world.store.narrativeLedger.updateFrame(world.chatId, {
          defaults: {
            sceneOverrides: {
              [world.scene2Id]: { kind: 'restricted' } as never,
            },
          },
        })
      ).toThrow(/NARRATIVE_DEFAULTS_SCENE_OVERRIDE_KIND/);

      world.store.narrativeLedger.updateFrame(world.chatId, {
        defaults: {
          sceneOverrides: {
            [world.scene2Id]: { kind: 'omitted' },
          },
        },
      });

      const snapOmitted = await prepareWorldSnapshot(world, '유진이 문을 닫는다.');
      const reqJson = JSON.stringify(buildMainProviderRequest(snapOmitted).request);
      expect(reqJson).not.toContain(VARIANT_ALPHA.truthMd);
      const readOmitted = executeTool(snapOmitted, {
        callId: 'r-omitted',
        name: 'story.read',
        args: { sceneNumber: 2 },
      });
      expect(readOmitted).toMatchObject({ denied: true, result: { code: 'RESOURCE_UNAVAILABLE' } });
    });

    test('hint_only emits permittedCluesMd while withholding truthMd and revealConditionMd', async () => {
      const world = seedWorld(VARIANT_ALPHA);
      setWorkScene(world, world.yujinId, 'hint_only');
      updateEpistemic(world.store, world.workId, world.epistemicId, {
        disclosurePolicy: 'hint_only',
      });

      const snap = await prepareWorldSnapshot(world, '유진은 서하에게 차를 권하며 말을 걸었다.');
      const frame = snap.narrative!.turnFrameMd;
      expect(frame).toContain(VARIANT_ALPHA.permittedCluesMd);
      expect(frame).not.toContain(VARIANT_ALPHA.truthMd);
      expect(frame).not.toContain(VARIANT_ALPHA.revealConditionMd);
    });

    test('dramatic_irony calmly separates truthMd from focal perception with zero lecturing phrases (#22)', async () => {
      const world = seedWorld(VARIANT_ALPHA);
      setWorkScene(world, world.yujinId, 'dramatic_irony');
      updateEpistemic(world.store, world.workId, world.epistemicId, {
        disclosurePolicy: 'dramatic_irony',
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
      setWorkScene(world, world.seohaId);
      const snapSeoha = await prepareWorldSnapshot(world, '서하는 유진을 바라보며 긴장했다.');
      expect(snapSeoha.narrative!.turnFrameMd).toContain(VARIANT_ALPHA.truthMd);
      expect(snapSeoha.narrative!.turnFrameMd).toContain(VARIANT_ALPHA.secretRelSummary);
      const keySeoha = contextDependencyKey(snapSeoha);

      setWorkScene(world, world.yujinId);
      const snapYujin = await prepareWorldSnapshot(world, '유진은 서하에게 인사를 건넸다.');
      expect(snapYujin.narrative!.turnFrameMd).not.toContain(VARIANT_ALPHA.truthMd);
      expect(snapYujin.narrative!.turnFrameMd).not.toContain(VARIANT_ALPHA.secretRelSummary);
      expect(snapYujin.narrative!.turnFrameMd).not.toContain(VARIANT_ALPHA.gatedVoiceText);
      const keyYujin = contextDependencyKey(snapYujin);
      expect(keyYujin).not.toBe(keySeoha);

      // resume-state NEVER re-queries mutable DB!
      setWorkScene(world, world.seohaId);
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

    test('Verifier #2 [P0]: sceneOverrides survive forkChat and backup/restore via atSceneIndex remap (even when ONLY sceneOverrides exist)', async () => {
      const { store } = makeStore();
      const work = store.product.content({
        format: NATIVE_WORK_FORMAT,
        kind: 'bot',
        title: '백업 오버라이드 테스트',
        description: '',
        work: { ...createEmptyNativeWork(), premiseMd: '전제', worldMd: '세계' },
      }) as NativeWorkContent;
      const chat = store.createChat('오버라이드 원본', { botId: work.id });
      configureModels(store, chat.id);

      const s1 = completedSource(store, chat.id, '장면 1: 공개 도입');
      const s2 = completedSource(store, chat.id, '장면 2: SECRET_RESTRICTED_PROSE_7711');
      const s3 = completedSource(store, chat.id, '장면 3: SECRET_OMITTED_PROSE_8822');

      store.narrativeLedger.updateFrame(chat.id, {
        defaults: {
          sceneOverrides: {
            [s2.id]: { kind: 'omitted' },
            [s3.id]: { kind: 'omitted' },
          },
        },
      });

      // 1. forkChat preserves scene_context exclusions on new forked sourceIds!
      const forked = forkChat(store, chat.id, {
        fromRevision: s3.id,
        idempotencyKey: 'fork-scene-overrides',
      });
      const forkedHistory = store.history(forked.headRevision);
      expect(forkedHistory).toHaveLength(3);
      expect(forkedHistory[1]!.revision).not.toBe(s2.id);
      expect(forkedHistory[0]!.sceneContext?.sceneEnabled).not.toBe(false);
      expect(forkedHistory[1]!.sceneContext?.sceneEnabled).toBe(false);
      expect(forkedHistory[2]!.sceneContext?.sceneEnabled).toBe(false);
      const forkedFrame = store.narrativeLedger.readFrame(forked.id);
      expect(forkedFrame.defaults).toEqual({});

      // Confirm forked chat strictly hides verbatim secret prose through resolveNarrativeContext!
      const forkedProfile = store.profiles.snapshot(forked.id, 'inspect', forked.headRevision);
      let forkedFrozen = freezeReservationSnapshot(
        store,
        {
          chatId: forked.id,
          parentRevision: forked.headRevision,
          settingsRevision: forked.settingsRevision,
          settings: forked.settings,
          request: '이어 써 주세요.',
          history: forkedHistory,
          resources: store.profiles.resources(forked.id, forkedProfile),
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
      expect(forkedPromptJson).not.toContain('SECRET_RESTRICTED_PROSE_7711');
      expect(forkedPromptJson).not.toContain('SECRET_OMITTED_PROSE_8822');

      // 2. Chat archive export stores exclusions in transcript.entries[].sceneContext (no duplicate state.narrativeSceneOverrides)!
      const copy = captureChatCopy(store, chat.id, undefined, true);
      expect(copy.state).not.toHaveProperty('narrativeDefaults');
      expect(copy.state.narrativeSceneOverrides).toBeUndefined();
      expect(copy.transcript.entries[1]!.sceneContext?.sceneEnabled).toBe(false);
      expect(copy.transcript.entries[2]!.sceneContext?.sceneEnabled).toBe(false);
      const resources = captureResourceBundle(
        store,
        [{ kind: 'content', id: work.id }],
        'preserve'
      );
      const archiveBackup = {
        format: CHAT_BACKUP_FORMAT,
        version: CHAT_BACKUP_VERSION,
        createdAt: new Date().toISOString(),
        title: chat.title,
        chats: [copy],
      };
      const { store: targetStore } = makeStore();
      const restored = await importCraftedChatArchive(
        targetStore,
        { source: store, resources, backup: archiveBackup },
        'restore-scene-overrides'
      );
      const restoredHistory = targetStore.history(restored.chat.headRevision);
      expect(restoredHistory[1]!.sceneContext?.sceneEnabled).toBe(false);
      expect(restoredHistory[2]!.sceneContext?.sceneEnabled).toBe(false);
      expect(targetStore.narrativeLedger.readFrame(restored.chat.id).defaults).toEqual({});

      // Invalid out-of-range atSceneIndex in legacy narrativeSceneOverrides backup is rejected with 400 CHAT_BACKUP_INVALID
      const badBackup = structuredClone(archiveBackup);
      badBackup.chats[0]!.state.narrativeSceneOverrides = [
        { atSceneIndex: 99, override: { kind: 'omitted' } },
      ];
      await expect(
        importCraftedChatArchive(
          targetStore,
          { source: store, resources, backup: badBackup },
          'bad-scene-override'
        )
      ).rejects.toMatchObject({ code: 'CHAT_BACKUP_INVALID' });
      expect(s1.id).toBeTruthy();
    });

    test('Verifier #4a [P1]: Legacy Risu chat with 0 graph entities and sceneOverrides still filters reader history via resolveVisibleContextForChat', () => {
      const { store } = makeStore();
      const legacyChat = createFixtureChat(store, '레거시 독자 제한');
      const s1 = completedSource(store, legacyChat.id, '공개 장면 1');
      const s2 = completedSource(store, legacyChat.id, 'LEGACY_SECRET_SCENE_PROSE_5544');
      store.narrativeLedger.updateFrame(legacyChat.id, {
        defaults: {
          sceneOverrides: {
            [s2.id]: { kind: 'omitted' },
          },
        },
      });

      const resolved = resolveVisibleContextForChat(store, legacyChat.id, 'reader');
      expect(resolved).toBeDefined();
      const scene2 = resolved!.visible.history.find((h) => h.sourceId === s2.id);
      expect(scene2).toMatchObject({ kind: 'omitted' });
      expect(JSON.stringify(resolved!.visible.history)).not.toContain(
        'LEGACY_SECRET_SCENE_PROSE_5544'
      );
      expect(s1.id).toBeTruthy();
    });

    test('Peer Review #1 [P0]: omitted/restricted Story UI pins, referenceLayout, and writerHistory NEVER leak into dynamicHost', async () => {
      const world = seedWorld(VARIANT_ALPHA);
      const pinCanary = 'CANARY_STORY_UI_PIN_7733';
      const boardExpr = `<story-ui pin="status"><Text>${pinCanary}</Text></story-ui>`;
      const sPin = completedSource(world.store, world.chatId, `비밀 장면 본문\n\n${boardExpr}`);

      // Omit sPin and test Story UI enabled + action targeting sPin
      world.store.narrativeLedger.updateFrame(world.chatId, {
        defaults: {
          sceneOverrides: { [sPin.id]: { kind: 'omitted' } },
        },
      });
      const baseSnap = await prepareWorldSnapshot(world, '유진이 창밖을 본다.');
      const storyUiSnap: RunSnapshot = {
        ...baseSnap,
        settings: { ...baseSnap.settings, storyUi: true },
        storyUiAction: {
          sourceRevision: sPin.id,
          sourceHash: sPin.hash,
          blockId: 's-1',
          name: 'inspect',
          context: {},
          mode: 'continue',
        },
      };
      const input = buildMainInput(storyUiSnap);
      const host = buildSemanticHostContext(storyUiSnap, input);
      const legacyReq = requestInput(storyUiSnap, input);
      expect(JSON.stringify(host)).not.toContain(pinCanary);
      expect(JSON.stringify(legacyReq)).not.toContain(pinCanary);
    });

    test('Peer Review #3 [P0] + #8 [P1]: Risu omitted/restricted authored opening is never restored to nativeRisuExecution or lore-selection, and native-message-changes never corrupts hidden manuscripts', async () => {
      const { store } = makeStore();
      const chat = createFixtureChat(store, 'Risu 가시성 회귀');
      configureModels(store, chat.id);
      const openingCanary = 'CANARY_RISU_AUTHORED_OPENING_4412';
      const restrictedCanary = 'CANARY_RISU_RESTRICTED_SCENE_5512';

      const openingProfile = store.profiles.snapshot(chat.id);
      const openingRun = store.createRun(
        chat.id,
        {
          request: '',
          expectedRevision: null,
          expectedSettingsRevision: chat.settingsRevision,
          idempotencyKey: 'authored-opening-run',
        },
        (current) => ({
          chatId: chat.id,
          parentRevision: current.headRevision,
          settingsRevision: current.settingsRevision,
          settings: current.settings,
          request: '',
          history: [],
          resources: store.profiles.resources(chat.id, openingProfile),
          profile: openingProfile,
          packageStart: {
            packageId: chat.botId,
            packageRevision: 1,
            mode: 'authored',
            startId: 'greeting-0',
            title: 'Opening',
            text: openingCanary,
          },
        })
      ).run;
      store.startRun(openingRun.id);
      const s1 = store.completeRun(openingRun.id, openingCanary, {
        modelCalls: 0,
        inputTokens: 0,
        outputTokens: 0,
        costUsd: 0,
      });
      const s2 = completedSource(store, chat.id, restrictedCanary);
      const s3 = completedSource(store, chat.id, '정상 공개 장면 3');

      store.narrativeLedger.updateFrame(chat.id, {
        defaults: {
          sceneOverrides: {
            [s1.id]: { kind: 'omitted' },
            [s2.id]: { kind: 'omitted' },
          },
        },
      });

      const head = store.chat(chat.id).headRevision;
      const profile = store.profiles.snapshot(chat.id, 'inspect', head);
      const frozen = freezeReservationSnapshot(
        store,
        {
          chatId: chat.id,
          parentRevision: head,
          settingsRevision: store.chat(chat.id).settingsRevision,
          settings: store.chat(chat.id).settings,
          request: '유진이 주변을 살핀다.',
          history: store.history(head),
          resources: store.profiles.resources(chat.id, profile),
          profile,
        },
        { purpose: 'preview-main', executionClock: FIXED_CLOCK }
      );
      const prepared = await prepareNativeRisuRun(frozen, { preview: true });
      const execHistoryJson = JSON.stringify(prepared.nativeRisuExecution?.history ?? []);
      expect(execHistoryJson).not.toContain(openingCanary);
      expect(execHistoryJson).not.toContain(restrictedCanary);

      // Lore selection inputHash must be invariant to hidden raw prose when nativeRisuExecution is absent too!
      const targetsA = loreSelectionTargets({ ...frozen, nativeRisuExecution: undefined });
      const mutatedFrozen: RunSnapshot = {
        ...frozen,
        nativeRisuExecution: undefined,
        logicalHistory: (frozen.logicalHistory ?? []).map((msg) =>
          msg.sourceRevision === s1.id
            ? { ...msg, text: 'DIFFERENT_HIDDEN_OPENING_XYZ' }
            : msg.sourceRevision === s2.id
              ? { ...msg, text: 'DIFFERENT_HIDDEN_RESTRICTED_XYZ' }
              : msg
        ),
      };
      const targetsB = loreSelectionTargets(mutatedFrozen);
      if (targetsA.length > 0) {
        expect(loreSelectionInputHash(targetsA[0]!)).toBe(loreSelectionInputHash(targetsB[0]!));
      }

      // captureNativeMessageChanges MUST NOT record omitted/restricted projection differences as permanent deletions/edits!
      const newSource = completedSource(store, chat.id, '새 장면 4');
      const snapWithOutput: RunSnapshot = {
        ...prepared,
        nativeRisuExecution: {
          ...prepared.nativeRisuExecution!,
          output: {
            text: newSource.text,
            variables: prepared.nativeRisuExecution!.variables,
            messages: [
              ...prepared.nativeRisuExecution!.messages,
              { id: 'current-output', role: 'char', data: newSource.text },
            ],
          },
        },
      };
      expect(captureNativeMessageChanges(store, snapWithOutput, newSource)).toBeUndefined();

      // Even if a Lua script edits a restricted scene placeholder during the turn, it must not persist over the real manuscript!
      const snapWithRestrictedMutation: RunSnapshot = {
        ...snapWithOutput,
        nativeRisuExecution: {
          ...snapWithOutput.nativeRisuExecution!,
          output: {
            ...snapWithOutput.nativeRisuExecution!.output!,
            messages: snapWithOutput.nativeRisuExecution!.output!.messages.map((m) =>
              m.id === `source:${s2.id}` ? { ...m, data: 'LUA_MUTATED_PLACEHOLDER' } : m
            ),
          },
        },
      };
      expect(
        captureNativeMessageChanges(store, snapWithRestrictedMutation, newSource)
      ).toBeUndefined();
      expect(s3.id).toBeTruthy();
    });

    test('Peer Review #4 [P0]: translator/reader knowledge.read & catalog NEVER access writer-only 1-shot revealAuthorizations or dramatic_irony secret relations', async () => {
      const world = seedWorld(VARIANT_ALPHA);
      world.store.narrativeLedger.updateFrame(world.chatId, {
        direction: {
          revealAuthorizations: [{ secretId: world.epistemicId, scope: 'next-generation' }],
        },
      });
      const snapWithOneShot = await prepareWorldSnapshot(world, '유진이 서하를 본다.');

      const writerResources = roleResources(snapWithOneShot, 'main');
      const writerSeohaRes = writerResources.find((r) => r.id.endsWith(`:${world.seohaId}`));
      expect(writerSeohaRes?.text).toContain(VARIANT_ALPHA.secretRelSummary);

      const readerResources = roleResources(snapWithOneShot, 'translation');
      expect(JSON.stringify(readerResources)).not.toContain(VARIANT_ALPHA.secretRelSummary);
      const readerInput = buildMainInput(snapWithOneShot, [], undefined, {
        delivery: 'direct',
        narrativeAudience: 'reader',
        families: ['knowledge', 'story'],
      });
      expect(JSON.stringify(readerInput.catalog)).not.toContain(VARIANT_ALPHA.secretRelSummary);
      const readerSearch = executeTool(
        snapWithOneShot,
        {
          callId: 'sg-s',
          name: 'knowledge.search',
          args: { query: VARIANT_ALPHA.secretRelSummary },
        },
        undefined,
        'translation'
      );
      expect(readerSearch.denied).toBe(false);
      expect((readerSearch.result as { total: number }).total).toBe(0);
      if (writerSeohaRes) {
        const readerRead = executeTool(
          snapWithOneShot,
          { callId: 'sg-r', name: 'knowledge.read', args: { ids: [writerSeohaRes.id] } },
          undefined,
          'translation'
        );
        expect(JSON.stringify(readerRead.result)).not.toContain(VARIANT_ALPHA.secretRelSummary);
      }

      // Isolate dramatic irony from the earlier one-shot permission preserved by preview.
      world.store.narrativeLedger.updateFrame(world.chatId, { direction: null });
      setWorkScene(world, world.yujinId, 'dramatic_irony');
      updateEpistemic(world.store, world.workId, world.epistemicId, {
        disclosurePolicy: 'dramatic_irony',
      });
      const ironySnap = await prepareWorldSnapshot(world, '유진이 차를 마신다.');
      expect(ironySnap.narrativeReceipt?.authorizedSecretIds).toEqual([]);
      expect(JSON.stringify(roleResources(ironySnap, 'main'))).toContain(
        VARIANT_ALPHA.secretRelSummary
      );
      expect(JSON.stringify(roleResources(ironySnap, 'translation'))).not.toContain(
        VARIANT_ALPHA.secretRelSummary
      );
    });

    test('Peer Review #6 [P0]: post-completion full-context translation enforces omitted/restricted scene visibility', async () => {
      const world = seedWorld(VARIANT_ALPHA);
      const omittedCanary = 'CANARY_OMITTED_HANDOVER_TRANS_1188';
      const restrictedCanary = 'CANARY_RESTRICTED_HANDOVER_TRANS_2299';
      const sOmitted = completedSource(world.store, world.chatId, omittedCanary);
      const sRestricted = completedSource(world.store, world.chatId, restrictedCanary);
      const sLatest = completedSource(world.store, world.chatId, '공개 최신 장면');

      // Seed completed earlier translation jobs for sOmitted and sRestricted
      for (const src of [sOmitted, sRestricted]) {
        world.store.editTranslation(src.id, {
          text: `번역본:${src.text}`,
          expectedRevision: 0,
          expectedSourceHash: src.hash,
        });
      }

      world.store.narrativeLedger.updateFrame(world.chatId, {
        defaults: {
          sceneOverrides: {
            [sOmitted.id]: { kind: 'omitted' },
            [sRestricted.id]: { kind: 'omitted' },
          },
        },
      });

      // Post-completion settled snapshot restored via executionSnapshot applies translator visibility!
      const liveSnap = await prepareWorldSnapshot(world, '최신 요청');
      const settled = settleSnapshot({ ...liveSnap, parentRevision: sLatest.id });
      const restored = executionSnapshot(world.store, settled);

      // 2a. sourceTimeContext previousSources hides omitted raw prose
      const stc = sourceTimeContext(restored);
      expect(JSON.stringify(stc.previousSources)).not.toContain(omittedCanary);
      expect(JSON.stringify(stc.previousSources)).not.toContain(restrictedCanary);

      // 2b. captureTranslationReferences & translationReader exclude omitted/restricted earlier translations
      using capturedRefs = captureTranslationReferences(world.store, restored);
      const loadedRefs = capturedRefs.load();
      expect(JSON.stringify(loadedRefs)).not.toContain(omittedCanary);
      expect(JSON.stringify(loadedRefs)).not.toContain(restrictedCanary);

      const reader = translationReader(restored, [
        {
          id: 'tr-omit',
          revision: 1,
          sourceRevision: sOmitted.id,
          sourceHash: sOmitted.hash,
          text: `번역본:${omittedCanary}`,
          manual: false,
        },
        {
          id: 'tr-rest',
          revision: 1,
          sourceRevision: sRestricted.id,
          sourceHash: sRestricted.hash,
          text: `번역본:${restrictedCanary}`,
          manual: false,
        },
      ]);
      const trSearch = reader({ callId: 'tr-s', name: 'translation.search', args: {} });
      expect((trSearch.result as { total: number }).total).toBe(0);
      expect(
        reader({ callId: 'tr-r', name: 'translation.read', args: { id: 'tr-omit' } }).denied
      ).toBe(true);

      // 2c. story.search / story.read under 'translation' role also hide omitted/restricted raw prose
      const storySearch = executeTool(
        restored,
        { callId: 'st-s', name: 'story.search', args: { query: omittedCanary } },
        undefined,
        'translation'
      );
      expect((storySearch.result as { total: number }).total).toBe(0);
      const storySearchRest = executeTool(
        restored,
        { callId: 'st-sr', name: 'story.search', args: { query: restrictedCanary } },
        undefined,
        'translation'
      );
      expect((storySearchRest.result as { total: number }).total).toBe(0);
    });

    test('Peer Review #12 [P1] + #13 [P1]: dramatic_irony + 1-shot reveal keeps policyKey stable, and same-claimId knows -> unaware does NOT resurrect baseline belief text', () => {
      const world = seedWorld(VARIANT_ALPHA);
      const graph = readNarrativeGraph(world.store.db, world.workId);

      // #12: dramatic_irony policyKey must be IDENTICAL with vs without 1-shot revealAuthorizations!
      const ironyGraph = {
        ...graph,
        epistemics: graph.epistemics.map((ep) => ({
          ...ep,
          disclosurePolicy: 'dramatic_irony' as const,
        })),
      };
      const emptyReplay = replayNarrativeLedger({ epistemics: ironyGraph.epistemics }, [], []);
      const visWithoutOneShot = evaluateNarrativeVisibility(
        ironyGraph,
        emptyReplay,
        {
          focalEntityId: world.yujinId,
          audience: 'writer',
          narration: 'limited',
          epistemicMode: 'dramatic_irony',
          authorizedSecretIds: [],
          branchHead: null,
        },
        []
      );
      const visWithOneShot = evaluateNarrativeVisibility(
        ironyGraph,
        emptyReplay,
        {
          focalEntityId: world.yujinId,
          audience: 'writer',
          narration: 'limited',
          epistemicMode: 'dramatic_irony',
          authorizedSecretIds: [world.epistemicId],
          branchHead: null,
        },
        []
      );
      expect(visWithOneShot.policyKey).toBe(visWithoutOneShot.policyKey);
      expect(visWithOneShot.visibilityKey).not.toBe(visWithoutOneShot.visibilityKey);

      // #13: baseline unaware(perceivedMd) -> same claimId knows -> same claimId unaware (no perceivedMd)
      // MUST NOT resurrect baseline perceivedMd; retract restores baseline cleanly!
      const baselineEpistemics = [
        {
          id: 'ep-1',
          defaultRevealed: false,
          holders: [
            {
              contentId: 'work-1',
              epistemicId: 'ep-1',
              holderEntityId: 'h-1',
              state: 'unaware' as const,
              perceivedMd: '기본 오해 문구',
              observableBehaviorMd: '',
              coverStoryMd: '',
              permittedCluesMd: '',
              updatedAt: '2026-12-16T00:00:00.000Z',
            },
          ],
        },
      ];
      const ancestry = [{ revision: 's1', contentHash: 'h1' }];
      const evKnows = {
        id: 'ev-1',
        chatId: 'c1',
        sourceId: 's1',
        sourceHash: 'h1',
        seq: 1,
        kind: 'epistemic' as const,
        op: 'assert' as const,
        claimId: 'claim-same',
        supersedesEventId: null,
        status: 'confirmed' as const,
        origin: 'author' as const,
        payload: {
          kind: 'epistemic' as const,
          epistemicId: 'ep-1',
          holderEntityId: 'h-1',
          state: 'knows' as const,
        },
        createdAt: '2026-12-16T00:00:00.000Z',
      };
      const evBackUnaware = {
        ...evKnows,
        id: 'ev-2',
        seq: 2,
        op: 'supersede' as const,
        payload: {
          kind: 'epistemic' as const,
          epistemicId: 'ep-1',
          holderEntityId: 'h-1',
          state: 'unaware' as const,
        },
      };
      const replayedAfterTransition = replayNarrativeLedger(
        { epistemics: baselineEpistemics },
        ancestry,
        [evKnows, evBackUnaware]
      );
      expect(replayedAfterTransition.epistemicStates['ep-1']?.['h-1']?.state).toBe('unaware');
      expect(replayedAfterTransition.epistemicStates['ep-1']?.['h-1']?.perceivedMd).toBeUndefined();

      const evRetract = {
        ...evKnows,
        id: 'ev-3',
        seq: 3,
        op: 'retract' as const,
        payload: {
          kind: 'epistemic' as const,
          epistemicId: 'ep-1',
          holderEntityId: 'h-1',
          state: 'unaware' as const,
        },
      };
      const replayedAfterRetract = replayNarrativeLedger(
        { epistemics: baselineEpistemics },
        ancestry,
        [evKnows, evBackUnaware, evRetract]
      );
      expect(replayedAfterRetract.epistemicStates['ep-1']?.['h-1']?.state).toBe('unaware');
      expect(replayedAfterRetract.epistemicStates['ep-1']?.['h-1']?.perceivedMd).toBe(
        '기본 오해 문구'
      );
    });
  });
});
