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
  kind: resourceKindSchema.describe('Resource kind.'),
  id: z.string().describe('Resource ID (or "current" for prompt-workspace).'),
  version: z.enum(['current', 'previous']).optional().describe('Saved version to read.'),
  path: z.string().optional().describe('JSON Pointer path to inspect.'),
  fields: z.array(z.string()).max(50).optional().describe('Field names to include.'),
  offset: nonNegInt.optional().describe('Collection item offset.'),
  limit: z.int().min(1).max(50).optional().describe('Max items per page (1-50).'),
  textOffset: nonNegInt.optional().describe('UTF-16 offset into a text field.'),
  textLimit: z.int().min(1).max(10_000).optional().describe('UTF-16 chars per text page.'),
  includeBodies: z.boolean().optional().describe('Include full text bodies in overview.'),
});

const resourceReadSchema = z.strictObject({
  source: z
    .enum(['saved', 'editor'])
    .optional()
    .describe('Read saved library data (default) or the open unsaved editor draft (in-app only).'),
  kind: z
    .enum(['content', 'prompt-preset', 'prompt-workspace', 'theme', 'illustration-preset', 'image'])
    .optional()
    .describe('Resource kind to read or list.'),
  action: z
    .enum(['read', 'list', 'guide'])
    .optional()
    .describe('read (default), list (images/themes/illustration-presets), or guide.'),
  id: z.string().optional().describe('Resource ID.'),
  contentId: itemId.optional().describe('Content ID when kind=image.'),
  imageId: itemId.optional().describe('Image ID when kind=image action=read.'),
  version: z.enum(['current', 'previous']).optional().describe('Saved version to inspect.'),
  path: z.string().optional().describe('Single JSON Pointer path.'),
  paths: z
    .array(z.string().max(1024))
    .min(1)
    .max(16)
    .optional()
    .describe('Multiple JSON Pointer paths (1-16).'),
  fields: z.array(z.string()).max(50).optional().describe('Field filter list.'),
  offset: nonNegInt.optional().describe('Item offset.'),
  limit: z.int().min(1).max(50).optional().describe('Max items per page (1-50).'),
  textOffset: nonNegInt.optional().describe('UTF-16 text offset.'),
  textLimit: z.int().min(1).max(10_000).optional().describe('UTF-16 text page limit.'),
  includeBodies: z.boolean().optional().describe('Include inline bodies in overview.'),
  items: z
    .array(resourceReadItemSchema)
    .min(1)
    .max(16)
    .optional()
    .describe('Batch read up to 16 resources.'),
});

export const resourceReadTool: SingleToolDef<typeof resourceReadSchema> = {
  kind: 'single',
  name: 'resource_read',
  description:
    'Read a saved library item (content, prompt-preset, prompt-workspace, theme, illustration-preset), saved content images (kind=image, action=list|read), theme/illustration-preset lists or guides (action=list|guide), or the open unsaved editor draft (source=editor, in-app only). Pass kind+id for an overview, path/paths for JSON Pointer fields, or items[] to read up to 16 resources at once.',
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
  kind: patchableResourceKindSchema.optional().describe('Resource kind to patch.'),
  id: z.string().optional().describe('Resource ID to patch.'),
  expectedRevision: posInt.optional().describe('CAS revision from latest read.'),
  changes: z.array(patchChangeSchema).min(1).optional().describe('Atomic JSON Pointer changes.'),
  items: z
    .array(resourcePatchItemSchema)
    .min(1)
    .max(16)
    .optional()
    .describe('Atomic multi-resource patch batch (1-16 items).'),
});

export const resourcePatchTool: SingleToolDef<typeof resourcePatchSchema> = {
  kind: 'single',
  name: 'resource_patch',
  description:
    'Atomically patch one saved resource (kind, id, expectedRevision, changes[]) or up to 16 resources (items[]) using JSON Pointer ops (set, replaceText, insert, remove, move). Stale revisions fail with REVISION_CONFLICT. One-step undo is kept per resource.',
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
  action: z
    .enum(RESOURCE_SAVE_ACTIONS)
    .describe('save, clone, undo, delete, organize, or image_metadata.'),
  kind: resourceKindSchema.optional().describe('Resource kind.'),
  id: z.string().optional().describe('Resource ID (omit when creating).'),
  expectedRevision: nonNegInt.optional().describe('CAS revision for update/undo/delete.'),
  model: openObject.optional().describe('Complete editable resource model for save.'),
  title: z.string().optional().describe('New title for clone or image_metadata.'),
  folderAction: z
    .enum(['read', 'create-folder', 'update-folder', 'delete-folder', 'move'])
    .optional()
    .describe('Sub-action when action=organize (default read).'),
  body: libraryOrganizeBodySchema.optional().describe('Folder mutation body for organize.'),
  contentId: itemId.optional().describe('Content ID for image_metadata.'),
  imageId: itemId.optional().describe('Image ID for image_metadata.'),
  description: z.string().optional().describe('Image description for image_metadata.'),
});

export const resourceSaveTool: MultiActionToolDef<
  typeof resourceSaveSchema,
  (typeof RESOURCE_SAVE_ACTIONS)[number]
> = {
  kind: 'multi',
  name: 'resource_save',
  description:
    'Create/overwrite (save), clone, undo one step, permanently delete, organize library folders (organize with folderAction=read|create-folder|update-folder|delete-folder|move), or update content image metadata (image_metadata). Uses expectedRevision CAS.',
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
  action: z
    .enum(CODE_CHECK_ACTIONS)
    .describe('diagnose, cbs, references, regex, preview, or preset_validate.'),
  kind: z.enum(['content', 'prompt-preset']).optional().describe('Target resource kind.'),
  id: z.string().optional().describe('Target resource ID.'),
  path: z.string().optional().describe('JSON Pointer path to a single CBS field.'),
  text: z.string().optional().describe('Inline CBS/regex sample or replacement text.'),
  sections: z
    .array(z.enum(CODE_DIAGNOSIS_SECTIONS))
    .min(1)
    .optional()
    .describe('Diagnosis sections to run.'),
  severity: z
    .enum(['error', 'warning', 'info'])
    .optional()
    .describe('Minimum finding severity filter.'),
  name: z.string().optional().describe('Variable or toggle name filter for references.'),
  scope: z.enum(['chat', 'temp', 'global']).optional().describe('Variable scope filter.'),
  stage: z
    .enum(NATIVE_RISU_REGEX_MODES)
    .optional()
    .describe('Regex pipeline stage (editinput|editoutput|editprocess|editdisplay).'),
  variables: strMap.optional().describe('Variable values for regex/preview.'),
  toggles: strMap.optional().describe('Toggle values for regex/preview.'),
  userName: z.string().optional().describe('User display name for regex/preview.'),
  greeting: nonNegInt.optional().describe('Zero-based greeting index for preview.'),
  offset: nonNegInt.optional().describe('Result or text offset.'),
  limit: z.int().min(1).max(20_000).optional().describe('Max items or UTF-16 chars (1-20000).'),
});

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
    'Analyze Risu CBS, Lua, triggers, regex, toggles, and prompt presets without modifying data. Actions: diagnose (all sections), cbs (single text or field), references (variable/toggle cross-refs), regex (trace scripts at editinput|editoutput|editprocess|editdisplay), preview (render bot first message), preset_validate (toggle diagnostics).',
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
      handler: (args, ctx) => previewCode(ctx.store, omitAction(args), ctx.signal),
    },
    preset_validate: {
      effects: codeReadEffects,
      handler: (args, ctx) => validateHelperPreset(ctx.store, omitAction(args), ctx.readFit),
    },
  },
};
