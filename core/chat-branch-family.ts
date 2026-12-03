import type { Chat } from './types.js';

export type ChatBranchEntry<T extends Pick<Chat, 'id' | 'title' | 'forkedFromChatId'> = Chat> = {
  chat: T;
  depth: number;
  isOrigin: boolean;
  parentTitle?: string;
};

export function resolveChatBranchFamily<T extends Pick<Chat, 'id' | 'title' | 'forkedFromChatId'>>(
  chats: readonly T[],
  currentChat: T | null | undefined
): ChatBranchEntry<T>[] {
  if (!currentChat) return [];

  const ordered: T[] = [];
  const byId = new Map<string, T>();
  for (const chat of chats) {
    if (byId.has(chat.id)) continue;
    byId.set(chat.id, chat);
    ordered.push(chat);
  }
  if (!byId.has(currentChat.id)) {
    byId.set(currentChat.id, currentChat);
    ordered.push(currentChat);
  }

  const childrenByParent = new Map<string, T[]>();
  for (const chat of ordered) {
    if (!chat.forkedFromChatId || chat.forkedFromChatId === chat.id) continue;
    const list = childrenByParent.get(chat.forkedFromChatId);
    if (list) list.push(chat);
    else childrenByParent.set(chat.forkedFromChatId, [chat]);
  }

  const ancestors = new Set<string>([currentChat.id]);
  let top = byId.get(currentChat.id)!;
  let cycleDetected = false;
  while (top.forkedFromChatId) {
    const parent = byId.get(top.forkedFromChatId);
    if (!parent) break;
    if (ancestors.has(parent.id)) {
      cycleDetected = true;
      break;
    }
    ancestors.add(parent.id);
    top = parent;
  }

  const missingOriginId =
    !cycleDetected && top.forkedFromChatId && !byId.has(top.forkedFromChatId)
      ? top.forkedFromChatId
      : null;

  const roots = missingOriginId
    ? ordered.filter((chat) => chat.forkedFromChatId === missingOriginId)
    : [top];

  const hasOrigin =
    !cycleDetected &&
    !missingOriginId &&
    !top.forkedFromChatId &&
    (childrenByParent.get(top.id)?.length ?? 0) > 0;

  const entries: ChatBranchEntry<T>[] = [];
  const visited = new Set<string>();

  const visit = (chat: T, depth: number, parentTitle?: string) => {
    if (visited.has(chat.id)) return;
    visited.add(chat.id);
    entries.push({
      chat,
      depth,
      isOrigin: hasOrigin && depth === 0 && chat.id === top.id,
      ...(parentTitle !== undefined ? { parentTitle } : {}),
    });
    for (const child of childrenByParent.get(chat.id) ?? []) {
      visit(child, depth + 1, chat.title);
    }
  };

  for (const root of roots) {
    visit(root, 0);
  }

  return entries;
}
