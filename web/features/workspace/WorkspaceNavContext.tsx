import type { SettingScope, SettingTarget } from '../settings/settings-categories.js';
import { libraryEndpoints } from '#contracts';
import {
  createContext,
  type ReactNode,
  type RefObject,
  useCallback,
  useContext,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
} from 'react';
import type { AcpScope } from '../../../core/acp.js';
import type { BulkReplacePrefill } from '../../../core/bulk-replace.js';
import type { EditorFocus } from '../../../core/editor-focus.js';
import type { Content } from '../../../core/product.js';
import type { NotificationIntent } from '../../../core/push.js';
import type { ReaderNavigationTarget } from '../reader/reader-navigation.js';
import type { ContentRole } from '../../../core/risu-content.js';
import { callEndpoint } from '../../lib/api.js';
import { toUiMessage } from '../../lib/api-errors.js';
import { subscribeAppHistory } from '../../lib/app-history.js';
import { useDirtyGuard, useHasAnyDirtyWork } from '../../lib/dirty-registry.js';
import type { Section as ChatSettingsSection } from '../story/ChatSettingsPanel.js';
import type { DirectingSection } from '../story/DirectingPanel.js';
import { EditorHelperContext } from '../helper/editor-helper.js';
import { subscribeNotificationNavigation } from '../../lib/pwa.js';
import { type ResourceAnchor, ResourceAnchorContext } from '../library/resource-anchor.js';
import {
  captureActiveEditorContext,
  getActiveEditorContext,
} from '../library/active-editor-bridge.js';
import { useShortcut, useShortcutLabel } from '../../lib/shortcuts.js';
import {
  fitSidePanelWidth,
  MIN_CENTER_WIDTH,
  preferredReaderWidth,
  RAIL_WIDTH,
  readWorkspacePanelState,
  SIDE_PANEL_MAX_WIDTH,
  type SidePanelTab,
  sidePanelMinimumWidth,
  type WorkspacePanelState,
  writeWorkspacePanelState,
} from '../../ui/side-panel.js';
import { focusSidePanelTab, SidePanelTabs } from '../../ui/SidePanelTabs.js';
import { selectedAcpSession } from '../helper/acp-session-storage.js';
import { useStableHandler } from '../../ui/useStableHandler.js';
import { usePresentation, useShellLayout } from './PresentationContext.js';
import { useFocusReading } from './SceneNavContext.js';
import { useStoryContext } from './StoryContext.js';
import {
  type ChatToolKind,
  createInitialWorkspaceNavState,
  type LibraryTab,
  type WorkspaceNavAction,
  type WorkspaceNavState,
  type WorkspaceResourceRef,
  workspaceNavReducer,
} from './workspace-nav-reducer.js';

export type HelperNavigationActions = { create: () => void };

export type WorkspaceNavDerived = {
  state: WorkspaceNavState;
  workspacePanel: SidePanelTab | null;
  directingVisible: boolean;
  optionsOpen: boolean;
  optionsVisible: boolean;
  helperOpen: boolean;
  helperExpanded: boolean;
  helperWorkspaceOpen: boolean;
  helperReturnToSidecar: boolean;
  workspacePanelOpen: boolean;
  panelMinimum: number;
  shownPanelWidth: number;
  panelMaximum: number;
  panelModal: boolean;
  sidebarHidden: boolean;
  sidePanelTabs: SidePanelTab[] | null;
  helperPanelScope: AcpScope;
  currentChatTool: ChatToolKind | null;
  currentRequestDecision: 'admission' | null;
  notificationBlocked: boolean;
  helperNavigationHost: HTMLDivElement | null;
  setHelperNavigationHost: (node: HTMLDivElement | null) => void;
  renderSidePanelTabs: (closeLabel: string) => ((close: () => void) => ReactNode) | undefined;
};

export type WorkspaceActions = {
  dispatch: (action: WorkspaceNavAction) => void;
  selectChat: (id: string, target?: ReaderNavigationTarget) => void;
  openSceneTarget: (target: ReaderNavigationTarget) => void;
  showLibrary: (tab?: LibraryTab, illustrationChatFilter?: string | null) => void;
  editLibraryContent: (target: Pick<Content, 'id' | 'kind'>) => void;
  openNewNativeWork: () => void;
  openRisuImport: () => void;
  installStarterWork: (id?: string) => Promise<void>;
  newStory: (bot?: Content, persona?: Content, modules?: Content[], quickStart?: boolean) => void;
  configureNewStory: (bot: Content) => void;
  useContent: (content: Content, role: ContentRole) => void;
  importChat: (bot: Content) => void;
  openChatSettings: (section?: ChatSettingsSection, target?: SettingTarget) => void;
  openAppSettings: () => void;
  openSettingsTab: (tab?: string, target?: SettingTarget, selectionScope?: SettingScope) => void;
  openBotThemeSettings: (bot: Pick<Content, 'id' | 'title'>) => void;
  openConnectionsSettings: () => void;
  openModelSettings: () => void;
  openNewStoryModelSettings: () => void;
  openOnboardingGuide: () => void;
  openModelPicker: () => void;
  openModulePicker: () => void;
  openIllustrationPresetPicker: () => void;
  openReadingSettings: () => void;
  startFocusReading: () => void;
  openTasks: () => void;
  openActivityNotifications: () => void;
  inspectRun: (id: string) => void;
  openChatTool: (kind: ChatToolKind) => void;
  closeChatTool: () => void;
  showSidePanel: (tab: SidePanelTab, directingSection?: DirectingSection, pinSlot?: string) => void;
  closeSidePanel: (only?: SidePanelTab) => void;
  closeHelper: () => void;
  openHelperWorkspace: () => void;
  toggleHelperExpanded: () => void;
  openChatWorkspace: () => void;
  openWorkspaceResource: (target: WorkspaceResourceRef, anchor?: ResourceAnchor) => Promise<void>;
  askEditorHelper: (focus: EditorFocus) => void;
  askSelectionHelper: (sourceId: string, sourceHash: string, text: string) => void;
  registerLoreSelection: (sourceId: string, text: string) => void;
  askTaskHelper: (scope: AcpScope, kind: string, id: string) => void;
  openChatBulkReplace: (prefill: BulkReplacePrefill) => void;
  searchFromKeyboard: (query?: string) => void;
  openWorkspaceSearch: () => void;
  createHelperSession: () => void;
  closeNavigationDrawer: () => void;
  toggleSidebar: () => void;
  fromChatMenu: (event: { currentTarget: HTMLElement }) => void;
  submitRequest: (checkingEditedRequest?: boolean) => Promise<boolean>;
  editPromptFromSettings: (presetId?: string) => void;
  closeModal: () => void;
  closeSettings: () => void;
  optionsButton: RefObject<HTMLButtonElement | null>;
  requestImageInput: RefObject<HTMLInputElement | null>;
  navigationOpener: RefObject<HTMLButtonElement | null>;
  navigationReturnFocus: RefObject<HTMLButtonElement | null>;
  searchOpener: RefObject<HTMLElement | null>;
  helperNavigationActions: RefObject<HelperNavigationActions | null>;
  newStoryView: RefObject<{ key: number; active: boolean }>;
  modelPickerScope: RefObject<string | null>;
  composerFocusChat: RefObject<string | null>;
};

const WorkspaceNavStateContext = createContext<WorkspaceNavDerived | null>(null);
const WorkspaceActionsContext = createContext<WorkspaceActions | null>(null);

function computeRestoredPanel(compact: boolean): WorkspacePanelState {
  const saved = readWorkspacePanelState();
  if (compact) return 'closed';
  if (
    saved !== 'helper-workspace' &&
    innerWidth - RAIL_WIDTH - MIN_CENTER_WIDTH < sidePanelMinimumWidth('helper')
  )
    return 'closed';
  return saved;
}

export function WorkspaceNavProvider({ children }: { children: ReactNode }) {
  const presentation = usePresentation();
  const shellLayout = useShellLayout();
  const { focus, setFocus } = useFocusReading();
  const story = useStoryContext();
  const { s } = story;

  const [restoredPanel] = useState<WorkspacePanelState>(() =>
    computeRestoredPanel(presentation.compact)
  );
  const [state, dispatch] = useReducer(
    workspaceNavReducer,
    restoredPanel,
    createInitialWorkspaceNavState
  );

  const [helperNavigationHost, setHelperNavigationHost] = useState<HTMLDivElement | null>(null);
  const helperNavigationActions = useRef<HelperNavigationActions | null>(null);
  const helperHandoffEpoch = useRef(0);
  const helperResultNavigation = useRef(0);
  const menuReturn = useRef<HTMLElement | null>(null);
  const optionsButton = useRef<HTMLButtonElement>(null);
  const requestImageInput = useRef<HTMLInputElement>(null);
  const navigationOpener = useRef<HTMLButtonElement>(null);
  const navigationReturnFocus = useRef<HTMLButtonElement>(null);
  const searchOpener = useRef<HTMLElement | null>(null);
  const composerFocusChat = useRef<string | null>(null);
  const newStoryView = useRef({ key: 0, active: false });
  newStoryView.current = {
    key: state.modal.kind === 'new' ? state.modal.key : state.newKeySeq,
    active: state.modal.kind === 'new',
  };
  const modelPickerScope = useRef<string | null>(null);
  modelPickerScope.current = state.modal.kind === 'model' ? s.viewKey : null;

  const workspacePanel: SidePanelTab | null =
    state.sidePanel.kind === 'closed' ? null : state.sidePanel.kind;
  const directingOpen = state.sidePanel.kind === 'directing';
  const optionsOpen = state.sidePanel.kind === 'options';
  const helperOpen = state.sidePanel.kind === 'helper';
  const helperExpanded = state.sidePanel.kind === 'helper' && state.sidePanel.expanded;
  const helperWorkspaceOpen = helperOpen && helperExpanded;
  const helperReturnToSidecar =
    state.sidePanel.kind === 'helper' && state.sidePanel.returnToSidecar;

  const storyPanels = s.destination === 'story' && !!s.selected;
  const directingVisible = directingOpen && storyPanels && !!s.detail;
  const optionsVisible = optionsOpen && storyPanels;
  const roomBesideRail = shellLayout.viewportWidth - RAIL_WIDTH - MIN_CENTER_WIDTH;
  const workspacePanelOpen = (helperOpen && !helperExpanded) || directingVisible || optionsVisible;
  const panelMinimum = sidePanelMinimumWidth(directingVisible ? 'directing' : 'helper');
  const shownPanelWidth = fitSidePanelWidth(shellLayout.panelWidth, panelMinimum, roomBesideRail);
  const dockBesideSidebar = shellLayout.desktopSidebarWidth + shownPanelWidth + MIN_CENTER_WIDTH;
  const dockBesideRail = RAIL_WIDTH + shownPanelWidth + MIN_CENTER_WIDTH;
  const roomForProse =
    storyPanels && !focus
      ? preferredReaderWidth(presentation.readingWidth, presentation.sceneNavigatorEnabled)
      : MIN_CENTER_WIDTH;
  const autoCollapseSidebar =
    workspacePanelOpen &&
    shellLayout.viewportWidth >= dockBesideRail &&
    shellLayout.viewportWidth < shellLayout.desktopSidebarWidth + shownPanelWidth + roomForProse &&
    !state.sidebarOverride.panelExpanded;
  const editorNeedsRoom =
    !presentation.compact && s.destination === 'library' && state.library.editorOpen;
  const editorCollapsesSidebar = editorNeedsRoom && !state.sidebarOverride.editorExpanded;
  const sidebarHidden =
    shellLayout.sidebarCollapsed ||
    (!helperWorkspaceOpen && (autoCollapseSidebar || editorCollapsesSidebar));
  const panelModal =
    shellLayout.viewportWidth < dockBesideRail ||
    (!sidebarHidden && shellLayout.viewportWidth < dockBesideSidebar);
  const shownNavigationWidth =
    storyPanels && focus && !helperWorkspaceOpen
      ? 0
      : sidebarHidden
        ? RAIL_WIDTH
        : shellLayout.desktopSidebarWidth;
  const panelMaximum = Math.min(
    SIDE_PANEL_MAX_WIDTH,
    Math.max(panelMinimum, shellLayout.viewportWidth - shownNavigationWidth - MIN_CENTER_WIDTH)
  );

  useEffect(() => {
    if (!workspacePanelOpen) dispatch({ type: 'SET_SIDEBAR_OVERRIDE', panelExpanded: false });
  }, [workspacePanelOpen]);
  useEffect(() => {
    if (!editorNeedsRoom) dispatch({ type: 'SET_SIDEBAR_OVERRIDE', editorExpanded: false });
  }, [editorNeedsRoom]);

  const panelRestorePending = useRef(restoredPanel === 'options' || restoredPanel === 'directing');
  useLayoutEffect(() => {
    if (!panelRestorePending.current) return;
    if (workspacePanel || state.modal.kind !== 'none' || s.destination !== 'story') {
      panelRestorePending.current = false;
      return;
    }
    if (s.selected && s.detail?.chat.id !== s.selected) return;
    panelRestorePending.current = false;
    if (
      shellLayout.viewportWidth >= dockBesideRail &&
      storyPanels &&
      !!s.detail &&
      (restoredPanel === 'options' || restoredPanel === 'directing')
    )
      dispatch({ type: 'SHOW_SIDE_PANEL', tab: restoredPanel });
  }, [
    restoredPanel,
    workspacePanel,
    state.modal.kind,
    s.destination,
    s.selected,
    s.detail,
    shellLayout.viewportWidth,
    dockBesideRail,
    storyPanels,
  ]);

  useEffect(() => {
    if (!panelRestorePending.current)
      writeWorkspacePanelState(
        helperWorkspaceOpen ? 'helper-workspace' : (workspacePanel ?? 'closed')
      );
  }, [workspacePanel, helperWorkspaceOpen]);

  const errorScope = `${s.destination}:${state.library.tab}:${s.viewKey}`;
  const previousErrorScope = useRef(errorScope);
  useEffect(() => {
    if (previousErrorScope.current !== errorScope) {
      previousErrorScope.current = errorScope;
      s.setError(null);
    }
  }, [errorScope, s.setError]);

  useEffect(() => {
    if (s.destination !== 'library' || state.library.tab !== 'prompts')
      dispatch({ type: 'CLEAR_HELPER_RESOURCE' });
  }, [s.destination, state.library.tab]);

  const returnChatId = state.library.returnToChat?.chatId ?? null;
  useEffect(() => {
    if (!returnChatId || !s.chatsLoaded) return;
    if (!s.chats.some((chat) => chat.id === returnChatId)) {
      dispatch({ type: 'CLEAR_LIBRARY_RETURN_CHAT' });
    }
  }, [returnChatId, s.chatsLoaded, s.chats]);

  const currentChatTool = state.chatTool?.scope === s.viewKey ? state.chatTool.kind : null;
  const currentRequestDecision =
    state.requestDecision?.scope === s.viewKey && s.hasPendingRequest
      ? state.requestDecision.kind
      : null;
  useEffect(() => {
    if (state.requestDecision && !currentRequestDecision)
      dispatch({ type: 'CLEAR_REQUEST_DECISION' });
  }, [state.requestDecision, currentRequestDecision]);

  useEffect(() => {
    if (state.modal.kind !== 'none' || !menuReturn.current) return;
    const target = menuReturn.current;
    menuReturn.current = null;
    const frame = requestAnimationFrame(() => target.focus());
    return () => cancelAnimationFrame(frame);
  }, [state.modal.kind]);

  useEffect(() => subscribeAppHistory(() => dispatch({ type: 'HISTORY_POP' })), []);

  const openedChat = s.destination === 'story' ? s.detail?.chat.id : undefined;
  useEffect(() => {
    if (!openedChat || composerFocusChat.current !== openedChat) return;
    composerFocusChat.current = null;
    s.input.current?.focus({ preventScroll: true });
  }, [openedChat, s.input]);

  const [pageVisible, setPageVisible] = useState(() => !document.hidden);
  useEffect(() => {
    const update = () => setPageVisible(!document.hidden);
    document.addEventListener('visibilitychange', update);
    return () => document.removeEventListener('visibilitychange', update);
  }, []);
  const runQueuedGenerate = useEffectEvent((queued: Parameters<typeof s.generate>[4]) =>
    story.generate(undefined, undefined, false, undefined, queued)
  );
  const queuedRunEnded =
    !!s.queuedRequest &&
    s.detail?.chat.id === s.queuedRequest.chatId &&
    s.active?.id !== s.queuedRequest.runId;
  const queueBlocked =
    story.optionsBusy ||
    story.optionsDirty ||
    story.sourceEditing ||
    s.profileDirty ||
    s.quickBusy ||
    s.hasPendingRequest ||
    !!currentRequestDecision ||
    s.submitting.includes(s.viewKey) ||
    (!presentation.testMode && !story.mainAvailable) ||
    !story.promptAvailable;
  const sendQueuedRequest = s.sendQueuedRequest;
  useEffect(() => {
    if (queuedRunEnded && pageVisible && s.destination === 'story')
      void sendQueuedRequest(queueBlocked, (queued) => runQueuedGenerate(queued));
  }, [queuedRunEnded, pageVisible, s.destination, queueBlocked, sendQueuedRequest]);

  useDirtyGuard('library-editor', state.library.dirty);
  const hasAnyDirty = useHasAnyDirtyWork();

  const notificationBlocked =
    hasAnyDirty ||
    story.sourceEditing ||
    story.optionsDirty ||
    s.profileDirty ||
    state.library.dirty ||
    state.modal.kind === 'settings';

  const hasDetail = Boolean(s.detail);
  const showOptionsTab = story.hasCreativeOptions || optionsOpen;
  const sidePanelTabs = useMemo<SidePanelTab[] | null>(
    () =>
      !presentation.compact && storyPanels && !helperExpanded
        ? [
            'helper',
            ...(hasDetail ? (['directing'] as const) : []),
            ...(showOptionsTab ? (['options'] as const) : []),
          ]
        : null,
    [presentation.compact, storyPanels, helperExpanded, hasDetail, showOptionsTab]
  );
  const sidePanelTabsShown = !!sidePanelTabs && sidePanelTabs.length > 1;
  const availableSidePanelTab = (tab: SidePanelTab): SidePanelTab =>
    tab === 'helper' || (sidePanelTabsShown && sidePanelTabs?.includes(tab)) ? tab : 'helper';

  const helperChatScope = s.destination === 'story' && !!s.selected && !!s.detail;
  const helperPanelScope = useMemo<AcpScope>(
    () =>
      state.helper.scope ??
      (helperChatScope
        ? { kind: 'chat', chatId: s.selected }
        : { kind: 'library', workId: `library:${state.library.tab}` }),
    [state.helper.scope, helperChatScope, s.selected, state.library.tab]
  );

  const showSidePanelImpl = (
    tab: SidePanelTab,
    directingSection?: DirectingSection,
    pinSlot?: string
  ) => {
    dispatch({
      type: 'SHOW_SIDE_PANEL',
      tab,
      ...(directingSection ? { directingSection } : {}),
      ...(pinSlot ? { pinSlot } : {}),
    });
    requestAnimationFrame(() => focusSidePanelTab(tab));
  };

  const newStoryImpl = (
    bot?: Content,
    persona?: Content,
    modules?: Content[],
    quickStart = !!bot && !persona && modules === undefined
  ) => {
    dispatch({
      type: 'OPEN_NEW_STORY',
      initialBot: bot,
      initialPersona: persona,
      initialModules: modules,
      quickStart,
    });
  };

  const selectImpl = (id: string, target?: ReaderNavigationTarget) => {
    helperResultNavigation.current++;
    const go = () => {
      const commit = () => dispatch({ type: 'SELECT_STORY_CHAT' });
      if (target) s.openTarget(target, false, commit);
      else s.select(id, commit);
    };
    if (state.library.dirty && s.destination === 'library') {
      dispatch({ type: 'SET_PENDING_NAVIGATION', proceed: go, closeModal: true });
    } else go();
  };

  const handleNotificationNavigation = useEffectEvent((intent: NotificationIntent) => {
    if (notificationBlocked) dispatch({ type: 'SET_PENDING_NOTIFICATION', intent });
    else selectImpl(intent.chatId, intent.target);
  });
  useEffect(() => subscribeNotificationNavigation(handleNotificationNavigation), []);

  const showLibraryImpl = (
    tab: LibraryTab = 'bot',
    illustrationChatFilter: string | null = null
  ) => {
    helperResultNavigation.current++;
    const go = () => {
      dispatch({ type: 'SHOW_LIBRARY', tab, illustrationChatFilter });
      s.showLibrary();
    };
    if (
      state.library.dirty &&
      s.destination === 'library' &&
      (tab === 'prompts') !== (state.library.tab === 'prompts')
    ) {
      dispatch({ type: 'SET_PENDING_NAVIGATION', proceed: go, closeModal: true });
    } else go();
  };

  const openNewNativeWorkImpl = () => {
    helperResultNavigation.current++;
    const go = () => {
      dispatch({ type: 'OPEN_NEW_NATIVE_WORK' });
      s.showLibrary();
    };
    if (state.library.dirty && s.destination === 'library' && state.library.tab === 'prompts') {
      dispatch({ type: 'SET_PENDING_NAVIGATION', proceed: go, closeModal: true });
    } else go();
  };

  const openRisuImportImpl = () => {
    helperResultNavigation.current++;
    const go = () => {
      dispatch({ type: 'OPEN_RISU_IMPORT' });
      s.showLibrary();
    };
    if (state.library.dirty && s.destination === 'library' && state.library.tab === 'prompts') {
      dispatch({ type: 'SET_PENDING_NAVIGATION', proceed: go, closeModal: true });
    } else go();
  };

  const starterWorkInstalling = useRef(false);
  const installStarterWorkImpl = async (id = 'sherlock-holmes') => {
    if (starterWorkInstalling.current) return;
    starterWorkInstalling.current = true;
    try {
      const installed = await callEndpoint(libraryEndpoints.installStarterWork, {
        id,
        openChat: true,
      });
      await Promise.all([s.loadLibrary(), s.loadChats()]);
      if (installed.chat) {
        selectImpl(installed.chat.id);
      } else {
        showLibraryImpl('bot');
      }
    } catch (error) {
      s.setError(toUiMessage(error, '체험 작품을 열지 못했어요.'));
    } finally {
      starterWorkInstalling.current = false;
    }
  };

  const openResourceDestination = async (navigation: number, target: WorkspaceResourceRef) => {
    if (target.kind === 'content') {
      const content = (await callEndpoint(libraryEndpoints.readContent, {
        id: target.id,
      })) as Content;
      await s.loadLibrary();
      if (navigation !== helperResultNavigation.current) return;
      const tab: LibraryTab =
        content.kind === 'persona' || content.kind === 'module' ? content.kind : 'bot';
      dispatch({ type: 'OPEN_LIBRARY_CONTENT', tab, contentId: content.id });
      s.showLibrary();
    } else {
      await s.loadLibrary();
      if (navigation !== helperResultNavigation.current) return;
      dispatch({ type: 'OPEN_LIBRARY_PROMPT', presetId: target.id });
      s.showLibrary();
    }
    dispatch({ type: 'COLLAPSE_HELPER_EXPANDED' });
  };

  const openWorkspaceResourceImpl = async (
    target: WorkspaceResourceRef,
    anchor?: ResourceAnchor
  ) => {
    const navigation = ++helperResultNavigation.current;
    const editor = getActiveEditorContext();
    if (
      s.destination === 'library' &&
      editor?.kind === target.kind &&
      editor.targetId === target.id
    ) {
      if (anchor) dispatch({ type: 'SET_RESOURCE_ANCHOR', anchor });
      dispatch({ type: 'CLOSE_MODAL' });
      dispatch({ type: 'COLLAPSE_HELPER_EXPANDED' });
      return;
    }
    const go = async () => {
      if (anchor) dispatch({ type: 'SET_RESOURCE_ANCHOR', anchor });
      try {
        await openResourceDestination(navigation, target);
      } catch (error) {
        if (anchor) dispatch({ type: 'CONSUME_RESOURCE_ANCHOR', epoch: anchor.epoch });
        throw error;
      }
    };
    if (state.library.dirty && s.destination === 'library')
      dispatch({
        type: 'SET_PENDING_NAVIGATION',
        proceed: () => void go().catch((error) => s.setError(error)),
      });
    else await go();
  };

  const editLibraryContentImpl = (target: Pick<Content, 'id' | 'kind'>) => {
    const returnToChatId = s.destination === 'story' && s.selected ? s.selected : null;
    const tab: LibraryTab =
      target.kind === 'persona' || target.kind === 'module' ? target.kind : 'bot';
    helperResultNavigation.current++;
    const editor = getActiveEditorContext();
    if (
      s.destination === 'library' &&
      editor?.kind === 'content' &&
      editor.targetId === target.id
    ) {
      dispatch({ type: 'CLOSE_MODAL' });
      dispatch({ type: 'COLLAPSE_HELPER_EXPANDED' });
      return;
    }
    const go = () => {
      dispatch({
        type: 'OPEN_LIBRARY_CONTENT',
        tab,
        contentId: target.id,
        returnToChatId,
      });
      s.showLibrary();
    };
    if (state.library.dirty && s.destination === 'library') {
      dispatch({ type: 'SET_PENDING_NAVIGATION', proceed: go, closeModal: true });
    } else {
      go();
    }
  };

  const toggleSidebarImpl = () => {
    if (!helperWorkspaceOpen && !shellLayout.sidebarCollapsed && editorNeedsRoom) {
      dispatch({
        type: 'SET_SIDEBAR_OVERRIDE',
        editorExpanded: editorCollapsesSidebar,
        ...(autoCollapseSidebar ? { panelExpanded: true } : {}),
      });
    } else if (!helperWorkspaceOpen && autoCollapseSidebar && !shellLayout.sidebarCollapsed) {
      dispatch({ type: 'SET_SIDEBAR_OVERRIDE', panelExpanded: true });
    } else {
      shellLayout.setSidebarCollapsed(!shellLayout.sidebarCollapsed);
      dispatch({
        type: 'SET_SIDEBAR_OVERRIDE',
        panelExpanded: false,
        editorExpanded: shellLayout.sidebarCollapsed && editorNeedsRoom,
      });
    }
  };

  const openChatSearch = () => {
    searchOpener.current = document.activeElement as HTMLElement | null;
    dispatch({ type: 'OPEN_SEARCH', keyboardQuery: null });
  };

  const openChatBulkReplaceImpl = (prefill: BulkReplacePrefill) => {
    searchOpener.current = document.activeElement as HTMLElement | null;
    dispatch({
      type: 'OPEN_SEARCH',
      keyboardQuery: prefill.find,
      bulkReplace: prefill,
    });
  };

  const searchFromKeyboardImpl = (query = '') => {
    searchOpener.current = document.activeElement as HTMLElement | null;
    dispatch({ type: 'OPEN_SEARCH', keyboardQuery: query });
  };

  const openWorkspaceSearchImpl = () => {
    if (!helperWorkspaceOpen) return openChatSearch();
    if (!presentation.compact) shellLayout.setSidebarCollapsed(false);
    dispatch({ type: 'REQUEST_HELPER_SEARCH', openNavDrawer: presentation.compact });
  };

  const closeHelperImpl = useCallback(() => {
    helperResultNavigation.current++;
    dispatch({ type: 'CLOSE_SIDE_PANEL', only: 'helper' });
  }, []);

  const selectChat = useStableHandler(selectImpl);
  const openSceneTarget = useStableHandler((target: ReaderNavigationTarget) =>
    selectImpl(target.chatId, target)
  );
  const showLibrary = useStableHandler(showLibraryImpl);
  const editLibraryContent = useStableHandler(editLibraryContentImpl);
  const openNewNativeWork = useStableHandler(openNewNativeWorkImpl);
  const openRisuImport = useStableHandler(openRisuImportImpl);
  const installStarterWork = useStableHandler(installStarterWorkImpl);
  const newStory = useStableHandler(newStoryImpl);
  const configureNewStory = useStableHandler((bot: Content) =>
    newStoryImpl(bot, undefined, undefined, false)
  );
  const useContent = useStableHandler((content: Content, role: ContentRole) => {
    if (role === 'bot') newStoryImpl(content);
    else if (role === 'persona') newStoryImpl(undefined, content);
    else dispatch({ type: 'SET_MODULE_TO_USE', module: content });
  });
  const openAppSettings = useCallback(() => dispatch({ type: 'OPEN_SETTINGS' }), []);
  const openModelPicker = useStableHandler(() => {
    s.setError(null);
    dispatch({ type: 'OPEN_MODEL_PICKER' });
  });
  const openModulePicker = useStableHandler(() => {
    s.setError(null);
    dispatch({ type: 'OPEN_MODULE_PICKER' });
  });
  const openIllustrationPresetPicker = useStableHandler(() => {
    s.setError(null);
    dispatch({ type: 'OPEN_ILLUSTRATION_PRESET_PICKER' });
  });
  const openChatTool = useStableHandler((kind: ChatToolKind) =>
    dispatch({ type: 'OPEN_CHAT_TOOL', scope: s.viewKey, kind })
  );
  const showSidePanel = useStableHandler(showSidePanelImpl);
  const openChatWorkspace = useStableHandler(() => {
    const go = () => {
      dispatch({ type: 'OPEN_CHAT_WORKSPACE' });
      if (s.destination !== 'story') s.select(s.selected);
    };
    if (s.destination === 'library' && state.library.dirty)
      dispatch({ type: 'SET_PENDING_NAVIGATION', proceed: go });
    else go();
  });
  const openWorkspaceResource = useStableHandler(openWorkspaceResourceImpl);
  const askEditorHelper = useStableHandler((editorFocus: EditorFocus) => {
    const scope = helperPanelScope;
    let snapshot: ReturnType<typeof captureActiveEditorContext>;
    try {
      snapshot = captureActiveEditorContext();
    } catch (cause) {
      s.setError(toUiMessage(cause, '편집 초안을 확인하지 못했어요.'));
      return;
    }
    if (!snapshot) return;
    dispatch({
      type: 'HANDOFF_TO_HELPER',
      clearResource: true,
      handoff: {
        snapshot,
        kind: 'editor',
        epoch: ++helperHandoffEpoch.current,
        key: crypto.randomUUID(),
        scope,
        conversationId: selectedAcpSession(scope) ?? undefined,
        focus: editorFocus,
      },
    });
  });
  const askSelectionHelper = useStableHandler(
    (sourceId: string, sourceHash: string, text: string) => {
      if (!s.selected) {
        dispatch({ type: 'SHOW_SIDE_PANEL', tab: 'helper' });
        return;
      }
      dispatch({
        type: 'HANDOFF_TO_HELPER',
        handoff: {
          kind: 'selection',
          epoch: ++helperHandoffEpoch.current,
          key: crypto.randomUUID(),
          sourceId,
          sourceHash,
          text,
          conversationId: selectedAcpSession({ kind: 'chat', chatId: s.selected }) ?? undefined,
          scope: { kind: 'chat', chatId: s.selected },
        },
      });
    }
  );
  const registerLoreSelection = useStableHandler((_sourceId: string, text: string) => {
    if (!s.selected) {
      dispatch({ type: 'SHOW_SIDE_PANEL', tab: 'helper' });
      return;
    }
    dispatch({
      type: 'HANDOFF_TO_HELPER',
      handoff: {
        kind: 'draft',
        epoch: ++helperHandoffEpoch.current,
        key: crypto.randomUUID(),
        text: `다음 본문 발췌를 깔끔한 로어북 항목(이름, 핵심 키워드, 간결한 사실 요약)으로 다듬어서 이 채팅 또는 봇 로어에 등록해 줘:\n\n> ${text}`,
        conversationId: selectedAcpSession({ kind: 'chat', chatId: s.selected }) ?? undefined,
        scope: { kind: 'chat', chatId: s.selected },
      },
    });
  });
  const openChatBulkReplace = useStableHandler(openChatBulkReplaceImpl);
  const searchFromKeyboard = useStableHandler(searchFromKeyboardImpl);
  const openWorkspaceSearch = useStableHandler(openWorkspaceSearchImpl);
  const toggleSidebar = useStableHandler(toggleSidebarImpl);
  const submitRequest = useStableHandler(async (checkingEditedRequest = false) => {
    if (
      story.optionsBusy ||
      (story.sourceEditing && !checkingEditedRequest) ||
      s.submitting.includes(s.viewKey)
    )
      return false;
    if (s.active && !s.hasPendingRequest && !checkingEditedRequest) return s.queueRequest();
    if (s.hasPendingRequest) {
      dispatch({ type: 'OPEN_REQUEST_DECISION', scope: s.viewKey });
      return false;
    }
    return story.generate();
  });
  const editPromptFromSettings = useStableHandler((presetId?: string) => {
    const go = () => {
      dispatch({ type: 'OPEN_LIBRARY_PROMPT', presetId: presetId ?? null });
      s.showLibrary();
    };
    if (state.library.dirty && s.destination === 'library') {
      dispatch({ type: 'SET_PENDING_NAVIGATION', proceed: go, closeModal: true });
    } else go();
  });

  useShortcut('navigation.toggle', () => {
    if (!presentation.compact) toggleSidebarImpl();
    else dispatch({ type: 'OPEN_NAVIGATION' });
  });
  useShortcut('rightPanel.toggle', () => {
    if (helperOpen) closeHelperImpl();
    else if (directingVisible || optionsVisible) dispatch({ type: 'CLOSE_SIDE_PANEL' });
    else showSidePanelImpl(availableSidePanelTab(state.lastSidePanelTab));
  });
  useShortcut('settings.open', openAppSettings);
  useShortcut('search.open', () => searchFromKeyboardImpl());
  useShortcut('editor.save', () => true);
  useShortcut('palette.open', () => dispatch({ type: 'SET_PALETTE_OPEN', open: true }), {
    active: !presentation.compact,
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

  const consumeResourceAnchor = useCallback(
    (epoch: number) => dispatch({ type: 'CONSUME_RESOURCE_ANCHOR', epoch }),
    []
  );
  const resourceAnchorRequest = useMemo(
    () => ({ anchor: state.resourceAnchor, consume: consumeResourceAnchor }),
    [state.resourceAnchor, consumeResourceAnchor]
  );

  const renderSidePanelTabs = useCallback(
    (closeLabel: string) =>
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
        : undefined,
    [sidePanelTabsShown, sidePanelTabs, workspacePanel, showSidePanel]
  );

  const actions = useMemo<WorkspaceActions>(
    () => ({
      dispatch,
      selectChat,
      openSceneTarget,
      showLibrary,
      editLibraryContent,
      openNewNativeWork,
      openRisuImport,
      installStarterWork,
      newStory,
      configureNewStory,
      useContent,
      importChat: (bot) => dispatch({ type: 'SET_IMPORT_BOT', bot, closeModal: true }),
      openChatSettings: (section, target) =>
        dispatch({ type: 'OPEN_CHAT_SETTINGS', section, target }),
      openAppSettings,
      openSettingsTab: (tab, target, selectionScope) =>
        dispatch({ type: 'OPEN_SETTINGS', tab, target, selectionScope }),
      openBotThemeSettings: (bot) =>
        dispatch({
          type: 'OPEN_SETTINGS',
          tab: 'themes',
          themeTarget: { botId: bot.id, title: bot.title },
        }),
      openConnectionsSettings: () => dispatch({ type: 'OPEN_SETTINGS', tab: 'connections' }),
      openModelSettings: () => dispatch({ type: 'OPEN_SETTINGS', tab: 'models' }),
      openNewStoryModelSettings: () =>
        dispatch({ type: 'OPEN_SETTINGS', tab: 'models', fromNewStory: true }),
      openOnboardingGuide: () => dispatch({ type: 'OPEN_GUIDE' }),
      openModelPicker,
      openModulePicker,
      openIllustrationPresetPicker,
      openReadingSettings: () => dispatch({ type: 'OPEN_READING_SETTINGS' }),
      startFocusReading: () => {
        helperResultNavigation.current++;
        dispatch({ type: 'CLOSE_SIDE_PANEL' });
        setFocus(true);
      },
      openTasks: () => dispatch({ type: 'OPEN_TASKS', inspectedRun: '' }),
      openActivityNotifications: () => dispatch({ type: 'OPEN_ACTIVITY_NOTIFICATIONS' }),
      inspectRun: (id) => dispatch({ type: 'OPEN_TASKS', inspectedRun: id }),
      openChatTool,
      closeChatTool: () => dispatch({ type: 'CLOSE_CHAT_TOOL' }),
      showSidePanel,
      closeSidePanel: (only) => dispatch({ type: 'CLOSE_SIDE_PANEL', only }),
      closeHelper: closeHelperImpl,
      openHelperWorkspace: () => dispatch({ type: 'OPEN_HELPER_WORKSPACE' }),
      toggleHelperExpanded: () => dispatch({ type: 'TOGGLE_HELPER_EXPANDED' }),
      openChatWorkspace,
      openWorkspaceResource,
      askEditorHelper,
      askSelectionHelper,
      registerLoreSelection,
      askTaskHelper: (scope, kind, id) => {
        dispatch({
          type: 'HANDOFF_TO_HELPER',
          closeModal: true,
          handoff: {
            kind: 'draft',
            pinScope: true,
            epoch: ++helperHandoffEpoch.current,
            key: crypto.randomUUID(),
            text: `이 작업의 실패 원인을 확인해 주세요. 작업 종류: ${kind}, 작업 ID: ${id}.`,
            scope,
          },
        });
      },
      openChatBulkReplace,
      searchFromKeyboard,
      openWorkspaceSearch,
      createHelperSession: () => {
        helperNavigationActions.current?.create();
        dispatch({ type: 'CLOSE_NAVIGATION' });
      },
      closeNavigationDrawer: () => dispatch({ type: 'CLOSE_NAVIGATION' }),
      toggleSidebar,
      fromChatMenu: (event) => {
        menuReturn.current =
          event.currentTarget.closest('.chat-menu')?.querySelector<HTMLElement>('summary') ?? null;
      },
      submitRequest,
      editPromptFromSettings,
      closeModal: () => dispatch({ type: 'CLOSE_MODAL' }),
      closeSettings: () => dispatch({ type: 'CLOSE_SETTINGS' }),
      optionsButton,
      requestImageInput,
      navigationOpener,
      navigationReturnFocus,
      searchOpener,
      helperNavigationActions,
      newStoryView,
      modelPickerScope,
      composerFocusChat,
    }),
    [
      selectChat,
      openSceneTarget,
      showLibrary,
      editLibraryContent,
      openNewNativeWork,
      openRisuImport,
      installStarterWork,
      newStory,
      configureNewStory,
      useContent,
      openAppSettings,
      openModelPicker,
      openModulePicker,
      openIllustrationPresetPicker,
      openChatTool,
      setFocus,
      showSidePanel,
      closeHelperImpl,
      openChatWorkspace,
      openWorkspaceResource,
      askEditorHelper,
      askSelectionHelper,
      registerLoreSelection,
      openChatBulkReplace,
      searchFromKeyboard,
      openWorkspaceSearch,
      toggleSidebar,
      submitRequest,
      editPromptFromSettings,
    ]
  );

  const navStateValue = useMemo<WorkspaceNavDerived>(
    () => ({
      state,
      workspacePanel,
      directingVisible,
      optionsOpen,
      optionsVisible,
      helperOpen,
      helperExpanded,
      helperWorkspaceOpen,
      helperReturnToSidecar,
      workspacePanelOpen,
      panelMinimum,
      shownPanelWidth,
      panelMaximum,
      panelModal,
      sidebarHidden,
      sidePanelTabs,
      helperPanelScope,
      currentChatTool,
      currentRequestDecision,
      notificationBlocked,
      helperNavigationHost,
      setHelperNavigationHost,
      renderSidePanelTabs,
    }),
    [
      state,
      workspacePanel,
      directingVisible,
      optionsOpen,
      optionsVisible,
      helperOpen,
      helperExpanded,
      helperWorkspaceOpen,
      helperReturnToSidecar,
      workspacePanelOpen,
      panelMinimum,
      shownPanelWidth,
      panelMaximum,
      panelModal,
      sidebarHidden,
      sidePanelTabs,
      helperPanelScope,
      currentChatTool,
      currentRequestDecision,
      notificationBlocked,
      helperNavigationHost,
      renderSidePanelTabs,
    ]
  );

  return (
    <WorkspaceActionsContext value={actions}>
      <WorkspaceNavStateContext value={navStateValue}>
        <ResourceAnchorContext value={resourceAnchorRequest}>
          <EditorHelperContext value={askEditorHelper}>{children}</EditorHelperContext>
        </ResourceAnchorContext>
      </WorkspaceNavStateContext>
    </WorkspaceActionsContext>
  );
}

export function useWorkspaceNavState(): WorkspaceNavDerived {
  const value = useContext(WorkspaceNavStateContext);
  if (!value) throw new Error('useWorkspaceNavState must be used inside WorkspaceNavProvider');
  return value;
}

export function useWorkspaceActions(): WorkspaceActions {
  const value = useContext(WorkspaceActionsContext);
  if (!value) throw new Error('useWorkspaceActions must be used inside WorkspaceNavProvider');
  return value;
}
