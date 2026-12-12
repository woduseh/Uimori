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
} from '../helper-presentation-tools.js';
import { readModelPricing } from '../helper-pricing-tools.js';
import {
  applyPromptCombinationDirect,
  deletePromptCombination,
  readHelperPromptCombinations,
  savePromptCombinationDirect,
  updatePromptCombinationDirect,
} from '../helper-prompt-combination-tools.js';
import {
  applyHelperIllustrationPresetSelect,
  applyHelperModelLifecycle,
  applyHelperModelParametersUpdate,
  applyHelperModelPricingMutation,
  applyHelperSettingsUpdate,
  commitHelperIllustrationPresetPreview,
  deleteHelperModel,
  listHelperModels,
  prepareHelperIllustrationPresetPreview,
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
  mode: z.enum(['official', 'manual']).optional().describe('"manual" or "official".'),
  rates: tokenRatesSchema
    .optional()
    .describe('Standard USD/1M rates (required for manual; null=unknown; cacheWrite1h optional).'),
  flexRates: tokenRatesSchema.optional().describe('Flex USD/1M rates.'),
  batchRates: tokenRatesSchema.optional().describe('Batch USD/1M rates.'),
  longContext: longContextRatesSchema
    .optional()
    .describe('Standard long-context tier ({ aboveInputTokens, rates }).'),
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
  chatId: itemId.optional().describe('Target chat ID for chat-scoped settings/options.'),
  kind: z.enum(['font', 'palette']).optional().describe('For presentation_* actions.'),
  role: z.enum(['main', 'translation']).optional(),
  id: z
    .string()
    .optional()
    .describe('Combination/font/palette ID (for model_* actions, use modelId instead).'),
  modelId: z
    .string()
    .optional()
    .describe(
      'Saved model ID for model_parameters_*, model_pricing_*, model_delete, vertex_compare.'
    ),
  connectionId: z.string().optional(),
  providerModelId: z.string().optional(),
  maxOutputTokens: z.int().min(1).optional(),
  includeCatalog: z
    .boolean()
    .optional()
    .describe(
      'Include connection model catalogs in models_list (pair with catalogQuery to keep output compact).'
    ),
  catalogQuery: z
    .string()
    .max(200)
    .optional()
    .describe('Filter connection catalogs in models_list (implies includeCatalog=true).'),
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
      'Setting key for action=update (e.g. global.mainModel, chat.maxCalls, newChat.storyUi).'
    ),
  value: z.unknown().optional(),
  updates: z
    .array(
      z.strictObject({
        setting: z.string().max(100),
        expectedRevision: nonNegInt,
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
    .describe('Parameter map for model_parameters_update (see model_parameters_read.supported).'),
  pricing: modelPricingSchema
    .nullable()
    .optional()
    .describe('Pricing object for model_pricing_update (or null to clear judgment pricing).'),
  judgment: z.boolean().optional().describe('Target judgment provider pricing instead of modelId.'),
  judgmentTarget: judgmentTargetSchema.optional(),
  backfill: z
    .boolean()
    .optional()
    .describe('Also backfill past unpriced calls during model_pricing_update.'),
  includePartial: z
    .boolean()
    .optional()
    .describe(
      'Also complete partial-estimate calls during backfill (leaves estimated/reported calls unchanged).'
    ),
  dryRun: z
    .boolean()
    .optional()
    .describe('Preview backfill counts and missingRateFields without writing to DB.'),
  appFontId: z.string().nullable().optional(),
  readerFontId: z.string().nullable().optional(),
  scope: z.enum(['global', 'bot', 'chat']).optional(),
  targetId: z.string().optional(),
  dimension: z.enum(['theme', 'palette', 'storyUi']).optional(),
  themeId: z.string().nullable().optional(),
  paletteId: z.string().nullable().optional(),
  presetId: z.string().nullable().optional(),
  contentId: itemId
    .optional()
    .describe('Source content ID for illustration_preset_preview (with imageId or portrait=true).'),
  imageId: z
    .string()
    .min(1)
    .max(200)
    .optional()
    .describe(
      'Source content image ID/asset name (with contentId) or chat illustration cut image ID for illustration_preset_preview.'
    ),
  portrait: z
    .boolean()
    .optional()
    .describe('Use contentId portrait image for illustration_preset_preview.'),
  ref: z
    .string()
    .min(1)
    .max(300)
    .optional()
    .describe(
      'Source chat illustration reference ref (with chatId) for illustration_preset_preview.'
    ),
  imageHash: z
    .string()
    .nullable()
    .optional()
    .describe(
      'Existing 64-char SHA-256 image blob hash, or null to clear illustration_preset_preview.'
    ),
  base64: z
    .string()
    .optional()
    .describe(
      'Base64-encoded image (or data:image/...;base64,... URI) to upload for illustration_preset_preview.'
    ),
  from: z
    .string()
    .optional()
    .describe('YYYY-MM-DD (KST). Optional for usage_read (defaults to last 30 days) and backfill.'),
  to: z
    .string()
    .optional()
    .describe('YYYY-MM-DD (KST). Optional for usage_read (defaults to today) and backfill.'),
  executionMode: z
    .enum(['batch', 'realtime'])
    .optional()
    .describe('Backfill filter: batch or realtime.'),
  groupBy: z.string().optional().describe('For usage_read: days, models, kinds, or all.'),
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
    'Read or update global/chat settings, creative options, prompt combinations, models/parameters/pricing, Vertex locations, fonts/palettes/themes/illustration-preset selection and preview thumbnails, and usage reports. Deletes require confirmation (or mcpAllowDelete).',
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
        return listHelperModels(ctx.store, omitChatAndAction(args));
      },
    },
    model_register: {
      effects: { readOnly: false, receipt: true, mcp: 'full' },
      handler: (args, ctx, rawArgs) => {
        forbidModelChatId(args);
        const result = ctx.runMutation('settings_manage', rawArgs, undefined, () =>
          applyHelperModelLifecycle(ctx.store, 'register', omitChatAndAction(args))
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
          applyHelperModelParametersUpdate(ctx.store, paramArgs)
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
          applyHelperModelPricingMutation(ctx.store, 'update', omitChatAndAction(args))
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
          return applyHelperModelPricingMutation(ctx.store, 'backfill', body);
        }
        const result = ctx.runMutation('settings_manage', rawArgs, undefined, () =>
          applyHelperModelPricingMutation(ctx.store, 'backfill', body)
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
          deleteHelperModel(ctx.store, body)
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
      effects: { readOnly: false, receipt: false, mcp: false },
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
        const isRegisterFont = !isPalette && presRest.url !== undefined;
        if (ctx.mode === 'mcp' && isRegisterFont) {
          throw new HelperToolError(
            403,
            'MCP_OPERATION_UNAVAILABLE',
            'Downloading remote fonts over HTTPS is not available over MCP; run it in the Uimori app.'
          );
        }
        const previous = ctx.replayResult('settings_manage', rawArgs);
        if (previous !== undefined) return previous;
        const bytes = isRegisterFont ? await prepareRegisterFont(presRest, ctx.signal) : undefined;
        ctx.signal.throwIfAborted();
        const result = ctx.runMutation('settings_manage', rawArgs, undefined, () =>
          isPalette
            ? saveHelperPalette(ctx.store, presRest)
            : isRegisterFont
              ? registerHelperFont(ctx.store, presRest, bytes)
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
        const previous = ctx.replayResult('settings_manage', rawArgs);
        if (previous !== undefined) return previous;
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
