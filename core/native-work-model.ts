import type { CreativePolicy } from './creative-policy.js';
import type { NativeCustomViewDefinition } from './custom-views.js';
import type { VisibilityRule } from './narrative-entities.js';
import type { PackageImage } from './package-images.js';
import type { PackageModuleRef } from './package-features.js';
import type { PackageAudioMime, PackageFontMime } from './package-media.js';
import { RISU_ASSET_MAX } from './risu-limits.js';
import type { BuiltinThemeId, ThemeDefinition } from './themes.js';
import type { TranslationGuideTerm } from './translation-guide.js';
import type { WorkField } from './work-fields.js';
import type {
  NativeWorkScripts,
  ReaderWorkScriptBundle,
  WorkScriptEntitySummary,
  WorkScriptImageEntry,
  WorkScriptOpeningSummary,
} from './work-script-types.js';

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
  crossfadeMs?: number;
};
export type NativeWorkAudioDefinition = {
  guideMd?: string;
  tracks?: NativeWorkAudioTrack[];
  themes?: Record<string, NativeWorkAudioTheme>;
};
export type NativeWorkPresentation = {
  reader?: NativeReaderPresentation;
  css?: NativeWorkCssPresentation;
};
export type ReaderWorkPresentation = {
  reader?: NativeReaderPresentation;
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
  hidden?: boolean;
};

export type NativeWorkPolicyInheritance = {
  perspective?: boolean;
  authorship?: boolean;
  form?: boolean;
  context?: boolean;
};

export const NATIVE_DOCUMENT_MODES = ['canon', 'on-demand'] as const;
export type NativeDocumentMode = (typeof NATIVE_DOCUMENT_MODES)[number];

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
  modules?: PackageModuleRef[];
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
