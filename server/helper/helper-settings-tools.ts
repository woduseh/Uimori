import {
  assertJudgmentPricingRequest,
  backfillModelPricing,
  readModelPricing,
  updateModelPricing,
} from './helper-pricing-tools.js';
import { savedModelParameters, updateModelParameters } from './helper-model-parameter-tools.js';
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
import { isStoryUiThemeSetting } from '#story-ui/scan';
import type { ModelPreset, WorkspaceModelRole } from '../../core/product.js';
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
  'newChat.titleLanguage',
  'newChat.autoRefusalRetryEnabled',
  'newChat.autoRefusalMaxRetries',
  'newChat.partialRefusalPolicy',
  'newChat.loreContext',
] as const;
const DEFAULT_REGISTERED_MAX_OUTPUT_TOKENS = 8192;
const CONNECTION_CATALOG_LIST_MAX = 200;
export const SETTINGS_UPDATE_BATCH_MAX = 20;

const backfilled = (backfill?: { estimatedCalls: number; partialCalls: number }) =>
  !!backfill && backfill.estimatedCalls + backfill.partialCalls > 0;

type SettingValue = string | number | boolean | null | Record<string, unknown>;
type ResultTask = Pick<HelperTask, 'id' | 'conversationId'>;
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
      'revision' | 'refusalFallbackModel'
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
  if (
    setting === 'global.translationLanguage' ||
    setting === 'newChat.titleLanguage' ||
    setting === 'newChat.partialRefusalPolicy'
  )
    return undefined;
  try {
    if (setting === 'chat.storyUiStyle' || setting === 'newChat.storyUiStyle')
      return isStoryUiThemeSetting(value)
        ? readTheme(store, value.slice('theme:'.length)).title
        : undefined;
    return store.product.stored(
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

function settingGroup(setting: string) {
  if (autoTranslationSettings.includes(setting)) return 'autoTranslation';
  if (setting === 'newChat.loreContext') return 'loreContextDefaults';
  if (setting.startsWith('newChat.')) return 'newChat';
  if (setting.startsWith('global.')) return 'global';
  if (setting === 'chat.mainModel' || setting === 'chat.mainPromptPreset') return 'chat.profile';
  return 'chat.settings';
}

function updateSingleSetting(store: Store, args: Record<string, unknown>, chatId?: string) {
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
      'revision' | 'refusalFallbackModel'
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

function updateSettingWithTarget(store: Store, args: Record<string, unknown>, chatId?: string) {
  const setting = text(args.setting, 'setting', 100);
  const before = settingValue(store, setting, chatId);
  const beforeLabel = selectionLabel(store, setting, before);
  const result = updateSingleSetting(store, args, chatId);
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

export function listHelperModels(store: Store, value: unknown) {
  const args = record(value);
  fields(args, ['includeCatalog', 'catalogQuery']);
  if (args.includeCatalog !== undefined && typeof args.includeCatalog !== 'boolean')
    throw new HttpError(400, 'Invalid includeCatalog');
  const catalogQuery =
    args.catalogQuery === undefined
      ? undefined
      : text(args.catalogQuery, 'catalog query', 200, true).trim().toLowerCase();
  const includeCatalog = args.includeCatalog === true || catalogQuery !== undefined;
  const connections = new Map(
    store.product.all('connection').map((connection) => [connection.id, connection])
  );
  return {
    models: store.product.all('model').map((model) => {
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

export function registerHelperModel(store: Store, value: unknown) {
  const args = record(value);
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

export function deleteHelperModel(store: Store, value: unknown) {
  const args = record(value);
  fields(args, ['modelId', 'expectedRevision']);
  const modelId = text(args.modelId, 'saved model ID', 100);
  const expectedRevision = number(args.expectedRevision, 'model revision');
  const model = store.product.editable('model', modelId, expectedRevision);
  const use = modelInUse(store, modelId);
  if (use) throw new HelperToolError(409, 'MODEL_IN_USE', `${use}`);
  deleteLibraryItem(store, 'model', modelId, { expectedRevision });
  return { modelId, title: model.title, revision: model.revision, deleted: true };
}

export function readHelperUsage(store: Store, value: unknown) {
  const args = record(value);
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

export function readHelperSettings(store: Store, value: unknown, chatId?: string) {
  fields(record(value), []);
  const global = promptWorkspace(store);
  const selectedModel = (ref: { id: string } | null | undefined) => {
    if (!ref) return null;
    try {
      const model = store.product.available('model', ref.id);
      return { id: ref.id, title: model.title, providerModelId: model.modelId };
    } catch (error) {
      if (!(error instanceof HttpError)) throw error;
      return { id: ref.id, unavailable: true };
    }
  };
  const models = Object.fromEntries(
    modelRoles.map((role) => [role, selectedModel(workspaceModelRef(global, role))])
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
        mainModel: selectedModel(profile.pinned?.mainModel),
        mainPromptPresetId: profile.pinned?.mainPromptPresetId ?? null,
      },
      effective: {
        models: Object.fromEntries(
          modelRoles.map((role) => [role, selectedModel(workspaceModelRef(effective, role))])
        ),
        mainModel: selectedModel(effective.modelRoutes.main),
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

export function applyHelperSettingsUpdate(
  store: Store,
  workspace: HelperWorkspace | undefined,
  task: ResultTask | undefined,
  receiptId: string,
  args: Record<string, unknown>,
  chatId?: string
) {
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
          `give every update of ${setting}'s group the same expectedRevision from settings_manage read.`
        );
      const updated = updateSettingWithTarget(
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
      operation: 'settings.update',
      requestedTargets: args.updates.length,
      targets,
    });
    return { updates };
  }
  const { result, targets } = updateSettingWithTarget(store, args, chatId);
  recordHelperTaskResult(workspace, task, {
    receiptId,
    operation: 'settings.update',
    requestedTargets: 1,
    targets,
  });
  return result;
}

export function applyHelperModelPricingMutation(
  store: Store,
  workspace: HelperWorkspace | undefined,
  task: ResultTask | undefined,
  receiptId: string,
  action: 'update' | 'backfill',
  args: Record<string, unknown>
) {
  const operation = action === 'update' ? 'model.pricing.update' : 'model.pricing.backfill';
  if (args.judgment !== undefined || args.judgmentTarget !== undefined) {
    assertJudgmentPricingRequest(store, action, args);
    const read = () =>
      readModelPricing(store, {
        judgment: true,
        ...(args.judgmentTarget === undefined ? {} : { judgmentTarget: args.judgmentTarget }),
      }) as { pricing: unknown; revision: number };
    const before = read();
    const result = (
      action === 'update' ? updateModelPricing(store, args) : backfillModelPricing(store, args)
    ) as {
      providerModelId: string;
      pricing: unknown;
      estimatedCalls?: number;
      partialCalls?: number;
      backfill?: { estimatedCalls: number; partialCalls: number };
    };
    const changed =
      action === 'backfill'
        ? (result.estimatedCalls ?? 0) + (result.partialCalls ?? 0) > 0
        : !isDeepStrictEqual(before.pricing, result.pricing) || backfilled(result.backfill);
    recordHelperTaskResult(workspace, task, {
      receiptId,
      operation,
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
  if (action === 'update') {
    const modelId = text(args.modelId, 'saved model ID', 100);
    const before = store.product.writable('model', modelId);
    const result = updateModelPricing(store, args) as {
      backfill?: { estimatedCalls: number; partialCalls: number };
    };
    const after = store.product.stored('model', modelId);
    recordHelperTaskResult(workspace, task, {
      receiptId,
      operation,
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
  const result = backfillModelPricing(store, args) as {
    modelId: string;
    estimatedCalls: number;
    partialCalls: number;
  };
  const model = store.product.stored('model', result.modelId);
  recordHelperTaskResult(workspace, task, {
    receiptId,
    operation,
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

export function applyHelperModelParametersUpdate(
  store: Store,
  workspace: HelperWorkspace | undefined,
  task: ResultTask | undefined,
  receiptId: string,
  args: Record<string, unknown>
) {
  const result = updateModelParameters(store, args);
  recordHelperTaskResult(workspace, task, {
    receiptId,
    operation: 'model.parameters.update',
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

export function applyHelperModelLifecycle(
  store: Store,
  workspace: HelperWorkspace | undefined,
  task: ResultTask | undefined,
  receiptId: string,
  action: 'register' | 'delete',
  args: Record<string, unknown>
) {
  const operation = action === 'register' ? 'model.register' : 'model.delete';
  const result =
    action === 'register' ? registerHelperModel(store, args) : deleteHelperModel(store, args);
  recordHelperTaskResult(workspace, task, {
    receiptId,
    operation,
    requestedTargets: 1,
    targets: [
      {
        kind: 'settings',
        id: result.modelId,
        title: result.title,
        revision: result.revision,
        setting: operation,
      },
    ],
  });
  return result;
}

export function applyHelperIllustrationPresetSelect(
  store: Store,
  workspace: HelperWorkspace | undefined,
  task: ResultTask | undefined,
  receiptId: string,
  args: Record<string, unknown>
) {
  const scope = text(args.scope, 'scope', 10);
  const targetId = scope === 'global' ? 'global' : text(args.targetId, 'target ID', 100);
  const selected = () => {
    const preferences = illustrationPresetPreferences(store);
    return scope === 'global'
      ? preferences.defaultPresetId || null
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
    operation: 'illustration-preset.select',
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
                    ? store.product.stored('content', targetId).title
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

export function invokeHelperSettingsTool(
  store: Store,
  name: 'usage.read',
  value: unknown
): unknown {
  if (name === 'usage.read') return readHelperUsage(store, value);
  throw new HelperToolError(400, 'UNKNOWN_SETTINGS_TOOL');
}
