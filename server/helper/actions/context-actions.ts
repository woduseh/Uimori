import { randomUUID } from 'node:crypto';
import { z } from 'zod/v4';
import { SOURCE_TEXT_MAX_CHARS } from '../../../core/content-limits.js';
import { normalizeStoryGuideCards } from '../../../core/story-guide.js';
import { HelperToolError } from '../../app-errors.js';
import { chatVariableView } from '../../chat/chat-variable-context.js';
import { number, record, text } from '../../request-validation.js';
import { prepareNativeRisuReadOnly } from '../../risu/risu-native-readonly.js';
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
import { helperWritingSnapshot } from '../helper-writing-snapshot.js';
import { hash64, itemId, nonNegInt, omitChatAndAction, openObject } from './schema-primitives.js';

const CONTEXT_NOTES_ACTIONS = [
  'read',
  'notes_write',
  'variables_read',
  'variables_update',
  'guide_update',
  'guide_cards_write',
  'world_read',
  'world_write',
  'summary_edit',
  'summary_compact',
] as const;

const worldGoalSchema = z.strictObject({
  id: z.string().max(100).optional(),
  text: z.string().max(500),
  done: z.boolean().optional(),
});

const worldCharacterSchema = z.strictObject({
  id: z.string().max(100).optional(),
  name: z.string().max(120),
  role: z.string().max(200).optional(),
  location: z.string().max(240).optional(),
  outfit: z.string().max(1_000).optional(),
  outfitPrompt: z.string().max(1_000).optional(),
  relation: z.string().max(240).optional(),
  affection: z.string().max(300).optional(),
  mood: z.string().max(300).optional(),
  note: z.string().max(2_000).optional(),
  portraitUrl: z.string().max(500).optional(),
});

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
    .array(z.enum(['summary', 'notes', 'storyGuide', 'worldState']))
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
  time: z.string().max(400).optional(),
  location: z.string().max(400).optional(),
  goals: z.array(worldGoalSchema).max(100).optional(),
  characters: z.array(worldCharacterSchema).max(100).optional(),
  injectInPrompt: z.boolean().optional(),
  cards: z.array(storyGuideCardSchema).max(120).optional(),
  body: openObject.optional(),
  query: z.string().max(200).optional(),
  name: z.string().optional(),
  offset: nonNegInt.optional(),
  limit: z.int().min(1).max(200).optional(),
  textOffset: nonNegInt.optional(),
  textLimit: z.int().min(1).max(200_000).optional(),
  updates: openObject.optional(),
  removals: z.array(z.string()).optional(),
  set: openObject.optional(),
  unset: z.array(z.string()).optional(),
  changes: storyGuideChangesSchema.optional(),
});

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
    'Manage chat context & memory: summaries, author notes, Risu variables, original-work story guide & voice cards, and world state (paid summary_compact is in-app only).',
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
        if (ctx.mode === 'mcp') {
          const targetChat = ctx.requireChatId(args);
          const chat = ctx.store.chat(targetChat);
          const noteBody = args.body !== undefined ? record(args.body) : omitChatAndAction(args);
          const saved = ctx.runMutation('context_notes', rawArgs, targetChat, () =>
            ctx.store.story.notes.write(targetChat, {
              author: 'MCP 에이전트',
              expectedHeadRevision: chat.headRevision,
              ...noteBody,
              idempotencyKey: `mcp:${randomUUID()}`,
            })
          );
          ctx.effects.chatChanged(targetChat);
          return saved;
        }
        return runContextServiceAction('notes_write', args, ctx);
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
          saveChatWorldState(ctx.store, targetChat, payload, { partial: true })
        );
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
        if (ctx.mode === 'mcp') {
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
                idempotencyKey: `mcp:${randomUUID()}`,
                expectedRevision: number(args.expectedRevision, 'context revision', 0),
                summary: text(args.summary, 'summary', SOURCE_TEXT_MAX_CHARS),
              },
              snapshot
            )
          );
          ctx.effects.chatChanged(targetChat);
          return saved;
        }
        return runContextServiceAction('summary_edit', args, ctx);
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
      handler: (args, ctx) => runContextServiceAction('summary_compact', args, ctx),
    },
  },
};
