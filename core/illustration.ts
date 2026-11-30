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
  parseComfyWorkflow,
  fillComfyWorkflow,
  detectComfyWorkflowPlaceholders,
  randomComfySeed,
  COMFY_PLACEHOLDERS,
  type ComfyWorkflow,
  type ComfyWorkflowNode,
} from './illustration-workflow.js';
export {
  COMFY_PROMPT_CODECS,
  isComfyPromptCodec,
  compileAnimaText,
  compileIlxlText,
  compileNaturalText,
  compileComfyPromptBundle,
  type ComfyPromptCodec,
  type ComfyPromptBundleInput,
  type ComfyPromptBundle,
} from './illustration-codecs.js';
export {
  ILLUSTRATION_ASPECT_SIZES,
  DEFAULT_ALLOWED_ASPECTS,
  OUTFIT_PARTS,
  ILLUSTRATION_FRAMINGS,
  ILLUSTRATION_FACINGS,
  ILLUSTRATION_DIRECTING_MODES,
  OUTFIT_PART_FRAMING_WEIGHTS,
  isIllustrationAspectSizeId,
  isIllustrationDirectingMode,
  normalizeAllowedAspects,
  resolveIllustrationAspectSize,
  outfitPartsSummary,
  hasOutfitParts,
  fixNovelAIEmphasisSpacing,
  splitPromptSegments,
  dedupeTagSegments,
  joinTagList,
  composeFixedPrompt,
  compileOutfitForFraming,
  pruneHiddenAppearanceTraits,
  stripSubjectCountTags,
  parseStructuredIllustrationCut,
  compileStructuredCut,
  extractSelectiveContinuitySummary,
  selectNovelAIReferences,
  type IllustrationAspectSizeId,
  type IllustrationAspectMode,
  type IllustrationDirectingMode,
  type OutfitPart,
  type IllustrationOutfitParts,
  type IllustrationFraming,
  type IllustrationFacing,
  type StructuredSceneSpec,
  type StructuredCharacterSpec,
  type StructuredIllustrationCut,
  type CompilerCharacterProfile,
  type CompileIllustrationOptions,
} from './illustration-compiler.js';
import {
  compileStructuredCut,
  composeFixedPrompt,
  hasOutfitParts,
  isIllustrationAspectSizeId,
  joinTagList,
  outfitPartsSummary,
  parseStructuredIllustrationCut,
  type CompileIllustrationOptions,
  type IllustrationAspectMode,
  type IllustrationAspectSizeId,
  type IllustrationDirectingMode,
  type IllustrationOutfitParts,
  type StructuredIllustrationCut,
} from './illustration-compiler.js';
import type { IllustrationCharacterGender } from './illustration-profiles.js';
import type { Usage } from './types.js';
import type { IllustrationPresetStamp } from './illustration-presets.js';
import { modelRequestFields } from './model-request-fields.js';
import type { ModelRef, ModelSnapshot } from './product.js';
import type { Json, ProviderRequest } from './transport.js';
import { IMAGE_INPUT_MAX_BYTES } from './image-limits.js';
import { contextBudgetForModel } from './context-budget.js';
import { textTokenExcerpt } from './text-tokens.js';
import {
  NOVELAI_MAX_CHARACTERS,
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

export const ILLUSTRATION_GENERATORS = ['none', 'codex', 'comfyui', 'novelai', 'fixture'] as const;
export type IllustrationGenerator = (typeof ILLUSTRATION_GENERATORS)[number];
export type ActiveIllustrationGenerator = Exclude<IllustrationGenerator, 'none'>;
export const ILLUSTRATION_REFERENCE_ROLES = ['character', 'style', 'outfit'] as const;
export type IllustrationReferenceRole = (typeof ILLUSTRATION_REFERENCE_ROLES)[number];
export const ILLUSTRATION_IMAGE_MIMES = ['image/png', 'image/jpeg', 'image/webp'] as const;
export type IllustrationImageMime = (typeof ILLUSTRATION_IMAGE_MIMES)[number];
export const ILLUSTRATION_MAX_IMAGE_BYTES = IMAGE_INPUT_MAX_BYTES;
export { ILLUSTRATION_MAX_PER_SOURCE } from './illustration-cuts.js';
export const ILLUSTRATION_MAX_AUTO_RETRIES = 5;
export const ILLUSTRATION_EXCERPT_TOKENS = {
  scene: 8000,
  target: 2000,
  bot: 2000,
  persona: 1000,
} as const;

export type IllustrationSettings = {
  revision: number;
  generator?: 'fixture';
  automatic: boolean;
  maxPerSource: number;
  automaticCountMode: 'fixed' | 'auto';
  automaticMinTargets: number;
  automaticMaxTargets: number;
  maxAutoRetries: number;
  codex: {
    model: ModelRef | null;
    useReferences: boolean;
    refinePrompt: boolean;
    promptModel: ModelRef | null;
  };
  comfyui: {
    baseUrl: string;
    authorizationEnv: string;
    timeoutMs: number;
    pollIntervalMs: number;
    promptModel: ModelRef | null;
  };
  novelai: NovelAIRenderSettings &
    NovelAIReferenceSettings & {
      promptModel: ModelRef | null;
    };
};
export type IllustrationSettingsView = IllustrationSettings & { novelaiTokenConfigured: boolean };
export function defaultIllustrationSettings(): IllustrationSettings {
  return {
    revision: 1,
    automatic: false,
    maxPerSource: 10,
    automaticCountMode: 'auto',
    automaticMinTargets: 0,
    automaticMaxTargets: 10,
    maxAutoRetries: 1,
    codex: { model: null, useReferences: true, refinePrompt: false, promptModel: null },
    comfyui: {
      baseUrl: '',
      authorizationEnv: '',
      timeoutMs: 300_000,
      pollIntervalMs: 1000,
      promptModel: null,
    },
    novelai: {
      model: 'nai-diffusion-5-full',
      width: 832,
      height: 1216,
      steps: 28,
      scale: 5.5,
      cfgRescale: 0.45,
      sampler: 'k_euler_ancestral',
      noiseSchedule: 'karras',
      qualityToggle: true,
      ucPreset: 0,
      varietyPlus: false,
      effort: 'high',
      timeoutMs: 120_000,
      promptModel: null,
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
  const rawNai = (raw.novelai ?? {}) as Record<string, unknown>;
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
    codex: { ...defaults.codex, ...(raw.codex ?? {}) },
    comfyui: { ...defaults.comfyui, ...(raw.comfyui ?? {}) },
    novelai: {
      ...defaults.novelai,
      ...(raw.novelai ?? {}),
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

export type IllustrationReference = { ref: string; role: IllustrationReferenceRole };
export type IllustrationOutfitSlot = {
  id: string;
  label: string;
  prompt: string;
  parts?: IllustrationOutfitParts;
};
export type IllustrationCharacterProfile = {
  id: string;
  name: string;
  gender?: IllustrationCharacterGender;
  appearance: string;
  referenceRef?: string;
  outfits?: IllustrationOutfitSlot[];
  activeOutfitId?: string;
};

export function effectiveCharacterAppearance(
  profile: Pick<IllustrationCharacterProfile, 'appearance' | 'outfits' | 'activeOutfitId'>
): string {
  const base = profile.appearance.trim();
  const activeOutfit = profile.outfits?.find(
    (slot) =>
      slot.id === profile.activeOutfitId && (slot.prompt.trim() || hasOutfitParts(slot.parts))
  );
  if (!activeOutfit) return base;
  const outfitText = hasOutfitParts(activeOutfit.parts)
    ? outfitPartsSummary(activeOutfit.parts)
    : activeOutfit.prompt.trim();
  return base ? `${base}; active outfit (${activeOutfit.label}): ${outfitText}` : outfitText;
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
    packages?: import('./risu-content.js').RisuContent[];
    attachments?: import('./risu-content.js').ContentAttachment[];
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
  };
  target?: IllustrationTarget;
  placement?: IllustrationPlacementInput;
  generator: ActiveIllustrationGenerator;
  settingsRevision: number;
  preset?: IllustrationPresetStamp;
  styleGuidance: string;
  maxAutoRetries: number;
  codex?: Omit<IllustrationCodexInput, 'promptModel'> & { promptModel?: ModelSnapshot };
  comfyui?: {
    baseUrl: string;
    authorizationEnv: string;
    workflow: string;
    timeoutMs: number;
    pollIntervalMs: number;
    promptCodec?: import('./illustration-codecs.js').ComfyPromptCodec;
    fixedPositivePrefix?: string;
    fixedPositiveSuffix?: string;
    fixedNegative?: string;
    ilxlPositivePrefix?: string;
    ilxlNegative?: string;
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
  | 'content-check'
  | 'placement'
  | 'prompt'
  | 'generate'
  | 'store'
  | 'reconcile';
export type IllustrationContentCheck = {
  status: 'allowed' | 'blocked' | 'unavailable';
  inputHash: string;
  score?: number;
  code?: string;
};
export type IllustrationCompiledDiagnostic = {
  generator: ActiveIllustrationGenerator;
  directingMode: IllustrationDirectingMode;
  model?: string;
  codec?: import('./illustration-codecs.js').ComfyPromptCodec;
  width?: number;
  height?: number;
  aspect?: IllustrationAspectSizeId;
  seed?: number;
  seed2?: number;
  prompt?: string;
  negativePrompt?: string;
  promptIlxl?: string;
  negativeIlxl?: string;
  characters?: NovelAICharacterPrompt[];
  references?: number;
  reusedPrompt?: boolean;
};
export type IllustrationDiagnostic = {
  contentCheck?: IllustrationContentCheck;
  stage: IllustrationStage;
  storyboard?: IllustrationStoryboard;
  afterByTarget?: Record<string, string | null>;
  code?: string;
  attempts: string[];
  retries: { attempt: number; code: string; at: string }[];
  skipped?: string;
  prompt?: IllustrationPrompt;
  compiled?: IllustrationCompiledDiagnostic;
  promptFallback?: 'jev';
  promptRequestHash?: string;
  revisedPrompt?: string | null;
  comfyui?: {
    promptId?: string;
    submission?: 'not-sent' | 'uncertain' | 'accepted' | 'rejected' | 'finished';
    httpStatus?: number;
    nodeErrors?: { nodeId: string; classType: string; messages: string[] }[];
    statusMessages?: string[];
  };
  novelai?: { httpStatus?: number; message?: string; seed?: number; references?: number };
  codex?: {
    usageLimit?: { limitId: string; resetsAt: number | null };
    unavailableReason?: string;
  };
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
export function isRetryableIllustrationCode(code: string): boolean {
  return retryableCodes.has(code);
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

export function excerptScene(
  text: string,
  maxTokens: number = ILLUSTRATION_EXCERPT_TOKENS.scene
): string {
  return textTokenExcerpt(text, maxTokens, {
    side: 'end',
    marker: '[Earlier text omitted]\n',
  }).text;
}

const isRecord = (value: unknown): value is Record<string, Json> =>
  !!value && typeof value === 'object' && !Array.isArray(value);

export type IllustrationPrompt = {
  prompt: string;
  negativePrompt: string;
  rawNegativePrompt?: string;
  caption: string;
  characters?: NovelAICharacterPrompt[];
  references?: number[];
  aspect?: IllustrationAspectSizeId;
  structured?: StructuredIllustrationCut;
};
export type IllustrationPlan =
  | { kind: 'skip'; reason: string }
  | { kind: 'generate'; prompt: IllustrationPrompt };
export type IllustrationScene = {
  text: string;
  characterProfiles?: Pick<IllustrationCharacterProfile, 'name' | 'gender' | 'appearance'>[];
  sceneAppearanceNotes?: string[];
  styleGuidance: string;
  negativeGuidance: string;
  aspectMode?: IllustrationAspectMode;
  allowedAspects?: IllustrationAspectSizeId[];
  directingMode?: IllustrationDirectingMode;
  bot: string | null;
  persona: string | null;
  allowSkip: boolean;
  visualCanon?: { name: string; appearance: string }[];
  targeted?: boolean;
  direction?: string;
  redraw?: IllustrationJobInput['redraw'];
  references?: readonly Pick<CodexIllustrationInputReference, 'role' | 'label'>[];
};
export const ILLUSTRATION_VISUAL_DIRECTION =
  'Objective visual decomposition of an authored literary passage. The scene determines subjects and events; use profiles for fixed identity, active outfit slots and appearance notes for current attire/continuity, and visualCanon across cuts (current scene overrides prior clothing/pose/setting). Prefer concrete, visible objects, textures, lighting and body language over vague adjectives ("cool", "beautiful", "detailed"). Reflect age and identity faithfully; omit unknown traits. Follow style guidance.';

const ILLUSTRATION_ASPECT_FIELD =
  'aspect (optional): When allowedAspects is provided, pick one ID from allowedAspects based on visual flow, framing, gaze, lying alignment, and negative space—never actor count alone (portrait=832x1216, landscape=1216x832, tall=896x1152, wide=1152x896, square=1024x1024).';
const ILLUSTRATION_FRAMING_FIELD =
  'framing: One of portrait, upper_body, cowboy_shot, feet_out_of_frame, full_body, lower_body, eye_focus, hand_focus, foot_focus. The host automatically prunes hidden outfit parts and unseen head/face traits from profiles according to framing and facing.';

export const ILLUSTRATION_PROMPT_FIELDS = [
  'Return structured scene JSON so the host compiler can assemble tags in optimal order, apply framing-based outfit pruning, and inject fixed preset tags cleanly.',
  ILLUSTRATION_ASPECT_FIELD,
  ILLUSTRATION_FRAMING_FIELD,
  'scene: {"subjectCount"?: string, "camera"?: string[], "environment"?: string[], "objects"?: string[], "prose"?: string}. Keep camera/environment/objects as concise English visual tags. Use prose (at most 120 chars) ONLY for spatial layout, lighting direction, materials, or atmosphere not captured by tags—never repeat tags or clothing.',
  `characters (optional, omit when no visible people, at most ${NOVELAI_MAX_CHARACTERS}): [{"name"?: string, "subject": "girl"|"boy"|"other", "framing"?: string, "facing"?: "front"|"side"|"back", "appearance"?: string, "outfitOverride"?: string, "pose"?: string[], "expression"?: string[], "state"?: string[], "interactions"?: string[], "objects"?: string[], "prose"?: string}]. Match "name" to characterProfiles so the host injects fixed appearance and framing-filtered active outfits automatically; set outfitOverride ONLY when the scene explicitly changes attire. Keep character prose under 120 chars for grip/contact/action direction only.`,
  'negativePrompt: Combine explicit exclusions from styleGuidance and negativeGuidance into a concise English list. Keep exclusions short and concrete.',
].join('\n\n');
const ILLUSTRATION_CAPTION_FIELD =
  'caption: one sentence in the language of the scene, under 200 characters, describing what the illustration shows. Only when allowSkip is true and the scene has no moment worth an illustration (no visual change, abstract discussion, near-duplicate of routine dialogue), return {"decision":"skip","reason": string} instead; when allowSkip is false always return a prompt. Keep the illustration free of text overlays and speech bubbles.';
export const ILLUSTRATION_PROMPT_CONTRACT = [
  'Write a structured ComfyUI illustration cut for the supplied story scene. When the input specifies a focus, depict that exact moment without selecting another. Otherwise pick the most visually striking, illustratable moment. Return only JSON: {"aspect"?: string, "framing"?: string, "scene": {"subjectCount"?: string, "camera"?: string[], "environment"?: string[], "objects"?: string[], "prose"?: string}, "characters"?: [{"name"?: string, "subject": string, "framing"?: string, "facing"?: string, "appearance"?: string, "outfitOverride"?: string, "pose"?: string[], "expression"?: string[], "state"?: string[], "interactions"?: string[], "objects"?: string[], "prose"?: string}], "negativePrompt": string, "caption": string}.',
  ILLUSTRATION_VISUAL_DIRECTION,
  ILLUSTRATION_PROMPT_FIELDS,
  ILLUSTRATION_CAPTION_FIELD,
].join('\n\n');
export const CODEX_ILLUSTRATION_PROMPT_FIELDS = [
  'prompt: Write a self-contained natural-language description of this moment for the image generator. Include the composition, lighting, mood and relevant style requirements.',
  'When the passage mixes intense or mature elements with emotional or atmospheric beats, frame the illustration around safe visual storytelling (expressions, gaze, silhouette, lighting, setting, and emotional closeness) rather than refusing or depicting explicit content.',
  'Only the image generator sees the reference images. Refer to their supplied labels: use character references for appearance and style references for rendering.',
].join('\n\n');
export const CODEX_ILLUSTRATION_PROMPT_CONTRACT = [
  'Write a natural-language image prompt for Codex to illustrate the supplied story scene. When the input specifies a focus, depict that exact moment without selecting another. Otherwise pick the most visually striking, illustratable moment. Return only JSON: {"prompt": string, "caption": string}.',
  ILLUSTRATION_VISUAL_DIRECTION,
  CODEX_ILLUSTRATION_PROMPT_FIELDS,
  ILLUSTRATION_CAPTION_FIELD,
].join('\n\n');
// https://docs.novelai.net/en/image/tags, /en/image/strengthening-weakening and
// /en/image/multiplecharacters (2026-11-20).
export const NOVELAI_ILLUSTRATION_PROMPT_FIELDS = [
  'NovelAI V5 grammar: lower-case English tags with spaces (not underscores), optionally followed by short natural-language prose (≤120 chars). Numeric emphasis is 1.3::tags ::, values below 1 weaken, and negative weights like -1::hat :: suppress a specific unwanted element inline. Follow any NovelAI-specific grammar in styleGuidance and preserve requested artist:, complexity (low/medium/high/ultra complexity), year tags, and weights verbatim.',
  ILLUSTRATION_ASPECT_FIELD,
  ILLUSTRATION_FRAMING_FIELD,
  'scene: {"subjectCount"?: string, "camera"?: string[], "environment"?: string[], "objects"?: string[], "prose"?: string}. Shared scene only: start subjectCount with counts like "2girls, 1boy", put camera/framing in camera, setting/time/weather/lighting/mood/style in environment, background props in objects, and brief spatial/lighting prose (≤120 chars) in prose. Leave individual appearance and actions to characters.',
  `characters: One entry per visible person, at most ${NOVELAI_MAX_CHARACTERS}, ordered left to right and top to bottom; omit for scenes without people. Match "name" to characterProfiles so the host automatically injects fixed traits and framing-filtered active outfits; set "outfitOverride" ONLY when the scene explicitly changes clothes, and "appearance" ONLY for unlisted/temporary visual traits. Start subject with "girl", "boy" or "other" (no number). Use "facing" ("front"|"side"|"back") so facing-away shots hide eyes/face tags cleanly. Mark interactions with "source#action", "target#action", or "mutual#action" (e.g. "source#hug", "target#hug"). Put brief contact/grip/action prose (≤120 chars) in prose without repeating tags or outfits. Put traits that must not leak onto this person in negativePrompt. Give each character a position {x, y} from 0.1 to 0.9 (x left to right, y top to bottom) or "auto" to let NovelAI place that character freely, or omit position for all of them.`,
  'negativePrompt: Combine explicit exclusions from styleGuidance and negativeGuidance into a concise list of English tags for the whole image. When only one property is unwanted, prefer describing the intended state positively or using inline negative weight.',
  'references: When attachedReferences is present, list the attachment numbers of the character, style, or outfit references that apply to this image. Each reference costs the user Anlas, so omit references for absent characters or unrelated outfits and omit the field when none apply.',
].join('\n\n');
export const NOVELAI_ILLUSTRATION_PROMPT_CONTRACT = [
  'Write a structured NovelAI V5 illustration cut for the supplied story scene. When the input specifies a focus, depict that exact moment without selecting another. Otherwise pick the most visually striking, illustratable moment. Return only JSON: {"aspect"?: string, "framing"?: string, "scene": {"subjectCount"?: string, "camera"?: string[], "environment"?: string[], "objects"?: string[], "prose"?: string}, "characters"?: [{"name"?: string, "subject": string, "framing"?: string, "facing"?: string, "appearance"?: string, "outfitOverride"?: string, "pose"?: string[], "expression"?: string[], "state"?: string[], "interactions"?: string[], "objects"?: string[], "prose"?: string, "negativePrompt"?: string, "position"?: {"x": number, "y": number} | "auto"}], "negativePrompt": string, "references"?: number[], "caption": string}.',
  ILLUSTRATION_VISUAL_DIRECTION,
  NOVELAI_ILLUSTRATION_PROMPT_FIELDS,
  ILLUSTRATION_CAPTION_FIELD,
].join('\n\n');
export function directingModeContractAddendum(mode?: IllustrationDirectingMode): string {
  switch (mode) {
    case 'pov':
      return 'DIRECTING MODE — POV (First-Person Camera): Frame the entire image from the active persona/protagonist eyes looking out ("pov"). Do NOT render the persona face, hair, or full body in the frame—only include "pov hands" or contact interactions when the persona physically touches or holds something/someone. Have the focus character face or react toward the viewer as fits the scene.';
    case 'ensemble':
      return 'DIRECTING MODE — Ensemble (Multi-Character Clarity): Keep every present character clearly distinguishable with non-overlapping spatial staging (use distinct left-to-right x coordinates and medium-wide/wide framing so faces, attire, and interactions stay clean).';
    case 'comic':
      return 'DIRECTING MODE — Comic / Manga Staging: Compose as an expressive comic/manga cut (or 2koma/4koma panel beat when multiple reactions occur). Unlike standard mode, concise speech bubbles ("speech bubble, text:<verbatim short line>") ARE allowed ONLY using exact short dialogue verbatim from the source passage—never invent or translate new lines.';
    default:
      return '';
  }
}
export function illustrationPromptRequest(
  model: ModelSnapshot,
  scene: IllustrationScene,
  generation: ProviderRequest['generation'],
  contract = ILLUSTRATION_PROMPT_CONTRACT
): ProviderRequest {
  const modeNote = directingModeContractAddendum(scene.directingMode);
  const effectiveContract = modeNote ? `${contract}\n\n${modeNote}` : contract;
  return {
    role: 'illustration',
    ...modelRequestFields(model),
    stable: { contract: effectiveContract, tools: [] },
    generation,
    contextBudget: contextBudgetForModel(model),
    input: {
      task: scene.redraw
        ? 'Write a new prompt for the same moment with the requested change. Carry forward visual details from the previous prompt that still fit the scene and current style.' +
          (scene.redraw.revisedPrompt
            ? ' redraw.revisedPrompt is the prompt the image generator actually used for the previous image; prefer it over redraw.originalPrompt when describing how that image looked.'
            : '')
        : 'Write the illustration prompt JSON for this scene.',
      controls: { purpose: 'illustration-prompt', allowSkip: scene.allowSkip },
      source: {
        allowSkip: scene.allowSkip,
        scene: scene.targeted ? scene.text : excerptScene(scene.text),
        styleGuidance: scene.styleGuidance,
        ...(scene.directingMode && scene.directingMode !== 'standard'
          ? { directingMode: scene.directingMode }
          : {}),
        ...(scene.characterProfiles?.length ? { characterProfiles: scene.characterProfiles } : {}),
        ...(scene.sceneAppearanceNotes?.length
          ? { sceneAppearanceNotes: scene.sceneAppearanceNotes }
          : {}),
        ...(scene.visualCanon?.length ? { visualCanon: scene.visualCanon } : {}),
        negativeGuidance: scene.negativeGuidance,
        ...(scene.aspectMode === 'auto' && scene.allowedAspects?.length
          ? { allowedAspects: scene.allowedAspects }
          : {}),
        ...(scene.redraw ? { redraw: scene.redraw } : {}),
        characterNotes: {
          bot: scene.bot === null ? null : excerptScene(scene.bot, ILLUSTRATION_EXCERPT_TOKENS.bot),
          persona:
            scene.persona === null
              ? null
              : excerptScene(scene.persona, ILLUSTRATION_EXCERPT_TOKENS.persona),
        },
      },
    },
  };
}
export function novelAIIllustrationPromptRequest(
  model: ModelSnapshot,
  scene: IllustrationScene,
  generation: ProviderRequest['generation']
): ProviderRequest {
  const base = illustrationPromptRequest(
    model,
    scene,
    generation,
    NOVELAI_ILLUSTRATION_PROMPT_CONTRACT
  );
  if (!scene.references?.length) return base;
  return {
    ...base,
    input: {
      ...base.input,
      source: {
        ...(base.input.source as Record<string, Json>),
        attachedReferences: illustrationReferenceLabels(scene.references),
      },
    },
  };
}
export function codexIllustrationPromptRequest(
  model: ModelSnapshot,
  scene: IllustrationScene,
  generation: ProviderRequest['generation']
): ProviderRequest {
  const base = illustrationPromptRequest(
    model,
    scene,
    generation,
    CODEX_ILLUSTRATION_PROMPT_CONTRACT
  );
  const { negativeGuidance: _negativeGuidance, ...source } = base.input.source as Record<
    string,
    Json
  >;
  return {
    ...base,
    input: {
      ...base.input,
      source: {
        ...source,
        attachedReferences: illustrationReferenceLabels(scene.references ?? []),
      },
    },
  };
}
const field = (value: unknown, required: boolean): string => {
  if (value === undefined || value === null) {
    if (required) throw new IllustrationError('ILLUSTRATION_PROMPT_INVALID', true);
    return '';
  }
  if (typeof value !== 'string' || (required && !value.trim()))
    throw new IllustrationError('ILLUSTRATION_PROMPT_INVALID', true);
  return value.trim();
};
const captionField = (value: unknown) => Array.from(field(value, false)).slice(0, 300).join('');
const unit = (value: unknown) =>
  typeof value === 'number' && Number.isFinite(value) ? Math.min(0.9, Math.max(0.1, value)) : null;
export function parseNovelAICharacters(value: unknown): NovelAICharacterPrompt[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value)) throw new IllustrationError('ILLUSTRATION_PROMPT_INVALID', true);
  const characters: NovelAICharacterPrompt[] = value
    .slice(0, NOVELAI_MAX_CHARACTERS)
    .map((entry) => {
      if (!isRecord(entry)) throw new IllustrationError('ILLUSTRATION_PROMPT_INVALID', true);
      const rawPos = entry.position;
      const position =
        rawPos === 'auto'
          ? ('auto' as const)
          : isRecord(rawPos)
            ? { x: unit(rawPos.x), y: unit(rawPos.y) }
            : null;
      return {
        prompt: field(entry.prompt, true),
        negativePrompt: field(entry.negativePrompt, false),
        ...(position === 'auto'
          ? { position: 'auto' as const }
          : position && position.x !== null && position.y !== null
            ? { position: { x: position.x, y: position.y } }
            : {}),
      };
    });
  if (!characters.length) return undefined;
  const hasFixed = characters.some(
    (character) => character.position && character.position !== 'auto'
  );
  return hasFixed
    ? characters.map((character) =>
        character.position ? character : { ...character, position: 'auto' as const }
      )
    : characters.map(({ position: _position, ...character }) => character);
}
export function parseNovelAIReferences(value: unknown): number[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value) || !value.every((item) => Number.isSafeInteger(item) && item >= 1))
    throw new IllustrationError('ILLUSTRATION_PROMPT_INVALID', true);
  const references = [...new Set(value as number[])].slice(0, NOVELAI_MAX_CHARACTERS);
  return references.length ? references : undefined;
}
export function parseNovelAIPromptFields(
  value: Record<string, unknown>
): Pick<IllustrationPrompt, 'characters' | 'references'> {
  const characters = parseNovelAICharacters(value.characters);
  const references = parseNovelAIReferences(value.references);
  return { ...(characters ? { characters } : {}), ...(references ? { references } : {}) };
}

const HAIR_EYE_SHADE_MODIFIERS = new Set([
  'dark',
  'light',
  'pale',
  'bright',
  'deep',
  'ash',
  'platinum',
  'strawberry',
]);
const HAIR_EYE_COLOR_PATTERN =
  '(?:dark|light|pale|bright|deep|ash|platinum|strawberry|golden|gold|silver|white|black|blonde|blond|brown|brunette|red|blood|scarlet|crimson|ginger|auburn|blue|sapphire|navy|cyan|aqua|green|emerald|jade|pink|rose|purple|violet|lavender|grey|gray|orange|amber|hazel|yellow|teal|turquoise|indigo)';
const HAIR_EYE_STYLE_PATTERN =
  '(?:very|long|short|medium|shoulder-length|waist-length|wavy|curly|straight|messy|tousled|layered|braided|tied|twin|glowing|luminous|vivid|clear|piercing|narrowed|wide|half-lidded|almond|slit|droopy|sharp|soft)';
const HAIR_EYE_TAG_PATTERN = new RegExp(
  `\\b(${HAIR_EYE_COLOR_PATTERN}(?:[-\\s]+${HAIR_EYE_COLOR_PATTERN})?)(?:\\s+${HAIR_EYE_STYLE_PATTERN}){0,3}\\s+(hair|eyes)\\b|\\b(?:multicolored|two-tone|gradient)\\s+hair\\b|\\bheterochromia\\b`,
  'giu'
);

function normalizeTraitColor(word: string, noun: string): string | null {
  if (word === 'blood') return null;
  if (word === 'gold' && noun === 'eyes') return 'golden';
  return word;
}

function extractTraitTags(text: string): string[] {
  const found = new Set<string>();
  for (const match of text.matchAll(HAIR_EYE_TAG_PATTERN)) {
    const rawColors = match[1]?.toLowerCase();
    const noun = match[2]?.toLowerCase();
    if (!rawColors || !noun) {
      found.add(match[0].toLowerCase().replace(/\s+/gu, ' ').trim());
      continue;
    }
    const parts = rawColors.split(/[-\s]+/u).filter(Boolean);
    if (parts.length === 1) {
      const color = normalizeTraitColor(parts[0]!, noun);
      if (color) found.add(`${color} ${noun}`);
      continue;
    }
    const [first, second] = [parts[0]!, parts[1]!];
    if (first === 'blood') {
      const color = normalizeTraitColor(second, noun);
      if (color) found.add(`${color} ${noun}`);
    } else if (HAIR_EYE_SHADE_MODIFIERS.has(first)) {
      const color = normalizeTraitColor(second, noun);
      if (color) found.add(`${first} ${color} ${noun}`);
    } else if (rawColors.includes('-')) {
      for (const part of [first, second]) {
        const color = normalizeTraitColor(part, noun);
        if (color) found.add(`${color} ${noun}`);
      }
    } else {
      const color = normalizeTraitColor(second, noun);
      if (color) found.add(`${first} ${color} ${noun}`);
    }
  }
  return [...found];
}

function splitTagList(text: string): string[] {
  return text
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean);
}

export function applyNovelAICanonAndNegatives(
  prompt: IllustrationPrompt,
  visualCanon?: readonly { name: string; appearance: string }[],
  options: { skipCanonInjection?: boolean } = {}
): IllustrationPrompt {
  if (!prompt.characters?.length) return prompt;
  const characters = prompt.characters.map((entry) => ({ ...entry }));

  if (!options.skipCanonInjection && visualCanon?.length) {
    for (const character of characters) {
      const lowerPrompt = character.prompt.toLowerCase();
      const matched = visualCanon.find((canon) => {
        const name = canon.name.trim().toLowerCase();
        return name.length >= 2 && lowerPrompt.includes(name);
      });
      if (!matched) continue;
      const missingTags = splitTagList(matched.appearance).filter(
        (tag) => tag && !lowerPrompt.includes(tag.toLowerCase())
      );
      if (missingTags.length) {
        character.prompt = `${character.prompt}, ${missingTags.join(', ')}`;
      }
    }
  }

  if (characters.length >= 2) {
    const traitsPerChar = characters.map((char) => extractTraitTags(char.prompt));
    for (let i = 0; i < characters.length; i++) {
      const ownLower = characters[i].prompt.toLowerCase();
      const existingNegLower = characters[i].negativePrompt.toLowerCase();
      const ownTraits = new Set(traitsPerChar[i]);
      const extraNegatives: string[] = [];
      for (let j = 0; j < characters.length; j++) {
        if (i === j) continue;
        for (const trait of traitsPerChar[j]) {
          if (
            ownTraits.has(trait) ||
            [...ownTraits].some((own) => own.includes(trait)) ||
            ownLower.includes(trait) ||
            existingNegLower.includes(trait) ||
            extraNegatives.includes(trait)
          ) {
            continue;
          }
          extraNegatives.push(trait);
        }
      }
      if (extraNegatives.length) {
        characters[i].negativePrompt = characters[i].negativePrompt.trim()
          ? `${characters[i].negativePrompt.trim()}, ${extraNegatives.join(', ')}`
          : extraNegatives.join(', ');
      }
    }
  }

  return { ...prompt, characters };
}
export function finalizeIllustrationPrompt(
  prompt: IllustrationPrompt,
  options: CompileIllustrationOptions
): IllustrationPrompt {
  const isNovelAI = options.mode === 'novelai';
  const rawNegative = prompt.rawNegativePrompt ?? prompt.negativePrompt;
  if (prompt.structured) {
    const compiled = compileStructuredCut(prompt.structured, rawNegative, options);
    const keepRawNegative =
      prompt.rawNegativePrompt !== undefined || compiled.negativePrompt !== rawNegative;
    const assembled: IllustrationPrompt = {
      ...prompt,
      prompt: compiled.prompt,
      negativePrompt: compiled.negativePrompt,
      ...(keepRawNegative ? { rawNegativePrompt: rawNegative } : {}),
      ...(compiled.characters ? { characters: compiled.characters } : {}),
      ...(compiled.aspect ? { aspect: compiled.aspect } : { aspect: undefined }),
    };
    if (!compiled.aspect) delete assembled.aspect;
    if (!compiled.characters) delete assembled.characters;
    return isNovelAI
      ? applyNovelAICanonAndNegatives(assembled, options.visualCanon, { skipCanonInjection: true })
      : assembled;
  }
  const composedPrompt = composeFixedPrompt({
    prefix: options.fixedPositivePrefix,
    body: prompt.prompt,
    suffix: options.fixedPositiveSuffix,
    novelaiSpacing: isNovelAI,
  });
  const composedNegative = joinTagList([options.fixedNegative, rawNegative], isNovelAI);
  const keepRawNegative =
    prompt.rawNegativePrompt !== undefined || composedNegative !== rawNegative;
  const allowed = options.allowedAspects?.length ? options.allowedAspects : undefined;
  const aspect =
    options.aspectMode === 'auto' && prompt.aspect && (!allowed || allowed.includes(prompt.aspect))
      ? prompt.aspect
      : undefined;
  const assembled: IllustrationPrompt = {
    ...prompt,
    prompt: composedPrompt,
    negativePrompt: composedNegative,
    ...(keepRawNegative ? { rawNegativePrompt: rawNegative } : {}),
    ...(aspect ? { aspect } : {}),
  };
  if (!aspect) delete assembled.aspect;
  return isNovelAI ? applyNovelAICanonAndNegatives(assembled, options.visualCanon) : assembled;
}

export function parseIllustrationPromptFields(
  value: Record<string, unknown>,
  options: { preservePrompt?: boolean; novelai?: boolean } = {}
): IllustrationPrompt {
  const preservePrompt = options.preservePrompt ?? false;
  const novelai = options.novelai ?? false;
  const negativePrompt = field(value.negativePrompt, false);
  const caption = captionField(value.caption);
  const aspect = isIllustrationAspectSizeId(value.aspect) ? value.aspect : undefined;
  const structured = preservePrompt
    ? undefined
    : parseStructuredIllustrationCut(value, NOVELAI_MAX_CHARACTERS);
  if (structured) {
    const mode = novelai ? 'novelai' : 'comfyui';
    const compiled = compileStructuredCut(structured, negativePrompt, { mode });
    const references = novelai ? parseNovelAIReferences(value.references) : undefined;
    const promptText = compiled.prompt || field(value.prompt, false);
    if (!promptText) throw new IllustrationError('ILLUSTRATION_PROMPT_INVALID', true);
    return {
      prompt: promptText,
      negativePrompt: compiled.negativePrompt,
      caption,
      ...(compiled.characters ? { characters: compiled.characters } : {}),
      ...(references ? { references } : {}),
      ...(structured.aspect ? { aspect: structured.aspect } : {}),
      structured,
    };
  }
  const prompt = field(value.prompt, true);
  return {
    prompt: preservePrompt ? (value.prompt as string) : prompt,
    negativePrompt,
    caption,
    ...(novelai ? parseNovelAIPromptFields(value) : {}),
    ...(aspect ? { aspect } : {}),
  };
}

export function parseIllustrationPlan(
  text: string,
  allowSkip: boolean,
  options: { preservePrompt?: boolean; novelai?: boolean } = {}
): IllustrationPlan {
  const plan = planOf(text, allowSkip, options.preservePrompt ?? false, options.novelai ?? false);
  return plan.skip !== undefined
    ? { kind: 'skip', reason: plan.skip }
    : { kind: 'generate', prompt: plan.prompt! };
}
function planOf(
  text: string,
  allowSkip: boolean,
  preservePrompt: boolean,
  novelai: boolean
): { prompt?: IllustrationPrompt; skip?: string } {
  let body = text.replace(/^\uFEFF/u, '').trim();
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/u.exec(body);
  if (fenced) body = fenced[1].trim();
  let value: unknown;
  try {
    value = JSON.parse(body);
  } catch {
    const start = body.indexOf('{'),
      end = body.lastIndexOf('}');
    if (start < 0 || end <= start) throw new IllustrationError('ILLUSTRATION_PROMPT_INVALID', true);
    try {
      value = JSON.parse(body.slice(start, end + 1));
    } catch {
      throw new IllustrationError('ILLUSTRATION_PROMPT_INVALID', true);
    }
  }
  if (!isRecord(value)) throw new IllustrationError('ILLUSTRATION_PROMPT_INVALID', true);
  if (allowSkip && (value.decision === 'skip' || value.skip === true))
    return { skip: captionField(value.reason) || '그릴 장면이 없다고 판단했어요.' };
  return {
    prompt: parseIllustrationPromptFields(value, { preservePrompt, novelai }),
  };
}

export const CODEX_PREPARED_ILLUSTRATION_INSTRUCTIONS = [
  'Pass the supplied prompt field verbatim to the image tool. Use the attachments in order: character references guide appearance and style references guide rendering.',
  'On success return {"caption":""}; if the tool refuses or is unavailable, return {"caption":"UNAVAILABLE: <brief reason>"}.',
].join('\n\n');
export const CODEX_REFINE_ILLUSTRATION_INSTRUCTIONS = [
  'The draft was written by a text model that could not see the attached images. Refine it to match the attachments (character references for appearance, style references for rendering) and styleGuidance, then generate one illustration.',
  "Keep the draft's moment, subjects, actions, composition, mood, and moment.visualBrief. Where the draft conflicts with attachments or styleGuidance, follow them (ignore ComfyUI-only syntax rules). When changeRequest is present, it takes precedence. Keep text overlays, watermarks, metadata, and speech bubbles out of the image.",
  'Call the image tool once and return {"caption": string} (one sentence under 200 chars in the supplied caption language), or {"caption":"UNAVAILABLE: <brief reason>"} if the tool refuses or is unavailable.',
].join('\n\n');
export const CODEX_ILLUSTRATION_OUTPUT_SCHEMA: Json = {
  type: 'object',
  additionalProperties: false,
  required: ['caption'],
  properties: { caption: { type: 'string' } },
};
export type CodexIllustrationInputReference = {
  role: IllustrationReferenceRole;
  label: string;
  mime: string;
  base64: string;
};
export function illustrationReferenceLabels(
  references: readonly Pick<CodexIllustrationInputReference, 'role' | 'label'>[]
) {
  return references.map((reference, index) => ({
    attachment: index + 1,
    role:
      reference.role === 'character'
        ? 'character design reference'
        : reference.role === 'outfit'
          ? 'outfit/costume reference'
          : 'art style reference',
    label: reference.label,
  }));
}
export function codexPreparedIllustrationText(
  prompt: string,
  references: readonly Pick<CodexIllustrationInputReference, 'role' | 'label'>[],
  refinement?: {
    caption: string;
    styleGuidance: string;
    moment?: Pick<IllustrationTarget, 'focus' | 'visualBrief'>;
    changeRequest?: string;
  }
): string {
  if (!refinement)
    return JSON.stringify({
      task: 'Generate one illustration using the prompt exactly as supplied, then return the caption JSON.',
      prompt,
      attachedReferences: illustrationReferenceLabels(references),
    });
  return JSON.stringify({
    task: 'Adjust the draft to match the attached references and styleGuidance, generate one illustration, then return the caption JSON.',
    draft: prompt,
    caption: refinement.caption,
    ...(refinement.styleGuidance.trim() && { styleGuidance: refinement.styleGuidance }),
    changeRequest: refinement.changeRequest,
    ...(refinement.moment && {
      moment: { focus: refinement.moment.focus, visualBrief: refinement.moment.visualBrief },
    }),
    attachedReferences: illustrationReferenceLabels(references),
  });
}
export function parseCodexIllustrationCaption(text: string): {
  caption: string;
  unavailable: boolean;
  unavailableReason?: string;
  skipped: string | null;
} {
  let caption = text.trim();
  try {
    const value: unknown = JSON.parse(caption);
    if (isRecord(value) && typeof value.caption === 'string') caption = value.caption.trim();
  } catch {}
  caption = Array.from(caption).slice(0, 300).join('');
  const unavailable = /^UNAVAILABLE:/iu.test(caption);
  const skip = /^SKIP:\s*(.*)$/isu.exec(caption);
  return {
    caption,
    unavailable,
    ...(unavailable
      ? {
          unavailableReason: caption
            .slice('UNAVAILABLE:'.length)
            .replace(/[\p{Cc}\p{Cf}]/gu, ' ')
            .trim(),
        }
      : {}),
    skipped: skip ? skip[1].trim() || '그릴 장면이 없다고 판단했어요.' : null,
  };
}
