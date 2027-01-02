import { createHash, randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { chatEndpoints, type ForkChat } from '#contracts';
import { chatOperations } from '#contracts/operations';
import { AppError } from '../app-errors.js';
import { captureChatCopy, restoreChatCopy } from './chat-copy.js';
import { registerEndpoint } from '../endpoint.js';
import { HttpError } from '../request-validation.js';
import type { Chat, Store } from '../store.js';

const COPY_LABEL = '사본';
const COPY_SUFFIX_RUNS = /(?: \((?:사본|copy|コピー|副本)(?: [1-9]\d*)?\))+/gu;

function numberedCopyTitle(store: Store, title: string): string {
  const base =
    title.replace(COPY_SUFFIX_RUNS, (run, offset) =>
      offset + run.length === title.length ? '' : run
    ) || title;
  let last = 0;
  for (const row of store.db.prepare('SELECT title FROM chats').all()) {
    const existing = String(row.title);
    const match = existing.match(/ \(([^\s()]+) ([1-9]\d*)\)$/u);
    if (!match || match[1] !== COPY_LABEL || existing.slice(0, match.index) !== base) continue;
    const number = Number(match[2]);
    if (Number.isSafeInteger(number)) last = Math.max(last, number);
  }
  return `${base} (${COPY_LABEL} ${last + 1})`;
}

export function forkChat(
  store: Store,
  chatId: string,
  {
    fromRevision: sourceId,
    title,
    titleLocale: _titleLocale,
    idempotencyKey: requestKey,
  }: Omit<ForkChat, 'chatId'>
): Chat {
  const requestedTitle = title ?? null;
  const command = createHash('sha256')
    .update(JSON.stringify({ chatId, sourceId, title: requestedTitle }))
    .digest('hex');
  return store.transaction(() => {
    const effectiveKey = requestKey ?? randomUUID();
    const receiptKey = `transcript:copy:${effectiveKey}`;
    if (requestKey !== undefined) {
      const row = store.db
        .prepare('SELECT result FROM import_operations WHERE key=?')
        .get(receiptKey);
      const saved = row
        ? (JSON.parse(String(row.result)) as { chatId: string; forkCommand?: string })
        : undefined;
      if (saved) {
        /** @deprecated 1.x compat for pre-forkCommand copy receipts (scheduled for v2.0 removal). */
        if (!saved.forkCommand || typeof saved.chatId !== 'string' || !saved.chatId.trim())
          throw new AppError(409, 'CHAT_COPY_RECEIPT_UNVERIFIED');
        if (saved.forkCommand !== command)
          throw new HttpError(409, 'Idempotency key reused with different command');
        if (!store.db.prepare('SELECT 1 FROM chats WHERE id=?').get(saved.chatId))
          throw new AppError(410, 'CHAT_COPY_REMOVED');
        return store.chat(saved.chatId);
      }
    }
    const original = store.writableChat(chatId);
    if (sourceId !== null) store.writableSource(sourceId);
    const nextTitle = requestedTitle ?? numberedCopyTitle(store, original.title);
    const copy = captureChatCopy(store, chatId, sourceId);
    const restored = restoreChatCopy(store, copy, `copy:${effectiveKey}`, nextTitle);
    if (requestKey !== undefined) {
      store.db
        .prepare(
          "UPDATE import_operations SET result=json_set(result,'$.forkCommand',?) WHERE key=?"
        )
        .run(command, receiptKey);
    } else {
      store.db.prepare('DELETE FROM import_operations WHERE key=?').run(receiptKey);
    }
    store.db
      .prepare('UPDATE chats SET forked_from_chat_id=?, forked_from_source_id=? WHERE id=?')
      .run(chatId, sourceId, restored.id);
    store.event(
      restored.id,
      'chat.forked',
      JSON.stringify({ chatId, fromRevision: sourceId, title: nextTitle })
    );
    return store.chat(restored.id);
  });
}

export function chatForkRoutes(
  app: FastifyInstance,
  store: Store,
  publish: (chatId: string) => void
) {
  registerEndpoint(
    app,
    chatEndpoints.forkChat,
    chatOperations.forkChat,
    ({ chatId, ...change }) => {
      const chat = forkChat(store, chatId, change);
      publish(chat.id);
      return chat;
    }
  );
}
