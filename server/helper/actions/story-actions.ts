import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod/v4';
import { applyOutlineBody } from '#contracts/operations';
import { REQUEST_TEXT_MAX_CHARS, SOURCE_TEXT_MAX_CHARS } from '../../../core/content-limits.js';
import { HelperToolError } from '../../app-errors.js';
import { applyChatBulkReplace, previewChatBulkReplaceCompact } from '../../chat/bulk-replace.js';
import {
  SCENE_MEMO_MAX_CHARS,
  sceneMemo,
  sceneMemos,
  setSceneMemo,
} from '../../chat/scene-memos.js';
import { parseInput } from '../../endpoint.js';
import { record } from '../../request-validation.js';
import { readHelperOutline } from '../../story/outline-read.js';
import { applyOutlineBatch } from '../../story/outline-routes.js';
import { type AgentActionContext, type MultiActionToolDef } from '../agent-action-types.js';
import { nameScene, readSceneLore, updateHelperSceneContext } from '../helper-chat-state-tools.js';
import {
  helperSceneResultTargets,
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
  'patch',
  'patch_many',
  'restore',
  'title',
  'context_toggle',
  'memo_read',
  'memo_write',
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
  expectedTextHash: hash64,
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
  target: z.enum(['original', 'translation']).optional(),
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
  sceneEnabled: z.boolean().optional(),
  requestEnabled: z.boolean().optional(),
  requestText: z
    .string()
    .max(REQUEST_TEXT_MAX_CHARS)
    .nullable()
    .optional()
    .describe('null reverts.'),
  memo: z.string().max(SCENE_MEMO_MAX_CHARS).optional().describe('Empty clears.'),
  expectedMemo: z.string().max(SCENE_MEMO_MAX_CHARS).optional(),
  find: z.string().min(1).max(500).optional(),
  replace: z.string().max(2_000).optional(),
  kind: z.enum(['original', 'translation']).optional(),
  caseSensitive: z.boolean().optional(),
  protectMarkup: z.boolean().optional(),
  expectedHeadRevision: itemId.nullable().optional(),
  targets: z
    .array(
      z.strictObject({
        sourceId: itemId,
        kind: z.enum(['original', 'translation']),
        expectedRevision: nonNegInt,
        expectedSourceHash: hash64,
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
  const operation = action === 'patch_many' ? 'scene.patchMany' : `scene.${action}`;
  const result = ctx.runMutation('story_edit', rawArgs, targetChat, () => {
    const saved = invokeHelperSceneAction(ctx.store, targetChat, action, rest, ctx.readFit, {
      schedulePlacement: ctx.schedulePlacement,
    });
    if (ctx.mode === 'helper') {
      const { requested, targets } = helperSceneResultTargets(ctx.store, targetChat, saved, rest);
      ctx.effects.recordResult?.({
        receiptId: ctx.receiptId,
        operation,
        requestedTargets: requested,
        targets,
      });
    }
    return saved;
  });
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
  reviewAllowed: true,
  chatScoped: true,
};

export const storyEditTool: MultiActionToolDef<
  typeof storyEditSchema,
  (typeof STORY_EDIT_ACTIONS)[number]
> = {
  kind: 'multi',
  name: 'story_edit',
  description:
    'Inspect, search, edit, restore, title, toggle visibility, annotate memos, or bulk-replace scenes and translations using editTarget CAS guards.',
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
        const receiptId = ctx.mode === 'helper' ? ctx.receiptId : `mcp:${randomUUID()}`;
        const result = ctx.runMutation('story_edit', rawArgs, targetChat, () =>
          nameScene(
            ctx.store,
            ctx.mode === 'helper' ? ctx.workspace : undefined,
            ctx.mode === 'helper' ? ctx.task : undefined,
            receiptId,
            targetChat,
            omitChatAndAction(args)
          )
        );
        if (result.changed) ctx.effects.chatChanged(targetChat);
        return result;
      },
    },
    context_toggle: {
      effects: { readOnly: false, receipt: true, mcp: 'full', chatScoped: true },
      handler: (args, ctx, rawArgs) => {
        const targetChat = ctx.requireChatId(args);
        const receiptId = ctx.mode === 'helper' ? ctx.receiptId : `mcp:${randomUUID()}`;
        const result = ctx.runMutation('story_edit', rawArgs, targetChat, () =>
          updateHelperSceneContext(
            ctx.store,
            ctx.mode === 'helper' ? ctx.workspace : undefined,
            ctx.mode === 'helper' ? ctx.task : undefined,
            receiptId,
            targetChat,
            omitChatAndAction(args)
          )
        );
        if (result.changed) {
          ctx.effects.chatChanged(targetChat);
          if (typeof result.sourceId === 'string') ctx.effects.sceneChanged(result.sourceId);
        }
        return result;
      },
    },
    memo_read: {
      effects: storyReadEffects,
      handler: (args, ctx) => {
        const targetChat = ctx.requireChatId(args);
        ctx.store.chat(targetChat);
        if (args.sourceId !== undefined) {
          if (ctx.store.sourceMetadata(args.sourceId).chatId !== targetChat)
            throw new HelperToolError(404, 'NOT_FOUND', 'scene not found in chat');
          return {
            chatId: targetChat,
            sourceId: args.sourceId,
            memo: sceneMemo(ctx.store, args.sourceId),
          };
        }
        return {
          chatId: targetChat,
          memos: [...sceneMemos(ctx.store, targetChat).entries()].map(([sourceId, memo]) => ({
            sourceId,
            memo,
          })),
        };
      },
    },
    memo_write: {
      effects: { readOnly: false, receipt: true, mcp: 'full', chatScoped: true },
      handler: (args, ctx, rawArgs) => {
        const targetChat = ctx.requireChatId(args);
        ctx.store.chat(targetChat);
        if (args.sourceId === undefined)
          throw new HelperToolError(400, 'INVALID_ARGUMENTS', 'missing argument sourceId');
        const sid = args.sourceId;
        if (ctx.store.sourceMetadata(sid).chatId !== targetChat)
          throw new HelperToolError(404, 'NOT_FOUND', 'scene not found in chat');
        const saved = ctx.runMutation('story_edit', rawArgs, targetChat, () =>
          setSceneMemo(ctx.store, sid, {
            memo: args.memo ?? '',
            ...(args.expectedMemo !== undefined ? { expectedMemo: args.expectedMemo } : {}),
          })
        );
        ctx.effects.sceneChanged(sid);
        return saved;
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
          applyChatBulkReplace(ctx.store, targetChat, {
            find: rest.find,
            replace: rest.replace ?? '',
            kind: rest.kind ?? rest.target ?? 'original',
            ...(rest.caseSensitive === undefined ? {} : { caseSensitive: rest.caseSensitive }),
            ...(rest.protectMarkup === undefined ? {} : { protectMarkup: rest.protectMarkup }),
            ...(rest.targets !== undefined ? { targets: rest.targets } : {}),
            ...(rest.expectedHeadRevision !== undefined
              ? { expectedHeadRevision: rest.expectedHeadRevision }
              : {}),
          })
        );
        for (const sourceId of applied.sourceIds) ctx.effects.sceneChanged(sourceId);
        if (applied.updatedCount > 0) ctx.effects.chatChanged(targetChat);
        return applied;
      },
    },
  },
};

const OUTLINE_ACTIONS = ['read', 'write'] as const;

const outlineOperationSchema = z.strictObject({
  op: z.enum(['create', 'update', 'move', 'remove']),
  id: itemId.optional(),
  expectedRevision: nonNegInt.optional(),
  ref: z.string().max(64).optional(),
  parentRef: z.string().max(64).optional(),
  parentId: itemId.nullable().optional(),
  level: z.enum(['theme', 'mainStory', 'arc', 'episode', 'beat']).optional(),
  title: z.string().max(300).optional(),
  intent: z.string().max(20_000).optional(),
  position: z.int().min(0).max(1_000_000).optional(),
  relatedIds: z.array(itemId).max(40).optional(),
  fixed: z.boolean().optional(),
});

const outlineManageSchema = z.strictObject({
  action: z.enum(OUTLINE_ACTIONS),
  chatId: itemId.optional(),
  mode: z.enum(['overview', 'subtree', 'detail']).optional(),
  nodeId: itemId.optional(),
  depth: z.int().min(0).max(4).optional(),
  section: z.enum(['intent', 'related', 'writings']).optional(),
  includeIntent: z.boolean().optional(),
  offset: nonNegInt.optional(),
  limit: z.int().min(1).max(200_000).optional(),
  expectedVersion: z.string().max(64).optional(),
  operations: z.array(outlineOperationSchema).min(1).max(200).optional(),
});

export const outlineManageTool: MultiActionToolDef<
  typeof outlineManageSchema,
  (typeof OUTLINE_ACTIONS)[number]
> = {
  kind: 'multi',
  name: 'outline_manage',
  description:
    'Read the chat plot outline (overview/subtree/detail) or apply an atomic batch of create/update/move/remove operations.',
  schema: outlineManageSchema,
  actionNames: OUTLINE_ACTIONS,
  mcpExposed: true,
  actions: {
    read: {
      effects: {
        readOnly: true,
        receipt: false,
        mcp: 'read',
        reviewAllowed: true,
        chatScoped: true,
        writingSnapshot: (args) => args.mode === 'detail' && args.section === 'writings',
      },
      handler: (args, ctx) =>
        readHelperOutline(
          ctx.store,
          ctx.requireChatId(args),
          omitChatAndAction(args),
          ctx.mode === 'helper' ? ctx.task.snapshot.writing : undefined,
          ctx.readFit
        ),
    },
    write: {
      effects: {
        readOnly: false,
        receipt: true,
        mcp: 'full',
        chatScoped: true,
        deletes: (args) =>
          Array.isArray(args.operations) && args.operations.some((op) => op.op === 'remove'),
        confirm: (args) =>
          Array.isArray(args.operations) && args.operations.some((op) => op.op === 'remove')
            ? 'delete'
            : false,
      },
      handler: (args, ctx, rawArgs) => {
        const targetChat = ctx.requireChatId(args);
        const parsed = parseInput(applyOutlineBody, { operations: args.operations });
        if (ctx.mode === 'mcp') {
          const applied = applyOutlineBatch(ctx.store, {
            chatId: targetChat,
            idempotencyKey: `mcp:${randomUUID()}`,
            operations: parsed.operations,
          });
          ctx.effects.chatChanged(targetChat);
          return applied.result;
        }
        const idempotencyKey = `helper:${createHash('sha256').update(ctx.receiptId).digest('hex')}`;
        let committed = false;
        const result = ctx.runMutation('outline_manage', rawArgs, targetChat, () =>
          ctx.store.transaction(() => {
            const { result: applied, replayed } = applyOutlineBatch(ctx.store, {
              chatId: targetChat,
              idempotencyKey,
              operations: parsed.operations,
            });
            committed = !replayed;
            let createdIndex = 0;
            const operations = replayed ? [] : parsed.operations;
            const changes = operations.map((operation) =>
              operation.op === 'create'
                ? {
                    op: operation.op,
                    id: applied.created[createdIndex++]!.id,
                    revisionAfterOperation: 1,
                  }
                : {
                    op: operation.op,
                    id: operation.id,
                    ...(operation.op === 'remove'
                      ? {}
                      : { revisionAfterOperation: operation.expectedRevision + 1 }),
                  }
            );
            ctx.effects.recordResult?.({
              receiptId: ctx.receiptId,
              operation: 'outline.write',
              requestedTargets: operations.length,
              targets: operations.length
                ? [
                    {
                      kind: 'outline',
                      id: targetChat,
                      chatId: targetChat,
                      title: ctx.store.chat(targetChat).title,
                      revision: 0,
                    },
                  ]
                : [],
            });
            return {
              operationId: ctx.receiptId,
              applied: true,
              atomic: true,
              created: applied.created,
              changes,
            };
          })
        );
        if (committed) ctx.effects.chatChanged(targetChat);
        return result;
      },
    },
  },
};
