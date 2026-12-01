import { randomUUID } from 'node:crypto';
import { z } from 'zod/v4';
import {
  chatLoreKey,
  type ChatLoreOverride,
  validateChatLoreSelector,
} from '../../../core/chat-overrides.js';
import { SOURCE_TEXT_MAX_CHARS } from '../../../core/content-limits.js';
import { normalizeStoryGuideCards } from '../../../core/story-guide.js';
import { HelperToolError } from '../../app-errors.js';
import { ChatOverridesStore } from '../../chat/chat-overrides.js';
import { chatVariableView } from '../../chat/chat-variable-context.js';
import { record } from '../../request-validation.js';
import { readChatWorldState, saveChatWorldState } from '../../story/world-state.js';
import {
  requireHelperContext,
  type AgentActionContext,
  type MultiActionToolDef,
} from '../agent-action-types.js';
import {
  readHelperChatVariables,
  updateHelperChatVariables,
  updateHelperStoryGuide,
} from '../helper-chat-state-tools.js';
import { readHelperChatContext } from '../helper-context.js';
import { readHelperChatLore } from '../helper-lore-read.js';
import { hash64, itemId, nonNegInt, omitChatAndAction, openObject } from './schema-primitives.js';

const CHAT_LORE_BATCH_MAX = 16;

const CONTEXT_NOTES_ACTIONS = [
  'read',
  'notes_write',
  'variables_read',
  'variables_update',
  'lore_read',
  'lore_patch',
  'lore_patch_many',
  'lore_remove',
  'guide_update',
  'guide_cards_write',
  'world_read',
  'world_write',
  'summary_edit',
  'summary_compact',
] as const;

const contextNotesSchema = z.strictObject({
  action: z.enum(CONTEXT_NOTES_ACTIONS),
  chatId: itemId.optional(),
  sections: z
    .array(z.enum(['summary', 'notes', 'storyGuide', 'worldState']))
    .min(1)
    .optional(),
  includeCompacted: z.boolean().optional(),
  expectedRevision: nonNegInt.optional(),
  expectedSourceHash: hash64.nullable().optional(),
  summary: z.string().max(SOURCE_TEXT_MAX_CHARS).optional(),
  time: z.string().optional(),
  location: z.string().optional(),
  goals: z.array(openObject).optional(),
  characters: z.array(openObject).optional(),
  cards: z.array(openObject).max(120).optional().describe('For guide_cards_write.'),
  body: openObject.optional().describe('For notes_write, lore, or world_write.'),
  items: z.array(openObject).min(1).max(16).optional().describe('For lore_patch_many.'),
  selector: openObject.optional(),
  query: z.string().max(200).optional(),
  name: z.string().optional(),
  prefix: z.string().optional(),
  offset: nonNegInt.optional(),
  limit: z.int().min(1).max(100).optional(),
  textOffset: nonNegInt.optional(),
  textLimit: z.int().min(1).max(10_000).optional(),
  updates: openObject.optional(),
  removals: z.array(z.string()).optional(),
  set: openObject.optional(),
  unset: z.array(z.string()).optional(),
  config: openObject.optional(),
});

const loreSaved = (prior: ChatLoreOverride | undefined, entry: ChatLoreOverride) =>
  !prior ||
  prior.id !== entry.id ||
  prior.revision !== entry.revision ||
  prior.retired !== entry.retired;

function recordLoreTarget(
  ctx: AgentActionContext,
  chatId: string,
  requested: number,
  changed: boolean,
  revision: number
) {
  if (ctx.mode !== 'helper') return;
  ctx.effects.recordResult?.({
    receiptId: ctx.receiptId,
    operation: 'chat.lore',
    requestedTargets: requested,
    targets: changed
      ? [
          {
            kind: 'chat-lore',
            id: chatId,
            chatId,
            title: ctx.store.chat(chatId).title,
            revision,
          },
        ]
      : [],
  });
}

async function runContextServiceAction(
  action: 'notes_write' | 'summary_edit' | 'summary_compact',
  args: z.output<typeof contextNotesSchema>,
  ctx: AgentActionContext
) {
  const helper = requireHelperContext(ctx, `context_notes ${action}`);
  helper.requireChatId(args);
  const service = helper.services?.context;
  if (!service)
    throw new HelperToolError(
      404,
      'CHAT_CONTEXT_UNAVAILABLE',
      'Context tools need a chat-scoped conversation'
    );
  helper.workspace.assertRunning(helper.task.id);
  return await service(
    helper.task,
    action,
    omitChatAndAction(args),
    helper.hooks,
    helper.operationId
  );
}

export const contextNotesTool: MultiActionToolDef<
  typeof contextNotesSchema,
  (typeof CONTEXT_NOTES_ACTIONS)[number]
> = {
  kind: 'multi',
  name: 'context_notes',
  description:
    'Manage chat context & memory: summaries, author notes, Risu variables, chat-only lore overrides, original-work story guide & voice cards, and world state (summary_edit/summary_compact/notes_write are in-app only).',
  schema: contextNotesSchema,
  actionNames: CONTEXT_NOTES_ACTIONS,
  mcpExposed: true,
  mcpReadBudgetNote: true,
  actions: {
    read: {
      effects: { readOnly: true, receipt: false, mcp: 'read', chatScoped: true },
      handler: (args, ctx) =>
        readHelperChatContext(ctx.store, ctx.requireChatId(args), omitChatAndAction(args)),
    },
    notes_write: {
      effects: {
        readOnly: false,
        receipt: true,
        mcp: false,
        chatScoped: true,
        writingSnapshot: true,
      },
      handler: (args, ctx) => runContextServiceAction('notes_write', args, ctx),
    },
    variables_read: {
      effects: { readOnly: true, receipt: false, mcp: 'read', chatScoped: true },
      handler: (args, ctx) =>
        readHelperChatVariables(
          ctx.store,
          ctx.requireChatId(args),
          omitChatAndAction(args),
          ctx.readFit
        ),
    },
    variables_update: {
      effects: { readOnly: false, receipt: true, mcp: 'full', chatScoped: true },
      handler: (args, ctx, rawArgs) => {
        const targetChat = ctx.requireChatId(args);
        const receiptId = ctx.mode === 'helper' ? ctx.receiptId : `mcp:${randomUUID()}`;
        const raw = omitChatAndAction(args);
        const { updates, removals, set, unset, expectedSourceHash, ...rest } = raw;
        const normalized: Record<string, unknown> = {
          ...rest,
          expectedSourceHash:
            expectedSourceHash === undefined
              ? chatVariableView(ctx.store, targetChat).sourceHash
              : expectedSourceHash,
          ...(set !== undefined || updates !== undefined ? { set: set ?? updates } : {}),
          ...(unset !== undefined || removals !== undefined ? { unset: unset ?? removals } : {}),
        };
        const result = ctx.runMutation('context_notes', rawArgs, targetChat, () =>
          updateHelperChatVariables(
            ctx.store,
            ctx.mode === 'helper' ? ctx.workspace : undefined,
            ctx.mode === 'helper' ? ctx.task : undefined,
            receiptId,
            targetChat,
            normalized
          )
        );
        if (result.changed) ctx.effects.chatChanged(targetChat);
        return result;
      },
    },
    lore_read: {
      effects: { readOnly: true, receipt: false, mcp: 'read', chatScoped: true },
      handler: (args, ctx) =>
        readHelperChatLore(
          ctx.store,
          ctx.requireChatId(args),
          { action: 'read', ...omitChatAndAction(args) },
          ctx.readFit
        ),
    },
    lore_patch: {
      effects: { readOnly: false, receipt: true, mcp: 'full', chatScoped: true },
      handler: (args, ctx, rawArgs) => {
        const targetChat = ctx.requireChatId(args);
        const service = new ChatOverridesStore(ctx.store);
        const opId = ctx.mode === 'helper' ? ctx.operationId : `mcp:${randomUUID()}`;
        const actor = ctx.mode === 'helper' ? ctx.task.id : 'mcp';
        const body = { ...record(args.body), operationId: opId };
        const result = ctx.runMutation('context_notes', rawArgs, undefined, () => {
          const prior =
            ctx.mode === 'helper'
              ? service.current(targetChat, record(args.body).selector)
              : undefined;
          const saved = service.patch(targetChat, body, actor);
          recordLoreTarget(ctx, targetChat, 1, loreSaved(prior, saved.entry), saved.revision);
          return {
            revision: saved.revision,
            overrideId: saved.entry.id,
            selector: saved.entry.selector,
            retired: saved.entry.retired,
          };
        });
        if (ctx.mode === 'mcp') ctx.effects.chatChanged(targetChat);
        return result;
      },
    },
    lore_patch_many: {
      effects: { readOnly: false, receipt: true, mcp: 'full', chatScoped: true },
      handler: (args, ctx, rawArgs) => {
        const targetChat = ctx.requireChatId(args);
        if (
          !Array.isArray(args.items) ||
          !args.items.length ||
          args.items.length > CHAT_LORE_BATCH_MAX
        )
          throw new HelperToolError(400, 'INVALID_LORE_ITEMS');
        const items = args.items.map((item) => record(item));
        if (
          new Set(items.map((item) => chatLoreKey(validateChatLoreSelector(item.selector))))
            .size !== items.length
        )
          throw new HelperToolError(400, 'CHAT_LORE_DUPLICATE_SELECTOR');
        const service = new ChatOverridesStore(ctx.store);
        const opPrefix = ctx.mode === 'helper' ? ctx.operationId : `mcp:${randomUUID()}`;
        const actor = ctx.mode === 'helper' ? ctx.task.id : 'mcp';
        const result = ctx.runMutation('context_notes', rawArgs, undefined, () => {
          const expected = items[0]!.expectedRevision;
          let revision: number | undefined;
          let changed = false;
          const saved = items.map((item, index) => {
            if (item.expectedRevision !== expected)
              throw new HelperToolError(
                409,
                'CHAT_LORE_REVISION_MISMATCH',
                'give every item the same expectedRevision from context_notes lore_read.'
              );
            const prior =
              ctx.mode === 'helper' ? service.current(targetChat, item.selector) : undefined;
            const res = service.patch(
              targetChat,
              {
                ...item,
                expectedRevision: revision ?? item.expectedRevision,
                operationId: `${opPrefix}:${index}`,
              },
              actor
            );
            revision = res.revision;
            changed ||= loreSaved(prior, res.entry);
            return { overrideId: res.entry.id, selector: res.entry.selector };
          });
          recordLoreTarget(ctx, targetChat, items.length, changed, revision ?? 0);
          return { revision, items: saved };
        });
        if (ctx.mode === 'mcp') ctx.effects.chatChanged(targetChat);
        return result;
      },
    },
    lore_remove: {
      effects: { readOnly: false, receipt: true, deletes: true, mcp: 'full', chatScoped: true },
      handler: (args, ctx, rawArgs) => {
        const targetChat = ctx.requireChatId(args);
        const service = new ChatOverridesStore(ctx.store);
        const opId = ctx.mode === 'helper' ? ctx.operationId : `mcp:${randomUUID()}`;
        const actor = ctx.mode === 'helper' ? ctx.task.id : 'mcp';
        const body = { ...record(args.body), operationId: opId };
        const result = ctx.runMutation('context_notes', rawArgs, undefined, () => {
          const prior =
            ctx.mode === 'helper'
              ? service.current(targetChat, record(args.body).selector)
              : undefined;
          const saved = service.remove(targetChat, body, actor);
          recordLoreTarget(ctx, targetChat, 1, loreSaved(prior, saved.entry), saved.revision);
          return {
            revision: saved.revision,
            overrideId: saved.entry.id,
            selector: saved.entry.selector,
            retired: saved.entry.retired,
          };
        });
        if (ctx.mode === 'mcp') ctx.effects.chatChanged(targetChat);
        return result;
      },
    },
    guide_update: {
      effects: { readOnly: false, receipt: true, mcp: 'full', chatScoped: true },
      handler: (args, ctx, rawArgs) => {
        const targetChat = ctx.requireChatId(args);
        const receiptId = ctx.mode === 'helper' ? ctx.receiptId : `mcp:${randomUUID()}`;
        const result = ctx.runMutation('context_notes', rawArgs, targetChat, () =>
          updateHelperStoryGuide(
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
    guide_cards_write: {
      effects: { readOnly: false, receipt: true, mcp: 'full', chatScoped: true },
      handler: (args, ctx, rawArgs) => {
        const targetChat = ctx.requireChatId(args);
        ctx.store.chat(targetChat);
        if (!Array.isArray(args.cards))
          throw new HelperToolError(400, 'INVALID_ARGUMENTS', 'cards must be an array');
        const cards = args.cards;
        const saved = ctx.runMutation('context_notes', rawArgs, targetChat, () => {
          const detail = ctx.store.storyGuide.saveCards(
            targetChat,
            normalizeStoryGuideCards(cards)
          );
          return { revision: detail.revision, cards: detail.cards };
        });
        ctx.effects.chatChanged(targetChat);
        return saved;
      },
    },
    world_read: {
      effects: { readOnly: true, receipt: false, mcp: 'read', chatScoped: true },
      handler: (args, ctx) => readChatWorldState(ctx.store, ctx.requireChatId(args)),
    },
    world_write: {
      effects: { readOnly: false, receipt: true, mcp: 'full', chatScoped: true },
      handler: (args, ctx, rawArgs) => {
        const targetChat = ctx.requireChatId(args);
        const payload = args.body !== undefined ? args.body : omitChatAndAction(args);
        const saved = ctx.runMutation('context_notes', rawArgs, targetChat, () =>
          saveChatWorldState(ctx.store, targetChat, payload)
        );
        ctx.effects.chatChanged(targetChat);
        return saved;
      },
    },
    summary_edit: {
      effects: {
        readOnly: false,
        receipt: true,
        mcp: false,
        chatScoped: true,
        writingSnapshot: true,
      },
      handler: (args, ctx) => runContextServiceAction('summary_edit', args, ctx),
    },
    summary_compact: {
      effects: {
        readOnly: false,
        receipt: true,
        paid: true,
        mcp: false,
        chatScoped: true,
        writingSnapshot: true,
      },
      handler: (args, ctx) => runContextServiceAction('summary_compact', args, ctx),
    },
  },
};
