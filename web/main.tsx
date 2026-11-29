import { libraryEndpoints } from '#contracts';
import { QueryClientProvider } from '@tanstack/react-query';
import { Menu } from 'lucide-react';
import {
  type ComponentProps,
  type CSSProperties,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { createRoot } from 'react-dom/client';
import type { HelperRecentTask } from '../core/activity-feed.js';
import type { EditorFocus } from '../core/editor-focus.js';
import type {
  HelperContextReference,
  HelperResourceRef,
  HelperScope,
  HelperTaskResultTarget,
} from '../core/helper.js';
import type { Content } from '../core/product.js';
import { combinationOwner, matchesPromptCombination } from '../core/prompt-combinations.js';
import { imageInputSupported } from '../core/provider-image-reference.js';
import type { NotificationIntent } from '../core/push.js';
import type { ReaderTarget } from '../core/reader-target.js';
import type { ContentRole } from '../core/risu-content.js';
import { promptControls } from '../core/risu-prompt.js';
import type { SceneDeletionResult } from '../core/scene-deletion.js';
import { callEndpoint } from './api.js';
import { toUiMessage } from './api-errors.js';
import { subscribeAppHistory } from './app-history.js';
import { ReaderEditingContext } from './Bookmarks.js';
import { BotNavigation, type ChatFolder } from './BotTreeNavigation.js';
import { ChatPromptOptions } from './ChatPromptOptions.js';
import type { Section as ChatSettingsSection } from './ChatSettingsPanel.js';
import { CodexContentWarningDialog } from './CodexContentWarningDialog.js';
import {
  type ComposerDraft,
  useComposerDraftEmpty,
  useComposerDraftText,
} from './composer-draft.js';
import { Dialog } from './Dialog.js';
import { DismissibleError } from './DismissibleError.js';
import { EditorHelperContext } from './editor-helper.js';
import {
  BotChatImportDialog,
  ChatContextDialog,
  EpisodeHandoverDialog,
  HelperPanel,
  LibraryPanel,
  ManuscriptExportDialog,
  OnboardingGuideDialog,
  OutlinePanel,
  preloadWorkspacePanels,
  PromptLibrary,
  RequestPreviewDialog,
  WorldHubModal,
  workspaceFallback,
} from './features/workspace/deferred-panels.js';
import { ReadingSettingsContent } from './features/workspace/ReadingSettingsContent.js';
import { StoryComposerDock } from './features/workspace/StoryComposerDock.js';
import { StoryReaderStage } from './features/workspace/StoryReaderStage.js';
import { StoryWorkspaceHeader } from './features/workspace/StoryWorkspaceHeader.js';
import { buildPaletteEntries, WorkspaceDialogs } from './features/workspace/WorkspaceDialogs.js';
import { FontProvider, useFonts } from './FontContext.js';
import type { HelperHandoff } from './HelperPanel.js';
import { IconButton } from './IconButton.js';
import { appQueryClient, SseQueryBridge } from './lib/query-client.js';
import { LoadingState } from './LoadingState.js';
import { MaintenanceBanner } from './MaintenanceBanner.js';
import { isModelSelectable } from './model-selection.js';
import { NoticeBanner } from './NoticeBanner.js';
import {
  type ResponseDisplayMode,
  readFontSize,
  readPresentationChoice,
  usePresentationSetting,
  watchPresentationWriteFailure,
} from './presentation-settings.js';
import { startPwa, subscribeNotificationNavigation } from './pwa.js';
import { ReadingPreferencesContext } from './ReadingPreferencesContext.js';
import type { RequestPreviewDialog as RequestPreviewDialogPanel } from './RequestPreviewDialog.js';
import { type ResourceAnchor, ResourceAnchorContext } from './resource-anchor.js';
import { captureActiveEditorContext, getActiveEditorContext } from './resource-editor.js';
import { pendingSceneDeletions, SceneDeleteDialog } from './SceneDeleteAction.js';
import { RootErrorBoundary } from './RootErrorBoundary.js';
import { SessionGate, SessionRequiredContext } from './SessionGate.js';
import { ShortcutKeys, useShortcut, useShortcutLabel } from './shortcuts.js';
import {
  fitSidePanelWidth,
  MIN_CENTER_WIDTH,
  readSidePanelWidth,
  readWorkspacePanelState,
  SIDE_PANEL_MAX_WIDTH,
  type SidePanelTab,
  sidePanelMinimumWidth,
  writeWorkspacePanelState,
} from './side-panel.js';
import { SidePanelResizer } from './SidePanelResizer.js';
import { focusSidePanelTab, SidePanelTabs } from './SidePanelTabs.js';
import { storageKeys } from './storage-keys.js';
import { useStoryBoard } from './useStoryBoard.js';
import { useWorldStateSummary } from './useWorldStateSummary.js';
import { modelLabel } from './storyLabels.js';
import { ThemeProvider, useThemes } from './ThemeContext.js';
import { TransientNotice, TransientNoticeProvider } from './TransientNotice.js';
import { UiError } from './ui-error.js';
import { CloseIcon, HelperIcon } from './ui-icons.js';
import { useBottomFollow } from './useBottomFollow.js';
import { useCompactLayout } from './useCompactLayout.js';
import { selectedHelperSession } from './useHelperSessions.js';
import { useReadingPreferences } from './useReadingPreferences.js';
import { useStableHandler } from './useStableHandler.js';
import { useStory } from './useStory.js';
import { useTestMode } from './useTestMode.js';
import './style.css';
import './product.css';
import './sidebar.css';
import './side-panel.css';

const noSources: import('../core/types.js').Source[] = [];

function useOpenedOnce(open: boolean) {
  const [opened, setOpened] = useState(open);
  if (open && !opened) setOpened(true);
  return opened || open;
}

type Panel =
  | ''
  | 'navigation'
  | 'new'
  | 'story'
  | 'tasks'
  | 'settings'
  | 'reading'
  | 'outline'
  | 'model';

const READING_WIDTHS = [640, 720, 880];
const SIDEBAR_WIDTH = 248;
const SIDEBAR_WIDTHS = [SIDEBAR_WIDTH, 320, 400];
const RAIL_WIDTH = 56;

function DraftRequestPreviewDialog({
  draft,
  ...props
}: Omit<ComponentProps<typeof RequestPreviewDialogPanel>, 'request'> & { draft: ComposerDraft }) {
  return <RequestPreviewDialog {...props} request={useComposerDraftText(draft)} />;
}

function App() {
  const s = useStory();
  const readerContent = useRef<HTMLElement>(null);
  const readerFollow = useBottomFollow(
    s.reader,
    readerContent,
    !!s.active || s.submitting.includes(s.viewKey),
    false
  );
  const generate: typeof s.generate = (...args) => {
    readerFollow.follow();
    return s.generate(...args);
  };
  const latestGenerate = useRef(generate);
  latestGenerate.current = generate;
  const readerFollowing = readerFollow.following;
  // biome-ignore lint/correctness/useExhaustiveDependencies: Changing the chat ends following the previous chat.
  useEffect(() => {
    readerFollowing.current = false;
  }, [s.viewKey]);

  const draftEmpty = useComposerDraftEmpty(s.composerDraft);
  const { setScope: setThemeScope } = useThemes();
  const themeChatId = s.destination === 'story' ? s.selected : undefined;
  const themeBotId = themeChatId
    ? s.chats.find((chat) => chat.id === themeChatId)?.botId
    : undefined;
  useEffect(() => {
    if (typeof window === 'undefined') return;
    if ('requestIdleCallback' in window) {
      const id = window.requestIdleCallback(() => preloadWorkspacePanels(), { timeout: 2000 });
      return () => window.cancelIdleCallback(id);
    }
    const timer = globalThis.setTimeout(() => preloadWorkspacePanels(), 1200);
    return () => globalThis.clearTimeout(timer);
  }, []);

  useEffect(() => {
    setThemeScope({ chatId: themeChatId || undefined, botId: themeBotId });
  }, [themeChatId, themeBotId, setThemeScope]);

  const [nativeNotices, setNativeNotices] = useState<string[]>([]);
  const [sceneDeletion, setSceneDeletion] = useState<{
    chatId: string;
    sourceId: string;
    onDeleted: (result: SceneDeletionResult) => Promise<void>;
  } | null>(null);
  const [sceneDeletionVersion, setSceneDeletionVersion] = useState(0);
  // biome-ignore lint/correctness/useExhaustiveDependencies: The version invalidates the session storage snapshot.
  const pendingScenes = useMemo(
    () => pendingSceneDeletions(s.selected),
    [s.selected, sceneDeletionVersion]
  );
  const openSceneDeletion = (chatId: string, sourceId: string) => {
    setSceneDeletion({ chatId, sourceId, onDeleted: s.sceneDeletionCompletion(chatId) });
  };

  const testMode = useTestMode();
  const compact = useCompactLayout();

  const [sceneList, setSceneList] = useState(false);
  const sceneListOpener = useRef<HTMLButtonElement>(null);
  const [scenePosition, setScenePosition] = useState<{ scope: string; label: string } | null>(null);
  const updateScenePosition = useCallback(
    (label: string) => setScenePosition({ scope: s.viewKey, label }),
    [s.viewKey]
  );
  const [latestPosition, setLatestPosition] = useState<{ scope: string; visible: boolean } | null>(
    null
  );
  const updateLatestPosition = useCallback(
    (visible: boolean) => setLatestPosition({ scope: s.viewKey, visible }),
    [s.viewKey]
  );
  const sceneCount = s.detail?.reader.navigation.length ?? 0;

  const [settingsSection, setSettingsSection] = useState<ChatSettingsSection | undefined>();
  const openChatSettings = (section?: ChatSettingsSection) => {
    setSettingsSection(section);
    setPanel('story');
  };

  const [seenRuns, setSeenRuns] = useState<string[]>([]);
  const pendingObserver = useRef<IntersectionObserver | null>(null);
  useEffect(() => {
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          const id = (entry.target as HTMLElement).dataset.runId;
          if (id && entry.isIntersecting)
            setSeenRuns((old) => (old.includes(id) ? old : [...old, id]));
        }
      },
      { threshold: 0.4 }
    );
    pendingObserver.current = observer;
    return () => observer.disconnect();
  }, []);

  const menuReturn = useRef<HTMLElement | null>(null);
  const fromChatMenu = (event: { currentTarget: HTMLElement }) => {
    menuReturn.current =
      event.currentTarget.closest('.chat-menu')?.querySelector<HTMLElement>('summary') ?? null;
  };

  const [settingsTab, setSettingsTab] = useState<string | undefined>();
  const [storyUiThemeTarget, setStoryUiThemeTarget] = useState<{ botId: string; title: string }>();
  const [promptToEdit, setPromptToEdit] = useState<string | null>(null);
  const [helperResource, setHelperResource] = useState<HelperResourceRef | null>(null);
  const clearHelperResource = useCallback(() => setHelperResource(null), []);

  const [restoredPanel] = useState(() => {
    const state = readWorkspacePanelState();
    if (compact) return 'closed';
    if (
      state !== 'helper-workspace' &&
      innerWidth - RAIL_WIDTH - MIN_CENTER_WIDTH < sidePanelMinimumWidth('helper')
    )
      return 'closed';
    return state;
  });
  const [workspacePanel, setWorkspacePanel] = useState<SidePanelTab | null>(
    restoredPanel === 'helper' || restoredPanel === 'helper-workspace' ? 'helper' : null
  );
  const lastSidePanelTab = useRef<SidePanelTab>('helper');
  useEffect(() => {
    if (workspacePanel) lastSidePanelTab.current = workspacePanel;
  }, [workspacePanel]);
  const [helperExpanded, setHelperExpanded] = useState(restoredPanel === 'helper-workspace');
  const [helperScope, setHelperScope] = useState<HelperScope | null>(null);
  const rememberHelperScope = useCallback((next: HelperScope) => {
    setHelperScope((previous) =>
      JSON.stringify(previous) === JSON.stringify(next) ? previous : next
    );
  }, []);
  const helperReturnToSidecar = useRef(false);
  const [helperNavigationHost, setHelperNavigationHost] = useState<HTMLDivElement | null>(null);
  const helperNavigationActions = useRef<{ create: () => void; activity: () => void } | null>(null);
  const [helperSearchRequest, setHelperSearchRequest] = useState(0);
  const [contentToOpen, setContentToOpen] = useState<string | null>(null);
  const [resourceAnchor, setResourceAnchor] = useState<ResourceAnchor | null>(null);
  const consumeResourceAnchor = useCallback(
    (epoch: number) => setResourceAnchor((current) => (current?.epoch === epoch ? null : current)),
    []
  );
  const resourceAnchorRequest = useMemo(
    () => ({ anchor: resourceAnchor, consume: consumeResourceAnchor }),
    [resourceAnchor, consumeResourceAnchor]
  );
  const helperResultNavigation = useRef(0);
  const [helperNavigation, setHelperNavigation] = useState<{
    conversationId: string;
    taskId: string;
    sequence: number;
    epoch: number;
  } | null>(null);

  const optionsOpen = workspacePanel === 'options';
  const helperOpen = workspacePanel === 'helper';
  const helperWorkspaceOpen = helperOpen && helperExpanded;
  useEffect(() => {
    if (!helperOpen) setHelperScope(null);
  }, [helperOpen]);

  const [optionsDirty, setOptionsDirty] = useState(false);
  const [optionsBusy, setOptionsBusy] = useState(false);
  const inputTranslationDisabled =
    !s.draftReady ||
    optionsBusy ||
    !s.detail ||
    s.hasPendingRequest ||
    s.submitting.includes(s.viewKey);

  const helperHandoffEpoch = useRef(0);
  const [helperHandoff, setHelperHandoff] = useState<HelperHandoff>();
  const [helperMounted, setHelperMounted] = useState(false);
  if (!helperMounted && (helperOpen || !!helperHandoff || !!helperNavigation))
    setHelperMounted(true);

  const [editingSources, setEditingSources] = useState<string[]>([]);
  const onSourceEditing = useCallback((sourceId: string, editing: boolean) => {
    setEditingSources((current) =>
      editing === current.includes(sourceId)
        ? current
        : editing
          ? [...current, sourceId]
          : current.filter((id) => id !== sourceId)
    );
  }, []);
  const sourceEditing = editingSources.length > 0;

  const [requestDecision, setRequestDecision] = useState<{
    scope: string;
    kind: 'admission';
  } | null>(null);
  const currentRequestDecision =
    requestDecision?.scope === s.viewKey && s.hasPendingRequest ? requestDecision.kind : null;
  useEffect(() => {
    if (requestDecision && !currentRequestDecision) setRequestDecision(null);
  }, [requestDecision, currentRequestDecision]);

  const submitRequest = async (checkingEditedRequest = false) => {
    if (
      optionsBusy ||
      (sourceEditing && !checkingEditedRequest) ||
      s.submitting.includes(s.viewKey)
    )
      return false;
    if (s.active && !s.hasPendingRequest && !checkingEditedRequest) return s.queueRequest();
    if (s.hasPendingRequest) {
      setRequestDecision({ scope: s.viewKey, kind: 'admission' });
      return false;
    }
    return generate();
  };

  const optionsButton = useRef<HTMLButtonElement>(null);
  const requestImageInput = useRef<HTMLInputElement>(null);
  const [panel, setPanel] = useState<Panel>('');
  const [outlineTarget, setOutlineTarget] = useState<{ nodeId: string; epoch: number } | null>(
    null
  );
  useEffect(() => {
    if (panel !== 'settings') setStoryUiThemeTarget(undefined);
  }, [panel]);

  const [searchingChats, setSearchingChats] = useState(false);
  const [keyboardSearch, setKeyboardSearch] = useState<{ query: string } | null>(null);
  const searchOpener = useRef<HTMLElement | null>(null);
  const openChatSearch = () => {
    searchOpener.current = document.activeElement as HTMLElement | null;
    setKeyboardSearch(null);
    setSearchingChats(true);
  };
  const searchFromKeyboard = (query = '') => {
    openChatSearch();
    setKeyboardSearch({ query });
  };
  const openWorkspaceSearch = () => {
    if (!helperWorkspaceOpen) return openChatSearch();
    if (compact) setPanel('navigation');
    else setSidebarCollapsed(false);
    setHelperSearchRequest((value) => value + 1);
  };
  const createHelperSession = () => {
    helperNavigationActions.current?.create();
    if (panel === 'navigation') setPanel('');
  };

  // biome-ignore lint/correctness/useExhaustiveDependencies: A new chat starts with the list closed and nothing seen yet.
  useEffect(() => {
    setSceneList(false);
    setSeenRuns([]);
  }, [s.viewKey]);
  useEffect(() => {
    if (panel !== '' || !menuReturn.current) return;
    const target = menuReturn.current;
    menuReturn.current = null;
    const frame = requestAnimationFrame(() => target.focus());
    return () => cancelAnimationFrame(frame);
  }, [panel]);

  const [initialBot, setInitialBot] = useState<Content>();
  const [initialFolder, setInitialFolder] = useState<ChatFolder>();
  const [initialPersona, setInitialPersona] = useState<Content>();
  const [initialModules, setInitialModules] = useState<Content[] | undefined>();
  const [quickStartNew, setQuickStartNew] = useState(false);
  const [moduleToUse, setModuleToUse] = useState<Content | null>(null);
  const [libraryTab, setLibraryTab] = useState<'bot' | 'persona' | 'module' | 'prompts'>('bot');
  useEffect(() => {
    if (s.destination !== 'library' || libraryTab !== 'prompts') setHelperResource(null);
  }, [s.destination, libraryTab]);
  const [libraryListRequest, setLibraryListRequest] = useState(0);

  const errorScope = `${s.destination}:${libraryTab}:${s.viewKey}`;
  const previousErrorScope = useRef(errorScope);
  useEffect(() => {
    if (previousErrorScope.current !== errorScope) {
      previousErrorScope.current = errorScope;
      s.setError(null);
    }
  }, [errorScope, s.setError]);
  useEffect(
    () =>
      watchPresentationWriteFailure(() =>
        s.setError(
          '이 브라우저에 설정을 저장하지 못했어요. 새로고침하면 이전 값으로 돌아가요. 브라우저의 사이트 저장 공간을 확인해 주세요.'
        )
      ),
    [s.setError]
  );

  const [newKey, setNewKey] = useState(0);
  const newStoryView = useRef({ key: newKey, active: panel === 'new' });
  newStoryView.current = { key: newKey, active: panel === 'new' };
  const modelPickerScope = useRef<string | null>(null);
  modelPickerScope.current = panel === 'model' ? s.viewKey : null;
  const settingsReturnToNew = useRef(false);
  const [focus, setFocus] = useState(false);
  const [sceneNavigatorEnabled, setSceneNavigatorEnabled] = usePresentationSetting(
    storageKeys.sceneNavigator,
    () => readPresentationChoice(storageKeys.sceneNavigator, ['true', 'false'], 'true') === 'true'
  );
  const showSceneNavigator = sceneNavigatorEnabled && !focus;
  useEffect(() => {
    if (focus) setSceneList(false);
  }, [focus]);

  const [inspectedRun, setInspectedRun] = useState('');
  const [chatTool, setChatTool] = useState<{
    scope: string;
    kind: 'lore' | 'compact' | 'export' | 'preview' | 'handover' | 'world-hub';
  } | null>(null);
  const currentChatTool = chatTool?.scope === s.viewKey ? chatTool.kind : null;
  const navigationOpener = useRef<HTMLButtonElement>(null);
  const navigationReturnFocus = useRef<HTMLButtonElement>(null);

  const [sidebarCollapsed, setSidebarCollapsed] = usePresentationSetting(
    storageKeys.sidebarCollapsed,
    () =>
      readPresentationChoice(storageKeys.sidebarCollapsed, ['true', 'false'], 'false') === 'true',
    { follow: false }
  );
  const [viewportWidth, setViewportWidth] = useState(() => window.innerWidth);
  const [panelSidebarExpanded, setPanelSidebarExpanded] = useState(false);
  const [libraryEditorOpen, setLibraryEditorOpen] = useState(false);
  const [editorSidebarExpanded, setEditorSidebarExpanded] = useState(false);
  const [readingWidth, setReadingWidth] = usePresentationSetting(storageKeys.readingWidth, () =>
    readPresentationChoice(storageKeys.readingWidth, READING_WIDTHS, 720)
  );
  const [panelWidth, setPanelWidth] = usePresentationSetting(
    storageKeys.panelWidth,
    readSidePanelWidth,
    { follow: false }
  );
  const [sidebarWidth, setSidebarWidth] = usePresentationSetting(storageKeys.sidebarWidth, () =>
    readPresentationChoice(storageKeys.sidebarWidth, SIDEBAR_WIDTHS, SIDEBAR_WIDTH)
  );
  const desktopSidebarWidth = Math.min(
    sidebarWidth,
    Math.max(SIDEBAR_WIDTH, viewportWidth - MIN_CENTER_WIDTH)
  );
  useEffect(() => {
    const resize = () => setViewportWidth(window.innerWidth);
    window.addEventListener('resize', resize);
    return () => window.removeEventListener('resize', resize);
  }, []);

  const storyPanels = s.destination === 'story' && !!s.selected;
  const optionsVisible = optionsOpen && storyPanels;
  const storyBoard = useStoryBoard(
    storyPanels ? s.selected : '',
    s.detail?.sources.some((source) => source.id === s.readingSourceId)
      ? s.readingSourceId
      : undefined,
    !!s.detail?.chat.settings.storyUi,
    s.detail?.sources ?? noSources,
    s.detail?.jobs
  );
  const [worldStateRefresh, setWorldStateRefresh] = useState(0);
  const worldSummary = useWorldStateSummary(
    storyPanels ? s.selected : '',
    `${s.detail?.reader.cursor ?? 0}:${worldStateRefresh}`
  );
  const worldStatusLabel =
    [worldSummary?.location, worldSummary?.time].filter(Boolean).join(' · ') ||
    (storyBoard.pins.length ? `고정 화면 ${storyBoard.pins.length}` : '');
  const roomBesideRail = viewportWidth - RAIL_WIDTH - MIN_CENTER_WIDTH;
  const outlineSidecarAvailable = !compact && roomBesideRail >= sidePanelMinimumWidth('outline');
  const outlineSidecarVisible =
    workspacePanel === 'outline' &&
    storyPanels &&
    !!s.detail &&
    outlineSidecarAvailable &&
    panel !== 'outline';
  const workspacePanelOpen =
    (helperOpen && !helperExpanded) || optionsVisible || outlineSidecarVisible;
  const panelMinimum = sidePanelMinimumWidth(outlineSidecarVisible ? 'outline' : 'helper');
  const shownPanelWidth = fitSidePanelWidth(panelWidth, panelMinimum, roomBesideRail);
  const dockBesideSidebar = desktopSidebarWidth + shownPanelWidth + MIN_CENTER_WIDTH;
  const dockBesideRail = RAIL_WIDTH + shownPanelWidth + MIN_CENTER_WIDTH;
  const autoCollapseSidebar =
    workspacePanelOpen &&
    viewportWidth >= dockBesideRail &&
    viewportWidth < dockBesideSidebar &&
    !panelSidebarExpanded;
  const editorNeedsRoom = !compact && s.destination === 'library' && libraryEditorOpen;
  const editorCollapsesSidebar = editorNeedsRoom && !editorSidebarExpanded;
  const sidebarHidden =
    sidebarCollapsed || (!helperWorkspaceOpen && (autoCollapseSidebar || editorCollapsesSidebar));
  const panelModal =
    viewportWidth < dockBesideRail || (!sidebarHidden && viewportWidth < dockBesideSidebar);
  const shownNavigationWidth =
    focus && !helperWorkspaceOpen ? 0 : sidebarHidden ? RAIL_WIDTH : desktopSidebarWidth;
  const panelMaximum = Math.min(
    SIDE_PANEL_MAX_WIDTH,
    Math.max(panelMinimum, viewportWidth - shownNavigationWidth - MIN_CENTER_WIDTH)
  );
  useEffect(() => {
    if (!workspacePanelOpen) setPanelSidebarExpanded(false);
  }, [workspacePanelOpen]);
  useEffect(() => {
    if (!editorNeedsRoom) setEditorSidebarExpanded(false);
  }, [editorNeedsRoom]);

  const panelRestorePending = useRef(restoredPanel === 'outline' || restoredPanel === 'options');
  useLayoutEffect(() => {
    if (!panelRestorePending.current) return;
    if (workspacePanel || panel || s.destination !== 'story') {
      panelRestorePending.current = false;
      return;
    }
    if (s.selected && s.detail?.chat.id !== s.selected) return;
    panelRestorePending.current = false;
    if (
      viewportWidth >= dockBesideRail &&
      storyPanels &&
      !!s.detail &&
      (restoredPanel === 'options' || (restoredPanel === 'outline' && outlineSidecarAvailable))
    )
      setWorkspacePanel(restoredPanel);
  }, [
    restoredPanel,
    workspacePanel,
    panel,
    s.destination,
    s.selected,
    s.detail,
    viewportWidth,
    dockBesideRail,
    storyPanels,
    outlineSidecarAvailable,
  ]);
  useEffect(() => {
    if (!panelRestorePending.current)
      writeWorkspacePanelState(
        helperWorkspaceOpen ? 'helper-workspace' : (workspacePanel ?? 'closed')
      );
  }, [workspacePanel, helperWorkspaceOpen]);

  const [theme, setTheme] = usePresentationSetting(storageKeys.theme, () =>
    readPresentationChoice(storageKeys.theme, ['system', 'dark', 'light'] as const, 'system')
  );
  const [font, setFont] = usePresentationSetting<string>(storageKeys.font, () =>
    readPresentationChoice(storageKeys.font, ['sans', 'serif'], 'sans')
  );
  const [fontSize, setFontSize] = usePresentationSetting(storageKeys.fontSize, readFontSize);
  const [enterSend, setEnterSend] = usePresentationSetting(
    storageKeys.enterSend,
    () => readPresentationChoice(storageKeys.enterSend, ['true', 'false'], 'false') === 'true'
  );
  const [readingLanguage, setReadingLanguage] = usePresentationSetting<string>(
    storageKeys.readingLanguage,
    () =>
      readPresentationChoice(
        storageKeys.readingLanguage,
        ['translation', 'original'],
        'translation'
      )
  );
  const [illustrationsCollapsed, setIllustrationsCollapsed] = usePresentationSetting(
    storageKeys.illustrationsCollapsed,
    () =>
      readPresentationChoice(storageKeys.illustrationsCollapsed, ['true', 'false'], 'false') ===
      'true'
  );
  const [mobileStatusBarEnabled, setMobileStatusBarEnabled] = usePresentationSetting(
    storageKeys.mobileStatusBar,
    () => readPresentationChoice(storageKeys.mobileStatusBar, ['true', 'false'], 'false') === 'true'
  );
  const [responseDisplay, setResponseDisplay] = usePresentationSetting<ResponseDisplayMode>(
    storageKeys.responseDisplay,
    () =>
      readPresentationChoice(storageKeys.responseDisplay, ['stream', 'complete'] as const, 'stream')
  );
  const fonts = useFonts();
  const reading = useReadingPreferences(font, fontSize, readingWidth, fonts);

  const [libraryDirty, setLibraryDirty] = useState(false);
  const [importBot, setImportBot] = useState<Content | null>(null);
  const [pendingNavigation, setPendingNavigation] = useState<null | (() => void)>(null);
  const [discardingNavigation, setDiscardingNavigation] = useState(false);
  const [navigationDiscardError, setNavigationDiscardError] = useState<string | null>(null);

  const currentPrompt = s.currentPrompt;
  const pinned = s.detail?.profile?.pinned;
  const promptAvailable = !pinned?.mainPromptPresetId || !!currentPrompt;
  const hasCreativeOptions = !!currentPrompt && promptControls(currentPrompt.program).length > 0;
  const creativePresets =
    s.library?.promptCombinations?.filter(
      (item) =>
        currentPrompt &&
        matchesPromptCombination(
          item,
          combinationOwner(currentPrompt, 'main'),
          'main',
          currentPrompt.program
        )
    ) ?? [];
  const recentChatByContent: Record<string, string> = {};
  const recentActivity: Record<string, string> = {};
  for (const chat of s.chats) {
    if (
      chat.botId &&
      chat.lastActivityAt &&
      (!recentActivity[chat.botId] || chat.lastActivityAt > recentActivity[chat.botId])
    ) {
      recentActivity[chat.botId] = chat.lastActivityAt;
      recentChatByContent[chat.botId] = chat.id;
    }
  }

  const mainModelRef = pinned?.mainModel ?? s.promptWorkspace?.modelRoutes.main;
  const mainModel = s.library?.models.find((item) => item.id === mainModelRef?.id);
  const mainAvailable =
    !!mainModel &&
    !!s.library &&
    isModelSelectable(mainModel, s.library.models, s.library.connections);
  const mainConnection = s.library?.connections.find(
    (connection) => connection.id === mainModel?.connectionId
  );
  const imageSupport =
    mainModel && mainConnection
      ? imageInputSupported(mainConnection.protocol, mainModel.modelId)
      : null;
  const modelCheckReady = !!s.detail && !!s.library && !!s.promptWorkspace;
  const mainDescription = !modelCheckReady
    ? '본문 모델을 확인하고 있어요'
    : mainModel
      ? `${modelLabel(mainModel, s.library)}${mainAvailable ? '' : ', 사용 불가'}`
      : mainModelRef
        ? '선택한 본문 모델: 확인 필요'
        : '본문 모델을 선택해 주세요';
  const helperModel = s.library?.models.find(
    (item) => item.id === s.promptWorkspace?.helperModel?.id
  );
  const helperAvailable =
    !!helperModel &&
    !!s.library &&
    isModelSelectable(helperModel, s.library.models, s.library.connections);
  const helperDescription = helperModel
    ? `${modelLabel(helperModel, s.library)}${helperAvailable ? '' : ', 사용 불가'}`
    : s.promptWorkspace?.helperModel
      ? '선택한 도우미 모델: 확인 필요'
      : '도우미 모델을 선택해 주세요';
  const mainShortDescription = !modelCheckReady
    ? '모델 확인 중'
    : mainModel
      ? `${mainModel.title}${mainAvailable ? '' : ', 사용 불가'}`
      : mainModelRef
        ? '모델 확인 필요'
        : '모델 선택';

  const [pageVisible, setPageVisible] = useState(() => !document.hidden);
  useEffect(() => {
    const update = () => setPageVisible(!document.hidden);
    document.addEventListener('visibilitychange', update);
    return () => document.removeEventListener('visibilitychange', update);
  }, []);
  const queuedRunEnded =
    !!s.queuedRequest &&
    s.detail?.chat.id === s.queuedRequest.chatId &&
    s.active?.id !== s.queuedRequest.runId;
  const queueBlocked =
    optionsBusy ||
    optionsDirty ||
    sourceEditing ||
    s.profileDirty ||
    s.quickBusy ||
    s.hasPendingRequest ||
    !!currentRequestDecision ||
    s.submitting.includes(s.viewKey) ||
    !!s.codexWarning.warning ||
    !s.draftReady ||
    !!s.draftRecovery ||
    (!testMode && !mainAvailable) ||
    !promptAvailable;
  const sendQueuedRequest = s.sendQueuedRequest;
  useEffect(() => {
    if (queuedRunEnded && pageVisible)
      void sendQueuedRequest(queueBlocked, (queued) =>
        latestGenerate.current(undefined, undefined, false, undefined, queued)
      );
  }, [queuedRunEnded, pageVisible, queueBlocked, sendQueuedRequest]);

  const composerStatus = [
    s.hasPendingRequest && !s.submitting.includes(s.viewKey)
      ? '이전 요청이 접수됐는지 확인해 주세요.'
      : '',
    s.cancelling ? '원문 생성 취소 중…' : '',
    s.imagesDecoding ? '참고 이미지를 준비하고 있어요…' : '',
    s.draftImages.length && !testMode && imageSupport === false
      ? '선택한 모델은 이미지 입력을 지원하지 않아요.'
      : '',
    s.profileDirty ? '채팅 설정에 저장하지 않은 변경이 있어요.' : '',
  ]
    .filter(Boolean)
    .join(' ');

  useEffect(() => {
    const media = matchMedia('(prefers-color-scheme: dark)');
    const apply = () => {
      document.documentElement.dataset.theme =
        theme === 'system' ? (media.matches ? 'dark' : 'light') : theme;
    };
    apply();
    media.addEventListener('change', apply);
    return () => media.removeEventListener('change', apply);
  }, [theme]);
  useEffect(() => {
    document.documentElement.style.setProperty('--sidebar-w', `${desktopSidebarWidth}px`);
  }, [desktopSidebarWidth]);
  useEffect(() => {
    const viewport = visualViewport;
    const update = () =>
      document.documentElement.style.setProperty(
        '--app-height',
        `${viewport?.height ?? innerHeight}px`
      );
    update();
    viewport?.addEventListener('resize', update);
    return () => viewport?.removeEventListener('resize', update);
  }, []);
  useEffect(() => {
    const onPop = () => {
      settingsReturnToNew.current = false;
      setPanel('');
    };
    return subscribeAppHistory(onPop);
  }, []);

  function newStory(
    bot?: Content,
    folder?: ChatFolder,
    persona?: Content,
    modules?: Content[],
    quickStart = !!bot && !persona && modules === undefined
  ) {
    settingsReturnToNew.current = false;
    setInitialBot(bot);
    setInitialFolder(folder);
    setInitialPersona(persona);
    setInitialModules(modules);
    setQuickStartNew(quickStart);
    setNewKey((old) => old + 1);
    setPanel('new');
  }
  function configureNewStory(bot: Content, folder?: ChatFolder) {
    newStory(bot, folder, undefined, undefined, false);
  }

  const [pendingNotification, setPendingNotification] = useState<NotificationIntent | null>(null);
  const notificationBlocked = sourceEditing || optionsDirty || libraryDirty || panel === 'settings';
  const notificationSelect = useRef((intent: NotificationIntent) => {
    if (notificationBlocked) setPendingNotification(intent);
    else select(intent.chatId, intent.target);
  });
  notificationSelect.current = (intent) => {
    if (notificationBlocked) setPendingNotification(intent);
    else select(intent.chatId, intent.target);
  };
  useEffect(
    () => subscribeNotificationNavigation((intent) => notificationSelect.current(intent)),
    []
  );

  function select(id: string, target?: ReaderTarget) {
    helperResultNavigation.current++;
    const go = () => {
      if (helperWorkspaceOpen) setWorkspacePanel(null);
      setHelperExpanded(false);
      if (target) s.openTarget(target);
      else s.select(id);
      setPanel('');
    };
    if (libraryDirty && s.destination === 'library') {
      setPanel('');
      setPendingNavigation(() => go);
    } else go();
  }
  function openRecentHelper(task: HelperRecentTask) {
    helperReturnToSidecar.current = false;
    const epoch = ++helperHandoffEpoch.current;
    setPanel('');
    setHelperExpanded(true);
    setWorkspacePanel('helper');
    setHelperNavigation((previous) => ({
      conversationId: task.conversationId,
      taskId: task.id,
      sequence: (previous?.sequence ?? 0) + 1,
      epoch,
    }));
  }
  function showLibrary(tab: 'bot' | 'persona' | 'module' | 'prompts' = 'bot') {
    helperResultNavigation.current++;
    const go = () => {
      if (helperWorkspaceOpen) setWorkspacePanel(null);
      setHelperExpanded(false);
      setLibraryTab(tab);
      setLibraryListRequest((value) => value + 1);
      s.showLibrary();
      setPanel('');
    };
    if (
      libraryDirty &&
      s.destination === 'library' &&
      (tab === 'prompts') !== (libraryTab === 'prompts')
    ) {
      setPanel('');
      setPendingNavigation(() => go);
    } else go();
  }
  function useContent(content: Content, role: ContentRole) {
    if (role === 'bot') newStory(content);
    else if (role === 'persona') newStory(undefined, undefined, content);
    else setModuleToUse(content);
  }
  async function openResultDestination(navigation: number, target: HelperTaskResultTarget) {
    if (target.kind === 'content') {
      const content = (await callEndpoint(libraryEndpoints.readContent, {
        id: target.id,
      })) as Content;
      await s.loadLibrary();
      if (navigation !== helperResultNavigation.current) return;
      setLibraryTab(content.kind === 'persona' || content.kind === 'module' ? content.kind : 'bot');
      setContentToOpen(content.id);
      s.showLibrary();
    } else if (target.kind === 'prompt-preset') {
      await s.loadLibrary();
      if (navigation !== helperResultNavigation.current) return;
      setLibraryTab('prompts');
      setPromptToEdit(target.id);
      s.showLibrary();
    } else if (target.kind === 'illustration' || target.kind === 'scene') {
      const chatId =
        target.chatId ?? s.detail?.sources.find((source) => source.id === target.id)?.chatId;
      if (!chatId) throw new UiError('결과를 열지 못했어요.');
      s.openTarget({ chatId, sourceId: target.id, representation: 'original' });
      setPanel('');
    } else if (target.kind === 'translation' && target.chatId) {
      s.openTarget({ chatId: target.chatId, sourceId: target.id, representation: 'translation' });
      setPanel('');
    } else if (target.kind === 'chat' || target.kind === 'chat-lore') {
      if (s.selected !== target.id || s.destination !== 'story') s.select(target.id);
      setPanel('');
    } else if (target.kind === 'outline') {
      if (s.selected !== target.id || s.destination !== 'story') s.select(target.id);
      openOutlineWorkspace();
    } else if (target.kind === 'notes') {
      if (s.selected !== target.id || s.destination !== 'story') s.select(target.id);
      setSettingsSection('story');
      setPanel('story');
    } else if (
      target.kind === 'settings' &&
      (target.setting?.startsWith('newChat.') ||
        target.setting === 'global.autoTranslate' ||
        target.setting === 'global.translationLanguage')
    ) {
      setSettingsTab(target.setting === 'newChat.loreContext' ? 'lore' : 'general');
      setPanel('settings');
    } else if (target.kind === 'settings' && target.setting === 'bot.storyUiTheme') {
      setStoryUiThemeTarget({ botId: target.id, title: target.title });
      setSettingsTab('themes');
      setPanel('settings');
    } else if (target.kind === 'settings' && target.setting?.startsWith('chat.')) {
      if (s.selected !== target.id || s.destination !== 'story') s.select(target.id);
      setSettingsSection(
        target.setting === 'chat.illustrationProfiles' ||
          target.setting === 'chat.illustrationReferences' ||
          target.setting === 'chat.illustrationPreset'
          ? 'images'
          : target.setting === 'chat.variables'
            ? 'packages'
            : target.setting === 'chat.storyGuide'
              ? 'guide'
              : target.setting === 'chat.attachments'
                ? 'characters'
                : target.setting === 'chat.loreContext'
                  ? 'story'
                  : target.setting === 'chat.maxCalls' ||
                      target.setting === 'chat.storyUi' ||
                      target.setting === 'chat.storyUiStyle'
                    ? 'runtime'
                    : 'prompts'
      );
      setPanel('story');
    } else {
      setSettingsTab(
        target.kind === 'theme'
          ? 'themes'
          : target.kind === 'illustration-preset' ||
              target.setting === 'illustrationPreset.global' ||
              target.setting === 'bot.illustrationPreset'
            ? 'illustrations'
            : target.kind === 'prompt-workspace' ||
                target.setting === 'global.mainPromptPreset' ||
                target.setting === 'global.translationPromptPreset' ||
                target.setting?.startsWith('prompt.combination.')
              ? 'prompts'
              : target.setting === 'model.pricing' ||
                  target.setting === 'model.parameters' ||
                  target.setting === 'vertex.location'
                ? 'connections'
                : 'models'
      );
      setPanel('settings');
    }
    setHelperExpanded(false);
  }
  async function openHelperResult(target: HelperTaskResultTarget, anchor?: ResourceAnchor) {
    const navigation = ++helperResultNavigation.current;
    const editor = getActiveEditorContext();
    if (editor?.kind === target.kind && editor.targetId === target.id) {
      if (anchor) setResourceAnchor(anchor);
      setHelperExpanded(false);
      return;
    }
    const go = async () => {
      if (anchor) setResourceAnchor(anchor);
      try {
        await openResultDestination(navigation, target);
      } catch (error) {
        if (anchor) consumeResourceAnchor(anchor.epoch);
        throw error;
      }
    };
    if (
      libraryDirty &&
      s.destination === 'library' &&
      (target.kind === 'content' ||
        target.kind === 'prompt-preset' ||
        target.kind === 'illustration' ||
        target.kind === 'scene' ||
        target.kind === 'translation' ||
        target.kind === 'chat' ||
        target.kind === 'outline' ||
        target.kind === 'notes' ||
        target.kind === 'chat-lore' ||
        (target.kind === 'settings' && target.setting?.startsWith('chat.')))
    )
      setPendingNavigation(() => () => void go().catch((error) => s.setError(error)));
    else await go();
  }
  async function openHelperReference(reference: HelperContextReference) {
    const base = { title: reference.title, revision: 0 };
    if (reference.kind === 'scene' && reference.chatId)
      return openHelperResult({
        ...base,
        kind: 'scene',
        id: reference.id,
        chatId: reference.chatId,
      });
    if (reference.kind === 'content' || reference.kind === 'prompt-preset')
      return openHelperResult({ ...base, kind: reference.kind, id: reference.id });
    if (reference.kind !== 'outline' || !reference.chatId) return;
    const chatId = reference.chatId;
    const go = () => {
      helperResultNavigation.current++;
      if (s.selected !== chatId || s.destination !== 'story') s.select(chatId);
      setHelperExpanded(false);
      openOutlineWorkspace(reference.id);
    };
    if (libraryDirty && s.destination === 'library') setPendingNavigation(() => go);
    else go();
  }
  function inspect(id: string) {
    setInspectedRun(id);
    setPanel('tasks');
  }
  const toggleSidebar = () => {
    if (!helperWorkspaceOpen && !sidebarCollapsed && editorNeedsRoom) {
      setEditorSidebarExpanded(editorCollapsesSidebar);
      if (autoCollapseSidebar) setPanelSidebarExpanded(true);
    } else if (!helperWorkspaceOpen && autoCollapseSidebar && !sidebarCollapsed)
      setPanelSidebarExpanded(true);
    else {
      setSidebarCollapsed(!sidebarCollapsed);
      setPanelSidebarExpanded(false);
      setEditorSidebarExpanded(sidebarCollapsed && editorNeedsRoom);
    }
  };

  const selectChat = useStableHandler(select);
  const openSceneTarget = useStableHandler((target: ReaderTarget) => select(target.chatId, target));
  const chooseSource = useStableHandler(s.chooseSource);
  const chooseLatest = useStableHandler(s.chooseLatest);
  const searchWorkspace = useStableHandler(openWorkspaceSearch);
  const newHelperSession = useStableHandler(createHelperSession);
  const toggleNavigation = useStableHandler(toggleSidebar);
  const startNewStory = useStableHandler(newStory);
  const configureNew = useStableHandler(configureNewStory);
  const importChat = useStableHandler((bot: Content) => {
    setPanel('');
    setImportBot(bot);
  });
  const openLibrary = useStableHandler(showLibrary);
  const copyChat = useStableHandler(s.copyChat);
  const copyingChats = useMemo(() => s.forking.map((key) => key.split(':')[0]), [s.forking]);
  const openAppSettings = useCallback(() => {
    setSettingsTab(undefined);
    setPanel('settings');
  }, []);
  const openTasks = useStableHandler(() => inspect(''));
  const openHelperTask = useStableHandler(openRecentHelper);
  const showHelperActivity = useCallback(() => helperNavigationActions.current?.activity(), []);
  const openChatWorkspace = useStableHandler(() => {
    const go = () => {
      setHelperExpanded(false);
      setWorkspacePanel(null);
      setPanel('');
      if (s.destination !== 'story') s.select(s.selected);
    };
    if (s.destination === 'library' && libraryDirty) setPendingNavigation(() => go);
    else go();
  });
  const openHelperWorkspace = useStableHandler(() => {
    if (panel === 'navigation') setPanel('');
    helperReturnToSidecar.current = false;
    setHelperExpanded(true);
    setWorkspacePanel('helper');
  });
  const closeNavigationDrawer = useStableHandler(() => {
    if (panel === 'navigation') setPanel('');
  });
  const toggleHelperExpanded = useStableHandler(() => {
    if (!helperExpanded) helperReturnToSidecar.current = true;
    setHelperExpanded((value) => !value);
  });
  const openHelperTarget = useStableHandler(openHelperResult);
  const openHelperReferenceTarget = useStableHandler(openHelperReference);
  const helperChatScope = s.destination === 'story' && !!s.selected && !!s.detail;
  const helperPanelScope = useMemo<HelperScope>(
    () =>
      helperScope ??
      (helperChatScope
        ? { kind: 'chat', chatId: s.selected }
        : { kind: 'library', workId: `library:${libraryTab}` }),
    [helperScope, helperChatScope, s.selected, libraryTab]
  );
  const closeHelper = useCallback(() => {
    helperResultNavigation.current++;
    setHelperExpanded(false);
    setWorkspacePanel((value) => (value === 'helper' ? null : value));
  }, []);
  const askEditorHelper = useStableHandler((focus: EditorFocus) => {
    const scope = helperPanelScope;
    let snapshot: ReturnType<typeof captureActiveEditorContext>;
    try {
      snapshot = captureActiveEditorContext();
    } catch (cause) {
      s.setError(toUiMessage(cause, '편집 초안을 확인하지 못했어요.'));
      return;
    }
    if (!snapshot) return;
    setHelperResource(null);
    setHelperHandoff({
      snapshot,
      kind: 'editor',
      epoch: ++helperHandoffEpoch.current,
      key: crypto.randomUUID(),
      scope,
      conversationId: selectedHelperSession(scope) ?? undefined,
      focus,
    });
    setWorkspacePanel('helper');
  });

  const outlineReturnToSidecar = useRef(false);
  const [outlineChat, setOutlineChat] = useState<string | null>(null);
  const shownOutlineChat =
    panel === 'outline' || outlineSidecarVisible ? (s.detail?.chat.id ?? null) : null;
  useEffect(() => {
    if (shownOutlineChat) setOutlineChat(shownOutlineChat);
  }, [shownOutlineChat]);
  const outlineWorkspaceWasOpen = useRef(false);
  useEffect(() => {
    const left = outlineWorkspaceWasOpen.current && panel !== 'outline';
    outlineWorkspaceWasOpen.current = panel === 'outline';
    if (left && !outlineSidecarVisible) setOutlineChat(null);
  }, [panel, outlineSidecarVisible]);
  const openOutlineWorkspace = (nodeId?: string) => {
    if (nodeId) setOutlineTarget({ nodeId, epoch: Date.now() });
    outlineReturnToSidecar.current = workspacePanel === 'outline';
    if (workspacePanel === 'outline') setWorkspacePanel(null);
    setPanel('outline');
  };
  const closeOutlineWorkspace = () => {
    setPanel('');
    if (outlineReturnToSidecar.current && outlineSidecarAvailable) setWorkspacePanel('outline');
    outlineReturnToSidecar.current = false;
  };

  const sidePanelTabs: SidePanelTab[] | null =
    !compact && storyPanels && !helperExpanded && panel !== 'outline'
      ? [
          'helper',
          ...(s.detail && outlineSidecarAvailable ? (['outline'] as const) : []),
          ...(hasCreativeOptions || optionsOpen ? (['options'] as const) : []),
        ]
      : null;
  const sidePanelTabsShown = !!sidePanelTabs && sidePanelTabs.length > 1;
  const availableSidePanelTab = (tab: SidePanelTab): SidePanelTab =>
    tab === 'helper' || (sidePanelTabsShown && sidePanelTabs?.includes(tab)) ? tab : 'helper';
  const showSidePanel = (tab: SidePanelTab) => {
    setWorkspacePanel(tab);
    requestAnimationFrame(() => focusSidePanelTab(tab));
  };
  useEffect(() => {
    if (workspacePanel !== 'outline' || outlineSidecarAvailable) return;
    setWorkspacePanel(null);
    if (panel === '' && storyPanels && s.detail) {
      outlineReturnToSidecar.current = false;
      setPanel('outline');
    }
  }, [workspacePanel, outlineSidecarAvailable, panel, storyPanels, s.detail]);
  const renderSidePanelTabs = (closeLabel: string) =>
    sidePanelTabsShown && sidePanelTabs && workspacePanel
      ? (close: () => void) => (
          <SidePanelTabs
            tabs={sidePanelTabs}
            active={workspacePanel}
            closeLabel={closeLabel}
            onSelect={showSidePanel}
            onClose={close}
          />
        )
      : undefined;

  useShortcut('navigation.toggle', () => {
    if (!compact) toggleSidebar();
    else setPanel('navigation');
  });
  useShortcut('rightPanel.toggle', () => {
    if (helperOpen) closeHelper();
    else if (optionsVisible || outlineSidecarVisible) setWorkspacePanel(null);
    else showSidePanel(availableSidePanelTab(lastSidePanelTab.current));
  });
  useShortcut('settings.open', openAppSettings);
  useShortcut('search.open', () => searchFromKeyboard());
  useShortcut('editor.save', () => true);

  const [paletteOpen, setPaletteOpen] = useState(false);
  const [guideOpen, setGuideOpen] = useState(false);
  const guideMounted = useOpenedOnce(guideOpen);
  const openOnboardingGuide = useCallback(() => {
    setPanel('');
    setGuideOpen(true);
  }, []);
  const openConnectionsSettings = useCallback(() => {
    setSettingsTab('connections');
    setPanel('settings');
  }, []);
  const contextToolsMounted = useOpenedOnce(
    currentChatTool === 'lore' || currentChatTool === 'compact'
  );
  const exportMounted = useOpenedOnce(currentChatTool === 'export');
  const handoverMounted = useOpenedOnce(currentChatTool === 'handover');
  const worldHubMounted = useOpenedOnce(currentChatTool === 'world-hub');
  const composerFocusChat = useRef<string | null>(null);
  const openedChat = s.destination === 'story' ? s.detail?.chat.id : undefined;
  useEffect(() => {
    if (!openedChat || composerFocusChat.current !== openedChat) return;
    composerFocusChat.current = null;
    s.input.current?.focus({ preventScroll: true });
  }, [openedChat, s.input]);
  useShortcut('palette.open', () => setPaletteOpen(true), { active: !compact });
  const sessionRequired = useContext(SessionRequiredContext);

  const paletteEntries = () =>
    buildPaletteEntries({
      s,
      helperWorkspaceOpen,
      helperOpen,
      focus,
      sessionRequired,
      onNewStory: () => newStory(),
      onShowLibrary: () => showLibrary(),
      onOpenHelper: () => setWorkspacePanel('helper'),
      onOpenOutline: () => openOutlineWorkspace(),
      onToggleFocus: () => setFocus(!focus),
      onFocusComposerChat: (chatId) => {
        composerFocusChat.current = chatId;
      },
      onSelectChat: select,
      onOpenHelperResult: openHelperResult,
      onOpenSettingsTab: (tab) => {
        setSettingsTab(tab);
        setPanel('settings');
      },
      onOpenGuide: openOnboardingGuide,
    });

  const stopShortcutLabel = useShortcutLabel('run.stop');
  useShortcut('run.stop', () => void s.cancelActive(), {
    ready: () =>
      s.destination === 'story' &&
      !helperWorkspaceOpen &&
      !!s.active &&
      !s.hasPendingRequest &&
      !s.cancelling,
    confirmNotice: `${stopShortcutLabel} 키를 한 번 더 누르면 원문 생성을 취소해요.`,
  });
  const openModelSettings = useCallback(() => {
    setSettingsTab('models');
    setPanel('settings');
  }, []);

  const navigation = (quickActions: boolean, collapsed = false) => (
    <BotNavigation
      libraryError={s.libraryError}
      quickActions={quickActions}
      onSearch={searchWorkspace}
      onNewChat={startNewStory}
      onNewHelper={newHelperSession}
      collapsed={collapsed}
      onToggleCollapse={toggleNavigation}
      library={s.library}
      chats={s.chats}
      selected={s.selected}
      destination={s.destination}
      libraryTab={libraryTab}
      onSelect={selectChat}
      onNew={startNewStory}
      onConfigureNew={configureNew}
      onImportChat={importChat}
      onLibrary={openLibrary}
      onChatsChanged={s.loadChats}
      onCopyChat={copyChat}
      copyingChats={copyingChats}
      onLibraryChanged={s.retryLibrary}
      onError={s.setError}
      onSettings={openAppSettings}
      onTasks={openTasks}
      onOpenHelperTask={openHelperTask}
      helperOpen={helperOpen}
      helperExpanded={helperWorkspaceOpen}
      onHelperActivity={showHelperActivity}
      helperNavigationRef={
        (quickActions ? !compact && panel !== 'navigation' : panel === 'navigation')
          ? setHelperNavigationHost
          : undefined
      }
      onChatWorkspace={openChatWorkspace}
      onToggleHelper={openHelperWorkspace}
      tasks={s.tasks}
    />
  );

  const navigationControls = useMemo(
    () => (
      <IconButton
        ref={navigationOpener}
        className="mobile-menu"
        data-navigation-menu
        label={'탐색 메뉴'}
        icon={Menu}
        onClick={() => setPanel('navigation')}
      />
    ),
    []
  );
  const destinationHelperControl = s.destination !== 'story' && !helperOpen && (
    <IconButton
      className="destination-helper"
      label={'도우미 열기'}
      icon={HelperIcon}
      aria-expanded={helperOpen}
      aria-controls="helper-panel"
      onClick={() => {
        setWorkspacePanel((value) => (value === 'helper' ? null : 'helper'));
      }}
    />
  );

  const readingSettingsProps = {
    fonts,
    font,
    setFont,
    fontSize,
    setFontSize,
    readingWidth,
    setReadingWidth,
    sceneNavigatorEnabled,
    setSceneNavigatorEnabled,
    mobileStatusBarEnabled,
    setMobileStatusBarEnabled,
    responseDisplay,
    setResponseDisplay,
    readingLanguage,
    setReadingLanguage,
    illustrationsCollapsed,
    setIllustrationsCollapsed,
    reading,
  };

  const workspace = (
    <div
      className={`app-shell ${panel === 'outline' ? 'outline-active' : ''} ${focus && !helperWorkspaceOpen ? 'focus-reading' : ''} ${sidebarHidden ? 'sidebar-collapsed' : ''} ${optionsVisible ? 'options-open' : ''} ${helperOpen ? 'helper-open' : ''} ${helperWorkspaceOpen ? 'helper-expanded' : ''} ${workspacePanelOpen ? (panelModal ? 'panel-overlay' : 'panel-docked') : ''}`}
      style={{ '--panel-w': `${shownPanelWidth}px` } as CSSProperties}
    >
      {importBot && (
        <BotChatImportDialog
          bot={importBot}
          onClose={() => setImportBot(null)}
          onImported={s.loadChats}
          onOpenBackups={() => {
            setImportBot(null);
            setSettingsTab('data');
            setPanel('settings');
          }}
        />
      )}
      <aside id="workspace-sidebar" className="sidebar" aria-label={'탐색'}>
        {!compact && panel !== 'navigation' && navigation(true, sidebarHidden)}
      </aside>
      <main className="story-workspace" hidden={helperWorkspaceOpen}>
        {s.destination === 'story' && (
          <StoryWorkspaceHeader
            s={s}
            navigationControls={navigationControls}
            compact={compact}
            focus={focus}
            sceneCount={sceneCount}
            scenePosition={scenePosition}
            sceneListOpener={sceneListOpener}
            panel={panel}
            optionsDirty={optionsDirty}
            optionsBusy={optionsBusy}
            mainDescription={mainDescription}
            mainShortDescription={mainShortDescription}
            promptAvailable={promptAvailable}
            helperOpen={helperOpen}
            outlineSidecarVisible={outlineSidecarVisible}
            outlineSidecarAvailable={outlineSidecarAvailable}
            onOpenSceneList={() => setSceneList(true)}
            onOpenModelPicker={() => {
              s.setError(null);
              setPanel('model');
            }}
            onToggleHelper={() => (helperOpen ? closeHelper() : showSidePanel('helper'))}
            onOpenHelperPanel={(tab) => showSidePanel(tab)}
            onToggleOutlineSidecar={() => setWorkspacePanel(null)}
            onOpenOutlineWorkspace={() => openOutlineWorkspace()}
            onSetFocus={setFocus}
            onOpenChatSettings={openChatSettings}
            onFromChatMenu={fromChatMenu}
            onOpenReadingSettings={() => setPanel('reading')}
            onInspectTasks={() => inspect('')}
            onOpenExport={() => setChatTool({ scope: s.viewKey, kind: 'export' })}
            onOpenHandover={() => setChatTool({ scope: s.viewKey, kind: 'handover' })}
            onSelectChat={selectChat}
            worldStatusLabel={worldStatusLabel}
            onOpenWorldHub={() => setChatTool({ scope: s.viewKey, kind: 'world-hub' })}
          />
        )}
        {pendingNotification && (
          <NoticeBanner
            label={'알림의 장면 이동'}
            actions={
              <>
                <button
                  type="button"
                  disabled={notificationBlocked}
                  onClick={() => {
                    select(pendingNotification.chatId, pendingNotification.target);
                    setPendingNotification(null);
                  }}
                >
                  {'알림으로 이동'}
                </button>
                <button type="button" onClick={() => setPendingNotification(null)}>
                  {'알림 이동 닫기'}
                </button>
              </>
            }
          >
            {'편집을 마친 뒤 알림의 장면으로 이동할 수 있어요.'}
          </NoticeBanner>
        )}
        {s.destination === 'library' ? (
          <div className="destination-scroll">
            {libraryTab === 'prompts' ? (
              s.library ? (
                <PromptLibrary
                  listRequest={libraryListRequest}
                  initialPresetId={promptToEdit}
                  onInitialPresetHandled={() => setPromptToEdit(null)}
                  onEditorOpened={clearHelperResource}
                  onAskHelper={(preset) => {
                    setHelperResource({
                      kind: 'prompt-preset',
                      id: preset.id,
                      revision: preset.revision,
                      title: preset.title,
                    });
                    setWorkspacePanel('helper');
                  }}
                  onOpenCurrentPrompts={() => {
                    setSettingsTab('prompts');
                    setPanel('settings');
                  }}
                  headerLeading={navigationControls}
                  headerTrailing={destinationHelperControl}
                  library={s.library}
                  reload={s.loadLibrary}
                  onError={s.setError}
                  onDirtyChange={setLibraryDirty}
                  onEditingChange={setLibraryEditorOpen}
                />
              ) : (
                workspaceFallback(
                  '프롬프트',
                  navigationControls,
                  <LoadingState
                    presentation="region"
                    loading={!s.libraryError}
                    error={s.libraryError}
                    label={'프롬프트를 불러오는 중이에요…'}
                    errorLabel={'프롬프트 목록을 불러오지 못했어요.'}
                    onRetry={() => void s.retryLibrary().catch(() => {})}
                  />
                )
              )
            ) : (
              <LibraryPanel
                headerLeading={navigationControls}
                headerTrailing={destinationHelperControl}
                library={s.library}
                reload={s.retryLibrary}
                libraryError={s.libraryError}
                onError={s.setError}
                onStartStory={newStory}
                onConfigureStartStory={configureNewStory}
                onUseContent={useContent}
                recentChatByContent={recentChatByContent}
                onContinueChat={select}
                initialTab={libraryTab}
                listRequest={libraryListRequest}
                initialContentId={contentToOpen}
                onInitialContentHandled={(id) =>
                  setContentToOpen((current) => (current === id ? null : current))
                }
                onTabChange={setLibraryTab}
                onDirtyChange={setLibraryDirty}
                onEditingChange={setLibraryEditorOpen}
                mainAvailable={mainAvailable}
                chatCount={s.chats.length}
                onOpenConnections={openConnectionsSettings}
                onOpenModels={openModelSettings}
                onOpenPromptLibrary={() => showLibrary('prompts')}
                onNewStory={() => newStory()}
                onOpenGuide={openOnboardingGuide}
              />
            )}
            <DismissibleError
              error={!s.library && s.errorFromLibrary ? null : s.error}
              onDismiss={() => s.setError(null)}
            />
          </div>
        ) : (
          <>
            {s.readingSync.other && (
              <NoticeBanner
                label={'읽기 위치 동기화'}
                actions={
                  <>
                    <button
                      type="button"
                      aria-label={s.readingSync.resumeLabel}
                      onClick={s.readingSync.resumeOther}
                    >
                      {'이어 읽기'}
                    </button>
                    <IconButton
                      label={'읽기 위치 안내 닫기'}
                      icon={CloseIcon}
                      className="secondary"
                      onClick={s.readingSync.dismiss}
                    />
                  </>
                }
              >
                {s.readingSync.resumeOrigin === 'other-device'
                  ? '다른 기기에 저장된 읽기 위치가 있어요.'
                  : '저장된 읽기 위치가 있어요.'}
              </NoticeBanner>
            )}
            <StoryReaderStage
              s={s}
              readerContent={readerContent}
              onReaderScroll={readerFollow.onScroll}
              pendingObserver={pendingObserver}
              compact={compact}
              focus={focus}
              showSceneNavigator={showSceneNavigator}
              illustrationsCollapsed={illustrationsCollapsed}
              sourceEditing={sourceEditing}
              optionsBusy={optionsBusy}
              responseDisplay={responseDisplay}
              sceneDeletionChatId={sceneDeletion?.chatId}
              sceneList={sceneList}
              sceneListOpener={sceneListOpener}
              mainAvailable={mainAvailable}
              onNewStory={() => newStory()}
              onShowLibrary={() => showLibrary()}
              onOpenConnectionsSettings={openConnectionsSettings}
              onOpenModelSettings={openModelSettings}
              onOpenPromptLibrary={() => showLibrary('prompts')}
              onOpenGuide={openOnboardingGuide}
              onOpenSceneDeletion={openSceneDeletion}
              onNativeNotices={(messages) =>
                setNativeNotices((previous) => [...previous, ...messages])
              }
              onGenerate={generate}
              onSubmitEditedRequest={() => submitRequest(true)}
              onAskSelectionHelper={(sourceId, sourceHash, text) => {
                setWorkspacePanel('helper');
                if (s.selected)
                  setHelperHandoff({
                    kind: 'selection',
                    epoch: ++helperHandoffEpoch.current,
                    key: crypto.randomUUID(),
                    sourceId,
                    sourceHash,
                    text,
                    conversationId:
                      selectedHelperSession({ kind: 'chat', chatId: s.selected }) ?? undefined,
                    scope: { kind: 'chat', chatId: s.selected },
                  });
              }}
              onRegisterLoreSelection={(_sourceId, text) => {
                setWorkspacePanel('helper');
                if (s.selected)
                  setHelperHandoff({
                    kind: 'draft',
                    epoch: ++helperHandoffEpoch.current,
                    key: crypto.randomUUID(),
                    text: `다음 본문 발췌를 깔끔한 로어북 항목(이름·핵심 키워드·간결한 사실 요약)으로 다듬어서 이 채팅 또는 봇 로어에 등록해 줘:\n\n> ${text}`,
                    conversationId:
                      selectedHelperSession({ kind: 'chat', chatId: s.selected }) ?? undefined,
                    scope: { kind: 'chat', chatId: s.selected },
                  });
              }}
              onSourceEditing={onSourceEditing}
              onInspectRun={inspect}
              onOpenSceneTarget={openSceneTarget}
              onChooseSource={chooseSource}
              onChooseLatest={chooseLatest}
              onLatestVisibilityChange={compact ? updateLatestPosition : undefined}
              onSceneListOpenChange={setSceneList}
              onCurrentSceneLabel={updateScenePosition}
            />
            {s.selected && (
              <StoryComposerDock
                s={s}
                pendingScenes={pendingScenes}
                sceneDeletionChatId={sceneDeletion?.chatId}
                compact={compact}
                focus={focus}
                sceneNavigatorEnabled={sceneNavigatorEnabled}
                latestPosition={latestPosition}
                sourceEditing={sourceEditing}
                optionsOpen={optionsOpen}
                optionsDirty={optionsDirty}
                optionsBusy={optionsBusy}
                optionsButton={optionsButton}
                requestImageInput={requestImageInput}
                draftEmpty={draftEmpty}
                enterSend={enterSend}
                testMode={testMode}
                modelCheckReady={modelCheckReady}
                mainAvailable={mainAvailable}
                promptAvailable={promptAvailable}
                imageSupport={imageSupport}
                hasCreativeOptions={hasCreativeOptions}
                creativePresets={creativePresets}
                inputTranslationDisabled={inputTranslationDisabled}
                composerStatus={composerStatus}
                seenRuns={seenRuns}
                onOpenSceneDeletion={openSceneDeletion}
                onOpenModelSettings={openModelSettings}
                onOpenChatSettings={openChatSettings}
                onSelectChat={select}
                onOpenOutline={(nodeId) => openOutlineWorkspace(nodeId)}
                onToggleOptions={() =>
                  optionsOpen ? setWorkspacePanel(null) : showSidePanel('options')
                }
                onInspectTasks={() => inspect('')}
                onRecoverPendingRequest={() => void generate()}
                onSubmitRequest={() => submitRequest()}
                onOpenChatTool={(kind) => setChatTool({ scope: s.viewKey, kind })}
                worldStatusLabel={worldStatusLabel}
                onOpenWorldHub={() => setChatTool({ scope: s.viewKey, kind: 'world-hub' })}
                mainDescription={mainDescription}
                mainShortDescription={mainShortDescription}
                panel={panel}
                onOpenModelPicker={() => {
                  s.setError(null);
                  setPanel('model');
                }}
                mobileStatusBarEnabled={mobileStatusBarEnabled}
                onSetMobileStatusBarEnabled={setMobileStatusBarEnabled}
              />
            )}
          </>
        )}
      </main>
      {s.detail && s.destination === 'story' && (
        <>
          {currentChatTool === 'preview' && (
            <DraftRequestPreviewDialog
              key={`request-preview:${s.selected}`}
              open
              chatId={s.detail.chat.id}
              draft={s.composerDraft}
              requestImages={s.requestImagePreviews}
              loreContextReset={s.loreContextReset}
              refreshKey={`${s.detail.chat.headRevision}:${s.detail.chat.settingsRevision}:${s.detail.profile?.revision}:${s.detail.reader.cursor}:${s.promptWorkspace?.revision}:${s.pinnedPromptRevision}:${s.nativeInteractionRevision}`}
              unavailable={
                !!s.active ||
                s.hasPendingRequest ||
                optionsBusy ||
                optionsDirty ||
                s.profileDirty ||
                s.quickBusy
              }
              onClose={() => {
                setChatTool(null);
                requestAnimationFrame(() =>
                  document.querySelector<HTMLButtonElement>('button[data-composer-more]')?.focus()
                );
              }}
            />
          )}
          {contextToolsMounted && (
            <ChatContextDialog
              key={`context-tools:${s.selected}`}
              mode={
                currentChatTool === 'lore' || currentChatTool === 'compact' ? currentChatTool : null
              }
              chatId={s.detail.chat.id}
              headRevision={s.detail.chat.headRevision}
              refreshKey={s.detail.reader.cursor}
              onClose={() => {
                setChatTool(null);
                requestAnimationFrame(() =>
                  document.querySelector<HTMLButtonElement>('button[data-composer-more]')?.focus()
                );
              }}
              onRefresh={() => s.refresh(s.selected)}
              onError={s.setError}
            />
          )}
          {exportMounted && (
            <ManuscriptExportDialog
              key={`manuscript-export:${s.selected}`}
              open={currentChatTool === 'export'}
              chatId={s.detail.chat.id}
              onClose={() => {
                setChatTool(null);
                requestAnimationFrame(() =>
                  document.querySelector<HTMLElement>('.chat-menu summary')?.focus()
                );
              }}
            />
          )}
          {handoverMounted && (
            <EpisodeHandoverDialog
              key={`episode-handover:${s.selected}`}
              open={currentChatTool === 'handover'}
              chatId={s.detail.chat.id}
              chatTitle={s.detail.chat.title}
              botTitle={s.bot?.title}
              onClose={() => {
                setChatTool(null);
                requestAnimationFrame(() =>
                  document.querySelector<HTMLElement>('.chat-menu summary')?.focus()
                );
              }}
              onCreated={(chat) => {
                void s.loadChats().then(() => selectChat(chat.id));
              }}
            />
          )}
        </>
      )}
      <ChatPromptOptions
        modal={panelModal}
        chatId={s.selected || undefined}
        open={optionsVisible}
        tabs={renderSidePanelTabs('창작 옵션 닫기')}
        workspace={s.promptWorkspace}
        promptRevision={`${s.detail?.profile?.revision ?? 0}:${s.pinnedPromptRevision ?? 0}`}
        disabled={
          optionsBusy ||
          s.profileDirty ||
          s.quickBusy ||
          s.submitting.includes(s.viewKey) ||
          s.hasPendingRequest
        }
        onClose={() => {
          setWorkspacePanel((value) => (value === 'options' ? null : value));
          requestAnimationFrame(() => {
            const target = optionsButton.current;
            if (target?.checkVisibility()) target.focus();
            else document.querySelector<HTMLButtonElement>('button[data-composer-more]')?.focus();
          });
        }}
        onDirtyChange={setOptionsDirty}
        onBusyChange={setOptionsBusy}
      />
      {worldHubMounted && s.detail && (
        <WorldHubModal
          key={`world-hub:${s.selected}`}
          open={currentChatTool === 'world-hub'}
          chatId={s.detail.chat.id}
          headRevision={s.detail.chat.headRevision}
          headSourceHash={s.detail.reader.headSourceHash}
          board={storyBoard}
          storyUiStyle={s.detail.chat.settings.storyUiStyle}
          translated={readingLanguage === 'translation'}
          onClose={() => setChatTool(null)}
          onRefreshChat={() => s.refresh(s.selected)}
          beginStoryUiAdmission={s.beginStoryUiAdmission}
          onWorldStateChanged={() => setWorldStateRefresh((v) => v + 1)}
        />
      )}
      {helperMounted && (
        <HelperPanel
          navigationActions={helperNavigationActions}
          searchRequest={helperSearchRequest}
          onSelectConversation={closeNavigationDrawer}
          navigationHost={
            helperWorkspaceOpen && (panel === 'navigation' || !sidebarHidden)
              ? helperNavigationHost
              : null
          }
          ready={helperWorkspaceOpen || s.destination !== 'story' || !s.selected || !!s.detail}
          expanded={helperWorkspaceOpen}
          returnToSidecar={helperReturnToSidecar.current}
          onToggleExpanded={toggleHelperExpanded}
          navigationLeading={navigationControls}
          onScopeChange={rememberHelperScope}
          returnLabel={
            s.destination === 'story'
              ? s.detail?.chat.title
              : libraryTab === 'prompts'
                ? '프롬프트'
                : '서재'
          }
          onOpenTarget={openHelperTarget}
          onOpenReference={openHelperReferenceTarget}
          modal={panelModal}
          enterSend={enterSend}
          responseDisplay={responseDisplay}
          modelDescription={helperDescription}
          modelTitle={
            helperModel?.title ?? (s.promptWorkspace?.helperModel ? helperDescription : '모델 선택')
          }
          modelRevision={s.promptWorkspace?.revision ?? 0}
          library={s.library}
          currentChat={s.detail?.chat}
          open={helperOpen}
          navigation={helperNavigation}
          handoff={helperHandoff}
          handoffEpoch={helperHandoffEpoch}
          resource={s.destination === 'library' && libraryTab === 'prompts' ? helperResource : null}
          onClearResource={clearHelperResource}
          outlineWorkspace={panel === 'outline'}
          tabs={helperExpanded ? undefined : renderSidePanelTabs('도우미 닫기')}
          scope={helperPanelScope}
          onClose={closeHelper}
          onModelSettings={openModelSettings}
        />
      )}
      {workspacePanelOpen && !panelModal && (
        <SidePanelResizer
          width={shownPanelWidth}
          minimum={panelMinimum}
          maximum={panelMaximum}
          controls={
            helperOpen ? 'helper-panel' : optionsVisible ? 'chat-prompt-options' : 'outline-panel'
          }
          onResize={setPanelWidth}
        />
      )}
      <CodexContentWarningDialog gate={s.codexWarning} />
      <CodexContentWarningDialog gate={s.inputTranslation.codexWarning} />
      {s.detail &&
        (panel === 'outline' || outlineSidecarVisible || outlineChat === s.detail.chat.id) && (
          <div
            id="outline-panel"
            className={panel === 'outline' ? 'outline-workspace-shell' : 'outline-sidecar'}
            hidden={panel === 'outline' ? helperOpen && panelModal : !outlineSidecarVisible}
            onKeyDown={(event) => {
              if (
                event.key === 'Escape' &&
                !(event.target as Element).closest('details[open],dialog[open]')
              ) {
                event.preventDefault();
                if (panel === 'outline') closeOutlineWorkspace();
                else setWorkspacePanel(null);
              }
            }}
          >
            {panel !== 'outline' &&
              renderSidePanelTabs('플롯 닫기')?.(() => setWorkspacePanel(null))}
            <OutlinePanel
              key={s.detail.chat.id}
              state={s}
              target={outlineTarget}
              layout={panel === 'outline' ? 'workspace' : 'sidecar'}
              visible={panel === 'outline' || outlineSidecarVisible}
              onClose={closeOutlineWorkspace}
              onExpand={() => openOutlineWorkspace()}
              helperVisible={panel === 'outline' && helperOpen}
              onToggleHelper={() => {
                setWorkspacePanel((value) => (value === 'helper' ? null : 'helper'));
              }}
              onHelp={(request) => {
                setHelperHandoff({
                  ...request,
                  kind: 'outline',
                  epoch: ++helperHandoffEpoch.current,
                });
                setWorkspacePanel('helper');
              }}
            />
          </div>
        )}
      <WorkspaceDialogs
        s={s}
        panel={panel}
        currentRequestDecision={currentRequestDecision}
        onClearRequestDecision={() => setRequestDecision(null)}
        onConfirmRequest={() => {
          setRequestDecision(null);
          void generate();
        }}
        pendingNavigation={pendingNavigation}
        discardingNavigation={discardingNavigation}
        navigationDiscardError={navigationDiscardError}
        onCancelPendingNavigation={() => setPendingNavigation(null)}
        onSetDiscardingNavigation={setDiscardingNavigation}
        onSetNavigationDiscardError={setNavigationDiscardError}
        onClearLibraryDirty={() => setLibraryDirty(false)}
        paletteOpen={paletteOpen}
        paletteEntries={paletteEntries}
        onClosePalette={() => setPaletteOpen(false)}
        onSearchFromKeyboard={searchFromKeyboard}
        searchingChats={searchingChats}
        keyboardSearch={keyboardSearch}
        searchOpener={searchOpener}
        onCloseSearch={() => setSearchingChats(false)}
        onSelectChat={select}
        onSelectTarget={(target) => select(target.chatId, target)}
        navigationOpener={navigationOpener}
        navigationReturnFocus={navigationReturnFocus}
        helperWorkspaceOpen={helperWorkspaceOpen}
        onOpenWorkspaceSearch={openWorkspaceSearch}
        onStartNewStory={startNewStory}
        onCreateHelperSession={createHelperSession}
        navigationContent={navigation(false)}
        onClosePanel={() => setPanel('')}
        newKey={newKey}
        initialBot={initialBot}
        initialFolder={initialFolder}
        initialPersona={initialPersona}
        initialModules={initialModules}
        quickStartNew={quickStartNew}
        newStoryView={newStoryView}
        onNewStoryModelSettings={() => {
          setQuickStartNew(false);
          settingsReturnToNew.current = true;
          setSettingsTab('models');
          setPanel('settings');
        }}
        moduleToUse={moduleToUse}
        optionsDirty={optionsDirty}
        optionsBusy={optionsBusy}
        onCloseModuleToUse={() => setModuleToUse(null)}
        onNewStoryWithModule={(module) => newStory(undefined, undefined, undefined, [module])}
        settingsSection={settingsSection}
        onOpenHelper={() => setWorkspacePanel('helper')}
        onAskChatSettingsHelper={(text) => {
          const scope: HelperScope = { kind: 'chat', chatId: s.selected };
          setHelperHandoff({
            kind: 'draft',
            epoch: ++helperHandoffEpoch.current,
            key: crypto.randomUUID(),
            text,
            scope,
            conversationId: selectedHelperSession(scope) ?? undefined,
          });
          setWorkspacePanel('helper');
        }}
        onOpenGlobalSettings={(section) => {
          setSettingsTab(section);
          setPanel('settings');
        }}
        modelPickerScope={modelPickerScope}
        onOpenConnectionsSettings={() => {
          setSettingsTab('connections');
          setPanel('settings');
        }}
        inspectedRun={inspectedRun}
        onInspectRun={setInspectedRun}
        onAskTaskHelper={(scope, kind, id) => {
          setHelperScope(scope);
          setHelperHandoff({
            kind: 'draft',
            epoch: ++helperHandoffEpoch.current,
            key: crypto.randomUUID(),
            text: `이 작업의 실패 원인을 확인해 주세요. 작업 종류: ${kind}, 작업 ID: ${id}.`,
            scope,
          });
          setPanel('');
          setWorkspacePanel('helper');
        }}
        readingSettingsDialogContent={
          <ReadingSettingsContent
            {...readingSettingsProps}
            onStartFocus={() => {
              setFocus(true);
              setPanel('');
            }}
          />
        }
        appSettingsReadingContent={<ReadingSettingsContent {...readingSettingsProps} />}
        settingsTab={settingsTab}
        storyUiThemeTarget={storyUiThemeTarget}
        theme={theme}
        setTheme={setTheme}
        enterSend={enterSend}
        setEnterSend={setEnterSend}
        sidebarWidth={sidebarWidth}
        setSidebarWidth={setSidebarWidth}
        onEditPromptFromSettings={(presetId) => {
          settingsReturnToNew.current = false;
          const go = () => {
            setPromptToEdit(presetId ?? null);
            setLibraryTab('prompts');
            s.showLibrary();
            setPanel('');
          };
          if (libraryDirty && s.destination === 'library') {
            setPanel('');
            setPendingNavigation(() => go);
          } else go();
        }}
        onCloseSettings={() => {
          setPanel(settingsReturnToNew.current ? 'new' : '');
          settingsReturnToNew.current = false;
        }}
        onOpenGuide={openOnboardingGuide}
      />
      {guideMounted && (
        <OnboardingGuideDialog
          open={guideOpen}
          onClose={() => setGuideOpen(false)}
          onOpenConnections={openConnectionsSettings}
          onOpenModels={openModelSettings}
          onShowLibrary={() => showLibrary()}
          onOpenPromptLibrary={() => showLibrary('prompts')}
        />
      )}
    </div>
  );

  return (
    <ReadingPreferencesContext value={reading.settings}>
      <TransientNotice content={s.notice} />
      <ReaderEditingContext value={onSourceEditing}>
        <ResourceAnchorContext value={resourceAnchorRequest}>
          <EditorHelperContext value={askEditorHelper}>{workspace}</EditorHelperContext>
        </ResourceAnchorContext>
      </ReaderEditingContext>
      {sceneDeletion && (
        <SceneDeleteDialog
          key={`${sceneDeletion.chatId}:${sceneDeletion.sourceId}`}
          chatId={sceneDeletion.chatId}
          sourceId={sceneDeletion.sourceId}
          visible={
            sceneDeletion.chatId === s.selected && s.destination === 'story' && !helperWorkspaceOpen
          }
          onClose={() =>
            setSceneDeletion((current) => (current === sceneDeletion ? null : current))
          }
          onError={(error) => {
            if (sceneDeletion.chatId === s.selected && s.destination === 'story') s.setError(error);
          }}
          onPendingChange={() => setSceneDeletionVersion((version) => version + 1)}
          onDeleted={sceneDeletion.onDeleted}
        />
      )}
      <Dialog
        open={nativeNotices.length > 0}
        title={'카드 알림'}
        onClose={() => setNativeNotices((notices) => notices.slice(1))}
      >
        <p style={{ whiteSpace: 'pre-wrap' }}>{nativeNotices[0]}</p>
        <button onClick={() => setNativeNotices((notices) => notices.slice(1))}>{'확인'}</button>
      </Dialog>
    </ReadingPreferencesContext>
  );
}

startPwa();
void createRoot(document.getElementById('root')!).render(
  <RootErrorBoundary>
    <SessionGate>
      <QueryClientProvider client={appQueryClient}>
        <SseQueryBridge />
        <MaintenanceBanner />
        <ThemeProvider>
          <FontProvider>
            <TransientNoticeProvider>
              <ShortcutKeys />
              <App />
            </TransientNoticeProvider>
          </FontProvider>
        </ThemeProvider>
      </QueryClientProvider>
    </SessionGate>
  </RootErrorBoundary>
);
