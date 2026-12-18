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
      'theme-asset',
    ])
    .optional()
    .describe(
      'For save (with path): package-image (contentId), illustration-reference (role), illustration-cut (sourceId+expectedSourceHash), folder-cover (folderId), illustration-preset-preview (presetId), theme-asset (optional themeId+assetName). expectedRevision is optional.'
    ),
  path: z.string().max(1000).optional(),
  contentId: itemId.optional(),
  themeId: itemId.optional(),
  assetName: itemId.optional(),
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
    'Nano Banana image exchange. stage gives image-generator an existing image path for editing. preview shows the result in chat without saving. save registers or replaces it at targetKind.',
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
          if (!args.contentId) {
            throw new HelperToolError(
              400,
              'INVALID_ARGUMENTS',
              'package-image save requires contentId'
            );
          }
          return airlock.save({
            targetKind: 'package-image',
            path: args.path,
            contentId: args.contentId,
            ...(args.expectedRevision !== undefined
              ? { expectedRevision: args.expectedRevision }
              : {}),
            ...(args.imageId ? { imageId: args.imageId } : {}),
            ...(args.setAsPortrait !== undefined ? { setAsPortrait: args.setAsPortrait } : {}),
            ...(args.title !== undefined ? { title: args.title } : {}),
            ...(args.description !== undefined ? { description: args.description } : {}),
            ...(args.allowedUse !== undefined ? { allowedUse: args.allowedUse } : {}),
          });
        }
        if (args.targetKind === 'illustration-reference') {
          if (!args.role) {
            throw new HelperToolError(
              400,
              'INVALID_ARGUMENTS',
              'illustration-reference save requires role'
            );
          }
          return airlock.save({
            targetKind: 'illustration-reference',
            path: args.path,
            chatId: ctx.requireChatId(args),
            ...(args.expectedRevision !== undefined
              ? { expectedRevision: args.expectedRevision }
              : {}),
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
        if (args.targetKind === 'theme-asset') {
          return airlock.save({
            targetKind: 'theme-asset',
            path: args.path,
            ...(args.themeId ? { themeId: args.themeId } : {}),
            ...(args.assetName ? { assetName: args.assetName } : {}),
            ...(args.title !== undefined ? { title: args.title } : {}),
            ...(args.expectedRevision !== undefined
              ? { expectedRevision: args.expectedRevision }
              : {}),
          });
        }
        if (!args.folderId) {
          throw new HelperToolError(
            400,
            'INVALID_ARGUMENTS',
            'folder-cover save requires folderId'
          );
        }
        return airlock.save({
          targetKind: 'folder-cover',
          path: args.path,
          folderId: args.folderId,
          ...(args.expectedRevision !== undefined
            ? { expectedRevision: args.expectedRevision }
            : {}),
        });
      },
    },
  },
};
