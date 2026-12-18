import { WORK_SURFACE_PALETTE_KEYS } from '#contracts';
import { isStoryUiStyle, type StoryUiStyle } from '#story-ui/scan';
import {
  defaultCreativePolicy,
  validateCreativePolicy,
  type CreativeMode,
  type CreativePolicy,
} from './creative-policy.js';
import { SOURCE_TEXT_MAX_CHARS } from './content-limits.js';
import { validateNativeCustomViews, type NativeCustomViewDefinition } from './custom-views.js';
import { validateVisibilityRule, type VisibilityRule } from './narrative-entities.js';
import { validatePackageImages, type PackageImage } from './package-images.js';
import {
  MAX_WORK_AUDIO_THEMES,
  MAX_WORK_AUDIO_TRACKS,
  MAX_WORK_CUSTOM_CSS_CHARS,
  MAX_WORK_FONTS,
  PACKAGE_AUDIO_MIMES,
  PACKAGE_FONT_MIMES,
  type PackageAudioMime,
  type PackageFontMime,
} from './package-media.js';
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
import {
  validateNativeWorkScripts,
  type NativeWorkScripts,
  type ReaderWorkScriptBundle,
  type WorkScriptEntitySummary,
  type WorkScriptImageEntry,
  type WorkScriptOpeningSummary,
} from './work-script-types.js';

export { WORK_SURFACE_PALETTE_KEYS };

export type WorkSurfacePaletteKey = (typeof WORK_SURFACE_PALETTE_KEYS)[number];
export type WorkSurfacePalette = Partial<Record<WorkSurfacePaletteKey, string>>;
export type WorkSurfaceTokens = {
  light?: WorkSurfacePalette;
  dark?: WorkSurfacePalette;
  radius?: number;
};
export const NATIVE_PROSE_SURFACES = [
  'plain',
  'stationery',
  'paper',
  'linen',
  'manga',
  'film',
  'night',
] as const;
export type NativeProseSurface = (typeof NATIVE_PROSE_SURFACES)[number];

export const NATIVE_PROSE_TYPEFACES = ['reader', 'serif', 'sans', 'editorial', 'hand'] as const;
export type NativeProseTypeface = (typeof NATIVE_PROSE_TYPEFACES)[number];

export const NATIVE_PROSE_FRAMES = ['none', 'letter', 'panel', 'book'] as const;
export type NativeProseFrame = (typeof NATIVE_PROSE_FRAMES)[number];

export const NATIVE_PROSE_DIALOGUES = ['plain', 'accent', 'bubble', 'marker'] as const;
export type NativeProseDialogue = (typeof NATIVE_PROSE_DIALOGUES)[number];

export const NATIVE_PROSE_DIVIDERS = [
  'line',
  'ornament',
  'camellia',
  'stars',
  'film',
  'manga',
] as const;
export type NativeProseDivider = (typeof NATIVE_PROSE_DIVIDERS)[number];

export type NativeProseStyle = {
  surface?: NativeProseSurface;
  typeface?: NativeProseTypeface;
  frame?: NativeProseFrame;
  dialogue?: NativeProseDialogue;
  divider?: NativeProseDivider;
  dropCap?: boolean;
};

export const NATIVE_STAGE_ASPECTS = ['16:9', '4:3', 'wide'] as const;
export type NativeStageAspect = (typeof NATIVE_STAGE_ASPECTS)[number];

export const NATIVE_STAGE_FRAMINGS = ['bust', 'knee', 'full'] as const;
export type NativeStageFraming = (typeof NATIVE_STAGE_FRAMINGS)[number];

export const NATIVE_VISUAL_ATMOSPHERES = [
  'clear',
  'day',
  'dusk',
  'night',
  'rain',
  'blackout',
  'festival',
  'comic',
] as const;
export type NativeVisualAtmosphere = (typeof NATIVE_VISUAL_ATMOSPHERES)[number];

export type NativeStageStyle = {
  aspect?: NativeStageAspect;
  framing?: NativeStageFraming;
  atmosphere?: NativeVisualAtmosphere;
};

export const NATIVE_FIGURE_STYLES = [
  'plain',
  'polaroid',
  'editorial',
  'manga',
  'cinema',
  'print',
  'paper',
] as const;
export type NativeFigureStyleName = (typeof NATIVE_FIGURE_STYLES)[number];

export const NATIVE_FIGURE_SCALES = ['sm', 'md', 'lg'] as const;
export type NativeFigureScale = (typeof NATIVE_FIGURE_SCALES)[number];

export type NativeFigureStyle = {
  style?: NativeFigureStyleName;
  defaultScale?: NativeFigureScale;
};

export const NATIVE_VISUAL_DENSITIES = ['off', 'subtle', 'expressive', 'vn'] as const;
export type NativeVisualDensity = (typeof NATIVE_VISUAL_DENSITIES)[number];

export const NATIVE_VISUAL_ROLES = [
  'background',
  'cutout',
  'portrait',
  'cg',
  'prop',
  'icon',
  'illustration',
] as const;
export type NativeVisualRole = (typeof NATIVE_VISUAL_ROLES)[number];

export const NATIVE_VISUAL_USES = ['ambient', 'cue', 'explicit', 'hidden'] as const;
export type NativeVisualUse = (typeof NATIVE_VISUAL_USES)[number];

export const NATIVE_VISUAL_PRESET_MODES = ['stage', 'portrait', 'figure', 'none'] as const;
export type NativeVisualPresetMode = (typeof NATIVE_VISUAL_PRESET_MODES)[number];

export type NativeVisualAssetFraming = {
  focalX?: number;
  focalY?: number;
  scale?: number;
};

export type NativeVisualAsset = {
  role: NativeVisualRole;
  entityId?: string;
  locationId?: string;
  outfitId?: string;
  expression?: string;
  event?: string;
  aliases?: string[];
  tags?: string[];
  use?: NativeVisualUse;
  visibility?: VisibilityRule;
  framing?: NativeVisualAssetFraming;
  alt?: string;
};

export type NativeVisualPresetActor = {
  entityId?: string;
  imageId: string;
};

export type NativeVisualPreset = {
  mode?: NativeVisualPresetMode;
  backdropImageId?: string;
  actors?: NativeVisualPresetActor[];
  focusEntityId?: string;
  focusIndex?: number;
  atmosphere?: NativeVisualAtmosphere;
};

export type NativeVisualVariant = {
  when: {
    field: string;
    equals: string;
  };
  reader?: NativeReaderPresentation;
  defaultDensity?: NativeVisualDensity;
};

export type NativeVisualDefinition = {
  guideMd?: string;
  defaultDensity?: NativeVisualDensity;
  assets?: Record<string, NativeVisualAsset>;
  expressionAliases?: Record<string, string[]>;
  presets?: Record<string, NativeVisualPreset>;
  variants?: NativeVisualVariant[];
};

export type NativeReaderPresentation = {
  baseThemeId?: BuiltinThemeId;
  colors?: ThemeDefinition['colors'];
  prose?: NativeProseStyle;
  stage?: NativeStageStyle;
  figure?: NativeFigureStyle;
};
export type NativeStoryUiPresentation = {
  guideMd?: string;
  baseStyle?: StoryUiStyle;
  tokens?: WorkSurfaceTokens;
  looks?: Record<string, WorkSurfaceTokens>;
  starterPins?: string[];
};
export type NativeWorkCssPresentation = {
  readerCss?: string;
  viewCss?: string;
};
export type NativeWorkFont = {
  id: string;
  family: string;
  title: string;
  blobHash: string;
  mime: PackageFontMime;
  weight?: string;
  style?: 'normal' | 'italic';
  display?: 'swap' | 'block' | 'fallback' | 'optional';
};
export type NativeWorkAudioTrack = {
  id: string;
  kind: 'bgm' | 'sfx';
  title: string;
  subtitle?: string;
  blobHash: string;
  mime: PackageAudioMime;
  volume?: number;
  loop?: boolean;
  aliases?: string[];
  tags?: string[];
};
export type NativeWorkAudioTheme = {
  label: string;
  trackIds: string[];
  followUpThemeIds?: string[];
  dailyFirstTrack?: boolean;
  crossfadeMs?: number;
};
export type NativeWorkAudioDefinition = {
  guideMd?: string;
  tracks?: NativeWorkAudioTrack[];
  themes?: Record<string, NativeWorkAudioTheme>;
};
export type NativeWorkPresentation = {
  reader?: NativeReaderPresentation;
  storyUi?: NativeStoryUiPresentation;
  css?: NativeWorkCssPresentation;
};
export type ReaderWorkPresentation = {
  reader?: NativeReaderPresentation;
  storyUi?: Pick<NativeStoryUiPresentation, 'baseStyle' | 'tokens' | 'looks'>;
  css?: NativeWorkCssPresentation;
  visuals?: Pick<NativeVisualDefinition, 'defaultDensity' | 'variants'>;
  fonts?: NativeWorkFont[];
  audio?: Pick<NativeWorkAudioDefinition, 'tracks' | 'themes'>;
  views?: NativeCustomViewDefinition[];
  scripts?: ReaderWorkScriptBundle;
  openings?: WorkScriptOpeningSummary[];
  scriptImages?: WorkScriptImageEntry[];
  scriptEntities?: WorkScriptEntitySummary[];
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
  visualPresetId?: string;
};

export type NativeWorkPolicyInheritance = {
  perspective?: boolean;
  authorship?: boolean;
  form?: boolean;
  context?: boolean;
};

export const NATIVE_DOCUMENT_MODES = ['canon', 'on-demand'] as const;
export type NativeDocumentMode = (typeof NATIVE_DOCUMENT_MODES)[number];
const DOCUMENT_MODE_SET = new Set<string>(NATIVE_DOCUMENT_MODES);

export type NativeWorkDocument = {
  id: string;
  title: string;
  summary?: string;
  tags?: string[];
  entityIds?: string[];
  visibility?: VisibilityRule;
  mode?: NativeDocumentMode;
  textMd: string;
};

export type NativeWork = {
  premiseMd: string;
  worldMd: string;
  defaultPolicy: CreativePolicy;
  policyInheritance?: NativeWorkPolicyInheritance;
  openings: NativeOpening[];
  defaultOpeningId?: string | null;
  documents?: NativeWorkDocument[];
  controls?: WorkField[];
  startSetup?: NativeWorkStartSetup;
  presentation?: NativeWorkPresentation;
  visuals?: NativeVisualDefinition;
  fonts?: NativeWorkFont[];
  audio?: NativeWorkAudioDefinition;
  views?: NativeCustomViewDefinition[];
  scripts?: NativeWorkScripts;
  defaultCastIds: string[];
  defaultLocationId?: string;
  protagonistIds: string[];
  images: PackageImage[];
  portraitImageId?: string;
  translationInstructionsMd?: string;
  extraTranslationTerms?: TranslationGuideTerm[];
};

export const NATIVE_WORK_MAX_OPENINGS = 200;
export const NATIVE_WORK_MAX_DOCUMENTS = 100;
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
export const NATIVE_VISUAL_GUIDE_MAX_CHARS = 12_000;
export const NATIVE_VISUAL_MAX_VARIANTS = 32;
export const NATIVE_VISUAL_MAX_PRESETS = 200;
export const NATIVE_VISUAL_MAX_PRESET_ACTORS = 8;
export const NATIVE_VISUAL_MAX_EXPRESSION_ALIAS_GROUPS = 100;
export const NATIVE_VISUAL_MAX_EXPRESSION_ALIASES_PER_GROUP = 32;
export const NATIVE_VISUAL_MAX_ASSET_ALIASES = 32;
export const NATIVE_VISUAL_MAX_ASSET_TAGS = 32;
export const NATIVE_VISUAL_FRAMING_SCALE_MIN = 0.25;
export const NATIVE_VISUAL_FRAMING_SCALE_MAX = 4;
const PROSE_SURFACE_SET = new Set<string>(NATIVE_PROSE_SURFACES);
const PROSE_TYPEFACE_SET = new Set<string>(NATIVE_PROSE_TYPEFACES);
const PROSE_FRAME_SET = new Set<string>(NATIVE_PROSE_FRAMES);
const PROSE_DIALOGUE_SET = new Set<string>(NATIVE_PROSE_DIALOGUES);
const PROSE_DIVIDER_SET = new Set<string>(NATIVE_PROSE_DIVIDERS);
const STAGE_ASPECT_SET = new Set<string>(NATIVE_STAGE_ASPECTS);
const STAGE_FRAMING_SET = new Set<string>(NATIVE_STAGE_FRAMINGS);
const VISUAL_ATMOSPHERE_SET = new Set<string>(NATIVE_VISUAL_ATMOSPHERES);
const FIGURE_STYLE_SET = new Set<string>(NATIVE_FIGURE_STYLES);
const FIGURE_SCALE_SET = new Set<string>(NATIVE_FIGURE_SCALES);
const VISUAL_DENSITY_SET = new Set<string>(NATIVE_VISUAL_DENSITIES);
const VISUAL_ROLE_SET = new Set<string>(NATIVE_VISUAL_ROLES);
const VISUAL_USE_SET = new Set<string>(NATIVE_VISUAL_USES);
const VISUAL_PRESET_MODE_SET = new Set<string>(NATIVE_VISUAL_PRESET_MODES);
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

export function isValidNativeWorkId(value: string): boolean {
  return SAFE_ID_PATTERN.test(value) && !FORBIDDEN_IDS.has(value);
}

function validId(value: unknown, reason: string): string {
  if (typeof value !== 'string' || !isValidNativeWorkId(value)) fail(reason);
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

export function validateNativeProseStyle(value: unknown): NativeProseStyle | undefined {
  const raw = plainObject(
    value,
    ['surface', 'typeface', 'frame', 'dialogue', 'divider', 'dropCap'],
    'NATIVE_WORK_PRESENTATION_PROSE_FIELDS'
  );
  const out: NativeProseStyle = {};
  if (raw.surface !== undefined) {
    if (typeof raw.surface !== 'string' || !PROSE_SURFACE_SET.has(raw.surface)) {
      fail('NATIVE_WORK_PRESENTATION_PROSE_SURFACE');
    }
    out.surface = raw.surface as NativeProseSurface;
  }
  if (raw.typeface !== undefined) {
    if (typeof raw.typeface !== 'string' || !PROSE_TYPEFACE_SET.has(raw.typeface)) {
      fail('NATIVE_WORK_PRESENTATION_PROSE_TYPEFACE');
    }
    out.typeface = raw.typeface as NativeProseTypeface;
  }
  if (raw.frame !== undefined) {
    if (typeof raw.frame !== 'string' || !PROSE_FRAME_SET.has(raw.frame)) {
      fail('NATIVE_WORK_PRESENTATION_PROSE_FRAME');
    }
    out.frame = raw.frame as NativeProseFrame;
  }
  if (raw.dialogue !== undefined) {
    if (typeof raw.dialogue !== 'string' || !PROSE_DIALOGUE_SET.has(raw.dialogue)) {
      fail('NATIVE_WORK_PRESENTATION_PROSE_DIALOGUE');
    }
    out.dialogue = raw.dialogue as NativeProseDialogue;
  }
  if (raw.divider !== undefined) {
    if (typeof raw.divider !== 'string' || !PROSE_DIVIDER_SET.has(raw.divider)) {
      fail('NATIVE_WORK_PRESENTATION_PROSE_DIVIDER');
    }
    out.divider = raw.divider as NativeProseDivider;
  }
  if (raw.dropCap !== undefined) {
    if (typeof raw.dropCap !== 'boolean') {
      fail('NATIVE_WORK_PRESENTATION_PROSE_DROP_CAP');
    }
    out.dropCap = raw.dropCap;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function validateNativeStageStyle(value: unknown): NativeStageStyle | undefined {
  const raw = plainObject(
    value,
    ['aspect', 'framing', 'atmosphere'],
    'NATIVE_WORK_PRESENTATION_STAGE_FIELDS'
  );
  const out: NativeStageStyle = {};
  if (raw.aspect !== undefined) {
    if (typeof raw.aspect !== 'string' || !STAGE_ASPECT_SET.has(raw.aspect)) {
      fail('NATIVE_WORK_PRESENTATION_STAGE_ASPECT');
    }
    out.aspect = raw.aspect as NativeStageAspect;
  }
  if (raw.framing !== undefined) {
    if (typeof raw.framing !== 'string' || !STAGE_FRAMING_SET.has(raw.framing)) {
      fail('NATIVE_WORK_PRESENTATION_STAGE_FRAMING');
    }
    out.framing = raw.framing as NativeStageFraming;
  }
  if (raw.atmosphere !== undefined) {
    if (typeof raw.atmosphere !== 'string' || !VISUAL_ATMOSPHERE_SET.has(raw.atmosphere)) {
      fail('NATIVE_WORK_PRESENTATION_STAGE_ATMOSPHERE');
    }
    out.atmosphere = raw.atmosphere as NativeVisualAtmosphere;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function validateNativeFigureStyle(value: unknown): NativeFigureStyle | undefined {
  const raw = plainObject(
    value,
    ['style', 'defaultScale'],
    'NATIVE_WORK_PRESENTATION_FIGURE_FIELDS'
  );
  const out: NativeFigureStyle = {};
  if (raw.style !== undefined) {
    if (typeof raw.style !== 'string' || !FIGURE_STYLE_SET.has(raw.style)) {
      fail('NATIVE_WORK_PRESENTATION_FIGURE_STYLE');
    }
    out.style = raw.style as NativeFigureStyleName;
  }
  if (raw.defaultScale !== undefined) {
    if (typeof raw.defaultScale !== 'string' || !FIGURE_SCALE_SET.has(raw.defaultScale)) {
      fail('NATIVE_WORK_PRESENTATION_FIGURE_SCALE');
    }
    out.defaultScale = raw.defaultScale as NativeFigureScale;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function validateNativeReaderPresentation(
  value: unknown,
  colorPath = 'presentation.reader.colors'
): NativeReaderPresentation | undefined {
  const rawReader = plainObject(
    value,
    ['baseThemeId', 'colors', 'prose', 'stage', 'figure'],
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
      colors = validateThemeColors(rawReader.colors, colorPath);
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
  if (rawReader.prose !== undefined) {
    const prose = validateNativeProseStyle(rawReader.prose);
    if (prose) reader.prose = prose;
  }
  if (rawReader.stage !== undefined) {
    const stage = validateNativeStageStyle(rawReader.stage);
    if (stage) reader.stage = stage;
  }
  if (rawReader.figure !== undefined) {
    const figure = validateNativeFigureStyle(rawReader.figure);
    if (figure) reader.figure = figure;
  }
  return Object.keys(reader).length > 0 ? reader : undefined;
}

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
  if (typeof raw.role !== 'string' || !VISUAL_ROLE_SET.has(raw.role)) {
    fail('NATIVE_WORK_VISUAL_ASSET_ROLE');
  }
  const out: NativeVisualAsset = { role: raw.role as NativeVisualRole };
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
    if (typeof raw.expression !== 'string') fail('NATIVE_WORK_VISUAL_ASSET_EXPRESSION');
    const trimmed = raw.expression.trim();
    if (!trimmed || trimmed.length > 80) fail('NATIVE_WORK_VISUAL_ASSET_EXPRESSION');
    out.expression = trimmed;
  }
  if (raw.event !== undefined) {
    if (typeof raw.event !== 'string') fail('NATIVE_WORK_VISUAL_ASSET_EVENT');
    const trimmed = raw.event.trim();
    if (!trimmed || trimmed.length > 120) fail('NATIVE_WORK_VISUAL_ASSET_EVENT');
    out.event = trimmed;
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
    if (typeof raw.use !== 'string' || !VISUAL_USE_SET.has(raw.use)) {
      fail('NATIVE_WORK_VISUAL_ASSET_USE');
    }
    out.use = raw.use as NativeVisualUse;
  }
  if (raw.visibility !== undefined) {
    try {
      out.visibility = validateVisibilityRule(raw.visibility);
    } catch {
      fail('NATIVE_WORK_VISUAL_ASSET_VISIBILITY');
    }
  }
  if (raw.framing !== undefined) {
    const rawFraming = plainObject(
      raw.framing,
      ['focalX', 'focalY', 'scale'],
      'NATIVE_WORK_VISUAL_ASSET_FRAMING'
    );
    const framing: NativeVisualAssetFraming = {};
    if (rawFraming.focalX !== undefined) {
      if (
        typeof rawFraming.focalX !== 'number' ||
        !Number.isFinite(rawFraming.focalX) ||
        rawFraming.focalX < 0 ||
        rawFraming.focalX > 1
      ) {
        fail('NATIVE_WORK_VISUAL_ASSET_FRAMING');
      }
      framing.focalX = rawFraming.focalX;
    }
    if (rawFraming.focalY !== undefined) {
      if (
        typeof rawFraming.focalY !== 'number' ||
        !Number.isFinite(rawFraming.focalY) ||
        rawFraming.focalY < 0 ||
        rawFraming.focalY > 1
      ) {
        fail('NATIVE_WORK_VISUAL_ASSET_FRAMING');
      }
      framing.focalY = rawFraming.focalY;
    }
    if (rawFraming.scale !== undefined) {
      if (
        typeof rawFraming.scale !== 'number' ||
        !Number.isFinite(rawFraming.scale) ||
        rawFraming.scale < NATIVE_VISUAL_FRAMING_SCALE_MIN ||
        rawFraming.scale > NATIVE_VISUAL_FRAMING_SCALE_MAX
      ) {
        fail('NATIVE_WORK_VISUAL_ASSET_FRAMING');
      }
      framing.scale = rawFraming.scale;
    }
    if (Object.keys(framing).length > 0) out.framing = framing;
  }
  if (raw.alt !== undefined) {
    if (typeof raw.alt !== 'string') fail('NATIVE_WORK_VISUAL_ASSET_ALT');
    const trimmed = raw.alt.trim();
    if (!trimmed || trimmed.length > 300) fail('NATIVE_WORK_VISUAL_ASSET_ALT');
    out.alt = trimmed;
  }
  return out;
}

function validateVisualPreset(value: unknown, imageIds: ReadonlySet<string>): NativeVisualPreset {
  const raw = plainObject(
    value,
    ['mode', 'backdropImageId', 'actors', 'focusEntityId', 'focusIndex', 'atmosphere'],
    'NATIVE_WORK_VISUAL_PRESET_FIELDS'
  );
  const out: NativeVisualPreset = {};
  if (raw.mode !== undefined) {
    if (typeof raw.mode !== 'string' || !VISUAL_PRESET_MODE_SET.has(raw.mode)) {
      fail('NATIVE_WORK_VISUAL_PRESET_MODE');
    }
    out.mode = raw.mode as NativeVisualPresetMode;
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
    if (typeof raw.atmosphere !== 'string' || !VISUAL_ATMOSPHERE_SET.has(raw.atmosphere)) {
      fail('NATIVE_WORK_VISUAL_PRESET_ATMOSPHERE');
    }
    out.atmosphere = raw.atmosphere as NativeVisualAtmosphere;
  }
  return out;
}

export function validateNativeVisualDefinition(
  value: unknown,
  imageIds: ReadonlySet<string>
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
    if (typeof raw.defaultDensity !== 'string' || !VISUAL_DENSITY_SET.has(raw.defaultDensity)) {
      fail('NATIVE_WORK_VISUALS_DEFAULT_DENSITY');
    }
    out.defaultDensity = raw.defaultDensity as NativeVisualDensity;
  }
  if (raw.assets !== undefined) {
    const rawAssets = raw.assets;
    if (
      !rawAssets ||
      typeof rawAssets !== 'object' ||
      Array.isArray(rawAssets) ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(rawAssets))
    ) {
      fail('NATIVE_WORK_VISUALS_ASSETS');
    }
    const keys = Reflect.ownKeys(rawAssets);
    if (keys.length > NATIVE_WORK_MAX_IMAGES) fail('NATIVE_WORK_VISUALS_ASSETS_LIMIT');
    const assets: Record<string, NativeVisualAsset> = {};
    for (const key of keys) {
      if (typeof key !== 'string') fail('NATIVE_WORK_VISUALS_ASSET_KEY');
      const imageId = validId(key, 'NATIVE_WORK_VISUALS_ASSET_KEY');
      if (!imageIds.has(imageId)) fail('NATIVE_WORK_VISUAL_ASSET_IMAGE_REFERENCE');
      assets[imageId] = validateVisualAsset((rawAssets as Record<string, unknown>)[key]);
    }
    if (Object.keys(assets).length > 0) out.assets = assets;
  }
  if (raw.expressionAliases !== undefined) {
    const rawAliases = raw.expressionAliases;
    if (
      !rawAliases ||
      typeof rawAliases !== 'object' ||
      Array.isArray(rawAliases) ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(rawAliases))
    ) {
      fail('NATIVE_WORK_VISUALS_EXPRESSION_ALIASES');
    }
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
        (rawAliases as Record<string, unknown>)[key],
        NATIVE_VISUAL_MAX_EXPRESSION_ALIASES_PER_GROUP,
        'NATIVE_WORK_VISUALS_EXPRESSION_ALIAS_VALUES',
        80
      );
      if (synonyms.length > 0) expressionAliases[trimmedKey] = synonyms;
    }
    if (Object.keys(expressionAliases).length > 0) out.expressionAliases = expressionAliases;
  }
  if (raw.presets !== undefined) {
    const rawPresets = raw.presets;
    if (
      !rawPresets ||
      typeof rawPresets !== 'object' ||
      Array.isArray(rawPresets) ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(rawPresets))
    ) {
      fail('NATIVE_WORK_VISUALS_PRESETS');
    }
    const keys = Reflect.ownKeys(rawPresets);
    if (keys.length > NATIVE_VISUAL_MAX_PRESETS) fail('NATIVE_WORK_VISUALS_PRESETS_LIMIT');
    const presets: Record<string, NativeVisualPreset> = {};
    for (const key of keys) {
      if (typeof key !== 'string') fail('NATIVE_WORK_VISUALS_PRESET_KEY');
      const presetId = validId(key, 'NATIVE_WORK_VISUALS_PRESET_KEY');
      presets[presetId] = validateVisualPreset(
        (rawPresets as Record<string, unknown>)[key],
        imageIds
      );
    }
    if (Object.keys(presets).length > 0) out.presets = presets;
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
      if (typeof whenRaw.equals !== 'string') fail('NATIVE_WORK_VISUALS_VARIANT_EQUALS');
      const equals = whenRaw.equals.trim();
      if (!equals || equals.length > 200) fail('NATIVE_WORK_VISUALS_VARIANT_EQUALS');
      const reader =
        v.reader !== undefined
          ? validateNativeReaderPresentation(v.reader, `visuals.variants[${idx}].reader.colors`)
          : undefined;
      let defaultDensity: NativeVisualDensity | undefined;
      if (v.defaultDensity !== undefined) {
        if (typeof v.defaultDensity !== 'string' || !VISUAL_DENSITY_SET.has(v.defaultDensity)) {
          fail('NATIVE_WORK_VISUALS_VARIANT_DENSITY');
        }
        defaultDensity = v.defaultDensity as NativeVisualDensity;
      }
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

export function validateNativeWorkPresentation(value: unknown): NativeWorkPresentation | undefined {
  const raw = plainObject(value, ['reader', 'storyUi', 'css'], 'NATIVE_WORK_PRESENTATION_FIELDS');
  const out: NativeWorkPresentation = {};
  if (raw.reader !== undefined) {
    const reader = validateNativeReaderPresentation(raw.reader);
    if (reader) out.reader = reader;
  }
  if (raw.css !== undefined) {
    const rawCss = plainObject(
      raw.css,
      ['readerCss', 'viewCss'],
      'NATIVE_WORK_PRESENTATION_CSS_FIELDS'
    );
    const css: NativeWorkCssPresentation = {};
    if (rawCss.readerCss !== undefined) {
      if (
        typeof rawCss.readerCss !== 'string' ||
        rawCss.readerCss.length > MAX_WORK_CUSTOM_CSS_CHARS
      ) {
        fail('NATIVE_WORK_PRESENTATION_READER_CSS');
      }
      if (rawCss.readerCss.trim()) css.readerCss = rawCss.readerCss;
    }
    if (rawCss.viewCss !== undefined) {
      if (typeof rawCss.viewCss !== 'string' || rawCss.viewCss.length > MAX_WORK_CUSTOM_CSS_CHARS) {
        fail('NATIVE_WORK_PRESENTATION_VIEW_CSS');
      }
      if (rawCss.viewCss.trim()) css.viewCss = rawCss.viewCss;
    }
    if (Object.keys(css).length > 0) out.css = css;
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
  return out.reader || out.storyUi || out.css ? out : undefined;
}

export function validateNativeWorkFonts(value: unknown): NativeWorkFont[] | undefined {
  if (!Array.isArray(value) || value.length > MAX_WORK_FONTS) fail('NATIVE_WORK_FONTS_LIST');
  const seenIds = new Set<string>();
  const fonts: NativeWorkFont[] = value.map((item) => {
    const f = plainObject(
      item,
      ['id', 'family', 'title', 'blobHash', 'mime', 'weight', 'style', 'display'],
      'NATIVE_WORK_FONT_FIELDS'
    );
    const id = validId(f.id, 'NATIVE_WORK_FONT_ID');
    if (seenIds.has(id)) fail('NATIVE_WORK_FONT_DUPLICATE_ID');
    seenIds.add(id);
    if (typeof f.family !== 'string' || !f.family.trim() || f.family.trim().length > 100) {
      fail('NATIVE_WORK_FONT_FAMILY');
    }
    if (typeof f.title !== 'string' || !f.title.trim() || f.title.trim().length > 120) {
      fail('NATIVE_WORK_FONT_TITLE');
    }
    if (typeof f.blobHash !== 'string' || !/^[a-f0-9]{64}$/u.test(f.blobHash)) {
      fail('NATIVE_WORK_FONT_BLOB_HASH');
    }
    if (typeof f.mime !== 'string' || !(PACKAGE_FONT_MIMES as readonly string[]).includes(f.mime)) {
      fail('NATIVE_WORK_FONT_MIME');
    }
    const font: NativeWorkFont = {
      id,
      family: f.family.trim(),
      title: f.title.trim(),
      blobHash: f.blobHash,
      mime: f.mime as PackageFontMime,
    };
    if (f.weight !== undefined) {
      if (typeof f.weight !== 'string' || !/^[0-9 a-zA-Z-]{1,24}$/u.test(f.weight.trim())) {
        fail('NATIVE_WORK_FONT_WEIGHT');
      }
      font.weight = f.weight.trim();
    }
    if (f.style !== undefined) {
      if (f.style !== 'normal' && f.style !== 'italic') fail('NATIVE_WORK_FONT_STYLE');
      font.style = f.style;
    }
    if (f.display !== undefined) {
      if (!['swap', 'block', 'fallback', 'optional'].includes(String(f.display))) {
        fail('NATIVE_WORK_FONT_DISPLAY');
      }
      font.display = f.display as NonNullable<NativeWorkFont['display']>;
    }
    return font;
  });
  return fonts.length > 0 ? fonts : undefined;
}

export function validateNativeWorkAudio(value: unknown): NativeWorkAudioDefinition | undefined {
  const raw = plainObject(value, ['guideMd', 'tracks', 'themes'], 'NATIVE_WORK_AUDIO_FIELDS');
  const out: NativeWorkAudioDefinition = {};
  if (raw.guideMd !== undefined) {
    if (typeof raw.guideMd !== 'string' || raw.guideMd.length > 12_000) {
      fail('NATIVE_WORK_AUDIO_GUIDE');
    }
    if (raw.guideMd.trim()) out.guideMd = raw.guideMd;
  }
  const trackIds = new Set<string>();
  if (raw.tracks !== undefined) {
    if (!Array.isArray(raw.tracks) || raw.tracks.length > MAX_WORK_AUDIO_TRACKS) {
      fail('NATIVE_WORK_AUDIO_TRACKS_LIST');
    }
    const tracks: NativeWorkAudioTrack[] = raw.tracks.map((item) => {
      const t = plainObject(
        item,
        [
          'id',
          'kind',
          'title',
          'subtitle',
          'blobHash',
          'mime',
          'volume',
          'loop',
          'aliases',
          'tags',
        ],
        'NATIVE_WORK_AUDIO_TRACK_FIELDS'
      );
      const id = validId(t.id, 'NATIVE_WORK_AUDIO_TRACK_ID');
      if (trackIds.has(id)) fail('NATIVE_WORK_AUDIO_TRACK_DUPLICATE_ID');
      trackIds.add(id);
      if (t.kind !== 'bgm' && t.kind !== 'sfx') fail('NATIVE_WORK_AUDIO_TRACK_KIND');
      if (typeof t.title !== 'string' || !t.title.trim() || t.title.trim().length > 160) {
        fail('NATIVE_WORK_AUDIO_TRACK_TITLE');
      }
      if (typeof t.blobHash !== 'string' || !/^[a-f0-9]{64}$/u.test(t.blobHash)) {
        fail('NATIVE_WORK_AUDIO_TRACK_BLOB_HASH');
      }
      if (
        typeof t.mime !== 'string' ||
        !(PACKAGE_AUDIO_MIMES as readonly string[]).includes(t.mime)
      ) {
        fail('NATIVE_WORK_AUDIO_TRACK_MIME');
      }
      const track: NativeWorkAudioTrack = {
        id,
        kind: t.kind,
        title: t.title.trim(),
        blobHash: t.blobHash,
        mime: t.mime as PackageAudioMime,
      };
      if (t.subtitle !== undefined) {
        if (typeof t.subtitle !== 'string' || t.subtitle.length > 160) {
          fail('NATIVE_WORK_AUDIO_TRACK_SUBTITLE');
        }
        if (t.subtitle.trim()) track.subtitle = t.subtitle.trim();
      }
      if (t.volume !== undefined) {
        if (
          typeof t.volume !== 'number' ||
          !Number.isFinite(t.volume) ||
          t.volume < 0 ||
          t.volume > 1
        ) {
          fail('NATIVE_WORK_AUDIO_TRACK_VOLUME');
        }
        track.volume = t.volume;
      }
      if (t.loop !== undefined) {
        if (typeof t.loop !== 'boolean') fail('NATIVE_WORK_AUDIO_TRACK_LOOP');
        track.loop = t.loop;
      }
      if (t.aliases !== undefined) {
        const aliases = uniqueTagList(t.aliases, 24, 'NATIVE_WORK_AUDIO_TRACK_ALIASES', 80);
        if (aliases.length > 0) track.aliases = aliases;
      }
      if (t.tags !== undefined) {
        const tags = uniqueTagList(t.tags, 24, 'NATIVE_WORK_AUDIO_TRACK_TAGS', 80);
        if (tags.length > 0) track.tags = tags;
      }
      return track;
    });
    if (tracks.length > 0) out.tracks = tracks;
  }
  if (raw.themes !== undefined) {
    if (
      !raw.themes ||
      typeof raw.themes !== 'object' ||
      Array.isArray(raw.themes) ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(raw.themes))
    ) {
      fail('NATIVE_WORK_AUDIO_THEMES');
    }
    const keys = Reflect.ownKeys(raw.themes);
    if (keys.length > MAX_WORK_AUDIO_THEMES) fail('NATIVE_WORK_AUDIO_THEMES_LIMIT');
    const themeIdSet = new Set<string>();
    for (const k of keys) {
      if (typeof k !== 'string' || !isValidNativeWorkId(k)) fail('NATIVE_WORK_AUDIO_THEME_ID');
      themeIdSet.add(k);
    }
    const themes: Record<string, NativeWorkAudioTheme> = {};
    for (const key of themeIdSet) {
      const th = plainObject(
        (raw.themes as Record<string, unknown>)[key],
        ['label', 'trackIds', 'followUpThemeIds', 'dailyFirstTrack', 'crossfadeMs'],
        'NATIVE_WORK_AUDIO_THEME_FIELDS'
      );
      if (typeof th.label !== 'string' || !th.label.trim() || th.label.trim().length > 120) {
        fail('NATIVE_WORK_AUDIO_THEME_LABEL');
      }
      const refs = uniqueIdList(th.trackIds, 64, 'NATIVE_WORK_AUDIO_THEME_TRACKS');
      if (refs.length === 0 || refs.some((ref) => !trackIds.has(ref))) {
        fail('NATIVE_WORK_AUDIO_THEME_TRACK_REFERENCE');
      }
      const theme: NativeWorkAudioTheme = {
        label: th.label.trim(),
        trackIds: refs,
      };
      if (th.followUpThemeIds !== undefined) {
        const followUps = uniqueIdList(
          th.followUpThemeIds,
          32,
          'NATIVE_WORK_AUDIO_THEME_FOLLOW_UPS'
        );
        if (followUps.some((ref) => !themeIdSet.has(ref))) {
          fail('NATIVE_WORK_AUDIO_THEME_FOLLOW_UP_REFERENCE');
        }
        if (followUps.length > 0) theme.followUpThemeIds = followUps;
      }
      if (th.dailyFirstTrack !== undefined) {
        if (typeof th.dailyFirstTrack !== 'boolean') fail('NATIVE_WORK_AUDIO_THEME_DAILY');
        theme.dailyFirstTrack = th.dailyFirstTrack;
      }
      if (th.crossfadeMs !== undefined) {
        if (
          typeof th.crossfadeMs !== 'number' ||
          !Number.isSafeInteger(th.crossfadeMs) ||
          th.crossfadeMs < 0 ||
          th.crossfadeMs > 10_000
        ) {
          fail('NATIVE_WORK_AUDIO_THEME_CROSSFADE');
        }
        theme.crossfadeMs = th.crossfadeMs;
      }
      themes[key] = theme;
    }
    if (Object.keys(themes).length > 0) out.themes = themes;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function renderNativeWorkAudioGuide(audio?: NativeWorkAudioDefinition): string {
  if (!audio) return '';
  const bgmTracks = (audio.tracks ?? []).filter((t) => t.kind === 'bgm');
  const sfxTracks = (audio.tracks ?? []).filter((t) => t.kind === 'sfx');
  const themeEntries = Object.entries(audio.themes ?? {});
  if (bgmTracks.length === 0 && sfxTracks.length === 0 && !audio.guideMd?.trim()) return '';

  const lines: string[] = [];
  if (audio.guideMd?.trim()) {
    lines.push(audio.guideMd.trim());
  }
  if (themeEntries.length > 0) {
    lines.push(
      `Available BGM themes (emit \`{{bgm::ThemeId}}\` inline or set \`sceneState.bgm\`; use \`{{bgm::stop}}\` for silence): ${themeEntries
        .map(([id, th]) => `\`${id}\` (${th.label})`)
        .join(', ')}`
    );
  } else if (bgmTracks.length > 0) {
    lines.push(
      `Available BGM tracks (emit \`{{bgm::TrackId}}\` inline or set \`sceneState.bgm\`; use \`{{bgm::stop}}\` for silence): ${bgmTracks
        .map((t) => `\`${t.id}\` (${t.title})`)
        .join(', ')}`
    );
  }
  if (sfxTracks.length > 0) {
    lines.push(
      `Available sound effects (emit \`{{sfx::SfxId}}\` at the moment of the sound): ${sfxTracks
        .map((t) => `\`${t.id}\` (${t.title})`)
        .join(', ')}`
    );
  }
  return lines.join('\n');
}

export function toReaderWorkPresentation(
  presentation?: NativeWorkPresentation,
  visuals?: NativeVisualDefinition,
  extras?: {
    fonts?: NativeWorkFont[];
    audio?: NativeWorkAudioDefinition;
    views?: NativeCustomViewDefinition[];
    scripts?: ReaderWorkScriptBundle;
    openings?: WorkScriptOpeningSummary[];
    scriptImages?: WorkScriptImageEntry[];
    scriptEntities?: WorkScriptEntitySummary[];
  }
): ReaderWorkPresentation | undefined {
  const storyUi: ReaderWorkPresentation['storyUi'] = {};
  if (presentation?.storyUi?.baseStyle !== undefined) {
    storyUi.baseStyle = presentation.storyUi.baseStyle;
  }
  if (presentation?.storyUi?.tokens !== undefined) {
    storyUi.tokens = presentation.storyUi.tokens;
  }
  if (presentation?.storyUi?.looks && Object.keys(presentation.storyUi.looks).length > 0) {
    storyUi.looks = presentation.storyUi.looks;
  }
  const readerVisuals: ReaderWorkPresentation['visuals'] = {};
  if (visuals?.defaultDensity !== undefined) {
    readerVisuals.defaultDensity = visuals.defaultDensity;
  }
  if (visuals?.variants && visuals.variants.length > 0) {
    readerVisuals.variants = visuals.variants;
  }
  const hasStoryUi = Object.keys(storyUi).length > 0;
  const hasReader = Boolean(presentation?.reader);
  const hasCss = Boolean(
    presentation?.css && (presentation.css.readerCss || presentation.css.viewCss)
  );
  const hasVisuals = Object.keys(readerVisuals).length > 0;
  const hasFonts = Boolean(extras?.fonts?.length);
  const readerAudio: ReaderWorkPresentation['audio'] =
    extras?.audio &&
    (extras.audio.tracks?.length ||
      (extras.audio.themes && Object.keys(extras.audio.themes).length > 0))
      ? {
          ...(extras.audio.tracks?.length ? { tracks: extras.audio.tracks } : {}),
          ...(extras.audio.themes && Object.keys(extras.audio.themes).length > 0
            ? { themes: extras.audio.themes }
            : {}),
        }
      : undefined;
  const hasViews = Boolean(extras?.views?.length);
  const hasScripts = Boolean(extras?.scripts?.modules.length);
  const hasOpenings = Boolean(extras?.openings?.length);
  if (
    !hasReader &&
    !hasStoryUi &&
    !hasCss &&
    !hasVisuals &&
    !hasFonts &&
    !readerAudio &&
    !hasViews &&
    !hasScripts &&
    !hasOpenings
  ) {
    return undefined;
  }
  return {
    ...(hasReader ? { reader: presentation!.reader } : {}),
    ...(hasStoryUi ? { storyUi } : {}),
    ...(hasCss ? { css: presentation!.css } : {}),
    ...(hasVisuals ? { visuals: readerVisuals } : {}),
    ...(hasFonts ? { fonts: extras!.fonts } : {}),
    ...(readerAudio ? { audio: readerAudio } : {}),
    ...(hasViews ? { views: extras!.views } : {}),
    ...(hasScripts ? { scripts: extras!.scripts } : {}),
    ...(hasOpenings ? { openings: extras!.openings } : {}),
    ...(hasScripts && extras?.scriptImages?.length ? { scriptImages: extras.scriptImages } : {}),
    ...(hasScripts && extras?.scriptEntities?.length
      ? { scriptEntities: extras.scriptEntities }
      : {}),
  };
}

const PACKAGE_BLOB_HASH_URL_RE = /\/api\/package-image-blobs\/([a-f0-9]{64})/giu;

export function isOpeningCoverImageAllowed(
  work: Pick<NativeWork, 'portraitImageId' | 'visuals'>,
  image: Pick<PackageImage, 'id' | 'allowedUse'>
): boolean {
  const assetMeta =
    work.visuals?.assets && Object.hasOwn(work.visuals.assets, image.id)
      ? work.visuals.assets[image.id]
      : undefined;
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
    const assetMeta =
      visuals?.assets && Object.hasOwn(visuals.assets, image.id)
        ? visuals.assets[image.id]
        : undefined;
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

export function findRestrictedVisualGuideBlobHashes(
  guideMd: string | undefined,
  images: readonly Pick<PackageImage, 'id' | 'blobHash' | 'allowedUse'>[],
  visuals?: Pick<NativeVisualDefinition, 'assets'>
): string[] {
  if (!guideMd) return [];
  const restricted = collectRestrictedVisualBlobHashes(images, visuals);
  if (restricted.size === 0) return [];
  const found: string[] = [];
  for (const match of guideMd.matchAll(PACKAGE_BLOB_HASH_URL_RE)) {
    const hash = match[1]!.toLowerCase();
    if (restricted.has(hash) && !found.includes(hash)) {
      found.push(hash);
    }
  }
  return found;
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
      'documents',
      'controls',
      'startSetup',
      'presentation',
      'visuals',
      'fonts',
      'audio',
      'views',
      'scripts',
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
      ['id', 'title', 'textMd', 'staging', 'card', 'visualPresetId'],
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
    const visualPresetId =
      o.visualPresetId !== undefined
        ? validId(o.visualPresetId, 'NATIVE_WORK_OPENING_VISUAL_PRESET_ID')
        : undefined;
    return {
      id,
      title: o.title,
      textMd: o.textMd,
      ...(o.staging !== undefined ? { staging: validateNativeOpeningStaging(o.staging) } : {}),
      ...(card && Object.keys(card).length > 0 ? { card } : {}),
      ...(visualPresetId !== undefined ? { visualPresetId } : {}),
    };
  });

  let defaultOpeningId: string | null | undefined;
  if (raw.defaultOpeningId === null) {
    defaultOpeningId = null;
  } else if (raw.defaultOpeningId !== undefined) {
    defaultOpeningId = validId(raw.defaultOpeningId, 'NATIVE_WORK_DEFAULT_OPENING_ID');
    if (!openingIds.has(defaultOpeningId)) fail('NATIVE_WORK_DEFAULT_OPENING_REFERENCE');
  }

  let documents: NativeWorkDocument[] | undefined;
  if (raw.documents !== undefined) {
    if (!Array.isArray(raw.documents) || raw.documents.length > NATIVE_WORK_MAX_DOCUMENTS) {
      fail('NATIVE_WORK_DOCUMENTS_LIMIT');
    }
    const documentIds = new Set<string>();
    const validatedDocs: NativeWorkDocument[] = raw.documents.map((item) => {
      const d = plainObject(
        item,
        ['id', 'title', 'summary', 'tags', 'entityIds', 'visibility', 'mode', 'textMd'],
        'NATIVE_WORK_DOCUMENT_FIELDS'
      );
      const id = validId(d.id, 'NATIVE_WORK_DOCUMENT_ID');
      if (documentIds.has(id)) fail('NATIVE_WORK_DOCUMENT_DUPLICATE_ID');
      documentIds.add(id);
      if (typeof d.title !== 'string' || !d.title.trim() || d.title.length > 200) {
        fail('NATIVE_WORK_DOCUMENT_TITLE');
      }
      if (typeof d.textMd !== 'string' || d.textMd.length > SOURCE_TEXT_MAX_CHARS) {
        fail('NATIVE_WORK_DOCUMENT_TEXT');
      }
      let summary: string | undefined;
      if (d.summary !== undefined) {
        if (typeof d.summary !== 'string') fail('NATIVE_WORK_DOCUMENT_SUMMARY');
        const trimmedSummary = d.summary.trim();
        if (trimmedSummary.length > 500) fail('NATIVE_WORK_DOCUMENT_SUMMARY');
        if (trimmedSummary.length > 0) summary = trimmedSummary;
      }
      const tags =
        d.tags !== undefined
          ? uniqueTagList(d.tags, NATIVE_WORK_MAX_TAGS, 'NATIVE_WORK_DOCUMENT_TAGS', 80)
          : undefined;
      const entityIds =
        d.entityIds !== undefined
          ? uniqueIdList(d.entityIds, NATIVE_WORK_MAX_CAST_IDS, 'NATIVE_WORK_DOCUMENT_ENTITIES')
          : undefined;
      let visibility: VisibilityRule | undefined;
      if (d.visibility !== undefined) {
        try {
          visibility = validateVisibilityRule(d.visibility);
        } catch {
          fail('NATIVE_WORK_DOCUMENT_VISIBILITY');
        }
      }
      let mode: NativeDocumentMode | undefined;
      if (d.mode !== undefined) {
        if (typeof d.mode !== 'string' || !DOCUMENT_MODE_SET.has(d.mode)) {
          fail('NATIVE_WORK_DOCUMENT_MODE');
        }
        mode = d.mode as NativeDocumentMode;
      }
      return {
        id,
        title: d.title.trim(),
        ...(summary !== undefined ? { summary } : {}),
        ...(tags && tags.length > 0 ? { tags } : {}),
        ...(entityIds && entityIds.length > 0 ? { entityIds } : {}),
        ...(visibility !== undefined ? { visibility } : {}),
        ...(mode !== undefined ? { mode } : {}),
        textMd: d.textMd,
      };
    });
    if (validatedDocs.length > 0) documents = validatedDocs;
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
  const fonts = raw.fonts !== undefined ? validateNativeWorkFonts(raw.fonts) : undefined;
  const audio = raw.audio !== undefined ? validateNativeWorkAudio(raw.audio) : undefined;
  const views = raw.views !== undefined ? validateNativeCustomViews(raw.views) : undefined;
  const scripts = raw.scripts !== undefined ? validateNativeWorkScripts(raw.scripts) : undefined;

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
  const imagesById = new Map(images.map((img) => [img.id, img]));
  const visuals =
    raw.visuals !== undefined ? validateNativeVisualDefinition(raw.visuals, imageIds) : undefined;
  let portraitImageId: string | undefined;
  if (raw.portraitImageId !== undefined) {
    portraitImageId = validId(raw.portraitImageId, 'NATIVE_WORK_PORTRAIT_ID');
    const portrait = imagesById.get(portraitImageId);
    if (!portrait || portrait.allowedUse === 'inline') fail('NATIVE_WORK_PORTRAIT_REFERENCE');
    if (
      visuals?.assets &&
      Object.hasOwn(visuals.assets, portraitImageId) &&
      visuals.assets[portraitImageId]?.visibility &&
      visuals.assets[portraitImageId]!.visibility!.kind !== 'public'
    ) {
      fail('NATIVE_WORK_PORTRAIT_RESTRICTED');
    }
  }
  if (
    visuals?.guideMd &&
    findRestrictedVisualGuideBlobHashes(visuals.guideMd, images, visuals).length > 0
  ) {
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
    ...(documents ? { documents } : {}),
    ...(controls ? { controls } : {}),
    ...(startSetup ? { startSetup } : {}),
    ...(presentation ? { presentation } : {}),
    ...(visuals ? { visuals } : {}),
    ...(fonts ? { fonts } : {}),
    ...(audio ? { audio } : {}),
    ...(views && views.length > 0 ? { views } : {}),
    ...(scripts ? { scripts } : {}),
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
  entityIdMap: ReadonlyMap<string, string>,
  epistemicIdMap?: ReadonlyMap<string, string>
): NativeWork {
  const mapId = (id: string) => entityIdMap.get(id) ?? id;
  const mapEpistemicId = (id: string) => epistemicIdMap?.get(id) ?? id;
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
  if (next.documents) {
    next.documents = next.documents.map((doc) => ({
      ...doc,
      ...(doc.entityIds ? { entityIds: mapList(doc.entityIds) } : {}),
      ...(doc.visibility?.kind === 'known-by'
        ? {
            visibility: { kind: 'known-by' as const, entityIds: mapList(doc.visibility.entityIds) },
          }
        : doc.visibility?.kind === 'requires-secret'
          ? {
              visibility: {
                kind: 'requires-secret' as const,
                secretId: mapEpistemicId(doc.visibility.secretId),
              },
            }
          : {}),
    }));
  }
  if (next.visuals?.assets) {
    for (const asset of Object.values(next.visuals.assets)) {
      if (asset.entityId !== undefined) asset.entityId = mapId(asset.entityId);
      if (asset.locationId !== undefined) asset.locationId = mapId(asset.locationId);
      if (asset.visibility?.kind === 'known-by') {
        asset.visibility = {
          kind: 'known-by',
          entityIds: mapList(asset.visibility.entityIds),
        };
      } else if (asset.visibility?.kind === 'requires-secret') {
        asset.visibility = {
          kind: 'requires-secret',
          secretId: mapEpistemicId(asset.visibility.secretId),
        };
      }
    }
  }
  if (next.visuals?.presets) {
    for (const preset of Object.values(next.visuals.presets)) {
      if (preset.focusEntityId !== undefined) preset.focusEntityId = mapId(preset.focusEntityId);
      if (preset.actors) {
        preset.actors = preset.actors.map((actor) => ({
          ...actor,
          ...(actor.entityId !== undefined ? { entityId: mapId(actor.entityId) } : {}),
        }));
      }
    }
  }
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
  if (next.documents) {
    next.documents = next.documents.map((doc) => {
      let docChanged = false;
      const nextDoc: NativeWorkDocument = { ...doc };
      if (nextDoc.entityIds) {
        const filtered = nextDoc.entityIds.filter((item) => item !== entityId);
        if (filtered.length !== nextDoc.entityIds.length) {
          if (filtered.length > 0) nextDoc.entityIds = filtered;
          else delete nextDoc.entityIds;
          docChanged = true;
        }
      }
      if (
        nextDoc.visibility?.kind === 'known-by' &&
        nextDoc.visibility.entityIds.includes(entityId)
      ) {
        const remaining = nextDoc.visibility.entityIds.filter((id) => id !== entityId);
        nextDoc.visibility =
          remaining.length > 0
            ? { kind: 'known-by', entityIds: remaining }
            : { kind: 'author-only' };
        docChanged = true;
      }
      if (docChanged) changed = true;
      return docChanged ? nextDoc : doc;
    });
  }
  if (next.visuals?.assets) {
    for (const asset of Object.values(next.visuals.assets)) {
      if (asset.entityId === entityId) {
        delete asset.entityId;
        changed = true;
      }
      if (asset.locationId === entityId) {
        delete asset.locationId;
        changed = true;
      }
      if (asset.visibility?.kind === 'known-by' && asset.visibility.entityIds.includes(entityId)) {
        const remaining = asset.visibility.entityIds.filter((id) => id !== entityId);
        asset.visibility =
          remaining.length > 0
            ? { kind: 'known-by', entityIds: remaining }
            : { kind: 'author-only' };
        changed = true;
      }
    }
  }
  if (next.visuals?.presets) {
    for (const preset of Object.values(next.visuals.presets)) {
      if (preset.focusEntityId === entityId) {
        delete preset.focusEntityId;
        changed = true;
      }
      if (preset.actors) {
        preset.actors = preset.actors.map((actor) => {
          if (actor.entityId !== entityId) return actor;
          changed = true;
          const { entityId: _removed, ...restActor } = actor;
          return restActor;
        });
      }
    }
  }
  return { work: next, changed };
}

export function pruneNativeWorkEpistemicId(
  work: NativeWork,
  epistemicId: string
): { work: NativeWork; changed: boolean } {
  let changed = false;
  const next = structuredClone(work);
  if (next.documents) {
    next.documents = next.documents.map((doc) => {
      if (doc.visibility?.kind === 'requires-secret' && doc.visibility.secretId === epistemicId) {
        changed = true;
        return { ...doc, visibility: { kind: 'author-only' as const } };
      }
      return doc;
    });
  }
  if (next.visuals?.assets) {
    for (const asset of Object.values(next.visuals.assets)) {
      if (
        asset.visibility?.kind === 'requires-secret' &&
        asset.visibility.secretId === epistemicId
      ) {
        asset.visibility = { kind: 'author-only' };
        changed = true;
      }
    }
  }
  return { work: next, changed };
}

export function usesNativeWorkV7Fields(work: Pick<NativeWork, 'scripts' | 'views'>): boolean {
  if (work.scripts !== undefined && work.scripts.modules.length > 0) return true;
  if (
    work.views?.some(
      (view) => view.placement === 'dock' || view.dock !== undefined || view.renderMode === 'script'
    )
  ) {
    return true;
  }
  return false;
}

export function usesNativeWorkV6Fields(
  work: Pick<NativeWork, 'presentation' | 'fonts' | 'audio' | 'views'>
): boolean {
  if (work.fonts !== undefined && work.fonts.length > 0) return true;
  if (work.views !== undefined && work.views.length > 0) return true;
  if (work.presentation?.css !== undefined) return true;
  if (
    work.audio !== undefined &&
    Boolean(
      work.audio.guideMd ||
        work.audio.tracks?.length ||
        (work.audio.themes && Object.keys(work.audio.themes).length > 0)
    )
  ) {
    return true;
  }
  return false;
}

export function usesNativeWorkV5Fields(
  work: Pick<NativeWork, 'openings' | 'documents' | 'presentation' | 'visuals'>
): boolean {
  if (work.documents !== undefined && work.documents.length > 0) return true;
  if (work.visuals !== undefined && Object.keys(work.visuals).length > 0) return true;
  const reader = work.presentation?.reader;
  if (reader?.prose !== undefined || reader?.stage !== undefined || reader?.figure !== undefined) {
    return true;
  }
  return work.openings.some((opening) => opening.visualPresetId !== undefined);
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
  if (next.visuals) {
    if (next.visuals.assets && Object.hasOwn(next.visuals.assets, imageId)) {
      delete next.visuals.assets[imageId];
      if (Object.keys(next.visuals.assets).length === 0) delete next.visuals.assets;
      changed = true;
    }
    if (next.visuals.presets) {
      for (const preset of Object.values(next.visuals.presets)) {
        if (preset.backdropImageId === imageId) {
          delete preset.backdropImageId;
          changed = true;
        }
        if (preset.actors?.length) {
          const originalActors = preset.actors;
          let nextFocusIndex = preset.focusIndex;
          const nextActors: NativeVisualPresetActor[] = [];
          for (let i = 0; i < originalActors.length; i++) {
            const actor = originalActors[i]!;
            if (actor.imageId === imageId) {
              changed = true;
              if (nextFocusIndex !== undefined) {
                if (i === preset.focusIndex) nextFocusIndex = undefined;
                else if (i < preset.focusIndex!) nextFocusIndex--;
              }
            } else {
              nextActors.push(actor);
            }
          }
          if (nextActors.length !== originalActors.length) {
            if (nextActors.length > 0) {
              preset.actors = nextActors;
              if (nextFocusIndex !== undefined) preset.focusIndex = nextFocusIndex;
              else delete preset.focusIndex;
            } else {
              delete preset.actors;
              delete preset.focusIndex;
            }
          }
        }
      }
    }
    if (Object.keys(next.visuals).length === 0) {
      delete next.visuals;
    }
  }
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
  if (next.visuals?.assets) {
    const remappedAssets: Record<string, NativeVisualAsset> = {};
    for (const [id, asset] of Object.entries(next.visuals.assets)) {
      remappedAssets[mapId(id)] = asset;
    }
    next.visuals.assets = remappedAssets;
  }
  if (next.visuals?.presets) {
    for (const preset of Object.values(next.visuals.presets)) {
      if (preset.backdropImageId !== undefined) {
        preset.backdropImageId = mapId(preset.backdropImageId);
      }
      if (preset.actors) {
        preset.actors = preset.actors.map((actor) => ({
          ...actor,
          imageId: mapId(actor.imageId),
        }));
      }
    }
  }
  return next;
}
