import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { helperGenerationFromModel } from '../core/model-capabilities.js';
import { sha256Hex } from '../core/sha256.js';
import { evaluateAcpPermission } from '../server/acp/permission-gate.js';
import { executeDbQuery } from '../server/db/db-query.js';
import { updateAgentPermissions } from '../server/helper/agent-permissions.js';
import { assertAgentToolSafety, assertRegistryIntegrity } from '../server/helper/agent-tools.js';
import { Store } from '../server/store.js';
import { fixtureBotInput } from './fixtures/chat.js';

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
    'agent_notes',
    'agent_bookmarks',
    'agent_variables',
    'agent_illustrations',
    'agent_themes',
    'agent_usage',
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

  const master = executeDbQuery(store.path, {
    sql: 'SELECT name FROM sqlite_master',
  }) as { note?: string };
  expect(master.note).toContain('not queryable');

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

test('AGENT_TOOL_REGISTRY passes integrity and safety assertions and aligns with ACP permission gate', () => {
  expect(() => assertRegistryIntegrity()).not.toThrow();
  expect(() => assertAgentToolSafety()).not.toThrow();

  const store = createStore();
  updateAgentPermissions(store, { helperConfirmPaidGeneration: true });

  expect(
    evaluateAcpPermission(store, {
      toolCall: {
        name: 'mcp_uimori_resource_save',
        rawInput: { action: 'organize', folderAction: 'delete-folder' },
      },
    }).outcome
  ).toBe('allow');
  expect(
    evaluateAcpPermission(store, {
      toolCall: { name: 'mcp_uimori_resource_save', rawInput: { action: 'delete' } },
    })
  ).toMatchObject({ outcome: 'ask', risk: 'delete' });
  expect(
    evaluateAcpPermission(store, {
      toolCall: { name: 'mcp_uimori_illustration_manage', rawInput: { action: 'cut_delete' } },
    })
  ).toMatchObject({ outcome: 'ask', risk: 'delete' });
  expect(
    evaluateAcpPermission(store, {
      toolCall: { name: 'mcp_uimori_illustration_manage', rawInput: { action: 'generate' } },
    })
  ).toMatchObject({ outcome: 'ask', risk: 'paid' });
  expect(
    evaluateAcpPermission(store, {
      toolCall: { name: 'mcp_uimori_resource_read', rawInput: {} },
    }).outcome
  ).toBe('allow');
  expect(
    evaluateAcpPermission(store, {
      toolCall: { name: 'run_command', rawInput: { command: 'rm -rf /' } },
    }).outcome
  ).toBe('deny');
  expect(
    evaluateAcpPermission(store, {
      toolCall: { name: 'search_web', rawInput: { query: 'test' } },
    }).outcome
  ).toBe('allow');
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
