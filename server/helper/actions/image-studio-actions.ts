import { z } from 'zod/v4';
import { HelperToolError } from '../../app-errors.js';
import {
  requireInAppContext,
  type AgentActionContext,
  type MultiActionToolDef,
} from '../agent-action-types.js';
import { hash64, itemId, nonNegInt } from './schema-primitives.js';

const IMAGE_STUDIO_ACTIONS = ['stage', 'preview', 'save'] as const;

const imageStudioSchema = z.strictObject({
  action: z.enum(IMAGE_STUDIO_ACTIONS),
  sourceKind: z
    .enum([
      'package-image',
      'illustration-cut',
      'illustration-reference',
      'folder-cover',
      'illustration-preset-preview',
    ])
    .optional()
    .describe(
      'For stage: package-image (contentId+imageId), illustration-cut (imageId), illustration-reference (ref), folder-cover (folderId), illustration-preset-preview (presetId).'
    ),
  targetKind: z
    .enum([
      'package-image',
      'illustration-reference',
      'illustration-cut',
      'folder-cover',
      'illustration-preset-preview',
    ])
    .optional()
    .describe(
      'For save (with path): package-image (contentId+expectedRevision), illustration-reference (expectedRevision+role), illustration-cut (sourceId+expectedSourceHash), folder-cover (folderId+expectedRevision), illustration-preset-preview (presetId).'
    ),
  path: z.string().max(1000).optional(),
  contentId: itemId.optional(),
  chatId: itemId.optional(),
  sourceId: itemId.optional(),
  imageId: itemId.optional(),
  ref: z.string().max(300).optional(),
  replaceRef: z.string().max(300).optional(),
  replaceJobId: itemId.optional(),
  folderId: itemId.optional(),
  presetId: itemId.optional(),
  expectedRevision: nonNegInt.optional(),
  expectedSourceHash: hash64.optional(),
  setAsPortrait: z.boolean().optional(),
  role: z.enum(['character', 'style', 'outfit']).optional(),
  profileId: itemId.optional(),
  outfitId: z.string().max(100).optional(),
  title: z.string().max(200).optional(),
  description: z.string().max(2000).optional(),
  caption: z.string().max(1000).optional(),
  allowedUse: z.enum(['profile', 'inline', 'both']).optional(),
  startAnchor: z.string().max(150).optional(),
  endAnchor: z.string().max(150).optional(),
  hero: z.boolean().optional(),
});

function requireImageAirlock(ctx: AgentActionContext) {
  const acp = requireInAppContext(ctx, 'image_studio');
  if (!acp.services?.imageAirlock) {
    throw new HelperToolError(
      503,
      'ACP_IMAGE_AIRLOCK_UNAVAILABLE',
      'Image airlock is unavailable.'
    );
  }
  return { acp, airlock: acp.services.imageAirlock };
}

export const imageStudioTool: MultiActionToolDef<
  typeof imageStudioSchema,
  (typeof IMAGE_STUDIO_ACTIONS)[number]
> = {
  kind: 'multi',
  name: 'image_studio',
  description:
    'ACP-only image bridge for Nano Banana (image-generator subagent). Use action="stage" to export an existing Uimori image to a local airlock file path for editing, action="preview" to display a generated image inline in the helper chat without saving it to a slot, and action="save" to register or replace a generated/edited image into a package image/portrait, illustration reference, scene illustration cut, folder cover, or illustration preset preview.',
  schema: imageStudioSchema,
  actionNames: IMAGE_STUDIO_ACTIONS,
  mcpExposed: false,
  acpExposed: true,
  actions: {
    stage: {
      effects: { readOnly: true, receipt: false, mcp: false },
      handler: (args, ctx) => {
        const { airlock } = requireImageAirlock(ctx);
        if (!args.sourceKind) {
          throw new HelperToolError(400, 'INVALID_ARGUMENTS', 'stage requires sourceKind');
        }
        if (args.sourceKind === 'package-image') {
          if (!args.contentId || !args.imageId) {
            throw new HelperToolError(
              400,
              'INVALID_ARGUMENTS',
              'package-image staging requires contentId and imageId'
            );
          }
          return airlock.stage({
            sourceKind: 'package-image',
            contentId: args.contentId,
            imageId: args.imageId,
          });
        }
        if (args.sourceKind === 'illustration-cut') {
          if (!args.imageId) {
            throw new HelperToolError(
              400,
              'INVALID_ARGUMENTS',
              'illustration-cut staging requires imageId'
            );
          }
          return airlock.stage({
            sourceKind: 'illustration-cut',
            chatId: ctx.requireChatId(args),
            imageId: args.imageId,
          });
        }
        if (args.sourceKind === 'illustration-reference') {
          if (!args.ref) {
            throw new HelperToolError(
              400,
              'INVALID_ARGUMENTS',
              'illustration-reference staging requires ref'
            );
          }
          return airlock.stage({
            sourceKind: 'illustration-reference',
            chatId: ctx.requireChatId(args),
            ref: args.ref,
          });
        }
        if (args.sourceKind === 'illustration-preset-preview') {
          if (!args.presetId) {
            throw new HelperToolError(
              400,
              'INVALID_ARGUMENTS',
              'illustration-preset-preview staging requires presetId'
            );
          }
          return airlock.stage({
            sourceKind: 'illustration-preset-preview',
            presetId: args.presetId,
          });
        }
        if (!args.folderId) {
          throw new HelperToolError(
            400,
            'INVALID_ARGUMENTS',
            'folder-cover staging requires folderId'
          );
        }
        return airlock.stage({
          sourceKind: 'folder-cover',
          folderId: args.folderId,
        });
      },
    },
    preview: {
      effects: { readOnly: true, receipt: false, mcp: false },
      handler: (args, ctx) => {
        const { airlock } = requireImageAirlock(ctx);
        if (!args.path) {
          throw new HelperToolError(400, 'INVALID_ARGUMENTS', 'preview requires path');
        }
        return airlock.preview({
          path: args.path,
          ...(args.caption !== undefined ? { caption: args.caption } : {}),
        });
      },
    },
    save: {
      effects: { readOnly: false, receipt: true, mcp: false },
      handler: (args, ctx) => {
        const { airlock } = requireImageAirlock(ctx);
        if (!args.targetKind || !args.path) {
          throw new HelperToolError(400, 'INVALID_ARGUMENTS', 'save requires targetKind and path');
        }
        if (args.targetKind === 'package-image') {
          if (!args.contentId || args.expectedRevision === undefined) {
            throw new HelperToolError(
              400,
              'INVALID_ARGUMENTS',
              'package-image save requires contentId and expectedRevision'
            );
          }
          return airlock.save({
            targetKind: 'package-image',
            path: args.path,
            contentId: args.contentId,
            expectedRevision: args.expectedRevision,
            ...(args.imageId ? { imageId: args.imageId } : {}),
            ...(args.setAsPortrait !== undefined ? { setAsPortrait: args.setAsPortrait } : {}),
            ...(args.title !== undefined ? { title: args.title } : {}),
            ...(args.description !== undefined ? { description: args.description } : {}),
            ...(args.allowedUse !== undefined ? { allowedUse: args.allowedUse } : {}),
          });
        }
        if (args.targetKind === 'illustration-reference') {
          if (args.expectedRevision === undefined || !args.role) {
            throw new HelperToolError(
              400,
              'INVALID_ARGUMENTS',
              'illustration-reference save requires expectedRevision and role'
            );
          }
          return airlock.save({
            targetKind: 'illustration-reference',
            path: args.path,
            chatId: ctx.requireChatId(args),
            expectedRevision: args.expectedRevision,
            role: args.role,
            ...(args.title !== undefined ? { title: args.title } : {}),
            ...(args.profileId ? { profileId: args.profileId } : {}),
            ...(args.outfitId ? { outfitId: args.outfitId } : {}),
            ...(args.replaceRef ? { replaceRef: args.replaceRef } : {}),
          });
        }
        if (args.targetKind === 'illustration-cut') {
          if (!args.sourceId || !args.expectedSourceHash) {
            throw new HelperToolError(
              400,
              'INVALID_ARGUMENTS',
              'illustration-cut save requires sourceId and expectedSourceHash'
            );
          }
          return airlock.save({
            targetKind: 'illustration-cut',
            path: args.path,
            chatId: ctx.requireChatId(args),
            sourceId: args.sourceId,
            expectedSourceHash: args.expectedSourceHash,
            ...(args.replaceJobId ? { replaceJobId: args.replaceJobId } : {}),
            ...(args.caption !== undefined ? { caption: args.caption } : {}),
            ...(args.startAnchor ? { startAnchor: args.startAnchor } : {}),
            ...(args.endAnchor ? { endAnchor: args.endAnchor } : {}),
            ...(args.hero !== undefined ? { hero: args.hero } : {}),
          });
        }
        if (args.targetKind === 'illustration-preset-preview') {
          if (!args.presetId) {
            throw new HelperToolError(
              400,
              'INVALID_ARGUMENTS',
              'illustration-preset-preview save requires presetId'
            );
          }
          return airlock.save({
            targetKind: 'illustration-preset-preview',
            path: args.path,
            presetId: args.presetId,
            ...(args.expectedRevision !== undefined
              ? { expectedRevision: args.expectedRevision }
              : {}),
          });
        }
        if (!args.folderId || args.expectedRevision === undefined) {
          throw new HelperToolError(
            400,
            'INVALID_ARGUMENTS',
            'folder-cover save requires folderId and expectedRevision'
          );
        }
        return airlock.save({
          targetKind: 'folder-cover',
          path: args.path,
          folderId: args.folderId,
          expectedRevision: args.expectedRevision,
        });
      },
    },
  },
};
