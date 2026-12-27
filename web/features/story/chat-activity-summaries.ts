import type { Chat } from '../../../core/types.js';
import { formatNumber } from '../../lib/format.js';
import type { ChatActivityCount } from '../../../core/chat-activity.js';

type ChatActivitySummary = { count: number; label: string };

const kindLabels: Record<ChatActivityCount['kind'], string> = {
  main: '원문 생성',
  translation: '번역',
  status: '상태 표현',
  illustration: '삽화',
};

export function chatActivitySummaries(
  rows: ChatActivityCount[]
): Record<string, ChatActivitySummary> {
  const result: Record<string, ChatActivitySummary> = {};
  for (const row of rows) {
    const previous = result[row.chatId];
    result[row.chatId] = {
      count: (previous?.count ?? 0) + row.count,
      label: [previous?.label, `${kindLabels[row.kind]} ${formatNumber(row.count)}개`]
        .filter(Boolean)
        .join(', '),
    };
  }
  return result;
}

type BotChats = { latest: Chat; ordered: Chat[] };
export type ChatsByBot = ReadonlyMap<string, BotChats>;

// Keep manual ordering independent from activity. Reading an old chat does not
// make it the next one to resume, and sorting never mutates the query result.
export function indexChatsByBot(chats: readonly Chat[]): ChatsByBot {
  const groups = new Map<string, BotChats>();
  for (const chat of chats) {
    const group = groups.get(chat.botId);
    if (!group) {
      groups.set(chat.botId, { latest: chat, ordered: [chat] });
      continue;
    }
    group.ordered.push(chat);
    if ((chat.lastActivityAt ?? '') > (group.latest.lastActivityAt ?? '')) group.latest = chat;
  }
  for (const { ordered } of groups.values())
    ordered.sort((a, b) => (a.sortPosition ?? 0) - (b.sortPosition ?? 0));
  return groups;
}
