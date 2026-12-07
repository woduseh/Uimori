import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { contextBudgetForModel, estimateContextTokens } from '../core/context-budget.js';
import { contextSummaryPolicy } from '../core/context-summary-policy.js';
import type { HelperTask } from '../core/helper.js';
import type { ModelSnapshot } from '../core/product.js';
import type { Json, ProviderRequest, ProviderResult, ProviderUsage } from '../core/transport.js';
import type { ToolEvent } from '../core/types.js';
import { encodeVertex, VertexDecoder } from '../core/vertex-protocol.js';
import { measureProviderRequest } from '../server/execution/main-request.js';
import { ResponseStreamStore } from '../server/execution/response-stream.js';
import {
  type CompactionState,
  maybeCompactHelperContext,
  summarizeHelperHistory,
} from '../server/helper/helper-compaction.js';
import { helperHistory } from '../server/helper/helper-context.js';
import {
  completedReadReferences,
  demotedHotEvents,
  type HelperReadReference,
} from '../server/helper/helper-read-shrinking.js';
import { buildHelperRequest } from '../server/helper/helper-request-builder.js';
import { recordedHelperExchanges } from '../server/helper/helper-resume.js';
import { HelperRuntime } from '../server/helper/helper-runtime.js';
import { helperSceneEditTarget } from '../server/helper/helper-scene-tools.js';
import { HelperWorkspace } from '../server/helper/helper-workspace.js';
import { modelWorkspace, updateModelWorkspace } from '../server/library/prompt-workspace.js';
import { Store } from '../server/store.js';
import { createFixtureChat, fixtureBotInput } from './fixtures/chat.js';

const directories: string[] = [];
const stores: Store[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  for (const store of stores.splice(0)) store.close();
  for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function createStore() {
  const dir = mkdtempSync(join(tmpdir(), 'uimori-helper-w1-'));
  directories.push(dir);
  const store = new Store(join(dir, 'app.sqlite'));
  stores.push(store);
  return store;
}

function fixtureModel(
  id: string,
  overrides: Partial<ModelSnapshot> = {},
  connectionOverrides: Partial<ModelSnapshot['connection']> = {}
): ModelSnapshot {
  return {
    id,
    title: id,
    connectionId: `conn-${id}`,
    modelId: `fixture-${id}`,
    inputTokenLimit: 8192,
    maxOutputTokens: 8192,
    temperature: null,
    revision: 1,
    timeoutMs: 30_000,
    ...overrides,
    connection: {
      id: `conn-${id}`,
      title: `Conn ${id}`,
      protocol: 'fixture-sse-v1',
      endpoint: 'http://127.0.0.1:44998/turn',
      enabled: true,
      revision: 1,
      catalog: [],
      catalogError: null,
      ...connectionOverrides,
    },
  };
}

function vertexModel(id = 'm-vertex-helper', modelId = 'gemini-4-carbon'): ModelSnapshot {
  return {
    id,
    title: 'Vertex Helper',
    connectionId: 'c-vertex-helper',
    modelId,
    inputTokenLimit: 272_000,
    maxOutputTokens: 65_536,
    temperature: null,
    revision: 1,
    timeoutMs: 30_000,
    connection: {
      id: 'c-vertex-helper',
      title: 'Vertex Connection',
      protocol: 'vertex-gemini-v1',
      endpoint:
        'https://aiplatform.googleapis.com/v1/projects/test-proj/locations/global/publishers/google/models',
      credentialRef: 'VERTEX_KEY',
      enabled: true,
      revision: 1,
      catalog: [],
      catalogError: null,
    },
  };
}

function providerUsage(inputTokens = 100, outputTokens = 20): ProviderUsage {
  return { inputTokens, outputTokens, costUsd: 0, raw: null, priceRevision: null };
}

function createHooks(signal = new AbortController().signal) {
  return {
    signal,
    authorize: <T>(connection: T) => connection,
    onInput: () => {},
    onToolEvent: () => {},
    onAttemptStart: async () => 'attempt-1',
    onAttemptFinish: async () => {},
  };
}

function sseResponse(...events: unknown[]) {
  return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''), {
    headers: { 'content-type': 'text/event-stream' },
  });
}

test('contextSummaryPolicy leaves output unclamped for helper and capability-default thinking models while clamping non-thinking conversation summaries', () => {
  const helperNoExplicitThinking = contextSummaryPolicy({
    purpose: 'helper',
    consumerInputTokenLimit: 272_000,
    generation: { maxOutputTokens: 65_536, temperature: null },
    protocol: 'vertex-gemini-v1',
    modelId: 'gemini-4-carbon',
  });
  expect(helperNoExplicitThinking.generation.maxOutputTokens).toBe(65_536);
  expect(helperNoExplicitThinking.targetSummaryTokens).toBeLessThanOrEqual(4096);

  const helperPlainModel = contextSummaryPolicy({
    purpose: 'helper',
    consumerInputTokenLimit: 128_000,
    generation: { maxOutputTokens: 16_384, temperature: null },
    protocol: 'fixture-sse-v1',
    modelId: 'fixture-context',
  });
  expect(helperPlainModel.generation.maxOutputTokens).toBe(16_384);

  const geminiConversation = contextSummaryPolicy({
    purpose: 'conversation',
    consumerInputTokenLimit: 272_000,
    generation: { maxOutputTokens: 65_536, temperature: null },
    protocol: 'vertex-gemini-v1',
    modelId: 'gemini-4-carbon',
  });
  expect(geminiConversation.generation.maxOutputTokens).toBe(65_536);

  const claudeConversation = contextSummaryPolicy({
    purpose: 'conversation',
    consumerInputTokenLimit: 200_000,
    generation: { maxOutputTokens: 128_000, temperature: null },
    protocol: 'anthropic-messages-v1',
    modelId: 'claude-fable-5-2',
  });
  expect(claudeConversation.generation.maxOutputTokens).toBe(128_000);

  const gpt62Conversation = contextSummaryPolicy({
    purpose: 'conversation',
    consumerInputTokenLimit: 272_000,
    generation: { maxOutputTokens: 128_000, temperature: null },
    protocol: 'openai-responses-v1',
    modelId: 'gpt-6.2-astra',
  });
  expect(gpt62Conversation.generation.maxOutputTokens).toBe(128_000);

  const explicitOffConversation = contextSummaryPolicy({
    purpose: 'conversation',
    consumerInputTokenLimit: 128_000,
    generation: { maxOutputTokens: 32_768, temperature: null, reasoningEffort: 'none' },
    protocol: 'deepseek-chat-v1',
    modelId: 'deepseek-v4-pro',
  });
  expect(explicitOffConversation.generation.maxOutputTokens).toBe(32_768);

  const fixtureConversation = contextSummaryPolicy({
    purpose: 'conversation',
    consumerInputTokenLimit: 8192,
    generation: { maxOutputTokens: 8192, temperature: null },
    protocol: 'fixture-sse-v1',
    modelId: 'fixture-main-model',
  });
  expect(fixtureConversation.generation.maxOutputTokens).toBe(8192);
});

test('completedReadReferences keeps fresh post-write Hot reads, demotes stale pre-write reads, and restores hotCallIds on resume', () => {
  const store = createStore();
  const chat = createFixtureChat(store, 'Hot Read Chat');
  const workspace = new HelperWorkspace(store);
  const scope = { kind: 'chat' as const, chatId: chat.id };

  const prePatchResourceRead: ToolEvent = {
    callId: 'call-res-old',
    name: 'resource_read',
    args: { kind: 'content', id: 'bot-1', path: '/card/description' },
    result: { id: 'bot-1', revision: 1, text: 'STALE_BEFORE_PATCH '.repeat(60) },
    denied: false,
  };
  const resourcePatch: ToolEvent = {
    callId: 'call-res-patch',
    name: 'resource_patch',
    args: { kind: 'content', id: 'bot-1', expectedRevision: 1, operations: [] },
    result: { id: 'bot-1', revision: 2 },
    denied: false,
  };
  const prePatchSceneRead: ToolEvent = {
    callId: 'call-scene-old',
    name: 'story_edit',
    args: { action: 'read', sourceId: 'src-1' },
    result: { sourceId: 'src-1', revision: 1, text: 'STALE_SCENE_BODY '.repeat(60) },
    denied: false,
  };
  const scenePatch: ToolEvent = {
    callId: 'call-scene-patch',
    name: 'story_edit',
    args: { action: 'patch', sourceId: 'src-1' },
    result: { sourceId: 'src-1', revision: 2 },
    denied: false,
  };
  const postPatchSceneRead: ToolEvent = {
    callId: 'call-scene-fresh',
    name: 'story_edit',
    args: { action: 'read', sourceId: 'src-1', offset: 0 },
    result: { sourceId: 'src-1', revision: 2, text: 'FRESH_SCENE_BODY '.repeat(60) },
    denied: false,
  };
  const untouchedResourceRead: ToolEvent = {
    callId: 'call-res-fresh',
    name: 'resource_read',
    args: { kind: 'content', id: 'bot-2', path: '/card/description' },
    result: { id: 'bot-2', revision: 1, text: 'UNTOUCHED_BODY '.repeat(50) },
    denied: false,
  };
  const oversizedRead: ToolEvent = {
    callId: 'call-too-big',
    name: 'resource_read',
    args: { kind: 'content', id: 'bot-huge' },
    result: { id: 'bot-huge', revision: 1, text: '초대형 본문 문단입니다. '.repeat(2500) },
    denied: false,
  };

  const events = [
    prePatchResourceRead,
    resourcePatch,
    prePatchSceneRead,
    scenePatch,
    postPatchSceneRead,
    untouchedResourceRead,
    oversizedRead,
  ];
  const refs = completedReadReferences([], events, {
    hotBudgetTokens: 16_000,
    scopeChatId: scope.chatId,
  });

  const staleResRef = refs.find(
    (item) => item.name === 'resource_read' && (item.args as Record<string, unknown>).id === 'bot-1'
  )!;
  expect(staleResRef.hot).toBeUndefined();
  expect(JSON.stringify(staleResRef.returned)).not.toContain('STALE_BEFORE_PATCH');

  const staleSceneRef = refs.find(
    (item) =>
      item.name === 'story_edit' &&
      (item.args as Record<string, unknown>).sourceId === 'src-1' &&
      (item.args as Record<string, unknown>).offset === undefined
  )!;
  expect(staleSceneRef.hot).toBeUndefined();
  expect(JSON.stringify(staleSceneRef.returned)).not.toContain('STALE_SCENE_BODY');

  const freshSceneRef = refs.find((item) => item.callId === 'call-scene-fresh')!;
  expect(freshSceneRef.hot).toBe(true);
  expect(JSON.stringify(freshSceneRef.returned)).toContain('FRESH_SCENE_BODY');

  const freshResRef = refs.find((item) => item.callId === 'call-res-fresh')!;
  expect(freshResRef.hot).toBe(true);
  expect(JSON.stringify(freshResRef.returned)).toContain('UNTOUCHED_BODY');

  const oversizedRef = refs.find(
    (item) =>
      item.name === 'resource_read' && (item.args as Record<string, unknown>).id === 'bot-huge'
  )!;
  expect(oversizedRef.hot).toBeUndefined();
  expect(JSON.stringify(oversizedRef.returned)).not.toContain('초대형 본문 문단입니다.');

  // Prior-segment Hot reads are extracted for next compaction summary and demoted to metadata
  const demoted = demotedHotEvents(refs);
  expect(demoted.map((event) => event.callId)).toEqual(['call-scene-fresh', 'call-res-fresh']);
  const nextRefs = completedReadReferences(refs, [], {
    hotBudgetTokens: 16_000,
    scopeChatId: scope.chatId,
  });
  expect(nextRefs.some((item) => item.hot)).toBe(false);
  expect(JSON.stringify(nextRefs)).not.toContain('FRESH_SCENE_BODY');

  // Resume reconstructs exact hotCallIds (including empty hotCallIds array)
  const conversation = workspace.open(scope);
  const task = workspace.enqueue(conversation.id, 'req-resume-hot', 'Resume test', {
    scope,
    model: fixtureModel('helper'),
    history: [],
    persona: '',
    limits: { helperCalls: 12, totalCalls: 24 },
  });
  expect(workspace.start(task.id, 'owner-1')).toBe(true);
  const started = workspace.task(task.id);
  const attemptId = workspace.startAttempt(task.id, 'owner-1', started.generation, 'helper', 0, {
    role: 'helper',
    connectionId: 'conn-helper',
    modelId: 'fixture-helper',
    protocol: 'fixture-sse-v1',
    method: 'POST',
    url: 'http://127.0.0.1:44998/turn',
    headers: {},
    body: {},
    bodySha256: '0'.repeat(64),
    stablePrefixSha256: '0'.repeat(64),
  });
  workspace.finishAttempt(task.id, attemptId, {
    status: 'tool_calls',
    text: '',
    toolCalls: [
      {
        id: 'call-scene-fresh',
        name: 'story_edit',
        arguments: postPatchSceneRead.args as Record<string, Json>,
      },
      {
        id: 'call-res-fresh',
        name: 'resource_read',
        arguments: untouchedResourceRead.args as Record<string, Json>,
      },
    ],
    refusal: null,
    error: null,
    opaqueState: null,
    usage: providerUsage(),
  });
  workspace.event(conversation.id, task.id, 'tool.finished', {
    callId: 'call-scene-fresh',
    name: 'story_edit',
    result: postPatchSceneRead.result,
    denied: false,
  });
  workspace.event(conversation.id, task.id, 'tool.finished', {
    callId: 'call-res-fresh',
    name: 'resource_read',
    result: untouchedResourceRead.result,
    denied: false,
  });
  workspace.event(conversation.id, task.id, 'context.segment', {
    segment: 1,
    checkpoint: null,
    hotCallIds: ['call-scene-fresh'],
  });

  const resumed = recordedHelperExchanges(store.db, task.id);
  expect(resumed).toBeDefined();
  expect([...(resumed!.hotCallIds ?? [])]).toEqual(['call-scene-fresh']);
  const restored = completedReadReferences([], resumed!.compacted, {
    scopeChatId: scope.chatId,
    forceHotCallIds: resumed!.hotCallIds,
  });
  expect(restored.filter((item) => item.hot).map((item) => item.callId)).toEqual([
    'call-scene-fresh',
  ]);

  workspace.event(conversation.id, task.id, 'context.segment', {
    segment: 2,
    checkpoint: null,
    hotCallIds: [],
  });
  const resumedEmpty = recordedHelperExchanges(store.db, task.id);
  expect(resumedEmpty!.hotCallIds).toEqual(new Set());
  const restoredEmpty = completedReadReferences([], resumedEmpty!.compacted, {
    scopeChatId: scope.chatId,
    forceHotCallIds: resumedEmpty!.hotCallIds,
  });
  expect(restoredEmpty.some((item) => item.hot)).toBe(false);
});

test('maybeCompactHelperContext falls back gracefully at 85%-99% and deterministically above 100% without losing mutations', async () => {
  const store = createStore();
  const workspace = new HelperWorkspace(store);
  const scope = { kind: 'library' as const, workId: 'work-fallback' };
  const conversation = workspace.open(scope);
  const helperModel = fixtureModel('helper-8k', { inputTokenLimit: 8192, maxOutputTokens: 2048 });
  const contextModel = fixtureModel('ctx-8k', { inputTokenLimit: 8192, maxOutputTokens: 2048 });
  const task = workspace.enqueue(conversation.id, 'req-fallback-1', '압축 복원 테스트', {
    scope,
    model: helperModel,
    contextModel,
    history: [],
    persona: '',
    limits: { helperCalls: 12, totalCalls: 24 },
  });
  expect(workspace.start(task.id, 'owner-1')).toBe(true);
  const running = workspace.task(task.id);
  const budget = contextBudgetForModel(helperModel);

  const largeRead: ToolEvent = {
    callId: 'read-large-1',
    name: 'resource_read',
    args: { kind: 'content', id: 'bot-big' },
    result: { id: 'bot-big', revision: 3, text: '긴 자료 본문 텍스트입니다. '.repeat(700) },
    denied: false,
  };
  const mutationEvent: ToolEvent = {
    callId: 'write-1',
    name: 'resource_patch',
    args: { kind: 'content', id: 'bot-saved', expectedRevision: 1 },
    result: { id: 'bot-saved', revision: 2 },
    denied: false,
  };

  const buildCandidate = (next: {
    history: HelperTask['snapshot']['history'];
    summary: string;
    completedToolHistory: ToolEvent[];
    completedReads: HelperReadReference[];
    segment: number;
  }) =>
    buildHelperRequest(
      store,
      workspace,
      running,
      next.history,
      next.summary,
      [],
      undefined,
      next.completedToolHistory,
      next.completedReads,
      next.segment,
      1,
      running.request
    );
  const estimateRequest = (req: ProviderRequest) =>
    measureProviderRequest(req, helperModel).estimatedInputTokens;

  const initialRequest = buildHelperRequest(
    store,
    workspace,
    running,
    [],
    '',
    [mutationEvent, largeRead],
    undefined,
    [],
    [],
    0,
    1,
    running.request
  );
  const realEstimate = estimateRequest(initialRequest);
  expect(realEstimate).toBeGreaterThan(2000);

  // Stage 1: failure between 85% and 100% continues uncompacted without throwing
  const stage1State: CompactionState = {
    history: [],
    previousSummary: '',
    contextBase: { activeRevision: 0, checkpoint: null },
    completedToolHistory: [],
    completedReads: [],
    results: [mutationEvent, largeRead],
    segment: 0,
    lastCompactedReadRevision: -1,
    request: initialRequest,
    estimate: 7500,
  };
  const stage1 = await maybeCompactHelperContext({
    store,
    workspace,
    task: running,
    owner: 'owner-1',
    generation: running.generation,
    signal: new AbortController().signal,
    budget,
    providerPaused: false,
    readRevision: 1,
    imageReads: new Map(),
    state: stage1State,
    buildCandidate,
    estimateRequest,
    createContextHooks: () => createHooks(),
    executeSummary: async (): Promise<ProviderResult> => ({
      status: 'error',
      text: '',
      toolCalls: [],
      refusal: null,
      error: { code: 'MAX_TOKENS' },
      opaqueState: null,
      usage: providerUsage(100, 2048),
    }),
  });
  expect(stage1.compacted).toBe(false);
  expect(stage1.state.results).toHaveLength(2);
  expect(stage1.state.lastCompactedReadRevision).toBe(1);

  const stage1Event = store.db
    .prepare(
      "SELECT data FROM helper_events WHERE task_id=? AND kind='context.compaction' ORDER BY seq DESC LIMIT 1"
    )
    .get(running.id) as { data: string };
  expect(JSON.parse(stage1Event.data)).toMatchObject({
    applied: false,
    fallback: 'continue-uncompacted',
    error: 'HELPER_COMPACTION_EMPTY',
  });

  // Stage 2: failure above 100% falls back deterministically (even with missing contextModel)
  const taskNoContext: HelperTask = {
    ...running,
    snapshot: { ...running.snapshot, contextModel: undefined },
  };
  let summaryCalls = 0;
  const stage2State: CompactionState = {
    ...stage1State,
    estimate: 9200,
  };
  const stage2 = await maybeCompactHelperContext({
    store,
    workspace,
    task: taskNoContext,
    owner: 'owner-1',
    generation: running.generation,
    signal: new AbortController().signal,
    budget,
    providerPaused: false,
    readRevision: 2,
    imageReads: new Map(),
    state: stage2State,
    buildCandidate,
    estimateRequest,
    createContextHooks: () => createHooks(),
    executeSummary: async () => {
      summaryCalls++;
      throw new Error('should not call summary model');
    },
  });
  expect(summaryCalls).toBe(0);
  expect(stage2.compacted).toBe(true);
  expect(stage2.state.segment).toBe(1);
  expect(stage2.state.estimate).toBeLessThanOrEqual(8192);
  expect(stage2.state.results).toEqual([]);
  expect(stage2.state.completedToolHistory.map((event) => event.callId)).toEqual(['write-1']);
  expect(stage2.state.completedReads).toHaveLength(1);
  expect(JSON.stringify(stage2.state.completedReads[0]!.returned)).not.toContain(
    '긴 자료 본문 텍스트입니다.'
  );

  const stage2Event = store.db
    .prepare(
      "SELECT data FROM helper_events WHERE task_id=? AND kind='context.compaction' ORDER BY seq DESC LIMIT 1"
    )
    .get(running.id) as { data: string };
  expect(JSON.parse(stage2Event.data)).toMatchObject({
    applied: true,
    fallback: 'deterministic-metadata',
    error: 'MODEL_REQUIRED:context',
  });
});

test('maybeCompactHelperContext honors longContextTokenLimit threshold and summarizeHelperHistory chunks on whole-item boundaries with assistantTurns', async () => {
  const store = createStore();
  const workspace = new HelperWorkspace(store);
  const scope = { kind: 'library' as const, workId: 'work-longctx' };
  const conversation = workspace.open(scope);
  const helperModel = fixtureModel('helper-1m', {
    inputTokenLimit: 1_000_000,
    maxOutputTokens: 65_536,
  });
  const contextModel = fixtureModel('ctx-small', {
    inputTokenLimit: 8192,
    maxOutputTokens: 2048,
  });
  const task = workspace.enqueue(conversation.id, 'req-longctx', '장문 경계 테스트', {
    scope,
    model: helperModel,
    contextModel,
    history: [],
    persona: '',
    limits: { helperCalls: 12, totalCalls: 24 },
  });
  expect(workspace.start(task.id, 'owner-1')).toBe(true);
  const running = workspace.task(task.id);

  // Verify chunking on whole-item boundaries + assistantTurns inclusion
  const capturedParts: string[] = [];
  const makeRead = (index: number): ToolEvent => ({
    callId: `read-${index}`,
    name: 'resource_read',
    args: { kind: 'content', id: `bot-${index}` },
    result: {
      id: `bot-${index}`,
      text: `CHUNK_ITEM_${index} ${'단락 본문 텍스트입니다. '.repeat(360)}`,
    },
    denied: false,
  });
  const summaryRes = await summarizeHelperHistory({
    id: running.id,
    originalRequest: running.request,
    helperModel,
    contextModel,
    summaryLength: undefined,
    previous: '',
    history: [],
    results: [makeRead(1), makeRead(2), makeRead(3), makeRead(4)],
    assistantTurns: [
      { helperCall: 1, text: '계획: 4개 문서를 차례로 확인합니다.', toolCalls: ['resource_read'] },
    ],
    hooks: createHooks(),
    fixedInputTokens: 500,
    execute: async (_target, req): Promise<ProviderResult> => {
      const part = String((req.input.source as Record<string, Json>).part);
      capturedParts.push(part);
      return {
        status: 'completed',
        text: `요약 파트 ${capturedParts.length}`,
        toolCalls: [],
        refusal: null,
        error: null,
        opaqueState: null,
        usage: providerUsage(),
      };
    },
  });
  expect(summaryRes.text).toContain('요약 파트');
  expect(capturedParts.length).toBeGreaterThan(1);
  for (const part of capturedParts) {
    const parsed = JSON.parse(part) as {
      history: unknown[];
      assistantTurns?: { text: string }[];
      results: ToolEvent[];
    };
    expect(Array.isArray(parsed.history)).toBe(true);
    expect(Array.isArray(parsed.results)).toBe(true);
  }
  expect(JSON.parse(capturedParts[0]!).assistantTurns).toEqual([
    { helperCall: 1, text: '계획: 4개 문서를 차례로 확인합니다.', toolCalls: ['resource_read'] },
  ]);

  // Verify longContextTokenLimit (200K * 0.95 = 190K) triggers compaction even on a 1M model (< 850K)
  const sampleRead = makeRead(1);
  const baseReq = buildHelperRequest(
    store,
    workspace,
    running,
    [],
    '',
    [sampleRead],
    undefined,
    [],
    [],
    0,
    1,
    running.request
  );
  let calledSummary = 0;
  const compacted = await maybeCompactHelperContext({
    store,
    workspace,
    task: running,
    owner: 'owner-1',
    generation: running.generation,
    signal: new AbortController().signal,
    budget: contextBudgetForModel(helperModel),
    providerPaused: false,
    readRevision: 1,
    imageReads: new Map(),
    longContextTokenLimit: 200_000,
    assistantTurns: [
      { helperCall: 1, text: '200K 경계 직전 작업 중', toolCalls: ['resource_read'] },
    ],
    state: {
      history: [],
      previousSummary: '',
      contextBase: { activeRevision: 0, checkpoint: null },
      completedToolHistory: [],
      completedReads: [],
      results: [sampleRead],
      segment: 0,
      lastCompactedReadRevision: -1,
      request: baseReq,
      estimate: 195_000,
    },
    buildCandidate: (next) =>
      buildHelperRequest(
        store,
        workspace,
        running,
        next.history,
        next.summary,
        [],
        undefined,
        next.completedToolHistory,
        next.completedReads,
        next.segment,
        1,
        running.request
      ),
    estimateRequest: (req) => estimateContextTokens(req, contextBudgetForModel(helperModel)),
    createContextHooks: () => createHooks(),
    executeSummary: async (): Promise<ProviderResult> => {
      calledSummary++;
      return {
        status: 'completed',
        text: '장문 경계 압축 요약',
        toolCalls: [],
        refusal: null,
        error: null,
        opaqueState: null,
        usage: providerUsage(200, 30),
      };
    },
  });
  expect(calledSummary).toBe(1);
  expect(compacted.compacted).toBe(true);
  expect(compacted.state.completedReads[0]?.hot).toBe(true);
});

test('HelperRuntime freezes segment input across bound continuation so mid-segment @-referenced scene edits never cause VERTEX_CONTINUATION_MISMATCH', async () => {
  const store = createStore();
  const chat = createFixtureChat(store, 'Vertex Freeze Harbor');
  const createdRun = store.createRun(
    chat.id,
    {
      request: '첫 번째 장면',
      expectedRevision: chat.headRevision,
      expectedSettingsRevision: chat.settingsRevision,
      idempotencyKey: 'seed-vertex-scene-1',
    },
    (current) => ({
      chatId: chat.id,
      parentRevision: current.headRevision,
      settingsRevision: current.settingsRevision,
      settings: current.settings,
      request: '첫 번째 장면',
      history: store.history(current.headRevision),
      resources: [],
    })
  ).run;
  store.startRun(createdRun.id);
  const firstScene = store.completeRun(createdRun.id, '등대 아래 항구의 첫 번째 장면 본문입니다.', {
    modelCalls: 1,
    inputTokens: 10,
    outputTokens: 10,
    costUsd: 0,
  });
  const originalText = firstScene.text;
  const editTarget = helperSceneEditTarget(store, chat.id, firstScene.id);

  const model = vertexModel();
  store.credentials.set('VERTEX_KEY', 'test-vertex-token');
  const savedConn = store.product.connection({
    title: model.connection.title,
    protocol: model.connection.protocol,
    endpoint: model.connection.endpoint,
    credentialRef: model.connection.credentialRef,
    enabled: true,
  });
  const savedModel = store.product.model({
    title: model.title,
    connectionId: savedConn.id,
    modelId: model.modelId,
    inputTokenLimit: model.inputTokenLimit,
    maxOutputTokens: model.maxOutputTokens,
    temperature: null,
    timeoutMs: 30_000,
  });
  const currentWs = modelWorkspace(store);
  updateModelWorkspace(store, {
    expectedRevision: currentWs.revision,
    routes: { main: { id: savedModel.id }, translation: null },
    helperModel: { id: savedModel.id },
    contextModel: { id: savedModel.id },
    translationPolicy: currentWs.translationPolicy,
  });

  const streams = new ResponseStreamStore(store);
  const tracked: Promise<void>[] = [];
  const runtime = new HelperRuntime(store, {
    owner: 'owner-vertex',
    testMode: true,
    resolveCredential: () => 'test-vertex-token',
    signal: new AbortController().signal,
    track: (work) => {
      tracked.push(work);
    },
    streams,
  });

  const wireBodies: Record<string, unknown>[] = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    wireBodies.push(body);
    if (wireBodies.length === 1) {
      return sseResponse(
        {
          event_type: 'step.start',
          index: 0,
          step: {
            type: 'function_call',
            id: 'fc-edit-1',
            name: 'story_edit',
            arguments: {
              action: 'patch',
              ...editTarget,
              changes: [{ oldText: originalText, newText: `${originalText}\n수정된 문장입니다.` }],
            },
          },
        },
        { event_type: 'step.stop', index: 0 },
        {
          event_type: 'interaction.completed',
          interaction: {
            id: 'int-helper-1',
            status: 'requires_action',
            usage: { total_input_tokens: 200, total_output_tokens: 30 },
          },
        }
      );
    }
    return sseResponse(
      { event_type: 'step.start', index: 0, step: { type: 'model_output' } },
      {
        event_type: 'step.delta',
        index: 0,
        delta: { type: 'text', text: '참조한 장면을 정상적으로 수정했어요.' },
      },
      { event_type: 'step.stop', index: 0 },
      {
        event_type: 'interaction.completed',
        interaction: {
          id: 'int-helper-2',
          status: 'completed',
          usage: { total_input_tokens: 240, total_output_tokens: 20 },
        },
      }
    );
  });

  const conversation = runtime.workspace.open({ kind: 'chat', chatId: chat.id });
  const enqueued = runtime.enqueue(
    conversation.id,
    'req-vertex-freeze-1',
    '참조한 장면에 한 문장을 덧붙여 줘',
    undefined,
    undefined,
    undefined,
    undefined,
    true,
    undefined,
    {
      references: [{ kind: 'scene', id: firstScene.id }],
    }
  );
  await Promise.all(tracked);

  const finalTask = runtime.workspace.task(enqueued.id);
  expect(finalTask.error).toBeNull();
  expect(finalTask.status).toBe('completed');
  const assistantReply = helperHistory(store, conversation.id).at(-1);
  expect(assistantReply?.role).toBe('assistant');
  expect(assistantReply?.text).toContain('정상적으로 수정했어요');
  expect(wireBodies).toHaveLength(2);

  // Turn 2's initial user prompt block stayed byte-identical to Turn 1 despite the mid-segment scene edit
  const turn1Input = wireBodies[0]!.input as unknown[];
  const turn2Input = wireBodies[1]!.input as unknown[];
  expect(turn2Input[0]).toEqual(turn1Input[0]);
  expect(store.source(firstScene.id).text).toContain('수정된 문장입니다.');

  // Direct protocol verification: mutating unfrozen source WOULD fail VERTEX_CONTINUATION_MISMATCH
  const sampleReq = buildHelperRequest(
    store,
    runtime.workspace,
    finalTask,
    [],
    '',
    [],
    undefined,
    [],
    [],
    0,
    0,
    finalTask.request
  );
  const firstEncoded = encodeVertex(sampleReq);
  const decoder = new VertexDecoder(firstEncoded.context);
  decoder.accept({
    event_type: 'step.start',
    index: 0,
    step: { type: 'function_call', name: 'db_query', arguments: {} },
  });
  decoder.accept({ event_type: 'step.stop', index: 0 });
  decoder.accept({
    event_type: 'interaction.completed',
    interaction: { id: 'int-helper-3', status: 'requires_action' },
  });
  const decoded = decoder.finish();
  const callId = decoded.toolCalls[0]!.id;
  const mutatedSourceReq: ProviderRequest = {
    ...sampleReq,
    opaqueState: decoded.opaqueState,
    input: {
      ...sampleReq.input,
      source: { changed: true },
      results: [{ callId, name: 'db_query', args: {}, result: { ok: true }, denied: false }],
    },
  };
  expect(() => encodeVertex(mutatedSourceReq)).toThrow('VERTEX_CONTINUATION_MISMATCH');
});

test('HelperRuntime survives contextModel MAX_TOKENS failure past 100% via deterministic compaction fallback', async () => {
  const store = createStore();
  const bigBot1 = store.product.content(
    fixtureBotInput('Giant Archive Bot 1', '거대한 아카이브 설정 문단 일번입니다. '.repeat(600))
  );
  const bigBot2 = store.product.content(
    fixtureBotInput('Giant Archive Bot 2', '거대한 아카이브 설정 문단 이번입니다. '.repeat(600))
  );

  const savedConn = store.product.connection({
    title: 'Fixture Loopback',
    protocol: 'fixture-sse-v1',
    endpoint: 'http://127.0.0.1:44997/turn',
    enabled: true,
  });
  const helperModel = store.product.model({
    title: 'Small Helper',
    connectionId: savedConn.id,
    modelId: 'fixture-helper-small',
    inputTokenLimit: 8192,
    maxOutputTokens: 2048,
    temperature: null,
    timeoutMs: 30_000,
  });
  const contextModel = store.product.model({
    title: 'Failing Context',
    connectionId: savedConn.id,
    modelId: 'fixture-context-fail',
    inputTokenLimit: 8192,
    maxOutputTokens: 2048,
    temperature: null,
    timeoutMs: 30_000,
  });
  const currentWs = modelWorkspace(store);
  updateModelWorkspace(store, {
    expectedRevision: currentWs.revision,
    routes: { main: { id: helperModel.id }, translation: null },
    helperModel: { id: helperModel.id },
    contextModel: { id: contextModel.id },
    translationPolicy: currentWs.translationPolicy,
  });

  const streams = new ResponseStreamStore(store);
  const tracked: Promise<void>[] = [];
  const runtime = new HelperRuntime(store, {
    owner: 'owner-fallback',
    testMode: true,
    resolveCredential: () => 'unused',
    signal: new AbortController().signal,
    track: (work) => {
      tracked.push(work);
    },
    streams,
  });

  let helperTurns = 0;
  let contextCalls = 0;
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
    const wire = JSON.parse(String(init?.body)) as { role?: string };
    if (wire.role === 'context') {
      contextCalls++;
      return sseResponse(
        { type: 'usage', inputTokens: 400, outputTokens: 2048, costUsd: 0 },
        { type: 'error', code: 'MAX_TOKENS', message: 'thinking exhausted output' }
      );
    }
    helperTurns++;
    if (helperTurns === 1) {
      return sseResponse(
        {
          type: 'tool_delta',
          index: 0,
          id: 'tc-big-read-1',
          name: 'resource_read',
          argumentsDelta: JSON.stringify({
            kind: 'content',
            id: bigBot1.id,
            path: '/text',
            textLimit: 10000,
          }),
        },
        {
          type: 'tool_delta',
          index: 1,
          id: 'tc-big-read-2',
          name: 'resource_read',
          argumentsDelta: JSON.stringify({
            kind: 'content',
            id: bigBot2.id,
            path: '/text',
            textLimit: 10000,
          }),
        },
        { type: 'usage', inputTokens: 1500, outputTokens: 40, costUsd: 0 },
        { type: 'done', reason: 'tool_calls' }
      );
    }
    return sseResponse(
      { type: 'text_delta', delta: '결정적 압축 폴백 이후에도 작업을 무사히 끝냈어요.' },
      { type: 'usage', inputTokens: 2000, outputTokens: 30, costUsd: 0 },
      { type: 'done', reason: 'stop' }
    );
  });

  const conversation = runtime.workspace.open({ kind: 'library', workId: 'work-e2e-fallback' });
  const enqueued = runtime.enqueue(
    conversation.id,
    'req-e2e-fallback',
    'Giant Archive Bot 설명을 확인하고 요약해 줘'
  );
  await Promise.all(tracked);

  const finalTask = runtime.workspace.task(enqueued.id);
  expect(finalTask.error).toBeNull();
  expect(finalTask.status).toBe('completed');
  const assistantReply = helperHistory(store, conversation.id).at(-1);
  expect(assistantReply?.role).toBe('assistant');
  expect(assistantReply?.text).toContain('무사히 끝냈어요');
  expect(contextCalls).toBeGreaterThanOrEqual(1);
  const compactions = store.db
    .prepare("SELECT data FROM helper_events WHERE task_id=? AND kind='context.compaction'")
    .all(finalTask.id) as { data: string }[];
  expect(compactions.length).toBeGreaterThanOrEqual(1);
  expect(
    compactions.some((row) => {
      const parsed = JSON.parse(row.data) as { fallback?: string };
      return (
        parsed.fallback === 'deterministic-metadata' || parsed.fallback === 'continue-uncompacted'
      );
    })
  ).toBe(true);
});
