import { afterEach, expect, test } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { foldToolEvents } from '../core/helper-folding.js';
import type { ToolEvent } from '../core/types.js';
import { executeDbQuery } from '../server/db/db-query.js';
import {
  AGENT_TOOL_REGISTRY,
  AGENT_TOOL_SPECS,
  assertAgentToolSafety,
  assertRegistryIntegrity,
  findAgentTool,
  parseToolArgs,
} from '../server/helper/agent-tools.js';
import { helperConfirmationTrait } from '../server/helper/agent-tools.js';
import { evictStaleInTurnReads } from '../server/helper/helper-read-shrinking.js';
import {
  helperConfirmationGate,
  readHelperConfirmations,
} from '../server/helper/helper-confirmations.js';
import { HelperWorkspace } from '../server/helper/helper-workspace.js';
import { invokeHelperOperation } from '../server/helper/helper-turn-execution.js';
import { Store } from '../server/store.js';
import { createFixtureChat, fixtureBotInput } from './fixtures/chat.js';

const directories: string[] = [];
const stores: Store[] = [];

afterEach(() => {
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
    "SELECT load_extension('evil')",
    'DELETE FROM chats',
    'SELECT 1; DROP TABLE chats',
  ]) {
    expect(() => executeDbQuery(store.path, { sql: blocked }), blocked).toThrow();
  }
});

test('foldToolEvents folds older bulky reads while preserving recent reads and all mutations verbatim', () => {
  const big = 'x'.repeat(1_200);
  const events: ToolEvent[] = [
    {
      callId: 'r1',
      name: 'resource_read',
      args: { kind: 'content', id: 'bot-1' },
      result: { id: 'bot-1', revision: 3, text: big },
      denied: false,
    },
    {
      callId: 'w1',
      name: 'resource_patch',
      args: { kind: 'content', id: 'bot-1' },
      result: { id: 'bot-1', revision: 4, note: big },
      denied: false,
    },
    {
      callId: 'r2',
      name: 'db_query',
      args: { sql: 'SELECT 1' },
      result: { rows: [{ a: big }] },
      denied: false,
    },
    {
      callId: 'r3',
      name: 'guide_read',
      args: { name: 'CBS' },
      result: { text: big },
      denied: false,
    },
    {
      callId: 'r4',
      name: 'code_check',
      args: { action: 'diagnose' },
      result: { findings: [big] },
      denied: false,
    },
    {
      callId: 'r5',
      name: 'story_edit',
      args: { action: 'read' },
      result: { text: big },
      denied: false,
    },
    {
      callId: 'r6',
      name: 'resource_read',
      args: { id: 'bot-2' },
      result: { text: big },
      denied: false,
    },
  ];
  const isRead = (event: ToolEvent) => event.name !== 'resource_patch';
  const { events: folded, foldedCallIds } = foldToolEvents(events, isRead, 4);

  expect([...foldedCallIds]).toEqual(['r1', 'r2']);
  expect(folded[0]!.result).toMatchObject({
    folded: true,
    tool: 'resource_read',
    summary: { id: 'bot-1', revision: 3, textChars: 1_200 },
  });
  // Mutation receipt is NEVER folded even when older and large
  expect(folded[1]).toEqual(events[1]);
  expect(folded[2]!.result).toMatchObject({
    folded: true,
    tool: 'db_query',
    summary: { rowsCount: 1 },
  });
  // Latest 4 reads remain verbatim
  expect(folded[3]).toEqual(events[3]);
  expect(folded[4]).toEqual(events[4]);
  expect(folded[5]).toEqual(events[5]);
  expect(folded[6]).toEqual(events[6]);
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

test('evictStaleInTurnReads compacts large old read-only tool outputs while keeping recent rounds and writes verbatim', () => {
  expect(
    helperConfirmationTrait('resource_save', { action: 'organize', folderAction: 'delete-folder' })
  ).toBe('delete');
  expect(helperConfirmationTrait('illustration_manage', { action: 'generate' })).toBe('paid');
  expect(helperConfirmationTrait('resource_read', {})).toBeUndefined();

  const hugeBody = '장면 본문 테스트 '.repeat(600);
  const events = [
    {
      callId: 'c1',
      name: 'resource_read',
      args: { kind: 'content', id: 'bot-1' },
      result: { id: 'bot-1', revision: 4, text: hugeBody },
      denied: false,
    },
    {
      callId: 'c2',
      name: 'resource_save',
      args: { action: 'save', kind: 'content', id: 'bot-1' },
      result: { id: 'bot-1', revision: 5, text: hugeBody },
      denied: false,
    },
    ...Array.from({ length: 6 }, (_, i) => ({
      callId: `recent-${i}`,
      name: 'db_query',
      args: { sql: 'SELECT 1' },
      result: { rows: [{ body: hugeBody }] },
      denied: false,
    })),
  ];

  const compacted = evictStaleInTurnReads(events);
  // Old large read (>6 events back) is evicted with metadata preserved
  expect(compacted[0]!.result).toMatchObject({
    evictedRead: true,
    tool: 'resource_read',
    metadata: { id: 'bot-1', revision: 4 },
  });
  // Original input array is never mutated
  expect((events[0]!.result as { text: string }).text).toBe(hugeBody);
  // Old write event is never evicted
  expect(compacted[1]!.result).toEqual(events[1]!.result);
  // Last 6 events (recent rounds) remain verbatim
  for (let i = 2; i < compacted.length; i++) {
    expect(compacted[i]!.result).toEqual(events[i]!.result);
  }
});
