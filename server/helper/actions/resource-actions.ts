import { z } from 'zod/v4';
import { ACP_SELECTION_PAGE_CHARS } from '../../../core/acp.js';
import { HelperToolError } from '../../app-errors.js';
import { CODE_DIAGNOSIS_SECTIONS } from '../../risu/risu-code-diagnosis.js';
import type {
  AgentActionContext,
  MultiActionToolDef,
  SingleToolDef,
} from '../agent-action-types.js';
import { diagnoseCode, previewCode } from '../helper-code-tools.js';
import { listHelperImages, readHelperImage } from '../helper-image-tools.js';
import { patchHelperResources } from '../helper-resource-batch.js';
import { readHelperEditor, readHelperTextPage } from '../helper-resource-editing.js';
import { readHelperResources } from '../helper-resource-inspection.js';
import { HELPER_ASSET_KINDS } from '../helper-asset-tools.js';
import {
  checkpointHelperResource,
  cloneHelperResource,
  commitHelperAssetUpload,
  commitHelperAssetUploadBatch,
  deleteHelperResource,
  deleteOrPruneHelperAsset,
  illustrationPresetGuide,
  listContents,
  listIllustrationPresets,
  listPromptPresets,
  listThemes,
  patchSingleResource,
  prepareHelperAssetUpload,
  prepareHelperAssetUploadBatch,
  readSingleResource,
  saveHelperResource,
  themeGuide,
  undoHelperResource,
  updateImageMetadata,
} from '../helper-resource-tools.js';
import { organizeHelperLibrary } from '../helper-store-operations.js';
import {
  itemId,
  libraryOrganizeBodySchema,
  nonNegInt,
  omitAction,
  openObject,
  patchableResourceKindSchema,
  patchChangeSchema,
  posInt,
  resourceKindSchema,
  strMap,
} from './schema-primitives.js';

const resourceReadItemSchema = z.strictObject({
  kind: resourceKindSchema,
  id: z.string(),
  version: z.enum(['current', 'previous']).optional(),
  path: z.string().optional(),
  fields: z.array(z.string()).max(100).optional(),
  offset: nonNegInt.optional(),
  limit: z.int().min(1).max(200).optional(),
  textOffset: nonNegInt.optional(),
  textLimit: z.int().min(1).max(200_000).optional(),
  includeBodies: z.boolean().optional(),
});

const resourceReadSchema = z.strictObject({
  source: z
    .enum(['saved', 'editor', 'selection'])
    .optional()
    .describe(
      'saved (default), or in-app editor draft or current selection (pass nextOffset as textOffset).'
    ),
  kind: z
    .enum(['content', 'prompt-preset', 'prompt-workspace', 'theme', 'illustration-preset', 'image'])
    .optional(),
  action: z
    .enum(['read', 'list', 'guide'])
    .optional()
    .describe(
      'read (default), list (content/prompt-preset/theme/illustration-preset/image), or guide (theme/illustration-preset).'
    ),
  id: z.string().optional().describe('"current" for prompt-workspace.'),
  contentId: itemId.optional(),
  imageId: itemId.optional(),
  presetId: itemId
    .optional()
    .describe('Illustration preset ID when reading its preview image (kind=image).'),
  query: z.string().max(200).optional(),
  mode: z.enum(['full', 'thumbnail']).optional(),
  version: z.enum(['current', 'previous']).optional(),
  path: z.string().optional(),
  paths: z.array(z.string().max(1024)).min(1).max(64).optional(),
  fields: z.array(z.string()).max(100).optional(),
  offset: nonNegInt.optional(),
  limit: z.int().min(1).max(200).optional(),
  textOffset: nonNegInt.optional(),
  textLimit: z.int().min(1).max(200_000).optional(),
  includeBodies: z.boolean().optional(),
  items: z.array(resourceReadItemSchema).min(1).max(64).optional(),
});

export const resourceReadTool: SingleToolDef<typeof resourceReadSchema> = {
  kind: 'single',
  name: 'resource_read',
  description:
    'Read or list saved library items (content, prompt-preset, theme, illustration-preset, image), theme/illustration-preset guides (action=guide), or the open unsaved editor draft (source=editor, in-app). Pass kind+id for an overview, path/paths for JSON Pointer fields, or items[] for batch reads.',
  schema: resourceReadSchema,
  mcpExposed: true,
  mcpSchemaOverride: (schema) => {
    if (schema.properties?.source) {
      schema.properties = {
        ...schema.properties,
        source: {
          type: 'string',
          enum: ['saved'],
          description: 'Over MCP only saved library resources are available.',
        },
      };
    }
    return schema;
  },
  effects: {
    readOnly: true,
    receipt: false,
    mcp: 'read',
  },
  handler: async (args, ctx) => {
    const { source, action: readAction, ...rest } = args;
    if (source === 'editor' || source === 'selection') {
      if (ctx.mode !== 'acp') {
        throw new HelperToolError(
          400,
          'DATA_SCOPE_INVALID',
          'Over MCP only saved library resources are available.'
        );
      }
      if (source === 'editor') return readHelperEditor(ctx.editor, rest, ctx.readFit);
      if (!ctx.selection)
        throw new HelperToolError(400, 'DATA_SCOPE_INVALID', 'No selection attached to this turn.');
      const { text, sourceId, sourceHash } = ctx.selection;
      return readHelperTextPage(
        { source, sourceId, sourceHash },
        text,
        { textOffset: rest.textOffset, textLimit: rest.textLimit ?? ACP_SELECTION_PAGE_CHARS },
        ctx.readFit
      );
    }
    if (rest.kind === 'image') {
      const { kind: _kind, ...imageArgs } = rest;
      if (readAction === 'list') return listHelperImages(ctx.store, imageArgs);
      const read = await readHelperImage(ctx.store, imageArgs, ctx.signal);
      return ctx.deliverImage(read);
    }
    if (readAction === 'list') {
      const { kind: listKind, ...listArgs } = rest;
      if (listKind === 'content') return listContents(ctx.store, listArgs);
      if (listKind === 'prompt-preset') return listPromptPresets(ctx.store, listArgs);
      if (listKind === 'theme') return listThemes(ctx.store);
      if (listKind === 'illustration-preset') return listIllustrationPresets(ctx.store);
      throw new HelperToolError(
        400,
        'INVALID_ARGUMENTS',
        'action=list requires kind: content, prompt-preset, theme, illustration-preset, or image'
      );
    }
    if (readAction === 'guide') {
      if (rest.kind === 'theme') return themeGuide();
      if (rest.kind === 'illustration-preset') return illustrationPresetGuide();
      throw new HelperToolError(
        400,
        'INVALID_ARGUMENTS',
        'action=guide requires kind: theme or illustration-preset'
      );
    }
    if (Array.isArray(rest.items)) return readHelperResources(ctx.store, rest.items, ctx.readFit);
    return readSingleResource(ctx.store, rest, ctx.readFit);
  },
};

function runResourceMutation(
  ctx: AgentActionContext,
  toolName: string,
  rawArgs: Record<string, unknown>,
  execute: () => unknown
) {
  return ctx.runMutation(toolName, rawArgs, undefined, () => execute());
}

const resourcePatchItemSchema = z.strictObject({
  kind: patchableResourceKindSchema,
  id: z.string(),
  expectedRevision: posInt.optional(),
  dryRun: z.boolean().optional(),
  changes: z.array(patchChangeSchema).min(1),
});

const resourcePatchSchema = z.strictObject({
  kind: patchableResourceKindSchema.optional(),
  id: z.string().optional(),
  expectedRevision: posInt.optional(),
  dryRun: z
    .boolean()
    .optional()
    .describe('Validate changes against the unified Work/resource schema without saving.'),
  changes: z.array(patchChangeSchema).min(1).optional(),
  items: z.array(resourcePatchItemSchema).min(1).max(64).optional(),
});

export const resourcePatchTool: SingleToolDef<typeof resourcePatchSchema> = {
  kind: 'single',
  name: 'resource_patch',
  description:
    'Atomically patch one saved resource or unified Work document (including /entities/<slug>, /relations/<id>, /voiceSeeds/<id>, /epistemics/<slug>, /openings/<id>, /documents/<id>, /views/<tag>, /images/<id>, /fonts/<id>, /audio/tracks/<id>, /presentation/css/...) or up to 64 (items[]) via JSON Pointer ops. expectedRevision is optional; dryRun validates without saving; retains up to 25 atomic body+graph undo steps.',
  schema: resourcePatchSchema,
  mcpExposed: true,
  effects: {
    readOnly: (args) =>
      args.dryRun === true ||
      (Array.isArray(args.items) &&
        args.items.length > 0 &&
        args.items.every((item) => item.dryRun === true)),
    receipt: true,
    mcp: 'full',
  },
  handler: (args, ctx, rawArgs) => {
    const isDryRun =
      args.dryRun === true ||
      (Array.isArray(args.items) &&
        args.items.length > 0 &&
        args.items.every((item) => item.dryRun === true));
    if (Array.isArray(args.items)) {
      const exec = () => patchHelperResources(ctx.store, args.items!, args.dryRun === true);
      return isDryRun ? exec() : runResourceMutation(ctx, 'resource_patch', rawArgs, exec);
    }
    const exec = () => patchSingleResource(ctx.store, args);
    return isDryRun ? exec() : runResourceMutation(ctx, 'resource_patch', rawArgs, exec);
  },
};

const RESOURCE_SAVE_ACTIONS = [
  'save',
  'clone',
  'undo',
  'checkpoint',
  'delete',
  'organize',
  'image_metadata',
  'asset_upload',
  'asset_upload_batch',
  'asset_delete',
] as const;

const imageMetadataUpdateSchema = z.strictObject({
  imageId: itemId,
  newImageId: itemId.optional().describe('Optional new slug/ID for NativeWork image rename.'),
  title: z.string().optional(),
  description: z.string().optional(),
  allowedUse: z.enum(['profile', 'inline', 'both']).optional(),
  setAsPortrait: z.boolean().optional(),
  visualAsset: openObject
    .nullable()
    .optional()
    .describe('Optional NativeWork visuals.assets[imageId] metadata object (null removes it).'),
  syncNativeName: z.boolean().optional(),
  cleanUriExt: z.boolean().optional(),
});

const assetUploadBatchItemSchema = z.strictObject({
  contentId: itemId.optional(),
  id: z.string().optional(),
  kind: resourceKindSchema.optional(),
  themeId: itemId.optional(),
  expectedRevision: nonNegInt.optional(),
  assetKind: z.enum(HELPER_ASSET_KINDS).optional(),
  themeAssetKind: z.enum(['image', 'font']).optional(),
  assetId: itemId.optional(),
  assetName: itemId.optional(),
  imageId: itemId.optional(),
  title: z.string().optional(),
  description: z.string().optional(),
  allowedUse: z.enum(['profile', 'inline', 'both']).optional(),
  base64: z.string().optional(),
  uploadId: z.string().max(64).optional(),
  filePath: z
    .string()
    .max(1024)
    .optional()
    .describe(
      'Local filesystem path inside the active ACP session airlock or brain directory (in-app ACP only; external /api/mcp must use uploadId or base64).'
    ),
  mime: z.string().max(120).optional(),
  setAsPortrait: z.boolean().optional(),
  visualAsset: openObject.nullable().optional(),
  audioKind: z.enum(['bgm', 'sfx']).optional(),
  loop: z.boolean().optional(),
  volume: z.number().min(0).max(1).optional(),
  themeLabel: z.string().max(80).optional(),
  crossfadeMs: z.int().min(0).max(10_000).optional(),
  family: z.string().max(80).optional(),
  weight: z.string().max(40).optional(),
  fontStyle: z.enum(['normal', 'italic']).optional(),
});

const resourceSaveSchema = z.strictObject({
  action: z.enum(RESOURCE_SAVE_ACTIONS),
  kind: resourceKindSchema.optional(),
  id: z.string().optional().describe('Omit when creating.'),
  sourceId: itemId.optional(),
  expectedRevision: nonNegInt.optional(),
  expectedSourceRevision: nonNegInt.optional(),
  syncNativeName: z.boolean().optional(),
  model: openObject
    .optional()
    .describe(
      'Resource body. For NativeWork (kind=content), may include unified entities/relations/voiceSeeds/epistemics and work.views in a single atomic creation/save.'
    ),
  narrativeGraph: openObject
    .optional()
    .describe(
      'Optional initial/replacement narrativeGraph ({ entities?, relations?, voiceSeeds?, epistemics? }) saved atomically with kind=content.'
    ),
  title: z.string().optional(),
  checkpointAction: z
    .enum(['create', 'list', 'restore', 'delete'])
    .optional()
    .describe('Sub-action for action="checkpoint" (defaults to "list").'),
  checkpointId: itemId.optional().describe('Checkpoint ID for action="checkpoint" restore/delete.'),
  label: z
    .string()
    .max(120)
    .optional()
    .describe('Human-readable label for action="checkpoint" create.'),
  folderAction: z
    .enum(['read', 'create-folder', 'update-folder', 'delete-folder', 'move'])
    .optional(),
  body: libraryOrganizeBodySchema.optional(),
  contentId: itemId.optional(),
  themeId: itemId
    .optional()
    .describe(
      'Target theme ID for theme-asset upload/delete, or BGM theme pool ID when assetKind=work-audio.'
    ),
  assetKind: z
    .enum(HELPER_ASSET_KINDS)
    .optional()
    .describe('work-image, work-audio, work-font, or theme-asset for asset_upload / asset_delete.'),
  themeAssetKind: z
    .enum(['image', 'font'])
    .optional()
    .describe('Asset subtype when assetKind=theme-asset (auto-detected if omitted).'),
  assetId: itemId
    .optional()
    .describe('Meaningful slug/ID for work-image, work-audio track, or work-font.'),
  assetName: itemId.optional().describe('Asset name when attaching a theme-asset to a theme.'),
  imageId: itemId.optional(),
  newImageId: itemId.optional(),
  base64: z.string().optional().describe('Base64 or data:...;base64,... payload for asset_upload.'),
  uploadId: z
    .string()
    .max(64)
    .optional()
    .describe('Staged /api/uploads ID for large binary asset_upload.'),
  filePath: z
    .string()
    .max(1024)
    .optional()
    .describe(
      'Local filesystem path inside the active ACP session airlock or brain directory (in-app ACP only; external /api/mcp must use uploadId or base64).'
    ),
  mime: z.string().max(120).optional(),
  hash: z.string().max(128).optional(),
  setAsPortrait: z.boolean().optional(),
  visualAsset: openObject.nullable().optional(),
  audioKind: z.enum(['bgm', 'sfx']).optional(),
  loop: z.boolean().optional(),
  volume: z.number().min(0).max(1).optional(),
  themeLabel: z.string().max(80).optional(),
  crossfadeMs: z.int().min(0).max(10_000).optional(),
  family: z.string().max(80).optional().describe('CSS font-family name for work-font.'),
  weight: z.string().max(40).optional(),
  fontStyle: z.enum(['normal', 'italic']).optional(),
  pruneUnused: z
    .boolean()
    .optional()
    .describe('When true on asset_delete, removes unreferenced work or theme assets.'),
  description: z.string().optional(),
  allowedUse: z.enum(['profile', 'inline', 'both']).optional(),
  cleanUriExt: z.boolean().optional(),
  updates: z.array(imageMetadataUpdateSchema).min(1).max(200).optional(),
  items: z
    .array(assetUploadBatchItemSchema)
    .min(1)
    .max(64)
    .optional()
    .describe('1..64 asset entries for action="asset_upload_batch" (committed in one revision).'),
});

export const resourceSaveTool: MultiActionToolDef<
  typeof resourceSaveSchema,
  (typeof RESOURCE_SAVE_ACTIONS)[number]
> = {
  kind: 'multi',
  name: 'resource_save',
  description:
    'Save/create (including single-call NativeWork body + narrativeGraph + custom views), clone, undo, manage named resource checkpoints (create/list/restore/delete for multi-edit rollback), delete, organize folders, upload/attach/delete/prune work & theme assets (asset_upload / asset_upload_batch via filePath, uploadId, or base64), or update image metadata.',
  schema: resourceSaveSchema,
  actionNames: RESOURCE_SAVE_ACTIONS,
  mcpExposed: true,
  actions: {
    save: {
      effects: { readOnly: false, receipt: true, mcp: 'full' },
      handler: (args, ctx, rawArgs) => {
        const rest = omitAction(args);
        return runResourceMutation(ctx, 'resource_save', rawArgs, () =>
          saveHelperResource(ctx.store, rest)
        );
      },
    },
    clone: {
      effects: { readOnly: false, receipt: true, mcp: 'full' },
      handler: (args, ctx, rawArgs) => {
        const rest = omitAction(args);
        return runResourceMutation(ctx, 'resource_save', rawArgs, () =>
          cloneHelperResource(ctx.store, rest)
        );
      },
    },
    undo: {
      effects: { readOnly: false, receipt: true, mcp: 'full' },
      handler: (args, ctx, rawArgs) => {
        const rest = omitAction(args);
        return runResourceMutation(ctx, 'resource_save', rawArgs, () =>
          undoHelperResource(ctx.store, rest)
        );
      },
    },
    checkpoint: {
      effects: {
        readOnly: (args) => args.checkpointAction === undefined || args.checkpointAction === 'list',
        receipt: (args) => args.checkpointAction !== undefined && args.checkpointAction !== 'list',
        mcp: 'full',
      },
      handler: (args, ctx, rawArgs) => {
        const rest = omitAction(args);
        if (args.checkpointAction === undefined || args.checkpointAction === 'list') {
          return checkpointHelperResource(ctx.store, rest);
        }
        return runResourceMutation(ctx, 'resource_save', rawArgs, () =>
          checkpointHelperResource(ctx.store, rest)
        );
      },
    },
    delete: {
      effects: {
        readOnly: false,
        receipt: true,
        confirm: 'delete',
        deletes: true,
        mcp: 'full',
      },
      handler: (args, ctx, rawArgs) => {
        const rest = omitAction(args);
        return runResourceMutation(ctx, 'resource_save', rawArgs, () =>
          deleteHelperResource(ctx.store, rest)
        );
      },
    },
    organize: {
      effects: {
        readOnly: (args) => args.folderAction === undefined || args.folderAction === 'read',
        receipt: (args) => args.folderAction !== undefined && args.folderAction !== 'read',
        mcp: 'full',
      },
      handler: (args, ctx, rawArgs) => {
        const { action: _action, folderAction, body, ...extra } = args;
        const extraKeys = Object.keys(extra);
        if (extraKeys.length)
          throw new HelperToolError(
            400,
            'INVALID_ARGUMENTS',
            `unknown argument ${extraKeys.join(', ')}`
          );
        const orgArgs = {
          action: folderAction ?? 'read',
          ...(body !== undefined ? { body } : {}),
        };
        if (orgArgs.action === 'read') return organizeHelperLibrary(ctx.store, orgArgs);
        return ctx.runMutation('resource_save', rawArgs, undefined, () =>
          organizeHelperLibrary(ctx.store, orgArgs)
        );
      },
    },
    image_metadata: {
      effects: { readOnly: false, receipt: true, mcp: 'full' },
      handler: (args, ctx, rawArgs) => {
        const rest = omitAction(args);
        return runResourceMutation(ctx, 'resource_save', rawArgs, () =>
          updateImageMetadata(ctx.store, rest)
        );
      },
    },
    asset_upload: {
      effects: { readOnly: false, receipt: true, mcp: 'full' },
      handler: async (args, ctx, rawArgs) => {
        const allowedRoots = ctx.mode === 'acp' ? ctx.allowedAssetFileRoots : [];
        const prepared = await prepareHelperAssetUpload(ctx.store, omitAction(args), ctx.signal, {
          allowedRoots,
        });
        ctx.signal.throwIfAborted();
        const result = runResourceMutation(ctx, 'resource_save', rawArgs, () =>
          commitHelperAssetUpload(ctx.store, prepared)
        );
        if (prepared.assetKind === 'theme-asset') {
          ctx.effects.emitEvent?.('theme.updated', { presentation: true });
        }
        return result;
      },
    },
    asset_upload_batch: {
      effects: { readOnly: false, receipt: true, mcp: 'full' },
      handler: async (args, ctx, rawArgs) => {
        const allowedRoots = ctx.mode === 'acp' ? ctx.allowedAssetFileRoots : [];
        const preparedBatch = await prepareHelperAssetUploadBatch(
          ctx.store,
          omitAction(args),
          ctx.signal,
          { allowedRoots }
        );
        ctx.signal.throwIfAborted();
        const result = runResourceMutation(ctx, 'resource_save', rawArgs, () =>
          commitHelperAssetUploadBatch(ctx.store, preparedBatch)
        );
        if (preparedBatch.hasThemeAsset) {
          ctx.effects.emitEvent?.('theme.updated', { presentation: true });
        }
        return result;
      },
    },
    asset_delete: {
      effects: {
        readOnly: false,
        receipt: true,
        confirm: 'delete',
        deletes: true,
        mcp: 'full',
      },
      handler: (args, ctx, rawArgs) => {
        const rest = omitAction(args);
        const result = runResourceMutation(ctx, 'resource_save', rawArgs, () =>
          deleteOrPruneHelperAsset(ctx.store, rest)
        );
        if (
          args.assetKind === 'theme-asset' ||
          (args.assetKind === undefined &&
            args.themeId !== undefined &&
            args.contentId === undefined)
        ) {
          ctx.effects.emitEvent?.('theme.updated', { presentation: true });
        }
        return result;
      },
    },
  },
};

const CODE_CHECK_ACTIONS = ['diagnose', 'preview'] as const;

const codeCheckSchema = z.strictObject({
  action: z.enum(CODE_CHECK_ACTIONS),
  kind: z.enum(['content', 'prompt-preset']).optional(),
  id: z.string().optional(),
  text: z
    .string()
    .optional()
    .describe(
      'Draft greeting text for Risu preview, or sample scene text for Native Work viewTag preview.'
    ),
  sections: z.array(z.enum(CODE_DIAGNOSIS_SECTIONS)).min(1).optional(),
  severity: z.enum(['error', 'warning', 'info']).optional(),
  variables: strMap.optional(),
  toggles: strMap.optional(),
  userName: z.string().optional(),
  greeting: nonNegInt.optional().describe('0-based greeting index for preview.'),
  openingId: z.string().optional().describe('Native Work opening ID for preview.'),
  viewTag: z
    .string()
    .optional()
    .describe('Native Work custom view tag for script renderView preview.'),
  offset: nonNegInt.optional(),
  limit: z.int().min(1).max(100_000).optional(),
});

function withImpliedKind(
  args: Record<string, unknown>,
  kind: 'content' | 'prompt-preset',
  action: string
): Record<string, unknown> {
  const { action: _action, kind: given, ...rest } = args;
  if (given !== undefined && given !== kind)
    throw new HelperToolError(
      400,
      'INVALID_ARGUMENTS',
      `${action} reads a ${kind}; omit kind or pass kind=${kind}`
    );
  return rest;
}

const codeReadEffects = {
  readOnly: true,
  receipt: false,
  mcp: 'read' as const,
};

export const codeCheckTool: MultiActionToolDef<
  typeof codeCheckSchema,
  (typeof CODE_CHECK_ACTIONS)[number]
> = {
  kind: 'multi',
  name: 'code_check',
  description:
    'Read-only diagnosis and live opening/view preview for Native Works, Risu cards/modules, and prompt presets.',
  schema: codeCheckSchema,
  actionNames: CODE_CHECK_ACTIONS,
  mcpExposed: true,
  actions: {
    diagnose: {
      effects: codeReadEffects,
      handler: (args, ctx) => diagnoseCode(ctx.store, omitAction(args), ctx.readFit, ctx.signal),
    },
    preview: {
      effects: codeReadEffects,
      handler: (args, ctx) =>
        previewCode(ctx.store, withImpliedKind(args, 'content', 'preview'), ctx.signal),
    },
  },
};
