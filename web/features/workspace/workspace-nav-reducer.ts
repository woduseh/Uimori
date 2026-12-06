import type { BulkReplacePrefill } from '../../../core/bulk-replace.js';
import type { EditorFocus } from '../../../core/editor-focus.js';
import type { HelperResourceRef, HelperScope, HelperSelection } from '../../../core/helper.js';
import type { Content } from '../../../core/product.js';
import type { NotificationIntent } from '../../../core/push.js';
import type { Section as ChatSettingsSection } from '../story/ChatSettingsPanel.js';
import type { OutlineHelperRequest } from '../helper/outline-helper.js';
import type { ResourceAnchor } from '../library/resource-anchor.js';
import type { captureActiveEditorContext } from '../library/active-editor-bridge.js';
import type { SidePanelTab, WorkspacePanelState } from '../../ui/side-panel.js';

export type HelperHandoff =
  | ({ kind: 'outline'; epoch: number } & OutlineHelperRequest)
  | {
      kind: 'draft';
      epoch: number;
      key: string;
      text: string;
      scope: HelperScope;
      conversationId?: string;
    }
  | ({
      kind: 'selection';
      epoch: number;
      key: string;
      scope: Extract<HelperScope, { kind: 'chat' }>;
      conversationId?: string;
    } & HelperSelection)
  | {
      kind: 'editor';
      snapshot: NonNullable<ReturnType<typeof captureActiveEditorContext>>;
      epoch: number;
      key: string;
      scope: HelperScope;
      conversationId?: string;
      focus: EditorFocus;
    };

export type ChatToolKind = 'lore' | 'compact' | 'export' | 'preview' | 'handover';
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

export type WorkspaceModal =
  | { kind: 'none' }
  | { kind: 'navigation' }
  | NewStoryModal
  | { kind: 'story'; section?: ChatSettingsSection }
  | { kind: 'tasks'; inspectedRun: string }
  | {
      kind: 'settings';
      tab?: string;
      themeTarget?: BotThemeTarget;
      returnToNew: NewStoryModal | null;
    }
  | { kind: 'reading' }
  | { kind: 'outline'; returnToSidecar: boolean }
  | { kind: 'model' }
  | { kind: 'illustration-preset' };

export type SidePanelState =
  | { kind: 'closed' }
  | { kind: 'helper'; expanded: boolean; returnToSidecar: boolean }
  | { kind: 'directing' }
  | { kind: 'options' }
  | { kind: 'outline' };

export type SearchModalState =
  | { open: false }
  | { open: true; keyboardQuery: string | null; bulkReplace?: BulkReplacePrefill };

export type PendingNavigationState =
  | { status: 'idle' }
  | { status: 'confirming'; proceed: () => void; error: string | null }
  | { status: 'working'; proceed: () => void };

export type LibraryOpenIntent =
  | { kind: 'content'; id: string }
  | { kind: 'prompt'; id: string }
  | null;

export type LibraryNavState = {
  tab: LibraryTab;
  listRequest: number;
  openIntent: LibraryOpenIntent;
  illustrationChatFilter: string | null;
  dirty: boolean;
  editorOpen: boolean;
};

export type HelperNavState = {
  mounted: boolean;
  scope: HelperScope | null;
  resource: HelperResourceRef | null;
  handoff: HelperHandoff | undefined;
  navigation: {
    conversationId: string;
    taskId: string;
    sequence: number;
    epoch: number;
  } | null;
  searchRequest: number;
};

export type WorkspaceNavState = {
  modal: WorkspaceModal;
  newKeySeq: number;
  sidePanel: SidePanelState;
  lastSidePanelTab: SidePanelTab;
  helper: HelperNavState;
  library: LibraryNavState;
  resourceAnchor: ResourceAnchor | null;
  chatTool: { scope: string; kind: ChatToolKind } | null;
  mountedChatTools: {
    context: boolean;
    export: boolean;
    handover: boolean;
  };
  outline: {
    target: { nodeId: string; epoch: number } | null;
    mountedChatId: string | null;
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
  | { type: 'OPEN_CHAT_SETTINGS'; section?: ChatSettingsSection }
  | { type: 'OPEN_MODEL_PICKER' }
  | { type: 'OPEN_ILLUSTRATION_PRESET_PICKER' }
  | { type: 'OPEN_TASKS'; inspectedRun: string }
  | { type: 'SET_INSPECTED_RUN'; inspectedRun: string }
  | { type: 'OPEN_READING_SETTINGS' }
  | {
      type: 'OPEN_SETTINGS';
      tab?: string;
      themeTarget?: BotThemeTarget;
      fromNewStory?: boolean;
    }
  | { type: 'CLOSE_SETTINGS' }
  | { type: 'OPEN_OUTLINE_WORKSPACE'; nodeId?: string; epoch?: number }
  | { type: 'CLOSE_OUTLINE_WORKSPACE'; restoreSidecar: boolean }
  | { type: 'PROMOTE_OUTLINE_SIDECAR'; openWorkspace: boolean }
  | { type: 'SYNC_OUTLINE_CHAT'; chatId: string | null }
  | { type: 'SHOW_SIDE_PANEL'; tab: SidePanelTab }
  | { type: 'CLOSE_SIDE_PANEL'; only?: SidePanelTab }
  | { type: 'OPEN_HELPER_WORKSPACE' }
  | { type: 'TOGGLE_HELPER_EXPANDED' }
  | { type: 'COLLAPSE_HELPER_EXPANDED' }
  | { type: 'OPEN_RECENT_HELPER'; conversationId: string; taskId: string; epoch: number }
  | {
      type: 'HANDOFF_TO_HELPER';
      handoff: HelperHandoff;
      clearResource?: boolean;
      scopeOverride?: HelperScope;
      closeModal?: boolean;
    }
  | { type: 'ASK_HELPER_RESOURCE'; resource: HelperResourceRef }
  | { type: 'CLEAR_HELPER_RESOURCE' }
  | { type: 'SET_HELPER_SCOPE'; scope: HelperScope | null }
  | { type: 'REQUEST_HELPER_SEARCH'; openNavDrawer?: boolean }
  | { type: 'SELECT_STORY_CHAT' }
  | { type: 'OPEN_CHAT_WORKSPACE' }
  | { type: 'SHOW_LIBRARY'; tab: LibraryTab; illustrationChatFilter?: string | null }
  | { type: 'SET_LIBRARY_TAB'; tab: LibraryTab }
  | { type: 'CLEAR_ILLUSTRATION_CHAT_FILTER' }
  | { type: 'OPEN_LIBRARY_CONTENT'; tab: LibraryTab; contentId: string }
  | { type: 'OPEN_LIBRARY_PROMPT'; presetId: string | null }
  | { type: 'CONSUME_LIBRARY_INTENT'; kind: 'content' | 'prompt'; id?: string }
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
  | { type: 'SET_PENDING_NAVIGATION'; proceed: () => void; closeModal?: boolean }
  | { type: 'START_PENDING_NAVIGATION_WORK' }
  | { type: 'FAIL_PENDING_NAVIGATION'; error: string }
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
    sidePanel: helperOpen
      ? { kind: 'helper', expanded: helperExpanded, returnToSidecar: false }
      : { kind: 'closed' },
    lastSidePanelTab: 'helper',
    helper: {
      mounted: helperOpen,
      scope: null,
      resource: null,
      handoff: undefined,
      navigation: null,
      searchRequest: 0,
    },
    library: {
      tab: 'bot',
      listRequest: 0,
      openIntent: null,
      illustrationChatFilter: null,
      dirty: false,
      editorOpen: false,
    },
    resourceAnchor: null,
    chatTool: null,
    mountedChatTools: {
      context: false,
      export: false,
      handover: false,
    },
    outline: {
      target: null,
      mountedChatId: null,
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
      return { ...state, modal: { kind: 'story', section: action.section } };

    case 'OPEN_MODEL_PICKER':
      return { ...state, modal: { kind: 'model' } };

    case 'OPEN_ILLUSTRATION_PRESET_PICKER':
      return { ...state, modal: { kind: 'illustration-preset' } };

    case 'OPEN_TASKS':
      return { ...state, modal: { kind: 'tasks', inspectedRun: action.inspectedRun } };

    case 'SET_INSPECTED_RUN':
      return state.modal.kind === 'tasks'
        ? { ...state, modal: { kind: 'tasks', inspectedRun: action.inspectedRun } }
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
          themeTarget: action.themeTarget,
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

    case 'OPEN_OUTLINE_WORKSPACE': {
      const returnToSidecar = state.sidePanel.kind === 'outline';
      return {
        ...state,
        sidePanel: returnToSidecar ? { kind: 'closed' } : state.sidePanel,
        modal: { kind: 'outline', returnToSidecar },
        outline:
          action.nodeId !== undefined
            ? {
                ...state.outline,
                target: { nodeId: action.nodeId, epoch: action.epoch ?? Date.now() },
              }
            : state.outline,
      };
    }

    case 'CLOSE_OUTLINE_WORKSPACE': {
      const restore =
        state.modal.kind === 'outline' && state.modal.returnToSidecar && action.restoreSidecar;
      return {
        ...state,
        modal: { kind: 'none' },
        sidePanel: restore ? { kind: 'outline' } : state.sidePanel,
        lastSidePanelTab: restore ? 'outline' : state.lastSidePanelTab,
        helper:
          restore && state.sidePanel.kind === 'helper'
            ? { ...state.helper, scope: null }
            : state.helper,
      };
    }

    case 'PROMOTE_OUTLINE_SIDECAR':
      if (state.sidePanel.kind !== 'outline') return state;
      return {
        ...state,
        sidePanel: { kind: 'closed' },
        modal:
          action.openWorkspace && state.modal.kind === 'none'
            ? { kind: 'outline', returnToSidecar: false }
            : state.modal,
      };

    case 'SYNC_OUTLINE_CHAT':
      return state.outline.mountedChatId === action.chatId
        ? state
        : { ...state, outline: { ...state.outline, mountedChatId: action.chatId } };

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

    case 'OPEN_RECENT_HELPER':
      return {
        ...state,
        modal: { kind: 'none' },
        sidePanel: { kind: 'helper', expanded: true, returnToSidecar: false },
        lastSidePanelTab: 'helper',
        helper: {
          ...state.helper,
          mounted: true,
          navigation: {
            conversationId: action.conversationId,
            taskId: action.taskId,
            sequence: (state.helper.navigation?.sequence ?? 0) + 1,
            epoch: action.epoch,
          },
        },
      };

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
          scope: action.scopeOverride !== undefined ? action.scopeOverride : state.helper.scope,
        },
      };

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
      return state.helper.resource === null
        ? state
        : { ...state, helper: { ...state.helper, resource: null } };

    case 'SET_HELPER_SCOPE':
      return JSON.stringify(state.helper.scope) === JSON.stringify(action.scope)
        ? state
        : { ...state, helper: { ...state.helper, scope: action.scope } };

    case 'REQUEST_HELPER_SEARCH':
      return {
        ...state,
        modal: action.openNavDrawer ? { kind: 'navigation' } : state.modal,
        helper: { ...state.helper, searchRequest: state.helper.searchRequest + 1 },
      };

    case 'SELECT_STORY_CHAT': {
      const nextSidePanel = closeExpandedHelper(state.sidePanel);
      const closedHelper = state.sidePanel.kind === 'helper' && nextSidePanel.kind === 'closed';
      return {
        ...state,
        modal: { kind: 'none' },
        sidePanel: nextSidePanel,
        helper: closedHelper
          ? { ...state.helper, scope: null, resource: null }
          : { ...state.helper, resource: null },
      };
    }

    case 'OPEN_CHAT_WORKSPACE':
      return {
        ...state,
        modal: { kind: 'none' },
        sidePanel: { kind: 'closed' },
        helper: { ...state.helper, scope: null, resource: null },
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
        sidePanel: collapseExpandedHelper(state.sidePanel),
        helper: action.tab === 'prompts' ? state.helper : { ...state.helper, resource: null },
        library: {
          ...state.library,
          tab: action.tab,
          openIntent: { kind: 'content', id: action.contentId },
        },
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
        },
      };

    case 'CONSUME_LIBRARY_INTENT': {
      const current = state.library.openIntent;
      if (!current || current.kind !== action.kind) return state;
      if (action.id !== undefined && current.id !== action.id) return state;
      return {
        ...state,
        library: { ...state.library, openIntent: null },
      };
    }

    case 'SET_LIBRARY_DIRTY':
      return state.library.dirty === action.dirty
        ? state
        : { ...state, library: { ...state.library, dirty: action.dirty } };

    case 'SET_LIBRARY_EDITOR_OPEN':
      return state.library.editorOpen === action.open
        ? state
        : { ...state, library: { ...state.library, editorOpen: action.open } };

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
          context:
            state.mountedChatTools.context || action.kind === 'lore' || action.kind === 'compact',
          export: state.mountedChatTools.export || action.kind === 'export',
          handover: state.mountedChatTools.handover || action.kind === 'handover',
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
        modal: { kind: 'none' },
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
        pendingNavigation: { status: 'confirming', proceed: action.proceed, error: null },
      };

    case 'START_PENDING_NAVIGATION_WORK':
      return state.pendingNavigation.status === 'idle'
        ? state
        : {
            ...state,
            pendingNavigation: { status: 'working', proceed: state.pendingNavigation.proceed },
          };

    case 'FAIL_PENDING_NAVIGATION':
      return state.pendingNavigation.status === 'idle'
        ? state
        : {
            ...state,
            pendingNavigation: {
              status: 'confirming',
              proceed: state.pendingNavigation.proceed,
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
