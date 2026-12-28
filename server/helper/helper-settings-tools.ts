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
  contentImages,
  contentPortraitImageId,
  isLegacyRisuContent,
  workspaceModelRef,
  type Content,
  type ModelPreset,
  type WorkspaceModelRole,
} from '../../core/product.js';
import { DEFAULT_ILLUSTRATION_PRESET_ID } from '../../core/illustration-presets.js';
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
  updateIllustrationPresetOrganization,
} from '../illustration/illustration-presets.js';
import { illustrationReferenceCandidates } from '../illustration/illustration-settings.js';
import { processImageUpload } from '../illustration/image-processing.js';
import { putImageBlob } from '../illustration/package-images.js';
import { AppError, HelperToolError } from '../app-errors.js';
import {
  choice,
  fields,
  HttpError,
  isSha256Hex,
  number,
  record,
  text,
} from '../request-validation.js';
import type { Store } from '../store.js';
import { USAGE_BREAKDOWNS, usageReport, usageReportDate } from '../providers/usage-report.js';
import { writingUsage } from './writing-usage.js';
import {
  chatOperations,
  personalWorkspaceOperations,
  promptOperations,
  translationOperations,
} from '#contracts/operations';
import { parseInput } from '../endpoint.js';
import { resolveModelPricing } from '../../core/model-pricing.js';
import { parseVertexEndpoint } from '../../core/vertex-location.js';

const modelRoles = [
  'main',
  'translation',
  'helper',
  'illustrationPrompt',
  'context',
  'script',
  'title',
] as const;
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
  'chat.botAssets',
  'chat.webSearch',
  'newChat.maxCalls',
  'newChat.storyUi',
  'newChat.storyUiStyle',
  'newChat.botAssets',
  'newChat.webSearch',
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

function currentSettingGroupRevision(store: Store, setting: string, chatId?: string): number {
  if (setting === 'newChat.loreContext') return loreContextDefaults(store).revision;
  if (autoTranslationSettings.includes(setting)) return autoTranslationDefaults(store.db).revision;
  if (promptPresetSettings.includes(setting)) return promptWorkspace(store).revision;
  if (setting.startsWith('newChat.')) return chatGenerationDefaults(store.db).revision;
  if (setting.startsWith('global.')) return modelWorkspace(store).revision;
  if (!chatId) throw new HelperToolError(403, 'CHAT_SCOPE_REQUIRED');
  if (setting === 'chat.mainModel' || setting === 'chat.mainPromptPreset')
    return store.profiles.get(chatId).revision;
  return store.chat(chatId).settingsRevision;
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
      ? currentSettingGroupRevision(store, setting, chatId)
      : number(args.expectedRevision, 'settings revision', 0);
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
      throw new HelperToolError(
        400,
        'INVALID_MODEL_ID',
        `${setting} requires a saved model ID string or null.`
      );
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
      expectedRevision,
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
  return store.transaction(() => {
    const expectedRevision =
      args.expectedRevision === undefined
        ? store.product.writable('model', modelId).revision
        : number(args.expectedRevision, 'model revision');
    const model = store.product.editable('model', modelId, expectedRevision);
    const use = modelInUse(store, modelId);
    if (use) throw new HelperToolError(409, 'MODEL_IN_USE', `${use}`);
    deleteLibraryItem(store, 'model', modelId, { expectedRevision });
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
    const updates: unknown[] = [];
    for (const raw of args.updates) {
      const item = record(raw);
      fields(item, ['setting', 'expectedRevision', 'value']);
      const setting = text(item.setting, 'setting', 100);
      const expected =
        item.expectedRevision === undefined
          ? undefined
          : number(item.expectedRevision, 'settings revision', 0);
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
          ...item,
          setting,
          ...(chained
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

export function applyHelperModelPricingMutation(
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

export function applyHelperModelParametersUpdate(store: Store, args: Record<string, unknown>) {
  return updateModelParameters(store, args);
}

export function applyHelperModelLifecycle(
  store: Store,
  action: 'register' | 'delete',
  args: Record<string, unknown>
) {
  return action === 'register' ? registerHelperModel(store, args) : deleteHelperModel(store, args);
}

export function applyHelperIllustrationPresetSelect(store: Store, args: Record<string, unknown>) {
  return store.transaction(() => {
    const withRev =
      args.expectedRevision === undefined
        ? { ...args, expectedRevision: illustrationPresetPreferences(store).revision }
        : args;
    return selectIllustrationPreset(store, withRev);
  });
}

type PreparedIllustrationPresetPreview = {
  presetId: string;
  expectedRevision?: number;
  source:
    | { kind: 'content'; contentId: string; imageId?: string; portrait?: true }
    | { kind: 'cut'; imageId: string; chatId?: string }
    | { kind: 'ref'; chatId: string; ref: string }
    | { kind: 'hash'; imageHash: string | null }
    | { kind: 'upload'; processed: Awaited<ReturnType<typeof processImageUpload>> };
};

function assertIllustrationPresetPreviewTarget(
  store: Store,
  presetId: string,
  expectedRevision?: number
) {
  const current = illustrationPresetPreferences(store);
  if (expectedRevision !== undefined && current.revision !== expectedRevision)
    throw new AppError(409, 'REVISION_CONFLICT');
  if (presetId === DEFAULT_ILLUSTRATION_PRESET_ID && current.hideBuiltinDefault)
    throw new HttpError(404, 'Illustration preset not found');
  readIllustrationPreset(store, presetId);
}

function resolveContentImageHash(
  store: Store,
  contentId: string,
  imageId?: string,
  portrait?: true
): string {
  const content = store.product.available('content', contentId) as Content;
  const images = contentImages(content);
  if (portrait) {
    const portraitId = contentPortraitImageId(content);
    const found = portraitId ? images.find((item) => item.id === portraitId) : undefined;
    if (!found) {
      throw new HelperToolError(
        404,
        'IMAGE_NOT_FOUND_IN_CONTENT',
        'This content does not have a portrait image.'
      );
    }
    return found.blobHash;
  }
  const byId = images.find((item) => item.id === imageId);
  if (byId) return byId.blobHash;
  const matchedAssetImageIds = [
    ...new Set(
      (isLegacyRisuContent(content) ? (content.package.nativeRisu?.assets ?? []) : [])
        .filter((asset) => asset.name === imageId)
        .map((asset) => asset.imageId)
        .filter((id) => images.some((item) => item.id === id))
    ),
  ];
  if (matchedAssetImageIds.length === 1) {
    return images.find((item) => item.id === matchedAssetImageIds[0])!.blobHash;
  }
  if (matchedAssetImageIds.length > 1) {
    throw new HelperToolError(
      400,
      'AMBIGUOUS_IMAGE_NAME',
      `Multiple images match asset name "${imageId}"; list images with resource_read (kind="image", action="list") and pass an exact imageId.`
    );
  }
  const byTitle = images.filter((item) => item.title === imageId);
  if (byTitle.length === 1) return byTitle[0]!.blobHash;
  if (byTitle.length > 1) {
    throw new HelperToolError(
      400,
      'AMBIGUOUS_IMAGE_NAME',
      `Multiple images share title "${imageId}"; list images with resource_read (kind="image", action="list") and pass an exact imageId.`
    );
  }
  throw new HelperToolError(404, 'IMAGE_NOT_FOUND_IN_CONTENT');
}

function resolveIllustrationCutHash(store: Store, imageId: string, chatId?: string): string {
  if (chatId) {
    store.chat(chatId);
    const row = store.db
      .prepare('SELECT hash FROM illustration_images WHERE id=? AND chat_id=?')
      .get(imageId, chatId) as { hash: string } | undefined;
    if (!row) throw new HelperToolError(404, 'ILLUSTRATION_IMAGE_NOT_FOUND');
    return row.hash;
  }
  const row = store.db.prepare('SELECT hash FROM illustration_images WHERE id=?').get(imageId) as
    | { hash: string }
    | undefined;
  if (!row) throw new HelperToolError(404, 'ILLUSTRATION_IMAGE_NOT_FOUND');
  return row.hash;
}

export async function prepareHelperIllustrationPresetPreview(
  store: Store,
  value: unknown,
  options?: { activeChatId?: string; signal?: AbortSignal }
): Promise<PreparedIllustrationPresetPreview> {
  const args = record(value);
  fields(args, [
    'presetId',
    'expectedRevision',
    'contentId',
    'imageId',
    'portrait',
    'chatId',
    'ref',
    'imageHash',
    'base64',
  ]);
  const presetId = text(args.presetId, 'preset ID', 100);
  const expectedRevision =
    args.expectedRevision === undefined ? undefined : number(args.expectedRevision, 'revision', 0);
  if (args.portrait !== undefined && typeof args.portrait !== 'boolean') {
    throw new HelperToolError(400, 'INVALID_ARGUMENTS', 'portrait must be a boolean');
  }

  const explicitChatId = args.chatId === undefined ? undefined : text(args.chatId, 'chat ID', 100);
  const hasContent = args.contentId !== undefined || args.portrait !== undefined;
  const hasRef = args.ref !== undefined;
  const hasCut = !hasContent && !hasRef && args.imageId !== undefined;
  const hasHash = args.imageHash !== undefined;
  const hasBase64 = args.base64 !== undefined;

  const sourceCount =
    Number(hasContent) + Number(hasRef) + Number(hasCut) + Number(hasHash) + Number(hasBase64);
  if (sourceCount === 0) {
    throw new HelperToolError(
      400,
      'INVALID_ARGUMENTS',
      'Provide one preview source: contentId+(imageId|portrait:true), chatId+imageId, chatId+ref, imageHash (or null to clear), or base64.'
    );
  }
  if (sourceCount > 1) {
    throw new HelperToolError(
      400,
      'INVALID_ARGUMENTS',
      'Provide only one preview source (contentId, imageId, ref, imageHash, or base64).'
    );
  }
  if (explicitChatId !== undefined && !hasCut && !hasRef) {
    throw new HelperToolError(
      400,
      'INVALID_ARGUMENTS',
      'chatId can only be combined with imageId or ref for illustration_preset_preview.'
    );
  }

  if (hasContent) {
    if (args.contentId === undefined) {
      throw new HelperToolError(400, 'INVALID_ARGUMENTS', 'portrait requires contentId.');
    }
    const contentId = text(args.contentId, 'content ID', 100);
    if (args.portrait === true && args.imageId !== undefined) {
      throw new HelperToolError(
        400,
        'INVALID_ARGUMENTS',
        'Specify either imageId or portrait=true, not both.'
      );
    }
    if (args.portrait !== true && args.imageId === undefined) {
      throw new HelperToolError(
        400,
        'INVALID_ARGUMENTS',
        'contentId requires imageId or portrait=true.'
      );
    }
    return {
      presetId,
      ...(expectedRevision !== undefined ? { expectedRevision } : {}),
      source:
        args.portrait === true
          ? { kind: 'content', contentId, portrait: true }
          : { kind: 'content', contentId, imageId: text(args.imageId, 'image ID', 200) },
    };
  }

  if (hasRef) {
    if (args.imageId !== undefined) {
      throw new HelperToolError(
        400,
        'INVALID_ARGUMENTS',
        'Specify either ref or imageId, not both.'
      );
    }
    const chatId = explicitChatId ?? options?.activeChatId;
    if (!chatId) {
      throw new HelperToolError(400, 'INVALID_ARGUMENTS', 'ref requires chatId.');
    }
    return {
      presetId,
      ...(expectedRevision !== undefined ? { expectedRevision } : {}),
      source: { kind: 'ref', chatId, ref: text(args.ref, 'illustration image ref', 300) },
    };
  }

  if (hasCut) {
    return {
      presetId,
      ...(expectedRevision !== undefined ? { expectedRevision } : {}),
      source: {
        kind: 'cut',
        imageId: text(args.imageId, 'image ID', 200),
        ...(explicitChatId ? { chatId: explicitChatId } : {}),
      },
    };
  }

  if (hasHash) {
    if (args.imageHash === null) {
      return {
        presetId,
        ...(expectedRevision !== undefined ? { expectedRevision } : {}),
        source: { kind: 'hash', imageHash: null },
      };
    }
    if (typeof args.imageHash !== 'string') {
      throw new HelperToolError(
        400,
        'INVALID_ARGUMENTS',
        'imageHash must be a 64-character SHA-256 hex digest or null.'
      );
    }
    const normalized = args.imageHash.trim().toLowerCase();
    if (!isSha256Hex(normalized)) {
      throw new HelperToolError(
        400,
        'INVALID_ARGUMENTS',
        'imageHash must be a 64-character SHA-256 hex digest or null.'
      );
    }
    return {
      presetId,
      ...(expectedRevision !== undefined ? { expectedRevision } : {}),
      source: { kind: 'hash', imageHash: normalized },
    };
  }

  if (typeof args.base64 !== 'string') {
    throw new HelperToolError(400, 'INVALID_ARGUMENTS', 'base64 must be a string.');
  }
  const trimmed = args.base64.trim();
  const dataUri = /^data:image\/[a-z0-9.+-]+;base64,([\s\S]+)$/iu.exec(trimmed);
  const normalizedBase64 = (dataUri ? dataUri[1]! : trimmed).replace(/\s+/gu, '');
  if (!normalizedBase64) {
    throw new HelperToolError(400, 'INVALID_ARGUMENTS', 'base64 must not be empty.');
  }
  assertIllustrationPresetPreviewTarget(store, presetId, expectedRevision);
  options?.signal?.throwIfAborted();
  const processed = await processImageUpload({ base64: normalizedBase64 });
  options?.signal?.throwIfAborted();
  return {
    presetId,
    ...(expectedRevision !== undefined ? { expectedRevision } : {}),
    source: { kind: 'upload', processed },
  };
}

export function commitHelperIllustrationPresetPreview(
  store: Store,
  prepared: PreparedIllustrationPresetPreview
) {
  return store.transaction(() => {
    assertIllustrationPresetPreviewTarget(store, prepared.presetId, prepared.expectedRevision);
    let resolvedHash: string | null;
    switch (prepared.source.kind) {
      case 'hash':
        resolvedHash = prepared.source.imageHash;
        break;
      case 'content':
        resolvedHash = resolveContentImageHash(
          store,
          prepared.source.contentId,
          prepared.source.imageId,
          prepared.source.portrait
        );
        break;
      case 'cut':
        resolvedHash = resolveIllustrationCutHash(
          store,
          prepared.source.imageId,
          prepared.source.chatId
        );
        break;
      case 'ref': {
        const { chatId, ref } = prepared.source;
        store.chat(chatId);
        const candidate = illustrationReferenceCandidates(store, chatId).find(
          (item) => item.id === ref
        );
        if (!candidate) throw new HelperToolError(404, 'ILLUSTRATION_REFERENCE_NOT_FOUND');
        resolvedHash = candidate.hash;
        break;
      }
      case 'upload': {
        const blob = putImageBlob(store.product, prepared.source.processed);
        resolvedHash = blob.hash;
        break;
      }
    }
    const { preferences } = updateIllustrationPresetOrganization(store, {
      action: 'set-preview',
      presetId: prepared.presetId,
      imageHash: resolvedHash,
      ...(prepared.expectedRevision !== undefined
        ? { expectedRevision: prepared.expectedRevision }
        : {}),
    });
    return {
      presetId: prepared.presetId,
      imageHash: resolvedHash,
      previewUrl: resolvedHash ? `/api/package-image-blobs/${resolvedHash}` : null,
      cleared: resolvedHash === null,
      preferences,
    };
  });
}
