import { join } from 'node:path';
import { expect, onTestFinished, test } from 'vitest';
import { NATIVE_WORK_FORMAT } from '../core/content-model.js';
import { createEmptyNativeWork } from '../core/native-work.js';
import { canAcceptPartialRunAtHead } from '../core/partial-run-recovery.js';
import { visibleTranslationJob } from '../core/translation-display.js';
import { canRejudgeTranslation } from '../core/translation-recovery.js';
import type { ReaderRun } from '../core/types.js';
import { createApp } from '../server/app.js';
import { readerDetail } from '../server/chat/reader.js';
import { readSceneCheckpoint } from '../server/chat/scene-tree.js';
import { translationVersions } from '../server/chat/source-editing.js';
import { mainJudgmentInput } from '../server/execution/main-judgment.js';
import { prepareNativeRisuRun } from '../server/risu/risu-native-run.js';
import { normalizeStoryUiOutput } from '../server/story/story-ui.js';
import { createFixtureChat, fixtureBotInput } from './fixtures/chat.js';
import { nativeContent } from './fixtures/native-content.js';
import { completedSource, queued } from './fixtures/story.js';
import { createTestDirectory } from './fixtures/test-directory.js';

async function fixture() {
  const temp = createTestDirectory('uimori-judgment-candidate-');
  onTestFinished(temp.remove);
  const app = await createApp({
    dbPath: join(temp.directory, 'app.sqlite'),
    buildId: 'test',
    testMode: true,
    updateCheck: false,
  });
  onTestFinished(() => app.close());
  const post = (url: string) => app.inject({ method: 'POST', url, payload: {} });
  return { app, store: app.store, post };
}

test.each([
  ['failed', 'TRANSLATION_REFUSAL_CHECK_FAILED'],
  ['failed', 'JEV_INPUT_BUDGET'],
  ['interrupted', 'Server stopped'],
] as const)(
  'accepting a %s translation (%s) preserves history without another attempt',
  async (status, error) => {
    const { app, store, post } = await fixture();
    const chat = createFixtureChat(store, '번역 후보');
    const source = completedSource(store, chat.id);
    const prior = store.editTranslation(source.id, { text: '이전 번역' });
    const job = store.claimJob(store.retranslate(source.id).id, 'test', {})!;
    const candidate = {
      mock: false,
      sourceRevision: source.id,
      sourceHash: source.hash,
      text: '첫 문단.\r\n\r\n둘째 문단. 🌙',
    };
    store.finishTranslationJob(job.id, job.generation, 'test', {
      status,
      error,
      result: { ...candidate, ...(status === 'interrupted' ? { judgmentPending: true } : {}) },
      diagnostic: { stage: 'translation-refusal', code: error },
    });
    const detail = readerDetail(store, chat.id, {});
    expect(detail.jobs[0]?.previousResult?.jobId).toBe(prior.id);
    expect(visibleTranslationJob(source, store.detail(chat.id).jobs)?.id).toBe(prior.id);
    expect(canRejudgeTranslation((await app.inject('/api/jobs/' + job.id)).json())).toBe(true);
    const url = `/api/jobs/${job.id}/accept-translation`;
    const response = await post(url);
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toMatchObject({ id: job.id, status: 'completed' });
    const saved = store.job(job.id);
    expect(saved.result).toEqual(candidate);
    expect(saved.error).toBeNull();
    expect(saved.input).not.toHaveProperty('failureDiagnostic');
    expect(saved.translationLayout?.blocks).toHaveLength(2);
    expect(store.requestTranslation(source.id).id).toBe(job.id);
    const updated = readerDetail(store, chat.id, {
      since: String(detail.reader.cursor),
      known: source.id,
    });
    expect(updated.jobs[0]).toMatchObject({ id: job.id, status: 'completed', result: candidate });
    expect(visibleTranslationJob(source, store.detail(chat.id).jobs)?.result).toEqual(candidate);
    expect(translationVersions(store, source.id).versions.map((v) => v.text)).toEqual([
      candidate.text,
      '이전 번역',
    ]);
    expect((await post(url)).statusCode).toBe(409);
    expect(store.attempts.list(chat.id)).toHaveLength(0);
  }
);

test('job detail and acceptance reject an interrupted candidate after a newer translation', async () => {
  const { app, store, post } = await fixture();
  const source = completedSource(store, createFixtureChat(store, '이전 작업').id);
  const job = store.claimJob(store.requestTranslation(source.id).id, 'test', {})!;
  store.finishTranslationJob(job.id, job.generation, 'test', {
    status: 'interrupted',
    error: 'Server stopped',
    result: {
      mock: false,
      sourceRevision: source.id,
      sourceHash: source.hash,
      text: '보관된 후보',
      judgmentPending: true,
    },
  });
  const latest = store.editTranslation(source.id, { text: '새 번역' });
  expect(canRejudgeTranslation((await app.inject('/api/jobs/' + job.id)).json())).toBe(false);
  expect((await post(`/api/jobs/${job.id}/accept-translation`)).statusCode).toBe(409);
  expect(store.requestTranslation(source.id).id).toBe(latest.id);
});

test.each(['치환한 본문', ''])(
  'applies Risu output processing before committing a candidate (%s)',
  async (out) => {
    const { store, post } = await fixture();
    const bot = store.product.content({
      ...fixtureBotInput(),
      package: nativeContent({
        extensions: {
          risuai: {
            customScripts: [
              { comment: 'replace', in: 'CANDIDATE', out, type: 'editoutput', ableFlag: false },
            ],
          },
        },
      }),
    });
    const chat = createFixtureChat(store, '출력 처리', { botId: bot.id });
    const run = queued(store, chat.id);
    store.startRun(run.id);
    const snapshot = await prepareNativeRisuRun(run.snapshot);
    store.db.prepare('UPDATE runs SET snapshot=? WHERE id=?').run(
      JSON.stringify({
        ...snapshot,
        mainJudgmentEnabled: true,
        mainJudgment: mainJudgmentInput('CANDIDATE'),
      }),
      run.id
    );
    store.finishRun(run.id, 'failed', 'JUDGMENT_TIMEOUT', 'CANDIDATE');
    const response = await post(`/api/runs/${run.id}/accept-partial`);
    if (out) {
      expect(response.statusCode, response.body).toBe(200);
      expect(store.source(store.chat(chat.id).headRevision!).text).toBe(out);
    } else {
      expect(response.statusCode).toBe(409);
      expect(response.json().code).toBe('POSTPROCESS_EMPTY_OUTPUT');
      expect(store.chat(chat.id).headRevision).toBeNull();
      expect(store.run(run.id)).toMatchObject({ status: 'failed', partialText: 'CANDIDATE' });
    }
    expect(store.attempts.list(chat.id)).toHaveLength(0);
  }
);

test.each([
  ['failed', 'JEV_EXECUTION_FAILED'],
  ['failed', 'JUDGMENT_TIMEOUT'],
  ['interrupted', 'Server stopped'],
] as const)(
  'accepts a complete %s story (%s) through normalization, writeback and the commit hook once',
  async (status, error) => {
    const { store, post } = await fixture();
    const work = createEmptyNativeWork();
    work.scripts = {
      entry: 'main.js',
      modules: [
        {
          id: 'main.js',
          language: 'js',
          source:
            'export function onTurnCommitted(ctx) { ctx.incState("turns", 1); ctx.setState("applied", ctx.writebackApplied); }',
        },
      ],
    };
    const bot = store.product.content({
      kind: 'bot',
      format: NATIVE_WORK_FORMAT,
      title: '부두',
      description: '',
      work,
    });
    const chat = createFixtureChat(store, '본문 채택', { botId: bot.id });
    const run = queued(store, chat.id);
    const markup = '<story-ui>\n<Frame title="항구"><Text>도착</Text></Frame>\n</story-ui>';
    const candidate = [
      'A boat arrived.',
      '',
      '```uimori-ui',
      JSON.stringify({ version: 2, markup }),
      '```',
      '',
      'The end.  ',
    ].join('\n');
    const usage = { modelCalls: 2, inputTokens: 80, outputTokens: 64, costUsd: 0.01 };
    store.startRun(run.id);
    store.stageRunOutput(run.id, candidate);
    store.db.prepare('UPDATE runs SET snapshot=? WHERE id=?').run(
      JSON.stringify({
        ...run.snapshot,
        settings: { ...run.snapshot.settings, storyUi: true, autoTranslate: true },
        mainJudgmentEnabled: true,
        mainJudgment: mainJudgmentInput(candidate),
        mainJudgmentPending: true,
        pendingWriterWriteback: { sceneState: { workState: { arrived: true } } },
      }),
      run.id
    );
    store.finishRun(run.id, status, error, undefined, usage);
    const projected = readerDetail(store, chat.id, {}).runs.find(
      (item) => item.id === run.id
    ) as ReaderRun;
    expect(projected).toMatchObject({
      canRejudge: true,
      canAcceptPartial: true,
      partialText: candidate,
    });
    expect(canAcceptPartialRunAtHead(projected, { headRevision: null })).toBe(true);
    const url = `/api/runs/${run.id}/accept-partial`;
    const response = await post(url);
    expect(response.statusCode, response.body).toBe(200);
    const sourceId = store.chat(chat.id).headRevision!;
    expect(store.source(sourceId).text).toBe(normalizeStoryUiOutput(candidate));
    expect(store.source(sourceId).text).not.toBe(candidate);
    const saved = store.run(run.id);
    expect(saved).toMatchObject({
      status: 'completed',
      sourceRevision: sourceId,
      error: null,
      usage,
      snapshot: { settled: true },
    });
    expect(saved.snapshot.mainJudgmentPending).toBeUndefined();
    expect(saved.snapshot.pendingWriterWriteback).toBeUndefined();
    expect((await post(url)).statusCode).toBe(409);
    expect(readSceneCheckpoint(store, chat.id, sourceId)?.workState).toMatchObject({
      arrived: true,
      applied: true,
      turns: 1,
    });
    expect(store.attempts.list(chat.id)).toHaveLength(0);
    expect(store.detail(chat.id).jobs).toHaveLength(0);
    expect(readerDetail(store, chat.id, {}).reader.pendingRunIds).toEqual([]);
  }
);
