import { isStoryUiStyleSetting, type StoryUiStyleSetting } from '#story-ui/scan';
import type { ModelRef } from './product.js';
import type { Settings } from './types.js';
import { MAX_AUTO_REFUSAL_RETRIES, MAX_MAIN_MODEL_CALLS } from '#contracts';
export type { AutoTranslationDefaults } from '#contracts';
export { MAX_AUTO_REFUSAL_RETRIES, MAX_MAIN_MODEL_CALLS };

export const TITLE_LANGUAGES = ['ko', 'story'] as const;
export type TitleLanguage = (typeof TITLE_LANGUAGES)[number];

export type ChatGenerationDefaults = {
  revision: number;
  maxCalls: number;
  storyUi: boolean;
  storyUiStyle: StoryUiStyleSetting;
  titleLanguage: TitleLanguage;
  autoRefusalRetryEnabled: boolean;
  autoRefusalMaxRetries: number;
  refusalFallbackModel: ModelRef | null;
};

export const DEFAULT_CHAT_GENERATION_DEFAULTS: Readonly<ChatGenerationDefaults> = {
  revision: 0,
  maxCalls: 8,
  storyUi: false,
  storyUiStyle: 'auto',
  titleLanguage: 'ko',
  autoRefusalRetryEnabled: true,
  autoRefusalMaxRetries: 2,
  refusalFallbackModel: null,
};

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
  if (input.storyUiStyle !== undefined && !isStoryUiStyleSetting(input.storyUiStyle))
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
  return {
    maxCalls: input.maxCalls!,
    ...(input.autoTranslate !== undefined ? { autoTranslate: input.autoTranslate } : {}),
    ...(input.storyUi !== undefined ? { storyUi: input.storyUi } : {}),
    ...(input.storyUiStyle !== undefined ? { storyUiStyle: input.storyUiStyle } : {}),
    ...(input.autoRefusalRetryEnabled !== undefined
      ? { autoRefusalRetryEnabled: input.autoRefusalRetryEnabled }
      : {}),
    ...(input.autoRefusalMaxRetries !== undefined
      ? { autoRefusalMaxRetries: input.autoRefusalMaxRetries }
      : {}),
  };
}
