import { describe, expect, test } from 'vitest';
import {
  canReuseRun,
  parsePendingCommand,
  planStorySubmission,
  resolveSubmissionFailure,
  resolveSubmissionSuccess,
  verifyPostPreflightGuard,
  verifyPostUploadGuard,
  type PlanStorySubmissionInput,
  type ReusableRunCandidate,
} from '../core/story-submission-machine.js';

const queuedContext = {
  predecessorSource: 'src-1',
  revisions: {
    settingsRevision: 3,
    profileRevision: 2,
    optionsRevision: 0,
    workspaceRevision: 9,
  },
};

function baseInput(overrides: Partial<PlanStorySubmissionInput> = {}): PlanStorySubmissionInput {
  return {
    chatReady: true,
    submitLocked: false,
    hasActiveRun: false,
    reuseBlocked: false,
    decodingImages: false,
    chatId: 'chat-1',
    headRevision: 'src-1',
    settingsRevision: 3,
    profileRevision: 2,
    composerText: 'Next scene please',
    draftRevision: 5,
    draftImageCount: 0,
    loreResetDraft: false,
    previous: null,
    ...overrides,
  };
}

function reusableRun(overrides: Partial<ReusableRunCandidate> = {}): ReusableRunCandidate {
  return {
    id: 'run-1',
    status: 'completed',
    request: 'Original prompt',
    snapshot: { requestImages: [], loreContextReset: false },
    ...overrides,
  };
}

describe('story submission state machine', () => {
  test('plans all 6 submission flows with exact payload, preflight, and draft preservation rules', () => {
    // 1. Composer flow
    const composer = planStorySubmission(baseInput({ draftImageCount: 2, loreResetDraft: true }));
    expect(composer.ok).toBe(true);
    if (!composer.ok) return;
    expect(composer.flow).toBe('composer');
    expect(composer.preserveDraft).toBe(false);
    expect(composer.sentDraftRevision).toBe(5);
    expect(composer.needsPreflight).toBe(true);
    expect(composer.needsImageUpload).toBe(true);
    expect(composer.preflightInput).toEqual({
      chatId: 'chat-1',
      role: 'main',
      text: 'Next scene please',
      imageCount: 2,
    });
    expect(composer.payload).toEqual({
      request: 'Next scene please',
      loreContextReset: true,
      expectedRevision: 'src-1',
      expectedSettingsRevision: 3,
      expectedProfileRevision: 2,
    });

    // 2. Retry flow
    const retry = planStorySubmission(
      baseInput({
        retryRunId: 'run-1',
        retryRun: reusableRun({ snapshot: { loreContextReset: true } }),
        retryMode: 'copy',
      })
    );
    expect(retry.ok).toBe(true);
    if (!retry.ok) return;
    expect(retry.flow).toBe('retry');
    expect(retry.preserveDraft).toBe(true);
    expect(retry.sentDraftRevision).toBeNull();
    expect(retry.needsPreflight).toBe(true);
    expect(retry.needsImageUpload).toBe(false);
    expect(retry.payload.retryOf).toBe('run-1');
    expect(retry.payload.retryMode).toBe('copy');
    expect(retry.payload.loreContextReset).toBe(true);

    // 3. Edit-retry flow
    const editRetry = planStorySubmission(
      baseInput({
        retryRunId: 'run-1',
        retryRun: reusableRun(),
        editedRequest: 'Edited prompt',
        retryMode: 'replace',
      })
    );
    expect(editRetry.ok).toBe(true);
    if (!editRetry.ok) return;
    expect(editRetry.flow).toBe('edit-retry');
    expect(editRetry.preserveDraft).toBe(true);
    expect(editRetry.payload.editedRequest).toBe(true);
    expect(editRetry.payload.request).toBe('Edited prompt');

    // 4. Judgment recovery flow skips preflight
    const judgment = planStorySubmission(
      baseInput({
        retryRunId: 'run-1',
        retryRun: reusableRun({ status: 'refused' }),
        judgmentRecovery: true,
      })
    );
    expect(judgment.ok).toBe(true);
    if (!judgment.ok) return;
    expect(judgment.flow).toBe('judgment-recovery');
    expect(judgment.needsPreflight).toBe(false);
    expect(judgment.preflightInput).toBeNull();
    expect(judgment.payload.judgmentRecovery).toBe(true);

    // 5. Queued handoff flow
    const queued = planStorySubmission(
      baseInput({
        composerText: '',
        draftImageCount: 1,
        queued: { text: 'Queued turn', loreContextReset: true, ...queuedContext },
      })
    );
    expect(queued.ok).toBe(true);
    if (!queued.ok) return;
    expect(queued.flow).toBe('queued-handoff');
    expect(queued.preserveDraft).toBe(true);
    expect(queued.needsImageUpload).toBe(false);
    expect(queued.preflightInput?.imageCount).toBeUndefined();
    expect(queued.payload.request).toBe('Queued turn');
    expect(queued.payload.loreContextReset).toBe(true);
    expect(queued.payload.expectedQueueOptions).toEqual({
      optionsRevision: 0,
      workspaceRevision: 9,
    });
    const replayQueued = parsePendingCommand(
      JSON.stringify({
        id: 'queued-1',
        payload: JSON.stringify(queued.payload),
        preserveDraft: true,
      })
    );
    expect(replayQueued?.payload).toEqual(queued.payload);

    // 6. Command replay flow ignores active run guard and skips preflight/upload
    const previous = parsePendingCommand(
      JSON.stringify({
        id: 'cmd-1',
        startedAt: '2026-12-02T00:00:00.000Z',
        preserveDraft: true,
        payload: JSON.stringify({
          request: 'Pending turn',
          expectedRevision: 'src-1',
          expectedSettingsRevision: 3,
        }),
      })
    );
    expect(previous).not.toBeNull();
    const replay = planStorySubmission(
      baseInput({
        hasActiveRun: true,
        composerText: '',
        previous,
      })
    );
    expect(replay.ok).toBe(true);
    if (!replay.ok) return;
    expect(replay.flow).toBe('command-replay');
    expect(replay.isReplay).toBe(true);
    expect(replay.needsPreflight).toBe(false);
    expect(replay.needsImageUpload).toBe(false);
    expect(replay.preserveDraft).toBe(true);
    expect(replay.replayKey).toBe('cmd-1');
  });

  test('rejects invalid states cleanly before any side effects', () => {
    expect(planStorySubmission(baseInput({ chatReady: false }))).toEqual({
      ok: false,
      reason: 'chat-not-ready',
    });
    expect(planStorySubmission(baseInput({ submitLocked: true }))).toEqual({
      ok: false,
      reason: 'submit-locked',
    });
    expect(planStorySubmission(baseInput({ editedRequest: 'orphan' }))).toEqual({
      ok: false,
      reason: 'edited-without-retry',
    });
    expect(planStorySubmission(baseInput({ hasActiveRun: true }))).toEqual({
      ok: false,
      reason: 'active-run-in-progress',
    });
    expect(planStorySubmission(baseInput({ composerText: '   ', draftImageCount: 0 }))).toEqual({
      ok: false,
      reason: 'empty-composer',
    });
    expect(
      planStorySubmission(
        baseInput({
          retryRunId: 'run-1',
          retryRun: reusableRun({ opening: true }),
        })
      )
    ).toEqual({ ok: false, reason: 'run-not-reusable' });
    expect(
      planStorySubmission(
        baseInput({
          retryRunId: 'run-1',
          retryRun: reusableRun(),
          editedRequest: '   ',
        })
      )
    ).toEqual({ ok: false, reason: 'empty-edited-request' });

    const previous = parsePendingCommand(
      JSON.stringify({
        id: 'cmd-1',
        payload: JSON.stringify({
          request: 'Pending',
          expectedRevision: null,
          expectedSettingsRevision: 1,
        }),
      })
    );
    expect(
      planStorySubmission(
        baseInput({
          previous,
          queued: { text: 'Queued', loreContextReset: false, ...queuedContext },
        })
      )
    ).toEqual({ ok: false, reason: 'queued-blocked-by-previous' });
    expect(canReuseRun(reusableRun({ status: 'running' }))).toBe(false);
    expect(canReuseRun(reusableRun({ request: '   ', snapshot: { requestImages: [{}] } }))).toBe(
      true
    );
  });

  test.each([{ settingsRevision: 4 }, { profileRevision: 3 }])(
    'a queued request cannot adopt a later reader revision %j',
    (change) => {
      expect(
        planStorySubmission(
          baseInput({
            ...change,
            queued: { text: 'Queued', loreContextReset: false, ...queuedContext },
          })
        )
      ).toEqual({ ok: false, reason: 'queued-settings-changed' });
    }
  );

  test('a queued request never follows another branch or a later scene', () => {
    expect(
      planStorySubmission(
        baseInput({
          headRevision: 'other-scene',
          queued: { text: 'Queued', loreContextReset: false, ...queuedContext },
        })
      )
    ).toEqual({ ok: false, reason: 'queued-head-changed' });
  });

  test('guards reject stale navigation or edited drafts after async preflight and image upload', () => {
    const baseGuard = {
      flow: 'composer' as const,
      sentView: 'chat-1:src-1',
      currentView: 'chat-1:src-1',
      sentEpoch: 2,
      currentEpoch: 2,
      sentDraftRevision: 5,
      currentDraftRevision: 5,
      payloadRequest: 'Hello',
      currentDraftText: 'Hello',
      payloadLoreContextReset: false,
      currentLoreReset: false,
    };
    expect(verifyPostPreflightGuard(baseGuard)).toBe(true);
    expect(verifyPostPreflightGuard({ ...baseGuard, currentView: 'chat-2:' })).toBe(false);
    expect(verifyPostPreflightGuard({ ...baseGuard, currentEpoch: 3 })).toBe(false);
    expect(verifyPostPreflightGuard({ ...baseGuard, currentDraftRevision: 6 })).toBe(false);
    expect(verifyPostPreflightGuard({ ...baseGuard, currentDraftText: 'Changed' })).toBe(false);
    expect(verifyPostPreflightGuard({ ...baseGuard, currentLoreReset: true })).toBe(false);

    expect(
      verifyPostPreflightGuard({
        ...baseGuard,
        flow: 'queued-handoff',
        currentEpoch: 99,
        queuedLeft: false,
      })
    ).toBe(true);
    expect(
      verifyPostPreflightGuard({
        ...baseGuard,
        flow: 'queued-handoff',
        queuedLeft: true,
      })
    ).toBe(false);

    expect(
      verifyPostUploadGuard({
        sentView: 'chat-1:src-1',
        currentView: 'chat-1:src-1',
        sentEpoch: 2,
        currentEpoch: 2,
        sentDraftRevision: 5,
        currentDraftRevision: 5,
      })
    ).toBe(true);
    expect(
      verifyPostUploadGuard({
        sentView: 'chat-1:src-1',
        currentView: 'chat-1:src-1',
        sentEpoch: 2,
        currentEpoch: 2,
        sentDraftRevision: 5,
        currentDraftRevision: 6,
      })
    ).toBe(false);
  });

  test('resolves acceptance and failure outcomes preserving no-duplicate-send invariants', () => {
    const copySuccess = resolveSubmissionSuccess({
      flow: 'retry',
      idempotencyKey: 'k-1',
      startedAt: '2026-12-02T00:00:00.000Z',
      preserveDraft: true,
      isReplay: false,
      hasLocalDraftStored: false,
      payload: {
        retryOf: 'run-1',
        retryMode: 'copy',
        request: 'Retry me',
        expectedRevision: 'src-1',
        expectedSettingsRevision: 1,
      },
      chatId: 'chat-1',
      admittedRunId: 'run-2',
      admittedChatId: 'chat-2',
      sameView: true,
      sameEpoch: true,
    });
    expect(copySuccess.phase.status).toBe('accepted');
    expect(copySuccess.clearComposerDraft).toBe(false);
    expect(copySuccess.switchToChatId).toBe('chat-2');
    expect(copySuccess.notice).toBeNull();

    const replaySuccessWithDraft = resolveSubmissionSuccess({
      flow: 'command-replay',
      idempotencyKey: 'k-2',
      startedAt: '2026-12-02T00:00:00.000Z',
      preserveDraft: false,
      isReplay: true,
      hasLocalDraftStored: true,
      payload: {
        request: 'Old turn',
        loreContextReset: true,
        expectedRevision: 'src-1',
        expectedSettingsRevision: 1,
      },
      chatId: 'chat-1',
      admittedRunId: 'run-3',
      admittedChatId: 'chat-1',
      sameView: true,
      sameEpoch: true,
    });
    expect(replaySuccessWithDraft.clearLoreReset).toBe(true);
    expect(replaySuccessWithDraft.clearComposerDraft).toBe(true);
    expect(replaySuccessWithDraft.notice).toContain('새 초안은 보내지 않았어요');

    const uncertainNetwork = resolveSubmissionFailure({
      flow: 'composer',
      idempotencyKey: 'k-3',
      startedAt: '2026-12-02T00:00:00.000Z',
      isReplay: false,
      definiteRejection: false,
      httpStatus: null,
    });
    expect(uncertainNetwork.phase.status).toBe('uncertain');
    expect(uncertainNetwork.clearSavedCommand).toBe(false);
    expect(uncertainNetwork.confirmationBlocked).toBe(false);

    const replayConflict = resolveSubmissionFailure({
      flow: 'command-replay',
      idempotencyKey: 'k-4',
      startedAt: '2026-12-02T00:00:00.000Z',
      isReplay: true,
      definiteRejection: true,
      httpStatus: 409,
    });
    expect(replayConflict.phase.status).toBe('uncertain');
    expect(replayConflict.confirmationBlocked).toBe(true);
    expect(replayConflict.clearSavedCommand).toBe(false);

    const definiteQueuedReject = resolveSubmissionFailure({
      flow: 'queued-handoff',
      idempotencyKey: 'k-5',
      startedAt: '2026-12-02T00:00:00.000Z',
      isReplay: false,
      definiteRejection: true,
      httpStatus: 400,
    });
    expect(definiteQueuedReject.phase.status).toBe('failed');
    expect(definiteQueuedReject.clearSavedCommand).toBe(true);
    expect(definiteQueuedReject.markQueuedRejected).toBe(true);
  });

  test('parsePendingCommand rejects corrupted or contradictory payloads', () => {
    expect(parsePendingCommand(null)).toBeNull();
    expect(parsePendingCommand('not-json')).toBeNull();
    expect(
      parsePendingCommand(
        JSON.stringify({
          id: 'cmd-1',
          payload: JSON.stringify({
            request: 'hi',
            judgmentRecovery: true,
            editedRequest: true,
            retryOf: 'run-1',
            expectedRevision: null,
            expectedSettingsRevision: 1,
          }),
        })
      )
    ).toBeNull();
    expect(
      parsePendingCommand(
        JSON.stringify({
          id: 'cmd-1',
          payload: JSON.stringify({
            request: 'hi',
            retryMode: 'copy',
            expectedRevision: null,
            expectedSettingsRevision: 1,
          }),
        })
      )
    ).toBeNull();
  });
});
