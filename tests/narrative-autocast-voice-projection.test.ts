import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { encodeAnthropic } from '../core/anthropic-protocol.js';
import { collectInlineBotAssets } from '../core/bot-asset-placement.js';
import { matchEntityMentions, selectActiveCast } from '../core/cast-selection.js';
import {
  isLegacyRisuContent,
  isNativeWorkContent,
  NATIVE_WORK_FORMAT,
  type NativeWorkContent,
} from '../core/content-model.js';
import { defaultCreativePolicy, type CreativePolicy } from '../core/creative-policy.js';
import { isNativeCreativeProgram, type NativeCreativeProgramV1 } from '../core/creative-preset.js';
import {
  projectVisibleEntityResources,
  renderCanonEntityIndex,
  renderNarrativeTurnFrame,
} from '../core/entity-projection.js';
import { inheritIllustrationProfiles } from '../core/illustration-profiles.js';
import { replayNarrativeLedger } from '../core/narrative-ledger.js';
import { evaluateNarrativeVisibility } from '../core/narrative-visibility.js';
import { createEmptyNativeWork } from '../core/native-work.js';
import { encodeResponses } from '../core/openai-protocol.js';
import type { ModelPreset, PromptPreset } from '../core/product.js';
import { createDefaultRisuPrompt } from '../core/prompt-defaults.js';
import { executeTool } from '../core/provider.js';
import { isSemanticProviderPrompt } from '../core/provider-prompt.js';
import { sha256Hex } from '../core/sha256.js';
import { countTextTokens } from '../core/text-tokens.js';
import { encodeVertex } from '../core/vertex-protocol.js';
import { selectVoicesForCast } from '../core/voice-selection.js';
import { buildMainProviderRequest } from '../server/execution/main-request.js';
import { previewNextRequest } from '../server/execution/request-preview.js';
import { freezeReservationSnapshot } from '../server/execution/reservation-snapshot.js';
import { currentChatTranslationGuide } from '../server/execution/translation-guide.js';
import { updateAgentPermissions } from '../server/helper/agent-permissions.js';
import { executeMcpTool } from '../server/helper/mcp-tools.js';
import { storeImage } from '../server/illustration/image-storage.js';
import { defaultIllustrationProfiles } from '../server/illustration/illustration-profile-defaults.js';
import { frozenIllustrationReferences } from '../server/illustration/illustration-settings.js';
import { builtinPromptTemplate } from '../server/library/builtin-prompts.js';
import { resolveEffectiveMainPreset } from '../server/library/effective-main-preset.js';
import {
  createEntity,
  createEpistemic,
  createRelation,
  createVoiceSeed,
  readNarrativeGraph,
  upsertEpistemicHolder,
} from '../server/library/narrative-graph-store.js';
import { compileNativePresetToSemanticIr } from '../server/library/native-pheme-preset.js';
import { compileSnapshotPrompt } from '../server/library/prompt-snapshot.js';
import { applyWorkspacePromptPreset, promptWorkspace } from '../server/library/prompt-workspace.js';
import { nativeRisuPresetPending } from '../server/risu/risu-native-preset.js';
import { nativeRisuPending, prepareNativeRisuRun } from '../server/risu/risu-native-run.js';
import { Store } from '../server/store.js';
import { resolveNarrativeContext } from '../server/story/narrative-context.js';
import { storyUiAssetResolver } from '../server/story/story-ui-assets.js';
import { createFixtureChat } from './fixtures/chat.js';
import { updateTestProfile } from './fixtures/model-workspace.js';
import { completedSource } from './fixtures/story.js';

const stores: Store[] = [];
const tempDirs: string[] = [];

const TINY_PNG_1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64'
);
const TINY_PNG_2 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
);
const FIXED_CLOCK = () => ({ iso: '2026-12-16T00:00:00.000Z', unix: 1_797_379_200 });

afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeStore(): Store {
  const dir = mkdtempSync(join(tmpdir(), 'uimori-autocast-'));
  tempDirs.push(dir);
  const store = new Store(join(dir, 'app.sqlite'));
  stores.push(store);
  return store;
}

function putPng(store: Store, bytes: Buffer): string {
  const hash = sha256Hex(bytes.toString('base64'));
  storeImage(store.db, { hash, mime: 'image/png', bytes });
  return hash;
}

function configureWriter(
  store: Store,
  chatId: string,
  presetMode: 'default' | 'pheme-rp' | 'pheme-novel' = 'default',
  extraValues: Record<string, string | number | boolean> = {},
  perspectiveOverride?: Partial<CreativePolicy['perspective']>
) {
  const connection = store.product.connection({
    title: `Vertex-${presetMode}-${Math.random().toString(36).slice(2, 6)}`,
    protocol: 'vertex-gemini-v1',
    endpoint:
      'https://aiplatform.googleapis.com/v1/projects/preview-test/locations/global/publishers/google/models',
    credentialRef: 'TEST_KEY',
    enabled: true,
  });
  const model = store.product.model({
    title: 'Gemini 4 Carbon',
    connectionId: connection.id,
    modelId: 'gemini-4-carbon',
    maxOutputTokens: 2048,
    temperature: null,
  }) as ModelPreset;
  if (presetMode === 'pheme-rp' || presetMode === 'pheme-novel') {
    const pheme = builtinPromptTemplate(presetMode === 'pheme-novel' ? 'pheme-novel' : 'pheme')!;
    const program = structuredClone(pheme.program) as NativeCreativeProgramV1;
    if (perspectiveOverride) {
      program.defaultPolicy.perspective = {
        ...program.defaultPolicy.perspective,
        ...perspectiveOverride,
      };
    }
    const preset = store.product.promptPreset({
      title: pheme.title,
      role: 'main',
      program,
      values: {
        ...pheme.values,
        ...extraValues,
      },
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
      main: { id: model.id },
      translation: null,
    },
  });
}

function seedCastSandbox(store: Store) {
  const work = store.product.content({
    format: NATIVE_WORK_FORMAT,
    kind: 'bot',
    title: '항구의 네 사람',
    description: '자동 캐스팅 테스트 작품',
    work: {
      ...createEmptyNativeWork('novel'),
      premiseMd: '비 오는 항구 마을에서 네 인물이 엇갈린다.',
      worldMd: '항구 찻집과 오래된 부두, 그리고 등대.',
      defaultPolicy: {
        ...defaultCreativePolicy('novel'),
        context: { voice: 'situational', epistemicMode: 'strict', preloadActiveCast: true },
      },
    },
  }) as NativeWorkContent;

  const yujin = createEntity(store, work.id, {
    slug: 'yujin',
    kind: 'character',
    name: '유진',
    aliases: ['유', '김'],
    summaryMd: '기록관 청년',
    sceneBriefMd: '수첩을 끼고 다닌다.',
    voiceProfile: {
      baselineMd: '정중한 존댓말, 짧고 또렷한 문장',
      interiorityMd: '차분한 관찰자 시선',
    },
  }).entity;

  const seoha = createEntity(store, work.id, {
    slug: 'seoha',
    kind: 'character',
    name: '한서하',
    aliases: ['서하', '김'],
    summaryMd: '찻집 주인',
    sceneBriefMd: '늘 찻잔을 데워 둔다.',
    canonDetailMd: '오래된 항구 찻집을 홀로 지키며 손님들의 이야기를 기억한다.',
    voiceProfile: {
      baselineMd: '부드러운 존댓말, 느릿하고 절제된 리듬',
      addressFormsMd: '유진에게는 늘 유진 씨라고 부른다.',
    },
  }).entity;

  const minjae = createEntity(store, work.id, {
    slug: 'minjae',
    kind: 'character',
    name: '민재',
    aliases: ['박민재'],
    summaryMd: '부두 경비대원',
    sceneBriefMd: '털털하고 눈치가 빠르다.',
    voiceProfile: {
      baselineMd: '호탕하고 직설적인 반말',
      addressFormsMd: '유진을 편하게 유진아라고 부른다.',
    },
  }).entity;

  const jihoon = createEntity(store, work.id, {
    slug: 'jihoon',
    kind: 'character',
    name: '지훈',
    aliases: ['이지훈'],
    summaryMd: '선박 정비공',
    sceneBriefMd: '항상 기름 묻은 장갑을 낀다.',
  }).entity;

  const teahouse = createEntity(store, work.id, {
    slug: 'teahouse',
    kind: 'location',
    name: '부두 찻집',
    summaryMd: '따뜻한 홍차 향이 감도는 2층 목조 찻집',
  }).entity;

  const bookshop = createEntity(store, work.id, {
    slug: 'bookshop',
    kind: 'location',
    name: '서점',
    summaryMd: '오래된 헌책방',
  }).entity;

  createRelation(store, work.id, {
    fromEntityId: yujin.id,
    toEntityId: jihoon.id,
    relationKind: 'colleague',
    direction: 'mutual',
    summaryMd: '항구 선박 일지를 함께 확인하는 동료',
    voiceHintMd: '업무 이야기를 할 때는 반말을 섞어 쓴다.',
    visibility: 'public',
  });

  createRelation(store, work.id, {
    fromEntityId: yujin.id,
    toEntityId: minjae.id,
    relationKind: 'friend',
    direction: 'mutual',
    summaryMd: '오래된 동네 친구',
    voiceHintMd: '민재는 유진에게 편하게 반말한다.',
    visibility: 'public',
  });

  const secret = createEpistemic(store, work.id, {
    slug: 'seoha-past',
    subjectEntityId: seoha.id,
    title: '서하의 진짜 과거',
    truthMd: '서하는 실종된 항구장의 딸이다.',
    revealConditionMd: '서하가 직접 편지를 꺼낼 때',
    disclosurePolicy: 'strict',
    defaultRevealed: false,
  }).epistemic;
  upsertEpistemicHolder(store, work.id, secret.id, seoha.id, { state: 'knows' });
  upsertEpistemicHolder(store, work.id, secret.id, yujin.id, { state: 'unaware' });

  const minjaePartnerSeed = createVoiceSeed(store, work.id, {
    entityId: minjae.id,
    title: '유진에게 농담',
    channel: 'dialogue',
    partnerIds: [yujin.id],
    situationTags: [],
    intentTags: [],
    textMd: '"야 유진아, 비 오는 날마다 수첩 들고 뛰어다니면 감기 걸린다."',
    visibility: { kind: 'public' },
    priority: 10,
  }).voiceSeed;

  const minjaeGenericSeed = createVoiceSeed(store, work.id, {
    entityId: minjae.id,
    title: '일반 순찰 대사',
    channel: 'dialogue',
    partnerIds: [],
    situationTags: [],
    intentTags: [],
    textMd: '"오늘 부두 쪽 파도가 꽤 거세네."',
    visibility: { kind: 'public' },
    priority: 20,
  }).voiceSeed;

  const minjaeSituationSeed = createVoiceSeed(store, work.id, {
    entityId: minjae.id,
    title: '긴박한 경고',
    channel: 'dialogue',
    partnerIds: [],
    situationTags: ['storm', '폭풍'],
    intentTags: ['경고'],
    textMd: '"지금 당장 등대 쪽으로 대피해! 방파제가 넘치고 있어!"',
    visibility: { kind: 'public' },
    priority: 15,
  }).voiceSeed;

  const minjaeConflictingPartnerSeed = createVoiceSeed(store, work.id, {
    entityId: minjae.id,
    title: '한가로운 축제 농담',
    channel: 'dialogue',
    partnerIds: [yujin.id],
    situationTags: ['festival', 'relax'],
    intentTags: [],
    textMd: '"야 축제 불꽃놀이 보러 가자, 오늘은 아무 일도 없잖아."',
    visibility: { kind: 'public' },
    priority: 30,
  }).voiceSeed;

  const minjaeAbsentPartnerSeed = createVoiceSeed(store, work.id, {
    entityId: minjae.id,
    title: '지훈과 둘이 있을 때',
    channel: 'dialogue',
    partnerIds: [jihoon.id],
    situationTags: [],
    intentTags: [],
    textMd: '"지훈아, 기관실 밸브 또 헐거워졌더라."',
    visibility: { kind: 'public' },
    priority: 90,
  }).voiceSeed;

  const seohaRemoteSeed = createVoiceSeed(store, work.id, {
    entityId: seoha.id,
    title: '전화·편지 어투',
    channel: 'letter',
    partnerIds: [yujin.id],
    situationTags: [],
    intentTags: [],
    textMd: '"수화기 너머로 파도 소리가 들리네요. 유진 씨, 거긴 괜찮으세요?"',
    visibility: { kind: 'public' },
    priority: 10,
  }).voiceSeed;

  const seohaGatedSeed = createVoiceSeed(store, work.id, {
    entityId: seoha.id,
    title: '비밀 고백',
    channel: 'dialogue',
    partnerIds: [yujin.id],
    situationTags: [],
    intentTags: [],
    textMd: '"사실 아버지의 등대 열쇠를 내가 숨겼어요."',
    visibility: { kind: 'requires-secret', secretId: secret.id },
    priority: 99,
  }).voiceSeed;

  const latestWork = store.product.stored('content', work.id) as NativeWorkContent;
  const { id: _workId, revision: workRevision, ...workRest } = latestWork;
  const updatedWork = store.product.content(
    {
      ...workRest,
      expectedRevision: workRevision,
      work: {
        ...latestWork.work,
        protagonistIds: [yujin.id],
        defaultCastIds: [yujin.id, seoha.id],
        defaultLocationId: teahouse.id,
        openings: [
          {
            id: 'open-1',
            title: '비 오는 찻집',
            textMd: '유진은 부두 찻집 문을 열고 들어섰다. 민재가 손을 흔들었다.',
            staging: {
              focalEntityId: yujin.id,
              presentIds: [yujin.id, minjae.id],
              absentIds: [seoha.id],
              locationId: teahouse.id,
              situationTags: ['storm'],
            },
          },
        ],
      },
    },
    work.id
  ) as NativeWorkContent;

  return {
    work: updatedWork,
    yujin,
    seoha,
    minjae,
    jihoon,
    teahouse,
    bookshop,
    secret,
    minjaePartnerSeed,
    minjaeGenericSeed,
    minjaeSituationSeed,
    minjaeConflictingPartnerSeed,
    minjaeAbsentPartnerSeed,
    seohaRemoteSeed,
    seohaGatedSeed,
  };
}

describe('PR 5: 6-Role Auto-Cast, Conservative Disambiguation & Situational Voice (§7.2 + Sia #6/#7)', () => {
  test('6-role disambiguation: absent character excluded from present and gets zero voice seeds', () => {
    const store = makeStore();
    const fx = seedCastSandbox(store);
    const graph = readNarrativeGraph(store.db, fx.work.id);
    const replay = replayNarrativeLedger({ epistemics: graph.epistemics }, [], []);
    const visible = evaluateNarrativeVisibility(
      graph,
      replay,
      {
        focalEntityId: fx.yujin.id,
        audience: 'writer',
        narration: 'limited',
        epistemicMode: 'strict',
        authorizedSecretIds: [],
        branchHead: null,
      },
      []
    );

    const req = '유진은 서하가 떠난 자리를 바라보다, 맞은편에 앉은 민재에게 물었다.';
    const castResult = selectActiveCast(visible, {
      request: req,
      history: [],
      work: fx.work.work,
    });

    const roleOf = (id: string) => castResult.cast.find((c) => c.entityId === id)?.role;
    expect(roleOf(fx.yujin.id)).toBe('focal');
    expect(roleOf(fx.minjae.id)).toBe('present');
    expect(roleOf(fx.seoha.id)).toBe('absent');

    const voices = selectVoicesForCast(visible, castResult.cast, {
      policy: fx.work.work.defaultPolicy,
      request: req,
    });
    expect(voices.some((v) => v.entityId === fx.seoha.id)).toBe(false);
    expect(voices.some((v) => v.entityId === fx.minjae.id)).toBe(true);
  });

  test('Sia #7 [P1]: physical media objects != remote communication, temporal precedence (current > recent > opening), negated locations, and conservative candidates', () => {
    const store = makeStore();
    const fx = seedCastSandbox(store);
    const graph = readNarrativeGraph(store.db, fx.work.id);
    const replay = replayNarrativeLedger({ epistemics: graph.epistemics }, [], []);
    const visibleNoFocal = evaluateNarrativeVisibility(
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
    const roleOf = (res: ReturnType<typeof selectActiveCast>, id: string) =>
      res.cast.find((c) => c.entityId === id)?.role;

    // 1. Physical media objects in co-present scenes -> present (NOT remote!)
    expect(
      roleOf(
        selectActiveCast(visibleNoFocal, {
          request: '서하가 내 앞에서 편지를 찢었다.',
          history: [],
        }),
        fx.seoha.id
      )
    ).toBe('present');
    expect(
      roleOf(
        selectActiveCast(visibleNoFocal, {
          request: '서하가 편지를 들고 내 맞은편에 앉았다.',
          history: [],
        }),
        fx.seoha.id
      )
    ).toBe('present');
    expect(
      roleOf(
        selectActiveCast(visibleNoFocal, { request: '서하가 편지를 읽다 웃었다.', history: [] }),
        fx.seoha.id
      )
    ).toBe('present');
    expect(
      roleOf(
        selectActiveCast(visibleNoFocal, {
          request: '유진은 맞은편에 앉아 있는 서하에게 편지를 건넸다.',
          history: [],
        }),
        fx.seoha.id
      )
    ).toBe('present');
    expect(
      roleOf(
        selectActiveCast(visibleNoFocal, {
          request: '서하는 내 옆에서 전화기를 들고 웃었다.',
          history: [],
        }),
        fx.seoha.id
      )
    ).toBe('present');

    // 2. Actual remote communication -> remote!
    const callRes = selectActiveCast(visibleNoFocal, {
      request: '유진은 서하에게 전화를 걸었다.',
      history: [],
    });
    expect(roleOf(callRes, fx.yujin.id)).toBe('present');
    expect(roleOf(callRes, fx.seoha.id)).toBe('remote');

    // 3. Genitive object possession ("서하의 편지를 건네며 민재에게 물었다") -> seoha is mentioned, NOT remote/present!
    const genitiveRes = selectActiveCast(visibleNoFocal, {
      request: '유진이 서하의 편지를 건네며 민재에게 물었다.',
      history: [],
    });
    expect(roleOf(genitiveRes, fx.seoha.id)).toBe('mentioned');
    expect(roleOf(genitiveRes, fx.minjae.id)).toBe('present');

    // 4. Explicit absence ("서하는 여기 없다.") -> absent
    expect(
      roleOf(
        selectActiveCast(visibleNoFocal, { request: '서하는 여기 없다.', history: [] }),
        fx.seoha.id
      )
    ).toBe('absent');

    // 5. Explicit author includeIds survives absent wording without locking absent
    const authorIncRes = selectActiveCast(visibleNoFocal, {
      request: '서하가 떠난 뒤의 오랜 공백을 묘사해 줘.',
      direction: { includeIds: [fx.seoha.id] },
      history: [],
    });
    expect(roleOf(authorIncRes, fx.seoha.id)).toBe('present');

    // 6. Temporal precedence: current-input action overrides openingStaging.absentIds!
    const openOverrideRes = selectActiveCast(visibleNoFocal, {
      request: '그날 밤 서하가 문을 열었다.',
      openingStaging: { absentIds: [fx.seoha.id] },
      latestIsAuthoredOpening: true,
      history: [{ revision: 's1', text: '방은 비어 있었다.' }],
    });
    expect(roleOf(openOverrideRes, fx.seoha.id)).toBe('present');

    // 7. Temporal precedence: current-input remote ("서하에게 전화를 걸었다") overrides prior-scene present!
    const visibleWithPrior = evaluateNarrativeVisibility(
      graph,
      replay,
      {
        audience: 'writer',
        narration: 'limited',
        epistemicMode: 'strict',
        authorizedSecretIds: [],
        branchHead: 's1',
      },
      [{ revision: 's1', text: '서하는 옆에 앉았다.' }]
    );
    const remoteOverPrior = selectActiveCast(visibleWithPrior, {
      request: '서하에게 전화를 걸었다.',
      history: [{ revision: 's1', text: '서하는 옆에 앉았다.' }],
    });
    expect(roleOf(remoteOverPrior, fx.seoha.id)).toBe('remote');

    // 8. Negated location ("서하는 서점에 가지 않았다.") MUST NOT set activeLocationId to bookshop!
    const negatedLoc = selectActiveCast(visibleNoFocal, {
      request: '서하는 서점에 가지 않았다.',
      history: [],
    });
    expect(negatedLoc.activeLocationId).not.toBe(fx.bookshop.id);
  });

  test('remote cue prioritizes letter/dialogue seeds and gates secret seeds', () => {
    const store = makeStore();
    const fx = seedCastSandbox(store);
    const graph = readNarrativeGraph(store.db, fx.work.id);
    const replay = replayNarrativeLedger({ epistemics: graph.epistemics }, [], []);
    const visible = evaluateNarrativeVisibility(
      graph,
      replay,
      {
        focalEntityId: fx.yujin.id,
        audience: 'writer',
        narration: 'limited',
        epistemicMode: 'strict',
        authorizedSecretIds: [],
        branchHead: null,
      },
      []
    );

    const req = '유진은 서하에게 전화를 걸었다.';
    const castResult = selectActiveCast(visible, {
      request: req,
      history: [],
      work: fx.work.work,
    });
    expect(castResult.cast.find((c) => c.entityId === fx.seoha.id)?.role).toBe('remote');

    const voices = selectVoicesForCast(visible, castResult.cast, {
      policy: fx.work.work.defaultPolicy,
      request: req,
    });
    const seohaVoice = voices.find((v) => v.entityId === fx.seoha.id);
    expect(seohaVoice).toBeDefined();
    expect(seohaVoice!.seeds.map((s) => s.id)).toContain(fx.seohaRemoteSeed.id);
    expect(seohaVoice!.seeds.map((s) => s.id)).not.toContain(fx.seohaGatedSeed.id);
  });

  test('Korean particles & titles match accurately while rejecting substring collisions, 1-char aliases, and shared aliases', () => {
    const store = makeStore();
    const fx = seedCastSandbox(store);
    const graph = readNarrativeGraph(store.db, fx.work.id);
    const replay = replayNarrativeLedger({ epistemics: graph.epistemics }, [], []);
    const visible = evaluateNarrativeVisibility(
      graph,
      replay,
      {
        focalEntityId: fx.yujin.id,
        audience: 'writer',
        narration: 'limited',
        epistemicMode: 'strict',
        authorizedSecretIds: [],
        branchHead: null,
      },
      []
    );

    expect(
      matchEntityMentions('한서하 선배에게 인사를 건넸다.', visible.entities).map((m) => m.entityId)
    ).toEqual([fx.seoha.id]);
    expect(
      matchEntityMentions('"서하야, 여기야."', visible.entities).map((m) => m.entityId)
    ).toEqual([fx.seoha.id]);
    expect(
      matchEntityMentions('서하씨의 우산이 놓여 있었다.', visible.entities).map((m) => m.entityId)
    ).toEqual([fx.seoha.id]);
    expect(matchEntityMentions('도서관에서 조용히 독서하고 돌아왔다.', visible.entities)).toEqual(
      []
    );
    expect(matchEntityMentions('유와 김이 함께 지나갔다.', visible.entities)).toEqual([]);
  });

  test('1-hop relation context does NOT auto-summon target to present, and terse ambiguous input emits conservative candidates', () => {
    const store = makeStore();
    const fx = seedCastSandbox(store);
    const graph = readNarrativeGraph(store.db, fx.work.id);
    const replay = replayNarrativeLedger({ epistemics: graph.epistemics }, [], []);
    const hist = [{ revision: 's1', text: '민재가 찻집 문 앞에 서 있었다.' }];
    const visible = evaluateNarrativeVisibility(
      graph,
      replay,
      {
        focalEntityId: fx.yujin.id,
        audience: 'writer',
        narration: 'limited',
        epistemicMode: 'strict',
        authorizedSecretIds: [],
        branchHead: 's1',
      },
      hist
    );

    const singleCast = selectActiveCast(visible, {
      request: '유진은 조용히 창밖의 비를 바라보았다.',
      history: [],
      work: fx.work.work,
    });
    expect(singleCast.cast.some((c) => c.entityId === fx.jihoon.id && c.role === 'present')).toBe(
      false
    );

    const terseCast = selectActiveCast(visible, {
      request: '왔어?',
      history: hist,
      work: fx.work.work,
    });
    expect(terseCast.cast.some((c) => c.role === 'present')).toBe(false);
    expect(terseCast.candidates.length).toBeGreaterThan(0);
    expect(terseCast.candidates.every((c) => c.confidence === 'low')).toBe(true);
  });

  test('Opening staging drives Turn 1 focal/present/absent/locationId/situationTags cleanly', () => {
    const store = makeStore();
    const fx = seedCastSandbox(store);
    const graph = readNarrativeGraph(store.db, fx.work.id);
    const replay = replayNarrativeLedger({ epistemics: graph.epistemics }, [], []);
    const visible = evaluateNarrativeVisibility(
      graph,
      replay,
      {
        focalEntityId: fx.yujin.id,
        audience: 'writer',
        narration: 'limited',
        epistemicMode: 'strict',
        authorizedSecretIds: [],
        branchHead: null,
      },
      []
    );

    const staging = fx.work.work.openings[0]!.staging!;
    const castResult = selectActiveCast(visible, {
      openingStaging: staging,
      request: '문을 닫고 털썩 앉는다.',
      history: [],
      work: fx.work.work,
    });
    expect(castResult.cast.find((c) => c.entityId === fx.yujin.id)?.role).toBe('focal');
    expect(castResult.cast.find((c) => c.entityId === fx.minjae.id)?.role).toBe('present');
    expect(castResult.cast.find((c) => c.entityId === fx.seoha.id)?.role).toBe('absent');
    expect(castResult.activeLocationId).toBe(fx.teahouse.id);
  });

  test('Situational Voice prioritizes partner & situation, penalizes conflicting situation tags, skips absent-partner seeds, respects whole-seed budget, and renders calm <turn_frame> (#22)', () => {
    const store = makeStore();
    const fx = seedCastSandbox(store);
    const hugeSeedText = `"${'긴 독백 문장이 계속 이어집니다. '.repeat(220)}마지막 문장입니다."`;
    const hugeSeed = createVoiceSeed(store, fx.work.id, {
      entityId: fx.minjae.id,
      title: '초장문 시드',
      channel: 'dialogue',
      partnerIds: [fx.yujin.id],
      situationTags: [],
      intentTags: [],
      textMd: hugeSeedText,
      visibility: { kind: 'public' },
      priority: 1,
    }).voiceSeed;

    const graph = readNarrativeGraph(store.db, fx.work.id);
    const replay = replayNarrativeLedger({ epistemics: graph.epistemics }, [], []);
    const visible = evaluateNarrativeVisibility(
      graph,
      replay,
      {
        focalEntityId: fx.yujin.id,
        audience: 'writer',
        narration: 'limited',
        epistemicMode: 'strict',
        authorizedSecretIds: [],
        branchHead: null,
      },
      []
    );

    const castResult = selectActiveCast(visible, {
      openingStaging: fx.work.work.openings[0]!.staging,
      request: '폭풍이 몰아치는 부두에서 민재에게 말을 건넨다.',
      history: [],
      work: fx.work.work,
    });

    const voices = selectVoicesForCast(visible, castResult.cast, {
      policy: fx.work.work.defaultPolicy,
      request: '폭풍이 몰아치는 부두에서 민재에게 말을 건넨다.',
      openingStaging: fx.work.work.openings[0]!.staging,
      maxVoiceTokens: 400,
    });
    const minjaeVoice = voices.find((v) => v.entityId === fx.minjae.id)!;
    expect(minjaeVoice).toBeDefined();
    const chosenIds = minjaeVoice.seeds.map((s) => s.id);
    // Neutral partner seed ranks ahead of conflicting-situation ('festival') partner seed despite lower priority!
    expect(chosenIds[0]).toBe(fx.minjaePartnerSeed.id);
    expect(chosenIds).toContain(fx.minjaeSituationSeed.id);
    expect(chosenIds).not.toContain(fx.minjaeAbsentPartnerSeed.id);
    expect(chosenIds).not.toContain(hugeSeed.id);
    for (const s of minjaeVoice.seeds) {
      expect(s.textMd.endsWith('"')).toBe(true);
    }

    const { turnFrameMd } = renderNarrativeTurnFrame(
      visible,
      castResult,
      voices,
      fx.work.work.defaultPolicy,
      fx.work.id
    );
    expect(turnFrameMd).toContain('<turn_frame>');
    expect(turnFrameMd).toContain('<loaded_references>');
    expect(turnFrameMd).toContain(fx.minjaePartnerSeed.textMd);
    expect(turnFrameMd).not.toContain('\\"');
    expect(turnFrameMd).not.toMatch(/\b(DO NOT|NEVER|MUST NOT|MUST)\b|절대 금지|누설 금지/u);
  });

  test('Sia #6 [P1]: large-work post-visibility budgeting bounds Canon index & Turn Frame while preserving crucial ring fact among 100 unrelated facts', async () => {
    const store = makeStore();
    const fx = seedCastSandbox(store);

    // Add 100 extra background archivist entities
    for (let i = 0; i < 100; i++) {
      createEntity(store, fx.work.id, {
        slug: `archivist-${i}`,
        kind: 'character',
        name: `기록관${i}`,
        aliases: [`서고지기${i}`],
        summaryMd:
          '왕립 도서관 서쪽 분관의 기록관. 지방 귀족이 올린 청원서를 분류하고 폐기 기한이 지난 장부를 관리한다.',
      });
    }

    const chat = store.createChat('대규모 작품 테스트', { botId: fx.work.id });
    configureWriter(store, chat.id, 'pheme-novel');
    store.narrativeLedger.updateFrame(chat.id, {
      defaults: {
        defaultPerspective: { person: 'third', distance: 'limited', focalEntityId: fx.yujin.id },
      },
    });
    const s1 = completedSource(store, chat.id, '유진과 서하가 찻집에서 마주 앉았다.');

    // Add 100 unrelated Minjae routine facts PLUS 1 crucial ring fact referencing Yujin!
    for (let i = 0; i < 100; i++) {
      store.narrativeLedger.appendEvent(chat.id, {
        sourceId: s1.id,
        kind: 'fact',
        op: 'assert',
        claimId: `minjae-routine-${i}`,
        payload: {
          kind: 'fact',
          factType: 'event',
          subjectEntityId: fx.minjae.id,
          entityIds: [fx.minjae.id],
          textMd: `민재는 서고에서 일지 ${i + 1}권을 반납했고, 오랜 단골 찻집에 들러 홍차 한 봉지를 사 갔다.`,
        },
      });
    }
    store.narrativeLedger.appendEvent(chat.id, {
      sourceId: s1.id,
      kind: 'fact',
      op: 'assert',
      claimId: 'crucial-ring-fact',
      payload: {
        kind: 'fact',
        factType: 'possession',
        subjectEntityId: fx.minjae.id,
        entityIds: [fx.minjae.id, fx.yujin.id],
        textMd: '민재가 오늘 유진에게 돌려줘야 할 은반지를 주머니에 보관하고 있다.',
      },
    });

    const cur = store.chat(chat.id);
    const curProfile = store.profiles.snapshot(chat.id, 'inspect', cur.headRevision);
    let snap = freezeReservationSnapshot(
      store,
      {
        chatId: chat.id,
        parentRevision: cur.headRevision,
        settingsRevision: cur.settingsRevision,
        settings: cur.settings,
        request: '서하가 웃었다.',
        history: store.history(cur.headRevision),
        resources: store.profiles.resources(chat.id, curProfile),
        profile: curProfile,
      },
      { purpose: 'preview-main', executionClock: FIXED_CLOCK }
    );
    if (nativeRisuPending(snap) || nativeRisuPresetPending(snap)) {
      snap = await prepareNativeRisuRun(snap);
    }
    snap = compileSnapshotPrompt(snap);

    const indexTokens = countTextTokens(snap.narrative!.canonEntityIndexMd);
    const frameTokens = countTextTokens(snap.narrative!.turnFrameMd);
    // All 100 entities fit comfortably inside Zone 2 static <entity_index> (12,000-token cap), while Turn Frame stays compact!
    expect(indexTokens).toBeLessThanOrEqual(12_000);
    expect(frameTokens).toBeLessThan(1_200);
    // Crucial active-cast/focal ring fact SURVIVES among 100 unrelated Minjae routine facts!
    expect(snap.narrative!.turnFrameMd).toContain('은반지를 주머니에 보관하고 있다');
    // Unrelated Minjae routine facts are sharply budgeted (at most 3 background items, NOT 100!)
    const routineShown = snap.narrative!.turnFrameMd.split('민재는 서고에서').length - 1;
    expect(routineShown).toBeLessThanOrEqual(3);
    // Overflow facts AND entities remain 100% discoverable via knowledge.search!
    const searchOverflowFact = executeTool(snap, {
      callId: 'search-fact',
      name: 'knowledge.search',
      args: { mode: 'search', query: '일지 42권' },
    });
    expect(JSON.stringify(searchOverflowFact)).toContain('ledger:');
    const searchOverflowEntity = executeTool(snap, {
      callId: 'search-entity',
      name: 'knowledge.search',
      args: { mode: 'search', query: '기록관99' },
    });
    expect(JSON.stringify(searchOverflowEntity)).toContain('기록관99');

    // Add extra entities beyond 16,000-token Zone 2 cap to verify deterministic overflow footer
    for (let i = 100; i < 480; i++) {
      createEntity(store, fx.work.id, {
        slug: `archivist-${i}`,
        kind: 'character',
        name: `기록관${i}`,
        aliases: [`서고지기${i}`],
        summaryMd:
          '왕립 도서관 서쪽 분관의 기록관. 지방 귀족이 올린 청원서를 분류하고 폐기 기한이 지난 장부를 관리한다.',
      });
    }
    const directIndex = renderCanonEntityIndex(
      evaluateNarrativeVisibility(
        readNarrativeGraph(store.db, fx.work.id),
        replayNarrativeLedger({ epistemics: [] }, [], []),
        {
          focalEntityId: fx.yujin.id,
          audience: 'writer',
          narration: 'limited',
          epistemicMode: 'strict',
          authorizedSecretIds: [],
          branchHead: null,
        },
        []
      )
    );
    expect(countTextTokens(directIndex)).toBeLessThanOrEqual(16_050);
    expect(directIndex).toContain('knowledge.search');
  });

  test('Verifier #3 [P1]: <=32 long facts exceeding 2,400-token Turn Frame budget still emit discoverable ledger resource for knowledge.search', () => {
    const store = makeStore();
    const fx = seedCastSandbox(store);
    const chat = store.createChat('토큰 예산 초과 원장 리소스', { botId: fx.work.id });
    const s1 = completedSource(store, chat.id, '장면 1');

    // 14 facts (<= MAX_TURN_FRAME_FACTS=32), each ~250 tokens -> exceeds 2,400-token budget!
    for (let i = 0; i < 14; i++) {
      store.narrativeLedger.appendEvent(chat.id, {
        sourceId: s1.id,
        kind: 'fact',
        op: 'assert',
        claimId: `long-fact-${i}`,
        payload: {
          kind: 'fact',
          factType: 'event',
          entityIds: [fx.yujin.id],
          textMd: `LONG_FACT_MARKER_${i}: ${'유진은 등대 지하 창고에서 낡은 항해 일지와 봉인된 편지 묶음을 꼼꼼히 대조하며 날짜와 조수 간만의 차를 기록했다. '.repeat(8)}`,
        },
      });
    }

    const graph = readNarrativeGraph(store.db, fx.work.id);
    const history = store.history(s1.id);
    const replay = replayNarrativeLedger(
      { epistemics: graph.epistemics },
      history.map((h) => ({
        revision: h.revision,
        contentHash: h.contentHash ?? sha256Hex(h.text),
      })),
      store.narrativeLedger.listAncestryEvents(chat.id, s1.id)
    );
    const visible = evaluateNarrativeVisibility(
      graph,
      replay,
      {
        focalEntityId: fx.yujin.id,
        audience: 'writer',
        narration: 'limited',
        epistemicMode: 'strict',
        authorizedSecretIds: [],
        branchHead: s1.id,
      },
      history
    );
    const castResult = selectActiveCast(visible, {
      request: '유진이 수첩을 펼쳤다.',
      history,
      work: fx.work.work,
    });
    const rendered = renderNarrativeTurnFrame(
      visible,
      castResult,
      [],
      fx.work.work.defaultPolicy,
      fx.work.id
    );
    expect(rendered.hasOmittedLedgerItems).toBe(true);
    expect(rendered.turnFrameMd).toContain('knowledge.search');

    const resources = projectVisibleEntityResources(
      visible,
      fx.work.id,
      chat.id,
      fx.work.revision,
      {
        includeLedgerResource: rendered.hasOmittedLedgerItems,
      }
    );
    const ledgerRes = resources.find((r) => r.id === `ledger:${fx.work.id}:facts`);
    expect(ledgerRes).toBeDefined();
    expect(ledgerRes!.text).toContain('LONG_FACT_MARKER_0');
    expect(ledgerRes!.text).toContain('LONG_FACT_MARKER_5');
  });
});

describe('PR 5: NativeWork Compilation, Sia #2 Policy/Prompt Sync, Projections & MCP (§7.3)', () => {
  test('Pure NativeWork (no Risu preset) compiles directly to SemanticPromptIR and lowers cleanly to Gemini 4, Claude Fable 5.2, and OpenAI Responses', () => {
    const store = makeStore();
    const fx = seedCastSandbox(store);
    const chat = store.createChat('네이티브 직결 컴파일', { botId: fx.work.id });
    configureWriter(store, chat.id, 'default');
    store.narrativeLedger.updateFrame(chat.id, {
      defaults: {
        defaultPerspective: { person: 'third', distance: 'limited', focalEntityId: fx.yujin.id },
      },
    });
    completedSource(store, chat.id, '유진은 부두 찻집 창가에 앉아 비를 바라보았다.');

    const current = store.chat(chat.id);
    const currentProfile = store.profiles.snapshot(chat.id, 'inspect', current.headRevision);
    const frozen = freezeReservationSnapshot(
      store,
      {
        chatId: chat.id,
        parentRevision: current.headRevision,
        settingsRevision: current.settingsRevision,
        settings: current.settings,
        request: '민재가 문을 열고 들어오자 유진이 고개를 들었다.',
        history: store.history(current.headRevision),
        resources: store.profiles.resources(chat.id, currentProfile),
        profile: currentProfile,
      },
      { purpose: 'preview-main', executionClock: FIXED_CLOCK }
    );
    // Strip workspace Risu preset to exercise pure NativeWork direct Semantic IR compiler
    const pureNativeSnap = compileSnapshotPrompt({
      ...frozen,
      profile: {
        ...frozen.profile!,
        promptPresets: {
          ...frozen.profile?.promptPresets,
          main: undefined,
        },
      },
    });

    const built = buildMainProviderRequest(pureNativeSnap);
    expect(isSemanticProviderPrompt(built.request.prompt)).toBe(true);
    const gen = { maxOutputTokens: 2048, temperature: null as number | null };

    const vertex = encodeVertex(
      { ...built.request, modelId: 'gemini-4-carbon', generation: gen },
      'vertex-gemini-v1',
      { executionMode: 'realtime' }
    );
    const anthropic = encodeAnthropic({
      ...built.request,
      modelId: 'claude-fable-5-2',
      generation: gen,
    });
    const responses = encodeResponses({
      ...built.request,
      modelId: 'gpt-5.4',
      generation: gen,
    });

    for (const [label, body] of [
      ['vertex', vertex.body],
      ['anthropic', anthropic.body],
      ['responses', responses.body],
    ] as const) {
      const json = JSON.stringify(body);
      expect(json, `${label} missing premise`).toContain(
        '비 오는 항구 마을에서 네 인물이 엇갈린다.'
      );
      expect(json, `${label} missing turn_frame`).toContain('<turn_frame>');
      expect(json, `${label} leaked strict secret`).not.toContain(fx.secret.truthMd);
    }
  });

  test('Sia #2 [P0]: all 4 mismatched mode/authorship combos + 2 normal controls keep IR creativePolicy AND actual wire directives 100% synchronized', async () => {
    const cases: Array<{
      label: string;
      workMode: 'novel' | 'roleplay';
      preset: 'pheme-rp' | 'pheme-novel';
      overrides?: {
        mode?: 'novel' | 'roleplay';
        authorship?: {
          userCharacter?: 'reserved' | 'shared';
          actionOutcome?: 'attempt' | 'established';
        };
      };
      expectMode: 'novel' | 'roleplay';
      expectContractAttr: string;
      forbidContractAttr: string;
      expectScope: string;
      expectAuthority: string;
    }> = [
      {
        label: '1. Novel work + Phēmē RP preset -> Novel contract/shared/established',
        workMode: 'novel',
        preset: 'pheme-rp',
        expectMode: 'novel',
        expectContractAttr: 'mode="novel_writing"',
        forbidContractAttr: 'mode="roleplay"',
        expectScope: 'Authorship Scope — Shared',
        expectAuthority: 'Input Authority — Established Direction',
      },
      {
        label: '2. Roleplay work + Phēmē Novel preset -> Roleplay contract/reserved/attempt',
        workMode: 'roleplay',
        preset: 'pheme-novel',
        expectMode: 'roleplay',
        expectContractAttr: 'mode="roleplay"',
        forbidContractAttr: 'mode="novel_writing"',
        expectScope: 'Authorship Scope — Reserved',
        expectAuthority: 'Input Authority — Attempt',
      },
      {
        label: '3. Novel work + Phēmē Novel + chat overrides reserved/attempt',
        workMode: 'novel',
        preset: 'pheme-novel',
        overrides: { authorship: { userCharacter: 'reserved', actionOutcome: 'attempt' } },
        expectMode: 'novel',
        expectContractAttr: 'mode="novel_writing"',
        forbidContractAttr: 'mode="roleplay"',
        expectScope: 'Authorship Scope — Reserved',
        expectAuthority: 'Input Authority — Attempt',
      },
      {
        label: '4. Roleplay work + Phēmē RP + chat overrides shared/established',
        workMode: 'roleplay',
        preset: 'pheme-rp',
        overrides: { authorship: { userCharacter: 'shared', actionOutcome: 'established' } },
        expectMode: 'roleplay',
        expectContractAttr: 'mode="roleplay"',
        forbidContractAttr: 'mode="novel_writing"',
        expectScope: 'Authorship Scope — Shared',
        expectAuthority: 'Input Authority — Established Direction',
      },
      {
        label: '5. Control: Novel work + Phēmē Novel (no override)',
        workMode: 'novel',
        preset: 'pheme-novel',
        expectMode: 'novel',
        expectContractAttr: 'mode="novel_writing"',
        forbidContractAttr: 'mode="roleplay"',
        expectScope: 'Authorship Scope — Shared',
        expectAuthority: 'Input Authority — Established Direction',
      },
      {
        label: '6. Control: Roleplay work + Phēmē RP (no override)',
        workMode: 'roleplay',
        preset: 'pheme-rp',
        expectMode: 'roleplay',
        expectContractAttr: 'mode="roleplay"',
        forbidContractAttr: 'mode="novel_writing"',
        expectScope: 'Authorship Scope — Reserved',
        expectAuthority: 'Input Authority — Attempt',
      },
      {
        label:
          '7. Chat mode switch (Novel work -> chat mode=roleplay recomputes derived reserved/attempt)',
        workMode: 'novel',
        preset: 'pheme-novel',
        overrides: { mode: 'roleplay' },
        expectMode: 'roleplay',
        expectContractAttr: 'mode="roleplay"',
        forbidContractAttr: 'mode="novel_writing"',
        expectScope: 'Authorship Scope — Reserved',
        expectAuthority: 'Input Authority — Attempt',
      },
    ];

    for (const c of cases) {
      const store = makeStore();
      const work = store.product.content({
        format: NATIVE_WORK_FORMAT,
        kind: 'bot',
        title: `Policy-${c.workMode}`,
        description: '',
        work: {
          ...createEmptyNativeWork(c.workMode),
          premiseMd: '항구의 밤 전제',
          worldMd: '항구의 세계',
        },
      }) as NativeWorkContent;
      const chat = store.createChat(c.label, { botId: work.id });
      configureWriter(store, chat.id, c.preset);
      if (c.overrides) {
        store.narrativeLedger.updateFrame(chat.id, {
          defaults: { creativeOverrides: c.overrides },
        });
      }

      const cur = store.chat(chat.id);
      const curProfile = store.profiles.snapshot(chat.id, 'inspect', cur.headRevision);
      let snap = freezeReservationSnapshot(
        store,
        {
          chatId: chat.id,
          parentRevision: cur.headRevision,
          settingsRevision: cur.settingsRevision,
          settings: cur.settings,
          request: '장면을 이어가 주세요.',
          history: [],
          resources: store.profiles.resources(chat.id, curProfile),
          profile: curProfile,
        },
        { purpose: 'preview-main', executionClock: FIXED_CLOCK }
      );
      if (nativeRisuPending(snap) || nativeRisuPresetPending(snap)) {
        snap = await prepareNativeRisuRun(snap);
      }
      snap = compileSnapshotPrompt(snap);

      // 1. Check IR metadata
      expect(snap.promptCompilation?.meta?.creativePolicy?.mode, c.label).toBe(c.expectMode);
      // 2. Check ACTUAL compiled wire body (Vertex + Anthropic)
      const built = buildMainProviderRequest(snap);
      const gen = { maxOutputTokens: 2048, temperature: null as number | null };
      const vertexStr = JSON.stringify(
        encodeVertex(
          { ...built.request, modelId: 'gemini-4-carbon', generation: gen },
          'vertex-gemini-v1',
          { executionMode: 'realtime' }
        ).body
      );
      const compiledText = snap
        .promptCompilation!.messages.flatMap((m) =>
          m.content.map((p) => (p.type === 'text' ? p.text : ''))
        )
        .join('\n');

      expect(compiledText, c.label).toContain(c.expectContractAttr);
      expect(compiledText, c.label).not.toContain(c.forbidContractAttr);
      expect(compiledText, c.label).toContain(c.expectScope);
      expect(compiledText, c.label).toContain(c.expectAuthority);
      expect(vertexStr, c.label).toContain(c.expectScope);
      expect(vertexStr, c.label).toContain(c.expectAuthority);
      // Preserves Phēmē Block 22 verbatim!
      expect(compiledText, c.label).toContain('It is yours now, Phēmē.');
    }
  });

  test('Dual POV override (Lia L4) on Phēmē V6.1.1 & HYBRID_STRICT_UNVERIFIED caveat on legacy preset fallback', async () => {
    const store = makeStore();
    const hybridChat = createFixtureChat(store, '하이브리드 시점 테스트');
    const yujin = createEntity(store, hybridChat.botId, {
      slug: 'yujin',
      kind: 'character',
      name: '유진',
      summaryMd: '주인공',
    }).entity;
    const secret = createEpistemic(store, hybridChat.botId, {
      slug: 'hybrid-secret',
      subjectEntityId: yujin.id,
      title: '숨겨진 표식',
      truthMd: 'HYBRID_SECRET_BODY_8821',
      disclosurePolicy: 'strict',
      defaultRevealed: false,
    }).epistemic;
    upsertEpistemicHolder(store, hybridChat.botId, secret.id, yujin.id, { state: 'unaware' });

    store.narrativeLedger.updateFrame(hybridChat.id, {
      defaults: {
        defaultPerspective: { person: 'third', distance: 'deep', focalEntityId: yujin.id },
      },
    });

    // 1. Canonical Native Phēmē preset with conflicting defaultPolicy.perspective (first-person focused on '다른인물'):
    //    focalEntityId authoritatively wins during Semantic IR compilation!
    configureWriter(
      store,
      hybridChat.id,
      'pheme-novel',
      {},
      { person: 'first', distance: 'limited', focalCharacterName: '다른인물' }
    );
    const cur = store.chat(hybridChat.id);
    const curProfile = store.profiles.snapshot(hybridChat.id, 'inspect', cur.headRevision);
    let phemeSnap = freezeReservationSnapshot(
      store,
      {
        chatId: hybridChat.id,
        parentRevision: cur.headRevision,
        settingsRevision: cur.settingsRevision,
        settings: cur.settings,
        request: '유진이 주변을 살폈다.',
        history: store.history(cur.headRevision),
        resources: store.profiles.resources(hybridChat.id, curProfile),
        profile: curProfile,
      },
      { purpose: 'preview-main', executionClock: FIXED_CLOCK }
    );
    if (nativeRisuPending(phemeSnap) || nativeRisuPresetPending(phemeSnap)) {
      phemeSnap = await prepareNativeRisuRun(phemeSnap);
    }
    phemeSnap = compileSnapshotPrompt(phemeSnap);
    const compiledText = phemeSnap
      .promptCompilation!.messages.flatMap((m) =>
        m.content.map((p) => (p.type === 'text' ? p.text : ''))
      )
      .join('\n');
    expect(compiledText).toContain('Third-person deep POV, focused on 유진');
    expect(compiledText).not.toContain('다른인물');

    // 2. Non-Phēmē default legacy preset on hybrid Risu with strict epistemics -> emits HYBRID_STRICT_UNVERIFIED caveat!
    configureWriter(store, hybridChat.id, 'default');
    const preview = await previewNextRequest(store, hybridChat.id, '유진이 문을 열었다.');
    expect(preview.caveats).toContain('HYBRID_STRICT_UNVERIFIED');
    expect(preview.narrative?.hybridStrictUnverified).toBe(true);
    expect(preview.narrative?.povLabel).toContain('유진');

    // 3. Verifier #4b [P1]: Direct non-CBS compileNativePresetToSemanticIr with BOTH authoritative POV
    //    AND form='epistolary' emits BOTH Selected POV and Epistolary supplements!
    const phemeNovel = builtinPromptTemplate('pheme-novel')!;
    if (!isNativeCreativeProgram(phemeNovel.program)) {
      throw new Error('Expected canonical Native Creative Preset');
    }
    const epistolaryPolicy = {
      ...defaultCreativePolicy('novel'),
      form: 'epistolary' as const,
      perspective: {
        person: 'first' as const,
        distance: 'limited' as const,
        focalEntityId: yujin.id,
        focalCharacterName: '유진',
        unreliableNarrator: false,
      },
    };
    const directCompiled = compileNativePresetToSemanticIr({
      snapshot: {
        chatId: hybridChat.id,
        parentRevision: null,
        settingsRevision: 1,
        settings: hybridChat.settings,
        request: '편지를 쓴다.',
        history: [],
        resources: [],
        narrative: {
          workId: hybridChat.botId,
          workRevision: 1,
          isNativeWork: false,
          graphDigest: 'g',
          ledgerDigest: 'l',
          visibilityKey: 'v',
          policyKey: 'p',
          effectivePolicy: epistolaryPolicy,
          cast: [],
          candidates: [],
          canonEntityIndexMd: '',
          turnFrameMd: '',
          loadedResourceIds: [],
          visibleResources: [],
          visibleHistory: [],
          storyUiAssetUrls: {},
          inlineBotAssets: [],
          povLabel: '1인칭 (유진)',
          activeCastSummary: [],
          factCount: 0,
          openThreadCount: 0,
          hasStrictEpistemics: false,
          hasAuthoritativePerspective: true,
        },
      },
      program: phemeNovel.program,
      packages: [],
      input: {
        history: [],
        task: '편지를 쓴다.',
        catalog: [],
        tools: [],
        resources: [],
        controls: {},
        pinnedSources: [],
        prefetch: [],
        imagePlacement: { enabled: false, catalog: [] },
      } as never,
    });
    const directText = directCompiled.messages
      .flatMap((m) => m.content.map((p) => (p.type === 'text' ? p.text : '')))
      .join('\n');
    expect(directText).toContain('**Selected POV —**');
    expect(directText).toContain('**Literary Form — Epistolary.**');
  });

  test('Single-source projections: translationGuide (explicit card precedence), illustrationProfiles (Entity < Card < Chat + ledger status), and Story UI / inline assets', () => {
    const store = makeStore();
    const imgInlineAHash = putPng(store, TINY_PNG_1);
    const imgInlineBHash = putPng(store, TINY_PNG_2);

    const chat = createFixtureChat(store, '투영 테스트');
    const existing = store.product.stored('content', chat.botId);
    expect(isNativeWorkContent(existing)).toBe(false);
    if (!isLegacyRisuContent(existing)) return;

    const { id: _existingId, revision: existingRev, ...existingRest } = existing;
    store.product.content(
      {
        ...existingRest,
        expectedRevision: existingRev,
        package: {
          ...existing.package,
          images: [
            {
              id: 'img-a',
              blobHash: imgInlineAHash,
              mime: 'image/png',
              title: '서하 웃음',
              description: '부드러운 웃음',
              allowedUse: 'inline',
            },
            {
              id: 'img-b',
              blobHash: imgInlineBHash,
              mime: 'image/png',
              title: '민재 웃음',
              description: '호탕한 웃음',
              allowedUse: 'inline',
            },
            {
              id: 'img-profile-only',
              blobHash: imgInlineBHash,
              mime: 'image/png',
              title: '프로필 전용',
              description: '본문 배치 금지',
              allowedUse: 'profile',
            },
            {
              id: 'img-risu',
              blobHash: imgInlineAHash,
              mime: 'image/png',
              title: '리수 고유 에셋',
              description: '리수 카드 원본',
              allowedUse: 'inline',
            },
          ],
          nativeRisu: {
            ...existing.package.nativeRisu!,
            card: {
              ...existing.package.nativeRisu!.card,
              extensions: {
                uimori: {
                  translationGuide: {
                    terms: [{ source: 'Seoha', target: '서하(카드우선)', note: '카드 명시 규칙' }],
                    instructions: '카드 명시 번역 지침',
                  },
                  illustrationProfiles: [
                    {
                      id: 'card-seoha',
                      name: '한서하',
                      appearance: '카드 명시 외형 (엔티티보다 우선)',
                    },
                  ],
                },
              },
            },
            assets: [
              ...(existing.package.nativeRisu?.assets ?? []),
              { name: 'risu_hero', uri: 'embeded://assets/risu_hero.png', imageId: 'img-risu' },
            ],
          },
        },
      },
      existing.id
    );

    const seoha = createEntity(store, chat.botId, {
      slug: 'seoha',
      kind: 'character',
      name: '한서하',
      summaryMd: '찻집 주인',
      projection: {
        translation: {
          sourceTerm: 'Seoha',
          targetTerm: '한서하(엔티티)',
          registerMd: '차분한 존댓말',
        },
        illustration: {
          appearanceMd: '긴 갈색 머리, 앞치마',
          gender: 'female',
          referenceImageId: 'img-a',
        },
        storyUi: {
          assetAliases: [
            { alias: 'smile', imageId: 'img-a' },
            { alias: 'risu_hero', imageId: 'img-b' },
            { alias: 'portrait_only', imageId: 'img-profile-only' },
          ],
        },
      },
    }).entity;

    const minjae = createEntity(store, chat.botId, {
      slug: 'minjae',
      kind: 'character',
      name: '민재',
      summaryMd: '경비대원',
      projection: {
        translation: {
          sourceTerm: 'Minjae',
          targetTerm: '민재',
          registerMd: '호탕한 반말',
        },
        illustration: {
          appearanceMd: '짧은 갈색 머리, 방수 재킷',
          gender: 'male',
          referenceImageId: 'img-b',
        },
        storyUi: {
          assetAliases: [{ alias: 'smile', imageId: 'img-b' }],
        },
      },
    }).entity;

    createEpistemic(store, chat.botId, {
      slug: 'hidden-id',
      subjectEntityId: seoha.id,
      title: '비밀 정체',
      truthMd: 'SECRET_IDENTITY_NEVER_PROJECT',
      disclosurePolicy: 'strict',
      defaultRevealed: false,
    });

    const s1 = completedSource(store, chat.id, '민재가 부두에서 왼팔을 긁혔다.');
    store.narrativeLedger.appendEvent(chat.id, {
      sourceId: s1.id,
      kind: 'fact',
      op: 'assert',
      payload: {
        kind: 'fact',
        factType: 'status',
        entityIds: [minjae.id],
        textMd: '왼팔에 흰 붕대를 감고 있다',
      },
    });

    // 1. Translation Guide: explicit card wins on 'Seoha' with ZERO duplicate/conflict entries
    const tg = currentChatTranslationGuide(store, chat.id)!;
    expect(tg).not.toBeNull();
    const seohaTerms = tg.terms.filter((t) => t.source.toLowerCase() === 'seoha');
    expect(seohaTerms).toHaveLength(1);
    expect(seohaTerms[0]!.target).toBe('서하(카드우선)');
    expect(tg.terms.find((t) => t.source === 'Minjae')?.target).toBe('민재');
    expect(tg.instructions).toContain('카드 명시 번역 지침');
    expect(tg.instructions).toContain('차분한 존댓말');
    expect(JSON.stringify(tg)).not.toContain('SECRET_IDENTITY_NEVER_PROJECT');

    // 2. Illustration Profiles: stable entity ID, Entity < Card < Chat override, public status merge
    const defaults = defaultIllustrationProfiles(store, chat.id);
    const minjaeProf = defaults.find((p) => p.id === `entity:${chat.botId}:${minjae.id}`);
    expect(minjaeProf).toBeDefined();
    expect(minjaeProf!.appearance).toContain('짧은 갈색 머리, 방수 재킷');
    expect(minjaeProf!.appearance).toContain('왼팔에 흰 붕대를 감고 있다');
    expect(minjaeProf!.referenceRef).toBe(`package:${chat.botId}:bot:img-b`);
    const seohaProf = defaults.find((p) => p.name === '한서하');
    expect(seohaProf?.appearance).toBe('카드 명시 외형 (엔티티보다 우선)');
    const withChatOverride = inheritIllustrationProfiles(defaults, [
      { id: minjaeProf!.id, name: '민재', appearance: '채팅 오버라이드 외형' },
    ]);
    expect(withChatOverride.find((p) => p.id === minjaeProf!.id)?.appearance).toBe(
      '채팅 오버라이드 외형'
    );

    // 3. Story UI & inline bot assets
    const cur = store.chat(chat.id);
    const curProfile = store.profiles.snapshot(chat.id, 'inspect', cur.headRevision);
    const frozenEnabled = freezeReservationSnapshot(
      store,
      {
        chatId: chat.id,
        parentRevision: cur.headRevision,
        settingsRevision: cur.settingsRevision,
        settings: { ...cur.settings, botAssets: true },
        request: '장면 진행',
        history: store.history(cur.headRevision),
        resources: store.profiles.resources(chat.id, curProfile),
        profile: curProfile,
      },
      { purpose: 'preview-main', executionClock: FIXED_CLOCK }
    );
    const resolver = storyUiAssetResolver(() => frozenEnabled);
    expect(resolver('risu_hero')).toBe(`/api/package-image-blobs/${imgInlineAHash}`);
    expect(frozenEnabled.narrative?.storyUiAssetUrls.smile).toBeNull();
    expect(resolver('smile')).toBeUndefined();
    expect(resolver('seoha/smile')).toBe(`/api/package-image-blobs/${imgInlineAHash}`);
    expect(resolver('minjae/smile')).toBe(`/api/package-image-blobs/${imgInlineBHash}`);
    expect(resolver('portrait_only')).toBeUndefined();
    expect(resolver('seoha/portrait_only')).toBeUndefined();

    const inlineAssets = collectInlineBotAssets(frozenEnabled.profile, frozenEnabled.narrative);
    expect(inlineAssets.some((a) => a.name === 'seoha/smile')).toBe(true);
    expect(inlineAssets.some((a) => a.name === 'minjae/smile')).toBe(true);
    expect(
      inlineAssets.some((a) => a.name === 'portrait_only' || a.name === 'seoha/portrait_only')
    ).toBe(false);

    const frozenDisabled = freezeReservationSnapshot(
      store,
      {
        chatId: chat.id,
        parentRevision: cur.headRevision,
        settingsRevision: cur.settingsRevision,
        settings: { ...cur.settings, botAssets: false },
        request: '장면 진행',
        history: store.history(cur.headRevision),
        resources: store.profiles.resources(chat.id, curProfile),
        profile: curProfile,
      },
      { purpose: 'preview-main', executionClock: FIXED_CLOCK }
    );
    expect(frozenDisabled.narrative?.inlineBotAssets).toEqual([]);
    expect(frozenDisabled.narrative?.storyUiAssetUrls).toEqual({});
  });

  test('MCP entity_manage (all 12 actions, delete guard) & resource_read overview summary', async () => {
    const store = makeStore();
    const work = store.product.content({
      format: NATIVE_WORK_FORMAT,
      kind: 'bot',
      title: 'MCP 테스트 작품',
      description: '설명',
      work: {
        ...createEmptyNativeWork('novel'),
        premiseMd: '전제',
        worldMd: '세계관',
      },
    }) as NativeWorkContent;
    const legacyChat = createFixtureChat(store, '레거시 리수 작품');

    const callTool = async (name: string, args: Record<string, unknown>) => {
      const response = await executeMcpTool(name, args, {
        store,
        signal: new AbortController().signal,
        chatChanged: () => {},
        chatDeleted: () => {},
        sceneChanged: () => {},
      });
      return {
        isError: response.isError === true,
        body: JSON.parse((response.content[0] as { text: string }).text),
      };
    };

    // 1. entity_upsert
    const e1 = await callTool('entity_manage', {
      action: 'entity_upsert',
      contentId: work.id,
      slug: 'sora',
      kind: 'character',
      name: '소라',
      summaryMd: '천문대 관측원, 황금열쇠문양 반지를 꼈다',
    });
    expect(e1.isError, JSON.stringify(e1.body)).toBe(false);
    const soraId = e1.body.entity.id as string;

    const e2 = await callTool('entity_manage', {
      action: 'entity_upsert',
      contentId: work.id,
      slug: 'haru',
      kind: 'character',
      name: '하루',
      summaryMd: '도서관 사서',
    });
    expect(e2.isError).toBe(false);
    const haruId = e2.body.entity.id as string;

    // 2. epistemic_upsert (no heuristic overlapWarnings emitted)
    const ep = await callTool('entity_manage', {
      action: 'epistemic_upsert',
      contentId: work.id,
      slug: 'golden-seal',
      subjectEntityId: soraId,
      title: '황금 봉인의 비밀',
      truthMd: '소라는 황금열쇠문양 결사단의 마지막 계승자다.',
      revealConditionMd: '봉인이 열릴 때',
      disclosurePolicy: 'strict',
    });
    expect(ep.isError, JSON.stringify(ep.body)).toBe(false);
    expect(ep.body.overlapWarnings).toBeUndefined();
    const epistemicId = ep.body.epistemic.id as string;

    // 3. holder_upsert
    const holder = await callTool('entity_manage', {
      action: 'holder_upsert',
      contentId: work.id,
      epistemicId,
      holderEntityId: soraId,
      state: 'knows',
      perceivedMd: '자신의 사명을 알고 있다.',
    });
    expect(holder.isError, JSON.stringify(holder.body)).toBe(false);

    // 4. relation_upsert
    const rel = await callTool('entity_manage', {
      action: 'relation_upsert',
      contentId: work.id,
      fromEntityId: soraId,
      toEntityId: haruId,
      relationKind: 'ally',
      direction: 'mutual',
      summaryMd: '함께 자료를 조사하는 사이',
      relationVisibility: 'public',
    });
    expect(rel.isError, JSON.stringify(rel.body)).toBe(false);
    const relationId = rel.body.relation.id as string;

    // 5. voice_seed_upsert
    const seed = await callTool('entity_manage', {
      action: 'voice_seed_upsert',
      contentId: work.id,
      entityId: soraId,
      title: '별을 보며',
      channel: 'dialogue',
      textMd: '"오늘 밤은 별자리가 유난히 선명하네요."',
      visibility: { kind: 'public' },
    });
    expect(seed.isError, JSON.stringify(seed.body)).toBe(false);
    const voiceSeedId = seed.body.voiceSeed.id as string;

    // 6. graph_read omits truthMd by default, includes with includeSecrets=true
    const gPublic = await callTool('entity_manage', {
      action: 'graph_read',
      contentId: work.id,
    });
    expect(gPublic.isError).toBe(false);
    expect(JSON.stringify(gPublic.body)).not.toContain('결사단의 마지막 계승자');
    expect(gPublic.body.epistemics[0].truthMd).toBeUndefined();

    const gSecrets = await callTool('entity_manage', {
      action: 'graph_read',
      contentId: work.id,
      includeSecrets: true,
    });
    expect(gSecrets.isError).toBe(false);
    expect(gSecrets.body.epistemics[0].truthMd).toContain('황금열쇠문양');

    // 7. entity_read
    const eRead = await callTool('entity_manage', {
      action: 'entity_read',
      contentId: work.id,
      entityId: soraId,
    });
    expect(eRead.isError).toBe(false);
    expect(eRead.body.entity.name).toBe('소라');
    expect(eRead.body.voiceSeeds).toHaveLength(1);

    // 8. resource_read overview
    const nativeOverview = await callTool('resource_read', {
      kind: 'content',
      id: work.id,
    });
    expect(nativeOverview.isError, JSON.stringify(nativeOverview.body)).toBe(false);
    expect(nativeOverview.body.narrativeGraphSummary).toMatchObject({
      entityCount: 2,
      relationCount: 1,
      voiceSeedCount: 1,
      epistemicCount: 1,
    });
    expect(nativeOverview.body.readyPaths).toContain('/work/premiseMd');
    expect(JSON.stringify(nativeOverview.body)).not.toContain('결사단의 마지막 계승자');

    const legacyOverview = await callTool('resource_read', {
      kind: 'content',
      id: legacyChat.botId,
    });
    expect(legacyOverview.isError).toBe(false);
    expect('narrativeGraphSummary' in legacyOverview.body).toBe(false);

    // 9. Delete permission gate
    updateAgentPermissions(store, { mcpAllowDelete: false });
    const blockedDel = await callTool('entity_manage', {
      action: 'voice_seed_delete',
      contentId: work.id,
      seedId: voiceSeedId,
    });
    expect(blockedDel.isError).toBe(true);
    expect(blockedDel.body.code).toBe('MCP_DELETE_DISABLED');

    updateAgentPermissions(store, { mcpAllowDelete: true });

    // 10-12. Execute all 5 delete actions cleanly
    expect(
      (
        await callTool('entity_manage', {
          action: 'voice_seed_delete',
          contentId: work.id,
          seedId: voiceSeedId,
        })
      ).isError
    ).toBe(false);
    expect(
      (
        await callTool('entity_manage', {
          action: 'relation_delete',
          contentId: work.id,
          relationId,
        })
      ).isError
    ).toBe(false);
    expect(
      (
        await callTool('entity_manage', {
          action: 'holder_delete',
          contentId: work.id,
          epistemicId,
          holderEntityId: soraId,
        })
      ).isError
    ).toBe(false);
    expect(
      (
        await callTool('entity_manage', {
          action: 'epistemic_delete',
          contentId: work.id,
          epistemicId,
        })
      ).isError
    ).toBe(false);
    expect(
      (
        await callTool('entity_manage', {
          action: 'entity_delete',
          contentId: work.id,
          entityId: haruId,
        })
      ).isError
    ).toBe(false);

    // Legacy Risu fast-path parity
    const legacyRunSnap = {
      chatId: legacyChat.id,
      parentRevision: legacyChat.headRevision,
      settingsRevision: legacyChat.settingsRevision,
      settings: legacyChat.settings,
      request: '안녕',
      history: store.history(legacyChat.headRevision),
      resources: [],
    };
    expect(
      resolveNarrativeContext(store, legacyRunSnap, { consumeDirection: false })
    ).toBeUndefined();
  });

  test('Peer Review #10 [P1] + #11 [P1]: NativeWork auto perspective overrides preset pheme_viewpoint=6, and responseUnit stays aligned across Phēmē and Uimori default contracts', async () => {
    const store = makeStore();
    const fx = seedCastSandbox(store);
    const workAuto = store.product.content({
      format: NATIVE_WORK_FORMAT,
      kind: 'bot',
      title: '자동 시점 테스트 작품',
      description: '',
      work: {
        ...createEmptyNativeWork('novel'),
        premiseMd: '안개 낀 항구 도시의 이야기.',
        worldMd: '항구와 오래된 찻집.',
        defaultPolicy: defaultCreativePolicy('novel'),
      },
    }) as NativeWorkContent;
    const chat = store.createChat('자동 시점 채팅', { botId: workAuto.id });

    // Configure Phēmē Novel preset with conflicting omniscient defaultPolicy.perspective
    configureWriter(
      store,
      chat.id,
      'pheme-novel',
      {},
      { person: 'third', distance: 'omniscient', unreliableNarrator: false }
    );

    // Also set conflicting responseUnit='exchange' in novel mode!
    store.narrativeLedger.updateFrame(chat.id, {
      defaults: {
        creativeOverrides: {
          mode: 'novel',
          authorship: { responseUnit: 'exchange' },
        },
      },
    });

    const profile = store.profiles.snapshot(chat.id, 'inspect', chat.headRevision);
    let snap = freezeReservationSnapshot(
      store,
      {
        chatId: chat.id,
        parentRevision: chat.headRevision,
        settingsRevision: chat.settingsRevision,
        settings: chat.settings,
        request: '항구 끝자락을 바라본다.',
        history: store.history(chat.headRevision),
        resources: store.profiles.resources(chat.id, profile),
        profile,
      },
      { purpose: 'preview-main', executionClock: FIXED_CLOCK }
    );
    // #10: NativeWork's own perspective (auto) overrides preset's omniscient defaultPolicy.perspective
    expect(snap.narrative!.effectivePolicy.perspective.distance).toBe('auto');
    expect(isNativeCreativeProgram(resolveEffectiveMainPreset(snap)!.program)).toBe(true);
    // #11: Canonical editable NativeCreativeProgramV1 honors creativeOverrides.authorship.responseUnit directly
    expect(snap.narrative!.effectivePolicy.authorship.responseUnit).toBe('exchange');

    if (nativeRisuPending(snap) || nativeRisuPresetPending(snap)) {
      snap = await prepareNativeRisuRun(snap, { preview: true });
    }
    const compiled = compileSnapshotPrompt(snap);
    const wireText = JSON.stringify(buildMainProviderRequest(compiled).request);
    expect(wireText).not.toContain('Omniscient');
    expect(wireText).not.toContain('전지적');

    // #11 (pure NativeWork without Risu preset): responseUnit='exchange' is reflected in <active_response_controls>
    configureWriter(store, chat.id, 'default');
    const profileDefault = store.profiles.snapshot(chat.id, 'inspect', chat.headRevision);
    const snapDefault = freezeReservationSnapshot(
      store,
      {
        chatId: chat.id,
        parentRevision: chat.headRevision,
        settingsRevision: chat.settingsRevision,
        settings: chat.settings,
        request: '짧게 대화를 주고받는다.',
        history: store.history(chat.headRevision),
        resources: store.profiles.resources(chat.id, profileDefault),
        profile: {
          ...profileDefault,
          promptPresets: { ...profileDefault.promptPresets, main: undefined },
        },
      },
      { purpose: 'preview-main', executionClock: FIXED_CLOCK }
    );
    expect(snapDefault.narrative!.effectivePolicy.authorship.responseUnit).toBe('exchange');
    const defaultWire = JSON.stringify(
      buildMainProviderRequest(compileSnapshotPrompt(snapDefault)).request
    );
    expect(defaultWire).toContain('Response Unit — Exchange');
    expect(fx.work.id).toBeTruthy();
  });

  test('Peer Review #14 [P1] + #15 [P1] + #16 [P1]: Auto-Cast distinguishes comitative 편지와, applies chronological last definitive clause, and never resurrects opening focal in objective/unfocused scope', () => {
    const store = makeStore();
    const fx = seedCastSandbox(store);
    const graph = readNarrativeGraph(store.db, fx.work.id);
    const replay = replayNarrativeLedger({ epistemics: graph.epistemics }, [], []);
    const visibleNoFocal = evaluateNarrativeVisibility(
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
    const roleOf = (res: ReturnType<typeof selectActiveCast>, id: string) =>
      res.cast.find((c) => c.entityId === id)?.role;

    // #14: "편지와 꽃을 내밀었다" (comitative particle 와, NOT remote verb!) -> present (high), NEVER remote!
    const inFront = selectActiveCast(visibleNoFocal, {
      request: '서하가 내 앞에 서서 편지와 꽃을 내밀었다.',
      history: [],
    });
    expect(roleOf(inFront, fx.seoha.id)).toBe('present');
    expect(inFront.cast.find((c) => c.entityId === fx.seoha.id)?.confidence).toBe('high');

    const propOnly = selectActiveCast(visibleNoFocal, {
      request: '서하가 편지와 선물을 꺼냈다.',
      history: [],
    });
    expect(roleOf(propOnly, fx.seoha.id)).toBe('present');

    // Genuine remote verb ("편지가 와서") still classifies as remote!
    const remoteLetter = selectActiveCast(visibleNoFocal, {
      request: '서하에게서 편지가 와서 열어 보았다.',
      history: [],
    });
    expect(roleOf(remoteLetter, fx.seoha.id)).toBe('remote');

    // #15: Later definitive clause wins chronologically within the current turn!
    const arrivedThenLeft = selectActiveCast(visibleNoFocal, {
      request: '서하가 들어왔다. 잠시 후 서하가 떠났다.',
      history: [],
    });
    expect(roleOf(arrivedThenLeft, fx.seoha.id)).toBe('absent');

    const leftThenReturned = selectActiveCast(visibleNoFocal, {
      request: '서하는 아까 떠났다. 잠시 후 서하가 다시 문을 열고 들어왔다.',
      history: [],
    });
    expect(roleOf(leftThenReturned, fx.seoha.id)).toBe('present');

    const activeThenMentioned = selectActiveCast(visibleNoFocal, {
      request: '서하가 들어왔다. 나는 서하의 코트를 보았다.',
      history: [],
    });
    expect(roleOf(activeThenMentioned, fx.seoha.id)).toBe('present');

    // #16: Objective / unfocused scope MUST NOT resurrect openingStaging.focalEntityId into focal or inner monologue voice!
    const visibleObjective = evaluateNarrativeVisibility(
      graph,
      replay,
      {
        audience: 'writer',
        narration: 'objective',
        epistemicMode: 'strict',
        authorizedSecretIds: [],
        branchHead: null,
      },
      []
    );
    const stagingWithFocal = fx.work.work.openings[0]!.staging!;
    expect(stagingWithFocal.focalEntityId).toBe(fx.yujin.id);
    const objCast = selectActiveCast(visibleObjective, {
      openingStaging: stagingWithFocal,
      request: '찻집 문이 조용히 열렸다.',
      history: [],
      work: fx.work.work,
    });
    expect(objCast.cast.some((c) => c.role === 'focal')).toBe(false);
    expect(roleOf(objCast, fx.yujin.id)).not.toBe('focal');

    const objVoices = selectVoicesForCast(visibleObjective, objCast.cast, {
      policy: {
        ...fx.work.work.defaultPolicy,
        perspective: { person: 'third', distance: 'objective', unreliableNarrator: false },
      },
      request: '찻집 문이 조용히 열렸다.',
      openingStaging: stagingWithFocal,
    });
    const yujinInnerSeeds =
      objVoices
        .find((v) => v.entityId === fx.yujin.id)
        ?.seeds.filter((seed) => seed.channel === 'interior') ?? [];
    expect(yujinInnerSeeds).toHaveLength(0);
  });

  test('Native Work merges work-level translationInstructionsMd/extraTranslationTerms with entity projections and projects outfit referenceImageId/referenceCrop', () => {
    const store = makeStore();
    const imgCharHash = sha256Hex('native-char-ref');
    const imgOutfitHash = sha256Hex('native-outfit-ref');
    storeImage(store.db, {
      hash: imgCharHash,
      mime: 'image/png',
      bytes: Buffer.from('char-ref'),
    });
    storeImage(store.db, {
      hash: imgOutfitHash,
      mime: 'image/png',
      bytes: Buffer.from('outfit-ref'),
    });

    const crop = { x: 0.125, y: 0.05, w: 0.75, h: 0.9 };
    const work = store.product.content({
      format: NATIVE_WORK_FORMAT,
      kind: 'bot',
      title: '네이티브 번역·의상 투영 작품',
      description: '',
      work: {
        ...createEmptyNativeWork('novel'),
        premiseMd: '도시의 밤',
        worldMd: '학원 도시',
        translationInstructionsMd: '작품 공통 지침: 담백한 한국어 문어체를 유지한다.',
        extraTranslationTerms: [
          { source: 'Schale', target: '샬레', note: '기관명' },
          { source: 'Hinano', target: '히나노(작품우선)', note: '작품 명시 표기' },
        ],
        images: [
          {
            id: 'char-ref',
            title: '캐릭터 기본',
            description: '',
            blobHash: imgCharHash,
            mime: 'image/png',
            allowedUse: 'both',
          },
          {
            id: 'outfit-ref',
            title: '교복 의상',
            description: '',
            blobHash: imgOutfitHash,
            mime: 'image/png',
            allowedUse: 'both',
          },
        ],
      },
    }) as NativeWorkContent;

    const hinano = createEntity(store, work.id, {
      slug: 'hinano',
      kind: 'character',
      name: '히나노',
      summaryMd: '학생',
      projection: {
        translation: {
          sourceTerm: 'Hinano',
          targetTerm: '히나노(엔티티)',
          registerMd: '차분한 존댓말 사용',
        },
        illustration: {
          appearanceMd: '긴 흑발, 붉은 리본',
          gender: 'girl',
          referenceImageId: 'char-ref',
          outfits: [
            {
              id: 'uniform',
              name: '교복',
              promptMd: 'sailor uniform, navy skirt',
              referenceImageId: 'outfit-ref',
              referenceCrop: crop,
            },
          ],
          activeOutfitId: 'uniform',
        },
      },
    }).entity;

    const second = createEntity(store, work.id, {
      slug: 'ren',
      kind: 'character',
      name: '렌',
      summaryMd: '동급생',
      projection: {
        translation: {
          sourceTerm: 'Ren',
          targetTerm: '렌',
          registerMd: '편안한 반말',
        },
      },
    }).entity;
    expect(second.id).toBeTruthy();

    const chat = store.createChat('네이티브 투영 테스트', { botId: work.id });
    const guide = currentChatTranslationGuide(store, chat.id);
    expect(guide).not.toBeNull();
    expect(guide!.instructions).toContain('작품 공통 지침: 담백한 한국어 문어체를 유지한다.');
    expect(guide!.instructions).toContain('히나노: 차분한 존댓말 사용');
    expect(guide!.instructions).toContain('렌: 편안한 반말');
    expect(guide!.terms.find((t) => t.source === 'Schale')).toEqual({
      source: 'Schale',
      target: '샬레',
      note: '기관명',
    });
    const hinanoTerms = guide!.terms.filter((t) => t.source === 'Hinano');
    expect(hinanoTerms).toHaveLength(1);
    expect(hinanoTerms[0]!.target).toBe('히나노(작품우선)');
    expect(guide!.terms.find((t) => t.source === 'Ren')?.target).toBe('렌');

    // Outfit referenceImageId & referenceCrop project cleanly into defaultIllustrationProfiles & frozenIllustrationReferences
    const defaults = defaultIllustrationProfiles(store, chat.id);
    const hinanoProf = defaults.find((p) => p.id === `entity:${work.id}:${hinano.id}`);
    expect(hinanoProf).toBeDefined();
    expect(hinanoProf!.referenceRef).toBe(`package:${work.id}:bot:char-ref`);
    expect(hinanoProf!.activeOutfitId).toBe('uniform');
    expect(hinanoProf!.outfits).toEqual([
      {
        id: 'uniform',
        label: '교복',
        prompt: 'sailor uniform, navy skirt',
        referenceRef: `package:${work.id}:bot:outfit-ref`,
        referenceCrop: crop,
      },
    ]);

    const frozenRefs = frozenIllustrationReferences(store, chat.id);
    expect(frozenRefs).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          ref: `package:${work.id}:bot:char-ref`,
          role: 'character',
          hash: imgCharHash,
        }),
        expect.objectContaining({
          ref: `package:${work.id}:bot:outfit-ref`,
          role: 'outfit',
          crop,
          hash: imgOutfitHash,
        }),
      ])
    );

    // 0-entity Native Work still produces translationGuide from work-level fields alone
    const soloWork = store.product.content({
      format: NATIVE_WORK_FORMAT,
      kind: 'bot',
      title: '0-엔티티 번역 작품',
      description: '',
      work: {
        ...createEmptyNativeWork('novel'),
        translationInstructionsMd: '엔티티 없이도 번역 지침 유지',
        extraTranslationTerms: [{ source: 'Aether', target: '에테르' }],
      },
    }) as NativeWorkContent;
    const soloChat = store.createChat('0-엔티티 번역 채팅', { botId: soloWork.id });
    const soloGuide = currentChatTranslationGuide(store, soloChat.id);
    expect(soloGuide).not.toBeNull();
    expect(soloGuide!.instructions).toBe('엔티티 없이도 번역 지침 유지');
    expect(soloGuide!.terms).toEqual([{ source: 'Aether', target: '에테르' }]);
  });
});
