import { randomUUID } from 'node:crypto';
import { z } from 'zod/v4';
import { SOURCE_TEXT_MAX_CHARS } from '../../../core/content-limits.js';
import { normalizeStoryGuideCards } from '../../../core/story-guide.js';
import { HelperToolError } from '../../app-errors.js';
import { chatVariableView } from '../../chat/chat-variable-context.js';
import { number, record, text } from '../../request-validation.js';
import { prepareNativeRisuReadOnly } from '../../risu/risu-native-readonly.js';
import { requireInAppContext, type MultiActionToolDef } from '../agent-action-types.js';
import {
  readHelperChatVariables,
  updateHelperChatVariables,
  updateHelperStoryGuide,
} from '../helper-chat-state-tools.js';
import { readHelperChatContext } from '../helper-context.js';
import { helperWritingSnapshot } from '../helper-writing-snapshot.js';
import { hash64, itemId, nonNegInt, omitChatAndAction, openObject } from './schema-primitives.js';

const CONTEXT_NOTES_ACTIONS = [
  'read',
  'notes_write',
  'variables_read',
  'variables_update',
  'guide_update',
  'guide_cards_write',
  'summary_edit',
  'summary_compact',
] as const;

const storyGuideCardSchema = z.strictObject({
  id: z.string().max(80).optional(),
  name: z.string().min(1).max(100),
  aliases: z.array(z.string().max(80)).max(12).optional(),
  speechRegister: z.string().max(8_000).optional(),
  catchphrases: z.array(z.string().max(120)).max(12).optional(),
  relationships: z.string().max(8_000).optional(),
  coreTraits: z.string().max(8_000).optional(),
  updatedAt: z.string().optional(),
});

const storyGuideChangesSchema = z.strictObject({
  enabled: z.boolean().optional(),
  work: z.string().max(500).optional(),
  position: z.string().max(2_000).optional(),
  reference: z.string().max(100_000).optional(),
  followCanon: z.boolean().optional(),
  webSearch: z.boolean().optional(),
});

const contextNotesSchema = z.strictObject({
  action: z.enum(CONTEXT_NOTES_ACTIONS),
  chatId: itemId.optional(),
  sections: z
    .array(z.enum(['summary', 'notes', 'storyGuide']))
    .min(1)
    .optional(),
  includeCompacted: z.boolean().optional(),
  expectedRevision: nonNegInt.optional(),
  expectedHeadRevision: itemId.nullable().optional(),
  expectedSourceHash: hash64.nullable().optional(),
  summary: z.string().max(SOURCE_TEXT_MAX_CHARS).optional(),
  text: z.string().max(32_000).optional(),
  replacesId: itemId.optional(),
  retired: z.boolean().optional(),
  kind: z.string().max(40).optional(),
  origin: z.string().max(40).optional(),
  author: z.string().max(200).optional(),
  cards: z.array(storyGuideCardSchema).max(120).optional(),
  body: openObject
    .optional()
    .describe(
      'Optional object wrapper for notes_write fields (prefer top-level text/replacesId/retired/kind).'
    ),
  query: z.string().max(200).optional(),
  name: z.string().optional(),
  offset: nonNegInt.optional(),
  limit: z.int().min(1).max(200).optional(),
  textOffset: nonNegInt.optional(),
  textLimit: z.int().min(1).max(200_000).optional(),
  updates: openObject.optional().describe('Alias of set for variables_update.'),
  removals: z.array(z.string()).optional().describe('Alias of unset for variables_update.'),
  set: openObject.optional().describe('Key-value map to set in variables_update.'),
  unset: z.array(z.string()).optional().describe('Variable names to remove in variables_update.'),
  changes: storyGuideChangesSchema.optional(),
});

export const contextNotesTool: MultiActionToolDef<
  typeof contextNotesSchema,
  (typeof CONTEXT_NOTES_ACTIONS)[number]
> = {
  kind: 'multi',
  name: 'context_notes',
  description:
    'Manage chat context & memory: summaries, author notes, Risu variables, and original-work story guide & voice cards (paid summary_compact is in-app only).',
  schema: contextNotesSchema,
  actionNames: CONTEXT_NOTES_ACTIONS,
  mcpExposed: true,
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
        mcp: 'full',
        chatScoped: true,
        writingSnapshot: true,
      },
      handler: (args, ctx, rawArgs) => {
        const targetChat = ctx.requireChatId(args);
        const chat = ctx.store.chat(targetChat);
        const noteBody = args.body !== undefined ? record(args.body) : omitChatAndAction(args);
        const saved = ctx.runMutation('context_notes', rawArgs, targetChat, () =>
          ctx.store.story.notes.write(targetChat, {
            author: ctx.mode === 'acp' ? '도우미' : 'MCP 에이전트',
            expectedHeadRevision: chat.headRevision,
            ...noteBody,
            idempotencyKey: `${ctx.mode}:${randomUUID()}`,
          })
        );
        ctx.effects.chatChanged(targetChat);
        return saved;
      },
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
        const receiptId = `${ctx.mode}:${randomUUID()}`;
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
          updateHelperChatVariables(ctx.store, receiptId, targetChat, normalized)
        );
        if (result.changed) ctx.effects.chatChanged(targetChat);
        return result;
      },
    },
    guide_update: {
      effects: { readOnly: false, receipt: true, mcp: 'full', chatScoped: true },
      handler: (args, ctx, rawArgs) => {
        const targetChat = ctx.requireChatId(args);
        const result = ctx.runMutation('context_notes', rawArgs, targetChat, () =>
          updateHelperStoryGuide(ctx.store, targetChat, omitChatAndAction(args))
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
        const expectedRevision = args.expectedRevision;
        const saved = ctx.runMutation('context_notes', rawArgs, targetChat, () => {
          const detail = ctx.store.storyGuide.saveCards(
            targetChat,
            normalizeStoryGuideCards(cards),
            expectedRevision
          );
          return { revision: detail.revision, cards: detail.cards };
        });
        ctx.effects.chatChanged(targetChat);
        return saved;
      },
    },
    summary_edit: {
      effects: {
        readOnly: false,
        receipt: true,
        mcp: 'full',
        chatScoped: true,
        writingSnapshot: true,
      },
      handler: async (args, ctx, rawArgs) => {
        const targetChat = ctx.requireChatId(args);
        const chat = ctx.store.chat(targetChat);
        const snapshot = await prepareNativeRisuReadOnly(
          helperWritingSnapshot(ctx.store, targetChat),
          'context'
        );
        ctx.signal.throwIfAborted();
        const saved = ctx.runMutation('context_notes', rawArgs, targetChat, () =>
          ctx.store.context.edit(
            targetChat,
            {
              expectedHeadRevision:
                args.expectedHeadRevision !== undefined
                  ? args.expectedHeadRevision
                  : chat.headRevision,
              idempotencyKey: `${ctx.mode}:${randomUUID()}`,
              expectedRevision: number(args.expectedRevision, 'context revision', 0),
              summary: text(args.summary, 'summary', SOURCE_TEXT_MAX_CHARS),
            },
            snapshot
          )
        );
        ctx.effects.chatChanged(targetChat);
        return saved;
      },
    },
    summary_compact: {
      effects: {
        readOnly: false,
        receipt: true,
        confirm: 'paid',
        paid: true,
        mcp: false,
        chatScoped: true,
        writingSnapshot: true,
      },
      handler: async (args, ctx) => {
        const inApp = requireInAppContext(ctx, 'context_notes summary_compact');
        const targetChat = inApp.requireChatId(args);
        const compact = inApp.services?.compactContext;
        if (!compact) throw new HelperToolError(404, 'CHAT_CONTEXT_UNAVAILABLE');
        return await compact(targetChat, omitChatAndAction(args), inApp.signal);
      },
    },
  },
};
