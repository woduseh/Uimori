import type { SettingScope, SettingTarget } from '../settings/settings-categories.js';
import { libraryEndpoints } from '#contracts';
import { useQueryClient } from '@tanstack/react-query';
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
import type { Content, Library } from '../../../core/product.js';
import type { NotificationIntent } from '../../../core/push.js';
import type { ReaderNavigationTarget } from '../reader/reader-navigation.js';
import type { ContentRole } from '../../../core/risu-content.js';
import { callEndpoint } from '../../lib/api.js';
import { toUiMessage } from '../../lib/api-errors.js';
import { subscribeAppHistory } from '../../lib/app-history.js';
import { useDirtyGuard, useHasAnyDirtyWork } from '../../lib/dirty-registry.js';
import { queryKeys } from '../../lib/query-client.js';
import { UiError } from '../../lib/ui-error.js';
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
import { useFocusReading } from './FocusReadingContext.js';
import { useStoryContext } from './StoryContext.js';
import {
  type ChatToolKind,
  createInitialWorkspaceNavState,
  type LibraryTab,
  type TaskPanelOpenOptions,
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
  openNewStoryModelSettings: (tab: 'models' | 'connections') => void;
  openOnboardingGuide: () => void;
  openModelPicker: () => void;
  openModulePicker: () => void;
  openIllustrationPresetPicker: () => void;
  openReadingSettings: () => void;
  startFocusReading: () => void;
  openTasks: (options?: TaskPanelOpenOptions) => void;
  selectChatAndOpenTasks: (
    chatId: string,
    target: ReaderNavigationTarget | undefined,
    options?: TaskPanelOpenOptions
  ) => void;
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
  const {
    story,
    generate,
    optionsBusy,
    optionsDirty,
    sourceEditing,
    mainAvailable,
    promptAvailable,
    hasCreativeOptions,
  } = useStoryContext();
  const queryClient = useQueryClient();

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
  modelPickerScope.current = state.modal.kind === 'model' ? story.viewKey : null;

  const workspacePanel: SidePanelTab | null =
    state.sidePanel.kind === 'closed' ? null : state.sidePanel.kind;
  const directingOpen = state.sidePanel.kind === 'directing';
  const optionsOpen = state.sidePanel.kind === 'options';
  const helperOpen = state.sidePanel.kind === 'helper';
  const helperExpanded = state.sidePanel.kind === 'helper' && state.sidePanel.expanded;
  const helperWorkspaceOpen = helperOpen && helperExpanded;
  const helperReturnToSidecar =
    state.sidePanel.kind === 'helper' && state.sidePanel.returnToSidecar;

  const storyPanels = story.destination === 'story' && !!story.selected;
  const directingVisible = directingOpen && storyPanels && !!story.detail;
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
    !presentation.compact && story.destination === 'library' && state.library.editorOpen;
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
    if (workspacePanel || state.modal.kind !== 'none' || story.destination !== 'story') {
      panelRestorePending.current = false;
      return;
    }
    if (story.selected && story.detail?.chat.id !== story.selected) return;
    panelRestorePending.current = false;
    if (
      shellLayout.viewportWidth >= dockBesideRail &&
      storyPanels &&
      !!story.detail &&
      (restoredPanel === 'options' || restoredPanel === 'directing')
    )
      dispatch({ type: 'SHOW_SIDE_PANEL', tab: restoredPanel });
  }, [
    restoredPanel,
    workspacePanel,
    state.modal.kind,
    story.destination,
    story.selected,
    story.detail,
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

  const errorScope = `${story.destination}:${state.library.tab}:${story.viewKey}`;
  const previousErrorScope = useRef(errorScope);
  useEffect(() => {
    if (previousErrorScope.current !== errorScope) {
      previousErrorScope.current = errorScope;
      story.setError(null);
    }
  }, [errorScope, story.setError]);

  useEffect(() => {
    if (story.destination !== 'library' || state.library.tab !== 'prompts')
      dispatch({ type: 'CLEAR_HELPER_RESOURCE' });
  }, [story.destination, state.library.tab]);

  const returnChatId = state.library.returnToChat?.chatId ?? null;
  useEffect(() => {
    if (!returnChatId || !story.chatsLoaded) return;
    if (!story.chats.some((chat) => chat.id === returnChatId)) {
      dispatch({ type: 'CLEAR_LIBRARY_RETURN_CHAT' });
    }
  }, [returnChatId, story.chatsLoaded, story.chats]);

  const currentChatTool = state.chatTool?.scope === story.viewKey ? state.chatTool.kind : null;
  const currentRequestDecision =
    state.requestDecision?.scope === story.viewKey && story.hasPendingRequest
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

  // The destination may finish loading long after the user began navigating.
  const leaveLibrary = useStableHandler((proceed: () => void, cancel?: () => void) => {
    if (story.destination === 'library' && state.library.dirty) {
      dispatch({ type: 'SET_PENDING_NAVIGATION', proceed, cancel, closeModal: true });
    } else proceed();
  });
  const restoreHistory = useEffectEvent(() => {
    helperResultNavigation.current++;
    dispatch({ type: 'HISTORY_POP' });
    story.restoreHistory(leaveLibrary);
  });
  useEffect(() => subscribeAppHistory(restoreHistory), []);

  const openedChat = story.destination === 'story' ? story.detail?.chat.id : undefined;
  useEffect(() => {
    if (!openedChat || composerFocusChat.current !== openedChat) return;
    composerFocusChat.current = null;
    story.input.current?.focus({ preventScroll: true });
  }, [openedChat, story.input]);

  const [pageVisible, setPageVisible] = useState(() => !document.hidden);
  useEffect(() => {
    const update = () => setPageVisible(!document.hidden);
    document.addEventListener('visibilitychange', update);
    return () => document.removeEventListener('visibilitychange', update);
  }, []);
  const runQueuedGenerate = useEffectEvent((queued: Parameters<typeof story.generate>[4]) =>
    generate(undefined, undefined, false, undefined, queued)
  );
  const queuedRunEnded =
    !!story.queuedRequest &&
    story.detail?.chat.id === story.queuedRequest.chatId &&
    story.active?.id !== story.queuedRequest.runId;
  const queueBlocked =
    optionsBusy ||
    optionsDirty ||
    sourceEditing ||
    story.profileDirty ||
    story.quickBusy ||
    story.hasPendingRequest ||
    !!currentRequestDecision ||
    story.submitting.includes(story.viewKey) ||
    (!presentation.testMode && !mainAvailable) ||
    !promptAvailable;
  const sendQueuedRequest = story.sendQueuedRequest;
  useEffect(() => {
    if (queuedRunEnded && pageVisible && story.destination === 'story')
      void sendQueuedRequest(queueBlocked, (queued) => runQueuedGenerate(queued));
  }, [queuedRunEnded, pageVisible, story.destination, queueBlocked, sendQueuedRequest]);

  useDirtyGuard('library-editor', state.library.dirty);
  const hasAnyDirty = useHasAnyDirtyWork();

  const notificationBlocked =
    hasAnyDirty ||
    sourceEditing ||
    optionsDirty ||
    story.profileDirty ||
    state.library.dirty ||
    state.modal.kind === 'settings';

  const hasDetail = Boolean(story.detail);
  const showOptionsTab = hasCreativeOptions || optionsOpen;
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

  const helperChatScope = story.destination === 'story' && !!story.selected && !!story.detail;
  const helperPanelScope = useMemo<AcpScope>(
    () =>
      state.helper.scope ??
      (helperChatScope
        ? { kind: 'chat', chatId: story.selected }
        : { kind: 'library', libraryTab: state.library.tab }),
    [state.helper.scope, helperChatScope, story.selected, state.library.tab]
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
    leaveLibrary(() => {
      const commit = () => dispatch({ type: 'SELECT_STORY_CHAT' });
      if (target) story.openTarget(target, false, commit);
      else story.select(id, commit);
    });
  };

  const selectChatAndOpenTasksImpl = (
    chatId: string,
    target: ReaderNavigationTarget | undefined,
    options?: TaskPanelOpenOptions
  ) => {
    helperResultNavigation.current++;
    leaveLibrary(() => {
      const openTasks: TaskPanelOpenOptions = options ?? {};
      const commit = () => dispatch({ type: 'SELECT_STORY_CHAT', openTasks });
      if (target) story.openTarget(target, false, commit);
      else if (story.destination === 'story' && story.selected === chatId) commit();
      else story.select(chatId, commit);
    });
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
      story.showLibrary();
    };
    // LibraryPanel and PromptLibrary handle their own list navigation while mounted.
    if (tab === 'illustrations' || (tab === 'prompts') !== (state.library.tab === 'prompts'))
      leaveLibrary(go);
    else go();
  };

  const openNewNativeWorkImpl = () => {
    helperResultNavigation.current++;
    const go = () => {
      dispatch({ type: 'OPEN_NEW_NATIVE_WORK' });
      story.showLibrary();
    };
    if (state.library.tab === 'prompts') leaveLibrary(go);
    else go();
  };

  const openRisuImportImpl = () => {
    helperResultNavigation.current++;
    const go = () => {
      dispatch({ type: 'OPEN_RISU_IMPORT' });
      story.showLibrary();
    };
    if (state.library.tab === 'prompts') leaveLibrary(go);
    else go();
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
      await Promise.all([story.loadLibrary(), story.loadChats()]);
      if (installed.chat) {
        selectImpl(installed.chat.id);
      } else {
        showLibraryImpl('bot');
      }
    } catch (error) {
      story.setError(toUiMessage(error, '체험 작품을 열지 못했어요.'));
    } finally {
      starterWorkInstalling.current = false;
    }
  };

  const openWorkspaceResourceImpl = async (
    target: WorkspaceResourceRef,
    anchor?: ResourceAnchor
  ) => {
    const navigation = ++helperResultNavigation.current;
    const editor = getActiveEditorContext();
    if (
      story.destination === 'library' &&
      editor?.kind === target.kind &&
      editor.targetId === target.id
    ) {
      if (anchor) dispatch({ type: 'SET_RESOURCE_ANCHOR', anchor });
      dispatch({ type: 'CLOSE_MODAL' });
      dispatch({ type: 'COLLAPSE_HELPER_EXPANDED' });
      return;
    }
    // The refreshed summary identifies the editor. Only LibraryPanel needs the full body.
    await story.loadLibrary();
    if (navigation !== helperResultNavigation.current) return;
    const library = queryClient.getQueryData<Library>(queryKeys.library);
    const content =
      target.kind === 'content'
        ? library?.contents.find((item) => item.id === target.id)
        : undefined;
    if (target.kind === 'content' && !content)
      throw new UiError('선택한 서재 자료를 찾을 수 없어요.');
    leaveLibrary(() => {
      if (navigation !== helperResultNavigation.current) return;
      if (anchor) dispatch({ type: 'SET_RESOURCE_ANCHOR', anchor });
      if (content) {
        const tab = content.kind === 'persona' || content.kind === 'module' ? content.kind : 'bot';
        dispatch({ type: 'OPEN_LIBRARY_CONTENT', tab, contentId: content.id });
      } else {
        dispatch({ type: 'OPEN_LIBRARY_PROMPT', presetId: target.id });
      }
      story.showLibrary();
      dispatch({ type: 'COLLAPSE_HELPER_EXPANDED' });
    });
  };

  const editLibraryContentImpl = (target: Pick<Content, 'id' | 'kind'>) => {
    const returnToChatId = story.destination === 'story' && story.selected ? story.selected : null;
    const tab: LibraryTab =
      target.kind === 'persona' || target.kind === 'module' ? target.kind : 'bot';
    helperResultNavigation.current++;
    const editor = getActiveEditorContext();
    if (
      story.destination === 'library' &&
      editor?.kind === 'content' &&
      editor.targetId === target.id
    ) {
      dispatch({ type: 'CLOSE_MODAL' });
      dispatch({ type: 'COLLAPSE_HELPER_EXPANDED' });
      return;
    }
    leaveLibrary(() => {
      dispatch({
        type: 'OPEN_LIBRARY_CONTENT',
        tab,
        contentId: target.id,
        returnToChatId,
      });
      story.showLibrary();
    });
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
  const selectChatAndOpenTasks = useStableHandler(selectChatAndOpenTasksImpl);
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
    story.setError(null);
    dispatch({ type: 'OPEN_MODEL_PICKER' });
  });
  const openModulePicker = useStableHandler(() => {
    story.setError(null);
    dispatch({ type: 'OPEN_MODULE_PICKER' });
  });
  const openIllustrationPresetPicker = useStableHandler(() => {
    story.setError(null);
    dispatch({ type: 'OPEN_ILLUSTRATION_PRESET_PICKER' });
  });
  const openChatTool = useStableHandler((kind: ChatToolKind) =>
    dispatch({ type: 'OPEN_CHAT_TOOL', scope: story.viewKey, kind })
  );
  const showSidePanel = useStableHandler(showSidePanelImpl);
  const openChatWorkspace = useStableHandler(() => {
    leaveLibrary(() => {
      dispatch({ type: 'OPEN_CHAT_WORKSPACE' });
      if (story.destination !== 'story') story.select(story.selected);
    });
  });
  const openWorkspaceResource = useStableHandler(openWorkspaceResourceImpl);
  const askEditorHelper = useStableHandler((editorFocus: EditorFocus) => {
    const scope = helperPanelScope;
    let snapshot: ReturnType<typeof captureActiveEditorContext>;
    try {
      snapshot = captureActiveEditorContext();
    } catch (cause) {
      story.setError(toUiMessage(cause, '편집 초안을 확인하지 못했어요.'));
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
      if (!story.selected) {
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
          conversationId: selectedAcpSession({ kind: 'chat', chatId: story.selected }) ?? undefined,
          scope: { kind: 'chat', chatId: story.selected },
        },
      });
    }
  );
  const registerLoreSelection = useStableHandler((_sourceId: string, text: string) => {
    if (!story.selected) {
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
        conversationId: selectedAcpSession({ kind: 'chat', chatId: story.selected }) ?? undefined,
        scope: { kind: 'chat', chatId: story.selected },
      },
    });
  });
  const openChatBulkReplace = useStableHandler(openChatBulkReplaceImpl);
  const searchFromKeyboard = useStableHandler(searchFromKeyboardImpl);
  const openWorkspaceSearch = useStableHandler(openWorkspaceSearchImpl);
  const toggleSidebar = useStableHandler(toggleSidebarImpl);
  const submitRequest = useStableHandler(async (checkingEditedRequest = false) => {
    if (
      optionsBusy ||
      (sourceEditing && !checkingEditedRequest) ||
      story.submitting.includes(story.viewKey)
    )
      return false;
    if (story.active && !story.hasPendingRequest && !checkingEditedRequest)
      return story.queueRequest();
    if (story.hasPendingRequest) {
      dispatch({ type: 'OPEN_REQUEST_DECISION', scope: story.viewKey });
      return false;
    }
    return generate();
  });
  const editPromptFromSettings = useStableHandler((presetId?: string) => {
    leaveLibrary(() => {
      dispatch({ type: 'OPEN_LIBRARY_PROMPT', presetId: presetId ?? null });
      story.showLibrary();
    });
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
  useShortcut('run.stop', () => void story.cancelActive(), {
    confirmTarget: story.active?.id,
    ready: () =>
      story.destination === 'story' &&
      !helperWorkspaceOpen &&
      !!story.active &&
      !story.hasPendingRequest &&
      !story.cancelling,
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
      openNewStoryModelSettings: (tab) =>
        dispatch({ type: 'OPEN_SETTINGS', tab, fromNewStory: true }),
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
      openTasks: (options) =>
        dispatch({
          type: 'OPEN_TASKS',
          inspectedRun: options?.inspectedRun ?? '',
          initialFilter: options?.filter,
          focusTask: options?.focusTask,
        }),
      selectChatAndOpenTasks,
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
      selectChatAndOpenTasks,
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
