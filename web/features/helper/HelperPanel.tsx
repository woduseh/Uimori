import {
  ACP_MAX_IMAGE_BASE64_CHARS,
  ACP_MAX_IMAGES_PER_MESSAGE,
  ACP_MESSAGE_BODY_LIMIT,
  acpEndpoints,
} from '#contracts';
import { Maximize2, Minimize2 } from 'lucide-react';
import {
  type ChangeEvent,
  type ClipboardEvent,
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
  type AcpEditorPayload,
  type AcpImageAttachment,
  type AcpImageMimeType,
  type AcpMessage,
  type AcpPermissionRequest,
  type AcpSelectionPayload,
  type AcpSession,
  type AcpSessionSummary,
  type AcpStatus,
  type AcpUsageState,
  acpScopeKey,
  acpThoughtOption,
  formatAcpThoughtLabel,
} from '../../../core/acp.js';
import type { EditorFocus } from '../../../core/editor-focus.js';
import { callEndpoint } from '../../lib/api.js';
import { toUiMessage } from '../../lib/api-errors.js';
import { queryKeys } from '../../lib/query-client.js';
import { ActionMenu } from '../../ui/ActionMenu.js';
import { ConfirmDialog } from '../../ui/ConfirmDialog.js';
import { Dialog } from '../../ui/Dialog.js';
import { IconButton } from '../../ui/IconButton.js';
import { LoadingState } from '../../ui/LoadingState.js';
import { NoticeBanner } from '../../ui/NoticeBanner.js';
import { SidePanelHost } from '../../ui/SidePanelHost.js';
import {
  AddIcon,
  BranchIcon,
  CloseIcon,
  DeleteIcon,
  DownIcon,
  DropdownIcon,
  EditIcon,
  HelperIcon,
  HistoryIcon,
  ImageAddIcon,
  LibraryIcon,
  LoreIcon,
  PersonaIcon,
  PromptIcon,
  RefreshIcon,
  RunningIcon,
  SendIcon,
  SettingsIcon,
  StopIcon,
} from '../../ui/ui-icons.js';
import { useBottomFollow } from '../../ui/useBottomFollow.js';
import { useStableHandler } from '../../ui/useStableHandler.js';
import { ComposerInput, sendKeyLabel } from '../story/ChatComposer.js';
import {
  captureActiveEditorContext,
  useActiveEditorContext,
  type ActiveEditorContext,
} from '../library/active-editor-bridge.js';
import { usePresentation } from '../workspace/PresentationContext.js';
import { useStoryContext } from '../workspace/StoryContext.js';
import { useWorkspaceActions, useWorkspaceNavState } from '../workspace/WorkspaceNavContext.js';
import { MobileNavigationButton } from '../workspace/WorkspaceNavigation.js';
import type { HelperHandoff } from '../workspace/workspace-nav-reducer.js';
import { AcpAutoInstallAction, AcpInteractiveLogin } from './AcpQuickSetup.js';
import { AcpMessageList } from './AcpMessageList.js';
import { AcpSidebarList } from './AcpSidebarList.js';
import {
  forgetAcpSessionById,
  readAcpModelPreference,
  rememberAcpSession,
  rememberAcpModelPreference,
  selectedAcpSession,
} from './acp-session-storage.js';
import { editorHelperSubject, editorHelperSuggestions } from './editor-helper.js';
import { acpConnectionProblem, acpModelOption } from './acp-status.js';
import { acpMessageFits } from './acp-message-size.js';
import { AcpModelPicker } from './AcpModelPicker.js';
import { useAcpSessionStream } from './useAcpSessionStream.js';
import './helper.css';

export type { HelperHandoff };

const EMPTY_MESSAGES: AcpMessage[] = [];
const EMPTY_PERMISSIONS: AcpPermissionRequest[] = [];
const MESSAGE_TOO_LARGE = `이미지를 포함한 메시지는 ${ACP_MESSAGE_BODY_LIMIT / 1024 / 1024}MiB까지 보낼 수 있어요. 이미지 수나 크기를 줄여 주세요.`;

const SUPPORTED_IMAGE_MIME = new Set<AcpImageMimeType>([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
]);

const CHAT_STARTERS = [
  [HistoryIcon, '지금까지의 전개 요약', '지금까지 전개를 핵심 사건 중심으로 정리해 줘.'],
  [BranchIcon, '다음 장면 제안', '다음 장면에서 자연스럽게 이어갈 전개 후보를 세 가지 제안해 줘.'],
  [PersonaIcon, '인물 관계와 말투 점검', '현재 채팅의 등장인물 관계와 말투를 점검해 줘.'],
] as const;

const LIBRARY_STARTERS = [
  [LibraryIcon, '봇과 모듈 정리', '서재에 있는 봇과 모듈 구성을 정리해 줘.'],
  [LoreIcon, '로어북 설계', '새 캐릭터 카드에 넣을 로어북 구조를 함께 설계해 줘.'],
  [PromptIcon, '프롬프트 점검', '프롬프트 구성을 점검하고 다듬을 부분을 찾아 줘.'],
] as const;

function formatCompactTokens(value: number): string {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1).replace(/\.0$/u, '')}M`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(1).replace(/\.0$/u, '')}k`;
  return String(Math.round(value));
}

function sessionLabel(session: AcpSessionSummary) {
  if (session.pendingPermissions > 0) return `[승인 대기] ${session.title}`;
  return session.running ? `${session.title} (진행 중)` : session.title;
}

function readImageFile(file: File): Promise<AcpImageAttachment> {
  return new Promise((resolve, reject) => {
    const mime = file.type as AcpImageMimeType;
    if (!SUPPORTED_IMAGE_MIME.has(mime)) {
      reject(new Error('PNG, JPEG, WebP, GIF 이미지만 첨부할 수 있어요.'));
      return;
    }
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('이미지를 읽지 못했어요.'));
    reader.onload = () => {
      const result = typeof reader.result === 'string' ? reader.result : '';
      const comma = result.indexOf(',');
      const data = comma >= 0 ? result.slice(comma + 1) : '';
      if (!data) {
        reject(new Error('이미지 데이터가 비어 있어요.'));
        return;
      }
      if (data.length > ACP_MAX_IMAGE_BASE64_CHARS) {
        reject(new Error('이미지가 너무 커요. 더 작은 이미지를 첨부해 주세요.'));
        return;
      }
      resolve({ mimeType: mime, data, name: file.name || undefined });
    };
    reader.readAsDataURL(file);
  });
}

function formatOpenEditorLabel(editor: ActiveEditorContext): string {
  if (editor.kind === 'content') {
    const contentKind =
      editor.model && typeof editor.model === 'object' && 'kind' in editor.model
        ? String((editor.model as { kind?: unknown }).kind ?? '')
        : '';
    const prefix =
      contentKind === 'bot'
        ? '열린 봇'
        : contentKind === 'persona'
          ? '열린 페르소나'
          : contentKind === 'module'
            ? '열린 모듈'
            : contentKind === 'lorebook'
              ? '열린 로어북'
              : '열린 자료';
    return `${prefix}: ${editor.title}`;
  }
  if (editor.kind === 'prompt-preset') return `열린 프롬프트: ${editor.title}`;
  if (editor.kind === 'prompt-workspace') return '열린 기본 프롬프트';
  if (editor.kind === 'theme') return `열린 테마: ${editor.title}`;
  return `열린 삽화 프리셋: ${editor.title}`;
}

function buildPayloadFromLiveEditor(editor: ActiveEditorContext): AcpEditorPayload {
  try {
    const captured = captureActiveEditorContext();
    if (captured) {
      return {
        targetId: captured.targetId,
        revision: captured.revision,
        title: captured.title,
        kind: captured.kind,
        source: captured.source,
        ...(captured.focus ? { focus: captured.focus } : {}),
        ...(captured.source === 'unsaved' && captured.model !== undefined
          ? { model: captured.model }
          : {}),
      };
    }
  } catch {
    // Fall back to saved metadata if an unapplied editor field currently has a syntax error.
  }
  const hasUnsavedModel = (editor.dirty || !editor.targetId) && editor.model !== undefined;
  return {
    targetId: editor.targetId,
    revision: editor.revision,
    title: editor.title,
    kind: editor.kind,
    source: hasUnsavedModel ? 'unsaved' : 'saved',
    ...(editor.focus ? { focus: editor.focus } : {}),
    ...(hasUnsavedModel ? { model: editor.model } : {}),
  };
}

type NewSession = {
  id: null;
  modelId?: string;
  thoughtLevel?: string;
};

type EditorAttachment = { payload: AcpEditorPayload; focus?: EditorFocus };
type DraftHandoff = Extract<HelperHandoff, { kind: 'draft' }>;

function normalizeDraftSession(draft: NewSession, status: AcpStatus | null): NewSession {
  const options = status?.configOptions ?? [];
  const models = acpModelOption(options);
  const modelId =
    draft.modelId && (!models || models.options.some((item) => item.value === draft.modelId))
      ? draft.modelId
      : undefined;
  const effectiveModel = modelId ?? models?.currentValue ?? null;
  const thoughts = acpThoughtOption(options, effectiveModel);
  const thoughtLevel =
    draft.thoughtLevel &&
    (!thoughts || thoughts.options.some((item) => item.value === draft.thoughtLevel))
      ? draft.thoughtLevel
      : undefined;
  return {
    id: null,
    ...(modelId ? { modelId } : {}),
    ...(thoughtLevel ? { thoughtLevel } : {}),
  };
}

function buildDraftSession(
  status: AcpStatus | null,
  override?: { modelId?: string; thoughtLevel?: string }
): NewSession {
  const saved = readAcpModelPreference();
  const rawModel = override?.modelId ?? saved?.modelId;
  const rawThought =
    override?.thoughtLevel ??
    (override?.modelId && override.modelId !== saved?.modelId ? undefined : saved?.thoughtLevel);
  return normalizeDraftSession(
    {
      id: null,
      ...(rawModel ? { modelId: rawModel } : {}),
      ...(rawThought ? { thoughtLevel: rawThought } : {}),
    },
    status
  );
}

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
  const [{ draft, unsent }, setComposer] = useState({ draft: '', unsent: '' });
  const setDraft = useCallback((text: string) => {
    setComposer((current) => ({ ...current, draft: text }));
  }, []);
  const [images, setImages] = useState<AcpImageAttachment[]>([]);
  const [explicitEditor, setExplicitEditor] = useState<EditorAttachment | null>(null);
  const [pendingDraft, setPendingDraft] = useState<DraftHandoff | null>(null);
  const autoDraftRef = useRef<string | null>(null);
  const pendingImageReads = useRef(new Set<File[]>());
  const [dismissedEditorKey, setDismissedEditorKey] = useState<string | null>(null);
  const [attachedSelection, setAttachedSelection] = useState<AcpSelectionPayload | null>(null);
  const liveEditor = useActiveEditorContext();
  const [newSession, setNewSession] = useState<NewSession | null>(null);
  const [modelPickerOpen, setModelPickerOpen] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [creating, setCreating] = useState(false);
  const [configuring, setConfiguring] = useState(false);
  const [reconnecting, setReconnecting] = useState(false);
  const [renamingSession, setRenamingSession] = useState<AcpSession | null>(null);
  const [renameTitle, setRenameTitle] = useState('');
  const [deletingSession, setDeletingSession] = useState<AcpSession | null>(null);
  const [mutatingSession, setMutatingSession] = useState(false);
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

  const handledHandoffEpoch = useRef(0);
  const lastScopeKey = useRef(scopeKey);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const sendingRef = useRef(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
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
  // Card references expire with navigation. Only an explicit editor snapshot outlives it.
  const attachedEditor: EditorAttachment | null = promptResource
    ? {
        payload: {
          targetId: promptResource.id,
          revision: promptResource.revision,
          title: promptResource.title,
          kind: 'prompt-preset',
          source: 'saved',
        },
      }
    : explicitEditor;
  useEffect(() => {
    if (!promptResource) return;
    setExplicitEditor(null);
    setAttachedSelection(null);
  }, [promptResource]);

  const applyHandoff = useStableHandler((handoff: HelperHandoff) => {
    setPendingDraft(null);
    if (handoff.conversationId) {
      setNewSession(null);
      setSelectedSessionId(handoff.conversationId);
      rememberAcpSession(handoff.scope, handoff.conversationId);
    }
    if (handoff.kind === 'draft') {
      pendingImageReads.current.clear();
      autoDraftRef.current = handoff.text;
      setDraft(handoff.text);
      setImages([]);
      setExplicitEditor(null);
      setAttachedSelection(null);
      setDismissedEditorKey(liveEditor?.editorKey ?? null);
      actions.dispatch({
        type: 'APPLY_HELPER_DRAFT',
        scope: handoff.pinScope ? handoff.scope : null,
      });
    } else if (handoff.kind === 'selection') {
      setAttachedSelection({
        sourceId: handoff.sourceId,
        sourceHash: handoff.sourceHash,
        text: handoff.text,
      });
      setExplicitEditor(null);
    } else if (handoff.kind === 'editor') {
      const snap = handoff.snapshot;
      setExplicitEditor({
        payload: {
          targetId: snap.targetId,
          revision: snap.revision,
          title: snap.title,
          kind: snap.kind,
          source: snap.source,
          focus: handoff.focus,
          ...(snap.model !== undefined ? { model: snap.model } : {}),
        },
        focus: handoff.focus,
      });
      setAttachedSelection(null);
    }
    requestAnimationFrame(() => textareaRef.current?.focus());
  });

  const handoff = nav.state.helper.handoff;
  // Auto-attached prompt cards and untouched template drafts can be replaced
  // directly without interrupting the user with a confirmation dialog.
  const hasUserDraft = Boolean(draft.trim()) && draft !== autoDraftRef.current;
  const hasUnsentInput = Boolean(
    hasUserDraft || images.length || explicitEditor || attachedSelection
  );
  useEffect(() => {
    if (!open) setPendingDraft(null);
  }, [open]);
  useEffect(() => {
    if (!handoff || handoff.epoch <= handledHandoffEpoch.current) return;
    handledHandoffEpoch.current = handoff.epoch;
    if (
      handoff.kind === 'draft' &&
      (hasUnsentInput || pendingImageReads.current.size || sendingRef.current)
    ) {
      setPendingDraft(handoff);
      return;
    }
    applyHandoff(handoff);
  }, [handoff, hasUnsentInput, applyHandoff]);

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
  const renameSession = useCallback((target: AcpSession) => {
    setRenamingSession(target);
    setRenameTitle(target.title);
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
    rememberAcpSession(next.id === null ? panelScope : next.scope, next.id);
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
    [switchingDisabled, acpStatus, panelScope, expanded, actions]
  );

  const handleCreateSession = useCallback(async () => {
    if (switchingDisabled || acpBlocked || !session) return null;
    setCreating(true);
    setActionError(null);
    try {
      const created = (await callEndpoint(acpEndpoints.createSession, {
        scope: panelScope,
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
  }, [switchingDisabled, acpBlocked, session, panelScope, queryClient, listQueryKey]);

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

  const handleAddFiles = useCallback(async (files: FileList | File[]) => {
    const incoming = Array.from(files);
    if (!incoming.length) return;
    setActionError(null);
    const next: AcpImageAttachment[] = [];
    pendingImageReads.current.add(incoming);
    try {
      for (const file of incoming) {
        next.push(await readImageFile(file));
        if (!pendingImageReads.current.has(incoming)) return;
      }
    } catch (cause) {
      if (pendingImageReads.current.has(incoming)) {
        setActionError(toUiMessage(cause, '이미지를 첨부하지 못했어요.'));
      }
      return;
    } finally {
      pendingImageReads.current.delete(incoming);
    }
    setImages((current) => {
      const merged = [...current, ...next].slice(0, ACP_MAX_IMAGES_PER_MESSAGE);
      if (!acpMessageFits({ text: '', images: merged })) {
        setActionError(MESSAGE_TOO_LARGE);
        return current;
      }
      if (current.length + next.length > ACP_MAX_IMAGES_PER_MESSAGE) {
        setActionError(
          `이미지는 한 번에 최대 ${ACP_MAX_IMAGES_PER_MESSAGE}장까지 첨부할 수 있어요.`
        );
      }
      return merged;
    });
  }, []);

  const handleFileChange = (event: ChangeEvent<HTMLInputElement>) => {
    if (event.target.files) void handleAddFiles(event.target.files);
    event.target.value = '';
  };

  const handlePaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    const files = Array.from(event.clipboardData.items)
      .filter((item) => item.kind === 'file' && item.type.startsWith('image/'))
      .map((item) => item.getAsFile())
      .filter((file): file is File => file !== null);
    if (files.length > 0) {
      event.preventDefault();
      void handleAddFiles(files);
    }
  };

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
          setActionError(MESSAGE_TOO_LARGE);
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

  const handleRenameSubmit = useCallback(async () => {
    if (!renamingSession || mutatingSession) return;
    const title = renameTitle.trim();
    if (!title) return;
    setMutatingSession(true);
    try {
      await callEndpoint(acpEndpoints.updateSession, { id: renamingSession.id, title });
      setRenamingSession(null);
      await queryClient.invalidateQueries({ queryKey: queryKeys.acpSessionsPrefix });
    } catch (cause) {
      setActionError(toUiMessage(cause, '대화 이름을 바꾸지 못했어요.'));
    } finally {
      setMutatingSession(false);
    }
  }, [renamingSession, renameTitle, mutatingSession, queryClient]);

  const handleDeleteConfirm = useCallback(async () => {
    if (!deletingSession || mutatingSession) return;
    setMutatingSession(true);
    try {
      const targetId = deletingSession.id;
      await callEndpoint(acpEndpoints.deleteSession, { id: targetId });
      forgetAcpSessionById(targetId);
      setDeletingSession(null);
      if (selectedSessionId === targetId) {
        setSelectedSessionId(null);
        setNewSession(buildDraftSession(acpStatus));
      }
      await queryClient.invalidateQueries({ queryKey: queryKeys.acpSessionsPrefix });
    } catch (cause) {
      setActionError(toUiMessage(cause, '대화를 삭제하지 못했어요.'));
    } finally {
      setMutatingSession(false);
    }
  }, [deletingSession, mutatingSession, selectedSessionId, queryClient, acpStatus]);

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
  const usageRatio = usage && usage.size > 0 ? Math.min(1, usage.used / usage.size) : 0;
  const canSend =
    (draft.trim().length > 0 || images.length > 0) && !acpBlocked && !switchingDisabled;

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
            <button type="button" onClick={() => renameSession(activeSession)}>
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
              onClick={() => setDeletingSession(activeSession)}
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
            onRename={renameSession}
            onDelete={setDeletingSession}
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

      <div className="helper-composer">
        {actionError && (
          <NoticeBanner compact tone="error">
            {actionError}
          </NoticeBanner>
        )}
        {unsent && (
          <NoticeBanner compact>
            {'전송을 확인하지 못한 이전 요청이 있어요. '}
            <button
              type="button"
              className="link-button"
              disabled={switchingDisabled}
              onClick={() => {
                setComposer((current) => ({
                  draft: [current.unsent, current.draft].filter(Boolean).join('\n\n'),
                  unsent: '',
                }));
                requestAnimationFrame(() => textareaRef.current?.focus());
              }}
            >
              {draft ? '입력 앞에 붙이기' : '입력창에 복원'}
            </button>
          </NoticeBanner>
        )}
        {(attachedEditor || effectiveLiveEditor || attachedSelection || images.length > 0) && (
          <div className="acp-handoff-strip">
            {attachedEditor && (
              <div className="acp-handoff-chip">
                <span>
                  {attachedEditor.focus
                    ? `${attachedEditor.payload.title}: ${editorHelperSubject(attachedEditor.focus)}`
                    : `편집 자료: ${attachedEditor.payload.title}`}
                </span>
                {attachedEditor.payload.source === 'unsaved' && <small>{'미저장'}</small>}
                <IconButton
                  icon={CloseIcon}
                  size={14}
                  label={'편집 자료 첨부 해제'}
                  onClick={() => {
                    setExplicitEditor(null);
                    actions.dispatch({ type: 'CLEAR_HELPER_RESOURCE' });
                  }}
                />
              </div>
            )}
            {!attachedEditor && effectiveLiveEditor && (
              <div className="acp-handoff-chip">
                <span>{formatOpenEditorLabel(effectiveLiveEditor)}</span>
                {effectiveLiveEditor.dirty && <small>{'미저장'}</small>}
                <IconButton
                  icon={CloseIcon}
                  size={14}
                  label={'열린 자료 컨텍스트 제외'}
                  onClick={() => setDismissedEditorKey(effectiveLiveEditor.editorKey)}
                />
              </div>
            )}
            {attachedSelection && (
              <div className="acp-handoff-chip">
                <span>{`선택한 원문 (${attachedSelection.text.length}자)`}</span>
                <IconButton
                  icon={CloseIcon}
                  size={14}
                  label={'선택 원문 해제'}
                  onClick={() => setAttachedSelection(null)}
                />
              </div>
            )}
            {editorSuggestions.length > 0 && (
              <div className="acp-suggestion-row">
                {editorSuggestions.map((suggestion) => (
                  <button
                    key={suggestion}
                    type="button"
                    className="acp-suggestion-chip"
                    disabled={running || switchingDisabled || acpBlocked}
                    onClick={() => void handleSend(suggestion, { preserveDraft: true })}
                  >
                    {suggestion}
                  </button>
                ))}
              </div>
            )}
            {images.length > 0 && (
              <div className="acp-composer-images" aria-label={'첨부된 이미지'}>
                {images.map((image, index) => (
                  <div key={`${image.name ?? 'image'}-${index}`} className="acp-composer-image">
                    <img
                      src={`data:${image.mimeType};base64,${image.data}`}
                      alt={image.name ?? `첨부 이미지 ${index + 1}`}
                    />
                    <button
                      type="button"
                      className="acp-composer-image-remove"
                      aria-label={'첨부 이미지 제거'}
                      onClick={() =>
                        setImages((current) =>
                          current.filter((_, itemIndex) => itemIndex !== index)
                        )
                      }
                    >
                      <CloseIcon size={12} aria-hidden="true" />
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        <div className="composer-surface acp-composer-box">
          <ComposerInput
            inputRef={textareaRef}
            className="acp-composer-input"
            value={draft}
            disabled={acpBlocked}
            placeholder={'도우미에게 요청…'}
            aria-label={'도우미 요청 입력'}
            enterSend={enterSend}
            resetKey={`${scopeKey}:${selectedSessionId ?? 'new'}`}
            onSend={(value) => void handleSend(value)}
            onChange={(event) => setDraft(event.target.value)}
            onPaste={handlePaste}
          />
          <div className="acp-composer-bar">
            <div className="acp-composer-controls">
              <input
                ref={fileInputRef}
                type="file"
                accept="image/png,image/jpeg,image/webp,image/gif"
                multiple
                hidden
                onChange={handleFileChange}
              />
              <IconButton
                icon={ImageAddIcon}
                label={'이미지 첨부'}
                size={18}
                disabled={acpBlocked || images.length >= ACP_MAX_IMAGES_PER_MESSAGE}
                onClick={() => fileInputRef.current?.click()}
              />

              {session && acpStatus && (
                <button
                  type="button"
                  className="acp-model-trigger"
                  aria-label={`도우미 모델 선택: ${selectedModelLabel}`}
                  aria-haspopup="dialog"
                  aria-expanded={modelPickerOpen}
                  disabled={running || switchingDisabled}
                  onClick={() => setModelPickerOpen(true)}
                >
                  <span className="acp-model-trigger-name">{selectedModelLabel}</span>
                  <DropdownIcon size={14} aria-hidden="true" />
                </button>
              )}

              {thoughtOption && thoughtOption.options.length > 0 && (
                <select
                  className="single-line-select acp-config-select acp-config-thought"
                  aria-label={'사고 수준 선택'}
                  value={selectedThoughtValue}
                  disabled={running || switchingDisabled || acpBlocked}
                  onChange={(event) => void changeConfig({ thoughtLevel: event.target.value })}
                >
                  <button type="button">
                    <span>
                      {formatAcpThoughtLabel(
                        selectedThoughtValue,
                        thoughtOption.options.find(
                          (choice) => choice.value === selectedThoughtValue
                        )?.name
                      )}
                    </span>
                  </button>
                  {thoughtOption.options.map((choice) => (
                    <option key={choice.value} value={choice.value}>
                      {formatAcpThoughtLabel(choice.value, choice.name)}
                    </option>
                  ))}
                </select>
              )}

              {usage && usage.size > 0 && (
                <div
                  className={`acp-usage-meter${usageRatio >= 0.8 ? ' is-high' : ''}`}
                  title={`컨텍스트 사용량 ${usage.used.toLocaleString('ko-KR')} / ${usage.size.toLocaleString('ko-KR')}`}
                >
                  <span className="acp-usage-label">
                    {`${formatCompactTokens(usage.used)} / ${formatCompactTokens(usage.size)}`}
                  </span>
                  <span
                    className="acp-usage-track"
                    role="progressbar"
                    aria-label={'컨텍스트 사용량'}
                    aria-valuenow={Math.round(usageRatio * 100)}
                    aria-valuemin={0}
                    aria-valuemax={100}
                  >
                    <span
                      className="acp-usage-fill"
                      style={{ width: `${Math.round(usageRatio * 100)}%` }}
                    />
                  </span>
                </div>
              )}
            </div>

            {running ? (
              <button
                type="button"
                aria-label={'응답 중단'}
                title={'응답 중단'}
                className="send-button"
                onClick={() => void handleCancel()}
              >
                <StopIcon size={18} aria-hidden="true" />
              </button>
            ) : (
              <button
                type="button"
                aria-label={'요청 보내기'}
                title={`보내기 (${sendKeyLabel(enterSend)})`}
                className="send-button"
                disabled={!canSend}
                onClick={() => void handleSend()}
              >
                <SendIcon size={20} aria-hidden="true" />
              </button>
            )}
          </div>
        </div>
      </div>

      {session && acpStatus && (
        <AcpModelPicker
          open={modelPickerOpen}
          scopeKey={`${scopeKey}:${selectedSessionId ?? 'new'}`}
          status={acpStatus}
          currentConfigOptions={configOptions}
          selectedModelId={selectedModelValue}
          disabled={running || switchingDisabled}
          onSelectModel={(modelId) => void changeConfig({ modelId })}
          onOpenSettings={() => actions.openSettingsTab('agent-permissions')}
          onClose={() => setModelPickerOpen(false)}
        />
      )}

      <Dialog
        open={renamingSession !== null}
        title={'도우미 대화 이름 바꾸기'}
        onClose={() => {
          if (!mutatingSession) setRenamingSession(null);
        }}
      >
        <form
          className="acp-rename-form"
          onSubmit={(event) => {
            event.preventDefault();
            void handleRenameSubmit();
          }}
        >
          <input
            type="text"
            value={renameTitle}
            maxLength={200}
            autoFocus
            aria-label={'새 대화 이름'}
            onChange={(event) => setRenameTitle(event.target.value)}
          />
          <div className="form-actions">
            <button
              type="button"
              className="secondary"
              disabled={mutatingSession}
              onClick={() => setRenamingSession(null)}
            >
              {'취소'}
            </button>
            <button
              type="submit"
              className="primary"
              disabled={mutatingSession || !renameTitle.trim()}
            >
              {'저장'}
            </button>
          </div>
        </form>
      </Dialog>

      <ConfirmDialog
        open={open && pendingDraft !== null}
        title={'도우미 요청을 바꿀까요?'}
        body={'작성 중인 요청과 첨부를 지우고 새 요청을 입력해요. 바로 보내지는 않아요.'}
        action={'요청 바꾸기'}
        disabled={sending}
        onCancel={() => setPendingDraft(null)}
        onConfirm={() => pendingDraft && applyHandoff(pendingDraft)}
      />

      <ConfirmDialog
        open={deletingSession !== null}
        title={'도우미 대화 삭제'}
        body={
          deletingSession
            ? `‘${deletingSession.title}’ 대화를 삭제할까요? 삭제한 대화는 되돌릴 수 없어요.`
            : ''
        }
        action={'삭제'}
        busy={mutatingSession}
        onCancel={() => setDeletingSession(null)}
        onConfirm={() => void handleDeleteConfirm()}
      />
    </SidePanelHost>
  );
});
