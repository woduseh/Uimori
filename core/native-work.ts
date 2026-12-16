import {
  defaultCreativePolicy,
  validateCreativePolicy,
  type CreativeMode,
  type CreativePolicy,
} from './creative-policy.js';
import { SOURCE_TEXT_MAX_CHARS } from './content-limits.js';
import { validatePackageImages, type PackageImage } from './package-images.js';
import { RISU_ASSET_MAX } from './risu-limits.js';
import {
  TRANSLATION_GUIDE_LIMITS,
  validateTranslationGuide,
  type TranslationGuideTerm,
} from './translation-guide.js';
import { ValidationError } from './validation-error.js';

export type NativeOpeningStaging = {
  focalEntityId?: string;
  presentIds?: string[];
  absentIds?: string[];
  locationId?: string;
  situationTags?: string[];
  activeThreadIds?: string[];
};

export type NativeOpening = {
  id: string;
  title: string;
  textMd: string;
  staging?: NativeOpeningStaging;
};

export type NativeWorkPolicyInheritance = {
  perspective?: boolean;
  authorship?: boolean;
  form?: boolean;
  context?: boolean;
};

export type NativeWork = {
  premiseMd: string;
  worldMd: string;
  defaultPolicy: CreativePolicy;
  policyInheritance?: NativeWorkPolicyInheritance;
  openings: NativeOpening[];
  defaultCastIds: string[];
  defaultLocationId?: string;
  protagonistIds: string[];
  images: PackageImage[];
  portraitImageId?: string;
  translationInstructionsMd?: string;
  extraTranslationTerms?: TranslationGuideTerm[];
};

export const NATIVE_WORK_MAX_OPENINGS = 200;
export const NATIVE_WORK_MAX_CAST_IDS = 100;
export const NATIVE_WORK_MAX_TAGS = 50;
export const NATIVE_WORK_MAX_IMAGES = RISU_ASSET_MAX;
const SAFE_ID_PATTERN = /^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,63}$/u;
const FORBIDDEN_IDS = new Set(['__proto__', 'constructor', 'prototype']);

function fail(reason: string): never {
  throw new ValidationError(400, 'NATIVE_WORK_INVALID', reason);
}

function plainObject(
  value: unknown,
  allowed: readonly string[],
  reason: string
): Record<string, unknown> {
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    ![Object.prototype, null].includes(Object.getPrototypeOf(value)) ||
    Reflect.ownKeys(value).some((key) => typeof key !== 'string' || !allowed.includes(key))
  )
    fail(reason);
  return value as Record<string, unknown>;
}

function validId(value: unknown, reason: string): string {
  if (typeof value !== 'string' || !SAFE_ID_PATTERN.test(value) || FORBIDDEN_IDS.has(value))
    fail(reason);
  return value;
}

function uniqueIdList(value: unknown, max: number, reason: string): string[] {
  if (!Array.isArray(value) || value.length > max) fail(reason);
  const out = value.map((item) => validId(item, reason));
  if (new Set(out).size !== out.length) fail(`${reason}:duplicate`);
  return out;
}

function uniqueTagList(value: unknown, max: number, reason: string): string[] {
  if (!Array.isArray(value) || value.length > max) fail(reason);
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    if (typeof item !== 'string') fail(reason);
    const trimmed = item.trim();
    if (!trimmed || trimmed.length > 80 || seen.has(trimmed)) fail(reason);
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

export function validateNativeOpeningStaging(value: unknown): NativeOpeningStaging {
  const raw = plainObject(
    value,
    ['focalEntityId', 'presentIds', 'absentIds', 'locationId', 'situationTags', 'activeThreadIds'],
    'NATIVE_WORK_OPENING_STAGING_FIELDS'
  );
  const staging: NativeOpeningStaging = {};
  if (raw.focalEntityId !== undefined)
    staging.focalEntityId = validId(raw.focalEntityId, 'NATIVE_WORK_STAGING_FOCAL_ID');
  if (raw.presentIds !== undefined)
    staging.presentIds = uniqueIdList(
      raw.presentIds,
      NATIVE_WORK_MAX_CAST_IDS,
      'NATIVE_WORK_STAGING_PRESENT'
    );
  if (raw.absentIds !== undefined)
    staging.absentIds = uniqueIdList(
      raw.absentIds,
      NATIVE_WORK_MAX_CAST_IDS,
      'NATIVE_WORK_STAGING_ABSENT'
    );
  if (raw.locationId !== undefined)
    staging.locationId = validId(raw.locationId, 'NATIVE_WORK_STAGING_LOCATION_ID');
  if (raw.situationTags !== undefined)
    staging.situationTags = uniqueTagList(
      raw.situationTags,
      NATIVE_WORK_MAX_TAGS,
      'NATIVE_WORK_STAGING_TAGS'
    );
  if (raw.activeThreadIds !== undefined)
    staging.activeThreadIds = uniqueIdList(
      raw.activeThreadIds,
      NATIVE_WORK_MAX_CAST_IDS,
      'NATIVE_WORK_STAGING_THREADS'
    );
  return staging;
}

export function validateNativeWorkPolicyInheritance(value: unknown): NativeWorkPolicyInheritance {
  const raw = plainObject(
    value,
    ['perspective', 'authorship', 'form', 'context'],
    'NATIVE_WORK_POLICY_INHERITANCE_FIELDS'
  );
  const out: NativeWorkPolicyInheritance = {};
  for (const key of ['perspective', 'authorship', 'form', 'context'] as const) {
    if (raw[key] !== undefined) {
      if (typeof raw[key] !== 'boolean') fail('NATIVE_WORK_POLICY_INHERITANCE_VALUE');
      out[key] = raw[key];
    }
  }
  return out;
}

export function validateNativeWork(value: unknown): NativeWork {
  const raw = plainObject(
    value,
    [
      'premiseMd',
      'worldMd',
      'defaultPolicy',
      'policyInheritance',
      'openings',
      'defaultCastIds',
      'defaultLocationId',
      'protagonistIds',
      'images',
      'portraitImageId',
      'translationInstructionsMd',
      'extraTranslationTerms',
    ],
    'NATIVE_WORK_FIELDS'
  );
  if (typeof raw.premiseMd !== 'string' || raw.premiseMd.length > SOURCE_TEXT_MAX_CHARS)
    fail('NATIVE_WORK_PREMISE');
  if (typeof raw.worldMd !== 'string' || raw.worldMd.length > SOURCE_TEXT_MAX_CHARS)
    fail('NATIVE_WORK_WORLD');

  const defaultPolicy = validateCreativePolicy(raw.defaultPolicy);
  const policyInheritance =
    raw.policyInheritance !== undefined
      ? validateNativeWorkPolicyInheritance(raw.policyInheritance)
      : undefined;

  if (!Array.isArray(raw.openings) || raw.openings.length > NATIVE_WORK_MAX_OPENINGS)
    fail('NATIVE_WORK_OPENINGS_LIMIT');
  const openingIds = new Set<string>();
  const openings: NativeOpening[] = raw.openings.map((item) => {
    const o = plainObject(item, ['id', 'title', 'textMd', 'staging'], 'NATIVE_WORK_OPENING_FIELDS');
    const id = validId(o.id, 'NATIVE_WORK_OPENING_ID');
    if (openingIds.has(id)) fail('NATIVE_WORK_OPENING_DUPLICATE_ID');
    openingIds.add(id);
    if (typeof o.title !== 'string' || !o.title.trim() || o.title.length > 200)
      fail('NATIVE_WORK_OPENING_TITLE');
    if (typeof o.textMd !== 'string' || o.textMd.length > SOURCE_TEXT_MAX_CHARS)
      fail('NATIVE_WORK_OPENING_TEXT');
    return {
      id,
      title: o.title,
      textMd: o.textMd,
      ...(o.staging !== undefined ? { staging: validateNativeOpeningStaging(o.staging) } : {}),
    };
  });

  const defaultCastIds = uniqueIdList(
    raw.defaultCastIds,
    NATIVE_WORK_MAX_CAST_IDS,
    'NATIVE_WORK_DEFAULT_CAST'
  );
  const protagonistIds = uniqueIdList(
    raw.protagonistIds,
    NATIVE_WORK_MAX_CAST_IDS,
    'NATIVE_WORK_PROTAGONISTS'
  );
  const defaultLocationId =
    raw.defaultLocationId !== undefined
      ? validId(raw.defaultLocationId, 'NATIVE_WORK_DEFAULT_LOCATION')
      : undefined;

  let images: PackageImage[];
  try {
    images = validatePackageImages(raw.images);
  } catch (error) {
    return fail(error instanceof Error ? error.message : 'NATIVE_WORK_IMAGES_INVALID');
  }
  let portraitImageId: string | undefined;
  if (raw.portraitImageId !== undefined) {
    portraitImageId = validId(raw.portraitImageId, 'NATIVE_WORK_PORTRAIT_ID');
    if (!images.some((img) => img.id === portraitImageId && img.allowedUse !== 'inline'))
      fail('NATIVE_WORK_PORTRAIT_REFERENCE');
  }

  let translationInstructionsMd: string | undefined;
  if (raw.translationInstructionsMd !== undefined) {
    if (
      typeof raw.translationInstructionsMd !== 'string' ||
      raw.translationInstructionsMd.length > TRANSLATION_GUIDE_LIMITS.instructions
    ) {
      fail('NATIVE_WORK_TRANSLATION_INSTRUCTIONS');
    }
    translationInstructionsMd = raw.translationInstructionsMd;
  }

  let extraTranslationTerms: TranslationGuideTerm[] | undefined;
  if (raw.extraTranslationTerms !== undefined) {
    try {
      extraTranslationTerms = validateTranslationGuide({
        instructions: '',
        terms: raw.extraTranslationTerms,
      }).terms;
    } catch (error) {
      if (error instanceof ValidationError) throw error;
      fail('NATIVE_WORK_TRANSLATION_TERMS');
    }
  }

  return {
    premiseMd: raw.premiseMd,
    worldMd: raw.worldMd,
    defaultPolicy,
    ...(policyInheritance && Object.keys(policyInheritance).length > 0
      ? { policyInheritance }
      : {}),
    openings,
    defaultCastIds,
    ...(defaultLocationId !== undefined ? { defaultLocationId } : {}),
    protagonistIds,
    images,
    ...(portraitImageId !== undefined ? { portraitImageId } : {}),
    ...(translationInstructionsMd !== undefined ? { translationInstructionsMd } : {}),
    ...(extraTranslationTerms !== undefined ? { extraTranslationTerms } : {}),
  };
}

export function createEmptyNativeWork(mode: CreativeMode = 'novel'): NativeWork {
  return {
    premiseMd: '',
    worldMd: '',
    defaultPolicy: defaultCreativePolicy(mode),
    openings: [],
    defaultCastIds: [],
    protagonistIds: [],
    images: [],
  };
}

export function remapNativeWorkEntityIds(
  work: NativeWork,
  entityIdMap: ReadonlyMap<string, string>
): NativeWork {
  const mapId = (id: string) => entityIdMap.get(id) ?? id;
  const mapList = (ids: readonly string[]) => [...new Set(ids.map(mapId))];
  const next = structuredClone(work);
  next.defaultCastIds = mapList(next.defaultCastIds);
  next.protagonistIds = mapList(next.protagonistIds);
  if (next.defaultLocationId !== undefined) next.defaultLocationId = mapId(next.defaultLocationId);
  if (next.defaultPolicy.perspective.focalEntityId !== undefined) {
    next.defaultPolicy.perspective.focalEntityId = mapId(
      next.defaultPolicy.perspective.focalEntityId
    );
  }
  next.openings = next.openings.map((opening) => {
    if (!opening.staging) return opening;
    const s = opening.staging;
    return {
      ...opening,
      staging: {
        ...(s.focalEntityId !== undefined ? { focalEntityId: mapId(s.focalEntityId) } : {}),
        ...(s.presentIds !== undefined ? { presentIds: mapList(s.presentIds) } : {}),
        ...(s.absentIds !== undefined ? { absentIds: mapList(s.absentIds) } : {}),
        ...(s.locationId !== undefined ? { locationId: mapId(s.locationId) } : {}),
        ...(s.situationTags !== undefined ? { situationTags: [...s.situationTags] } : {}),
        ...(s.activeThreadIds !== undefined ? { activeThreadIds: [...s.activeThreadIds] } : {}),
      },
    };
  });
  return next;
}

export function pruneNativeWorkEntityId(
  work: NativeWork,
  entityId: string
): { work: NativeWork; changed: boolean } {
  let changed = false;
  const next = structuredClone(work);
  const filterList = (list: string[]): string[] => {
    const filtered = list.filter((item) => item !== entityId);
    if (filtered.length !== list.length) changed = true;
    return filtered;
  };
  next.defaultCastIds = filterList(next.defaultCastIds);
  next.protagonistIds = filterList(next.protagonistIds);
  if (next.defaultLocationId === entityId) {
    delete next.defaultLocationId;
    changed = true;
  }
  if (next.defaultPolicy.perspective.focalEntityId === entityId) {
    delete next.defaultPolicy.perspective.focalEntityId;
    changed = true;
  }
  next.openings = next.openings.map((opening) => {
    if (!opening.staging) return opening;
    const s = opening.staging;
    let stagingChanged = false;
    const nextStaging: NativeOpeningStaging = { ...s };
    if (nextStaging.focalEntityId === entityId) {
      delete nextStaging.focalEntityId;
      stagingChanged = true;
    }
    if (nextStaging.locationId === entityId) {
      delete nextStaging.locationId;
      stagingChanged = true;
    }
    if (nextStaging.presentIds) {
      const filtered = nextStaging.presentIds.filter((item) => item !== entityId);
      if (filtered.length !== nextStaging.presentIds.length) {
        nextStaging.presentIds = filtered;
        stagingChanged = true;
      }
    }
    if (nextStaging.absentIds) {
      const filtered = nextStaging.absentIds.filter((item) => item !== entityId);
      if (filtered.length !== nextStaging.absentIds.length) {
        nextStaging.absentIds = filtered;
        stagingChanged = true;
      }
    }
    if (!stagingChanged) return opening;
    changed = true;
    return { ...opening, staging: nextStaging };
  });
  return { work: next, changed };
}
