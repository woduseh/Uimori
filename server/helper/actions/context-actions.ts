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
import { itemId, nonNegInt, omitChatAndAction, openObject } from './schema-primitives.js';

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
  action: z
    .enum(CONTEXT_NOTES_ACTIONS)
    .describe(
      'read, notes_write, variables_read, variables_update, lore_read, lore_patch, lore_patch_many, lore_remove, guide_update, guide_cards_write, world_read, world_write, summary_edit, or summary_compact.'
    ),
  chatId: itemId.optional().describe('Target chat ID.'),
  sections: z
    .array(z.enum(['summary', 'notes', 'storyGuide', 'worldState']))
    .min(1)
    .optional()
    .describe('Context sections to read.'),
  includeCompacted: z.boolean().optional().describe('Include compacted/retired author notes.'),
  expectedRevision: nonNegInt.optional().describe('CAS revision for summary or world_write.'),
  summary: z.string().max(SOURCE_TEXT_MAX_CHARS).optional().describe('Summary prose.'),
  time: z.string().optional().describe('World state in-story time.'),
  location: z.string().optional().describe('World state location.'),
  goals: z.array(openObject).optional().describe('World state active goals.'),
  characters: z.array(openObject).optional().describe('World state character cards.'),
  cards: z
    .array(openObject)
    .max(20)
    .optional()
    .describe('Character voice cards for guide_cards_write (max 20).'),
  body: openObject.optional().describe('Structured body for notes_write, lore, or world_write.'),
  items: z.array(openObject).min(1).max(16).optional().describe('Batch items for lore_patch_many.'),
  selector: openObject.optional().describe('Chat lore selector.'),
  query: z.string().max(200).optional().describe('Filter query for variables_read or lore_read.'),
  name: z.string().optional().describe('Exact variable name for variables_read.'),
  prefix: z.string().optional().describe('Prefix filter.'),
  offset: nonNegInt.optional().describe('Item pagination offset.'),
  limit: z.int().min(1).max(100).optional().describe('Max items per page (1-100).'),
  textOffset: nonNegInt.optional().describe('UTF-16 text offset.'),
  textLimit: z.int().min(1).max(10_000).optional().describe('UTF-16 text limit.'),
  updates: openObject.optional().describe('Variable updates map.'),
  removals: z.array(z.string()).optional().describe('Variable names to unset.'),
  config: openObject.optional().describe('Story guide config updates.'),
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
    'Manage chat context & memory: read (summary, notes, storyGuide, worldState), world_read/world_write (structured world hub state with CAS expectedRevision), guide_cards_write (character voice cards), notes_write (add/replace/retire author note), variables_read/variables_update (Risu chat variables), lore_read/lore_patch/lore_patch_many/lore_remove (chat-only lore overrides), guide_update (original-work reference), summary_edit, summary_compact (in-app only).',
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
      effects: { readOnly: false, receipt: true, mcp: false, chatScoped: true },
      handler: (args, ctx, rawArgs) => {
        const helper = requireHelperContext(ctx, 'context_notes variables_update');
        const targetChat = helper.requireChatId(args);
        const result = helper.runMutation('context_notes', rawArgs, targetChat, () =>
          updateHelperChatVariables(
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
      effects: { readOnly: false, receipt: true, mcp: false, chatScoped: true },
      handler: (args, ctx, rawArgs) => {
        const helper = requireHelperContext(ctx, 'context_notes lore_patch');
        const targetChat = helper.requireChatId(args);
        const service = new ChatOverridesStore(helper.store);
        const body = { ...record(args.body), operationId: helper.operationId };
        return helper.runMutation('context_notes', rawArgs, undefined, () => {
          const prior = service.current(targetChat, record(args.body).selector);
          const saved = service.patch(targetChat, body, helper.task.id);
          recordLoreTarget(helper, targetChat, 1, loreSaved(prior, saved.entry), saved.revision);
          return {
            revision: saved.revision,
            overrideId: saved.entry.id,
            selector: saved.entry.selector,
            retired: saved.entry.retired,
          };
        });
      },
    },
    lore_patch_many: {
      effects: { readOnly: false, receipt: true, mcp: false, chatScoped: true },
      handler: (args, ctx, rawArgs) => {
        const helper = requireHelperContext(ctx, 'context_notes lore_patch_many');
        const targetChat = helper.requireChatId(args);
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
        const service = new ChatOverridesStore(helper.store);
        return helper.runMutation('context_notes', rawArgs, undefined, () => {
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
            const prior = service.current(targetChat, item.selector);
            const res = service.patch(
              targetChat,
              {
                ...item,
                expectedRevision: revision ?? item.expectedRevision,
                operationId: `${helper.operationId}:${index}`,
              },
              helper.task.id
            );
            revision = res.revision;
            changed ||= loreSaved(prior, res.entry);
            return { overrideId: res.entry.id, selector: res.entry.selector };
          });
          recordLoreTarget(helper, targetChat, items.length, changed, revision ?? 0);
          return { revision, items: saved };
        });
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
      effects: { readOnly: false, receipt: true, mcp: false, chatScoped: true },
      handler: (args, ctx, rawArgs) => {
        const helper = requireHelperContext(ctx, 'context_notes guide_update');
        const targetChat = helper.requireChatId(args);
        const result = helper.runMutation('context_notes', rawArgs, targetChat, () =>
          updateHelperStoryGuide(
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
