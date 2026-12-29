import { randomUUID } from 'node:crypto';
import { expect, onTestFinished, test, vi } from 'vitest';
import { NATIVE_WORK_FORMAT } from '../core/content-model.js';
import { evaluateNarrativeVisibility } from '../core/narrative-visibility.js';
import { createEmptyNativeWork } from '../core/native-work.js';
import { parseWriterWritebackArg } from '../core/writer-writeback.js';
import { captureChatCopy, restoreChatCopy } from '../server/chat/chat-copy.js';
import { readSceneCheckpoint } from '../server/chat/scene-tree.js';
import { Controls } from '../server/controls.js';
import { JudgmentError } from '../server/execution/judgment.js';
import * as judgment from '../server/execution/main-judgment.js';
import * as modelRunner from '../server/execution/model-runner.js';
import { ResponseStreamStore } from '../server/execution/response-stream.js';
import { createRunExecutor } from '../server/execution/run-executor.js';
import {
  createEntity,
  createEpistemic,
  readNarrativeGraph,
} from '../server/library/narrative-graph-store.js';
import { modelWorkspace, updateModelWorkspace } from '../server/library/prompt-workspace.js';
import type { Store } from '../server/store.js';
import { undoWriterWriteback } from '../server/story/writer-writeback.js';
import { runPostCommitWorkScript } from '../server/work-scripts/work-script-turn-runner.js';
import { createTestStore, queued } from './fixtures/story.js';

const usage = { modelCalls: 0, inputTokens: 0, outputTokens: 0, costUsd: 0 };

function fixture() {
  const store = createTestStore();
  const work = createEmptyNativeWork();
  work.policy = {
    perspective: { distance: 'omniscient' },
    context: { epistemicMode: 'dramatic_irony' },
  };
  work.scripts = {
    entry: 'main.js',
    modules: [
      {
        id: 'main.js',
        language: 'js',
        source:
          'export function onTurnCommitted(ctx) { ctx.setState("applied", ctx.writebackApplied); }',
      },
    ],
  };
  const bot = store.product.content({
    kind: 'bot',
    format: NATIVE_WORK_FORMAT,
    title: '항해',
    description: '',
    work,
  });
  const { entity: alice } = createEntity(store, bot.id, {
    slug: 'alice',
    kind: 'character',
    name: '앨리스',
  });
  const { entity: bob } = createEntity(store, bot.id, {
    slug: 'bob',
    kind: 'character',
    name: '밥',
  });
  const { entity: port } = createEntity(store, bot.id, {
    slug: 'port',
    kind: 'location',
    name: '항구',
  });
  const chat = store.createChat('항해', { botId: bot.id });
  const commit = (input: unknown) => {
    const run = queued(store, chat.id);
    store.startRun(run.id);
    const { submission } = parseWriterWritebackArg(input);
    const source = store.transaction(() =>
      store.completeRunInTransaction(run.id, '배가 들어온다.', usage, undefined, {
        writerWriteback: submission,
      })
    );
    return store.narrativeLedger.readReplayedState(chat.id, source.id).state;
  };
  return { store, bot, chat, alice, bob, port, commit };
}

test('writer updates inherit the previous scope across turns and within a single submission', () => {
  const { store, bot, chat, alice, bob, commit } = fixture();
  const claimId = 'dock.plan';
  commit({ facts: [{ claimId, textMd: '새벽 출항', visibility: 'known-by', knownBy: ['alice'] }] });
  const state = commit({
    facts: [
      { claimId, op: 'supersede', textMd: '한낮 출항' },
      { claimId, textMd: '저녁 출항' },
      { claimId: 'dock.weather', textMd: '맑음' },
    ],
  });
  expect(state.facts).toContainEqual(
    expect.objectContaining({
      claimId,
      textMd: '저녁 출항',
      visibility: { kind: 'known-by', entityIds: [alice.id] },
    })
  );
  const branchHead = store.chat(chat.id).headRevision;
  const graph = readNarrativeGraph(store.db, bot.id);
  const visible = (audience: 'writer' | 'translator' | 'illustrator', focalEntityId: string) =>
    evaluateNarrativeVisibility(
      graph,
      state,
      {
        audience,
        narration: 'limited',
        epistemicMode: 'strict',
        focalEntityId,
        authorizedSecretIds: [],
        branchHead,
      },
      store.history(branchHead)
    ).facts.map((fact) => fact.claimId);
  expect(visible('writer', alice.id)).toContain(claimId);
  expect(visible('writer', bob.id)).toEqual(['dock.weather']);
  expect(visible('translator', alice.id)).toEqual(['dock.weather']);
  expect(visible('illustrator', alice.id)).toEqual(['dock.weather']);

  const changed = commit({
    facts: [
      { claimId, textMd: '내일 출항', visibility: 'known-by', knownBy: ['bob'] },
      { claimId, textMd: '무효', visibility: 'known-by', knownBy: ['unknown'] },
    ],
  });
  expect(changed.facts.find((f) => f.claimId === claimId)).toMatchObject({
    textMd: '내일 출항',
    visibility: { kind: 'known-by', entityIds: [bob.id] },
  });
  const published = commit({ facts: [{ claimId, textMd: '출항 공지', visibility: 'public' }] });
  expect(published.facts.find((f) => f.claimId === claimId)?.visibility).toEqual({
    kind: 'public',
  });
});

test('a scene location transition keeps the secret restriction on the previous location', () => {
  const { store, chat, bot, alice, port, commit } = fixture();
  const { epistemic } = createEpistemic(store, bot.id, {
    slug: 'route',
    subjectEntityId: alice.id,
    title: '비밀 항로',
    truthMd: '항구로 간다.',
    disclosurePolicy: 'dramatic_irony',
  });
  const visibility = { kind: 'requires-secret' as const, secretId: epistemic.id };
  commit({});
  store.narrativeLedger.appendEvent(chat.id, {
    sourceId: store.chat(chat.id).headRevision!,
    kind: 'fact',
    op: 'assert',
    origin: 'author',
    claimId: 'scene.location',
    payload: { kind: 'fact', factType: 'location', textMd: '해상', visibility },
  });
  const { facts } = commit({ sceneState: { location: 'port' } });
  expect(facts).toMatchObject([{ claimId: 'scene.location', locationId: port.id, visibility }]);
});

function executor(store: Store) {
  const execute = createRunExecutor({
    store,
    controls: new Controls(),
    streams: new ResponseStreamStore(store),
    admitted: () => true,
    requireModel() {},
    resolveCredential: undefined,
    executeCodex: undefined,
    executeCodexAgent: undefined,
    jevCredential: () => 'fixture',
    publish() {},
    afterSource() {},
  });
  return (id: string) =>
    execute(id, {
      signal: new AbortController().signal,
      stoppingSignal: new AbortController().signal,
    });
}

test('onTurnCommitted sees only applied writeback, including partial success and undo before edit', async () => {
  const { store, chat } = fixture();
  const main = vi.spyOn(modelRunner, 'runMain');
  onTestFinished(() => {
    main.mockRestore();
  });
  const execute = executor(store);
  const turn = async (input: unknown, applied: boolean) => {
    const run = queued(store, chat.id);
    main.mockResolvedValueOnce({
      status: 'completed',
      error: null,
      text: '배가 들어온다.',
      usage,
      writeback: parseWriterWritebackArg(input).submission,
    });
    await execute(run.id);
    const finished = store.run(run.id);
    expect(finished.status, finished.error ?? undefined).toBe('completed');
    const sourceId = finished.sourceRevision!;
    const checkpoint = readSceneCheckpoint(store, chat.id, sourceId);
    expect(Boolean(checkpoint?.writerWriteback)).toBe(applied);
    expect(checkpoint?.scriptReceipt?.writebackApplied).toBe(applied);
    expect(checkpoint?.workState?.applied).toBe(applied);
  };
  await turn(undefined, false);
  const missing = { sceneState: { location: 'unknown' } };
  await turn(missing, false);
  await turn({ sceneState: { location: 'port' } }, true);
  await turn({ ...missing, facts: [{ textMd: '맑음' }] }, true);
  const replay = async (chatId: string) => {
    const sourceId = store.chat(chatId).headRevision!;
    store.editSource(sourceId, { text: '배가 떠난다.' });
    await runPostCommitWorkScript(store, { chatId, sourceId, trigger: 'edit' });
    return readSceneCheckpoint(store, chatId, sourceId)?.workState?.applied;
  };
  const copy = () => restoreChatCopy(store, captureChatCopy(store, chat.id), randomUUID());
  expect(await replay(copy().id)).toBe(true);
  expect(undoWriterWriteback(store, chat.id).undone).toBe(true);
  const afterUndo = copy();
  expect(await replay(chat.id)).toBe(false);
  expect(await replay(afterUndo.id)).toBe(false);
});

test('judgment recovery commits the staged story and writeback without another main call', async () => {
  const { store, chat } = fixture();
  const connection = store.product.connection({
    title: '모의 연결',
    protocol: 'anthropic-messages-v1',
    endpoint: 'https://fixture.invalid/v1',
    apiKey: 'fixture',
    enabled: true,
  });
  const model = store.product.model({
    title: '모의 집필',
    connectionId: connection.id,
    modelId: 'writer',
    maxOutputTokens: 4096,
    temperature: null,
    enabled: true,
  });
  const workspace = modelWorkspace(store);
  updateModelWorkspace(store, {
    expectedRevision: workspace.revision,
    routes: { ...workspace.routes, main: { id: model.id } },
    mainJudgmentEnabled: true,
  });
  const main = vi.spyOn(modelRunner, 'runMain').mockResolvedValue({
    status: 'completed',
    error: null,
    text: '항구에 도착했다.',
    usage,
    writeback: { sceneState: { location: 'port' } },
  });
  const judge = vi
    .spyOn(judgment, 'judgeMainRefusal')
    .mockRejectedValueOnce(new JudgmentError('JEV_EXECUTION_FAILED'))
    .mockResolvedValue({
      verdict: 'accepted',
      scores: { explicitRefusal: 0 },
      choices: {},
      attemptId: 'fixture',
      usage: { inputTokens: 0, outputTokens: 0, costUsd: 0, raw: null, priceRevision: null },
    });
  onTestFinished(() => {
    main.mockRestore();
    judge.mockRestore();
  });
  const execute = executor(store);
  const original = queued(store, chat.id);
  await execute(original.id);
  expect(store.run(original.id).error).toBe('JEV_EXECUTION_FAILED');
  const { run } = store.candidate(original.id, 'recover');
  await execute(run.id);
  expect(main).toHaveBeenCalledTimes(1);
  expect(judge).toHaveBeenCalledTimes(2);
  const sourceId = store.run(run.id).sourceRevision!;
  expect(store.source(sourceId).text).toBe('항구에 도착했다.');
  const checkpoint = readSceneCheckpoint(store, chat.id, sourceId);
  expect(checkpoint?.writerWriteback?.ledgerEventIds).toHaveLength(1);
  expect(checkpoint?.workState?.applied).toBe(true);
});
