import {
  FACTORED_IMAGE_NAMES_GUIDANCE,
  IMAGE_NAME_TREE_GUIDANCE,
  IMAGE_PLACEMENT_INLINE_MAX_CHARS,
  ON_DEMAND_ASSETS_GUIDANCE,
  compressImageNames,
} from './image-names.js';
import {
  collectProjectionImageIds,
  type NarrativeEntity,
  type NarrativeEntityKind,
} from './narrative-entities.js';
import type { VisibleDisclosure, VisibleEntity, VisibilityScope } from './narrative-visibility.js';
import { isVisibilityRuleAllowed } from './visibility-rule.js';
import { inspectVisualGuide, visualAssetForImage } from './native-work-visuals.js';
import type {
  NativeVisualAsset,
  NativeVisualAssetFraming,
  NativeVisualDefinition,
  NativeVisualDensity,
  NativeVisualRole,
  NativeVisualUse,
  NativeWork,
} from './native-work.js';
import type { PackageImage } from './package-images.js';

const SAFE_PACKAGE_BLOB_URL_RE = /^\/api\/package-image-blobs\/[a-f0-9]{64}$/u;
const IMAGE_EXTENSION_RE = /\.(?:png|webp|jpe?g|avif|gif)$/iu;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export const NATIVE_VISUAL_WRITER_CONTRACT =
  'Write the scene in prose. When an expression, a change of place, or a moment already unfolding in the passage would benefit from an image, you may place a short {{img::...}} cue on its own line. The reader handles stage composition and styling. There is no quota—let quiet passages stand on their own.';

export const NATIVE_VISUAL_SEARCH_TOOL_CONTRACT =
  'Visual cues for the current scene are ready in the turn frame; use assets.search only when an off-stage or unusual image is helpful.';

export const NATIVE_VISUAL_PUBLIC_CATALOG_HEADING = '## Public Visual Catalog ({{img::NAME}})';

export function collectArchivedVisualImageIds(
  work: Pick<NativeWork, 'images' | 'visuals'>,
  archivedEntityIds: ReadonlySet<string>,
  archivedOnlyImageIds: ReadonlySet<string>
): string[] {
  if (!archivedEntityIds.size && !archivedOnlyImageIds.size) return [];
  const excluded: string[] = [];
  for (const image of work.images) {
    if (archivedOnlyImageIds.has(image.id)) {
      excluded.push(image.id);
      continue;
    }
    const assetMeta = visualAssetForImage(work.visuals, image.id);
    if (
      (assetMeta?.entityId && archivedEntityIds.has(assetMeta.entityId)) ||
      (assetMeta?.locationId && archivedEntityIds.has(assetMeta.locationId))
    ) {
      excluded.push(image.id);
    }
  }
  return excluded.sort();
}

/**
 * Static work-level check (independent of active cast, location, outfits, or secret reveals)
 * so Zone 2 canon blocks and static `assets.search` tool registration stay 0-byte invariant.
 */
export function hasNativeWorkVisualAssets(
  work: Pick<NativeWork, 'images' | 'portraitImageId' | 'visuals'>,
  options: { excludedImageIds?: ReadonlySet<string> } = {}
): boolean {
  return work.images.some((image) => {
    if (image.allowedUse === 'profile') return false;
    if (options.excludedImageIds?.has(image.id)) return false;
    const assetMeta = visualAssetForImage(work.visuals, image.id);
    if (assetMeta?.use === 'hidden') return false;
    if (assetMeta?.visibility?.kind === 'author-only') return false;
    if (work.portraitImageId && image.id === work.portraitImageId && !assetMeta) return false;
    return true;
  });
}

/**
 * Collects strictly public, session-static canonical `{{img::...}}` cue names for a Native Work.
 * Never reads `image.blobHash` and fail-closes on profile, hidden, archived, or non-public visibility assets.
 */
export function collectPublicNativeVisualNames(
  work: Pick<NativeWork, 'images' | 'portraitImageId' | 'visuals'>,
  options: { excludedImageIds?: ReadonlySet<string> } = {}
): string[] {
  const eligible: { id: string; aliases: readonly string[] }[] = [];
  const claimedKeys = new Map<string, string | null>();
  const claimKey = (rawKey: string, imageId: string) => {
    const key = rawKey.trim().toLowerCase();
    if (!key || FORBIDDEN_KEYS.has(key)) return;
    const prev = claimedKeys.get(key);
    if (prev === undefined) claimedKeys.set(key, imageId);
    else if (prev !== imageId) claimedKeys.set(key, null);
  };

  for (const image of work.images) {
    if (image.allowedUse === 'profile') continue;
    if (options.excludedImageIds?.has(image.id)) continue;
    const assetMeta = visualAssetForImage(work.visuals, image.id);
    if (assetMeta?.use === 'hidden') continue;
    if (assetMeta?.visibility && assetMeta.visibility.kind !== 'public') continue;
    if (work.portraitImageId && image.id === work.portraitImageId && !assetMeta) continue;
    if (
      !assetMeta &&
      inferNativeVisualRole({ image, portraitImageId: work.portraitImageId }) === 'icon'
    ) {
      continue;
    }
    const aliases = (assetMeta?.aliases ?? []).map((alias) => alias.trim()).filter(Boolean);
    eligible.push({ id: image.id, aliases });
    claimKey(image.id, image.id);
    for (const alias of aliases) claimKey(alias, image.id);
  }

  const names = new Set<string>();
  for (const entry of eligible) {
    let chosen: string | undefined;
    for (const alias of entry.aliases) {
      if (claimedKeys.get(alias.toLowerCase()) === entry.id) {
        chosen = alias;
        break;
      }
    }
    if (!chosen) {
      const idKey = entry.id.trim().toLowerCase();
      chosen = claimedKeys.get(idKey) === entry.id ? entry.id : `work/${entry.id}`;
    }
    if (chosen) names.add(chosen);
  }
  return [...names].sort();
}

export function renderNativeWorkPublicVisualCatalog(
  work: Pick<NativeWork, 'images' | 'portraitImageId' | 'visuals'>,
  options: { excludedImageIds?: ReadonlySet<string> } = {}
): string | undefined {
  const names = collectPublicNativeVisualNames(work, options);
  if (!names.length) return undefined;
  const compressed = compressImageNames(names);
  const payload =
    compressed.kind === 'factored'
      ? JSON.stringify(compressed.catalog)
      : compressed.kind === 'tree'
        ? JSON.stringify(compressed.tree)
        : JSON.stringify(compressed.items);
  if (payload.length > IMAGE_PLACEMENT_INLINE_MAX_CHARS) {
    return `## Public Visual Catalog\n${ON_DEMAND_ASSETS_GUIDANCE} (${names.length} public assets)`;
  }
  const lines = [NATIVE_VISUAL_PUBLIC_CATALOG_HEADING];
  if (compressed.kind === 'factored') lines.push(FACTORED_IMAGE_NAMES_GUIDANCE);
  else if (compressed.kind === 'tree') lines.push(IMAGE_NAME_TREE_GUIDANCE);
  lines.push(
    'Use listed names directly in `{{img::NAME}}`. Call `assets.search` only for unlisted or newly unlocked visuals, or to inspect tags and descriptions.'
  );
  lines.push(payload);
  return lines.join('\n');
}

export function renderNativeWorkVisualGuide(
  work: Pick<NativeWork, 'images' | 'portraitImageId' | 'visuals'>,
  options: { effectiveDensity?: NativeVisualDensity; excludedImageIds?: ReadonlySet<string> } = {}
): string | undefined {
  const effectiveDensity = options.effectiveDensity ?? work.visuals?.defaultDensity;
  if (effectiveDensity === 'off') return undefined;
  const hasAssets = hasNativeWorkVisualAssets(work, options);
  const guideMd = work.visuals?.guideMd
    ? inspectVisualGuide(work.visuals.guideMd, work.images, work.visuals).text.trim()
    : '';
  if (!hasAssets && !guideMd) return undefined;
  const contract = hasAssets
    ? `${NATIVE_VISUAL_WRITER_CONTRACT} ${NATIVE_VISUAL_SEARCH_TOOL_CONTRACT}`
    : NATIVE_VISUAL_WRITER_CONTRACT;
  const catalogMd = hasAssets ? renderNativeWorkPublicVisualCatalog(work, options) : undefined;
  return [contract, guideMd, catalogMd].filter(Boolean).join('\n\n');
}

export type NativeVisualCatalogAudience = 'reader' | 'writer' | 'studio';

export type NativeVisualEntityLike = Pick<
  VisibleEntity,
  'id' | 'slug' | 'kind' | 'name' | 'aliases' | 'projection'
>;

export type NativeVisualCatalogInput = {
  images: readonly PackageImage[];
  visuals?: NativeVisualDefinition;
  entities?: readonly NativeVisualEntityLike[];
  archivedEntityIds?: ReadonlySet<string>;
  archivedOnlyImageIds?: ReadonlySet<string>;
  visibility?: {
    scope: VisibilityScope;
    truthVisibleEpistemicIds: readonly string[];
    disclosures?: readonly VisibleDisclosure[];
  };
  audience?: NativeVisualCatalogAudience;
  portraitImageId?: string;
  existingRisuUrls?: ReadonlyMap<string, string | null>;
  botAssetsEnabled?: boolean;
  /** When false (legacy RisuAI cards), skip unaliased images and work default ID/title aliases. */
  includeDefaultAliases?: boolean;
};

export type NativeVisualCatalogItem = {
  imageId: string;
  blobHash: string;
  url: string;
  title: string;
  description: string;
  role: NativeVisualRole;
  use: NativeVisualUse;
  entityId?: string;
  entitySlug?: string;
  locationId?: string;
  outfitId?: string;
  expression?: string;
  event?: string;
  aliases: readonly string[];
  tags: readonly string[];
  framing?: NativeVisualAssetFraming;
  alt: string;
  canonicalAlias: string;
  explicitlyAliased: boolean;
};

export type NativeVisualResolutionStep =
  | 'exact'
  | 'normalized'
  | 'default-id'
  | 'entity-alias'
  | 'expression-synonym'
  | 'outfit-default';

export type ResolvedNativeVisualCue = {
  item: NativeVisualCatalogItem;
  url: string;
  role: NativeVisualRole;
  step: NativeVisualResolutionStep;
  matchedAlias: string;
  rawCue: string;
};

export type ResolveNativeVisualCueOptions = {
  activeOutfitByEntityId?: Readonly<Record<string, string>>;
};

type IndexedEntity = {
  id: string;
  slug: string;
  slugKey: string;
  kind: NarrativeEntityKind;
  name: string;
  aliases: readonly string[];
  activeOutfitKey?: string;
  outfitKeyByAlias: ReadonlyMap<string, string>;
  knownOutfitKeys: ReadonlySet<string>;
  standingItems: NativeVisualCatalogItem[];
  allItems: NativeVisualCatalogItem[];
};

export type NativeVisualCatalog = {
  items: readonly NativeVisualCatalogItem[];
  itemsById: ReadonlyMap<string, NativeVisualCatalogItem>;
  urlMap: Map<string, string | null>;
  allowedUrls: readonly string[];
  exactAliasMap: ReadonlyMap<string, NativeVisualCatalogItem | null>;
  normalizedAliasMap: ReadonlyMap<string, NativeVisualCatalogItem | null>;
  flatNormalizedAliasMap: ReadonlyMap<string, NativeVisualCatalogItem | null>;
  defaultIdMap: ReadonlyMap<string, NativeVisualCatalogItem | null>;
  defaultTitleMap: ReadonlyMap<string, NativeVisualCatalogItem | null>;
  entityLookup: ReadonlyMap<string, IndexedEntity | null>;
  entitiesById: ReadonlyMap<string, IndexedEntity>;
  expressionGroupByTerm: ReadonlyMap<string, string>;
  customExpressionGroupsByTerm: ReadonlyMap<string, readonly string[]>;
};

const BUILTIN_EXPRESSION_GROUPS: Readonly<Record<string, readonly string[]>> = {
  default: [
    'default',
    'normal',
    'neutral',
    'idle',
    'calm',
    'base',
    '기본',
    '평소',
    '무표정',
    '보통',
    '차분',
  ],
  smile: [
    'smile',
    'smiling',
    'happy',
    'cheerful',
    'grin',
    'grinning',
    'joy',
    'glad',
    'laugh',
    'laughing',
    'delighted',
    'gentle',
    '미소',
    '웃음',
    '기쁨',
    '행복',
    '환하게',
    '방긋',
    '싱긋',
    '웃는',
  ],
  smug: [
    'smug',
    'smirk',
    'smirking',
    'teasing',
    'playful',
    'mischievous',
    'cheeky',
    'cocky',
    '의기양양',
    '장난',
    '능글',
    '짓궂음',
    '씨익',
    '뿌듯',
  ],
  blush: [
    'blush',
    'blushing',
    'shy',
    'bashful',
    'flustered',
    'embarrassed',
    'awkward',
    'sheepish',
    '부끄러움',
    '부끄',
    '수줍음',
    '수줍',
    '당황',
    '홍조',
    '얼굴붉힘',
  ],
  surprised: [
    'surprised',
    'surprise',
    'shock',
    'shocked',
    'startled',
    'astonished',
    'amazed',
    'gasp',
    '놀람',
    '충격',
    '깜짝',
    '경악',
    '당혹',
  ],
  curious: [
    'curious',
    'wonder',
    'wondering',
    'question',
    'confused',
    'puzzled',
    'thinking',
    'hmm',
    'tilt',
    '궁금',
    '의문',
    '고민',
    '생각',
    '갸웃',
    '혼란',
  ],
  angry: [
    'angry',
    'anger',
    'mad',
    'furious',
    'rage',
    'glare',
    'glaring',
    'hostile',
    '화남',
    '분노',
    '격노',
    '노려봄',
  ],
  annoyed: [
    'annoyed',
    'irritated',
    'exasperated',
    'displeased',
    'frown',
    'frowning',
    'scowl',
    'troubled',
    '난처',
    '곤란',
    '짜증',
    '짜증남',
    '불만',
    '못마땅',
    '인상',
  ],
  pout: [
    'pout',
    'pouting',
    'sulky',
    'sulk',
    'grumpy',
    'huff',
    '삐침',
    '뾰로통',
    '토라짐',
    '볼부풀림',
  ],
  sad: [
    'sad',
    'sadness',
    'melancholy',
    'gloomy',
    'down',
    'depressed',
    'lonely',
    'dejected',
    '슬픔',
    '우울',
    '쓸쓸함',
    '침울',
    '시무룩',
  ],
  cry: ['cry', 'crying', 'tears', 'teary', 'weeping', 'sobbing', '울음', '눈물', '글썽', '울먹'],
  worried: [
    'worried',
    'worry',
    'concerned',
    'anxious',
    'nervous',
    'uneasy',
    'fear',
    'scared',
    'afraid',
    'tense',
    '걱정',
    '불안',
    '긴장',
    '초조',
    '두려움',
    '겁먹음',
  ],
  serious: [
    'serious',
    'stern',
    'determined',
    'focused',
    'cold',
    'stoic',
    'deadpan',
    'blank',
    '진지',
    '진지함',
    '정색',
    '단호',
    '냉정',
    '엄숙',
  ],
  tired: [
    'tired',
    'exhausted',
    'sleepy',
    'drowsy',
    'weary',
    'sigh',
    'fatigued',
    '피곤',
    '졸림',
    '지침',
    '한숨',
    '나른',
  ],
  relieved: ['relieved', 'relief', 'soft', 'warm', 'relaxed', '안도', '안심', '편안', '온화'],
};

/** Safe same-valence expression bridges — NEVER cross opposite emotions. */
const SAFE_EXPRESSION_FAMILY_BRIDGES: Readonly<Record<string, readonly string[]>> = {
  pout: ['annoyed'],
  annoyed: ['pout'],
  cry: ['sad'],
  sad: ['worried'],
  relieved: ['smile'],
  smug: ['smile'],
};

const BUILTIN_EXPRESSION_GROUP_BY_TERM: ReadonlyMap<string, string> = (() => {
  const map = new Map<string, string>();
  for (const [group, terms] of Object.entries(BUILTIN_EXPRESSION_GROUPS)) {
    map.set(normalizeToken(group), group);
    for (const term of terms) {
      map.set(normalizeToken(term), group);
    }
  }
  return map;
})();

const OUTFIT_SYNONYMS: Readonly<Record<string, readonly string[]>> = {
  school: ['school', 'uniform', '교복', '학생복'],
  home: ['home', 'homewear', 'lounge', '홈웨어', '실내복', '집옷'],
  sleep: ['sleep', 'pajama', 'pajamas', 'nightwear', '잠옷', '파자마'],
  out: ['out', 'outing', 'outside', '외출복', '외출'],
  casual: ['casual', 'plain', '사복', '평상복'],
  maid: ['maid', '메이드', '메이드복'],
  kitchen: ['kitchen', 'apron', '주방', '앞치마'],
  gym: ['gym', 'pe', 'sport', '체육복', '운동복'],
  swim: ['swim', 'swimsuit', '수영복'],
  formal: ['formal', 'suit', 'dress', '정장', '드레스'],
};

const OUTFIT_SYNONYM_BY_TERM: ReadonlyMap<string, string> = (() => {
  const map = new Map<string, string>();
  for (const [canonical, terms] of Object.entries(OUTFIT_SYNONYMS)) {
    for (const term of terms) map.set(normalizeToken(term), canonical);
  }
  return map;
})();

const NON_STANDING_PREFIX_RE =
  /^(?:bg|background|backdrop|cg|event|ev|sd|chibi|icon|iconx|prop|item)(?:[_\-\s/]|$)/iu;
const STANDING_ROLES = new Set<NativeVisualRole>(['cutout', 'portrait']);

export function normalizeVisualToken(raw: string): string {
  return normalizeToken(raw);
}

const DEFAULT_EXPRESSION_TOKEN_SET = new Set(BUILTIN_EXPRESSION_GROUPS.default.map(normalizeToken));

export function isDefaultExpressionTerm(expression: string | undefined): boolean {
  if (!expression) return false;
  return DEFAULT_EXPRESSION_TOKEN_SET.has(normalizeToken(expression));
}

export function expressionSearchTermsForCatalog(
  catalog: NativeVisualCatalog,
  expression: string
): string[] {
  const exprKey = normalizeToken(expression);
  if (!exprKey) return [];
  const terms = new Set<string>([expression, exprKey]);
  const builtinGroup = catalog.expressionGroupByTerm.get(exprKey);
  if (builtinGroup) {
    terms.add(builtinGroup);
    for (const syn of BUILTIN_EXPRESSION_GROUPS[builtinGroup] ?? []) terms.add(syn);
  }
  const customGroups = catalog.customExpressionGroupsByTerm.get(exprKey);
  if (customGroups?.length) {
    for (const group of customGroups) {
      terms.add(group);
      for (const [term, groups] of catalog.customExpressionGroupsByTerm) {
        if (groups.includes(group)) terms.add(term);
      }
    }
  }
  return [...terms];
}

export function outfitSearchTerms(outfitId: string): string[] {
  const key = normalizeToken(outfitId);
  if (!key) return [];
  const terms = new Set<string>([outfitId, key]);
  const canonical = OUTFIT_SYNONYM_BY_TERM.get(key);
  if (canonical) {
    terms.add(canonical);
    for (const syn of OUTFIT_SYNONYMS[canonical] ?? []) terms.add(syn);
  }
  return [...terms];
}

function normalizeToken(raw: string): string {
  return raw
    .normalize('NFKC')
    .trim()
    .toLowerCase()
    .replace(IMAGE_EXTENSION_RE, '')
    .replace(/[\s\-_]+/gu, '_')
    .replace(/^_+|_+$/gu, '');
}

export function normalizeNativeVisualKey(raw: string): string {
  const cleaned = raw
    .normalize('NFKC')
    .trim()
    .toLowerCase()
    .replaceAll('\\', '/')
    .replace(IMAGE_EXTENSION_RE, '');
  if (!cleaned) return '';
  return cleaned
    .split('/')
    .map((segment) =>
      segment
        .trim()
        .replace(/[\s\-_]+/gu, '_')
        .replace(/^_+|_+$/gu, '')
    )
    .filter(Boolean)
    .join('/');
}

function flattenNormalizedKey(normalizedSlashKey: string): string {
  return normalizedSlashKey.replaceAll('/', '_');
}

function filenameRoleHint(image: Pick<PackageImage, 'id' | 'title'>): NativeVisualRole | null {
  const samples = [image.id, image.title]
    .map((s) => s.normalize('NFKC').trim().toLowerCase().replace(IMAGE_EXTENSION_RE, ''))
    .filter(Boolean);
  for (const text of samples) {
    if (/^(?:bg|background|backdrop|stage|scene_bg)(?:[_\-\s/]|$)/u.test(text)) return 'background';
    if (/(?:^|[_\-\s/])bg(?:[_\-\s/]|$)/u.test(text)) return 'background';
    if (/^(?:cg|event|ev|still|cutscene)(?:[_\-\s/]|$)/u.test(text)) return 'cg';
    if (/(?:^|[_\-\s/])cg(?:[_\-\s/]|$)/u.test(text)) return 'cg';
    if (/^(?:sd|chibi|icon|iconx\d*|avatar|emblem|stamp|sticker|emoji)(?:[_\-\s/]|$)/u.test(text)) {
      return 'icon';
    }
    if (/^(?:prop|item|obj|object)(?:[_\-\s/]|$)/u.test(text)) return 'prop';
    if (/^(?:cutout|sprite|stand|standing|bust)(?:[_\-\s/]|$)/u.test(text)) return 'cutout';
    if (/^(?:portrait|face)(?:[_\-\s/]|$)/u.test(text)) return 'portrait';
  }
  return null;
}

export function inferNativeVisualRole(input: {
  image: Pick<PackageImage, 'id' | 'title' | 'allowedUse'>;
  explicitAsset?: Partial<Pick<NativeVisualAsset, 'role' | 'entityId' | 'locationId' | 'event'>>;
  entities?: readonly Pick<NativeVisualEntityLike, 'id' | 'kind' | 'slug' | 'projection'>[];
  portraitImageId?: string;
}): NativeVisualRole {
  const { image, explicitAsset, entities = [], portraitImageId } = input;
  if (explicitAsset?.role) return explicitAsset.role;
  if (explicitAsset?.locationId) return 'background';
  if (explicitAsset?.event) return 'cg';

  const fileHint = filenameRoleHint(image);
  const byId = new Map(entities.map((entity) => [entity.id, entity]));

  // Direct illustration reference or outfit reference on an entity
  for (const entity of entities) {
    const ill = entity.projection.illustration;
    if (!ill) continue;
    const isRef =
      ill.referenceImageId === image.id ||
      Boolean(ill.outfits?.some((outfit) => outfit.referenceImageId === image.id));
    if (!isRef) continue;
    if (entity.kind === 'location') return 'background';
    if (entity.kind === 'item') return 'prop';
    return fileHint === 'cutout' ? 'cutout' : 'portrait';
  }

  // Explicit entity link or storyUi.assetAliases link
  const linkedEntity = explicitAsset?.entityId
    ? byId.get(explicitAsset.entityId)
    : entities.find((entity) =>
        entity.projection.storyUi?.assetAliases?.some((entry) => entry.imageId === image.id)
      );
  if (linkedEntity) {
    if (linkedEntity.kind === 'location') return 'background';
    if (linkedEntity.kind === 'item') return 'prop';
    if (fileHint && fileHint !== 'portrait') return fileHint;
    if (linkedEntity.kind === 'character') return 'portrait';
  }

  if (fileHint) return fileHint;
  if (portraitImageId === image.id || image.allowedUse === 'profile') return 'portrait';
  return 'illustration';
}

export function collectArchivedOnlyImageIds(
  entities: readonly Pick<NarrativeEntity, 'id' | 'archived' | 'projection'>[]
): { archivedEntityIds: Set<string>; archivedOnlyImageIds: Set<string> } {
  const archivedEntityIds = new Set<string>();
  const activeImageIds = new Set<string>();
  const archivedImageIds = new Set<string>();
  for (const entity of entities) {
    const imageIds = collectProjectionImageIds(entity.projection);
    if (entity.archived) {
      archivedEntityIds.add(entity.id);
      for (const imageId of imageIds) archivedImageIds.add(imageId);
    } else {
      for (const imageId of imageIds) activeImageIds.add(imageId);
    }
  }
  const archivedOnlyImageIds = new Set<string>();
  for (const imageId of archivedImageIds) {
    if (!activeImageIds.has(imageId)) archivedOnlyImageIds.add(imageId);
  }
  return { archivedEntityIds, archivedOnlyImageIds };
}

function putUnique<T>(
  map: Map<string, T | null>,
  key: string,
  item: T,
  sameId: (a: T, b: T) => boolean
) {
  if (!key || FORBIDDEN_KEYS.has(key)) return;
  if (!map.has(key)) {
    map.set(key, item);
    return;
  }
  const existing = map.get(key);
  if (existing !== null && existing !== undefined && sameId(existing, item)) return;
  map.set(key, null);
}

function buildOutfitLookup(entity: NativeVisualEntityLike): {
  outfitKeyByAlias: Map<string, string>;
  knownOutfitKeys: Set<string>;
  activeOutfitKey?: string;
} {
  const outfitKeyByAlias = new Map<string, string>();
  const knownOutfitKeys = new Set<string>();
  let activeOutfitKey: string | undefined;
  const ill = entity.projection.illustration;
  for (const outfit of ill?.outfits ?? []) {
    const key = normalizeToken(outfit.id);
    if (!key) continue;
    knownOutfitKeys.add(key);
    outfitKeyByAlias.set(key, key);
    const nameKey = normalizeToken(outfit.name);
    if (nameKey && !outfitKeyByAlias.has(nameKey)) outfitKeyByAlias.set(nameKey, key);
    const synonymCanonical = OUTFIT_SYNONYM_BY_TERM.get(key) ?? OUTFIT_SYNONYM_BY_TERM.get(nameKey);
    if (synonymCanonical) {
      for (const term of OUTFIT_SYNONYMS[synonymCanonical] ?? []) {
        const termKey = normalizeToken(term);
        if (termKey && !outfitKeyByAlias.has(termKey)) outfitKeyByAlias.set(termKey, key);
      }
    }
    if (ill?.activeOutfitId === outfit.id) activeOutfitKey = key;
  }
  return { outfitKeyByAlias, knownOutfitKeys, activeOutfitKey };
}

function inferOutfitAndExpression(input: {
  image: PackageImage;
  role: NativeVisualRole;
  explicitAsset?: NativeVisualAsset;
  entity?: NativeVisualEntityLike;
  entityAliasesForImage: readonly string[];
  outfitKeyByAlias: ReadonlyMap<string, string>;
}): { outfitId?: string; expression?: string } {
  const { image, role, explicitAsset, entity, entityAliasesForImage, outfitKeyByAlias } = input;
  let outfitId = explicitAsset?.outfitId ? normalizeToken(explicitAsset.outfitId) : undefined;
  let expression = explicitAsset?.expression ? normalizeToken(explicitAsset.expression) : undefined;

  if (!outfitId && entity) {
    const matchedOutfit = entity.projection.illustration?.outfits?.find(
      (o) => o.referenceImageId === image.id
    );
    if (matchedOutfit) outfitId = normalizeToken(matchedOutfit.id);
  }

  if (!STANDING_ROLES.has(role) || !entity) {
    return {
      ...(outfitId ? { outfitId } : {}),
      ...(expression ? { expression } : {}),
    };
  }

  if (outfitId && expression) return { outfitId, expression };

  const entityPrefixes = [
    ...new Set([entity.slug, entity.name, ...entity.aliases].map(normalizeToken).filter(Boolean)),
  ].sort((a, b) => b.length - a.length);
  const candidates = [...entityAliasesForImage, image.id, image.title];

  for (const candidate of candidates) {
    const slashNorm = normalizeNativeVisualKey(candidate);
    if (!slashNorm || NON_STANDING_PREFIX_RE.test(slashNorm)) continue;

    // Strip leading `${prefix}/` or `${prefix}_` for slug, name, or entity alias
    let remainder = slashNorm;
    let matchedPrefix = false;
    for (const prefix of entityPrefixes) {
      if (remainder === prefix) {
        remainder = '';
        matchedPrefix = true;
        break;
      }
      if (remainder.startsWith(`${prefix}/`)) {
        remainder = remainder.slice(prefix.length + 1);
        matchedPrefix = true;
        break;
      }
      if (remainder.startsWith(`${prefix}_`)) {
        remainder = remainder.slice(prefix.length + 1);
        matchedPrefix = true;
        break;
      }
    }
    if (!remainder || (matchedPrefix && entityPrefixes.includes(remainder))) continue;

    const segments = remainder.split(/[/_]+/u).filter(Boolean);
    if (segments.length === 1) {
      if (!expression) expression = segments[0];
      break;
    }
    if (segments.length >= 2) {
      const first = segments[0]!;
      const restExpr = segments.slice(1).join('_');
      const mappedOutfit = outfitKeyByAlias.get(first);
      if (mappedOutfit) {
        if (!outfitId) outfitId = mappedOutfit;
        if (!expression) expression = restExpr;
        break;
      }
      // If the first segment isn't itself an expression term, treat `<outfit>_<expression>`
      if (!BUILTIN_EXPRESSION_GROUP_BY_TERM.has(first)) {
        if (!outfitId) outfitId = first;
        if (!expression) expression = restExpr;
        break;
      }
      if (!expression) expression = segments.join('_');
      break;
    }
  }

  return {
    ...(outfitId ? { outfitId } : {}),
    ...(expression ? { expression } : {}),
  };
}

function buildEffectiveTruthVisibleSet(
  visibility: NonNullable<NativeVisualCatalogInput['visibility']>
): Set<string> {
  if (visibility.disclosures) {
    const known = new Set<string>();
    for (const disclosure of visibility.disclosures) {
      if (disclosure.kind === 'known-fact') known.add(disclosure.epistemicId);
    }
    return known;
  }
  return new Set(visibility.truthVisibleEpistemicIds);
}

export function buildNativeVisualCatalog(input: NativeVisualCatalogInput): NativeVisualCatalog {
  const empty: NativeVisualCatalog = {
    items: [],
    itemsById: new Map(),
    urlMap: new Map(),
    allowedUrls: [],
    exactAliasMap: new Map(),
    normalizedAliasMap: new Map(),
    flatNormalizedAliasMap: new Map(),
    defaultIdMap: new Map(),
    defaultTitleMap: new Map(),
    entityLookup: new Map(),
    entitiesById: new Map(),
    expressionGroupByTerm: BUILTIN_EXPRESSION_GROUP_BY_TERM,
    customExpressionGroupsByTerm: new Map(),
  };

  if (input.botAssetsEnabled === false) return empty;

  const audience: NativeVisualCatalogAudience = input.audience ?? 'reader';
  const includeDefaultAliases = input.includeDefaultAliases !== false;
  const entities = input.entities ?? [];
  const entitiesByIdRaw = new Map(entities.map((entity) => [entity.id, entity]));
  const archivedEntityIds = input.archivedEntityIds ?? new Set<string>();
  const archivedOnlyImageIds = input.archivedOnlyImageIds ?? new Set<string>();
  const existingRisuUrls = input.existingRisuUrls ?? new Map<string, string | null>();
  const visuals = input.visuals;

  const truthVisibleSet = input.visibility
    ? buildEffectiveTruthVisibleSet(input.visibility)
    : new Set<string>();

  // Map imageId -> active entities referencing it via assetAliases or illustration refs
  const entityAliasesByImage = new Map<
    string,
    { entity: NativeVisualEntityLike; alias: string }[]
  >();
  const illustrationEntityByImage = new Map<string, Set<string>>();
  for (const entity of entities) {
    for (const entry of entity.projection.storyUi?.assetAliases ?? []) {
      const alias = entry.alias.trim();
      if (!alias) continue;
      const list = entityAliasesByImage.get(entry.imageId) ?? [];
      list.push({ entity, alias });
      entityAliasesByImage.set(entry.imageId, list);
    }
    const ill = entity.projection.illustration;
    if (ill?.referenceImageId) {
      const set = illustrationEntityByImage.get(ill.referenceImageId) ?? new Set<string>();
      set.add(entity.id);
      illustrationEntityByImage.set(ill.referenceImageId, set);
    }
    for (const outfit of ill?.outfits ?? []) {
      if (outfit.referenceImageId) {
        const set = illustrationEntityByImage.get(outfit.referenceImageId) ?? new Set<string>();
        set.add(entity.id);
        illustrationEntityByImage.set(outfit.referenceImageId, set);
      }
    }
  }

  // Build entity lookup index
  const indexedEntitiesById = new Map<string, IndexedEntity>();
  const entityLookup = new Map<string, IndexedEntity | null>();
  const sameEntity = (a: IndexedEntity, b: IndexedEntity) => a.id === b.id;

  for (const entity of entities) {
    const { outfitKeyByAlias, knownOutfitKeys, activeOutfitKey } = buildOutfitLookup(entity);
    const indexed: IndexedEntity = {
      id: entity.id,
      slug: entity.slug,
      slugKey: normalizeToken(entity.slug),
      kind: entity.kind,
      name: entity.name,
      aliases: entity.aliases,
      ...(activeOutfitKey ? { activeOutfitKey } : {}),
      outfitKeyByAlias,
      knownOutfitKeys,
      standingItems: [],
      allItems: [],
    };
    indexedEntitiesById.set(entity.id, indexed);
    putUnique(entityLookup, indexed.slugKey, indexed, sameEntity);
    putUnique(entityLookup, normalizeToken(entity.name), indexed, sameEntity);
    for (const alias of entity.aliases) {
      putUnique(entityLookup, normalizeToken(alias), indexed, sameEntity);
    }
  }

  // Pass 1: Visibility Gate FIRST — only passing images enter catalog, aliases, search, fallback, and allowed URLs.
  const passingRecords: {
    image: PackageImage;
    url: string;
    assetMeta?: NativeVisualAsset;
    role: NativeVisualRole;
    use: NativeVisualUse;
    ownerEntity?: NativeVisualEntityLike;
    entityAliasEntries: { entity: NativeVisualEntityLike; alias: string }[];
    outfitId?: string;
    expression?: string;
  }[] = [];

  for (const image of input.images) {
    const url = `/api/package-image-blobs/${image.blobHash}`;
    if (!SAFE_PACKAGE_BLOB_URL_RE.test(url)) continue;

    const assetMeta = visualAssetForImage(visuals, image.id);

    if (audience !== 'studio') {
      // 1. Profile-only exclusion
      if (image.allowedUse === 'profile') continue;
      // 2. Archived-entity-only exclusion
      if (archivedOnlyImageIds.has(image.id)) continue;
      if (assetMeta?.entityId && archivedEntityIds.has(assetMeta.entityId)) continue;
      if (assetMeta?.locationId && archivedEntityIds.has(assetMeta.locationId)) continue;
      // 3. Explicit hidden use exclusion
      if (assetMeta?.use === 'hidden') continue;
      // 4. VisibilityRule gate (fail-closed)
      if (assetMeta?.visibility && assetMeta.visibility.kind !== 'public') {
        if (!input.visibility) continue;
        if (
          !isVisibilityRuleAllowed(assetMeta.visibility, input.visibility.scope, truthVisibleSet)
        ) {
          continue;
        }
      }
    }

    const entityAliasEntries = entityAliasesByImage.get(image.id) ?? [];
    if (!includeDefaultAliases && entityAliasEntries.length === 0 && !assetMeta?.aliases?.length) {
      continue;
    }
    let ownerEntity: NativeVisualEntityLike | undefined;
    if (assetMeta?.entityId) {
      ownerEntity = entitiesByIdRaw.get(assetMeta.entityId);
    } else if (assetMeta?.locationId) {
      ownerEntity = entitiesByIdRaw.get(assetMeta.locationId);
    } else {
      const distinctAliasEntities = [
        ...new Set(entityAliasEntries.map((entry) => entry.entity.id)),
      ];
      if (distinctAliasEntities.length === 1) {
        ownerEntity = entitiesByIdRaw.get(distinctAliasEntities[0]!);
      } else {
        const illOwners = illustrationEntityByImage.get(image.id);
        if (illOwners && illOwners.size === 1) {
          ownerEntity = entitiesByIdRaw.get([...illOwners][0]!);
        }
      }
    }

    const role = inferNativeVisualRole({
      image,
      explicitAsset: assetMeta,
      entities,
      portraitImageId: input.portraitImageId,
    });
    const use: NativeVisualUse = assetMeta?.use ?? (role === 'cg' ? 'explicit' : 'cue');

    const indexedOwner = ownerEntity ? indexedEntitiesById.get(ownerEntity.id) : undefined;
    const { outfitId, expression } = inferOutfitAndExpression({
      image,
      role,
      explicitAsset: assetMeta,
      entity: ownerEntity,
      entityAliasesForImage: [
        ...(assetMeta?.aliases ?? []),
        ...entityAliasEntries.map((entry) => entry.alias),
      ],
      outfitKeyByAlias: indexedOwner?.outfitKeyByAlias ?? new Map(),
    });

    if (indexedOwner && outfitId) {
      const mutableKnown = indexedOwner.knownOutfitKeys as Set<string>;
      const mutableLookup = indexedOwner.outfitKeyByAlias as Map<string, string>;
      mutableKnown.add(outfitId);
      if (!mutableLookup.has(outfitId)) mutableLookup.set(outfitId, outfitId);
      const synonymCanonical = OUTFIT_SYNONYM_BY_TERM.get(outfitId);
      if (synonymCanonical) {
        for (const term of OUTFIT_SYNONYMS[synonymCanonical] ?? []) {
          const termKey = normalizeToken(term);
          if (termKey && !mutableLookup.has(termKey)) mutableLookup.set(termKey, outfitId);
        }
      }
    }

    passingRecords.push({
      image,
      url,
      assetMeta,
      role,
      use,
      ownerEntity,
      entityAliasEntries,
      outfitId,
      expression,
    });
  }

  // Pass 2: Register explicit aliases, normalized aliases, work default aliases, and urlMap
  const items: NativeVisualCatalogItem[] = [];
  const itemsById = new Map<string, NativeVisualCatalogItem>();
  const urlMap = new Map<string, string | null>();
  const exactAliasMap = new Map<string, NativeVisualCatalogItem | null>();
  const normalizedAliasMap = new Map<string, NativeVisualCatalogItem | null>();
  const flatNormalizedAliasMap = new Map<string, NativeVisualCatalogItem | null>();
  const defaultIdMap = new Map<string, NativeVisualCatalogItem | null>();
  const defaultTitleMap = new Map<string, NativeVisualCatalogItem | null>();
  const allowedUrlSet = new Set<string>();
  const sameItem = (a: NativeVisualCatalogItem, b: NativeVisualCatalogItem) =>
    a.imageId === b.imageId || a.url === b.url;

  const putUrl = (key: string, url: string) => {
    if (!key || FORBIDDEN_KEYS.has(key)) return;
    const prev = urlMap.get(key);
    urlMap.set(key, prev === undefined || prev === url ? url : null);
  };

  // First instantiate items (canonicalAlias finalized right after alias maps are built)
  for (const rec of passingRecords) {
    const explicitAliases = [
      ...new Set([
        ...(rec.assetMeta?.aliases ?? []),
        ...rec.entityAliasEntries.map((entry) => entry.alias),
      ]),
    ];
    const item: NativeVisualCatalogItem = {
      imageId: rec.image.id,
      blobHash: rec.image.blobHash,
      url: rec.url,
      title: rec.image.title,
      description: rec.image.description,
      role: rec.role,
      use: rec.use,
      ...(rec.ownerEntity
        ? { entityId: rec.ownerEntity.id, entitySlug: rec.ownerEntity.slug }
        : {}),
      ...(rec.assetMeta?.locationId ? { locationId: rec.assetMeta.locationId } : {}),
      ...(rec.outfitId ? { outfitId: rec.outfitId } : {}),
      ...(rec.expression ? { expression: rec.expression } : {}),
      ...(rec.assetMeta?.event ? { event: rec.assetMeta.event } : {}),
      aliases: explicitAliases,
      tags: rec.assetMeta?.tags ?? [],
      ...(rec.assetMeta?.framing ? { framing: rec.assetMeta.framing } : {}),
      alt: rec.assetMeta?.alt || rec.image.title || rec.image.id,
      canonicalAlias: rec.image.id,
      explicitlyAliased: explicitAliases.length > 0,
    };
    items.push(item);
    itemsById.set(item.imageId, item);
    allowedUrlSet.add(item.url);

    // Attach to indexed entity
    if (rec.ownerEntity) {
      const indexed = indexedEntitiesById.get(rec.ownerEntity.id);
      if (indexed) {
        indexed.allItems.push(item);
        if (STANDING_ROLES.has(item.role)) indexed.standingItems.push(item);
      }
    }
    // Also attach to any other entity that explicitly aliases this item
    for (const entry of rec.entityAliasEntries) {
      const indexed = indexedEntitiesById.get(entry.entity.id);
      if (indexed && !indexed.allItems.includes(item)) {
        indexed.allItems.push(item);
        if (STANDING_ROLES.has(item.role)) indexed.standingItems.push(item);
      }
    }

    // Register explicit entity assetAliases
    for (const entry of rec.entityAliasEntries) {
      const shortKey = entry.alias.trim().toLowerCase();
      if (!shortKey || FORBIDDEN_KEYS.has(shortKey)) continue;
      const namespacedKey = `${entry.entity.slug.toLowerCase()}/${shortKey}`;

      putUrl(namespacedKey, item.url);
      putUnique(exactAliasMap, namespacedKey, item, sameItem);
      const normNs = normalizeNativeVisualKey(namespacedKey);
      if (normNs) {
        putUnique(normalizedAliasMap, normNs, item, sameItem);
        putUnique(flatNormalizedAliasMap, flattenNormalizedKey(normNs), item, sameItem);
      }

      if (!existingRisuUrls.has(shortKey)) {
        putUrl(shortKey, item.url);
        putUnique(exactAliasMap, shortKey, item, sameItem);
        const normShort = normalizeNativeVisualKey(shortKey);
        if (normShort) {
          putUnique(normalizedAliasMap, normShort, item, sameItem);
          putUnique(flatNormalizedAliasMap, flattenNormalizedKey(normShort), item, sameItem);
        }
      }
    }

    // Register explicit visuals.assets[id].aliases
    for (const rawAlias of rec.assetMeta?.aliases ?? []) {
      const shortKey = rawAlias.trim().toLowerCase();
      if (!shortKey || FORBIDDEN_KEYS.has(shortKey)) continue;
      if (rec.ownerEntity) {
        const namespacedKey = `${rec.ownerEntity.slug.toLowerCase()}/${shortKey}`;
        putUrl(namespacedKey, item.url);
        putUnique(exactAliasMap, namespacedKey, item, sameItem);
        const normNs = normalizeNativeVisualKey(namespacedKey);
        if (normNs) {
          putUnique(normalizedAliasMap, normNs, item, sameItem);
          putUnique(flatNormalizedAliasMap, flattenNormalizedKey(normNs), item, sameItem);
        }
      }
      if (!existingRisuUrls.has(shortKey)) {
        putUrl(shortKey, item.url);
        putUnique(exactAliasMap, shortKey, item, sameItem);
        const normShort = normalizeNativeVisualKey(shortKey);
        if (normShort) {
          putUnique(normalizedAliasMap, normShort, item, sameItem);
          putUnique(flatNormalizedAliasMap, flattenNormalizedKey(normShort), item, sameItem);
        }
      }
    }
  }

  // Pass 3: Register Work Default Aliases (image.id & work/<id> & unambiguous title)
  // NEVER overwrite existing Risu aliases or explicit entity aliases!
  // Only enabled for Native Works (legacy RisuAI cards project explicit entity assetAliases only).
  if (includeDefaultAliases) {
    for (const item of items) {
      const idLower = item.imageId.trim().toLowerCase();
      const workQualified = `work/${idLower}`;
      putUnique(defaultIdMap, workQualified, item, sameItem);
      const normWorkQualified = normalizeNativeVisualKey(workQualified);
      if (normWorkQualified) putUnique(defaultIdMap, normWorkQualified, item, sameItem);
      if (!urlMap.has(workQualified)) urlMap.set(workQualified, item.url);

      if (!existingRisuUrls.has(idLower)) {
        putUnique(defaultIdMap, idLower, item, sameItem);
        const normId = normalizeNativeVisualKey(idLower);
        if (normId) putUnique(defaultIdMap, normId, item, sameItem);
        if (!urlMap.has(idLower)) {
          urlMap.set(idLower, item.url);
        }
      }

      const titleNorm = normalizeNativeVisualKey(item.title);
      if (
        titleNorm &&
        titleNorm !== normalizeNativeVisualKey(idLower) &&
        !existingRisuUrls.has(titleNorm)
      ) {
        putUnique(defaultTitleMap, titleNorm, item, sameItem);
      }
    }
  }

  // Pass 4: Determine canonicalAlias for each item (guaranteed resolvable!)
  for (let i = 0; i < passingRecords.length; i++) {
    const rec = passingRecords[i]!;
    const item = items[i]!;
    let chosen: string | undefined;

    for (const entry of rec.entityAliasEntries) {
      const shortKey = entry.alias.trim().toLowerCase();
      const namespacedKey = `${entry.entity.slug.toLowerCase()}/${shortKey}`;
      if (!existingRisuUrls.has(shortKey) && urlMap.get(shortKey) === item.url) {
        chosen = shortKey;
        break;
      }
      if (urlMap.get(namespacedKey) === item.url) {
        chosen = namespacedKey;
        break;
      }
    }
    if (!chosen) {
      for (const rawAlias of rec.assetMeta?.aliases ?? []) {
        const shortKey = rawAlias.trim().toLowerCase();
        if (!existingRisuUrls.has(shortKey) && urlMap.get(shortKey) === item.url) {
          chosen = shortKey;
          break;
        }
        if (rec.ownerEntity) {
          const namespacedKey = `${rec.ownerEntity.slug.toLowerCase()}/${shortKey}`;
          if (urlMap.get(namespacedKey) === item.url) {
            chosen = namespacedKey;
            break;
          }
        }
      }
    }
    if (!chosen && includeDefaultAliases) {
      const idLower = item.imageId.trim().toLowerCase();
      if (!existingRisuUrls.has(idLower) && urlMap.get(idLower) === item.url) {
        chosen = item.imageId;
      } else {
        chosen = `work/${item.imageId}`;
      }
    }
    item.canonicalAlias = chosen ?? '';
  }

  // Build custom expression aliases map (author-defined expressionAliases take priority!)
  const customExpressionGroupsByTerm = new Map<string, string[]>();
  if (visuals?.expressionAliases) {
    for (const [canonicalExpr, synonyms] of Object.entries(visuals.expressionAliases)) {
      const canonicalKey = normalizeToken(canonicalExpr);
      if (!canonicalKey) continue;
      const addTerm = (term: string) => {
        const list = customExpressionGroupsByTerm.get(term) ?? [];
        if (!list.includes(canonicalKey)) list.push(canonicalKey);
        customExpressionGroupsByTerm.set(term, list);
      };
      addTerm(canonicalKey);
      for (const syn of synonyms) {
        const synKey = normalizeToken(syn);
        if (synKey) addTerm(synKey);
      }
    }
  }

  return {
    items,
    itemsById,
    urlMap,
    allowedUrls: [...allowedUrlSet],
    exactAliasMap,
    normalizedAliasMap,
    flatNormalizedAliasMap,
    defaultIdMap,
    defaultTitleMap,
    entityLookup,
    entitiesById: indexedEntitiesById,
    expressionGroupByTerm: BUILTIN_EXPRESSION_GROUP_BY_TERM,
    customExpressionGroupsByTerm,
  };
}

export function canonicalNativeVisualTag(
  catalog: NativeVisualCatalog,
  imageId: string
): string | null {
  const item = catalog.itemsById.get(imageId);
  if (!item) return null;
  return `{{img::${item.canonicalAlias}}}`;
}

function makeResolved(
  item: NativeVisualCatalogItem,
  step: NativeVisualResolutionStep,
  matchedAlias: string,
  rawCue: string
): ResolvedNativeVisualCue {
  return {
    item,
    url: item.url,
    role: item.role,
    step,
    matchedAlias,
    rawCue,
  };
}

function matchEntityPrefix(
  catalog: NativeVisualCatalog,
  normalizedSlash: string
): { entity: IndexedEntity; restTokens: string[]; restSlash: string } | null {
  // Case A: Explicit slash delimiter (`하나/웃음`, `하나/메이드/웃음`, `동아리방/밤`)
  if (normalizedSlash.includes('/')) {
    const parts = normalizedSlash.split('/').filter(Boolean);
    if (parts.length >= 2) {
      const headKey = normalizeToken(parts[0]!);
      if (catalog.entityLookup.has(headKey)) {
        const entity = catalog.entityLookup.get(headKey);
        if (!entity) return null; // Ambiguous entity alias -> never guess
        const restSlash = parts.slice(1).join('/');
        const restTokens = parts
          .slice(1)
          .flatMap((part) => part.split('_'))
          .filter(Boolean);
        if (restTokens.length > 0) return { entity, restTokens, restSlash };
      }
    }
    return null;
  }

  // Case B: Flat underscore-delimited (`leehana_maid_smirk`, `Hinano_Kitchen_smile`, `하나_웃음`)
  const tokens = normalizedSlash.split('_').filter(Boolean);
  if (tokens.length < 2) return null;
  // Match longest entity prefix first (e.g. `fujimiya_hinano_smile` before `fujimiya`)
  for (let prefixLen = tokens.length - 1; prefixLen >= 1; prefixLen--) {
    const prefixKey = tokens.slice(0, prefixLen).join('_');
    if (catalog.entityLookup.has(prefixKey)) {
      const entity = catalog.entityLookup.get(prefixKey);
      if (!entity) return null; // Ambiguous entity alias -> never guess
      const restTokens = tokens.slice(prefixLen);
      return { entity, restTokens, restSlash: restTokens.join('_') };
    }
  }
  return null;
}

function resolveTargetOutfitBucket(
  entity: IndexedEntity,
  requestedOutfitRaw: string | undefined,
  options?: ResolveNativeVisualCueOptions
): { items: NativeVisualCatalogItem[]; outfitLocked: boolean } {
  const standing = entity.standingItems;
  if (standing.length === 0) return { items: [], outfitLocked: Boolean(requestedOutfitRaw) };

  // 1. Explicit outfit requested in cue -> STRICT same-outfit boundary (NEVER change outfit!)
  if (requestedOutfitRaw) {
    const outfitNorm = normalizeToken(requestedOutfitRaw);
    const mappedOutfit =
      entity.outfitKeyByAlias.get(outfitNorm) ??
      (OUTFIT_SYNONYM_BY_TERM.has(outfitNorm)
        ? entity.outfitKeyByAlias.get(OUTFIT_SYNONYM_BY_TERM.get(outfitNorm)!)
        : undefined) ??
      outfitNorm;
    const matched = standing.filter(
      (item) => item.outfitId && normalizeToken(item.outfitId) === mappedOutfit
    );
    return { items: matched, outfitLocked: true };
  }

  // 2. Active outfit supplied by caller for this entity -> STRICT same-outfit boundary
  const activeFromCaller = options?.activeOutfitByEntityId?.[entity.id];
  if (activeFromCaller) {
    const activeNorm = normalizeToken(activeFromCaller);
    const mapped = entity.outfitKeyByAlias.get(activeNorm) ?? activeNorm;
    const matched = standing.filter(
      (item) => item.outfitId && normalizeToken(item.outfitId) === mapped
    );
    if (matched.length > 0) return { items: matched, outfitLocked: true };
    const baseItems = standing.filter((item) => !item.outfitId);
    if (baseItems.length > 0 && standing.every((item) => !item.outfitId)) {
      return { items: baseItems, outfitLocked: false };
    }
    return { items: [], outfitLocked: true };
  }

  // 3. Automatic outfit resolution (no explicit outfit in cue & no caller-tracked outfit):
  // Exclude `use: 'explicit'` and `use: 'hidden'` items so explicit costumes (e.g. cosplay) never auto-trigger.
  const autoStanding = standing.filter((item) => item.use !== 'explicit' && item.use !== 'hidden');
  if (autoStanding.length === 0) return { items: [], outfitLocked: false };

  const distinctOutfits = new Set(
    autoStanding.map((item) => item.outfitId).filter((id): id is string => Boolean(id))
  );
  if (distinctOutfits.size === 0) {
    return { items: autoStanding, outfitLocked: false };
  }
  // 4. Only 1 distinct auto-eligible outfit exists for this entity -> unambiguous!
  if (distinctOutfits.size === 1) {
    const onlyOutfit = [...distinctOutfits][0]!;
    return {
      items: autoStanding.filter((item) => item.outfitId === onlyOutfit),
      outfitLocked: true,
    };
  }
  // 5. Multiple auto-eligible outfits exist: use entity's activeOutfitKey if set, else base items if present; NEVER guess across outfits!
  if (entity.activeOutfitKey) {
    const matched = autoStanding.filter(
      (item) => item.outfitId && normalizeToken(item.outfitId) === entity.activeOutfitKey
    );
    if (matched.length > 0) return { items: matched, outfitLocked: true };
  }
  const baseOnly = autoStanding.filter((item) => !item.outfitId);
  return { items: baseOnly, outfitLocked: false };
}

function findItemByExpressionKeys(
  candidates: readonly NativeVisualCatalogItem[],
  keys: ReadonlySet<string>
): NativeVisualCatalogItem | undefined {
  for (const item of candidates) {
    if (item.expression && keys.has(normalizeToken(item.expression))) {
      return item;
    }
  }
  return undefined;
}

export function resolveNativeVisualCue(
  catalog: NativeVisualCatalog,
  rawCue: string,
  options?: ResolveNativeVisualCueOptions
): ResolvedNativeVisualCue | null {
  if (catalog.items.length === 0) return null;
  const trimmed = rawCue.trim();
  if (!trimmed || /[\r\n{}]/u.test(trimmed)) return null;

  const exactLower = trimmed.toLowerCase();
  if (FORBIDDEN_KEYS.has(exactLower)) return null;

  // Step 1: Exact alias match
  if (catalog.exactAliasMap.has(exactLower)) {
    const hit = catalog.exactAliasMap.get(exactLower);
    return hit ? makeResolved(hit, 'exact', exactLower, rawCue) : null;
  }

  // Step 2: Safe normalization (NFKC, lowercase, separators, image extensions)
  const normSlash = normalizeNativeVisualKey(trimmed);
  if (!normSlash || FORBIDDEN_KEYS.has(normSlash)) return null;
  if (catalog.normalizedAliasMap.has(normSlash)) {
    const hit = catalog.normalizedAliasMap.get(normSlash);
    return hit ? makeResolved(hit, 'normalized', normSlash, rawCue) : null;
  }
  const normFlat = flattenNormalizedKey(normSlash);
  if (catalog.flatNormalizedAliasMap.has(normFlat)) {
    const hit = catalog.flatNormalizedAliasMap.get(normFlat);
    return hit ? makeResolved(hit, 'normalized', normFlat, rawCue) : null;
  }

  // Step 3: Work default alias (image.id / work/<id> / unambiguous title)
  if (catalog.defaultIdMap.has(exactLower)) {
    const hit = catalog.defaultIdMap.get(exactLower);
    return hit ? makeResolved(hit, 'default-id', exactLower, rawCue) : null;
  }
  if (catalog.defaultIdMap.has(normSlash)) {
    const hit = catalog.defaultIdMap.get(normSlash);
    return hit ? makeResolved(hit, 'default-id', normSlash, rawCue) : null;
  }
  if (catalog.defaultIdMap.has(normFlat)) {
    const hit = catalog.defaultIdMap.get(normFlat);
    return hit ? makeResolved(hit, 'default-id', normFlat, rawCue) : null;
  }
  if (catalog.defaultTitleMap.has(normSlash)) {
    const hit = catalog.defaultTitleMap.get(normSlash);
    return hit ? makeResolved(hit, 'default-id', normSlash, rawCue) : null;
  }

  // Non-standing explicit prefixes (CG, BG, SD, icon, prop) NEVER fall through to Steps 4-6 fuzzy fallback
  if (NON_STANDING_PREFIX_RE.test(normSlash)) return null;

  // Step 4: Entity name / alias -> slug substitution
  const parsed = matchEntityPrefix(catalog, normSlash);
  if (!parsed) return null;
  const { entity, restTokens, restSlash } = parsed;

  // Try direct slug-substituted lookup against exact / normalized / defaultId maps
  const substitutedSlash = `${entity.slugKey}/${restSlash}`;
  const substitutedFlat = `${entity.slugKey}_${restTokens.join('_')}`;
  const directCandidate =
    catalog.exactAliasMap.get(substitutedSlash) ??
    catalog.normalizedAliasMap.get(substitutedSlash) ??
    catalog.flatNormalizedAliasMap.get(substitutedFlat) ??
    catalog.defaultIdMap.get(substitutedFlat) ??
    null;
  if (directCandidate) {
    return makeResolved(directCandidate, 'entity-alias', substitutedSlash, rawCue);
  }
  // If explicitly marked ambiguous (null in exact/normalized maps), do not guess
  if (
    catalog.exactAliasMap.get(substitutedSlash) === null ||
    catalog.normalizedAliasMap.get(substitutedSlash) === null
  ) {
    return null;
  }

  // Non-character entities (locations, items, etc.) only allow exact/tag matches — NO fuzzy fallback!
  if (entity.kind !== 'character') {
    const restKey = normalizeToken(restTokens.join('_'));
    const exactEntityAsset = entity.allItems.find(
      (item) =>
        item.aliases.some((a) => normalizeToken(a) === restKey) ||
        item.tags.some((t) => normalizeToken(t) === restKey)
    );
    return exactEntityAsset
      ? makeResolved(exactEntityAsset, 'entity-alias', substitutedSlash, rawCue)
      : null;
  }

  // Guard: if the remainder explicitly requests a CG/event/BG/SD/icon/prop, NEVER fall back to standing!
  if (NON_STANDING_PREFIX_RE.test(restSlash)) return null;

  // Split character restTokens into (requestedOutfit?, requestedExpression)
  let requestedOutfit: string | undefined;
  let requestedExpression: string;
  if (restTokens.length >= 2) {
    const fullExprKey = restTokens.join('_');
    const first = restTokens[0]!;
    const matchesFullExpression =
      catalog.customExpressionGroupsByTerm.has(fullExprKey) ||
      entity.standingItems.some(
        (item) => item.expression && normalizeToken(item.expression) === fullExprKey
      );
    const knownOutfit =
      entity.outfitKeyByAlias.has(first) ||
      OUTFIT_SYNONYM_BY_TERM.has(first) ||
      (entity.knownOutfitKeys.size > 0 && !catalog.expressionGroupByTerm.has(first));
    if (knownOutfit && !matchesFullExpression) {
      requestedOutfit = first;
      requestedExpression = restTokens.slice(1).join('_');
    } else {
      requestedExpression = fullExprKey;
    }
  } else {
    requestedExpression = restTokens[0]!;
  }

  const exprKey = normalizeToken(requestedExpression);
  if (!exprKey) return null;

  // Strictly resolve target outfit bucket (same character + same outfit ONLY, standing/portrait ONLY!)
  const { items: bucket } = resolveTargetOutfitBucket(entity, requestedOutfit, options);
  if (bucket.length === 0) return null;

  // Step 4b: Exact expression match within same entity + same outfit
  const exactExprItem = findItemByExpressionKeys(bucket, new Set([exprKey]));
  if (exactExprItem) {
    return makeResolved(exactExprItem, 'entity-alias', exactExprItem.canonicalAlias, rawCue);
  }

  // Step 5: Same-entity + same-outfit expression synonym / emotion family match
  // 5a) Author-defined expressionAliases take highest priority
  const customTargets = catalog.customExpressionGroupsByTerm.get(exprKey);
  if (customTargets?.length) {
    const customSet = new Set(customTargets);
    for (const target of customTargets) {
      for (const [term, groups] of catalog.customExpressionGroupsByTerm) {
        if (groups.includes(target)) customSet.add(term);
      }
    }
    const customMatch = findItemByExpressionKeys(bucket, customSet);
    if (customMatch) {
      return makeResolved(customMatch, 'expression-synonym', customMatch.canonicalAlias, rawCue);
    }
  }

  // 5b) Built-in Ko/En canonical expression group (exact same emotion)
  const builtinGroup = catalog.expressionGroupByTerm.get(exprKey);
  if (builtinGroup) {
    const groupTerms = new Set(
      (BUILTIN_EXPRESSION_GROUPS[builtinGroup] ?? [builtinGroup]).map(normalizeToken)
    );
    groupTerms.add(normalizeToken(builtinGroup));
    const groupMatch = findItemByExpressionKeys(bucket, groupTerms);
    if (groupMatch) {
      return makeResolved(groupMatch, 'expression-synonym', groupMatch.canonicalAlias, rawCue);
    }

    // Also match any item whose expression belongs to the same canonical group
    const byGroup = bucket.find(
      (item) =>
        item.expression &&
        catalog.expressionGroupByTerm.get(normalizeToken(item.expression)) === builtinGroup
    );
    if (byGroup) {
      return makeResolved(byGroup, 'expression-synonym', byGroup.canonicalAlias, rawCue);
    }

    // 5c) Safe same-valence family bridge (NEVER opposite emotions!)
    const bridges = SAFE_EXPRESSION_FAMILY_BRIDGES[builtinGroup];
    if (bridges) {
      for (const bridgeGroup of bridges) {
        const bridgeMatch = bucket.find(
          (item) =>
            item.expression &&
            catalog.expressionGroupByTerm.get(normalizeToken(item.expression)) === bridgeGroup
        );
        if (bridgeMatch) {
          return makeResolved(
            bridgeMatch,
            'expression-synonym',
            bridgeMatch.canonicalAlias,
            rawCue
          );
        }
      }
    }
  }

  // Step 6: Same-entity + same-outfit `default` expression (standing/portrait ONLY; NEVER CG/BG!)
  const defaultTerms = new Set(BUILTIN_EXPRESSION_GROUPS.default.map(normalizeToken));
  const defaultMatch = findItemByExpressionKeys(bucket, defaultTerms);
  if (defaultMatch) {
    return makeResolved(defaultMatch, 'outfit-default', defaultMatch.canonicalAlias, rawCue);
  }

  // Step 7: No safe resolution
  return null;
}
