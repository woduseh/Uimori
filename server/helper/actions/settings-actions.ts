import { randomUUID } from 'node:crypto';
import { z } from 'zod/v4';
import { ProviderContractError } from '../../../core/transport.js';
import { HelperToolError } from '../../app-errors.js';
import { invokeChatOptions, readHelperOptions } from '../../chat/chat-options.js';
import { HttpError } from '../../request-validation.js';
import {
  requireInAppContext,
  type AgentActionContext,
  type MultiActionToolDef,
} from '../agent-action-types.js';
import {
  applyHelperIllustrationPresetSelect,
  commitHelperIllustrationPresetPreview,
  prepareHelperIllustrationPresetPreview,
} from '../helper-illustration-preset-tools.js';
import { readModelParameters } from '../helper-model-parameter-tools.js';
import {
  deleteHelperFont,
  deleteHelperPalette,
  listFonts,
  listPalettes,
  prepareRegisterFont,
  registerHelperFont,
  saveHelperPalette,
  selectHelperFonts,
  selectHelperTheme,
} from '../helper-appearance-tools.js';
import { readModelPricing } from '../helper-pricing-tools.js';
import {
  applyPromptCombinationDirect,
  deletePromptCombination,
  readHelperPromptCombinations,
  savePromptCombinationDirect,
  updatePromptCombinationDirect,
} from '../helper-prompt-combination-tools.js';
import {
  applyWorkspaceModelLifecycle,
  applyWorkspaceModelParametersUpdate,
  applyWorkspaceModelPricingMutation,
  applyHelperSettingsUpdate,
  deleteWorkspaceModel,
  listWorkspaceModels,
  readHelperSettings,
  readHelperUsage,
  SETTINGS_UPDATE_BATCH_MAX,
} from '../helper-settings-tools.js';
import {
  compareVertexLocations,
  readVertexLocations,
  updateVertexLocation,
} from '../helper-vertex-location-tools.js';
import {
  itemId,
  nonNegInt,
  omitAction,
  omitChatAndAction,
  openObject,
} from './schema-primitives.js';

const SETTINGS_ACTIONS = [
  'read',
  'update',
  'options_read',
  'options_update',
  'options_fix',
  'combinations_list',
  'combination_save',
  'combination_update',
  'combination_apply',
  'combination_delete',
  'models_list',
  'model_register',
  'model_parameters_read',
  'model_parameters_update',
  'model_pricing_read',
  'model_pricing_update',
  'model_pricing_backfill',
  'model_delete',
  'vertex_read',
  'vertex_update',
  'vertex_compare',
  'presentation_list',
  'presentation_save',
  'presentation_delete',
  'theme_select',
  'illustration_preset_select',
  'illustration_preset_preview',
  'usage_read',
] as const;

const rateValueSchema = z.number().nullable();

const tokenRatesSchema = z.looseObject({
  input: rateValueSchema.optional(),
  cacheRead: rateValueSchema.optional(),
  cacheWrite: rateValueSchema.optional(),
  cacheWrite1h: rateValueSchema.optional(),
  output: rateValueSchema.optional(),
});

const longContextRatesSchema = z.looseObject({
  aboveInputTokens: z.int().min(1).optional(),
  rates: tokenRatesSchema.optional(),
});

const modelPricingSchema = z.looseObject({
  mode: z.enum(['official', 'manual']).optional(),
  rates: tokenRatesSchema.optional().describe('USD/1M. Required for manual. null means unknown.'),
  flexRates: tokenRatesSchema.optional().describe('Flex USD/1M rates.'),
  batchRates: tokenRatesSchema.optional().describe('Batch USD/1M rates.'),
  longContext: longContextRatesSchema.optional().describe('Standard long-context tier.'),
  flexLongContext: longContextRatesSchema
    .optional()
    .describe('Flex long-context tier (requires flexRates).'),
  batchLongContext: longContextRatesSchema
    .optional()
    .describe('Batch long-context tier (requires batchRates).'),
  sourceUrl: z.string().optional().describe('Official https:// pricing URL.'),
  checkedAt: z.string().optional().describe('YYYY-MM-DD or UTC ISO date.'),
});

const judgmentTargetSchema = z.looseObject({
  provider: z
    .enum(['typesafe', 'openai', 'gemini', 'openai-compatible', 'typesafe-compatible'])
    .optional(),
  modelId: z.string().optional(),
  connectionId: z.string().optional().describe('Required for *-compatible judgment providers.'),
});

const settingsManageSchema = z.strictObject({
  action: z.enum(SETTINGS_ACTIONS),
  chatId: itemId.optional().describe('For chat settings/options only.'),
  kind: z.enum(['font', 'palette']).optional().describe('For presentation_* actions.'),
  role: z.enum(['main', 'translation']).optional(),
  id: z.string().optional().describe('Combination, font or palette ID.'),
  modelId: z.string().optional().describe('Saved model ID for model_* and vertex_compare.'),
  connectionId: z.string().optional(),
  providerModelId: z.string().optional(),
  maxOutputTokens: z.int().min(1).optional(),
  includeCatalog: z.boolean().optional().describe('models_list includes connection catalogs.'),
  catalogQuery: z
    .string()
    .max(200)
    .optional()
    .describe('Filter models_list catalogs. Implies includeCatalog.'),
  expectedRevision: nonNegInt.optional(),
  workspaceRevision: nonNegInt.optional(),
  sourceRevision: nonNegInt.optional(),
  title: z.string().optional(),
  url: z.string().optional().describe('Public HTTPS font URL (in-app only).'),
  location: z.string().optional(),
  locations: z.array(z.string()).optional(),
  setting: z
    .string()
    .max(100)
    .optional()
    .describe(
      'Update key, e.g. global.mainModel, chat.maxCalls, newChat.storyUi, newChat.webSearch. Set chat.botAssets or chat.webSearch to true, false, or null to inherit newChat defaults. Read chat.effective for resolved values.'
    ),
  value: z.unknown().optional(),
  updates: z
    .array(
      z.strictObject({
        setting: z.string().max(100),
        expectedRevision: nonNegInt.optional(),
        value: z.unknown(),
      })
    )
    .min(1)
    .max(SETTINGS_UPDATE_BATCH_MAX)
    .optional(),
  binding: openObject.optional(),
  values: openObject.optional(),
  set: openObject.optional(),
  unset: z.array(z.string()).optional(),
  model: openObject.optional(),
  parameters: openObject.optional().describe('Alias of changes for model_parameters_update.'),
  changes: openObject
    .optional()
    .describe('model_parameters_update map. See model_parameters_read.supported.'),
  pricing: modelPricingSchema
    .nullable()
    .optional()
    .describe('model_pricing_update. null clears judgment pricing.'),
  judgment: z.boolean().optional().describe('Target judgment provider pricing instead of modelId.'),
  judgmentTarget: judgmentTargetSchema.optional(),
  backfill: z
    .boolean()
    .optional()
    .describe('Save pricing and also price past unpriced calls on update.'),
  includePartial: z.boolean().optional().describe('Include partial estimates in backfill.'),
  reestimate: z
    .boolean()
    .optional()
    .describe('Re-estimate non-reported estimated calls with current rates.'),
  dryRun: z
    .boolean()
    .optional()
    .describe(
      'Preview backfill counts and missingRateFields without changing past calls. model_pricing_backfill is read-only with dryRun. model_pricing_update with backfill:true still saves the new pricing.'
    ),
  appFontId: z.string().nullable().optional(),
  readerFontId: z.string().nullable().optional(),
  scope: z.enum(['global', 'bot', 'chat']).optional(),
  targetId: z.string().optional(),
  dimension: z.enum(['theme', 'palette', 'storyUi']).optional(),
  themeId: z.string().nullable().optional(),
  paletteId: z.string().nullable().optional(),
  presetId: z.string().nullable().optional(),
  contentId: itemId.optional().describe('Preset preview source. Pair with imageId or portrait.'),
  imageId: z
    .string()
    .min(1)
    .max(200)
    .optional()
    .describe('Preview from content asset ID/name or chat cut image ID.'),
  portrait: z.boolean().optional().describe('Preview from content portrait.'),
  ref: z
    .string()
    .min(1)
    .max(300)
    .optional()
    .describe('Preview from chat reference (requires chatId).'),
  imageHash: z
    .string()
    .nullable()
    .optional()
    .describe('Preview from saved SHA-256. null clears preview.'),
  base64: z
    .string()
    .optional()
    .describe(
      'Base64 or data URI payload for illustration_preset_preview or font presentation_save.'
    ),
  uploadId: z
    .string()
    .max(64)
    .optional()
    .describe('Staged /api/uploads ID for font presentation_save.'),
  from: z
    .string()
    .optional()
    .describe(
      'KST YYYY-MM-DD. usage_read defaults to the last 30 days. Backfill has no default date filter.'
    ),
  to: z.string().optional().describe('KST YYYY-MM-DD (usage_read defaults to today).'),
  executionMode: z.enum(['batch', 'realtime']).optional().describe('Backfill filter.'),
  groupBy: z
    .string()
    .optional()
    .describe(
      'For usage_read: days, models, kinds, all (these three), or writing for cache reuse, entity indexes and tool follow-ups by model and phase.'
    ),
});

function forbidModelChatId(args: { chatId?: string }) {
  if (args.chatId !== undefined) throw new HttpError(400, 'Model settings do not accept a chat ID');
}

function emitSettingsUpdated(ctx: AgentActionContext, result: unknown) {
  ctx.effects.emitEvent?.('settings.updated', JSON.parse(JSON.stringify(result)));
}

export const settingsManageTool: MultiActionToolDef<
  typeof settingsManageSchema,
  (typeof SETTINGS_ACTIONS)[number]
> = {
  kind: 'multi',
  name: 'settings_manage',
  description:
    'Manage app/chat settings, creative options, prompt combinations, models and pricing, Vertex locations, fonts, palettes, themes and illustration presets. Read usage reports.',
  schema: settingsManageSchema,
  actionNames: SETTINGS_ACTIONS,
  mcpExposed: true,
  actions: {
    read: {
      effects: { readOnly: true, receipt: false, mcp: 'read' },
      handler: (args, ctx) =>
        readHelperSettings(ctx.store, omitChatAndAction(args), ctx.optionalChatId(args)),
    },
    update: {
      effects: { readOnly: false, receipt: true, mcp: 'full' },
      handler: (args, ctx, rawArgs) => {
        const scopedChat = ctx.optionalChatId(args);
        const result = ctx.runMutation('settings_manage', rawArgs, scopedChat, () =>
          applyHelperSettingsUpdate(ctx.store, omitChatAndAction(args), scopedChat)
        );
        emitSettingsUpdated(ctx, result);
        return result;
      },
    },
    options_read: {
      effects: { readOnly: true, receipt: false, mcp: 'read', chatScoped: true },
      handler: (args, ctx) =>
        readHelperOptions(ctx.store, ctx.requireChatId(args), omitChatAndAction(args)),
    },
    options_update: {
      effects: { readOnly: false, receipt: true, mcp: 'full', chatScoped: true },
      handler: (args, ctx, rawArgs) => {
        const chatId = ctx.requireChatId(args);
        const operationId = randomUUID();
        const result = ctx.runMutation('settings_manage', rawArgs, chatId, () =>
          invokeChatOptions(
            ctx.store,
            chatId,
            'options.oneoff',
            omitChatAndAction(args),
            operationId
          )
        );
        ctx.effects.chatChanged(chatId);
        return result;
      },
    },
    options_fix: {
      effects: { readOnly: false, receipt: true, mcp: 'full', chatScoped: true },
      handler: (args, ctx, rawArgs) => {
        const chatId = ctx.requireChatId(args);
        const operationId = randomUUID();
        const result = ctx.runMutation('settings_manage', rawArgs, chatId, () =>
          invokeChatOptions(ctx.store, chatId, 'options.fix', omitChatAndAction(args), operationId)
        );
        ctx.effects.chatChanged(chatId);
        return result;
      },
    },
    combinations_list: {
      effects: { readOnly: true, receipt: false, mcp: 'read' },
      handler: (args, ctx) => readHelperPromptCombinations(ctx.store, omitAction(args)),
    },
    combination_save: {
      effects: { readOnly: false, receipt: true, mcp: 'full' },
      handler: (args, ctx, rawArgs) => {
        const rest = omitAction(args);
        const result = ctx.runMutation(
          'settings_manage',
          rawArgs,
          undefined,
          () => savePromptCombinationDirect(ctx.store, rest).result
        );
        emitSettingsUpdated(ctx, result);
        return result;
      },
    },
    combination_update: {
      effects: { readOnly: false, receipt: true, mcp: 'full' },
      handler: (args, ctx, rawArgs) => {
        const rest = omitAction(args);
        const result = ctx.runMutation(
          'settings_manage',
          rawArgs,
          undefined,
          () => updatePromptCombinationDirect(ctx.store, rest).result
        );
        emitSettingsUpdated(ctx, result);
        return result;
      },
    },
    combination_apply: {
      effects: { readOnly: false, receipt: true, mcp: 'full' },
      handler: (args, ctx, rawArgs) => {
        const rest = omitAction(args);
        const result = ctx.runMutation(
          'settings_manage',
          rawArgs,
          undefined,
          () => applyPromptCombinationDirect(ctx.store, rest).result
        );
        emitSettingsUpdated(ctx, result);
        return result;
      },
    },
    combination_delete: {
      effects: {
        readOnly: false,
        receipt: true,
        confirm: 'delete',
        deletes: true,
        mcp: 'full',
      },
      handler: (args, ctx, rawArgs) => {
        const rest = omitAction(args);
        const result = ctx.runMutation(
          'settings_manage',
          rawArgs,
          undefined,
          () => deletePromptCombination(ctx.store, rest).result
        );
        emitSettingsUpdated(ctx, result);
        return result;
      },
    },
    models_list: {
      effects: { readOnly: true, receipt: false, mcp: 'read' },
      handler: (args, ctx) => {
        forbidModelChatId(args);
        return listWorkspaceModels(ctx.store, omitChatAndAction(args));
      },
    },
    model_register: {
      effects: { readOnly: false, receipt: true, mcp: 'full' },
      handler: (args, ctx, rawArgs) => {
        forbidModelChatId(args);
        const result = ctx.runMutation('settings_manage', rawArgs, undefined, () =>
          applyWorkspaceModelLifecycle(ctx.store, 'register', omitChatAndAction(args))
        );
        emitSettingsUpdated(ctx, result);
        return result;
      },
    },
    model_parameters_read: {
      effects: { readOnly: true, receipt: false, mcp: 'read' },
      handler: (args, ctx) => {
        forbidModelChatId(args);
        return readModelParameters(ctx.store, omitChatAndAction(args));
      },
    },
    model_parameters_update: {
      effects: { readOnly: false, receipt: true, mcp: 'full' },
      handler: (args, ctx, rawArgs) => {
        forbidModelChatId(args);
        const paramArgs = omitChatAndAction(args);
        if (paramArgs.parameters !== undefined && paramArgs.changes === undefined) {
          paramArgs.changes = paramArgs.parameters;
          delete paramArgs.parameters;
        }
        const result = ctx.runMutation('settings_manage', rawArgs, undefined, () =>
          applyWorkspaceModelParametersUpdate(ctx.store, paramArgs)
        );
        emitSettingsUpdated(ctx, result);
        return result;
      },
    },
    model_pricing_read: {
      effects: { readOnly: true, receipt: false, mcp: 'read' },
      handler: (args, ctx) => {
        forbidModelChatId(args);
        return readModelPricing(ctx.store, omitChatAndAction(args));
      },
    },
    model_pricing_update: {
      effects: { readOnly: false, receipt: true, mcp: 'full' },
      handler: (args, ctx, rawArgs) => {
        forbidModelChatId(args);
        const result = ctx.runMutation('settings_manage', rawArgs, undefined, () =>
          applyWorkspaceModelPricingMutation(ctx.store, 'update', omitChatAndAction(args))
        );
        emitSettingsUpdated(ctx, result);
        return result;
      },
    },
    model_pricing_backfill: {
      effects: {
        readOnly: (args) => args.dryRun === true,
        receipt: (args) => args.dryRun !== true,
        mcp: 'full',
      },
      handler: (args, ctx, rawArgs) => {
        forbidModelChatId(args);
        const body = omitChatAndAction(args);
        if (args.dryRun === true) {
          return applyWorkspaceModelPricingMutation(ctx.store, 'backfill', body);
        }
        const result = ctx.runMutation('settings_manage', rawArgs, undefined, () =>
          applyWorkspaceModelPricingMutation(ctx.store, 'backfill', body)
        );
        emitSettingsUpdated(ctx, result);
        return result;
      },
    },
    model_delete: {
      effects: {
        readOnly: false,
        receipt: true,
        confirm: 'delete',
        deletes: true,
        mcp: 'full',
      },
      handler: (args, ctx, rawArgs) => {
        forbidModelChatId(args);
        const body = omitChatAndAction(args);
        const result = ctx.runMutation('settings_manage', rawArgs, undefined, () =>
          deleteWorkspaceModel(ctx.store, body)
        );
        emitSettingsUpdated(ctx, result);
        return result;
      },
    },
    vertex_read: {
      effects: { readOnly: true, receipt: false, mcp: 'read' },
      handler: (args, ctx) => readVertexLocations(ctx.store, omitAction(args)),
    },
    vertex_update: {
      effects: { readOnly: false, receipt: true, mcp: 'full' },
      handler: (args, ctx, rawArgs) => {
        const result = ctx.runMutation('settings_manage', rawArgs, undefined, () =>
          updateVertexLocation(ctx.store, omitAction(args))
        );
        emitSettingsUpdated(ctx, result);
        return result;
      },
    },
    vertex_compare: {
      effects: { readOnly: false, receipt: false, confirm: 'paid', paid: true, mcp: false },
      handler: (args, ctx) => {
        const inApp = requireInAppContext(ctx, 'settings_manage vertex_compare');
        const runner = inApp.services?.connectionTests;
        if (!runner) throw new HelperToolError(400, 'VERTEX_LOCATION_COMPARE_UNAVAILABLE');
        return compareVertexLocations(
          inApp.store,
          runner,
          omitAction(args),
          `acp:${randomUUID()}`,
          () => {
            if (inApp.signal.aborted) throw new ProviderContractError('HELPER_TASK_STOPPED');
          },
          inApp.signal
        );
      },
    },
    presentation_list: {
      effects: { readOnly: true, receipt: false, mcp: 'read' },
      handler: (args, ctx) => {
        const { action: _action, kind, ...rest } = args;
        return kind === 'palette' ? listPalettes(ctx.store, rest) : listFonts(ctx.store, rest);
      },
    },
    presentation_save: {
      effects: { readOnly: false, receipt: true, mcp: 'full' },
      handler: async (args, ctx, rawArgs) => {
        const { action: _action, kind, ...presRest } = args;
        const isPalette = kind === 'palette';
        const isRemoteFontUrl = !isPalette && presRest.url !== undefined;
        const isRegisterFont =
          !isPalette &&
          (presRest.url !== undefined ||
            presRest.base64 !== undefined ||
            presRest.uploadId !== undefined);
        if (ctx.mode === 'mcp' && isRemoteFontUrl) {
          throw new HelperToolError(
            403,
            'MCP_OPERATION_UNAVAILABLE',
            'Downloading remote fonts over HTTPS is not available over MCP; pass base64/uploadId or run it in the Uimori app.'
          );
        }
        const preparedFont = isRegisterFont
          ? await prepareRegisterFont(ctx.store, presRest, ctx.signal)
          : undefined;
        ctx.signal.throwIfAborted();
        const result = ctx.runMutation('settings_manage', rawArgs, undefined, () =>
          isPalette
            ? saveHelperPalette(ctx.store, presRest)
            : isRegisterFont
              ? registerHelperFont(ctx.store, presRest, preparedFont)
              : selectHelperFonts(ctx.store, presRest)
        );
        ctx.effects.emitEvent?.(isPalette ? 'theme.updated' : 'font.updated', {
          presentation: true,
        });
        return result;
      },
    },
    presentation_delete: {
      effects: {
        readOnly: false,
        receipt: true,
        confirm: 'delete',
        deletes: true,
        mcp: 'full',
      },
      handler: (args, ctx, rawArgs) => {
        const { action: _action, kind, ...target } = args;
        const isPalette = kind === 'palette';
        const result = ctx.runMutation('settings_manage', rawArgs, undefined, () =>
          isPalette ? deleteHelperPalette(ctx.store, target) : deleteHelperFont(ctx.store, target)
        );
        ctx.effects.emitEvent?.(isPalette ? 'theme.updated' : 'font.updated', {
          presentation: true,
        });
        return result;
      },
    },
    theme_select: {
      effects: { readOnly: false, receipt: true, mcp: 'full' },
      handler: (args, ctx, rawArgs) => {
        const { action: _action, kind: _kind, ...presRest } = args;
        const result = ctx.runMutation('settings_manage', rawArgs, undefined, () =>
          selectHelperTheme(ctx.store, presRest)
        );
        ctx.effects.emitEvent?.('theme.updated', { presentation: true });
        return result;
      },
    },
    illustration_preset_select: {
      effects: { readOnly: false, receipt: true, mcp: 'full' },
      handler: (args, ctx, rawArgs) => {
        const scopedChat = ctx.optionalChatId(args);
        const result = ctx.runMutation('settings_manage', rawArgs, scopedChat, () =>
          applyHelperIllustrationPresetSelect(ctx.store, omitChatAndAction(args))
        );
        ctx.effects.emitEvent?.('illustration-preset.updated');
        emitSettingsUpdated(ctx, result);
        return result;
      },
    },
    illustration_preset_preview: {
      effects: { readOnly: false, receipt: true, mcp: 'full' },
      handler: async (args, ctx, rawArgs) => {
        const prepared = await prepareHelperIllustrationPresetPreview(ctx.store, omitAction(args), {
          activeChatId: ctx.mode === 'acp' ? ctx.activeChatId : undefined,
          signal: ctx.signal,
        });
        ctx.signal.throwIfAborted();
        const result = ctx.runMutation('settings_manage', rawArgs, undefined, () =>
          commitHelperIllustrationPresetPreview(ctx.store, prepared)
        );
        ctx.effects.emitEvent?.('illustration-preset.updated');
        return result;
      },
    },
    usage_read: {
      effects: { readOnly: true, receipt: false, mcp: 'read' },
      handler: (args, ctx) => {
        const { action: _action, chatId: _chatId, groupBy, ...rest } = args;
        return readHelperUsage(ctx.store, {
          ...rest,
          ...(groupBy !== undefined ? { breakdown: groupBy } : {}),
        });
      },
    },
  },
};
