import {
  NATIVE_VISUAL_ATMOSPHERES,
  NATIVE_VISUAL_DENSITIES,
  NATIVE_VISUAL_ROLES,
  NATIVE_VISUAL_USES,
  NATIVE_VISUAL_PRESET_MODES,
  type NativeVisualAssetFraming,
  type NativeVisualAsset,
  type NativeVisualPresetActor,
  type NativeVisualPreset,
  type NativeVisualVariant,
  type NativeVisualDefinition,
  type NativeOpening,
  type NativeWork,
  NATIVE_WORK_MAX_IMAGES,
  NATIVE_VISUAL_GUIDE_MAX_CHARS,
  NATIVE_VISUAL_MAX_VARIANTS,
  NATIVE_VISUAL_MAX_PRESETS,
  NATIVE_VISUAL_MAX_PRESET_ACTORS,
  NATIVE_VISUAL_MAX_EXPRESSION_ALIAS_GROUPS,
  NATIVE_VISUAL_MAX_EXPRESSION_ALIASES_PER_GROUP,
  NATIVE_VISUAL_MAX_ASSET_ALIASES,
  NATIVE_VISUAL_MAX_ASSET_TAGS,
  NATIVE_VISUAL_FRAMING_SCALE_MIN,
  NATIVE_VISUAL_FRAMING_SCALE_MAX,
} from './native-work-model.js';
import {
  FORBIDDEN_IDS,
  fail,
  plainRecord,
  plainObject,
  validId,
  trimmedText,
  uniqueTagList,
  choice,
  numberInRange,
  workVisibility,
} from './native-work-validation.js';
import { validatePackageImages, type PackageImage } from './package-images.js';
import { validateNativeReaderPresentation } from './native-work-presentation.js';

// Standalone rules use an ID set. A whole work already indexes the images for its covers.
type ImageIndex = Pick<ReadonlySet<string>, 'has'>;

function validateVisualAsset(value: unknown): NativeVisualAsset {
  const raw = plainObject(
    value,
    [
      'role',
      'entityId',
      'locationId',
      'outfitId',
      'expression',
      'event',
      'aliases',
      'tags',
      'use',
      'visibility',
      'framing',
      'alt',
    ],
    'NATIVE_WORK_VISUAL_ASSET_FIELDS'
  );
  const out: NativeVisualAsset = {
    role: choice(raw.role, NATIVE_VISUAL_ROLES, 'NATIVE_WORK_VISUAL_ASSET_ROLE'),
  };
  if (raw.entityId !== undefined) {
    out.entityId = validId(raw.entityId, 'NATIVE_WORK_VISUAL_ASSET_ENTITY_ID');
  }
  if (raw.locationId !== undefined) {
    out.locationId = validId(raw.locationId, 'NATIVE_WORK_VISUAL_ASSET_LOCATION_ID');
  }
  if (raw.outfitId !== undefined) {
    out.outfitId = validId(raw.outfitId, 'NATIVE_WORK_VISUAL_ASSET_OUTFIT_ID');
  }
  if (raw.expression !== undefined) {
    out.expression = trimmedText(raw.expression, 80, 'NATIVE_WORK_VISUAL_ASSET_EXPRESSION');
  }
  if (raw.event !== undefined) {
    out.event = trimmedText(raw.event, 120, 'NATIVE_WORK_VISUAL_ASSET_EVENT');
  }
  if (raw.aliases !== undefined) {
    const aliases = uniqueTagList(
      raw.aliases,
      NATIVE_VISUAL_MAX_ASSET_ALIASES,
      'NATIVE_WORK_VISUAL_ASSET_ALIASES',
      120
    );
    if (aliases.length > 0) out.aliases = aliases;
  }
  if (raw.tags !== undefined) {
    const tags = uniqueTagList(
      raw.tags,
      NATIVE_VISUAL_MAX_ASSET_TAGS,
      'NATIVE_WORK_VISUAL_ASSET_TAGS',
      80
    );
    if (tags.length > 0) out.tags = tags;
  }
  if (raw.use !== undefined) {
    out.use = choice(raw.use, NATIVE_VISUAL_USES, 'NATIVE_WORK_VISUAL_ASSET_USE');
  }
  if (raw.visibility !== undefined) {
    out.visibility = workVisibility(raw.visibility, 'NATIVE_WORK_VISUAL_ASSET_VISIBILITY');
  }
  if (raw.framing !== undefined) {
    const rawFraming = plainObject(
      raw.framing,
      ['focalX', 'focalY', 'scale'],
      'NATIVE_WORK_VISUAL_ASSET_FRAMING'
    );
    const framing: NativeVisualAssetFraming = {};
    for (const key of ['focalX', 'focalY'] as const) {
      if (rawFraming[key] !== undefined) {
        framing[key] = numberInRange(rawFraming[key], 0, 1, 'NATIVE_WORK_VISUAL_ASSET_FRAMING');
      }
    }
    if (rawFraming.scale !== undefined) {
      framing.scale = numberInRange(
        rawFraming.scale,
        NATIVE_VISUAL_FRAMING_SCALE_MIN,
        NATIVE_VISUAL_FRAMING_SCALE_MAX,
        'NATIVE_WORK_VISUAL_ASSET_FRAMING'
      );
    }
    if (Object.keys(framing).length > 0) out.framing = framing;
  }
  if (raw.alt !== undefined) {
    out.alt = trimmedText(raw.alt, 300, 'NATIVE_WORK_VISUAL_ASSET_ALT');
  }
  return out;
}

function validateVisualPreset(value: unknown, imageIds: ImageIndex): NativeVisualPreset {
  const raw = plainObject(
    value,
    ['mode', 'backdropImageId', 'actors', 'focusEntityId', 'focusIndex', 'atmosphere'],
    'NATIVE_WORK_VISUAL_PRESET_FIELDS'
  );
  const out: NativeVisualPreset = {};
  if (raw.mode !== undefined) {
    out.mode = choice(raw.mode, NATIVE_VISUAL_PRESET_MODES, 'NATIVE_WORK_VISUAL_PRESET_MODE');
  }
  if (raw.backdropImageId !== undefined) {
    const backdropImageId = validId(raw.backdropImageId, 'NATIVE_WORK_VISUAL_PRESET_BACKDROP_ID');
    if (!imageIds.has(backdropImageId)) fail('NATIVE_WORK_VISUAL_PRESET_IMAGE_REFERENCE');
    out.backdropImageId = backdropImageId;
  }
  if (raw.actors !== undefined) {
    if (!Array.isArray(raw.actors) || raw.actors.length > NATIVE_VISUAL_MAX_PRESET_ACTORS) {
      fail('NATIVE_WORK_VISUAL_PRESET_ACTORS');
    }
    const actors: NativeVisualPresetActor[] = raw.actors.map((entry) => {
      const item = plainObject(entry, ['entityId', 'imageId'], 'NATIVE_WORK_VISUAL_PRESET_ACTOR');
      const imageId = validId(item.imageId, 'NATIVE_WORK_VISUAL_PRESET_ACTOR_IMAGE_ID');
      if (!imageIds.has(imageId)) fail('NATIVE_WORK_VISUAL_PRESET_IMAGE_REFERENCE');
      const entityId =
        item.entityId !== undefined
          ? validId(item.entityId, 'NATIVE_WORK_VISUAL_PRESET_ACTOR_ENTITY_ID')
          : undefined;
      return {
        ...(entityId !== undefined ? { entityId } : {}),
        imageId,
      };
    });
    if (actors.length > 0) out.actors = actors;
  }
  if (raw.focusEntityId !== undefined) {
    out.focusEntityId = validId(raw.focusEntityId, 'NATIVE_WORK_VISUAL_PRESET_FOCUS_ENTITY_ID');
  }
  if (raw.focusIndex !== undefined) {
    if (
      typeof raw.focusIndex !== 'number' ||
      !Number.isSafeInteger(raw.focusIndex) ||
      raw.focusIndex < 0 ||
      !out.actors ||
      raw.focusIndex >= out.actors.length
    ) {
      fail('NATIVE_WORK_VISUAL_PRESET_FOCUS_INDEX');
    }
    out.focusIndex = raw.focusIndex;
  }
  if (raw.atmosphere !== undefined) {
    out.atmosphere = choice(
      raw.atmosphere,
      NATIVE_VISUAL_ATMOSPHERES,
      'NATIVE_WORK_VISUAL_PRESET_ATMOSPHERE'
    );
  }
  return out;
}

export function validateNativeVisualDefinition(
  value: unknown,
  imageIds: ImageIndex
): NativeVisualDefinition | undefined {
  const raw = plainObject(
    value,
    ['guideMd', 'defaultDensity', 'assets', 'expressionAliases', 'presets', 'variants'],
    'NATIVE_WORK_VISUALS_FIELDS'
  );
  const out: NativeVisualDefinition = {};
  if (raw.guideMd !== undefined) {
    if (typeof raw.guideMd !== 'string' || raw.guideMd.length > NATIVE_VISUAL_GUIDE_MAX_CHARS) {
      fail('NATIVE_WORK_VISUALS_GUIDE_MD');
    }
    if (raw.guideMd.trim().length > 0) out.guideMd = raw.guideMd;
  }
  if (raw.defaultDensity !== undefined) {
    out.defaultDensity = choice(
      raw.defaultDensity,
      NATIVE_VISUAL_DENSITIES,
      'NATIVE_WORK_VISUALS_DEFAULT_DENSITY'
    );
  }
  if (raw.assets !== undefined) {
    const rawAssets = plainRecord(raw.assets, 'NATIVE_WORK_VISUALS_ASSETS');
    const keys = Reflect.ownKeys(rawAssets);
    if (keys.length > NATIVE_WORK_MAX_IMAGES) fail('NATIVE_WORK_VISUALS_ASSETS_LIMIT');
    const assets: Record<string, NativeVisualAsset> = {};
    for (const key of keys) {
      const imageId = validId(key, 'NATIVE_WORK_VISUALS_ASSET_KEY');
      if (!imageIds.has(imageId)) fail('NATIVE_WORK_VISUAL_ASSET_IMAGE_REFERENCE');
      assets[imageId] = validateVisualAsset(rawAssets[imageId]);
    }
    if (keys.length > 0) out.assets = assets;
  }
  if (raw.expressionAliases !== undefined) {
    const rawAliases = plainRecord(raw.expressionAliases, 'NATIVE_WORK_VISUALS_EXPRESSION_ALIASES');
    const keys = Reflect.ownKeys(rawAliases);
    if (keys.length > NATIVE_VISUAL_MAX_EXPRESSION_ALIAS_GROUPS) {
      fail('NATIVE_WORK_VISUALS_EXPRESSION_ALIASES_LIMIT');
    }
    const expressionAliases: Record<string, string[]> = {};
    for (const key of keys) {
      if (typeof key !== 'string' || FORBIDDEN_IDS.has(key)) {
        fail('NATIVE_WORK_VISUALS_EXPRESSION_ALIAS_KEY');
      }
      const trimmedKey = key.trim();
      if (!trimmedKey || trimmedKey.length > 80 || Object.hasOwn(expressionAliases, trimmedKey)) {
        fail('NATIVE_WORK_VISUALS_EXPRESSION_ALIAS_KEY');
      }
      const synonyms = uniqueTagList(
        rawAliases[key],
        NATIVE_VISUAL_MAX_EXPRESSION_ALIASES_PER_GROUP,
        'NATIVE_WORK_VISUALS_EXPRESSION_ALIAS_VALUES',
        80
      );
      if (synonyms.length > 0) expressionAliases[trimmedKey] = synonyms;
    }
    if (Object.keys(expressionAliases).length > 0) out.expressionAliases = expressionAliases;
  }
  if (raw.presets !== undefined) {
    const rawPresets = plainRecord(raw.presets, 'NATIVE_WORK_VISUALS_PRESETS');
    const keys = Reflect.ownKeys(rawPresets);
    if (keys.length > NATIVE_VISUAL_MAX_PRESETS) fail('NATIVE_WORK_VISUALS_PRESETS_LIMIT');
    const presets: Record<string, NativeVisualPreset> = {};
    for (const key of keys) {
      const presetId = validId(key, 'NATIVE_WORK_VISUALS_PRESET_KEY');
      presets[presetId] = validateVisualPreset(rawPresets[presetId], imageIds);
    }
    if (keys.length > 0) out.presets = presets;
  }
  if (raw.variants !== undefined) {
    if (!Array.isArray(raw.variants) || raw.variants.length > NATIVE_VISUAL_MAX_VARIANTS) {
      fail('NATIVE_WORK_VISUALS_VARIANTS');
    }
    const variants: NativeVisualVariant[] = raw.variants.map((item, idx) => {
      const v = plainObject(
        item,
        ['when', 'reader', 'defaultDensity'],
        'NATIVE_WORK_VISUALS_VARIANT_FIELDS'
      );
      const whenRaw = plainObject(v.when, ['field', 'equals'], 'NATIVE_WORK_VISUALS_VARIANT_WHEN');
      const field = validId(whenRaw.field, 'NATIVE_WORK_VISUALS_VARIANT_FIELD');
      const equals = trimmedText(whenRaw.equals, 200, 'NATIVE_WORK_VISUALS_VARIANT_EQUALS');
      const reader =
        v.reader !== undefined
          ? validateNativeReaderPresentation(v.reader, `visuals.variants[${idx}].reader.colors`)
          : undefined;
      const defaultDensity =
        v.defaultDensity !== undefined
          ? choice(v.defaultDensity, NATIVE_VISUAL_DENSITIES, 'NATIVE_WORK_VISUALS_VARIANT_DENSITY')
          : undefined;
      return {
        when: { field, equals },
        ...(reader ? { reader } : {}),
        ...(defaultDensity !== undefined ? { defaultDensity } : {}),
      };
    });
    if (variants.length > 0) out.variants = variants;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

const PACKAGE_BLOB_HASH_URL_RE = /\/api\/package-image-blobs\/([a-f0-9]{64})/giu;

export function visualAssetForImage(
  visuals: Pick<NativeVisualDefinition, 'assets'> | undefined,
  imageId: string
): NativeVisualAsset | undefined {
  const assets = visuals?.assets;
  return assets && Object.hasOwn(assets, imageId) ? assets[imageId] : undefined;
}

export function isOpeningCoverImageAllowed(
  work: Pick<NativeWork, 'portraitImageId' | 'visuals'>,
  image: Pick<PackageImage, 'id' | 'allowedUse'>
): boolean {
  const assetMeta = visualAssetForImage(work.visuals, image.id);
  if (assetMeta?.visibility && assetMeta.visibility.kind !== 'public') {
    return false;
  }
  if (
    assetMeta?.use === 'hidden' &&
    image.allowedUse !== 'profile' &&
    image.id !== work.portraitImageId
  ) {
    return false;
  }
  return true;
}

export function collectRestrictedVisualBlobHashes(
  images: readonly Pick<PackageImage, 'id' | 'blobHash' | 'allowedUse'>[],
  visuals?: Pick<NativeVisualDefinition, 'assets'>
): Set<string> {
  const unrestrictedHashes = new Set<string>();
  const restrictedHashes = new Set<string>();
  for (const image of images) {
    const hash = image.blobHash.toLowerCase();
    const assetMeta = visualAssetForImage(visuals, image.id);
    const isRestricted =
      image.allowedUse === 'profile' ||
      assetMeta?.use === 'hidden' ||
      Boolean(assetMeta?.visibility && assetMeta.visibility.kind !== 'public');
    if (isRestricted) {
      restrictedHashes.add(hash);
    } else {
      unrestrictedHashes.add(hash);
    }
  }
  for (const hash of unrestrictedHashes) {
    restrictedHashes.delete(hash);
  }
  return restrictedHashes;
}

export function inspectVisualGuide(
  guideMd: string,
  images: readonly Pick<PackageImage, 'id' | 'blobHash' | 'allowedUse'>[],
  visuals?: Pick<NativeVisualDefinition, 'assets'>
): { text: string; blocked: Set<string> } {
  // A normal {{img::...}} cue needs no hash lookup. Validate and render direct URLs by the same rule.
  let restricted: Set<string> | undefined;
  const blocked = new Set<string>();
  const text = guideMd.replace(PACKAGE_BLOB_HASH_URL_RE, (url, rawHash: string) => {
    restricted ??= collectRestrictedVisualBlobHashes(images, visuals);
    const hash = rawHash.toLowerCase();
    if (!restricted.has(hash)) return url;
    blocked.add(hash);
    return '';
  });
  return { text, blocked };
}

export function findRestrictedVisualGuideBlobHashes(
  guideMd: string | undefined,
  images: readonly Pick<PackageImage, 'id' | 'blobHash' | 'allowedUse'>[],
  visuals?: Pick<NativeVisualDefinition, 'assets'>
): string[] {
  return guideMd ? [...inspectVisualGuide(guideMd, images, visuals).blocked] : [];
}

export function validateWorkImages(
  raw: Record<string, unknown>,
  openings: readonly NativeOpening[]
): Pick<NativeWork, 'images' | 'visuals' | 'portraitImageId'> {
  let images: PackageImage[];
  try {
    images = validatePackageImages(raw.images);
  } catch (error) {
    return fail(error instanceof Error ? error.message : 'NATIVE_WORK_IMAGES_INVALID');
  }
  const imagesById = new Map<string, PackageImage>();
  if (
    raw.visuals !== undefined ||
    raw.portraitImageId !== undefined ||
    openings.some((opening) => opening.card?.coverImageId !== undefined)
  ) {
    for (const image of images) imagesById.set(image.id, image);
  }
  const visuals =
    raw.visuals !== undefined ? validateNativeVisualDefinition(raw.visuals, imagesById) : undefined;
  let portraitImageId: string | undefined;
  if (raw.portraitImageId !== undefined) {
    portraitImageId = validId(raw.portraitImageId, 'NATIVE_WORK_PORTRAIT_ID');
    const portrait = imagesById.get(portraitImageId);
    if (!portrait || portrait.allowedUse === 'inline') fail('NATIVE_WORK_PORTRAIT_REFERENCE');
    const visibility = visualAssetForImage(visuals, portraitImageId)?.visibility;
    if (visibility && visibility.kind !== 'public') {
      fail('NATIVE_WORK_PORTRAIT_RESTRICTED');
    }
  }
  if (visuals?.guideMd && inspectVisualGuide(visuals.guideMd, images, visuals).blocked.size) {
    fail('NATIVE_WORK_VISUAL_GUIDE_RESTRICTED_ASSET');
  }
  for (const opening of openings) {
    if (opening.card?.coverImageId !== undefined) {
      const coverImage = imagesById.get(opening.card.coverImageId);
      if (!coverImage) {
        fail('NATIVE_WORK_OPENING_COVER_REFERENCE');
      }
      if (!isOpeningCoverImageAllowed({ portraitImageId, visuals }, coverImage)) {
        fail('NATIVE_WORK_OPENING_COVER_RESTRICTED');
      }
    }
    if (
      opening.visualPresetId !== undefined &&
      (!visuals?.presets || !Object.hasOwn(visuals.presets, opening.visualPresetId))
    ) {
      fail('NATIVE_WORK_OPENING_VISUAL_PRESET_REFERENCE');
    }
  }
  return { images, visuals, portraitImageId };
}
