import { z } from 'zod/v4';
import { sceneContextBody } from '#contracts/operations';
import { SOURCE_TEXT_MAX_CHARS } from '../../../core/content-limits.js';
import { applyChatBulkReplace, previewChatBulkReplaceCompact } from '../../chat/bulk-replace.js';
import {
  adoptSceneTake,
  compareSceneTakes,
  deleteHelperScenes,
  inspectSceneBranchTree,
  rewindSceneBranch,
  switchSceneBranch,
} from '../../chat/scene-branch-ops.js';
import {
  appendManyHelperScenes,
  insertScenesBetween,
  mergeHelperScenes,
  splitHelperScene,
} from '../../chat/scene-manuscript-ops.js';
import { record } from '../../request-validation.js';
import { runPostCommitWorkScript } from '../../work-scripts/work-script-turn-runner.js';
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
  'append_many',
  'patch',
  'patch_many',
  'restore',
  'title',
  'context_toggle',
  'bulk_replace_preview',
  'bulk_replace_apply',
  'branch_tree',
  'branch_switch',
  'rewind',
  'insert_between',
  'split',
  'merge',
  'takes',
  'take_adopt',
  'delete',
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

const newSceneSpecSchema = z.strictObject({
  text: z.string().min(1).max(SOURCE_TEXT_MAX_CHARS),
  requestText: z.string().max(SOURCE_TEXT_MAX_CHARS).nullable().optional(),
  title: z.string().max(200).nullable().optional(),
  translationText: z.string().max(SOURCE_TEXT_MAX_CHARS).optional(),
  isOpening: z.boolean().optional(),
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
  patterns: z.array(z.string().min(1).max(256)).min(1).max(32).optional(),
  regex: z.boolean().optional(),
  includeDisabled: z.boolean().optional(),
  includeBranches: z
    .boolean()
    .optional()
    .describe('Search across all branches in the chat DAG (default false = active branch only).'),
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
    .describe(
      'Parent scene ID for append / append_many / insert_between / takes (null targets root).'
    ),
  advanceHead: z
    .boolean()
    .optional()
    .describe('Advance chat head to the appended scene(s) (default true).'),
  isOpening: z
    .boolean()
    .optional()
    .describe('Mark appended standalone scene as opening (default false).'),
  translationText: z
    .string()
    .max(SOURCE_TEXT_MAX_CHARS)
    .optional()
    .describe('Optional manual translation text when appending or merging scenes.'),
  scenes: z
    .array(newSceneSpecSchema)
    .min(1)
    .max(128)
    .optional()
    .describe('Sequential scene items for append_many (up to 128) or insert_between (up to 64).'),
  parts: z
    .array(newSceneSpecSchema)
    .min(2)
    .max(16)
    .optional()
    .describe('Sequential scene segments for action=split (2 to 16 parts).'),
  moveLedgerToLastPart: z
    .boolean()
    .optional()
    .describe('Move post-scene ledger events to the final part on action=split (default true).'),
  separator: z
    .string()
    .max(200)
    .optional()
    .describe('Join separator for action=merge when custom text is omitted (default "\\n\\n").'),
  beforeSourceId: itemId
    .optional()
    .describe('Existing child scene ID before which action=insert_between inserts new scene(s).'),
  rootSourceId: itemId
    .nullable()
    .optional()
    .describe('Optional subtree root scene ID for action=branch_tree.'),
  includePreviews: z
    .boolean()
    .optional()
    .describe('Include scene text/request previews in action=branch_tree (default true).'),
  includeFullText: z
    .boolean()
    .optional()
    .describe('Include full take prose within read budget in action=takes (default false).'),
  targetSourceId: itemId
    .optional()
    .describe('Target branch scene ID for action=branch_switch or take_adopt.'),
  toSourceId: itemId
    .nullable()
    .optional()
    .describe('Target ancestor scene ID (or null for root) for action=rewind.'),
  toLeaf: z
    .boolean()
    .optional()
    .describe(
      'Follow the target scene down to its latest branch leaf (default false for branch_switch, true for take_adopt).'
    ),
  scope: z
    .enum(['only', 'following'])
    .optional()
    .describe(
      'Deletion scope for action=delete (default "only" relinks children; "following" removes subtree).'
    ),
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

async function runSceneMutation(
  action: Extract<HelperSceneAction, 'patch' | 'patch_many' | 'restore'>,
  args: z.output<typeof storyEditSchema>,
  ctx: AgentActionContext,
  rawArgs: Record<string, unknown>
) {
  const targetChat = ctx.requireChatId(args);
  const rest = omitChatAndAction(args);
  const originals = new Map<string, string>();
  const result = ctx.runMutation('story_edit', rawArgs, targetChat, () =>
    invokeHelperSceneAction(ctx.store, targetChat, action, rest, ctx.readFit, {
      schedulePlacement: ctx.schedulePlacement,
      onOriginalEdit: (id, hash) => originals.set(id, hash),
    })
  );
  const receipt = record(result);
  if (receipt.changed) {
    const ids = Array.isArray(receipt.sourceIds) ? receipt.sourceIds : [receipt.sourceId];
    for (const sourceId of new Set(ids))
      if (typeof sourceId === 'string') ctx.effects.sceneChanged(sourceId);
  }
  // Only replay after the whole edit transaction commits. A free editing tool must
  // never turn into an implicit paid generation, even for works with aux enabled.
  for (const [sourceId, hash] of originals) {
    await runPostCommitWorkScript(ctx.store, {
      chatId: targetChat,
      sourceId,
      trigger: 'edit',
      editedHash: hash,
      allowAux: false,
      publish: ctx.effects.chatChanged,
    });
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
    'Inspect, search, edit, restore, title, toggle context, bulk-replace, or manage the scene DAG (branch_tree, branch_switch, rewind, append, append_many, insert_between, split, merge, takes, take_adopt, delete) across all branches.',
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
    append_many: {
      effects: { readOnly: false, receipt: true, mcp: 'full', chatScoped: true },
      handler: (args, ctx, rawArgs) => {
        const targetChat = ctx.requireChatId(args);
        const result = ctx.runMutation('story_edit', rawArgs, targetChat, () =>
          appendManyHelperScenes(ctx.store, targetChat, omitChatAndAction(args), {
            schedulePlacement: ctx.schedulePlacement,
          })
        );
        if (result.changed) {
          ctx.effects.chatChanged(targetChat);
          for (const sourceId of result.sourceIds) ctx.effects.sceneChanged(sourceId);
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
    branch_tree: {
      effects: storyReadEffects,
      handler: (args, ctx) =>
        ctx.store.readTransaction(() =>
          inspectSceneBranchTree(ctx.store, ctx.requireChatId(args), omitChatAndAction(args))
        ),
    },
    branch_switch: {
      effects: { readOnly: false, receipt: true, mcp: 'full', chatScoped: true },
      handler: (args, ctx, rawArgs) => {
        const targetChat = ctx.requireChatId(args);
        const result = ctx.runMutation('story_edit', rawArgs, targetChat, () =>
          switchSceneBranch(ctx.store, targetChat, omitChatAndAction(args))
        );
        if (result.changed) ctx.effects.chatChanged(targetChat);
        return result;
      },
    },
    rewind: {
      effects: { readOnly: false, receipt: true, mcp: 'full', chatScoped: true },
      handler: (args, ctx, rawArgs) => {
        const targetChat = ctx.requireChatId(args);
        const result = ctx.runMutation('story_edit', rawArgs, targetChat, () =>
          rewindSceneBranch(ctx.store, targetChat, omitChatAndAction(args))
        );
        if (result.changed) ctx.effects.chatChanged(targetChat);
        return result;
      },
    },
    insert_between: {
      effects: { readOnly: false, receipt: true, mcp: 'full', chatScoped: true },
      handler: (args, ctx, rawArgs) => {
        const targetChat = ctx.requireChatId(args);
        const result = ctx.runMutation('story_edit', rawArgs, targetChat, () =>
          insertScenesBetween(ctx.store, targetChat, omitChatAndAction(args), {
            schedulePlacement: ctx.schedulePlacement,
          })
        );
        if (result.changed) {
          ctx.effects.chatChanged(targetChat);
          for (const sourceId of result.sourceIds) ctx.effects.sceneChanged(sourceId);
        }
        return result;
      },
    },
    split: {
      effects: { readOnly: false, receipt: true, mcp: 'full', chatScoped: true },
      handler: (args, ctx, rawArgs) => {
        const targetChat = ctx.requireChatId(args);
        const result = ctx.runMutation('story_edit', rawArgs, targetChat, () =>
          splitHelperScene(ctx.store, targetChat, omitChatAndAction(args), {
            schedulePlacement: ctx.schedulePlacement,
          })
        );
        if (result.changed) {
          ctx.effects.chatChanged(targetChat);
          for (const sourceId of result.sourceIds) ctx.effects.sceneChanged(sourceId);
        }
        return result;
      },
    },
    merge: {
      effects: {
        readOnly: false,
        receipt: true,
        mcp: 'full',
        chatScoped: true,
        deletes: true,
        confirm: 'delete',
      },
      handler: (args, ctx, rawArgs) => {
        const targetChat = ctx.requireChatId(args);
        const result = ctx.runMutation('story_edit', rawArgs, targetChat, () =>
          mergeHelperScenes(ctx.store, targetChat, omitChatAndAction(args), {
            schedulePlacement: ctx.schedulePlacement,
          })
        );
        if (result.changed) {
          ctx.effects.chatChanged(targetChat);
          ctx.effects.sceneChanged(result.mergedIntoSourceId);
        }
        return result;
      },
    },
    takes: {
      effects: storyReadEffects,
      handler: (args, ctx) =>
        ctx.store.readTransaction(() =>
          compareSceneTakes(
            ctx.store,
            ctx.requireChatId(args),
            omitChatAndAction(args),
            ctx.readFit
          )
        ),
    },
    take_adopt: {
      effects: { readOnly: false, receipt: true, mcp: 'full', chatScoped: true },
      handler: (args, ctx, rawArgs) => {
        const targetChat = ctx.requireChatId(args);
        const result = ctx.runMutation('story_edit', rawArgs, targetChat, () =>
          adoptSceneTake(ctx.store, targetChat, omitChatAndAction(args))
        );
        if (result.changed) ctx.effects.chatChanged(targetChat);
        return result;
      },
    },
    delete: {
      effects: {
        readOnly: false,
        receipt: true,
        mcp: 'full',
        chatScoped: true,
        deletes: true,
        confirm: 'delete',
      },
      handler: (args, ctx, rawArgs) => {
        const targetChat = ctx.requireChatId(args);
        const result = ctx.runMutation('story_edit', rawArgs, targetChat, () =>
          deleteHelperScenes(ctx.store, targetChat, omitChatAndAction(args))
        );
        if (result.changed) {
          ctx.effects.chatChanged(targetChat);
        }
        return result;
      },
    },
  },
};
