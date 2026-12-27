import { expect, test } from 'vitest';
import { renderNativeWorkVisualGuide } from '../core/native-visuals.js';
import {
  createEmptyNativeWork,
  findRestrictedVisualGuideBlobHashes,
  pruneNativeWorkEntityId,
  remapNativeWorkEntityIds,
  toReaderWorkPresentation,
  validateNativeVisualDefinition,
  validateNativeWork,
  type NativeVisualDefinition,
  type NativeWork,
} from '../core/native-work.js';

const portrait = {
  id: 'portrait',
  title: '옆모습',
  description: '',
  blobHash: 'a'.repeat(64),
  mime: 'image/webp',
  allowedUse: 'both',
} as const;

test('standalone visual rules and full work validation resolve the same image references', () => {
  const visuals: NativeVisualDefinition = {
    assets: { portrait: { role: 'cutout', expression: ' 미소 ' } },
    presets: { hello: { actors: [{ imageId: portrait.id }], focusIndex: 0 } },
  };
  const work = {
    ...createEmptyNativeWork(),
    images: [portrait],
    portraitImageId: portrait.id,
    visuals,
    openings: [
      {
        id: 'hello',
        title: '재회',
        textMd: '문을 열었다.',
        card: { coverImageId: portrait.id },
        visualPresetId: 'hello',
      },
    ],
  };
  const standalone = validateNativeVisualDefinition(visuals, new Set([portrait.id]));
  expect(standalone?.assets?.portrait?.expression).toBe('미소');
  expect(validateNativeWork(work).visuals).toStrictEqual(standalone);
  expect(() => validateNativeVisualDefinition(visuals, new Set())).toThrow(
    'NATIVE_WORK_VISUAL_ASSET_IMAGE_REFERENCE'
  );
  expect(() => validateNativeWork({ ...work, images: [] })).toThrow(
    'NATIVE_WORK_VISUAL_ASSET_IMAGE_REFERENCE'
  );
  expect(() =>
    validateNativeWork({ ...work, images: [], visuals: undefined, portraitImageId: undefined })
  ).toThrow('NATIVE_WORK_OPENING_COVER_REFERENCE');
});

test('guide checks only read blob hashes for direct URLs and respect a shared public image', () => {
  let reads = 0;
  const hidden = {
    ...portrait,
    allowedUse: 'profile' as const,
    get blobHash() {
      reads++;
      return portrait.blobHash;
    },
  };
  const reference = '표지를 {{img::portrait}}로 표시';
  expect(findRestrictedVisualGuideBlobHashes(reference, [hidden])).toEqual([]);
  expect(
    renderNativeWorkVisualGuide({ images: [hidden], visuals: { guideMd: reference } })
  ).toContain(reference);
  expect(reads).toBe(0);
  const link = '/api/package-image-blobs/' + portrait.blobHash;
  const guide = link.toUpperCase() + ' ' + link;
  expect(findRestrictedVisualGuideBlobHashes(guide, [hidden])).toEqual([portrait.blobHash]);
  expect(reads).toBe(1);
  expect(
    renderNativeWorkVisualGuide({ images: [hidden], visuals: { guideMd: guide } })
  ).toBeUndefined();
  const images = [hidden, { ...portrait, id: 'public' }];
  expect(findRestrictedVisualGuideBlobHashes(guide, images)).toEqual([]);
  expect(renderNativeWorkVisualGuide({ images, visuals: { guideMd: guide } })).toContain(guide);
});

test('reader projection omits author guides and script catalogs when only presentation data is active', () => {
  const extras = {
    audio: { guideMd: '작가용 지침', tracks: [], themes: {} },
    scriptImages: [{ id: portrait.id, title: portrait.title, url: 'portrait.webp' }],
  };
  const visuals = { guideMd: '비공개 연출', assets: { portrait: { role: 'cutout' as const } } };
  expect(toReaderWorkPresentation({}, visuals, extras)).toBeUndefined();
  expect(toReaderWorkPresentation({}, { ...visuals, defaultDensity: 'off' }, extras)).toStrictEqual(
    {
      visuals: { defaultDensity: 'off' },
    }
  );
});

test('a merged cast keeps document and artwork visibility in sync without mutating the source', () => {
  const visibility = { kind: 'known-by' as const, entityIds: ['first', 'second'] };
  const work: NativeWork = {
    ...createEmptyNativeWork(),
    documents: [{ id: 'memo', title: '메모', textMd: '봉투', entityIds: ['first'], visibility }],
    images: [portrait],
    visuals: { assets: { portrait: { role: 'cutout', visibility } } },
  };
  const merged = remapNativeWorkEntityIds(work, new Map([['first', 'second']]));
  expect(merged.documents?.[0]?.visibility).toStrictEqual({
    kind: 'known-by',
    entityIds: ['second'],
  });
  expect(merged.visuals?.assets?.portrait?.visibility).toStrictEqual(
    merged.documents?.[0]?.visibility
  );
  const pruned = pruneNativeWorkEntityId(merged, 'second');
  expect(pruned.changed).toBe(true);
  expect(pruned.work.documents?.[0]).not.toHaveProperty('entityIds');
  expect(pruned.work.documents?.[0]?.visibility).toStrictEqual({ kind: 'author-only' });
  expect(pruned.work.visuals?.assets?.portrait?.visibility).toStrictEqual({ kind: 'author-only' });
  expect(work.documents?.[0]?.entityIds).toEqual(['first']);
  expect(visibility.entityIds).toEqual(['first', 'second']);
});
