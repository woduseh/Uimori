import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, test, vi } from 'vitest';
import type { Job, Source } from '../core/types.js';
import { JobActions, retryable } from '../web/features/reader/SceneJobWidgets.js';
import { SceneProseBody } from '../web/features/reader/SceneProseBody.js';
import { SceneRepresentationControl } from '../web/features/reader/SceneRepresentationControl.js';
import { deriveSceneRepresentation } from '../web/features/reader/scene-representation.js';
import { translationPlaceholderMessages } from '../web/features/reader/source-reader-dom.js';

function makeSource(overrides: Partial<Source> = {}): Source {
  return {
    id: 'src-1',
    chatId: 'chat-1',
    parentRevision: null,
    runId: null,
    text: 'The rain fell softly against the window.',
    hash: 'hash-1',
    editRevision: 0,
    ...overrides,
  };
}

function makeTranslationJob(overrides: Partial<Job> = {}): Job {
  return {
    id: 'job-tr-1',
    chatId: 'chat-1',
    sourceRevision: 'src-1',
    sourceHash: 'hash-1',
    kind: 'translation',
    status: 'failed',
    revision: 1,
    attempt: 1,
    error: 'PROVIDER_TIMEOUT',
    result: null,
    ...overrides,
  };
}

describe('translation placeholder failure causes and retry actions', () => {
  test('translationPlaceholderMessages includes refused and retryable accepts refused', () => {
    expect(translationPlaceholderMessages.refused).toBe('한국어 번역이 거절됐어요.');
    expect(translationPlaceholderMessages.failed).toBe('한국어 번역을 완료하지 못했어요.');
    expect(translationPlaceholderMessages.cancelled).toBe('한국어 번역을 취소했어요.');
    expect(translationPlaceholderMessages.interrupted).toBe('한국어 번역이 중단됐어요.');
    expect(translationPlaceholderMessages.partial).toBe('한국어 번역이 일부만 생성됐어요.');

    expect(retryable('refused')).toBe(true);
    expect(retryable('failed')).toBe(true);
    expect(retryable('cancelled')).toBe(true);
    expect(retryable('interrupted')).toBe(true);
    expect(retryable('partial')).toBe(true);
    expect(retryable('queued')).toBe(false);
    expect(retryable('running')).toBe(false);
    expect(retryable('completed')).toBe(false);
  });

  test.each(['failed', 'refused', 'cancelled', 'interrupted', 'partial'] as const)(
    'deriveSceneRepresentation clears activeMode for %s translation in translation mode',
    (status) => {
      const source = makeSource();
      const job = makeTranslationJob({ status: status as Job['status'] });

      const inTranslation = deriveSceneRepresentation({
        source,
        jobs: [job],
        mode: 'translation',
        translationRequestPending: false,
      });
      expect(inTranslation.translationRetryable).toBe(true);
      expect(inTranslation.canRetranslate).toBe(false);
      expect(inTranslation.control).toEqual({
        kind: 'toggle',
        activeMode: null,
        translationLabel: '번역 다시 시도',
        translationAction: 'request',
        translationDisabled: false,
      });

      const inOriginal = deriveSceneRepresentation({
        source,
        jobs: [job],
        mode: 'original',
        translationRequestPending: false,
      });
      expect(inOriginal.control.kind).toBe('toggle');
      if (inOriginal.control.kind === 'toggle') {
        expect(inOriginal.control.activeMode).toBe('original');
      }
    }
  );

  test.each([
    ['failed', 'TRANSLATION_REFUSAL_CHECK_FAILED'],
    ['failed', 'JEV_INPUT_BUDGET'],
    ['interrupted', null],
  ] as const)('the header offers judgment recovery for %s (%s)', (status, error) => {
    const result = {
      sourceRevision: 'src-1',
      sourceHash: 'hash-1',
      mock: false,
      text: '창문에 비가 부드럽게 내렸다.',
      judgmentPending: true as const,
    };
    const job = makeTranslationJob({ status, error, result });
    const actions = (target: Job) =>
      renderToStaticMarkup(
        createElement(JobActions, { job: target, onError: vi.fn(), refresh: vi.fn(async () => {}) })
      );
    expect(actions(job)).toContain('번역 후보 확인');
    expect(actions(job)).toContain('번역 판정만 다시 시도');
    expect(actions({ ...job, judgmentRecoveryAvailable: false })).not.toContain('번역 후보 확인');
    expect(actions({ ...job, result: { ...result, judgmentRefused: true } })).not.toContain(
      '번역 후보 확인'
    );
    const derive = (job: Job, translationRequestPending = false) =>
      deriveSceneRepresentation({
        source: makeSource(),
        jobs: [job],
        mode: 'translation',
        translationRequestPending,
      });
    expect(derive(job)).toMatchObject({
      canRetranslate: true,
      control: {
        kind: 'toggle',
        activeMode: null,
        translationLabel: '번역 판정만 다시 시도',
        translationAction: 'rejudge',
        translationDisabled: false,
      },
    });
    expect(derive(job, true).control).toMatchObject({ translationDisabled: true });
    expect(
      derive({ ...job, result: { ...result, partial: true, partialText: '창문에' } }).control
    ).toMatchObject({ translationAction: 'continue' });
    expect(
      derive({ ...job, previousResult: { jobId: 'earlier', revision: 1, result } })
    ).toMatchObject({
      canRejudge: true,
      control: { translationAction: 'switch' },
    });
  });

  test('deriveSceneRepresentation keeps activeMode when translation can switch', () => {
    const source = makeSource();
    const completed = makeTranslationJob({
      status: 'completed',
      error: null,
      result: {
        sourceRevision: 'src-1',
        sourceHash: 'hash-1',
        text: '창문에 비가 부드럽게 내렸다.',
        mock: false,
      },
    });
    const derivedCompleted = deriveSceneRepresentation({
      source,
      jobs: [completed],
      mode: 'translation',
      translationRequestPending: false,
    });
    expect(derivedCompleted.control.kind).toBe('toggle');
    if (derivedCompleted.control.kind === 'toggle') {
      expect(derivedCompleted.control.activeMode).toBe('translation');
      expect(derivedCompleted.control.translationAction).toBe('switch');
    }

    const running = makeTranslationJob({ status: 'running', error: null });
    const derivedRunning = deriveSceneRepresentation({
      source,
      jobs: [running],
      mode: 'translation',
      translationRequestPending: false,
    });
    expect(derivedRunning.control.kind).toBe('toggle');
    if (derivedRunning.control.kind === 'toggle') {
      expect(derivedRunning.control.activeMode).toBe('translation');
      expect(derivedRunning.control.translationAction).toBe('switch');
    }
  });

  test('SceneRepresentationControl renders unpressed retry button when activeMode is null', () => {
    const html = renderToStaticMarkup(
      createElement(SceneRepresentationControl, {
        control: {
          kind: 'toggle',
          activeMode: null,
          translationLabel: '번역 다시 시도',
          translationAction: 'request',
          translationDisabled: false,
        },
        onSelectTranslation: vi.fn(),
        onSelectOriginal: vi.fn(),
      })
    );
    expect(html).toContain('번역 다시 시도');
    expect(html).not.toContain('aria-pressed="true"');
    expect(html.match(/aria-pressed="false"/g)?.length).toBe(2);
  });

  test('SceneProseBody renders error, provider rejection, and retry button inside translation-placeholder without duplicating in derived-summary', () => {
    const source = makeSource();
    const failedJob = makeTranslationJob({
      status: 'failed',
      error: 'HTTP 400 Bad Request',
      rejection: {
        httpStatus: 400,
        options: ['temperature'],
        providerCode: '400',
        message: 'temperature is unsupported',
      },
    });

    const html = renderToStaticMarkup(
      createElement(SceneProseBody, {
        source,
        mode: 'translation',
        hasPackages: false,
        presentation: undefined,
        nativeAction: vi.fn(),
        editor: null,
        pending: '',
        translation: failedJob,
        displayTranslation: undefined,
        validTranslation: undefined,
        translationOutdated: false,
        translationLoading: false,
        blocks: [],
        translationBlocks: [],
        illustrations: [],
        assets: [],
        jobs: [failedJob],
        displayJobs: [failedJob],
        hasActivityNode: false,
        revisionTarget: null,
        bookmarkRef: { current: null },
        onRetranslate: vi.fn(),
        onSwitchMode: vi.fn(),
        onApplyRevision: vi.fn(async () => {}),
        onRefresh: vi.fn(async () => {}),
        onReportActionError: vi.fn(),
      })
    );

    expect(html).toContain('class="translation-placeholder" role="status"');
    expect(html).toContain('한국어 번역을 완료하지 못했어요.');
    expect(html).toContain('role="alert"');
    expect(html).toContain('class="provider-rejection"');
    expect(html).toContain('현재 설정으로 번역 다시 시도');
    expect(html).toContain('원문부터 읽기');
    // Error alert and retry action should appear once (inside placeholder), not duplicated in .derived-summary
    expect(html.match(/role="alert"/g)?.length).toBe(1);
    expect(html.match(/현재 설정으로 번역 다시 시도/g)?.length).toBe(1);
  });

  test('SceneProseBody renders refused message and retry button for refused translations', () => {
    const source = makeSource();
    const refusedJob = makeTranslationJob({
      status: 'refused' as Job['status'],
      error: 'TRANSLATION_REFUSED',
    });

    const html = renderToStaticMarkup(
      createElement(SceneProseBody, {
        source,
        mode: 'translation',
        hasPackages: false,
        presentation: undefined,
        nativeAction: vi.fn(),
        editor: null,
        pending: '',
        translation: refusedJob,
        displayTranslation: undefined,
        validTranslation: undefined,
        translationOutdated: false,
        translationLoading: false,
        blocks: [],
        translationBlocks: [],
        illustrations: [],
        assets: [],
        jobs: [refusedJob],
        displayJobs: [refusedJob],
        hasActivityNode: true,
        revisionTarget: null,
        bookmarkRef: { current: null },
        onRetranslate: vi.fn(),
        onSwitchMode: vi.fn(),
        onApplyRevision: vi.fn(async () => {}),
        onRefresh: vi.fn(async () => {}),
        onReportActionError: vi.fn(),
      })
    );

    expect(html).toContain('한국어 번역이 거절됐어요.');
    expect(html).toContain('role="alert"');
    expect(html).toContain('현재 설정으로 번역 다시 시도');
  });

  test('SceneProseBody omits cancel button in translation-placeholder for queued jobs', () => {
    const source = makeSource();
    const queuedJob = makeTranslationJob({
      status: 'queued',
      error: null,
    });

    const html = renderToStaticMarkup(
      createElement(SceneProseBody, {
        source,
        mode: 'translation',
        hasPackages: false,
        presentation: undefined,
        nativeAction: vi.fn(),
        editor: null,
        pending: '',
        translation: queuedJob,
        displayTranslation: undefined,
        validTranslation: undefined,
        translationOutdated: false,
        translationLoading: false,
        blocks: [],
        translationBlocks: [],
        illustrations: [],
        assets: [],
        jobs: [queuedJob],
        displayJobs: [queuedJob],
        hasActivityNode: true,
        revisionTarget: null,
        bookmarkRef: { current: null },
        onRetranslate: vi.fn(),
        onSwitchMode: vi.fn(),
        onApplyRevision: vi.fn(async () => {}),
        onRefresh: vi.fn(async () => {}),
        onReportActionError: vi.fn(),
      })
    );

    expect(html).toContain('한국어 번역이 아직 준비되지 않았어요.');
    expect(html).not.toContain('한국어 번역 취소');
    expect(html).not.toContain('현재 설정으로 번역 다시 시도');
  });
});
