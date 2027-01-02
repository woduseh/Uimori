import { describe, expect, test } from 'vitest';
import { NATIVE_WORK_FORMAT, type NativeWorkContent } from '../core/content-model.js';
import type { IllustrationJobInput } from '../core/illustration.js';
import { createEmptyNativeWork } from '../core/native-work.js';
import type { PackageImage } from '../core/package-images.js';
import { writeSceneCheckpointWorkStateInTransaction } from '../server/chat/scene-checkpoints.js';
import { defaultIllustrationProfiles } from '../server/illustration/illustration-profile-defaults.js';
import { collectIllustrationExtractorSources } from '../server/illustration/illustration-profile-extractor.js';
import { loadIllustrationResearchContext } from '../server/illustration/illustration-queries.js';
import { illustrationResearch } from '../server/illustration/illustration-research.js';
import { illustrationReferenceCandidates } from '../server/illustration/illustration-settings.js';
import { putImageBlob } from '../server/illustration/package-images.js';
import {
  buildIllustrationScene,
  resolveResearchSnapshot,
} from '../server/illustration/runner-context.js';
import {
  createEntity,
  createEpistemic,
  updateEntity,
} from '../server/library/narrative-graph-store.js';
import { completedSource, createTestStore } from './fixtures/story.js';

const PNG_MAGIC = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

function putTestImg(
  store: ReturnType<typeof createTestStore>,
  id: string,
  allowedUse: PackageImage['allowedUse'] = 'inline'
): PackageImage {
  const bytes = Buffer.concat([PNG_MAGIC, Buffer.from(`img:${id}`, 'utf8')]);
  const blob = putImageBlob(store.product, { mime: 'image/png', base64: bytes.toString('base64') });
  return {
    id,
    title: id,
    description: '',
    blobHash: blob.hash,
    mime: blob.mime,
    allowedUse,
  };
}

describe('Native Work illustration P0 fixes', () => {
  test('illustrationReferenceCandidates filters hidden, author-only, unrevealed-secret, and archived images while preserving public/profile portraits', () => {
    const store = createTestStore();
    const images = [
      putTestImg(store, 'pub_portrait', 'profile'),
      putTestImg(store, 'pub_bg', 'inline'),
      putTestImg(store, 'hidden_cg', 'inline'),
      putTestImg(store, 'author_only_cg', 'inline'),
      putTestImg(store, 'secret_cg', 'inline'),
      putTestImg(store, 'archived_portrait', 'both'),
    ];
    const work = store.product.content({
      format: NATIVE_WORK_FORMAT,
      kind: 'bot',
      title: '삽화 가시성 테스트',
      description: '',
      work: {
        ...createEmptyNativeWork(),
        premiseMd: '항구 도시의 비밀 서점.',
        images,
      },
    }) as NativeWorkContent;

    const protag = createEntity(store, work.id, {
      kind: 'character',
      slug: 'seoha',
      name: '서하',
      summaryMd: '주인공',
    }).entity;

    const secret = createEpistemic(store, work.id, {
      slug: 'hidden-past',
      title: '숨겨진 과거',
      truthMd: '비밀 진실',
      disclosurePolicy: 'strict',
      defaultRevealed: false,
    }).epistemic;

    const archivedChar = createEntity(store, work.id, {
      kind: 'character',
      slug: 'old-char',
      name: '옛 인물',
      projection: { illustration: { referenceImageId: 'archived_portrait' } },
    }).entity;
    updateEntity(store, work.id, archivedChar.id, { archived: true });

    const latest = store.product.stored('content', work.id);
    store.product.content(
      {
        format: NATIVE_WORK_FORMAT,
        kind: 'bot',
        title: work.title,
        description: work.description,
        expectedRevision: latest.revision,
        work: {
          ...work.work,
          policy: {
            perspective: {
              person: 'third',
              distance: 'limited',
              focalEntityId: protag.id,
              unreliableNarrator: false,
            },
          },
          visuals: {
            assets: {
              hidden_cg: { role: 'cg', use: 'hidden' },
              author_only_cg: { role: 'cg', visibility: { kind: 'author-only' } },
              secret_cg: {
                role: 'cg',
                visibility: { kind: 'requires-secret', secretId: secret.id },
              },
            },
          },
        },
      },
      work.id
    );

    const chat = store.createChat('삽화 가시성 채팅', { botId: work.id });
    const candidateIds = illustrationReferenceCandidates(store, chat.id).map(
      (asset) => asset.packageOwner?.imageId ?? asset.id
    );
    expect(candidateIds).toContain('pub_portrait');
    expect(candidateIds).toContain('pub_bg');
    expect(candidateIds).not.toContain('hidden_cg');
    expect(candidateIds).not.toContain('author_only_cg');
    expect(candidateIds).not.toContain('secret_cg');
    expect(candidateIds).not.toContain('archived_portrait');

    // Once the secret is revealed to the focal character on the branch, secret_cg becomes eligible
    const s1 = completedSource(store, chat.id, '비밀이 드러났다.');
    store.narrativeLedger.appendEvent(chat.id, {
      sourceId: s1.id,
      kind: 'epistemic',
      op: 'assert',
      payload: {
        kind: 'epistemic',
        epistemicId: secret.id,
        holderEntityId: protag.id,
        state: 'knows',
      },
    });
    const afterRevealIds = illustrationReferenceCandidates(store, chat.id).map(
      (asset) => asset.packageOwner?.imageId ?? asset.id
    );
    expect(afterRevealIds).toContain('secret_cg');
    expect(afterRevealIds).not.toContain('hidden_cg');
    expect(afterRevealIds).not.toContain('author_only_cg');
    expect(afterRevealIds).not.toContain('archived_portrait');
  });

  test('top-level entity referenceCrop and live branch workState.outfits project into defaultIllustrationProfiles', () => {
    const store = createTestStore();
    const images = [
      putTestImg(store, 'hana_base', 'both'),
      putTestImg(store, 'hana_maid', 'inline'),
      putTestImg(store, 'hana_casual', 'inline'),
    ];
    const work = store.product.content({
      format: NATIVE_WORK_FORMAT,
      kind: 'bot',
      title: '의상과 크롭 테스트',
      description: '',
      work: { ...createEmptyNativeWork(), premiseMd: '동아리방 일상.', images },
    }) as NativeWorkContent;

    const crop = { x: 0.1, y: 0.05, w: 0.5, h: 0.6 };
    const hana = createEntity(store, work.id, {
      kind: 'character',
      slug: 'hana',
      name: '이하나',
      projection: {
        illustration: {
          appearanceMd: '긴 흑발과 밝은 미소.',
          gender: 'female',
          referenceImageId: 'hana_base',
          referenceCrop: crop,
          activeOutfitId: 'casual',
          outfits: [
            {
              id: 'casual',
              name: '사복',
              promptMd: 'white blouse',
              referenceImageId: 'hana_casual',
            },
            {
              id: 'maid',
              name: '메이드복',
              promptMd: 'black maid dress',
              referenceImageId: 'hana_maid',
            },
          ],
        },
      },
    }).entity;

    const chat = store.createChat('의상 전환 채팅', { botId: work.id });
    const s1 = completedSource(store, chat.id, '하나가 사복 차림으로 인사했다.');
    const s2 = completedSource(store, chat.id, '하나가 메이드복으로 갈아입었다.');
    store.transaction(() => {
      writeSceneCheckpointWorkStateInTransaction(
        store,
        chat.id,
        s2.id,
        { outfits: { [hana.id]: 'maid' } },
        1
      );
    });

    // At s1 (before outfit change): static default 'casual' + top-level referenceCrop
    const profilesAtS1 = defaultIllustrationProfiles(store, chat.id, s1.id);
    expect(profilesAtS1).toHaveLength(1);
    expect(profilesAtS1[0]).toMatchObject({
      name: '이하나',
      referenceRef: `package:${work.id}:bot:hana_base`,
      referenceCrop: crop,
      activeOutfitId: 'casual',
    });

    // At s2 (after outfit change): live branch outfit 'maid' overrides static default
    const profilesAtS2 = defaultIllustrationProfiles(store, chat.id, s2.id);
    expect(profilesAtS2[0]?.activeOutfitId).toBe('maid');
    expect(profilesAtS2[0]?.referenceCrop).toEqual(crop);
  });

  test('Native Work feeds buildIllustrationScene, illustrationResearch, and collectIllustrationExtractorSources without leaking restricted docs', () => {
    const store = createTestStore();
    const work = store.product.content({
      format: NATIVE_WORK_FORMAT,
      kind: 'bot',
      title: '달빛 서점',
      description: '항구 서점 이야기',
      work: {
        ...createEmptyNativeWork(),
        premiseMd: '비 오는 항구 도시의 오래된 서점.',
        worldMd: '가스등이 켜지는 1920년대풍 항구.',
        documents: [
          {
            id: 'public-lore',
            title: '서점 구조',
            mode: 'on-demand',
            textMd: '2층 다락방에는 천체 망원경이 놓여 있다.',
          },
          {
            id: 'secret-doc',
            title: '작가 비밀 메모',
            mode: 'on-demand',
            visibility: { kind: 'author-only' },
            textMd: 'TOP_SECRET_AUTHOR_ONLY_SPOILER',
          },
        ],
      },
    }) as NativeWorkContent;

    createEntity(store, work.id, {
      kind: 'character',
      slug: 'seoha',
      name: '서하',
      summaryMd: '은발에 초록 눈을 가진 서점 점주.',
      canonDetailMd: '언제나 짙은 감색 앞치마를 두른다.',
    });

    const chat = store.createChat('달빛 서점 삽화 채팅', { botId: work.id });
    const s1 = completedSource(store, chat.id, '서하가 2층 다락방 창문을 열었다.');

    // 1) loadIllustrationResearchContext + resolveResearchSnapshot + buildIllustrationScene + illustrationResearch
    const loaded = loadIllustrationResearchContext(store, s1, 'codex');
    expect(loaded.research?.packagesHash).toBeTruthy();
    const jobInput = {
      task: 'render',
      generator: 'codex',
      settingsRevision: 1,
      styleGuidance: '',
      maxAutoRetries: 0,
      research: loaded.research,
    } as IllustrationJobInput;

    const hydratedSnapshot = resolveResearchSnapshot(store, s1, jobInput);
    const scene = buildIllustrationScene(s1, hydratedSnapshot, jobInput, false);
    expect(scene.bot).toContain('비 오는 항구 도시의 오래된 서점.');
    expect(scene.bot).toContain('가스등이 켜지는 1920년대풍 항구.');
    expect(scene.bot).not.toContain('TOP_SECRET_AUTHOR_ONLY_SPOILER');

    const research = illustrationResearch(hydratedSnapshot, jobInput);
    expect(research.hasSources).toBe(true);
    const searchRes = research.execute('illustration.sources.search', { query: '천체 망원경' }) as {
      matches: { id: string; path: string; excerpt: string }[];
    };
    expect(searchRes.matches.length).toBeGreaterThan(0);
    expect(searchRes.matches[0]?.excerpt).toContain('천체 망원경');

    const entitySearch = research.execute('illustration.sources.search', {
      query: '감색 앞치마',
    }) as {
      matches: { excerpt: string }[];
    };
    expect(entitySearch.matches.length).toBeGreaterThan(0);

    const secretSearch = research.execute('illustration.sources.search', {
      query: 'TOP_SECRET_AUTHOR_ONLY_SPOILER',
    }) as { matches: unknown[] };
    expect(secretSearch.matches).toHaveLength(0);

    // 2) collectIllustrationExtractorSources passes Native Work description + visible entities/docs (no author-only leak)
    const sources = collectIllustrationExtractorSources(store, chat.id);
    expect(sources).toHaveLength(1);
    expect(sources[0]?.title).toBe('달빛 서점');
    expect(sources[0]?.description).toContain('비 오는 항구 도시의 오래된 서점.');
    expect(sources[0]?.loreSnippet).toContain('은발에 초록 눈을 가진 서점 점주.');
    expect(sources[0]?.loreSnippet).toContain('천체 망원경');
    expect(sources[0]?.loreSnippet).not.toContain('TOP_SECRET_AUTHOR_ONLY_SPOILER');
  });
});
