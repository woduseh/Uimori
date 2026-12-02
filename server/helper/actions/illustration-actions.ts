import { z } from 'zod/v4';
import {
  readIllustrationContinuity,
  saveIllustrationContinuity,
} from '../../illustration/illustration-continuity.js';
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
import { placeIllustrationCuts } from '../helper-illustration-placement.js';
import {
  readIllustrationProfiles,
  saveIllustrationProfiles,
} from '../helper-illustration-profiles.js';
import { saveIllustrationReferenceAssignments } from '../helper-illustration-references.js';
import {
  applyHelperIllustration,
  type IllustrationMutationAction,
} from '../helper-illustration-workflow.js';
import {
  listIllustrationHelperImages,
  readIllustrationHelperImage,
} from '../helper-image-tools.js';
import { hash64, itemId, nonNegInt, omitChatAndAction } from './schema-primitives.js';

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

const cropRectSchema = z.strictObject({
  x: z.number(),
  y: z.number(),
  w: z.number(),
  h: z.number(),
});

const outfitSlotSchema = z.strictObject({
  id: z.string().max(100).optional(),
  label: z.string().max(100),
  prompt: z.string().max(2_000),
  parts: z.record(z.string(), z.string().max(500)).optional(),
  referenceRef: z.string().max(300).optional(),
  referenceImageId: z.string().max(64).optional(),
  referenceCrop: cropRectSchema.nullable().optional(),
});

const illustrationProfileEditSchema = z.strictObject({
  profileId: itemId.optional(),
  id: itemId.optional(),
  name: z.string().max(200).optional(),
  gender: z.enum(['girl', 'boy', 'other', '']).nullable().optional(),
  appearance: z.string().max(4_000).optional(),
  referenceRef: z.string().max(300).nullable().optional(),
  referenceCrop: cropRectSchema.nullable().optional(),
  outfits: z.array(outfitSlotSchema).max(16).nullable().optional(),
  activeOutfitId: z.string().max(100).nullable().optional(),
});

const continuityEditSchema = z.strictObject({
  id: itemId.optional(),
  remove: z.boolean().optional(),
  fromSourceId: itemId.optional(),
  toSourceId: itemId.optional(),
  text: z.string().max(8_000).optional(),
});

const referenceAssignmentSchema = z.strictObject({
  ref: z.string().max(300).optional(),
  imageId: itemId.optional(),
  role: z.enum(['character', 'style', 'outfit']).nullable().optional(),
  profileIds: z.array(itemId).max(32).optional(),
});

const illustrationMomentSchema = z.strictObject({
  sourceId: itemId,
  expectedSourceHash: hash64,
  startAnchor: z.string().max(150),
  endAnchor: z.string().max(150),
  focus: z.string().max(8_000),
  direction: z.string().max(8_000).optional(),
});

const illustrationPlacementSchema = z.strictObject({
  jobId: itemId,
  expectedSourceHash: hash64,
  expectedPresentationRevision: nonNegInt,
  startAnchor: z.string().max(150),
  endAnchor: z.string().max(150),
  focus: z.string().max(8_000).optional(),
  visualBrief: z.string().max(8_000).optional(),
  hero: z.boolean().optional(),
});

const illustrationManageSchema = z.strictObject({
  action: z.enum(ILLUSTRATION_ACTIONS),
  chatId: itemId.optional(),
  sourceId: itemId.optional(),
  imageId: itemId.optional(),
  ref: z.string().max(300).optional(),
  mode: z.enum(['full', 'thumbnail']).optional(),
  includeImage: z.boolean().optional().describe('Attach image bytes in cut_read (default true).'),
  includePrompt: z.boolean().optional(),
  query: z.string().max(200).optional(),
  anchor: z.string().max(150).optional(),
  offset: nonNegInt.optional(),
  limit: z.int().min(1).max(100).optional(),
  maxBlockChars: z.int().min(100).max(32_000).optional(),
  expectedRevision: nonNegInt.optional(),
  expectedSourceHash: hash64.optional(),
  expectedPresentationRevision: nonNegInt.optional(),
  expectedLatestJobId: itemId.optional(),
  targetId: itemId.optional(),
  startAnchor: z.string().max(150).optional(),
  endAnchor: z.string().max(150).optional(),
  focus: z.string().optional(),
  visualBrief: z.string().optional(),
  changeRequest: z.string().optional(),
  profiles: z.array(illustrationProfileEditSchema).min(1).max(32).optional(),
  edits: z.array(continuityEditSchema).min(1).max(100).optional(),
  assignments: z.array(referenceAssignmentSchema).min(1).max(64).optional(),
  moments: z.array(illustrationMomentSchema).min(1).max(10).optional(),
  placements: z.array(illustrationPlacementSchema).min(1).max(30).optional(),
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
    'Inspect or update chat illustrations, appearance profiles, continuity, references, and cut placement, delete cuts, or run paid generate/redraw/revise (paid generation actions are in-app only).',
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
      effects: { readOnly: false, receipt: true, mcp: 'full', chatScoped: true },
      handler: (args, ctx, rawArgs) => {
        if (ctx.mode === 'mcp') {
          const chatId = ctx.requireChatId(args);
          const result = ctx.runMutation('illustration_manage', rawArgs, chatId, () =>
            saveIllustrationProfiles(ctx.store, chatId, omitChatAndAction(args))
          );
          if (result.changed) ctx.effects.chatChanged(chatId);
          return result;
        }
        return runHelperIllustrationMutation('profiles_save', args, ctx, rawArgs);
      },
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
      effects: { readOnly: false, receipt: true, mcp: 'full', chatScoped: true },
      handler: (args, ctx, rawArgs) => {
        if (ctx.mode === 'mcp') {
          const chatId = ctx.requireChatId(args);
          const result = ctx.runMutation('illustration_manage', rawArgs, chatId, () =>
            saveIllustrationContinuity(ctx.store, chatId, omitChatAndAction(args))
          );
          if (result.changedNotes.length > 0) ctx.effects.chatChanged(chatId);
          return result;
        }
        return runHelperIllustrationMutation('continuity_save', args, ctx, rawArgs);
      },
    },
    references_save: {
      effects: { readOnly: false, receipt: true, mcp: 'full', chatScoped: true },
      handler: (args, ctx, rawArgs) => {
        if (ctx.mode === 'mcp') {
          const chatId = ctx.requireChatId(args);
          const result = ctx.runMutation('illustration_manage', rawArgs, chatId, () =>
            saveIllustrationReferenceAssignments(ctx.store, chatId, omitChatAndAction(args))
          );
          if (result.changed) ctx.effects.chatChanged(chatId);
          return result;
        }
        return runHelperIllustrationMutation('references_save', args, ctx, rawArgs);
      },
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
      effects: { readOnly: false, receipt: true, mcp: 'full', chatScoped: true },
      handler: (args, ctx, rawArgs) => {
        if (ctx.mode === 'mcp') {
          const chatId = ctx.requireChatId(args);
          const result = ctx.runMutation('illustration_manage', rawArgs, chatId, () =>
            placeIllustrationCuts(ctx.store, chatId, omitChatAndAction(args))
          );
          for (const sourceId of result.sourceIds) ctx.effects.sceneChanged(sourceId);
          if (result.changed) ctx.effects.chatChanged(chatId);
          return result;
        }
        return runHelperIllustrationMutation('cuts_place', args, ctx, rawArgs);
      },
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
