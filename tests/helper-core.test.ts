import { createHash } from 'node:crypto';
import { afterEach, expect, test, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AnthropicDecoder, encodeAnthropic } from '../core/anthropic-protocol.js';
import { buildDeterministicHelperRequestKey } from '../core/helper.js';
import { helperGenerationFromModel } from '../core/model-capabilities.js';
import { sha256Hex } from '../core/sha256.js';
import type { Json } from '../core/transport.js';
import type { ToolEvent } from '../core/types.js';
import { executeDbQuery } from '../server/db/db-query.js';
import {
  AGENT_TOOL_REGISTRY,
  AGENT_TOOL_SPECS,
  assertAgentToolSafety,
  assertRegistryIntegrity,
  findAgentTool,
  helperConfirmationTrait,
  parseToolArgs,
} from '../server/helper/agent-tools.js';
import { buildHelperRequest } from '../server/helper/helper-request-builder.js';
import {
  helperConfirmationGate,
  readHelperConfirmations,
} from '../server/helper/helper-confirmations.js';
import { HelperWorkspace } from '../server/helper/helper-workspace.js';
import {
  executeHelperToolCalls,
  invokeHelperOperation,
} from '../server/helper/helper-turn-execution.js';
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
  const dir = mkdtempSync(join(tmpdir(), 'uimori-helper-core-'));
  directories.push(dir);
  const store = new Store(join(dir, 'app.sqlite'));
  stores.push(store);
  return store;
}

test('db_query authorizer allows live agent views and blocks secrets, DDL, writes, and load_extension', () => {
  const store = createStore();
  store.credentials.set('SECRET_KEY_REF', 'super-secret-value-never-readable');
  const bot = store.product.content(
    fixtureBotInput('Lighthouse Bot', 'A lonely beacon by the sea.')
  );

  const schema = executeDbQuery(store.path, {}) as { views: { name: string }[] };
  expect(schema.views.map((view) => view.name)).toEqual([
    'agent_resources',
    'agent_chats',
    'agent_messages',
    'agent_translations',
    'agent_outline',
    'agent_notes',
    'agent_bookmarks',
    'agent_world_state',
    'agent_variables',
    'agent_illustrations',
    'agent_themes',
    'agent_usage',
    'agent_helper_inputs',
  ]);

  const found = executeDbQuery(store.path, {
    sql: "SELECT id, title, json_extract(document, '$.card.description') AS desc FROM agent_resources WHERE id=?",
    params: [bot.id],
  }) as { rows: Record<string, unknown>[] };
  expect(found.rows).toEqual([
    { id: bot.id, title: 'Lighthouse Bot', desc: 'A lonely beacon by the sea.' },
  ]);

  const jsonEach = executeDbQuery(store.path, {
    sql: "SELECT r.id, e.key AS field, e.value AS val FROM agent_resources r, json_each(json_extract(r.document, '$.card')) e WHERE r.id=? AND e.key='description'",
    params: [bot.id],
  }) as { rows: Record<string, unknown>[] };
  expect(jsonEach.rows).toEqual([
    { id: bot.id, field: 'description', val: 'A lonely beacon by the sea.' },
  ]);

  const jsonTree = executeDbQuery(store.path, {
    sql: "SELECT t.fullkey, t.value FROM agent_resources r, json_tree(r.document) t WHERE r.id=? AND t.fullkey='$.card.name'",
    params: [bot.id],
  }) as { rows: Record<string, unknown>[] };
  expect(jsonTree.rows).toEqual([{ fullkey: '$.card.name', value: 'Lighthouse Bot' }]);

  // sqlite_master / PRAGMA return the schema view notice rather than raw sqlite metadata
  const master = executeDbQuery(store.path, {
    sql: 'SELECT name FROM sqlite_master',
  }) as { note?: string };
  expect(master.note).toContain('not queryable');

  // Sensitive tables, writes, and load_extension are strictly denied
  for (const blocked of [
    'SELECT * FROM app_metadata',
    'SELECT * FROM access_sessions',
    'SELECT * FROM push_subscriptions',
    'SELECT e.value FROM app_metadata m, json_each(m.value) e',
    "SELECT load_extension('evil')",
    'DELETE FROM chats',
    'SELECT 1; DROP TABLE chats',
  ]) {
    expect(() => executeDbQuery(store.path, { sql: blocked }), blocked).toThrow();
  }
});

test('helper bound continuation preserves verbatim prefix results across 8+ large read rounds without TOOL_RESULT_MISMATCH', () => {
  const store = createStore();
  const workspace = new HelperWorkspace(store);
  const scope = { kind: 'library' as const, workId: 'work-bound-8' };
  const conversation = workspace.open(scope);
  const snapshot = {
    scope,
    model: {
      id: 'm-anthropic-helper',
      title: 'Claude Helper',
      connectionId: 'c-anthropic-helper',
      modelId: 'claude-opus-5-5',
      connection: {
        id: 'c-anthropic-helper',
        title: 'Anthropic Helper',
        protocol: 'anthropic-messages-v1' as const,
        endpoint: 'https://api.anthropic.com/v1/messages',
        credentialRef: 'ANTHROPIC_KEY',
        enabled: true,
        revision: 1,
        catalog: [],
        catalogError: null,
      },
      maxOutputTokens: 4096,
      temperature: null,
      revision: 1,
      timeoutMs: 30_000,
    },
    history: [],
    limits: { helperCalls: 24, totalCalls: 48 },
    persona: 'default',
  };
  const task = workspace.enqueue(
    conversation.id,
    'req-bound-8-rounds',
    '큰 자료를 연속으로 읽어 분석해 줘',
    snapshot
  );

  const hugeBody = '장면 본문 테스트 '.repeat(600);
  const results: ToolEvent[] = [];
  let opaqueState: Json | undefined;
  let segmentControls: ReturnType<typeof buildHelperRequest>['input']['controls'] | undefined;
  let previousResultsJson: string[] = [];

  for (let round = 0; round < 8; round++) {
    const req = buildHelperRequest(
      store,
      workspace,
      task,
      [],
      '',
      results,
      opaqueState,
      [],
      [],
      0,
      round,
      task.request
    );
    if (round === 0) segmentControls = req.input.controls;
    else if (segmentControls !== undefined) req.input.controls = segmentControls;
    const currentResults = req.input.results as Json[];
    expect(currentResults).toHaveLength(results.length);
    for (let i = 0; i < previousResultsJson.length; i++) {
      expect(JSON.stringify(currentResults[i])).toBe(previousResultsJson[i]);
    }
    previousResultsJson = currentResults.map((item) => JSON.stringify(item));

    const encoded = encodeAnthropic(req);
    const decoder = new AnthropicDecoder(encoded.context);
    const callId = `toolu_round_${round}`;
    decoder.accept({
      type: 'message_start',
      message: {
        id: `msg_${round}`,
        type: 'message',
        role: 'assistant',
        model: 'claude-opus-5-5',
        content: [],
        stop_reason: null,
      },
    });
    decoder.accept({
      type: 'content_block_start',
      index: 0,
      content_block: {
        type: 'tool_use',
        id: callId,
        name: 'resource_read',
        input: { kind: 'content', id: `bot-${round}` },
      },
    });
    decoder.accept({ type: 'content_block_stop', index: 0 });
    decoder.accept({
      type: 'message_delta',
      delta: { stop_reason: 'tool_use', stop_sequence: null },
    });
    decoder.accept({ type: 'message_stop' });
    const decoded = decoder.finish();
    opaqueState = decoded.opaqueState;
    results.push({
      callId,
      name: 'resource_read',
      args: { kind: 'content', id: `bot-${round}` },
      result: { id: `bot-${round}`, revision: round + 1, text: hugeBody },
      denied: false,
    });
  }
});

test('unified agent tool registry generates portable Zod JSON Schemas and enforces strict validation', () => {
  expect(() => assertRegistryIntegrity(AGENT_TOOL_REGISTRY)).not.toThrow();
  expect(() => assertAgentToolSafety(AGENT_TOOL_SPECS)).not.toThrow();

  for (const spec of AGENT_TOOL_SPECS) {
    const schema = spec.definition.inputSchema as Record<string, unknown>;
    expect(schema.type, spec.name).toBe('object');
    expect(schema.additionalProperties, spec.name).toBe(false);
    expect(schema).not.toHaveProperty('oneOf');
    expect(schema).not.toHaveProperty('anyOf');
    expect(schema).not.toHaveProperty('allOf');
    expect(schema).not.toHaveProperty('$schema');
  }

  const resourceSave = findAgentTool('resource_save')!;
  expect(() => parseToolArgs(resourceSave.schema, { action: 'save', unknownKey: 1 })).toThrow(
    /Unrecognized key/u
  );
  expect(() =>
    parseToolArgs(resourceSave.schema, {
      action: 'organize',
      folderAction: 'update-folder',
      body: { expectedRevision: 1, category: 'bot', coverImageHash: null },
    })
  ).toThrow(/coverImageHash/u);
  expect(() => parseToolArgs(resourceSave.schema, {})).toThrow(/action/u);
  expect(parseToolArgs(findAgentTool('db_query')!.schema, undefined)).toEqual({});
});

test('helper receipt keys (taskId:operationId) replay idempotently and legacy confirmations remain readable', async () => {
  const store = createStore();
  const workspace = new HelperWorkspace(store);
  const chat = createFixtureChat(store, 'Receipt harbor');
  const otherChat = createFixtureChat(store, 'Target harbor');
  const conversation = workspace.open({ kind: 'chat', chatId: chat.id });
  const task = workspace.enqueue(conversation.id, 'req-1', 'Rename and inspect', {
    scope: { kind: 'chat', chatId: chat.id },
    model: {
      id: 'm1',
      title: 'Test Model',
      connectionId: 'c1',
      modelId: 'test-model',
      connection: {
        id: 'c1',
        title: 'Test Conn',
        protocol: 'openai-chat-v1',
        endpoint: 'https://example.test/v1',
        credentialRef: 'TEST_REF',
        enabled: true,
        revision: 1,
        catalog: [],
        catalogError: null,
      },
      maxOutputTokens: 1024,
      temperature: null,
      revision: 1,
      timeoutMs: 30_000,
    },
    history: [],
    persona: '',
    limits: { totalCalls: 8, helperCalls: 4 },
  });
  expect(workspace.start(task.id, 'test-owner')).toBe(true);
  const running = workspace.task(task.id);

  // Legacy dotted confirmation names remain classified and readable for persisted records
  expect(helperConfirmationTrait('resource.delete')).toBe('delete');
  expect(helperConfirmationTrait('model.delete')).toBe('delete');
  expect(helperConfirmationTrait('chat.delete')).toBe('delete');
  expect(helperConfirmationTrait('scene.request')).toBe('paid');
  expect(helperConfirmationTrait('illustration.generate')).toBe('paid');

  const legacyHeld = helperConfirmationGate(
    store,
    workspace,
    running,
    'chat.delete',
    { chatId: otherChat.id },
    `${task.id}:legacy-op`
  );
  expect(legacyHeld).toMatchObject({ code: 'CONFIRMATION_REQUIRED' });
  expect(readHelperConfirmations(store, task.id)).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        operation: 'chat.delete',
        reason: 'delete',
        grantable: true,
      }),
    ])
  );

  // Unified tool dispatch writes exact `${task.id}:${operationId}` receipt and replays idempotently
  const hooks = {
    signal: new AbortController().signal,
    authorize: (
      connection: Parameters<Parameters<typeof invokeHelperOperation>[0]['hooks']['authorize']>[0]
    ) => connection,
    onInput: () => {},
    onToolEvent: () => {},
    onAttemptStart: async () => 'att-1',
    onAttemptFinish: async () => {},
    resolveCredential: () => 'unused',
  };
  const renameArgs = {
    action: 'rename',
    title: 'Renamed harbor',
    expectedRevision: chat.titleRevision ?? 0,
  };
  const first = await invokeHelperOperation({
    store,
    workspace,
    options: { resolveCredential: () => 'unused' },
    task: running,
    name: 'chat_manage',
    args: renameArgs,
    hooks,
    operationId: 'op-rename-1',
    collectImage: () => {},
    readFit: () => true,
  });
  expect(first.denied).toBeUndefined();
  expect(store.chat(chat.id).title).toBe('Renamed harbor');

  const receiptRow = store.db
    .prepare('SELECT id, task_id FROM helper_operations WHERE id=?')
    .get(`${task.id}:op-rename-1`);
  expect(receiptRow).toEqual({ id: `${task.id}:op-rename-1`, task_id: task.id });

  // Replaying with the same operationId returns the persisted receipt without hitting REVISION_CONFLICT
  const replayed = await invokeHelperOperation({
    store,
    workspace,
    options: { resolveCredential: () => 'unused' },
    task: running,
    name: 'chat_manage',
    args: renameArgs,
    hooks,
    operationId: 'op-rename-1',
    collectImage: () => {},
    readFit: () => true,
  });
  expect(replayed.result).toEqual(first.result);

  // Unconfirmed chat_manage delete is held via helperConfirmationGate without mutating the chat
  const heldDelete = await invokeHelperOperation({
    store,
    workspace,
    options: { resolveCredential: () => 'unused' },
    task: running,
    name: 'chat_manage',
    args: { action: 'delete', chatId: otherChat.id },
    hooks,
    operationId: 'op-delete-1',
    collectImage: () => {},
    readFit: () => true,
  });
  expect(heldDelete).toMatchObject({
    denied: true,
    result: { code: 'CONFIRMATION_REQUIRED' },
  });
  expect(store.chat(otherChat.id).id).toBe(otherChat.id);
});

test('helperConfirmationTrait derives delete and paid gates directly from AGENT_TOOL_REGISTRY', () => {
  expect(
    helperConfirmationTrait('resource_save', { action: 'organize', folderAction: 'delete-folder' })
  ).toBeUndefined();
  expect(helperConfirmationTrait('resource_save', { action: 'delete' })).toBe('delete');
  expect(helperConfirmationTrait('illustration_manage', { action: 'cut_delete' })).toBe('delete');
  expect(helperConfirmationTrait('illustration_manage', { action: 'generate' })).toBe('paid');
  expect(helperConfirmationTrait('resource_read', {})).toBeUndefined();
});

test('sha256Hex matches Node crypto across ASCII, multi-block, Korean UTF-8, and emoji inputs', () => {
  const samples = [
    '',
    'abc',
    'a'.repeat(55),
    'a'.repeat(56),
    'a'.repeat(64),
    'a'.repeat(130),
    '우이모리 도우미 요청 키 결정적 해시 검증',
    '🕯️🌊✨ 한국어 + emoji + multi-byte UTF-8 boundary test 1234567890',
  ];
  for (const sample of samples) {
    expect(sha256Hex(sample)).toBe(createHash('sha256').update(sample, 'utf8').digest('hex'));
  }
});

test('buildDeterministicHelperRequestKey deduplicates identical retries while allowing later turns with same text', () => {
  const base = {
    conversationId: 'conv-1',
    historyAnchor: 'msg-10',
    request: '고쳐줘',
    mode: 'apply' as const,
    attachmentHashes: ['a'.repeat(64)],
  };
  const keyA = buildDeterministicHelperRequestKey(base);
  const keyB = buildDeterministicHelperRequestKey({ ...base });
  const keyNextTurn = buildDeterministicHelperRequestKey({ ...base, historyAnchor: 'msg-12' });
  const keyDifferentAttachments = buildDeterministicHelperRequestKey({
    ...base,
    attachmentHashes: ['b'.repeat(64)],
  });

  expect(keyA).toBe(keyB);
  expect(keyA.startsWith('hreq_')).toBe(true);
  expect(keyA.length).toBeLessThanOrEqual(100);
  expect(keyNextTurn).not.toBe(keyA);
  expect(keyDifferentAttachments).not.toBe(keyA);

  const store = createStore();
  const chat = createFixtureChat(store, 'Deterministic key dedup chat');
  const workspace = new HelperWorkspace(store);
  const conversation = workspace.open({ kind: 'chat', chatId: chat.id });
  const snapshot = {
    scope: { kind: 'chat' as const, chatId: chat.id },
    model: {
      id: 'm1',
      title: 'Test Model',
      connectionId: 'c1',
      modelId: 'test-model',
      connection: {
        id: 'c1',
        title: 'Test Conn',
        protocol: 'openai-chat-v1' as const,
        endpoint: 'https://example.test/v1',
        credentialRef: 'TEST_REF',
        enabled: true,
        revision: 1,
        catalog: [],
        catalogError: null,
      },
      maxOutputTokens: 1024,
      temperature: null,
      revision: 1,
      timeoutMs: 30_000,
    },
    history: [],
    persona: '',
    limits: { totalCalls: 8, helperCalls: 4 },
  };

  const first = workspace.enqueue(conversation.id, keyA, base.request, snapshot);
  const duplicate = workspace.enqueue(conversation.id, keyB, base.request, snapshot);
  expect(duplicate.id).toBe(first.id);

  const row = store.db
    .prepare('SELECT COUNT(*) AS count FROM helper_tasks WHERE conversation_id=?')
    .get(conversation.id) as { count: number };
  expect(row.count).toBe(1);
});

test('helperGenerationFromModel enables automatic prompt cache on OpenAI Responses and Anthropic when unset', () => {
  expect(
    helperGenerationFromModel(
      { modelId: 'gpt-5.6-sol', maxOutputTokens: 4096, temperature: null },
      'openai-responses-v1'
    ).cacheMode
  ).toBe('automatic');
  expect(
    helperGenerationFromModel(
      { modelId: 'gpt-5.6-sol', maxOutputTokens: 4096, temperature: null, cacheMode: 'disabled' },
      'openai-responses-v1'
    ).cacheMode
  ).toBe('disabled');
  expect(
    helperGenerationFromModel(
      { modelId: 'claude-fable-5-2', maxOutputTokens: 4096, temperature: null },
      'anthropic-messages-v1'
    ).cacheMode
  ).toBe('automatic');
  expect(
    helperGenerationFromModel(
      {
        modelId: 'claude-fable-5-2',
        maxOutputTokens: 4096,
        temperature: null,
        cacheMode: 'explicit',
      },
      'anthropic-messages-v1'
    ).cacheMode
  ).toBe('explicit');
});

test('parallel helper web_search calls strictly enforce limits.totalCalls', async () => {
  const store = createStore();
  store.credentials.set('VERTEX_KEY', 'test-vertex-token');
  const savedConn = store.product.connection({
    title: 'Vertex Helper Search',
    protocol: 'vertex-gemini-v1',
    endpoint:
      'https://aiplatform.googleapis.com/v1/projects/test-proj/locations/global/publishers/google/models',
    credentialRef: 'VERTEX_KEY',
    enabled: true,
  });
  const savedModel = store.product.model({
    title: 'Gemini Helper',
    connectionId: savedConn.id,
    modelId: 'gemini-4-carbon',
    inputTokenLimit: 272_000,
    maxOutputTokens: 8192,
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

  let httpCalls = 0;
  vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
    httpCalls++;
    await new Promise((resolve) => setTimeout(resolve, 25));
    const payload = {
      candidates: [
        {
          content: { role: 'model', parts: [{ text: `검색 결과 #${httpCalls}` }] },
          groundingMetadata: {
            webSearchQueries: ['test query'],
            groundingChunks: [{ web: { uri: 'https://example.com/doc', title: 'Example Doc' } }],
          },
          finishReason: 'STOP',
        },
      ],
      usageMetadata: { promptTokenCount: 50, candidatesTokenCount: 20 },
    };
    return new Response(`data: ${JSON.stringify(payload)}\n\n`, {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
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
  expect(workspace.taskState(running.id).usage.modelCalls).toBe(2);
  expect(events.filter((event) => !event.denied)).toHaveLength(2);
  expect(events.filter((event) => event.denied)[0]!.result).toMatchObject({
    error: 'MODEL_CALL_BUDGET_EXHAUSTED',
  });
});
