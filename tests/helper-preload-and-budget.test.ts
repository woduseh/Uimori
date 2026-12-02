import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { contextBudgetForModel, estimateContextTokens } from '../core/context-budget.js';
import type { HelperEditor } from '../core/helper.js';
import type { ModelSnapshot } from '../core/product.js';
import { editableResource } from '../core/resource-editing.js';
import type { Json } from '../core/transport.js';
import { ResponseStreamStore } from '../server/execution/response-stream.js';
import { helperHistory } from '../server/helper/helper-context.js';
import { createHelperBatchReadFit } from '../server/helper/helper-read-fit.js';
import { buildHelperRequest } from '../server/helper/helper-request-builder.js';
import { HelperRuntime } from '../server/helper/helper-runtime.js';
import { executeHelperToolCalls } from '../server/helper/helper-turn-execution.js';
import { geminiHelperSearchRequest } from '../server/helper/helper-web-search-tool.js';
import { HelperWorkspace } from '../server/helper/helper-workspace.js';
import { modelWorkspace, updateModelWorkspace } from '../server/library/prompt-workspace.js';
import { Store } from '../server/store.js';
import { createFixtureChat, fixtureBotInput } from './fixtures/chat.js';
import { seedOutline } from './fixtures/outline.js';

const directories: string[] = [];
const stores: Store[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  for (const store of stores.splice(0)) store.close();
  for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function createStore() {
  const dir = mkdtempSync(join(tmpdir(), 'uimori-helper-w2-'));
  directories.push(dir);
  const store = new Store(join(dir, 'app.sqlite'));
  stores.push(store);
  return store;
}

function seedScene(store: Store, chatId: string, text: string, key = 'seed-scene-1') {
  const chat = store.chat(chatId);
  const createdRun = store.createRun(
    chatId,
    {
      request: '장면 생성',
      expectedRevision: chat.headRevision,
      expectedSettingsRevision: chat.settingsRevision,
      idempotencyKey: key,
    },
    (current) => ({
      chatId,
      parentRevision: current.headRevision,
      settingsRevision: current.settingsRevision,
      settings: current.settings,
      request: '장면 생성',
      history: store.history(current.headRevision),
      resources: [],
    })
  ).run;
  store.startRun(createdRun.id);
  return store.completeRun(createdRun.id, text, {
    modelCalls: 1,
    inputTokens: 10,
    outputTokens: 10,
    costUsd: 0,
  });
}

function vertexModel(
  id = 'm-vertex-272k',
  modelId = 'gemini-4-carbon',
  inputTokenLimit = 272_000
): ModelSnapshot {
  return {
    id,
    title: 'Vertex Helper',
    connectionId: 'c-vertex',
    modelId,
    inputTokenLimit,
    maxOutputTokens: 65_536,
    temperature: null,
    revision: 1,
    timeoutMs: 30_000,
    connection: {
      id: 'c-vertex',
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

function sseResponse(...events: unknown[]) {
  return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''), {
    headers: { 'content-type': 'text/event-stream' },
  });
}

test('Turn-1 preload populates referencedTargets and editor on >16K models and drops on 8K, segment>0, and resume', () => {
  const store = createStore();
  const chat = createFixtureChat(store, 'Preload Harbor');
  const sceneBody = '항구의 안개가 짙게 깔린 새벽, 미라는 등대 문을 열었다. '.repeat(25);
  const scene = seedScene(store, chat.id, sceneBody, 'seed-preload-scene');
  const outlineCreated = seedOutline(store, chat.id, [
    {
      op: 'create',
      level: 'arc',
      title: '1부 안개의 항구',
      intent: '미라가 비밀 열쇠를 회수한다.',
    },
  ]);
  const outlineId = outlineCreated[0]!.id;
  const botText = '로어북 상세 설명 문장입니다. '.repeat(220);
  const bot = store.product.content(fixtureBotInput('Preload Bot', botText));
  const savedEditorNoModel: HelperEditor = {
    kind: 'content',
    targetId: bot.id,
    revision: bot.revision,
    title: bot.title,
    source: 'saved',
    location: { path: '/text' },
  };
  const savedEditorWithModel: HelperEditor = {
    ...savedEditorNoModel,
    model: editableResource('content', bot),
  };

  const workspace = new HelperWorkspace(store);
  const scope = { kind: 'chat' as const, chatId: chat.id };
  const conversation = workspace.open(scope);

  const largeModel = vertexModel('m-272k', 'gemini-4-carbon', 272_000);
  const smallModel = vertexModel('m-8k', 'gemini-4-carbon', 8_192);

  const taskLarge = workspace.enqueue(conversation.id, 'req-preload-large', '참조와 에디터 확인', {
    scope,
    model: largeModel,
    history: [],
    persona: '',
    limits: { helperCalls: 12, totalCalls: 24 },
    references: [
      { kind: 'scene', id: scene.id },
      { kind: 'outline', id: outlineId },
      { kind: 'content', id: bot.id },
    ],
    editor: savedEditorNoModel,
  });

  const turn1Req = buildHelperRequest(
    store,
    workspace,
    taskLarge,
    [],
    '',
    [],
    undefined,
    [],
    [],
    0,
    0
  );
  const turn1Source = turn1Req.input.source as Record<string, Json>;
  const targets = turn1Source.referencedTargets as Record<string, Json>[];
  expect(targets).toHaveLength(3);

  const sceneTarget = targets[0]!;
  expect(sceneTarget.kind).toBe('scene');
  expect(sceneTarget.editTarget).toMatchObject({
    chatId: chat.id,
    sourceId: scene.id,
    target: 'original',
    expectedRevision: 0,
    expectedSourceHash: scene.hash,
  });
  expect(sceneTarget.preloaded).toEqual({
    text: sceneBody,
    offset: 0,
    totalLength: sceneBody.length,
    nextOffset: null,
  });
  expect(sceneTarget.preview).toBeUndefined();

  const outlineTarget = targets[1]!;
  expect(outlineTarget.kind).toBe('outline');
  expect(outlineTarget.level).toBe('arc');
  expect(outlineTarget.revision).toBe(1);
  expect(outlineTarget.preloadedIntent).toEqual({
    text: '미라가 비밀 열쇠를 회수한다.',
    truncated: false,
    totalLength: '미라가 비밀 열쇠를 회수한다.'.length,
  });

  const contentTarget = targets[2]!;
  expect(contentTarget.kind).toBe('content');
  expect(contentTarget.overview).toBeDefined();

  const editorNoModelOut = turn1Source.editor as Record<string, Json>;
  expect(editorNoModelOut.overview).toBeDefined();
  expect(editorNoModelOut.focusedValue).toBeDefined();
  expect(JSON.stringify(editorNoModelOut.focusedValue).length).toBeGreaterThan(2_500);

  // Saved editor with populated model also receives enlarged focus excerpt (>2000 chars) on Turn 1
  const taskLargeWithModel = {
    ...taskLarge,
    snapshot: { ...taskLarge.snapshot, editor: savedEditorWithModel },
  };
  const withModelSource = buildHelperRequest(
    store,
    workspace,
    taskLargeWithModel,
    [],
    '',
    [],
    undefined,
    [],
    [],
    0,
    0
  ).input.source as Record<string, Json>;
  expect(
    JSON.stringify((withModelSource.editor as Record<string, Json>).focusedValue).length
  ).toBeGreaterThan(2_500);

  // segment > 0 drops @-reference preload back to previews while retaining open-editor focus preload
  const seg1Source = buildHelperRequest(
    store,
    workspace,
    taskLarge,
    [],
    '요약',
    [],
    undefined,
    [],
    [],
    1,
    2
  ).input.source as Record<string, Json>;
  const seg1Scene = (seg1Source.referencedTargets as Record<string, Json>[])[0]!;
  expect(seg1Scene.preloaded).toBeUndefined();
  expect(seg1Scene.editTarget).toBeUndefined();
  expect(typeof seg1Scene.preview).toBe('string');
  expect((seg1Source.referencedTargets as Record<string, Json>[])[2]!.overview).toBeUndefined();
  expect((seg1Source.editor as Record<string, Json>).overview).toBeDefined();
  expect((seg1Source.editor as Record<string, Json>).focusedValue).toBeDefined();

  // resume drops preload
  const resumedTask = {
    ...taskLarge,
    snapshot: { ...taskLarge.snapshot, resume: true as const },
  };
  const resumedSource = buildHelperRequest(
    store,
    workspace,
    resumedTask,
    [],
    '',
    [],
    undefined,
    [],
    [],
    0,
    0
  ).input.source as Record<string, Json>;
  expect((resumedSource.referencedTargets as Record<string, Json>[])[0]!.preloaded).toBeUndefined();

  // <= 16K small window drops preload
  const smallTask = {
    ...taskLarge,
    snapshot: { ...taskLarge.snapshot, model: smallModel },
  };
  const smallSource = buildHelperRequest(
    store,
    workspace,
    smallTask,
    [],
    '',
    [],
    undefined,
    [],
    [],
    0,
    0
  ).input.source as Record<string, Json>;
  expect((smallSource.referencedTargets as Record<string, Json>[])[0]!.preloaded).toBeUndefined();
  expect((smallSource.editor as Record<string, Json>).overview).toBeUndefined();
});

test('HelperRuntime lets Turn 1 patch an @-referenced scene directly from preloaded editTarget without calling story_edit read', async () => {
  const store = createStore();
  const chat = createFixtureChat(store, 'Direct Patch Harbor');
  const originalText = '비 내리는 등대 앞, 세라는 봉투를 꺼내 들었다.';
  const scene = seedScene(store, chat.id, originalText, 'seed-direct-patch');

  const model = vertexModel('m-vertex-direct', 'gemini-4-carbon', 272_000);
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
    owner: 'owner-preload-direct',
    testMode: true,
    resolveCredential: () => 'test-vertex-token',
    signal: new AbortController().signal,
    track: (work) => {
      tracked.push(work);
    },
    streams,
  });

  let turns = 0;
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
    turns++;
    const body = JSON.parse(String(init?.body)) as {
      contents: { role: string; parts: { text?: string }[] }[];
    };
    if (turns === 1) {
      const requestBlock = body.contents[0]!.parts.map((part) => part.text ?? '').join('\n');
      const jsonStart = requestBlock.indexOf('{');
      const parsed = JSON.parse(requestBlock.slice(jsonStart)) as {
        source: {
          referencedTargets: {
            editTarget: Record<string, Json>;
            preloaded: { text: string };
          }[];
        };
      };
      const preloadedTarget = parsed.source.referencedTargets[0]!;
      expect(preloadedTarget.preloaded.text).toBe(originalText);
      return sseResponse({
        candidates: [
          {
            content: {
              role: 'model',
              parts: [
                {
                  functionCall: {
                    name: 'story_edit',
                    args: {
                      action: 'patch',
                      ...preloadedTarget.editTarget,
                      changes: [
                        {
                          oldText: preloadedTarget.preloaded.text,
                          newText: `${preloadedTarget.preloaded.text} 붉은 인장이 선명했다.`,
                        },
                      ],
                    },
                  },
                },
              ],
            },
            finishReason: 'STOP',
          },
        ],
        usageMetadata: { promptTokenCount: 250, candidatesTokenCount: 40 },
      });
    }
    return sseResponse({
      candidates: [
        {
          content: {
            role: 'model',
            parts: [{ text: '선적재된 장면 원문으로 바로 수정했어요.' }],
          },
          finishReason: 'STOP',
        },
      ],
      usageMetadata: { promptTokenCount: 300, candidatesTokenCount: 20 },
    });
  });

  const conversation = runtime.workspace.open({ kind: 'chat', chatId: chat.id });
  const enqueued = runtime.enqueue(
    conversation.id,
    'req-direct-patch',
    '참조한 장면에 붉은 인장 묘사를 덧붙여 줘',
    undefined,
    undefined,
    undefined,
    undefined,
    true,
    undefined,
    { references: [{ kind: 'scene', id: scene.id }] }
  );
  await Promise.all(tracked);

  const finalTask = runtime.workspace.task(enqueued.id);
  expect(finalTask.error).toBeNull();
  expect(finalTask.status).toBe('completed');
  expect(store.source(scene.id).text).toContain('붉은 인장이 선명했다.');
  const toolEvents = store.db
    .prepare("SELECT data FROM helper_events WHERE task_id=? AND kind='tool.finished'")
    .all(finalTask.id) as { data: string }[];
  expect(toolEvents).toHaveLength(1);
  expect(JSON.parse(toolEvents[0]!.data)).toMatchObject({ name: 'story_edit', denied: false });
  expect(helperHistory(store, conversation.id).at(-1)?.text).toContain('바로 수정했어요');
});

test('createHelperBatchReadFit scales page budgets cleanly for 272K–1M models without HELPER_READ_TOO_LARGE', async () => {
  const smallBudget = contextBudgetForModel(vertexModel('m-8k', 'gemini-4-carbon', 8_192));
  const smallBatch = createHelperBatchReadFit(smallBudget);
  const smallCall = smallBatch.callFit();
  expect(smallCall.fit({ text: 'short' })).toBe(true);
  expect(smallCall.fit({ text: '긴 문장 테스트입니다. '.repeat(2_000) })).toBe(false);

  const store = createStore();
  const chat = createFixtureChat(store, 'Paging Harbor');
  const hugeParagraph = '장대한 항구의 연대기 기록을 한 글자도 놓치지 않고 적는다. ';
  const hugeSceneA = seedScene(store, chat.id, hugeParagraph.repeat(8_000), 'seed-huge-a');
  const hugeSceneB = seedScene(store, chat.id, hugeParagraph.repeat(8_000), 'seed-huge-b');
  const hugeSceneC = seedScene(store, chat.id, hugeParagraph.repeat(8_000), 'seed-huge-c');

  const workspace = new HelperWorkspace(store);
  const scope = { kind: 'chat' as const, chatId: chat.id };
  const conversation = workspace.open(scope);
  const largeModel = vertexModel('m-272k', 'gemini-4-carbon', 272_000);
  const largeBudget = contextBudgetForModel(largeModel);
  const task = workspace.enqueue(conversation.id, 'req-paging-1', '큰 장면 읽기', {
    scope,
    model: largeModel,
    history: [],
    persona: '',
    limits: { helperCalls: 12, totalCalls: 24 },
  });
  expect(workspace.start(task.id, 'owner-paging')).toBe(true);
  const running = workspace.task(task.id);

  // Single oversized read returns page 1 (<= min(120K, 35% of 272K) = 95.2K tokens) with nextOffset and zero HELPER_READ_TOO_LARGE
  const singleEvents = await executeHelperToolCalls({
    store,
    workspace,
    options: { resolveCredential: () => 'unused' },
    task: running,
    calls: [
      {
        id: 'call-huge-1',
        name: 'story_edit',
        arguments: { action: 'read', sourceId: hugeSceneA.id, target: 'original' },
      },
    ],
    callIds: new Set(),
    imageReads: new Map(),
    toolBudgetController: new AbortController(),
    onToolBudgetError: () => {},
    createContextHooks: (signal) => ({
      signal,
      authorize: (c) => c,
      onInput: () => {},
      onToolEvent: () => {},
      onAttemptStart: async () => 'att-1',
      onAttemptFinish: async () => {},
    }),
    toolSignal: new AbortController().signal,
  });
  expect(singleEvents).toHaveLength(1);
  expect(singleEvents[0]!.denied).toBe(false);
  const singleResult = singleEvents[0]!.result as Record<string, unknown>;
  expect(singleResult.error).toBeUndefined();
  expect(typeof singleResult.nextOffset).toBe('number');
  expect(estimateContextTokens(singleEvents[0]!, largeBudget)).toBeLessThanOrEqual(96_000);

  // Three parallel huge reads stay bounded by the 50% batch budget (136K on 272K) while each still gets a valid page (>= 8K floor)
  const batchEvents = await executeHelperToolCalls({
    store,
    workspace,
    options: { resolveCredential: () => 'unused' },
    task: running,
    calls: [
      {
        id: 'call-batch-a',
        name: 'story_edit',
        arguments: { action: 'read', sourceId: hugeSceneA.id, target: 'original' },
      },
      {
        id: 'call-batch-b',
        name: 'story_edit',
        arguments: { action: 'read', sourceId: hugeSceneB.id, target: 'original' },
      },
      {
        id: 'call-batch-c',
        name: 'story_edit',
        arguments: { action: 'read', sourceId: hugeSceneC.id, target: 'original' },
      },
    ],
    callIds: new Set(),
    imageReads: new Map(),
    toolBudgetController: new AbortController(),
    onToolBudgetError: () => {},
    createContextHooks: (signal) => ({
      signal,
      authorize: (c) => c,
      onInput: () => {},
      onToolEvent: () => {},
      onAttemptStart: async () => 'att-1',
      onAttemptFinish: async () => {},
    }),
    toolSignal: new AbortController().signal,
  });
  expect(batchEvents).toHaveLength(3);
  for (const event of batchEvents) {
    expect(event.denied).toBe(false);
    expect((event.result as Record<string, unknown>).error).toBeUndefined();
    expect(typeof (event.result as Record<string, unknown>).nextOffset).toBe('number');
  }
  const totalBatchTokens = batchEvents.reduce(
    (sum, event) => sum + estimateContextTokens(event, largeBudget),
    0
  );
  expect(totalBatchTokens).toBeLessThanOrEqual(152_000);
});

test('geminiHelperSearchRequest sets MEDIUM thinking and parallel web_search calls strictly enforce limits.totalCalls', async () => {
  const carbon = vertexModel('m-carbon', 'gemini-4-carbon', 272_000);
  const neon = vertexModel('m-neon', 'gemini-4-neon', 272_000);
  const legacy = vertexModel('m-legacy', 'gemini-2.5-flash', 272_000);

  expect(geminiHelperSearchRequest(carbon, '테스트').generation?.thinkingLevel).toBe('MEDIUM');
  expect(geminiHelperSearchRequest(neon, '테스트').generation?.thinkingLevel).toBe('MEDIUM');
  expect(geminiHelperSearchRequest(legacy, '테스트').generation?.thinkingLevel).toBeUndefined();

  const store = createStore();
  store.credentials.set('VERTEX_KEY', 'test-vertex-token');
  const savedConn = store.product.connection({
    title: carbon.connection.title,
    protocol: carbon.connection.protocol,
    endpoint: carbon.connection.endpoint,
    credentialRef: carbon.connection.credentialRef,
    enabled: true,
  });
  const savedModel = store.product.model({
    title: carbon.title,
    connectionId: savedConn.id,
    modelId: carbon.modelId,
    inputTokenLimit: carbon.inputTokenLimit,
    maxOutputTokens: carbon.maxOutputTokens,
    temperature: null,
    timeoutMs: 30_000,
  });
  const modelSnap = store.product.modelSnapshot(savedModel.id, 'helper');

  const workspace = new HelperWorkspace(store);
  const scope = { kind: 'library' as const, workId: 'work-parallel-search' };
  const conversation = workspace.open(scope);
  const task = workspace.enqueue(conversation.id, 'req-parallel-search', '병렬 웹 검색', {
    scope,
    model: modelSnap,
    history: [],
    persona: '',
    limits: { helperCalls: 8, totalCalls: 2 },
  });
  expect(workspace.start(task.id, 'owner-search')).toBe(true);
  const running = workspace.task(task.id);

  let inFlight = 0;
  let maxConcurrent = 0;
  let httpCalls = 0;
  const seenThinkingLevels: unknown[] = [];

  vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
    httpCalls++;
    inFlight++;
    maxConcurrent = Math.max(maxConcurrent, inFlight);
    const body = JSON.parse(String(init?.body)) as {
      generationConfig?: { thinkingConfig?: { thinkingLevel?: string } };
    };
    seenThinkingLevels.push(body.generationConfig?.thinkingConfig?.thinkingLevel);
    await new Promise((resolve) => setTimeout(resolve, 40));
    inFlight--;
    return sseResponse({
      candidates: [
        {
          content: {
            role: 'model',
            parts: [{ text: `검색 결과 #${httpCalls}` }],
          },
          groundingMetadata: {
            webSearchQueries: ['test query'],
            groundingChunks: [{ web: { uri: 'https://example.com/doc', title: 'Example Doc' } }],
          },
          finishReason: 'STOP',
        },
      ],
      usageMetadata: { promptTokenCount: 50, candidatesTokenCount: 20 },
    });
  });

  const events = await executeHelperToolCalls({
    store,
    workspace,
    options: { resolveCredential: () => 'test-vertex-token' },
    task: running,
    calls: [
      { id: 'ws-1', name: 'web_search', arguments: { query: 'query one' } },
      { id: 'ws-2', name: 'web_search', arguments: { query: 'query two' } },
      { id: 'ws-3', name: 'web_search', arguments: { query: 'query three' } },
    ],
    callIds: new Set(),
    imageReads: new Map(),
    toolBudgetController: new AbortController(),
    onToolBudgetError: () => {},
    createContextHooks: (signal) => ({
      signal,
      authorize: (c) => store.product.authorize(c),
      onInput: () => {},
      onToolEvent: () => {},
      onAttemptStart: async (wire) =>
        workspace.startAttempt(running.id, 'owner-search', running.generation, 'context', 0, wire),
      onAttemptFinish: async (attemptId, result) =>
        workspace.finishAttempt(running.id, attemptId, result),
    }),
    toolSignal: new AbortController().signal,
  });

  expect(events).toHaveLength(3);
  expect(httpCalls).toBe(2);
  expect(maxConcurrent).toBe(2);
  expect(seenThinkingLevels).toEqual(['MEDIUM', 'MEDIUM']);
  expect(workspace.taskState(running.id).usage.modelCalls).toBe(2);

  const succeeded = events.filter((event) => !event.denied);
  const blocked = events.filter((event) => event.denied);
  expect(succeeded).toHaveLength(2);
  expect(blocked).toHaveLength(1);
  expect(blocked[0]!.result).toMatchObject({ error: 'MODEL_CALL_BUDGET_EXHAUSTED' });
});
