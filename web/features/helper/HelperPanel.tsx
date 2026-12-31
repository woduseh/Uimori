import { acpEndpoints } from '#contracts';
import { Maximize2, Minimize2 } from 'lucide-react';
import {
  memo,
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { createPortal } from 'react-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  type AcpMessage,
  type AcpPermissionRequest,
  type AcpSession,
  type AcpSessionSummary,
  type AcpStatus,
  type AcpUsageState,
  acpScopeFromWire,
  acpScopeKey,
  acpScopeToWire,
  acpThoughtOption,
} from '../../../core/acp.js';
import { callEndpoint } from '../../lib/api.js';
import { toUiMessage } from '../../lib/api-errors.js';
import { queryKeys } from '../../lib/query-client.js';
import { ActionMenu } from '../../ui/ActionMenu.js';
import { IconButton } from '../../ui/IconButton.js';
// Keep the confirm dialog styles ahead of the panel's loading and notice styles.
import '../../ui/deletion.css';
import { LoadingState } from '../../ui/LoadingState.js';
import { NoticeBanner } from '../../ui/NoticeBanner.js';
import { SidePanelHost } from '../../ui/SidePanelHost.js';
import {
  AddIcon,
  CloseIcon,
  DeleteIcon,
  DownIcon,
  EditIcon,
  HelperIcon,
  RefreshIcon,
  RunningIcon,
  SettingsIcon,
} from '../../ui/ui-icons.js';
import { useBottomFollow } from '../../ui/useBottomFollow.js';
import { useStableHandler } from '../../ui/useStableHandler.js';
import { HelperComposer, useHelperDraft } from './HelperComposer.js';
import { useActiveEditorContext } from '../library/active-editor-bridge.js';
import { usePresentation } from '../workspace/PresentationContext.js';
import { useStoryContext } from '../workspace/StoryContext.js';
import { useWorkspaceActions, useWorkspaceNavState } from '../workspace/WorkspaceNavContext.js';
import { MobileNavigationButton } from '../workspace/WorkspaceNavigation.js';
import type { HelperHandoff } from '../workspace/workspace-nav-reducer.js';
import { AcpAutoInstallAction, AcpInteractiveLogin } from './AcpQuickSetup.js';
import { AcpMessageList } from './AcpMessageList.js';
import { AcpSidebarList } from './AcpSidebarList.js';
import {
  rememberAcpSession,
  rememberAcpModelPreference,
  selectedAcpSession,
} from './acp-session-storage.js';
import { editorHelperSuggestions } from './editor-helper.js';
import { acpConnectionProblem, acpModelOption } from './acp-status.js';
import { acpMessageFits } from './acp-message-size.js';
import {
  ACP_MESSAGE_TOO_LARGE,
  CHAT_STARTERS,
  LIBRARY_STARTERS,
  sessionLabel,
  buildPayloadFromLiveEditor,
  buildDraftSession,
  normalizeDraftSession,
  type NewSession,
} from './helper-panel-utils.js';
import { HelperSessionDialogs, useSessionDialogs } from './HelperSessionDialogs.js';
import { useAcpSessionStream } from './useAcpSessionStream.js';
import './helper.css';

export type { HelperHandoff };

const EMPTY_MESSAGES: AcpMessage[] = [];
const EMPTY_PERMISSIONS: AcpPermissionRequest[] = [];

type Props = {
  open: boolean;
  tabs?: (close: () => void) => ReactNode;
};

export const HelperPanel = memo(function HelperPanel({ open, tabs }: Props) {
  const { compact, enterSend } = usePresentation();
  const { story } = useStoryContext();
  const nav = useWorkspaceNavState();
  const actions = useWorkspaceActions();
  const queryClient = useQueryClient();

  const panelScope = nav.helperPanelScope;
  const expanded = nav.helperWorkspaceOpen;
  const modal = !expanded && nav.panelModal;
  const returnToSidecar = nav.helperReturnToSidecar;
  const navigationHost =
    expanded && (nav.state.modal.kind === 'navigation' || !nav.sidebarHidden)
      ? nav.helperNavigationHost
      : null;
  const scopeKey = acpScopeKey(panelScope);

  const listInput = useMemo(() => {
    if (expanded) return { kind: 'all' as const };
    if (panelScope.kind === 'chat') return { kind: 'chat' as const, chatId: panelScope.chatId };
    return { kind: 'library' as const };
  }, [expanded, panelScope]);

  const listQueryKey = useMemo(
    () => queryKeys.acpSessions(expanded ? 'all' : scopeKey),
    [expanded, scopeKey]
  );

  const statusQuery = useQuery({
    queryKey: queryKeys.acpStatus,
    queryFn: ({ signal }) =>
      callEndpoint(acpEndpoints.readStatus, {}, signal) as Promise<AcpStatus>,
    enabled: open,
    staleTime: 60_000,
  });

  const sessionsQuery = useQuery({
    queryKey: listQueryKey,
    queryFn: ({ signal }) =>
      callEndpoint(acpEndpoints.listSessions, listInput, signal) as Promise<AcpSessionSummary[]>,
    enabled: open,
    staleTime: 10_000,
  });

  const sessions = sessionsQuery.data ?? [];
  const acpStatus = statusQuery.data ?? null;

  const [selectedSessionId, setSelectedSessionId] = useState<string | null>(() =>
    selectedAcpSession(panelScope)
  );
  const [dismissedEditorKey, setDismissedEditorKey] = useState<string | null>(null);
  const liveEditor = useActiveEditorContext();
  const [newSession, setNewSession] = useState<NewSession | null>(null);
  const [modelPickerOpen, setModelPickerOpen] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [creating, setCreating] = useState(false);
  const [configuring, setConfiguring] = useState(false);
  const [reconnecting, setReconnecting] = useState(false);
  const dialogs = useSessionDialogs({
    setActionError,
    onDeleted: (targetId) => {
      if (selectedSessionId === targetId) {
        setSelectedSessionId(null);
        setNewSession(buildDraftSession(acpStatus));
      }
    },
  });
  const [sidebarSearchOpen, setSidebarSearchOpen] = useState(false);
  const [sidebarSearchQuery, setSidebarSearchQuery] = useState('');
  const [sidebarSearchFocusToken, setSidebarSearchFocusToken] = useState(0);
  const handledSidebarSearchRequest = useRef(nav.state.helper.searchRequest);
  const hadNavigationHost = useRef(Boolean(navigationHost));

  useEffect(() => {
    const req = nav.state.helper.searchRequest;
    const hostReady = Boolean(navigationHost);
    const prevHostReady = hadNavigationHost.current;
    hadNavigationHost.current = hostReady;

    if (!hostReady) return;
    if (req === handledSidebarSearchRequest.current) return;
    handledSidebarSearchRequest.current = req;

    if (prevHostReady && (sidebarSearchOpen || Boolean(sidebarSearchQuery))) {
      setSidebarSearchQuery('');
      setSidebarSearchOpen(false);
      return;
    }
    setSidebarSearchOpen(true);
    setSidebarSearchFocusToken((count) => count + 1);
  }, [nav.state.helper.searchRequest, navigationHost, sidebarSearchOpen, sidebarSearchQuery]);

  const lastScopeKey = useRef(scopeKey);
  const scrollerRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const jumpBottomRef = useRef<HTMLButtonElement>(null);
  const scrolledSessionRef = useRef<string | null>(null);

  useEffect(() => {
    if (dismissedEditorKey && liveEditor?.editorKey !== dismissedEditorKey) {
      setDismissedEditorKey(null);
    }
  }, [dismissedEditorKey, liveEditor?.editorKey]);

  useEffect(() => {
    if (lastScopeKey.current !== scopeKey) {
      lastScopeKey.current = scopeKey;
      const stored = selectedAcpSession(panelScope);
      setSelectedSessionId(stored);
      setNewSession(null);
      setModelPickerOpen(false);
      setActionError(null);
    }
  }, [scopeKey, panelScope]);

  useEffect(() => {
    if (!sessionsQuery.isSuccess || newSession) return;
    if (selectedSessionId && sessions.some((item) => item.id === selectedSessionId)) return;
    const stored = selectedAcpSession(panelScope);
    if (stored && sessions.some((item) => item.id === stored)) {
      setSelectedSessionId(stored);
      return;
    }
    const next = sessions.find((session) => session.scopeKey === scopeKey)?.id ?? null;
    setSelectedSessionId(next);
    if (next) rememberAcpSession(panelScope, next);
    else {
      setNewSession(buildDraftSession(acpStatus));
    }
  }, [
    sessionsQuery.isSuccess,
    sessions,
    selectedSessionId,
    panelScope,
    scopeKey,
    newSession,
    acpStatus,
  ]);

  useEffect(() => {
    if (!statusQuery.isSuccess || !acpStatus || !newSession || selectedSessionId) return;
    const normalized = normalizeDraftSession(newSession, acpStatus);
    if (
      normalized.modelId !== newSession.modelId ||
      normalized.thoughtLevel !== newSession.thoughtLevel
    ) {
      setNewSession(normalized);
    }
  }, [statusQuery.isSuccess, acpStatus, newSession, selectedSessionId]);

  const promptResource =
    story.destination === 'library' && nav.state.library.tab === 'prompts'
      ? nav.state.helper.resource
      : null;

  const input = useHelperDraft({
    open,
    promptResource,
    handoff: nav.state.helper.handoff,
    liveEditor,
    setDismissedEditorKey,
    onSelectConversation: (id) => {
      setNewSession(null);
      setSelectedSessionId(id);
    },
    setActionError,
  });
  const {
    draft,
    setDraft,
    setComposer,
    images,
    setImages,
    attachedEditor,
    setExplicitEditor,
    attachedSelection,
    setAttachedSelection,
    autoDraftRef,
    sendingRef,
    textareaRef,
  } = input;

  const activeSession = useMemo(
    () => sessions.find((item) => item.id === selectedSessionId) ?? null,
    [sessions, selectedSessionId]
  );
  const sessionChoices = useMemo(
    () =>
      sessions.map((item) => (
        <option key={item.id} value={item.id}>
          {sessionLabel(item)}
        </option>
      )),
    [sessions]
  );

  const stream = useAcpSessionStream(selectedSessionId, open);
  const detail = stream.detail?.session.id === selectedSessionId ? stream.detail : null;
  const session = detail?.session ?? activeSession ?? newSession;
  const problem = acpStatus && acpConnectionProblem(acpStatus);
  const acpBlocked = !acpStatus || Boolean(problem) || Boolean(selectedSessionId && !detail);
  const switchingDisabled = sending || creating || configuring;
  const messages = detail?.messages ?? EMPTY_MESSAGES;
  const running = detail?.running ?? false;
  const pendingPermissions = detail?.pendingPermissions ?? EMPTY_PERMISSIONS;
  const usage: AcpUsageState | null = detail?.usage ?? null;

  const configOptions = useMemo(
    () =>
      detail?.configOptions && detail.configOptions.length > 0
        ? detail.configOptions
        : (acpStatus?.configOptions ?? []),
    [detail?.configOptions, acpStatus?.configOptions]
  );
  const modelOption = acpModelOption(configOptions);
  const selectedModelValue = session?.modelId ?? modelOption?.currentValue ?? '';
  const selectedModelChoice = modelOption?.options.find(
    (choice) => choice.value === selectedModelValue
  );
  const selectedModelLabel =
    selectedModelChoice?.name ?? (selectedModelValue || (problem ? '연결 필요' : '모델 선택'));
  const thoughtOption = acpThoughtOption(configOptions, selectedModelValue);
  const selectedThoughtValue = session?.thoughtLevel ?? thoughtOption?.currentValue ?? '';

  const bottomFollow = useBottomFollow(
    scrollerRef,
    contentRef,
    open && (running || sending),
    true,
    { trackAway: open }
  );
  const { follow: followBottom, sync: syncBottom, away: awayFromBottom } = bottomFollow;

  useLayoutEffect(() => {
    if (!open || !selectedSessionId) {
      scrolledSessionRef.current = null;
      return;
    }
    if (detail?.session.id !== selectedSessionId) return;
    if (scrolledSessionRef.current === selectedSessionId) {
      syncBottom();
      return;
    }
    scrolledSessionRef.current = selectedSessionId;
    followBottom();
  }, [open, selectedSessionId, detail?.session.id, followBottom, syncBottom]);

  useEffect(() => {
    if (!awayFromBottom && document.activeElement === jumpBottomRef.current) {
      scrollerRef.current?.focus({ preventScroll: true });
    }
  }, [awayFromBottom]);

  const closePanel = useCallback(() => {
    actions.closeHelper();
  }, [actions]);

  const effectiveLiveEditor =
    !attachedEditor &&
    liveEditor &&
    dismissedEditorKey !== liveEditor.editorKey &&
    (story.destination === 'library' || panelScope.kind === 'library')
      ? liveEditor
      : null;

  const closeSidebarSearch = useCallback(() => {
    setSidebarSearchQuery('');
    setSidebarSearchOpen(false);
  }, []);
  const handleSelectSession = useStableHandler((next: NewSession | AcpSessionSummary) => {
    if (switchingDisabled) return;
    if (next.id === null) {
      rememberAcpModelPreference({
        modelId: next.modelId,
        thoughtLevel: next.thoughtLevel,
      });
    }
    setNewSession(next.id === null ? next : null);
    setSelectedSessionId(next.id);
    rememberAcpSession(next.id === null ? panelScope : acpScopeFromWire(next.scope), next.id);
    if (expanded) actions.closeNavigationDrawer();
    setActionError(null);
  });

  const handleStartNewDraft = useCallback(
    (modelId?: string) => {
      if (switchingDisabled) return;
      const draftSession = buildDraftSession(acpStatus, modelId ? { modelId } : undefined);
      rememberAcpModelPreference({
        modelId: draftSession.modelId,
        thoughtLevel: draftSession.thoughtLevel,
      });
      setNewSession(draftSession);
      setSelectedSessionId(null);
      rememberAcpSession(panelScope, null);
      if (expanded) actions.closeNavigationDrawer();
      setActionError(null);
      requestAnimationFrame(() => textareaRef.current?.focus());
    },
    [switchingDisabled, acpStatus, panelScope, expanded, actions, textareaRef]
  );

  const handleCreateSession = useCallback(async () => {
    if (switchingDisabled || acpBlocked || !session) return null;
    setCreating(true);
    setActionError(null);
    try {
      const created = (await callEndpoint(acpEndpoints.createSession, {
        scope: acpScopeToWire(panelScope),
        ...(session.modelId ? { modelId: session.modelId } : {}),
        ...(session.thoughtLevel ? { thoughtLevel: session.thoughtLevel } : {}),
      })) as AcpSession;
      rememberAcpModelPreference({
        modelId: created.modelId,
        thoughtLevel: created.thoughtLevel,
      });
      queryClient.setQueryData<AcpSessionSummary[]>(listQueryKey, (previous = []) => [
        { ...created, running: false, pendingPermissions: 0 },
        ...previous.filter((item) => item.id !== created.id),
      ]);
      setNewSession(null);
      setSelectedSessionId(created.id);
      rememberAcpSession(panelScope, created.id);
      await queryClient.invalidateQueries({ queryKey: queryKeys.acpSessionsPrefix });
      requestAnimationFrame(() => textareaRef.current?.focus());
      return created;
    } catch (cause) {
      setActionError(toUiMessage(cause, '새 도우미 대화를 만들지 못했어요.'));
      void queryClient.invalidateQueries({ queryKey: queryKeys.acpStatus });
      return null;
    } finally {
      setCreating(false);
    }
  }, [switchingDisabled, acpBlocked, session, panelScope, queryClient, listQueryKey, textareaRef]);

  useEffect(() => {
    actions.helperNavigationActions.current = {
      create: () => {
        handleStartNewDraft();
      },
    };
    return () => {
      actions.helperNavigationActions.current = null;
    };
  }, [actions.helperNavigationActions, handleStartNewDraft]);

  async function changeConfig(change: { modelId: string } | { thoughtLevel: string }) {
    if (newSession) {
      let nextDraft: NewSession;
      if ('modelId' in change) {
        const levels = acpThoughtOption(configOptions, change.modelId);
        const supported = levels?.options.some((item) => item.value === newSession.thoughtLevel);
        nextDraft = {
          ...newSession,
          ...change,
          thoughtLevel: supported ? newSession.thoughtLevel : undefined,
        };
      } else {
        nextDraft = { ...newSession, ...change };
      }
      rememberAcpModelPreference({
        modelId: nextDraft.modelId ?? null,
        thoughtLevel: nextDraft.thoughtLevel ?? null,
      });
      setNewSession(nextDraft);
      return;
    }
    if (!selectedSessionId) return;
    setConfiguring(true);
    setActionError(null);
    try {
      const updated = await callEndpoint(acpEndpoints.updateSession, {
        id: selectedSessionId,
        ...change,
      });
      rememberAcpModelPreference({
        modelId: updated.modelId,
        thoughtLevel: updated.thoughtLevel,
      });
      stream.setDetail((current) =>
        current?.session.id === updated.id ? { ...current, session: updated } : current
      );
      void queryClient.invalidateQueries({ queryKey: queryKeys.acpSessionsPrefix });
    } catch (cause) {
      setActionError(toUiMessage(cause, '도우미 설정을 바꾸지 못했어요.'));
    } finally {
      setConfiguring(false);
    }
  }

  const handleSend = useCallback(
    async (overrideText?: string, options?: { preserveDraft?: boolean }) => {
      const preserveDraft = options?.preserveDraft === true;
      const rawText = overrideText ?? draft;
      const sentDraft = preserveDraft ? null : rawText;
      const sentImages = images;
      const text = rawText.trim();
      if (sendingRef.current || switchingDisabled || running || acpBlocked) return;
      if (!text && sentImages.length === 0) return;
      const restoreDraft = () => {
        if (sentDraft) {
          setComposer((current) => {
            if (!current.draft || current.draft === sentDraft)
              return { ...current, draft: sentDraft };
            // Keep a new draft independent from a request whose delivery may be uncertain.
            return { ...current, unsent: [current.unsent, sentDraft].filter(Boolean).join('\n\n') };
          });
        }
      };
      sendingRef.current = true;
      setSending(true);
      setActionError(null);
      try {
        const payloadEditor =
          attachedEditor?.payload ??
          (effectiveLiveEditor ? buildPayloadFromLiveEditor(effectiveLiveEditor) : undefined);
        const body = {
          text,
          ...(sentImages.length ? { images: sentImages } : {}),
          ...(payloadEditor ? { editor: payloadEditor } : {}),
          ...(attachedSelection ? { selection: attachedSelection } : {}),
        };
        if (sentImages.length && !acpMessageFits(body)) {
          setActionError(ACP_MESSAGE_TOO_LARGE);
          return;
        }
        if (!preserveDraft) {
          autoDraftRef.current = null;
          setDraft('');
        }
        let targetId = selectedSessionId;
        if (!targetId) {
          const created = await handleCreateSession();
          if (!created) {
            restoreDraft();
            return;
          }
          targetId = created.id;
        }
        await callEndpoint(acpEndpoints.sendMessage, { id: targetId, ...body });
        setImages((current) => (current === sentImages ? [] : current));
        setExplicitEditor((current) => (current === attachedEditor ? null : current));
        setAttachedSelection((current) => (current === attachedSelection ? null : current));
        if (promptResource)
          actions.dispatch({ type: 'CLEAR_HELPER_RESOURCE', sentResource: promptResource });
        followBottom();
        void queryClient.invalidateQueries({ queryKey: queryKeys.acpSessionsPrefix });
      } catch (cause) {
        restoreDraft();
        setActionError(toUiMessage(cause, '메시지를 보내지 못했어요.'));
        void queryClient.invalidateQueries({ queryKey: queryKeys.acpStatus });
      } finally {
        sendingRef.current = false;
        setSending(false);
      }
    },
    [
      draft,
      setDraft,
      setComposer,
      setImages,
      setAttachedSelection,
      setExplicitEditor,
      autoDraftRef,
      sendingRef,
      switchingDisabled,
      running,
      acpBlocked,
      images,
      selectedSessionId,
      handleCreateSession,
      attachedEditor,
      promptResource,
      effectiveLiveEditor,
      attachedSelection,
      actions,
      followBottom,
      queryClient,
    ]
  );

  const handleCancel = useCallback(async () => {
    if (!selectedSessionId) return;
    setActionError(null);
    try {
      await callEndpoint(acpEndpoints.cancelTurn, { id: selectedSessionId });
    } catch (cause) {
      setActionError(toUiMessage(cause, '응답을 중단하지 못했어요.'));
    }
  }, [selectedSessionId]);

  const handleRespondPermission = useCallback(
    async (requestId: string, decision: 'allow' | 'deny') => {
      if (!selectedSessionId) return;
      await callEndpoint(acpEndpoints.respondPermission, {
        id: selectedSessionId,
        requestId,
        decision,
      });
    },
    [selectedSessionId]
  );

  const handleReconnect = useCallback(async () => {
    if (reconnecting) return;
    setReconnecting(true);
    setActionError(null);
    try {
      const next = await callEndpoint(acpEndpoints.reconnect, {});
      queryClient.setQueryData(queryKeys.acpStatus, next);
      queryClient.setQueryData(queryKeys.acpStatusQuota, next);
      if (selectedSessionId) stream.refresh();
    } catch (cause) {
      setActionError(toUiMessage(cause, '도우미 연결을 다시 확인하지 못했어요.'));
    } finally {
      setReconnecting(false);
    }
  }, [reconnecting, queryClient, selectedSessionId, stream]);

  const returnLabel =
    story.destination === 'story'
      ? story.detail?.chat.title
      : nav.state.library.tab === 'prompts'
        ? '프롬프트'
        : '서재';

  const currentScopeLabel =
    panelScope.kind === 'chat'
      ? (story.detail?.chat.title ?? '현재 채팅')
      : nav.state.library.tab === 'prompts'
        ? '프롬프트'
        : '서재';

  const editorSuggestions = useMemo(
    () => (attachedEditor?.focus ? editorHelperSuggestions(attachedEditor.focus) : []),
    [attachedEditor?.focus]
  );

  const connectionIssue = problem && acpStatus && (
    <section className="acp-status-card" role="status">
      <div className="acp-status-card-head">
        <HelperIcon size={18} aria-hidden="true" />
        <h3>{problem.title}</h3>
      </div>
      <p>{problem.body}</p>
      {acpStatus.state === 'missing' && <AcpAutoInstallAction disabled={reconnecting} />}
      {acpStatus.state === 'login_required' && (
        <AcpInteractiveLogin loginCommand={acpStatus.loginCommand} disabled={reconnecting} />
      )}
      <div className="acp-status-card-actions">
        <button
          type="button"
          className={
            acpStatus.state === 'missing' || acpStatus.state === 'login_required'
              ? 'secondary'
              : 'primary'
          }
          disabled={reconnecting}
          onClick={() => void handleReconnect()}
        >
          <RefreshIcon
            size={16}
            className={reconnecting ? 'acp-spin' : undefined}
            aria-hidden="true"
          />
          {reconnecting ? '연결 확인 중…' : '다시 연결'}
        </button>
        <button
          type="button"
          className="secondary"
          onClick={() => actions.openSettingsTab('agent-permissions')}
        >
          {'에이전트와 구독 설정'}
        </button>
      </div>
    </section>
  );

  const starters = panelScope.kind === 'chat' ? CHAT_STARTERS : LIBRARY_STARTERS;
  const sessionKey = `${scopeKey}:${selectedSessionId ?? 'new'}`;

  return (
    <SidePanelHost
      id="helper-panel"
      className={`helper-panel${expanded ? ' helper-expanded' : ''}${expanded && navigationHost ? ' helper-has-navigation' : ''}`}
      open={open}
      modal={modal}
      role={expanded ? 'main' : modal ? 'dialog' : ''}
      label={expanded ? '도우미' : '도우미 패널'}
      escapeCloses={!expanded}
      onClose={closePanel}
    >
      {tabs?.(closePanel)}
      <header className="helper-header">
        {expanded && <MobileNavigationButton />}
        <h2 className="sr-only">
          {expanded ? '도우미' : panelScope.kind === 'chat' ? '채팅 도우미' : '서재 도우미'}
        </h2>

        <span className="helper-session-title">
          {detail?.session.title ?? activeSession?.title ?? '새 도우미 대화'}
        </span>

        <div className="helper-session-picker">
          <select
            className="single-line-select"
            aria-label={'도우미 대화 선택'}
            value={selectedSessionId ?? ''}
            disabled={sessionsQuery.isPending || switchingDisabled}
            onChange={(event) => {
              const id = event.target.value;
              const match = sessions.find((item) => item.id === id);
              if (match) handleSelectSession(match);
            }}
          >
            <button type="button">
              <span>{activeSession ? sessionLabel(activeSession) : '새 대화'}</span>
            </button>
            {!selectedSessionId && <option value="">{'새 대화'}</option>}
            {sessionChoices}
          </select>
        </div>

        <IconButton
          icon={AddIcon}
          label={'새 도우미 대화'}
          disabled={switchingDisabled}
          onClick={() => handleStartNewDraft()}
        />

        <ActionMenu label={'도우미 대화 메뉴'}>
          {activeSession && (
            <button type="button" onClick={() => dialogs.renameSession(activeSession)}>
              <EditIcon size={16} aria-hidden="true" />
              {'대화 이름 바꾸기'}
            </button>
          )}
          <button type="button" onClick={() => actions.openSettingsTab('agent-permissions')}>
            <SettingsIcon size={16} aria-hidden="true" />
            {'에이전트와 구독 설정'}
          </button>
          {activeSession && (
            <button
              type="button"
              className="danger"
              onClick={() => dialogs.setDeletingSession(activeSession)}
            >
              <DeleteIcon size={16} aria-hidden="true" />
              {'대화 삭제'}
            </button>
          )}
        </ActionMenu>

        {(!compact || expanded) && (
          <IconButton
            label={expanded ? (returnLabel ?? '이전 화면으로') : '도우미 크게 보기'}
            icon={!expanded ? Maximize2 : returnToSidecar ? Minimize2 : CloseIcon}
            onClick={() => {
              if (expanded && !returnToSidecar) closePanel();
              else actions.toggleHelperExpanded();
            }}
          />
        )}

        {!expanded && !tabs && (
          <IconButton icon={CloseIcon} label={'도우미 닫기'} onClick={closePanel} />
        )}
      </header>

      {navigationHost &&
        createPortal(
          <AcpSidebarList
            sessions={sessions}
            currentId={selectedSessionId}
            searchOpen={sidebarSearchOpen}
            searchQuery={sidebarSearchQuery}
            searchFocusToken={sidebarSearchFocusToken}
            onSearchQueryChange={setSidebarSearchQuery}
            onCloseSearch={closeSidebarSearch}
            onSelect={handleSelectSession}
            onRename={dialogs.renameSession}
            onDelete={dialogs.setDeletingSession}
          />,
          navigationHost
        )}

      <div className="helper-messages-stage">
        <div
          ref={scrollerRef}
          className="helper-messages"
          tabIndex={-1}
          onScroll={bottomFollow.onScroll}
        >
          <div ref={contentRef} className="acp-messages-inner">
            {((statusQuery.isError && !acpStatus) ||
              (sessionsQuery.isError && !sessionsQuery.data)) && (
              <NoticeBanner tone="error">
                {'도우미 연결 상태와 대화 목록을 확인하지 못했어요. '}
                <button
                  type="button"
                  className="link-button"
                  onClick={() => {
                    if (statusQuery.isError) void statusQuery.refetch();
                    if (sessionsQuery.isError) void sessionsQuery.refetch();
                  }}
                >
                  {'다시 불러오기'}
                </button>
              </NoticeBanner>
            )}

            {stream.disconnected && selectedSessionId && !acpBlocked && (
              <NoticeBanner tone="info">
                {'실시간 연결이 잠시 끊겼어요. 자동으로 다시 연결하고 있어요.'}
              </NoticeBanner>
            )}

            {selectedSessionId && connectionIssue}

            {selectedSessionId && stream.loading && !detail && (
              <LoadingState
                presentation="placeholder"
                loading
                error={null}
                label={'도우미 대화를 불러오는 중이에요…'}
              />
            )}

            {selectedSessionId && stream.error && !problem && (
              <NoticeBanner tone="error">
                {stream.error}{' '}
                <button
                  type="button"
                  className="link-button"
                  disabled={stream.loading}
                  onClick={stream.refresh}
                >
                  {'다시 불러오기'}
                </button>
              </NoticeBanner>
            )}

            {messages.length > 0 ? (
              <AcpMessageList
                key={selectedSessionId ?? 'empty'}
                messages={messages}
                running={running}
                pendingPermissions={pendingPermissions}
                onRespondPermission={handleRespondPermission}
              />
            ) : (
              !stream.loading &&
              (!selectedSessionId || !acpBlocked) && (
                <div className="helper-thread-empty">
                  <div className="helper-start">
                    <h3 className="helper-start-scope">
                      <HelperIcon size={20} aria-hidden="true" />
                      <span>{currentScopeLabel}</span>
                    </h3>

                    {!selectedSessionId && connectionIssue}
                    {!acpBlocked && !draft && !editorSuggestions.length && (
                      <ul className="helper-start-list">
                        {starters.map(([Icon, label, prompt]) => (
                          <li key={label}>
                            <button
                              type="button"
                              className="ghost"
                              title={prompt}
                              disabled={switchingDisabled || running}
                              onClick={() => {
                                setDraft(prompt);
                                textareaRef.current?.focus();
                              }}
                            >
                              <Icon size={18} aria-hidden="true" />
                              {label}
                            </button>
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                </div>
              )
            )}
          </div>
        </div>
        {messages.length > 0 && (
          <button
            ref={jumpBottomRef}
            type="button"
            className={`helper-jump-bottom${awayFromBottom ? ' is-visible' : ''}${running ? ' is-running' : ''}`}
            aria-label={running ? '진행 중인 맨 아래로 이동' : '맨 아래로 이동'}
            aria-hidden={!awayFromBottom}
            tabIndex={awayFromBottom ? 0 : -1}
            onClick={() => followBottom('smooth')}
          >
            {running ? (
              <RunningIcon size={14} className="acp-spin" aria-hidden="true" />
            ) : (
              <DownIcon size={14} aria-hidden="true" />
            )}
            <span>{running ? '진행 중, 아래로' : '맨 아래로'}</span>
          </button>
        )}
      </div>

      <HelperComposer
        input={input}
        actionError={actionError}
        effectiveLiveEditor={effectiveLiveEditor}
        setDismissedEditorKey={setDismissedEditorKey}
        editorSuggestions={editorSuggestions}
        enterSend={enterSend}
        sessionKey={sessionKey}
        switchingDisabled={switchingDisabled}
        running={running}
        acpBlocked={acpBlocked}
        showModelPicker={Boolean(session && acpStatus)}
        selectedModelLabel={selectedModelLabel}
        modelPickerOpen={modelPickerOpen}
        onOpenModelPicker={() => setModelPickerOpen(true)}
        thoughtOption={thoughtOption}
        selectedThoughtValue={selectedThoughtValue}
        onThoughtChange={(thoughtLevel) => void changeConfig({ thoughtLevel })}
        usage={usage}
        handleSend={handleSend}
        handleCancel={handleCancel}
      />
      <HelperSessionDialogs
        modelPicker={
          session && acpStatus
            ? {
                open: modelPickerOpen,
                scopeKey: sessionKey,
                status: acpStatus,
                currentConfigOptions: configOptions,
                selectedModelId: selectedModelValue,
                disabled: running || switchingDisabled,
                onSelectModel: (modelId) => void changeConfig({ modelId }),
                onOpenSettings: () => actions.openSettingsTab('agent-permissions'),
                onClose: () => setModelPickerOpen(false),
              }
            : null
        }
        dialogs={dialogs}
        open={open}
        pendingDraft={input.pendingDraft}
        sending={sending}
        onCancelDraft={() => input.setPendingDraft(null)}
        applyHandoff={input.applyHandoff}
      />
    </SidePanelHost>
  );
});
