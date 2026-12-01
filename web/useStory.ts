import { useCallback, useEffect, useEffectEvent, useMemo, useRef, useState } from 'react';
import {
  chatEndpoints,
  chatSettingsEndpoints,
  libraryEndpoints,
  readerEndpoints,
} from '#contracts';
import type { ChatOptionState } from '../core/chat-options.js';
import type { Content, CurrentPrompt } from '../core/product.js';
import {
  combinationOwner,
  matchesPromptCombination,
  mergePromptCombinationFixedValues,
} from '../core/prompt-combinations.js';
import { readerConversation } from '../core/reader-conversation.js';
import { readerTargetFromUrl, readerTargetUrl, type ReaderTarget } from '../core/reader-target.js';
import type { RequestImageUpload } from '../core/request-images.js';
import type { SceneDeletionResult } from '#contracts';
import type { ReaderDetail, RunReceipt } from '../core/types.js';
import { api, apiBinary, ApiError, callEndpoint, definiteRejection } from './api.js';
import { toUiMessage } from './api-errors.js';
import { subscribeAppHistory } from './app-history.js';
import { refValue } from './content-ref.js';
import { clearParkedQueue, useQueuedSend } from './features/story/useQueuedSend.js';
import { evictChatReaderCache, useReaderLoader } from './features/story/useReaderLoader.js';
import { useStoryDraft } from './features/story/useStoryDraft.js';
import { useStoryQueries } from './features/story/useStoryQueries.js';
import { requestChatFork } from './fork-request.js';
import { tryParseJson } from './json.js';
import { appQueryClient, queryKeys } from './lib/query-client.js';
import { isModelSelectable } from './model-selection.js';
import { readOptionalJson, writeOptionalStorage } from './optional-storage.js';
import type { QueuedHandoff } from './queued-send.js';
import {
  type ReaderNavigation,
  type ReaderNavigationAction,
  transitionReaderNavigation,
} from './reader-navigation.js';
import { storageKeys } from './storage-keys.js';
import { UiError } from './ui-error.js';
import { type Preflight, useCodexContentWarning } from './useCodexContentWarning.js';
import { usePromptWorkspace } from './usePromptWorkspace.js';
import { useStableHandler } from './useStableHandler.js';

const lastWorkspaceKey = storageKeys.lastWorkspace;
function semanticReaderTarget(search: string): ReaderTarget | null {
  const params = new URLSearchParams(search);
  return ['mode', 'anchor', 'contentHash', 'position'].some((key) => params.has(key))
    ? readerTargetFromUrl(search)
    : null;
}

function initialView(restore = false) {
  const params = new URLSearchParams(location.search);
  let chat = params.get('chat') || '';
  if (restore && !location.search && !location.hash) {
    const saved = readOptionalJson('local', lastWorkspaceKey, null) as {
      destination?: unknown;
      chatId?: unknown;
    } | null;
    if (saved?.destination === 'story' && typeof saved.chatId === 'string') chat = saved.chatId;
  }
  return {
    chat,
    source: params.get('source') || '',
    destination:
      chat && params.get('workspace') !== 'library' ? ('story' as const) : ('library' as const),
  };
}
type RunPayload = {
  retryOf?: string;
  retryMode?: 'replace' | 'copy';
  judgmentRecovery?: true;
  editedRequest?: boolean;
  loreContextReset?: boolean;
  request: string;
  requestImages?: RequestImageUpload[];
  expectedRevision: string | null;
  expectedSettingsRevision: number;
  expectedProfileRevision?: number;
};
type PendingCommand = {
  payload: string;
  id: string;
  preserveDraft?: boolean;
  startedAt?: string;
};
export type RequestActivity = {
  id: string;
  startedAt: string;
  runId?: string;
  status: 'sending' | 'accepted' | 'uncertain' | 'failed';
  confirmationBlocked?: boolean;
};
function readCommand(key: string): { record: PendingCommand; payload: RunPayload } | null {
  try {
    const record = tryParseJson(sessionStorage.getItem(key), null) as PendingCommand | null;
    if (
      !record ||
      typeof record.id !== 'string' ||
      !record.id ||
      typeof record.payload !== 'string'
    )
      return null;
    const payload = tryParseJson(record.payload, null) as RunPayload | null;
    if (
      !payload ||
      typeof payload.request !== 'string' ||
      (!payload.request.trim() && !payload.requestImages?.length && !payload.retryOf) ||
      !(payload.expectedRevision === null || typeof payload.expectedRevision === 'string') ||
      !Number.isInteger(payload.expectedSettingsRevision)
    )
      return null;
    if (
      payload.expectedProfileRevision !== undefined &&
      !Number.isInteger(payload.expectedProfileRevision)
    )
      return null;
    if (
      payload.judgmentRecovery !== undefined &&
      (payload.judgmentRecovery !== true || !payload.retryOf || payload.editedRequest)
    )
      return null;
    if (payload.retryOf !== undefined && (typeof payload.retryOf !== 'string' || !payload.retryOf))
      return null;
    if (
      payload.retryMode !== undefined &&
      (!payload.retryOf ||
        !['replace', 'copy'].includes(payload.retryMode) ||
        payload.judgmentRecovery)
    )
      return null;
    if (payload.editedRequest !== undefined && (payload.editedRequest !== true || !payload.retryOf))
      return null;
    if (payload.loreContextReset !== undefined && typeof payload.loreContextReset !== 'boolean')
      return null;
    return { record, payload };
  } catch {
    return null;
  }
}
function clearCommand(key: string, id: string) {
  if (readCommand(key)?.record.id === id) sessionStorage.removeItem(key);
}

type ErrorState = { error: string | null; code: string | null; fromLibrary?: true };
const noError: ErrorState = { error: null, code: null };
const caughtError = (cause: unknown, fallback?: string): ErrorState => ({
  error: toUiMessage(cause, fallback),
  code: cause instanceof ApiError ? cause.code : null,
});

export function useStory() {
  const {
    workspace: promptWorkspace,
    error: promptWorkspaceError,
    refresh: refreshPromptWorkspace,
  } = usePromptWorkspace();
  const [initial] = useState(() => initialView(true));
  const [view, setView] = useState<ReaderNavigation>(() => ({ ...initial, epoch: 0 }));
  const navigation = useRef(view);
  const { chat: selected, source: readSource, destination } = view;
  const viewKey = selected;
  const reader = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const [errorState, updateError] = useState<ErrorState>(noError);
  const error = errorState.error;
  const errorCode = errorState.code;
  const setError = useCallback((value: string | Error | null) => {
    updateError(
      value === null
        ? noError
        : typeof value === 'string'
          ? { error: value, code: null }
          : caughtError(value)
    );
  }, []);
  const setLibraryFailure = useCallback((cause: unknown) => {
    updateError((old) =>
      old.error && !old.fromLibrary ? old : { ...caughtError(cause), fromLibrary: true }
    );
  }, []);
  const clearLibraryError = useCallback(() => {
    updateError((old) => (old.fromLibrary ? noError : old));
  }, []);
  const setCaughtError = useCallback((cause: unknown, fallback?: string) => {
    updateError(caughtError(cause, fallback));
  }, []);
  const [notice, setNotice] = useState<string | null>(null);
  const [readerTarget, setReaderTarget] = useState<ReaderTarget | null>(() =>
    semanticReaderTarget(location.search)
  );
  const [submitting, setSubmitting] = useState<string[]>([]);
  const submitLocks = useRef(new Set<string>());
  const pendingDraftRevisions = useRef(new Map<string, number>());
  const cancelLocks = useRef(new Set<string>());
  const [cancelling, setCancelling] = useState<string[]>([]);
  const [requestActivities, setRequestActivities] = useState<Record<string, RequestActivity>>({});
  const [profileDirty, setProfileDirty] = useState(false);
  const [quickBusy, setQuickBusy] = useState(false);
  const codexWarning = useCodexContentWarning();

  const restoredViewRef = useRef({ reset: () => {} });
  const navigate = useCallback((action: ReaderNavigationAction) => {
    const previous = navigation.current;
    const next = transitionReaderNavigation(previous, action);
    navigation.current = next;
    if (next.epoch !== previous.epoch) restoredViewRef.current.reset();
    setView(next);
  }, []);

  const openTargetRef = useRef((_target: ReaderTarget, _replace?: boolean) => {});
  const queriesRef = useRef<{
    setChats: (
      updater: (old: import('../core/types.js').Chat[]) => import('../core/types.js').Chat[]
    ) => void;
    loadChats: () => Promise<void>;
    loadLibrary: () => Promise<void>;
  }>({
    setChats: () => {},
    loadChats: async () => {},
    loadLibrary: async () => {},
  });
  const resetForChatChange = useCallback(() => setProfileDirty(false), []);

  const loader = useReaderLoader({
    view,
    navigation,
    reader,
    readerTarget,
    setReaderTarget,
    navigate,
    openTarget: (target, replace) => openTargetRef.current(target, replace),
    setChats: useCallback((updater) => queriesRef.current.setChats(updater), []),
    loadChats: useCallback(() => queriesRef.current.loadChats(), []),
    loadLibrary: useCallback(() => queriesRef.current.loadLibrary(), []),
    setError,
    setCaughtError,
    setLibraryFailure,
    setNotice,
    onResetForChatChange: resetForChatChange,
  });
  restoredViewRef.current.reset = () => {
    loader.restoredView.current = '';
  };

  const queries = useStoryQueries({
    navigation,
    detail: loader.detail,
    navigate,
    onChatDeleted: loader.resetCacheForDeletedChat,
    onLibraryFailure: setLibraryFailure,
    onClearLibraryError: clearLibraryError,
    onError: setError,
  });
  queriesRef.current = {
    setChats: queries.setChats,
    loadChats: queries.loadChats,
    loadLibrary: queries.loadLibrary,
  };

  const detail = loader.detail;
  const { chats, chatsLoaded, library, libraryError, loadChats, loadLibrary, retryLibrary } =
    queries;

  useEffect(() => {
    if (destination === 'story' && (!selected || !detail)) return;
    writeOptionalStorage(
      'local',
      lastWorkspaceKey,
      JSON.stringify({
        destination,
        chatId: destination === 'story' ? selected : null,
      })
    );
  }, [destination, selected, detail]);
  useEffect(() => {
    if (initial.chat && !location.search && !location.hash)
      history.replaceState(null, '', `?${new URLSearchParams({ chat: initial.chat })}`);
  }, [initial]);

  const hasPendingCommand = useCallback(
    (chatId: string) => !!readCommand(storageKeys.command(chatId)),
    []
  );
  const restoreParkedRef = useRef((_chatId: string) => {});
  const draft = useStoryDraft({
    selected,
    viewKey,
    viewEpoch: view.epoch,
    detail,
    navigation,
    input,
    submitLocks,
    hasPendingCommand,
    onRestoreParked: (chatId) => restoreParkedRef.current(chatId),
    setError,
  });

  const sources = useMemo(() => detail?.sources ?? [], [detail]);
  const visibleRuns = useMemo(
    () => detail?.runs.filter((run) => !run.supersededBy) ?? [],
    [detail?.runs]
  );
  const conversation = useMemo(() => {
    const visibleIds = new Set(visibleRuns.map((visible) => visible.id));
    const pendingRunIds = detail?.reader.pendingRunIds;
    return readerConversation(
      sources,
      (detail?.runs ?? []).filter(
        (run) =>
          run.sourceRevision ||
          (visibleIds.has(run.id) && (!pendingRunIds || pendingRunIds.includes(run.id)))
      )
    );
  }, [sources, detail?.runs, detail?.reader.pendingRunIds, visibleRuns]);
  const activeRun = () => visibleRuns.find((run) => ['queued', 'running'].includes(run.status));
  const active = activeRun();

  const queue = useQueuedSend({
    selected,
    viewKey,
    detail,
    navigation,
    currentDraftKey: draft.currentDraftKey,
    composerDraft: draft.composerDraft,
    draftIdentity: draft.draftIdentity,
    requestDraft: draft.requestDraft,
    draftKey: draft.draftKey,
    decoding: draft.decoding,
    loreResetDraft: draft.loreResetDraft,
    loreResetDraftRef: draft.loreResetDraftRef,
    submitLocks,
    hasPendingCommand,
    activeRun,
    currentChat: () => loader.readerCache.current?.detail.chat,
    editDraft: draft.editDraft,
    editLoreContextReset: draft.editLoreContextReset,
    acceptInputTranslation: (key) =>
      draft.inputTranslation.accepted(key, draft.inputTranslation.beginSend()),
    setNotice,
  });
  restoreParkedRef.current = queue.restoreParked;

  const refreshView = useCallback(
    async (id: string, incremental = false): Promise<void> => {
      await loader.refresh(id, incremental);
    },
    [loader.refresh]
  );

  const setViewUrl = (chat: string, source = '') => {
    const params = new URLSearchParams({ chat });
    if (source) params.set('source', source);
    history.pushState(null, '', `?${params}`);
  };
  const select = (id: string) => {
    loader.explicitReadingIntent.current = null;
    setReaderTarget(null);
    loader.savePosition();
    draft.rememberCursor();
    setViewUrl(id);
    navigate({ kind: 'chat', chat: id });
  };
  const chooseSource = (id: string, toEnd = false) => {
    loader.explicitReadingIntent.current = { chatId: selected, sourceId: id };
    setReaderTarget(null);
    loader.cancelNavigationScroll.current?.();
    loader.savePosition();
    navigate({ kind: 'source', source: id });
    loader.latestIntent.current = toEnd ? { epoch: navigation.current.epoch, source: id } : null;
    setViewUrl(selected, id);
    if (id === readSource) {
      const key = loader.currentView.current;
      const epoch = navigation.current.epoch;
      requestAnimationFrame(() => {
        const node = reader.current,
          target = document.getElementById(`source-${id}`);
        if (
          loader.currentView.current === key &&
          navigation.current.epoch === epoch &&
          node &&
          target &&
          node.contains(target)
        ) {
          loader.holdNavigationPosition(
            node,
            toEnd ? { kind: 'end' } : { kind: 'source', element: target }
          );
          loader.latestIntent.current = null;
          loader.restoredView.current = key;
        }
      });
    }
  };
  const storyUiFollow = useRef<{ chatId: string; runId: string; epoch: number } | null>(null);
  const beginStoryUiAdmission = () => {
    const { chat: chatId, epoch, destination: target } = navigation.current;
    return (run: RunReceipt) => {
      if (
        target !== 'story' ||
        run.chatId !== chatId ||
        navigation.current.chat !== chatId ||
        navigation.current.epoch !== epoch ||
        navigation.current.destination !== 'story'
      )
        return;
      storyUiFollow.current = null;
      if (run.sourceRevision) {
        chooseSource(run.sourceRevision, true);
      } else {
        chooseSource(run.parentRevision ?? '', true);
        if (run.status === 'queued' || run.status === 'running')
          storyUiFollow.current = { chatId, runId: run.id, epoch: navigation.current.epoch };
      }
    };
  };
  const followSource = useEffectEvent((sourceRevision: string) =>
    chooseSource(sourceRevision, true)
  );
  useEffect(() => {
    const follow = storyUiFollow.current;
    if (!follow) return;
    if (
      navigation.current.chat !== follow.chatId ||
      navigation.current.epoch !== follow.epoch ||
      view.epoch !== follow.epoch ||
      navigation.current.destination !== 'story'
    ) {
      storyUiFollow.current = null;
      return;
    }
    const run = detail?.runs.find((entry) => entry.id === follow.runId);
    if (!run) return;
    if (run.sourceRevision) {
      storyUiFollow.current = null;
      followSource(run.sourceRevision);
    } else if (!['queued', 'running'].includes(run.status)) storyUiFollow.current = null;
  }, [detail, view.epoch]);
  const sceneDeletionCompletion = (chatId: string) => {
    const epoch = navigation.current.epoch;
    return async (result: SceneDeletionResult) => {
      let reportEpoch = epoch;
      const current = () =>
        navigation.current.chat === chatId &&
        navigation.current.epoch === reportEpoch &&
        navigation.current.destination === 'story';
      try {
        if (current() && result.chatId === chatId) {
          chooseSource(result.headRevision ?? '', true);
          reportEpoch = navigation.current.epoch;
        }
        await loadChats();
      } catch (cause) {
        if (current()) setCaughtError(cause);
      }
    };
  };
  const openTarget = (target: ReaderTarget, replace = false) => {
    loader.explicitReadingIntent.current = replace
      ? null
      : { chatId: target.chatId, sourceId: target.sourceId };
    loader.cancelNavigationScroll.current?.();
    loader.savePosition();
    draft.rememberCursor();
    setReaderTarget({ ...target });
    writeOptionalStorage('session', storageKeys.readerMode(target.sourceId), target.representation);
    if (replace) history.replaceState(null, '', readerTargetUrl(target));
    else history.pushState(null, '', readerTargetUrl(target));
    navigate({
      kind: 'restore',
      view: {
        chat: target.chatId,
        source: target.sourceId,
        destination: 'story',
      },
    });
  };
  openTargetRef.current = openTarget;
  const chooseLatest = () => {
    const last = detail?.reader.navigation.at(-1);
    if (last) chooseSource(last.id, true);
  };
  useEffect(() => {
    const onPop = () => {
      loader.savePosition();
      draft.rememberCursor();
      setReaderTarget(semanticReaderTarget(location.search));
      navigate({ kind: 'restore', view: initialView() });
    };
    return subscribeAppHistory(onPop);
  }, [loader.savePosition, draft.rememberCursor, navigate]);
  function showLibrary() {
    loader.savePosition();
    history.pushState(null, '', '?workspace=library');
    navigate({ kind: 'library' });
  }
  function canReuseRun(id: string) {
    const run = visibleRuns.find((run) => run.id === id);
    return (
      !!run &&
      (!!run.request.trim() || !!run.snapshot.requestImages?.length) &&
      !run.opening &&
      ['completed', 'failed', 'cancelled', 'interrupted', 'refused', 'partial'].includes(run.status)
    );
  }
  const reuseBlocked =
    !!active ||
    submitting.includes(viewKey) ||
    quickBusy ||
    profileDirty ||
    !detail ||
    !!readCommand(storageKeys.command(selected));
  async function generate(
    retryRunId?: string,
    editedRequest?: string,
    judgmentRecovery = false,
    retryMode?: 'replace' | 'copy',
    queued?: QueuedHandoff
  ): Promise<boolean> {
    if (!detail || detail.chat.id !== selected || submitLocks.current.has(viewKey)) return false;
    if (editedRequest !== undefined && !retryRunId) return false;
    const retryRun = retryRunId ? visibleRuns.find((run) => run.id === retryRunId)! : undefined;
    const chat = detail.chat;
    const sentKey = draft.draftKey;
    const sentView = viewKey;
    const sentEpoch = navigation.current.epoch;
    const commandKey = storageKeys.command(chat.id);
    const previous = readCommand(commandKey);
    if (queued && previous) return false;
    if ((!previous && activeRun()) || (retryRunId && (reuseBlocked || !canReuseRun(retryRunId))))
      return false;
    if (
      draft.decoding.current ||
      (!previous &&
        !retryRun &&
        !queued &&
        !draft.composerDraft.read().trim() &&
        !draft.draftImages.length)
    )
      return false;
    if (
      editedRequest !== undefined &&
      !editedRequest.trim() &&
      !retryRun?.snapshot.requestImages?.length
    )
      return false;
    const sentDraftRevision =
      queued || previous || retryRun ? null : draft.draftIdentity.current.revision;
    const sentImages = queued ? [] : draft.requestDraft.current.images;
    const payload: RunPayload = previous?.payload ?? {
      request: editedRequest ?? retryRun?.request ?? queued?.text ?? draft.composerDraft.read(),
      ...(editedRequest !== undefined ? { editedRequest: true } : {}),
      ...(retryRun
        ? {
            retryOf: retryRun.id,
            ...(retryMode ? { retryMode } : {}),
            ...(judgmentRecovery ? { judgmentRecovery: true as const } : {}),
          }
        : {}),
      ...((
        retryRun
          ? retryRun.snapshot.loreContextReset
          : queued
            ? queued.loreContextReset
            : draft.loreResetDraft
      )
        ? { loreContextReset: true }
        : {}),
      expectedRevision: chat.headRevision,
      expectedSettingsRevision: chat.settingsRevision,
      ...(detail.profile ? { expectedProfileRevision: detail.profile.revision } : {}),
    };
    const sentTranslationId = queued ? undefined : draft.inputTranslation.beginSend();
    if (!previous && !payload.judgmentRecovery) {
      const preflight = {
        chatId: chat.id,
        role: 'main' as const,
        text: payload.request,
        ...((payload.requestImages?.length ??
        retryRun?.snapshot.requestImages?.length ??
        sentImages.length)
          ? {
              imageCount:
                payload.requestImages?.length ??
                retryRun?.snapshot.requestImages?.length ??
                sentImages.length,
            }
          : {}),
        ...(payload.retryOf ? { retryRunId: payload.retryOf } : {}),
      };
      const sendPreflight: Preflight = (signal) =>
        callEndpoint(readerEndpoints.preflightChatContent, preflight, signal);
      if (queued) {
        if (await codexWarning.needsConfirmation(sendPreflight)) {
          queued.state = 'confirmation';
          return false;
        }
      } else if (!(await codexWarning.check(sendPreflight, 'main'))) return false;
      const draftChanged =
        !retryRun &&
        !queued &&
        (draft.draftIdentity.current.revision !== sentDraftRevision ||
          draft.draftIdentity.current.text !== payload.request ||
          draft.loreResetDraftRef.current !== (payload.loreContextReset === true));
      if (
        loader.currentView.current !== sentView ||
        (queued ? queued.left : navigation.current.epoch !== sentEpoch) ||
        draftChanged
      )
        return false;
    }
    if (submitLocks.current.has(sentView)) return false;
    const preserveDraft = !!retryRun || !!queued || previous?.record.preserveDraft === true;
    const idempotencyKey = previous?.record.id ?? crypto.randomUUID();
    const startedAt = previous?.record.startedAt ?? new Date().toISOString();
    const track = (
      status: RequestActivity['status'],
      runId?: string,
      confirmationBlocked = false
    ) =>
      setRequestActivities((old) => ({
        ...old,
        [sentView]: { id: idempotencyKey, startedAt, status, runId, confirmationBlocked },
      }));
    submitLocks.current.add(sentView);
    setSubmitting([...submitLocks.current]);
    let uploadingImages = false;
    try {
      if (!previous && !retryRun && sentImages.length) {
        uploadingImages = true;
        payload.requestImages = [];
        for (const image of sentImages) {
          const uploaded = await apiBinary<{ uploadId: string; sha256: string }>(
            '/uploads',
            image.blob
          );
          payload.requestImages.push({
            uploadId: uploaded.uploadId,
            sha256: uploaded.sha256,
            name: image.name,
          });
        }
        if (
          loader.currentView.current !== sentView ||
          navigation.current.epoch !== sentEpoch ||
          draft.draftIdentity.current.revision !== sentDraftRevision
        ) {
          submitLocks.current.delete(sentView);
          setSubmitting([...submitLocks.current]);
          return false;
        }
      }
      uploadingImages = false;
      if (!previous && sessionStorage.getItem(commandKey)) {
        submitLocks.current.delete(sentView);
        setSubmitting([...submitLocks.current]);
        setError(
          '이전 요청 기록을 읽을 수 없어 새 요청을 보내지 않았어요. 기록을 보존한 상태로 복구가 필요해요.'
        );
        return false;
      }
      if (!preserveDraft && sentDraftRevision !== null)
        pendingDraftRevisions.current.set(idempotencyKey, sentDraftRevision);
      sessionStorage.setItem(
        commandKey,
        JSON.stringify({
          payload: JSON.stringify(payload),
          id: idempotencyKey,
          startedAt,
          ...(preserveDraft ? { preserveDraft: true } : {}),
        })
      );
      if (queued) {
        clearParkedQueue(chat.id);
        queued.state = 'committed';
      }
    } catch (cause) {
      submitLocks.current.delete(sentView);
      setSubmitting([...submitLocks.current]);
      if (loader.currentView.current === sentView && navigation.current.epoch === sentEpoch)
        setError(
          uploadingImages
            ? toUiMessage(cause, '이미지 업로드에 실패했어요.')
            : '요청 기록을 저장하지 못해 보내지 않았어요.'
        );
      return false;
    }
    track('sending');
    submitLocks.current.add(sentView);
    setSubmitting([...submitLocks.current]);
    setError(null);
    setNotice(null);
    let accepted = false;
    try {
      const admitted = payload.retryOf
        ? await api<RunReceipt>(
            `/runs/${encodeURIComponent(payload.retryOf)}/${payload.judgmentRecovery ? 'rejudge' : 'retry'}`,
            {
              idempotencyKey,
              ...(payload.editedRequest ? { request: payload.request } : {}),
              ...(payload.retryMode ? { mode: payload.retryMode } : {}),
            }
          )
        : await api<RunReceipt>(`/chats/${chat.id}/runs`, { ...payload, idempotencyKey });
      track('accepted', admitted.id);
      accepted = true;
      clearCommand(commandKey, idempotencyKey);
      if (!preserveDraft) draft.inputTranslation.accepted(sentKey, sentTranslationId);
      if (payload.editedRequest && payload.retryOf)
        sessionStorage.removeItem(storageKeys.requestEdit(payload.retryOf));
      if (!preserveDraft && payload.loreContextReset) {
        sessionStorage.removeItem(storageKeys.loreReset(sentKey));
        if (draft.currentDraftKey.current === sentKey) draft.setLoreResetDraft(false);
      }
      if (!preserveDraft) {
        const matchedRevision =
          sentDraftRevision ?? pendingDraftRevisions.current.get(idempotencyKey) ?? null;
        pendingDraftRevisions.current.delete(idempotencyKey);
        draft.clearAcceptedDraft(sentKey, payload.request, matchedRevision);
      }
      if (loader.currentView.current === sentView)
        setNotice(
          previous
            ? sessionStorage.getItem(sentKey)
              ? '이전 요청이 접수됐어요. 새 초안은 보내지 않았어요.'
              : '이전 요청이 접수된 것을 확인했어요.'
            : null
        );
      if (
        payload.retryOf &&
        admitted.chatId !== chat.id &&
        loader.currentView.current === sentView &&
        navigation.current.epoch === sentEpoch
      ) {
        await loadChats();
        select(admitted.chatId);
      }
    } catch (error) {
      const unresolved = !!previous || !definiteRejection(error);
      track(
        unresolved ? 'uncertain' : 'failed',
        undefined,
        !!previous && error instanceof ApiError && [404, 409].includes(error.status)
      );
      if (!unresolved) {
        clearCommand(commandKey, idempotencyKey);
        pendingDraftRevisions.current.delete(idempotencyKey);
      }
      if (!unresolved && queued) queued.state = 'rejected';
      if (loader.currentView.current === sentView)
        setCaughtError(error, '요청이 접수됐는지 확인하지 못했어요.');
    }
    try {
      await loader.refresh(chat.id);
    } catch {
      if (accepted && loader.currentView.current === sentView)
        setError('요청은 접수됐어요. 화면을 새로 불러오지 못해 연결을 확인하고 있어요.');
    } finally {
      submitLocks.current.delete(sentView);
      setSubmitting([...submitLocks.current]);
    }
    return accepted;
  }

  const forkLocks = useRef(new Set<string>());
  const [forking, setForking] = useState<string[]>([]);
  const [forkOrigin, setForkOrigin] = useState<{
    id: string;
    title: string | null;
    forkId: string;
  } | null>(null);
  async function fork(sourceId: string) {
    const chatId = selected;
    const epoch = navigation.current.epoch;
    const lock = `${chatId}:${sourceId}`;
    if (!detail || detail.chat.id !== chatId || !sourceId || forkLocks.current.has(lock)) return;
    forkLocks.current.add(lock);
    setForking([...forkLocks.current]);
    setError(null);
    try {
      const next = await requestChatFork(chatId, sourceId);
      queries.setChats((current) => [next, ...current.filter((chat) => chat.id !== next.id)]);
      if (navigation.current.chat === chatId && navigation.current.epoch === epoch) {
        setForkOrigin({
          id: chatId,
          title: chats.find((chat) => chat.id === chatId)?.title ?? null,
          forkId: next.id,
        });
        select(next.id);
      }
    } catch (error) {
      if (navigation.current.chat === chatId && navigation.current.epoch === epoch)
        setCaughtError(error, '채팅 분기를 확인하지 못했어요. 다시 누르면 같은 요청을 확인해요.');
    } finally {
      forkLocks.current.delete(lock);
      setForking([...forkLocks.current]);
    }
  }

  async function selectBranch(targetHeadRevision: string, focusSourceId?: string) {
    const chatId = selected;
    const epoch = navigation.current.epoch;
    if (!detail || detail.chat.id !== chatId || !targetHeadRevision) return;
    setError(null);
    try {
      const updated = (await callEndpoint(chatEndpoints.selectBranch, {
        chatId,
        targetHeadRevision,
        expectedHeadRevision: detail.chat.headRevision,
      })) as ReaderDetail['chat'];
      if (navigation.current.chat === chatId && navigation.current.epoch === epoch) {
        evictChatReaderCache(chatId);
        void appQueryClient.invalidateQueries({ queryKey: queryKeys.worldState(chatId) });
        queries.setChats((current) =>
          current.map((chat) => (chat.id === updated.id ? { ...chat, ...updated } : chat))
        );
        const focusId = focusSourceId || targetHeadRevision;
        chooseSource(focusId, !focusSourceId);
        if (focusId === readSource) {
          await refreshView(chatId);
        }
      }
    } catch (error) {
      if (navigation.current.chat === chatId && navigation.current.epoch === epoch) {
        setCaughtError(error, '갈림길을 전환하지 못했어요.');
      }
    }
  }

  async function rewindBranch(toSourceId: string | null) {
    const chatId = selected;
    const epoch = navigation.current.epoch;
    if (!detail || detail.chat.id !== chatId) return;
    setError(null);
    try {
      const updated = (await callEndpoint(chatEndpoints.rewindBranch, {
        chatId,
        toSourceId,
        expectedHeadRevision: detail.chat.headRevision,
      })) as ReaderDetail['chat'];
      if (navigation.current.chat === chatId && navigation.current.epoch === epoch) {
        evictChatReaderCache(chatId);
        void appQueryClient.invalidateQueries({ queryKey: queryKeys.worldState(chatId) });
        queries.setChats((current) =>
          current.map((chat) => (chat.id === updated.id ? { ...chat, ...updated } : chat))
        );
        if (toSourceId) {
          chooseSource(toSourceId, true);
          if (toSourceId === readSource) {
            await refreshView(chatId);
          }
        } else {
          select(chatId);
          await refreshView(chatId);
        }
        setNotice('여기서 새 갈림길을 이어 쓸 수 있어요. 기존 전개도 그대로 남아 있어요.');
        requestAnimationFrame(() => {
          document.querySelector<HTMLTextAreaElement>('.composer textarea')?.focus();
        });
      }
    } catch (error) {
      if (navigation.current.chat === chatId && navigation.current.epoch === epoch) {
        setCaughtError(error, '갈림길 지점으로 되돌리지 못했어요.');
      }
    }
  }
  async function copyChat(chatId: string) {
    const original = chats.find((chat) => chat.id === chatId);
    if (!original || [...forkLocks.current].some((key) => key.startsWith(`${chatId}:`))) return;
    const epoch = navigation.current.epoch;
    const lock = `${chatId}:${original.headRevision ?? 'empty'}`;
    forkLocks.current.add(lock);
    setForking([...forkLocks.current]);
    setError(null);
    try {
      const next = await requestChatFork(chatId, original.headRevision);
      queries.setChats((current) => [next, ...current.filter((chat) => chat.id !== next.id)]);
      if (navigation.current.epoch === epoch) {
        setForkOrigin({ id: chatId, title: original.title, forkId: next.id });
        select(next.id);
      }
    } catch (error) {
      if (navigation.current.epoch === epoch)
        setCaughtError(error, '채팅 복사 여부를 확인하지 못했어요.');
    } finally {
      forkLocks.current.delete(lock);
      setForking([...forkLocks.current]);
    }
  }

  const quickLock = useRef(false);
  const currentPrompt: CurrentPrompt | undefined = useMemo(
    () =>
      queries.pinnedPromptId
        ? queries.pinnedPrompt
          ? {
              presetId: queries.pinnedPrompt.id,
              title: queries.pinnedPrompt.title,
              program: queries.pinnedPrompt.program,
              values: queries.pinnedPrompt.values ?? {},
            }
          : undefined
        : promptWorkspace?.main,
    [queries.pinnedPromptId, queries.pinnedPrompt, promptWorkspace?.main]
  );
  async function quickChange(kind: 'combination' | 'persona' | 'module' | 'model', value: string) {
    if (
      !detail?.profile ||
      detail.chat.id !== selected ||
      !library ||
      profileDirty ||
      quickLock.current
    )
      return;
    const chatId = detail.chat.id;
    const profile = detail.profile;
    const epoch = navigation.current.epoch;
    quickLock.current = true;
    setQuickBusy(true);
    setError(null);
    setNotice(null);
    let modelWriteAttempted = false;
    let completion = '다음 요청에 적용할 설정을 저장했어요.';
    try {
      if (kind === 'model') {
        const model = library.models.find((item) => item.id === value);
        if (value && (!model || !isModelSelectable(model, library.models, library.connections)))
          throw new UiError('선택한 모델을 사용할 수 없어요.');
        if ((profile.pinned?.mainModel?.id ?? '') === value) return true;
        modelWriteAttempted = true;
        const { mainModel: _mainModel, ...pinned } = profile.pinned ?? {};
        await callEndpoint(chatEndpoints.updateProfile, {
          chatId,
          expectedRevision: profile.revision,
          image: profile.image,
          pinned: model ? { ...pinned, mainModel: { id: model.id } } : pinned,
        });
        if (navigation.current.chat !== chatId || navigation.current.epoch !== epoch) return false;
        try {
          const refreshed = await loader.refresh(chatId);
          if (refreshed && navigation.current.chat === chatId && navigation.current.epoch === epoch)
            setNotice('다음 요청에 적용할 설정을 저장했어요.');
        } catch {
          if (navigation.current.chat === chatId && navigation.current.epoch === epoch)
            setError('모델은 저장했지만 채팅을 불러오지 못했어요.');
        }
        return navigation.current.chat === chatId && navigation.current.epoch === epoch;
      }
      if (kind === 'combination') {
        const preset = library.promptCombinations?.find((c) => refValue(c) === value);
        if (
          !preset ||
          !promptWorkspace ||
          !currentPrompt ||
          !matchesPromptCombination(
            preset,
            combinationOwner(currentPrompt, 'main'),
            'main',
            currentPrompt.program
          )
        )
          throw new UiError('현재 프롬프트와 옵션 정의가 일치하는 옵션 프리셋을 선택해 주세요.');
        const state = (await callEndpoint(chatSettingsEndpoints.readOptions, {
          chatId,
        })) as ChatOptionState;
        if (
          !matchesPromptCombination(
            preset,
            combinationOwner(currentPrompt, 'main'),
            'main',
            state.program
          )
        )
          throw new UiError('채팅의 창작 프롬프트가 바뀌었어요. 옵션 프리셋을 다시 확인해 주세요.');
        await callEndpoint(chatSettingsEndpoints.fixOptions, {
          chatId,
          expectedRevision: state.revision,
          operationId: crypto.randomUUID(),
          binding: state.binding,
          values: mergePromptCombinationFixedValues(
            state.program,
            state.fixedValues,
            preset.values
          ),
        });
        dispatchEvent(new Event('chat-options-changed'));
        completion = `“${preset.title}” 옵션 프리셋을 적용했어요.`;
      } else if (kind === 'module') {
        let module = library.contents.find((item) => refValue(item) === value);
        if (!module) {
          const separator = value.lastIndexOf('@');
          const id = value.slice(0, separator);
          const revision = Number(value.slice(separator + 1));
          if (separator <= 0 || !Number.isSafeInteger(revision) || revision < 1)
            throw new UiError('추가할 모듈을 다시 선택해 주세요.');
          module = (await callEndpoint(libraryEndpoints.readContent, { id })) as Content;
        }
        if (navigation.current.chat !== chatId || navigation.current.epoch !== epoch) return false;
        if (!module.package && !module.hasPackage)
          throw new UiError('추가할 모듈을 찾지 못했어요. 서재를 다시 확인해 주세요.');
        const existing = profile.packageAttachments ?? [];
        if (existing.some((item) => item.id === module.id && item.role === 'module'))
          throw new UiError('이미 연결한 모듈이에요. 채팅 설정에서 확인해 주세요.');
        await callEndpoint(chatEndpoints.updateProfile, {
          chatId,
          expectedRevision: profile.revision,
          image: profile.image,
          packageAttachments: [
            ...existing,
            { id: module.id, revision: module.revision, role: 'module' },
          ],
        });
      } else {
        const contents = [...library.contents, ...queries.archivedContents];
        const persona = contents.find(
          (item) =>
            (item.kind === 'persona' || item.package || item.hasPackage) && refValue(item) === value
        );
        if (kind === 'persona' && value && !persona)
          throw new UiError('선택한 페르소나를 찾지 못했어요.');
        const packageAttachments =
          kind === 'persona'
            ? [...(profile.packageAttachments ?? [])]
                .filter((r) => r.role !== 'persona')
                .concat(
                  persona
                    ? [{ id: persona.id, revision: persona.revision, role: 'persona' as const }]
                    : []
                )
            : profile.packageAttachments;
        await callEndpoint(chatEndpoints.updateProfile, {
          chatId,
          expectedRevision: profile.revision,
          image: profile.image,
          packageAttachments,
        });
      }
      if (navigation.current.chat === chatId) setNotice(completion);
      await loader.refresh(chatId);
      return true;
    } catch (error) {
      if (
        navigation.current.chat === chatId &&
        (kind !== 'model' || navigation.current.epoch === epoch)
      )
        if (kind === 'model' && modelWriteAttempted && !definiteRejection(error))
          setError('모델 저장 결과를 확인하지 못했어요. 현재 선택을 확인해 주세요.');
        else setCaughtError(error, '설정을 저장하지 못했어요.');
      await loader.refresh(chatId).catch(() => undefined);
      return false;
    } finally {
      quickLock.current = false;
      setQuickBusy(false);
    }
  }

  async function dismissCancelledRun(runId: string) {
    const chatId = selected;
    const epoch = navigation.current.epoch;
    const accepted = await api<{ chatId: string; runId: string; readerDismissed: true }>(
      `/runs/${runId}/dismiss-reader`,
      {}
    );
    if (navigation.current.chat !== chatId || navigation.current.epoch !== epoch) return;
    loader.refreshVersion.current++;
    const cached = loader.readerCache.current;
    if (
      cached?.key === loader.readerQuery.current.key &&
      cached.detail.chat.id === accepted.chatId
    ) {
      const next: ReaderDetail = {
        ...cached.detail,
        runs: cached.detail.runs.map((run) =>
          run.id === accepted.runId ? { ...run, readerDismissed: true } : run
        ),
        reader: {
          ...cached.detail.reader,
          pendingRunIds: cached.detail.reader.pendingRunIds?.filter((id) => id !== accepted.runId),
        },
      };
      loader.updateCachedDetail(cached.key, next);
    }
    setNotice('화면에서 정리했어요. 요청과 일부 응답은 작업 기록에서 확인할 수 있어요.');
    void loader.refresh(chatId).catch(() => undefined);
  }

  async function cancelActive() {
    if (!active || cancelLocks.current.has(active.id)) return;
    const runId = active.id;
    const chatId = selected;
    const epoch = navigation.current.epoch;
    cancelLocks.current.add(runId);
    setCancelling([...cancelLocks.current]);
    try {
      await api(`/runs/${runId}/cancel`, {});
      await loader.refresh(chatId);
    } catch (caught) {
      if (navigation.current.chat === chatId && navigation.current.epoch === epoch)
        setCaughtError(caught, '원문 생성을 취소하지 못했어요.');
    } finally {
      cancelLocks.current.delete(runId);
      setCancelling([...cancelLocks.current]);
    }
  }

  const allContents = useMemo(
    () => [...(library?.contents ?? []), ...queries.archivedContents],
    [library?.contents, queries.archivedContents]
  );
  const requestImagePreviews = useMemo(
    () => draft.draftImages.map(({ name, width, height }) => ({ name, width, height })),
    [draft.draftImages]
  );
  const attachmentsReady =
    !!detail?.profile &&
    (detail.profile.packageAttachments ?? []).every((ref) =>
      allContents.some((item) => refValue(item) === refValue(ref))
    );
  const pendingCommand = selected ? readCommand(storageKeys.command(selected)) : null;
  function forgetPendingRequest(expectedId: string) {
    if (!selected || submitLocks.current.has(selected)) return false;
    const key = storageKeys.command(selected);
    try {
      if (readCommand(key)?.record.id !== expectedId) return false;
      clearCommand(key, expectedId);
    } catch {
      setError('이전 요청 기록을 지우지 못했어요. 브라우저 저장 공간을 확인해 주세요.');
      return false;
    }
    setRequestActivities((old) => {
      if (old[viewKey]?.id !== expectedId) return old;
      const next = { ...old };
      delete next[viewKey];
      return next;
    });
    setError(null);
    return true;
  }
  const hasPendingRequest = pendingCommand !== null;
  const pendingRequestText = pendingCommand ? pendingCommand.payload.request : null;
  const pendingEditedRunId = pendingCommand?.payload.editedRequest
    ? pendingCommand.payload.retryOf
    : undefined;
  const loreContextReset = pendingCommand
    ? pendingCommand.payload.loreContextReset === true
    : draft.loreResetDraft;
  const packageContent = (role: string) => {
    const r = detail?.profile?.packageAttachments?.find((r) => r.role === role);
    return r ? allContents.find((c) => refValue(c) === refValue(r)) : undefined;
  };
  const bot = packageContent('bot');
  const persona = packageContent('persona');
  const profileAsset = detail?.assets?.find((asset) => asset.allowedUse !== 'inline');
  const tasks = detail
    ? (detail.reader.activity?.filter((item) => ['running', 'queued'].includes(item.status))
        .length ??
      detail.runs.filter((run) => ['running', 'queued'].includes(run.status)).length +
        detail.reader.activeJobs)
    : 0;
  const trackedRequest = requestActivities[viewKey];
  const settledOutsideActivity =
    trackedRequest?.status === 'accepted' &&
    (!detail ||
      (!detail.runs.some(
        (run) => run.id === trackedRequest.runId && ['queued', 'running'].includes(run.status)
      ) &&
        !detail.reader.activity?.some((item) => item.id === trackedRequest.runId)));
  const pendingCommandId = pendingCommand?.record.id;
  const pendingCommandStartedAt = pendingCommand?.record.startedAt ?? '';
  const requestActivity = useMemo(
    () =>
      (settledOutsideActivity ? undefined : trackedRequest) ??
      (pendingCommandId
        ? {
            id: pendingCommandId,
            startedAt: pendingCommandStartedAt,
            status: 'uncertain' as const,
          }
        : undefined),
    [settledOutsideActivity, trackedRequest, pendingCommandId, pendingCommandStartedAt]
  );

  const dismissForkOrigin = useCallback(() => setForkOrigin(null), []);
  const selectStable = useStableHandler(select);
  const chooseSourceStable = useStableHandler(chooseSource);
  const beginStoryUiAdmissionStable = useStableHandler(beginStoryUiAdmission);
  const sceneDeletionCompletionStable = useStableHandler(sceneDeletionCompletion);
  const openTargetStable = useStableHandler(openTarget);
  const chooseLatestStable = useStableHandler(chooseLatest);
  const showLibraryStable = useStableHandler(showLibrary);
  const generateStable = useStableHandler(generate);
  const canReuseRunStable = useStableHandler(canReuseRun);
  const dismissCancelledRunStable = useStableHandler(dismissCancelledRun);
  const cancelActiveStable = useStableHandler(cancelActive);
  const forkStable = useStableHandler(fork);
  const selectBranchStable = useStableHandler(selectBranch);
  const rewindBranchStable = useStableHandler(rewindBranch);
  const copyChatStable = useStableHandler(copyChat);
  const quickChangeStable = useStableHandler(quickChange);
  const forgetPendingRequestStable = useStableHandler(forgetPendingRequest);

  const visibleDetail =
    loader.readerCache.current?.key === loader.readerQuery.current.key ? detail : null;
  const cancellingActive = !!active && cancelling.includes(active.id);
  const errorFromLibrary = !!errorState.fromLibrary;
  const pinnedPromptRevision = queries.pinnedPrompt?.revision;

  return useMemo(
    () => ({
      promptWorkspace,
      promptWorkspaceError,
      refreshPromptWorkspace,
      currentPrompt,
      pinnedPromptRevision,
      requestActivity,
      chats,
      chatsLoaded,
      selected,
      readSource,
      readingSourceStore: loader.readingSourceStore,
      detail: visibleDetail,
      readerLoading: loader.readerLoading,
      readerLoadError: loader.readerLoadError,
      library,
      libraryError,
      composerDraft: draft.composerDraft,
      draftImages: draft.draftImages,
      imagesDecoding: draft.imagesDecoding,
      requestImagePreviews,
      addDraftImages: draft.addDraftImages,
      removeDraftImage: draft.removeDraftImage,
      inputTranslation: draft.inputTranslation,
      codexWarning,
      error,
      errorCode,
      errorFromLibrary,
      notice,
      connected: loader.connected,
      nativeInteractionRevision: loader.nativeInteractionRevision,
      destination,
      profileDirty,
      quickBusy,
      reader,
      input,
      viewKey,
      active,
      cancelling: cancellingActive,
      cancelActive: cancelActiveStable,
      allContents,
      bot,
      persona,
      profileAsset,
      tasks,
      sources,
      visibleRuns,
      conversation,
      submitting,
      attachmentsReady,
      hasPendingRequest,
      pendingRequestText,
      queuedRequest: queue.queuedRequest,
      queueRequest: queue.queueRequest,
      cancelQueuedRequest: queue.cancelQueuedRequest,
      sendQueuedRequest: queue.sendQueuedRequest,
      queueNotice: queue.queueNotice,
      dismissQueueNotice: queue.dismissQueueNotice,
      pendingEditedRunId,
      forgetPendingRequest: forgetPendingRequestStable,
      loreContextReset,
      forking,
      forkOrigin,
      dismissForkOrigin,
      setError,
      setNotice,
      setProfileDirty,
      refresh: refreshView,
      loadChats,
      loadLibrary,
      retryLibrary,
      rememberCursor: draft.rememberCursor,
      editDraft: draft.editDraft,
      editLoreContextReset: draft.editLoreContextReset,
      select: selectStable,
      chooseSource: chooseSourceStable,
      beginStoryUiAdmission: beginStoryUiAdmissionStable,
      sceneDeletionCompletion: sceneDeletionCompletionStable,
      openTarget: openTargetStable,
      readerTarget,
      readingSync: loader.readingSync,
      chooseLatest: chooseLatestStable,
      showLibrary: showLibraryStable,
      generate: generateStable,
      canReuseRun: canReuseRunStable,
      dismissCancelledRun: dismissCancelledRunStable,
      reuseBlocked,
      fork: forkStable,
      selectBranch: selectBranchStable,
      rewindBranch: rewindBranchStable,
      copyChat: copyChatStable,
      quickChange: quickChangeStable,
    }),
    [
      promptWorkspace,
      promptWorkspaceError,
      refreshPromptWorkspace,
      currentPrompt,
      pinnedPromptRevision,
      requestActivity,
      chats,
      chatsLoaded,
      selected,
      readSource,
      loader.readingSourceStore,
      visibleDetail,
      loader.readerLoading,
      loader.readerLoadError,
      library,
      libraryError,
      draft.composerDraft,
      draft.draftImages,
      draft.imagesDecoding,
      requestImagePreviews,
      draft.addDraftImages,
      draft.removeDraftImage,
      draft.inputTranslation,
      codexWarning,
      error,
      errorCode,
      errorFromLibrary,
      notice,
      loader.connected,
      loader.nativeInteractionRevision,
      destination,
      profileDirty,
      quickBusy,
      viewKey,
      active,
      cancellingActive,
      cancelActiveStable,
      allContents,
      bot,
      persona,
      profileAsset,
      tasks,
      sources,
      visibleRuns,
      conversation,
      submitting,
      attachmentsReady,
      hasPendingRequest,
      pendingRequestText,
      queue.queuedRequest,
      queue.queueRequest,
      queue.cancelQueuedRequest,
      queue.sendQueuedRequest,
      queue.queueNotice,
      queue.dismissQueueNotice,
      pendingEditedRunId,
      forgetPendingRequestStable,
      loreContextReset,
      forking,
      forkOrigin,
      dismissForkOrigin,
      setError,
      refreshView,
      loadChats,
      loadLibrary,
      retryLibrary,
      draft.rememberCursor,
      draft.editDraft,
      draft.editLoreContextReset,
      selectStable,
      chooseSourceStable,
      beginStoryUiAdmissionStable,
      sceneDeletionCompletionStable,
      openTargetStable,
      readerTarget,
      loader.readingSync,
      chooseLatestStable,
      showLibraryStable,
      generateStable,
      canReuseRunStable,
      dismissCancelledRunStable,
      reuseBlocked,
      forkStable,
      selectBranchStable,
      rewindBranchStable,
      copyChatStable,
      quickChangeStable,
    ]
  );
}
export type StoryState = ReturnType<typeof useStory>;
