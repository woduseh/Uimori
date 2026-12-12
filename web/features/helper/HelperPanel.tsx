import { ACP_MAX_IMAGE_BASE64_CHARS, ACP_MAX_IMAGES_PER_MESSAGE, acpEndpoints } from '#contracts';
import { Maximize2, Minimize2 } from 'lucide-react';
import {
  type ChangeEvent,
  type ClipboardEvent,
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
  type AcpEditorPayload,
  type AcpHarness,
  type AcpImageAttachment,
  type AcpImageMimeType,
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
import { SegmentedControl, type SegmentedOption } from '../../ui/SegmentedControl.js';
import { SidePanelHost } from '../../ui/SidePanelHost.js';
import {
  AddIcon,
  CloseIcon,
  DeleteIcon,
  DropdownIcon,
  EditIcon,
  HelperIcon,
  ImageAddIcon,
  RefreshIcon,
  SendIcon,
  SettingsIcon,
  StopIcon,
} from '../../ui/ui-icons.js';
import { useBottomFollow } from '../../ui/useBottomFollow.js';
import { useTextareaSubmit } from '../../ui/useTextareaSubmit.js';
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
import { AcpLoginCommand } from './AcpLoginCommand.js';
import { AcpMessageList } from './AcpMessageList.js';
import { AcpSidebarList } from './AcpSidebarList.js';
import {
  forgetAcpSessionById,
  readHelperPreference,
  rememberAcpSession,
  rememberHelperPreference,
  selectedAcpSession,
} from './acp-session-storage.js';
import { editorHelperSubject, editorHelperSuggestions } from './editor-helper.js';
import {
  harnessDescriptions,
  harnessLabels,
  harnessProblem,
  harnessShortLabels,
  harnessTabLabels,
  helperModelOption,
  isHarnessReady,
  pickInitialHarness,
} from './harness.js';
import { HelperModelPicker } from './HelperModelPicker.js';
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

type NewSession = {
  id: null;
  harness: AcpHarness;
  modelId?: string;
  thoughtLevel?: string;
};

function normalizeDraftSession(draft: NewSession, status: AcpStatus | null): NewSession {
  const harnessStatus = status?.harnesses.find((item) => item.harness === draft.harness);
  const options = harnessStatus?.configOptions ?? [];
  const models = helperModelOption(options);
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
    harness: draft.harness,
    ...(modelId ? { modelId } : {}),
    ...(thoughtLevel ? { thoughtLevel } : {}),
  };
}

function buildDraftSession(
  targetHarness: AcpHarness,
  status: AcpStatus | null,
  override?: { modelId?: string; thoughtLevel?: string }
): NewSession {
  const saved = readHelperPreference()?.models[targetHarness];
  const rawModel = override?.modelId ?? saved?.modelId;
  const rawThought =
    override?.thoughtLevel ??
    (override?.modelId && override.modelId !== saved?.modelId ? undefined : saved?.thoughtLevel);
  return normalizeDraftSession(
    {
      id: null,
      harness: targetHarness,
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
  const [newSession, setNewSession] = useState<NewSession | null>(null);
  const [modelPickerOpen, setModelPickerOpen] = useState(false);
  const [pendingSwitch, setPendingSwitch] = useState<NewSession | AcpSessionSummary | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [creating, setCreating] = useState(false);
  const [configuring, setConfiguring] = useState(false);
  const [reconnecting, setReconnecting] = useState(false);
  const [renamingSession, setRenamingSession] = useState<AcpSession | null>(null);
  const [renameTitle, setRenameTitle] = useState('');
  const [deletingSession, setDeletingSession] = useState<AcpSession | null>(null);
  const [mutatingSession, setMutatingSession] = useState(false);

  const handledHandoffEpoch = useRef(0);
  const lastScopeKey = useRef(scopeKey);
  const manualHarnessChoice = useRef(false);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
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
    if (lastScopeKey.current !== scopeKey) {
      lastScopeKey.current = scopeKey;
      manualHarnessChoice.current = false;
      const stored = selectedAcpSession(panelScope);
      setSelectedSessionId(stored);
      setNewSession(null);
      setModelPickerOpen(false);
      setPendingSwitch(null);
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
      const preferred = readHelperPreference()?.harness ?? null;
      const initialHarness = pickInitialHarness(acpStatus?.harnesses ?? [], preferred);
      setNewSession(buildDraftSession(initialHarness, acpStatus));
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
    const currentStatus = acpStatus.harnesses.find((item) => item.harness === newSession.harness);
    if (!manualHarnessChoice.current && !isHarnessReady(currentStatus)) {
      const preferred = readHelperPreference()?.harness ?? null;
      const fallback = pickInitialHarness(acpStatus.harnesses, preferred);
      if (fallback !== newSession.harness) {
        setNewSession(buildDraftSession(fallback, acpStatus));
        return;
      }
    }
    const normalized = normalizeDraftSession(newSession, acpStatus);
    if (
      normalized.modelId !== newSession.modelId ||
      normalized.thoughtLevel !== newSession.thoughtLevel
    ) {
      setNewSession(normalized);
    }
  }, [statusQuery.isSuccess, acpStatus, newSession, selectedSessionId]);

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

  const handoff = nav.state.helper.handoff;
  useEffect(() => {
    if (!handoff || handoff.epoch <= handledHandoffEpoch.current) return;
    handledHandoffEpoch.current = handoff.epoch;
    if (handoff.conversationId) {
      setNewSession(null);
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
  const detail = stream.detail?.session.id === selectedSessionId ? stream.detail : null;
  const session = detail?.session ?? activeSession ?? newSession;
  const harness = session?.harness;
  const harnessStatus = acpStatus?.harnesses.find((item) => item.harness === harness);
  const problem = harnessStatus && harnessProblem(harnessStatus);
  const acpBlocked = !harnessStatus || Boolean(problem) || Boolean(selectedSessionId && !detail);
  const switchingDisabled = sending || creating || configuring;
  const messages = detail?.messages ?? [];
  const running = detail?.running ?? false;
  const pendingPermissions = detail?.pendingPermissions ?? [];
  const usage: AcpUsageState | null = detail?.usage ?? null;

  const configOptions = useMemo(
    () =>
      detail?.configOptions && detail.configOptions.length > 0
        ? detail.configOptions
        : (harnessStatus?.configOptions ?? []),
    [detail?.configOptions, harnessStatus?.configOptions]
  );
  const modelOption = helperModelOption(configOptions);
  const selectedModelValue = session?.modelId ?? modelOption?.currentValue ?? '';
  const selectedModelChoice = modelOption?.options.find(
    (choice) => choice.value === selectedModelValue
  );
  const selectedModelLabel =
    selectedModelChoice?.name ?? (selectedModelValue || (problem ? '연결 필요' : '모델 선택'));
  const thoughtOption = acpThoughtOption(configOptions, selectedModelValue);
  const selectedThoughtValue = session?.thoughtLevel ?? thoughtOption?.currentValue ?? '';
  const otherReadyHarness = useMemo(
    () =>
      acpStatus?.harnesses.find((item) => item.harness !== harness && isHarnessReady(item)) ?? null,
    [acpStatus, harness]
  );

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

  const effectiveLiveEditor =
    !attachedEditor &&
    liveEditor &&
    dismissedEditorKey !== liveEditor.editorKey &&
    (s.destination === 'library' || panelScope.kind === 'library')
      ? liveEditor
      : null;

  function switchSession(next: NewSession | AcpSessionSummary) {
    if (next.id === null) {
      rememberHelperPreference(next.harness, {
        modelId: next.modelId,
        thoughtLevel: next.thoughtLevel,
      });
    }
    setNewSession(next.id === null ? next : null);
    setSelectedSessionId(next.id);
    rememberAcpSession(next.id === null ? panelScope : next.scope, next.id);
    if (expanded) actions.closeNavigationDrawer();
    setPendingSwitch(null);
    setActionError(null);
  }

  function handleSelectSession(next: NewSession | AcpSessionSummary) {
    if (switchingDisabled) return;
    if (
      next.harness !== harness &&
      (draft.trim().length > 0 || images.length > 0 || attachedEditor || attachedSelection)
    ) {
      setPendingSwitch(next);
      return;
    }
    switchSession(next);
  }

  const handleStartNewDraft = useCallback(
    (targetHarness?: AcpHarness, modelId?: string) => {
      if (switchingDisabled) return;
      if (targetHarness) manualHarnessChoice.current = true;
      const nextHarness =
        targetHarness ??
        (harness && isHarnessReady(harnessStatus)
          ? harness
          : pickInitialHarness(acpStatus?.harnesses ?? [], readHelperPreference()?.harness));
      const draftSession = buildDraftSession(
        nextHarness,
        acpStatus,
        modelId ? { modelId } : undefined
      );
      if (
        draftSession.harness !== harness &&
        (draft.trim().length > 0 || images.length > 0 || attachedEditor || attachedSelection)
      ) {
        setPendingSwitch(draftSession);
        return;
      }
      rememberHelperPreference(draftSession.harness, {
        modelId: draftSession.modelId,
        thoughtLevel: draftSession.thoughtLevel,
      });
      setNewSession(draftSession);
      setSelectedSessionId(null);
      rememberAcpSession(panelScope, null);
      if (expanded) actions.closeNavigationDrawer();
      setPendingSwitch(null);
      setActionError(null);
      requestAnimationFrame(() => textareaRef.current?.focus());
    },
    [
      switchingDisabled,
      harness,
      harnessStatus,
      acpStatus,
      draft,
      images.length,
      attachedEditor,
      attachedSelection,
      panelScope,
      expanded,
      actions,
    ]
  );

  const handleCreateSession = useCallback(async () => {
    if (switchingDisabled || acpBlocked || !session) return null;
    setCreating(true);
    setActionError(null);
    try {
      const created = (await callEndpoint(acpEndpoints.createSession, {
        scope: panelScope,
        harness: session.harness,
        ...(session.modelId ? { modelId: session.modelId } : {}),
        ...(session.thoughtLevel ? { thoughtLevel: session.thoughtLevel } : {}),
      })) as AcpSession;
      rememberHelperPreference(created.harness, {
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
      rememberHelperPreference(nextDraft.harness, {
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
      rememberHelperPreference(updated.harness, {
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
          setDraft((current) => (current ? current : sentDraft));
        }
      };
      sendingRef.current = true;
      setSending(true);
      setActionError(null);
      if (!preserveDraft) {
        setDraft('');
      }
      try {
        const payloadEditor =
          attachedEditor?.payload ??
          (effectiveLiveEditor ? buildPayloadFromLiveEditor(effectiveLiveEditor) : undefined);
        let targetId = selectedSessionId;
        if (!targetId) {
          const created = await handleCreateSession();
          if (!created) {
            restoreDraft();
            return;
          }
          targetId = created.id;
        }
        const payloadImages = sentImages.length > 0 ? sentImages : undefined;
        const payloadSelection = attachedSelection ?? undefined;
        await callEndpoint(acpEndpoints.sendMessage, {
          id: targetId,
          text,
          ...(payloadImages ? { images: payloadImages } : {}),
          ...(payloadEditor ? { editor: payloadEditor } : {}),
          ...(payloadSelection ? { selection: payloadSelection } : {}),
        });
        setImages((current) => (current === sentImages ? [] : current));
        setAttachedEditor(null);
        setAttachedSelection(null);
        actions.dispatch({ type: 'CLEAR_HELPER_RESOURCE' });
        bottomFollow.follow();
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
      switchingDisabled,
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
      const next = await callEndpoint(
        harness === 'agy' ? acpEndpoints.reconnect : acpEndpoints.readStatus,
        {}
      );
      queryClient.setQueryData(queryKeys.acpStatus, next);
      if (selectedSessionId) stream.refresh();
    } catch (cause) {
      setActionError(toUiMessage(cause, '도우미 연결을 다시 확인하지 못했어요.'));
    } finally {
      setReconnecting(false);
    }
  }, [reconnecting, harness, queryClient, selectedSessionId, stream]);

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
        setNewSession(buildDraftSession(deletingSession.harness, acpStatus));
      }
      await queryClient.invalidateQueries({ queryKey: queryKeys.acpSessionsPrefix });
    } catch (cause) {
      setActionError(toUiMessage(cause, '대화를 삭제하지 못했어요.'));
    } finally {
      setMutatingSession(false);
    }
  }, [deletingSession, mutatingSession, selectedSessionId, queryClient, acpStatus]);

  const composerSubmit = useTextareaSubmit({
    ref: textareaRef,
    enterSend,
    disabled: acpBlocked || switchingDisabled,
    resetKey: `${scopeKey}:${selectedSessionId ?? harness}`,
    onSubmit: (value) => {
      void handleSend(value);
    },
  });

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

  const launcherOptions = useMemo<SegmentedOption<AcpHarness>[]>(
    () =>
      (acpStatus?.harnesses ?? []).map((item) => {
        const ready = isHarnessReady(item);
        return {
          value: item.harness,
          label: harnessLabels[item.harness],
          content: (
            <span className="helper-launcher-segment">
              <span
                className={`helper-status-dot${ready ? ' is-ready' : ' is-issue'}`}
                aria-hidden="true"
              />
              <span>{harnessTabLabels[item.harness]}</span>
            </span>
          ),
        };
      }),
    [acpStatus?.harnesses]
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
              <span>
                {activeSession
                  ? activeSession.running
                    ? `${activeSession.title} (진행 중)`
                    : activeSession.title
                  : '새 대화'}
              </span>
            </button>
            {!selectedSessionId && <option value="">{'새 대화'}</option>}
            {sessions.map((item) => (
              <option key={item.id} value={item.id}>
                {`${item.title}${item.running ? ' (진행 중)' : ''} [${harnessShortLabels[item.harness]}]`}
              </option>
            ))}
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

          {actionError && <NoticeBanner tone="error">{actionError}</NoticeBanner>}

          {selectedSessionId && problem && harnessStatus && (
            <section className="acp-status-card" role="status">
              <div className="acp-status-card-head">
                <HelperIcon size={18} aria-hidden="true" />
                <h3>{problem.title}</h3>
              </div>
              <p>{problem.body}</p>
              {harnessStatus.state === 'login_required' && harnessStatus.loginCommand && (
                <AcpLoginCommand
                  className="acp-login-command"
                  command={harnessStatus.loginCommand}
                />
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
                  {reconnecting ? '연결 확인 중…' : harness === 'agy' ? '다시 연결' : '다시 확인'}
                </button>
                {otherReadyHarness && (
                  <button
                    type="button"
                    className="secondary"
                    disabled={switchingDisabled}
                    onClick={() => handleStartNewDraft(otherReadyHarness.harness)}
                  >
                    {`${harnessLabels[otherReadyHarness.harness]}로 새 대화`}
                  </button>
                )}
                <button
                  type="button"
                  className="secondary"
                  onClick={() => actions.openSettingsTab('agent-permissions')}
                >
                  {'에이전트와 구독 설정'}
                </button>
              </div>
            </section>
          )}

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
            !stream.loading &&
            (!selectedSessionId || !acpBlocked) && (
              <div className="helper-thread-empty">
                <div className="helper-start">
                  <p className="helper-start-scope">
                    <HelperIcon size={14} aria-hidden="true" />
                    <span>{currentScopeLabel}</span>
                  </p>

                  {!selectedSessionId && newSession && launcherOptions.length > 1 && (
                    <div className="helper-launcher">
                      <SegmentedControl<AcpHarness>
                        label={'도우미 구독 선택'}
                        value={newSession.harness}
                        onChange={(nextHarness) => handleStartNewDraft(nextHarness)}
                        disabled={switchingDisabled}
                        size="compact"
                        fullWidth
                        options={launcherOptions}
                      />
                      {!problem && harnessStatus && (
                        <div className="helper-launcher-summary">
                          <span className="helper-launcher-summary-copy">
                            <span
                              className={`helper-harness-badge is-harness-${newSession.harness}`}
                            >
                              {harnessShortLabels[newSession.harness]}
                            </span>
                            <span>
                              {harnessStatus.accountTier
                                ? `${harnessStatus.accountTier}, ${harnessDescriptions[newSession.harness]}`
                                : harnessDescriptions[newSession.harness]}
                            </span>
                          </span>
                          <button
                            type="button"
                            className="link-button"
                            disabled={switchingDisabled}
                            onClick={() => setModelPickerOpen(true)}
                          >
                            {'모델 바꾸기'}
                          </button>
                        </div>
                      )}
                    </div>
                  )}

                  {!selectedSessionId && problem && harnessStatus ? (
                    <section className="acp-status-card" role="status">
                      <div className="acp-status-card-head">
                        <HelperIcon size={18} aria-hidden="true" />
                        <h3>{problem.title}</h3>
                      </div>
                      <p>{problem.body}</p>
                      {harnessStatus.state === 'login_required' && harnessStatus.loginCommand && (
                        <AcpLoginCommand
                          className="acp-login-command"
                          command={harnessStatus.loginCommand}
                        />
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
                          {reconnecting
                            ? '연결 확인 중…'
                            : harness === 'agy'
                              ? '다시 연결'
                              : '다시 확인'}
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
                  ) : (
                    !acpBlocked && (
                      <>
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
                      </>
                    )
                  )}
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
                    disabled={running || switchingDisabled || acpBlocked}
                    onClick={() => void handleSend(suggestion, { preserveDraft: true })}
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
            {...composerSubmit}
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

              {harness && acpStatus && (
                <button
                  type="button"
                  className={`acp-model-trigger is-harness-${harness}`}
                  aria-label={`도우미 모델 선택: ${harnessLabels[harness]} ${selectedModelLabel}`}
                  aria-haspopup="dialog"
                  aria-expanded={modelPickerOpen}
                  disabled={running || switchingDisabled}
                  onClick={() => setModelPickerOpen(true)}
                >
                  <span className={`helper-harness-badge is-harness-${harness}`}>
                    {harnessShortLabels[harness]}
                  </span>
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

      {harness && acpStatus && (
        <HelperModelPicker
          open={modelPickerOpen}
          scopeKey={`${scopeKey}:${selectedSessionId ?? 'new'}:${harness}`}
          mode={selectedSessionId ? 'session' : 'new'}
          harnesses={acpStatus.harnesses}
          currentHarness={harness}
          currentConfigOptions={configOptions}
          selectedModelId={selectedModelValue}
          disabled={running || switchingDisabled}
          onSelectSameHarness={(modelId) => void changeConfig({ modelId })}
          onSelectNewHarness={(nextHarness, modelId) => handleStartNewDraft(nextHarness, modelId)}
          onOpenSettings={() => actions.openSettingsTab('agent-permissions')}
          onClose={() => setModelPickerOpen(false)}
        />
      )}

      <Dialog
        open={pendingSwitch !== null}
        title={'작성 중인 요청을 옮길까요?'}
        onClose={() => setPendingSwitch(null)}
      >
        {pendingSwitch && (
          <>
            <p>
              {`입력한 내용과 첨부 자료를 ${harnessLabels[pendingSwitch.harness]}의 ${pendingSwitch.id ? '선택한 대화' : '새 대화'}로 옮길까요?`}
            </p>
            <div className="form-actions">
              <button type="button" className="secondary" onClick={() => setPendingSwitch(null)}>
                {'취소'}
              </button>
              <button
                type="button"
                className="primary"
                onClick={() => switchSession(pendingSwitch)}
              >
                {'옮기기'}
              </button>
            </div>
          </>
        )}
      </Dialog>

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
