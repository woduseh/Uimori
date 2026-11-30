import { helperEndpoints } from '#contracts';
import { Maximize2, Minimize2, X } from 'lucide-react';
import {
  memo,
  type ReactNode,
  useCallback,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
} from 'react';
import { REQUEST_TEXT_MAX_CHARS } from '../core/content-limits.js';
import { editorFocusKey } from '../core/editor-focus.js';
import type {
  HelperConversation,
  HelperScope,
  HelperSelection,
  HelperTaskResultsView,
} from '../core/helper.js';
import {
  captureActiveEditorContext,
  editorContextChanged,
  getActiveEditorContext,
} from './active-editor-bridge.js';
import { ApiError, api, callEndpoint } from './api.js';
import { toUiMessage } from './api-errors.js';
import { editorHelperSuggestions } from './editor-helper.js';
import { HelperComposerSection } from './features/helper/HelperComposerSection.js';
import { HelperMessageStream } from './features/helper/HelperMessageStream.js';
import { HelperSettingsDialogs } from './features/helper/HelperSettingsDialogs.js';
import {
  createInitialHelperPanelState,
  EMPTY_GRANTS,
  EMPTY_MENTION_REFS,
  getScopeState,
  HELPER_SELECTION_DEFAULT_REQUEST,
  type HelperOutbox,
  helperPanelReducer,
  parseHelperOutbox,
  readStoredOutline,
  readStoredSelection,
} from './features/helper/helper-panel-reducer.js';
import { isHelperTaskActive } from './features/helper/helper-task-view.js';
import { useHelperMentions } from './features/helper/useHelperMentions.js';
import { usePresentation } from './features/workspace/PresentationContext.js';
import { useStoryContext } from './features/workspace/StoryContext.js';
import { MobileNavigationButton } from './features/workspace/WorkspaceNavigation.js';
import {
  useWorkspaceActions,
  useWorkspaceNavState,
} from './features/workspace/WorkspaceNavContext.js';
import type { HelperHandoff } from './features/workspace/workspace-nav-reducer.js';
import { formatNumber } from './format.js';
import { useHelperActivity } from './HelperActivity.js';
import {
  declinedHelperConfirmations,
  type HelperConfirmationGrant,
  type HelperConfirmationTarget,
} from './HelperConfirmations.js';
import { HelperSessionBar } from './HelperSessionBar.js';
import { helperActivitySummary } from './helper-activity.js';
import {
  clearHelperAttachmentsIf,
  helperAttachmentDraftMatches,
  useHelperAttachmentDraft,
} from './helper-attachment-draft.js';
import {
  clearHelperOutboxIf,
  loadHelperOutbox,
  readHelperDraftStorage,
  saveHelperOutbox,
  writeHelperDraftStorage,
} from './helper-recovery.js';
import { IconButton } from './IconButton.js';
import { OUTLINE_REFRESH_EVENT } from './outline-helper.js';
import { readPresentationChoice, writePresentationSetting } from './presentation-settings.js';
import { sidePanelTabsShown } from './SidePanelTabs.js';
import { useShortcut, useShortcutLabel } from './shortcuts.js';
import { storageKeys } from './storage-keys.js';
import { modelLabel } from './storyLabels.js';
import { TransientNotice } from './TransientNotice.js';
import { UiError } from './ui-error.js';
import { useBottomFollow } from './useBottomFollow.js';
import { type HelperTaskView, useHelperConversation } from './useHelperConversation.js';
import { useHelperSessions } from './useHelperSessions.js';
import { usePromptWorkspace } from './usePromptWorkspace.js';
import { useHistoryLayer } from './useSettingsHistory.js';
import './helper.css';
import './settings-layout.css';

export type { HelperHandoff };

type Props = {
  open: boolean;
  tabs?: (close: () => void) => ReactNode;
};

export const HelperPanel = memo(function HelperPanel({ open, tabs }: Props) {
  const { enterSend, responseDisplay } = usePresentation();
  const story = useStoryContext();
  const { s } = story;
  const nav = useWorkspaceNavState();
  const actions = useWorkspaceActions();

  const rememberHelperScope = useCallback(
    (next: HelperScope) => actions.dispatch({ type: 'SET_HELPER_SCOPE', scope: next }),
    [actions]
  );
  const clearHelperResource = useCallback(
    () => actions.dispatch({ type: 'CLEAR_HELPER_RESOURCE' }),
    [actions]
  );

  const panelScope = nav.helperPanelScope;
  const expanded = nav.helperWorkspaceOpen;
  const modal = nav.panelModal;
  const returnToSidecar = nav.helperReturnToSidecar;
  const navigationHost =
    expanded && (nav.state.modal.kind === 'navigation' || !nav.sidebarHidden)
      ? nav.helperNavigationHost
      : null;
  const ready = expanded || s.destination !== 'story' || !s.selected || !!s.detail;
  const resource =
    s.destination === 'library' && nav.state.library.tab === 'prompts'
      ? nav.state.helper.resource
      : null;
  const returnLabel =
    s.destination === 'story'
      ? s.detail?.chat.title
      : nav.state.library.tab === 'prompts'
        ? '프롬프트'
        : '서재';
  const handoff = nav.state.helper.handoff;
  const handoffEpoch = actions.helperHandoffEpoch;
  const navigation = nav.state.helper.navigation;
  const outlineWorkspace = nav.state.modal.kind === 'outline';
  const library = s.library;
  const currentChat = s.detail?.chat;
  const modelRevision = s.promptWorkspace?.revision ?? 0;

  const [state, dispatch] = useReducer(
    helperPanelReducer,
    undefined,
    createInitialHelperPanelState
  );
  const stateRef = useRef(state);
  stateRef.current = state;

  const sessions = useHelperSessions(open && ready, panelScope, expanded, handoffEpoch);
  const scopeKey = sessions.currentId ?? '';
  const currentScope = useRef(scopeKey);
  currentScope.current = scopeKey;
  const data = useHelperConversation(open && ready, sessions.currentId);
  const conversation = data.current?.conversation ?? null;

  const navigatedTask = useRef<number | null>(null);
  const readHandoffEpoch = useEffectEvent(() => handoffEpoch.current);
  useEffect(() => {
    if (
      !open ||
      !navigation ||
      navigation.epoch !== readHandoffEpoch() ||
      navigatedTask.current === navigation.sequence
    )
      return;
    const match = sessions.sessions.find((session) => session.id === navigation.conversationId);
    if (!match) return;
    navigatedTask.current = navigation.sequence;
    sessions.select(match);
    dispatch({ type: 'SET_TASK_ACTIVITY_OPEN', taskId: navigation.taskId, open: true });
  }, [navigation, open, sessions.sessions, sessions.select]);

  useEffect(() => {
    dispatch({ type: 'SYNC_PANEL_CONTEXT', open, scopeKey });
  }, [open, scopeKey]);

  const currentActivitySequence = sessions.sessions.find(
    (session) => session.id === sessions.currentId
  )?.latestActivityEventSeq;
  useEffect(() => {
    if (
      !open ||
      data.loading ||
      currentActivitySequence === undefined ||
      conversation?.id !== sessions.currentId ||
      !sessions.currentId
    )
      return;
    const id = sessions.currentId;
    const acknowledgeVisible = () => {
      if (!document.hidden) sessions.acknowledge([id]);
    };
    acknowledgeVisible();
    document.addEventListener('visibilitychange', acknowledgeVisible);
    return () => document.removeEventListener('visibilitychange', acknowledgeVisible);
  }, [
    open,
    data.loading,
    conversation?.id,
    sessions.currentId,
    currentActivitySequence,
    sessions.acknowledge,
  ]);

  const scope = conversation?.scope ?? panelScope;
  const selectedScope = conversation?.scope;
  useEffect(() => {
    if (selectedScope) rememberHelperScope(selectedScope);
  }, [selectedScope, rememberHelperScope]);

  const messages = useMemo(
    () =>
      (data.current?.messages ?? [])
        .filter((message) => !message.latestTaskId || message.latestTaskId === message.taskId)
        .sort((a, b) =>
          a.requestOrder === undefined || b.requestOrder === undefined
            ? 0
            : a.requestOrder - b.requestOrder ||
              (a.role === b.role ? 0 : a.role === 'user' ? -1 : 1)
        ),
    [data.current?.messages]
  );
  const tasks = data.current?.tasks ?? [];
  const taskMap = useMemo(() => new Map(tasks.map((task) => [task.id, task])), [tasks]);
  const answered = useMemo(
    () =>
      new Set(
        (data.current?.messages ?? [])
          .filter((message) => message.role === 'assistant')
          .map((message) => message.taskId)
      ),
    [data.current?.messages]
  );
  const latestTaskId = messages.findLast((message) => taskMap.has(message.taskId))?.taskId;
  const reportUsage = useCallback(
    (taskId: string, usage: HelperTaskResultsView['usage']) =>
      dispatch({ type: 'SET_LATEST_USAGE', taskId, usage }),
    []
  );
  const shownUsage =
    state.latestUsage && state.latestUsage.taskId === latestTaskId ? state.latestUsage.usage : null;
  const running = tasks.find((task) => task.status === 'running');
  const queuedTasks = tasks.filter((task) => task.status === 'queued');

  const scopeState = getScopeState(state, scopeKey);
  const grantList = scopeState.grants ?? EMPTY_GRANTS;
  const mentionRefs = scopeState.mentionRefs ?? EMPTY_MENTION_REFS;
  const hydrated = Boolean(scopeState.hydrated);
  const unpersisted = Boolean(scopeState.unpersisted);
  const recoveryReadFailed = Boolean(scopeState.recoveryReadFailed);
  const outbox = scopeState.outbox ?? null;
  const busy = Boolean(scopeState.busy);
  const modelRequired = Boolean(scopeState.modelRequired);

  const [liveActivityOpen, setLiveActivityOpen] = useState(
    () =>
      readPresentationChoice(storageKeys.helperLiveActivity, ['closed', 'open'], 'closed') ===
      'open'
  );
  const toggleLiveActivity = () => {
    const next = !liveActivityOpen;
    setLiveActivityOpen(next);
    writePresentationSetting(storageKeys.helperLiveActivity, next ? 'open' : 'closed');
  };

  const compact = modal && !expanded;
  const docked = !modal && !expanded;

  const panel = useRef<HTMLElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const inputFocusPending = useRef(false);
  const scroll = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const positions = useRef(new Map<string, { top: number; following: boolean }>());
  const bottom = useBottomFollow(scroll, content, open, true);
  const following = bottom.following;
  const displayedScope = useRef('');
  const prepend = useRef<{ scope: string; height: number; top: number } | null>(null);
  const locks = useRef(new Set<string>());
  const appliedHandoff = useRef<string | null>(null);
  const pendingAttachmentRevisions = useRef(new Map<string, number>());

  const closePanel = useHistoryLayer({
    active: open && !docked,
    stateKey: 'uimoriHelper',
    onClose: actions.closeHelper,
  });

  const editDraft = useCallback(
    (text: string) => {
      if (!scopeKey) return;
      writeHelperDraftStorage('input', scopeKey, text);
      dispatch({ type: 'SET_DRAFT', scopeKey, text });
    },
    [scopeKey]
  );

  const draft = scopeState.draft ?? readHelperDraftStorage('input', scopeKey) ?? '';

  const mentions = useHelperMentions({
    open,
    scopeKey,
    conversationId: conversation?.id ?? null,
    draft,
    input,
    editDraft,
    onAddReference: (ref, maxRefs) => dispatch({ type: 'ADD_MENTION_REF', scopeKey, ref, maxRefs }),
  });

  const contextualOpen = useRef<{ kind: HelperScope['kind']; chatId?: string } | null>(null);
  const wasOpen = useRef(false);
  useEffect(() => {
    if (open && !wasOpen.current && !expanded)
      contextualOpen.current =
        panelScope.kind === 'chat'
          ? { kind: 'chat', chatId: panelScope.chatId }
          : { kind: 'library' };
    if (!open) contextualOpen.current = null;
    wasOpen.current = open;
    const origin = contextualOpen.current;
    if (
      !origin ||
      expanded ||
      !scopeKey ||
      !conversation ||
      conversation.scope.kind !== origin.kind ||
      (conversation.scope.kind === 'chat' && conversation.scope.chatId !== origin.chatId)
    )
      return;
    contextualOpen.current = null;
    try {
      const snapshot = captureActiveEditorContext();
      dispatch({
        type: 'SET_FROZEN_CONTEXT',
        scopeKey,
        editor: snapshot,
        ...(snapshot && !resource ? { resource: null } : {}),
      });
    } catch (cause) {
      dispatch({
        type: 'SET_ERROR',
        scopeKey,
        error: toUiMessage(cause, '편집 초안을 확인하지 못했어요.'),
      });
    }
  }, [open, expanded, resource, panelScope, scopeKey, conversation]);

  const wasExpanded = useRef(false);
  const hasFrozenEditor = Boolean(scopeState.hasFrozenEditor);
  useEffect(() => {
    if (expanded && !wasExpanded.current && scopeKey && conversation) {
      try {
        if (hasFrozenEditor && !returnToSidecar) {
          wasExpanded.current = true;
          return;
        }
        const sameScope =
          returnToSidecar && JSON.stringify(conversation.scope) === JSON.stringify(panelScope);
        const snapshot = sameScope ? captureActiveEditorContext() : null;
        dispatch({
          type: 'SET_FROZEN_CONTEXT',
          scopeKey,
          editor: snapshot,
          resource: sameScope ? (resource ?? null) : null,
        });
      } catch (cause) {
        dispatch({
          type: 'SET_ERROR',
          scopeKey,
          error: toUiMessage(cause, '편집 초안을 확인하지 못했어요.'),
        });
      }
    }
    if (!expanded) wasExpanded.current = false;
    else if (scopeKey && conversation) {
      if (wasExpanded.current && !hasFrozenEditor) {
        dispatch({ type: 'SET_FROZEN_CONTEXT', scopeKey, editor: null, resource: null });
      }
      wasExpanded.current = true;
    }
  }, [expanded, returnToSidecar, resource, panelScope, scopeKey, conversation, hasFrozenEditor]);

  const contextualEditor = !expanded && JSON.stringify(scope) === JSON.stringify(panelScope);
  const displayEditor = contextualEditor ? state.editor : (scopeState.frozenEditor ?? null);
  const currentResource = contextualEditor ? resource : (scopeState.frozenResource ?? null);
  const editorFocus = currentResource ? undefined : displayEditor?.focus;
  const editorFocusId = editorFocusKey(editorFocus);
  const shownFocus =
    editorFocus && scopeState.detachedFocus !== editorFocusId ? editorFocus : undefined;
  const editorUnsaved =
    !currentResource && !!state.editor && displayEditor === state.editor && state.editor.dirty;
  const editorSuggestions =
    shownFocus && scopeState.editorAsk === editorFocusId && !draft.trim()
      ? editorHelperSuggestions(shownFocus)
      : [];

  const helperWorkspace = usePromptWorkspace();
  const modelRef =
    state.savedModel && state.savedModel.revision > (helperWorkspace.workspace?.revision ?? -1)
      ? state.savedModel
      : helperWorkspace.workspace?.helperModel;
  const attachmentModelPreset = library?.models.find((model) => model.id === modelRef?.id);
  const attachmentConnection = library?.connections.find(
    (connection) => connection.id === attachmentModelPreset?.connectionId
  );
  const attachments = useHelperAttachmentDraft(
    scopeKey,
    attachmentModelPreset && attachmentConnection
      ? { protocol: attachmentConnection.protocol, modelId: attachmentModelPreset.modelId }
      : null
  );

  const selection =
    scopeState.selection === undefined ? readStoredSelection(scopeKey) : scopeState.selection;
  const selectedOutline =
    scopeState.outline === undefined ? readStoredOutline(scopeKey) : scopeState.outline;
  const recoveryError = recoveryReadFailed ? '도우미 이전 요청 기록을 불러오지 못했어요.' : null;
  const error =
    recoveryError ?? scopeState.error ?? data.error ?? sessions.error ?? attachments.error;
  const persona =
    scopeState.persona ??
    (conversation
      ? { text: conversation.persona, revision: conversation.revision }
      : { text: '', revision: 0 });
  const pending = tasks.filter(isHelperTaskActive);
  const summarized = pending.find((task) => task.status === 'running') ?? pending[0];
  const liveActivity = useHelperActivity(summarized?.id, summarized?.status, open);
  const activityLabel =
    liveActivity.error || !liveActivity.data || !summarized
      ? undefined
      : helperActivitySummary({ ...liveActivity.data, status: summarized.status });

  const [recoveryAttempt, setRecoveryAttempt] = useState(0);
  const retryRecoveryRead = useCallback(() => setRecoveryAttempt((value) => value + 1), []);
  // biome-ignore lint/correctness/useExhaustiveDependencies: recoveryAttempt retriggers outbox hydration on retry.
  useEffect(() => {
    if (!scopeKey) return;
    let disposed = false;
    const restore = async () => {
      let rawOutbox: string | null;
      try {
        rawOutbox = await loadHelperOutbox(scopeKey);
      } catch {
        if (!disposed) dispatch({ type: 'HYDRATE_OUTBOX_FAILED', scopeKey });
        return;
      }
      if (disposed) return;
      dispatch({
        type: 'HYDRATE_OUTBOX_SUCCESS',
        scopeKey,
        outbox: parseHelperOutbox(scopeKey, rawOutbox),
      });
    };
    void restore();
    return () => {
      disposed = true;
    };
  }, [scopeKey, recoveryAttempt]);

  const selectSession = sessions.select;
  const [handoffAttempt, setHandoffAttempt] = useState(0);
  const retryHandoff = useCallback(() => setHandoffAttempt((value) => value + 1), []);
  // biome-ignore lint/correctness/useExhaustiveDependencies: handoffAttempt retriggers handoff loading on explicit retry.
  useEffect(() => {
    const selected = handoff;
    if (!selected || appliedHandoff.current === selected.key) return;
    let disposed = false;
    const current = () => !disposed && handoffEpoch.current === selected.epoch;
    if (!current()) return;
    void (async () => {
      let owner: HelperConversation;
      try {
        owner = selected.conversationId
          ? await callEndpoint(helperEndpoints.readConversation, { id: selected.conversationId })
          : await callEndpoint(helperEndpoints.openConversation, { scope: selected.scope });
      } catch (cause) {
        if (!current()) return;
        if (
          (selected.kind !== 'selection' && selected.kind !== 'editor') ||
          !(cause instanceof ApiError) ||
          cause.status !== 404
        )
          throw cause;
        owner = await callEndpoint(helperEndpoints.openConversation, { scope: selected.scope });
      }
      if (!current()) return;
      if (JSON.stringify(owner.scope) !== JSON.stringify(selected.scope))
        throw new UiError(
          selected.kind === 'selection'
            ? '선택한 원문과 도우미 대화의 채팅이 달라요.'
            : '플롯과 도우미 대화의 채팅이 달라요.'
        );
      if (!current()) return;
      appliedHandoff.current = selected.key;
      if (selected.kind === 'outline' && selected.target) {
        dispatch({ type: 'SET_SELECTION', scopeKey: owner.id, selection: null });
        writeHelperDraftStorage('selection', owner.id, null);
        const value = { target: selected.target, title: selected.title, request: selected.text };
        dispatch({ type: 'SET_OUTLINE', scopeKey: owner.id, outline: value });
        writeHelperDraftStorage('outline', owner.id, JSON.stringify(value));
      } else if (selected.kind === 'selection') {
        dispatch({ type: 'SET_OUTLINE', scopeKey: owner.id, outline: null });
        writeHelperDraftStorage('outline', owner.id, null);
        const value: HelperSelection = {
          sourceId: selected.sourceId,
          sourceHash: selected.sourceHash,
          text: selected.text,
        };
        dispatch({ type: 'SET_SELECTION', scopeKey: owner.id, selection: value });
        writeHelperDraftStorage('selection', owner.id, JSON.stringify(value));
      } else if (selected.kind === 'editor') {
        dispatch({
          type: 'SET_FROZEN_CONTEXT',
          scopeKey: owner.id,
          editor: selected.snapshot,
          resource: null,
        });
        const key = editorFocusKey(selected.focus);
        dispatch({ type: 'SET_EDITOR_ASK', scopeKey: owner.id, focusKey: key });
        dispatch({ type: 'DETACH_FOCUS', scopeKey: owner.id, focusKey: '' });
        dispatch({ type: 'REQUEST_COMPOSER_FOCUS' });
      }
      if (selected.kind !== 'editor' && (selected.kind !== 'outline' || selected.target)) {
        if (current()) {
          const previous =
            stateRef.current.scopes[owner.id]?.draft ??
            readHelperDraftStorage('input', owner.id) ??
            '';
          const text =
            selected.kind === 'selection' ? HELPER_SELECTION_DEFAULT_REQUEST : selected.text;
          const next = previous.trim()
            ? selected.kind === 'draft'
              ? `${previous}\n\n${text}`
              : previous
            : text;
          writeHelperDraftStorage('input', owner.id, next);
          dispatch({ type: 'SET_DRAFT', scopeKey: owner.id, text: next });
        }
      }
      selectSession(owner);
    })().catch((cause) => {
      if (current())
        dispatch({
          type: 'SET_ERROR',
          scopeKey: currentScope.current,
          error: toUiMessage(cause, '도우미 대화를 불러오지 못했어요.'),
        });
    });
    return () => {
      disposed = true;
    };
  }, [handoff, handoffEpoch, selectSession, handoffAttempt]);

  const taskStamp = tasks.map((task) => `${task.id}:${task.status}`).join('|');
  useEffect(() => {
    dispatchEvent(new CustomEvent(OUTLINE_REFRESH_EVENT, { detail: taskStamp }));
  }, [taskStamp]);

  useEffect(() => {
    const update = () => dispatch({ type: 'SET_EDITOR_CONTEXT', editor: getActiveEditorContext() });
    update();
    addEventListener(editorContextChanged, update);
    return () => removeEventListener(editorContextChanged, update);
  }, []);

  useEffect(() => {
    if (!open) return;
    const prior = document.activeElement as HTMLElement | null;
    inputFocusPending.current =
      Boolean(closeButton.current) && matchMedia('(hover: hover) and (pointer: fine)').matches;
    closeButton.current?.focus();
    return () => {
      inputFocusPending.current = false;
      if (prior?.isConnected && prior.checkVisibility() && !sidePanelTabsShown()) prior.focus();
    };
  }, [open]);

  useEffect(() => {
    if (!open || !compact) return;
    const background = [
      ...document.querySelectorAll<HTMLElement>(
        '.app-shell > .sidebar,.app-shell > .story-workspace'
      ),
    ];
    const original = background.map((node) => node.inert);
    background.forEach((node) => {
      node.inert = true;
    });
    return () =>
      background.forEach((node, index) => {
        node.inert = original[index];
      });
  }, [open, compact]);

  useLayoutEffect(() => {
    const node = scroll.current;
    if (!open || !node || !data.current) return;
    if (displayedScope.current !== scopeKey) {
      displayedScope.current = scopeKey;
      const saved = positions.current.get(scopeKey);
      if (saved && !saved.following) {
        following.current = false;
        bottom.place(saved.top);
      } else bottom.follow();
    } else if (prepend.current?.scope === scopeKey) {
      bottom.place(prepend.current.top + node.scrollHeight - prepend.current.height);
      prepend.current = null;
    } else if (following.current) bottom.follow();
    else bottom.place(positions.current.get(scopeKey)?.top ?? node.scrollTop);
  }, [open, scopeKey, data.current, following, bottom.follow, bottom.place]);

  async function send(saved?: HelperOutbox, withoutStorage = false): Promise<boolean> {
    if (
      !ready ||
      !hydrated ||
      (expanded && !hasFrozenEditor) ||
      locks.current.has(scopeKey) ||
      (!saved && (!conversation || (!draft.trim() && !attachments.hasAttachments))) ||
      (!saved && attachments.busy)
    )
      return false;
    if (!saved && outbox) return false;
    const text = saved?.text ?? draft;
    const owner = scopeKey;
    if (saved && (saved.scope !== owner || saved.targetConversationId !== conversation?.id))
      return false;
    const ownerState = getScopeState(stateRef.current, owner);
    const sameScope = JSON.stringify(scope) === JSON.stringify(panelScope);
    const targeted = sameScope ? currentResource : null;
    let captured: ReturnType<typeof captureActiveEditorContext> = null;
    if (!saved && !targeted) {
      try {
        captured = contextualEditor
          ? captureActiveEditorContext()
          : (ownerState.frozenEditor ?? null);
      } catch (cause) {
        dispatch({
          type: 'SET_ERROR',
          scopeKey: owner,
          error: toUiMessage(cause, '편집 초안을 확인하지 못했어요.'),
        });
        return false;
      }
      if (captured?.focus && ownerState.detachedFocus === editorFocusKey(captured.focus)) {
        const { focus: _detached, ...rest } = captured;
        captured = rest;
      }
    }
    locks.current.add(owner);
    dispatch({ type: 'SET_BUSY', scopeKey: owner, busy: true });
    dispatch({ type: 'SET_ERROR', scopeKey: owner, error: null });
    data.setError(null);
    let pendingRequest: HelperOutbox | undefined;
    try {
      if (text.length > REQUEST_TEXT_MAX_CHARS)
        throw new UiError(
          `요청은 ${formatNumber(Number(REQUEST_TEXT_MAX_CHARS))}자까지 보낼 수 있어요.`
        );
      if (((saved?.selection ?? selection)?.text.length ?? 0) > REQUEST_TEXT_MAX_CHARS)
        throw new UiError(
          `선택한 원문은 ${formatNumber(Number(REQUEST_TEXT_MAX_CHARS))}자까지 보낼 수 있어요.`
        );
      let request = saved;
      if (!request) {
        const { draftRevision, images, files } = await attachments.freeze();
        const requestKey = crypto.randomUUID();
        pendingAttachmentRevisions.current.set(requestKey, draftRevision);
        const currentOwnerState = getScopeState(stateRef.current, owner);
        const ownerRefs = currentOwnerState.mentionRefs ?? [];
        const ownerGrants = currentOwnerState.grants ?? [];
        request = {
          ...(images ? { images } : {}),
          ...(files ? { files } : {}),
          requestKey,
          text,
          scope: owner,
          targetConversationId: conversation!.id,
          ...(targeted
            ? {
                editor: {
                  kind: targeted.kind,
                  targetId: targeted.id,
                  revision: targeted.revision,
                  title: targeted.title,
                  source: 'saved' as const,
                },
              }
            : captured
              ? { editor: captured }
              : {}),
          ...(selection ? { selection } : {}),
          ...(selectedOutline ? { outline: selectedOutline.target } : {}),
          ...(ownerRefs.length > 0
            ? { references: ownerRefs.map(({ kind, id }) => ({ kind, id })) }
            : {}),
          ...(ownerGrants.length > 0
            ? { confirmations: ownerGrants.map((grant) => grant.id) }
            : {}),
        };
        const declined = latestTaskId ? declinedHelperConfirmations(latestTaskId) : [];
        if (declined.length) request.declinedConfirmations = declined;
      }
      dispatch({ type: 'PREPARE_SEND', scopeKey: owner, outbox: request });
      pendingRequest = request;
      if (!withoutStorage) {
        try {
          await saveHelperOutbox(owner, JSON.stringify(request));
          dispatch({ type: 'SET_UNPERSISTED', scopeKey: owner, unpersisted: false });
        } catch {
          dispatch({ type: 'SET_UNPERSISTED', scopeKey: owner, unpersisted: true });
          throw new UiError('요청을 임시 저장하지 못했어요.');
        }
      }
      const task = await api<HelperTaskView>(
        `/helper/conversations/${encodeURIComponent(request.targetConversationId)}/messages`,
        {
          requestKey: request.requestKey,
          ...(request.retryOf ? { retryOf: request.retryOf } : {}),
          ...(request.resume ? { resume: true } : {}),
          text: request.text,
          ...(request.editor ? { editor: request.editor } : {}),
          ...(request.selection ? { selection: request.selection } : {}),
          ...(request.outline ? { outline: request.outline } : {}),
          ...(request.references?.length ? { references: request.references } : {}),
          ...(request.images?.length ? { images: request.images } : {}),
          ...(request.files?.length ? { files: request.files } : {}),
          ...(request.confirmations?.length ? { confirmations: request.confirmations } : {}),
          ...(request.declinedConfirmations?.length && !request.retryOf
            ? { declinedConfirmations: request.declinedConfirmations }
            : {}),
        }
      );
      void clearHelperOutboxIf(owner, JSON.stringify(request)).catch(() => {});
      const draftRevision = pendingAttachmentRevisions.current.get(request.requestKey);
      pendingAttachmentRevisions.current.delete(request.requestKey);
      const sameDraft =
        draftRevision === undefined || helperAttachmentDraftMatches(owner, draftRevision);
      if (!request.retryOf && draftRevision !== undefined)
        clearHelperAttachmentsIf(owner, draftRevision);

      const postOwnerState = getScopeState(stateRef.current, owner);
      const currentStoredDraft = readHelperDraftStorage('input', owner) ?? '';
      const existingDraft = postOwnerState.draft ?? currentStoredDraft;
      if (!request.retryOf && sameDraft && existingDraft === text)
        writeHelperDraftStorage('input', owner, null);
      const currentStoredSelection = readStoredSelection(owner);
      const existingSelection =
        postOwnerState.selection === undefined ? currentStoredSelection : postOwnerState.selection;
      if (
        existingSelection &&
        JSON.stringify(existingSelection) === JSON.stringify(request.selection ?? null)
      )
        writeHelperDraftStorage('selection', owner, null);
      const currentStoredOutline = readStoredOutline(owner);
      const existingOutline =
        postOwnerState.outline === undefined ? currentStoredOutline : postOwnerState.outline;
      if (
        existingOutline &&
        JSON.stringify(existingOutline.target) === JSON.stringify(request.outline ?? null)
      )
        writeHelperDraftStorage('outline', owner, null);

      dispatch({
        type: 'SEND_ACCEPTED',
        scopeKey: owner,
        request,
        sentText: text,
        clearDraftIfSame: sameDraft,
        currentStoredDraft,
        currentStoredSelection,
        currentStoredOutline,
      });
      data.updateTask(task);
      if (currentScope.current === owner) following.current = true;
      if (conversation)
        void data.refresh(conversation).catch((cause) => {
          dispatch({
            type: 'SET_ERROR',
            scopeKey: owner,
            error: `요청은 접수됐지만 목록을 새로고침하지 못했어요: ${toUiMessage(cause)}`,
          });
        });
      return true;
    } catch (cause) {
      const clearOutbox =
        cause instanceof ApiError && cause.status < 500 && ![408, 429].includes(cause.status);
      if (clearOutbox && pendingRequest) {
        pendingAttachmentRevisions.current.delete(pendingRequest.requestKey);
        void clearHelperOutboxIf(owner, JSON.stringify(pendingRequest)).catch(() => {});
      }
      dispatch({
        type: 'SEND_FAILED',
        scopeKey: owner,
        clearOutbox,
        error: toUiMessage(cause, '요청을 보내지 못했어요.'),
        modelRequired: cause instanceof ApiError && cause.code === 'MODEL_REQUIRED',
      });
      return false;
    } finally {
      locks.current.delete(owner);
      dispatch({ type: 'SET_BUSY', scopeKey: owner, busy: false });
    }
  }

  async function cancel(task: HelperTaskView) {
    try {
      data.updateTask(
        await api<HelperTaskView>(`/helper/tasks/${encodeURIComponent(task.id)}/cancel`, {})
      );
      if (conversation) await data.refresh(conversation);
    } catch (cause) {
      dispatch({
        type: 'SET_ERROR',
        scopeKey,
        error: toUiMessage(cause, '작업을 취소하지 못했어요.'),
      });
    }
  }

  const stopShortcutLabel = useShortcutLabel('run.stop');
  useShortcut('run.stop', () => running && void cancel(running), {
    scope: panel,
    ready: () => !!running,
    confirmNotice: `${stopShortcutLabel} 키를 한 번 더 누르면 도우미 작업을 취소해요.`,
  });

  async function retry(
    task: HelperTaskView,
    text = messages.find((message) => message.taskId === task.id && message.role === 'user')
      ?.text ?? task.request,
    resume = false
  ) {
    if (!ready || !conversation || outbox || busy || locks.current.has(scopeKey)) return false;
    if (!resume && task.completedEffects?.count) {
      dispatch({
        type: 'SET_ERROR',
        scopeKey,
        error: '이미 저장된 변경이 있어요. 남은 작업을 새로 요청해 주세요.',
      });
      return false;
    }
    const request: HelperOutbox = {
      requestKey: crypto.randomUUID(),
      text,
      scope: scopeKey,
      targetConversationId: conversation.id,
      retryOf: task.id,
      ...(resume ? { resume: true as const } : {}),
    };
    return send(request);
  }

  function confirmHeld(grant: HelperConfirmationGrant) {
    if (!scopeKey) return;
    dispatch({ type: 'ADD_GRANT', scopeKey, grant });
    editDraft(draft.trim() ? `${draft}\n\n${grant.text}` : grant.text);
    input.current?.focus();
  }

  const nameTarget = (target: HelperConfirmationTarget) => {
    if (target.kind === 'chat')
      return target.id === currentChat?.id ? currentChat.title : '이 채팅';
    if (target.kind === 'scene') return '장면';
    const found =
      target.kind === 'prompt-preset'
        ? library?.promptPresets?.find((preset) => preset.id === target.id)
        : library?.contents.find((contentItem) => contentItem.id === target.id);
    return found?.title ?? target.id;
  };

  async function answerQuestion(choice: string) {
    if (!conversation || outbox || !hydrated) return;
    await send({
      requestKey: crypto.randomUUID(),
      text: choice,
      scope: scopeKey,
      targetConversationId: conversation.id,
      ...(latestTaskId ? { declinedConfirmations: declinedHelperConfirmations(latestTaskId) } : {}),
    });
  }

  const confirmedModel =
    state.savedModel && state.savedModel.revision > modelRevision ? state.savedModel : null;
  const savedModelPreset = library?.models.find((model) => model.id === confirmedModel?.id);
  const modelDescription = confirmedModel
    ? savedModelPreset
      ? modelLabel(savedModelPreset, library)
      : confirmedModel.id
        ? '선택한 도우미 모델: 확인 필요'
        : '선택 안 함'
    : story.helperDescription;
  const modelChip = (
    <button
      type="button"
      className="model-chip secondary helper-model-chip"
      aria-haspopup="dialog"
      aria-expanded={state.dialog.kind === 'model-picker'}
      aria-label={`현재 도우미 모델: ${modelDescription}`}
      title={'모든 도우미 대화의 다음 요청부터 적용해요.'}
      disabled={!library}
      onClick={() => dispatch({ type: 'OPEN_MODEL_PICKER' })}
    >
      <span>
        {confirmedModel ? (savedModelPreset?.title ?? modelDescription) : story.helperModelTitle}
      </span>
    </button>
  );

  const submitDisabled =
    !ready ||
    !hydrated ||
    busy ||
    data.loading ||
    attachments.busy ||
    !conversation ||
    (!draft.trim() && !attachments.hasAttachments && !outbox);
  const inputDisabled = !ready || !conversation;

  useEffect(() => {
    if (!open || inputDisabled || !inputFocusPending.current) return;
    inputFocusPending.current = false;
    if (document.activeElement === closeButton.current) input.current?.focus();
  }, [open, inputDisabled]);

  const focusedComposerRequest = useRef(0);
  useEffect(() => {
    if (
      !open ||
      inputDisabled ||
      state.composerFocusRequest === focusedComposerRequest.current ||
      !matchMedia('(hover: hover) and (pointer: fine)').matches
    )
      return;
    focusedComposerRequest.current = state.composerFocusRequest;
    input.current?.focus();
  }, [open, inputDisabled, state.composerFocusRequest]);

  const submitRequest = () => {
    if (outbox) dispatch({ type: 'OPEN_OUTBOX_DECISION', outbox });
    else void send();
  };

  return (
    <aside
      ref={panel}
      id="helper-panel"
      className={`helper-panel${expanded ? ' helper-expanded' : ''}${expanded && navigationHost ? ' helper-has-navigation' : ''}`}
      hidden={!open}
      role={expanded ? 'main' : compact ? 'dialog' : undefined}
      aria-modal={compact && open ? true : undefined}
      aria-label={expanded ? '도우미' : '도우미 패널'}
      onKeyDown={(event) => {
        if (event.target instanceof Element && event.target.closest('dialog[open]')) return;
        if (event.key === 'Escape' && !expanded) {
          event.preventDefault();
          closePanel();
        }
        if (event.key === 'Tab' && compact) {
          const nodes = [
            ...event.currentTarget.querySelectorAll<HTMLElement>(
              'button,input,textarea,select,summary'
            ),
          ].filter((node) => !node.matches(':disabled') && node.checkVisibility());
          const first = nodes[0];
          const last = nodes.at(-1);
          if (event.shiftKey && document.activeElement === first) {
            event.preventDefault();
            last?.focus();
          } else if (!event.shiftKey && document.activeElement === last) {
            event.preventDefault();
            first?.focus();
          }
        }
      }}
    >
      {tabs?.(() => closePanel())}
      <header className="helper-header">
        <MobileNavigationButton />
        <h2 className="sr-only">
          {expanded ? '도우미' : scope.kind === 'chat' ? '채팅 도우미' : '서재 도우미'}
        </h2>
        <HelperSessionBar
          navigationActions={actions.helperNavigationActions}
          searchRequest={nav.state.helper.searchRequest}
          open={open && ready}
          sessions={sessions.sessions}
          unread={sessions.unread}
          conversation={conversation}
          currentId={sessions.currentId}
          creating={sessions.creating || !ready}
          busy={!ready || busy || Boolean(outbox)}
          expanded={expanded}
          navigationHost={navigationHost}
          onSettings={() => dispatch({ type: 'OPEN_SETTINGS', scopeKey })}
          onSelect={(session) => {
            handoffEpoch.current++;
            if (expanded && session.id !== scopeKey) {
              dispatch({
                type: 'SET_FROZEN_CONTEXT',
                scopeKey: session.id,
                editor: null,
                resource: null,
                preserveExisting: true,
              });
            }
            sessions.select(session);
            actions.closeNavigationDrawer();
          }}
          onCreate={() => {
            handoffEpoch.current++;
            void sessions.create().then((session) => {
              if (expanded && session) {
                dispatch({
                  type: 'SET_FROZEN_CONTEXT',
                  scopeKey: session.id,
                  editor: null,
                  resource: null,
                });
              }
            });
          }}
          onAcknowledge={(ids) => void sessions.acknowledge(ids)}
          onUpdate={(value) => {
            sessions.update(value);
            if (value.id === sessions.currentId) data.updateConversation(value);
          }}
          onDelete={(id) => {
            handoffEpoch.current++;
            sessions.remove(id);
          }}
        />
        <IconButton
          label={expanded ? (returnLabel ?? '이전 화면으로') : '도우미 크게 보기'}
          icon={!expanded ? Maximize2 : returnToSidecar ? Minimize2 : X}
          onClick={() => {
            if (expanded && !returnToSidecar) closePanel();
            else actions.toggleHelperExpanded();
          }}
        />
        {!expanded && !tabs && (
          <IconButton
            ref={closeButton}
            icon={X}
            label={'도우미 닫기'}
            onClick={() => closePanel()}
          />
        )}
      </header>
      <HelperSettingsDialogs
        open={open}
        ready={ready}
        scopeKey={scopeKey}
        conversation={conversation}
        library={library}
        dialog={state.dialog}
        persona={persona}
        outbox={outbox}
        unpersisted={unpersisted}
        error={error}
        dispatch={dispatch}
        onConversationUpdated={data.updateConversation}
        onModelSettings={actions.openModelSettings}
        onSendOutbox={send}
      />
      <TransientNotice content={state.saveNotice} />
      {outlineWorkspace && (
        <div className="outline-helper-return">
          <button type="button" className="secondary" onClick={() => closePanel()}>
            {'플롯으로 돌아가기'}
          </button>
        </div>
      )}
      <HelperMessageStream
        open={open}
        ready={ready}
        scope={scope}
        conversation={conversation}
        currentChat={currentChat}
        messages={messages}
        taskMap={taskMap}
        answeredTaskIds={answered}
        latestTaskId={latestTaskId}
        summarizedTask={summarized}
        activityLabel={activityLabel}
        liveActivity={liveActivity}
        openTaskActivities={state.openTaskActivities}
        responseDisplay={responseDisplay}
        loading={data.loading}
        loadingError={data.error}
        hasOlderMessages={Boolean(data.current?.hasOlderMessages)}
        loadingEarlier={data.loadingEarlier}
        busy={busy}
        hasOutbox={Boolean(outbox)}
        hasPendingTasks={pending.length > 0}
        hydrated={hydrated}
        editorSuggestionCount={editorSuggestions.length}
        grantIds={grantList.map((grant) => grant.id)}
        draft={draft}
        scrollRef={scroll}
        contentRef={content}
        inputRef={input}
        onScroll={() => {
          const node = scroll.current;
          if (node && bottom.onScroll() && displayedScope.current === scopeKey)
            positions.current.set(scopeKey, { top: node.scrollTop, following: following.current });
        }}
        onLoadEarlier={() => {
          const node = scroll.current;
          if (node) {
            prepend.current = {
              scope: scopeKey,
              height: node.scrollHeight,
              top: node.scrollTop,
            };
            following.current = false;
          }
          void data.earlier('messages');
        }}
        onEditDraft={editDraft}
        onSetTaskActivityOpen={(taskId, nextOpen) =>
          dispatch({ type: 'SET_TASK_ACTIVITY_OPEN', taskId, open: nextOpen })
        }
        onCancelTask={cancel}
        onRetryTask={retry}
        onModelSettings={actions.openModelSettings}
        onOpenReference={actions.openHelperReference}
        onOpenTarget={actions.openHelperResult}
        onReportUsage={reportUsage}
        nameTarget={nameTarget}
        onConfirmGrant={confirmHeld}
        onAnswerQuestion={answerQuestion}
      />
      <HelperComposerSection
        open={open}
        ready={ready}
        compact={compact}
        enterSend={enterSend}
        scopeKey={scopeKey}
        scope={scope}
        panelScope={panelScope}
        conversation={conversation}
        conversationContext={data.current?.context}
        summarizedTask={summarized}
        pendingCount={pending.length}
        activityLabel={activityLabel}
        liveActivityOpen={liveActivityOpen}
        onToggleLiveActivity={toggleLiveActivity}
        liveActivity={liveActivity}
        runningTask={running}
        queuedTasks={queuedTasks}
        outbox={outbox}
        unpersisted={unpersisted}
        hydrated={hydrated}
        busy={busy}
        error={error}
        recoveryError={recoveryError}
        modelRequired={modelRequired}
        recoveryReadFailed={recoveryReadFailed}
        onModelSettings={actions.openModelSettings}
        onRetryRecovery={() => {
          retryRecoveryRead();
          retryHandoff();
        }}
        onDismissError={() => {
          dispatch({ type: 'SET_ERROR', scopeKey, error: null });
          data.setError(null);
          sessions.clearError();
          attachments.clearError();
        }}
        mentions={mentions}
        editorSuggestions={editorSuggestions}
        editorUnsaved={editorUnsaved}
        currentResource={currentResource}
        displayEditor={displayEditor}
        shownFocus={shownFocus}
        editorFocusId={editorFocusId}
        selectedOutline={selectedOutline}
        selection={selection}
        grants={grantList}
        mentionRefs={mentionRefs}
        attachments={attachments}
        draft={draft}
        inputRef={input}
        inputDisabled={inputDisabled}
        submitDisabled={submitDisabled}
        modelChip={modelChip}
        shownUsage={shownUsage}
        dispatch={dispatch}
        onClearResource={clearHelperResource}
        onEditDraft={editDraft}
        onCancelTask={cancel}
        onSubmitRequest={submitRequest}
      />
    </aside>
  );
});
