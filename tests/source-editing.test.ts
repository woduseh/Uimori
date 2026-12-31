import { readRunSnapshot, readStoredRunSnapshot } from '../server/execution/run-projections.js';
import {
  acceptTranslationCandidate,
  rejudgeTranslation,
  stageTranslationJudgment,
  sourceVersions,
} from '../server/chat/source-editing.js';
import { createFixtureChat } from './fixtures/chat.js';
import { afterEach, expect, test, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import type { Store } from '../server/store.js';
import { runTranslationJob } from '../server/execution/translation-executor.js';
import { createDefaultRisuPrompt } from '../core/prompt-defaults.js';
import { promptWorkspace, updatePromptWorkspace } from '../server/library/prompt-workspace.js';
import { createTranslationJobBridge } from '../server/execution/translation-job-bridge.js';
import { Controls } from '../server/controls.js';
import { createTestStore } from './fixtures/story.js';

afterEach(() => {
  vi.restoreAllMocks();
});

function source(
  store: Store,
  chatId = createFixtureChat(store, 'editing').id,
  text = 'Original paragraph.\n\nSecond paragraph.'
) {
  const chat = store.chat(chatId);
  const request = 'local';
  const run = store.createRun(
    chatId,
    {
      request,
      expectedRevision: chat.headRevision,
      expectedSettingsRevision: chat.settingsRevision,
      idempotencyKey: randomUUID(),
    },
    (c) => ({
      chatId,
      parentRevision: c.headRevision,
      settingsRevision: c.settingsRevision,
      settings: c.settings,
      request,
      history: store.history(c.headRevision),
      resources: [],
    })
  ).run;
  store.startRun(run.id);
  return store.source(
    store.completeRun(run.id, text, {
      modelCalls: 0,
      inputTokens: null,
      outputTokens: null,
      costUsd: null,
    }).id
  );
}

test('retained original/current/previous versions can be saved through the ordinary conflict-aware edit path', () => {
  const store = createTestStore();
  const original = source(store);
  expect(sourceVersions(store, original.id).versions.map((item) => item.text)).toEqual([
    original.text,
  ]);
  for (let revision = 0; revision < 4; revision++)
    store.editSource(original.id, {
      text: `Saved version ${revision + 1}`,
      expectedRevision: revision,
    });
  const versions = sourceVersions(store, original.id);
  expect(versions.currentRevision).toBe(4);
  expect(versions.versions.map(({ revision, text }) => ({ revision, text }))).toEqual([
    { revision: 4, text: 'Saved version 4' },
    { revision: 3, text: 'Saved version 3' },
    { revision: 2, text: 'Saved version 2' },
    { revision: 1, text: 'Saved version 1' },
    { revision: 0, text: original.text },
  ]);
  expect(store.source(original.id).text).toBe('Saved version 4');
  const restored = store.editSource(original.id, {
    text: versions.versions[1].text,
    expectedRevision: versions.currentRevision,
  });
  expect(restored.text).toBe('Saved version 3');
  expect(restored.editRevision).toBe(5);
  expect(() =>
    store.editSource(original.id, {
      text: original.text,
      expectedRevision: versions.currentRevision,
    })
  ).toThrow('REVISION_CONFLICT');
  expect(sourceVersions(store, original.id).versions.map((item) => item.text)).toEqual([
    'Saved version 3',
    'Saved version 4',
    'Saved version 3',
    'Saved version 2',
    'Saved version 1',
    original.text,
  ]);
});

function promptSetting(
  store: Store,
  title: string,
  maxRetries = 1,
  contextMode?: 'full' | 'source-only'
) {
  const workspace = promptWorkspace(store);
  return updatePromptWorkspace(store, {
    expectedRevision: workspace.revision,
    translation: { title, program: createDefaultRisuPrompt(title, 'translation'), values: {} },
    translationPolicy: {
      ...workspace.translationPolicy,
      maxRetries,
      ...(contextMode ? { contextMode } : {}),
    },
  });
}

async function translateFixture(
  store: Store,
  jobId: string,
  expectedContextMode?: 'full' | 'source-only'
) {
  const contextModes: ('full' | 'source-only')[] = [];
  await runTranslationJob(
    createTranslationJobBridge(store, new Controls(), new AbortController().signal),
    jobId,
    'whole-source-owner',
    {
      signal: new AbortController().signal,
      onInput: (_id, input) => {
        contextModes.push(input.contextMode ?? 'full');
      },
      authorize: (c) => c,
      onAttemptStart: () => {
        throw new Error('Live forbidden');
      },
      onAttemptFinish: () => {},
    }
  );
  expect(store.job(jobId).status).toBe('completed');
  if (expectedContextMode) expect(contextModes).toEqual([expectedContextMode]);
}

test('new translation freezes the current prompt, context and retry policy while pending work keeps its reservation', async () => {
  vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Live forbidden'));
  const store = createTestStore();
  const chat = createFixtureChat(store, 'current translation');
  const original = source(store, chat.id, 'A'.repeat(60000));
  const originalSnapshot = readStoredRunSnapshot(store, original.runId!);
  const firstSettings = promptSetting(store, 'First translation instructions', 1, 'full');
  const reserved = store.requestTranslation(original.id);
  expect(reserved.input).toMatchObject({
    promptWorkspaceRevision: firstSettings.revision,
    translationPrompt: { title: 'First translation instructions' },
    translationPolicy: { maxRetries: 1, maxCalls: 16, contextMode: 'full' },
  });
  const nextSettings = promptSetting(store, 'Next instructions', 0, 'source-only');
  expect(store.requestTranslation(original.id).input).toEqual(reserved.input);
  await translateFixture(store, reserved.id, 'full');
  expect(store.job(reserved.id).result?.text).toBe(original.text);
  const next = store.retranslate(original.id);
  expect(next.id).not.toBe(reserved.id);
  expect(next.input).toMatchObject({
    promptWorkspaceRevision: nextSettings.revision,
    translationPrompt: { title: 'Next instructions' },
    translationPolicy: { maxRetries: 0, contextMode: 'source-only' },
  });
  expect(next.previousResult).toMatchObject({
    jobId: reserved.id,
    result: { text: original.text },
  });
  await translateFixture(store, next.id, 'source-only');
  expect(store.job(reserved.id).result?.text).toBe(original.text);
  expect(store.job(next.id).previousResult).toBeUndefined();
  expect(readStoredRunSnapshot(store, original.runId!)).toEqual(originalSnapshot);
});

test('explicit retry creates a new current-policy job and preserves failed candidate plus last successful translation', async () => {
  const store = createTestStore();
  const original = source(store);
  const successful = store.editTranslation(original.id, {
    text: 'Previous successful translation',
    expectedRevision: 0,
    expectedSourceHash: original.hash,
  });
  promptSetting(store, 'Failed reserved instructions', 1, 'source-only');
  const job = store.retranslate(original.id);
  const active = store.claimJob(job.id, 'failed-owner', {})!;
  store.finishTranslationJob(job.id, active.generation, 'failed-owner', {
    status: 'failed',
    result: {
      mock: true,
      sourceRevision: original.id,
      sourceHash: original.hash,
      text: 'Uncertain candidate',
    },
    error: 'TRANSLATION_REFUSAL_UNCERTAIN',
  });
  const prior = store.job(job.id);
  expect(prior.input).toMatchObject({ translationPolicy: { contextMode: 'source-only' } });
  expect(prior.previousResult).toMatchObject({
    jobId: successful.id,
    result: { text: 'Previous successful translation' },
  });
  const settings = promptSetting(store, 'Retry current instructions', 0, 'full');
  const count = store.db.prepare('SELECT count(*) AS n FROM jobs').get();
  expect(() =>
    store.retryJob(job.id, () => {
      throw new Error('Invalid current model');
    })
  ).toThrow('Invalid current model');
  expect(store.db.prepare('SELECT count(*) AS n FROM jobs').get()).toEqual(count);
  expect(store.job(job.id)).toEqual(prior);
  const retried = store.retryJob(job.id);
  expect(retried.id).not.toBe(job.id);
  expect(retried.revision).toBe(prior.revision! + 1);
  expect(retried.input).toMatchObject({
    promptWorkspaceRevision: settings.revision,
    translationPolicy: { maxRetries: 0, contextMode: 'full' },
  });
  expect(retried.previousResult).toMatchObject({ jobId: successful.id });
  expect(store.retryJob(job.id)).toEqual(retried);
  expect(store.job(job.id).result?.text).toBe('Uncertain candidate');
  await translateFixture(store, retried.id, 'full');
  expect(store.job(job.id).result?.text).toBe('Uncertain candidate');
});

test('completion never reserves translation; manual save and demand remain free', () => {
  const store = createTestStore();
  const s = source(store);
  expect(store.detail(s.chatId).jobs.some((j) => j.kind === 'translation')).toBe(false);
  const manual = store.editTranslation(s.id, {
    text: '  Authored text  ',
    expectedRevision: 0,
    expectedSourceHash: s.hash,
  });
  expect(manual.result?.manual).toBe(true);
  expect(manual.result?.text).toBe('  Authored text  ');
  expect(store.requestTranslation(s.id).id).toBe(manual.id);
  expect(store.queuedJobs().includes(manual.id)).toBe(false);
  expect(store.attempts.list(s.chatId)).toHaveLength(0);
});
test('CAS manual edit fences a late owned job while preserving prior execution evidence', () => {
  const store = createTestStore();
  const s = source(store);
  const job = store.requestTranslation(s.id);
  expect(store.requestTranslation(s.id).id).toBe(job.id);
  const active = store.claimJob(job.id, 'owner', {})!;
  for (const [generation, owner] of [
    [active.generation + 1, 'owner'],
    [active.generation, 'stale-owner'],
  ] as const)
    expect(() =>
      stageTranslationJudgment(store, job.id, generation, owner, 'Unowned candidate', true)
    ).toThrow('no longer owns candidate');
  expect(store.job(job.id).result).toBeNull();
  const manual = store.editTranslation(s.id, {
    text: 'Manual',
    expectedRevision: job.revision!,
    expectedSourceHash: s.hash,
  });
  expect(
    store.finishTranslationJob(job.id, active.generation, 'owner', {
      status: 'completed',
      result: { text: 'late' },
      error: null,
    })
  ).toBe(false);
  expect(manual.id).not.toBe(job.id);
  expect(store.job(job.id).generation).toBeGreaterThan(active.generation);
  expect(() =>
    stageTranslationJudgment(store, job.id, active.generation, 'owner', 'Late candidate', true)
  ).toThrow('no longer owns candidate');
  expect(store.job(manual.id).result?.text).toBe('Manual');
  expect(() =>
    store.editTranslation(s.id, {
      text: 'conflict',
      expectedRevision: job.revision!,
      expectedSourceHash: s.hash,
    })
  ).toThrow('REVISION_CONFLICT');
  const forced = store.retranslate(s.id);
  expect(forced.id).not.toBe(job.id);
  expect(forced.previousResult).toMatchObject({ jobId: manual.id, result: { text: 'Manual' } });
  expect(forced.revision).toBeGreaterThan(manual.revision!);
  expect(store.detail(s.chatId).jobs.filter((j) => j.kind === 'translation')).toHaveLength(1);
});
test('source editing invalidates jobs and preserves both old and new snapshot history', () => {
  const store = createTestStore();
  const s = source(store);
  const child = source(store, s.chatId);
  const before = readRunSnapshot(store, child.runId!);
  const job = store.requestTranslation(s.id);
  const active = store.claimJob(job.id, 'owner', {})!;
  const edited = store.editSource(s.id, { text: ' Updated \n\n Source ', expectedRevision: 0 });
  expect(edited.editRevision).toBe(1);
  expect(store.sourceOriginal(s.id).text).toBe(s.text);
  expect(store.sourceAtHash(s.id, s.hash).text).toBe(s.text);
  expect(before.history).toEqual([{ revision: s.id, text: s.text }]);
  expect(readRunSnapshot(store, child.runId!).history).toEqual([
    { revision: s.id, text: edited.text, contentHash: edited.hash },
  ]);
  expect(store.source(child.id).parentRevision).toBe(s.id);
  expect(store.history(s.id)[0].contentHash).toBe(edited.hash);
  expect(
    store.finishTranslationJob(job.id, active.generation, 'owner', {
      status: 'completed',
      result: {},
      error: null,
    })
  ).toBe(false);
  expect(store.job(job.id).status).toBe('stale');
  expect(() =>
    stageTranslationJudgment(
      store,
      job.id,
      active.generation,
      'owner',
      'Old source candidate',
      true
    )
  ).toThrow('no longer owns candidate');
  expect(store.detail(s.chatId).jobs.some((j) => j.id === job.id)).toBe(false);
  expect(() => store.editSource(s.id, { text: 'bad', expectedRevision: 0 })).toThrow(
    'REVISION_CONFLICT'
  );
  expect(store.editSource(s.id, { text: edited.text, expectedRevision: 1 }).editRevision).toBe(1);
  expect(store.requestTranslation(s.id).sourceHash).toBe(edited.hash);
});

test('valid generated translation caches with zero further attempts; identity corruption creates a clean reservation', async () => {
  vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Live forbidden'));
  const store = createTestStore();
  const s = source(store);
  const job = store.requestTranslation(s.id);
  await runTranslationJob(
    createTranslationJobBridge(store, new Controls(), new AbortController().signal),
    job.id,
    'test-owner',
    {
      signal: new AbortController().signal,

      authorize: (c) => c,
      onAttemptStart: () => {
        throw new Error('Live forbidden');
      },
      onAttemptFinish: () => {},
    }
  );
  expect(store.job(job.id).status).toBe('completed');
  const count = store.attempts.list(s.chatId).length;
  expect(store.requestTranslation(s.id)).toMatchObject({ id: job.id, status: 'completed' });
  expect(store.attempts.list(s.chatId)).toHaveLength(count);
  store.db
    .prepare(
      "UPDATE job_results SET result=json_set(result,'$.sourceHash','corrupt') WHERE job_id=?"
    )
    .run(job.id);
  expect(store.detail(s.chatId).jobs.some((j) => j.id === job.id)).toBe(false);
  const repaired = store.requestTranslation(s.id);
  expect(repaired.id).not.toBe(job.id);
  expect(repaired.previousResult).toBeUndefined();
  expect(repaired.status).toBe('queued');
  expect(repaired.result).toBeNull();
});
test('edited source exposes hidden slot CAS and rejects a stale translation editor hash', () => {
  const store = createTestStore();
  const s = source(store);
  const old = store.editTranslation(s.id, {
    text: 'Before',
    expectedRevision: 0,
    expectedSourceHash: s.hash,
  });
  const edited = store.editSource(s.id, { text: 'After', expectedRevision: 0 });
  expect(edited.translationRevision).toBe(old.revision);
  expect(() =>
    store.editTranslation(s.id, {
      text: 'Stale',
      expectedRevision: old.revision!,
      expectedSourceHash: s.hash,
    })
  ).toThrow('REVISION_CONFLICT');
  const saved = store.editTranslation(s.id, {
    text: 'Current',
    expectedRevision: edited.translationRevision!,
    expectedSourceHash: edited.hash,
  });
  expect(saved.id).not.toBe(old.id);
  expect(store.requestTranslation(s.id).result?.text).toBe('Current');
});
function failedJudgment(store: Store) {
  const original = source(store);
  const successful = store.editTranslation(original.id, {
    text: 'Previous successful translation',
    expectedRevision: 0,
    expectedSourceHash: original.hash,
  });
  const job = store.retranslate(original.id);
  const active = store.claimJob(job.id, 'owner', {})!;
  store.finishTranslationJob(job.id, active.generation, 'owner', {
    status: 'failed',
    error: 'TRANSLATION_REFUSAL_CHECK_FAILED',
    result: {
      mock: false,
      sourceRevision: original.id,
      sourceHash: original.hash,
      text: 'Saved translation 😀\r\n',
    },
  });
  return { original, successful, job: store.job(job.id) };
}

test.each(['source edit', 'newer translation'])('rejects judgment recovery after %s', (reason) => {
  const store = createTestStore();
  const { original, job } = failedJudgment(store);
  if (reason === 'source edit')
    store.editSource(original.id, { text: 'Changed', expectedRevision: 0 });
  if (reason === 'newer translation') store.retranslate(original.id);
  expect(() => rejudgeTranslation(store, job.id)).toThrow('recovery unavailable');
  expect(() => acceptTranslationCandidate(store, job.id)).toThrow('REVISION_CONFLICT');
  expect(store.job(job.id).status).toBe('failed');
});

test.each([
  { judgmentRefused: true },
  { partial: true },
  { mock: true },
  { text: ' \n' },
  { sourceHash: 'different' },
  { sourceRevision: 'different' },
])('cannot promote an ineligible translation candidate %j', (override) => {
  const store = createTestStore();
  const { successful, job } = failedJudgment(store);
  store.db
    .prepare('UPDATE job_results SET result=? WHERE job_id=?')
    .run(JSON.stringify({ ...job.result, ...override }), job.id);
  expect(() => acceptTranslationCandidate(store, job.id)).toThrow('REVISION_CONFLICT');
  expect(store.job(job.id).previousResult?.jobId).toBe(successful.id);
});
