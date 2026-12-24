import { useQueryClient } from '@tanstack/react-query';
import type { DragEvent, HTMLAttributes, MouseEvent } from 'react';
import { useEffect, useRef, useState } from 'react';
import { chatEndpoints, libraryEndpoints } from '#contracts';
import { isNativeWorkContent, type Content, type Library } from '../../../core/product.js';
import type { ReaderTarget } from '../../../core/reader-target.js';
import type { Chat } from '../../../core/types.js';
import { ActionMenu } from '../../ui/ActionMenu.js';
import { callEndpoint } from '../../lib/api.js';
import { toUiMessage } from '../../lib/api-errors.js';
import { queryKeys } from '../../lib/query-client.js';
import { BotDefaultPersona } from './BotDefaultPersona.js';
import { ChatActionMenu, ChatTitleDialog } from '../story/ChatActionMenu.js';
import { ContentAvatar } from '../library/ContentAvatar.js';
import type { chatActivitySummaries } from '../story/chat-activity-summaries.js';
import { Dialog } from '../../ui/Dialog.js';
import { prefetchChatReader } from '../story/useReaderLoader.js';
import { ManuscriptSearchPanel } from './deferred-panels.js';
import { formatNumber } from '../../lib/format.js';
import { IconButton } from '../../ui/IconButton.js';
import {
  AddIcon,
  EditIcon,
  ExpandIcon,
  LibraryIcon,
  NewChatIcon,
  RunningIcon,
  SearchIcon,
  ThemeIcon,
} from '../../ui/ui-icons.js';
import { useAction } from '../../lib/useAction.js';
import './bot-navigation.css';

type LibraryDestination = 'bot' | 'persona' | 'module' | 'prompts' | 'illustrations';
export type Props = {
  library: Library | null;
  chats: Chat[];
  selected: string;
  destination: 'story' | 'library';
  onSelect: (id: string, target?: ReaderTarget) => void;
  onNew: (bot: Content) => void;
  onConfigureNew?: (bot: Content) => void;
  onImportChat?: (bot: Content) => void;
  onLibrary: (tab: LibraryDestination) => void;
  onChatsChanged: () => Promise<void>;
  onCopyChat?: (chatId: string) => void;
  copyingChats?: string[];
  onError: (error: string | null) => void;
  onSettings: () => void;
  onBotTheme?: (bot: Content) => void;
  onTasks: () => void;
  tasks: number;
};

function openFromMenu(event: MouseEvent<HTMLButtonElement>, run: () => void) {
  const menu = event.currentTarget.closest('details');
  if (menu) {
    menu.open = false;
    menu.querySelector('summary')?.focus();
  }
  run();
}

export function BotBranch(
  props: Props & {
    botId: string;
    expanded: boolean;
    onToggle: () => void;
    headingDrag?: HTMLAttributes<HTMLDivElement>;
    activities: ReturnType<typeof chatActivitySummaries>;
    duplicateTitle?: boolean;
    folderName?: string;
    chatFilter?: string;
  }
) {
  const {
    library,
    chats,
    selected,
    destination,
    onSelect,
    onNew,
    onLibrary,
    onChatsChanged,
    onError,
    tasks,
    botId,
    expanded,
    onToggle,
    headingDrag,
    activities,
    duplicateTitle = false,
    folderName,
    chatFilter = '',
  } = props;
  const queryClient = useQueryClient();
  const [searching, setSearching] = useState(false);
  const [editingDefaults, setEditingDefaults] = useState(false);
  const navAction = useAction();
  const { busy, error, reset: resetAction } = navAction;
  const [menuId, setMenuId] = useState<string | null>(null);
  const [visibleCount, setVisibleCount] = useState(5);
  const [dragId, setDragId] = useState<string | null>(null);
  const [dropBeforeId, setDropBeforeId] = useState<string | null | undefined>(undefined);
  const dragChat = useRef<Chat | null>(null);

  const currentBot = useRef(botId);
  currentBot.current = botId;
  const epoch = useRef(0);
  const bot = library?.contents.find((content) => content.id === botId);
  const allScoped = chats
    .filter((chat) => chat.botId === botId)
    .sort((a, b) => (a.sortPosition ?? 0) - (b.sortPosition ?? 0));
  const filterNeedle = chatFilter.trim().toLocaleLowerCase();
  const botTitleMatches =
    Boolean(filterNeedle) &&
    `${bot?.title ?? ''} ${folderName ?? ''}`.toLocaleLowerCase().includes(filterNeedle);
  const scoped =
    filterNeedle && !botTitleMatches
      ? allScoped.filter((chat) => chat.title.toLocaleLowerCase().includes(filterNeedle))
      : allScoped;
  const isWork = bot ? isNativeWorkContent(bot) : false;
  const kindLabel = isWork ? '작품' : 'Risu 카드';
  const showKindBadge = Boolean(bot && (isWork || duplicateTitle));
  const botTooltip = bot
    ? `${bot.title} (${kindLabel}${folderName ? `, ${folderName}` : ''})`
    : undefined;

  const prevBotId = useRef(botId);
  useEffect(() => {
    if (prevBotId.current === botId) return;
    prevBotId.current = botId;
    epoch.current++;
    setMenuId(null);
    setDragId(null);
    dragChat.current = null;
    setDropBeforeId(undefined);
    setVisibleCount(5);
    resetAction();
  }, [botId, resetAction]);

  async function perform(action: () => Promise<unknown>) {
    const owner = botId;
    await navAction.run(
      async () => {
        try {
          await action();
          await onChatsChanged();
        } catch (reason) {
          const message = toUiMessage(reason, '변경 내용을 저장하지 못했어요.');
          onError(message);
          try {
            await onChatsChanged();
          } catch {}
          if (owner === currentBot.current) throw reason;
        }
      },
      { fallbackError: '변경 내용을 저장하지 못했어요.' }
    );
  }

  async function start(configure = false) {
    if (!bot) return;
    const owner = bot.id;
    const version = epoch.current;
    await navAction.run(
      async () => {
        const full = await queryClient.fetchQuery({
          queryKey: queryKeys.contentRevision(bot.id, bot.revision),
          queryFn: ({ signal }) =>
            callEndpoint(libraryEndpoints.readContent, { id: bot.id }, signal) as Promise<Content>,
          staleTime: 5 * 60_000,
        });
        if (owner === currentBot.current && version === epoch.current) {
          if (configure) props.onConfigureNew?.(full);
          else onNew(full);
        }
      },
      { fallbackError: '봇을 불러오지 못했어요.', onError }
    );
  }

  function clearDrag() {
    setDragId(null);
    dragChat.current = null;
    setDropBeforeId(undefined);
  }

  function moveChat(chat: Chat, beforeId: string | null = null) {
    if (beforeId === chat.id) return;
    void perform(() =>
      callEndpoint(chatEndpoints.moveChat, {
        chatId: chat.id,
        beforeChatId: beforeId,
      })
    );
  }

  function over(event: DragEvent, beforeId: string | null) {
    if (!dragChat.current || busy || dragChat.current.botId !== botId) return;
    event.preventDefault();
    event.stopPropagation();
    event.dataTransfer.dropEffect = 'move';
    setDropBeforeId(beforeId);
    const scroll = event.currentTarget.closest('.bot-navigation-scroll');
    if (scroll) {
      const bounds = scroll.getBoundingClientRect();
      if (event.clientY < bounds.top + 36) scroll.scrollTop -= 12;
      if (event.clientY > bounds.bottom - 36) scroll.scrollTop += 12;
    }
  }

  function drop(event: DragEvent, beforeId: string | null) {
    event.preventDefault();
    event.stopPropagation();
    const chat = dragChat.current;
    clearDrag();
    if (chat && chat.botId === botId && !busy) moveChat(chat, beforeId);
  }

  function activity(chat: Chat) {
    return (
      activities[chat.id] ??
      (chat.id === selected && tasks > 0
        ? { count: tasks, label: `작업 ${formatNumber(Number(tasks))}개 진행 중` }
        : undefined)
    );
  }

  function status(label?: string) {
    return label ? (
      <span className="bot-chat-status" tabIndex={0} role="img" aria-label={label} title={label}>
        <RunningIcon size={14} aria-hidden="true" />
      </span>
    ) : null;
  }

  function firstHiddenId() {
    return scoped.slice(visibleCount).find((chat) => chat.id !== dragChat.current?.id)?.id ?? null;
  }

  const initial = filterNeedle ? scoped : scoped.slice(0, visibleCount);
  const selectedItem =
    destination === 'story' ? scoped.find((chat) => chat.id === selected) : undefined;
  const shown =
    selectedItem && !initial.includes(selectedItem) ? [selectedItem, ...initial] : initial;
  const menuChat = scoped.find((chat) => chat.id === menuId);

  return (
    <div
      className="bot-branch"
      data-bot-id={botId}
      onKeyDown={(event) => {
        if (event.key === 'Escape') clearDrag();
      }}
      onDragLeave={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
          setDropBeforeId(undefined);
        }
      }}
    >
      <div {...headingDrag} className={`bot-branch-heading ${headingDrag?.className ?? ''}`}>
        <button
          type="button"
          className="bot-branch-toggle"
          aria-label={`${bot?.title ?? '봇'} 채팅 목록`}
          aria-expanded={expanded}
          onClick={onToggle}
          title={botTooltip}
        >
          <ExpandIcon size={12} className={expanded ? 'expanded' : ''} />
          {bot && <ContentAvatar content={bot} className="bot-choice-avatar" />}
          <strong>{bot?.title ?? '봇'}</strong>
          {showKindBadge && (
            <span className="bot-branch-kind" data-tone={isWork ? 'accent' : 'outline'}>
              {isWork ? '작품' : 'Risu'}
            </span>
          )}
        </button>
        <div className="bot-branch-actions">
          <ActionMenu label={`${bot?.title ?? '봇'} 관리`}>
            <div className="action-menu-group">
              <button
                type="button"
                onClick={(event) => {
                  const menu = event.currentTarget.closest('details');
                  if (menu) menu.open = false;
                  setSearching(true);
                }}
              >
                <SearchIcon size={18} aria-hidden="true" />
                {'채팅 검색'}
              </button>
              {bot && props.onConfigureNew && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={(event) => openFromMenu(event, () => void start(true))}
                >
                  <NewChatIcon size={18} aria-hidden="true" />
                  {'설정 후 새 채팅'}
                </button>
              )}
              {bot && props.onImportChat && (
                <button
                  type="button"
                  onClick={(event) => openFromMenu(event, () => props.onImportChat?.(bot))}
                >
                  <LibraryIcon size={18} aria-hidden="true" />
                  {'이 봇으로 본문 가져오기'}
                </button>
              )}
            </div>
            <div className="action-menu-group">
              {bot && library && (
                <button
                  type="button"
                  onClick={(event) => openFromMenu(event, () => setEditingDefaults(true))}
                >
                  <EditIcon size={18} aria-hidden="true" />
                  {'기본 페르소나'}
                </button>
              )}
              {bot?.kind === 'bot' && props.onBotTheme && (
                <button
                  type="button"
                  onClick={(event) => openFromMenu(event, () => props.onBotTheme?.(bot))}
                >
                  <ThemeIcon size={18} aria-hidden="true" />
                  {'봇 테마'}
                </button>
              )}
              <button
                type="button"
                onClick={(event) => {
                  const menu = event.currentTarget.closest('details');
                  if (menu) menu.open = false;
                  onLibrary('bot');
                }}
              >
                <LibraryIcon size={18} aria-hidden="true" />
                {'서재에서 관리'}
              </button>
            </div>
          </ActionMenu>
          <IconButton
            label={`${bot?.title ?? '봇'} 새 채팅`}
            icon={AddIcon}
            disabled={busy}
            onClick={() => void start()}
          />
        </div>
      </div>
      {expanded && (
        <div className="bot-branch-chats">
          <nav aria-label={`${bot?.title ?? '봇'}의 채팅 목록`}>
            <section
              className={`bot-folder bot-folder-unfiled ${dropBeforeId === null ? 'drop-folder' : ''}`}
              onDragOver={(event) => over(event, firstHiddenId())}
              onDrop={(event) => drop(event, firstHiddenId())}
            >
              <div className="bot-chat-list">
                {shown.map((chat) => {
                  const index = scoped.indexOf(chat);
                  const pinned = index >= visibleCount;
                  const selectedChat = selected === chat.id && destination === 'story';
                  function target(event: DragEvent) {
                    const box = event.currentTarget.getBoundingClientRect();
                    return event.clientY < box.top + box.height / 2
                      ? chat.id
                      : (scoped[index + 1]?.id ?? null);
                  }
                  return (
                    <div
                      className={`bot-chat-item ${pinned ? 'pinned' : ''} ${selectedChat ? 'selected' : ''} ${dragId === chat.id ? 'dragging' : ''} ${dropBeforeId === chat.id ? 'drop-before' : ''}`}
                      key={chat.id}
                      data-chat-id={chat.id}
                      draggable={!pinned && !busy}
                      onDragStart={(event) => {
                        if (pinned) {
                          event.preventDefault();
                          return;
                        }
                        event.stopPropagation();
                        if ((event.target as HTMLElement).closest('.bot-row-actions')) {
                          event.preventDefault();
                          return;
                        }
                        dragChat.current = chat;
                        setDragId(chat.id);
                        event.dataTransfer.effectAllowed = 'move';
                        event.dataTransfer.setData('text/plain', chat.id);
                      }}
                      onDragEnd={clearDrag}
                      onDragOver={(event) => {
                        if (pinned) return event.stopPropagation();
                        over(event, target(event));
                      }}
                      onDrop={(event) => {
                        if (pinned) {
                          event.preventDefault();
                          return event.stopPropagation();
                        }
                        drop(event, target(event));
                      }}
                    >
                      <button
                        type="button"
                        className="chat-link"
                        title={chat.title}
                        aria-current={selectedChat ? 'page' : undefined}
                        onPointerEnter={() => {
                          if (!selectedChat) prefetchChatReader(chat.id);
                        }}
                        onFocus={() => {
                          if (!selectedChat) prefetchChatReader(chat.id);
                        }}
                        onClick={() => onSelect(chat.id)}
                      >
                        <strong>{chat.title}</strong>
                      </button>
                      {status(activity(chat)?.label)}
                      <div className="bot-row-actions">
                        <ChatActionMenu
                          chat={chat}
                          disabled={busy}
                          onCopyChat={props.onCopyChat}
                          copying={props.copyingChats?.includes(chat.id)}
                          onRename={() => setMenuId(chat.id)}
                          onChatsChanged={onChatsChanged}
                          onError={onError}
                        />
                      </div>
                    </div>
                  );
                })}
                {!filterNeedle && scoped.length > visibleCount && (
                  <button
                    type="button"
                    className="bot-chat-more"
                    onClick={() => setVisibleCount((current) => current + 20)}
                  >
                    <ExpandIcon size={14} aria-hidden="true" />
                    {`${formatNumber(Number(Math.min(20, scoped.length - visibleCount)))}개 더 보기`}
                  </button>
                )}
                {dropBeforeId === null && <div className="bot-drop-end" aria-hidden="true" />}
                {!scoped.length && (
                  <p className="bot-empty-folder">{dragId ? '여기로 이동' : '채팅이 없어요.'}</p>
                )}
              </div>
            </section>
          </nav>
        </div>
      )}
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      {editingDefaults && bot && library && (
        <BotDefaultPersona bot={bot} library={library} onClose={() => setEditingDefaults(false)} />
      )}
      <Dialog
        open={searching}
        title={'이 봇의 채팅 검색'}
        onClose={() => setSearching(false)}
        className="manuscript-search-dialog"
      >
        {searching && (
          <ManuscriptSearchPanel
            initialScope="bot"
            botId={botId}
            chats={chats}
            library={library}
            label={'채팅 검색'}
            onChat={(id) => {
              setSearching(false);
              onSelect(id);
            }}
            onNavigate={(target) => {
              setSearching(false);
              onSelect(target.chatId, target);
            }}
          />
        )}
      </Dialog>
      <ChatTitleDialog
        chat={menuChat}
        disabled={busy}
        onChatsChanged={onChatsChanged}
        onClose={() => setMenuId(null)}
      />
    </div>
  );
}
