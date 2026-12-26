import type { FastifyInstance } from 'fastify';
import { chatEndpoints, type GenerationPolicy, type UpdateGenerationPolicy } from '#contracts';
import { chatOperations } from '#contracts/operations';
import { DEFAULT_MAIN_JUDGMENT_THRESHOLD } from '../../core/main-judgment-settings.js';
import { assertRevision } from '../app-errors.js';
import { registerEndpoint } from '../endpoint.js';
import {
  autoTranslationDefaults,
  saveAutoTranslationDefaults,
} from '../execution/auto-translation-defaults.js';
import {
  promptWorkspace,
  savePromptWorkspace,
  validatePromptWorkspace,
} from '../library/prompt-workspace.js';
import { recordPromptWorkspaceUpdate } from '../library/prompt-workspace-events.js';
import type { Store } from '../store.js';
import { chatGenerationDefaults, saveChatGenerationDefaults } from './chat-generation-defaults.js';

export function readGenerationPolicy(store: Store): GenerationPolicy {
  const workspace = promptWorkspace(store);
  return {
    chat: chatGenerationDefaults(store.db),
    translation: autoTranslationDefaults(store.db),
    workspaceRevision: workspace.revision,
    translationPolicy: workspace.translationPolicy,
    mainJudgmentEnabled: workspace.mainJudgmentEnabled === true,
    mainJudgmentThreshold: workspace.mainJudgmentThreshold ?? DEFAULT_MAIN_JUDGMENT_THRESHOLD,
  };
}

export function updateGenerationPolicy(
  store: Store,
  input: UpdateGenerationPolicy,
  publishAll: () => void
): GenerationPolicy {
  let workspaceChanged = false;
  const result = store.transaction(() => {
    const expected = input.expectedRevisions;
    if (expected?.chat !== undefined) {
      assertRevision(chatGenerationDefaults(store.db).revision, expected.chat);
    }
    if (expected?.translation !== undefined) {
      assertRevision(autoTranslationDefaults(store.db).revision, expected.translation);
    }
    if (expected?.workspace !== undefined) {
      assertRevision(promptWorkspace(store).revision, expected.workspace);
    }

    if (input.chat && Object.keys(input.chat).length > 0) {
      const current = chatGenerationDefaults(store.db);
      saveChatGenerationDefaults(store, {
        maxCalls: input.chat.maxCalls ?? current.maxCalls,
        storyUi: input.chat.storyUi ?? current.storyUi,
        storyUiStyle: input.chat.storyUiStyle ?? current.storyUiStyle,
        titleLanguage: input.chat.titleLanguage ?? current.titleLanguage,
        autoRefusalRetryEnabled:
          input.chat.autoRefusalRetryEnabled ?? current.autoRefusalRetryEnabled,
        autoRefusalMaxRetries: input.chat.autoRefusalMaxRetries ?? current.autoRefusalMaxRetries,
        partialRefusalPolicy: input.chat.partialRefusalPolicy ?? current.partialRefusalPolicy,
        refusalFallbackModel:
          input.chat.refusalFallbackModel === undefined
            ? current.refusalFallbackModel
            : input.chat.refusalFallbackModel,
        botAssets: input.chat.botAssets ?? current.botAssets,
        webSearch: input.chat.webSearch ?? current.webSearch,
        promptCacheOptimizePrompt:
          input.chat.promptCacheOptimizePrompt ?? current.promptCacheOptimizePrompt,
        promptCacheIsolateDynamicLore:
          input.chat.promptCacheIsolateDynamicLore ?? current.promptCacheIsolateDynamicLore,
      });
    }

    if (input.translation && Object.keys(input.translation).length > 0) {
      const current = autoTranslationDefaults(store.db);
      saveAutoTranslationDefaults(store, {
        autoTranslate: input.translation.autoTranslate ?? current.autoTranslate,
        translationLanguage:
          input.translation.translationLanguage === undefined
            ? current.translationLanguage
            : input.translation.translationLanguage,
        refusalFallbackModel:
          input.translation.refusalFallbackModel === undefined
            ? current.refusalFallbackModel
            : input.translation.refusalFallbackModel,
      });
    }

    if (
      input.translationPolicy !== undefined ||
      input.mainJudgmentEnabled !== undefined ||
      input.mainJudgmentThreshold !== undefined
    ) {
      const prior = promptWorkspace(store);
      const next = validatePromptWorkspace({
        ...prior,
        translationPolicy:
          input.translationPolicy !== undefined ? input.translationPolicy : prior.translationPolicy,
        ...(input.mainJudgmentEnabled !== undefined
          ? { mainJudgmentEnabled: input.mainJudgmentEnabled }
          : {}),
        ...(input.mainJudgmentThreshold !== undefined
          ? { mainJudgmentThreshold: input.mainJudgmentThreshold }
          : {}),
        revision: prior.revision + 1,
      });
      savePromptWorkspace(store, next);
      recordPromptWorkspaceUpdate(store.db);
      workspaceChanged = true;
    }

    return readGenerationPolicy(store);
  });

  if (workspaceChanged) publishAll();
  return result;
}

export function generationPolicyRoutes(app: FastifyInstance, store: Store, publishAll: () => void) {
  registerEndpoint(
    app,
    chatEndpoints.readGenerationPolicy,
    chatOperations.readGenerationPolicy,
    () => readGenerationPolicy(store)
  );
  registerEndpoint(
    app,
    chatEndpoints.updateGenerationPolicy,
    chatOperations.updateGenerationPolicy,
    (input) => updateGenerationPolicy(store, input, publishAll)
  );
}
