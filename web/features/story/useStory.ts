import { useCallback, useEffect, useEffectEvent, useMemo, useRef, useState } from 'react';
import {
  chatEndpoints,
  chatSettingsEndpoints,
  libraryEndpoints,
  readerEndpoints,
} from '#contracts';
import type { ChatOptionState } from '../../../core/chat-options.js';
import type { Content, CurrentPrompt } from '../../../core/product.js';
import {
  combinationOwner,
  matchesPromptCombination,
  mergePromptCombinationFixedValues,
} from '../../../core/prompt-combinations.js';
import { readerConversation } from '../../../core/reader-conversation.js';
import {
  readerTargetFromUrl,
  readerTargetUrl,
  type ReaderTarget,
} from '../../../core/reader-target.js';
import {
  canReuseRun as isRunReusable,
  parsePendingCommand,
  planStorySubmission,
  resolveSubmissionFailure,
  resolveSubmissionSuccess,
  verifyPostPreflightGuard,
  verifyPostUploadGuard,
} from '../../../core/story-submission-machine.js';
import type { SceneDeletionResult } from '#contracts';
import type { SceneContext } from '../../../core/scene-context.js';
import { applySceneContext } from './reader-page-cache.js';
import type { ReaderDetail, RunReceipt, Source } from '../../../core/types.js';
import { apiBinary, ApiError, callEndpoint, definiteRejection } from '../../lib/api.js';
import { toUiMessage } from '../../lib/api-errors.js';
import { subscribeAppHistory } from '../../lib/app-history.js';
import { appQueryClient, queryKeys } from '../../lib/query-client.js';
import { refValue } from '../library/content-ref.js';
import { clearParkedQueue, type QueuedHandoff, useQueuedSend } from './useQueuedSend.js';
import { evictChatReaderCache, useReaderLoader } from './useReaderLoader.js';
import { useStoryDraft } from './useStoryDraft.js';
import { useStoryQueries } from './useStoryQueries.js';
import { requestChatFork } from './fork-request.js';
import { isModelSelectable } from '../providers/model-selection.js';
import {
  readOptionalJson,
  readOptionalStorage,
  removeOptionalStorage,
  writeOptionalStorage,
} from '../../lib/optional-storage.js';
import {
  type ReaderNavigation,
  type ReaderNavigationAction,
  transitionReaderNavigation,
} from '../reader/reader-navigation.js';
import { readPersistentDraft, storageKeys } from '../../lib/storage-keys.js';
import { flushPendingRequestTextWrites } from './request-image-draft.js';
import { UiError } from '../../lib/ui-error.js';
import { type Preflight, useCodexContentWarning } from '../providers/useCodexContentWarning.js';
import { usePromptWorkspace } from '../library/usePromptWorkspace.js';
import { useStableHandler } from '../../ui/useStableHandler.js';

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
export type RequestActivity = {
  id: string;
  startedAt: string;
  runId?: string;
  status: 'sending' | 'accepted' | 'uncertain' | 'failed';
  confirmationBlocked?: boolean;
};
function readCommand(key: string) {
  try {
    return parsePendingCommand(readOptionalStorage('session', key));
  } catch {
    return null;
  }
}
function clearCommand(key: string, id: string) {
  if (readCommand(key)?.record.id === id) removeOptionalStorage('session', key);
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
  const acceptPartialLocks = useRef(new Set<string>());
  const [acceptingPartial, setAcceptingPartial] = useState<string[]>([]);
  const [requestActivities, setRequestActivities] = useState<Record<string, RequestActivity>>({});
  const [profileDirty, setProfileDirty] = useState(false);
  const [quickBusy, setQuickBusy] = useState(false);
  const codexWarning = useCodexContentWarning();
  const preflightAbortRef = useRef<{ scope: string; controller: AbortController } | null>(null);
  const preflightScope = `${viewKey}:${view.epoch}`;
  useEffect(() => {
    if (preflightAbortRef.current && preflightAbortRef.current.scope !== preflightScope) {
      preflightAbortRef.current.controller.abort();
      preflightAbortRef.current = null;
    }
  }, [preflightScope]);
  useEffect(
    () => () => {
      preflightAbortRef.current?.controller.abort();
      preflightAbortRef.current = null;
    },
    []
  );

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
      updater: (
        old: import('../../../core/types.js').Chat[]
      ) => import('../../../core/types.js').Chat[]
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
    destination,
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

  const onSceneContextSaved = useCallback(
    (source: Source, context: SceneContext) => {
      const latest = loader.updateCurrentDetail(source.chatId, (current) =>
        applySceneContext(current, source, context)
      );
      return latest?.sources.find((item) => item.id === source.id)?.sceneContext ?? context;
    },
    [loader.updateCurrentDetail]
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
    return isRunReusable(visibleRuns.find((run) => run.id === id));
  }
  const reuseBlocked =
    !!active ||
    submitting.includes(viewKey) ||
    acceptingPartial.length > 0 ||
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
    const chat = detail?.chat;
    const sentKey = draft.draftKey;
    const sentView = viewKey;
    const sentEpoch = navigation.current.epoch;
    const commandKey = chat ? storageKeys.command(chat.id) : '';
    const previous = chat ? readCommand(commandKey) : null;
    const retryRun = retryRunId ? visibleRuns.find((run) => run.id === retryRunId) : undefined;
    const sentImages = queued ? [] : draft.requestDraft.current.images;
    const plan = planStorySubmission({
      chatReady: !!detail && detail.chat.id === selected,
      submitLocked: submitLocks.current.has(viewKey),
      hasActiveRun: !!activeRun(),
      reuseBlocked,
      decodingImages: Boolean(draft.decoding.current),
      chatId: chat?.id ?? '',
      headRevision: chat?.headRevision ?? null,
      settingsRevision: chat?.settingsRevision ?? 0,
      ...(detail?.profile ? { profileRevision: detail.profile.revision } : {}),
      composerText: draft.composerDraft.read(),
      draftRevision: draft.draftIdentity.current.revision,
      draftImageCount: draft.draftImages.length,
      loreResetDraft: draft.loreResetDraft,
      previous,
      ...(retryRunId ? { retryRunId } : {}),
      ...(retryRun ? { retryRun } : {}),
      ...(editedRequest !== undefined ? { editedRequest } : {}),
      ...(judgmentRecovery ? { judgmentRecovery } : {}),
      ...(retryMode ? { retryMode } : {}),
      ...(queued ? { queued } : {}),
    });
    if (!plan.ok) {
      if (queued && plan.reason === 'queued-settings-changed') queued.state = 'settings-changed';
      if (queued && plan.reason === 'queued-head-changed') queued.state = 'head-changed';
      return false;
    }
    if (!chat) return false;
    if (submitLocks.current.has(sentView)) return false;
    submitLocks.current.add(sentView);
    setSubmitting([...submitLocks.current]);
    try {
      const payload = { ...plan.payload };
      const sentTranslationId =
        queued || plan.preserveDraft ? undefined : draft.inputTranslation.beginSend();
      if (plan.needsPreflight && plan.preflightInput) {
        const preflight = plan.preflightInput;
        const sendPreflight: Preflight = (signal) =>
          callEndpoint(readerEndpoints.preflightChatContent, preflight, signal);
        if (queued) {
          if (await codexWarning.needsConfirmation(sendPreflight)) {
            queued.state = 'confirmation';
            return false;
          }
        } else {
          const preflightController = new AbortController();
          preflightAbortRef.current?.controller.abort();
          preflightAbortRef.current = {
            scope: `${sentView}:${sentEpoch}`,
            controller: preflightController,
          };
          try {
            if (!(await codexWarning.check(sendPreflight, 'main', preflightController.signal)))
              return false;
          } finally {
            if (preflightAbortRef.current?.controller === preflightController)
              preflightAbortRef.current = null;
          }
        }
        if (
          !verifyPostPreflightGuard({
            flow: plan.flow,
            sentView,
            currentView: loader.currentView.current,
            sentEpoch,
            currentEpoch: navigation.current.epoch,
            ...(queued
              ? {
                  queuedLeft:
                    queued.left || document.hidden || navigation.current.destination !== 'story',
                }
              : {}),
            sentDraftRevision: plan.sentDraftRevision,
            currentDraftRevision: draft.draftIdentity.current.revision,
            payloadRequest: payload.request,
            currentDraftText: draft.draftIdentity.current.text,
            payloadLoreContextReset: payload.loreContextReset === true,
            currentLoreReset: draft.loreResetDraftRef.current,
          })
        )
          return false;
      }
      const idempotencyKey = plan.replayKey ?? queued?.id ?? crypto.randomUUID();
      const startedAt = plan.replayStartedAt ?? new Date().toISOString();
      const track = (
        status: RequestActivity['status'],
        runId?: string,
        confirmationBlocked = false
      ) =>
        setRequestActivities((old) => ({
          ...old,
          [sentView]: { id: idempotencyKey, startedAt, status, runId, confirmationBlocked },
        }));
      let uploadingImages = false;
      try {
        if (plan.needsImageUpload && sentImages.length) {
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
            !verifyPostUploadGuard({
              sentView,
              currentView: loader.currentView.current,
              sentEpoch,
              currentEpoch: navigation.current.epoch,
              sentDraftRevision: plan.sentDraftRevision,
              currentDraftRevision: draft.draftIdentity.current.revision,
            })
          )
            return false;
        }
        uploadingImages = false;
        if (!plan.isReplay && readOptionalStorage('session', commandKey)) {
          setError(
            '이전 요청 기록을 읽을 수 없어 새 요청을 보내지 않았어요. 기록을 보존한 상태로 복구가 필요해요.'
          );
          return false;
        }
        if (!plan.preserveDraft && plan.sentDraftRevision !== null)
          pendingDraftRevisions.current.set(idempotencyKey, plan.sentDraftRevision);
        flushPendingRequestTextWrites(sentKey);
        if (
          !writeOptionalStorage(
            'session',
            commandKey,
            JSON.stringify({
              payload: JSON.stringify(payload),
              id: idempotencyKey,
              startedAt,
              ...(plan.preserveDraft ? { preserveDraft: true } : {}),
            })
          )
        ) {
          throw new Error('COMMAND_STORAGE_FAILED');
        }
        if (queued) {
          clearParkedQueue(chat.id);
          queued.state = 'committed';
        }
      } catch (cause) {
        if (loader.currentView.current === sentView && navigation.current.epoch === sentEpoch)
          setError(
            uploadingImages
              ? toUiMessage(cause, '이미지 업로드에 실패했어요.')
              : '요청 기록을 저장하지 못해 보내지 않았어요.'
          );
        return false;
      }
      track('sending');
      setError(null);
      setNotice(null);
      let accepted = false;
      try {
        const admitted = payload.retryOf
          ? payload.judgmentRecovery
            ? await callEndpoint(readerEndpoints.rejudgeRun, {
                runId: payload.retryOf,
                idempotencyKey,
              })
            : await callEndpoint(readerEndpoints.retryRun, {
                runId: payload.retryOf,
                idempotencyKey,
                ...(payload.editedRequest ? { request: payload.request } : {}),
                ...(payload.retryMode ? { mode: payload.retryMode } : {}),
              })
          : await callEndpoint(readerEndpoints.createChatRun, {
              chatId: chat.id,
              ...payload,
              idempotencyKey,
            });
        const resolved = resolveSubmissionSuccess({
          flow: plan.flow,
          idempotencyKey,
          startedAt,
          preserveDraft: plan.preserveDraft,
          isReplay: plan.isReplay,
          hasLocalDraftStored: Boolean(readPersistentDraft(sentKey)),
          payload,
          chatId: chat.id,
          admittedRunId: admitted.id,
          admittedChatId: admitted.chatId,
          sameView: loader.currentView.current === sentView,
          sameEpoch: navigation.current.epoch === sentEpoch,
        });
        track('accepted', resolved.phase.runId);
        accepted = true;
        if (resolved.clearSavedCommand) clearCommand(commandKey, idempotencyKey);
        if (resolved.clearInputTranslation)
          draft.inputTranslation.accepted(sentKey, sentTranslationId);
        if (resolved.clearRequestEditRunId)
          removeOptionalStorage('session', storageKeys.requestEdit(resolved.clearRequestEditRunId));
        if (resolved.clearLoreReset) {
          removeOptionalStorage('session', storageKeys.loreReset(sentKey));
          if (draft.currentDraftKey.current === sentKey) draft.setLoreResetDraft(false);
        }
        if (resolved.clearComposerDraft) {
          const matchedRevision =
            plan.sentDraftRevision ?? pendingDraftRevisions.current.get(idempotencyKey) ?? null;
          pendingDraftRevisions.current.delete(idempotencyKey);
          draft.clearAcceptedDraft(sentKey, payload.request, matchedRevision);
        }
        if (loader.currentView.current === sentView) setNotice(resolved.notice);
        if (resolved.switchToChatId) {
          await loadChats();
          select(resolved.switchToChatId);
        }
      } catch (error) {
        const failure = resolveSubmissionFailure({
          flow: plan.flow,
          idempotencyKey,
          startedAt,
          isReplay: plan.isReplay,
          definiteRejection: definiteRejection(error),
          httpStatus: error instanceof ApiError ? error.status : null,
        });
        if (failure.phase.status === 'failed') {
          setRequestActivities((old) => {
            if (!(sentView in old)) return old;
            const next = { ...old };
            delete next[sentView];
            return next;
          });
        } else {
          track(failure.phase.status, undefined, failure.confirmationBlocked);
        }
        if (failure.clearSavedCommand) {
          clearCommand(commandKey, idempotencyKey);
          pendingDraftRevisions.current.delete(idempotencyKey);
        }
        if (failure.markQueuedRejected && queued) queued.state = 'rejected';
        if (loader.currentView.current === sentView)
          setCaughtError(error, '전송 중 연결이 끊겼어요. 다시 시도해 주세요.');
      }
      try {
        await loader.refresh(chat.id);
      } catch {
        if (accepted && loader.currentView.current === sentView)
          setError('요청은 접수됐어요. 화면을 새로 불러오지 못해 연결을 확인하고 있어요.');
      }
      return accepted;
    } finally {
      submitLocks.current.delete(sentView);
      setSubmitting([...submitLocks.current]);
    }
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
        setCaughtError(error, '갈림길 생성 응답이 끊겼어요. 다시 시도해 주세요.');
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
        setCaughtError(error, '채팅을 복사하지 못했어요. 다시 시도해 주세요.');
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
        void appQueryClient.invalidateQueries({ queryKey: queryKeys.chatOptionsPrefix });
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
          setError('모델 설정을 저장하지 못했어요. 다시 시도해 주세요.');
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
    const accepted = await callEndpoint(readerEndpoints.dismissReaderRun, { runId });
    if (navigation.current.chat !== chatId || navigation.current.epoch !== epoch) return;
    loader.updateCurrentDetail(accepted.chatId, (current) => ({
      ...current,
      runs: current.runs.map((run) =>
        run.id === accepted.runId ? { ...run, readerDismissed: true } : run
      ),
      reader: {
        ...current.reader,
        pendingRunIds: current.reader.pendingRunIds?.filter((id) => id !== accepted.runId),
      },
    }));
    setNotice('화면에서 정리했어요. 요청과 일부 응답은 작업 기록에서 확인할 수 있어요.');
    void loader.refresh(chatId).catch(() => undefined);
  }

  async function acceptPartialRun(runId: string): Promise<boolean> {
    if (acceptPartialLocks.current.has(runId)) return false;
    const chatId = selected;
    const epoch = navigation.current.epoch;
    acceptPartialLocks.current.add(runId);
    setAcceptingPartial([...acceptPartialLocks.current]);
    setError(null);
    setNotice(null);
    try {
      await callEndpoint(readerEndpoints.acceptPartialRun, { runId });
      if (navigation.current.chat !== chatId || navigation.current.epoch !== epoch) return false;
      setNotice('받아온 본문을 장면으로 반영했어요.');
      await loader.refresh(chatId);
      return true;
    } catch (caught) {
      if (navigation.current.chat === chatId && navigation.current.epoch === epoch)
        setCaughtError(caught, '받아온 본문을 반영하지 못했어요.');
      await loader.refresh(chatId).catch(() => undefined);
      return false;
    } finally {
      acceptPartialLocks.current.delete(runId);
      setAcceptingPartial([...acceptPartialLocks.current]);
    }
  }

  async function cancelActive() {
    if (!active || cancelLocks.current.has(active.id)) return;
    const runId = active.id;
    const chatId = selected;
    const epoch = navigation.current.epoch;
    cancelLocks.current.add(runId);
    setCancelling([...cancelLocks.current]);
    try {
      await callEndpoint(readerEndpoints.cancelRun, { runId });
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
  const acceptPartialRunStable = useStableHandler(acceptPartialRun);
  const cancelActiveStable = useStableHandler(cancelActive);
  const forkStable = useStableHandler(fork);
  const selectBranchStable = useStableHandler(selectBranch);
  const rewindBranchStable = useStableHandler(rewindBranch);
  const copyChatStable = useStableHandler(copyChat);
  const quickChangeStable = useStableHandler(quickChange);
  const forgetPendingRequestStable = useStableHandler(forgetPendingRequest);

  const { visibleDetail } = loader;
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
      onSceneContextSaved,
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
      acceptPartialRun: acceptPartialRunStable,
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
      onSceneContextSaved,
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
      acceptPartialRunStable,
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
