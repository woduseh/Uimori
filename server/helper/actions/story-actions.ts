import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod/v4';
import { applyOutlineBody } from '#contracts/operations';
import { REQUEST_TEXT_MAX_CHARS, SOURCE_TEXT_MAX_CHARS } from '../../../core/content-limits.js';
import { HelperToolError } from '../../app-errors.js';
import { applyChatBulkReplace, previewChatBulkReplace } from '../../chat/bulk-replace.js';
import { sceneMemo, sceneMemos, setSceneMemo } from '../../chat/scene-memos.js';
import { parseInput } from '../../endpoint.js';
import { record } from '../../request-validation.js';
import { readHelperOutline } from '../../story/outline-read.js';
import { applyOutlineBatch } from '../../story/outline-routes.js';
import {
  requireHelperContext,
  type AgentActionContext,
  type MultiActionToolDef,
} from '../agent-action-types.js';
import { nameScene, readSceneLore, updateHelperSceneContext } from '../helper-chat-state-tools.js';
import {
  helperSceneResultTargets,
  invokeHelperSceneAction,
  type HelperSceneAction,
} from '../helper-scene-tools.js';
import { readHelperArtifact } from '../helper-store-operations.js';
import { HelperWorkspace } from '../helper-workspace.js';
import {
  hash64,
  itemId,
  nonNegInt,
  omitAction,
  omitChatAndAction,
  openObject,
  posInt,
} from './schema-primitives.js';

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
  'artifact_read',
  'memo_read',
  'memo_write',
  'bulk_replace_preview',
  'bulk_replace_apply',
] as const;

const storyEditSchema = z.strictObject({
  action: z
    .enum(STORY_EDIT_ACTIONS)
    .describe(
      'read, search, versions, lore, patch, patch_many, restore, title, context_toggle, artifact_read, memo_read, memo_write, bulk_replace_preview, or bulk_replace_apply.'
    ),
  chatId: itemId.optional().describe('Target chat ID.'),
  sourceId: itemId.optional().describe('Target scene source ID.'),
  target: z.enum(['original', 'translation']).optional().describe('Scene text representation.'),
  expectedRevision: nonNegInt.optional().describe('CAS edit revision from editTarget.'),
  expectedSourceHash: hash64.optional().describe('CAS source SHA-256 hash from editTarget.'),
  expectedTextHash: hash64.optional().describe('CAS text SHA-256 hash from editTarget.'),
  text: z.string().max(SOURCE_TEXT_MAX_CHARS).optional().describe('Full replacement scene text.'),
  changes: z
    .array(
      z.strictObject({
        oldText: z.string().min(1).max(SOURCE_TEXT_MAX_CHARS),
        newText: z.string().max(SOURCE_TEXT_MAX_CHARS),
        expectedCount: z.int().min(1).max(100_000).optional(),
      })
    )
    .min(1)
    .max(100)
    .optional()
    .describe('Exact text replacements within the scene.'),
  translation: openObject.optional().describe('Optional co-edited translation patch.'),
  items: z.array(openObject).min(1).max(16).optional().describe('Batch items for patch_many.'),
  patterns: z
    .array(z.string().min(1).max(256))
    .min(1)
    .max(8)
    .optional()
    .describe('Search patterns (1-8).'),
  regex: z.boolean().optional().describe('Interpret patterns as regular expressions.'),
  includeDisabled: z.boolean().optional().describe('Include context-hidden scenes in search.'),
  searchHash: hash64.optional().describe('Pagination guard hash from previous search.'),
  context: z.int().min(0).max(120).optional().describe('Context chars around each match (0-120).'),
  offset: nonNegInt.optional().describe('Match or UTF-16 character offset.'),
  limit: z.int().min(1).max(10_000).optional().describe('Max matches or UTF-16 chars (1-10000).'),
  versionRevision: nonNegInt.optional().describe('Retained scene revision for versions/restore.'),
  title: z.string().max(200).nullable().optional().describe('Scene title (null to clear).'),
  sceneEnabled: z.boolean().optional().describe('Include scene in model context.'),
  requestEnabled: z.boolean().optional().describe('Include user request in model context.'),
  requestText: z
    .string()
    .max(REQUEST_TEXT_MAX_CHARS)
    .nullable()
    .optional()
    .describe('Edited request text override (null to revert).'),
  contextRevision: nonNegInt.optional().describe('Context visibility revision.'),
  id: z.string().optional().describe('Artifact ID for artifact_read.'),
  revision: posInt.optional().describe('Artifact revision for artifact_read.'),
  field: z.enum(['text', 'request']).optional().describe('Artifact field to read.'),
  memo: z.string().max(1_000).optional().describe('Per-scene memo text (empty clears).'),
  find: z.string().min(1).max(500).optional().describe('Exact text to find in bulk_replace.'),
  replace: z.string().max(2_000).optional().describe('Replacement text for bulk_replace.'),
  kind: z.enum(['original', 'translation']).optional().describe('Bulk replace text kind.'),
  caseSensitive: z.boolean().optional().describe('Case-sensitive bulk replace (default true).'),
  targets: z
    .array(openObject)
    .min(1)
    .max(500)
    .optional()
    .describe('CAS targets from bulk_replace_preview.'),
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
    'Read, search (literal or regex), inspect history/lore, patch prose or translation (patch, patch_many), restore an earlier edit, set scene title, toggle scene/request context visibility (context_toggle), read/write per-scene memos (memo_read, memo_write), preview or apply CAS bulk replacements across scenes (bulk_replace_preview, bulk_replace_apply), or read a saved artifact (artifact_read). Enforces editTarget CAS guards.',
  schema: storyEditSchema,
  actionNames: STORY_EDIT_ACTIONS,
  mcpExposed: true,
  mcpReadBudgetNote: true,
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
        invokeHelperSceneAction(
          ctx.store,
          ctx.requireChatId(args),
          'search',
          omitChatAndAction(args),
          ctx.readFit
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
      effects: { readOnly: false, receipt: true, mcp: false, chatScoped: true },
      handler: (args, ctx, rawArgs) => {
        const helper = requireHelperContext(ctx, 'story_edit title');
        const targetChat = helper.requireChatId(args);
        const result = helper.runMutation('story_edit', rawArgs, targetChat, () =>
          nameScene(
            helper.store,
            helper.workspace,
            helper.task,
            helper.receiptId,
            targetChat,
            omitChatAndAction(args)
          )
        );
        if (result.changed) helper.effects.chatChanged(targetChat);
        return result;
      },
    },
    context_toggle: {
      effects: { readOnly: false, receipt: true, mcp: false, chatScoped: true },
      handler: (args, ctx, rawArgs) => {
        const helper = requireHelperContext(ctx, 'story_edit context_toggle');
        const targetChat = helper.requireChatId(args);
        const result = helper.runMutation('story_edit', rawArgs, targetChat, () =>
          updateHelperSceneContext(
            helper.store,
            helper.workspace,
            helper.task,
            helper.receiptId,
            targetChat,
            omitChatAndAction(args)
          )
        );
        if (result.changed) {
          helper.effects.chatChanged(targetChat);
          if (typeof result.sourceId === 'string') helper.effects.sceneChanged(result.sourceId);
        }
        return result;
      },
    },
    artifact_read: {
      effects: { readOnly: true, receipt: false, mcp: 'read', reviewAllowed: true },
      handler: (args, ctx) =>
        readHelperArtifact(
          ctx.mode === 'helper' ? ctx.workspace : new HelperWorkspace(ctx.store),
          omitAction(args),
          ctx.readFit
        ),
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
          setSceneMemo(ctx.store, sid, { memo: args.memo ?? '' })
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
        return previewChatBulkReplace(ctx.store, targetChat, {
          find: rest.find,
          replace: rest.replace ?? '',
          kind: rest.kind ?? rest.target ?? 'original',
          ...(rest.caseSensitive === undefined ? {} : { caseSensitive: rest.caseSensitive }),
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
            targets: rest.targets,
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

const outlineManageSchema = z.strictObject({
  action: z.enum(OUTLINE_ACTIONS).describe('read or write.'),
  chatId: itemId.optional().describe('Target chat ID.'),
  mode: z.enum(['overview', 'subtree', 'detail']).optional().describe('Outline read mode.'),
  nodeId: itemId.optional().describe('Target outline node ID for subtree/detail.'),
  depth: z.int().min(0).max(4).optional().describe('Tree depth for overview/subtree (0-4).'),
  section: z.enum(['intent', 'related', 'writings']).optional().describe('Detail section to read.'),
  offset: nonNegInt.optional().describe('Item or UTF-16 character offset.'),
  limit: z.int().min(1).max(10_000).optional().describe('Max items or UTF-16 chars (1-10000).'),
  expectedVersion: z.string().max(64).optional().describe('Outline version guard.'),
  operations: applyOutlineBody.shape.operations
    .optional()
    .describe('Atomic batch of outline create/update/move/remove operations.'),
});

export const outlineManageTool: MultiActionToolDef<
  typeof outlineManageSchema,
  (typeof OUTLINE_ACTIONS)[number]
> = {
  kind: 'multi',
  name: 'outline_manage',
  description:
    'Read the chat plot outline (action=read, mode=overview|subtree|detail) or apply an atomic batch of create/update/move/remove operations (action=write, operations[]).',
  schema: outlineManageSchema,
  actionNames: OUTLINE_ACTIONS,
  mcpExposed: true,
  mcpReadBudgetNote: true,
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
      effects: { readOnly: false, receipt: true, mcp: 'full', chatScoped: true },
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
