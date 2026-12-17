import { z } from 'zod/v4';
import { sceneContextBody } from '#contracts/operations';
import { SOURCE_TEXT_MAX_CHARS } from '../../../core/content-limits.js';
import { applyChatBulkReplace, previewChatBulkReplaceCompact } from '../../chat/bulk-replace.js';
import { record } from '../../request-validation.js';
import { type AgentActionContext, type MultiActionToolDef } from '../agent-action-types.js';
import { nameScene, readSceneLore, updateHelperSceneContext } from '../helper-chat-state-tools.js';
import {
  appendHelperScene,
  invokeHelperSceneAction,
  invokeHelperSceneSearch,
  type HelperSceneAction,
} from '../helper-scene-tools.js';
import { hash64, itemId, nonNegInt, omitChatAndAction } from './schema-primitives.js';

const STORY_EDIT_ACTIONS = [
  'read',
  'search',
  'versions',
  'lore',
  'append',
  'patch',
  'patch_many',
  'restore',
  'title',
  'context_toggle',
  'bulk_replace_preview',
  'bulk_replace_apply',
] as const;

const storyChangeSchema = z.strictObject({
  oldText: z.string().min(1).max(SOURCE_TEXT_MAX_CHARS),
  newText: z.string().max(SOURCE_TEXT_MAX_CHARS),
  expectedCount: z.int().min(1).max(1_000_000).optional(),
});

const storyTranslationPatchSchema = z.strictObject({
  chatId: itemId.optional(),
  sourceId: itemId,
  target: z.literal('translation'),
  expectedRevision: nonNegInt.optional(),
  expectedSourceHash: hash64.optional(),
  expectedTextHash: hash64.optional(),
  text: z.string().max(SOURCE_TEXT_MAX_CHARS).optional(),
  changes: z.array(storyChangeSchema).min(1).max(100).optional(),
});

const storyPatchItemSchema = z.strictObject({
  chatId: itemId.optional(),
  sourceId: itemId,
  target: z.enum(['original', 'translation']).optional(),
  expectedRevision: nonNegInt.optional(),
  expectedSourceHash: hash64.optional(),
  expectedTextHash: hash64.optional(),
  text: z.string().max(SOURCE_TEXT_MAX_CHARS).optional(),
  changes: z.array(storyChangeSchema).min(1).max(100).optional(),
  translation: storyTranslationPatchSchema.optional(),
});

const storyEditSchema = z.strictObject({
  action: z.enum(STORY_EDIT_ACTIONS),
  chatId: itemId.optional(),
  sourceId: itemId.optional(),
  sourceIds: z.array(itemId).min(1).max(64).optional(),
  target: z
    .enum(['original', 'translation'])
    .optional()
    .describe(
      'Target representation for read/search/versions/patch/restore (also accepted as kind in bulk_replace_*).'
    ),
  expectedRevision: nonNegInt.optional(),
  expectedSourceHash: hash64.optional(),
  expectedTextHash: hash64.optional(),
  text: z.string().max(SOURCE_TEXT_MAX_CHARS).optional(),
  changes: z.array(storyChangeSchema).min(1).max(100).optional(),
  translation: storyTranslationPatchSchema.optional(),
  items: z.array(storyPatchItemSchema).min(1).max(64).optional(),
  patterns: z.array(z.string().min(1).max(256)).min(1).max(8).optional(),
  regex: z.boolean().optional(),
  includeDisabled: z.boolean().optional(),
  searchHash: hash64.optional(),
  context: z.int().min(0).max(500).optional(),
  offset: nonNegInt.optional(),
  limit: z.int().min(1).max(200_000).optional(),
  versionRevision: nonNegInt.optional(),
  title: z.string().max(200).nullable().optional().describe('null clears.'),
  expectedTitle: z.string().max(200).optional(),
  sceneEnabled: sceneContextBody.shape.sceneEnabled,
  requestEnabled: sceneContextBody.shape.requestEnabled,
  requestText: sceneContextBody.shape.requestText.describe('null reverts.'),
  find: z.string().min(1).max(500).optional().describe('Search text for bulk_replace_*.'),
  replace: z.string().max(2_000).optional().describe('Replacement text for bulk_replace_*.'),
  kind: z
    .enum(['original', 'translation'])
    .optional()
    .describe('Representation for bulk_replace_* (alias of target).'),
  caseSensitive: z.boolean().optional(),
  protectMarkup: z.boolean().optional(),
  expectedHeadRevision: itemId.nullable().optional(),
  parentRevision: itemId
    .nullable()
    .optional()
    .describe('Parent scene ID for append (defaults to current chat head; null starts from root).'),
  advanceHead: z
    .boolean()
    .optional()
    .describe('Advance chat head to the appended scene (default true).'),
  isOpening: z
    .boolean()
    .optional()
    .describe('Mark appended standalone scene as opening (default false).'),
  translationText: z
    .string()
    .max(SOURCE_TEXT_MAX_CHARS)
    .optional()
    .describe('Optional manual translation text when appending a standalone scene.'),
  targets: z
    .array(
      z.strictObject({
        sourceId: itemId,
        kind: z.enum(['original', 'translation']).optional(),
        expectedRevision: nonNegInt.optional(),
        expectedSourceHash: hash64.optional(),
        expectedTextHash: hash64.optional(),
      })
    )
    .min(1)
    .max(10_000)
    .optional(),
});

function runSceneMutation(
  action: Extract<HelperSceneAction, 'patch' | 'patch_many' | 'restore'>,
  args: z.output<typeof storyEditSchema>,
  ctx: AgentActionContext,
  rawArgs: Record<string, unknown>
) {
  const targetChat = ctx.requireChatId(args);
  const rest = omitChatAndAction(args);
  const result = ctx.runMutation('story_edit', rawArgs, targetChat, () =>
    invokeHelperSceneAction(ctx.store, targetChat, action, rest, ctx.readFit, {
      schedulePlacement: ctx.schedulePlacement,
    })
  );
  const receipt = record(result);
  if (receipt.changed) {
    const ids = Array.isArray(receipt.sourceIds) ? receipt.sourceIds : [receipt.sourceId];
    for (const sourceId of new Set(ids))
      if (typeof sourceId === 'string') ctx.effects.sceneChanged(sourceId);
  }
  return result;
}

const storyReadEffects = {
  readOnly: true,
  receipt: false,
  mcp: 'read' as const,
  chatScoped: true,
};

export const storyEditTool: MultiActionToolDef<
  typeof storyEditSchema,
  (typeof STORY_EDIT_ACTIONS)[number]
> = {
  kind: 'multi',
  name: 'story_edit',
  description:
    'Inspect, search, edit, restore, title, toggle visibility, or bulk-replace scenes and translations using editTarget CAS guards.',
  schema: storyEditSchema,
  actionNames: STORY_EDIT_ACTIONS,
  mcpExposed: true,
  actions: {
    read: {
      effects: storyReadEffects,
      handler: (args, ctx) =>
        invokeHelperSceneAction(
          ctx.store,
          ctx.requireChatId(args),
          'read',
          omitChatAndAction(args),
          ctx.readFit
        ),
    },
    search: {
      effects: storyReadEffects,
      handler: (args, ctx) =>
        invokeHelperSceneSearch(
          ctx.store,
          ctx.requireChatId(args),
          omitChatAndAction(args),
          ctx.signal
        ),
    },
    versions: {
      effects: storyReadEffects,
      handler: (args, ctx) =>
        invokeHelperSceneAction(
          ctx.store,
          ctx.requireChatId(args),
          'versions',
          omitChatAndAction(args),
          ctx.readFit
        ),
    },
    lore: {
      effects: storyReadEffects,
      handler: (args, ctx) =>
        readSceneLore(ctx.store, ctx.requireChatId(args), omitChatAndAction(args), ctx.readFit),
    },
    append: {
      effects: { readOnly: false, receipt: true, mcp: 'full', chatScoped: true },
      handler: (args, ctx, rawArgs) => {
        const targetChat = ctx.requireChatId(args);
        const result = ctx.runMutation('story_edit', rawArgs, targetChat, () =>
          appendHelperScene(ctx.store, targetChat, omitChatAndAction(args), {
            schedulePlacement: ctx.schedulePlacement,
          })
        );
        const receipt = record(result);
        if (receipt.changed) {
          ctx.effects.chatChanged(targetChat);
          if (typeof receipt.sourceId === 'string') ctx.effects.sceneChanged(receipt.sourceId);
        }
        return result;
      },
    },
    patch: {
      effects: { readOnly: false, receipt: true, mcp: 'full', chatScoped: true },
      handler: (args, ctx, rawArgs) => runSceneMutation('patch', args, ctx, rawArgs),
    },
    patch_many: {
      effects: { readOnly: false, receipt: true, mcp: 'full', chatScoped: true },
      handler: (args, ctx, rawArgs) => runSceneMutation('patch_many', args, ctx, rawArgs),
    },
    restore: {
      effects: { readOnly: false, receipt: true, mcp: 'full', chatScoped: true },
      handler: (args, ctx, rawArgs) => runSceneMutation('restore', args, ctx, rawArgs),
    },
    title: {
      effects: { readOnly: false, receipt: true, mcp: 'full', chatScoped: true },
      handler: (args, ctx, rawArgs) => {
        const targetChat = ctx.requireChatId(args);
        const result = ctx.runMutation('story_edit', rawArgs, targetChat, () =>
          nameScene(ctx.store, targetChat, omitChatAndAction(args))
        );
        if (result.changed) ctx.effects.chatChanged(targetChat);
        return result;
      },
    },
    context_toggle: {
      effects: { readOnly: false, receipt: true, mcp: 'full', chatScoped: true },
      handler: (args, ctx, rawArgs) => {
        const targetChat = ctx.requireChatId(args);
        const result = ctx.runMutation('story_edit', rawArgs, targetChat, () =>
          updateHelperSceneContext(ctx.store, targetChat, omitChatAndAction(args))
        );
        if (result.changed) {
          ctx.effects.chatChanged(targetChat);
          if (typeof result.sourceId === 'string') ctx.effects.sceneChanged(result.sourceId);
        }
        return result;
      },
    },
    bulk_replace_preview: {
      effects: storyReadEffects,
      handler: (args, ctx) => {
        const targetChat = ctx.requireChatId(args);
        const rest = omitChatAndAction(args);
        return previewChatBulkReplaceCompact(ctx.store, targetChat, {
          find: rest.find,
          replace: rest.replace ?? '',
          kind: rest.kind ?? rest.target ?? 'original',
          ...(rest.caseSensitive === undefined ? {} : { caseSensitive: rest.caseSensitive }),
          ...(rest.protectMarkup === undefined ? {} : { protectMarkup: rest.protectMarkup }),
        });
      },
    },
    bulk_replace_apply: {
      effects: { readOnly: false, receipt: true, mcp: 'full', chatScoped: true },
      handler: (args, ctx, rawArgs) => {
        const targetChat = ctx.requireChatId(args);
        const rest = omitChatAndAction(args);
        const applied = ctx.runMutation('story_edit', rawArgs, targetChat, () =>
          ctx.store.transaction(() => {
            const effectiveKind = args.kind ?? args.target ?? 'original';
            const resolvedTargets = args.targets?.map((t) => {
              const src = ctx.store.source(t.sourceId);
              const tKind = t.kind ?? effectiveKind;
              const defaultRev =
                tKind === 'original' ? (src.editRevision ?? 0) : (src.translationRevision ?? 0);
              return {
                sourceId: t.sourceId,
                kind: tKind,
                expectedRevision: t.expectedRevision ?? defaultRev,
                expectedSourceHash: t.expectedSourceHash ?? src.hash,
                ...(t.expectedTextHash !== undefined
                  ? { expectedTextHash: t.expectedTextHash }
                  : {}),
              };
            });
            const effectiveHeadRevision =
              resolvedTargets === undefined && args.expectedHeadRevision === undefined
                ? ctx.store.chat(targetChat).headRevision
                : args.expectedHeadRevision;
            return applyChatBulkReplace(ctx.store, targetChat, {
              find: rest.find,
              replace: rest.replace ?? '',
              kind: effectiveKind,
              ...(rest.caseSensitive === undefined ? {} : { caseSensitive: rest.caseSensitive }),
              ...(rest.protectMarkup === undefined ? {} : { protectMarkup: rest.protectMarkup }),
              ...(resolvedTargets !== undefined ? { targets: resolvedTargets } : {}),
              ...(effectiveHeadRevision !== undefined
                ? { expectedHeadRevision: effectiveHeadRevision }
                : {}),
            });
          })
        );
        for (const sourceId of applied.sourceIds) ctx.effects.sceneChanged(sourceId);
        if (applied.updatedCount > 0) ctx.effects.chatChanged(targetChat);
        return applied;
      },
    },
  },
};
