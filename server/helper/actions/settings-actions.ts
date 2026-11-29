import { z } from 'zod/v4';
import { ProviderContractError } from '../../../core/transport.js';
import { HelperToolError } from '../../app-errors.js';
import { invokeHelperOptions, readHelperOptions } from '../../chat/chat-options.js';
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
  deleteHelperPromptCombination,
  deletePromptCombination,
  readHelperPromptCombinations,
  saveHelperPromptCombination,
  updateHelperPromptCombination,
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
  action: z
    .enum(SETTINGS_ACTIONS)
    .describe(
      'Settings, options, prompt combinations, models, parameters, pricing, Vertex locations, presentation, theme/illustration selection, or usage_read.'
    ),
  chatId: itemId.optional().describe('Target chat ID for chat-scoped settings or options.'),
  kind: z.enum(['font', 'palette']).optional().describe('Presentation item kind.'),
  role: z.enum(['main', 'translation']).optional().describe('Prompt role for combinations.'),
  id: z.string().optional().describe('Item ID (combination, font, or palette).'),
  modelId: z.string().optional().describe('Saved model ID.'),
  connectionId: z.string().optional().describe('Provider connection ID.'),
  expectedRevision: nonNegInt.optional().describe('CAS revision for mutation.'),
  workspaceRevision: nonNegInt.optional().describe('Prompt workspace CAS revision.'),
  sourceRevision: nonNegInt.optional().describe('Source revision for chat options.'),
  title: z.string().optional().describe('Item title.'),
  url: z.string().optional().describe('Public HTTPS font URL for font registration.'),
  location: z.string().optional().describe('Vertex AI location ID.'),
  locations: z.array(z.string()).optional().describe('Vertex AI locations to benchmark.'),
  updates: z
    .union([openObject, z.array(openObject)])
    .optional()
    .describe('Batch settings updates.'),
  values: openObject.optional().describe('Option values map.'),
  model: openObject.optional().describe('Palette or model definition payload.'),
  parameters: openObject.optional().describe('Model parameter changes.'),
  pricing: openObject.optional().describe('Model pricing configuration.'),
  appFontId: z.string().nullable().optional().describe('Selected app UI font ID (or null).'),
  readerFontId: z.string().nullable().optional().describe('Selected reader font ID (or null).'),
  scope: z.enum(['global', 'bot', 'chat']).optional().describe('Selection scope.'),
  targetId: z.string().optional().describe('Bot or chat target ID for scoped selection.'),
  dimension: z
    .enum(['theme', 'palette', 'storyUi'])
    .optional()
    .describe('Appearance selection dimension.'),
  themeId: z.string().nullable().optional().describe('Selected theme ID (or null).'),
  paletteId: z.string().nullable().optional().describe('Selected palette ID (or null).'),
  presetId: z.string().nullable().optional().describe('Selected illustration preset ID (or null).'),
  from: z.string().optional().describe('Usage range start date (YYYY-MM-DD).'),
  to: z.string().optional().describe('Usage range end date (YYYY-MM-DD).'),
  groupBy: z.string().optional().describe('Usage breakdown: days, models, kinds, or all.'),
  body: openObject.optional().describe('Additional structured payload.'),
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
      effects: { readOnly: false, receipt: true, mcp: false },
      handler: (args, ctx, rawArgs) => {
        const helper = requireHelperContext(ctx, 'settings_manage update');
        const scopedChat = helper.optionalChatId(args);
        const result = helper.runMutation('settings_manage', rawArgs, scopedChat, () =>
          applyHelperSettingsUpdate(
            helper.store,
            helper.workspace,
            helper.task,
            helper.receiptId,
            omitChatAndAction(args),
            scopedChat
          )
        );
        emitSettingsUpdated(helper, result);
        return result;
      },
    },
    options_read: {
      effects: { readOnly: true, receipt: false, mcp: 'read', chatScoped: true },
      handler: (args, ctx) =>
        readHelperOptions(ctx.store, ctx.requireChatId(args), omitChatAndAction(args)),
    },
    options_update: {
      effects: { readOnly: false, receipt: true, mcp: false, chatScoped: true },
      handler: (args, ctx, rawArgs) => {
        const helper = requireHelperContext(ctx, 'settings_manage options_update');
        return helper.runMutation('settings_manage', rawArgs, undefined, () =>
          invokeHelperOptions(
            helper.store,
            helper.task,
            'options.oneoff',
            omitChatAndAction(args),
            helper.operationId
          )
        );
      },
    },
    options_fix: {
      effects: { readOnly: false, receipt: true, mcp: false, chatScoped: true },
      handler: (args, ctx, rawArgs) => {
        const helper = requireHelperContext(ctx, 'settings_manage options_fix');
        return helper.runMutation('settings_manage', rawArgs, undefined, () =>
          invokeHelperOptions(
            helper.store,
            helper.task,
            'options.fix',
            omitChatAndAction(args),
            helper.operationId
          )
        );
      },
    },
    combinations_list: {
      effects: { readOnly: true, receipt: false, mcp: 'read' },
      handler: (args, ctx) => readHelperPromptCombinations(ctx.store, omitAction(args)),
    },
    combination_save: {
      effects: { readOnly: false, receipt: true, mcp: false },
      handler: (args, ctx, rawArgs) => {
        const helper = requireHelperContext(ctx, 'settings_manage combination_save');
        const result = helper.runMutation('settings_manage', rawArgs, undefined, () =>
          saveHelperPromptCombination(
            helper.store,
            helper.workspace,
            helper.task,
            helper.receiptId,
            omitAction(args)
          )
        );
        emitSettingsUpdated(helper, result);
        return result;
      },
    },
    combination_update: {
      effects: { readOnly: false, receipt: true, mcp: false },
      handler: (args, ctx, rawArgs) => {
        const helper = requireHelperContext(ctx, 'settings_manage combination_update');
        const result = helper.runMutation('settings_manage', rawArgs, undefined, () =>
          updateHelperPromptCombination(
            helper.store,
            helper.workspace,
            helper.task,
            helper.receiptId,
            omitAction(args)
          )
        );
        emitSettingsUpdated(helper, result);
        return result;
      },
    },
    combination_apply: {
      effects: { readOnly: false, receipt: true, mcp: false },
      handler: (args, ctx, rawArgs) => {
        const helper = requireHelperContext(ctx, 'settings_manage combination_apply');
        const result = helper.runMutation('settings_manage', rawArgs, undefined, () =>
          applyHelperPromptCombinationPreset(
            helper.store,
            helper.workspace,
            helper.task,
            helper.receiptId,
            omitAction(args)
          )
        );
        emitSettingsUpdated(helper, result);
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
      effects: { readOnly: false, receipt: true, mcp: false },
      handler: (args, ctx, rawArgs) => {
        const helper = requireHelperContext(ctx, 'settings_manage model_register');
        forbidModelChatId(args);
        const result = helper.runMutation('settings_manage', rawArgs, undefined, () =>
          applyHelperModelLifecycle(
            helper.store,
            helper.workspace,
            helper.task,
            helper.receiptId,
            'register',
            omitChatAndAction(args)
          )
        );
        emitSettingsUpdated(helper, result);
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
      effects: { readOnly: false, receipt: true, mcp: false },
      handler: (args, ctx, rawArgs) => {
        const helper = requireHelperContext(ctx, 'settings_manage model_parameters_update');
        forbidModelChatId(args);
        const paramArgs = omitChatAndAction(args);
        if (paramArgs.parameters !== undefined && paramArgs.changes === undefined) {
          paramArgs.changes = paramArgs.parameters;
          delete paramArgs.parameters;
        }
        const result = helper.runMutation('settings_manage', rawArgs, undefined, () =>
          applyHelperModelParametersUpdate(
            helper.store,
            helper.workspace,
            helper.task,
            helper.receiptId,
            paramArgs
          )
        );
        emitSettingsUpdated(helper, result);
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
      effects: { readOnly: false, receipt: true, mcp: false },
      handler: (args, ctx, rawArgs) => {
        const helper = requireHelperContext(ctx, 'settings_manage model_pricing_update');
        forbidModelChatId(args);
        const result = helper.runMutation('settings_manage', rawArgs, undefined, () =>
          applyHelperModelPricingMutation(
            helper.store,
            helper.workspace,
            helper.task,
            helper.receiptId,
            'update',
            omitChatAndAction(args)
          )
        );
        emitSettingsUpdated(helper, result);
        return result;
      },
    },
    model_pricing_backfill: {
      effects: { readOnly: false, receipt: true, mcp: false },
      handler: (args, ctx, rawArgs) => {
        const helper = requireHelperContext(ctx, 'settings_manage model_pricing_backfill');
        forbidModelChatId(args);
        const result = helper.runMutation('settings_manage', rawArgs, undefined, () =>
          applyHelperModelPricingMutation(
            helper.store,
            helper.workspace,
            helper.task,
            helper.receiptId,
            'backfill',
            omitChatAndAction(args)
          )
        );
        emitSettingsUpdated(helper, result);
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
      effects: { readOnly: false, receipt: true, mcp: false },
      handler: (args, ctx, rawArgs) => {
        const helper = requireHelperContext(ctx, 'settings_manage vertex_update');
        const result = helper.runMutation('settings_manage', rawArgs, undefined, () => {
          const saved = updateVertexLocation(helper.store, omitAction(args));
          helper.effects.recordResult?.({
            receiptId: helper.receiptId,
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
          return saved;
        });
        emitSettingsUpdated(helper, result);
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
      effects: { readOnly: false, receipt: true, mcp: false },
      handler: async (args, ctx, rawArgs) => {
        const helper = requireHelperContext(ctx, 'settings_manage presentation_save');
        const { action: _action, kind, ...presRest } = args;
        const isPalette = kind === 'palette';
        const isRegisterFont = !isPalette && presRest.url !== undefined;
        const previous = helper.replayResult('settings_manage', rawArgs);
        if (previous !== undefined) return previous;
        const bytes = isRegisterFont
          ? await prepareRegisterFont(presRest, helper.signal)
          : undefined;
        helper.signal.throwIfAborted();
        const result = helper.runMutation('settings_manage', rawArgs, undefined, () =>
          isPalette
            ? saveHelperPalette(helper.store, presRest)
            : isRegisterFont
              ? registerHelperFont(helper.store, presRest, bytes)
              : selectHelperFonts(helper.store, presRest)
        );
        helper.effects.emitEvent?.(isPalette ? 'theme.updated' : 'font.updated', {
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
      effects: { readOnly: false, receipt: true, mcp: false },
      handler: (args, ctx, rawArgs) => {
        const helper = requireHelperContext(ctx, 'settings_manage theme_select');
        const { action: _action, kind: _kind, ...presRest } = args;
        const result = helper.runMutation('settings_manage', rawArgs, undefined, () =>
          selectHelperTheme(helper.store, presRest, {
            workspace: helper.workspace,
            task: helper.task,
            receiptId: helper.receiptId,
          })
        );
        helper.effects.emitEvent?.('theme.updated', { presentation: true });
        return result;
      },
    },
    illustration_preset_select: {
      effects: { readOnly: false, receipt: true, mcp: false },
      handler: (args, ctx, rawArgs) => {
        const helper = requireHelperContext(ctx, 'settings_manage illustration_preset_select');
        const scopedChat = helper.optionalChatId(args);
        const result = helper.runMutation('settings_manage', rawArgs, scopedChat, () =>
          applyHelperIllustrationPresetSelect(
            helper.store,
            helper.workspace,
            helper.task,
            helper.receiptId,
            omitChatAndAction(args)
          )
        );
        helper.effects.emitEvent?.('illustration-preset.updated');
        emitSettingsUpdated(helper, result);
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
