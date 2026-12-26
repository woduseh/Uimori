import { normalizeStoryUiStyleSetting, type StoryUiStyleSetting } from '#story-ui/scan';
import type { ModelRef } from './product.js';
import type { Settings } from './types.js';
import { MAX_AUTO_REFUSAL_RETRIES, MAX_MAIN_MODEL_CALLS } from '#contracts';
export type { AutoTranslationDefaults } from '#contracts';
export { MAX_AUTO_REFUSAL_RETRIES, MAX_MAIN_MODEL_CALLS };

export function preparationCallLimit(mainCalls: number): number {
  return Math.max(mainCalls, 10);
}

export const TITLE_LANGUAGES = ['ko', 'story'] as const;
export type TitleLanguage = (typeof TITLE_LANGUAGES)[number];

export const PARTIAL_REFUSAL_POLICIES = ['retry', 'hold', 'accept'] as const;
export type PartialRefusalPolicy = (typeof PARTIAL_REFUSAL_POLICIES)[number];

export function isPartialRefusalPolicy(value: unknown): value is PartialRefusalPolicy {
  return (
    typeof value === 'string' && (PARTIAL_REFUSAL_POLICIES as readonly string[]).includes(value)
  );
}

export type ChatGenerationDefaults = {
  revision: number;
  maxCalls: number;
  storyUi: boolean;
  storyUiStyle: StoryUiStyleSetting;
  titleLanguage: TitleLanguage;
  autoRefusalRetryEnabled: boolean;
  autoRefusalMaxRetries: number;
  partialRefusalPolicy: PartialRefusalPolicy;
  refusalFallbackModel: ModelRef | null;
  botAssets: boolean;
  webSearch: boolean;
  promptCacheOptimizePrompt: boolean;
  promptCacheIsolateDynamicLore: boolean;
};

export const DEFAULT_CHAT_GENERATION_DEFAULTS: Readonly<ChatGenerationDefaults> = {
  revision: 0,
  maxCalls: 8,
  storyUi: false,
  storyUiStyle: 'auto',
  titleLanguage: 'ko',
  autoRefusalRetryEnabled: true,
  autoRefusalMaxRetries: 2,
  partialRefusalPolicy: 'retry',
  refusalFallbackModel: null,
  botAssets: true,
  webSearch: true,
  promptCacheOptimizePrompt: true,
  promptCacheIsolateDynamicLore: true,
};

export function botAssetsEnabled(settings?: Pick<Settings, 'botAssets'>): boolean {
  return settings?.botAssets !== false;
}

export function webSearchEnabled(settings?: Pick<Settings, 'webSearch'>): boolean {
  return settings?.webSearch !== false;
}

export function promptCacheOptimizePromptEnabled(
  settings?: Pick<Settings, 'promptCacheOptimizePrompt'>
): boolean {
  return settings?.promptCacheOptimizePrompt !== false;
}

export function promptCacheIsolateDynamicLoreEnabled(
  settings?: Pick<Settings, 'promptCacheIsolateDynamicLore'>
): boolean {
  return settings?.promptCacheIsolateDynamicLore !== false;
}

export function isAutoRefusalRetryCount(value: unknown): value is number {
  return (
    Number.isSafeInteger(value) && Number(value) >= 0 && Number(value) <= MAX_AUTO_REFUSAL_RETRIES
  );
}

export function autoRefusalRetryLimit(
  settings: Pick<Settings, 'autoRefusalRetryEnabled' | 'autoRefusalMaxRetries'>,
  defaults: Pick<ChatGenerationDefaults, 'autoRefusalRetryEnabled' | 'autoRefusalMaxRetries'>
): number {
  return (settings.autoRefusalRetryEnabled ?? defaults.autoRefusalRetryEnabled)
    ? (settings.autoRefusalMaxRetries ?? defaults.autoRefusalMaxRetries)
    : 0;
}

export function resolvePartialRefusalPolicy(
  settings: Pick<Settings, 'partialRefusalPolicy'>,
  defaults: Pick<ChatGenerationDefaults, 'partialRefusalPolicy'>
): PartialRefusalPolicy {
  return settings.partialRefusalPolicy ?? defaults.partialRefusalPolicy;
}

const ASSET_GUIDANCE_ID_RE = /^(?:phi|lore):[A-Za-z0-9_.-]+(?::[A-Za-z0-9_.:-]+)?$/u;
const MAX_EXCLUDED_ASSET_GUIDANCE_IDS = 100;

function normalizeExcludedAssetGuidanceIds(value: unknown): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > MAX_EXCLUDED_ASSET_GUIDANCE_IDS)
    throw Object.assign(new Error('Invalid excluded asset guidance setting'), { statusCode: 400 });
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    if (typeof item !== 'string' || item.length > 200 || !ASSET_GUIDANCE_ID_RE.test(item))
      throw Object.assign(new Error('Invalid excluded asset guidance setting'), {
        statusCode: 400,
      });
    if (!seen.has(item)) {
      seen.add(item);
      ids.push(item);
    }
  }
  return ids.length ? ids : undefined;
}

export function normalizeChatSettings(value: unknown): Settings {
  const input = value as Partial<Settings> | null;
  if (
    !input ||
    !Number.isSafeInteger(input.maxCalls) ||
    input.maxCalls! < 1 ||
    input.maxCalls! > MAX_MAIN_MODEL_CALLS
  )
    throw Object.assign(new Error('Invalid settings'), { statusCode: 400 });
  if (input.autoTranslate !== undefined && typeof input.autoTranslate !== 'boolean')
    throw Object.assign(new Error('Invalid automatic translation setting'), { statusCode: 400 });
  if (input.storyUi !== undefined && typeof input.storyUi !== 'boolean')
    throw Object.assign(new Error('Invalid story UI setting'), { statusCode: 400 });
  const normalizedStoryUiStyle =
    input.storyUiStyle !== undefined ? normalizeStoryUiStyleSetting(input.storyUiStyle) : undefined;
  if (input.storyUiStyle !== undefined && !normalizedStoryUiStyle)
    throw Object.assign(new Error('Invalid story UI style'), { statusCode: 400 });
  if (
    input.autoRefusalRetryEnabled !== undefined &&
    typeof input.autoRefusalRetryEnabled !== 'boolean'
  )
    throw Object.assign(new Error('Invalid automatic refusal retry setting'), { statusCode: 400 });
  if (
    input.autoRefusalMaxRetries !== undefined &&
    !isAutoRefusalRetryCount(input.autoRefusalMaxRetries)
  )
    throw Object.assign(new Error('Invalid automatic refusal retry limit'), { statusCode: 400 });
  if (
    input.partialRefusalPolicy !== undefined &&
    !isPartialRefusalPolicy(input.partialRefusalPolicy)
  )
    throw Object.assign(new Error('Invalid partial refusal policy'), { statusCode: 400 });
  if (input.botAssets !== undefined && typeof input.botAssets !== 'boolean')
    throw Object.assign(new Error('Invalid bot assets setting'), { statusCode: 400 });
  if (input.webSearch !== undefined && typeof input.webSearch !== 'boolean')
    throw Object.assign(new Error('Invalid web search setting'), { statusCode: 400 });
  const excludedAssetGuidanceIds = normalizeExcludedAssetGuidanceIds(
    input.excludedAssetGuidanceIds
  );
  if (
    input.promptCacheOptimizePrompt !== undefined &&
    typeof input.promptCacheOptimizePrompt !== 'boolean'
  )
    throw Object.assign(new Error('Invalid prompt cache optimization setting'), {
      statusCode: 400,
    });
  if (
    input.promptCacheIsolateDynamicLore !== undefined &&
    typeof input.promptCacheIsolateDynamicLore !== 'boolean'
  )
    throw Object.assign(new Error('Invalid dynamic lore isolation setting'), { statusCode: 400 });
  if (input.workScriptAuxEnabled !== undefined && typeof input.workScriptAuxEnabled !== 'boolean')
    throw Object.assign(new Error('Invalid work script aux setting'), { statusCode: 400 });
  if (input.risuOnboardingDone !== undefined && typeof input.risuOnboardingDone !== 'boolean')
    throw Object.assign(new Error('Invalid Risu onboarding completion setting'), {
      statusCode: 400,
    });
  return {
    maxCalls: input.maxCalls!,
    ...(input.autoTranslate !== undefined ? { autoTranslate: input.autoTranslate } : {}),
    ...(input.storyUi !== undefined ? { storyUi: input.storyUi } : {}),
    ...(normalizedStoryUiStyle !== undefined ? { storyUiStyle: normalizedStoryUiStyle } : {}),
    ...(input.autoRefusalRetryEnabled !== undefined
      ? { autoRefusalRetryEnabled: input.autoRefusalRetryEnabled }
      : {}),
    ...(input.autoRefusalMaxRetries !== undefined
      ? { autoRefusalMaxRetries: input.autoRefusalMaxRetries }
      : {}),
    ...(input.partialRefusalPolicy !== undefined
      ? { partialRefusalPolicy: input.partialRefusalPolicy }
      : {}),
    ...(input.botAssets !== undefined ? { botAssets: input.botAssets } : {}),
    ...(input.webSearch !== undefined ? { webSearch: input.webSearch } : {}),
    ...(excludedAssetGuidanceIds ? { excludedAssetGuidanceIds } : {}),
    ...(input.promptCacheOptimizePrompt !== undefined
      ? { promptCacheOptimizePrompt: input.promptCacheOptimizePrompt }
      : {}),
    ...(input.promptCacheIsolateDynamicLore !== undefined
      ? { promptCacheIsolateDynamicLore: input.promptCacheIsolateDynamicLore }
      : {}),
    ...(input.workScriptAuxEnabled !== undefined
      ? { workScriptAuxEnabled: input.workScriptAuxEnabled }
      : {}),
    ...(input.risuOnboardingDone !== undefined
      ? { risuOnboardingDone: input.risuOnboardingDone }
      : {}),
  };
}
