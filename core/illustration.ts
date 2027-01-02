import type {
  IllustrationStoryboard,
  IllustrationTarget,
  IllustrationMoment,
  SelectedIllustrationMoment,
  IllustrationPlacementInput,
  IllustrationDisplay,
} from './illustration-storyboard.js';
import { IllustrationError } from './illustration-errors.js';
export { IllustrationError } from './illustration-errors.js';
export {
  ILLUSTRATION_EXCERPT_TOKENS,
  illustrationExcerptLimits,
  excerptScene,
  type IllustrationPlan,
  type NovelAIPromptTargetMode,
  novelAIPromptTargetMode,
  novelAIRuntimePromptNote,
  type IllustrationScene,
  ILLUSTRATION_CONTEXT_GUARD,
  ILLUSTRATION_ADULT_FICTION_CONTEXT,
  sanitizeIllustrationRefusalReason,
  appendIllustrationContractNote,
  ILLUSTRATION_VISUAL_DIRECTION,
  ILLUSTRATION_PROMPT_FIELDS,
  CODEX_ILLUSTRATION_PROMPT_FIELDS,
  novelAIIllustrationPromptFields,
  sharedIllustrationDirectorContract,
  singleCutOutputContract,
  ILLUSTRATION_PROMPT_CONTRACT,
  CODEX_ILLUSTRATION_PROMPT_CONTRACT,
  novelAIIllustrationPromptContract,
  NOVELAI_ILLUSTRATION_PROMPT_CONTRACT,
  directingModeContractAddendum,
  illustrationPromptRequest,
  novelAIIllustrationPromptRequest,
  codexIllustrationPromptRequest,
  parseNovelAICharacters,
  parseNovelAIReferences,
  parseNovelAIPromptFields,
  applyNovelAICrossCharacterNegatives,
  finalizeIllustrationPrompt,
  parseIllustrationPromptFields,
  parseIllustrationPlan,
  CODEX_PREPARED_ILLUSTRATION_INSTRUCTIONS,
  CODEX_REFINE_ILLUSTRATION_INSTRUCTIONS,
  codexRefineIllustrationInstructions,
  CODEX_ILLUSTRATION_OUTPUT_SCHEMA,
  type IllustrationInputReference,
  illustrationReferenceLabels,
  codexPreparedIllustrationText,
  parseCodexIllustrationCaption,
} from './illustration-prompts.js';
export {
  type PartialIllustrationPromptResult,
  parsePartialIllustrationPrompt,
  illustrationPromptContinuationRequest,
  parseContinuedIllustrationPlan,
} from './illustration-partial-json.js';
export {
  parseComfyWorkflow,
  fillComfyWorkflow,
  detectComfyWorkflowPlaceholders,
  randomComfySeed,
  COMFY_PLACEHOLDERS,
  type ComfyWorkflow,
  type ComfyWorkflowNode,
} from './illustration-workflow.js';
export {
  ILLUSTRATION_ASPECT_SIZES,
  DEFAULT_ALLOWED_ASPECTS,
  ILLUSTRATION_DIRECTING_MODES,
  isIllustrationAspectSizeId,
  isIllustrationDirectingMode,
  isValidIllustrationCropRect,
  normalizeIllustrationCropRect,
  resolveIllustrationAspectSize,
  outfitPartsSummary,
  promoteLegacyOutfitPrompt,
  fixNovelAIEmphasisSpacing,
  splitPromptSegments,
  dedupeTagSegments,
  joinTagList,
  composeFixedPrompt,
  extractContinuitySummary,
  selectNovelAIReferences,
  type IllustrationAspectSizeId,
  type IllustrationAspectMode,
  type IllustrationCropRect,
  type IllustrationDirectingMode,
  type CompileIllustrationOptions,
} from './illustration-compiler.js';
import {
  promoteLegacyOutfitPrompt,
  type IllustrationAspectMode,
  type IllustrationAspectSizeId,
  type IllustrationCropRect,
  type IllustrationDirectingMode,
} from './illustration-compiler.js';
import type { IllustrationCharacterGender } from './illustration-profiles.js';
import type { Usage } from './types.js';
import type { IllustrationPresetStamp } from './illustration-presets.js';
import type { ModelRef, ModelSnapshot } from './product.js';
import { IMAGE_INPUT_MAX_BYTES } from '#contracts';
import { DEFAULT_ILLUSTRATION_MAX_PER_SOURCE } from './illustration-cuts.js';
import {
  NOVELAI_CHARACTER_REFERENCE_MODES,
  NOVELAI_EFFORTS,
  NOVELAI_NOISE_SCHEDULES,
  NOVELAI_REFERENCE_SELECTION_POLICIES,
  NOVELAI_SAMPLERS,
  NOVELAI_UC_PRESETS,
  type NovelAICharacterPrompt,
  type NovelAICharacterReferenceMode,
  type NovelAIEffort,
  type NovelAINoiseSchedule,
  type NovelAIReferenceSelectionPolicy,
  type NovelAIReferenceSettings,
  type NovelAIRenderSettings,
  type NovelAISampler,
  type NovelAIUcPreset,
} from './novelai-settings.js';

export const ILLUSTRATION_GENERATORS = [
  'none',
  'codex',
  'comfyui',
  'novelai',
  'nanobanana',
  'fixture',
] as const;
export type IllustrationGenerator = (typeof ILLUSTRATION_GENERATORS)[number];
export type ActiveIllustrationGenerator = Exclude<IllustrationGenerator, 'none'>;
export const ILLUSTRATION_REFERENCE_ROLES = ['character', 'style', 'outfit'] as const;
export type IllustrationReferenceRole = (typeof ILLUSTRATION_REFERENCE_ROLES)[number];
export const ILLUSTRATION_IMAGE_MIMES = ['image/png', 'image/jpeg', 'image/webp'] as const;
export type IllustrationImageMime = (typeof ILLUSTRATION_IMAGE_MIMES)[number];
export const ILLUSTRATION_MAX_IMAGE_BYTES = IMAGE_INPUT_MAX_BYTES;
export {
  DEFAULT_ILLUSTRATION_MAX_PER_SOURCE,
  ILLUSTRATION_MAX_PER_SOURCE,
} from './illustration-cuts.js';
export const ILLUSTRATION_MAX_AUTO_RETRIES = 5;

export const COMFYUI_ALLOWED_AUTH_ENV_PREFIXES = ['UIMORI_COMFYUI_', 'COMFYUI_', 'COMFY_'] as const;

export function isAllowedComfyAuthorizationEnv(value: string): boolean {
  if (!value) return true;
  if (value.length > 128 || !/^[A-Za-z_][A-Za-z0-9_]*$/u.test(value)) return false;
  return COMFYUI_ALLOWED_AUTH_ENV_PREFIXES.some((prefix) => value.startsWith(prefix));
}

export function validateComfyAuthorizationEnv(value: string): string {
  const trimmed = value.trim();
  if (!isAllowedComfyAuthorizationEnv(trimmed)) {
    throw new IllustrationError('COMFYUI_CREDENTIAL_ENV_INVALID');
  }
  return trimmed;
}

export type IllustrationSettings = {
  revision: number;
  generator?: 'fixture';
  automatic: boolean;
  maxPerSource: number;
  /** @deprecated Keep 'fixed' plans without minTargets for 1.x. New ranges use 'auto'. */
  automaticCountMode: 'fixed' | 'auto';
  automaticMinTargets: number;
  automaticMaxTargets: number;
  maxAutoRetries: number;
  refusalFallbackModel: ModelRef | null;
  storyboardFallbackModel: ModelRef | null;
  codex: {
    model: ModelRef | null;
    useReferences: boolean;
    refinePrompt: boolean;
  };
  comfyui: {
    baseUrl: string;
    authorizationEnv: string;
    timeoutMs: number;
    pollIntervalMs: number;
  };
  novelai: NovelAIRenderSettings & NovelAIReferenceSettings;
};
export type IllustrationSettingsView = IllustrationSettings & {
  novelaiTokenConfigured: boolean;
  promptModel: ModelRef | null;
};
export function defaultIllustrationSettings(): IllustrationSettings {
  return {
    revision: 1,
    automatic: false,
    maxPerSource: DEFAULT_ILLUSTRATION_MAX_PER_SOURCE,
    automaticCountMode: 'auto',
    automaticMinTargets: 0,
    automaticMaxTargets: DEFAULT_ILLUSTRATION_MAX_PER_SOURCE,
    maxAutoRetries: 1,
    refusalFallbackModel: null,
    storyboardFallbackModel: null,
    codex: { model: null, useReferences: true, refinePrompt: false },
    comfyui: {
      baseUrl: '',
      authorizationEnv: '',
      timeoutMs: 300_000,
      pollIntervalMs: 1000,
    },
    novelai: {
      model: 'nai-diffusion-5-full',
      width: 832,
      height: 1216,
      steps: 28,
      scale: 5.2,
      cfgRescale: 0.3,
      sampler: 'k_euler_ancestral',
      noiseSchedule: 'karras',
      qualityToggle: true,
      ucPreset: 0,
      varietyPlus: false,
      effort: 'high',
      timeoutMs: 120_000,
      characterReference: false,
      referenceMode: 'character',
      referencePreferSameOutfit: false,
      referenceStrength: 0.6,
      referenceFidelity: 1,
      referenceSelection: 'ai',
    },
  };
}
export function normalizeIllustrationSettings(
  raw: Partial<IllustrationSettings> | null | undefined
): IllustrationSettings {
  const defaults = defaultIllustrationSettings();
  if (!raw || typeof raw !== 'object') return defaults;
  const { promptModel: _codexPromptModel, ...rawCodex } = (raw.codex ?? {}) as Record<
    string,
    unknown
  >;
  const { promptModel: _comfyPromptModel, ...rawComfy } = (raw.comfyui ?? {}) as Record<
    string,
    unknown
  >;
  const { promptModel: _naiPromptModel, ...rawNai } = (raw.novelai ?? {}) as Record<
    string,
    unknown
  >;
  const sampler = NOVELAI_SAMPLERS.includes(rawNai.sampler as NovelAISampler)
    ? (rawNai.sampler as NovelAISampler)
    : defaults.novelai.sampler;
  const noiseSchedule = NOVELAI_NOISE_SCHEDULES.includes(
    rawNai.noiseSchedule as NovelAINoiseSchedule
  )
    ? (rawNai.noiseSchedule as NovelAINoiseSchedule)
    : defaults.novelai.noiseSchedule;
  const ucPreset = NOVELAI_UC_PRESETS.includes(rawNai.ucPreset as NovelAIUcPreset)
    ? (rawNai.ucPreset as NovelAIUcPreset)
    : defaults.novelai.ucPreset;
  const effort = NOVELAI_EFFORTS.includes(rawNai.effort as NovelAIEffort)
    ? (rawNai.effort as NovelAIEffort)
    : defaults.novelai.effort;
  const referenceMode = NOVELAI_CHARACTER_REFERENCE_MODES.includes(
    rawNai.referenceMode as NovelAICharacterReferenceMode
  )
    ? (rawNai.referenceMode as NovelAICharacterReferenceMode)
    : defaults.novelai.referenceMode;
  const referenceSelection = NOVELAI_REFERENCE_SELECTION_POLICIES.includes(
    rawNai.referenceSelection as NovelAIReferenceSelectionPolicy
  )
    ? (rawNai.referenceSelection as NovelAIReferenceSelectionPolicy)
    : defaults.novelai.referenceSelection;
  return {
    ...defaults,
    ...raw,
    refusalFallbackModel: raw.refusalFallbackModel ?? null,
    storyboardFallbackModel: raw.storyboardFallbackModel ?? null,
    codex: { ...defaults.codex, ...(rawCodex as Partial<IllustrationSettings['codex']>) },
    comfyui: { ...defaults.comfyui, ...(rawComfy as Partial<IllustrationSettings['comfyui']>) },
    novelai: {
      ...defaults.novelai,
      ...(rawNai as Partial<IllustrationSettings['novelai']>),
      sampler,
      noiseSchedule,
      ucPreset,
      effort,
      cfgRescale:
        typeof rawNai.cfgRescale === 'number' && Number.isFinite(rawNai.cfgRescale)
          ? Math.max(0, Math.min(1, rawNai.cfgRescale))
          : defaults.novelai.cfgRescale,
      qualityToggle:
        typeof rawNai.qualityToggle === 'boolean'
          ? rawNai.qualityToggle
          : defaults.novelai.qualityToggle,
      varietyPlus:
        typeof rawNai.varietyPlus === 'boolean' ? rawNai.varietyPlus : defaults.novelai.varietyPlus,
      referenceMode,
      referencePreferSameOutfit:
        typeof rawNai.referencePreferSameOutfit === 'boolean'
          ? rawNai.referencePreferSameOutfit
          : defaults.novelai.referencePreferSameOutfit,
      referenceStrength:
        typeof rawNai.referenceStrength === 'number' && Number.isFinite(rawNai.referenceStrength)
          ? Math.max(0, Math.min(5, rawNai.referenceStrength))
          : defaults.novelai.referenceStrength,
      referenceFidelity:
        typeof rawNai.referenceFidelity === 'number' && Number.isFinite(rawNai.referenceFidelity)
          ? Math.max(0, Math.min(1, rawNai.referenceFidelity))
          : defaults.novelai.referenceFidelity,
      referenceSelection,
    },
  };
}

export type IllustrationReference = {
  ref: string;
  role: IllustrationReferenceRole;
  crop?: IllustrationCropRect;
};
export type IllustrationOutfitSlot = {
  id: string;
  label: string;
  prompt: string;
  referenceRef?: string;
  referenceImageId?: string;
  referenceCrop?: IllustrationCropRect;
};
export type IllustrationCharacterProfile = {
  id: string;
  name: string;
  gender?: IllustrationCharacterGender;
  appearance: string;
  referenceRef?: string;
  referenceCrop?: IllustrationCropRect;
  outfits?: IllustrationOutfitSlot[];
  activeOutfitId?: string;
};

export type IllustrationSceneCharacterProfile = {
  name: string;
  gender?: IllustrationCharacterGender;
  appearance: string;
  activeOutfit?: {
    label: string;
    prompt: string;
  };
};

export function sceneCharacterProfile(
  profile: Pick<
    IllustrationCharacterProfile,
    'name' | 'gender' | 'appearance' | 'outfits' | 'activeOutfitId'
  >
): IllustrationSceneCharacterProfile {
  const activeSlot = profile.outfits?.find((slot) => slot.id === profile.activeOutfitId);
  const outfitPrompt = activeSlot
    ? promoteLegacyOutfitPrompt(
        activeSlot.prompt,
        (activeSlot as IllustrationOutfitSlot & { parts?: unknown }).parts
      )
    : '';
  const formattedOutfit =
    activeSlot && outfitPrompt ? { label: activeSlot.label, prompt: outfitPrompt } : undefined;
  return {
    name: profile.name,
    ...(profile.gender ? { gender: profile.gender } : {}),
    appearance: profile.appearance.trim(),
    ...(formattedOutfit ? { activeOutfit: formattedOutfit } : {}),
  };
}
export type IllustrationReferences = {
  chatId: string;
  revision: number;
  references: IllustrationReference[];
  characterProfiles: IllustrationCharacterProfile[];
  defaultCharacterProfiles: IllustrationCharacterProfile[];
  chatCharacterProfiles: IllustrationCharacterProfile[];
};
export type FrozenIllustrationReference = IllustrationReference & {
  title: string;
  mime: string;
  hash: string;
  url: string;
};

export type IllustrationCodexInput = {
  model: ModelSnapshot;
  references: FrozenIllustrationReference[];
  refinePrompt?: boolean;
  promptModel: ModelSnapshot;
};
export type IllustrationJobInput = {
  version: 1;
  unplacedMoment?: Pick<IllustrationTarget, 'focus' | 'visualBrief'>;
  characterProfiles?: IllustrationCharacterProfile[];
  visualCanon?: { name: string; appearance: string }[];
  research?: {
    packages?: import('./risu-content.js').AttachmentPackage[];
    attachments?: import('./risu-content.js').ContentAttachment[];
    packagesHash?: string;
    prior: { id: string; sourceHash: string; caption: string; prompt: string }[];
  };
  sceneAppearanceNotes?: string[];
  task: 'plan' | 'render' | 'placement';
  plan?: {
    maxTargets: number;
    minTargets?: number;
    requestKey?: string;
    existingTargets: IllustrationMoment[];
    selectedMoments?: SelectedIllustrationMoment[];
    direction?: string;
  };
  redraw?: { changeRequest: string; originalPrompt?: IllustrationPrompt; revisedPrompt?: string };
  directingMode?: IllustrationDirectingMode;
  reroll?: {
    reusePrompt?: boolean;
    seed?: number;
    seed2?: number;
    aspectOverride?: IllustrationAspectSizeId;
    img2img?: { imageHash: string; strength: number; noise?: number };
  };
  target?: IllustrationTarget;
  placement?: IllustrationPlacementInput;
  generator: ActiveIllustrationGenerator;
  settingsRevision: number;
  preset?: IllustrationPresetStamp;
  styleGuidance: string;
  maxAutoRetries: number;
  refusalFallbackModel?: ModelSnapshot;
  storyboardFallbackModel?: ModelSnapshot;
  codex?: Omit<IllustrationCodexInput, 'promptModel'> & { promptModel?: ModelSnapshot };
  comfyui?: {
    baseUrl: string;
    authorizationEnv: string;
    workflow: string;
    timeoutMs: number;
    pollIntervalMs: number;
    fixedPositivePrefix?: string;
    fixedPositiveSuffix?: string;
    fixedNegative?: string;
    negativeGuidance: string;
    aspectMode?: IllustrationAspectMode;
    allowedAspects?: IllustrationAspectSizeId[];
    promptModel: ModelSnapshot;
    references?: FrozenIllustrationReference[];
  };
  novelai?: NovelAIRenderSettings & {
    fixedPositivePrefix?: string;
    fixedPositiveSuffix?: string;
    fixedNegative?: string;
    negativeGuidance: string;
    aspectMode?: IllustrationAspectMode;
    allowedAspects?: IllustrationAspectSizeId[];
    promptModel: ModelSnapshot;
    references?: FrozenIllustrationReference[];
    referenceMode?: NovelAICharacterReferenceMode;
    referencePreferSameOutfit?: boolean;
    referenceStrength?: number;
    referenceFidelity?: number;
    referenceSelection?: NovelAIReferenceSelectionPolicy;
  };
  fixture?: { failures: number; delayMs: number };
};
export type IllustrationStatus =
  | 'queued'
  | 'running'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'interrupted';
export type IllustrationStage =
  | 'preparation'
  | 'planning'
  | 'placement'
  | 'prompt'
  | 'generate'
  | 'store'
  | 'reconcile';
export type IllustrationCompiledDiagnostic = {
  generator: ActiveIllustrationGenerator;
  directingMode: IllustrationDirectingMode;
  model?: string;
  width?: number;
  height?: number;
  aspect?: IllustrationAspectSizeId;
  seed?: number;
  seed2?: number;
  prompt?: string;
  negativePrompt?: string;
  characters?: NovelAICharacterPrompt[];
  references?: number;
  reusedPrompt?: boolean;
  img2imgStrength?: number;
};
export type IllustrationDiagnostic = {
  stage: IllustrationStage;
  storyboard?: IllustrationStoryboard;
  afterByTarget?: Record<string, string | null>;
  code?: string;
  refusalReason?: string;
  failureLabel?: string;
  attempts: string[];
  retries: { attempt: number; code: string; at: string }[];
  skipped?: string;
  prompt?: IllustrationPrompt;
  compiled?: IllustrationCompiledDiagnostic;
  promptRequestHash?: string;
  revisedPrompt?: string | null;
  comfyui?: {
    promptId?: string;
    submission?: 'not-sent' | 'uncertain' | 'accepted' | 'rejected' | 'finished';
    httpStatus?: number;
    nodeErrors?: { nodeId: string; classType: string; messages: string[] }[];
    statusMessages?: string[];
  };
  novelai?: {
    httpStatus?: number;
    message?: string;
    retryAfterMs?: number;
    seed?: number;
    references?: number;
  };
  codex?: {
    usageLimit?: { limitId: string; resetsAt: number | null };
    unavailableReason?: string;
  };
  partialRecovery?: {
    reason: string;
    salvagedTargets?: number;
    continuedTargets?: number;
    splitFallback?: boolean;
    refusalFallback?: boolean;
    fallbackModel?: string;
    promptContinued?: boolean;
    captionFallback?: boolean;
  };
  refusedModelIds?: string[];
  copiedFrom?: { jobId: string; attemptIds: string[] };
};
export type IllustrationImage = {
  id: string;
  width?: number;
  height?: number;
  url: string;
  mime: string;
  hash: string;
  position: number;
  caption: string;
  prompt?: string;
  revisedPrompt?: string;
};
export type Illustration = {
  unplacedMoment?: Pick<IllustrationTarget, 'focus' | 'visualBrief'>;
  generatedSourceHash?: string;
  id: string;
  task: 'plan' | 'render' | 'placement';
  target?: Omit<IllustrationTarget, 'prompt' | 'visualBrief'>;
  display?: IllustrationDisplay;
  chatId: string;
  sourceRevision: string;
  sourceHash: string;
  origin: 'automatic' | 'manual';
  generator: ActiveIllustrationGenerator;
  preset?: IllustrationPresetStamp;
  status: IllustrationStatus;
  attempt: number;
  maxAutoRetries: number;
  error: string | null;
  diagnostic?: IllustrationDiagnostic;
  hasStoredPrompt?: boolean;
  images: IllustrationImage[];
  createdAt: string;
  updatedAt: string;
};

export type IllustrationDetail = Illustration & { usage: Usage; modelTitle?: string };
export type IllustrationUsageReport = {
  total: Usage;
  stages: Record<Illustration['task'], Usage>;
};

const retryableCodes = new Set([
  'COMFYUI_EXECUTION_FAILED',
  'CODEX_IMAGE_NOT_GENERATED',
  'CODEX_BUSY',
  'NOVELAI_BUSY',
  'NOVELAI_UNREACHABLE',
  'ILLUSTRATION_PROMPT_CODEX_BUSY',
  'ILLUSTRATION_PROMPT_INVALID',
  'FIXTURE_FAILURE',
]);
const NOVELAI_BUSY_MIN_AUTO_RETRIES = 5;
export function isRetryableIllustrationCode(code: string): boolean {
  return retryableCodes.has(code);
}
export function effectiveIllustrationAutoRetries(code: string, configuredMax: number): number {
  if (configuredMax <= 0) return 0;
  return code === 'NOVELAI_BUSY'
    ? Math.max(configuredMax, NOVELAI_BUSY_MIN_AUTO_RETRIES)
    : configuredMax;
}

export function detectImageMime(bytes: Uint8Array): IllustrationImageMime | null {
  if (
    bytes.length >= 8 &&
    [137, 80, 78, 71, 13, 10, 26, 10].every((value, index) => bytes[index] === value)
  )
    return 'image/png';
  if (bytes.length >= 4 && bytes[0] === 255 && bytes[1] === 216) return 'image/jpeg';
  if (
    bytes.length >= 12 &&
    String.fromCharCode(...bytes.subarray(0, 4)) === 'RIFF' &&
    String.fromCharCode(...bytes.subarray(8, 12)) === 'WEBP'
  )
    return 'image/webp';
  return null;
}

export function isValidIllustrationImage(
  bytes: Uint8Array,
  mime: unknown
): mime is IllustrationImageMime {
  return (
    ILLUSTRATION_IMAGE_MIMES.includes(mime as IllustrationImageMime) &&
    bytes.length > 0 &&
    bytes.length <= ILLUSTRATION_MAX_IMAGE_BYTES &&
    detectImageMime(bytes) === mime
  );
}

export type IllustrationPrompt = {
  prompt: string;
  rawPrompt?: string;
  negativePrompt: string;
  rawNegativePrompt?: string;
  caption: string;
  characters?: NovelAICharacterPrompt[];
  rawCharacters?: NovelAICharacterPrompt[];
  references?: number[];
  aspect?: IllustrationAspectSizeId;
};
