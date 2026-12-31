import { expect, test } from 'vitest';
import { readerConversation } from '../core/reader-conversation.js';
import { emptyUsage, type ReaderRun, type Source } from '../core/types.js';
import { activityFeed } from '../server/activity-feed.js';
import { readerActivities, readerDetail, readerRuns } from '../server/chat/reader.js';
import { pruneExpiredExecutionInputs } from '../server/execution/execution-retention.js';
import { mainJudgmentInput } from '../server/execution/main-judgment.js';
import { acceptPartialRun } from '../server/execution/partial-run-accept.js';
import type { Store } from '../server/store.js';
import { createFixtureChat } from './fixtures/chat.js';
import { completedSource, createTestStore, queued } from './fixtures/story.js';

const candidate = '바다 위로 첫 빛이 번졌다.';

function failedJudgment(store: Store, chatId: string) {
  const run = queued(store, chatId);
  store.db.prepare('UPDATE runs SET snapshot=? WHERE id=?').run(
    JSON.stringify({
      ...run.snapshot,
      mainJudgmentEnabled: true,
      mainJudgment: mainJudgmentInput(candidate),
      mainJudgmentPending: true,
    }),
    run.id
  );
  store.startRun(run.id);
  store.finishRun(run.id, 'failed', 'JEV_EXECUTION_FAILED', candidate);
  return run.id;
}

test('direct acceptance requires the original candidate, an idle head and no scene invalidation', async () => {
  const store = createTestStore();
  const chat = createFixtureChat(store, '본문 직접 반영');
  const id = failedJudgment(store, chat.id);
  const active = queued(store, chat.id);
  await expect(acceptPartialRun(store, id)).rejects.toMatchObject({ statusCode: 409 });
  store.startRun(active.id);
  store.completeRun(active.id, '먼저 완료한 다른 장면', emptyUsage());
  await expect(acceptPartialRun(store, id)).rejects.toMatchObject({ code: 'REVISION_CONFLICT' });
  const changed = failedJudgment(store, chat.id);
  store.db.prepare('UPDATE runs SET partial_text=? WHERE id=?').run('다른 본문', changed);
  const invalid = failedJudgment(store, chat.id);
  store.db
    .prepare(
      "UPDATE runs SET snapshot=json_set(snapshot,'$.invalidatedBySceneDeletion',json('true')) WHERE id=?"
    )
    .run(invalid);
  const interrupted = failedJudgment(store, chat.id);
  store.db
    .prepare(
      "UPDATE runs SET status='interrupted',snapshot=json_remove(snapshot,'$.mainJudgmentPending') WHERE id=?"
    )
    .run(interrupted);
  for (const rejected of [changed, invalid, interrupted]) {
    expect(readerRuns(store, chat.id).find((row) => row.id === rejected)?.canAcceptPartial).toBe(
      false
    );
    await expect(acceptPartialRun(store, rejected)).rejects.toMatchObject({
      code: 'RUN_ACCEPT_PARTIAL_UNAVAILABLE',
    });
  }
  expect(store.detail(chat.id).sources).toHaveLength(1);
});

test.each(['ordinary', 'judgment', 'legacy judgment'])(
  '%s retry supersedes the failure in the reader, activity and history without replaying the request',
  (mode) => {
    const store = createTestStore();
    const chat = createFixtureChat(store, '판정 복구');
    for (let i = 0; i < 5; i++) completedSource(store, chat.id);
    const original = failedJudgment(store, chat.id);
    const retry = () =>
      mode === 'ordinary' ? store.retryRun(original, 'once') : store.candidate(original, 'once');
    const { run } = retry();
    expect(retry()).toMatchObject({ created: false, run: { id: run.id } });
    if (mode === 'legacy judgment') {
      store.db
        .prepare("UPDATE runs SET command=json_remove(command,'$.retryOf') WHERE id=?")
        .run(run.id);
    } else {
      expect(
        store.db
          .prepare(
            "SELECT request_key AS key,json_extract(command,'$.retryOf') AS parent FROM runs WHERE id=?"
          )
          .get(run.id)
      ).toMatchObject({ key: 'once', parent: original });
      expect(activityFeed(store).items.filter((item) => item.actionable)).toHaveLength(0);
    }
    expect(readerDetail(store, chat.id, {}).reader.pendingRunIds).toEqual([run.id]);
    store.startRun(run.id);
    store.stageRunOutput(run.id, candidate);
    store.db
      .prepare("UPDATE runs SET snapshot=json_remove(snapshot,'$.mainJudgmentPending') WHERE id=?")
      .run(run.id);
    const source = store.completeRun(run.id, candidate, emptyUsage());
    const detail = readerDetail(store, chat.id, { source: source.id });
    expect(detail.reader.pendingRunIds).toEqual([]);
    expect(readerDetail(store, chat.id, {}).reader.pendingRunIds).toEqual([]);
    expect(
      readerConversation(detail.sources as Source[], detail.runs as ReaderRun[]).map(
        (item) => item.kind
      )
    ).toEqual(['source']);
    expect(detail.reader.activity.find((item) => item.id === original)?.superseded).toBe(true);
    expect(
      readerActivities(store, chat.id, {}).items.find((item) => item.id === original)?.superseded
    ).toBe(true);
    const history = readerRuns(store, chat.id);
    expect(history.find((item) => item.id === original)).toMatchObject({
      status: 'failed',
      partialText: candidate,
      supersededBy: run.id,
    });
    expect(history.find((item) => item.id === run.id)).toMatchObject({ retryOf: original });
    expect(retry()).toMatchObject({ created: false, run: { id: run.id } });
    expect(store.chat(chat.id).headRevision).toBe(source.id);
  }
);

test.each(['failed', 'cancelled'] as const)(
  'only the latest %s rejudgment remains pending',
  (status) => {
    const store = createTestStore();
    const chat = createFixtureChat(store, '판정 복구');
    const original = failedJudgment(store, chat.id);
    const first = store.candidate(original, 'one').run;
    store.startRun(first.id);
    store.finishRun(first.id, 'failed', 'JEV_EXECUTION_FAILED', candidate);
    const last = store.candidate(first.id, 'two').run;
    store.startRun(last.id);
    store.finishRun(
      last.id,
      status,
      status === 'failed' ? 'JUDGMENT_FAILED' : 'cancelled',
      candidate
    );
    const detail = readerDetail(store, chat.id, {});
    expect(detail.reader.pendingRunIds).toEqual([last.id]);
    expect(detail.reader.activity.filter((row) => !row.superseded).map((row) => row.id)).toEqual([
      last.id,
    ]);
    expect(store.run(original).partialText).toBe(candidate);
  }
);

test('legacy links require an earlier failed judgment in this chat and an explicit judgment-only command', () => {
  const store = createTestStore();
  const chat = createFixtureChat(store, '기존 요청');
  const other = createFixtureChat(store, '다른 대화');
  const foreign = failedJudgment(store, other.id);
  const earlier = failedJudgment(store, chat.id);
  const later = failedJudgment(store, chat.id);
  const write = store.db.prepare('UPDATE runs SET command=? WHERE id=?');
  write.run(JSON.stringify({ judgmentOnly: true, runId: later }), earlier);
  write.run(JSON.stringify({ judgmentOnly: true, runId: foreign }), later);
  expect(readerRuns(store, chat.id).map((run) => run.retryOf)).toEqual([null, null]);
  write.run(JSON.stringify({ judgmentOnly: false, runId: earlier }), later);
  expect(new Set(readerDetail(store, chat.id, {}).reader.pendingRunIds)).toEqual(
    new Set([earlier, later])
  );
});

test('pruning superseded diagnostics keeps the original text and the queued judgment candidate', () => {
  const store = createTestStore();
  const chat = createFixtureChat(store, '판정 입력 보존');
  const original = failedJudgment(store, chat.id);
  store.input(original, {
    role: 'main',
    contract: 'test',
    task: 'test',
    facts: [],
    history: [],
    catalog: [],
    prefetch: [],
    tools: [],
    results: [],
  });
  const { run } = store.candidate(original, 'recover');
  pruneExpiredExecutionInputs(store.db);
  expect(store.run(original)).toMatchObject({ inputs: [], partialText: candidate });
  expect(store.run(run.id).snapshot).toMatchObject({
    judgmentRecovery: true,
    mainJudgment: mainJudgmentInput(candidate),
  });
  expect(store.candidate(original, 'recover')).toMatchObject({
    created: false,
    run: { id: run.id },
  });
});
