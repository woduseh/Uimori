export const NOVELAI_SAMPLERS = [
  'k_euler_ancestral',
  'k_euler',
  'k_dpmpp_2s_ancestral',
  'k_dpmpp_2m_sde',
  'k_dpmpp_2m',
  'k_dpmpp_sde',
] as const;
export type NovelAISampler = (typeof NOVELAI_SAMPLERS)[number];
export const NOVELAI_NOISE_SCHEDULES = [
  'karras',
  'native',
  'exponential',
  'polyexponential',
] as const;
export type NovelAINoiseSchedule = (typeof NOVELAI_NOISE_SCHEDULES)[number];
export const NOVELAI_EFFORTS = ['high', 'medium'] as const;
export type NovelAIEffort = (typeof NOVELAI_EFFORTS)[number];
export const NOVELAI_UC_PRESETS = [0, 1, 2] as const;
export type NovelAIUcPreset = (typeof NOVELAI_UC_PRESETS)[number];
export const NOVELAI_REFERENCE_MODES = ['character', 'character&style', 'style', 'outfit'] as const;
export type NovelAIReferenceMode = (typeof NOVELAI_REFERENCE_MODES)[number];
export const NOVELAI_CHARACTER_REFERENCE_MODES = ['character', 'character&style'] as const;
export type NovelAICharacterReferenceMode = (typeof NOVELAI_CHARACTER_REFERENCE_MODES)[number];
export const NOVELAI_REFERENCE_SELECTION_POLICIES = [
  'ai',
  'prompt',
  'female',
  'male',
  'persona',
] as const;
export type NovelAIReferenceSelectionPolicy = (typeof NOVELAI_REFERENCE_SELECTION_POLICIES)[number];
export const NOVELAI_MEDIUM_EFFORT_MODEL = 'nai-diffusion-5-full-medium';
export const NOVELAI_SUGGESTED_MODELS = [
  'nai-diffusion-5-full',
  NOVELAI_MEDIUM_EFFORT_MODEL,
  'nai-diffusion-5-curated',
  'nai-diffusion-4-5-full',
  'nai-diffusion-4-5-curated',
] as const;
export const NOVELAI_VARIETY_BASE_SIGMA = 58;
export const NOVELAI_VARIETY_SIGMA_1MP = 59.04722600415217;
export type NovelAIRenderSettings = {
  model: string;
  width: number;
  height: number;
  steps: number;
  scale: number;
  cfgRescale: number;
  sampler: NovelAISampler;
  noiseSchedule: NovelAINoiseSchedule;
  qualityToggle: boolean;
  ucPreset: NovelAIUcPreset;
  varietyPlus: boolean;
  effort: NovelAIEffort;
  timeoutMs: number;
};
export type NovelAIReferenceSettings = {
  characterReference: boolean;
  referenceMode: NovelAICharacterReferenceMode;
  referencePreferSameOutfit: boolean;
  referenceStrength: number;
  referenceFidelity: number;
  referenceSelection: NovelAIReferenceSelectionPolicy;
};
export type NovelAIPresetRenderOverrides = Partial<
  Pick<
    NovelAIRenderSettings,
    | 'model'
    | 'steps'
    | 'scale'
    | 'cfgRescale'
    | 'sampler'
    | 'noiseSchedule'
    | 'qualityToggle'
    | 'ucPreset'
    | 'varietyPlus'
    | 'effort'
  >
>;
export type NovelAICharacterPrompt = {
  name?: string;
  prompt: string;
  negativePrompt: string;
  position?: { x: number; y: number } | 'auto';
};
// https://docs.novelai.net/en/image/multiplecharacters (2026-11-20): V4 and V4.5 accept six
// character prompts and V5 twenty-two.
export const NOVELAI_MAX_CHARACTERS = 6;
export const NOVELAI_V5_MAX_CHARACTERS = 22;
export function novelAIMaxCharacters(model?: string): number {
  if (!model) return NOVELAI_MAX_CHARACTERS;
  return /^nai-diffusion-4/iu.test(model.trim())
    ? NOVELAI_MAX_CHARACTERS
    : NOVELAI_V5_MAX_CHARACTERS;
}
// https://docs.novelai.net/en/subscription (2026-11-20): Opus generations are free up to
// 28 steps at normal sizes; the docs do not define "normal", so this is the largest preset area.
export const NOVELAI_FREE_MAX_STEPS = 28;
export const NOVELAI_FREE_MAX_PIXELS = 1024 * 1024;
// https://docs.novelai.net/en/image/precisereference (2026-11-20): Precise Reference adds
// 5 Anlas per reference image to every generation on V4.5 and V5 models.
export const NOVELAI_REFERENCE_ANLAS = 5;
export function novelAIIsV5CharacterReferenceModel(model: string): boolean {
  const trimmed = model.trim();
  return (
    trimmed === 'nai-diffusion-5-full' ||
    trimmed === 'nai-diffusion-5-curated' ||
    trimmed === NOVELAI_MEDIUM_EFFORT_MODEL
  );
}
export function novelAISupportsCharacterReference(model: string): boolean {
  const trimmed = model.trim();
  return /^nai-diffusion-4-5-/u.test(trimmed) || novelAIIsV5CharacterReferenceModel(trimmed);
}
export function novelAISupportsMediumEffort(model: string): boolean {
  const trimmed = model.trim();
  return trimmed === 'nai-diffusion-5-full' || trimmed === NOVELAI_MEDIUM_EFFORT_MODEL;
}
export function novelAIIsMediumEffort(
  settings: Pick<NovelAIRenderSettings, 'model' | 'effort'>
): boolean {
  const trimmed = settings.model.trim();
  return (
    trimmed === NOVELAI_MEDIUM_EFFORT_MODEL ||
    (trimmed === 'nai-diffusion-5-full' && settings.effort === 'medium')
  );
}
export function novelAIEffectiveModel(
  settings: Pick<NovelAIRenderSettings, 'model' | 'effort'>
): string {
  return novelAIIsMediumEffort(settings) ? NOVELAI_MEDIUM_EFFORT_MODEL : settings.model.trim();
}
export function novelAIReferenceCaption(
  mode: NovelAIReferenceMode,
  options: { isV5: boolean; preferSameOutfit?: boolean }
): string {
  if (mode === 'outfit') return options.isV5 ? 'costume' : 'character';
  if (mode === 'style') return 'style';
  if (mode === 'character&style') {
    return options.isV5 && !options.preferSameOutfit
      ? 'character&style_anyoutfit'
      : 'character&style';
  }
  return options.isV5 && options.preferSameOutfit ? 'character_mainoutfit' : 'character';
}
export function novelAIVarietySigma(width: number, height: number): number {
  const area = Math.max(64 * 64, width * height);
  if (area === 1024 * 1024) return NOVELAI_VARIETY_SIGMA_1MP;
  return Math.round(NOVELAI_VARIETY_BASE_SIGMA * Math.sqrt(area / (832 * 1216)) * 1e12) / 1e12;
}
export function mergeNovelAIRenderSettings(
  base: NovelAIRenderSettings,
  overrides?: NovelAIPresetRenderOverrides
): NovelAIRenderSettings {
  if (!overrides) return base;
  return {
    ...base,
    ...(overrides.model !== undefined ? { model: overrides.model } : {}),
    ...(overrides.steps !== undefined ? { steps: overrides.steps } : {}),
    ...(overrides.scale !== undefined ? { scale: overrides.scale } : {}),
    ...(overrides.cfgRescale !== undefined ? { cfgRescale: overrides.cfgRescale } : {}),
    ...(overrides.sampler !== undefined ? { sampler: overrides.sampler } : {}),
    ...(overrides.noiseSchedule !== undefined ? { noiseSchedule: overrides.noiseSchedule } : {}),
    ...(overrides.qualityToggle !== undefined ? { qualityToggle: overrides.qualityToggle } : {}),
    ...(overrides.ucPreset !== undefined ? { ucPreset: overrides.ucPreset } : {}),
    ...(overrides.varietyPlus !== undefined ? { varietyPlus: overrides.varietyPlus } : {}),
    ...(overrides.effort !== undefined ? { effort: overrides.effort } : {}),
  };
}
export type NovelAIAccount = {
  tier: 'Paper' | 'Tablet' | 'Scroll' | 'Opus' | null;
  active: boolean;
  anlas: { subscription: number; purchased: number } | null;
  usage: { percent: number; secondsUntilNextPercent: number } | null;
};
export function novelAIUsesAnlas(
  settings: Pick<NovelAIRenderSettings, 'width' | 'height' | 'steps'> & {
    model?: string;
    effort?: NovelAIEffort;
  }
) {
  const steps =
    settings.model &&
    settings.effort &&
    novelAIIsMediumEffort({ model: settings.model, effort: settings.effort })
      ? 14
      : settings.steps;
  return (
    steps > NOVELAI_FREE_MAX_STEPS || settings.width * settings.height > NOVELAI_FREE_MAX_PIXELS
  );
}
