import { z } from 'zod/v4';
import {
  readIllustrationContinuity,
  saveIllustrationContinuity,
} from '../../illustration/illustration-continuity.js';
import {
  requireInAppContext,
  type AgentActionContext,
  type MultiActionToolDef,
} from '../agent-action-types.js';
import {
  deleteIllustrationCut,
  inspectIllustrationCut,
  listIllustrationCuts,
  readIllustrationCutImage,
  readIllustrationScene,
  redrawIllustrationCut,
  reviseFailedIllustrationCut,
} from '../helper-illustration-cuts.js';
import { generateHelperIllustrations } from '../helper-illustration-generation.js';
import { placeIllustrationCuts } from '../helper-illustration-placement.js';
import {
  readIllustrationProfiles,
  saveIllustrationProfiles,
} from '../helper-illustration-profiles.js';
import { saveIllustrationReferenceAssignments } from '../helper-illustration-references.js';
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
  expectedSourceHash: hash64.optional(),
  expectedPresentationRevision: nonNegInt.optional(),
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
  imageId: itemId
    .optional()
    .describe('Cut image ID (cut_read/cut_redraw) or reference image ID (image_read).'),
  ref: z.string().max(300).optional().describe('Illustration reference ref (image_read).'),
  mode: z.enum(['full', 'thumbnail']).optional(),
  includeImage: z.boolean().optional().describe('Attach image bytes in cut_read (default true).'),
  includePrompt: z.boolean().optional(),
  query: z.string().max(200).optional(),
  anchor: z.string().max(150).optional(),
  offset: nonNegInt.optional(),
  limit: z.int().min(1).max(100).optional(),
  maxBlockChars: z.int().min(100).max(32_000).optional(),
  expectedRevision: nonNegInt
    .optional()
    .describe('CAS revision for profiles_save/continuity_save/references_save.'),
  expectedSourceHash: hash64
    .optional()
    .describe('CAS scene hash for scene_read/cut_redraw/cut_revise/cut_delete.'),
  expectedPresentationRevision: nonNegInt
    .optional()
    .describe('CAS layout revision for cut_redraw/cut_revise/cut_delete.'),
  expectedLatestJobId: itemId
    .optional()
    .describe('CAS latest job ID for cut_redraw/cut_revise/cut_delete.'),
  targetId: itemId.optional().describe('Cut target ID for cut_revise/cut_delete.'),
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

function requireIllustrationChat(ctx: AgentActionContext, args: { chatId?: string }): string {
  return ctx.requireChatId(args);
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
          requireIllustrationChat(ctx, args),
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
        const chatId = requireIllustrationChat(ctx, args);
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
          requireIllustrationChat(ctx, args),
          omitChatAndAction(args)
        ),
    },
    profiles_read: {
      effects: { readOnly: true, receipt: false, mcp: 'read', chatScoped: true },
      handler: (args, ctx) =>
        readIllustrationProfiles(
          ctx.store,
          requireIllustrationChat(ctx, args),
          omitChatAndAction(args)
        ),
    },
    profiles_save: {
      effects: { readOnly: false, receipt: true, mcp: 'full', chatScoped: true },
      handler: (args, ctx, rawArgs) => {
        const chatId = ctx.requireChatId(args);
        const result = ctx.runMutation('illustration_manage', rawArgs, chatId, () =>
          saveIllustrationProfiles(ctx.store, chatId, omitChatAndAction(args))
        );
        if (result.changed) ctx.effects.chatChanged(chatId);
        return result;
      },
    },
    continuity_read: {
      effects: { readOnly: true, receipt: false, mcp: 'read', chatScoped: true },
      handler: (args, ctx) =>
        readIllustrationContinuity(
          ctx.store,
          requireIllustrationChat(ctx, args),
          omitChatAndAction(args)
        ),
    },
    continuity_save: {
      effects: { readOnly: false, receipt: true, mcp: 'full', chatScoped: true },
      handler: (args, ctx, rawArgs) => {
        const chatId = ctx.requireChatId(args);
        const result = ctx.runMutation('illustration_manage', rawArgs, chatId, () =>
          saveIllustrationContinuity(ctx.store, chatId, omitChatAndAction(args))
        );
        if (result.changedNotes.length > 0) ctx.effects.chatChanged(chatId);
        return result;
      },
    },
    references_save: {
      effects: { readOnly: false, receipt: true, mcp: 'full', chatScoped: true },
      handler: (args, ctx, rawArgs) => {
        const chatId = ctx.requireChatId(args);
        const result = ctx.runMutation('illustration_manage', rawArgs, chatId, () =>
          saveIllustrationReferenceAssignments(ctx.store, chatId, omitChatAndAction(args))
        );
        if (result.changed) ctx.effects.chatChanged(chatId);
        return result;
      },
    },
    images_list: {
      effects: { readOnly: true, receipt: false, mcp: 'read', chatScoped: true },
      handler: (args, ctx) =>
        listIllustrationHelperImages(
          ctx.store,
          requireIllustrationChat(ctx, args),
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
        const chatId = requireIllustrationChat(ctx, args);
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
        const chatId = ctx.requireChatId(args);
        const result = ctx.runMutation('illustration_manage', rawArgs, chatId, () =>
          placeIllustrationCuts(ctx.store, chatId, omitChatAndAction(args))
        );
        for (const sourceId of result.sourceIds) ctx.effects.sceneChanged(sourceId);
        if (result.changed) ctx.effects.chatChanged(chatId);
        return result;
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
      handler: (args, ctx) => {
        const chatId = ctx.requireChatId(args);
        const result = deleteIllustrationCut(ctx.store, chatId, omitChatAndAction(args), {
          schedulePlacement: ctx.schedulePlacement,
        });
        ctx.effects.chatChanged(result.chatId);
        return result;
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
      handler: (args, ctx, rawArgs) => {
        const inApp = requireInAppContext(ctx, 'illustration_manage generate');
        const chatId = inApp.requireChatId(args);
        const result = inApp.runMutation('illustration_manage', rawArgs, chatId, () =>
          generateHelperIllustrations(inApp.store, chatId, omitChatAndAction(args), {
            testMode: inApp.testMode,
          })
        );
        if (result.plans.length > 0) inApp.effects.illustrationsUpdated?.(chatId, true);
        return result;
      },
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
      handler: (args, ctx, rawArgs) => {
        const inApp = requireInAppContext(ctx, 'illustration_manage cut_redraw');
        const chatId = inApp.requireChatId(args);
        const result = inApp.runMutation('illustration_manage', rawArgs, chatId, () =>
          redrawIllustrationCut(inApp.store, chatId, omitChatAndAction(args), inApp.testMode)
        );
        inApp.effects.illustrationsUpdated?.(chatId, true);
        return result;
      },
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
      handler: (args, ctx, rawArgs) => {
        const inApp = requireInAppContext(ctx, 'illustration_manage cut_revise');
        const chatId = inApp.requireChatId(args);
        const result = inApp.runMutation('illustration_manage', rawArgs, chatId, () =>
          reviseFailedIllustrationCut(inApp.store, chatId, omitChatAndAction(args), inApp.testMode)
        );
        inApp.effects.illustrationsUpdated?.(chatId, true);
        return result;
      },
    },
  },
};
