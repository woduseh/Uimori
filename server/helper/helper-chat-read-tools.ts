import { textTokenExcerpt } from '../../core/text-tokens.js';
import { HelperToolError } from '../app-errors.js';
import { helperSceneIndex } from '../chat/scene-branch-ops.js';
import { readEnabledSceneRequests } from '../chat/scene-context.js';
import { choice, fields, HttpError, number, text } from '../request-validation.js';
import type { Store } from '../store.js';
import { sceneTranslationState, sceneTranslations } from './helper-scene-tools.js';

const CHAT_READ_REQUEST_TOKENS = 200;

export function listHelperChats(store: Store, args: Record<string, unknown>) {
  fields(args, ['query', 'offset', 'limit']);
  const query =
    args.query === undefined ? '' : text(args.query, 'chat query', 200, true).toLowerCase();
  const offset = number(args.offset ?? 0, 'offset', 0);
  const limit = number(args.limit ?? 20, 'limit', 1, 100);
  const all = store.chats().filter((chat) => chat.title.toLowerCase().includes(query));
  const chats = all.slice(offset, offset + limit).map((chat) => ({
    id: chat.id,
    title: chat.title,
    headRevision: chat.headRevision,
    titleRevision: chat.titleRevision,
    lastActivityAt: chat.lastActivityAt,
  }));
  return {
    chats,
    total: all.length,
    nextOffset: offset + chats.length < all.length ? offset + chats.length : null,
  };
}

export function readHelperChatIndex(store: Store, chatId: string, args: Record<string, unknown>) {
  fields(args, ['includePreview', 'includeRequest', 'order', 'offset', 'limit', 'headRevision']);
  for (const key of ['includePreview', 'includeRequest'])
    if (args[key] !== undefined && typeof args[key] !== 'boolean')
      throw new HttpError(400, `Invalid ${key}`);
  const order =
    args.order === undefined ? 'oldest' : choice(args.order, ['oldest', 'newest'], 'scene order');
  const offset = number(args.offset ?? 0, 'offset', 0);
  const limit = number(args.limit ?? 50, 'limit', 1, 100);
  const chat = store.chat(chatId);
  let targetHead = chat.headRevision;
  if (args.headRevision !== undefined) {
    if (args.headRevision === null) {
      targetHead = null;
    } else {
      const requestedHead = text(args.headRevision, 'headRevision', 100);
      let owned = false;
      try {
        owned = store.sourceMetadata(requestedHead).chatId === chatId;
      } catch {
        owned = false;
      }
      if (!owned) {
        throw new HelperToolError(
          404,
          'SCENE_NOT_IN_CHAT',
          `Scene ${requestedHead} is not in chat ${chatId}.`
        );
      }
      targetHead = requestedHead;
    }
  }
  const { numbered, treeRows } = helperSceneIndex(store, chatId, targetHead);
  const totalAllBranches = treeRows.length;
  const ordered = order === 'newest' ? numbered.reverse() : numbered;
  const page = ordered.slice(offset, offset + limit);
  const ids = page.map(({ item }) => item.id);
  const requests = readEnabledSceneRequests(store, args.includeRequest ? ids : []);
  const sources = store.sourcesBatch(ids);
  const translations = sceneTranslations(store, sources);
  const messages = sources.map((source, index) => {
    const { item, sceneEnabled, sceneNumber, readerNumber, isOpening } = page[index]!;
    const requestText = requests.get(item.id);
    return {
      id: item.id,
      hash: source.hash === item.originalHash ? undefined : source.hash,
      sceneNumber,
      readerNumber,
      isOpening,
      sceneEnabled,
      requestEnabled: item.requestEnabled !== 0,
      contextRevision: item.contextRevision ?? 0,
      editRevision: source.editRevision ?? 0,
      translation: sceneTranslationState(source, translations.get(item.id)),
      originalLength: source.text.length,
      ...(item.title ? { title: item.title } : {}),
      ...(args.includePreview ? { preview: textTokenExcerpt(source.text, 60).text } : {}),
      ...(args.includeRequest
        ? {
            request:
              typeof requestText === 'string'
                ? textTokenExcerpt(requestText, CHAT_READ_REQUEST_TOKENS).text
                : null,
          }
        : {}),
    };
  });
  return {
    chat,
    inspectedHeadRevision: targetHead,
    messages,
    total: numbered.length,
    totalAllBranches,
    hasAlternateBranches: totalAllBranches > numbered.length,
    nextOffset: offset + limit < numbered.length ? offset + limit : null,
  };
}
