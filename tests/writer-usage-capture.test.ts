import { expect, onTestFinished, test } from 'vitest';
import { NATIVE_WORK_FORMAT } from '../core/content-model.js';
import { createEmptyNativeWork } from '../core/native-work.js';
import { executeTool } from '../core/writer-tools.js';
import type { WriterUsage } from '../core/scene-usage.js';
import { countTextTokens } from '../core/text-tokens.js';
import type { ToolEvent } from '../core/types.js';
import { runMain } from '../server/execution/model-runner.js';
import { requestReceipt, writerToolUsage } from '../server/execution/request-receipt.js';
import { createEntity } from '../server/library/narrative-graph-store.js';
import { modelWorkspace, updateModelWorkspace } from '../server/library/prompt-workspace.js';
import { loopbackProvider, writeSse } from './fixtures/loopback-provider.js';
import { createTestStore, queued } from './fixtures/story.js';

function writerSnapshot(endpoint: string, compact = false) {
  const store = createTestStore();
  const connection = store.product.connection({
    title: 'Fixture',
    protocol: 'fixture-sse-v1',
    endpoint,
    enabled: true,
  });
  const model = store.product.model({
    title: 'Fixture',
    connectionId: connection.id,
    modelId: 'fixture',
    maxOutputTokens: 2048,
    temperature: null,
    enabled: true,
  });
  const workspace = modelWorkspace(store);
  updateModelWorkspace(store, {
    expectedRevision: workspace.revision,
    routes: { ...workspace.routes, main: { id: model.id } },
    translationPolicy: workspace.translationPolicy,
  });
  const work = store.product.content({
    kind: 'bot',
    title: 'Fixture',
    description: '',
    format: NATIVE_WORK_FORMAT,
    work: { ...createEmptyNativeWork(), premiseMd: 'A quiet walk.' },
  });
  for (const slug of ['winter', 'spring']) {
    createEntity(store, work.id, {
      slug,
      kind: 'character',
      name: slug,
      summaryMd: 'A walker.',
      sceneBriefMd: compact ? ' 봄'.repeat(10_000) : 'Private test prose.',
      canonDetailMd: 'Details for the writer.',
    });
  }
  const chat = store.createChat('Fixture', { botId: work.id });
  return queued(store, chat.id).snapshot;
}

test('records only the index actually sent, with no inference for legacy snapshots', () => {
  const snapshot = writerSnapshot('http://127.0.0.1:42111/turn', true);
  const narrative = snapshot.narrative!;
  const body = JSON.stringify({ index: narrative.canonEntityIndexMd });
  const wire = { modelId: 'fixture', body };
  expect(requestReceipt(snapshot, wire).writer).toEqual({
    phase: 'initial',
    index: {
      mode: 'compact',
      entities: 2,
      indexed: 2,
      tokens: countTextTokens(narrative.canonEntityIndexMd),
      workId: narrative.workId,
      workRevision: narrative.workRevision,
    },
  });
  expect(requestReceipt(snapshot, { ...wire, body: 'edited' }).writer?.index).toBeUndefined();
  delete narrative.entityIndexTelemetry;
  expect(requestReceipt(snapshot, wire).writer?.index).toBeUndefined();
});

test('counts a mixed or partially denied read once and measures the whole result JSON', () => {
  const snapshot = writerSnapshot('http://127.0.0.1:42111/turn');
  snapshot.resources.push({
    chatId: snapshot.chatId,
    id: 'other',
    revision: 1,
    kind: 'lore',
    title: 'Lore',
    description: '',
    text: 'Additional material.',
    loading: 'discoverable',
  });
  const read = (ids: string[]) =>
    executeTool(snapshot, { callId: 'read', name: 'knowledge.read', args: { ids } });
  for (const id of ['other', 'entity:absent']) {
    const mixed = read(['entity:winter', id]);
    expect(writerToolUsage([mixed])).toEqual({
      calls: 1,
      denied: 0,
      searches: 0,
      reads: 1,
      entityReads: 1,
      entityItems: 1,
      entityResultTokens: countTextTokens(JSON.stringify(mixed.result)),
      entityOnly: false,
    });
  }
  expect(writerToolUsage([read([])])).toMatchObject({
    denied: 1,
    reads: 1,
    entityReads: 0,
    entityItems: 0,
    entityResultTokens: 0,
    entityOnly: false,
  });
});

test('associates parallel tools with their originating attempt and counts only the immediately preceding round on the next wire', async () => {
  let round = 0;
  const server = await loopbackProvider(async (_, response) => {
    round++;
    const calls =
      round === 1
        ? [
            { name: 'knowledge.search', args: { query: 'winter' } },
            { name: 'knowledge.read', args: { ids: ['entity:winter'] } },
          ]
        : round === 2
          ? [{ name: 'knowledge.read', args: { ids: ['entity:winter', 'entity:spring'] } }]
          : [];
    await writeSse(
      response,
      calls.length
        ? [
            ...calls.map(({ name, args }, index) => ({
              type: 'tool_delta',
              index,
              id: `call-${round}-${index}`,
              name,
              argumentsDelta: JSON.stringify(args),
            })),
            { type: 'done', reason: 'tool_calls' },
          ]
        : [
            { type: 'text_delta', delta: 'The end.' },
            { type: 'done', reason: 'stop' },
          ]
    );
  });
  onTestFinished(server.close);
  const snapshot = writerSnapshot(server.endpoint);
  snapshot.settings.maxCalls = 4;
  delete snapshot.contextPlan;
  const writers: WriterUsage[] = [];
  const started: (string | undefined)[] = [];
  const finished: (string | undefined)[] = [];
  const events: ToolEvent[] = [];
  const result = await runMain(snapshot, {
    retry: true,
    signal: new AbortController().signal,
    authorize: (connection) => connection,
    onInput: () => {},
    onAttemptStart: (wire) => {
      writers.push(wire.requestReceipt!.writer!);
      return `attempt-${writers.length}`;
    },
    onAttemptFinish: () => {},
    onToolStart: (event) => {
      started.push(event.attemptId);
    },
    onToolEvent: (event, timing) => {
      finished.push(timing?.attemptId);
      events.push(event);
    },
  });
  expect(result).toMatchObject({ status: 'completed' });
  expect(started).toEqual(['attempt-1', 'attempt-1', 'attempt-2']);
  expect(finished).toEqual(started);
  expect(writers.map((w) => w.phase)).toEqual(['retry', 'tools', 'tools']);
  expect(writers[0].index).toMatchObject({ mode: 'full', entities: 2, indexed: 2 });
  expect(writers[0].tools).toBeUndefined();
  expect(writers[1].tools).toMatchObject({
    calls: 2,
    searches: 1,
    reads: 1,
    entityReads: 1,
    entityItems: 1,
    entityOnly: false,
  });
  expect(writers[2].tools).toEqual({
    calls: 1,
    denied: 0,
    searches: 0,
    reads: 1,
    entityReads: 1,
    entityItems: 2,
    entityOnly: true,
    entityResultTokens: countTextTokens(JSON.stringify(events[2].result)),
  });
  expect(JSON.stringify(writers)).not.toMatch(/winter|Private test prose|Details for the writer/);
});
