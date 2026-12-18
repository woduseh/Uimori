import Fastify from 'fastify';
import { randomBytes } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { nativeWorkSchema } from '#contracts/operations';
import { isNativeWorkContent, NATIVE_WORK_FORMAT } from '../core/content-model.js';
import {
  NATIVE_TRANSFER_VERSION_V2,
  NATIVE_TRANSFER_VERSION_V3,
  NATIVE_TRANSFER_VERSION_V4,
  NATIVE_TRANSFER_VERSION_V6,
  NATIVE_TRANSFER_VERSION_V7,
} from '../core/native-transfer.js';
import { validateNativeTransfer } from '../core/native-transfer-validation.js';
import {
  createEmptyNativeWork,
  pruneNativeWorkImageId,
  remapNativeWorkImageIds,
  resolveDefaultNativeOpeningId,
  usesNativeWorkV4Fields,
  usesNativeWorkV7Fields,
  validateNativeWork,
  type NativeOpening,
  type NativeWork,
} from '../core/native-work.js';
import {
  collectOpeningGroups,
  collectOpeningLanguages,
  filterGalleryOpenings,
  hasOpeningGalleryCards,
  initialGalleryLanguage,
  isPortraitCoverDimensions,
  pickOpeningForLanguage,
  pickRandomOpeningId,
  resolveOpeningCoverImage,
  visiblePickerOpenings,
} from '../core/opening-gallery.js';
import type { Content } from '../core/product.js';
import { createHelperChat } from '../server/helper/helper-chat-lifecycle-tools.js';
import {
  patchHelperResource,
  readHelperResource,
} from '../server/helper/helper-resource-editing.js';
import { processImage } from '../server/illustration/image-processing.js';
import { putImageBlob } from '../server/illustration/package-images.js';
import { createEntity } from '../server/library/narrative-graph-store.js';
import { readNativeArchive } from '../server/library/native-transfer-archive-codec.js';
import { prepareNativeArchive } from '../server/library/native-transfer-archive.js';
import { canChangePackageStart, createPackageStart } from '../server/library/package-start.js';
import { captureResourceBundle } from '../server/library/resource-bundle.js';
import { transferRoutes } from '../server/library/transfer-routes.js';
import { uploadDirectory } from '../server/library/uploads.js';
import { nativeRisuStartPreview } from '../server/risu/risu-native-preview.js';
import type { Store } from '../server/store.js';
import { createFixtureChat } from './fixtures/chat.js';
import { createTestStore } from './fixtures/story.js';

const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAADUlEQVQImWNIK1/1HwAFVQKH+f6iOwAAAABJRU5ErkJggg==',
  'base64'
);

const HASH_A = 'a'.repeat(64);
const HASH_B = 'b'.repeat(64);
const HASH_C = 'c'.repeat(64);

function sampleWorkWithGallery(): NativeWork {
  const work = createEmptyNativeWork('roleplay');
  work.premiseMd = '302호의 아침과 방과 후 일상.';
  work.worldMd = '조용한 도심의 작은 아파트.';
  work.images = [
    {
      id: 'portrait_main',
      title: '대표 일러스트',
      description: '프로필 전용',
      blobHash: HASH_A,
      mime: 'image/webp',
      allowedUse: 'profile',
    },
    {
      id: 'cg_morning',
      title: '아침 CG',
      description: '침실 아침 장면',
      blobHash: HASH_B,
      mime: 'image/webp',
      allowedUse: 'inline',
    },
    {
      id: 'cg_rain',
      title: '장마 CG',
      description: '비 오는 오후',
      blobHash: HASH_C,
      mime: 'image/webp',
      allowedUse: 'both',
    },
  ];
  work.portraitImageId = 'portrait_main';
  work.openings = [
    {
      id: 'ep01_ko',
      title: '아침 침대 맡의 채점',
      textMd: '도어락이 짧게 울렸다.',
      card: {
        routeId: 'ep01',
        language: 'ko',
        group: '일상',
        coverImageId: 'cg_morning',
        summary: '첫마디에 걸린 히나포인트 채점이 시작된다.',
        tags: ['일상', '아침'],
        recommended: true,
      },
    },
    {
      id: 'ep01_en',
      title: 'Morning Bedside Grading',
      textMd: 'The door lock chimed softly.',
      card: {
        routeId: 'ep01',
        language: 'en',
        group: 'Daily',
        coverImageId: 'cg_morning',
        summary: 'A sleepy morning grading begins at the bedside.',
        tags: ['daily', 'morning'],
        recommended: true,
      },
    },
    {
      id: 'ep02_ko',
      title: '6월의 천둥과 우산',
      textMd: '창밖으로 빗줄기가 쏟아졌다.',
      card: {
        routeId: 'ep02',
        language: 'ko',
        group: '특별한 날',
        coverImageId: 'cg_rain',
        summary: '갑작스러운 소나기 아래 함께 걷는 오후.',
        tags: ['장마', '약속'],
      },
    },
    {
      id: 'ep02_en',
      title: 'June Thunder and an Umbrella',
      textMd: 'Rain drummed against the window.',
      card: {
        routeId: 'ep02',
        language: 'en',
        group: 'Special',
        coverImageId: 'cg_rain',
        summary: 'Sharing a single umbrella through a sudden storm.',
        tags: ['rain', 'promise'],
      },
    },
  ];
  work.defaultOpeningId = 'ep01_ko';
  return work;
}

function stageUpload(store: Store, bytes: Buffer): string {
  const id = randomBytes(16).toString('hex');
  mkdirSync(uploadDirectory(store.path), { recursive: true });
  writeFileSync(join(uploadDirectory(store.path), `${id}.bin`), bytes);
  return id;
}

describe('NativeOpeningCard and defaultOpeningId validation', () => {
  test('validates rich card metadata and defaultOpeningId with both validateNativeWork and Zod nativeWorkSchema', () => {
    const work = sampleWorkWithGallery();
    const validated = validateNativeWork(work);
    expect(validated.defaultOpeningId).toBe('ep01_ko');
    expect(validated.openings[0]!.card).toEqual({
      routeId: 'ep01',
      language: 'ko',
      group: '일상',
      coverImageId: 'cg_morning',
      summary: '첫마디에 걸린 히나포인트 채점이 시작된다.',
      tags: ['일상', '아침'],
      recommended: true,
    });
    expect(usesNativeWorkV4Fields(validated)).toBe(true);
    expect(nativeWorkSchema.safeParse(validated).success).toBe(true);

    const blankDefault = { ...work, defaultOpeningId: null };
    expect(validateNativeWork(blankDefault).defaultOpeningId).toBeNull();
    expect(nativeWorkSchema.safeParse(blankDefault).success).toBe(true);
    expect(resolveDefaultNativeOpeningId(blankDefault)).toBeNull();

    // Empty card object is normalized away cleanly so v2/v3 compatibility is preserved
    const plain = createEmptyNativeWork('novel');
    plain.openings = [{ id: 'op-1', title: '프롤로그', textMd: '시작.', card: {} }];
    const normalized = validateNativeWork(plain);
    expect(normalized.openings[0]!.card).toBeUndefined();
    expect(usesNativeWorkV4Fields(normalized)).toBe(false);
    expect(resolveDefaultNativeOpeningId(normalized)).toBe('op-1');
  });

  test('rejects invalid card fields, unknown coverImageId, unknown defaultOpeningId, and duplicate (routeId, language)', () => {
    const base = sampleWorkWithGallery();

    const invalidCases: unknown[] = [
      // Unknown property on card
      {
        ...base,
        openings: [{ ...base.openings[0]!, card: { ...base.openings[0]!.card, extra: 'nope' } }],
      },
      // routeId too long (> 80) or forbidden
      {
        ...base,
        openings: [{ ...base.openings[0]!, card: { routeId: 'r'.repeat(81) } }],
      },
      {
        ...base,
        openings: [{ ...base.openings[0]!, card: { routeId: '__proto__' } }],
      },
      // Invalid language tag
      {
        ...base,
        openings: [{ ...base.openings[0]!, card: { language: 'korean language' } }],
      },
      {
        ...base,
        openings: [{ ...base.openings[0]!, card: { language: 'a'.repeat(17) } }],
      },
      // Overlong group / summary / tags
      {
        ...base,
        openings: [{ ...base.openings[0]!, card: { group: 'g'.repeat(81) } }],
      },
      {
        ...base,
        openings: [{ ...base.openings[0]!, card: { summary: 's'.repeat(501) } }],
      },
      {
        ...base,
        openings: [
          {
            ...base.openings[0]!,
            card: { tags: ['1', '2', '3', '4', '5', '6', '7', '8', '9'] },
          },
        ],
      },
      {
        ...base,
        openings: [{ ...base.openings[0]!, card: { tags: ['t'.repeat(41)] } }],
      },
      {
        ...base,
        openings: [{ ...base.openings[0]!, card: { tags: ['중복', '중복'] } }],
      },
      // Non-boolean recommended
      {
        ...base,
        openings: [{ ...base.openings[0]!, card: { recommended: 'yes' } }],
      },
      // Dangling coverImageId
      {
        ...base,
        openings: [{ ...base.openings[0]!, card: { coverImageId: 'does_not_exist' } }],
      },
      // Dangling defaultOpeningId
      {
        ...base,
        defaultOpeningId: 'missing_opening',
      },
      // Duplicate (routeId, language) pair (case-insensitive)
      {
        ...base,
        openings: [
          ...base.openings,
          {
            id: 'ep01_ko_dup',
            title: '중복 한국어 루트',
            textMd: '중복.',
            card: { routeId: 'ep01', language: 'KO' },
          },
        ],
      },
    ];

    for (const bad of invalidCases) {
      expect(() => validateNativeWork(bad)).toThrow();
      expect(nativeWorkSchema.safeParse(bad).success).toBe(false);
    }
  });

  test('prunes and remaps coverImageId alongside portraitImageId', () => {
    const work = sampleWorkWithGallery();
    work.openings.push({
      id: 'ep03_ko',
      title: '표지만 있는 장면',
      textMd: '본문.',
      card: { coverImageId: 'cg_morning' },
    });

    const pruned = pruneNativeWorkImageId(work, 'cg_morning');
    expect(pruned.changed).toBe(true);
    expect(pruned.work.images.some((img) => img.id === 'cg_morning')).toBe(false);
    expect(pruned.work.openings[0]!.card?.coverImageId).toBeUndefined();
    expect(pruned.work.openings[0]!.card?.routeId).toBe('ep01');
    // Card that only had coverImageId is cleanly dropped
    expect(pruned.work.openings.find((o) => o.id === 'ep03_ko')!.card).toBeUndefined();
    // Valid after pruning
    expect(() => validateNativeWork(pruned.work)).not.toThrow();

    const remapped = remapNativeWorkImageIds(
      work,
      new Map([
        ['portrait_main', 'portrait_v2'],
        ['cg_morning', 'cg_morning_v2'],
      ])
    );
    expect(remapped.portraitImageId).toBe('portrait_v2');
    expect(remapped.openings[0]!.card?.coverImageId).toBe('cg_morning_v2');
    expect(() => validateNativeWork(remapped)).not.toThrow();
  });

  test('supports up to 200 openings with card metadata cleanly', () => {
    const work = createEmptyNativeWork('novel');
    work.openings = Array.from({ length: 200 }, (_, i) => ({
      id: `op-${i}`,
      title: `장면 ${i + 1}`,
      textMd: `내용 ${i + 1}`,
      card: {
        routeId: `route-${Math.floor(i / 2)}`,
        language: i % 2 === 0 ? 'ko' : 'en',
        group: i < 100 ? '전반' : '후반',
      },
    }));
    const validated = validateNativeWork(work);
    expect(validated.openings).toHaveLength(200);
    expect(collectOpeningLanguages(validated.openings)).toEqual([
      { code: 'ko', label: '한국어' },
      { code: 'en', label: 'English' },
    ]);
    expect(filterGalleryOpenings(validated.openings, { language: 'ko', group: null })).toHaveLength(
      100
    );
  });
});

describe('Opening Gallery pure selection, filtering, and cover fallback logic', () => {
  test('groups 30 multilingual openings (10 routes x 3 languages) and switches language preserving routeId', () => {
    const openings: NativeOpening[] = [];
    for (let i = 1; i <= 10; i++) {
      const routeId = `ep${String(i).padStart(2, '0')}`;
      const group = i <= 5 ? '일상' : '특별한 날';
      for (const lang of ['ko', 'en', 'ja'] as const) {
        openings.push({
          id: `${routeId}_${lang}`,
          title: `Scene ${i} (${lang})`,
          textMd: `Text ${i} (${lang})`,
          card: {
            routeId,
            language: lang,
            group,
            ...(i === 1 ? { recommended: true } : {}),
          },
        });
      }
    }

    expect(hasOpeningGalleryCards(openings)).toBe(true);
    expect(collectOpeningLanguages(openings)).toEqual([
      { code: 'ko', label: '한국어' },
      { code: 'en', label: 'English' },
      { code: 'ja', label: '日本語' },
    ]);
    expect(initialGalleryLanguage(openings, 'ep04_ja')).toBe('ja');

    const koCards = filterGalleryOpenings(openings, { language: 'ko', group: null });
    expect(koCards).toHaveLength(10);
    expect(collectOpeningGroups(openings, 'ko')).toEqual(['일상', '특별한 날']);
    expect(filterGalleryOpenings(openings, { language: 'ko', group: '특별한 날' })).toHaveLength(5);

    // Switching language preserves routeId cleanly
    expect(pickOpeningForLanguage(openings, 'ep07_ko', 'en', null)).toBe('ep07_en');
    expect(pickOpeningForLanguage(openings, 'ep07_en', 'ja', null)).toBe('ep07_ja');
    // Blank start stays blank when switching browsing language
    expect(pickOpeningForLanguage(openings, '', 'en', null)).toBe('');

    // Random pick chooses a different card when multiple exist
    const picked = pickRandomOpeningId(koCards, 'ep01_ko', () => 0);
    expect(picked).toBe('ep02_ko');
  });

  test('resolves cover image strictly via coverImageId -> allowed portrait -> typography card (never scraping prose)', () => {
    const work = sampleWorkWithGallery();
    // 1. Explicit inline CG coverImageId works with 512px thumbnail URL
    const explicit = resolveOpeningCoverImage(work, work.openings[0]!);
    expect(explicit).toEqual({
      url: `/api/package-image-blobs/${HASH_B}`,
      thumbnailUrl: `/api/package-image-blobs/${HASH_B}?w=512`,
      alt: '아침 CG',
      source: 'card',
    });

    // 2. Unset coverImageId falls back to allowed work portrait
    const portraitFallback = resolveOpeningCoverImage(work, {
      title: '기본 표지',
      card: { summary: '요약만 있음' },
    });
    expect(portraitFallback).toEqual({
      url: `/api/package-image-blobs/${HASH_A}`,
      thumbnailUrl: `/api/package-image-blobs/${HASH_A}?w=512`,
      alt: '대표 일러스트',
      source: 'portrait',
    });

    // 3. No coverImageId and no allowed portrait -> null (typography card), never grabs inline CG or scrapes prose
    const noPortrait = {
      ...work,
      portraitImageId: undefined,
    };
    expect(
      resolveOpeningCoverImage(noPortrait, {
        title: '타이포 카드',
        card: { summary: '{{img::cg_morning}}' },
      })
    ).toBeNull();
  });

  test('detects portrait cover dimensions strictly above 1.1 aspect threshold', () => {
    expect(isPortraitCoverDimensions(512, 748)).toBe(true);
    expect(isPortraitCoverDimensions(1248, 1824)).toBe(true);
    expect(isPortraitCoverDimensions(100, 111)).toBe(true);
    expect(isPortraitCoverDimensions(100, 110)).toBe(false);
    expect(isPortraitCoverDimensions(512, 512)).toBe(false);
    expect(isPortraitCoverDimensions(1280, 731)).toBe(false);
    expect(isPortraitCoverDimensions(512, 292)).toBe(false);
    expect(isPortraitCoverDimensions(0, 748)).toBe(false);
    expect(isPortraitCoverDimensions(Number.NaN, 748)).toBe(false);
  });
});

describe('.uimori v4 archive transfer round-trip and backward compatibility', () => {
  test('emits v2 when no v4 fields exist, v4 when card or defaultOpeningId exist, and round-trips v4 archives cleanly', async () => {
    const source = createTestStore();
    const processed = await processImage(PNG_1X1);
    const blob = putImageBlob(source.product, {
      mime: processed.mime,
      base64: processed.bytes.toString('base64'),
    });

    // Plain Native Work without card or defaultOpeningId -> v2
    const plainWork = createEmptyNativeWork('novel');
    plainWork.premiseMd = '일반 작품.';
    plainWork.openings = [{ id: 'op-1', title: '시작', textMd: '첫 문장.' }];
    const plainContent = source.product.content({
      format: NATIVE_WORK_FORMAT,
      kind: 'bot',
      title: '일반 네이티브 작품',
      description: '',
      work: plainWork,
    }) as Content;

    const v2Bundle = captureResourceBundle(
      source,
      [{ kind: 'content', id: plainContent.id }],
      'library'
    );
    expect(v2Bundle.version).toBe(NATIVE_TRANSFER_VERSION_V2);

    // Rich Native Work with opening.card + defaultOpeningId -> v4
    const richWork = sampleWorkWithGallery();
    richWork.images = richWork.images.map((img) => ({
      ...img,
      blobHash: blob.hash,
      mime: blob.mime,
    }));
    const richContent = source.product.content({
      format: NATIVE_WORK_FORMAT,
      kind: 'bot',
      title: '갤러리 작품',
      description: '카드 포함',
      work: richWork,
    }) as Content;

    const { entity, contentRevision } = createEntity(source, richContent.id, {
      slug: 'hinano',
      kind: 'character',
      name: '후지미야 히나노',
      aliases: [],
      summaryMd: '302호의 여동생.',
      sceneBriefMd: '',
      canonDetailMd: '',
      voiceProfile: {},
      projection: {},
    });
    const updatedRich = source.product.content(
      {
        format: NATIVE_WORK_FORMAT,
        kind: 'bot',
        title: richContent.title,
        description: richContent.description,
        expectedRevision: contentRevision,
        work: {
          ...richWork,
          openings: richWork.openings.map((o, idx) =>
            idx === 0 ? { ...o, staging: { focalEntityId: entity.id, presentIds: [entity.id] } } : o
          ),
        },
      },
      richContent.id
    ) as Content;

    const app = Fastify();
    transferRoutes(app, source, () => {});
    const exported = await app.inject({
      method: 'POST',
      url: '/api/native-transfers/export-archive',
      payload: { items: [{ kind: 'content', id: updatedRich.id }] },
    });
    expect(exported.statusCode).toBe(200);
    const archive = exported.rawPayload;
    const members = readNativeArchive(archive.length, (offset, length) =>
      archive.subarray(offset, offset + length)
    );
    const manifest = JSON.parse(members.get('manifest.json')!().toString('utf8'));
    expect(manifest.format).toBe('uimori-archive');
    expect(manifest.version).toBe(1);
    expect(manifest.resources.version).toBe(NATIVE_TRANSFER_VERSION_V4);

    // Reject forged v2/v3 payload smuggling v4 fields
    const forgedV3 = structuredClone(manifest.resources);
    forgedV3.version = NATIVE_TRANSFER_VERSION_V3;
    forgedV3.images = forgedV3.images.map((img: Record<string, unknown>) => ({
      ...img,
      base64: processed.bytes.toString('base64'),
    }));
    expect(() => validateNativeTransfer(forgedV3)).toThrow('NATIVE_TRANSFER_FORMAT');

    // Prepare + Apply into a fresh store
    const target = createTestStore();
    const destApp = Fastify();
    transferRoutes(destApp, target, () => {});
    const preview = await prepareNativeArchive(target, stageUpload(target, archive), 'resources');
    const applied = await destApp.inject({
      method: 'POST',
      url: '/api/native-transfers/apply-archive',
      payload: {
        preparedId: preview.preparedId,
        digest: preview.digest,
        idempotencyKey: 'v4-roundtrip',
      },
    });
    expect(applied.statusCode, applied.body).toBe(200);
    const importedId = applied.json().items[0].id as string;
    const imported = target.product.stored('content', importedId);
    expect(isNativeWorkContent(imported)).toBe(true);
    if (!isNativeWorkContent(imported)) throw new Error('expected native work');
    expect(imported.work.defaultOpeningId).toBe('ep01_ko');
    expect(imported.work.openings).toHaveLength(4);
    expect(imported.work.openings[0]!.card).toEqual(richWork.openings[0]!.card);
    expect(imported.work.openings[0]!.staging?.focalEntityId).toBeTruthy();
    expect(imported.work.openings[0]!.staging?.focalEntityId).not.toBe(entity.id);

    // Re-exporting from target stays v4
    const reexported = captureResourceBundle(
      target,
      [{ kind: 'content', id: importedId }],
      'library'
    );
    expect(reexported.version).toBe(NATIVE_TRANSFER_VERSION_V4);

    // Work with ONLY defaultOpeningId: null also uses v4
    const nullDefaultWork = createEmptyNativeWork('roleplay');
    nullDefaultWork.defaultOpeningId = null;
    const nullContent = target.product.content({
      format: NATIVE_WORK_FORMAT,
      kind: 'bot',
      title: '백지 시작 작품',
      description: '',
      work: nullDefaultWork,
    }) as Content;
    const nullBundle = captureResourceBundle(
      target,
      [{ kind: 'content', id: nullContent.id }],
      'library'
    );
    expect(nullBundle.version).toBe(NATIVE_TRANSFER_VERSION_V4);

    await destApp.close();
    await app.close();
  });
});

describe('MCP, preview allowedUse enforcement, and package-start integration', () => {
  test('MCP resource_read/patch, helper chat defaultOpeningId, preview allowedUse, and package-start replacement all honor PR 1 contracts', async () => {
    const store = createTestStore();
    const processed = await processImage(PNG_1X1);
    const blob = putImageBlob(store.product, {
      mime: processed.mime,
      base64: processed.bytes.toString('base64'),
    });

    const work = sampleWorkWithGallery();
    work.images = work.images.map((img) => ({ ...img, blobHash: blob.hash, mime: blob.mime }));
    work.openings[0]!.textMd = '아침 햇살이 스며든다. {{img::cg_morning}} {{img::portrait_secret}}';
    const content = store.product.content({
      format: NATIVE_WORK_FORMAT,
      kind: 'bot',
      title: 'MCP 갤러리 테스트',
      description: '',
      work,
    }) as Content;

    createEntity(store, content.id, {
      slug: 'hinano',
      kind: 'character',
      name: '히나노',
      aliases: [],
      summaryMd: '주인공.',
      sceneBriefMd: '',
      canonDetailMd: '',
      voiceProfile: {},
      projection: {
        storyUi: {
          assetAliases: [
            { alias: 'cg_morning', imageId: 'cg_morning' },
            { alias: 'portrait_secret', imageId: 'portrait_main' },
          ],
        },
      },
    });
    const latest = store.product.stored('content', content.id);

    // 1. Preview renders inline CG alias and blocks profile-only image from prose
    const preview = await nativeRisuStartPreview(store, latest.id, {
      revision: latest.revision,
      startId: 'ep01_ko',
    });
    expect('failure' in preview).toBe(false);
    if (!('failure' in preview)) {
      expect(preview.html).toContain(`alt="cg_morning"`);
      expect(preview.html).not.toContain(`alt="portrait_secret"`);
      expect(preview.html).toContain('{{img::portrait_secret}}');
    }

    // 2. MCP resource_read exposes /work/defaultOpeningId and resource_patch edits card + defaultOpeningId
    const read = readHelperResource(store, 'content', latest.id, {}) as {
      readyPaths: string[];
    };
    expect(read.readyPaths).toContain('/work/defaultOpeningId');

    const patched = patchHelperResource(store, 'content', latest.id, latest.revision, [
      { op: 'set', path: '/work/defaultOpeningId', value: null },
      {
        op: 'set',
        path: '/work/openings/1/card/summary',
        value: 'Updated English route summary.',
      },
    ]);
    expect(patched.revision).toBe(latest.revision + 1);
    const afterPatch = store.product.stored('content', latest.id);
    expect(isNativeWorkContent(afterPatch) && afterPatch.work.defaultOpeningId).toBeNull();
    expect(isNativeWorkContent(afterPatch) && afterPatch.work.openings[1]!.card?.summary).toBe(
      'Updated English route summary.'
    );

    // Invalid coverImageId via resource_patch fails cleanly
    expect(() =>
      patchHelperResource(store, 'content', latest.id, afterPatch.revision, [
        { op: 'set', path: '/work/openings/0/card/coverImageId', value: 'missing_img' },
      ])
    ).toThrow();

    // 3. Helper chat creation respects defaultOpeningId === null (no opening created)
    const blankChat = createHelperChat(store, 'receipt-blank', { botId: latest.id }, { mcp: true });
    expect(blankChat.result.startId).toBeNull();
    expect(blankChat.result.headRevision).toBeNull();
    expect(canChangePackageStart(store, String(blankChat.result.chatId))).toBe(true);

    // Patch defaultOpeningId to ep02_ko -> helper chat picks ep02_ko automatically
    const patchedDefault = patchHelperResource(store, 'content', latest.id, afterPatch.revision, [
      { op: 'set', path: '/work/defaultOpeningId', value: 'ep02_ko' },
    ]);
    const defaultChat = createHelperChat(
      store,
      'receipt-ep02',
      { botId: latest.id },
      { mcp: true }
    );
    expect(defaultChat.result.startId).toBe('ep02_ko');
    expect(defaultChat.result.headRevision).toBeTruthy();

    // 4. Package start picker replacement on empty chat and existing authored opening
    const chat = createFixtureChat(store, '갤러리 교체 테스트', { botId: latest.id });
    const profile = store.product.profile(chat.id);
    const applied = createPackageStart(store, chat.id, {
      packageId: latest.id,
      packageRevision: patchedDefault.revision,
      startId: 'ep01_ko',
      expectedSettingsRevision: chat.settingsRevision,
      expectedProfileRevision: profile.revision,
      idempotencyKey: 'apply-ep01-ko',
    });
    expect(applied.run.status).toBe('completed');
    const source1 = store.source(applied.run.sourceRevision!);
    expect(source1.text).toContain('아침 햇살이 스며든다');

    const replaced = createPackageStart(store, chat.id, {
      packageId: latest.id,
      packageRevision: patchedDefault.revision,
      startId: 'ep01_en',
      expectedRevision: source1.id,
      expectedSourceHash: source1.hash,
      expectedSettingsRevision: store.chat(chat.id).settingsRevision,
      expectedProfileRevision: store.product.profile(chat.id).revision,
      idempotencyKey: 'replace-ep01-en',
    });
    expect(replaced.run.status).toBe('completed');
    expect(store.source(replaced.run.sourceRevision!).text).toBe('The door lock chimed softly.');
  });
});

describe('NativeOpening.hidden launcher filtering, fallback, and v7 archive support', () => {
  test('validates hidden flag, normalizes hidden:false away, bumps archive to v7, and rejects non-boolean', () => {
    const work = sampleWorkWithGallery();
    work.openings = [
      {
        id: 'door_launcher',
        title: '309호 철문 런처',
        textMd: '<ui:door-launcher />',
        hidden: false,
      },
      {
        ...work.openings[0]!,
        hidden: true,
      },
      {
        ...work.openings[1]!,
        hidden: true,
      },
    ];
    work.defaultOpeningId = 'door_launcher';

    const validated = validateNativeWork(work);
    expect(validated.openings[0]!.hidden).toBeUndefined();
    expect(validated.openings[1]!.hidden).toBe(true);
    expect(validated.openings[2]!.hidden).toBe(true);
    expect(usesNativeWorkV7Fields(validated)).toBe(true);
    expect(nativeWorkSchema.safeParse(validated).success).toBe(true);

    // Non-boolean hidden is rejected by both validateNativeWork and Zod schema
    const badHidden = {
      ...work,
      openings: [{ ...work.openings[0]!, hidden: 'yes' }],
    };
    expect(() => validateNativeWork(badHidden)).toThrow('NATIVE_WORK_OPENING_HIDDEN');
    expect(nativeWorkSchema.safeParse(badHidden).success).toBe(false);

    // Without hidden: true (only hidden: false normalized away), work stays below v7
    const nonHidden = createEmptyNativeWork('roleplay');
    nonHidden.openings = [{ id: 'op-1', title: '도입', textMd: '시작', hidden: false }];
    const normalized = validateNativeWork(nonHidden);
    expect(normalized.openings[0]!.hidden).toBeUndefined();
    expect(usesNativeWorkV7Fields(normalized)).toBe(false);
  });

  test('excludes hidden openings from picker lists and gallery card checks while preserving safe defaults', () => {
    const launcherWithCard: NativeOpening = {
      id: '00_door_launcher',
      title: '309호 철문 런처',
      textMd: '<ui:door-launcher />',
      card: { summary: '전용 런처' },
    };
    const ep1: NativeOpening = {
      id: 'ep01_kr',
      title: '신입 모집 (KR)',
      textMd: '입부 신청서.',
      hidden: true,
      card: { routeId: 'ep01', language: 'ko', group: '동아리방', summary: '입부 면접' },
    };
    const ep2: NativeOpening = {
      id: 'ep02_kr',
      title: '정전 사건 (KR)',
      textMd: '불이 꺼졌다.',
      hidden: true,
      card: { routeId: 'ep02', language: 'ko', group: '동아리방', summary: '정전' },
    };

    // 1 visible launcher + 2 hidden episodes -> picker sees only launcher, no gallery card grid
    expect(visiblePickerOpenings([launcherWithCard, ep1, ep2]).map((o) => o.id)).toEqual([
      '00_door_launcher',
    ]);
    expect(hasOpeningGalleryCards([launcherWithCard, ep1, ep2])).toBe(false);
    expect(hasOpeningGalleryCards([launcherWithCard, ep1, ep2], { allowSingle: true })).toBe(true);

    // 2 visible episodes with cards + 1 hidden -> gallery enabled for visible ones
    const visibleEp1 = { ...ep1, hidden: undefined };
    expect(hasOpeningGalleryCards([launcherWithCard, visibleEp1, ep2])).toBe(true);

    // Default resolution: prefers first visible when defaultOpeningId omitted
    expect(resolveDefaultNativeOpeningId({ openings: [ep1, launcherWithCard, ep2] })).toBe(
      '00_door_launcher'
    );
    // Respects explicit defaultOpeningId even when hidden
    expect(
      resolveDefaultNativeOpeningId({
        openings: [launcherWithCard, ep1, ep2],
        defaultOpeningId: 'ep02_kr',
      })
    ).toBe('ep02_kr');
    // All-hidden fallback: falls back to defaultOpeningId or openings[0]
    expect(resolveDefaultNativeOpeningId({ openings: [ep1, ep2] })).toBe('ep01_kr');
    expect(
      resolveDefaultNativeOpeningId({ openings: [ep1, ep2], defaultOpeningId: 'ep02_kr' })
    ).toBe('ep02_kr');
    expect(
      resolveDefaultNativeOpeningId({ openings: [ep1, ep2], defaultOpeningId: null })
    ).toBeNull();
    expect(visiblePickerOpenings([ep1, ep2])).toEqual([]);
    expect(hasOpeningGalleryCards([ep1, ep2])).toBe(false);
  });

  test('round-trips hidden openings in .uimori v7, rejects hidden in v6, and applies hidden opening staging/visualPresetId', async () => {
    const store = createTestStore();
    const processed = await processImage(PNG_1X1);
    const blob = putImageBlob(store.product, {
      mime: processed.mime,
      base64: processed.bytes.toString('base64'),
    });

    const work = createEmptyNativeWork('roleplay');
    work.premiseMd = '만화경 런처 테스트.';
    work.images = [
      {
        id: 'bg_room',
        title: '309호 배경',
        description: '',
        blobHash: blob.hash,
        mime: blob.mime,
        allowedUse: 'inline',
      },
    ];
    work.visuals = {
      presets: {
        preset_ep01: { mode: 'stage', backdropImageId: 'bg_room' },
      },
    };
    work.openings = [
      { id: '00_launcher', title: '철문 런처', textMd: '문 앞.' },
      {
        id: '01_ep_kr',
        title: '에피소드 1',
        textMd: '동방에 들어섰다.',
        hidden: true,
        staging: { situationTags: ['recruitment'] },
        visualPresetId: 'preset_ep01',
      },
    ];
    const saved = store.product.content({
      format: NATIVE_WORK_FORMAT,
      kind: 'bot',
      title: '숨김 오프닝 작품',
      description: '런처 + 숨김 에피소드',
      work,
    }) as Content;

    // 1. Archive bundle auto-selects v7 and rejects v6 downgrade
    const bundle = captureResourceBundle(store, [{ kind: 'content', id: saved.id }], 'library');
    expect(bundle.version).toBe(NATIVE_TRANSFER_VERSION_V7);
    expect(() =>
      validateNativeTransfer({ ...bundle, version: NATIVE_TRANSFER_VERSION_V6 })
    ).toThrow();

    // Round-trip .uimori v7 preserves hidden: true
    const app = Fastify();
    transferRoutes(app, store, () => {});
    const exportRes = await app.inject({
      method: 'POST',
      url: '/api/native-transfers/export-archive',
      payload: { items: [{ kind: 'content', id: saved.id }] },
    });
    expect(exportRes.statusCode).toBe(200);
    const archiveBuf = exportRes.rawPayload;
    const members = readNativeArchive(archiveBuf.length, (offset, length) =>
      archiveBuf.subarray(offset, offset + length)
    );
    const manifest = JSON.parse(members.get('manifest.json')!().toString('utf8')) as {
      resources: { version: number; contents: { source: Content }[] };
    };
    expect(manifest.resources.version).toBe(NATIVE_TRANSFER_VERSION_V7);
    const exportedContent = manifest.resources.contents[0]!.source;
    expect(isNativeWorkContent(exportedContent) && exportedContent.work.openings[1]!.hidden).toBe(
      true
    );
    const dest = createTestStore();
    const uploadId = stageUpload(dest, archiveBuf);
    const prepared = await prepareNativeArchive(dest, uploadId, 'resources');
    expect(prepared.summary.contents).toBe(1);
    await app.close();

    // 2. Helper chat creation auto-selects single visible launcher when defaultOpeningId is omitted
    const autoChat = createHelperChat(store, 'receipt-auto', { botId: saved.id }, { mcp: true });
    expect(autoChat.result.startId).toBe('00_launcher');

    // Explicit startId still selects hidden opening and keeps staging + visualPresetId in snapshot
    const hiddenChat = createHelperChat(
      store,
      'receipt-hidden',
      { botId: saved.id, startId: '01_ep_kr' },
      { mcp: true }
    );
    expect(hiddenChat.result.startId).toBe('01_ep_kr');
    const runRow = store.db
      .prepare(`SELECT snapshot FROM runs WHERE chat_id=? ORDER BY rowid DESC LIMIT 1`)
      .get(String(hiddenChat.result.chatId)) as { snapshot: string } | undefined;
    const snap = JSON.parse(runRow!.snapshot) as {
      packageStart?: {
        startId?: string;
        visualPresetId?: string;
        staging?: { situationTags?: string[] };
      };
    };
    expect(snap.packageStart?.startId).toBe('01_ep_kr');
    expect(snap.packageStart?.visualPresetId).toBe('preset_ep01');
    expect(snap.packageStart?.staging?.situationTags).toEqual(['recruitment']);
  });
});
