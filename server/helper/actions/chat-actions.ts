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
  action: z
    .enum(CHAT_MANAGE_ACTIONS)
    .describe(
      'list, read, create, rename, fork, delete, bookmark, organize, profile_read, profile_update, or preview.'
    ),
  chatId: itemId.optional().describe('Target chat ID.'),
  query: z.string().max(200).optional().describe('Title search filter for list.'),
  order: z.enum(['oldest', 'newest']).optional().describe('Scene sort order for read.'),
  includePreview: z.boolean().optional().describe('Include short scene excerpts in read.'),
  includeRequest: z.boolean().optional().describe('Include scene requests in read.'),
  offset: nonNegInt.optional().describe('Pagination offset.'),
  limit: z.int().min(1).max(100).optional().describe('Max items per page (1-100).'),
  botId: itemId.optional().describe('Bot content ID for create or organize.'),
  persona: nullableId.optional().describe('Persona content ID (or null/inherit/none).'),
  startId: nullableId.optional().describe('Bot opening start ID (or null for blank).'),
  title: z.string().min(1).max(200).optional().describe('Chat, folder, or bookmark title.'),
  folderId: nullableId.optional().describe('Chat folder ID, or null for root.'),
  beforeChatId: itemId.optional().describe('Sibling chat ID when reordering via organize move.'),
  pinned: z.boolean().optional().describe('Pin state for organize pin.'),
  defaultPersona: nullableId.optional().describe('Default persona ID for folder.'),
  expectedRevision: nonNegInt.optional().describe('CAS revision for mutation.'),
  sourceId: itemId.optional().describe('Scene source ID for fork or bookmark.'),
  bookmarkAction: z
    .enum(['read', 'create', 'update', 'delete'])
    .optional()
    .describe('Sub-action when action=bookmark (default read).'),
  organizeAction: z
    .enum([
      'read',
      'create-folder',
      'update-folder',
      'delete-folder',
      'move',
      'pin',
      'set-default-persona',
    ])
    .optional()
    .describe('Sub-action when action=organize (default read).'),
  bookmarkId: itemId.optional().describe('Bookmark ID for update/delete.'),
  label: z.string().optional().describe('Bookmark label.'),
  note: z.string().optional().describe('Bookmark note.'),
  body: openObject.optional().describe('Additional structured update payload.'),
  message: nonNegInt.optional().describe('Zero-based compiled message index for preview.'),
  textOffset: nonNegInt.optional().describe('UTF-16 text offset for preview message.'),
  textLimit: z.int().min(1).max(10_000).optional().describe('UTF-16 text limit for preview.'),
});

export const chatManageTool: MultiActionToolDef<
  typeof chatManageSchema,
  (typeof CHAT_MANAGE_ACTIONS)[number]
> = {
  kind: 'multi',
  name: 'chat_manage',
  description:
    'Manage chats: list, read (scene index), create, rename, fork, delete (permanent), bookmark (bookmarkAction=read|create|update|delete), organize bot chat folders/pins/default persona (organizeAction=read|create-folder|update-folder|delete-folder|move|pin|set-default-persona), profile_read/profile_update (attached persona/modules/lore policy), preview (assembled prompt).',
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
        mcp: false,
        chatScoped: true,
        writingSnapshot: true,
      },
      handler: (args, ctx, rawArgs) => {
        const helper = requireHelperContext(ctx, 'chat_manage fork');
        const targetChat = helper.requireChatId(args);
        const rest = omitChatAndAction(args);
        return helper.runMutation('chat_manage', rawArgs, undefined, () => {
          const sourceId = text(rest.sourceId, 'source ID', 100);
          if (!helper.task.snapshot.writing?.history.some((source) => source.revision === sourceId))
            throw new HelperToolError(403, 'SOURCE_OUTSIDE_SCOPE');
          return forkChat(helper.store, targetChat, {
            fromRevision: sourceId,
            idempotencyKey: `helper:${helper.operationId}`,
            ...(rest.title === undefined ? {} : { title: chatTitle(rest.title) }),
          });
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
        deletes: (args) => args.bookmarkAction === 'delete',
        mcp: 'read',
        chatScoped: true,
      },
      handler: (args, ctx, rawArgs) => {
        const targetChat = ctx.requireChatId(args);
        const { bookmarkAction, ...bmRest } = omitChatAndAction(args);
        if (bookmarkAction === undefined || bookmarkAction === 'read') {
          fields(bmRest, []);
          return readChatBookmarks(ctx.store, targetChat);
        }
        const helper = requireHelperContext(ctx, 'chat_manage bookmark');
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
        const result = helper.runMutation('chat_manage', rawArgs, targetChat, () =>
          changeBookmark(
            helper.store,
            helper.workspace,
            helper.task,
            helper.receiptId,
            targetChat,
            bmArgs
          )
        );
        if (result.changed) helper.effects.chatChanged(targetChat);
        return result;
      },
    },
    organize: {
      effects: {
        readOnly: (args) => args.organizeAction === undefined || args.organizeAction === 'read',
        receipt: (args) => args.organizeAction !== undefined && args.organizeAction !== 'read',
        deletes: (args) => args.organizeAction === 'delete-folder',
        mcp: 'read',
      },
      handler: (args, ctx, rawArgs) => {
        const { action: _action, organizeAction, ...orgRest } = args;
        const orgArgs = { action: organizeAction ?? 'read', ...orgRest };
        if (orgArgs.action === 'read') return readHelperChatOrganization(ctx.store, orgArgs);
        const helper = requireHelperContext(ctx, 'chat_manage organize');
        const result = helper.runMutation('chat_manage', rawArgs, undefined, () =>
          applyHelperChatOrganization(
            helper.store,
            helper.workspace,
            helper.task,
            helper.receiptId,
            orgArgs
          )
        );
        for (const changedId of result.changedChatIds) helper.effects.chatChanged(changedId);
        return result;
      },
    },
    profile_read: {
      effects: { readOnly: true, receipt: false, mcp: 'read', chatScoped: true },
      handler: (args, ctx) =>
        readChatProfile(ctx.store, ctx.requireChatId(args), omitChatAndAction(args)),
    },
    profile_update: {
      effects: { readOnly: false, receipt: true, mcp: false, chatScoped: true },
      handler: (args, ctx, rawArgs) => {
        const helper = requireHelperContext(ctx, 'chat_manage profile_update');
        const targetChat = helper.requireChatId(args);
        const result = helper.runMutation('chat_manage', rawArgs, targetChat, () =>
          updateChatProfile(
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
    preview: {
      effects: { readOnly: true, receipt: false, mcp: 'read', chatScoped: true },
      handler: (args, ctx) =>
        readChatPreview(ctx.store, ctx.requireChatId(args), omitChatAndAction(args), ctx.readFit),
    },
  },
};
