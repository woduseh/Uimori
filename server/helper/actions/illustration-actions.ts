import { z } from 'zod/v4';
import { readIllustrationContinuity } from '../../illustration/illustration-continuity.js';
import { HttpError } from '../../request-validation.js';
import {
  requireHelperContext,
  type AgentActionContext,
  type MultiActionToolDef,
} from '../agent-action-types.js';
import {
  deleteIllustrationCut,
  inspectIllustrationCut,
  listIllustrationCuts,
  readIllustrationCutImage,
  readIllustrationScene,
} from '../helper-illustration-cuts.js';
import { readIllustrationProfiles } from '../helper-illustration-profiles.js';
import {
  applyHelperIllustration,
  type IllustrationMutationAction,
} from '../helper-illustration-workflow.js';
import {
  listIllustrationHelperImages,
  readIllustrationHelperImage,
} from '../helper-image-tools.js';
import { itemId, nonNegInt, omitChatAndAction, openObject } from './schema-primitives.js';

const ILLUSTRATION_ACTIONS = [
  'cuts_list',
  'cut_read',
  'scene_read',
  'profiles_read',
  'profiles_save',
  'continuity_read',
  'continuity_save',
  'references_save',
  'images_list',
  'image_read',
  'cuts_place',
  'cut_delete',
  'generate',
  'cut_redraw',
  'cut_revise',
] as const;

const illustrationManageSchema = z.strictObject({
  action: z
    .enum(ILLUSTRATION_ACTIONS)
    .describe(
      'cuts_list, cut_read, scene_read, profiles_read, profiles_save, continuity_read, continuity_save, references_save, images_list, image_read, cuts_place, cut_delete, generate, cut_redraw, or cut_revise.'
    ),
  chatId: itemId.optional().describe('Target chat ID.'),
  sourceId: itemId.optional().describe('Scene source ID.'),
  cutId: itemId.optional().describe('Illustration cut ID.'),
  imageId: itemId.optional().describe('Image ID for image_read.'),
  includeImage: z.boolean().optional().describe('Attach image bytes for cut_read (default true).'),
  offset: nonNegInt.optional().describe('Pagination offset.'),
  limit: z.int().min(1).max(100).optional().describe('Max items per page (1-100).'),
  maxBlockChars: z
    .int()
    .min(100)
    .max(10_000)
    .optional()
    .describe('Max chars per prose block for scene_read (100-10000).'),
  expectedRevision: nonNegInt.optional().describe('CAS revision for mutation.'),
  profiles: z.array(openObject).optional().describe('Chat appearance profile overrides.'),
  body: openObject.optional().describe('Structured body for continuity/references/redraw/revise.'),
  moments: z.array(openObject).optional().describe('Scene moments to illustrate for generate.'),
  placements: z.array(openObject).optional().describe('Cut placements for cuts_place.'),
  prompt: z.string().optional().describe('Override image prompt.'),
  negativePrompt: z.string().optional().describe('Override negative prompt.'),
  caption: z.string().optional().describe('Cut caption.'),
  reason: z.string().optional().describe('Revision or redraw reason.'),
});

function requireIllustrationChat(
  ctx: AgentActionContext,
  args: { chatId?: string },
  isProfiles: boolean
): string {
  if (ctx.mode === 'helper' && ctx.task.snapshot.scope.kind !== 'chat') {
    throw new HttpError(
      400,
      isProfiles
        ? 'ILLUSTRATION_PROFILE_CHAT_ONLY: Shared bot/persona defaults use resource_read and resource_patch at source.appearanceProfilesPath; no chat is needed.'
        : 'CHAT_SCOPE_REQUIRED'
    );
  }
  return ctx.requireChatId(args);
}

function runHelperIllustrationMutation(
  action: IllustrationMutationAction,
  args: z.output<typeof illustrationManageSchema>,
  ctx: AgentActionContext,
  rawArgs: Record<string, unknown>
) {
  const helper = requireHelperContext(ctx, `illustration_manage ${action}`);
  const chatId = requireIllustrationChat(helper, args, action === 'profiles_save');
  return applyHelperIllustration(
    helper.store,
    helper.workspace,
    helper.task,
    chatId,
    action,
    omitChatAndAction(args),
    rawArgs,
    helper.operationId,
    helper.testMode,
    helper.services?.illustrationsUpdated
  );
}

export const illustrationManageTool: MultiActionToolDef<
  typeof illustrationManageSchema,
  (typeof ILLUSTRATION_ACTIONS)[number]
> = {
  kind: 'multi',
  name: 'illustration_manage',
  description:
    'Manage chat illustrations: inspect cuts/scenes/profiles/continuity/images (cuts_list, cut_read, scene_read, profiles_read, continuity_read, images_list, image_read), update profiles/continuity/references/placement (profiles_save, continuity_save, references_save, cuts_place), delete a cut (cut_delete), or trigger paid image generation/redraw/revise (in-app only).',
  schema: illustrationManageSchema,
  actionNames: ILLUSTRATION_ACTIONS,
  mcpExposed: true,
  actions: {
    cuts_list: {
      effects: { readOnly: true, receipt: false, mcp: 'read', chatScoped: true },
      handler: (args, ctx) =>
        listIllustrationCuts(
          ctx.store,
          requireIllustrationChat(ctx, args, false),
          omitChatAndAction(args)
        ),
    },
    cut_read: {
      effects: {
        readOnly: true,
        receipt: false,
        mcp: 'read',
        chatScoped: true,
        returnsImage: (args) => args.includeImage !== false,
      },
      handler: async (args, ctx) => {
        const chatId = requireIllustrationChat(ctx, args, false);
        const rest = omitChatAndAction(args);
        if (rest.includeImage === false) return inspectIllustrationCut(ctx.store, chatId, rest);
        ctx.assertImageInputSupported();
        const read = await readIllustrationCutImage(ctx.store, chatId, rest, ctx.signal);
        return ctx.deliverImage(read);
      },
    },
    scene_read: {
      effects: { readOnly: true, receipt: false, mcp: 'read', chatScoped: true },
      handler: (args, ctx) =>
        readIllustrationScene(
          ctx.store,
          requireIllustrationChat(ctx, args, false),
          omitChatAndAction(args)
        ),
    },
    profiles_read: {
      effects: { readOnly: true, receipt: false, mcp: 'read', chatScoped: true },
      handler: (args, ctx) =>
        readIllustrationProfiles(
          ctx.store,
          requireIllustrationChat(ctx, args, true),
          omitChatAndAction(args)
        ),
    },
    profiles_save: {
      effects: { readOnly: false, receipt: true, mcp: false, chatScoped: true },
      handler: (args, ctx, rawArgs) =>
        runHelperIllustrationMutation('profiles_save', args, ctx, rawArgs),
    },
    continuity_read: {
      effects: { readOnly: true, receipt: false, mcp: 'read', chatScoped: true },
      handler: (args, ctx) =>
        readIllustrationContinuity(
          ctx.store,
          requireIllustrationChat(ctx, args, false),
          omitChatAndAction(args)
        ),
    },
    continuity_save: {
      effects: { readOnly: false, receipt: true, mcp: false, chatScoped: true },
      handler: (args, ctx, rawArgs) =>
        runHelperIllustrationMutation('continuity_save', args, ctx, rawArgs),
    },
    references_save: {
      effects: { readOnly: false, receipt: true, mcp: false, chatScoped: true },
      handler: (args, ctx, rawArgs) =>
        runHelperIllustrationMutation('references_save', args, ctx, rawArgs),
    },
    images_list: {
      effects: { readOnly: true, receipt: false, mcp: 'read', chatScoped: true },
      handler: (args, ctx) =>
        listIllustrationHelperImages(
          ctx.store,
          requireIllustrationChat(ctx, args, false),
          omitChatAndAction(args)
        ),
    },
    image_read: {
      effects: {
        readOnly: true,
        receipt: false,
        mcp: 'read',
        chatScoped: true,
        returnsImage: true,
      },
      handler: async (args, ctx) => {
        const chatId = requireIllustrationChat(ctx, args, false);
        ctx.assertImageInputSupported();
        const read = await readIllustrationHelperImage(
          ctx.store,
          chatId,
          omitChatAndAction(args),
          ctx.signal
        );
        return ctx.deliverImage(read);
      },
    },
    cuts_place: {
      effects: { readOnly: false, receipt: true, mcp: false, chatScoped: true },
      handler: (args, ctx, rawArgs) =>
        runHelperIllustrationMutation('cuts_place', args, ctx, rawArgs),
    },
    cut_delete: {
      effects: {
        readOnly: false,
        receipt: true,
        confirm: 'delete',
        deletes: true,
        mcp: 'full',
        chatScoped: true,
      },
      handler: (args, ctx, rawArgs) => {
        if (ctx.mode === 'mcp') {
          const chatId = ctx.requireChatId(args);
          const result = deleteIllustrationCut(ctx.store, chatId, omitChatAndAction(args), {
            schedulePlacement: false,
          });
          ctx.effects.chatChanged(result.chatId);
          return result;
        }
        return runHelperIllustrationMutation('cut_delete', args, ctx, rawArgs);
      },
    },
    generate: {
      effects: {
        readOnly: false,
        receipt: true,
        confirm: 'paid',
        paid: true,
        mcp: false,
        chatScoped: true,
      },
      handler: (args, ctx, rawArgs) =>
        runHelperIllustrationMutation('generate', args, ctx, rawArgs),
    },
    cut_redraw: {
      effects: {
        readOnly: false,
        receipt: true,
        confirm: 'paid',
        paid: true,
        mcp: false,
        chatScoped: true,
      },
      handler: (args, ctx, rawArgs) =>
        runHelperIllustrationMutation('cut_redraw', args, ctx, rawArgs),
    },
    cut_revise: {
      effects: {
        readOnly: false,
        receipt: true,
        confirm: 'paid',
        paid: true,
        mcp: false,
        chatScoped: true,
      },
      handler: (args, ctx, rawArgs) =>
        runHelperIllustrationMutation('cut_revise', args, ctx, rawArgs),
    },
  },
};
