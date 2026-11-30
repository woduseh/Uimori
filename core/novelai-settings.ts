export const NOVELAI_SAMPLERS = [
  'k_euler_ancestral',
  'k_euler',
  'k_dpmpp_2s_ancestral',
  'k_dpmpp_2m_sde',
  'k_dpmpp_2m',
  'k_dpmpp_sde',
] as const;
export type NovelAISampler = (typeof NOVELAI_SAMPLERS)[number];
export type NovelAIRenderSettings = {
  model: string;
  width: number;
  height: number;
  steps: number;
  scale: number;
  sampler: NovelAISampler;
  timeoutMs: number;
};
export type NovelAICharacterPrompt = {
  prompt: string;
  negativePrompt: string;
  position?: { x: number; y: number };
};
// https://docs.novelai.net/en/image/multiplecharacters (2026-11-20): V4 and V4.5 accept six
// character prompts and V5 twenty-two; the lower limit keeps one contract for every model.
export const NOVELAI_MAX_CHARACTERS = 6;
// https://docs.novelai.net/en/subscription (2026-11-20): Opus generations are free up to
// 28 steps at normal sizes; the docs do not define "normal", so this is the largest preset area.
export const NOVELAI_FREE_MAX_STEPS = 28;
export const NOVELAI_FREE_MAX_PIXELS = 1024 * 1024;
// https://docs.novelai.net/en/image/precisereference (2026-11-20): Precise Reference adds
// 5 Anlas per reference image to every generation on V4.5 and V5 models.
export const NOVELAI_REFERENCE_ANLAS = 5;
export function novelAIIsV5CharacterReferenceModel(model: string): boolean {
  const trimmed = model.trim();
  return trimmed === 'nai-diffusion-5-full' || trimmed === 'nai-diffusion-5-curated';
}
export function novelAISupportsCharacterReference(model: string): boolean {
  const trimmed = model.trim();
  return /^nai-diffusion-4-5-/u.test(trimmed) || novelAIIsV5CharacterReferenceModel(trimmed);
}
export type NovelAIAccount = {
  tier: 'Paper' | 'Tablet' | 'Scroll' | 'Opus' | null;
  active: boolean;
  anlas: { subscription: number; purchased: number } | null;
  usage: { percent: number; secondsUntilNextPercent: number } | null;
};
export function novelAIUsesAnlas(
  settings: Pick<NovelAIRenderSettings, 'width' | 'height' | 'steps'>
) {
  return (
    settings.steps > NOVELAI_FREE_MAX_STEPS ||
    settings.width * settings.height > NOVELAI_FREE_MAX_PIXELS
  );
}
