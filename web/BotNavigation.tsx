import { useQuery, useQueryClient } from '@tanstack/react-query';
import { formatNumber } from './format.js';

import { toUiMessage } from './api-errors.js';
import { LoadingState } from './LoadingState.js';
import type { ReaderTarget } from '../core/reader-target.js';
import { ManuscriptSearchPanel } from './features/workspace/deferred-panels.js';
import { Dialog } from './Dialog.js';
import { ConfirmDialog } from './ConfirmDialog.js';
import { DraftDiscardActions } from './DraftDiscardActions.js';
import { NoticeBanner } from './NoticeBanner.js';
import { ActionMenu } from './ActionMenu.js';
import type { chatActivitySummaries } from './chat-activity-summaries.js';
import type { DragEvent, MouseEvent, HTMLAttributes } from 'react';
import { ChatActionMenu, ChatTitleDialog } from './ChatActionMenu.js';
import { IconButton } from './IconButton.js';
import { SaveButton } from './SaveButton.js';
import { useEffect, useRef, useState } from 'react';
import {
  AddIcon,
  EditIcon,
  ExpandIcon,
  FolderAddIcon,
  FolderIcon,
  LibraryIcon,
  MoreIcon,
  NewChatIcon,
  RunningIcon,
  SearchIcon,
} from './ui-icons.js';
import type { Content, Library } from '../core/product.js';
import type { Chat } from '../core/types.js';
import type { ChatFolder } from '../core/product.js';
import { chatEndpoints, libraryEndpoints } from '#contracts';
import { callEndpoint } from './api.js';
import { prefetchChatReader } from './features/story/useReaderLoader.js';
import { queryKeys } from './lib/query-client.js';
import { ContentAvatar } from './ContentAvatar.js';
import { ContentPicker } from './ContentPicker.js';
import { BotDefaultPersona } from './BotDefaultPersona.js';
import { useAction } from './useAction.js';
import './bot-navigation.css';
import {
  readOptionalJson,
  removeOptionalStorage,
  writeOptionalStorage,
} from './optional-storage.js';
import { storageKeys } from './storage-keys.js';

export type { ChatFolder } from '../core/product.js';
type LibraryDestination = 'bot' | 'persona' | 'module' | 'prompts' | 'illustrations';
export type Props = {
  library: Library | null;
  chats: Chat[];
  selected: string;
  destination: 'story' | 'library';
  onSelect: (id: string, target?: ReaderTarget) => void;
  onNew: (bot: Content, folder?: ChatFolder) => void;
  onConfigureNew?: (bot: Content, folder?: ChatFolder) => void;
  onImportChat?: (bot: Content) => void;
  onLibrary: (tab: LibraryDestination) => void;
  onChatsChanged: () => Promise<void>;
  onCopyChat?: (chatId: string) => void;
  copyingChats?: string[];
  onError: (error: string | null) => void;
  onSettings: () => void;
  onTasks: () => void;
  onOpenHelperTask?: (target: import('../core/activity-feed.js').HelperRecentTask) => void;
  tasks: number;
};
const reference = (value: { id: string; revision: number }) => `${value.id}@${value.revision}`;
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
  } = props;
  const queryClient = useQueryClient();
  const [searching, setSearching] = useState(false);
  const [editingDefaults, setEditingDefaults] = useState(false);
  const navAction = useAction();
  const { busy, error: actionError, reset: resetAction } = navAction;
  const [newTitle, setNewTitle] = useState('');
  const [creating, setCreating] = useState(false);
  const [settingsId, setSettingsId] = useState<string | null>(null);
  const [menuId, setMenuId] = useState<string | null>(null);
  const [visibleCount, setVisibleCount] = useState<Record<string, number>>({});
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>(() => {
    const value = readOptionalJson('local', storageKeys.chatFolders(botId), {});
    return value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).filter(([, flag]) => typeof flag === 'boolean'))
      : {};
  });
  useEffect(() => {
    const folded = Object.fromEntries(Object.entries(collapsed).filter(([, flag]) => flag));
    if (Object.keys(folded).length)
      writeOptionalStorage('local', storageKeys.chatFolders(botId), JSON.stringify(folded));
    else removeOptionalStorage('local', storageKeys.chatFolders(botId));
  }, [botId, collapsed]);
  const [dragId, setDragId] = useState<string | null>(null);
  const [dropTarget, setDropTarget] = useState<{
    folderId: string | null;
    beforeId: string | null;
  } | null>(null);
  const expandTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const expandKey = useRef<string | null>(null);
  const dragChat = useRef<Chat | null>(null);
  useEffect(
    () => () => {
      if (expandTimer.current) clearTimeout(expandTimer.current);
    },
    []
  );

  const currentBot = useRef(botId);
  currentBot.current = botId;
  const epoch = useRef(0);
  const selectedChatFolder = chats.find(
    (chat) => chat.id === selected && chat.botId === botId
  )?.folderId;
  useEffect(() => {
    if (selected && destination === 'story' && selectedChatFolder)
      setCollapsed((value) => ({ ...value, [`${botId}:${selectedChatFolder}`]: false }));
  }, [selected, selectedChatFolder, destination, botId]);
  const bot = library?.contents.find((content) => content.id === botId);
  const scoped = chats
    .filter((chat) => chat.botId === botId)
    .sort((a, b) => (a.sortPosition ?? 0) - (b.sortPosition ?? 0));
  const visible = scoped;
  const shouldLoad = expanded || searching || creating;
  const [requested, setRequested] = useState(false);
  useEffect(() => {
    if (shouldLoad) setRequested(true);
  }, [shouldLoad]);
  const foldersQuery = useQuery<ChatFolder[]>({
    queryKey: queryKeys.botFolders(botId),
    queryFn: ({ signal }) => callEndpoint(chatEndpoints.listFolders, { botId }, signal),
    enabled: requested && Boolean(botId),
  });
  const folders = botId ? (foldersQuery.data ?? []) : [];
  const loading = requested && Boolean(botId) && foldersQuery.isFetching;
  const error = actionError ?? (foldersQuery.error ? toUiMessage(foldersQuery.error) : null);
  useEffect(() => {
    if (!requested || !botId) return;
    epoch.current++;
    setSettingsId(null);
    setMenuId(null);
    setDragId(null);
    dragChat.current = null;
    setDropTarget(null);
    if (expandTimer.current) clearTimeout(expandTimer.current);
    expandKey.current = null;
    setNewTitle('');
    resetAction();
  }, [botId, requested, resetAction]);
  async function perform(action: () => Promise<unknown>) {
    const owner = botId;
    const version = epoch.current;
    await navAction.run(
      async () => {
        try {
          await action();
          await onChatsChanged();
          if (owner === currentBot.current && version === epoch.current) {
            await queryClient.fetchQuery({
              queryKey: queryKeys.botFolders(owner),
              queryFn: ({ signal }) =>
                callEndpoint(chatEndpoints.listFolders, { botId: owner }, signal),
              staleTime: 0,
            });
          }
        } catch (reason) {
          const message = toUiMessage(reason, '변경 내용을 저장하지 못했어요.');
          onError(message);
          try {
            await queryClient.fetchQuery({
              queryKey: queryKeys.botFolders(owner),
              queryFn: ({ signal }) =>
                callEndpoint(chatEndpoints.listFolders, { botId: owner }, signal),
              staleTime: 0,
            });
            await onChatsChanged();
          } catch {}
          if (owner === currentBot.current) throw reason;
        }
      },
      { fallbackError: '변경 내용을 저장하지 못했어요.' }
    );
  }
  async function start(folder?: ChatFolder, configure = false) {
    if (!bot) return;
    const owner = bot.id;
    const version = epoch.current;
    await navAction.run(
      async () => {
        const full = (await callEndpoint(libraryEndpoints.readContent, { id: bot.id })) as Content;
        if (owner === currentBot.current && version === epoch.current) {
          if (configure) props.onConfigureNew?.(full, folder);
          else onNew(full, folder);
        }
      },
      { fallbackError: '봇을 불러오지 못했어요.', onError }
    );
  }
  function clearDrag() {
    setDragId(null);
    dragChat.current = null;
    setDropTarget(null);
    if (expandTimer.current) clearTimeout(expandTimer.current);
    expandTimer.current = null;
    expandKey.current = null;
  }
  function moveChat(chat: Chat, folderId: string | null, beforeId: string | null = null) {
    if (beforeId === chat.id) return;
    void perform(() =>
      callEndpoint(chatEndpoints.moveChat, {
        chatId: chat.id,
        folderId,
        beforeChatId: beforeId,
      })
    );
  }
  function over(event: DragEvent, folderId: string | null, beforeId: string | null) {
    if (!dragChat.current || busy || dragChat.current.botId !== botId) return;
    event.preventDefault();
    event.stopPropagation();
    event.dataTransfer.dropEffect = 'move';
    setDropTarget({ folderId, beforeId });
    const key = `${botId}:${folderId ?? ''}`;
    if (expandKey.current !== key) {
      if (expandTimer.current) clearTimeout(expandTimer.current);
      expandKey.current = key;
      if (collapsed[key])
        expandTimer.current = setTimeout(
          () => setCollapsed((value) => ({ ...value, [key]: false })),
          650
        );
    }
    const scroll = event.currentTarget.closest('.bot-navigation-scroll');
    if (scroll) {
      const bounds = scroll.getBoundingClientRect();
      if (event.clientY < bounds.top + 36) scroll.scrollTop -= 12;
      if (event.clientY > bounds.bottom - 36) scroll.scrollTop += 12;
    }
  }
  function drop(event: DragEvent, folderId: string | null, beforeId: string | null) {
    event.preventDefault();
    event.stopPropagation();
    const chat = dragChat.current;
    clearDrag();
    if (chat && chat.botId === botId && !busy) moveChat(chat, folderId, beforeId);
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
  function chatList(folderId: string | null) {
    const items = visible.filter((chat) => (chat.folderId ?? null) === folderId);
    const key = `${botId}:${folderId ?? ''}`;
    const limit = visibleCount[key] ?? 5;
    const initial = items.slice(0, limit);
    const selectedItem =
      destination === 'story' ? items.find((chat) => chat.id === selected) : undefined;
    const shown =
      selectedItem && !initial.includes(selectedItem) ? [selectedItem, ...initial] : initial;
    return (
      <div className="bot-chat-list">
        {shown.map((chat) => {
          const index = items.indexOf(chat);
          const pinned = index >= limit;
          const selectedChat = selected === chat.id && destination === 'story';
          function target(event: DragEvent) {
            const box = event.currentTarget.getBoundingClientRect();
            return event.clientY < box.top + box.height / 2
              ? chat.id
              : (items[index + 1]?.id ?? null);
          }
          return (
            <div
              className={`bot-chat-item ${pinned ? 'pinned' : ''} ${selectedChat ? 'selected' : ''} ${dragId === chat.id ? 'dragging' : ''} ${dropTarget?.folderId === folderId && dropTarget.beforeId === chat.id ? 'drop-before' : ''}`}
              key={chat.id}
              data-chat-id={chat.id}
              draggable={!pinned && !busy && !loading}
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
                over(event, folderId, target(event));
              }}
              onDrop={(event) => {
                if (pinned) {
                  event.preventDefault();
                  return event.stopPropagation();
                }
                drop(event, folderId, target(event));
              }}
            >
              <button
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
                {pinned && <small className="bot-chat-current-label">{'현재 채팅'}</small>}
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
        {items.length > limit && (
          <button
            type="button"
            className="bot-chat-more"
            onClick={() =>
              setVisibleCount((current) => ({
                ...current,
                [key]: (current[key] ?? 5) + 20,
              }))
            }
          >
            <ExpandIcon size={13} aria-hidden="true" />
            {`${formatNumber(Number(Math.min(20, items.length - limit)))}개 더 보기`}
          </button>
        )}
        {dropTarget?.folderId === folderId && dropTarget.beforeId === null && (
          <div className="bot-drop-end" aria-hidden="true" />
        )}
        {!items.length && (folderId !== null || folders.length === 0 || dragId) && (
          <p className="bot-empty-folder">{dragId ? '여기로 이동' : '채팅이 없어요.'}</p>
        )}
      </div>
    );
  }
  function firstHiddenId(folderId: string | null) {
    const key = `${botId}:${folderId ?? ''}`;
    const limit = visibleCount[key] ?? 5;
    return (
      visible
        .filter((chat) => (chat.folderId ?? null) === folderId)
        .slice(limit)
        .find((chat) => chat.id !== dragChat.current?.id)?.id ?? null
    );
  }
  function folderSection(folder: ChatFolder | null) {
    const id = folder?.id ?? null,
      title = folder?.title ?? '미분류';
    const key = `${botId}:${id ?? ''}`;
    const expanded = !collapsed[key];
    const count = scoped
      .filter((chat) => (chat.folderId ?? null) === id)
      .reduce((sum, chat) => sum + (activity(chat)?.count ?? 0), 0);
    if (!folder)
      return (
        <section
          className={`bot-folder bot-folder-unfiled ${dropTarget?.folderId === null && dropTarget.beforeId === null ? 'drop-folder' : ''}`}
          key=""
          data-folder-id=""
          onDragOver={(event) => over(event, null, firstHiddenId(null))}
          onDrop={(event) => drop(event, null, firstHiddenId(null))}
        >
          {chatList(null)}
        </section>
      );
    return (
      <section
        className={`bot-folder ${dropTarget?.folderId === id && dropTarget.beforeId === null ? 'drop-folder' : ''}`}
        key={id ?? ''}
        data-folder-id={id ?? ''}
        onDragOver={(event) =>
          over(
            event,
            id,
            (event.target as HTMLElement).closest('.bot-folder-heading') ? null : firstHiddenId(id)
          )
        }
        onDrop={(event) =>
          drop(
            event,
            id,
            (event.target as HTMLElement).closest('.bot-folder-heading') ? null : firstHiddenId(id)
          )
        }
      >
        <div className="bot-folder-heading">
          <button
            className="bot-folder-toggle"
            aria-label={`${title} 폴더`}
            aria-expanded={expanded}
            onClick={() => setCollapsed((value) => ({ ...value, [key]: expanded }))}
          >
            <ExpandIcon size={12} className={expanded ? 'expanded' : ''} />
            <FolderIcon size={15} />
            <span>{title}</span>
          </button>
          {!expanded &&
            status(count ? `폴더 안에서 작업 ${formatNumber(Number(count))}개 진행 중` : undefined)}
          <div className="bot-row-actions">
            {bot && (
              <IconButton
                label={`${title}에서 새 채팅`}
                title={'새 채팅'}
                icon={AddIcon}
                size={16}
                disabled={busy}
                onClick={() => void start(folder ?? undefined)}
              />
            )}
            {folder && (
              <IconButton
                label={`${title} 폴더 설정`}
                title={'폴더 설정'}
                icon={MoreIcon}
                size={16}
                onClick={() => setSettingsId(folder.id)}
              />
            )}
          </div>
        </div>
        {expanded && chatList(id)}
      </section>
    );
  }
  const menuChat = scoped.find((chat) => chat.id === menuId);
  const settingsFolder = folders.find((folder) => folder.id === settingsId);
  return (
    <div
      className="bot-branch"
      data-bot-id={botId}
      onKeyDown={(event) => {
        if (event.key === 'Escape') clearDrag();
      }}
      onDragLeave={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
          setDropTarget(null);
          if (expandTimer.current) clearTimeout(expandTimer.current);
          expandKey.current = null;
        }
      }}
    >
      <div {...headingDrag} className={`bot-branch-heading ${headingDrag?.className ?? ''}`}>
        <button
          className="bot-branch-toggle"
          aria-label={`${bot?.title ?? '봇'} 채팅 목록`}
          aria-expanded={expanded}
          onClick={onToggle}
          title={bot?.title}
        >
          <ExpandIcon size={12} className={expanded ? 'expanded' : ''} />
          {bot && <ContentAvatar content={bot} className="bot-choice-avatar" />}
          <strong>{bot?.title ?? '봇'}</strong>
        </button>
        <div className="bot-branch-actions">
          <ActionMenu label={`${bot?.title ?? '봇'} 관리`} viewport>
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
                  onClick={(event) => openFromMenu(event, () => void start(undefined, true))}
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
              <button
                type="button"
                disabled={busy}
                onClick={(event) => {
                  const menu = event.currentTarget.closest('details');
                  if (menu) {
                    menu.open = false;
                    menu.querySelector('summary')?.focus();
                  }
                  setCreating(true);
                }}
              >
                <FolderAddIcon size={18} aria-hidden="true" />
                {'새 폴더'}
              </button>
              {bot && library && (
                <button
                  type="button"
                  onClick={(event) => openFromMenu(event, () => setEditingDefaults(true))}
                >
                  <EditIcon size={18} aria-hidden="true" />
                  {'기본 페르소나'}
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
          {loading ? (
            <LoadingState presentation="inline" label={'폴더를 불러오는 중이에요…'} />
          ) : (
            <nav aria-label={`${bot?.title ?? '봇'}의 채팅 목록`}>
              {folderSection(null)}
              {folders.map((folder) => folderSection(folder))}
            </nav>
          )}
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
            folders={folders}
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
      <Dialog
        open={creating}
        title={'폴더 만들기'}
        onClose={() => setCreating(false)}
        className="bot-organize-dialog"
      >
        <form
          className="bot-folder-create"
          onSubmit={(event) => {
            event.preventDefault();
            const title = newTitle.trim();
            if (title)
              void perform(async () => {
                await callEndpoint(chatEndpoints.createFolder, { botId, title });
                if (currentBot.current === botId) {
                  setNewTitle('');
                  setCreating(false);
                }
              });
          }}
        >
          <label>
            {'새 폴더 이름'}
            <input
              aria-label={'새 폴더 이름'}
              required
              maxLength={200}
              value={newTitle}
              onChange={(event) => setNewTitle(event.target.value)}
            />
          </label>
          <button disabled={busy || !newTitle.trim()}>{'폴더 추가'}</button>
        </form>
      </Dialog>
      <Dialog
        open={!!settingsFolder}
        title={'폴더 설정'}
        onClose={() => setSettingsId(null)}
        className="bot-organize-dialog"
      >
        {settingsFolder && (
          <FolderSettings
            key={settingsFolder.id}
            folder={settingsFolder}
            library={library}
            busy={busy}
            onSave={async (value) => {
              let saved: ChatFolder | null = null;
              await perform(async () => {
                saved = await callEndpoint(chatEndpoints.updateFolder, {
                  botId,
                  folderId: settingsFolder.id,
                  ...value,
                });
              });
              return saved;
            }}
            onRemove={() =>
              perform(() =>
                callEndpoint(chatEndpoints.deleteFolder, {
                  botId,
                  folderId: settingsFolder.id,
                })
              )
            }
          />
        )}
        {settingsFolder && props.onConfigureNew && (
          <button
            type="button"
            className="secondary"
            disabled={busy}
            onClick={() => {
              const folder = settingsFolder;
              setSettingsId(null);
              void start(folder, true);
            }}
          >
            <AddIcon size={18} aria-hidden="true" />
            {'설정 후 새 채팅'}
          </button>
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

function FolderSettings({
  folder,
  library,
  busy,
  onSave,
  onRemove,
}: {
  folder: ChatFolder;
  library: Library | null;
  busy: boolean;
  onSave: (value: {
    title: string;
    defaultPersona: { id: string } | null;
  }) => Promise<ChatFolder | null>;
  onRemove: () => Promise<void>;
}) {
  const [title, setTitle] = useState(folder.title);
  const [persona, setPersona] = useState(
    folder.defaultPersona ? reference(folder.defaultPersona) : ''
  );
  const [base, setBase] = useState(folder);
  const [edited, setEdited] = useState({ title: false, persona: false });
  const [discarding, setDiscarding] = useState(false);
  const [removing, setRemoving] = useState(false);
  const dirty = edited.title || edited.persona;
  const conflicted = folder.revision > base.revision;
  const personaId = folder.defaultPersona?.id,
    personaRevision = folder.defaultPersona?.revision;
  const personaQuery = useQuery<Content>({
    queryKey: queryKeys.content(personaId ?? ''),
    queryFn: ({ signal }) =>
      callEndpoint(libraryEndpoints.readContent, { id: personaId! }, signal) as Promise<Content>,
    enabled: personaId !== undefined && personaRevision !== undefined,
  });
  const selectedContent =
    personaId !== undefined && personaRevision !== undefined ? (personaQuery.data ?? null) : null;
  useEffect(() => {
    if (!selectedContent || !personaId) return;
    setPersona((previous) =>
      previous.slice(0, previous.lastIndexOf('@')) === personaId
        ? reference(selectedContent)
        : previous
    );
  }, [personaId, selectedContent]);
  useEffect(() => {
    if (folder.revision <= base.revision || busy) return;
    if (!edited.title) setTitle(folder.title);
    if (!edited.persona) setPersona(folder.defaultPersona ? reference(folder.defaultPersona) : '');
    if (!dirty) setBase(folder);
  }, [folder, base.revision, busy, edited.title, edited.persona, dirty]);
  function loadLatest() {
    setTitle(folder.title);
    setPersona(folder.defaultPersona ? reference(folder.defaultPersona) : '');
    setBase(folder);
    setEdited({ title: false, persona: false });
    setDiscarding(false);
  }
  const savedPersonaTitle = folder.defaultPersona
    ? (library?.contents.find((content) => content.id === folder.defaultPersona?.id)?.title ??
      (selectedContent?.id === folder.defaultPersona.id ? selectedContent.title : null) ??
      '선택한 자료 확인 필요')
    : '지정 안 함';
  return (
    <div className="bot-folder-settings">
      <form
        onSubmit={async (event) => {
          event.preventDefault();
          if (busy || conflicted || !title.trim()) return;
          const selected = [
            ...(library?.contents ?? []),
            ...(selectedContent ? [selectedContent] : []),
          ]
            .filter((content) => content.id === persona.slice(0, persona.lastIndexOf('@')))
            .sort((a, b) => b.revision - a.revision)[0];
          const saved = await onSave({
            title,
            defaultPersona: selected
              ? { id: selected.id }
              : persona && base.defaultPersona
                ? { id: base.defaultPersona.id }
                : null,
          });
          if (saved) {
            setTitle(saved.title);
            setPersona(saved.defaultPersona ? reference(saved.defaultPersona) : '');
            setBase(saved);
            setEdited({ title: false, persona: false });
          }
        }}
      >
        <label>
          {'폴더 이름'}
          <input
            aria-label={`${folder.title} 폴더 이름`}
            value={title}
            maxLength={200}
            required
            disabled={busy}
            onChange={(event) => {
              setTitle(event.target.value);
              setEdited((current) => ({ ...current, title: event.target.value !== base.title }));
            }}
          />
        </label>
        {library && (
          <ContentPicker
            library={library}
            role="persona"
            label={`${folder.title} 기본 페르소나`}
            value={persona}
            onChange={(value) => {
              setPersona(value);
              setEdited((current) => ({
                ...current,
                persona: value !== (base.defaultPersona ? reference(base.defaultPersona) : ''),
              }));
            }}
            allowNone
            noneLabel={'지정 안 함'}
            selectedContent={selectedContent}
            disabled={busy}
          />
        )}
        {conflicted && (
          <NoticeBanner tone="error">
            <p>
              {'폴더 설정이 다른 곳에서 바뀌었어요. 최신 저장된 설정을 확인한 뒤 불러와 주세요.'}
            </p>
            <details>
              <summary>{'현재 저장된 설정 보기'}</summary>
              <p>{`폴더 이름: ${folder.title}`}</p>
              <p>{`기본 페르소나: ${savedPersonaTitle}`}</p>
            </details>
            <button
              type="button"
              className="secondary"
              disabled={busy}
              onClick={() => {
                if (dirty) setDiscarding(true);
                else loadLatest();
              }}
            >
              {'최신 설정 불러오기'}
            </button>
          </NoticeBanner>
        )}
        <SaveButton
          label={'설정 저장'}
          className="secondary"
          disabled={conflicted || !title.trim()}
          aria-busy={busy}
        />
      </form>
      <button
        type="button"
        className="bot-folder-release secondary"
        disabled={busy}
        onClick={() => setRemoving(true)}
      >
        {'채팅을 유지하고 폴더 삭제'}
      </button>
      <ConfirmDialog
        open={removing}
        title={`‘${folder.title}’ 폴더를 삭제할까요?`}
        body={'폴더 안의 채팅은 미분류로 옮겨져요.'}
        action={'채팅을 유지하고 폴더 삭제'}
        busy={busy}
        onCancel={() => setRemoving(false)}
        onConfirm={() => {
          setRemoving(false);
          void onRemove();
        }}
      />
      <Dialog
        open={discarding}
        title={'최신 폴더 설정 불러오기'}
        variant="confirmation"
        onClose={() => setDiscarding(false)}
      >
        <p>{'작성 중인 폴더 설정을 버리고 최신 설정을 불러올까요?'}</p>
        <DraftDiscardActions
          open={discarding}
          disabled={busy}
          onContinue={() => setDiscarding(false)}
          onDiscard={loadLatest}
          discardLabel={'초안 버리고 최신 설정 불러오기'}
        />
      </Dialog>
    </div>
  );
}
