import { randomUUID } from 'node:crypto';
import { z } from 'zod/v4';
import { HelperToolError } from '../../app-errors.js';
import { forkChat } from '../../chat/chat-fork.js';
import { chatTitle, fields, number, text } from '../../request-validation.js';
import { requireHelperContext, type MultiActionToolDef } from '../agent-action-types.js';
import { createHelperChat, deleteListedChat } from '../helper-chat-lifecycle-tools.js';
import {
  applyHelperChatOrganization,
  readHelperChatOrganization,
} from '../helper-chat-organization-tools.js';
import {
  changeBookmark,
  readChatBookmarks,
  readChatPreview,
  readChatProfile,
  updateChatProfile,
} from '../helper-chat-state-tools.js';
import { listHelperChats, readHelperChatIndex } from '../helper-store-operations.js';
import {
  itemId,
  nonNegInt,
  nullableId,
  omitAction,
  omitChatAndAction,
  openObject,
} from './schema-primitives.js';

const CHAT_MANAGE_ACTIONS = [
  'list',
  'read',
  'create',
  'rename',
  'fork',
  'delete',
  'bookmark',
  'organize',
  'profile_read',
  'profile_update',
  'preview',
] as const;

const chatManageSchema = z.strictObject({
  action: z.enum(CHAT_MANAGE_ACTIONS),
  chatId: itemId.optional(),
  query: z.string().max(200).optional().describe('Title filter for list.'),
  order: z.enum(['oldest', 'newest']).optional(),
  includePreview: z.boolean().optional(),
  includeRequest: z.boolean().optional(),
  offset: nonNegInt.optional(),
  limit: z.int().min(1).max(100).optional(),
  botId: itemId.optional().describe('For create or organize.'),
  persona: nullableId.optional().describe('Persona ID, null, inherit, or none.'),
  startId: nullableId.optional().describe('Opening ID (null for blank).'),
  title: z.string().min(1).max(200).optional(),
  beforeChatId: itemId.optional().describe('Reorder target for organize move.'),
  pinned: z.boolean().optional(),
  expectedRevision: nonNegInt.optional(),
  sourceId: itemId.optional(),
  bookmarkAction: z
    .enum(['read', 'create', 'update', 'delete'])
    .optional()
    .describe('For bookmark (default read).'),
  organizeAction: z
    .enum(['read', 'move', 'pin', 'set-default-persona'])
    .optional()
    .describe('For organize (default read).'),
  bookmarkId: itemId.optional(),
  label: z.string().optional(),
  note: z.string().optional(),
  representation: z.enum(['original', 'translation']).optional().describe('For bookmark create.'),
  modules: z.array(itemId).optional().describe('Module IDs for profile_update.'),
  loreContext: openObject
    .nullable()
    .optional()
    .describe('Lore context override for profile_update.'),
  authorNote: z.string().max(32_000).optional().describe('Chat author note for profile_update.'),
  request: z.string().optional().describe('Draft user request for preview.'),
  contains: z.string().optional().describe('Substring filter for preview.'),
  expectedPromptHash: z.string().max(128).optional().describe('Prompt hash guard for preview.'),
  message: nonNegInt.optional().describe('0-based message index for preview.'),
  textOffset: nonNegInt.optional(),
  textLimit: z.int().min(1).max(64_000).optional(),
});

export const chatManageTool: MultiActionToolDef<
  typeof chatManageSchema,
  (typeof CHAT_MANAGE_ACTIONS)[number]
> = {
  kind: 'multi',
  name: 'chat_manage',
  description:
    'Manage chats: list, read scene index, create/rename/fork/delete, manage bookmarks (bookmarkAction) or bot folders/pins/default persona (organizeAction), read/update chat profile, or preview assembled prompt.',
  schema: chatManageSchema,
  actionNames: CHAT_MANAGE_ACTIONS,
  mcpExposed: true,
  mcpReadBudgetNote: true,
  actions: {
    list: {
      effects: { readOnly: true, receipt: false, mcp: 'read' },
      handler: (args, ctx) => listHelperChats(ctx.store, omitAction(args)),
    },
    read: {
      effects: { readOnly: true, receipt: false, mcp: 'read', chatScoped: true },
      handler: (args, ctx) =>
        readHelperChatIndex(ctx.store, ctx.requireChatId(args), omitChatAndAction(args)),
    },
    create: {
      effects: { readOnly: false, receipt: true, mcp: false },
      handler: (args, ctx, rawArgs) => {
        const helper = requireHelperContext(ctx, 'chat_manage create');
        let created: ReturnType<typeof createHelperChat> | undefined;
        const result = helper.runMutation('chat_manage', rawArgs, undefined, () => {
          created = createHelperChat(
            helper.store,
            helper.workspace,
            helper.task,
            helper.receiptId,
            omitAction(args)
          );
          return created.result;
        });
        if (created) {
          helper.effects.chatCreated?.(String(result.chatId), created.autoTitle);
          if (created.run?.status === 'queued') helper.effects.storyStarted?.({ run: created.run });
        }
        return result;
      },
    },
    rename: {
      effects: { readOnly: false, receipt: true, mcp: 'full', chatScoped: true },
      handler: (args, ctx, rawArgs) => {
        const targetChat = ctx.requireChatId(args);
        const rest = omitChatAndAction(args);
        return ctx.runMutation('chat_manage', rawArgs, undefined, () =>
          ctx.store.renameChat(
            targetChat,
            chatTitle(rest.title),
            number(rest.expectedRevision, 'title revision', 0)
          )
        );
      },
    },
    fork: {
      effects: {
        readOnly: false,
        receipt: true,
        mcp: 'full',
        chatScoped: true,
        writingSnapshot: true,
      },
      handler: (args, ctx, rawArgs) => {
        const targetChat = ctx.requireChatId(args);
        const rest = omitChatAndAction(args);
        return ctx.runMutation('chat_manage', rawArgs, undefined, () => {
          const sourceId = text(rest.sourceId, 'source ID', 100);
          if (ctx.mode === 'helper') {
            if (!ctx.task.snapshot.writing?.history.some((source) => source.revision === sourceId))
              throw new HelperToolError(403, 'SOURCE_OUTSIDE_SCOPE');
          } else {
            const chat = ctx.store.chat(targetChat);
            if (
              !ctx.store.history(chat.headRevision).some((source) => source.revision === sourceId)
            )
              throw new HelperToolError(403, 'SOURCE_OUTSIDE_SCOPE');
          }
          const forked = forkChat(ctx.store, targetChat, {
            fromRevision: sourceId,
            idempotencyKey:
              ctx.mode === 'helper' ? `helper:${ctx.operationId}` : `mcp:${randomUUID()}`,
            ...(rest.title === undefined ? {} : { title: chatTitle(rest.title) }),
          });
          ctx.effects.chatChanged(forked.id);
          return forked;
        });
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
        fields(rest, ['chatId']);
        if (rest.chatId === undefined)
          throw new HelperToolError(400, 'INVALID_ARGUMENTS', 'missing argument chatId');
        const chatId = text(rest.chatId, 'chat ID', 100);
        if (
          ctx.mode === 'helper' &&
          ctx.task.snapshot.scope.kind === 'chat' &&
          ctx.task.snapshot.scope.chatId === chatId
        ) {
          throw new HelperToolError(
            409,
            'CURRENT_CHAT_DELETION',
            'deleting this chat would also delete this helper conversation and the task making the call. Tell the owner to delete it from the chat list, or from a helper conversation in the library.'
          );
        }
        const result = ctx.runMutation('chat_manage', rawArgs, undefined, () => {
          const { result: deleted, titleRevision } = deleteListedChat(ctx.store, chatId);
          if (ctx.mode === 'helper') {
            ctx.effects.recordResult?.({
              receiptId: ctx.receiptId,
              operation: 'chat.delete',
              requestedTargets: 1,
              targets: [
                { kind: 'chat', id: chatId, title: deleted.title, revision: titleRevision },
              ],
            });
          }
          return deleted;
        });
        ctx.effects.chatDeleted(result.chatId);
        return result;
      },
    },
    bookmark: {
      effects: {
        readOnly: (args) => args.bookmarkAction === undefined || args.bookmarkAction === 'read',
        receipt: (args) => args.bookmarkAction !== undefined && args.bookmarkAction !== 'read',
        confirm: (args) => (args.bookmarkAction === 'delete' ? 'delete' : false),
        deletes: (args) => args.bookmarkAction === 'delete',
        mcp: 'full',
        chatScoped: true,
      },
      handler: (args, ctx, rawArgs) => {
        const targetChat = ctx.requireChatId(args);
        const { bookmarkAction, ...bmRest } = omitChatAndAction(args);
        if (bookmarkAction === undefined || bookmarkAction === 'read') {
          fields(bmRest, []);
          return readChatBookmarks(ctx.store, targetChat);
        }
        const bmArgs: Record<string, unknown> = {
          ...bmRest,
          action: bookmarkAction === 'create' ? 'add' : bookmarkAction,
        };
        if (bmArgs.bookmarkId !== undefined) {
          bmArgs.id = bmArgs.bookmarkId;
          delete bmArgs.bookmarkId;
        }
        if (bmArgs.label !== undefined) {
          if (bmArgs.title === undefined) bmArgs.title = bmArgs.label;
          delete bmArgs.label;
        }
        const receiptId = ctx.mode === 'helper' ? ctx.receiptId : `mcp:${randomUUID()}`;
        const result = ctx.runMutation('chat_manage', rawArgs, targetChat, () =>
          changeBookmark(
            ctx.store,
            ctx.mode === 'helper' ? ctx.workspace : undefined,
            ctx.mode === 'helper' ? ctx.task : undefined,
            receiptId,
            targetChat,
            bmArgs
          )
        );
        if (result.changed) ctx.effects.chatChanged(targetChat);
        return result;
      },
    },
    organize: {
      effects: {
        readOnly: (args) => args.organizeAction === undefined || args.organizeAction === 'read',
        receipt: (args) => args.organizeAction !== undefined && args.organizeAction !== 'read',
        deletes: false,
        mcp: 'full',
      },
      handler: (args, ctx, rawArgs) => {
        const { action: _action, organizeAction, ...orgRest } = args;
        const orgArgs = { action: organizeAction ?? 'read', ...orgRest };
        if (orgArgs.action === 'read') return readHelperChatOrganization(ctx.store, orgArgs);
        const receiptId = ctx.mode === 'helper' ? ctx.receiptId : `mcp:${randomUUID()}`;
        const result = ctx.runMutation('chat_manage', rawArgs, undefined, () =>
          applyHelperChatOrganization(
            ctx.store,
            ctx.mode === 'helper' ? ctx.workspace : undefined,
            ctx.mode === 'helper' ? ctx.task : undefined,
            receiptId,
            orgArgs
          )
        );
        for (const changedId of result.changedChatIds) ctx.effects.chatChanged(changedId);
        return result;
      },
    },
    profile_read: {
      effects: { readOnly: true, receipt: false, mcp: 'read', chatScoped: true },
      handler: (args, ctx) =>
        readChatProfile(ctx.store, ctx.requireChatId(args), omitChatAndAction(args)),
    },
    profile_update: {
      effects: { readOnly: false, receipt: true, mcp: 'full', chatScoped: true },
      handler: (args, ctx, rawArgs) => {
        const targetChat = ctx.requireChatId(args);
        const receiptId = ctx.mode === 'helper' ? ctx.receiptId : `mcp:${randomUUID()}`;
        const result = ctx.runMutation('chat_manage', rawArgs, targetChat, () =>
          updateChatProfile(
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
    preview: {
      effects: { readOnly: true, receipt: false, mcp: 'read', chatScoped: true },
      handler: (args, ctx) =>
        readChatPreview(ctx.store, ctx.requireChatId(args), omitChatAndAction(args), ctx.readFit),
    },
  },
};
