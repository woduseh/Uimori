import { useState } from 'react';

import { ActivitySection } from './ActivitySection.js';
import { ChatActionMenu, ChatTitleDialog } from '../story/ChatActionMenu.js';
import { ContentAvatar } from '../library/ContentAvatar.js';
import type { Chat } from '../../../core/types.js';
import type { Library } from '../../../core/product.js';
import { ChatNavigationLink } from './ChatNavigationLink.js';
import './activity-navigation.css';

export function pinnedChats(chats: Chat[]) {
  return chats
    .filter((chat) => chat.pinnedAt)
    .toSorted((a, b) => b.pinnedAt!.localeCompare(a.pinnedAt!) || a.id.localeCompare(b.id));
}

export function PinnedChats({
  chats,
  library,
  selected,
  runningChatIds,
  onSelect,
  onCopyChat,
  copyingChats,
  onChatsChanged,
  onError,
}: {
  chats: Chat[];
  library: Library | null;
  selected: string;
  runningChatIds?: ReadonlySet<string>;
  onSelect: (id: string) => void;
  onCopyChat?: (chatId: string) => void;
  copyingChats?: string[];
  onChatsChanged: () => Promise<void>;
  onError: (error: string | null) => void;
}) {
  const [renamingChatId, setRenamingChatId] = useState<string | null>(null);
  const pinned = pinnedChats(chats);
  if (!pinned.length) return null;
  const botOf = (chat: Chat) => library?.contents.find((bot) => bot.id === chat.botId);
  return (
    <div className="pinned-chats">
      <ActivitySection id="pinned" label={'고정됨'} total={pinned.length}>
        {(limit) =>
          pinned.slice(0, limit).map((chat) => {
            const bot = botOf(chat);
            const botName = bot?.title ?? '봇';
            return (
              <div className="activity-nav-chat-row" key={chat.id} data-pinned-chat-id={chat.id}>
                <ChatNavigationLink
                  chatId={chat.id}
                  className={`activity-nav-link${selected === chat.id ? ' selected' : ''}`}
                  selected={selected === chat.id}
                  onSelect={onSelect}
                >
                  <ContentAvatar content={bot} className="chat-row-avatar" />
                  <span className="activity-nav-copy">
                    <strong>{chat.title || '이름 없는 채팅'}</strong>
                    <small>{botName}</small>
                  </span>
                </ChatNavigationLink>
                <ChatActionMenu
                  chat={chat}
                  disabled={runningChatIds?.has(chat.id)}
                  onCopyChat={onCopyChat}
                  copying={copyingChats?.includes(chat.id)}
                  onRename={() => setRenamingChatId(chat.id)}
                  onChatsChanged={onChatsChanged}
                  onError={onError}
                />
              </div>
            );
          })
        }
      </ActivitySection>
      <ChatTitleDialog
        chat={chats.find((chat) => chat.id === renamingChatId)}
        onChatsChanged={onChatsChanged}
        onClose={() => setRenamingChatId(null)}
      />
    </div>
  );
}
