import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createHash, randomUUID } from 'node:crypto';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, test } from 'vitest';
import { displayTranslationJob, visibleTranslationJob } from '../core/translation-display.js';
import type { Job, Source } from '../core/types.js';
import {
  editSource,
  editTranslation,
  shownTranslationChanged,
} from '../server/chat/source-editing.js';
import { sceneConflictReview } from '../web/features/reader/scene-conflict.js';
import {
  deriveSceneRepresentation,
  resolveDisplayTranslationJob,
} from '../web/features/reader/scene-representation.js';
import {
  resolveSceneConflictSaved,
  SceneTextEditor,
} from '../web/features/reader/SceneTextEditor.js';
import { createFixtureChat } from './fixtures/chat.js';
import { createTestStore } from './fixtures/story.js';

function makeSource(overrides: Partial<Source> = {}): Source {
  return {
    id: 'src-1',
    chatId: 'chat-1',
    runId: 'run-1',
    parentRevision: null,
    text: 'Updated original scene text.',
    hash: 'hash-edited',
    editRevision: 1,
    translationRevision: 2,
    ...overrides,
  };
}

function makeTranslationJob(overrides: Partial<Job> = {}): Job {
  const text = overrides.result?.text ?? '이전 원문 기준 한국어 번역입니다.';
  const textHash = createHash('sha256').update(text).digest('hex');
  return {
    id: 'job-stale-1',
    chatId: 'chat-1',
    sourceRevision: 'src-1',
    sourceHash: 'hash-original',
    kind: 'translation',
    status: 'stale',
    revision: 2,
    attempt: 1,
    error: null,
    result: {
      sourceRevision: 'src-1',
      sourceHash: 'hash-original',
      text,
      mock: false,
    },
    translationLayout: {
      textHash,
      blocks: [],
    },
    ...overrides,
  };
}

describe('visibleTranslationJob and outdated translation editing', () => {
  test('the first tied retry retains its previous translation over an older original', () => {
    const source = makeSource();
    const stale = makeTranslationJob({ revision: 9 });
    const retry = makeTranslationJob({
      id: 'retry',
      status: 'running',
      sourceHash: source.hash,
      revision: 4,
      result: undefined,
      previousResult: {
        jobId: 'previous',
        revision: 3,
        result: {
          sourceRevision: source.id,
          sourceHash: source.hash,
          text: '직전 번역',
          mock: false,
        },
      },
    });
    const jobs = Object.freeze([stale, retry, { ...retry, id: 'tie', previousResult: undefined }]);
    const state = deriveSceneRepresentation({
      source,
      jobs,
      mode: 'translation',
      translationRequestPending: false,
    });
    expect(state.translation?.id).toBe('retry');
    expect(state.displayTranslation?.id).toBe('previous');
    expect(state.validTranslation?.text).toBe('직전 번역');
    expect(state.translationOutdated).toBe(false);
  });

  test('visibleTranslationJob returns current translation first, suppresses stale during active job, and falls back to stale otherwise', () => {
    const source = makeSource();
    const staleJob = makeTranslationJob();
    const currentJob = makeTranslationJob({
      id: 'job-current',
      sourceHash: source.hash,
      status: 'completed',
      revision: 3,
      result: {
        sourceRevision: source.id,
        sourceHash: source.hash,
        text: '최신 번역입니다.',
        mock: false,
      },
    });
    const activeJob = makeTranslationJob({
      id: 'job-running',
      sourceHash: source.hash,
      status: 'running',
      revision: 3,
      result: null,
      translationLayout: undefined,
    });

    // Strict displayTranslationJob continues to reject stale jobs
    expect(displayTranslationJob(source, staleJob)).toBeUndefined();
    // visibleTranslationJob falls back to stale when no active job runs
    expect(visibleTranslationJob(source, [staleJob])).toEqual(staleJob);
    expect(resolveDisplayTranslationJob(source, [staleJob])).toEqual(staleJob);
    // Current completed job takes priority over stale
    expect(visibleTranslationJob(source, [staleJob, currentJob])).toEqual(currentJob);
    // Active queued/running job suppresses stale fallback
    expect(visibleTranslationJob(source, [staleJob, activeJob])).toBeUndefined();

    // deriveSceneRepresentation shares the same rule
    const rep = deriveSceneRepresentation({
      source,
      jobs: [staleJob],
      mode: 'translation',
      translationRequestPending: false,
    });
    expect(rep.displayTranslation).toEqual(staleJob);
    expect(rep.translationOutdated).toBe(true);
  });

  test('SceneTextEditor prefills outdated translation, renders Korean notice, and keeps comparison and revision tools available', () => {
    const source = makeSource();
    const staleJob = makeTranslationJob();
    const client = new QueryClient();

    const translationHtml = renderToStaticMarkup(
      createElement(
        QueryClientProvider,
        { client },
        createElement(SceneTextEditor, {
          role: 'translation',
          start: 0,
          source,
          translation: staleJob,
          translationOutdated: true,
          onCancel: () => {},
          onSaved: async () => {},
        })
      )
    );

    expect(translationHtml).toContain('이전 원문 기준 한국어 번역입니다.');
    expect(translationHtml).toContain('data-testid="scene-editor-outdated-notice"');
    expect(translationHtml).toContain(
      '원문이 수정되어 이전 번역과 일부 다를 수 있어요. 저장하면 현재 원문 기준 번역으로 반영돼요.'
    );
    expect(translationHtml).toContain('원문 대조');
    expect(translationHtml).toContain('저장본 비교');
    expect(translationHtml).not.toContain('선택 구절 퇴고');

    const originalHtml = renderToStaticMarkup(
      createElement(
        QueryClientProvider,
        { client },
        createElement(SceneTextEditor, {
          role: 'original',
          start: 0,
          source,
          translation: staleJob,
          translationOutdated: true,
          onCancel: () => {},
          onSaved: async () => {},
        })
      )
    );

    expect(originalHtml).toContain('Updated original scene text.');
    expect(originalHtml).toContain('번역 대조');
    expect(originalHtml).not.toContain('data-testid="scene-editor-outdated-notice"');
  });

  test('SaveConflictDialog helper resolves saved stale translation text and revision instead of empty fallback', () => {
    const source = makeSource();
    const staleJob = makeTranslationJob({ revision: 4 });

    const saved = resolveSceneConflictSaved(source, [staleJob], 'translation');
    expect(saved).toEqual({
      latestSavedText: '이전 원문 기준 한국어 번역입니다.',
      latestRevision: 4,
      latestSourceHash: source.hash,
    });

    const review = sceneConflictReview(
      saved.latestSavedText,
      {
        draftText: '내가 수정한 초안입니다.',
        canOverwrite: true,
        onKeep: () => {},
        onAcceptSaved: async () => {},
        onOverwrite: async () => {},
      },
      '저장된 번역 없음'
    );
    const reviewHtml = renderToStaticMarkup(review.content);
    expect(reviewHtml).toContain('이전 원문 기준 한국어 번역입니다.');
    expect(reviewHtml).not.toContain('저장된 번역 없음');
  });

  test('server editTranslation and shownTranslationChanged accept stale translation revision and textHash cleanly', () => {
    const store = createTestStore();
    const chat = createFixtureChat(store, 'Outdated Translation Edit Test');
    const run = store.createRun(
      chat.id,
      {
        request: '첫 장면을 써 줘.',
        expectedRevision: chat.headRevision,
        expectedSettingsRevision: chat.settingsRevision,
        idempotencyKey: randomUUID(),
      },
      (c) => ({
        chatId: chat.id,
        parentRevision: c.headRevision,
        settingsRevision: c.settingsRevision,
        settings: c.settings,
        request: '첫 장면을 써 줘.',
        history: store.history(c.headRevision),
        resources: [],
      })
    ).run;
    store.startRun(run.id);
    const initialSource = store.source(
      store.completeRun(run.id, 'Original harbor scene before typo fix.', {
        modelCalls: 0,
        inputTokens: null,
        outputTokens: null,
        costUsd: null,
      }).id
    );

    const initialTranslation = editTranslation(store, initialSource.id, {
      text: '오타 수정 전 항구 장면 번역.',
      expectedRevision: 0,
      expectedSourceHash: initialSource.hash,
    });

    const editedSource = editSource(store, initialSource.id, {
      text: 'Original harbor scene after typo fix.',
      expectedRevision: 0,
    });

    const staleJob = store.job(initialTranslation.id);
    expect(staleJob.status).toBe('stale');
    expect(staleJob.translationLayout?.textHash).toBe(
      createHash('sha256').update('오타 수정 전 항구 장면 번역.').digest('hex')
    );

    // Selection revision and save CAS accept visible stale translation revision and textHash
    expect(
      shownTranslationChanged(store, editedSource.id, {
        sourceHash: editedSource.hash,
        revision: staleJob.revision!,
        textHash: staleJob.translationLayout!.textHash,
      })
    ).toBe(false);

    // Saving manual edits over stale translation succeeds without 409 and binds to current source.hash
    const saved = editTranslation(store, editedSource.id, {
      text: '오타 수정 후 다듬은 항구 장면 번역.',
      expectedRevision: staleJob.revision!,
      expectedSourceHash: editedSource.hash,
    });
    expect(saved.status).toBe('completed');
    expect(saved.sourceHash).toBe(editedSource.hash);
    expect(saved.result?.manual).toBe(true);
    expect(saved.result?.text).toBe('오타 수정 후 다듬은 항구 장면 번역.');

    // Outdated banner clears once saved translation matches current source.hash
    const repAfterSave = deriveSceneRepresentation({
      source: editedSource,
      jobs: [staleJob, saved],
      mode: 'translation',
      translationRequestPending: false,
    });
    expect(repAfterSave.displayTranslation?.id).toBe(saved.id);
    expect(repAfterSave.translationOutdated).toBe(false);
  });

  test('manual save and shownTranslationChanged succeed on stale translation after a failed retranslation without 409 loops', () => {
    const store = createTestStore();
    const chat = createFixtureChat(store, 'Failed Retranslation Stale Save Test');
    const run = store.createRun(
      chat.id,
      {
        request: '첫 장면을 써 줘.',
        expectedRevision: chat.headRevision,
        expectedSettingsRevision: chat.settingsRevision,
        idempotencyKey: randomUUID(),
      },
      (c) => ({
        chatId: chat.id,
        parentRevision: c.headRevision,
        settingsRevision: c.settingsRevision,
        settings: c.settings,
        request: '첫 장면을 써 줘.',
        history: store.history(c.headRevision),
        resources: [],
      })
    ).run;
    store.startRun(run.id);
    const initialSource = store.source(
      store.completeRun(run.id, 'Original harbor scene before typo fix.', {
        modelCalls: 0,
        inputTokens: null,
        outputTokens: null,
        costUsd: null,
      }).id
    );

    const initialTranslation = editTranslation(store, initialSource.id, {
      text: '오타 수정 전 항구 장면 번역.',
      expectedRevision: 0,
      expectedSourceHash: initialSource.hash,
    });
    const editedSource = editSource(store, initialSource.id, {
      text: 'Original harbor scene after typo fix.',
      expectedRevision: 0,
    });

    // Simulate a failed retranslation attempt (rev 2) on top of the stale rev 1 translation.
    const failedJobId = randomUUID();
    const now = new Date().toISOString();
    store.db
      .prepare(
        "INSERT INTO jobs(id,chat_id,source_revision,source_hash,kind,status,revision,generation,error,created_at,updated_at) VALUES(?,?,?,?,'translation','failed',2,1,'PROVIDER_TIMEOUT',?,?)"
      )
      .run(failedJobId, chat.id, editedSource.id, editedSource.hash, now, now);

    const refreshedSource = store.source(editedSource.id);
    const staleJob = store.job(initialTranslation.id);
    const failedJob = store.job(failedJobId);
    expect(refreshedSource.translationRevision).toBe(2);
    expect(staleJob.revision).toBe(1);

    // Conflict helper resolves the visible stale text paired with the latest revision (2).
    const conflictSaved = resolveSceneConflictSaved(
      refreshedSource,
      [staleJob, failedJob],
      'translation'
    );
    expect(conflictSaved).toEqual({
      latestSavedText: '오타 수정 전 항구 장면 번역.',
      latestRevision: 2,
      latestSourceHash: refreshedSource.hash,
    });

    // CAS check accepts the latest revision (2) and the visible stale translation's textHash.
    expect(
      shownTranslationChanged(store, refreshedSource.id, {
        sourceHash: refreshedSource.hash,
        revision: conflictSaved.latestRevision,
        textHash: staleJob.translationLayout!.textHash,
      })
    ).toBe(false);

    // Saving manual edits with expectedRevision=2 succeeds instead of looping on 409.
    const saved = editTranslation(store, refreshedSource.id, {
      text: '재번역 실패 후 수동으로 다듬은 항구 장면 번역.',
      expectedRevision: conflictSaved.latestRevision,
      expectedSourceHash: refreshedSource.hash,
      expectedTextHash: staleJob.translationLayout!.textHash,
    });
    expect(saved.status).toBe('completed');
    expect(saved.revision).toBe(3);
    expect(saved.result?.text).toBe('재번역 실패 후 수동으로 다듬은 항구 장면 번역.');
  });
});
