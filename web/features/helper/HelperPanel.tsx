import { ACP_MAX_IMAGE_BASE64_CHARS, ACP_MAX_IMAGES_PER_MESSAGE, acpEndpoints } from '#contracts';
import { Check, Copy, Maximize2, Minimize2 } from 'lucide-react';
import {
  type ChangeEvent,
  type ClipboardEvent,
  type KeyboardEvent,
  memo,
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { createPortal } from 'react-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  type AcpConfigOption,
  type AcpEditorPayload,
  type AcpImageAttachment,
  type AcpImageMimeType,
  type AcpSelectionPayload,
  type AcpSession,
  type AcpSessionSummary,
  type AcpStatus,
  type AcpUsageState,
  acpScopeKey,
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
  CloseIcon,
  DeleteIcon,
  EditIcon,
  HelperIcon,
  ImageAddIcon,
  RefreshIcon,
  SendIcon,
  SettingsIcon,
  StopIcon,
} from '../../ui/ui-icons.js';
import { useBottomFollow } from '../../ui/useBottomFollow.js';
import { sendKeyLabel } from '../story/ChatComposer.js';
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
import { AcpMessageList } from './AcpMessageList.js';
import { AcpSidebarList } from './AcpSidebarList.js';
import {
  forgetAcpSessionById,
  rememberAcpSession,
  selectedAcpSession,
} from './acp-session-storage.js';
import { editorHelperSubject, editorHelperSuggestions } from './editor-helper.js';
import { useAcpSessionStream } from './useAcpSessionStream.js';
import './helper.css';

export type { HelperHandoff };

const SUPPORTED_IMAGE_MIME = new Set<AcpImageMimeType>([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
]);

const CHAT_STARTERS = [
  '지금까지 전개를 핵심 사건 중심으로 정리해 줘.',
  '다음 장면에서 자연스럽게 이어갈 전개 후보를 세 가지 제안해 줘.',
  '현재 채팅의 등장인물 관계와 말투를 점검해 줘.',
];

const LIBRARY_STARTERS = [
  '서재에 있는 봇과 모듈 구성을 정리해 줘.',
  '새 캐릭터 카드에 넣을 로어북 구조를 함께 설계해 줘.',
  '프롬프트 구성을 점검하고 다듬을 부분을 찾아 줘.',
];

function findConfigOption(
  options: AcpConfigOption[],
  key: 'model' | 'thought_level'
): AcpConfigOption | undefined {
  return options.find((item) => item.category === key || item.id === key);
}

function formatCompactTokens(value: number): string {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1).replace(/\.0$/u, '')}M`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(1).replace(/\.0$/u, '')}k`;
  return String(Math.round(value));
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

function isImeEvent(event: KeyboardEvent): boolean {
  return event.nativeEvent.isComposing || event.keyCode === 229;
}

function formatOpenEditorLabel(editor: ActiveEditorContext): string {
  const dirtySuffix = editor.dirty ? ' (미저장)' : '';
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
    return `${prefix}: ${editor.title}${dirtySuffix}`;
  }
  if (editor.kind === 'prompt-preset') return `열린 프롬프트: ${editor.title}${dirtySuffix}`;
  if (editor.kind === 'prompt-workspace') return `열린 기본 프롬프트${dirtySuffix}`;
  if (editor.kind === 'theme') return `열린 테마: ${editor.title}${dirtySuffix}`;
  return `열린 삽화 프리셋: ${editor.title}${dirtySuffix}`;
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

function acpBlockedCopy(status: AcpStatus): { title: string; body: string } {
  if (status.state === 'login_required') {
    return {
      title: 'Antigravity 로그인이 필요해요',
      body: '서버에서 아래 명령으로 한 번 로그인하면 바로 도우미를 쓸 수 있어요.',
    };
  }
  if (status.state === 'missing') {
    return {
      title: 'Antigravity CLI를 찾지 못했어요',
      body: `서버에 실행 파일(${status.executable})이 설치되어 있는지 확인해 주세요.`,
    };
  }
  return {
    title: 'Antigravity 연결을 확인해 주세요',
    body: status.error || '도우미 연결 과정에서 오류가 발생했어요. 다시 연결을 시도해 주세요.',
  };
}

type Props = {
  open: boolean;
  tabs?: (close: () => void) => ReactNode;
};

export const HelperPanel = memo(function HelperPanel({ open, tabs }: Props) {
  const { compact, enterSend } = usePresentation();
  const { s } = useStoryContext();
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
    staleTime: 15_000,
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
  const [draft, setDraft] = useState('');
  const [images, setImages] = useState<AcpImageAttachment[]>([]);
  const [attachedEditor, setAttachedEditor] = useState<{
    payload: AcpEditorPayload;
    focus?: EditorFocus;
  } | null>(null);
  const [dismissedEditorKey, setDismissedEditorKey] = useState<string | null>(null);
  const [attachedSelection, setAttachedSelection] = useState<AcpSelectionPayload | null>(null);
  const liveEditor = useActiveEditorContext();
  const [preferredModelId, setPreferredModelId] = useState<string | undefined>(undefined);
  const [preferredThoughtLevel, setPreferredThoughtLevel] = useState<string | undefined>(undefined);
  const [actionError, setActionError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [creating, setCreating] = useState(false);
  const [reconnecting, setReconnecting] = useState(false);
  const [copiedLogin, setCopiedLogin] = useState(false);
  const [renamingSession, setRenamingSession] = useState<AcpSession | null>(null);
  const [renameTitle, setRenameTitle] = useState('');
  const [deletingSession, setDeletingSession] = useState<AcpSession | null>(null);
  const [mutatingSession, setMutatingSession] = useState(false);

  const handledHandoffEpoch = useRef(0);
  const lastScopeKey = useRef(scopeKey);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const composingRef = useRef(false);
  const pendingImeSendRef = useRef<number | null>(null);
  const sendingRef = useRef(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const scrollerRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (dismissedEditorKey && liveEditor?.editorKey !== dismissedEditorKey) {
      setDismissedEditorKey(null);
    }
  }, [dismissedEditorKey, liveEditor?.editorKey]);

  useEffect(() => {
    return () => {
      if (pendingImeSendRef.current !== null) {
        window.clearTimeout(pendingImeSendRef.current);
        pendingImeSendRef.current = null;
      }
    };
  }, []);

  // Sync selected session when scope changes or session list loads.
  useEffect(() => {
    if (lastScopeKey.current !== scopeKey) {
      lastScopeKey.current = scopeKey;
      const stored = selectedAcpSession(panelScope);
      setSelectedSessionId(stored);
      setActionError(null);
    }
  }, [scopeKey, panelScope]);

  useEffect(() => {
    if (!sessionsQuery.isSuccess) return;
    if (selectedSessionId && sessions.some((item) => item.id === selectedSessionId)) return;
    const stored = selectedAcpSession(panelScope);
    if (stored && sessions.some((item) => item.id === stored)) {
      setSelectedSessionId(stored);
      return;
    }
    const next = sessions[0]?.id ?? null;
    setSelectedSessionId(next);
    if (next) rememberAcpSession(panelScope, next);
  }, [sessionsQuery.isSuccess, sessions, selectedSessionId, panelScope]);

  // Apply resource context from PromptLibrary ("도우미에게 묻기").
  const promptResource =
    s.destination === 'library' && nav.state.library.tab === 'prompts'
      ? nav.state.helper.resource
      : null;
  useEffect(() => {
    if (!promptResource) return;
    setAttachedEditor({
      payload: {
        targetId: promptResource.id,
        revision: promptResource.revision,
        title: promptResource.title,
        kind: 'prompt-preset',
        source: 'saved',
      },
    });
  }, [promptResource]);

  // Handle handoffs from editor, reader selection, chat settings, or tasks panel.
  const handoff = nav.state.helper.handoff;
  useEffect(() => {
    if (!handoff || handoff.epoch <= handledHandoffEpoch.current) return;
    handledHandoffEpoch.current = handoff.epoch;
    if (handoff.conversationId) {
      setSelectedSessionId(handoff.conversationId);
      rememberAcpSession(handoff.scope, handoff.conversationId);
    }
    if (handoff.kind === 'draft') {
      setDraft(handoff.text);
      setAttachedEditor(null);
      setAttachedSelection(null);
    } else if (handoff.kind === 'selection') {
      setAttachedSelection({
        sourceId: handoff.sourceId,
        sourceHash: handoff.sourceHash,
        text: handoff.text,
      });
      setAttachedEditor(null);
    } else if (handoff.kind === 'editor') {
      const snap = handoff.snapshot;
      setAttachedEditor({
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
  }, [handoff]);

  const activeSession = useMemo(
    () => sessions.find((item) => item.id === selectedSessionId) ?? null,
    [sessions, selectedSessionId]
  );

  const stream = useAcpSessionStream(selectedSessionId, open);
  const detail = stream.detail;
  const messages = detail?.messages ?? [];
  const running = detail?.running ?? false;
  const pendingPermissions = detail?.pendingPermissions ?? [];
  const usage: AcpUsageState | null = detail?.usage ?? null;

  const configOptions = useMemo(
    () =>
      detail?.configOptions && detail.configOptions.length > 0
        ? detail.configOptions
        : (acpStatus?.configOptions ?? []),
    [detail?.configOptions, acpStatus?.configOptions]
  );
  const modelOption = useMemo(() => findConfigOption(configOptions, 'model'), [configOptions]);
  const thoughtOption = useMemo(
    () => findConfigOption(configOptions, 'thought_level'),
    [configOptions]
  );

  const selectedModelValue =
    detail?.session.modelId ?? preferredModelId ?? modelOption?.currentValue ?? '';
  const selectedThoughtValue =
    detail?.session.thoughtLevel ?? preferredThoughtLevel ?? thoughtOption?.currentValue ?? '';

  const bottomFollow = useBottomFollow(scrollerRef, contentRef, open, true);

  useEffect(() => {
    if (open && selectedSessionId) bottomFollow.follow();
  }, [open, selectedSessionId, bottomFollow]);

  useEffect(() => {
    const node = textareaRef.current;
    if (!node) return;
    if (!draft) {
      node.style.height = '';
      return;
    }
    node.style.height = 'auto';
    node.style.height = `${Math.min(node.scrollHeight, 180)}px`;
  }, [draft]);

  const closePanel = useCallback(() => {
    actions.closeHelper();
  }, [actions]);

  const handleSelectSession = useCallback(
    (session: AcpSessionSummary) => {
      setSelectedSessionId(session.id);
      rememberAcpSession(session.scope, session.id);
      if (expanded) actions.closeNavigationDrawer();
      setActionError(null);
    },
    [expanded, actions]
  );

  const handleCreateSession = useCallback(async () => {
    if (creating) return null;
    setCreating(true);
    setActionError(null);
    try {
      const created = (await callEndpoint(acpEndpoints.createSession, {
        scope: panelScope,
        ...(preferredModelId ? { modelId: preferredModelId } : {}),
        ...(preferredThoughtLevel ? { thoughtLevel: preferredThoughtLevel } : {}),
      })) as AcpSession;
      setSelectedSessionId(created.id);
      rememberAcpSession(panelScope, created.id);
      await queryClient.invalidateQueries({ queryKey: queryKeys.acpSessionsPrefix });
      requestAnimationFrame(() => textareaRef.current?.focus());
      return created;
    } catch (cause) {
      setActionError(toUiMessage(cause, '새 도우미 대화를 만들지 못했어요.'));
      return null;
    } finally {
      setCreating(false);
    }
  }, [creating, panelScope, preferredModelId, preferredThoughtLevel, queryClient]);

  // Register sidebar "+" action for expanded workspace mode.
  useEffect(() => {
    actions.helperNavigationActions.current = {
      create: () => {
        void handleCreateSession();
      },
    };
    return () => {
      actions.helperNavigationActions.current = null;
    };
  }, [actions.helperNavigationActions, handleCreateSession]);

  const handleModelChange = useCallback(
    async (value: string) => {
      setPreferredModelId(value);
      if (!selectedSessionId) return;
      setActionError(null);
      try {
        await callEndpoint(acpEndpoints.updateSession, { id: selectedSessionId, modelId: value });
        await queryClient.invalidateQueries({ queryKey: queryKeys.acpSessionsPrefix });
      } catch (cause) {
        setActionError(toUiMessage(cause, '모델을 바꾸지 못했어요.'));
      }
    },
    [selectedSessionId, queryClient]
  );

  const handleThoughtChange = useCallback(
    async (value: string) => {
      setPreferredThoughtLevel(value);
      if (!selectedSessionId) return;
      setActionError(null);
      try {
        await callEndpoint(acpEndpoints.updateSession, {
          id: selectedSessionId,
          thoughtLevel: value,
        });
        await queryClient.invalidateQueries({ queryKey: queryKeys.acpSessionsPrefix });
      } catch (cause) {
        setActionError(toUiMessage(cause, '사고 수준을 바꾸지 못했어요.'));
      }
    },
    [selectedSessionId, queryClient]
  );

  const handleAddFiles = useCallback(async (files: FileList | File[]) => {
    const incoming = Array.from(files);
    if (!incoming.length) return;
    setActionError(null);
    const next: AcpImageAttachment[] = [];
    for (const file of incoming) {
      try {
        next.push(await readImageFile(file));
      } catch (cause) {
        setActionError(toUiMessage(cause, '이미지를 첨부하지 못했어요.'));
        return;
      }
    }
    setImages((current) => {
      const merged = [...current, ...next];
      if (merged.length > ACP_MAX_IMAGES_PER_MESSAGE) {
        setActionError(
          `이미지는 한 번에 최대 ${ACP_MAX_IMAGES_PER_MESSAGE}장까지 첨부할 수 있어요.`
        );
        return merged.slice(0, ACP_MAX_IMAGES_PER_MESSAGE);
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

  const effectiveLiveEditor =
    !attachedEditor &&
    liveEditor &&
    dismissedEditorKey !== liveEditor.editorKey &&
    (s.destination === 'library' || panelScope.kind === 'library')
      ? liveEditor
      : null;

  const acpBlocked =
    acpStatus !== null &&
    (acpStatus.state === 'missing' ||
      acpStatus.state === 'login_required' ||
      acpStatus.state === 'error');

  const handleSend = useCallback(
    async (overrideText?: string) => {
      const text = (overrideText ?? draft).trim();
      if (sendingRef.current || sending || running || acpBlocked) return;
      if (!text && images.length === 0) return;
      sendingRef.current = true;
      setSending(true);
      setActionError(null);
      try {
        let targetId = selectedSessionId;
        if (!targetId) {
          const created = await handleCreateSession();
          if (!created) return;
          targetId = created.id;
        }
        const payloadImages = images.length > 0 ? images : undefined;
        const payloadEditor =
          attachedEditor?.payload ??
          (effectiveLiveEditor ? buildPayloadFromLiveEditor(effectiveLiveEditor) : undefined);
        const payloadSelection = attachedSelection ?? undefined;
        await callEndpoint(acpEndpoints.sendMessage, {
          id: targetId,
          text,
          ...(payloadImages ? { images: payloadImages } : {}),
          ...(payloadEditor ? { editor: payloadEditor } : {}),
          ...(payloadSelection ? { selection: payloadSelection } : {}),
        });
        setDraft('');
        setImages([]);
        setAttachedEditor(null);
        setAttachedSelection(null);
        actions.dispatch({ type: 'CLEAR_HELPER_RESOURCE' });
        bottomFollow.follow();
        void queryClient.invalidateQueries({ queryKey: queryKeys.acpSessionsPrefix });
      } catch (cause) {
        setActionError(toUiMessage(cause, '메시지를 보내지 못했어요.'));
        void queryClient.invalidateQueries({ queryKey: queryKeys.acpStatus });
      } finally {
        sendingRef.current = false;
        setSending(false);
      }
    },
    [
      draft,
      sending,
      running,
      acpBlocked,
      images,
      selectedSessionId,
      handleCreateSession,
      attachedEditor,
      effectiveLiveEditor,
      attachedSelection,
      actions,
      bottomFollow,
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
      const next = (await callEndpoint(acpEndpoints.reconnect, {})) as AcpStatus;
      queryClient.setQueryData(queryKeys.acpStatus, next);
      if (selectedSessionId) stream.refresh();
    } catch (cause) {
      setActionError(toUiMessage(cause, 'Antigravity에 다시 연결하지 못했어요.'));
    } finally {
      setReconnecting(false);
    }
  }, [reconnecting, queryClient, selectedSessionId, stream]);

  const handleCopyLoginCommand = useCallback(async () => {
    if (!acpStatus?.loginCommand) return;
    try {
      await navigator.clipboard.writeText(acpStatus.loginCommand);
      setCopiedLogin(true);
      setTimeout(() => setCopiedLogin(false), 1800);
    } catch {
      setActionError('명령을 복사하지 못했어요.');
    }
  }, [acpStatus?.loginCommand]);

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
      if (selectedSessionId === targetId) setSelectedSessionId(null);
      await queryClient.invalidateQueries({ queryKey: queryKeys.acpSessionsPrefix });
    } catch (cause) {
      setActionError(toUiMessage(cause, '대화를 삭제하지 못했어요.'));
    } finally {
      setMutatingSession(false);
    }
  }, [deletingSession, mutatingSession, selectedSessionId, queryClient]);

  const handleComposerKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    const isEnter =
      event.key === 'Enter' ||
      event.key === '\n' ||
      event.code === 'Enter' ||
      event.code === 'NumpadEnter';
    if (!isEnter) return;
    const imeActive = isImeEvent(event) || composingRef.current;
    const modifierSend = (event.ctrlKey || event.metaKey) && !event.altKey;
    if (modifierSend) {
      event.preventDefault();
      if (imeActive) {
        if (pendingImeSendRef.current !== null) return;
        pendingImeSendRef.current = window.setTimeout(() => {
          pendingImeSendRef.current = null;
          void handleSend(textareaRef.current?.value);
        }, 0);
      } else {
        void handleSend(event.currentTarget.value);
      }
      return;
    }
    if (imeActive) return;
    if (enterSend && !event.shiftKey && !event.altKey) {
      event.preventDefault();
      void handleSend(event.currentTarget.value);
    }
  };

  const returnLabel =
    s.destination === 'story'
      ? s.detail?.chat.title
      : nav.state.library.tab === 'prompts'
        ? '프롬프트'
        : '서재';

  const currentScopeLabel =
    panelScope.kind === 'chat'
      ? (s.detail?.chat.title ?? '현재 채팅')
      : effectiveLiveEditor
        ? formatOpenEditorLabel(effectiveLiveEditor)
        : nav.state.library.tab === 'prompts'
          ? '프롬프트 작업'
          : '서재 작업';

  const editorSuggestions = useMemo(
    () => (attachedEditor?.focus ? editorHelperSuggestions(attachedEditor.focus) : []),
    [attachedEditor?.focus]
  );

  const starters = panelScope.kind === 'chat' ? CHAT_STARTERS : LIBRARY_STARTERS;
  const usageRatio = usage && usage.size > 0 ? Math.min(1, usage.used / usage.size) : 0;
  const canSend = (draft.trim().length > 0 || images.length > 0) && !acpBlocked && !sending;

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
            disabled={sessionsQuery.isPending}
            onChange={(event) => {
              const id = event.target.value;
              const match = sessions.find((item) => item.id === id);
              if (match) handleSelectSession(match);
            }}
          >
            <button type="button">
              <span>
                {activeSession
                  ? activeSession.running
                    ? `${activeSession.title} (진행 중)`
                    : activeSession.title
                  : '새 대화'}
              </span>
            </button>
            {sessions.length === 0 ? (
              <option value="">{'새 대화'}</option>
            ) : (
              sessions.map((session) => (
                <option key={session.id} value={session.id}>
                  {session.running ? `${session.title} (진행 중)` : session.title}
                </option>
              ))
            )}
          </select>
        </div>

        <IconButton
          icon={AddIcon}
          label={'새 도우미 대화'}
          disabled={creating || acpBlocked}
          onClick={() => void handleCreateSession()}
        />

        <ActionMenu label={'도우미 대화 메뉴'}>
          {activeSession && (
            <button
              type="button"
              onClick={() => {
                setRenamingSession(activeSession);
                setRenameTitle(activeSession.title);
              }}
            >
              <EditIcon size={16} aria-hidden="true" />
              {'대화 이름 바꾸기'}
            </button>
          )}
          <button type="button" onClick={() => actions.openSettingsTab('agent-permissions')}>
            <SettingsIcon size={16} aria-hidden="true" />
            {'에이전트와 MCP 설정'}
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
            searchRequest={nav.state.helper.searchRequest}
            onSelect={handleSelectSession}
            onRename={(session) => {
              setRenamingSession(session);
              setRenameTitle(session.title);
            }}
            onDelete={(session) => setDeletingSession(session)}
          />,
          navigationHost
        )}

      <div ref={scrollerRef} className="helper-messages" onScroll={bottomFollow.onScroll}>
        <div ref={contentRef} className="acp-messages-inner">
          {acpBlocked && acpStatus && (
            <section className="acp-status-card" role="status">
              <div className="acp-status-card-head">
                <HelperIcon size={18} aria-hidden="true" />
                <h3>{acpBlockedCopy(acpStatus).title}</h3>
              </div>
              <p>{acpBlockedCopy(acpStatus).body}</p>
              {acpStatus.state === 'login_required' && acpStatus.loginCommand && (
                <div className="acp-login-command">
                  <code>{acpStatus.loginCommand}</code>
                  <IconButton
                    icon={copiedLogin ? Check : Copy}
                    label={copiedLogin ? '로그인 명령 복사됨' : '로그인 명령 복사'}
                    size={16}
                    onClick={() => void handleCopyLoginCommand()}
                  />
                </div>
              )}
              <div className="acp-status-card-actions">
                <button
                  type="button"
                  className="primary"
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
                  {'에이전트와 MCP 설정'}
                </button>
              </div>
            </section>
          )}

          {stream.disconnected && selectedSessionId && !acpBlocked && (
            <NoticeBanner tone="info">
              {'실시간 연결이 잠시 끊겼어요. 자동으로 다시 연결하고 있어요.'}
            </NoticeBanner>
          )}

          {actionError && <NoticeBanner tone="error">{actionError}</NoticeBanner>}

          {selectedSessionId && stream.loading && !detail && (
            <LoadingState
              presentation="placeholder"
              loading
              error={null}
              label={'도우미 대화를 불러오는 중이에요…'}
            />
          )}

          {selectedSessionId && stream.error && !detail && (
            <NoticeBanner tone="error">
              {stream.error}{' '}
              <button type="button" className="link-button" onClick={stream.refresh}>
                {'다시 불러오기'}
              </button>
            </NoticeBanner>
          )}

          {messages.length > 0 ? (
            <AcpMessageList
              messages={messages}
              running={running}
              pendingPermissions={pendingPermissions}
              onRespondPermission={handleRespondPermission}
            />
          ) : (
            !acpBlocked &&
            !stream.loading && (
              <div className="helper-thread-empty">
                <div className="helper-start">
                  <p className="helper-start-scope">
                    <HelperIcon size={14} aria-hidden="true" />
                    <span>{currentScopeLabel}</span>
                  </p>
                  <p className="acp-start-copy">
                    {
                      '이야기 흐름 점검부터 로어북 정리, 프롬프트 다듬기, 장면 생성까지 함께 작업할 수 있어요.'
                    }
                  </p>
                  <ul className="helper-start-list">
                    {starters.map((prompt) => (
                      <li key={prompt}>
                        <button
                          type="button"
                          className="secondary"
                          onClick={() => {
                            setDraft(prompt);
                            requestAnimationFrame(() => textareaRef.current?.focus());
                          }}
                        >
                          {prompt}
                        </button>
                      </li>
                    ))}
                  </ul>
                </div>
              </div>
            )
          )}
        </div>
      </div>

      <div className="helper-composer">
        {(attachedEditor || effectiveLiveEditor || attachedSelection) && (
          <div className="acp-handoff-strip">
            {attachedEditor && (
              <div className="acp-handoff-chip">
                <span>
                  {attachedEditor.focus
                    ? `${attachedEditor.payload.title}: ${editorHelperSubject(attachedEditor.focus)}`
                    : `편집 자료: ${attachedEditor.payload.title}`}
                </span>
                <IconButton
                  icon={CloseIcon}
                  size={14}
                  label={'편집 자료 첨부 해제'}
                  onClick={() => {
                    setAttachedEditor(null);
                    actions.dispatch({ type: 'CLEAR_HELPER_RESOURCE' });
                  }}
                />
              </div>
            )}
            {!attachedEditor && effectiveLiveEditor && (
              <div className="acp-handoff-chip">
                <span>{formatOpenEditorLabel(effectiveLiveEditor)}</span>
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
                    disabled={running || sending || acpBlocked}
                    onClick={() => void handleSend(suggestion)}
                  >
                    {suggestion}
                  </button>
                ))}
              </div>
            )}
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
                    setImages((current) => current.filter((_, itemIndex) => itemIndex !== index))
                  }
                >
                  <CloseIcon size={12} aria-hidden="true" />
                </button>
              </div>
            ))}
          </div>
        )}

        <div className="acp-composer-box">
          <textarea
            ref={textareaRef}
            className="acp-composer-input"
            rows={1}
            value={draft}
            disabled={acpBlocked}
            placeholder={
              enterSend
                ? '도우미에게 요청을 입력하세요 (Enter 전송, Shift+Enter 줄바꿈)'
                : `도우미에게 요청을 입력하세요 (${sendKeyLabel(enterSend)} 전송)`
            }
            aria-label={'도우미 요청 입력'}
            onCompositionStart={() => {
              composingRef.current = true;
            }}
            onCompositionEnd={() => {
              composingRef.current = false;
            }}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={handleComposerKeyDown}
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

              {modelOption && modelOption.options.length > 0 && (
                <select
                  className="single-line-select acp-config-select"
                  aria-label={'도우미 모델 선택'}
                  value={selectedModelValue}
                  disabled={running || acpBlocked}
                  onChange={(event) => void handleModelChange(event.target.value)}
                >
                  <button type="button">
                    <span>
                      {modelOption.options.find((choice) => choice.value === selectedModelValue)
                        ?.name ?? selectedModelValue}
                    </span>
                  </button>
                  {modelOption.options.map((choice) => (
                    <option key={choice.value} value={choice.value}>
                      {choice.name}
                    </option>
                  ))}
                </select>
              )}

              {thoughtOption && thoughtOption.options.length > 0 && (
                <select
                  className="single-line-select acp-config-select acp-config-thought"
                  aria-label={'사고 수준 선택'}
                  value={selectedThoughtValue}
                  disabled={running || acpBlocked}
                  onChange={(event) => void handleThoughtChange(event.target.value)}
                >
                  <button type="button">
                    <span>
                      {thoughtOption.options.find((choice) => choice.value === selectedThoughtValue)
                        ?.name ?? selectedThoughtValue}
                    </span>
                  </button>
                  {thoughtOption.options.map((choice) => (
                    <option key={choice.value} value={choice.value}>
                      {choice.name}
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
              <IconButton
                icon={StopIcon}
                label={'응답 중단'}
                className="acp-stop-button"
                onClick={() => void handleCancel()}
              />
            ) : (
              <IconButton
                icon={SendIcon}
                label={'요청 보내기'}
                className="acp-send-button primary"
                disabled={!canSend}
                onClick={() => void handleSend()}
              />
            )}
          </div>
        </div>
      </div>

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
