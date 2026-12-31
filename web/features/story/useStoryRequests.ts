import { useEffect, useMemo, useRef, useState } from 'react';
import { readerEndpoints, type InputSuggestionSettings } from '#contracts';
import {
  canReuseRun as isRunReusable,
  parsePendingCommand,
  type RunPayload,
  planStorySubmission,
  resolveSubmissionFailure,
  resolveSubmissionSuccess,
  verifyPostUploadGuard,
} from '../../../core/story-submission-machine.js';
import type { ChatTurnFrameState } from '../../../core/narrative-ledger.js';
import { apiBinary, ApiError, callEndpoint, definiteRejection } from '../../lib/api.js';
import { toUiMessage } from '../../lib/api-errors.js';
import { appQueryClient, queryKeys } from '../../lib/query-client.js';
import { readPersistentDraft, storageKeys } from '../../lib/storage-keys.js';
import { type DraftImage, flushPendingRequestTextWrites } from './request-image-draft.js';
import { useStableHandler } from '../../ui/useStableHandler.js';
import {
  readOptionalStorage,
  removeOptionalStorage,
  writeOptionalStorage,
} from '../../lib/optional-storage.js';
import { clearParkedQueue, type QueuedHandoff, useQueuedSend } from './useQueuedSend.js';
import { usePendingActions } from './usePendingActions.js';
import type { useStoryDraft } from './useStoryDraft.js';
import type { StorySession } from './useStory.js';

export type RequestActivity = {
  id: string;
  startedAt: string;
  runId?: string;
  status: 'sending' | 'accepted' | 'uncertain' | 'failed';
  confirmationBlocked?: boolean;
};

function readCommand(key: string) {
  return parsePendingCommand(readOptionalStorage('session', key));
}

export function hasPendingCommand(chatId: string) {
  return !!readCommand(storageKeys.command(chatId));
}

function clearCommand(key: string, id: string) {
  if (readCommand(key)?.record.id !== id) return false;
  removeOptionalStorage('session', key);
  return true;
}

async function uploadRequestImages(images: DraftImage[]) {
  const uploads: NonNullable<RunPayload['requestImages']> = [];
  for (const { name, blob } of images) {
    const { uploadId, sha256 } = await apiBinary<{ uploadId: string; sha256: string }>(
      '/uploads',
      blob
    );
    uploads.push({ uploadId, sha256, name });
  }
  return uploads;
}

function submitCommand(chatId: string, payload: RunPayload, idempotencyKey: string) {
  if (!payload.retryOf)
    return callEndpoint(readerEndpoints.createChatRun, { chatId, ...payload, idempotencyKey });
  const runId = payload.retryOf;
  if (payload.judgmentRecovery)
    return callEndpoint(readerEndpoints.rejudgeRun, { runId, idempotencyKey });
  return callEndpoint(readerEndpoints.retryRun, {
    runId,
    idempotencyKey,
    ...(payload.editedRequest ? { request: payload.request } : {}),
    ...(payload.retryMode ? { mode: payload.retryMode } : {}),
  });
}

export function useStoryRequests(
  session: StorySession,
  draft: ReturnType<typeof useStoryDraft>,
  submissions: ReturnType<typeof usePendingActions>,
  quickBusy: boolean
) {
  const {
    view,
    navigation,
    loader,
    queries: { loadChats },
    select,
    profileDirty,
    setError,
    setCaughtError,
    setNotice,
  } = session;
  const { chat: selected, destination } = view;
  const { detail } = loader;
  const cancellations = usePendingActions();
  const partialAccepts = usePendingActions();
  const pendingDraftRevisions = useRef(new Map<string, number>());
  // Only the tab that actually sent a new request may schedule a paid suggestion.
  // Never rebuild this marker from reader history, command replay or a cached page.
  const suggestionTarget = useRef<{
    runId: string;
    epoch: number;
    revision: number;
    draftRevision: number;
  } | null>(null);
  useEffect(() => {
    // A judgment candidate can also be accepted from notifications or another tab.
    const target = suggestionTarget.current;
    if (target && detail?.runs.some((run) => run.id === target.runId && run.canRejudge))
      suggestionTarget.current = null;
  }, [detail?.runs]);
  const takeSuggestionTarget = useStableHandler((runId: string, revision: number) => {
    const target = suggestionTarget.current;
    if (!target || target.runId !== runId) return false;
    suggestionTarget.current = null;
    return (
      target.epoch === navigation.current.epoch &&
      target.revision === revision &&
      target.draftRevision === draft.requestDraft.current.revision
    );
  });
  const [requestActivities, setRequestActivities] = useState<Record<string, RequestActivity>>({});
  const visibleRuns = useMemo(
    () => detail?.runs.filter((run) => !run.supersededBy) ?? [],
    [detail?.runs]
  );
  const active = visibleRuns.find((run) => ['queued', 'running'].includes(run.status));

  const queue = useQueuedSend({
    selected,
    destination,
    detail,
    navigation,
    currentDraftKey: draft.currentDraftKey,
    composerDraft: draft.composerDraft,
    requestDraft: draft.requestDraft,
    draftKey: draft.draftKey,
    decoding: draft.decoding,
    loreResetDraft: draft.loreResetDraft,
    loreResetDraftRef: draft.loreResetDraftRef,
    submitLocks: submissions.locks,
    hasPendingCommand,
    activeRun: active,
    acceptedSuggestion: draft.acceptedSuggestion,
    editDraft: draft.editDraft,
    editLoreContextReset: draft.editLoreContextReset,
    inputTranslation: draft.inputTranslation,
    setNotice,
  });

  function canReuseRun(id: string) {
    return isRunReusable(visibleRuns.find((run) => run.id === id));
  }
  const stored = selected ? readOptionalStorage('session', storageKeys.command(selected)) : null;
  const pendingCommand = useMemo(() => parsePendingCommand(stored), [stored]);
  const reuseBlocked =
    !!active ||
    submissions.pending.includes(selected) ||
    partialAccepts.pending.length > 0 ||
    quickBusy ||
    profileDirty ||
    !detail ||
    !!pendingCommand;
  async function generate(
    retryRunId?: string,
    editedRequest?: string,
    judgmentRecovery = false,
    retryMode?: 'replace' | 'copy',
    queued?: QueuedHandoff
  ): Promise<boolean> {
    const chat = detail?.chat;
    const sentKey = draft.draftKey;
    const sentView = selected;
    const sentEpoch = navigation.current.epoch;
    const commandKey = chat ? storageKeys.command(chat.id) : '';
    const previous = chat ? readCommand(commandKey) : null;
    const retryRun = retryRunId ? visibleRuns.find((run) => run.id === retryRunId) : undefined;
    const { images, revision } = draft.requestDraft.current;
    const sentImages = queued ? [] : images;
    const cachedFrame = chat
      ? appQueryClient.getQueryData<ChatTurnFrameState>(queryKeys.narrativeFrame(chat.id))
      : undefined;
    const plan = planStorySubmission({
      chatReady: !!detail && detail.chat.id === selected,
      submitLocked: submissions.locks.current.has(selected),
      hasActiveRun: !!active,
      reuseBlocked,
      decodingImages: Boolean(draft.decoding.current),
      chatId: chat?.id ?? '',
      headRevision: chat?.headRevision ?? null,
      settingsRevision: chat?.settingsRevision ?? 0,
      ...(detail?.profile ? { profileRevision: detail.profile.revision } : {}),
      ...(cachedFrame !== undefined ? { narrativeFrameRevision: cachedFrame.revision } : {}),
      composerText: draft.composerDraft.read(),
      draftRevision: revision,
      draftImageCount: images.length,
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
    if (!chat || !submissions.acquire(sentView)) return false;
    suggestionTarget.current = null;
    const suggestionSettings = appQueryClient.getQueryData<InputSuggestionSettings>(
      queryKeys.inputSuggestionSettings
    );
    try {
      const payload = { ...plan.payload };
      const sentTranslationId =
        queued || plan.preserveDraft ? undefined : draft.inputTranslation.beginSend();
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
          payload.requestImages = await uploadRequestImages(sentImages);
          if (
            !verifyPostUploadGuard({
              sentView,
              currentView: loader.currentView.current,
              sentEpoch,
              currentEpoch: navigation.current.epoch,
              sentDraftRevision: plan.sentDraftRevision,
              currentDraftRevision: draft.requestDraft.current.revision,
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
        if (!plan.preserveDraft && plan.sentDraftRevision !== null)
          pendingDraftRevisions.current.set(idempotencyKey, plan.sentDraftRevision);
        if (queued) queued.state = 'committed';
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
      let switchToChatId: string | null = null;
      try {
        const admitted = await submitCommand(chat.id, payload, idempotencyKey);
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
        void appQueryClient.invalidateQueries({ queryKey: queryKeys.narrativeFrame(chat.id) });
        // Keep the local queue (including the untranslated draft) through uncertain admission.
        if (payload.expectedQueueOptions) clearParkedQueue(chat.id);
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
        if (
          (plan.flow === 'composer' || plan.flow === 'queued-handoff') &&
          suggestionSettings?.mode === 'auto' &&
          navigation.current.epoch === sentEpoch &&
          admitted.chatId === chat.id &&
          !draft.composerDraft.read()
        ) {
          suggestionTarget.current = {
            runId: admitted.id,
            epoch: sentEpoch,
            revision: suggestionSettings.revision,
            draftRevision: draft.requestDraft.current.revision,
          };
        }
        if (loader.currentView.current === sentView) setNotice(resolved.notice);
        switchToChatId = resolved.switchToChatId;
      } catch (error) {
        const failure = resolveSubmissionFailure({
          flow: plan.flow,
          idempotencyKey,
          startedAt,
          isReplay: plan.isReplay,
          definiteRejection: definiteRejection(error),
          httpStatus: error instanceof ApiError ? error.status : null,
          errorCode: error instanceof ApiError ? error.code : null,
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
        if (
          error instanceof ApiError &&
          (error.status === 409 || error.code === 'REVISION_CONFLICT')
        ) {
          void appQueryClient.invalidateQueries({
            queryKey: queryKeys.narrativeFrame(chat.id),
            refetchType: 'all',
          });
        }
        if (loader.currentView.current === sentView)
          setCaughtError(error, '전송 중 연결이 끊겼어요. 다시 시도해 주세요.');
      }
      // A delayed or failed chat-list refresh cannot undo an accepted model call.
      try {
        if (switchToChatId) {
          await loadChats();
          if (navigation.current.epoch === sentEpoch) select(switchToChatId);
        }
        await loader.refresh(chat.id);
      } catch {
        if (accepted && loader.currentView.current === sentView)
          setError('요청은 접수됐어요. 화면을 새로 불러오지 못해 연결을 확인하고 있어요.');
      }
      return accepted;
    } finally {
      submissions.release(sentView);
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
    if (!partialAccepts.acquire(runId)) return false;
    suggestionTarget.current = null;
    const chatId = selected;
    const epoch = navigation.current.epoch;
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
      partialAccepts.release(runId);
    }
  }

  async function cancelActive() {
    if (!active || !cancellations.acquire(active.id)) return;
    suggestionTarget.current = null;
    const runId = active.id;
    const chatId = selected;
    const epoch = navigation.current.epoch;
    try {
      await callEndpoint(readerEndpoints.cancelRun, { runId });
      await loader.refresh(chatId);
    } catch (caught) {
      if (navigation.current.chat === chatId && navigation.current.epoch === epoch)
        setCaughtError(caught, '원문 생성을 취소하지 못했어요.');
    } finally {
      cancellations.release(runId);
    }
  }

  const requestImagePreviews = useMemo(
    () => draft.draftImages.map(({ name, width, height }) => ({ name, width, height })),
    [draft.draftImages]
  );

  function forgetPendingRequest(expectedId: string) {
    if (!selected || submissions.locks.current.has(selected)) return false;
    const key = storageKeys.command(selected);
    try {
      if (!clearCommand(key, expectedId)) return false;
      queue.restoreParked(selected);
    } catch {
      setError('이전 요청 기록을 지우지 못했어요. 브라우저 저장 공간을 확인해 주세요.');
      return false;
    }
    setRequestActivities((old) => {
      if (old[selected]?.id !== expectedId) return old;
      const next = { ...old };
      delete next[selected];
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

  const trackedRequest = requestActivities[selected];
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

  return {
    requestActivity,
    takeSuggestionTarget,
    requestImagePreviews,
    active,
    cancelling: !!active && cancellations.pending.includes(active.id),
    cancelActive: useStableHandler(cancelActive),
    visibleRuns,
    submitting: submissions.pending,
    hasPendingRequest,
    pendingRequestText,
    queuedRequest: queue.queuedRequest,
    queueRequest: queue.queueRequest,
    cancelQueuedRequest: queue.cancelQueuedRequest,
    sendQueuedRequest: queue.sendQueuedRequest,
    queueNotice: queue.queueNotice,
    dismissQueueNotice: queue.dismissQueueNotice,
    pendingEditedRunId,
    forgetPendingRequest: useStableHandler(forgetPendingRequest),
    loreContextReset,
    generate: useStableHandler(generate),
    canReuseRun: useStableHandler(canReuseRun),
    acceptPartialRun: useStableHandler(acceptPartialRun),
    dismissCancelledRun: useStableHandler(dismissCancelledRun),
    reuseBlocked,
  };
}
