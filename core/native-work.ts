import { WORK_SURFACE_PALETTE_KEYS } from '#contracts';
import { isStoryUiStyle, type StoryUiStyle } from '#story-ui/scan';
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
  isBuiltinThemeId,
  isSafeThemeColor,
  validateThemeColors,
  type BuiltinThemeId,
  type ThemeDefinition,
} from './themes.js';
import {
  TRANSLATION_GUIDE_LIMITS,
  validateTranslationGuide,
  type TranslationGuideTerm,
} from './translation-guide.js';
import { ValidationError } from './validation-error.js';
import {
  validateWorkFields,
  validateWorkStartSetup,
  type NativeWorkStartSetup,
  type WorkField,
} from './work-fields.js';

export { WORK_SURFACE_PALETTE_KEYS };

export type WorkSurfacePaletteKey = (typeof WORK_SURFACE_PALETTE_KEYS)[number];
export type WorkSurfacePalette = Partial<Record<WorkSurfacePaletteKey, string>>;
export type WorkSurfaceTokens = {
  light?: WorkSurfacePalette;
  dark?: WorkSurfacePalette;
  radius?: number;
};
export type NativeReaderPresentation = {
  baseThemeId?: BuiltinThemeId;
  colors?: ThemeDefinition['colors'];
};
export type NativeStoryUiPresentation = {
  guideMd?: string;
  baseStyle?: StoryUiStyle;
  tokens?: WorkSurfaceTokens;
  looks?: Record<string, WorkSurfaceTokens>;
  starterPins?: string[];
};
export type NativeWorkPresentation = {
  reader?: NativeReaderPresentation;
  storyUi?: NativeStoryUiPresentation;
};
export type ReaderWorkPresentation = {
  reader?: NativeReaderPresentation;
  storyUi?: Pick<NativeStoryUiPresentation, 'baseStyle' | 'tokens' | 'looks'>;
};

export type NativeOpeningStaging = {
  focalEntityId?: string;
  presentIds?: string[];
  absentIds?: string[];
  locationId?: string;
  situationTags?: string[];
  activeThreadIds?: string[];
};

export type NativeOpeningCard = {
  routeId?: string;
  language?: string;
  group?: string;
  coverImageId?: string;
  summary?: string;
  tags?: string[];
  recommended?: boolean;
};

export type NativeOpening = {
  id: string;
  title: string;
  textMd: string;
  staging?: NativeOpeningStaging;
  card?: NativeOpeningCard;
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
  defaultOpeningId?: string | null;
  controls?: WorkField[];
  startSetup?: NativeWorkStartSetup;
  presentation?: NativeWorkPresentation;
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
export const NATIVE_OPENING_CARD_MAX_ROUTE_ID = 80;
export const NATIVE_OPENING_CARD_MAX_LANGUAGE = 16;
export const NATIVE_OPENING_CARD_MAX_GROUP = 80;
export const NATIVE_OPENING_CARD_MAX_SUMMARY = 500;
export const NATIVE_OPENING_CARD_MAX_TAGS = 8;
export const NATIVE_OPENING_CARD_MAX_TAG_LENGTH = 40;
export const WORK_SURFACE_RADIUS_MIN = 0;
export const WORK_SURFACE_RADIUS_MAX = 32;
export const NATIVE_WORK_STORY_UI_GUIDE_MAX_CHARS = 40_000;
export const NATIVE_WORK_STORY_UI_MAX_LOOKS = 16;
export const NATIVE_WORK_STARTER_PINS_MAX = 8;
export const NATIVE_WORK_STARTER_PIN_MAX_CHARS = 100_000;
const SAFE_ID_PATTERN = /^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,63}$/u;
const SAFE_ROUTE_ID_PATTERN = /^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,79}$/u;
const LANGUAGE_TAG_PATTERN = /^[A-Za-z]{2,8}(?:-[A-Za-z0-9]{1,8})*$/u;
export const WORK_LOOK_NAME_PATTERN = /^[a-z][a-z0-9-]{0,31}$/u;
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

function uniqueTagList(value: unknown, max: number, reason: string, maxLength = 80): string[] {
  if (!Array.isArray(value) || value.length > max) fail(reason);
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    if (typeof item !== 'string') fail(reason);
    const trimmed = item.trim();
    if (!trimmed || trimmed.length > maxLength || seen.has(trimmed)) fail(reason);
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

export function validateNativeOpeningCard(value: unknown): NativeOpeningCard {
  const raw = plainObject(
    value,
    ['routeId', 'language', 'group', 'coverImageId', 'summary', 'tags', 'recommended'],
    'NATIVE_WORK_OPENING_CARD_FIELDS'
  );
  const card: NativeOpeningCard = {};
  if (raw.routeId !== undefined) {
    if (
      typeof raw.routeId !== 'string' ||
      raw.routeId.length > NATIVE_OPENING_CARD_MAX_ROUTE_ID ||
      !SAFE_ROUTE_ID_PATTERN.test(raw.routeId) ||
      FORBIDDEN_IDS.has(raw.routeId)
    ) {
      fail('NATIVE_WORK_OPENING_CARD_ROUTE_ID');
    }
    card.routeId = raw.routeId;
  }
  if (raw.language !== undefined) {
    if (
      typeof raw.language !== 'string' ||
      raw.language.length > NATIVE_OPENING_CARD_MAX_LANGUAGE ||
      !LANGUAGE_TAG_PATTERN.test(raw.language)
    ) {
      fail('NATIVE_WORK_OPENING_CARD_LANGUAGE');
    }
    card.language = raw.language;
  }
  if (raw.group !== undefined) {
    if (typeof raw.group !== 'string') fail('NATIVE_WORK_OPENING_CARD_GROUP');
    const trimmed = raw.group.trim();
    if (!trimmed || trimmed.length > NATIVE_OPENING_CARD_MAX_GROUP) {
      fail('NATIVE_WORK_OPENING_CARD_GROUP');
    }
    card.group = trimmed;
  }
  if (raw.coverImageId !== undefined) {
    card.coverImageId = validId(raw.coverImageId, 'NATIVE_WORK_OPENING_CARD_COVER_ID');
  }
  if (raw.summary !== undefined) {
    if (typeof raw.summary !== 'string') fail('NATIVE_WORK_OPENING_CARD_SUMMARY');
    const trimmed = raw.summary.trim();
    if (!trimmed || trimmed.length > NATIVE_OPENING_CARD_MAX_SUMMARY) {
      fail('NATIVE_WORK_OPENING_CARD_SUMMARY');
    }
    card.summary = trimmed;
  }
  if (raw.tags !== undefined) {
    const tags = uniqueTagList(
      raw.tags,
      NATIVE_OPENING_CARD_MAX_TAGS,
      'NATIVE_WORK_OPENING_CARD_TAGS',
      NATIVE_OPENING_CARD_MAX_TAG_LENGTH
    );
    if (tags.length > 0) card.tags = tags;
  }
  if (raw.recommended !== undefined) {
    if (typeof raw.recommended !== 'boolean') fail('NATIVE_WORK_OPENING_CARD_RECOMMENDED');
    card.recommended = raw.recommended;
  }
  return card;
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

export function validateWorkSurfacePalette(value: unknown): WorkSurfacePalette {
  const raw = plainObject(value, WORK_SURFACE_PALETTE_KEYS, 'NATIVE_WORK_PRESENTATION_PALETTE');
  const out: WorkSurfacePalette = {};
  for (const key of WORK_SURFACE_PALETTE_KEYS) {
    const color = raw[key];
    if (color === undefined) continue;
    if (!isSafeThemeColor(color)) fail('NATIVE_WORK_PRESENTATION_COLOR');
    out[key] = color.trim();
  }
  return out;
}

export function validateWorkSurfaceTokens(value: unknown): WorkSurfaceTokens {
  const raw = plainObject(value, ['light', 'dark', 'radius'], 'NATIVE_WORK_PRESENTATION_TOKENS');
  const out: WorkSurfaceTokens = {};
  if (raw.light !== undefined) {
    const light = validateWorkSurfacePalette(raw.light);
    if (Object.keys(light).length > 0) out.light = light;
  }
  if (raw.dark !== undefined) {
    const dark = validateWorkSurfacePalette(raw.dark);
    if (Object.keys(dark).length > 0) out.dark = dark;
  }
  if (raw.radius !== undefined) {
    if (
      typeof raw.radius !== 'number' ||
      !Number.isSafeInteger(raw.radius) ||
      raw.radius < WORK_SURFACE_RADIUS_MIN ||
      raw.radius > WORK_SURFACE_RADIUS_MAX
    ) {
      fail('NATIVE_WORK_PRESENTATION_RADIUS');
    }
    out.radius = raw.radius;
  }
  return out;
}

export function validateNativeWorkPresentation(value: unknown): NativeWorkPresentation | undefined {
  const raw = plainObject(value, ['reader', 'storyUi'], 'NATIVE_WORK_PRESENTATION_FIELDS');
  const out: NativeWorkPresentation = {};
  if (raw.reader !== undefined) {
    const rawReader = plainObject(
      raw.reader,
      ['baseThemeId', 'colors'],
      'NATIVE_WORK_PRESENTATION_READER_FIELDS'
    );
    const reader: NativeReaderPresentation = {};
    if (rawReader.baseThemeId !== undefined) {
      if (!isBuiltinThemeId(rawReader.baseThemeId)) {
        fail('NATIVE_WORK_PRESENTATION_BASE_THEME');
      }
      reader.baseThemeId = rawReader.baseThemeId;
    }
    if (rawReader.colors !== undefined) {
      let colors: ThemeDefinition['colors'];
      try {
        colors = validateThemeColors(rawReader.colors, 'presentation.reader.colors');
      } catch (error) {
        fail(
          error instanceof Error
            ? `NATIVE_WORK_PRESENTATION_READER_COLORS: ${error.message}`
            : 'NATIVE_WORK_PRESENTATION_READER_COLORS'
        );
      }
      if (Object.keys(colors.light).length > 0 || Object.keys(colors.dark).length > 0) {
        reader.colors = colors;
      }
    }
    if (reader.baseThemeId !== undefined || reader.colors !== undefined) {
      out.reader = reader;
    }
  }
  if (raw.storyUi !== undefined) {
    const rawStoryUi = plainObject(
      raw.storyUi,
      ['guideMd', 'baseStyle', 'tokens', 'looks', 'starterPins'],
      'NATIVE_WORK_PRESENTATION_STORY_UI_FIELDS'
    );
    const storyUi: NativeStoryUiPresentation = {};
    if (rawStoryUi.guideMd !== undefined) {
      if (
        typeof rawStoryUi.guideMd !== 'string' ||
        rawStoryUi.guideMd.length > NATIVE_WORK_STORY_UI_GUIDE_MAX_CHARS
      ) {
        fail('NATIVE_WORK_PRESENTATION_GUIDE_MD');
      }
      if (rawStoryUi.guideMd.trim().length > 0) {
        storyUi.guideMd = rawStoryUi.guideMd;
      }
    }
    if (rawStoryUi.baseStyle !== undefined) {
      if (!isStoryUiStyle(rawStoryUi.baseStyle)) {
        fail('NATIVE_WORK_PRESENTATION_BASE_STYLE');
      }
      storyUi.baseStyle = rawStoryUi.baseStyle;
    }
    if (rawStoryUi.tokens !== undefined) {
      const tokens = validateWorkSurfaceTokens(rawStoryUi.tokens);
      if (Object.keys(tokens).length > 0) storyUi.tokens = tokens;
    }
    if (rawStoryUi.looks !== undefined) {
      const rawLooks = rawStoryUi.looks;
      if (
        !rawLooks ||
        typeof rawLooks !== 'object' ||
        Array.isArray(rawLooks) ||
        ![Object.prototype, null].includes(Object.getPrototypeOf(rawLooks))
      ) {
        fail('NATIVE_WORK_PRESENTATION_LOOKS');
      }
      const keys = Reflect.ownKeys(rawLooks);
      if (keys.length > NATIVE_WORK_STORY_UI_MAX_LOOKS) {
        fail('NATIVE_WORK_PRESENTATION_LOOKS_LIMIT');
      }
      const looks: Record<string, WorkSurfaceTokens> = {};
      for (const key of keys) {
        if (
          typeof key !== 'string' ||
          FORBIDDEN_IDS.has(key) ||
          !WORK_LOOK_NAME_PATTERN.test(key)
        ) {
          fail('NATIVE_WORK_PRESENTATION_LOOK_NAME');
        }
        const tokens = validateWorkSurfaceTokens((rawLooks as Record<string, unknown>)[key]);
        if (Object.keys(tokens).length > 0) looks[key] = tokens;
      }
      if (Object.keys(looks).length > 0) storyUi.looks = looks;
    }
    if (rawStoryUi.starterPins !== undefined) {
      if (
        !Array.isArray(rawStoryUi.starterPins) ||
        rawStoryUi.starterPins.length > NATIVE_WORK_STARTER_PINS_MAX
      ) {
        fail('NATIVE_WORK_PRESENTATION_STARTER_PINS');
      }
      const starterPins: string[] = [];
      for (const item of rawStoryUi.starterPins) {
        if (typeof item !== 'string') fail('NATIVE_WORK_PRESENTATION_STARTER_PIN');
        const trimmed = item.trim();
        if (
          !trimmed ||
          trimmed.length > NATIVE_WORK_STARTER_PIN_MAX_CHARS ||
          !trimmed.startsWith('<a2ui>') ||
          !trimmed.endsWith('</a2ui>') ||
          trimmed.indexOf('</a2ui>') !== trimmed.length - '</a2ui>'.length
        ) {
          fail('NATIVE_WORK_PRESENTATION_STARTER_PIN');
        }
        starterPins.push(trimmed);
      }
      if (starterPins.length > 0) storyUi.starterPins = starterPins;
    }
    if (Object.keys(storyUi).length > 0) {
      out.storyUi = storyUi;
    }
  }
  return out.reader || out.storyUi ? out : undefined;
}

export function toReaderWorkPresentation(
  presentation?: NativeWorkPresentation
): ReaderWorkPresentation | undefined {
  if (!presentation) return undefined;
  const storyUi: ReaderWorkPresentation['storyUi'] = {};
  if (presentation.storyUi?.baseStyle !== undefined) {
    storyUi.baseStyle = presentation.storyUi.baseStyle;
  }
  if (presentation.storyUi?.tokens !== undefined) {
    storyUi.tokens = presentation.storyUi.tokens;
  }
  if (presentation.storyUi?.looks && Object.keys(presentation.storyUi.looks).length > 0) {
    storyUi.looks = presentation.storyUi.looks;
  }
  const hasStoryUi = Object.keys(storyUi).length > 0;
  const hasReader = Boolean(presentation.reader);
  if (!hasReader && !hasStoryUi) return undefined;
  return {
    ...(hasReader ? { reader: presentation.reader } : {}),
    ...(hasStoryUi ? { storyUi } : {}),
  };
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
      'defaultOpeningId',
      'controls',
      'startSetup',
      'presentation',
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
  const routeLanguages = new Set<string>();
  const openings: NativeOpening[] = raw.openings.map((item) => {
    const o = plainObject(
      item,
      ['id', 'title', 'textMd', 'staging', 'card'],
      'NATIVE_WORK_OPENING_FIELDS'
    );
    const id = validId(o.id, 'NATIVE_WORK_OPENING_ID');
    if (openingIds.has(id)) fail('NATIVE_WORK_OPENING_DUPLICATE_ID');
    openingIds.add(id);
    if (typeof o.title !== 'string' || !o.title.trim() || o.title.length > 200)
      fail('NATIVE_WORK_OPENING_TITLE');
    if (typeof o.textMd !== 'string' || o.textMd.length > SOURCE_TEXT_MAX_CHARS)
      fail('NATIVE_WORK_OPENING_TEXT');
    const card = o.card !== undefined ? validateNativeOpeningCard(o.card) : undefined;
    if (card?.routeId !== undefined && card.language !== undefined) {
      const pairKey = `${card.routeId}\0${card.language.toLowerCase()}`;
      if (routeLanguages.has(pairKey)) fail('NATIVE_WORK_OPENING_ROUTE_LANGUAGE_DUPLICATE');
      routeLanguages.add(pairKey);
    }
    return {
      id,
      title: o.title,
      textMd: o.textMd,
      ...(o.staging !== undefined ? { staging: validateNativeOpeningStaging(o.staging) } : {}),
      ...(card && Object.keys(card).length > 0 ? { card } : {}),
    };
  });

  let defaultOpeningId: string | null | undefined;
  if (raw.defaultOpeningId === null) {
    defaultOpeningId = null;
  } else if (raw.defaultOpeningId !== undefined) {
    defaultOpeningId = validId(raw.defaultOpeningId, 'NATIVE_WORK_DEFAULT_OPENING_ID');
    if (!openingIds.has(defaultOpeningId)) fail('NATIVE_WORK_DEFAULT_OPENING_REFERENCE');
  }

  let controls: WorkField[] | undefined;
  if (raw.controls !== undefined) {
    const validatedControls = validateWorkFields(raw.controls, {
      errorCode: 'NATIVE_WORK_INVALID',
    });
    if (validatedControls.length > 0) controls = validatedControls;
  }

  let startSetup: NativeWorkStartSetup | undefined;
  if (raw.startSetup !== undefined) {
    if (!controls?.length) fail('NATIVE_WORK_START_SETUP_CONTROLS_REQUIRED');
    startSetup = validateWorkStartSetup(raw.startSetup, controls, openingIds);
  }

  const presentation =
    raw.presentation !== undefined ? validateNativeWorkPresentation(raw.presentation) : undefined;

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
  const imageIds = new Set(images.map((img) => img.id));
  for (const opening of openings) {
    if (opening.card?.coverImageId !== undefined && !imageIds.has(opening.card.coverImageId)) {
      fail('NATIVE_WORK_OPENING_COVER_REFERENCE');
    }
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
    ...(defaultOpeningId !== undefined ? { defaultOpeningId } : {}),
    ...(controls ? { controls } : {}),
    ...(startSetup ? { startSetup } : {}),
    ...(presentation ? { presentation } : {}),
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

export function usesNativeWorkV4Fields(
  work: Pick<
    NativeWork,
    'openings' | 'defaultOpeningId' | 'controls' | 'startSetup' | 'presentation'
  >
): boolean {
  if (work.defaultOpeningId !== undefined) return true;
  if (work.controls && work.controls.length > 0) return true;
  if (work.startSetup !== undefined) return true;
  if (work.presentation !== undefined) return true;
  return work.openings.some(
    (opening) => opening.card !== undefined && Object.keys(opening.card).length > 0
  );
}

export function resolveDefaultNativeOpeningId(
  work: Pick<NativeWork, 'openings' | 'defaultOpeningId'>
): string | null {
  if (work.defaultOpeningId === null) return null;
  if (typeof work.defaultOpeningId === 'string') {
    if (work.openings.some((opening) => opening.id === work.defaultOpeningId)) {
      return work.defaultOpeningId;
    }
  }
  return work.openings[0]?.id ?? null;
}

export function pruneNativeWorkImageId(
  work: NativeWork,
  imageId: string
): { work: NativeWork; changed: boolean } {
  let changed = false;
  const next = structuredClone(work);
  const remainingImages = next.images.filter((image) => image.id !== imageId);
  if (remainingImages.length !== next.images.length) {
    next.images = remainingImages;
    changed = true;
  }
  if (next.portraitImageId === imageId) {
    delete next.portraitImageId;
    changed = true;
  }
  next.openings = next.openings.map((opening) => {
    if (opening.card?.coverImageId !== imageId) return opening;
    changed = true;
    const { coverImageId: _removed, ...restCard } = opening.card;
    if (Object.keys(restCard).length === 0) {
      const { card: _dropped, ...restOpening } = opening;
      return restOpening;
    }
    return { ...opening, card: restCard };
  });
  return { work: next, changed };
}

export function remapNativeWorkImageIds(
  work: NativeWork,
  imageIdMap: ReadonlyMap<string, string>
): NativeWork {
  const mapId = (id: string) => imageIdMap.get(id) ?? id;
  const next = structuredClone(work);
  next.images = next.images.map((image) => ({ ...image, id: mapId(image.id) }));
  if (next.portraitImageId !== undefined) {
    next.portraitImageId = mapId(next.portraitImageId);
  }
  next.openings = next.openings.map((opening) => {
    if (opening.card?.coverImageId === undefined) return opening;
    return {
      ...opening,
      card: {
        ...opening.card,
        coverImageId: mapId(opening.card.coverImageId),
      },
    };
  });
  return next;
}
