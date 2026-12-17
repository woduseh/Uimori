import { z } from 'zod/v4';
import { ACP_SELECTION_PAGE_CHARS } from '../../../core/acp.js';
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
import { patchHelperResources } from '../helper-resource-batch.js';
import { readHelperEditor, readHelperTextPage } from '../helper-resource-editing.js';
import { readHelperResources, validateHelperPreset } from '../helper-resource-inspection.js';
import {
  cloneHelperResource,
  deleteHelperResource,
  illustrationPresetGuide,
  listContents,
  listIllustrationPresets,
  listPromptPresets,
  listThemes,
  patchSingleResource,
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
    returnsImage: (args) => args.kind === 'image' && args.action !== 'list',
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
      ctx.assertImageInputSupported();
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
    'Atomically patch one saved resource or unified Work document (including /entities/<slug>, /relations/<id>, /voiceSeeds/<id>, /epistemics/<slug>, /openings/<id>, /documents/<id>) or up to 64 (items[]) via JSON Pointer ops. expectedRevision is optional; dryRun validates without saving; retains up to 25 atomic body+graph undo steps.',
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
  'delete',
  'organize',
  'image_metadata',
] as const;

const imageMetadataUpdateSchema = z.strictObject({
  imageId: itemId,
  title: z.string().optional(),
  description: z.string().optional(),
  allowedUse: z.enum(['profile', 'inline', 'both']).optional(),
  syncNativeName: z.boolean().optional(),
  cleanUriExt: z.boolean().optional(),
});

const resourceSaveSchema = z.strictObject({
  action: z.enum(RESOURCE_SAVE_ACTIONS),
  kind: resourceKindSchema.optional(),
  id: z.string().optional().describe('Omit when creating.'),
  sourceId: itemId.optional(),
  expectedRevision: nonNegInt.optional(),
  expectedSourceRevision: nonNegInt.optional(),
  syncNativeName: z.boolean().optional(),
  model: openObject.optional(),
  title: z.string().optional(),
  folderAction: z
    .enum(['read', 'create-folder', 'update-folder', 'delete-folder', 'move'])
    .optional(),
  body: libraryOrganizeBodySchema.optional(),
  contentId: itemId.optional(),
  imageId: itemId.optional(),
  description: z.string().optional(),
  allowedUse: z.enum(['profile', 'inline', 'both']).optional(),
  cleanUriExt: z.boolean().optional(),
  updates: z.array(imageMetadataUpdateSchema).min(1).max(200).optional(),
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
    'Read-only analysis of Risu CBS, Lua, triggers, regex, toggles, first-message preview, and prompt presets.',
  schema: codeCheckSchema,
  actionNames: CODE_CHECK_ACTIONS,
  mcpExposed: true,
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
