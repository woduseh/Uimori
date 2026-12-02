import { z } from 'zod/v4';
import { HelperToolError } from '../../app-errors.js';
import { CODE_DIAGNOSIS_SECTIONS } from '../../risu/risu-code-diagnosis.js';
import { NATIVE_RISU_REGEX_MODES } from '../../risu/risu-native-render.js';
import type {
  AgentActionContext,
  MultiActionToolDef,
  SingleToolDef,
} from '../agent-action-types.js';
import {
  checkCbs,
  codeReferences,
  diagnoseCode,
  previewCode,
  traceCodeRegex,
} from '../helper-code-tools.js';
import { listHelperImages, readHelperImage } from '../helper-image-tools.js';
import { helperResourceBatchItems, patchHelperResources } from '../helper-resource-batch.js';
import { readHelperEditor } from '../helper-resource-editing.js';
import { readHelperResources, validateHelperPreset } from '../helper-resource-inspection.js';
import {
  applyHelperResourceMutation,
  type ResourceMutationSpec,
} from '../helper-resource-mutation.js';
import {
  cloneHelperResource,
  cloneResourceTarget,
  deleteHelperResource,
  illustrationPresetGuide,
  imageMetadataTarget,
  listIllustrationPresets,
  listThemes,
  patchSingleResource,
  readSingleResource,
  resourceMutationTarget,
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
  fields: z.array(z.string()).max(50).optional(),
  offset: nonNegInt.optional(),
  limit: z.int().min(1).max(50).optional(),
  textOffset: nonNegInt.optional(),
  textLimit: z.int().min(1).max(64_000).optional(),
  includeBodies: z.boolean().optional(),
});

const resourceReadSchema = z.strictObject({
  source: z
    .enum(['saved', 'editor'])
    .optional()
    .describe('saved (default) or open unsaved editor draft (in-app only).'),
  kind: z
    .enum(['content', 'prompt-preset', 'prompt-workspace', 'theme', 'illustration-preset', 'image'])
    .optional(),
  action: z
    .enum(['read', 'list', 'guide'])
    .optional()
    .describe('read (default), list (image/theme/illustration-preset), or guide.'),
  id: z.string().optional().describe('Resource ID ("current" for prompt-workspace).'),
  contentId: itemId.optional().describe('For kind=image.'),
  imageId: itemId.optional().describe('For kind=image action=read.'),
  query: z.string().max(200).optional().describe('Search filter for kind=image action=list.'),
  mode: z.enum(['full', 'thumbnail']).optional().describe('Image read mode for kind=image.'),
  version: z.enum(['current', 'previous']).optional(),
  path: z.string().optional().describe('JSON Pointer.'),
  paths: z.array(z.string().max(1024)).min(1).max(16).optional().describe('1–16 JSON Pointers.'),
  fields: z.array(z.string()).max(50).optional(),
  offset: nonNegInt.optional(),
  limit: z.int().min(1).max(50).optional(),
  textOffset: nonNegInt.optional(),
  textLimit: z.int().min(1).max(64_000).optional(),
  includeBodies: z.boolean().optional(),
  items: z.array(resourceReadItemSchema).min(1).max(16).optional().describe('Batch read (1–16).'),
});

export const resourceReadTool: SingleToolDef<typeof resourceReadSchema> = {
  kind: 'single',
  name: 'resource_read',
  description:
    'Read saved library items, content images (kind=image), theme/illustration-preset lists or guides (action=list|guide), or the open unsaved editor draft (source=editor, in-app). Pass kind+id for an overview, path/paths for JSON Pointer fields, or items[] for batch reads.',
  schema: resourceReadSchema,
  mcpExposed: true,
  mcpReadBudgetNote: true,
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
    reviewAllowed: true,
    returnsImage: (args) => args.kind === 'image' && args.action !== 'list',
  },
  handler: async (args, ctx) => {
    const { source, action: readAction, ...rest } = args;
    if (source === 'editor') {
      if (ctx.mode !== 'helper') {
        throw new HelperToolError(
          400,
          'DATA_SCOPE_INVALID',
          'Over MCP only saved library resources are available.'
        );
      }
      return readHelperEditor(ctx.task.snapshot.editor, rest, ctx.readFit);
    }
    if (rest.kind === 'image') {
      const { kind: _kind, ...imageArgs } = rest;
      if (readAction === 'list') return listHelperImages(ctx.store, imageArgs);
      ctx.assertImageInputSupported();
      const read = await readHelperImage(ctx.store, imageArgs, ctx.signal);
      return ctx.deliverImage(read);
    }
    if (readAction === 'list' || readAction === 'guide') {
      if (rest.kind === 'theme')
        return readAction === 'list' ? listThemes(ctx.store) : themeGuide();
      if (rest.kind === 'illustration-preset')
        return readAction === 'list'
          ? listIllustrationPresets(ctx.store)
          : illustrationPresetGuide();
      throw new HelperToolError(
        400,
        'INVALID_ARGUMENTS',
        'list/guide requires theme or illustration-preset'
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
  spec: ResourceMutationSpec,
  execute: () => unknown
) {
  return ctx.runMutation(toolName, rawArgs, undefined, () =>
    ctx.mode === 'helper'
      ? applyHelperResourceMutation(
          ctx.store,
          ctx.workspace,
          ctx.task,
          ctx.receiptId,
          spec,
          execute
        )
      : execute()
  );
}

const resourcePatchItemSchema = z.strictObject({
  kind: patchableResourceKindSchema,
  id: z.string(),
  expectedRevision: posInt,
  changes: z.array(patchChangeSchema).min(1),
});

const resourcePatchSchema = z.strictObject({
  kind: patchableResourceKindSchema.optional(),
  id: z.string().optional(),
  expectedRevision: posInt.optional(),
  changes: z.array(patchChangeSchema).min(1).optional(),
  items: z.array(resourcePatchItemSchema).min(1).max(16).optional().describe('Batch patch (1–16).'),
});

export const resourcePatchTool: SingleToolDef<typeof resourcePatchSchema> = {
  kind: 'single',
  name: 'resource_patch',
  description:
    'Atomically patch one saved resource (kind, id, expectedRevision, changes[]) or up to 16 (items[]) via JSON Pointer ops. Retains up to 25 undo steps.',
  schema: resourcePatchSchema,
  mcpExposed: true,
  effects: {
    readOnly: false,
    receipt: true,
    mcp: 'full',
  },
  handler: (args, ctx, rawArgs) => {
    if (Array.isArray(args.items)) {
      return runResourceMutation(
        ctx,
        'resource_patch',
        rawArgs,
        {
          operation: 'resource.patchMany',
          targets: helperResourceBatchItems(args.items),
          isBatch: true,
        },
        () => patchHelperResources(ctx.store, args.items)
      );
    }
    const target = resourceMutationTarget(args);
    return runResourceMutation(
      ctx,
      'resource_patch',
      rawArgs,
      {
        operation: 'resource.patch',
        targets: target ? [target] : [],
      },
      () => patchSingleResource(ctx.store, args)
    );
  },
};

const RESOURCE_SAVE_ACTIONS = [
  'save',
  'clone',
  'undo',
  'delete',
  'organize',
  'image_metadata',
] as const;

const resourceSaveSchema = z.strictObject({
  action: z.enum(RESOURCE_SAVE_ACTIONS),
  kind: resourceKindSchema.optional(),
  id: z.string().optional().describe('Omit when creating.'),
  sourceId: itemId.optional().describe('Source resource ID for clone.'),
  expectedRevision: nonNegInt.optional(),
  expectedSourceRevision: nonNegInt.optional().describe('Source revision for clone.'),
  syncNativeName: z.boolean().optional().describe('Sync native preset name on clone.'),
  model: openObject.optional().describe('Full resource model for save.'),
  title: z.string().optional().describe('For clone or image_metadata.'),
  folderAction: z
    .enum(['read', 'create-folder', 'update-folder', 'delete-folder', 'move'])
    .optional()
    .describe('For organize (default read).'),
  body: libraryOrganizeBodySchema.optional(),
  contentId: itemId.optional().describe('For image_metadata.'),
  imageId: itemId.optional().describe('For image_metadata.'),
  description: z.string().optional().describe('For image_metadata.'),
});

export const resourceSaveTool: MultiActionToolDef<
  typeof resourceSaveSchema,
  (typeof RESOURCE_SAVE_ACTIONS)[number]
> = {
  kind: 'multi',
  name: 'resource_save',
  description:
    'Save/create, clone, undo, delete, organize library folders (folderAction), or update image metadata, using expectedRevision CAS.',
  schema: resourceSaveSchema,
  actionNames: RESOURCE_SAVE_ACTIONS,
  mcpExposed: true,
  actions: {
    save: {
      effects: { readOnly: false, receipt: true, mcp: 'full' },
      handler: (args, ctx, rawArgs) => {
        const rest = omitAction(args);
        const target = resourceMutationTarget(rest);
        return runResourceMutation(
          ctx,
          'resource_save',
          rawArgs,
          { operation: 'resource.save', targets: target ? [target] : [], isCreate: true },
          () => saveHelperResource(ctx.store, rest)
        );
      },
    },
    clone: {
      effects: { readOnly: false, receipt: true, mcp: 'full' },
      handler: (args, ctx, rawArgs) => {
        const rest = omitAction(args);
        const target = cloneResourceTarget(rest);
        return runResourceMutation(
          ctx,
          'resource_save',
          rawArgs,
          { operation: 'resource.clone', targets: target ? [target] : [], isCreate: true },
          () => cloneHelperResource(ctx.store, rest)
        );
      },
    },
    undo: {
      effects: { readOnly: false, receipt: true, mcp: 'full' },
      handler: (args, ctx, rawArgs) => {
        const rest = omitAction(args);
        const target = resourceMutationTarget(rest);
        return runResourceMutation(
          ctx,
          'resource_save',
          rawArgs,
          { operation: 'resource.undo', targets: target ? [target] : [] },
          () => undoHelperResource(ctx.store, rest)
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
        const target = resourceMutationTarget(rest);
        return runResourceMutation(
          ctx,
          'resource_save',
          rawArgs,
          { operation: 'resource.delete', targets: target ? [target] : [], isDelete: true },
          () => deleteHelperResource(ctx.store, rest)
        );
      },
    },
    organize: {
      effects: {
        readOnly: (args) => args.folderAction === undefined || args.folderAction === 'read',
        receipt: (args) => args.folderAction !== undefined && args.folderAction !== 'read',
        confirm: (args) => (args.folderAction === 'delete-folder' ? 'delete' : false),
        deletes: (args) => args.folderAction === 'delete-folder',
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
        const target = imageMetadataTarget(rest);
        return runResourceMutation(
          ctx,
          'resource_save',
          rawArgs,
          { operation: 'image.update-metadata', targets: target ? [target] : [] },
          () => updateImageMetadata(ctx.store, rest)
        );
      },
    },
  },
};

const CODE_CHECK_ACTIONS = [
  'diagnose',
  'cbs',
  'references',
  'regex',
  'preview',
  'preset_validate',
] as const;

const codeCheckSchema = z.strictObject({
  action: z.enum(CODE_CHECK_ACTIONS),
  kind: z.enum(['content', 'prompt-preset']).optional(),
  id: z.string().optional(),
  path: z.string().optional().describe('JSON Pointer to one CBS field.'),
  text: z.string().optional().describe('Inline CBS/regex sample.'),
  sections: z.array(z.enum(CODE_DIAGNOSIS_SECTIONS)).min(1).optional(),
  severity: z.enum(['error', 'warning', 'info']).optional(),
  name: z.string().optional().describe('Variable/toggle filter for references.'),
  scope: z.enum(['chat', 'temp', 'global']).optional(),
  stage: z.enum(NATIVE_RISU_REGEX_MODES).optional().describe('Regex pipeline stage.'),
  variables: strMap.optional(),
  toggles: strMap.optional(),
  userName: z.string().optional(),
  greeting: nonNegInt.optional().describe('0-based greeting index for preview.'),
  offset: nonNegInt.optional(),
  limit: z.int().min(1).max(20_000).optional(),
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
  reviewAllowed: true,
};

export const codeCheckTool: MultiActionToolDef<
  typeof codeCheckSchema,
  (typeof CODE_CHECK_ACTIONS)[number]
> = {
  kind: 'multi',
  name: 'code_check',
  description:
    'Read-only analysis of Risu CBS, Lua, triggers, regex, toggles, first-message preview, and prompt presets.',
  schema: codeCheckSchema,
  actionNames: CODE_CHECK_ACTIONS,
  mcpExposed: true,
  mcpReadBudgetNote: true,
  actions: {
    diagnose: {
      effects: codeReadEffects,
      handler: (args, ctx) => diagnoseCode(ctx.store, omitAction(args), ctx.readFit, ctx.signal),
    },
    cbs: {
      effects: codeReadEffects,
      handler: (args, ctx) => checkCbs(ctx.store, omitAction(args), ctx.readFit),
    },
    references: {
      effects: codeReadEffects,
      handler: (args, ctx) => codeReferences(ctx.store, omitAction(args), ctx.readFit),
    },
    regex: {
      effects: codeReadEffects,
      handler: (args, ctx) => traceCodeRegex(ctx.store, omitAction(args), ctx.readFit, ctx.signal),
    },
    preview: {
      effects: codeReadEffects,
      handler: (args, ctx) =>
        previewCode(ctx.store, withImpliedKind(args, 'content', 'preview'), ctx.signal),
    },
    preset_validate: {
      effects: codeReadEffects,
      handler: (args, ctx) =>
        validateHelperPreset(
          ctx.store,
          withImpliedKind(args, 'prompt-preset', 'preset_validate'),
          ctx.readFit
        ),
    },
  },
};
