import { randomUUID } from 'node:crypto';
import { z } from 'zod/v4';
import { HelperToolError } from '../../app-errors.js';
import { forkChat } from '../../chat/chat-fork.js';
import { chatTitle, fields, number, text } from '../../request-validation.js';
import type { MultiActionToolDef } from '../agent-action-types.js';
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

const loreContextPolicySchema = z.looseObject({
  enabled: z.boolean().optional(),
  tokenEstimator: z.literal('o200k_base-text-v1').optional(),
  maxRetainedTokens: nonNegInt.optional(),
  maxRetainedEntries: nonNegInt.optional(),
  maxPinnedTokens: nonNegInt.optional(),
  judgment: z
    .looseObject({
      threshold: z.number().optional(),
      maxSelectedTokens: nonNegInt.optional(),
      maxInputTokens: nonNegInt.optional(),
    })
    .optional(),
});

const chatManageSchema = z.strictObject({
  action: z.enum(CHAT_MANAGE_ACTIONS),
  chatId: itemId.optional().describe('Target chat ID (defaults to active chat in-app).'),
  query: z.string().max(200).optional(),
  order: z.enum(['oldest', 'newest']).optional(),
  includePreview: z.boolean().optional(),
  includeRequest: z.boolean().optional(),
  offset: nonNegInt.optional(),
  limit: z.int().min(1).max(100).optional(),
  botId: itemId.optional(),
  persona: nullableId.optional().describe('Persona ID, null, inherit, or none.'),
  startId: nullableId.optional().describe('Opening ID (null for blank).'),
  title: z.string().min(1).max(200).optional().describe('Title for create/rename/fork/bookmark.'),
  beforeChatId: itemId.optional(),
  pinned: z.boolean().optional(),
  expectedRevision: nonNegInt
    .optional()
    .describe(
      'CAS revision (titleRevision for rename, profile revision for profile_update, bookmark revision for bookmark).'
    ),
  sourceId: itemId.optional().describe('Scene source ID for fork or bookmark.'),
  headRevision: itemId
    .nullable()
    .optional()
    .describe(
      'Optional branch scene ID to inspect with action=read (defaults to active chat head).'
    ),
  bookmarkAction: z.enum(['read', 'create', 'update', 'delete']).optional(),
  organizeAction: z.enum(['read', 'move', 'pin', 'set-default-persona']).optional(),
  bookmarkId: itemId.optional().describe('Bookmark ID for bookmarkAction=update|delete.'),
  label: z.string().optional().describe('Alias of title for bookmarkAction=create|update.'),
  note: z.string().optional(),
  representation: z.enum(['original', 'translation']).optional(),
  modules: z.array(itemId).optional(),
  loreContext: loreContextPolicySchema
    .nullable()
    .optional()
    .describe('Lore context retention policy for profile_update (null resets to defaults).'),
  authorNote: z.string().max(32_000).optional(),
  request: z.string().optional(),
  contains: z.string().optional(),
  expectedPromptHash: z.string().max(128).optional(),
  message: nonNegInt.optional(),
  textOffset: nonNegInt.optional(),
  textLimit: z.int().min(1).max(200_000).optional(),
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
      effects: { readOnly: false, receipt: true, mcp: 'full' },
      handler: (args, ctx, rawArgs) => {
        let created: ReturnType<typeof createHelperChat> | undefined;
        const result = ctx.runMutation('chat_manage', rawArgs, undefined, () => {
          created = createHelperChat(ctx.store, `${ctx.mode}:${randomUUID()}`, omitAction(args), {
            mcp: ctx.mode === 'mcp',
          });
          return created.result;
        });
        if (created) {
          if (ctx.mode === 'acp') {
            ctx.effects.chatCreated?.(String(result.chatId), created.autoTitle);
            if (created.run?.status === 'queued') ctx.effects.storyStarted?.({ run: created.run });
          } else {
            ctx.effects.chatChanged(String(result.chatId));
          }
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
          ctx.store.transaction(() => {
            const expectedRevision =
              rest.expectedRevision === undefined
                ? (ctx.store.chat(targetChat).titleRevision ?? 0)
                : number(rest.expectedRevision, 'title revision', 0);
            return ctx.store.renameChat(targetChat, chatTitle(rest.title), expectedRevision);
          })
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
          ctx.store.chat(targetChat);
          let ownedByChat = false;
          try {
            ownedByChat = ctx.store.sourceMetadata(sourceId).chatId === targetChat;
          } catch {
            ownedByChat = false;
          }
          if (!ownedByChat) throw new HelperToolError(403, 'SOURCE_OUTSIDE_SCOPE');
          const forked = forkChat(ctx.store, targetChat, {
            fromRevision: sourceId,
            idempotencyKey: `${ctx.mode}:${randomUUID()}`,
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
        if (ctx.mode === 'acp' && ctx.activeChatId === chatId) {
          throw new HelperToolError(
            409,
            'CURRENT_CHAT_DELETION',
            'deleting this chat would also delete this helper conversation. Tell the owner to delete it from the chat list, or from a library helper session.'
          );
        }
        const result = ctx.runMutation(
          'chat_manage',
          rawArgs,
          undefined,
          () => deleteListedChat(ctx.store, chatId).result
        );
        ctx.effects.chatDeleted(result.chatId);
        return result;
      },
    },
    bookmark: {
      effects: {
        readOnly: (args) => args.bookmarkAction === undefined || args.bookmarkAction === 'read',
        receipt: (args) => args.bookmarkAction !== undefined && args.bookmarkAction !== 'read',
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
        const receiptId = `${ctx.mode}:${randomUUID()}`;
        const result = ctx.runMutation('chat_manage', rawArgs, targetChat, () =>
          changeBookmark(ctx.store, receiptId, targetChat, bmArgs)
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
        const result = ctx.runMutation('chat_manage', rawArgs, undefined, () =>
          applyHelperChatOrganization(ctx.store, orgArgs)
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
        const result = ctx.runMutation('chat_manage', rawArgs, targetChat, () =>
          updateChatProfile(ctx.store, targetChat, omitChatAndAction(args))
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
