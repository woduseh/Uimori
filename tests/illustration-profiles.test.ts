import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import {
  MAX_ILLUSTRATION_PROFILES,
  readIllustrationAppearanceProfiles,
  resolveIllustrationGender,
  selectIllustrationSceneProfiles,
  validateIllustrationAppearanceProfiles,
  validateIllustrationOutfits,
} from '../core/illustration-profiles.js';
import { sceneCharacterProfile } from '../core/illustration.js';
import { updateIllustrationReferencesInput } from '../packages/contracts/src/domains/illustrations/operations.js';
import {
  checkedPortableIllustrationReferences,
  restoreIllustrationReferences,
} from '../server/illustration/illustration-reference-copy.js';
import { sanitizeExtractedIllustrationProfiles } from '../server/illustration/illustration-profile-extractor.js';
import { illustrationManageTool } from '../server/helper/actions/illustration-actions.js';
import { saveIllustrationProfiles } from '../server/helper/helper-illustration-profiles.js';
import {
  frozenIllustrationReferences,
  illustrationReferences,
  updateIllustrationReferences,
} from '../server/illustration/illustration-settings.js';
import { storeImage } from '../server/illustration/image-storage.js';
import { createFixtureChat, fixtureBotInput } from './fixtures/chat.js';
import { PNG_BASE64, referenceAsset } from './fixtures/illustration.js';
import { createTestStore } from './fixtures/story.js';

function makeProfiles(count: number) {
  return Array.from({ length: count }, (_, idx) => ({
    id: `char-${idx + 1}`,
    name: `인물 ${idx + 1}`,
    gender: 'girl' as const,
    appearance: `appearance traits for character ${idx + 1}`,
  }));
}

it('recognizes only unambiguous illustration gender labels from free-text entity projections', () => {
  for (const text of ['girl', ' Female ', 'Woman', 'F', '여성', '여자', '여'])
    expect(resolveIllustrationGender(text)).toBe('girl');
  for (const text of ['boy', 'MALE', 'man', 'm', '남성', '남자', '남'])
    expect(resolveIllustrationGender(text)).toBe('boy');
  for (const text of ['other', '기타']) expect(resolveIllustrationGender(text)).toBe('other');
  for (const text of [undefined, '', '   ', '여성, 남성', 'unknown', 'constructor', 'fox'])
    expect(resolveIllustrationGender(text)).toBeUndefined();
});

describe('illustration character profiles 256 limit & scene selection', () => {
  it('resolves helper outfit image IDs to chat references and accepts a null crop to clear it', () => {
    const store = createTestStore();
    const bytes = Buffer.from(PNG_BASE64, 'base64');
    const blobHash = createHash('sha256').update(bytes).digest('hex');
    storeImage(store.db, { hash: blobHash, mime: 'image/png', bytes });
    const input = fixtureBotInput();
    input.package.images = [
      {
        id: 'uniform',
        title: 'Uniform',
        description: '',
        mime: 'image/png',
        blobHash,
        allowedUse: 'inline',
      },
    ];
    input.package.nativeRisu.assets = [
      { name: 'Uniform', uri: 'embeded://assets/other/image/Uniform.png', imageId: 'uniform' },
    ];
    const bot = store.product.content(input);
    const chat = createFixtureChat(store, '채팅', { botId: bot.id });
    const ref = `package:${bot.id}:bot:uniform`;
    const crop = { x: 0.1, y: 0.1, w: 0.5, h: 0.5 };
    const save = (referenceCrop: typeof crop | null, referenceImageId = 'uniform') => {
      const { profiles } = illustrationManageTool.schema.parse({
        action: 'profiles_save',
        profiles: [
          {
            name: 'Mira',
            appearance: 'silver hair',
            activeOutfitId: 'school',
            outfits: [
              { id: 'school', label: '교복', prompt: 'uniform', referenceImageId, referenceCrop },
            ],
          },
        ],
      });
      return saveIllustrationProfiles(store, chat.id, { profiles });
    };
    expect(save(crop).changed).toBe(true);
    expect(save(crop).changed).toBe(false);
    expect(frozenIllustrationReferences(store, chat.id)).toMatchObject([
      { ref, role: 'outfit', crop },
    ]);
    expect(save(null).changed).toBe(true);
    const slot = illustrationReferences(store, chat.id).chatCharacterProfiles[0]!.outfits![0]!;
    expect(slot.referenceRef).toBe(ref);
    expect(slot.referenceImageId).toBeUndefined();
    expect(slot.referenceCrop).toBeUndefined();
    expect(() => save(null, 'missing')).toThrow('ILLUSTRATION_REFERENCE_UNAVAILABLE');
    expect(frozenIllustrationReferences(store, chat.id)[0]?.crop).toBeUndefined();
  });

  it('counts eight direct references separately from the active profile and outfit limit', () => {
    const store = createTestStore();
    const chat = createFixtureChat(store, '참고 이미지');
    const images = Array.from({ length: 65 }, (_, i) => referenceAsset(store, chat.id, String(i)));
    const references = images.slice(0, 8).map((ref) => ({ ref, role: 'style' }));
    const profiles = makeProfiles(57).map((profile, i) => ({
      ...profile,
      referenceRef: images[i + 8],
    }));
    const saved = updateIllustrationReferences(store, chat.id, {
      expectedRevision: 0,
      references,
      chatCharacterProfiles: profiles.slice(0, 56),
    });
    expect(frozenIllustrationReferences(store, chat.id)).toHaveLength(64);
    expect(() =>
      updateIllustrationReferences(store, chat.id, {
        expectedRevision: saved.revision,
        references,
        chatCharacterProfiles: profiles,
      })
    ).toThrow('ILLUSTRATION_REFERENCES_TOO_MANY');
    expect(
      updateIllustrationReferencesInput.safeParse({
        id: chat.id,
        expectedRevision: saved.revision,
        references: [...references, { ref: images[8], role: 'style' }],
      }).success
    ).toBe(false);
  });
  it('accepts up to 256 profiles and rejects 257 across core, contracts, extractor, and backup', () => {
    const atLimit = makeProfiles(MAX_ILLUSTRATION_PROFILES);
    const overLimit = makeProfiles(MAX_ILLUSTRATION_PROFILES + 1);

    expect(MAX_ILLUSTRATION_PROFILES).toBe(256);
    expect(validateIllustrationAppearanceProfiles(atLimit)).toHaveLength(256);
    expect(() => validateIllustrationAppearanceProfiles(overLimit)).toThrow(/256/);

    expect(
      updateIllustrationReferencesInput.safeParse({
        id: 'chat-1',
        expectedRevision: 0,
        references: [],
        characterProfiles: atLimit,
      }).success
    ).toBe(true);
    expect(
      updateIllustrationReferencesInput.safeParse({
        id: 'chat-1',
        expectedRevision: 0,
        references: [],
        characterProfiles: overLimit,
      }).success
    ).toBe(false);

    const extracted = sanitizeExtractedIllustrationProfiles(
      JSON.stringify({ profiles: overLimit })
    );
    expect(extracted).toHaveLength(256);

    expect(
      checkedPortableIllustrationReferences({
        references: [],
        characterProfiles: atLimit,
        images: [],
      }).characterProfiles
    ).toHaveLength(256);
    expect(() =>
      checkedPortableIllustrationReferences({
        references: [],
        characterProfiles: overLimit,
        images: [],
      })
    ).toThrow();
  });

  it('passes through all profiles unchanged when count is 32 or fewer', () => {
    const smallCast = makeProfiles(32);
    const selected = selectIllustrationSceneProfiles(smallCast, {
      sceneText: '아무 이름도 등장하지 않는 고요한 신사 마당의 풍경.',
    });
    expect(selected).toHaveLength(32);
    expect(selected).toBe(smallCast);
  });

  it('filters large casts (>32) to characters mentioned in Korean, English aliases, visualCanon, or recent context', () => {
    const largeCast = [
      { id: 'default:hash-reimu', name: '하쿠레이 레이무', appearance: 'black hair, red ribbon' },
      { id: 'default:hash-marisa', name: '키리사메 마리사', appearance: 'blonde hair, witch hat' },
      { id: 'default:hash-sakuya', name: '이자요이 사쿠야', appearance: 'silver hair, maid dress' },
      {
        id: 'default:hash-remilia',
        name: '레밀리아 스칼렛',
        appearance: 'light blue hair, red wings',
      },
      { id: 'koishi-komeiji', name: '코메이지 코이시', appearance: 'green hair, black hat' },
      ...makeProfiles(120),
    ];

    const selectedKo = selectIllustrationSceneProfiles(largeCast, {
      sceneText: '레이무가 툇마루에 찻잔을 내려놓자 마리사가 빗자루에서 뛰어내렸다.',
      visualCanonNames: ['이자요이 사쿠야'],
      recentTexts: ['잠시 전 코이시가 모자를 흔들며 지나갔다.'],
    });
    expect(selectedKo.map((item) => item.name)).toEqual([
      '하쿠레이 레이무',
      '키리사메 마리사',
      '이자요이 사쿠야',
      '코메이지 코이시',
    ]);

    const selectedEn = selectIllustrationSceneProfiles(largeCast, {
      sceneText: 'Reimu poured tea while Remilia watched the crimson mist over the veranda.',
      translationTerms: [
        { source: 'Hakurei Reimu', target: '하쿠레이 레이무' },
        { source: 'Remilia Scarlet', target: '레밀리아 스칼렛' },
      ],
    });
    expect(selectedEn.map((item) => item.name)).toEqual(['하쿠레이 레이무', '레밀리아 스칼렛']);
  });

  it('prefers full-name match over shared-surname collisions across large casts', () => {
    const largeCast = [
      { id: 'remilia', name: '레밀리아 스칼렛', appearance: 'light blue hair' },
      { id: 'flandre', name: '플랑드르 스칼렛', appearance: 'blonde hair, crystal wings' },
      ...makeProfiles(40),
    ];
    const selected = selectIllustrationSceneProfiles(largeCast, {
      sceneText: '레밀리아 스칼렛이 홍차를 한 모금 마셨다.',
      maxSelected: 1,
    });
    expect(selected.map((item) => item.name)).toEqual(['레밀리아 스칼렛']);
  });

  it('matches active discoverable lore titles and quoted translation-note nicknames in large casts', () => {
    const largeCast = [
      { id: 'default:hash-orin', name: '카엔뵤 린', appearance: 'red braided hair, cat ears' },
      {
        id: 'default:hash-reisen',
        name: '레이센 우동게인 이나바',
        appearance: 'lavender hair, rabbit ears',
      },
      {
        id: 'default:hash-satori',
        name: '코메이지 사토리',
        appearance: 'pink bob hair, third eye',
      },
      ...makeProfiles(60),
    ];
    const selected = selectIllustrationSceneProfiles(largeCast, {
      sceneText: '오린이 수레를 끌고 들어오자 우동게가 깜짝 놀라 귀를 쫑긋 세웠다.',
      activeLoreTitles: ['코메이지 사토리 · 지령전 (Komeiji Satori)'],
      translationTerms: [
        { source: 'Kaenbyou Rin', target: '카엔뵤 린', note: "애칭 '오린'" },
        {
          source: 'Reisen Udongein Inaba',
          target: '레이센 우동게인 이나바',
          note: "애칭 '우동게'",
        },
      ],
    });
    expect(selected.map((item) => item.name)).toEqual([
      '카엔뵤 린',
      '레이센 우동게인 이나바',
      '코메이지 사토리',
    ]);
  });

  it('caps large-cast matches at 32 prioritizing direct scene and visualCanon hits', () => {
    const largeCast = makeProfiles(120);
    const recentAll = largeCast.map((p) => p.name).join(', ');
    const selected = selectIllustrationSceneProfiles(largeCast, {
      sceneText: '인물 115와 인물 120이 정면에서 마주 섰다.',
      visualCanonNames: ['인물 99'],
      recentTexts: [recentAll],
    });
    expect(selected).toHaveLength(32);
    const names = new Set(selected.map((item) => item.name));
    expect(names.has('인물 99')).toBe(true);
    expect(names.has('인물 115')).toBe(true);
    expect(names.has('인물 120')).toBe(true);
  });

  it('accepts up to 50 outfits matching entity projection lengths while keeping AI extractor at 16', () => {
    const fiftyOutfits = Array.from({ length: 50 }, (_, idx) => ({
      id: `outfit-${idx + 1}`,
      label: idx === 0 ? '가'.repeat(200) : `의상 ${idx + 1}`,
      prompt: idx === 0 ? '설명'.repeat(4_000) : 'dress',
    }));
    expect(validateIllustrationOutfits(fiftyOutfits)).toHaveLength(50);
    expect(() =>
      validateIllustrationOutfits([...fiftyOutfits, { id: 'outfit-51', label: '초과', prompt: '' }])
    ).toThrow(/50/);

    const extracted = sanitizeExtractedIllustrationProfiles(
      JSON.stringify({
        profiles: [
          {
            id: 'char-1',
            name: '테스트',
            appearance: 'black hair',
            outfits: fiftyOutfits.map((o) => ({ label: o.label, prompt: o.prompt })),
          },
        ],
      })
    );
    expect(extracted[0]?.outfits).toHaveLength(16);
  });

  it('promotes legacy outfit parts losslessly into single prompt on read/validation and rejects parts in new helper schema', () => {
    const validated = validateIllustrationOutfits([
      {
        id: 'parts-only',
        label: '교복',
        prompt: '',
        parts: { head: 'cream beret', top: 'navy blazer, white blouse', feet: 'brown loafers' },
      },
      {
        id: 'prompt-and-parts',
        label: '사복',
        prompt: 'navy blazer, white blouse',
        parts: { top: 'navy blazer, white blouse', bottom: 'pleated skirt' },
      },
      {
        id: 'weighted-parts-preserved',
        label: '가중치 셔츠',
        prompt: 'white shirt, navy skirt',
        parts: { top: '1.4::white shirt::', feet: 'brown loafers' },
      },
      {
        id: 'weighted-prompt-preserved',
        label: '가중치 원문',
        prompt: '1.4::white shirt::',
        parts: { top: 'white shirt' },
      },
      {
        id: 'distinct-weights-preserved',
        label: '서로 다른 가중치',
        prompt: '1.2::white shirt::',
        parts: { top: '1.4::white shirt::' },
      },
    ]);
    expect(validated).toEqual([
      {
        id: 'parts-only',
        label: '교복',
        prompt: 'cream beret, navy blazer, white blouse, brown loafers',
      },
      {
        id: 'prompt-and-parts',
        label: '사복',
        prompt: 'navy blazer, white blouse, pleated skirt',
      },
      {
        id: 'weighted-parts-preserved',
        label: '가중치 셔츠',
        prompt: '1.4::white shirt::, navy skirt, brown loafers',
      },
      {
        id: 'weighted-prompt-preserved',
        label: '가중치 원문',
        prompt: '1.4::white shirt::',
      },
      {
        id: 'distinct-weights-preserved',
        label: '서로 다른 가중치',
        prompt: '1.2::white shirt::, 1.4::white shirt::',
      },
    ]);

    const card = {
      extensions: {
        uimori: {
          illustrationProfiles: [
            {
              id: 'mira',
              name: 'Mira',
              appearance: 'silver hair',
              activeOutfitId: 'legacy',
              outfits: [
                {
                  id: 'legacy',
                  label: '코트',
                  prompt: 'red coat',
                  parts: { top: 'red coat', feet: 'black boots' },
                },
              ],
            },
          ],
        },
      },
    };
    const readProfiles = readIllustrationAppearanceProfiles(card);
    expect(readProfiles[0]?.outfits?.[0]).toEqual({
      id: 'legacy',
      label: '코트',
      prompt: 'red coat, black boots',
    });
    expect(
      validateIllustrationAppearanceProfiles(card.extensions.uimori.illustrationProfiles)[0]
        ?.outfits?.[0]
    ).toEqual({
      id: 'legacy',
      label: '코트',
      prompt: 'red coat, black boots',
    });
    expect(
      sceneCharacterProfile({
        name: 'Mira',
        appearance: 'silver hair',
        activeOutfitId: 'raw',
        outfits: [
          {
            id: 'raw',
            label: '교복',
            prompt: '',
            parts: { top: 'white blouse', bottom: 'navy skirt' },
          } as unknown as { id: string; label: string; prompt: string },
        ],
      })
    ).toEqual({
      name: 'Mira',
      appearance: 'silver hair',
      activeOutfit: { label: '교복', prompt: 'white blouse, navy skirt' },
    });

    const extracted = sanitizeExtractedIllustrationProfiles(
      JSON.stringify({
        profiles: [
          {
            name: 'Mira',
            appearance: 'silver hair',
            outfits: [
              {
                label: '교복',
                prompt: 'white blouse',
                parts: { bottom: 'pleated skirt' },
              },
            ],
          },
        ],
      })
    );
    expect(extracted[0]?.outfits?.[0]).toMatchObject({
      label: '교복',
      prompt: 'white blouse, pleated skirt',
    });
    expect(extracted[0]?.outfits?.[0]).not.toHaveProperty('parts');

    // New helper/MCP schema rejects legacy parts and retired manual continuity actions.
    expect(
      illustrationManageTool.schema.safeParse({
        action: 'profiles_save',
        profiles: [
          {
            name: 'Mira',
            appearance: 'silver hair',
            outfits: [{ label: '교복', prompt: 'blazer', parts: { top: 'blazer' } }],
          },
        ],
      }).success
    ).toBe(false);
    expect(illustrationManageTool.schema.safeParse({ action: 'continuity_read' }).success).toBe(
      false
    );
    expect(
      illustrationManageTool.schema.safeParse({
        action: 'continuity_save',
        edits: [{ text: 'legacy' }],
      }).success
    ).toBe(false);
  });

  it('accepts backup reference images both with and without retired actor/outfit/location fields', () => {
    const store = createTestStore();
    const chatA = createFixtureChat(store, 'Legacy asset backup');
    const chatB = createFixtureChat(store, 'Clean asset backup');

    const withLegacyFields = {
      references: [{ ref: 'img-1', role: 'style' as const }],
      characterProfiles: [],
      images: [
        {
          ref: 'img-1',
          title: 'Style ref',
          description: '',
          actor: 'Mira',
          outfit: 'coat',
          location: 'pier',
          allowedUse: 'both' as const,
          mime: 'image/png',
          base64: PNG_BASE64,
        },
      ],
    };
    const withoutLegacyFields = {
      references: [{ ref: 'img-2', role: 'style' as const }],
      characterProfiles: [],
      images: [
        {
          ref: 'img-2',
          title: 'Style ref 2',
          description: '',
          allowedUse: 'profile' as const,
          mime: 'image/png',
          base64: PNG_BASE64,
        },
      ],
    };

    expect(() => checkedPortableIllustrationReferences(withLegacyFields)).not.toThrow();
    expect(() => checkedPortableIllustrationReferences(withoutLegacyFields)).not.toThrow();

    restoreIllustrationReferences(store, chatA.id, withLegacyFields);
    restoreIllustrationReferences(store, chatB.id, withoutLegacyFields);
    expect(store.assets.list(chatA.id)[0]).toMatchObject({
      title: 'Style ref',
      allowedUse: 'both',
    });
    expect(store.assets.list(chatB.id)[0]).toMatchObject({
      title: 'Style ref 2',
      allowedUse: 'profile',
    });
  });
});
