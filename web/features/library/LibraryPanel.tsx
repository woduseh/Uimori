import type { ChatsByBot } from '../story/chat-activity-summaries.js';
import { narrativeGraphQuery } from './narrative-graph-query.js';
import { libraryEndpoints, resourceEditorEndpoints } from '#contracts';
import { useQueryClient } from '@tanstack/react-query';
import {
  type ReactNode,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { RESOURCE_TITLE_MAX_CHARS } from '../../../core/content-limits.js';
import { type LibraryItemKey, placementCategory } from '../../../core/library-organization.js';
import {
  isNativeWorkContent,
  type Content,
  type ContentKind,
  type Library,
} from '../../../core/product.js';
import { toUiMessage } from '../../lib/api-errors.js';
import { callEndpoint } from '../../lib/api.js';
import { queryKeys } from '../../lib/query-client.js';
import { contentPortraitUrl } from './content-portrait.js';
import { refValue } from './content-ref.js';
import { copiedTitle } from '../story/copy-title.js';
import { RisuImport } from './RisuImport.js';
import {
  ResourceEditorLeaveWarning,
  discardActiveEditor,
  saveActiveEditor,
} from './resource-editor.js';
import { UiError } from '../../lib/ui-error.js';
import { ActionMenu } from '../../ui/ActionMenu.js';
import { Dialog } from '../../ui/Dialog.js';
import { DraftDiscardActions } from '../../ui/DraftDiscardActions.js';
import { IconButton } from '../../ui/IconButton.js';
import { LoadingState } from '../../ui/LoadingState.js';
import { useStableHandler } from '../../ui/useStableHandler.js';
import { AddIcon, WorkIcon } from '../../ui/ui-icons.js';
import { LibraryCatalogView } from './LibraryCatalogView.js';
import { LibraryContentEditor } from './LibraryContentEditor.js';
import { NativeWorkCreator } from './NativeWorkCreator.js';
import {
  type FolderFilter,
  LibraryMoveDialog,
  sortedFolders,
  useCollapsedFolders,
  useLibraryFolderEditor,
  useLibraryItemDrag,
  useLibraryOrganization,
} from './LibraryFolders.js';
import {
  libraryPlacements,
  librarySections,
  neighbourTarget,
  placementOf,
  reorderManually,
  sortLibraryItems,
} from './library-list.js';
import {
  type LibraryCardRatio,
  type LibrarySort,
  type LibraryViewMode,
  type PrimaryLibraryTab,
  contentLabelKeys,
  saveLibraryCardRatio,
  saveLibraryManualOrder,
  saveLibrarySort,
  saveLibraryView,
  savedLibraryCardRatios,
  savedLibraryManualOrders,
  savedLibrarySorts,
  savedLibraryViews,
} from './library-list-preferences.js';
import './library.css';
import { DestinationHeader } from '../../ui/DestinationHeader.js';

type LibraryEditor = { kind: ContentKind; item: Content | null; fresh?: boolean };

function catalogButton(panel: HTMLElement, id: string) {
  return panel.querySelector<HTMLButtonElement>(
    `[data-library-item-id="${CSS.escape(id)}"] .library-open-content`
  );
}
type LibraryNavigation =
  | { tab: PrimaryLibraryTab; closeOnly?: boolean }
  | { editor: LibraryEditor };

export function LibraryPanel({
  library,
  reload,
  libraryError = null,
  onError,
  onStartStory,
  onConfigureStartStory,
  onBotTheme,
  onImportChat,
  onUseContent,
  initialTab = 'bot',
  listRequest = 0,
  initialContentId,
  onInitialContentHandled,
  initialCreateWork,
  onInitialCreateWorkHandled,
  initialImportRisu,
  onInitialImportRisuHandled,
  onTabChange,
  onDirtyChange,
  onEditingChange,
  chatsByBot,
  returnToChat,
  onClearReturnToChat,
  onContinueChat,
  headerLeading,
  headerTrailing,
  mainAvailable,
  chatCount,
  onOpenConnections,
  onOpenModels,
  onInstallStarterWork,
  onOpenPromptLibrary,
  onOpenIllustrationGallery,
  onNewStory,
  onOpenGuide,
  onOpenBackups,
}: {
  library: Library | null;
  reload: () => Promise<void>;
  libraryError?: string | null;
  onError: (error: string | null) => void;
  onStartStory?: (bot: Content) => void;
  onConfigureStartStory?: (bot: Content) => void;
  onBotTheme?: (bot: Content) => void;
  onImportChat?: (bot: Content) => void;
  onUseContent?: (content: Content, role: PrimaryLibraryTab) => void;
  initialTab?: PrimaryLibraryTab;
  listRequest?: number;
  initialContentId?: string | null;
  onInitialContentHandled?: (id: string) => void;
  initialCreateWork?: boolean;
  onInitialCreateWorkHandled?: () => void;
  initialImportRisu?: boolean;
  onInitialImportRisuHandled?: () => void;
  onTabChange?: (tab: PrimaryLibraryTab) => void;
  onDirtyChange?: (dirty: boolean) => void;
  onEditingChange?: (editing: boolean) => void;
  chatsByBot?: ChatsByBot;
  returnToChat?: { chatId: string; chatTitle: string; contentId: string } | null;
  onClearReturnToChat?: () => void;
  onContinueChat?: (chatId: string) => void;
  headerLeading?: ReactNode;
  headerTrailing?: ReactNode;
  mainAvailable?: boolean;
  chatCount?: number;
  onOpenConnections?: () => void;
  onOpenModels?: () => void;
  onInstallStarterWork?: () => Promise<void> | void;
  onOpenPromptLibrary?: () => void;
  onOpenIllustrationGallery?: () => void;
  onNewStory?: () => void;
  onOpenGuide?: () => void;
  onOpenBackups?: () => void;
}) {
  const queryClient = useQueryClient();
  const [tab, setTab] = useState(initialTab);
  const [importRequest, setImportRequest] = useState(0);
  const [dirty, setDirty] = useState(false);
  const [savingNavigation, setSavingNavigation] = useState(false);
  const [pendingNavigation, setPendingNavigation] = useState<LibraryNavigation | null>(null);
  const [query, setQuery] = useState('');
  const [sortByTab, setSortByTab] = useState(savedLibrarySorts);
  const [manualOrderByTab, setManualOrderByTab] = useState(savedLibraryManualOrders);
  const [views, setViews] = useState(savedLibraryViews);
  const [cardRatioByTab, setCardRatioByTab] = useState(savedLibraryCardRatios);
  const [folder, setFolder] = useState<FolderFilter>('all');
  const [selecting, setSelecting] = useState(false);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [moving, setMoving] = useState<LibraryItemKey[] | null>(null);
  const [editing, setEditing] = useState<LibraryEditor | null>(null);
  const [creatingWork, setCreatingWork] = useState(false);
  const [loading, setLoading] = useState(false);
  const panelRef = useRef<HTMLElement>(null);
  const catalogReturn = useRef<{
    id: string;
    tab: PrimaryLibraryTab;
    folder: FolderFilter;
    query: string;
    offset: number;
  } | null>(null);
  const selectionExit = useRef<HTMLButtonElement>(null);
  const wasSelecting = useRef(false);
  const opening = useRef(0);
  const cloning = useRef(false);
  const latestLibrary = useRef(library);
  latestLibrary.current = library;
  const externalTab = useRef(initialTab);
  const organizer = useLibraryOrganization(library, reload, onError);
  const organization = organizer.organization ?? library?.organization ?? null;
  const placements = libraryPlacements(organization);
  const folderOf = (id: string) =>
    placementOf(placements, { kind: 'content', id })?.folderId ?? null;
  const categoryOf = (item: Content): PrimaryLibraryTab =>
    placementCategory(placementOf(placements, { kind: 'content', id: item.id }), item);
  const categoryItems = library?.contents.filter((item) => categoryOf(item) === tab) ?? [];
  const folders = sortedFolders(organization, tab);
  const counts: Record<string, number> = {};
  const folderCovers: Record<string, string[]> = {};
  for (const item of categoryItems) {
    const key = folderOf(item.id);
    if (key === null) continue;
    counts[key] = (counts[key] ?? 0) + 1;
    const portrait = contentPortraitUrl(item);
    const cover = (folderCovers[key] ??= []);
    if (portrait && cover.length < 24 && !cover.includes(portrait)) cover.push(portrait);
  }
  const sort = sortByTab[tab];
  const manualOrder = manualOrderByTab[tab];
  const searching = !!query.trim();
  const sectioned = folder === 'all' && !searching;
  const loweredQuery = query.toLocaleLowerCase();
  const ordered = sortLibraryItems(
    categoryItems.filter(
      (item) =>
        (folder === 'all' || folderOf(item.id) === folder) &&
        `${item.title} ${item.description}`.toLocaleLowerCase().includes(loweredQuery)
    ),
    sort,
    manualOrder,
    'ko'
  );
  const collapsedFolders = useCollapsedFolders(organization);
  const isCollapsed = (folderId: string) => collapsedFolders.collapsed.includes(folderId);
  const sections = sectioned
    ? librarySections(ordered, folders, (item) => folderOf(item.id))
    : [{ folder: null, items: ordered }];
  const visible = sections
    .filter((section) => !section.folder || !isCollapsed(section.folder.id))
    .flatMap((section) => section.items);
  const visibleKey = visible.map((item) => item.id).join('\n');
  const listOf = (id: string) =>
    sections.find((section) => section.items.some((item) => item.id === id))?.items ?? [];
  const folderEditor = useLibraryFolderEditor({
    category: tab,
    organizer,
    reload,
    onError,
    covers: folderCovers,
  });
  const itemDrag = useLibraryItemDrag({
    category: tab,
    organizer,
    folderOf,
    manual: sort === 'manual',
    sectioned,
    disabled: selecting,
    onReorder: moveManualItem,
  });
  function rememberCatalogPosition(id: string) {
    const panel = panelRef.current;
    const scroll = panel?.closest<HTMLElement>('.destination-scroll');
    const button = panel && catalogButton(panel, id);
    if (!scroll || !button) return;
    catalogReturn.current = {
      id,
      tab,
      folder,
      query,
      offset: button.getBoundingClientRect().top - scroll.getBoundingClientRect().top,
    };
  }
  useLayoutEffect(() => {
    const panel = panelRef.current;
    const scroll = panel?.closest<HTMLElement>('.destination-scroll');
    const origin = catalogReturn.current;
    if (editing) {
      if (origin?.id !== editing.item?.id) catalogReturn.current = null;
      scroll?.scrollTo({ top: 0 });
      return;
    }
    catalogReturn.current = null;
    if (
      !origin ||
      !panel ||
      !scroll ||
      tab !== origin.tab ||
      folder !== origin.folder ||
      query !== origin.query
    )
      return;
    const button = catalogButton(panel, origin.id);
    if (!button) {
      panel.querySelector<HTMLInputElement>('.library-search-field input')?.focus();
      return;
    }
    // An edit can change sort order, so restore the item, not a frozen scrollTop.
    const rect = button.getBoundingClientRect();
    const offset = Math.max(0, Math.min(origin.offset, scroll.clientHeight - rect.height));
    scroll.scrollTop += rect.top - scroll.getBoundingClientRect().top - offset;
    button.focus({ preventScroll: true });
  }, [editing, tab, folder, query]);
  useEffect(() => {
    if (selecting) selectionExit.current?.focus();
    else if (wasSelecting.current)
      panelRef.current?.querySelector<HTMLElement>('.library-list-options > summary')?.focus();
    wasSelecting.current = selecting;
  }, [selecting]);
  const reportDirty = useEffectEvent((next: boolean) => onDirtyChange?.(next));
  const reportEditing = useEffectEvent((next: boolean) => onEditingChange?.(next));
  useEffect(() => {
    reportDirty(dirty);
  }, [dirty]);
  useEffect(() => () => reportDirty(false), []);
  useEffect(() => {
    reportEditing(!!editing);
  }, [editing]);
  useEffect(() => () => reportEditing(false), []);
  useEffect(
    () => () => {
      opening.current++;
    },
    []
  );
  const navigateTab = useEffectEvent((nextTab: PrimaryLibraryTab) => navigate(nextTab));
  const openInitialContent = useEffectEvent((item: Content, contentId: string) => {
    setTab(item.kind === 'persona' || item.kind === 'module' ? item.kind : 'bot');
    void openContent(item).finally(() => onInitialContentHandled?.(contentId));
  });
  const navigateToInitialTab = useEffectEvent(() => navigate(initialTab));
  useEffect(() => {
    if (externalTab.current !== initialTab) {
      externalTab.current = initialTab;
      navigateTab(initialTab);
    }
  }, [initialTab]);
  const externalList = useRef(listRequest);
  const handledContent = useRef<string | null>(null);
  useEffect(() => {
    if (!initialContentId) {
      handledContent.current = null;
      return;
    }
    if (!library || handledContent.current === initialContentId) return;
    handledContent.current = initialContentId;
    const item = library.contents.find((value) => value.id === initialContentId);
    if (item) openInitialContent(item, initialContentId);
    else onInitialContentHandled?.(initialContentId);
  }, [initialContentId, library, onInitialContentHandled]);
  useEffect(() => {
    if (!initialCreateWork) return;
    setCreatingWork(true);
    onInitialCreateWorkHandled?.();
  }, [initialCreateWork, onInitialCreateWorkHandled]);
  useEffect(() => {
    if (!initialImportRisu) return;
    setImportRequest((count) => count + 1);
    onInitialImportRisuHandled?.();
  }, [initialImportRisu, onInitialImportRisuHandled]);
  useEffect(() => {
    if (externalList.current === listRequest) return;
    externalList.current = listRequest;
    navigateToInitialTab();
  }, [listRequest]);
  useEffect(() => {
    if (
      folder !== 'all' &&
      organizer.organization &&
      !organizer.organization.folders.some((item) => item.id === folder && item.category === tab)
    )
      setFolder('all');
  }, [folder, organizer.organization, tab]);
  useEffect(() => {
    const shown = new Set(visibleKey.split('\n'));
    setSelectedIds((current) =>
      current.every((id) => shown.has(id)) ? current : current.filter((id) => shown.has(id))
    );
  }, [visibleKey]);
  useEffect(() => {
    if (!library) {
      setMoving(null);
      return;
    }
    const available = new Set(library.contents.map((item) => item.id));
    setMoving((current) => (current?.some((item) => !available.has(item.id)) ? null : current));
  }, [library]);
  function cancelOpening() {
    opening.current++;
    setLoading(false);
  }
  function switchTab(next: PrimaryLibraryTab, closeOnly = false) {
    cancelOpening();
    setEditing(null);
    setDirty(false);
    setMoving(null);
    setSelectedIds([]);
    setSelecting(false);
    if (!closeOnly) {
      setTab(next);
      setFolder('all');
      setQuery('');
      externalTab.current = next;
      onTabChange?.(next);
    }
  }
  function navigate(next: PrimaryLibraryTab, closeOnly = false) {
    if (next === tab && !closeOnly && !editing) return;
    requestNavigation({ tab: next, closeOnly });
  }
  function commitNavigation(destination: LibraryNavigation) {
    if ('tab' in destination) return switchTab(destination.tab, destination.closeOnly);
    const { editor } = destination;
    if (returnToChat && editor.item?.id !== returnToChat.contentId) onClearReturnToChat?.();
    setDirty(false);
    setEditing(editor);
  }
  // A palette or helper request can finish after the user has started another draft.
  const requestNavigation = useStableHandler((destination: LibraryNavigation) => {
    if (dirty) setPendingNavigation(destination);
    else commitNavigation(destination);
  });
  function continueEditing() {
    setPendingNavigation(null);
    externalTab.current = tab;
    onTabChange?.(tab);
  }
  async function placeCreated(
    item: Content,
    cloned = false,
    creationOrganizationRevision?: number | null
  ) {
    const folderId = folder === 'all' ? null : folder;
    if ((!cloned && item.kind !== tab) || (folderId === null && item.kind === tab)) return;
    if (creationOrganizationRevision === null) throw new UiError('폴더 배치를 완료하지 못했어요.');
    const placed = await organizer.mutate(libraryEndpoints.moveItems, {
      items: [{ kind: 'content', id: item.id }],
      category: tab,
      folderId,
    });
    if (!placed) throw new UiError('폴더 배치를 완료하지 못했어요.');
  }
  async function openContent(
    item: Content,
    action: 'edit' | 'clone' | 'configure-chat' | PrimaryLibraryTab = 'edit'
  ) {
    if (action === 'clone') {
      if (cloning.current) return;
      cloning.current = true;
    }
    const request = ++opening.current;
    setLoading(true);
    try {
      const key = queryKeys.contentRevision(item.id, item.revision);
      const cached = action === 'edit' ? queryClient.getQueryData<Content>(key) : undefined;
      const needsBody =
        !cached &&
        action !== 'clone' &&
        (library?.contentBodiesOmitted ||
          (item.hasPackage && !item.package) ||
          (isNativeWorkContent(item) && !item.work));
      if (action === 'edit' && item.kind === 'bot')
        void queryClient.prefetchQuery(narrativeGraphQuery(item.id));
      // Render a cached revision immediately and let the session revalidate it. On
      // a cold open this request itself supplies the authoritative editor baseline.
      const full =
        cached ??
        (needsBody
          ? await queryClient.fetchQuery<Content>({
              queryKey: key,
              queryFn: ({ signal }) =>
                callEndpoint(
                  libraryEndpoints.readContent,
                  { id: item.id },
                  signal
                ) as Promise<Content>,
              staleTime: 5 * 60_000,
            })
          : item);
      if (
        request !== opening.current ||
        !latestLibrary.current?.contents.some((current) => current.id === item.id)
      )
        return;
      if (action === 'edit') {
        requestNavigation({ editor: { kind: full.kind, item: full, fresh: needsBody } });
      } else if (action === 'clone') {
        const result = await callEndpoint(resourceEditorEndpoints.cloneResource, {
          kind: 'content',
          sourceId: full.id,
          title: copiedTitle(full.title, RESOURCE_TITLE_MAX_CHARS),
        });
        const copy = result.saved as Content;
        const warnings: string[] = [];
        try {
          await placeCreated(copy, true, result.creationOrganizationRevision ?? null);
        } catch (error) {
          warnings.push(`자료는 복제됐지만 폴더에 배치하지 못했어요. ${toUiMessage(error)}`);
        }
        try {
          await reload();
        } catch (error) {
          warnings.push(`자료는 복제됐지만 목록을 다시 불러오지 못했어요. ${toUiMessage(error)}`);
        }
        if (request === opening.current) {
          requestNavigation({ editor: { kind: copy.kind, item: copy } });
          if (warnings.length)
            onError(
              warnings.length === 1
                ? warnings[0]
                : `${warnings[0]}
${warnings[1]}`
            );
        }
      } else if (action === 'configure-chat') onConfigureStartStory?.(full);
      else applyRole(full, action);
    } catch (error) {
      if (request === opening.current) onError(toUiMessage(error));
    } finally {
      if (action === 'clone') cloning.current = false;
      if (request === opening.current) setLoading(false);
    }
  }
  function applyRole(item: Content, role: PrimaryLibraryTab) {
    if (onUseContent) onUseContent(item, role);
    else if (role === 'bot') onStartStory?.(item);
  }
  const canUse = (role: PrimaryLibraryTab) =>
    role === 'bot' ? !!(onUseContent || onStartStory) : !!onUseContent;
  function openNew() {
    cancelOpening();
    onClearReturnToChat?.();
    setEditing({ kind: tab, item: null });
  }
  function changeFolder(next: FolderFilter) {
    setFolder(next);
    setQuery('');
    setSelectedIds([]);
  }
  const categoryEmpty = !!library && categoryItems.length === 0 && !query;
  function setView(mode: LibraryViewMode) {
    const next = { ...views, [tab]: mode };
    setViews(next);
    saveLibraryView(tab, mode);
  }
  function setSort(mode: LibrarySort) {
    const next = { ...sortByTab, [tab]: mode };
    setSortByTab(next);
    saveLibrarySort(tab, mode);
  }
  function moveManualItem(id: string, beforeId: string | null) {
    const next = reorderManually(categoryItems, manualOrder, 'ko', id, beforeId);
    setManualOrderByTab({ ...manualOrderByTab, [tab]: next });
    saveLibraryManualOrder(tab, next);
  }
  function moveManualByOffset(item: Content, offset: -1 | 1) {
    const beforeId = neighbourTarget(listOf(item.id), item.id, offset);
    if (beforeId !== undefined) moveManualItem(item.id, beforeId);
  }
  function setCardRatio(ratio: LibraryCardRatio) {
    const next = { ...cardRatioByTab, [tab]: ratio };
    setCardRatioByTab(next);
    saveLibraryCardRatio(tab, ratio);
  }

  const newLabel = `새 ${contentLabelKeys[tab]}`;
  return (
    <section
      ref={panelRef}
      className={`destination-page library-page${editing ? ' library-page-editing' : ''}${!library ? ' is-loading' : ''}`}
      data-testid="library-panel"
      aria-label={'서재'}
    >
      <DestinationHeader
        title={'서재'}
        hidden={!!editing}
        leading={headerLeading}
        trailing={headerTrailing}
        actions={
          library && (
            <>
              <RisuImport
                defaultKind={tab === 'bot' ? '' : tab}
                openRequest={importRequest}
                reload={reload}
                onContinueChat={onContinueChat}
                onOpenBackups={onOpenBackups}
              />
              {tab === 'bot' ? (
                <>
                  <ActionMenu label={'봇 더보기'}>
                    <div className="action-menu-group">
                      <button
                        type="button"
                        className="secondary"
                        title="Risu 카드(.charx) 형식의 새 봇 만들기"
                        onClick={openNew}
                      >
                        <AddIcon size={18} aria-hidden="true" />
                        {'새 Risu 봇'}
                      </button>
                    </div>
                  </ActionMenu>
                  <IconButton
                    className="primary"
                    icon={WorkIcon}
                    size={18}
                    label="새 작품"
                    text="새 작품"
                    title="우이모리 새 작품 만들기"
                    onClick={() => setCreatingWork(true)}
                  />
                </>
              ) : (
                <IconButton
                  className="primary"
                  icon={AddIcon}
                  size={18}
                  label={newLabel}
                  text={newLabel}
                  onClick={openNew}
                />
              )}
            </>
          )
        }
      />
      <Dialog
        open={!!pendingNavigation}
        title={'미저장 자료 확인'}
        variant="confirmation"
        role="alertdialog"
        onClose={() => {
          if (!savingNavigation) continueEditing();
        }}
      >
        <p>{'이동하면 저장하지 않은 편집 내용이 사라져요.'}</p>
        <ResourceEditorLeaveWarning />
        <DraftDiscardActions
          open={!!pendingNavigation}
          disabled={savingNavigation}
          onSavingChange={setSavingNavigation}
          onContinue={continueEditing}
          onSave={async () => {
            const destination = pendingNavigation;
            if (!destination || !(await saveActiveEditor())) return false;
            commitNavigation(destination);
            setPendingNavigation(null);
            return true;
          }}
          onDiscard={async () => {
            if (!pendingNavigation) return;
            setSavingNavigation(true);
            try {
              await discardActiveEditor();
              commitNavigation(pendingNavigation);
              setPendingNavigation(null);
            } catch (error) {
              onError(toUiMessage(error));
            } finally {
              setSavingNavigation(false);
            }
          }}
          discardLabel={'초안 버리고 이동'}
        />
      </Dialog>
      <NativeWorkCreator
        open={creatingWork}
        canStartChat={canUse('bot')}
        onClose={() => setCreatingWork(false)}
        onCreated={async (created, mode) => {
          setCreatingWork(false);
          try {
            if (folder !== 'all') {
              await organizer.mutate(libraryEndpoints.moveItems, {
                items: [{ kind: 'content', id: created.id }],
                category: 'bot',
                folderId: folder,
              });
            }
          } catch (cause) {
            onError(`작품은 만들어졌지만 폴더에 배치하지 못했어요. ${toUiMessage(cause)}`);
          }
          try {
            await reload();
          } catch (cause) {
            onError(`작품은 만들어졌지만 목록을 갱신하지 못했어요. ${toUiMessage(cause)}`);
          }
          if (mode === 'start-chat') {
            applyRole(created, 'bot');
          } else {
            requestNavigation({ editor: { kind: 'bot', item: created } });
          }
        }}
      />
      <LibraryMoveDialog
        items={moving}
        category={tab}
        organizer={organizer}
        onClose={() => setMoving(null)}
        onMoved={() => {
          setMoving(null);
          setSelectedIds([]);
          setSelecting(false);
        }}
      />
      {folderEditor.dialogs}
      {loading && <LoadingState presentation="inline" label={'자료 본문을 불러오는 중이에요…'} />}
      {!library ? (
        <LoadingState
          presentation="region"
          loading={!libraryError}
          error={libraryError}
          label={'서재를 불러오는 중이에요…'}
          errorLabel={'서재를 불러오지 못했어요.'}
          onRetry={() => void reload().catch(() => {})}
        />
      ) : editing ? (
        <LibraryContentEditor
          key={editing.item ? refValue(editing.item) : `new-${editing.kind}`}
          library={library}
          reload={reload}
          onError={onError}
          initial={editing.item}
          fresh={editing.fresh}
          kind={editing.kind}
          onClose={() => navigate(tab, true)}
          onDeleted={() => switchTab(tab, true)}
          onDirtyChange={setDirty}
          placement={(item) => {
            const folderId = item ? folderOf(item.id) : null;
            return {
              category: item ? categoryOf(item) : editing.kind,
              folder: folderId
                ? organization?.folders.find((entry) => entry.id === folderId)?.title
                : undefined,
            };
          }}
          canUse={canUse}
          onUse={applyRole}
          onConfigureChat={onConfigureStartStory}
          onBotTheme={onBotTheme}
          chatsByBot={chatsByBot}
          returnChat={
            returnToChat && editing.item?.id === returnToChat.contentId
              ? { id: returnToChat.chatId, title: returnToChat.chatTitle }
              : null
          }
          onContinueChat={onContinueChat}
          onDuplicate={(item) => void openContent(item, 'clone')}
          onMove={(item) => setMoving([{ kind: 'content', id: item.id }])}
          moving={organizer.busy || loading}
          onCreated={(item, revision) => placeCreated(item, false, revision)}
          headerLeading={headerLeading}
          headerTrailing={headerTrailing}
        />
      ) : (
        <LibraryCatalogView
          library={library}
          tab={tab}
          query={query}
          onQueryChange={setQuery}
          sort={sort}
          onSortChange={setSort}
          view={views[tab]}
          onViewChange={setView}
          cardRatio={cardRatioByTab[tab]}
          onCardRatioChange={setCardRatio}
          folder={folder}
          onFolderChange={changeFolder}
          selecting={selecting}
          onSelectingChange={setSelecting}
          selectedIds={selectedIds}
          onSelectedIdsChange={setSelectedIds}
          selectionExitRef={selectionExit}
          loading={loading}
          categoryEmpty={categoryEmpty}
          searching={searching}
          sectioned={sectioned}
          folders={folders}
          counts={counts}
          folderCovers={folderCovers}
          categoryItemsCount={categoryItems.length}
          ordered={ordered}
          sections={sections}
          visible={visible}
          listOf={listOf}
          folderOf={folderOf}
          organizer={organizer}
          folderEditor={folderEditor}
          itemDrag={itemDrag}
          collapsedFolders={collapsedFolders}
          isCollapsed={isCollapsed}
          mainAvailable={mainAvailable}
          chatCount={chatCount}
          onNavigateTab={(next) => navigate(next)}
          onOpenContent={(item, action = 'edit') => {
            if (action === 'edit') rememberCatalogPosition(item.id);
            return openContent(item, action);
          }}
          chatsByBot={chatsByBot}
          onContinueChat={onContinueChat}
          onOpenNew={openNew}
          onOpenNewWork={tab === 'bot' ? () => setCreatingWork(true) : undefined}
          onStartMove={setMoving}
          onMoveManualByOffset={moveManualByOffset}
          onReload={reload}
          onCancelOpening={cancelOpening}
          onError={onError}
          onRequestImport={() => setImportRequest((count) => count + 1)}
          onStartStory={onStartStory}
          onConfigureStartStory={onConfigureStartStory}
          onBotTheme={onBotTheme}
          onImportChat={onImportChat}
          onUseContent={onUseContent}
          onOpenConnections={onOpenConnections}
          onOpenModels={onOpenModels}
          onInstallStarterWork={onInstallStarterWork}
          onOpenPromptLibrary={onOpenPromptLibrary}
          onOpenIllustrationGallery={onOpenIllustrationGallery}
          onNewStory={onNewStory}
          onOpenGuide={onOpenGuide}
        />
      )}
    </section>
  );
}
