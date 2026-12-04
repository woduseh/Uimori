import { describe, expect, test } from 'vitest';
import type { Job, Source } from '../core/types.js';
import { deriveSceneRepresentation } from '../web/features/reader/scene-representation.js';

const source: Pick<Source, 'id' | 'hash'> = {
  id: 'src-1',
  hash: 'hash-1',
};

function translationJob(overrides: Partial<Job> = {}): Job {
  return {
    id: 'job-1',
    chatId: 'chat-1',
    sourceRevision: source.id,
    sourceHash: source.hash,
    kind: 'translation',
    status: 'completed',
    attempt: 1,
    revision: 1,
    result: {
      mock: false,
      sourceRevision: source.id,
      sourceHash: source.hash,
      text: '한국어 번역문',
    },
    error: null,
    ...overrides,
  };
}

describe('deriveSceneRepresentation', () => {
  test('returns a generate control when no translation exists in original mode', () => {
    const state = deriveSceneRepresentation({
      source,
      jobs: [],
      mode: 'original',
      translationRequestPending: false,
    });

    expect(state.validTranslation).toBeNull();
    expect(state.canRetranslate).toBe(false);
    expect(state.control).toEqual({
      kind: 'generate',
      label: '번역 생성',
      disabled: false,
    });
  });

  test('keeps a non-requesting switch toggle when a completed translation exists', () => {
    const state = deriveSceneRepresentation({
      source,
      jobs: [translationJob()],
      mode: 'original',
      translationRequestPending: true,
    });

    expect(state.validTranslation?.text).toBe('한국어 번역문');
    expect(state.canRetranslate).toBe(true);
    expect(state.control).toEqual({
      kind: 'toggle',
      activeMode: 'original',
      translationLabel: '번역 보기',
      translationAction: 'switch',
      translationDisabled: false,
    });
  });

  test('switches without re-requesting while a translation job is active', () => {
    for (const status of ['queued', 'running'] as const) {
      const state = deriveSceneRepresentation({
        source,
        jobs: [translationJob({ status, result: undefined })],
        mode: 'original',
        translationRequestPending: false,
      });

      expect(state.translationActive).toBe(true);
      expect(state.translationLoading).toBe(true);
      expect(state.canRetranslate).toBe(false);
      expect(state.control).toEqual({
        kind: 'toggle',
        activeMode: 'original',
        translationLabel: '번역 보기',
        translationAction: 'switch',
        translationDisabled: false,
      });
    }
  });

  test('offers retry toggle on retryable translation failure without previous result', () => {
    const state = deriveSceneRepresentation({
      source,
      jobs: [translationJob({ status: 'failed', result: undefined, error: 'PROVIDER_FAILED' })],
      mode: 'original',
      translationRequestPending: false,
    });

    expect(state.translationRetryable).toBe(true);
    expect(state.canRetranslate).toBe(false);
    expect(state.control).toEqual({
      kind: 'toggle',
      activeMode: 'original',
      translationLabel: '번역 다시 시도',
      translationAction: 'request',
      translationDisabled: false,
    });
  });

  test('preserves switch toggle when a failed retranslation still has a previous completed translation', () => {
    const previous = translationJob({ id: 'job-prev', revision: 1 });
    const failedRetry = translationJob({
      id: 'job-retry',
      revision: 2,
      status: 'failed',
      result: undefined,
      previousResult: {
        jobId: previous.id,
        revision: 1,
        result: previous.result!,
      },
    });
    const state = deriveSceneRepresentation({
      source,
      jobs: [failedRetry],
      mode: 'original',
      translationRequestPending: false,
    });

    expect(state.validTranslation?.text).toBe('한국어 번역문');
    expect(state.canRetranslate).toBe(false);
    expect(state.control).toEqual({
      kind: 'toggle',
      activeMode: 'original',
      translationLabel: '번역 보기',
      translationAction: 'switch',
      translationDisabled: false,
    });
  });

  test('keeps stale or previous-hash completed translations readable as outdated while empty stale jobs fall back to generate', () => {
    const stale = translationJob({ status: 'stale' });
    const oldHash = translationJob({ id: 'job-old', sourceHash: 'old-hash' });

    const originalMode = deriveSceneRepresentation({
      source,
      jobs: [stale, oldHash],
      mode: 'original',
      translationRequestPending: false,
    });
    expect(originalMode.translationOutdated).toBe(true);
    expect(originalMode.validTranslation?.text).toBe('한국어 번역문');
    expect(originalMode.canRetranslate).toBe(true);
    expect(originalMode.control).toEqual({
      kind: 'toggle',
      activeMode: 'original',
      translationLabel: '번역 보기',
      translationAction: 'switch',
      translationDisabled: false,
    });

    const emptyStale = translationJob({ status: 'stale', result: undefined });
    const noResultOriginal = deriveSceneRepresentation({
      source,
      jobs: [emptyStale],
      mode: 'original',
      translationRequestPending: false,
    });
    expect(noResultOriginal.control.kind).toBe('generate');

    const noResultTranslation = deriveSceneRepresentation({
      source,
      jobs: [emptyStale],
      mode: 'translation',
      translationRequestPending: true,
    });
    expect(noResultTranslation.control).toEqual({
      kind: 'toggle',
      activeMode: 'translation',
      translationLabel: '번역 생성',
      translationAction: 'request',
      translationDisabled: true,
    });
  });

  test('offers continue toggle when latest failed translation preserves partialText', () => {
    const partialFailed = translationJob({
      status: 'failed',
      error: 'AUXILIARY_PROVIDER_PARTIAL',
      result: {
        mock: false,
        sourceRevision: source.id,
        sourceHash: source.hash,
        partial: true,
        partialText: '보존된 부분 번역문',
      },
    });
    const state = deriveSceneRepresentation({
      source,
      jobs: [partialFailed],
      mode: 'original',
      translationRequestPending: false,
    });

    expect(state.validTranslation).toBeNull();
    expect(state.control).toEqual({
      kind: 'toggle',
      activeMode: 'original',
      translationLabel: '이어서 번역',
      translationAction: 'continue',
      translationDisabled: false,
    });
  });
});
