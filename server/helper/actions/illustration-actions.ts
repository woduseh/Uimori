import { z } from 'zod/v4';
import { illustrationRerollOptionsInput } from '#contracts/operations';
import {
  ILLUSTRATION_MAX_PER_SOURCE,
  MAX_ILLUSTRATION_APPEARANCE_CHARS,
  MAX_ILLUSTRATION_OUTFIT_LABEL_CHARS,
  MAX_ILLUSTRATION_OUTFIT_PROMPT_CHARS,
  MAX_ILLUSTRATION_OUTFITS,
} from '#contracts';
import {
  readIllustrationContinuity,
  saveIllustrationContinuity,
} from '../../illustration/illustration-continuity.js';
import type { AgentActionContext, MultiActionToolDef } from '../agent-action-types.js';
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
  label: z.string().max(MAX_ILLUSTRATION_OUTFIT_LABEL_CHARS),
  prompt: z.string().max(MAX_ILLUSTRATION_OUTFIT_PROMPT_CHARS),
  parts: z.record(z.string(), z.string().max(500)).optional(),
  referenceRef: z.string().max(300).optional(),
  referenceImageId: z
    .string()
    .max(64)
    .optional()
    .describe(
      'Unique attached image ID. For ambiguous IDs use referenceRef from images_list instead.'
    ),
  referenceCrop: cropRectSchema.nullable().optional(),
});

const illustrationProfileEditSchema = z.strictObject({
  profileId: itemId.optional(),
  id: itemId.optional(),
  name: z.string().max(200).optional(),
  gender: z.enum(['girl', 'boy', 'other', '']).nullable().optional(),
  appearance: z.string().max(MAX_ILLUSTRATION_APPEARANCE_CHARS).optional(),
  referenceRef: z.string().max(300).nullable().optional(),
  referenceCrop: cropRectSchema.nullable().optional(),
  outfits: z.array(outfitSlotSchema).max(MAX_ILLUSTRATION_OUTFITS).nullable().optional(),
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
    .describe('Optional revision check for profiles_save/continuity_save/references_save.'),
  expectedSourceHash: hash64
    .optional()
    .describe('Optional scene hash check for scene_read/cut_redraw/cut_revise/cut_delete.'),
  expectedPresentationRevision: nonNegInt
    .optional()
    .describe('Optional layout revision check for cut_redraw/cut_revise/cut_delete.'),
  expectedLatestJobId: itemId
    .optional()
    .describe('Optional latest job ID check for cut_redraw/cut_revise/cut_delete.'),
  targetId: itemId.optional().describe('Cut target ID for cut_revise/cut_delete.'),
  startAnchor: z.string().max(150).optional(),
  endAnchor: z.string().max(150).optional(),
  focus: z.string().optional(),
  visualBrief: z.string().optional(),
  changeRequest: z.string().optional(),
  ...illustrationRerollOptionsInput.shape,
  reusePrompt: illustrationRerollOptionsInput.shape.reusePrompt.describe(
    'cut_redraw only. Require a compatible stored prompt or fail without queueing. Image generation is still paid.'
  ),
  profiles: z.array(illustrationProfileEditSchema).min(1).max(32).optional(),
  edits: z.array(continuityEditSchema).min(1).max(100).optional(),
  assignments: z.array(referenceAssignmentSchema).min(1).max(64).optional(),
  moments: z.array(illustrationMomentSchema).min(1).max(ILLUSTRATION_MAX_PER_SOURCE).optional(),
  placements: z
    .array(illustrationPlacementSchema)
    .min(1)
    .max(ILLUSTRATION_MAX_PER_SOURCE)
    .optional(),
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
    'Inspect or update chat illustrations, appearance profiles, continuity, references, and cut placement, delete cuts, or run paid generate/redraw/revise. cut_redraw accepts presetId, directingMode, reusePrompt, keepSeed, aspectOverride and img2imgStrength. Codex does not support the last three.',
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
      },
      handler: async (args, ctx) => {
        const chatId = requireIllustrationChat(ctx, args);
        const rest = omitChatAndAction(args);
        if (rest.includeImage === false) return inspectIllustrationCut(ctx.store, chatId, rest);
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
      },
      handler: async (args, ctx) => {
        const chatId = requireIllustrationChat(ctx, args);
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
        mcp: 'full',
        chatScoped: true,
      },
      handler: (args, ctx, rawArgs) => {
        const chatId = ctx.requireChatId(args);
        const result = ctx.runMutation('illustration_manage', rawArgs, chatId, () =>
          generateHelperIllustrations(ctx.store, chatId, omitChatAndAction(args), {
            testMode: ctx.testMode === true,
          })
        );
        if (result.plans.length > 0) ctx.effects.illustrationsUpdated?.(chatId, true);
        return result;
      },
    },
    cut_redraw: {
      effects: {
        readOnly: false,
        receipt: true,
        confirm: 'paid',
        paid: true,
        mcp: 'full',
        chatScoped: true,
      },
      handler: (args, ctx, rawArgs) => {
        const chatId = ctx.requireChatId(args);
        const result = ctx.runMutation('illustration_manage', rawArgs, chatId, () =>
          redrawIllustrationCut(ctx.store, chatId, omitChatAndAction(args), ctx.testMode === true)
        );
        ctx.effects.illustrationsUpdated?.(chatId, true);
        return result;
      },
    },
    cut_revise: {
      effects: {
        readOnly: false,
        receipt: true,
        confirm: 'paid',
        paid: true,
        mcp: 'full',
        chatScoped: true,
      },
      handler: (args, ctx, rawArgs) => {
        const chatId = ctx.requireChatId(args);
        const result = ctx.runMutation('illustration_manage', rawArgs, chatId, () =>
          reviseFailedIllustrationCut(
            ctx.store,
            chatId,
            omitChatAndAction(args),
            ctx.testMode === true
          )
        );
        ctx.effects.illustrationsUpdated?.(chatId, true);
        return result;
      },
    },
  },
};
