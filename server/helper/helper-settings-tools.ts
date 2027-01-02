import {
  assertJudgmentPricingRequest,
  backfillModelPricing,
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
import {
  isJudgmentOnlyProtocol,
  workspaceModelRef,
  type ModelPreset,
  type WorkspaceModelRole,
} from '../../core/product.js';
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
import { modelInUse } from './helper-model-in-use.js';
import { HelperToolError } from '../app-errors.js';
import { choice, fields, HttpError, number, record, text } from '../request-validation.js';
import type { Store } from '../store.js';
import { USAGE_BREAKDOWNS, usageReport, usageReportDate } from '../providers/usage-report.js';
import { writingUsage } from './writing-usage.js';
import {
  personalWorkspaceOperations,
  promptOperations,
  saveAutoTranslationDefaultsInput,
  updateChatGenerationDefaultsInput,
} from '#contracts/operations';
import { parseInput } from '../endpoint.js';
import { resolveModelPricing } from '../../core/model-pricing.js';
import { parseVertexEndpoint } from '../../core/vertex-location.js';

const modelRoles = [
  'main',
  'translation',
  'selectionRevision',
  'illustrationPrompt',
  'auxiliary',
] as const;
/** @deprecated 1.x compatibility aliases mapped onto `global.auxiliaryModel` (scheduled for v2.0 removal). */
const legacyAuxiliarySettings = [
  'global.contextModel',
  'global.scriptModel',
  'global.titleModel',
] as const;
const promptPresetSettings = ['global.mainPromptPreset', 'global.translationPromptPreset'];
const autoTranslationSettings = ['global.autoTranslate', 'global.translationLanguage'];
const settings = [
  ...modelRoles.map((role) => `global.${role}Model`),
  ...legacyAuxiliarySettings,
  ...promptPresetSettings,
  ...autoTranslationSettings,
  'chat.mainModel',
  'chat.mainPromptPreset',
  'chat.maxCalls',
  'chat.storyUi',
  'chat.storyUiStyle',
  'chat.botAssets',
  'chat.webSearch',
  'newChat.maxCalls',
  'newChat.storyUi',
  'newChat.storyUiStyle',
  'newChat.botAssets',
  'newChat.webSearch',
  'newChat.autoTitle',
  'newChat.titleLanguage',
  'newChat.autoRefusalRetryEnabled',
  'newChat.autoRefusalMaxRetries',
  'newChat.partialRefusalPolicy',
  'newChat.loreContext',
] as const;
const DEFAULT_REGISTERED_MAX_OUTPUT_TOKENS = 8192;
const CONNECTION_CATALOG_LIST_MAX = 200;
export const SETTINGS_UPDATE_BATCH_MAX = 20;

type SettingValue = string | number | boolean | null | Record<string, unknown>;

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
    if (role === 'illustrationPrompt') {
      return modelWorkspace(store).illustrationPromptModel?.id ?? null;
    }
    return workspaceModelRef(promptWorkspace(store), role)?.id ?? null;
  }
  if (!chatId) return null;
  if (setting === 'chat.maxCalls') return store.chat(chatId).settings.maxCalls;
  if (setting === 'chat.storyUi') return store.chat(chatId).settings.storyUi ?? false;
  if (setting === 'chat.storyUiStyle') return store.chat(chatId).settings.storyUiStyle ?? 'auto';
  if (setting === 'chat.botAssets')
    return store.chat(chatId).settings.botAssets ?? chatGenerationDefaults(store.db).botAssets;
  if (setting === 'chat.webSearch')
    return store.chat(chatId).settings.webSearch ?? chatGenerationDefaults(store.db).webSearch;
  const profile = store.profiles.get(chatId);
  return setting === 'chat.mainModel'
    ? (profile.pinned?.mainModel?.id ?? null)
    : (profile.pinned?.mainPromptPresetId ?? null);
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
    throw new HelperToolError(
      400,
      'INVALID_SETTING',
      `unknown setting "${setting}" (allowed: ${settings.join(', ')})`
    );
  const expectedRevision =
    args.expectedRevision === undefined
      ? undefined
      : number(args.expectedRevision, 'settings revision', 0);
  const revisionArg = expectedRevision !== undefined ? { expectedRevision } : {};
  if (setting === 'newChat.loreContext') {
    const { revision, ...policy } = updateLoreContextDefaults(
      store,
      parseInput(promptOperations.updateLoreContextDefaults.input, {
        ...record(args.value),
        ...revisionArg,
      })
    );
    return { setting, revision, value: policy };
  }
  if (autoTranslationSettings.includes(setting)) {
    const current = autoTranslationDefaults(store.db);
    const updated = saveAutoTranslationDefaults(
      store,
      parseInput(saveAutoTranslationDefaultsInput, {
        ...revisionArg,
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
        ...revisionArg,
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
      parseInput(updateChatGenerationDefaultsInput, {
        ...values,
        [key]: args.value,
        ...revisionArg,
      })
    );
    return { setting, revision: updated.revision, value: updated[key] };
  }
  if (setting.startsWith('global.')) {
    if (args.value !== null && typeof args.value !== 'string')
      throw new HelperToolError(
        400,
        'INVALID_MODEL_ID',
        `${setting} requires a saved model ID string or null.`
      );
    const modelId = args.value === null ? null : text(args.value, 'model ID', 100);
    const current = modelWorkspace(store);
    const rawRole = setting.slice('global.'.length, -'Model'.length) as WorkspaceModelRole;
    const role: WorkspaceModelRole =
      rawRole === 'context' || rawRole === 'script' || rawRole === 'title' ? 'auxiliary' : rawRole;
    const routes = { ...current.routes };
    const ref = modelId === null ? null : { id: modelId };
    const optional: Record<string, unknown> = {};
    if (role === 'main' || role === 'translation') routes[role] = ref;
    else optional[`${role}Model`] = ref;
    const updated = updateModelWorkspace(store, {
      ...revisionArg,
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
      throw new HelperToolError(
        400,
        'INVALID_SELECTION_ID',
        `${setting} requires a saved ID string or null.`
      );
    const id = args.value === null ? null : text(args.value, 'selection ID', 100);
    const profile = store.profiles.get(chatId);
    const pinned = { ...profile.pinned };
    if (setting === 'chat.mainModel') {
      if (id === null) delete pinned.mainModel;
      else pinned.mainModel = { id };
    } else if (id === null) delete pinned.mainPromptPresetId;
    else pinned.mainPromptPresetId = id;
    const updated = store.profiles.update(chatId, {
      ...revisionArg,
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
    throw new HelperToolError(
      400,
      'INVALID_MAX_CALLS',
      `chat.maxCalls must be an integer from 1 to ${MAX_MAIN_MODEL_CALLS}.`
    );
  const key = setting.slice('chat.'.length) as keyof Settings;
  const inheritable = key === 'botAssets' || key === 'webSearch';
  const value = inheritable && args.value === null ? undefined : args.value;
  const next = normalizeChatSettings({ ...chat.settings, [key]: value });
  const updated = store.settings(chatId, expectedRevision, next);
  return {
    setting,
    revision: updated.settingsRevision,
    value: inheritable ? (updated.settings[key] ?? null) : updated.settings[key],
  };
}

function updateSettingWithTarget(store: Store, args: Record<string, unknown>, chatId?: string) {
  return { result: updateSingleSetting(store, args, chatId) };
}

export function listWorkspaceModels(store: Store, value: unknown) {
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
        selectable:
          model.enabled !== false &&
          connection?.enabled === true &&
          !isJudgmentOnlyProtocol(connection.protocol),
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

export function registerWorkspaceModel(store: Store, value: unknown) {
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

export function deleteWorkspaceModel(store: Store, value: unknown) {
  const args = record(value);
  fields(args, ['modelId', 'expectedRevision']);
  const modelId = text(args.modelId, 'saved model ID', 100);
  return store.transaction(() => {
    const expectedRevision =
      args.expectedRevision === undefined
        ? undefined
        : number(args.expectedRevision, 'model revision');
    const model = store.product.editable('model', modelId, expectedRevision);
    const use = modelInUse(store, modelId);
    if (use) throw new HelperToolError(409, 'MODEL_IN_USE', `${use}`);
    deleteLibraryItem(
      store,
      'model',
      modelId,
      expectedRevision !== undefined ? { expectedRevision } : {}
    );
    return { modelId, title: model.title, revision: model.revision, deleted: true };
  });
}

export function readHelperUsage(store: Store, value: unknown) {
  const args = record(value);
  fields(args, ['from', 'to', 'breakdown']);
  const breakdown =
    args.breakdown === undefined
      ? undefined
      : choice(args.breakdown, [...USAGE_BREAKDOWNS, 'all', 'writing'], 'usage breakdown');
  const todayKst = usageReportDate(new Date().toISOString()).date;
  const to = args.to === undefined ? todayKst : args.to;
  const from =
    args.from === undefined
      ? typeof to === 'string' && /^\d{4}-\d{2}-\d{2}$/u.test(to)
        ? new Date(Date.parse(`${to}T00:00:00.000Z`) - 29 * 86400_000).toISOString().slice(0, 10)
        : new Date(Date.parse(`${todayKst}T00:00:00.000Z`) - 29 * 86400_000)
            .toISOString()
            .slice(0, 10)
      : args.from;
  const range = parseInput(personalWorkspaceOperations.readUsage.input, { from, to });
  if (breakdown === 'writing') {
    const report = usageReport(store, range, []);
    return { ...report, writing: writingUsage(store, report) };
  }
  return usageReport(
    store,
    range,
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
  const currentModelWorkspace = modelWorkspace(store);
  const models = Object.fromEntries(
    modelRoles.map((role) => [
      role,
      selectedModel(
        role === 'illustrationPrompt'
          ? (currentModelWorkspace.illustrationPromptModel ?? null)
          : workspaceModelRef(global, role)
      ),
    ])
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
  const profile = store.profiles.get(chatId);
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
        botAssets: chat.settings.botAssets ?? result.newChat.botAssets,
        webSearch: chat.settings.webSearch ?? result.newChat.webSearch,
        models: Object.fromEntries(
          modelRoles.map((role) => [
            role,
            selectedModel(
              role === 'illustrationPrompt'
                ? (currentModelWorkspace.illustrationPromptModel ?? null)
                : workspaceModelRef(effective, role)
            ),
          ])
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
      botAssets: chat.settings.botAssets ?? null,
      webSearch: chat.settings.webSearch ?? null,
      storyUi: chat.settings.storyUi ?? false,
      storyUiStyle: chat.settings.storyUiStyle ?? 'auto',
    },
  };
}

export function applyHelperSettingsUpdate(
  store: Store,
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
      throw new HelperToolError(
        400,
        'INVALID_SETTINGS_UPDATES',
        `updates must be a non-empty array of at most ${SETTINGS_UPDATE_BATCH_MAX} { setting, expectedRevision, value } objects.`
      );
    const groups = new Map<string, { expected: number | undefined; current: number }>();
    const parsedItems = args.updates.map((raw) => {
      const item = record(raw);
      fields(item, ['setting', 'expectedRevision', 'value']);
      return {
        item,
        setting: text(item.setting, 'setting', 100),
      };
    });
    // Coalesce multiple auxiliary-model aliases in one batch with unified priority
    // (`auxiliaryModel` > `scriptModel` > `contextModel` > `titleModel`) so a trailing
    // legacy `titleModel: null` never wipes an earlier `contextModel` / `scriptModel`.
    const auxPriority = [
      'global.auxiliaryModel',
      'global.scriptModel',
      'global.contextModel',
      'global.titleModel',
    ] as const;
    const auxItems = parsedItems.filter((entry) =>
      (auxPriority as readonly string[]).includes(entry.setting)
    );
    let resolvedBatchAuxValue: unknown = undefined;
    if (auxItems.length > 1) {
      const explicitAux = auxItems.findLast((entry) => entry.setting === 'global.auxiliaryModel');
      if (explicitAux) {
        resolvedBatchAuxValue = explicitAux.item.value;
      } else {
        let chosen: unknown = null;
        for (const key of auxPriority.slice(1)) {
          const match = auxItems.findLast((entry) => entry.setting === key);
          if (match && match.item.value !== null) {
            chosen = match.item.value;
            break;
          }
        }
        resolvedBatchAuxValue = chosen;
      }
    }
    const updates: unknown[] = [];
    for (const { item, setting } of parsedItems) {
      const effectiveItem =
        resolvedBatchAuxValue !== undefined && (auxPriority as readonly string[]).includes(setting)
          ? { ...item, value: resolvedBatchAuxValue }
          : item;
      const expected =
        effectiveItem.expectedRevision === undefined
          ? undefined
          : number(effectiveItem.expectedRevision, 'settings revision', 0);
      const group = settingGroup(setting);
      const chained = groups.get(group);
      if (
        chained &&
        expected !== undefined &&
        chained.expected !== undefined &&
        chained.expected !== expected
      )
        throw new HelperToolError(
          409,
          'SETTINGS_REVISION_MISMATCH',
          `give every update of ${setting}'s group the same expectedRevision from settings_manage read.`
        );
      const updated = updateSettingWithTarget(
        store,
        {
          ...effectiveItem,
          setting,
          ...(chained?.expected !== undefined
            ? { expectedRevision: chained.current }
            : expected !== undefined
              ? { expectedRevision: expected }
              : {}),
        },
        chatId
      );
      groups.set(group, {
        expected: chained?.expected ?? expected,
        current: updated.result.revision,
      });
      updates.push(updated.result);
    }
    return { updates };
  }
  return updateSettingWithTarget(store, args, chatId).result;
}

export function applyWorkspaceModelPricingMutation(
  store: Store,
  action: 'update' | 'backfill',
  args: Record<string, unknown>
) {
  if (args.judgment !== undefined || args.judgmentTarget !== undefined) {
    assertJudgmentPricingRequest(store, action, args);
    return action === 'update'
      ? updateModelPricing(store, args)
      : backfillModelPricing(store, args);
  }
  return action === 'update' ? updateModelPricing(store, args) : backfillModelPricing(store, args);
}

export function applyWorkspaceModelParametersUpdate(store: Store, args: Record<string, unknown>) {
  return updateModelParameters(store, args);
}

export function applyWorkspaceModelLifecycle(
  store: Store,
  action: 'register' | 'delete',
  args: Record<string, unknown>
) {
  return action === 'register'
    ? registerWorkspaceModel(store, args)
    : deleteWorkspaceModel(store, args);
}
