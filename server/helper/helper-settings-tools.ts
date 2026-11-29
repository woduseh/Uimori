import { assertJudgmentPricingRequest, invokeHelperPricingTool } from './helper-pricing-tools.js';
import { invokeHelperModelParameterTool } from './helper-model-parameter-tools.js';
import type { Settings } from '../../core/types.js';
import {
  MAX_MAIN_MODEL_CALLS,
  normalizeChatSettings,
  type ChatGenerationDefaults,
} from '../../core/chat-settings.js';
import {
  chatGenerationDefaults,
  saveChatGenerationDefaults,
} from '../chat/chat-generation-defaults.js';
import { isStoryUiThemeSetting } from '../../core/story-ui-style.js';
import type { Connection, ModelPreset, WorkspaceModelRole } from '../../core/product.js';
import { workspaceModelRef } from '../../core/product.js';
import {
  applyWorkspacePromptPreset,
  chatPromptWorkspace,
  modelWorkspace,
  promptWorkspace,
  updateModelWorkspace,
} from '../library/prompt-workspace.js';
import {
  autoTranslationDefaults,
  saveAutoTranslationDefaults,
} from '../execution/auto-translation-defaults.js';
import { loreContextDefaults, updateLoreContextDefaults } from '../story/lore-context-defaults.js';
import { deleteLibraryItem } from '../library/library-deletion.js';
import { modelInUse } from './helper-model-usage.js';
import {
  illustrationPresetPreferences,
  readIllustrationPreset,
  selectIllustrationPreset,
} from '../illustration/illustration-presets.js';
import { HelperToolError } from '../app-errors.js';
import { choice, fields, HttpError, number, record, text } from '../request-validation.js';
import type { Store } from '../store.js';
import { USAGE_BREAKDOWNS, usageReport } from '../providers/usage-report.js';
import {
  chatOperations,
  personalWorkspaceOperations,
  promptOperations,
  translationOperations,
} from '#contracts/operations';
import { parseInput } from '../endpoint.js';
import { isDeepStrictEqual } from 'node:util';
import type { HelperTask, HelperTaskResultTarget } from '../../core/helper.js';
import type { HelperWorkspace } from './helper-workspace.js';
import { recordHelperTaskResult } from './helper-task-results.js';
import { readTheme } from '../library/themes.js';
import { resolveModelPricing } from '../../core/model-pricing.js';
import { parseVertexEndpoint } from '../../core/vertex-location.js';
import { savedModelParameters } from './helper-model-parameter-tools.js';

const modelRoles = ['main', 'translation', 'helper', 'context', 'script', 'title'] as const;
const promptPresetSettings = ['global.mainPromptPreset', 'global.translationPromptPreset'];
const autoTranslationSettings = ['global.autoTranslate', 'global.translationLanguage'];
const settings = [
  ...modelRoles.map((role) => `global.${role}Model`),
  ...promptPresetSettings,
  ...autoTranslationSettings,
  'chat.mainModel',
  'chat.mainPromptPreset',
  'chat.maxCalls',
  'chat.storyUi',
  'chat.storyUiStyle',
  'newChat.maxCalls',
  'newChat.storyUi',
  'newChat.storyUiStyle',
  'newChat.autoRefusalRetryEnabled',
  'newChat.autoRefusalMaxRetries',
  'newChat.loreContext',
] as const;
const DEFAULT_REGISTERED_MAX_OUTPUT_TOKENS = 8192;
const CONNECTION_CATALOG_LIST_MAX = 200;
const SETTINGS_UPDATE_BATCH_MAX = 20;

export const HELPER_SETTINGS_MUTATIONS = new Set([
  'settings.update',
  'model.pricing.update',
  'model.pricing.backfill',
  'model.parameters.update',
  'model.register',
  'model.delete',
  'illustration-preset.select',
]);

const backfilled = (backfill?: { estimatedCalls: number; partialCalls: number }) =>
  !!backfill && backfill.estimatedCalls + backfill.partialCalls > 0;

type SettingValue = string | number | boolean | null | Record<string, unknown>;
const isScalar = (value: SettingValue): value is string | number | boolean | null =>
  value === null || typeof value !== 'object';

function settingValue(store: Store, setting: string, chatId?: string): SettingValue {
  if (setting === 'newChat.loreContext') {
    const { revision: _revision, ...policy } = loreContextDefaults(store);
    return policy;
  }
  if (setting === 'global.autoTranslate') return autoTranslationDefaults(store.db).autoTranslate;
  if (setting === 'global.translationLanguage')
    return autoTranslationDefaults(store.db).translationLanguage;
  if (promptPresetSettings.includes(setting)) {
    const workspace = promptWorkspace(store);
    return (
      (setting === 'global.mainPromptPreset' ? workspace.main : workspace.translation).presetId ??
      null
    );
  }
  if (setting.startsWith('newChat.')) {
    const key = setting.slice('newChat.'.length) as Exclude<
      keyof ChatGenerationDefaults,
      'revision'
    >;
    return chatGenerationDefaults(store.db)[key];
  }
  if ((settings as readonly string[]).includes(setting) && setting.startsWith('global.')) {
    const role = setting.slice('global.'.length, -'Model'.length) as WorkspaceModelRole;
    return workspaceModelRef(promptWorkspace(store), role)?.id ?? null;
  }
  if (!chatId) return null;
  if (setting === 'chat.maxCalls') return store.chat(chatId).settings.maxCalls;
  if (setting === 'chat.storyUi') return store.chat(chatId).settings.storyUi ?? false;
  if (setting === 'chat.storyUiStyle') return store.chat(chatId).settings.storyUiStyle ?? 'auto';
  const profile = store.product.profile(chatId);
  return setting === 'chat.mainModel'
    ? (profile.pinned?.mainModel?.id ?? null)
    : (profile.pinned?.mainPromptPresetId ?? null);
}

function selectionLabel(store: Store, setting: string, value: SettingValue) {
  if (typeof value !== 'string') return value === null ? null : undefined;
  if (setting === 'global.translationLanguage') return undefined;
  try {
    if (setting === 'chat.storyUiStyle' || setting === 'newChat.storyUiStyle')
      return isStoryUiThemeSetting(value)
        ? readTheme(store, value.slice('theme:'.length)).title
        : undefined;
    return store.product.stored<{ title: string }>(
      setting === 'chat.mainPromptPreset' || promptPresetSettings.includes(setting)
        ? 'prompt-preset'
        : 'model',
      value
    ).title;
  } catch (error) {
    if (!(error instanceof HttpError)) throw error;
    return undefined;
  }
}

export function applyHelperSettingsMutation(
  store: Store,
  workspace: HelperWorkspace,
  task: Pick<HelperTask, 'id' | 'conversationId'>,
  receiptId: string,
  name: string,
  args: Record<string, unknown>,
  chatId?: string
): unknown {
  if (
    name.startsWith('model.pricing.') &&
    (args.judgment !== undefined || args.judgmentTarget !== undefined)
  ) {
    assertJudgmentPricingRequest(store, name, args);
    const read = () =>
      invokeHelperSettingsTool(store, 'model.pricing.read', {
        judgment: true,
        ...(args.judgmentTarget === undefined ? {} : { judgmentTarget: args.judgmentTarget }),
      }) as { pricing: unknown; revision: number };
    const before = read();
    const result = invokeHelperSettingsTool(store, name, args, chatId) as {
      providerModelId: string;
      pricing: unknown;
      estimatedCalls?: number;
      partialCalls?: number;
      backfill?: { estimatedCalls: number; partialCalls: number };
    };
    const changed =
      name === 'model.pricing.backfill'
        ? (result.estimatedCalls ?? 0) + (result.partialCalls ?? 0) > 0
        : !isDeepStrictEqual(before.pricing, result.pricing) || backfilled(result.backfill);
    recordHelperTaskResult(workspace, task, {
      receiptId,
      operation: name,
      requestedTargets: 1,
      targets: !changed
        ? []
        : [
            {
              kind: 'settings',
              id: 'judgment',
              title: result.providerModelId,
              revision: read().revision,
              setting: 'judgment.pricing',
            },
          ],
    });
    return result;
  }
  if (name === 'model.pricing.update') {
    const modelId = text(args.modelId, 'saved model ID', 100);
    const before = store.product.writable<ModelPreset>('model', modelId);
    const result = invokeHelperSettingsTool(store, name, args, chatId) as {
      backfill?: { estimatedCalls: number; partialCalls: number };
    };
    const after = store.product.stored<ModelPreset>('model', modelId);
    recordHelperTaskResult(workspace, task, {
      receiptId,
      operation: name,
      requestedTargets: 1,
      targets:
        isDeepStrictEqual(
          before.pricing ?? { mode: 'official' },
          after.pricing ?? { mode: 'official' }
        ) && !backfilled(result.backfill)
          ? []
          : [
              {
                kind: 'settings',
                id: modelId,
                title: after.title,
                revision: after.revision,
                setting: 'model.pricing',
                beforePricing: before.pricing ?? { mode: 'official' },
                afterPricing: after.pricing ?? { mode: 'official' },
              },
            ],
    });
    return result;
  }
  if (name === 'model.pricing.backfill') {
    const result = invokeHelperSettingsTool(store, name, args, chatId) as {
      modelId: string;
      estimatedCalls: number;
      partialCalls: number;
    };
    const model = store.product.stored<ModelPreset>('model', result.modelId);
    recordHelperTaskResult(workspace, task, {
      receiptId,
      operation: name,
      requestedTargets: 1,
      targets:
        result.estimatedCalls + result.partialCalls > 0
          ? [
              {
                kind: 'settings',
                id: model.id,
                title: model.title,
                revision: model.revision,
                setting: 'model.pricing',
              },
            ]
          : [],
    });
    return result;
  }
  if (name === 'model.register' || name === 'model.delete') {
    const result = invokeHelperSettingsTool(store, name, args, chatId) as {
      modelId: string;
      title: string;
      revision: number;
    };
    recordHelperTaskResult(workspace, task, {
      receiptId,
      operation: name,
      requestedTargets: 1,
      targets: [
        {
          kind: 'settings',
          id: result.modelId,
          title: result.title,
          revision: result.revision,
          setting: name,
        },
      ],
    });
    return result;
  }
  if (name === 'illustration-preset.select') {
    const scope = text(args.scope, 'scope', 10);
    const targetId = scope === 'global' ? 'global' : text(args.targetId, 'target ID', 100);
    const selected = () => {
      const preferences = illustrationPresetPreferences(store);
      return scope === 'global'
        ? preferences.defaultPresetId
        : ((scope === 'bot' ? preferences.botPresets : preferences.chatPresets)[targetId] ?? null);
    };
    const label = (id: string | null) => {
      if (id === null) return null;
      try {
        return readIllustrationPreset(store, id).title;
      } catch (error) {
        if (!(error instanceof HttpError)) throw error;
        return null;
      }
    };
    const before = selected();
    const result = selectIllustrationPreset(store, args);
    const after = selected();
    recordHelperTaskResult(workspace, task, {
      receiptId,
      operation: name,
      requestedTargets: 1,
      targets:
        before === after
          ? []
          : [
              {
                kind: 'settings',
                id: targetId,
                title:
                  scope === 'global'
                    ? '기본값'
                    : scope === 'bot'
                      ? store.product.stored<{ title: string }>('content', targetId).title
                      : store.chat(targetId).title,
                revision: result.revision,
                setting:
                  scope === 'global' ? 'illustrationPreset.global' : `${scope}.illustrationPreset`,
                before,
                after,
                beforeLabel: label(before),
                afterLabel: label(after),
              },
            ],
    });
    return result;
  }
  if (name === 'model.parameters.update') {
    const result = invokeHelperModelParameterTool(store, name, args);
    recordHelperTaskResult(workspace, task, {
      receiptId,
      operation: name,
      requestedTargets: 1,
      targets: result.changed
        ? [
            {
              kind: 'settings',
              id: result.modelId,
              title: result.title,
              revision: result.revision,
              setting: 'model.parameters',
            },
          ]
        : [],
    });
    return result;
  }
  if (args.updates !== undefined) {
    fields(args, ['updates']);
    if (
      !Array.isArray(args.updates) ||
      !args.updates.length ||
      args.updates.length > SETTINGS_UPDATE_BATCH_MAX
    )
      throw new HelperToolError(400, 'INVALID_SETTINGS_UPDATES');
    const groups = new Map<string, { expected: number; current: number }>();
    const updates: unknown[] = [];
    const targets: HelperTaskResultTarget[] = [];
    for (const raw of args.updates) {
      const item = record(raw);
      fields(item, ['setting', 'expectedRevision', 'value']);
      const setting = text(item.setting, 'setting', 100);
      const expected = number(item.expectedRevision, 'settings revision', 0);
      const group = settingGroup(setting);
      const chained = groups.get(group);
      if (chained && chained.expected !== expected)
        throw new HelperToolError(
          409,
          'SETTINGS_REVISION_MISMATCH',
          `give every update of ${setting}'s group the same expectedRevision from settings.read.`
        );
      const updated = updateSetting(
        store,
        { ...item, setting, expectedRevision: chained ? chained.current : expected },
        chatId
      );
      groups.set(group, { expected, current: updated.result.revision });
      updates.push(updated.result);
      targets.push(...updated.targets);
    }
    recordHelperTaskResult(workspace, task, {
      receiptId,
      operation: name,
      requestedTargets: args.updates.length,
      targets,
    });
    return { updates };
  }
  const { result, targets } = updateSetting(store, args, chatId);
  recordHelperTaskResult(workspace, task, {
    receiptId,
    operation: name,
    requestedTargets: 1,
    targets,
  });
  return result;
}

function settingGroup(setting: string) {
  if (autoTranslationSettings.includes(setting)) return 'autoTranslation';
  if (setting === 'newChat.loreContext') return 'loreContextDefaults';
  if (setting.startsWith('newChat.')) return 'newChat';
  if (setting.startsWith('global.')) return 'global';
  if (setting === 'chat.mainModel' || setting === 'chat.mainPromptPreset') return 'chat.profile';
  return 'chat.settings';
}

function updateSetting(store: Store, args: Record<string, unknown>, chatId?: string) {
  const setting = text(args.setting, 'setting', 100);
  const before = settingValue(store, setting, chatId);
  const beforeLabel = selectionLabel(store, setting, before);
  const result = invokeHelperSettingsTool(store, 'settings.update', args, chatId) as {
    revision: number;
  };
  const after = settingValue(store, setting, chatId);
  const targets: HelperTaskResultTarget[] = isDeepStrictEqual(before, after)
    ? []
    : [
        {
          kind: 'settings',
          id: setting.startsWith('global.') || setting.startsWith('newChat.') ? 'global' : chatId!,
          title:
            setting.startsWith('global.') || setting.startsWith('newChat.')
              ? '기본값'
              : store.chat(chatId!).title,
          revision: result.revision,
          setting,
          ...(isScalar(before) && isScalar(after)
            ? {
                before,
                after,
                beforeLabel,
                afterLabel: selectionLabel(store, setting, after),
              }
            : {}),
        },
      ];
  return { result, targets };
}

export function invokeHelperSettingsTool(
  store: Store,
  name: string,
  value: unknown,
  chatId?: string
): unknown {
  if (name.startsWith('model.pricing.')) return invokeHelperPricingTool(store, name, value);
  if (name.startsWith('model.parameters.'))
    return invokeHelperModelParameterTool(store, name, value);
  const args = record(value);
  if (name === 'model.list') {
    fields(args, ['includeCatalog', 'catalogQuery']);
    if (args.includeCatalog !== undefined && typeof args.includeCatalog !== 'boolean')
      throw new HttpError(400, 'Invalid includeCatalog');
    const catalogQuery =
      args.catalogQuery === undefined
        ? undefined
        : text(args.catalogQuery, 'catalog query', 200, true).trim().toLowerCase();
    const includeCatalog = args.includeCatalog === true || catalogQuery !== undefined;
    const connections = new Map(
      (store.product.all('connection') as Connection[]).map((connection) => [
        connection.id,
        connection,
      ])
    );
    return {
      models: (store.product.all('model') as ModelPreset[]).map((model) => {
        const connection = connections.get(model.connectionId);
        return {
          id: model.id,
          title: model.title,
          revision: model.revision,
          connectionId: model.connectionId,
          providerModelId: model.modelId,
          selectable: model.enabled !== false && connection?.enabled === true,
          ...(connection
            ? {
                protocol: connection.protocol,
                pricing: {
                  mode: model.pricing?.mode ?? 'official',
                  known: resolveModelPricing(model, connection) !== undefined,
                },
                parameters: savedModelParameters(model, connection.protocol),
              }
            : {}),
        };
      }),
      connections: [...connections.values()].map((connection) => {
        const vertex =
          connection.protocol === 'vertex-gemini-v1'
            ? parseVertexEndpoint(connection.endpoint)
            : null;
        const catalog = catalogQuery
          ? connection.catalog.filter(
              (item) =>
                item.id.toLowerCase().includes(catalogQuery) ||
                item.name.toLowerCase().includes(catalogQuery)
            )
          : connection.catalog;
        return {
          id: connection.id,
          title: connection.title,
          revision: connection.revision,
          protocol: connection.protocol,
          enabled: connection.enabled,
          ...(vertex ? { location: vertex.location } : {}),
          ...(includeCatalog
            ? {
                catalog: catalog
                  .slice(0, CONNECTION_CATALOG_LIST_MAX)
                  .map((item) => ({ id: item.id, name: item.name })),
                ...(catalogQuery ? { catalogMatches: catalog.length } : {}),
              }
            : {}),
          catalogTotal: connection.catalog.length,
        };
      }),
    };
  }
  if (name === 'model.register') {
    fields(args, ['connectionId', 'providerModelId', 'title', 'maxOutputTokens']);
    const connectionId = text(args.connectionId, 'connection ID', 100);
    store.product.assertAvailable('connection', connectionId);
    const saved = store.product.model({
      title: text(args.title, 'model title', 200),
      connectionId,
      modelId: text(args.providerModelId, 'provider model ID', 300),
      maxOutputTokens:
        args.maxOutputTokens === undefined
          ? DEFAULT_REGISTERED_MAX_OUTPUT_TOKENS
          : number(args.maxOutputTokens, 'maximum output tokens', 1),
      temperature: null,
      enabled: true,
    }) as ModelPreset;
    return {
      modelId: saved.id,
      title: saved.title,
      revision: saved.revision,
      connectionId,
      providerModelId: saved.modelId,
    };
  }
  if (name === 'model.delete') {
    fields(args, ['modelId', 'expectedRevision']);
    const modelId = text(args.modelId, 'saved model ID', 100);
    const expectedRevision = number(args.expectedRevision, 'model revision');
    const model = store.product.editable<ModelPreset>('model', modelId, expectedRevision);
    const use = modelInUse(store, modelId);
    if (use) throw new HelperToolError(409, 'MODEL_IN_USE', `${use}`);
    deleteLibraryItem(store, 'model', modelId, { expectedRevision });
    return { modelId, title: model.title, revision: model.revision, deleted: true };
  }
  if (name === 'usage.read') {
    fields(args, ['from', 'to', 'breakdown']);
    const breakdown =
      args.breakdown === undefined
        ? undefined
        : choice(args.breakdown, [...USAGE_BREAKDOWNS, 'all'], 'usage breakdown');
    return usageReport(
      store,
      parseInput(personalWorkspaceOperations.readUsage.input, { from: args.from, to: args.to }),
      breakdown === 'all' ? USAGE_BREAKDOWNS : breakdown ? [breakdown] : []
    );
  }
  if (name === 'settings.read') {
    fields(args, []);
    const global = promptWorkspace(store);
    const choice = (ref: { id: string } | null | undefined) => {
      if (!ref) return null;
      try {
        const model = store.product.available<ModelPreset>('model', ref.id);
        return { id: ref.id, title: model.title, providerModelId: model.modelId };
      } catch (error) {
        if (!(error instanceof HttpError)) throw error;
        return { id: ref.id, unavailable: true };
      }
    };
    const models = Object.fromEntries(
      modelRoles.map((role) => [role, choice(workspaceModelRef(global, role))])
    );
    const result = {
      newChat: chatGenerationDefaults(store.db),
      loreContextDefaults: loreContextDefaults(store),
      autoTranslation: autoTranslationDefaults(store.db),
      global: {
        revision: global.revision,
        models,
        prompts: {
          main: { title: global.main.title, presetId: global.main.presetId ?? null },
          translation: {
            title: global.translation.title,
            presetId: global.translation.presetId ?? null,
          },
        },
      },
    };
    if (!chatId) return result;
    const chat = store.chat(chatId);
    const profile = store.product.profile(chatId);
    const effective = chatPromptWorkspace(store, profile.pinned);
    return {
      ...result,
      chat: {
        id: chatId,
        profileRevision: profile.revision,
        settingsRevision: chat.settingsRevision,
        pinned: {
          mainModel: choice(profile.pinned?.mainModel),
          mainPromptPresetId: profile.pinned?.mainPromptPresetId ?? null,
        },
        effective: {
          models: Object.fromEntries(
            modelRoles.map((role) => [role, choice(workspaceModelRef(effective, role))])
          ),
          mainModel: choice(effective.modelRoutes.main),
          mainPrompt: {
            title: effective.main.title,
            presetId: effective.pinnedMainPreset?.id ?? effective.main.presetId ?? null,
            revision: effective.pinnedMainPreset?.revision ?? effective.revision,
          },
          translationPrompt: {
            title: effective.translation.title,
            presetId: effective.translation.presetId ?? null,
            revision: effective.revision,
          },
        },
        maxCalls: chat.settings.maxCalls,
        storyUi: chat.settings.storyUi ?? false,
        storyUiStyle: chat.settings.storyUiStyle ?? 'auto',
      },
    };
  }
  if (name === 'illustration-preset.select') return selectIllustrationPreset(store, args);
  if (name !== 'settings.update') throw new HelperToolError(400, 'UNKNOWN_SETTINGS_TOOL');
  fields(args, ['setting', 'expectedRevision', 'value']);
  const setting = text(args.setting, 'setting', 100);
  if (!(settings as readonly string[]).includes(setting))
    throw new HelperToolError(400, 'INVALID_SETTING');
  const expectedRevision = number(args.expectedRevision, 'settings revision', 0);
  if (setting === 'newChat.loreContext') {
    const { revision, ...policy } = updateLoreContextDefaults(
      store,
      parseInput(promptOperations.updateLoreContextDefaults.input, {
        ...record(args.value),
        expectedRevision,
      })
    );
    return { setting, revision, value: policy };
  }
  if (autoTranslationSettings.includes(setting)) {
    const current = autoTranslationDefaults(store.db);
    const updated = saveAutoTranslationDefaults(
      store,
      parseInput(translationOperations.saveAutoTranslationDefaults.input, {
        expectedRevision,
        autoTranslate: setting === 'global.autoTranslate' ? args.value : current.autoTranslate,
        translationLanguage:
          setting === 'global.translationLanguage' ? args.value : current.translationLanguage,
      })
    );
    return {
      setting,
      revision: updated.revision,
      value:
        setting === 'global.autoTranslate' ? updated.autoTranslate : updated.translationLanguage,
    };
  }
  if (promptPresetSettings.includes(setting)) {
    const updated = applyWorkspacePromptPreset(
      store,
      parseInput(promptOperations.applyPreset.input, {
        expectedRevision,
        role: setting === 'global.mainPromptPreset' ? 'main' : 'translation',
        presetId: args.value,
      })
    );
    return {
      setting,
      revision: updated.revision,
      value: settingValue(store, setting),
    };
  }
  if (setting.startsWith('newChat.')) {
    const key = setting.slice('newChat.'.length) as Exclude<
      keyof ChatGenerationDefaults,
      'revision'
    >;
    const current = chatGenerationDefaults(store.db);
    const { revision: _revision, ...values } = current;
    const updated = saveChatGenerationDefaults(
      store,
      parseInput(chatOperations.updateGenerationDefaults.input, {
        ...values,
        [key]: args.value,
        expectedRevision,
      })
    );
    return { setting, revision: updated.revision, value: updated[key] };
  }
  if (setting.startsWith('global.')) {
    if (args.value !== null && typeof args.value !== 'string')
      throw new HelperToolError(400, 'INVALID_MODEL_ID');
    const modelId = args.value === null ? null : text(args.value, 'model ID', 100);
    const current = modelWorkspace(store);
    const role = setting.slice('global.'.length, -'Model'.length) as WorkspaceModelRole;
    const routes = { ...current.routes };
    const ref = modelId === null ? null : { id: modelId };
    const optional: Record<string, unknown> = {};
    if (role === 'main' || role === 'translation') routes[role] = ref;
    else optional[`${role}Model`] = ref;
    const updated = updateModelWorkspace(store, {
      expectedRevision,
      routes,
      translationPolicy: current.translationPolicy,
      ...optional,
    });
    return {
      setting,
      revision: updated.revision,
      value: workspaceModelRef(promptWorkspace(store), role),
    };
  }
  if (!chatId) throw new HelperToolError(403, 'CHAT_SCOPE_REQUIRED');
  if (setting === 'chat.mainModel' || setting === 'chat.mainPromptPreset') {
    if (args.value !== null && typeof args.value !== 'string')
      throw new HelperToolError(400, 'INVALID_SELECTION_ID');
    const id = args.value === null ? null : text(args.value, 'selection ID', 100);
    const profile = store.product.profile(chatId);
    const pinned = { ...profile.pinned };
    if (setting === 'chat.mainModel') {
      if (id === null) delete pinned.mainModel;
      else pinned.mainModel = { id };
    } else if (id === null) delete pinned.mainPromptPresetId;
    else pinned.mainPromptPresetId = id;
    const updated = store.product.updateProfile(chatId, {
      expectedRevision,
      image: profile.image,
      pinned,
    });
    return {
      setting,
      revision: updated.revision,
      value:
        setting === 'chat.mainModel'
          ? (updated.pinned?.mainModel ?? null)
          : (updated.pinned?.mainPromptPresetId ?? null),
    };
  }
  const chat = store.chat(chatId);
  if (
    setting === 'chat.maxCalls' &&
    (!Number.isSafeInteger(args.value) ||
      Number(args.value) < 1 ||
      Number(args.value) > MAX_MAIN_MODEL_CALLS)
  )
    throw new HelperToolError(400, 'INVALID_MAX_CALLS');
  const key = setting.slice('chat.'.length) as keyof Settings;
  const next = normalizeChatSettings({ ...chat.settings, [key]: args.value });
  const updated = store.settings(chatId, expectedRevision, next);
  return {
    setting,
    revision: updated.settingsRevision,
    value: updated.settings[key],
  };
}
