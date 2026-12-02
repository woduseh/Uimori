import { createHash } from 'node:crypto';
import type { HelperTask } from '../../core/helper.js';
import type { Content } from '../../core/product.js';
import type { Run } from '../../core/types.js';
import { assertChatIdleForDeletion, deleteChat } from '../chat/chat-deletion.js';
import { createChat } from '../chat/chat-creation.js';
import { recordHelperTaskResult } from './helper-task-results.js';
import type { HelperWorkspace } from './helper-workspace.js';
import { createPackageStart } from '../library/package-start.js';
import { HelperToolError } from '../app-errors.js';
import { fields, record, text } from '../request-validation.js';
import type { Store } from '../store.js';

function bot(store: Store, botId: string) {
  const content = store.product.available('content', botId);
  if (content.kind !== 'bot')
    throw new HelperToolError(400, 'NOT_A_BOT', `${botId} is a ${content.kind}.`);
  return content;
}

function persona(store: Store, value: unknown) {
  if (value === undefined) return {};
  if (value === null) return { persona: null };
  const personaId = text(value, 'persona ID', 100);
  const content = store.product.available('content', personaId);
  if (content.kind !== 'persona')
    throw new HelperToolError(400, 'NOT_A_PERSONA', `${personaId} is a ${content.kind}.`);
  return { persona: { id: content.id, revision: content.revision } };
}

function openingId(content: Content, value: unknown) {
  const starts = content.package?.starts ?? [];
  if (value === null) return null;
  if (value !== undefined) {
    const startId = text(value, 'start ID', 100);
    if (!starts.some((start) => start.id === startId))
      throw new HelperToolError(400, 'PACKAGE_START_NOT_FOUND', `the bot has no start ${startId}.`);
    return startId;
  }
  if (starts.some((start) => start.id === 'start-0')) return 'start-0';
  return starts.length === 1 ? starts[0]!.id : null;
}

export function createHelperChat(
  store: Store,
  workspace: HelperWorkspace | undefined,
  task: Pick<HelperTask, 'id' | 'conversationId'> | undefined,
  receiptId: string,
  value: unknown,
  options?: { mcp?: boolean }
): { result: Record<string, unknown>; run: Run | null; autoTitle: boolean } {
  const args = record(value);
  fields(args, ['botId', 'persona', 'startId', 'title']);
  const owner = bot(store, text(args.botId, 'bot ID', 100));
  const startId = openingId(owner, args.startId);
  if (options?.mcp && startId) {
    const selected = owner.package?.starts?.find((start) => start.id === startId);
    if (!selected || selected.mode !== 'authored') {
      throw new HelperToolError(
        403,
        'MCP_OPERATION_UNAVAILABLE',
        'Opening starts that generate with a paid model are only available inside the Uimori app.'
      );
    }
  }
  const { chat, autoTitle } = createChat(store, {
    title: args.title ?? owner.title,
    autoTitle: options?.mcp ? false : args.title === undefined,
    botId: owner.id,
    ...persona(store, args.persona),
  });
  const run = startId
    ? createPackageStart(store, chat.id, {
        packageId: owner.id,
        packageRevision: owner.revision,
        startId,
        expectedSettingsRevision: chat.settingsRevision,
        expectedProfileRevision: store.product.profile(chat.id).revision,
        idempotencyKey: `helper:${createHash('sha256').update(receiptId).digest('hex')}`,
      }).run
    : null;
  const created = store.chat(chat.id);
  const profile = store.product.profile(chat.id);
  if (workspace && task) {
    recordHelperTaskResult(workspace, task, {
      receiptId,
      operation: 'chat.create',
      requestedTargets: 1,
      targets: [
        {
          kind: 'chat',
          id: created.id,
          title: created.title,
          revision: created.titleRevision ?? 0,
        },
      ],
    });
  }
  return {
    result: {
      chatId: created.id,
      title: created.title,
      botId: owner.id,
      startId,
      headRevision: created.headRevision,
      titleRevision: created.titleRevision,
      settingsRevision: created.settingsRevision,
      profileRevision: profile.revision,
      ...(run ? { openingRun: { id: run.id, status: run.status } } : {}),
    },
    run,
    autoTitle,
  };
}

export function deleteHelperChat(
  store: Store,
  workspace: HelperWorkspace,
  task: Pick<HelperTask, 'id' | 'conversationId' | 'snapshot'>,
  receiptId: string,
  value: unknown
) {
  const args = record(value);
  fields(args, ['chatId']);
  const chatId = text(args.chatId, 'chat ID', 100);
  const scope = task.snapshot.scope;
  if (scope.kind === 'chat' && scope.chatId === chatId)
    throw new HelperToolError(
      409,
      'CURRENT_CHAT_DELETION',
      'deleting this chat would also delete this helper conversation and the task making the call. Tell the owner to delete it from the chat list, or from a helper conversation in the library.'
    );
  const { result, titleRevision } = deleteListedChat(store, chatId);
  recordHelperTaskResult(workspace, task, {
    receiptId,
    operation: 'chat.delete',
    requestedTargets: 1,
    targets: [{ kind: 'chat', id: chatId, title: result.title, revision: titleRevision }],
  });
  return result;
}

export function deleteListedChat(store: Store, chatId: string) {
  const chat = store.writableChat(chatId);
  assertChatIdleForDeletion(store, chatId);
  const conversations = Number(
    store.db.prepare('SELECT COUNT(*) AS n FROM helper_conversations WHERE chat_id=?').get(chatId)
      ?.n ?? 0
  );
  deleteChat(store, chatId);
  return {
    titleRevision: chat.titleRevision ?? 0,
    result: {
      deleted: true,
      chatId,
      title: chat.title,
      deletedHelperConversations: conversations,
    },
  };
}
