import { formatNumber } from '../../lib/format.js';

import { LoadingState } from '../../ui/LoadingState.js';
import {
  memo,
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type DragEvent,
} from 'react';
import { Inbox, MessageCircle, PanelLeftClose, PanelLeftOpen, Sparkles } from 'lucide-react';
import { canUseContentAs, type Content } from '../../../core/product.js';
import {
  libraryCategory,
  libraryFolderOf,
  type LibraryFolder,
} from '../../../core/library-organization.js';
import { BotBranch, type Props } from './BotNavigation.js';
import { ActionMenu } from '../../ui/ActionMenu.js';
import { Dialog } from '../../ui/Dialog.js';
import { ConfirmDialog } from '../../ui/ConfirmDialog.js';
import { IconButton } from '../../ui/IconButton.js';
import {
  AddIcon,
  ExpandIcon,
  FilterIcon,
  FolderAddIcon,
  LibraryIcon,
  PromptIcon,
  RunningIcon,
  SearchIcon,
  SettingsIcon,
  EditIcon,
  ImagesIcon,
} from '../../ui/ui-icons.js';
import { libraryEndpoints } from '#contracts';
import { callEndpoint } from '../../lib/api.js';
import { type LibraryWriteInput, type LibraryWrite } from '../library/LibraryFolders.js';
import {
  AppSettingsPanel,
  HelperPanel,
  IllustrationGallery,
  LibraryPanel,
  ManuscriptSearchPanel,
  NewStory,
  PromptLibrary,
} from './deferred-panels.js';
import { chatActivitySummaries, type ChatsByBot } from '../story/chat-activity-summaries.js';
import { useActivityFeed } from './useActivityFeed.js';
import { ActivityNavigation } from './ActivityNavigation.js';
import { NavigationModeTabs } from './NavigationModeTabs.js';
import { PinnedChats } from './PinnedChats.js';
import { LibraryFolderCover, LibraryFolderCoverDialog } from '../library/LibraryFolderCover.js';
import { contentPortraitUrl } from '../library/content-portrait.js';
import './bot-tree-navigation.css';
import { readOptionalJson, writeOptionalStorage } from '../../lib/optional-storage.js';
import { storageKeys } from '../../lib/storage-keys.js';
import { PRESENTATION_SYNC_EVENT } from '../../lib/presentation-settings.js';
import { PreferenceSyncContext } from './user-preferences-sync.js';
import type { PreferenceName } from './user-preference-storage.js';
import { useAction } from '../../lib/useAction.js';

type View = {
  open: Record<string, boolean>;
  sort: 'manual' | 'recent';
  order: string[];
  mode: 'bots' | 'activity';
};
const storageKey = storageKeys.botTree;
function readView(): View {
  const value = readOptionalJson('local', storageKey, null) as Partial<View> | null;
  return {
    open: value?.open && typeof value.open === 'object' ? value.open : {},
    mode: value?.mode === 'activity' ? 'activity' : 'bots',
    sort: value?.sort === 'manual' ? 'manual' : 'recent',
    order: Array.isArray(value?.order)
      ? value.order.filter((id: unknown) => typeof id === 'string')
      : [],
  };
}
export function NavigationQuickActions({
  onSearch,
  onNewChat,
  onNewHelper,
  helperWorkspace = false,
}: {
  onSearch: () => void;
  onNewChat: () => void;
  onNewHelper?: () => void;
  helperWorkspace?: boolean;
}) {
  const newLabel = helperWorkspace ? '새 대화' : '새 채팅';
  const searchLabel = helperWorkspace ? '대화 검색' : '전체 채팅 검색';
  const onNew = helperWorkspace ? onNewHelper : () => onNewChat();
  return (
    <div className="navigation-quick-actions">
      <IconButton
        label={newLabel}
        icon={AddIcon}
        onPointerEnter={() => {
          if (!helperWorkspace) NewStory.preload();
        }}
        onFocus={() => {
          if (!helperWorkspace) NewStory.preload();
        }}
        onClick={onNew}
      />
      <IconButton
        label={searchLabel}
        icon={SearchIcon}
        onPointerEnter={() => ManuscriptSearchPanel.preload()}
        onFocus={() => ManuscriptSearchPanel.preload()}
        onClick={onSearch}
      />
    </div>
  );
}
export const BotNavigation = memo(function BotNavigation(
  props: Props & {
    chatsByBot: ChatsByBot;
    onLibraryChanged: () => Promise<void>;
    libraryError?: string | null;
    onSearch: () => void;
    onNewChat: () => void;
    onNewHelper?: () => void;
    quickActions?: boolean;
    libraryTab?: 'bot' | 'persona' | 'module' | 'prompts' | 'illustrations';
    collapsed?: boolean;
    onToggleCollapse?: () => void;
    helperOpen?: boolean;
    helperExpanded?: boolean;
    onToggleHelper?: () => void;
    onChatWorkspace?: () => void;
    helperNavigationRef?: (node: HTMLDivElement | null) => void;
    hasUpdateBadge?: boolean;
  }
) {
  const {
    library,
    chats,
    chatsByBot,
    selected,
    destination,
    onLibrary,
    onSettings,
    onTasks,
    onError,
    onLibraryChanged,
    onSelect,
    quickActions = true,
    hasUpdateBadge = false,
  } = props;
  const [view, setView] = useState(readView);
  const modePanelId = useId();
  const activityFeed = useActivityFeed(onError);
  const activities = chatActivitySummaries(activityFeed.feed.running);
  const unreadChats = new Set(activityFeed.feed.items.map((item) => item.chatId)).size;
  const setMode = (mode: View['mode']) => setView((current) => ({ ...current, mode }));
  const [runningPicker, setRunningPicker] = useState(false);
  const running = Object.entries(activities).filter(([, item]) => item.count > 0);
  const runningTotal = running.reduce((total, [, item]) => total + item.count, 0);
  const chatTitle = (id: string) => chats.find((chat) => chat.id === id)?.title ?? '이름 없는 채팅';
  const openRunning = () => {
    const only = running.length === 1 ? running[0] : undefined;
    if (only) {
      if (only[0] !== selected) onSelect(only[0]);
      onTasks();
    } else setRunningPicker(true);
  };
  const runningDialog = (
    <Dialog
      open={runningPicker}
      title={'작업 현황을 볼 채팅'}
      onClose={() => setRunningPicker(false)}
      className="bot-organize-dialog"
    >
      <nav className="bot-search-results" aria-label={'진행 중인 채팅'}>
        {running.map(([id, item]) => (
          <button
            key={id}
            type="button"
            onClick={() => {
              setRunningPicker(false);
              if (id !== selected) onSelect(id);
              onTasks();
            }}
          >
            <strong>{chatTitle(id)}</strong>
            <small>{item.label}</small>
          </button>
        ))}
        {!running.length && <p>{'진행 중인 작업이 끝났어요.'}</p>}
      </nav>
    </Dialog>
  );
  const [editing, setEditing] = useState<LibraryFolder | 'new' | null>(null);
  const [title, setTitle] = useState('');
  const [treeFilter, setTreeFilter] = useState('');
  const [filterOpen, setFilterOpen] = useState(false);
  const filterInputId = useId();
  const filterInputRef = useRef<HTMLInputElement>(null);
  const filterToggleRef = useRef<HTMLButtonElement>(null);
  const prevFilterOpen = useRef(false);
  useEffect(() => {
    if (filterOpen && !prevFilterOpen.current) {
      filterInputRef.current?.focus();
      filterInputRef.current?.select();
    }
    prevFilterOpen.current = filterOpen;
  }, [filterOpen]);
  const [coverFolderId, setCoverFolderId] = useState<string | null>(null);
  const [removingFolder, setRemovingFolder] = useState<LibraryFolder | null>(null);
  const folderAction = useAction({
    fallbackError: '폴더를 저장하지 못했어요.',
    onError,
  });
  const { busy, error } = folderAction;
  const dragEntry = useRef<{ entry: Entry; revision: number } | null>(null);
  const [dragKey, setDragKey] = useState<string | null>(null);
  const [dropKey, setDropKey] = useState<string | null>(null);
  const [dropSide, setDropSide] = useState<'before' | 'after' | 'inside'>('inside');
  const bots =
    library?.contents.filter(
      (bot) =>
        chatsByBot.has(bot.id) ||
        (canUseContentAs(bot, 'bot') && libraryCategory(library, bot) === 'bot')
    ) ?? [];
  const folders =
    library?.organization?.folders.filter((folder) => folder.category === 'bot') ?? [];
  const folderNameById = useMemo(
    () => new Map(folders.map((folder) => [folder.id, folder.title])),
    [folders]
  );
  const duplicateBotTitles = useMemo(() => {
    const counts = new Map<string, number>();
    for (const bot of bots) counts.set(bot.title, (counts.get(bot.title) ?? 0) + 1);
    return new Set([...counts.entries()].filter(([, n]) => n > 1).map(([name]) => name));
  }, [bots]);
  const filterNeedle = treeFilter.trim().toLocaleLowerCase();
  const folderOf = (bot: Content) => {
    const id = library ? libraryFolderOf(library, { kind: 'content', id: bot.id }) : null;
    return folders.some((folder) => folder.id === id) ? id : null;
  };
  const matchesFilter = (bot: Content) => {
    if (!filterNeedle) return true;
    const fId = folderOf(bot);
    const fName = fId ? (folderNameById.get(fId) ?? '') : '';
    if (`${bot.title} ${fName}`.toLocaleLowerCase().includes(filterNeedle)) return true;
    return (chatsByBot.get(bot.id)?.ordered ?? []).some((chat) =>
      chat.title.toLocaleLowerCase().includes(filterNeedle)
    );
  };
  const owner =
    destination === 'story' ? chats.find((chat) => chat.id === selected)?.botId : undefined;
  const ownerBot = bots.find((bot) => bot.id === owner);
  const ownerFolder = ownerBot ? folderOf(ownerBot) : null;
  useEffect(() => {
    if (selected && owner)
      setView((current) => ({
        ...current,
        open: {
          ...current.open,
          section: true,
          [`bot:${owner}`]: true,
          ...(ownerFolder ? { [`folder:${ownerFolder}`]: true } : {}),
        },
      }));
  }, [selected, owner, ownerFolder]);
  const changed = useContext(PreferenceSyncContext)?.changed;
  const syncedTreeRef = useRef({ sort: view.sort, order: JSON.stringify(view.order) });
  useEffect(() => {
    const apply = () => {
      const next = readView();
      const nextOrderJson = JSON.stringify(next.order);
      syncedTreeRef.current = { sort: next.sort, order: nextOrderJson };
      setView((current) =>
        current.sort === next.sort && JSON.stringify(current.order) === nextOrderJson
          ? current
          : { ...current, sort: next.sort, order: next.order }
      );
    };
    const onSynced = (event: Event) => {
      if ((event as CustomEvent<readonly string[]>).detail?.includes(storageKey)) apply();
    };
    const onStorage = (event: StorageEvent) => {
      if (event.key === storageKey) apply();
    };
    window.addEventListener(PRESENTATION_SYNC_EVENT, onSynced);
    window.addEventListener('storage', onStorage);
    return () => {
      window.removeEventListener(PRESENTATION_SYNC_EVENT, onSynced);
      window.removeEventListener('storage', onStorage);
    };
  }, []);
  useEffect(() => {
    const stored = writeOptionalStorage('local', storageKey, JSON.stringify(view));
    const orderJson = JSON.stringify(view.order);
    const changes: PreferenceName[] = [];
    if (syncedTreeRef.current.sort !== view.sort) changes.push('botTreeSort');
    if (syncedTreeRef.current.order !== orderJson) changes.push('botTreeOrder');
    syncedTreeRef.current = { sort: view.sort, order: orderJson };
    if (stored && changes.length) changed?.(...changes);
  }, [view, changed]);
  const toggle = (key: string) =>
    setView((current) => ({ ...current, open: { ...current.open, [key]: !current.open[key] } }));
  const recent = (bot: Content) => chatsByBot.get(bot.id)?.latest.lastActivityAt ?? '';
  type Entry = { key: string; title: string; at: string; bot?: Content; folder?: LibraryFolder };
  const sort = (entries: Entry[]) =>
    entries.sort((a, b) => {
      if (a.folder && b.folder) return a.folder.sortPosition - b.folder.sortPosition;
      if (a.folder || b.folder) return a.folder ? -1 : 1;
      return view.sort === 'recent'
        ? b.at.localeCompare(a.at) || a.title.localeCompare(b.title)
        : (view.order.indexOf(a.key) < 0 ? Number.MAX_SAFE_INTEGER : view.order.indexOf(a.key)) -
            (view.order.indexOf(b.key) < 0 ? Number.MAX_SAFE_INTEGER : view.order.indexOf(b.key)) ||
            a.title.localeCompare(b.title);
    });
  const botEntries = (folderId: string | null): Entry[] =>
    sort(
      bots
        .filter(
          (bot) =>
            (folders.some((folder) => folder.id === folderOf(bot)) ? folderOf(bot) : null) ===
              folderId && matchesFilter(bot)
        )
        .map((bot) => ({ key: `bot:${bot.id}`, title: bot.title, at: recent(bot), bot }))
    );
  const folderPortraits = (folderId: string) =>
    bots
      .filter((bot) => folderOf(bot) === folderId)
      .map((bot) => contentPortraitUrl(bot))
      .filter(Boolean);
  const coverFolder = folders.find((folder) => folder.id === coverFolderId);
  const roots = sort([
    ...botEntries(null),
    ...folders
      .filter(
        (folder) =>
          !filterNeedle ||
          folder.title.toLocaleLowerCase().includes(filterNeedle) ||
          botEntries(folder.id).length > 0
      )
      .map((folder) => ({
        key: `folder:${folder.id}`,
        title: folder.title,
        at: bots
          .filter((bot) => folderOf(bot) === folder.id)
          .reduce((latest, bot) => (recent(bot) > latest ? recent(bot) : latest), ''),
        folder,
      })),
  ]);
  async function mutate<E extends LibraryWrite>(endpoint: E, input: LibraryWriteInput<E>) {
    if (!library?.organization) return;
    const ok = await folderAction.run(async () => {
      try {
        await (callEndpoint as (endpoint: LibraryWrite, input: object) => Promise<unknown>)(
          endpoint,
          input
        );
        await onLibraryChanged();
        setEditing(null);
        return true;
      } catch (reason) {
        await onLibraryChanged().catch(() => {});
        throw reason;
      }
    });
    return ok === true;
  }
  function clearDrag() {
    dragEntry.current = null;
    setDragKey(null);
    setDropKey(null);
  }
  function startDrag(event: DragEvent, entry: Entry) {
    if (
      busy ||
      !library?.organization ||
      (event.target as HTMLElement).closest('.bot-row-actions, .bot-branch-actions')
    ) {
      event.preventDefault();
      return;
    }
    event.stopPropagation();
    dragEntry.current = { entry, revision: library.organization.revision };
    setDragKey(entry.key);
    event.dataTransfer.effectAllowed = 'move';
    event.dataTransfer.setData('application/x-uimori-bot-tree', entry.key);
  }
  function overEntry(event: DragEvent, key: string) {
    if (!dragEntry.current || busy) return;
    event.preventDefault();
    event.stopPropagation();
    event.dataTransfer.dropEffect = 'move';
    setDropKey(key);
    const box = event.currentTarget.getBoundingClientRect();
    setDropSide(
      key === 'unfiled' || (key.startsWith('folder:') && dragEntry.current.entry.bot)
        ? 'inside'
        : event.clientY < box.top + box.height / 2
          ? 'before'
          : 'after'
    );
    const scroll = event.currentTarget.closest('.bot-navigation-scroll');
    if (scroll) {
      const box = scroll.getBoundingClientRect();
      if (event.clientY < box.top + 36) scroll.scrollTop -= 12;
      if (event.clientY > box.bottom - 36) scroll.scrollTop += 12;
    }
  }
  async function dropEntry(event: DragEvent, target: Entry | null, siblings: Entry[] = roots) {
    const source = dragEntry.current;
    if (!source || busy) return;
    event.preventDefault();
    event.stopPropagation();
    const after =
      event.clientY >=
      event.currentTarget.getBoundingClientRect().top +
        event.currentTarget.getBoundingClientRect().height / 2;
    clearDrag();
    if (source.entry.key === target?.key) return;
    if (source.entry.folder) {
      if (!target?.folder) return;
      const ordered = folders.filter((folder) => folder.id !== source.entry.folder!.id);
      const index = ordered.findIndex((folder) => folder.id === target.folder!.id);
      const beforeFolderId = after ? (ordered[index + 1]?.id ?? null) : target.folder.id;
      if (
        await mutate(libraryEndpoints.updateFolder, { id: source.entry.folder.id, beforeFolderId })
      )
        setView((current) => ({
          ...current,
          order: current.order.filter((key) => !key.startsWith('folder:')),
        }));
      return;
    }
    const bot = source.entry.bot!;
    const destinationFolder = target?.folder?.id ?? (target?.bot ? folderOf(target.bot) : null);
    if (folderOf(bot) !== destinationFolder) {
      if (!library || libraryCategory(library, bot) !== 'bot') return;
      if (
        !(await mutate(libraryEndpoints.moveItems, {
          items: [{ kind: 'content', id: bot.id }],
          category: 'bot',
          folderId: destinationFolder,
        }))
      )
        return;
    }
    const ordered = (target?.folder ? botEntries(target.folder.id) : siblings)
      .filter((entry) => entry.bot && entry.key !== source.entry.key)
      .map((entry) => entry.key);
    const index = target?.bot ? ordered.indexOf(target.key) + (after ? 1 : 0) : ordered.length;
    ordered.splice(index < 0 ? ordered.length : index, 0, source.entry.key);
    setView((current) => ({
      ...current,
      sort: 'manual',
      order: [...current.order.filter((key) => !ordered.includes(key)), ...ordered],
      open: {
        ...current.open,
        ...(destinationFolder ? { [`folder:${destinationFolder}`]: true } : {}),
      },
    }));
  }
  function renderBot(entry: Entry, siblings: Entry[]) {
    const bot = entry.bot!;
    const fId = folderOf(bot);
    return (
      <BotBranch
        key={entry.key}
        {...props}
        activities={activities}
        bot={bot}
        botChats={chatsByBot.get(bot.id)?.ordered ?? []}
        duplicateTitle={duplicateBotTitles.has(bot.title)}
        folderName={fId ? folderNameById.get(fId) : undefined}
        chatFilter={filterNeedle ? treeFilter : ''}
        expanded={filterNeedle ? true : !!view.open[entry.key]}
        onToggle={() => toggle(entry.key)}
        headingDrag={{
          draggable: !busy && !filterNeedle,
          className: `${dragKey === entry.key ? 'tree-dragging' : ''} ${dropKey === entry.key ? `tree-drop-target tree-drop-${dropSide}` : ''}`,
          onDragStart: (event) => startDrag(event, entry),
          onDragEnd: clearDrag,
          onDragOver: (event) => overEntry(event, entry.key),
          onDrop: (event) => void dropEntry(event, entry, siblings),
        }}
      />
    );
  }
  const onLibraryTab = props.libraryTab;
  const inLibrary = destination === 'library' && !props.helperExpanded;
  const inChat = destination === 'story' && !props.helperExpanded;
  const libraryCurrent =
    inLibrary && onLibraryTab !== 'prompts' && onLibraryTab !== 'illustrations';
  const promptsCurrent = inLibrary && onLibraryTab === 'prompts';
  const illustrationsCurrent = inLibrary && onLibraryTab === 'illustrations';
  const chatDestination = (
    <IconButton
      label={'채팅'}
      icon={MessageCircle}
      aria-current={inChat ? 'page' : undefined}
      className={inChat ? 'selected' : ''}
      onClick={() => {
        setMode('bots');
        props.onChatWorkspace?.();
      }}
    />
  );
  const helperDestination = props.onToggleHelper && (
    <IconButton
      label={'도우미'}
      icon={Sparkles}
      aria-current={props.helperExpanded ? 'page' : undefined}
      className={props.helperExpanded ? 'selected' : ''}
      onPointerEnter={() => HelperPanel.preload()}
      onFocus={() => HelperPanel.preload()}
      onClick={props.onToggleHelper}
    />
  );
  if (props.collapsed)
    return (
      <div className="bot-navigation bot-tree-navigation sidebar-rail" data-testid="bot-navigation">
        <div className="sidebar-rail-head">
          <IconButton
            className="sidebar-toggle"
            label={'좌측 패널 펼치기'}
            icon={PanelLeftOpen}
            aria-expanded={false}
            aria-controls="workspace-sidebar"
            onClick={props.onToggleCollapse}
          />
        </div>
        <nav className="sidebar-rail-workspaces" aria-label={'작업실'}>
          {chatDestination}
          {helperDestination}
        </nav>
        <NavigationQuickActions
          onSearch={props.onSearch}
          onNewChat={props.onNewChat}
          helperWorkspace={props.helperExpanded}
          onNewHelper={props.onNewHelper}
        />
        <IconButton
          label={`활동, 미확인 채팅 ${formatNumber(Number(unreadChats))}개`}
          icon={Inbox}
          className={!props.helperExpanded && unreadChats > 0 ? 'activity-unread' : undefined}
          onClick={() => {
            props.onChatWorkspace?.();
            setMode('activity');
            props.onToggleCollapse?.();
          }}
        />
        <div className="sidebar-rail-spacer" />
        <nav className="sidebar-app-actions" aria-label={'앱 탐색'}>
          {runningTotal > 0 && (
            <IconButton
              className="nav-progress"
              label={`작업 현황: 전체 채팅에서 진행 중 ${formatNumber(Number(runningTotal))}개`}
              icon={RunningIcon}
              onClick={openRunning}
            />
          )}
          <IconButton
            label={'서재'}
            icon={LibraryIcon}
            aria-current={libraryCurrent ? 'page' : undefined}
            onPointerEnter={() => LibraryPanel.preload()}
            onFocus={() => LibraryPanel.preload()}
            onClick={() => onLibrary('bot')}
          />
          <IconButton
            label={'프롬프트'}
            icon={PromptIcon}
            aria-current={promptsCurrent ? 'page' : undefined}
            onPointerEnter={() => PromptLibrary.preload()}
            onFocus={() => PromptLibrary.preload()}
            onClick={() => onLibrary('prompts')}
          />
          <IconButton
            label={'삽화 갤러리'}
            icon={ImagesIcon}
            aria-current={illustrationsCurrent ? 'page' : undefined}
            onPointerEnter={() => IllustrationGallery.preload()}
            onFocus={() => IllustrationGallery.preload()}
            onClick={() => onLibrary('illustrations')}
          />
          <IconButton
            className={hasUpdateBadge ? 'has-update-dot' : undefined}
            label={hasUpdateBadge ? '설정 (새 릴리스 있음)' : '설정'}
            icon={SettingsIcon}
            data-testid="sidebar-settings"
            onPointerEnter={() => AppSettingsPanel.preload()}
            onFocus={() => AppSettingsPanel.preload()}
            onClick={onSettings}
          />
        </nav>
        {runningDialog}
      </div>
    );
  return (
    <div className="bot-navigation bot-tree-navigation" data-testid="bot-navigation">
      <div className="brand">
        <span className="brand-name">
          <svg
            className="brand-halo"
            viewBox="0 0 64 64"
            width={24}
            height={24}
            fill="none"
            aria-hidden="true"
          >
            <g stroke="currentColor" strokeLinecap="butt" strokeLinejoin="round">
              <circle cx="32" cy="32" r="26.5" strokeWidth="3.1" />
              <circle cx="32" cy="32" r="21.5" strokeWidth="2.1" />
              <circle cx="32" cy="32" r="15.2" strokeWidth="2.8" />
              <path
                d="M32 4v6 M32 54v6 M4 32h6 M54 32h6 M32 16.8v12 M35.5 32h11.7"
                strokeWidth="2.9"
              />
              <circle cx="32" cy="32" r="3.2" strokeWidth="2.8" />
            </g>
          </svg>
          Uimori
        </span>
        <div className="sidebar-header-actions">
          {quickActions && (
            <NavigationQuickActions
              onSearch={props.onSearch}
              onNewChat={props.onNewChat}
              helperWorkspace={props.helperExpanded}
              onNewHelper={props.onNewHelper}
            />
          )}
          {props.onToggleCollapse && (
            <IconButton
              className="sidebar-toggle"
              label={'좌측 패널 접기'}
              icon={PanelLeftClose}
              aria-expanded
              aria-controls="workspace-sidebar"
              onClick={props.onToggleCollapse}
            />
          )}
        </div>
      </div>
      <NavigationModeTabs<'bots' | 'activity' | 'helper'>
        label={'사이드바 보기 방식'}
        panelId={modePanelId}
        active={props.helperExpanded ? 'helper' : view.mode}
        onSelect={(next) => {
          if (next === 'helper') {
            if (!props.helperExpanded) props.onToggleHelper?.();
            return;
          }
          if (props.helperExpanded) props.onChatWorkspace?.();
          setMode(next);
        }}
        headerProps={{
          className: !props.helperExpanded && dropKey === 'unfiled' ? 'tree-drop-target' : '',
          onDragOver: (event) => {
            if (!props.helperExpanded) overEntry(event, 'unfiled');
          },
          onDrop: (event) => {
            if (!props.helperExpanded) void dropEntry(event, null);
          },
        }}
        tabs={[
          { value: 'bots', label: '봇' },
          {
            value: 'activity',
            label: `활동, 미확인 채팅 ${formatNumber(Number(unreadChats))}개`,
            content: (
              <>
                {'활동'}
                {unreadChats > 0 && (
                  <span className="activity-mode-count">{formatNumber(unreadChats)}</span>
                )}
              </>
            ),
          },
          ...(props.onToggleHelper
            ? [
                {
                  value: 'helper' as const,
                  label: '도우미',
                  content: '도우미',
                },
              ]
            : []),
        ]}
      />
      {props.helperExpanded ? (
        <div ref={props.helperNavigationRef} className="helper-navigation-host" />
      ) : (
        <div
          className="bot-navigation-scroll"
          id={modePanelId}
          role="tabpanel"
          aria-labelledby={`${modePanelId}-${view.mode}`}
        >
          {view.mode === 'activity' && (
            <ActivityNavigation
              chats={chats}
              library={library}
              selected={selected}
              feed={activityFeed.feed}
              error={activityFeed.error}
              onSelect={onSelect}
              onCopyChat={props.onCopyChat}
              copyingChats={props.copyingChats}
              onChatsChanged={props.onChatsChanged}
              onError={props.onError}
              onAcknowledge={activityFeed.acknowledge}
              onRetry={() => void activityFeed.refresh()}
            />
          )}
          {view.mode === 'bots' && (
            <PinnedChats
              chats={chats}
              library={library}
              selected={destination === 'story' ? selected : ''}
              onSelect={onSelect}
              onCopyChat={props.onCopyChat}
              copyingChats={props.copyingChats}
              onChatsChanged={props.onChatsChanged}
              onError={onError}
            />
          )}
          {view.mode === 'bots' && (
            <nav
              aria-label={'봇별 채팅'}
              onKeyDown={(event) => {
                if (event.key === 'Escape') clearDrag();
              }}
            >
              <div className="bot-tree-toolbar">
                <select
                  className="bot-tree-sort"
                  aria-label={'봇 정렬 기준'}
                  value={view.sort}
                  onChange={(event) =>
                    setView((current) => ({
                      ...current,
                      sort: event.target.value === 'manual' ? 'manual' : 'recent',
                    }))
                  }
                >
                  <option value="recent">{'최근 채팅 활동순'}</option>
                  <option value="manual">{'수동 정렬'}</option>
                </select>
                <div className="bot-tree-toolbar-actions">
                  {(bots.length >= 6 || chats.length >= 12 || treeFilter || filterOpen) && (
                    <IconButton
                      ref={filterToggleRef}
                      className={`bot-tree-toolbar-btn bot-tree-filter-toggle${filterOpen || treeFilter ? ' is-open' : ''}${filterNeedle ? ' is-active' : ''}`}
                      icon={FilterIcon}
                      size={16}
                      label={filterOpen || treeFilter ? '목록 필터 닫기' : '목록 필터'}
                      aria-expanded={filterOpen || Boolean(treeFilter)}
                      aria-controls={filterOpen || treeFilter ? filterInputId : undefined}
                      onClick={() => {
                        if (filterOpen || treeFilter) {
                          setTreeFilter('');
                          setFilterOpen(false);
                        } else {
                          setFilterOpen(true);
                        }
                      }}
                    />
                  )}
                  <IconButton
                    className="bot-tree-toolbar-btn bot-tree-folder-add"
                    icon={FolderAddIcon}
                    size={16}
                    label={'새 봇 폴더'}
                    onClick={() => {
                      setTitle('');
                      setEditing('new');
                    }}
                  />
                </div>
              </div>
              {(filterOpen || Boolean(treeFilter)) && (
                <label className="bot-tree-filter" id={filterInputId}>
                  <FilterIcon size={14} aria-hidden="true" />
                  <input
                    ref={filterInputRef}
                    type="search"
                    aria-label={'봇과 채팅 빠르게 찾기'}
                    placeholder={'봇이나 채팅 이름 필터'}
                    value={treeFilter}
                    onChange={(event) => setTreeFilter(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key !== 'Escape') return;
                      event.preventDefault();
                      event.stopPropagation();
                      if (treeFilter) {
                        setTreeFilter('');
                      } else {
                        setFilterOpen(false);
                        requestAnimationFrame(() => filterToggleRef.current?.focus());
                      }
                    }}
                  />
                </label>
              )}
              {roots.map((entry) =>
                entry.bot ? (
                  renderBot(entry, roots)
                ) : (
                  <section
                    className="bot-tree-folder"
                    key={entry.key}
                    data-bot-folder-id={entry.folder!.id}
                  >
                    <div
                      className={`bot-tree-folder-heading ${dragKey === entry.key ? 'tree-dragging' : ''} ${dropKey === entry.key ? `tree-drop-target tree-drop-${dropSide}` : ''}`}
                      draggable={!busy && !filterNeedle}
                      onDragStart={(event) => startDrag(event, entry)}
                      onDragEnd={clearDrag}
                      onDragOver={(event) => overEntry(event, entry.key)}
                      onDrop={(event) => void dropEntry(event, entry)}
                    >
                      <button
                        type="button"
                        className="bot-folder-toggle"
                        aria-label={`${entry.title} 봇 폴더`}
                        aria-expanded={filterNeedle ? true : !!view.open[entry.key]}
                        onClick={() => toggle(entry.key)}
                      >
                        <ExpandIcon
                          size={12}
                          className={filterNeedle || view.open[entry.key] ? 'expanded' : ''}
                        />
                        <LibraryFolderCover
                          coverImageHash={entry.folder!.coverImageHash}
                          portraits={folderPortraits(entry.folder!.id)}
                          iconSize={16}
                        />
                        <span>{entry.title}</span>
                      </button>
                      <div className="bot-row-actions">
                        <ActionMenu label={`${entry.title} 봇 폴더 메뉴`}>
                          <div className="action-menu-group">
                            <button
                              type="button"
                              onClick={() => {
                                setEditing(entry.folder!);
                                setTitle(entry.title);
                              }}
                            >
                              <EditIcon size={18} aria-hidden="true" />
                              {'폴더 이름 변경'}
                            </button>
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() => setCoverFolderId(entry.folder!.id)}
                            >
                              <ImagesIcon size={18} aria-hidden="true" />
                              {'표지 바꾸기'}
                            </button>
                          </div>
                          <div className="action-menu-group">
                            <button
                              type="button"
                              className="danger"
                              disabled={busy}
                              onClick={() => setRemovingFolder(entry.folder!)}
                            >
                              {'봇을 유지하고 폴더 삭제'}
                            </button>
                          </div>
                        </ActionMenu>
                      </div>
                    </div>
                    {(filterNeedle || view.open[entry.key]) && (
                      <div className="bot-tree-folder-contents">
                        {botEntries(entry.folder!.id).map((botEntry, _index, siblings) =>
                          renderBot(botEntry, siblings)
                        )}
                      </div>
                    )}
                  </section>
                )
              )}
              {filterNeedle && roots.length === 0 && (
                <p className="bot-tree-filter-empty" role="status">
                  {'일치하는 봇이나 채팅이 없어요.'}
                </p>
              )}
              {dragKey?.startsWith('bot:') && (
                <div
                  className={`bot-tree-unfiled-drop ${dropKey === 'unfiled' ? 'tree-drop-target' : ''}`}
                  onDragOver={(event) => overEntry(event, 'unfiled')}
                  onDrop={(event) => void dropEntry(event, null)}
                >
                  {'미분류로 이동'}
                </div>
              )}
              {!bots.length &&
                (library ? (
                  <p className="bot-navigation-empty">{'아직 채팅이 없어요.'}</p>
                ) : (
                  <LoadingState
                    presentation="inline"
                    loading={!props.libraryError}
                    error={props.libraryError}
                    label={'봇을 불러오는 중이에요…'}
                    onRetry={() => void onLibraryChanged().catch(() => {})}
                  />
                ))}
            </nav>
          )}
          {view.mode === 'bots' && error && (
            <p className="error" role="alert">
              {error}
            </p>
          )}
        </div>
      )}
      <ConfirmDialog
        open={removingFolder !== null}
        title={`‘${removingFolder?.title ?? ''}’ 폴더를 삭제할까요?`}
        body={'폴더 안의 봇은 미분류로 옮겨져요.'}
        action={'봇을 유지하고 폴더 삭제'}
        busy={busy}
        onCancel={() => setRemovingFolder(null)}
        onConfirm={() => {
          const folder = removingFolder!;
          setRemovingFolder(null);
          void mutate(libraryEndpoints.deleteFolder, { id: folder.id });
        }}
      />
      <LibraryFolderCoverDialog
        folder={coverFolder}
        portraits={coverFolder ? folderPortraits(coverFolder.id) : undefined}
        busy={busy}
        onApply={async (coverImageHash) =>
          (await mutate(libraryEndpoints.updateFolder, { id: coverFolder!.id, coverImageHash })) ===
          true
        }
        onClose={() => setCoverFolderId(null)}
      />
      <Dialog
        open={editing !== null}
        title={editing === 'new' ? '봇 폴더 만들기' : '봇 폴더 이름 변경'}
        onClose={() => !busy && setEditing(null)}
      >
        <form
          className="bot-folder-create"
          onSubmit={(event) => {
            event.preventDefault();
            if (!editing || !title.trim()) return;
            void (editing === 'new'
              ? mutate(libraryEndpoints.createFolder, { category: 'bot', title: title.trim() })
              : mutate(libraryEndpoints.updateFolder, { id: editing.id, title: title.trim() }));
          }}
        >
          <label>
            {'봇 폴더 이름'}
            <input
              aria-label={'봇 폴더 이름'}
              required
              maxLength={200}
              value={title}
              onChange={(event) => setTitle(event.target.value)}
            />
          </label>
          {error && (
            <p className="error" role="alert">
              {error}
            </p>
          )}
          <button type="submit" disabled={busy || !title.trim()}>
            {'저장'}
          </button>
        </form>
      </Dialog>
      {runningDialog}
      <div className="nav-bottom">
        {runningTotal > 0 && (
          <button
            type="button"
            className="nav-button nav-progress"
            aria-label={`작업 현황: 전체 채팅에서 진행 중 ${formatNumber(Number(runningTotal))}개`}
            onClick={openRunning}
          >
            <RunningIcon size={18} />
            {`진행 중 ${formatNumber(Number(runningTotal))}건`}
          </button>
        )}
        <nav className="sidebar-footer" aria-label={'앱 탐색'}>
          <IconButton
            className="ghost sidebar-footer-btn"
            label={'서재'}
            icon={LibraryIcon}
            size={20}
            aria-current={libraryCurrent ? 'page' : undefined}
            onPointerEnter={() => LibraryPanel.preload()}
            onFocus={() => LibraryPanel.preload()}
            onClick={() => onLibrary('bot')}
          />
          <IconButton
            className="ghost sidebar-footer-btn"
            label={'프롬프트'}
            icon={PromptIcon}
            size={20}
            aria-current={promptsCurrent ? 'page' : undefined}
            onPointerEnter={() => PromptLibrary.preload()}
            onFocus={() => PromptLibrary.preload()}
            onClick={() => onLibrary('prompts')}
          />
          <IconButton
            className="ghost sidebar-footer-btn"
            label={'삽화 갤러리'}
            icon={ImagesIcon}
            size={20}
            aria-current={illustrationsCurrent ? 'page' : undefined}
            data-testid="sidebar-illustration-gallery"
            onPointerEnter={() => IllustrationGallery.preload()}
            onFocus={() => IllustrationGallery.preload()}
            onClick={() => onLibrary('illustrations')}
          />
          <IconButton
            className={`ghost sidebar-footer-btn${hasUpdateBadge ? ' has-update-dot' : ''}`}
            label={hasUpdateBadge ? '설정 (새 릴리스 있음)' : '설정'}
            icon={SettingsIcon}
            size={20}
            data-testid="sidebar-settings"
            onPointerEnter={() => AppSettingsPanel.preload()}
            onFocus={() => AppSettingsPanel.preload()}
            onClick={onSettings}
          />
        </nav>
      </div>
    </div>
  );
});
