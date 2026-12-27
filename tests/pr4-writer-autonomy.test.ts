import { describe, expect, test } from 'vitest';
import { defaultCreativePolicy } from '../core/creative-policy.js';
import {
  buildCanonEntityIndex,
  STATIC_CANON_SHEET_BUDGET_TOKENS,
} from '../core/entity-projection.js';
import {
  CODEX_ILLUSTRATION_PROMPT_CONTRACT,
  directingModeContractAddendum,
  ILLUSTRATION_ADULT_FICTION_CONTEXT,
  ILLUSTRATION_PROMPT_CONTRACT,
} from '../core/illustration.js';
import { replayNarrativeLedger } from '../core/narrative-ledger.js';
import { evaluateNarrativeVisibility } from '../core/narrative-visibility.js';
import { createEmptyNativeWork } from '../core/native-work.js';
import { countTextTokens } from '../core/text-tokens.js';
import { isChannelAllowedForRole, selectVoicesForCast } from '../core/voice-selection.js';
import { freezeReservationSnapshot } from '../server/execution/reservation-snapshot.js';
import {
  createEntity,
  createEpistemic,
  createVoiceSeed,
  readNarrativeGraph,
  upsertEpistemicHolder,
} from '../server/library/narrative-graph-store.js';
import { defaultPromptWorkspace } from '../server/library/prompt-workspace.js';
import { completedSource, createTestStore } from './fixtures/story.js';

describe('PR 4: Frontier writer autonomy, static Zone 2 sheets, open voice channels, and prompt de-nannying', () => {
  test('standard-sized works cache full non-secret sheets and untargeted public baseline voice seeds in Zone 2 with 0-byte prefix invariance and Zone 5 deduplication', () => {
    const store = createTestStore();
    const workDoc = createEmptyNativeWork();
    workDoc.premiseMd = '항구 도시의 오래된 인쇄소에서 벌어지는 미스터리.';

    const work = store.product.content({
      kind: 'bot',
      format: 'native-work-v1',
      title: '정적 시트 캐시 검증 작품',
      description: '표준 규모 작품',
      work: workDoc,
    });

    const pressRoom = createEntity(store, work.id, {
      slug: 'press_room',
      kind: 'location',
      name: '활판 인쇄실',
      summaryMd: '잉크 냄새가 배어 있는 1층 작업실.',
      sceneBriefMd: 'PRESS_BRIEF_STATIC: 황동 활자 서랍과 구식 교정기가 놓여 있다.',
      sortOrder: 1,
    }).entity;

    const rooftop = createEntity(store, work.id, {
      slug: 'rooftop_terrace',
      kind: 'location',
      name: '인쇄소 옥상',
      summaryMd: '항구 등대가 내려다보이는 옥상.',
      sceneBriefMd: 'ROOF_BRIEF_STATIC: 바닷바람에 활자 교정지가 퍼덕인다.',
      sortOrder: 2,
    }).entity;

    const seoha = createEntity(store, work.id, {
      slug: 'seoha',
      kind: 'character',
      name: '서하',
      summaryMd: '활판 인쇄소를 지키는 젊은 식자공.',
      sceneBriefMd: 'SEOHA_BRIEF_STATIC: 잉크 묻은 앞치마를 두르고 돋보기로 활자를 고른다.',
      voiceProfile: {
        baselineMd: 'SEOHA_BASELINE_STATIC: 낮고 차분한 경어체.',
        interiorityMd: 'SEOHA_INTERIOR_DYNAMIC: 활자 틈에 숨긴 암호가 들킬까 속으로 긴장한다.',
        addressFormsMd: 'SEOHA_ADDRESS_STATIC: 손님에게는 ~씨, 유진에게는 이름.',
        avoidanceMd: 'SEOHA_AVOID_STATIC: 호들갑스러운 감탄사',
      },
      sortOrder: 3,
    }).entity;

    const yujin = createEntity(store, work.id, {
      slug: 'yujin',
      kind: 'character',
      name: '유진',
      summaryMd: '해양 신문사 특집부 기자.',
      sceneBriefMd: 'YUJIN_BRIEF_STATIC: 수첩과 만년필을 손에 쥐고 질문을 던진다.',
      voiceProfile: {
        baselineMd: 'YUJIN_BASELINE_STATIC: 빠르고 명료한 반존대.',
        interiorityMd: 'YUJIN_INTERIOR_DYNAMIC: 특종보다 서하의 안전이 먼저라고 속으로 다짐한다.',
      },
      sortOrder: 4,
    }).entity;

    createEntity(store, work.id, {
      slug: 'harbor_master',
      kind: 'character',
      name: '항만장 도윤',
      summaryMd: '야간 출항 허가권을 쥔 항만 책임자.',
      sceneBriefMd: 'DOYUN_BRIEF_STATIC: 회중시계를 확인하며 부두를 순찰한다.',
      voiceProfile: {
        baselineMd: 'DOYUN_BASELINE_STATIC: 짧고 단호한 명령조.',
      },
      sortOrder: 5,
    });

    const secret = createEpistemic(store, work.id, {
      slug: 'cipher_plate',
      title: '암호 동판의 행방',
      truthMd: 'SECRET_TRUTH_CIPHER: 서하가 구식 교정기 아래에 암호 동판을 숨겼다.',
      disclosurePolicy: 'strict',
    }).epistemic;

    upsertEpistemicHolder(store, work.id, secret.id, seoha.id, {
      state: 'knows',
      coverStoryMd: '평범한 고장 난 교정기라고 둘러댄다.',
    });

    const publicBaselineSeed = createVoiceSeed(store, work.id, {
      entityId: seoha.id,
      title: '평소 응대',
      channel: 'dialogue',
      textMd: 'STATIC_PUBLIC_SEED: "교정본은 내일 아침 첫 배가 뜨기 전에 맞춰 두겠습니다."',
      priority: 10,
    }).voiceSeed;

    const partnerSeed = createVoiceSeed(store, work.id, {
      entityId: seoha.id,
      title: '유진에게 건네는 말',
      channel: 'dialogue',
      partnerIds: [yujin.id],
      textMd: 'DYNAMIC_PARTNER_SEED: "유진아, 이 호외 활자는 아직 밖으로 나가면 안 돼."',
      priority: 12,
    }).voiceSeed;

    const secretSeed = createVoiceSeed(store, work.id, {
      entityId: seoha.id,
      title: '동판 고백',
      channel: 'dialogue',
      visibility: { kind: 'requires-secret', secretId: secret.id },
      textMd: 'DYNAMIC_SECRET_SEED: "교정기 바닥 판을 들어 올리면 동판이 있어요."',
      priority: 20,
    }).voiceSeed;

    const chat = store.createChat('PR4 정적 시트 채팅', { botId: work.id });
    const s1 = completedSource(store, chat.id, '비가 그친 저녁, 인쇄실 등불이 켜졌다.');

    const freezeTurn = (opts: {
      locationId: string;
      focalEntityId?: string;
      distance: 'limited' | 'omniscient';
      defaultCastIds: string[];
      authorizeSecret?: boolean;
    }) => {
      const profile = store.profiles.snapshot(chat.id, 'main', s1.id);
      const native = profile.nativeWork!;
      profile.nativeWork = {
        ...native,
        work: {
          ...native.work,
          defaultLocationId: opts.locationId,
          defaultCastIds: opts.defaultCastIds,
          policy: {
            ...native.work.policy,
            perspective: {
              person: 'third',
              distance: opts.distance,
              focalEntityId: opts.focalEntityId,
            },
          },
        },
      };
      return freezeReservationSnapshot(
        store,
        {
          chatId: chat.id,
          parentRevision: s1.id,
          settingsRevision: chat.settingsRevision,
          settings: chat.settings,
          request:
            opts.defaultCastIds.length > 1
              ? '서하가 유진과 마주 앉았다. 유진이 서하에게 말을 걸었다.'
              : '서하가 창가에 서서 말했다.',
          history: store.history(s1.id),
          resources: store.profiles.resources(chat.id, profile),
          profile,
          turnDirection: {
            ...(opts.authorizeSecret
              ? {
                  revealAuthorizations: [
                    { secretId: secret.id, scope: 'next-generation' as const },
                  ],
                }
              : {}),
          },
        },
        {
          purpose: 'preview-main',
          executionClock: () => ({ iso: '2026-12-20T05:00:00.000Z', unix: 1_797_742_800 }),
        }
      );
    };

    const snapLimitedSeoha = freezeTurn({
      locationId: pressRoom.id,
      focalEntityId: seoha.id,
      distance: 'limited',
      defaultCastIds: [seoha.id, yujin.id],
      authorizeSecret: false,
    });

    const snapLimitedYujinUnrevealed = freezeTurn({
      locationId: pressRoom.id,
      focalEntityId: yujin.id,
      distance: 'limited',
      defaultCastIds: [seoha.id, yujin.id],
      authorizeSecret: false,
    });

    const snapLimitedYujinRevealed = freezeTurn({
      locationId: rooftop.id,
      focalEntityId: yujin.id,
      distance: 'limited',
      defaultCastIds: [seoha.id, yujin.id],
      authorizeSecret: true,
    });

    const snapOmniscient = freezeTurn({
      locationId: rooftop.id,
      distance: 'omniscient',
      defaultCastIds: [seoha.id],
      authorizeSecret: false,
    });

    const canonA = snapLimitedSeoha.narrative!.canonEntityIndexMd;
    const canonUnrevealed = snapLimitedYujinUnrevealed.narrative!.canonEntityIndexMd;
    const canonB = snapLimitedYujinRevealed.narrative!.canonEntityIndexMd;
    const canonC = snapOmniscient.narrative!.canonEntityIndexMd;

    // 1. 0-byte identical Zone 2 <entity_index> across location, cast, POV, holder knowledge, and secret reveal changes!
    expect(canonA).toBe(canonUnrevealed);
    expect(canonUnrevealed).toBe(canonB);
    expect(canonB).toBe(canonC);

    // 2. All characters (including off-stage 도윤) have their briefs and baseline voices available in Zone 2!
    expect(canonA).toContain('PRESS_BRIEF_STATIC');
    expect(canonA).toContain('ROOF_BRIEF_STATIC');
    expect(canonA).toContain('SEOHA_BRIEF_STATIC');
    expect(canonA).toContain('YUJIN_BRIEF_STATIC');
    expect(canonA).toContain('DOYUN_BRIEF_STATIC');
    expect(canonA).toContain('SEOHA_BASELINE_STATIC');
    expect(canonA).toContain('SEOHA_ADDRESS_STATIC');
    expect(canonA).toContain('피하는 표현: SEOHA_AVOID_STATIC');
    expect(canonA).toContain('DOYUN_BASELINE_STATIC');
    expect(canonA).toContain(publicBaselineSeed.textMd);

    // 3. POV-gated interiority and secret-gated seeds NEVER leak into static Zone 2!
    expect(canonA).not.toContain('SEOHA_INTERIOR_DYNAMIC');
    expect(canonA).not.toContain('YUJIN_INTERIOR_DYNAMIC');
    expect(canonA).not.toContain(partnerSeed.textMd);
    expect(canonA).not.toContain(secretSeed.textMd);
    expect(canonA).not.toContain('SECRET_TRUTH_CIPHER');

    // 4. Zone 5 <turn_frame> deduplicates static sheets/baseline seeds while preserving POV interiority & dynamic seeds!
    const frameA = snapLimitedSeoha.narrative!.turnFrameMd;
    expect(frameA).not.toContain('PRESS_BRIEF_STATIC');
    expect(frameA).not.toContain('SEOHA_BRIEF_STATIC');
    expect(frameA).not.toContain('SEOHA_BASELINE_STATIC');
    expect(frameA).not.toContain(publicBaselineSeed.textMd);
    expect(frameA).toContain('SEOHA_INTERIOR_DYNAMIC');
    expect(frameA).not.toContain('YUJIN_INTERIOR_DYNAMIC');
    expect(frameA).toContain(partnerSeed.textMd);
    expect(frameA).toContain(secretSeed.textMd); // Seoha is the secret holder ('knows')

    const frameUnrevealed = snapLimitedYujinUnrevealed.narrative!.turnFrameMd;
    expect(frameUnrevealed).toContain('YUJIN_INTERIOR_DYNAMIC');
    expect(frameUnrevealed).not.toContain('SEOHA_INTERIOR_DYNAMIC');
    expect(frameUnrevealed).not.toContain(secretSeed.textMd); // Unaware Yujin POV withholds strict secret seed!
    expect(frameUnrevealed).not.toContain('SECRET_TRUTH_CIPHER');

    const frameB = snapLimitedYujinRevealed.narrative!.turnFrameMd;
    expect(frameB).toContain('YUJIN_INTERIOR_DYNAMIC');
    expect(frameB).not.toContain('SEOHA_INTERIOR_DYNAMIC');
    expect(frameB).toContain(secretSeed.textMd); // 1-shot reveal authorization unlocks it!

    const frameC = snapOmniscient.narrative!.turnFrameMd;
    expect(frameC).toContain('SEOHA_INTERIOR_DYNAMIC');
  });

  test('large works exceeding STATIC_CANON_SHEET_BUDGET_TOKENS fall back cleanly to adaptive Tier-0 <entity_index>', () => {
    const store = createTestStore();
    const work = store.product.content({
      kind: 'bot',
      format: 'native-work-v1',
      title: '대규모 군상극 폴백 검증',
      description: '대형 캐스트',
      work: createEmptyNativeWork(),
    });

    for (let i = 1; i <= 120; i++) {
      createEntity(store, work.id, {
        slug: `cast_${i}`,
        kind: 'character',
        name: `군상인물${i}`,
        summaryMd: `제${i}함대 소속 항해사로 북방 해류의 풍향과 수심을 기록하며 야간 당직 신호를 담당한다.`,
        sceneBriefMd: `LARGE_BRIEF_${i}: 육분의와 해도 원통을 옆구리에 끼고 갑판 난간에 서서 등대 불빛을 관측한다.`,
        voiceProfile: {
          baselineMd: `LARGE_VOICE_${i}: 바다 사람 특유의 간결하고 절도 있는 보고체와 낮은 호흡을 유지한다.`,
        },
        sortOrder: i,
      });
    }

    const graph = readNarrativeGraph(store.db, work.id);
    const visible = evaluateNarrativeVisibility(
      graph,
      replayNarrativeLedger(graph, [], []),
      {
        audience: 'writer',
        narration: 'limited',
        epistemicMode: 'strict',
        authorizedSecretIds: [],
        branchHead: null,
      },
      []
    );

    const built = buildCanonEntityIndex(visible);
    expect(STATIC_CANON_SHEET_BUDGET_TOKENS).toBe(8_000);
    expect(built.staticSheetEntityIds).toEqual([]);
    expect(built.staticBaselineSeedIds).toEqual([]);
    expect(built.markdown).not.toContain('LARGE_BRIEF_1');
    expect(built.markdown).not.toContain('LARGE_VOICE_1');
    expect(countTextTokens(built.markdown)).toBeLessThanOrEqual(16_000);
  });

  test('open voice channels allow custom slugs and letter/narration on present/remote cast while strictly gating interior by POV', () => {
    const store = createTestStore();
    const work = store.product.content({
      kind: 'bot',
      format: 'native-work-v1',
      title: '보이스 채널 개방 검증',
      description: '커스텀 채널',
      work: createEmptyNativeWork(),
    });

    const focal = createEntity(store, work.id, {
      slug: 'focal_mage',
      kind: 'character',
      name: '리나',
      sortOrder: 1,
    }).entity;
    const present = createEntity(store, work.id, {
      slug: 'present_partner',
      kind: 'character',
      name: '카일',
      sortOrder: 2,
    }).entity;
    const remote = createEntity(store, work.id, {
      slug: 'remote_operator',
      kind: 'character',
      name: '노아',
      sortOrder: 3,
    }).entity;

    const telepathySeed = createVoiceSeed(store, work.id, {
      entityId: present.id,
      title: '감응 통신',
      channel: 'telepathy',
      textMd: '《들리나, 리나. 결계 서쪽이 열렸어.》',
      priority: 15,
    }).voiceSeed;
    const presentLetterSeed = createVoiceSeed(store, work.id, {
      entityId: present.id,
      title: '쪽지 필체',
      channel: 'letter',
      textMd: '— 자정에 종탑 아래서 기다림.',
      priority: 10,
    }).voiceSeed;
    const presentInteriorSeed = createVoiceSeed(store, work.id, {
      entityId: present.id,
      title: '카일 속마음',
      channel: 'interior',
      textMd: '카일은 손끝의 떨림을 애써 감췄다.',
      priority: 20,
    }).voiceSeed;
    const remoteRadioSeed = createVoiceSeed(store, work.id, {
      entityId: remote.id,
      title: '무전 교신',
      channel: 'radio',
      textMd: '[치직— 관제탑 응답하라, 고도 유지 중.]',
      priority: 15,
    }).voiceSeed;

    const graph = readNarrativeGraph(store.db, work.id);
    const visible = evaluateNarrativeVisibility(
      graph,
      replayNarrativeLedger(graph, [], []),
      {
        focalEntityId: focal.id,
        audience: 'writer',
        narration: 'limited',
        epistemicMode: 'strict',
        authorizedSecretIds: [],
        branchHead: null,
      },
      []
    );

    const limitedPolicy = defaultCreativePolicy('novel');
    limitedPolicy.perspective = {
      ...limitedPolicy.perspective,
      person: 'third',
      distance: 'limited',
      focalEntityId: focal.id,
    };

    expect(isChannelAllowedForRole('telepathy', 'present', limitedPolicy)).toBe(true);
    expect(isChannelAllowedForRole('radio', 'remote', limitedPolicy)).toBe(true);
    expect(isChannelAllowedForRole('interior', 'present', limitedPolicy)).toBe(false);

    const cast = [
      {
        entityId: focal.id,
        role: 'focal' as const,
        confidence: 'high' as const,
        selectedTiers: [0, 1] as (0 | 1)[],
        evidence: [],
      },
      {
        entityId: present.id,
        role: 'present' as const,
        confidence: 'high' as const,
        selectedTiers: [0, 1] as (0 | 1)[],
        evidence: [],
      },
      {
        entityId: remote.id,
        role: 'remote' as const,
        confidence: 'high' as const,
        selectedTiers: [0, 1] as (0 | 1)[],
        evidence: [],
      },
    ];

    const limitedVoices = selectVoicesForCast(visible, cast, {
      policy: limitedPolicy,
      request: '무전과 감응으로 신호를 주고받는다.',
    });
    const presentVoiceLimited = limitedVoices.find((v) => v.entityId === present.id);
    const remoteVoiceLimited = limitedVoices.find((v) => v.entityId === remote.id);
    expect(presentVoiceLimited?.seeds.map((s) => s.id)).toContain(telepathySeed.id);
    expect(presentVoiceLimited?.seeds.map((s) => s.id)).toContain(presentLetterSeed.id);
    expect(presentVoiceLimited?.seeds.map((s) => s.id)).not.toContain(presentInteriorSeed.id);
    expect(remoteVoiceLimited?.seeds.map((s) => s.id)).toContain(remoteRadioSeed.id);

    const omniPolicy = defaultCreativePolicy('novel');
    omniPolicy.perspective = {
      ...omniPolicy.perspective,
      person: 'third',
      distance: 'omniscient',
    };
    const omniVoices = selectVoicesForCast(visible, cast, {
      policy: omniPolicy,
      request: '모두의 속마음과 통신이 교차한다.',
    });
    const presentVoiceOmni = omniVoices.find((v) => v.entityId === present.id);
    expect(presentVoiceOmni?.seeds.map((s) => s.id)).toContain(presentInteriorSeed.id);
  });

  test('defaultPromptWorkspace explicitly disables mainJudgment and illustration contracts stay free of self-censorship lecturing', () => {
    const workspace = defaultPromptWorkspace();
    expect(workspace.mainJudgmentEnabled).toBe(false);

    expect(CODEX_ILLUSTRATION_PROMPT_CONTRACT).not.toContain('safe visual storytelling');
    expect(CODEX_ILLUSTRATION_PROMPT_CONTRACT).not.toContain('rather than refusing');
    expect(CODEX_ILLUSTRATION_PROMPT_CONTRACT).toContain(ILLUSTRATION_ADULT_FICTION_CONTEXT);
    expect(ILLUSTRATION_PROMPT_CONTRACT).not.toContain('Do not repeat');

    const povNote = directingModeContractAddendum('pov', 'comfyui');
    const comicNaiNote = directingModeContractAddendum('comic', 'novelai');
    expect(povNote).not.toContain('Do NOT');
    expect(povNote).toContain('pov hands');
    expect(comicNaiNote).not.toContain('ARE allowed ONLY');
    expect(comicNaiNote).not.toContain('VERY END');
    expect(comicNaiNote).toContain('Text: <verbatim short line>');
  });
});
