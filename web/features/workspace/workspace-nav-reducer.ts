import type { SettingScope, SettingTarget } from '../settings/settings-categories.js';
import type { AcpScope, AcpSelectionPayload } from '../../../core/acp.js';
import type { BulkReplacePrefill } from '../../../core/bulk-replace.js';
import type { EditorFocus } from '../../../core/editor-focus.js';
import type { Content } from '../../../core/product.js';

export type WorkspaceResourceRef = {
  kind: 'content' | 'prompt-preset';
  id: string;
  revision: number;
  title: string;
};
import type { NotificationIntent } from '../../../core/push.js';
import type { Section as ChatSettingsSection } from '../story/ChatSettingsPanel.js';
import type { DirectingSection } from '../story/DirectingPanel.js';
import type { TaskHistoryFilter } from '../story/TaskHistory.js';
import type { ResourceAnchor } from '../library/resource-anchor.js';
import type { captureActiveEditorContext } from '../library/active-editor-bridge.js';
import type { SidePanelTab, WorkspacePanelState } from '../../ui/side-panel.js';

export type HelperHandoff =
  | {
      kind: 'draft';
      epoch: number;
      key: string;
      text: string;
      scope: AcpScope;
      pinScope?: boolean;
      conversationId?: string;
    }
  | ({
      kind: 'selection';
      epoch: number;
      key: string;
      scope: Extract<AcpScope, { kind: 'chat' }>;
      conversationId?: string;
    } & AcpSelectionPayload)
  | {
      kind: 'editor';
      snapshot: NonNullable<ReturnType<typeof captureActiveEditorContext>>;
      epoch: number;
      key: string;
      scope: AcpScope;
      conversationId?: string;
      focus: EditorFocus;
    };

export type ChatToolKind = 'export' | 'preview' | 'onboarding';
export type LibraryTab = 'bot' | 'persona' | 'module' | 'prompts' | 'illustrations';

export type NewStoryModal = {
  kind: 'new';
  key: number;
  initialBot?: Content;
  initialPersona?: Content;
  initialModules?: Content[];
  quickStart: boolean;
};

export type BotThemeTarget = {
  botId: string;
  title: string;
  focus?: 'storyUi';
};

export type FocusedTaskTarget = {
  kind: 'main' | 'translation' | 'illustration' | 'request';
  id: string;
  acknowledgementKey?: string;
};

export type TaskPanelOpenOptions = {
  inspectedRun?: string;
  filter?: TaskHistoryFilter;
  focusTask?: FocusedTaskTarget;
};

export type WorkspaceModal =
  | { kind: 'none' }
  | { kind: 'navigation' }
  | NewStoryModal
  | { kind: 'story'; section?: ChatSettingsSection; target?: SettingTarget }
  | {
      kind: 'tasks';
      inspectedRun: string;
      initialFilter?: TaskHistoryFilter;
      focusTask?: FocusedTaskTarget;
      openSeq: number;
    }
  | {
      kind: 'settings';
      tab?: string;
      target?: SettingTarget;
      themeTarget?: BotThemeTarget;
      selectionScope?: SettingScope;
      returnToNew: NewStoryModal | null;
    }
  | { kind: 'reading' }
  | { kind: 'model' }
  | { kind: 'modules' }
  | { kind: 'illustration-preset' };

export type SidePanelState =
  | { kind: 'closed' }
  | { kind: 'helper'; expanded: boolean; returnToSidecar: boolean }
  | {
      kind: 'directing';
      section?: DirectingSection;
      pinSlot?: string;
      requestSeq?: number;
      notesFromSettings?: string;
      notesReturnTarget?: 'userNotes' | 'authorNote';
    }
  | { kind: 'options' };

export type SearchModalState =
  | { open: false }
  | { open: true; keyboardQuery: string | null; bulkReplace?: BulkReplacePrefill };

type NavigationIntent = { proceed: () => void; cancel?: () => void };
export type PendingNavigationState =
  | { status: 'idle' }
  | (NavigationIntent & { status: 'confirming'; error: string | null })
  | (NavigationIntent & { status: 'working' });

export type LibraryOpenIntent =
  | { kind: 'content'; id: string }
  | { kind: 'prompt'; id: string }
  | { kind: 'new-work' }
  | { kind: 'import-risu' }
  | null;

export type LibraryReturnChat = {
  chatId: string;
  contentId: string;
};

export type LibraryNavState = {
  tab: LibraryTab;
  listRequest: number;
  openIntent: LibraryOpenIntent;
  returnToChat: LibraryReturnChat | null;
  illustrationChatFilter: string | null;
  dirty: boolean;
  editorOpen: boolean;
};

export type HelperNavState = {
  mounted: boolean;
  scope: AcpScope | null;
  resource: WorkspaceResourceRef | null;
  handoff: HelperHandoff | undefined;
  searchRequest: number;
};

export type WorkspaceNavState = {
  modal: WorkspaceModal;
  newKeySeq: number;
  tasksOpenSeq: number;
  directingRequestSeq: number;
  sidePanel: SidePanelState;
  lastSidePanelTab: SidePanelTab;
  helper: HelperNavState;
  library: LibraryNavState;
  resourceAnchor: ResourceAnchor | null;
  chatTool: { scope: string; kind: ChatToolKind } | null;
  mountedChatTools: {
    export: boolean;
  };
  search: SearchModalState;
  paletteOpen: boolean;
  guide: { open: boolean; mounted: boolean };
  moduleToUse: Content | null;
  importBot: Content | null;
  requestDecision: { scope: string; kind: 'admission' } | null;
  pendingNavigation: PendingNavigationState;
  pendingNotification: NotificationIntent | null;
  sidebarOverride: { panelExpanded: boolean; editorExpanded: boolean };
};

export type WorkspaceNavAction =
  | { type: 'CLOSE_MODAL' }
  | { type: 'HISTORY_POP' }
  | { type: 'OPEN_NAVIGATION' }
  | { type: 'CLOSE_NAVIGATION' }
  | {
      type: 'OPEN_NEW_STORY';
      initialBot?: Content;
      initialPersona?: Content;
      initialModules?: Content[];
      quickStart: boolean;
    }
  | { type: 'OPEN_CHAT_SETTINGS'; section?: ChatSettingsSection; target?: SettingTarget }
  | { type: 'OPEN_MODEL_PICKER' }
  | { type: 'OPEN_MODULE_PICKER' }
  | { type: 'OPEN_ILLUSTRATION_PRESET_PICKER' }
  | {
      type: 'OPEN_TASKS';
      inspectedRun: string;
      initialFilter?: TaskHistoryFilter;
      focusTask?: FocusedTaskTarget;
    }
  | { type: 'SET_INSPECTED_RUN'; inspectedRun: string }
  | { type: 'OPEN_READING_SETTINGS' }
  | {
      type: 'OPEN_SETTINGS';
      tab?: string;
      target?: SettingTarget;
      themeTarget?: BotThemeTarget;
      selectionScope?: SettingScope;
      fromNewStory?: boolean;
    }
  | { type: 'CLOSE_SETTINGS' }
  | {
      type: 'SHOW_SIDE_PANEL';
      tab: SidePanelTab;
      directingSection?: DirectingSection;
      notesFromSettings?: string;
      notesReturnTarget?: 'userNotes' | 'authorNote';
      pinSlot?: string;
    }
  | { type: 'CLOSE_SIDE_PANEL'; only?: SidePanelTab }
  | { type: 'OPEN_HELPER_WORKSPACE' }
  | { type: 'TOGGLE_HELPER_EXPANDED' }
  | { type: 'COLLAPSE_HELPER_EXPANDED' }
  | {
      type: 'HANDOFF_TO_HELPER';
      handoff: HelperHandoff;
      clearResource?: boolean;
      closeModal?: boolean;
    }
  | { type: 'APPLY_HELPER_DRAFT'; scope: AcpScope | null }
  | { type: 'ASK_HELPER_RESOURCE'; resource: WorkspaceResourceRef }
  | { type: 'CLEAR_HELPER_RESOURCE'; sentResource?: WorkspaceResourceRef }
  | { type: 'REQUEST_HELPER_SEARCH'; openNavDrawer?: boolean }
  | { type: 'SELECT_STORY_CHAT'; openTasks?: TaskPanelOpenOptions }
  | { type: 'OPEN_CHAT_WORKSPACE' }
  | { type: 'SHOW_LIBRARY'; tab: LibraryTab; illustrationChatFilter?: string | null }
  | { type: 'SET_LIBRARY_TAB'; tab: LibraryTab }
  | { type: 'CLEAR_ILLUSTRATION_CHAT_FILTER' }
  | {
      type: 'OPEN_LIBRARY_CONTENT';
      tab: LibraryTab;
      contentId: string;
      returnToChatId?: string | null;
    }
  | { type: 'CLEAR_LIBRARY_RETURN_CHAT' }
  | { type: 'OPEN_LIBRARY_PROMPT'; presetId: string | null }
  | { type: 'OPEN_NEW_NATIVE_WORK' }
  | { type: 'OPEN_RISU_IMPORT' }
  | {
      type: 'CONSUME_LIBRARY_INTENT';
      kind: 'content' | 'prompt' | 'new-work' | 'import-risu';
      id?: string;
    }
  | { type: 'SET_LIBRARY_DIRTY'; dirty: boolean }
  | { type: 'SET_LIBRARY_EDITOR_OPEN'; open: boolean }
  | { type: 'SET_RESOURCE_ANCHOR'; anchor: ResourceAnchor }
  | { type: 'CONSUME_RESOURCE_ANCHOR'; epoch: number }
  | { type: 'OPEN_CHAT_TOOL'; scope: string; kind: ChatToolKind }
  | { type: 'CLOSE_CHAT_TOOL' }
  | { type: 'OPEN_SEARCH'; keyboardQuery: string | null; bulkReplace?: BulkReplacePrefill }
  | { type: 'CLOSE_SEARCH' }
  | { type: 'SET_PALETTE_OPEN'; open: boolean }
  | { type: 'OPEN_GUIDE' }
  | { type: 'CLOSE_GUIDE' }
  | { type: 'SET_MODULE_TO_USE'; module: Content | null }
  | { type: 'SET_IMPORT_BOT'; bot: Content | null; closeModal?: boolean }
  | { type: 'OPEN_REQUEST_DECISION'; scope: string }
  | { type: 'CLEAR_REQUEST_DECISION' }
  | (NavigationIntent & { type: 'SET_PENDING_NAVIGATION'; closeModal?: boolean })
  | { type: 'START_PENDING_NAVIGATION_WORK' }
  | { type: 'FAIL_PENDING_NAVIGATION'; error: string | null }
  | { type: 'CANCEL_PENDING_NAVIGATION' }
  | { type: 'RESOLVE_PENDING_NAVIGATION' }
  | { type: 'SET_PENDING_NOTIFICATION'; intent: NotificationIntent | null }
  | { type: 'SET_SIDEBAR_OVERRIDE'; panelExpanded?: boolean; editorExpanded?: boolean };

export function createInitialWorkspaceNavState(
  restoredPanel: WorkspacePanelState
): WorkspaceNavState {
  const helperOpen = restoredPanel === 'helper' || restoredPanel === 'helper-workspace';
  const helperExpanded = restoredPanel === 'helper-workspace';
  return {
    modal: { kind: 'none' },
    newKeySeq: 0,
    tasksOpenSeq: 0,
    directingRequestSeq: 0,
    sidePanel: helperOpen
      ? { kind: 'helper', expanded: helperExpanded, returnToSidecar: false }
      : { kind: 'closed' },
    lastSidePanelTab: 'helper',
    helper: {
      mounted: helperOpen,
      scope: null,
      resource: null,
      handoff: undefined,
      searchRequest: 0,
    },
    library: {
      tab: 'bot',
      listRequest: 0,
      openIntent: null,
      returnToChat: null,
      illustrationChatFilter: null,
      dirty: false,
      editorOpen: false,
    },
    resourceAnchor: null,
    chatTool: null,
    mountedChatTools: {
      export: false,
    },
    search: { open: false },
    paletteOpen: false,
    guide: { open: false, mounted: false },
    moduleToUse: null,
    importBot: null,
    requestDecision: null,
    pendingNavigation: { status: 'idle' },
    pendingNotification: null,
    sidebarOverride: { panelExpanded: false, editorExpanded: false },
  };
}

function closeExpandedHelper(sidePanel: SidePanelState): SidePanelState {
  return sidePanel.kind === 'helper' && sidePanel.expanded ? { kind: 'closed' } : sidePanel;
}

function collapseExpandedHelper(sidePanel: SidePanelState): SidePanelState {
  return sidePanel.kind === 'helper' && sidePanel.expanded
    ? { kind: 'helper', expanded: false, returnToSidecar: false }
    : sidePanel;
}

function openHelperSidePanel(current: SidePanelState): SidePanelState {
  return current.kind === 'helper'
    ? current
    : { kind: 'helper', expanded: false, returnToSidecar: false };
}

export function workspaceNavReducer(
  state: WorkspaceNavState,
  action: WorkspaceNavAction
): WorkspaceNavState {
  switch (action.type) {
    case 'CLOSE_MODAL':
    case 'HISTORY_POP':
      return state.modal.kind === 'none' ? state : { ...state, modal: { kind: 'none' } };

    case 'OPEN_NAVIGATION':
      return { ...state, modal: { kind: 'navigation' } };

    case 'CLOSE_NAVIGATION':
      return state.modal.kind === 'navigation' ? { ...state, modal: { kind: 'none' } } : state;

    case 'OPEN_NEW_STORY': {
      const key = state.newKeySeq + 1;
      return {
        ...state,
        newKeySeq: key,
        modal: {
          kind: 'new',
          key,
          initialBot: action.initialBot,
          initialPersona: action.initialPersona,
          initialModules: action.initialModules,
          quickStart: action.quickStart,
        },
      };
    }

    case 'OPEN_CHAT_SETTINGS':
      return { ...state, modal: { kind: 'story', section: action.section, target: action.target } };

    case 'OPEN_MODEL_PICKER':
      return { ...state, modal: { kind: 'model' } };

    case 'OPEN_MODULE_PICKER':
      return { ...state, modal: { kind: 'modules' } };

    case 'OPEN_ILLUSTRATION_PRESET_PICKER':
      return { ...state, modal: { kind: 'illustration-preset' } };

    case 'OPEN_TASKS': {
      const openSeq = state.tasksOpenSeq + 1;
      return {
        ...state,
        tasksOpenSeq: openSeq,
        modal: {
          kind: 'tasks',
          inspectedRun: action.inspectedRun,
          initialFilter: action.initialFilter,
          focusTask: action.focusTask,
          openSeq,
        },
      };
    }

    case 'SET_INSPECTED_RUN':
      return state.modal.kind === 'tasks'
        ? {
            ...state,
            modal: {
              kind: 'tasks',
              inspectedRun: action.inspectedRun,
              openSeq: state.modal.openSeq,
            },
          }
        : state;

    case 'OPEN_READING_SETTINGS':
      return { ...state, modal: { kind: 'reading' } };

    case 'OPEN_SETTINGS': {
      const returnToNew =
        action.fromNewStory && state.modal.kind === 'new'
          ? { ...state.modal, quickStart: false }
          : null;
      return {
        ...state,
        modal: {
          kind: 'settings',
          tab: action.tab,
          target: action.target,
          themeTarget: action.themeTarget,
          selectionScope: action.selectionScope,
          returnToNew,
        },
      };
    }

    case 'CLOSE_SETTINGS':
      if (state.modal.kind !== 'settings') return state;
      return {
        ...state,
        modal: state.modal.returnToNew ?? { kind: 'none' },
      };

    case 'SHOW_SIDE_PANEL':
      if (action.tab === 'helper') {
        const nextSidePanel = openHelperSidePanel(state.sidePanel);
        return {
          ...state,
          sidePanel: nextSidePanel,
          lastSidePanelTab: 'helper',
          helper: state.helper.mounted ? state.helper : { ...state.helper, mounted: true },
        };
      }
      if (action.tab === 'directing') {
        const hasTarget = Boolean(action.directingSection || action.pinSlot);
        const nextSeq = hasTarget ? state.directingRequestSeq + 1 : state.directingRequestSeq;
        return {
          ...state,
          directingRequestSeq: nextSeq,
          sidePanel: hasTarget
            ? {
                kind: 'directing',
                section: action.directingSection ?? 'pinned',
                ...(action.pinSlot ? { pinSlot: action.pinSlot } : {}),
                ...(action.notesFromSettings
                  ? {
                      notesFromSettings: action.notesFromSettings,
                      ...(action.notesReturnTarget
                        ? { notesReturnTarget: action.notesReturnTarget }
                        : {}),
                    }
                  : {}),
                requestSeq: nextSeq,
              }
            : { kind: 'directing' },
          lastSidePanelTab: 'directing',
          helper:
            state.sidePanel.kind === 'helper' ? { ...state.helper, scope: null } : state.helper,
        };
      }
      return {
        ...state,
        sidePanel: { kind: action.tab },
        lastSidePanelTab: action.tab,
        helper: state.sidePanel.kind === 'helper' ? { ...state.helper, scope: null } : state.helper,
      };

    case 'CLOSE_SIDE_PANEL': {
      if (state.sidePanel.kind === 'closed') return state;
      if (action.only && state.sidePanel.kind !== action.only) return state;
      const closingHelper = state.sidePanel.kind === 'helper';
      return {
        ...state,
        sidePanel: { kind: 'closed' },
        helper: closingHelper ? { ...state.helper, scope: null } : state.helper,
      };
    }

    case 'OPEN_HELPER_WORKSPACE':
      return {
        ...state,
        modal: state.modal.kind === 'navigation' ? { kind: 'none' } : state.modal,
        sidePanel: { kind: 'helper', expanded: true, returnToSidecar: false },
        lastSidePanelTab: 'helper',
        helper: state.helper.mounted ? state.helper : { ...state.helper, mounted: true },
      };

    case 'TOGGLE_HELPER_EXPANDED': {
      if (state.sidePanel.kind !== 'helper') return state;
      const nextExpanded = !state.sidePanel.expanded;
      return {
        ...state,
        sidePanel: {
          kind: 'helper',
          expanded: nextExpanded,
          returnToSidecar: nextExpanded ? true : state.sidePanel.returnToSidecar,
        },
      };
    }

    case 'COLLAPSE_HELPER_EXPANDED': {
      const nextSidePanel = collapseExpandedHelper(state.sidePanel);
      return nextSidePanel === state.sidePanel ? state : { ...state, sidePanel: nextSidePanel };
    }

    case 'HANDOFF_TO_HELPER':
      return {
        ...state,
        modal: action.closeModal ? { kind: 'none' } : state.modal,
        sidePanel: openHelperSidePanel(state.sidePanel),
        lastSidePanelTab: 'helper',
        helper: {
          ...state.helper,
          mounted: true,
          handoff: action.handoff,
          resource: action.clearResource ? null : state.helper.resource,
        },
      };

    case 'APPLY_HELPER_DRAFT':
      // A cancelled replacement must keep both the original attachments and their destination.
      return { ...state, helper: { ...state.helper, resource: null, scope: action.scope } };

    case 'ASK_HELPER_RESOURCE':
      return {
        ...state,
        sidePanel: openHelperSidePanel(state.sidePanel),
        lastSidePanelTab: 'helper',
        helper: {
          ...state.helper,
          mounted: true,
          resource: action.resource,
        },
      };

    case 'CLEAR_HELPER_RESOURCE':
      // Picking even the same card again while a message is in flight creates a new attachment.
      return state.helper.resource === null ||
        (action.sentResource && state.helper.resource !== action.sentResource)
        ? state
        : { ...state, helper: { ...state.helper, resource: null } };

    case 'REQUEST_HELPER_SEARCH':
      return {
        ...state,
        modal: action.openNavDrawer ? { kind: 'navigation' } : state.modal,
        helper: { ...state.helper, searchRequest: state.helper.searchRequest + 1 },
      };

    case 'SELECT_STORY_CHAT': {
      const nextSidePanel = closeExpandedHelper(state.sidePanel);
      const closedHelper = state.sidePanel.kind === 'helper' && nextSidePanel.kind === 'closed';
      const nextOpenSeq = action.openTasks ? state.tasksOpenSeq + 1 : state.tasksOpenSeq;
      const nextModal: WorkspaceModal = action.openTasks
        ? {
            kind: 'tasks',
            inspectedRun: action.openTasks.inspectedRun ?? '',
            initialFilter: action.openTasks.filter,
            focusTask: action.openTasks.focusTask,
            openSeq: nextOpenSeq,
          }
        : { kind: 'none' };
      return {
        ...state,
        tasksOpenSeq: nextOpenSeq,
        modal: nextModal,
        search: state.search.open ? { open: false } : state.search,
        sidePanel: nextSidePanel,
        helper: closedHelper
          ? { ...state.helper, scope: null, resource: null }
          : { ...state.helper, resource: null },
        library: state.library.returnToChat
          ? { ...state.library, returnToChat: null }
          : state.library,
      };
    }

    case 'OPEN_CHAT_WORKSPACE':
      return {
        ...state,
        modal: { kind: 'none' },
        sidePanel: { kind: 'closed' },
        helper: { ...state.helper, scope: null, resource: null },
        library: state.library.returnToChat
          ? { ...state.library, returnToChat: null }
          : state.library,
      };

    case 'SHOW_LIBRARY': {
      const nextSidePanel = closeExpandedHelper(state.sidePanel);
      const closedHelper = state.sidePanel.kind === 'helper' && nextSidePanel.kind === 'closed';
      return {
        ...state,
        modal: { kind: 'none' },
        sidePanel: nextSidePanel,
        helper: {
          ...state.helper,
          scope: closedHelper ? null : state.helper.scope,
          resource: action.tab === 'prompts' ? state.helper.resource : null,
        },
        library: {
          ...state.library,
          tab: action.tab,
          returnToChat: null,
          illustrationChatFilter:
            action.tab === 'illustrations' ? (action.illustrationChatFilter ?? null) : null,
          listRequest: state.library.listRequest + 1,
        },
      };
    }

    case 'SET_LIBRARY_TAB':
      return {
        ...state,
        helper: action.tab === 'prompts' ? state.helper : { ...state.helper, resource: null },
        library: {
          ...state.library,
          tab: action.tab,
          returnToChat: null,
          ...(action.tab !== 'illustrations' ? { illustrationChatFilter: null } : {}),
        },
      };

    case 'CLEAR_ILLUSTRATION_CHAT_FILTER':
      return state.library.illustrationChatFilter === null
        ? state
        : {
            ...state,
            library: { ...state.library, illustrationChatFilter: null },
          };

    case 'OPEN_LIBRARY_CONTENT':
      return {
        ...state,
        modal: { kind: 'none' },
        sidePanel: collapseExpandedHelper(state.sidePanel),
        helper: action.tab === 'prompts' ? state.helper : { ...state.helper, resource: null },
        library: {
          ...state.library,
          tab: action.tab,
          openIntent: { kind: 'content', id: action.contentId },
          returnToChat: action.returnToChatId
            ? { chatId: action.returnToChatId, contentId: action.contentId }
            : null,
        },
      };

    case 'CLEAR_LIBRARY_RETURN_CHAT':
      return state.library.returnToChat === null
        ? state
        : {
            ...state,
            library: { ...state.library, returnToChat: null },
          };

    case 'OPEN_LIBRARY_PROMPT':
      return {
        ...state,
        modal: { kind: 'none' },
        sidePanel: collapseExpandedHelper(state.sidePanel),
        library: {
          ...state.library,
          tab: 'prompts',
          openIntent: action.presetId ? { kind: 'prompt', id: action.presetId } : null,
          returnToChat: null,
        },
      };

    case 'OPEN_NEW_NATIVE_WORK':
      return {
        ...state,
        modal: { kind: 'none' },
        sidePanel: collapseExpandedHelper(state.sidePanel),
        library: {
          ...state.library,
          tab: 'bot',
          openIntent: { kind: 'new-work' },
          returnToChat: null,
        },
      };

    case 'OPEN_RISU_IMPORT':
      return {
        ...state,
        modal: { kind: 'none' },
        sidePanel: collapseExpandedHelper(state.sidePanel),
        library: {
          ...state.library,
          tab: 'bot',
          openIntent: { kind: 'import-risu' },
          returnToChat: null,
        },
      };

    case 'CONSUME_LIBRARY_INTENT': {
      const current = state.library.openIntent;
      if (!current || current.kind !== action.kind) return state;
      if (action.id !== undefined && ('id' in current ? current.id !== action.id : true)) {
        return state;
      }
      return {
        ...state,
        library: { ...state.library, openIntent: null },
      };
    }

    case 'SET_LIBRARY_DIRTY':
      return state.library.dirty === action.dirty
        ? state
        : { ...state, library: { ...state.library, dirty: action.dirty } };

    case 'SET_LIBRARY_EDITOR_OPEN': {
      if (state.library.editorOpen === action.open) return state;
      return {
        ...state,
        library: {
          ...state.library,
          editorOpen: action.open,
          ...(!action.open ? { returnToChat: null } : {}),
        },
      };
    }

    case 'SET_RESOURCE_ANCHOR':
      return { ...state, resourceAnchor: action.anchor };

    case 'CONSUME_RESOURCE_ANCHOR':
      return state.resourceAnchor?.epoch === action.epoch
        ? { ...state, resourceAnchor: null }
        : state;

    case 'OPEN_CHAT_TOOL':
      return {
        ...state,
        chatTool: { scope: action.scope, kind: action.kind },
        mountedChatTools: {
          export: state.mountedChatTools.export || action.kind === 'export',
        },
      };

    case 'CLOSE_CHAT_TOOL':
      return state.chatTool === null ? state : { ...state, chatTool: null };

    case 'OPEN_SEARCH':
      return {
        ...state,
        search: {
          open: true,
          keyboardQuery: action.keyboardQuery,
          ...(action.bulkReplace ? { bulkReplace: action.bulkReplace } : {}),
        },
      };

    case 'CLOSE_SEARCH':
      return state.search.open ? { ...state, search: { open: false } } : state;

    case 'SET_PALETTE_OPEN':
      return state.paletteOpen === action.open ? state : { ...state, paletteOpen: action.open };

    case 'OPEN_GUIDE':
      return {
        ...state,
        // Closing model settings may just have restored the suspended new-chat form.
        modal: state.modal.kind === 'new' ? state.modal : { kind: 'none' },
        guide: { open: true, mounted: true },
      };

    case 'CLOSE_GUIDE':
      return state.guide.open ? { ...state, guide: { ...state.guide, open: false } } : state;

    case 'SET_MODULE_TO_USE':
      return { ...state, moduleToUse: action.module };

    case 'SET_IMPORT_BOT':
      return {
        ...state,
        modal: action.closeModal ? { kind: 'none' } : state.modal,
        importBot: action.bot,
      };

    case 'OPEN_REQUEST_DECISION':
      return { ...state, requestDecision: { scope: action.scope, kind: 'admission' } };

    case 'CLEAR_REQUEST_DECISION':
      return state.requestDecision === null ? state : { ...state, requestDecision: null };

    case 'SET_PENDING_NAVIGATION':
      return {
        ...state,
        modal: action.closeModal ? { kind: 'none' } : state.modal,
        pendingNavigation: {
          status: 'confirming',
          proceed: action.proceed,
          cancel: action.cancel,
          error: null,
        },
      };

    case 'START_PENDING_NAVIGATION_WORK':
      return state.pendingNavigation.status === 'idle'
        ? state
        : {
            ...state,
            pendingNavigation: {
              status: 'working',
              proceed: state.pendingNavigation.proceed,
              cancel: state.pendingNavigation.cancel,
            },
          };

    case 'FAIL_PENDING_NAVIGATION':
      return state.pendingNavigation.status === 'idle'
        ? state
        : {
            ...state,
            pendingNavigation: {
              status: 'confirming',
              proceed: state.pendingNavigation.proceed,
              cancel: state.pendingNavigation.cancel,
              error: action.error,
            },
          };

    case 'CANCEL_PENDING_NAVIGATION':
      return state.pendingNavigation.status === 'idle'
        ? state
        : { ...state, pendingNavigation: { status: 'idle' } };

    case 'RESOLVE_PENDING_NAVIGATION':
      return {
        ...state,
        pendingNavigation: { status: 'idle' },
        library: state.library.dirty ? { ...state.library, dirty: false } : state.library,
      };

    case 'SET_PENDING_NOTIFICATION':
      return { ...state, pendingNotification: action.intent };

    case 'SET_SIDEBAR_OVERRIDE': {
      const panelExpanded = action.panelExpanded ?? state.sidebarOverride.panelExpanded;
      const editorExpanded = action.editorExpanded ?? state.sidebarOverride.editorExpanded;
      if (
        panelExpanded === state.sidebarOverride.panelExpanded &&
        editorExpanded === state.sidebarOverride.editorExpanded
      )
        return state;
      return { ...state, sidebarOverride: { panelExpanded, editorExpanded } };
    }
  }
}
