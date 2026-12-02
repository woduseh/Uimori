import { randomUUID } from 'node:crypto';
import { z } from 'zod/v4';
import { ProviderContractError } from '../../../core/transport.js';
import { HelperToolError } from '../../app-errors.js';
import { invokeChatOptions, readHelperOptions } from '../../chat/chat-options.js';
import { HttpError } from '../../request-validation.js';
import {
  requireHelperContext,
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
  applyHelperPromptCombinationPreset,
  applyPromptCombinationDirect,
  deleteHelperPromptCombination,
  deletePromptCombination,
  readHelperPromptCombinations,
  saveHelperPromptCombination,
  savePromptCombinationDirect,
  updateHelperPromptCombination,
  updatePromptCombinationDirect,
} from '../helper-prompt-combination-tools.js';
import {
  applyHelperIllustrationPresetSelect,
  applyHelperModelLifecycle,
  applyHelperModelParametersUpdate,
  applyHelperModelPricingMutation,
  applyHelperSettingsUpdate,
  deleteHelperModel,
  listHelperModels,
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
  'usage_read',
] as const;

const settingsManageSchema = z.strictObject({
  action: z.enum(SETTINGS_ACTIONS),
  chatId: itemId.optional(),
  kind: z.enum(['font', 'palette']).optional(),
  role: z.enum(['main', 'translation']).optional(),
  id: z.string().optional(),
  modelId: z.string().optional(),
  connectionId: z.string().optional(),
  providerModelId: z.string().optional().describe('Provider model ID for model_register.'),
  maxOutputTokens: z.int().min(1).optional().describe('Max output tokens for model_register.'),
  includeCatalog: z.boolean().optional().describe('Include connection catalog in models_list.'),
  catalogQuery: z.string().max(200).optional().describe('Catalog search filter for models_list.'),
  expectedRevision: nonNegInt.optional(),
  workspaceRevision: nonNegInt.optional(),
  sourceRevision: nonNegInt.optional(),
  title: z.string().optional(),
  url: z.string().optional().describe('Public HTTPS font URL (in-app only).'),
  location: z.string().optional(),
  locations: z.array(z.string()).optional(),
  setting: z.string().max(100).optional().describe('Setting key for single update.'),
  value: z.unknown().optional().describe('Setting value for single update.'),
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
    .optional()
    .describe('Batch update; each item takes setting, expectedRevision and value.'),
  binding: openObject.optional().describe('Option binding for options_update/options_fix.'),
  values: openObject.optional(),
  set: openObject.optional().describe('Partial option updates for options_fix.'),
  unset: z.array(z.string()).optional().describe('Option IDs to clear in options_fix.'),
  model: openObject.optional(),
  parameters: openObject.optional(),
  changes: openObject.optional().describe('Model parameter changes for model_parameters_update.'),
  pricing: openObject.nullable().optional(),
  judgment: z.boolean().optional().describe('Target judgment pricing in model_pricing_*.'),
  judgmentTarget: openObject.optional().describe('Explicit judgment pricing target.'),
  backfill: z.boolean().optional().describe('Backfill unpriced calls during model_pricing_update.'),
  appFontId: z.string().nullable().optional(),
  readerFontId: z.string().nullable().optional(),
  scope: z.enum(['global', 'bot', 'chat']).optional(),
  targetId: z.string().optional(),
  dimension: z.enum(['theme', 'palette', 'storyUi']).optional(),
  themeId: z.string().nullable().optional(),
  paletteId: z.string().nullable().optional(),
  presetId: z.string().nullable().optional(),
  from: z.string().optional().describe('YYYY-MM-DD.'),
  to: z.string().optional().describe('YYYY-MM-DD.'),
  groupBy: z.string().optional().describe('days, models, kinds, or all.'),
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
    'Read or update global/chat settings, creative options, prompt combinations, models/parameters/pricing, Vertex locations, fonts/palettes/themes/illustration-preset selection, and usage reports. Deletes require confirmation (or mcpAllowDelete).',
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
        const receiptId = ctx.mode === 'helper' ? ctx.receiptId : `mcp:${randomUUID()}`;
        const result = ctx.runMutation('settings_manage', rawArgs, scopedChat, () =>
          applyHelperSettingsUpdate(
            ctx.store,
            ctx.mode === 'helper' ? ctx.workspace : undefined,
            ctx.mode === 'helper' ? ctx.task : undefined,
            receiptId,
            omitChatAndAction(args),
            scopedChat
          )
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
        const operationId = ctx.mode === 'helper' ? ctx.operationId : randomUUID();
        const result = ctx.runMutation('settings_manage', rawArgs, chatId, () =>
          invokeChatOptions(
            ctx.store,
            chatId,
            'options.oneoff',
            omitChatAndAction(args),
            operationId,
            ctx.mode === 'helper' ? ctx.task : undefined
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
        const operationId = ctx.mode === 'helper' ? ctx.operationId : randomUUID();
        const result = ctx.runMutation('settings_manage', rawArgs, chatId, () =>
          invokeChatOptions(
            ctx.store,
            chatId,
            'options.fix',
            omitChatAndAction(args),
            operationId,
            ctx.mode === 'helper' ? ctx.task : undefined
          )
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
        if (ctx.mode === 'mcp') return savePromptCombinationDirect(ctx.store, rest).result;
        const result = ctx.runMutation('settings_manage', rawArgs, undefined, () =>
          saveHelperPromptCombination(ctx.store, ctx.workspace, ctx.task, ctx.receiptId, rest)
        );
        emitSettingsUpdated(ctx, result);
        return result;
      },
    },
    combination_update: {
      effects: { readOnly: false, receipt: true, mcp: 'full' },
      handler: (args, ctx, rawArgs) => {
        const rest = omitAction(args);
        if (ctx.mode === 'mcp') return updatePromptCombinationDirect(ctx.store, rest).result;
        const result = ctx.runMutation('settings_manage', rawArgs, undefined, () =>
          updateHelperPromptCombination(ctx.store, ctx.workspace, ctx.task, ctx.receiptId, rest)
        );
        emitSettingsUpdated(ctx, result);
        return result;
      },
    },
    combination_apply: {
      effects: { readOnly: false, receipt: true, mcp: 'full' },
      handler: (args, ctx, rawArgs) => {
        const rest = omitAction(args);
        if (ctx.mode === 'mcp') return applyPromptCombinationDirect(ctx.store, rest).result;
        const result = ctx.runMutation('settings_manage', rawArgs, undefined, () =>
          applyHelperPromptCombinationPreset(
            ctx.store,
            ctx.workspace,
            ctx.task,
            ctx.receiptId,
            rest
          )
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
        if (ctx.mode === 'mcp') return deletePromptCombination(ctx.store, rest).result;
        const result = ctx.runMutation('settings_manage', rawArgs, undefined, () =>
          deleteHelperPromptCombination(ctx.store, ctx.workspace, ctx.task, ctx.receiptId, rest)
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
        const receiptId = ctx.mode === 'helper' ? ctx.receiptId : `mcp:${randomUUID()}`;
        const result = ctx.runMutation('settings_manage', rawArgs, undefined, () =>
          applyHelperModelLifecycle(
            ctx.store,
            ctx.mode === 'helper' ? ctx.workspace : undefined,
            ctx.mode === 'helper' ? ctx.task : undefined,
            receiptId,
            'register',
            omitChatAndAction(args)
          )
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
        const receiptId = ctx.mode === 'helper' ? ctx.receiptId : `mcp:${randomUUID()}`;
        const result = ctx.runMutation('settings_manage', rawArgs, undefined, () =>
          applyHelperModelParametersUpdate(
            ctx.store,
            ctx.mode === 'helper' ? ctx.workspace : undefined,
            ctx.mode === 'helper' ? ctx.task : undefined,
            receiptId,
            paramArgs
          )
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
        const receiptId = ctx.mode === 'helper' ? ctx.receiptId : `mcp:${randomUUID()}`;
        const result = ctx.runMutation('settings_manage', rawArgs, undefined, () =>
          applyHelperModelPricingMutation(
            ctx.store,
            ctx.mode === 'helper' ? ctx.workspace : undefined,
            ctx.mode === 'helper' ? ctx.task : undefined,
            receiptId,
            'update',
            omitChatAndAction(args)
          )
        );
        emitSettingsUpdated(ctx, result);
        return result;
      },
    },
    model_pricing_backfill: {
      effects: { readOnly: false, receipt: true, mcp: 'full' },
      handler: (args, ctx, rawArgs) => {
        forbidModelChatId(args);
        const receiptId = ctx.mode === 'helper' ? ctx.receiptId : `mcp:${randomUUID()}`;
        const result = ctx.runMutation('settings_manage', rawArgs, undefined, () =>
          applyHelperModelPricingMutation(
            ctx.store,
            ctx.mode === 'helper' ? ctx.workspace : undefined,
            ctx.mode === 'helper' ? ctx.task : undefined,
            receiptId,
            'backfill',
            omitChatAndAction(args)
          )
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
        if (ctx.mode === 'mcp') return deleteHelperModel(ctx.store, body);
        const result = ctx.runMutation('settings_manage', rawArgs, undefined, () =>
          applyHelperModelLifecycle(
            ctx.store,
            ctx.workspace,
            ctx.task,
            ctx.receiptId,
            'delete',
            body
          )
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
        const result = ctx.runMutation('settings_manage', rawArgs, undefined, () => {
          const saved = updateVertexLocation(ctx.store, omitAction(args));
          if (ctx.mode === 'helper') {
            ctx.effects.recordResult?.({
              receiptId: ctx.receiptId,
              operation: 'vertex.location.update',
              requestedTargets: 1,
              targets:
                saved.previousLocation === saved.location
                  ? []
                  : [
                      {
                        kind: 'settings',
                        id: saved.connectionId,
                        title: saved.title,
                        revision: saved.revision,
                        setting: 'vertex.location',
                        before: saved.previousLocation,
                        after: saved.location,
                      },
                    ],
            });
          }
          return saved;
        });
        emitSettingsUpdated(ctx, result);
        return result;
      },
    },
    vertex_compare: {
      effects: { readOnly: false, receipt: false, mcp: false },
      handler: (args, ctx) => {
        const helper = requireHelperContext(ctx, 'settings_manage vertex_compare');
        const runner = helper.services?.connectionTests;
        if (!runner) throw new HelperToolError(400, 'VERTEX_LOCATION_COMPARE_UNAVAILABLE');
        return compareVertexLocations(
          helper.store,
          runner,
          omitAction(args),
          helper.receiptId,
          () => {
            try {
              helper.workspace.assertRunning(helper.task.id);
            } catch {
              throw new ProviderContractError('HELPER_TASK_STOPPED');
            }
          },
          helper.signal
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
          selectHelperTheme(
            ctx.store,
            presRest,
            ctx.mode === 'helper'
              ? {
                  workspace: ctx.workspace,
                  task: ctx.task,
                  receiptId: ctx.receiptId,
                }
              : undefined
          )
        );
        ctx.effects.emitEvent?.('theme.updated', { presentation: true });
        return result;
      },
    },
    illustration_preset_select: {
      effects: { readOnly: false, receipt: true, mcp: 'full' },
      handler: (args, ctx, rawArgs) => {
        const scopedChat = ctx.optionalChatId(args);
        const receiptId = ctx.mode === 'helper' ? ctx.receiptId : `mcp:${randomUUID()}`;
        const result = ctx.runMutation('settings_manage', rawArgs, scopedChat, () =>
          applyHelperIllustrationPresetSelect(
            ctx.store,
            ctx.mode === 'helper' ? ctx.workspace : undefined,
            ctx.mode === 'helper' ? ctx.task : undefined,
            receiptId,
            omitChatAndAction(args)
          )
        );
        ctx.effects.emitEvent?.('illustration-preset.updated');
        emitSettingsUpdated(ctx, result);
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
