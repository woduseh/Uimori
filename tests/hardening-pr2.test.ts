import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { createApp, type App } from '../server/app.js';
import type { Content } from '../core/product.js';
import { executeDbQueryAsync } from '../server/db/db-query.js';
import { clearMcpAuditLog } from '../server/helper/mcp-audit.js';
import { saveChatGenerationDefaults } from '../server/chat/chat-generation-defaults.js';
import { saveAutoTranslationDefaults } from '../server/execution/auto-translation-defaults.js';
import {
  loreContextDefaults,
  updateLoreContextDefaults,
} from '../server/story/lore-context-defaults.js';
import { putImageBlob } from '../server/illustration/package-images.js';
import { createFixtureChat, fixtureBotInput } from './fixtures/chat.js';
import { completedSource } from './fixtures/story.js';

const host = 'story.example.test';
const origin = `https://${host}`;
const accessToken = 'synthetic-access-token-pr2-hardening-000';
const mcpToken = 'synthetic-mcp-token-pr2-hardening-000000';
const bearer = { host, authorization: `Bearer ${mcpToken}` };
const MODERN = '2026-07-28';
const meta = {
  'io.modelcontextprotocol/protocolVersion': MODERN,
  'io.modelcontextprotocol/clientCapabilities': {},
};

const apps: App[] = [];
const directories: string[] = [];

afterEach(async () => {
  clearMcpAuditLog();
  for (const app of apps.splice(0)) await app.close();
  for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function createTestApp(options: { withMcp?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'uimori-pr2-'));
  directories.push(dir);
  const created = await createApp({
    dbPath: join(dir, 'app.sqlite'),
    acp: { executable: join(dir, 'missing-agy') },
    buildId: 'synthetic-pr2',
    accessToken,
    publicOrigin: origin,
    ...(options.withMcp === false ? {} : { mcpToken }),
  });
  apps.push(created);
  return created;
}

let rpcId = 100;
function mcpPost(target: App, method: string, params: Record<string, unknown> = {}) {
  const name = params.name ?? params.uri;
  return target.inject({
    method: 'POST',
    url: '/api/mcp',
    headers: {
      ...bearer,
      'mcp-protocol-version': MODERN,
      'mcp-method': method,
      ...(typeof name === 'string' ? { 'mcp-name': name } : {}),
    },
    payload: { jsonrpc: '2.0', id: rpcId++, method, params: { ...params, _meta: meta } },
  });
}

async function mcpCall(target: App, name: string, args: Record<string, unknown>) {
  const response = await mcpPost(target, 'tools/call', { name, arguments: args });
  expect(response.statusCode, response.body).toBe(200);
  const result = response.json().result;
  return { isError: result.isError === true, value: JSON.parse(result.content[0].text) };
}

test('db_query blocks CTE view-shadowing, zeroblob/randomblob, oversized rows, and terminates runaway CTEs in worker', async () => {
  const target = await createTestApp();

  // CTE shadowing a read-only view name must be rejected
  const shadowView = await mcpCall(target, 'db_query', {
    sql: 'WITH agent_resources AS (SELECT 1 AS x) SELECT * FROM agent_resources',
  });
  expect(shadowView.isError).toBe(true);
  expect(shadowView.value.code).toBe('DATA_VIEW_SHADOW_FORBIDDEN');

  // Quoted CTE shadowing must also be rejected
  const quotedShadow = await mcpCall(target, 'db_query', {
    sql: 'WITH "agent_chats" AS (SELECT 1 AS x) SELECT * FROM "agent_chats"',
  });
  expect(quotedShadow.isError).toBe(true);
  expect(quotedShadow.value.code).toBe('DATA_VIEW_SHADOW_FORBIDDEN');

  // zeroblob / randomblob memory amplification blocked
  const zeroBlob = await mcpCall(target, 'db_query', {
    sql: 'SELECT length(zeroblob(10000000)) AS n',
  });
  expect(zeroBlob.isError).toBe(true);
  expect(zeroBlob.value.code).toBe('DATA_QUERY_FORBIDDEN');

  // Single oversized row rejected cleanly instead of returning massive text
  const hugeRow = await mcpCall(target, 'db_query', {
    sql: "SELECT replace(hex(zeroblob(10)), '0', 'a') AS s",
  });
  expect(hugeRow.isError).toBe(true);
  const hugeConcat = await mcpCall(target, 'db_query', {
    sql: "WITH RECURSIVE r(s) AS (SELECT 'aaaaaaaaaa' UNION ALL SELECT s || s FROM r WHERE length(s) < 160000) SELECT s AS a, s AS b, s AS c FROM r ORDER BY length(s) DESC LIMIT 1",
    maxCellChars: 200_000,
  });
  expect(hugeConcat.isError).toBe(true);
  expect(hugeConcat.value.code).toBe('DATA_ROW_TOO_LARGE');

  // Runaway infinite recursive CTE is killed by worker timeout without blocking event loop
  await expect(
    executeDbQueryAsync(
      target.store.path,
      {
        sql: 'WITH RECURSIVE spin(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM spin) SELECT count(*) FROM spin',
      },
      { timeoutMs: 250 }
    )
  ).rejects.toThrow('DATA_QUERY_TIMEOUT');
});

test('story_edit regex search executes in isolated worker and aborts catastrophic ReDoS cleanly', async () => {
  const target = await createTestApp();
  const chat = createFixtureChat(target.store, 'ReDoS Guard');
  const source = completedSource(target.store, chat.id, `${'a'.repeat(35)}!`);

  // Normal single-scene regex search works via worker
  const normal = await mcpCall(target, 'story_edit', {
    action: 'search',
    chatId: chat.id,
    sourceId: source.id,
    target: 'original',
    regex: true,
    patterns: ['a+!'],
  });
  expect(normal.isError, JSON.stringify(normal.value)).toBe(false);
  expect(normal.value.totalMatches).toBe(1);

  // Chat-wide regex search works via worker
  const chatWide = await mcpCall(target, 'story_edit', {
    action: 'search',
    chatId: chat.id,
    regex: true,
    patterns: ['a+!'],
  });
  expect(chatWide.isError, JSON.stringify(chatWide.value)).toBe(false);
  expect(chatWide.value.totalMatches).toBe(1);

  // Catastrophic backtracking regex times out cleanly in worker
  const redos = await mcpCall(target, 'story_edit', {
    action: 'search',
    chatId: chat.id,
    sourceId: source.id,
    target: 'original',
    regex: true,
    patterns: ['(a+)+$'],
  });
  expect(redos.isError).toBe(true);
  expect(redos.value.code).toBe('SCENE_REGEX_TIMEOUT');
}, 15_000);

test('MCP tools/list prunes mcp-blocked actions, emits annotations, and enforces JSON-RPC id & response rules', async () => {
  const target = await createTestApp();
  const listed = await mcpPost(target, 'tools/list');
  expect(listed.statusCode).toBe(200);
  const tools = listed.json().result.tools as Array<{
    name: string;
    title: string;
    inputSchema: { properties?: { action?: { enum?: string[] } } };
    annotations: {
      readOnlyHint: boolean;
      destructiveHint: boolean;
      idempotentHint: boolean;
      openWorldHint: boolean;
    };
  }>;

  const dbTool = tools.find((item) => item.name === 'db_query')!;
  expect(dbTool.annotations).toEqual({
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  });

  const chatTool = tools.find((item) => item.name === 'chat_manage')!;
  expect(chatTool.annotations.destructiveHint).toBe(true);
  expect(chatTool.inputSchema.properties?.action?.enum).not.toContain('send');
  expect(chatTool.inputSchema.properties?.action?.enum).not.toContain('regenerate');

  const settingsTool = tools.find((item) => item.name === 'settings_manage')!;
  expect(settingsTool.inputSchema.properties?.action?.enum).not.toContain('vertex_compare');

  const illusTool = tools.find((item) => item.name === 'illustration_manage')!;
  expect(illusTool.inputSchema.properties?.action?.enum).toContain('generate');
  expect(illusTool.inputSchema.properties?.action?.enum).toContain('cut_redraw');

  // Client JSON-RPC response returns 202 Accepted
  const clientReply = await target.inject({
    method: 'POST',
    url: '/api/mcp',
    headers: bearer,
    payload: { jsonrpc: '2.0', id: 1, result: {} },
  });
  expect(clientReply.statusCode).toBe(202);

  // Null id is rejected with -32600
  const nullId = await target.inject({
    method: 'POST',
    url: '/api/mcp',
    headers: bearer,
    payload: { jsonrpc: '2.0', id: null, method: 'tools/list', params: {} },
  });
  expect(nullId.statusCode).toBe(400);
  expect(nullId.json().error.code).toBe(-32600);

  // Fractional number id is rejected with -32600
  const floatId = await target.inject({
    method: 'POST',
    url: '/api/mcp',
    headers: bearer,
    payload: { jsonrpc: '2.0', id: 1.5, method: 'tools/list', params: {} },
  });
  expect(floatId.statusCode).toBe(400);
  expect(floatId.json().error.code).toBe(-32600);
});

test('resource_save rejects dropping stored assets, and CAS checks guard guide_cards_write and summary_edit', async () => {
  const target = await createTestApp();
  const botInput = fixtureBotInput('Asset Bot', 'Hello');
  const storedBlob = putImageBlob(target.store.product, {
    mime: 'image/png',
    base64:
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  });
  botInput.package.images = [
    {
      id: 'img-1',
      title: 'Portrait',
      description: 'Test portrait',
      blobHash: storedBlob.hash,
      mime: 'image/png',
      allowedUse: 'both',
    },
  ];
  const bot = target.store.product.content(botInput) as Content;

  // Overwriting existing content while dropping stored package.images is rejected
  const dropAssets = await mcpCall(target, 'resource_save', {
    action: 'save',
    kind: 'content',
    id: bot.id,
    expectedRevision: bot.revision,
    model: {
      kind: 'bot',
      title: 'Asset Bot Updated',
      description: '',
      text: 'Updated',
      loading: 'active',
      relatedIds: [],
    },
  });
  expect(dropAssets.isError).toBe(true);
  expect(dropAssets.value.code).toBe('RESOURCE_SAVE_WOULD_DROP_ASSETS');

  // notes_write expectedRevision and expectedHeadRevision CAS checks
  const chat = createFixtureChat(target.store, 'CAS Chat');
  completedSource(target.store, chat.id, 'Scene 1');
  const note1 = await mcpCall(target, 'context_notes', {
    action: 'notes_write',
    chatId: chat.id,
    expectedRevision: 0,
    text: 'Navigator note',
  });
  expect(note1.isError, JSON.stringify(note1.value)).toBe(false);
  expect(note1.value.revision).toBe(1);

  const staleNote = await mcpCall(target, 'context_notes', {
    action: 'notes_write',
    chatId: chat.id,
    expectedRevision: 0,
    text: 'Conflict note',
  });
  expect(staleNote.isError).toBe(true);
  expect(staleNote.value.code).toBe('REVISION_CONFLICT');

  const staleHeadNote = await mcpCall(target, 'context_notes', {
    action: 'notes_write',
    chatId: chat.id,
    expectedRevision: 1,
    expectedHeadRevision: 'nonexistent-stale-head',
    text: 'Updated note',
  });
  expect(staleHeadNote.isError).toBe(true);
  expect(staleHeadNote.value.code).toBe('REVISION_CONFLICT');

  const wrapped = (guards: object, nested: object = {}) =>
    mcpCall(target, 'context_notes', {
      action: 'notes_write',
      chatId: chat.id,
      ...guards,
      body: { text: 'Wrapped note', ...nested },
    });
  const head = target.store.chat(chat.id).headRevision;
  for (const guards of [{ expectedRevision: 0 }, { expectedHeadRevision: null }]) {
    expect(await wrapped(guards)).toMatchObject({
      isError: true,
      value: { code: 'REVISION_CONFLICT' },
    });
    expect(await wrapped({}, guards)).toMatchObject({
      isError: true,
      value: { code: 'REVISION_CONFLICT' },
    });
    expect(
      await wrapped(guards, { expectedRevision: 1, expectedHeadRevision: head })
    ).toMatchObject({
      isError: true,
      value: { code: 'INVALID_ARGUMENTS' },
    });
  }
  const matching = { expectedRevision: 1, expectedHeadRevision: head };
  expect(await wrapped(matching, matching)).toMatchObject({
    isError: false,
    value: { revision: 2 },
  });
});

test('GET /api/mcp-status exposes enabled status and audit log, and settings/models mutations emit live invalidations', async () => {
  const target = await createTestApp();
  const invalidations: string[] = [];
  target.store.observeInvalidations((name) => invalidations.push(name));

  // Authenticate browser session
  const login = await target.inject({
    method: 'POST',
    url: '/api/session',
    headers: { host, origin },
    payload: { token: accessToken },
  });
  const cookie = String(login.headers['set-cookie']).split(';')[0]!;

  // Trigger an MCP call and verify audit entry appears in /api/mcp-status
  await mcpCall(target, 'db_query', { sql: 'SELECT 1 AS ok' });
  const statusRes = await target.inject({
    method: 'GET',
    url: '/api/mcp-status',
    headers: { host, origin, cookie },
  });
  expect(statusRes.statusCode).toBe(200);
  const statusBody = statusRes.json() as {
    enabled: boolean;
    endpoint: string;
    recentCalls: Array<{ tool: string; ok: boolean; readOnly: boolean }>;
  };
  expect(statusBody.enabled).toBe(true);
  expect(statusBody.endpoint).toBe('/api/mcp');
  expect(statusBody.recentCalls[0]).toMatchObject({
    tool: 'db_query',
    ok: true,
    readOnly: true,
  });

  // Verify settings and model invalidation signals fire
  saveChatGenerationDefaults(target.store, {
    expectedRevision: 0,
    maxCalls: 6,
    storyUi: false,
    storyUiStyle: 'modern',
    autoRefusalRetryEnabled: false,
    autoRefusalMaxRetries: 2,
  });
  saveAutoTranslationDefaults(target.store, {
    expectedRevision: 0,
    autoTranslate: false,
    translationLanguage: 'ko',
  });
  const { revision: loreRev, ...lorePolicy } = loreContextDefaults(target.store);
  updateLoreContextDefaults(target.store, { ...lorePolicy, expectedRevision: loreRev });
  expect(invalidations.filter((name) => name === 'settings').length).toBeGreaterThanOrEqual(3);
});
