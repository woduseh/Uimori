import type { RequestImageUpload } from './request-images.js';

export type StorySubmissionFlow =
  | 'composer'
  | 'retry'
  | 'edit-retry'
  | 'judgment-recovery'
  | 'queued-handoff'
  | 'command-replay';

export type StorySubmissionPhase =
  | { status: 'idle' }
  | { status: 'preflighting'; flow: StorySubmissionFlow }
  | { status: 'uploading-images'; flow: StorySubmissionFlow; idempotencyKey: string }
  | { status: 'sending'; flow: StorySubmissionFlow; idempotencyKey: string; startedAt: string }
  | {
      status: 'accepted';
      flow: StorySubmissionFlow;
      idempotencyKey: string;
      startedAt: string;
      runId: string;
    }
  | { status: 'failed'; flow: StorySubmissionFlow; idempotencyKey: string; startedAt: string }
  | {
      status: 'uncertain';
      flow: StorySubmissionFlow;
      idempotencyKey: string;
      startedAt: string;
      confirmationBlocked: boolean;
    };

export type QueuedRevisions = {
  settingsRevision: number;
  profileRevision: number;
  optionsRevision: number;
  workspaceRevision: number;
};

export type RunPayload = {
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
  expectedNarrativeFrameRevision?: number;
  expectedQueueOptions?: Pick<QueuedRevisions, 'optionsRevision' | 'workspaceRevision'>;
};

export type PendingCommand = {
  payload: string;
  id: string;
  preserveDraft?: boolean;
  startedAt?: string;
};

export type ParsedPendingCommand = {
  record: PendingCommand;
  payload: RunPayload;
};

export type ReusableRunCandidate = {
  id: string;
  status: string;
  request: string;
  opening?: boolean;
  snapshot: {
    requestImages?: readonly unknown[];
    loreContextReset?: boolean;
  };
};

export type PreflightRequestInput = {
  chatId: string;
  role: 'main';
  text: string;
  imageCount?: number;
  retryRunId?: string;
};

export type SubmissionBlockReason =
  | 'chat-not-ready'
  | 'submit-locked'
  | 'edited-without-retry'
  | 'queued-blocked-by-previous'
  | 'queued-settings-changed'
  | 'queued-head-changed'
  | 'active-run-in-progress'
  | 'reuse-blocked'
  | 'run-not-reusable'
  | 'decoding-images'
  | 'empty-composer'
  | 'empty-edited-request';

export type StorySubmissionPlan =
  | { ok: false; reason: SubmissionBlockReason }
  | {
      ok: true;
      flow: StorySubmissionFlow;
      payload: RunPayload;
      preserveDraft: boolean;
      sentDraftRevision: number | null;
      needsPreflight: boolean;
      preflightInput: PreflightRequestInput | null;
      needsImageUpload: boolean;
      isReplay: boolean;
      replayKey?: string;
      replayStartedAt?: string;
    };

const REUSABLE_RUN_STATUSES = new Set([
  'completed',
  'failed',
  'cancelled',
  'interrupted',
  'refused',
  'partial',
]);

export function canReuseRun(run: ReusableRunCandidate | undefined): boolean {
  return (
    !!run &&
    (!!run.request.trim() || !!run.snapshot.requestImages?.length) &&
    !run.opening &&
    REUSABLE_RUN_STATUSES.has(run.status)
  );
}

export function parsePendingCommand(raw: string | null): ParsedPendingCommand | null {
  if (!raw) return null;
  try {
    const record = JSON.parse(raw) as PendingCommand | null;
    if (
      !record ||
      typeof record.id !== 'string' ||
      !record.id ||
      typeof record.payload !== 'string'
    )
      return null;
    const payload = JSON.parse(record.payload) as RunPayload | null;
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
      payload.expectedNarrativeFrameRevision !== undefined &&
      (!Number.isInteger(payload.expectedNarrativeFrameRevision) ||
        payload.expectedNarrativeFrameRevision < 0)
    )
      return null;
    if (
      payload.expectedQueueOptions !== undefined &&
      (!Number.isInteger(payload.expectedQueueOptions?.optionsRevision) ||
        !Number.isInteger(payload.expectedQueueOptions?.workspaceRevision) ||
        payload.expectedProfileRevision === undefined ||
        payload.retryOf !== undefined)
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

export type PlanStorySubmissionInput = {
  chatReady: boolean;
  submitLocked: boolean;
  hasActiveRun: boolean;
  reuseBlocked: boolean;
  decodingImages: boolean;
  chatId: string;
  headRevision: string | null;
  settingsRevision: number;
  profileRevision?: number;
  narrativeFrameRevision?: number;
  composerText: string;
  draftRevision: number;
  draftImageCount: number;
  loreResetDraft: boolean;
  previous: ParsedPendingCommand | null;
  retryRunId?: string;
  retryRun?: ReusableRunCandidate;
  editedRequest?: string;
  judgmentRecovery?: boolean;
  retryMode?: 'replace' | 'copy';
  queued?: {
    text: string;
    loreContextReset: boolean;
    revisions: QueuedRevisions;
    predecessorSource: string | null;
  };
};

export function planStorySubmission(input: PlanStorySubmissionInput): StorySubmissionPlan {
  if (!input.chatReady) return { ok: false, reason: 'chat-not-ready' };
  if (input.submitLocked) return { ok: false, reason: 'submit-locked' };
  if (input.editedRequest !== undefined && !input.retryRunId)
    return { ok: false, reason: 'edited-without-retry' };
  if (input.queued && input.previous) return { ok: false, reason: 'queued-blocked-by-previous' };
  if (
    input.queued &&
    (!input.queued.predecessorSource || input.queued.predecessorSource !== input.headRevision)
  )
    return { ok: false, reason: 'queued-head-changed' };
  const reserved = input.queued?.revisions;
  if (
    reserved &&
    (reserved.settingsRevision !== input.settingsRevision ||
      reserved.profileRevision !== input.profileRevision)
  )
    return { ok: false, reason: 'queued-settings-changed' };
  if (!input.previous && input.hasActiveRun) return { ok: false, reason: 'active-run-in-progress' };
  if (input.retryRunId) {
    if (input.reuseBlocked) return { ok: false, reason: 'reuse-blocked' };
    if (!canReuseRun(input.retryRun)) return { ok: false, reason: 'run-not-reusable' };
  }
  if (input.decodingImages) return { ok: false, reason: 'decoding-images' };
  if (
    !input.previous &&
    !input.retryRun &&
    !input.queued &&
    !input.composerText.trim() &&
    input.draftImageCount === 0
  ) {
    return { ok: false, reason: 'empty-composer' };
  }
  if (
    input.editedRequest !== undefined &&
    !input.editedRequest.trim() &&
    !input.retryRun?.snapshot.requestImages?.length
  ) {
    return { ok: false, reason: 'empty-edited-request' };
  }

  const flow: StorySubmissionFlow = input.previous
    ? 'command-replay'
    : input.queued
      ? 'queued-handoff'
      : input.retryRun
        ? input.judgmentRecovery
          ? 'judgment-recovery'
          : input.editedRequest !== undefined
            ? 'edit-retry'
            : 'retry'
        : 'composer';

  const loreContextReset = input.retryRun
    ? input.retryRun.snapshot.loreContextReset === true
    : input.queued
      ? input.queued.loreContextReset
      : input.loreResetDraft;

  const payload: RunPayload = input.previous?.payload ?? {
    request:
      input.editedRequest ?? input.retryRun?.request ?? input.queued?.text ?? input.composerText,
    ...(input.editedRequest !== undefined ? { editedRequest: true } : {}),
    ...(input.retryRun
      ? {
          retryOf: input.retryRun.id,
          ...(input.judgmentRecovery
            ? { judgmentRecovery: true as const }
            : input.retryMode
              ? { retryMode: input.retryMode }
              : {}),
        }
      : {}),
    ...(loreContextReset ? { loreContextReset: true } : {}),
    expectedRevision: input.headRevision,
    expectedSettingsRevision: input.settingsRevision,
    ...(input.profileRevision !== undefined
      ? { expectedProfileRevision: input.profileRevision }
      : {}),
    ...(input.narrativeFrameRevision !== undefined && input.narrativeFrameRevision >= 0
      ? { expectedNarrativeFrameRevision: input.narrativeFrameRevision }
      : {}),
    ...(reserved
      ? {
          expectedQueueOptions: {
            optionsRevision: reserved.optionsRevision,
            workspaceRevision: reserved.workspaceRevision,
          },
        }
      : {}),
  };

  const sentDraftRevision = flow === 'composer' ? input.draftRevision : null;
  const preserveDraft =
    flow === 'retry' ||
    flow === 'edit-retry' ||
    flow === 'judgment-recovery' ||
    flow === 'queued-handoff' ||
    input.previous?.record.preserveDraft === true;

  const needsPreflight = !input.previous && !payload.judgmentRecovery;
  const imageCount =
    payload.requestImages?.length ??
    input.retryRun?.snapshot.requestImages?.length ??
    (input.queued ? 0 : input.draftImageCount);
  const preflightInput: PreflightRequestInput | null = needsPreflight
    ? {
        chatId: input.chatId,
        role: 'main',
        text: payload.request,
        ...(imageCount > 0 ? { imageCount } : {}),
        ...(payload.retryOf ? { retryRunId: payload.retryOf } : {}),
      }
    : null;

  const needsImageUpload = flow === 'composer' && input.draftImageCount > 0;

  return {
    ok: true,
    flow,
    payload,
    preserveDraft,
    sentDraftRevision,
    needsPreflight,
    preflightInput,
    needsImageUpload,
    isReplay: !!input.previous,
    ...(input.previous ? { replayKey: input.previous.record.id } : {}),
    ...(input.previous?.record.startedAt
      ? { replayStartedAt: input.previous.record.startedAt }
      : {}),
  };
}

export function verifyPostPreflightGuard(input: {
  flow: StorySubmissionFlow;
  sentView: string;
  currentView: string;
  sentEpoch: number;
  currentEpoch: number;
  queuedLeft?: boolean;
  sentDraftRevision: number | null;
  currentDraftRevision: number;
  payloadRequest: string;
  currentDraftText: string;
  payloadLoreContextReset: boolean;
  currentLoreReset: boolean;
}): boolean {
  if (input.currentView !== input.sentView) return false;
  if (input.flow === 'queued-handoff') {
    if (input.queuedLeft) return false;
  } else if (input.currentEpoch !== input.sentEpoch) {
    return false;
  }
  if (input.flow === 'composer') {
    if (
      input.currentDraftRevision !== input.sentDraftRevision ||
      input.currentDraftText !== input.payloadRequest ||
      input.currentLoreReset !== input.payloadLoreContextReset
    ) {
      return false;
    }
  }
  return true;
}

export function verifyPostUploadGuard(input: {
  sentView: string;
  currentView: string;
  sentEpoch: number;
  currentEpoch: number;
  sentDraftRevision: number | null;
  currentDraftRevision: number;
}): boolean {
  return (
    input.currentView === input.sentView &&
    input.currentEpoch === input.sentEpoch &&
    input.currentDraftRevision === input.sentDraftRevision
  );
}

export type SubmissionSuccessResolution = {
  phase: Extract<StorySubmissionPhase, { status: 'accepted' }>;
  clearSavedCommand: boolean;
  clearInputTranslation: boolean;
  clearRequestEditRunId: string | null;
  clearLoreReset: boolean;
  clearComposerDraft: boolean;
  notice: string | null;
  switchToChatId: string | null;
};

export function resolveSubmissionSuccess(input: {
  flow: StorySubmissionFlow;
  idempotencyKey: string;
  startedAt: string;
  preserveDraft: boolean;
  isReplay: boolean;
  hasLocalDraftStored: boolean;
  payload: RunPayload;
  chatId: string;
  admittedRunId: string;
  admittedChatId: string;
  sameView: boolean;
  sameEpoch: boolean;
}): SubmissionSuccessResolution {
  const notice = input.sameView
    ? input.isReplay
      ? input.hasLocalDraftStored
        ? '이전 요청이 접수됐어요. 새 초안은 보내지 않았어요.'
        : '이전 요청이 접수된 것을 확인했어요.'
      : null
    : null;

  const switchToChatId =
    input.payload.retryOf &&
    input.admittedChatId !== input.chatId &&
    input.sameView &&
    input.sameEpoch
      ? input.admittedChatId
      : null;

  return {
    phase: {
      status: 'accepted',
      flow: input.flow,
      idempotencyKey: input.idempotencyKey,
      startedAt: input.startedAt,
      runId: input.admittedRunId,
    },
    clearSavedCommand: true,
    clearInputTranslation: !input.preserveDraft,
    clearRequestEditRunId:
      input.payload.editedRequest && input.payload.retryOf ? input.payload.retryOf : null,
    clearLoreReset: !input.preserveDraft && input.payload.loreContextReset === true,
    clearComposerDraft: !input.preserveDraft,
    notice,
    switchToChatId,
  };
}

export type SubmissionFailureResolution = {
  phase: Extract<StorySubmissionPhase, { status: 'failed' | 'uncertain' }>;
  unresolved: boolean;
  confirmationBlocked: boolean;
  clearSavedCommand: boolean;
  markQueuedRejected: boolean;
};

export function resolveSubmissionFailure(input: {
  flow: StorySubmissionFlow;
  idempotencyKey: string;
  startedAt: string;
  isReplay: boolean;
  definiteRejection: boolean;
  httpStatus: number | null;
}): SubmissionFailureResolution {
  const unresolved = input.isReplay || !input.definiteRejection;
  const confirmationBlocked =
    input.isReplay && input.httpStatus !== null && [404, 409].includes(input.httpStatus);
  return {
    phase: unresolved
      ? {
          status: 'uncertain',
          flow: input.flow,
          idempotencyKey: input.idempotencyKey,
          startedAt: input.startedAt,
          confirmationBlocked,
        }
      : {
          status: 'failed',
          flow: input.flow,
          idempotencyKey: input.idempotencyKey,
          startedAt: input.startedAt,
        },
    unresolved,
    confirmationBlocked,
    clearSavedCommand: !unresolved,
    markQueuedRejected: !unresolved && input.flow === 'queued-handoff',
  };
}
