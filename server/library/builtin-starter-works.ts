import { randomUUID } from 'node:crypto';
import type { StarterWorkSummary } from '#contracts/operations';
import { NATIVE_WORK_FORMAT } from '../../core/content-model.js';
import { createEmptyNativeWork } from '../../core/native-work.js';
import { createChatAsync } from '../chat/chat-creation.js';
import { addBookmark } from '../chat/reading-state.js';
import { HttpError } from '../request-validation.js';
import type { Store } from '../store.js';
import {
  createEntity,
  createEpistemic,
  createRelation,
  createVoiceSeed,
  upsertEpistemicHolder,
} from './narrative-graph-store.js';

export const DEFAULT_STARTER_WORK_ID = 'sherlock-holmes';

const STARTER_WORKS: readonly StarterWorkSummary[] = [
  {
    id: DEFAULT_STARTER_WORK_ID,
    title: '셜록 홈즈: 베이커가의 기록',
    description:
      '아서 코난 도일의 퍼블릭 도메인 원작을 바탕으로, 안개 낀 런던 베이커가 221B에서 기묘한 사건을 추적하는 고전 추리 서사예요.',
    sourceNotice: 'Public domain (Arthur Conan Doyle)',
    tags: ['고전 추리', '오프닝 2종', '서사 그래프', 'API 키 불필요'],
  },
];

export function builtinStarterWorks(): StarterWorkSummary[] {
  return STARTER_WORKS.map((entry) => ({ ...entry, tags: [...entry.tags] }));
}

function createSherlockStarterWork(store: Store) {
  const work = createEmptyNativeWork('novel');
  work.premiseMd =
    '1880년대 런던 베이커가 221B. 자문 탐정 셜록 홈즈와 퇴역 군의관 존 H. 왓슨은 스코틀랜드 야드에서 날아온 전보 한 통을 계기로, 브릭스턴 가의 빈 집에서 벌어진 의문의 사건을 조사하게 된다.';
  work.worldMd =
    '빅토리아 시대 말기의 런던. 가스등과 짙은 황색 안개, 마차 소리가 뒤섞인 거리 한가운데 베이커가 221B의 어지러운 서재가 자리하고 있다.';
  work.defaultPolicy = {
    mode: 'novel',
    frame: 'ensemble',
    authorship: {
      userCharacter: 'shared',
      actionOutcome: 'established',
      responseUnit: 'manuscript',
    },
    perspective: {
      person: 'auto',
      distance: 'auto',
      unreliableNarrator: false,
    },
    form: 'prose',
    context: {
      voice: 'situational',
      epistemicMode: 'dramatic_irony',
      preloadActiveCast: true,
    },
  };
  work.openings = [
    {
      id: 'opening-scarlet',
      title: '주홍색 연구: 브릭스턴 가의 빈 집',
      textMd:
        '안개가 베이커가의 창유리를 뿌옇게 덮은 아침이었다.\n\n벽난로 옆 안락의자에서 돋보기를 내려놓은 셜록 홈즈가 방금 배달된 전보를 내 쪽으로 툭 밀어 놓았다. 발신인은 스코틀랜드 야드의 그레그슨 경감이었다.\n\n"왓슨, 외투와 모자를 챙기게. 로리스턴 가든 3번지의 빈 집에서 외상 하나 없는 시신이 발견됐다더군. 그리고 바닥에는 주인 모를 결혼반지가 떨어져 있고, 벽에는 붉은 글씨가 적혀 있다네."\n\n홈즈의 회색 눈동자에 오랜만에 날카로운 생기가 돌았다. 창밖 런던의 자갈길 위로 이륜 마차의 바퀴 소리가 빗속을 가르며 다가오고 있었다.',
      card: {
        routeId: 'scarlet-route',
        language: 'ko',
        group: '주홍색 연구',
        summary:
          '그레그슨 경감의 긴급 전보를 받은 아침, 홈즈와 왓슨이 로리스턴 가든 3번지로 향하며 사건이 시작돼요.',
        tags: ['고전 추리', '런던', '첫 사건'],
        recommended: true,
      },
    },
    {
      id: 'opening-baskervilles',
      title: '바스커빌 가의 개: 두고 간 지팡이',
      textMd:
        '아침 식탁 앞에 서 있던 셜록 홈즈가 손님 의자 옆에 기대어 놓인 굵은 떡갈나무 지팡이를 들어 올렸다.\n\n"자네 눈에는 이 지팡이의 주인이 어떤 인물로 보이나, 왓슨?"\n\n은제 고리에는 ‘C.C.H.’라는 머리글자와 1884년이라는 연도가 새겨져 있었다. 잠시 뒤 계단을 울리며 올라온 제임스 모티머 박사의 주머니 안에는 1742년의 빛바랜 바스커빌 가문 양피지 원고가 접혀 있었다.',
      card: {
        routeId: 'baskervilles-route',
        language: 'ko',
        group: '바스커빌 가의 개',
        summary:
          '방문객이 두고 간 지팡이 추리로 시작해, 안개 낀 다트무어 황야의 저주 전설로 이어지는 도입이에요.',
        tags: ['다트무어', '전설', '추리'],
      },
    },
  ];
  work.defaultOpeningId = 'opening-scarlet';
  work.controls = [
    {
      id: 'investigation_pace',
      label: '수사 전개 분위기',
      type: 'select',
      options: [
        {
          id: 'classic',
          label: '고전 왓슨 회고록',
          intent: '관찰과 대화를 차분히 쌓아 올리는 고전 탐정 소설 문체로 전개한다.',
        },
        {
          id: 'urgent',
          label: '긴박한 현장 추적',
          intent: '시간 제한과 현장 단서 대조를 속도감 있게 밀어붙인다.',
        },
      ],
      default: 'classic',
    },
    {
      id: 'london_fog',
      label: '런던 짙은 해무와 가스등 강조',
      type: 'boolean',
      default: true,
      intent: '빅토리아 시대 런던의 안개와 거리 분위기를 장면 묘사에 적극 살린다.',
    },
  ];
  work.presentation = {
    reader: {
      prose: {
        surface: 'paper',
      },
    },
  };

  return store.transaction(() => {
    const created = store.product.content({
      kind: 'bot',
      format: NATIVE_WORK_FORMAT,
      title: '셜록 홈즈: 베이커가의 기록',
      description:
        '아서 코난 도일의 퍼블릭 도메인 원작을 바탕으로, 안개 낀 런던 베이커가 221B에서 기묘한 사건을 추적하는 고전 추리 서사.',
      work,
    });

    const { entity: holmes } = createEntity(store, created.id, {
      slug: 'sherlock-holmes',
      kind: 'character',
      name: '셜록 홈즈',
      aliases: ['홈즈'],
      summaryMd:
        '베이커가 221B에 머무는 세계 유일의 자문 탐정. 사소한 흙 자국과 담뱃재만으로 인물의 행적을 꿰뚫는다.',
      sceneBriefMd:
        '회색 트위드 외투와 돋보기를 챙겨 들었고, 새 사건 앞에서 특유의 활기를 띠고 있다.',
      canonDetailMd:
        '화학 실험과 바이올린 연주를 즐기며, 경찰이 놓친 모순과 침묵 속에서 진실을 도출한다.',
      voiceProfile: {
        baselineMd: '건조하고 정밀한 논리 어조. 불필요한 감탄 없이 관찰 근거를 먼저 짚는다.',
        addressFormsMd: '왓슨에게는 친근하면서도 단호한 하대("자네", "왓슨")를 사용한다.',
      },
    });
    const { entity: watson } = createEntity(store, created.id, {
      slug: 'john-watson',
      kind: 'character',
      name: '존 H. 왓슨',
      aliases: ['왓슨'],
      summaryMd:
        '아프가니스탄에서 복무한 퇴역 군의관이자 홈즈의 하숙 동료. 사건의 전말을 차분한 시선으로 기록한다.',
      sceneBriefMd: '수첩과 회중시계를 품에 넣고 홈즈와 함께 현장으로 나설 준비를 마쳤다.',
    });
    const { entity: bakerStreet } = createEntity(store, created.id, {
      slug: 'baker-street-221b',
      kind: 'location',
      name: '베이커가 221B',
      aliases: ['베이커가'],
      summaryMd:
        '허드슨 부인이 관리하는 2층 하숙집. 신문 스크랩과 화학 기구, 벽난로가 한데 어우러진 홈즈와 왓슨의 거처.',
    });

    createRelation(store, created.id, {
      fromEntityId: holmes.id,
      toEntityId: watson.id,
      relationKind: '하숙 동료이자 수사 파트너',
      direction: 'mutual',
      summaryMd: '홈즈의 날카로운 연역과 왓슨의 현실적인 판단과 기록이 서로의 빈틈을 메운다.',
      visibility: 'public',
    });

    createVoiceSeed(store, created.id, {
      entityId: holmes.id,
      title: '관찰 근거를 짚는 연역 어조',
      channel: 'dialogue',
      partnerIds: [watson.id],
      situationTags: ['추리', '수사'],
      textMd:
        '"데이터가 모이기 전에 가설을 세우는 건 치명적인 실수라네, 왓슨. 사실을 가설에 맞추기 시작하면 눈앞의 진실도 흐려지거든."',
      priority: 10,
    });

    const { epistemic: secret } = createEpistemic(store, created.id, {
      slug: 'rache-red-herring',
      subjectEntityId: holmes.id,
      title: "벽면의 글씨 'RACHE'의 의도",
      truthMd:
        "벽에 쓰인 'RACHE'는 여성 이름 'Rachel'이 아니라 독일어로 '복수'를 뜻하며, 경찰의 수사를 비밀 결사 쪽으로 돌리려는 범인의 의도적인 연막이다.",
      revealConditionMd: '홈즈가 현장 발자국과 벽면 필적의 높이를 대조해 추리를 밝힐 때.',
      disclosurePolicy: 'dramatic_irony',
      defaultRevealed: false,
    });

    upsertEpistemicHolder(store, created.id, secret.id, holmes.id, {
      state: 'suspects',
      perceivedMd: '현장의 글씨가 경찰의 눈을 속이기 위한 연출일 가능성을 염두에 두고 있다.',
    });
    upsertEpistemicHolder(store, created.id, secret.id, watson.id, {
      state: 'unaware',
      perceivedMd: '아직 벽면의 글씨와 사건의 맥락을 듣기 전이다.',
    });

    const latestWork = store.product.available('content', created.id);
    return { latestWork, holmes, watson, bakerStreet, secret };
  });
}

export async function installStarterWork(
  store: Store,
  id: string,
  options: { openChat?: boolean } = {}
): Promise<{
  work: { id: string; revision: number; title: string };
  chat: { id: string; title: string } | null;
}> {
  if (id !== DEFAULT_STARTER_WORK_ID) {
    throw new HttpError(404, 'Unknown starter work');
  }

  const { latestWork, holmes, watson, bakerStreet, secret } = createSherlockStarterWork(store);

  if (options.openChat === false) {
    return {
      work: { id: latestWork.id, revision: latestWork.revision, title: latestWork.title },
      chat: null,
    };
  }

  const { chat } = await createChatAsync(store, {
    title: '주홍색 연구: 브릭스턴 가의 전보',
    botId: latestWork.id,
    nativeStart: {
      packageRevision: latestWork.revision,
      startId: 'opening-scarlet',
      values: { investigation_pace: 'classic', london_fog: true },
      idempotencyKey: `starter-${id}-${randomUUID()}`,
    },
  });

  const headSourceId = chat.headRevision;
  if (headSourceId) {
    store.transaction(() => {
      store.narrativeLedger.appendEvent(chat.id, {
        sourceId: headSourceId,
        kind: 'fact',
        op: 'assert',
        origin: 'author',
        payload: {
          kind: 'fact',
          factType: 'location',
          locationId: bakerStreet.id,
          textMd: '베이커가 221B 서재에 스코틀랜드 야드 그레그슨 경감의 긴급 전보가 도착했다.',
          visibility: { kind: 'public' },
        },
      });
      store.narrativeLedger.appendEvent(chat.id, {
        sourceId: headSourceId,
        kind: 'fact',
        op: 'assert',
        origin: 'author',
        payload: {
          kind: 'fact',
          factType: 'event',
          subjectEntityId: holmes.id,
          textMd: '로리스턴 가든 3번지 빈 집에서 외상 없는 시신과 금빛 결혼반지가 발견되었다.',
          visibility: { kind: 'public' },
        },
      });
      store.narrativeLedger.appendEvent(chat.id, {
        sourceId: headSourceId,
        kind: 'thread',
        op: 'assert',
        origin: 'author',
        payload: {
          kind: 'thread',
          title: '주인 모를 결혼반지의 출처',
          summaryMd:
            '빈 집 마룻바닥에서 굴러나온 여성용 금반지가 피해자와 어떤 관계인지 밝혀야 한다.',
          visibility: { kind: 'public' },
        },
      });
      store.narrativeLedger.appendEvent(chat.id, {
        sourceId: headSourceId,
        kind: 'thread',
        op: 'assert',
        origin: 'author',
        payload: {
          kind: 'thread',
          title: '벽에 적힌 붉은 글씨의 의미',
          summaryMd: '범인이 현장을 떠나기 전 벽면에 붉은 글씨를 남긴 진짜 이유를 확인해야 한다.',
          visibility: { kind: 'public' },
        },
      });
      store.narrativeLedger.appendEvent(chat.id, {
        sourceId: headSourceId,
        kind: 'epistemic',
        op: 'assert',
        origin: 'author',
        payload: {
          kind: 'epistemic',
          epistemicId: secret.id,
          holderEntityId: watson.id,
          state: 'suspects',
          perceivedMd: '전보에 적힌 붉은 글씨가 단순한 이름인지 암호인지 의문을 품기 시작했다.',
        },
      });
      addBookmark(store, chat.id, {
        id: randomUUID(),
        target: { sourceId: headSourceId, representation: 'original' },
        title: '그레그슨 경감의 전보와 로리스턴 가든',
        note: '브릭스턴 가 빈 집 사건의 첫 단서(결혼반지, 붉은 글씨)가 언급된 장면',
        quote: '로리스턴 가든 3번지의 빈 집에서 외상 하나 없는 시신이 발견됐다더군.',
      });
    });
  }

  return {
    work: { id: latestWork.id, revision: latestWork.revision, title: latestWork.title },
    chat: { id: chat.id, title: chat.title },
  };
}
