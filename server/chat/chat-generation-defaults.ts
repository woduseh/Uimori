import type { FastifyInstance } from 'fastify';
import type { DatabaseSync } from 'node:sqlite';
import { chatEndpoints, type UpdateChatGenerationDefaults } from '#contracts';
import { chatOperations } from '#contracts/operations';
import {
  DEFAULT_CHAT_GENERATION_DEFAULTS,
  isPartialRefusalPolicy,
  type ChatGenerationDefaults,
} from '../../core/chat-settings.js';
import type { Settings } from '../../core/types.js';
import type { Store } from '../store.js';
import { AppError } from '../app-errors.js';
import { registerEndpoint } from '../endpoint.js';
import { assertModelSelection } from '../providers/provider-selection.js';

const KEY = 'chat-generation-defaults';

export function parseChatGenerationDefaults(
  raw: string | null | undefined
): ChatGenerationDefaults {
  const stored = raw ? (JSON.parse(raw) as Partial<ChatGenerationDefaults>) : {};
  return {
    ...DEFAULT_CHAT_GENERATION_DEFAULTS,
    ...stored,
    titleLanguage: stored.titleLanguage === 'story' ? 'story' : 'ko',
    partialRefusalPolicy: isPartialRefusalPolicy(stored.partialRefusalPolicy)
      ? stored.partialRefusalPolicy
      : DEFAULT_CHAT_GENERATION_DEFAULTS.partialRefusalPolicy,
    refusalFallbackModel: stored.refusalFallbackModel ?? null,
    botAssets: stored.botAssets !== false,
    promptCacheOptimizePrompt: stored.promptCacheOptimizePrompt !== false,
    promptCacheIsolateDynamicLore: stored.promptCacheIsolateDynamicLore !== false,
  };
}

export function chatGenerationDefaults(db: DatabaseSync): ChatGenerationDefaults {
  const row = db.prepare('SELECT value FROM app_metadata WHERE key=?').get(KEY);
  return parseChatGenerationDefaults(row ? String(row.value) : null);
}

export function resolveRunSettingsFromDefaults(
  settings: Settings,
  defaults: ChatGenerationDefaults
): Settings {
  if (
    settings.botAssets !== undefined &&
    settings.promptCacheOptimizePrompt !== undefined &&
    settings.promptCacheIsolateDynamicLore !== undefined
  )
    return settings;
  const next: Settings = { ...settings };
  if (next.botAssets === undefined && defaults.botAssets === false) next.botAssets = false;
  if (next.promptCacheOptimizePrompt === undefined && defaults.promptCacheOptimizePrompt === false)
    next.promptCacheOptimizePrompt = false;
  if (
    next.promptCacheIsolateDynamicLore === undefined &&
    defaults.promptCacheIsolateDynamicLore === false
  )
    next.promptCacheIsolateDynamicLore = false;
  return next;
}

export function resolveRunSettings(db: DatabaseSync | undefined, settings: Settings): Settings {
  if (
    !db ||
    (settings.botAssets !== undefined &&
      settings.promptCacheOptimizePrompt !== undefined &&
      settings.promptCacheIsolateDynamicLore !== undefined)
  )
    return settings;
  return resolveRunSettingsFromDefaults(settings, chatGenerationDefaults(db));
}

export function saveChatGenerationDefaults(
  store: Store,
  { expectedRevision, ...values }: UpdateChatGenerationDefaults
): ChatGenerationDefaults {
  return store.transaction(() => {
    const previous = chatGenerationDefaults(store.db);
    if (previous.revision !== expectedRevision) throw new AppError(409, 'REVISION_CONFLICT');
    const refusalFallbackModel =
      values.refusalFallbackModel === undefined
        ? previous.refusalFallbackModel
        : values.refusalFallbackModel;
    assertModelSelection(store.product, refusalFallbackModel, previous.refusalFallbackModel);
    const next: ChatGenerationDefaults = {
      revision: previous.revision + 1,
      maxCalls: values.maxCalls,
      storyUi: values.storyUi,
      storyUiStyle: values.storyUiStyle,
      titleLanguage: values.titleLanguage ?? previous.titleLanguage,
      autoRefusalRetryEnabled: values.autoRefusalRetryEnabled,
      autoRefusalMaxRetries: values.autoRefusalMaxRetries,
      partialRefusalPolicy: values.partialRefusalPolicy ?? previous.partialRefusalPolicy,
      refusalFallbackModel,
      botAssets: values.botAssets ?? previous.botAssets,
      promptCacheOptimizePrompt:
        values.promptCacheOptimizePrompt ?? previous.promptCacheOptimizePrompt,
      promptCacheIsolateDynamicLore:
        values.promptCacheIsolateDynamicLore ?? previous.promptCacheIsolateDynamicLore,
    };
    store.db
      .prepare(
        'INSERT INTO app_metadata(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value'
      )
      .run(KEY, JSON.stringify(next));
    store.invalidated('settings');
    return next;
  });
}

export function clearChatRefusalFallbackIfHidden(store: Store): boolean {
  const previous = chatGenerationDefaults(store.db);
  if (
    !previous.refusalFallbackModel ||
    !store.product.isHidden('model', previous.refusalFallbackModel.id)
  )
    return false;
  const next: ChatGenerationDefaults = {
    ...previous,
    revision: previous.revision + 1,
    refusalFallbackModel: null,
  };
  store.db
    .prepare(
      'INSERT INTO app_metadata(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value'
    )
    .run(KEY, JSON.stringify(next));
  store.invalidated('settings');
  return true;
}

export function chatGenerationDefaultRoutes(app: FastifyInstance, store: Store) {
  registerEndpoint(
    app,
    chatEndpoints.readGenerationDefaults,
    chatOperations.readGenerationDefaults,
    () => chatGenerationDefaults(store.db)
  );
  registerEndpoint(
    app,
    chatEndpoints.updateGenerationDefaults,
    chatOperations.updateGenerationDefaults,
    (input) => saveChatGenerationDefaults(store, input)
  );
}
