import { describe, expect, test } from 'vitest';
import { selectVisualScene } from '../core/native-visual-scene.js';
import {
  buildNativeVisualCatalog,
  type NativeVisualCatalogItem,
  type NativeVisualEntityLike,
} from '../core/native-visuals.js';
import type { NativeVisualAsset } from '../core/native-work.js';

const entities: NativeVisualEntityLike[] = ['lead', 'ref', 'away'].map((id) => ({
  id,
  slug: id,
  kind: 'character',
  name: id,
  aliases: [],
  projection: {},
}));

function catalogFor(assets: Record<string, NativeVisualAsset>) {
  return buildNativeVisualCatalog({
    images: Object.keys(assets).map((id, i) => ({
      id,
      title: id,
      description: '',
      blobHash: i.toString(16).padStart(64, '0'),
      mime: 'image/png',
      allowedUse: 'inline',
    })),
    visuals: { assets },
    entities,
    audience: 'writer',
  });
}

const ids = (items: NativeVisualCatalogItem[]) => items.map((item) => item.imageId);
const cg: NativeVisualAsset = { role: 'cg', use: 'cue', tags: ['unmatched'] };
const bg: NativeVisualAsset = { role: 'background', use: 'cue', locationId: 'pier' };

describe('selectVisualScene text ranking', () => {
  test('adds request and latest scene bonuses once each on top of the original CG scores', () => {
    const catalog = catalogFor({
      both: { ...cg, tags: ['불꽃놀이', '별빛'] },
      requested: { ...cg, event: '불꽃놀이', tags: ['불꽃놀이'], alt: '불꽃놀이' },
      subject: { ...cg, entityId: 'lead', locationId: 'pier' },
      opening: { ...cg, tags: ['축제'] },
      actor: { ...cg, entityId: 'lead' },
      recent: { ...cg, tags: ['별빛'] },
      fallback: { role: 'cg', use: 'ambient' },
      stale: { ...cg, tags: ['벚꽃'] },
      older: { ...cg, tags: ['매화'] },
    });
    const scene = selectVisualScene({
      catalog,
      entities,
      cast: [{ role: 'present', entityId: 'lead', reason: 'opening-staging' }],
      openingStaging: { locationId: 'pier', situationTags: ['축제'] },
      request: '불꽃놀이를 보자.',
      recentHistoryTexts: ['매화', '벚꽃' + ' '.repeat(1498) + '별빛'],
    });
    // Request ties cast + location at 5. Recent text ties cast at 2. IDs break ties.
    expect(ids(scene.contextCgs)).toEqual([
      'both',
      'requested',
      'subject',
      'opening',
      'actor',
      'recent',
    ]);
    expect(ids(scene.overflowCgs)).toEqual(['fallback', 'older', 'stale']);
  });

  test('matches normalized phrases and tokens without single characters or partial ASCII words', () => {
    const catalog = catalogFor({
      alias: { ...cg, aliases: ['ＣＧ/Ｓｕｎｓｅｔ_beach'] },
      alt: { ...cg, alt: '등대 앞의 풍경' },
      event: { ...cg, event: '파도' },
      phrase: { ...cg, aliases: ['봄_밤'] },
      tag: { ...cg, tags: ['물안개'] },
      latin: { ...cg, tags: ['rain', 'star'] },
      numeric: { ...cg, tags: ['12'] },
      short: { ...cg, aliases: ['비', 'A'] },
    });
    const scene = selectVisualScene({
      catalog,
      request:
        '봄-밤에 등대에서 파도와 물안개를 본다. SUNSET을 지나 train, stars, 120, 312, A, 비.',
    });
    expect(ids(scene.contextCgs)).toEqual(['alias', 'alt', 'event', 'phrase', 'tag']);
    expect(ids(scene.overflowCgs)).toEqual(['latin', 'numeric', 'short']);
    expect(ids(selectVisualScene({ catalog, request: 'train, RAIN!' }).contextCgs)).toEqual([
      'latin',
    ]);
  });

  test('restricts both lists to allowed locations and characters without promoting references', () => {
    const named: NativeVisualAsset = { ...cg, event: '노을' };
    const catalog = catalogFor({
      present: { ...named, entityId: 'lead' },
      referenced: { ...named, entityId: 'ref' },
      absent: { ...named, entityId: 'away' },
      elsewhere: { ...named, entityId: 'lead', locationId: 'cafe' },
      explicit: { ...named, use: 'explicit' },
      hidden: { ...named, use: 'hidden' },
      private: { ...named, visibility: { kind: 'author-only' } },
      zero: cg,
    });
    const scene = selectVisualScene({
      catalog,
      entities,
      activeLocationId: 'pier',
      cast: [
        { role: 'focal', entityId: 'lead', reason: 'author-focal' },
        { role: 'reference', entityId: 'ref', reason: 'request' },
        { role: 'absent', entityId: 'away', reason: 'opening-staging' },
      ],
      request: '노을',
    });
    expect(scene.physicalCastIds).toEqual(['lead']);
    expect(ids(scene.contextCgs)).toEqual(['present', 'referenced']);
    expect(ids(scene.overflowCgs)).toEqual(['zero']);
  });

  test('ranks current-location alternatives while pinning previous and authored backdrops', () => {
    const catalog = catalogFor({
      daylight: { ...bg, use: 'ambient' },
      sunset: { ...bg, tags: ['노을'] },
      evening: { ...bg, alt: '달빛' },
      morning: bg,
      rain: bg,
      snow: bg,
      wind: bg,
      other: { ...bg, locationId: 'cafe', tags: ['노을'] },
      explicit: { ...bg, use: 'explicit', tags: ['노을'] },
      hidden: { ...bg, use: 'hidden', tags: ['노을'] },
    });
    const input = { catalog, activeLocationId: 'pier' };
    const previous = selectVisualScene(input);
    expect(previous.initial.backdrop?.imageId).toBe('daylight');
    const options = { ...input, request: '노을', recentHistoryTexts: ['달빛'] };
    expect(selectVisualScene(options).initial.backdrop?.imageId).toBe('sunset');
    const previousScene = {
      version: 1 as const,
      initial: previous.initial,
      activeOutfitByEntity: {},
      beats: [],
    };
    const next = selectVisualScene({ ...options, previousScene });
    expect(next.initial.backdrop?.imageId).toBe('daylight');
    expect(ids(next.locationBackdrops)).toEqual([
      'daylight',
      'sunset',
      'evening',
      'morning',
      'rain',
      'snow',
    ]);
    expect(ids(next.overflowBackdrops)).toEqual(['wind']);

    const pinned = selectVisualScene({
      ...options,
      previousScene,
      openingPresetId: 'entry',
      visuals: { presets: { entry: { mode: 'stage', backdropImageId: 'explicit' } } },
    });
    expect(pinned.initial.backdrop?.imageId).toBe('explicit');
    expect(ids(pinned.locationBackdrops)).toEqual([
      'explicit',
      'sunset',
      'evening',
      'daylight',
      'morning',
      'rain',
    ]);
    expect(ids(pinned.overflowBackdrops)).toEqual(['snow', 'wind']);
  });

  test('returns all eligible overflow items and keeps an authored mode none empty', () => {
    const assets: Record<string, NativeVisualAsset> = {};
    for (let i = 0; i < 60; i++) {
      assets[`cg${i}`] = cg;
      assets[`bg${i}`] = bg;
    }
    const input = { catalog: catalogFor(assets), activeLocationId: 'pier' };
    const scene = selectVisualScene(input);
    expect(scene.contextCgs).toEqual([]);
    expect(scene.overflowCgs).toHaveLength(60);
    expect(scene.overflowBackdrops).toHaveLength(54);
    const suppressed = selectVisualScene({
      ...input,
      request: 'unmatched',
      openingPresetId: 'chat',
      visuals: { presets: { chat: { mode: 'none' } } },
    });
    expect(suppressed).toMatchObject({
      contextCgs: [],
      locationBackdrops: [],
      overflowCgs: [],
      overflowBackdrops: [],
    });
  });
});
