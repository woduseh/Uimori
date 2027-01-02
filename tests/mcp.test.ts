import { afterEach, expect, test, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp, type App } from '../server/app.js';
import { deleteChat } from '../server/chat/chat-deletion.js';
import { deleteLibraryItem } from '../server/library/library-deletion.js';
import { setMaintenance } from '../server/db/maintenance.js';
import {
  MCP_DELETE_SETTING,
  MCP_READ_TOKEN_BUDGET,
  MCP_SETTINGS_MENU,
} from '../server/helper/mcp-tools.js';
import { AGENT_TOOL_SPECS, assertAgentToolSafety } from '../server/helper/agent-tools.js';
import { patchHelperResource } from '../server/helper/helper-resource-editing.js';
import { mcpToken as checkedMcpToken } from '../server/network-policy.js';
import { agentPermissions, updateAgentPermissions } from '../server/helper/agent-permissions.js';
import type {
  Content,
  ModelPreset,
  PromptPreset,
  SavedPromptCombination,
} from '../core/product.js';
import { repairPromptCombinationValues } from '../core/prompt-combinations.js';
import { createDefaultRisuPrompt } from '../core/prompt-defaults.js';
import { applyWorkspacePromptPreset, promptWorkspace } from '../server/library/prompt-workspace.js';
import { countTextTokens } from '../core/text-tokens.js';
import { createFixtureChat, fixtureBotInput, injectWithFixtureBot } from './fixtures/chat.js';
import { fixtureIllustrationPreset } from './fixtures/illustration.js';
import { completedSource } from './fixtures/story.js';
import { updateTestProfile } from './fixtures/model-workspace.js';

const host = 'story.example.test';
const origin = `https://${host}`;
const accessToken = 'synthetic-access-token-for-mcp-tests-0000';
const mcpToken = 'synthetic-mcp-token-for-mcp-tests-00000000';
const bearer = { host, authorization: `Bearer ${mcpToken}` };
const MODERN = '2026-07-28';
const meta = {
  'io.modelcontextprotocol/protocolVersion': MODERN,
  'io.modelcontextprotocol/clientCapabilities': {},
};

const apps: App[] = [];
const directories: string[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.close();
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

async function app(options: { mcpToken?: string; selfHost?: boolean } = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'uimori-mcp-'));
  directories.push(directory);
  const created = await createApp({
    dbPath: join(directory, 'app.sqlite'),
    acp: { executable: join(directory, 'missing-agy') },
    buildId: 'synthetic-mcp',
    ...(options.selfHost === false ? { testMode: true } : { accessToken, publicOrigin: origin }),
    ...(options.mcpToken === undefined ? {} : { mcpToken: options.mcpToken }),
  });
  apps.push(created);
  return created;
}

let nextId = 1;
function post(
  target: App,
  method: string,
  params: Record<string, unknown> = {},
  headers: Record<string, string> = bearer
) {
  return target.inject({
    method: 'POST',
    url: '/api/mcp',
    headers,
    payload: { jsonrpc: '2.0', id: nextId++, method, params },
  });
}
function modern(
  target: App,
  method: string,
  params: Record<string, unknown> = {},
  requestHost = host
) {
  const name = params.name ?? params.uri;
  return post(
    target,
    method,
    { ...params, _meta: meta },
    {
      ...bearer,
      host: requestHost,
      'mcp-protocol-version': MODERN,
      'mcp-method': method,
      ...(typeof name === 'string' ? { 'mcp-name': name } : {}),
    }
  );
}
async function call(target: App, name: string, args: Record<string, unknown>, requestHost = host) {
  const response = await modern(target, 'tools/call', { name, arguments: args }, requestHost);
  expect(response.statusCode, response.body).toBe(200);
  const result = response.json().result;
  return { isError: result.isError === true, value: JSON.parse(result.content[0].text) };
}

test('only the dedicated bearer token opens the MCP endpoint, and it opens nothing else', async () => {
  const local = await app({ selfHost: false });
  expect((await post(local, 'tools/list', {}, { host: '127.0.0.1' })).statusCode).toBe(404);

  const target = await app({ mcpToken });
  expect(() => checkedMcpToken('가'.repeat(32))).toThrow();
  expect((await post(target, 'tools/list', {}, { host })).statusCode).toBe(401);
  const login = await target.inject({
    method: 'POST',
    url: '/api/session',
    headers: { host, origin },
    payload: { token: accessToken },
  });
  const cookie = String(login.headers['set-cookie']).split(';')[0]!;
  expect((await post(target, 'tools/list', {}, { host, origin, cookie })).statusCode).toBe(401);
  expect((await post(target, 'tools/list', {}, { host, cookie })).statusCode).toBe(403);
  expect(
    (await post(target, 'tools/list', {}, { ...bearer, origin: 'https://elsewhere.example' }))
      .statusCode
  ).toBe(403);
  const listed = await post(target, 'tools/list');
  expect(listed.statusCode).toBe(200);
  expect(listed.headers['cache-control']).toBe('no-store');
  expect((await post(target, 'tools/list', {}, { ...bearer, origin })).statusCode).toBe(200);
  expect(
    (await target.inject({ method: 'GET', url: '/api/library', headers: bearer })).statusCode
  ).toBe(401);
  expect(
    (await target.inject({ method: 'GET', url: '/api/mcp', headers: bearer })).statusCode
  ).toBe(405);

  for (let attempt = 0; attempt < 10; attempt++)
    expect(
      (await post(target, 'tools/list', {}, { host, authorization: 'Bearer wrong-token' }))
        .statusCode
    ).toBe(401);
  expect((await post(target, 'tools/list')).statusCode).toBe(429);
  expect(
    (
      await target.inject({
        method: 'POST',
        url: '/api/session',
        headers: { host, origin },
        payload: { token: accessToken },
      })
    ).statusCode
  ).toBe(429);
});

test('a successful MCP call does not reset the browser login failure count', async () => {
  const target = await app({ mcpToken });
  const login = (token: string) =>
    target.inject({
      method: 'POST',
      url: '/api/session',
      headers: { host, origin },
      payload: { token },
    });
  for (let attempt = 0; attempt < 9; attempt++)
    expect((await login('wrong-access-token')).statusCode).toBe(401);
  expect((await post(target, 'tools/list')).statusCode).toBe(200);
  expect((await login('wrong-access-token')).statusCode).toBe(401);
  expect((await login(accessToken)).statusCode).toBe(429);
});

test('a client edits a saved card through unified MCP tools without creating helper tasks', async () => {
  const target = await app({ mcpToken });
  const bot = target.store.product.content(
    fixtureBotInput('Harbor keeper', 'The keeper says {{getvar::mood}} at the lighthouse.')
  ) as Content;

  const legacy = await post(target, 'initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'test', version: '1' },
  });
  expect(legacy.json().result).toMatchObject({
    protocolVersion: '2025-06-18',
    serverInfo: { name: 'uimori' },
  });
  expect(
    (
      await target.inject({
        method: 'POST',
        url: '/api/mcp',
        headers: bearer,
        payload: { jsonrpc: '2.0', method: 'notifications/initialized' },
      })
    ).statusCode
  ).toBe(202);

  const tools = (await post(target, 'tools/list')).json().result.tools;
  expect(tools.map((tool: { name: string }) => tool.name)).toEqual([
    'db_query',
    'resource_read',
    'resource_patch',
    'resource_save',
    'entity_manage',
    'code_check',
    'chat_manage',
    'story_edit',
    'context_notes',
    'illustration_manage',
    'settings_manage',
    'guide_read',
    'task_control',
  ]);

  const read = await call(target, 'resource_read', {
    kind: 'content',
    id: bot.id,
    path: '/package/nativeRisu/card/description',
  });
  expect(read.isError).toBe(false);
  expect(JSON.stringify(read.value)).toContain('at the lighthouse');
  const revision = read.value.revision as number;

  const diagnosed = await call(target, 'code_check', {
    action: 'diagnose',
    kind: 'content',
    id: bot.id,
  });
  expect(diagnosed.isError).toBe(false);

  const changes = [
    {
      op: 'replaceText',
      path: '/package/nativeRisu/card/description',
      oldText: 'at the lighthouse',
      newText: 'at the harbor light',
    },
  ];
  const changed = vi.spyOn(target.store, 'changed');
  const patched = await call(target, 'resource_patch', {
    kind: 'content',
    id: bot.id,
    expectedRevision: revision,
    changes,
  });
  expect(patched.isError, JSON.stringify(patched.value)).toBe(false);
  expect(changed).toHaveBeenCalledWith(null);
  expect(
    (
      target.store.product.available(
        'content',
        bot.id
      ) as import('../core/product.js').LegacyRisuContent
    ).package.nativeRisu
  ).toMatchObject({
    card: { description: 'The keeper says {{getvar::mood}} at the harbor light.' },
  });

  const stale = await call(target, 'resource_patch', {
    kind: 'content',
    id: bot.id,
    expectedRevision: revision,
    changes,
  });
  expect(stale).toMatchObject({ isError: true, value: { code: 'REVISION_CONFLICT' } });

  const unsupported = await post(
    target,
    'tools/call',
    {
      name: 'resource_patch',
      arguments: { kind: 'content', id: bot.id, expectedRevision: revision + 1, changes },
    },
    { ...bearer, 'mcp-protocol-version': '2099-01-01' }
  );
  expect(unsupported.statusCode).toBe(400);
  expect((target.store.product.available('content', bot.id) as Content).revision).toBe(
    revision + 1
  );

  const unknown = await call(target, 'resource_read', { kind: 'content', id: bot.id, extra: 1 });
  expect(unknown).toMatchObject({ isError: true, value: { code: 'INVALID_ARGUMENTS' } });

  for (const source of ['editor', 'selection']) {
    const liveScope = await call(target, 'resource_read', { source });
    expect(liveScope).toMatchObject({
      isError: true,
      value: { code: 'DATA_SCOPE_INVALID', retryMode: 'correct_arguments' },
    });
  }

  const undone = await call(target, 'resource_save', {
    action: 'undo',
    kind: 'content',
    id: bot.id,
    expectedRevision: revision + 1,
  });
  expect(undone.isError, JSON.stringify(undone.value)).toBe(false);
  expect(
    (
      target.store.product.available(
        'content',
        bot.id
      ) as import('../core/product.js').LegacyRisuContent
    ).package.nativeRisu
  ).toMatchObject({ card: { description: 'The keeper says {{getvar::mood}} at the lighthouse.' } });

  const queried = await call(target, 'db_query', {
    sql: 'SELECT id, title FROM agent_resources WHERE id=?',
    params: [bot.id],
  });
  expect(queried.isError, JSON.stringify(queried.value)).toBe(false);
  expect(JSON.stringify(queried.value)).toContain('Harbor keeper');

  expect(target.store.db.prepare('SELECT count(*) AS n FROM acp_sessions').get()!.n).toBe(0);
});

test('MCP explains a failed run and refuses paid generation or control actions', async () => {
  const target = await app({ mcpToken });
  const store = target.store;
  const connection = store.product.connection({
    title: 'Direct provider',
    protocol: 'openai-chat-v1',
    endpoint: 'https://private-endpoint.example/v1',
    credentialRef: 'PRIVATE_KEY_REF',
    enabled: true,
  });
  const model = store.product.model({
    title: 'Storm writer',
    connectionId: connection.id,
    modelId: 'storm-writer-1',
    maxOutputTokens: 1024,
    temperature: null,
  }) as ModelPreset;
  const chat = createFixtureChat(store, 'Harbor night');
  const profile = {
    ...store.profiles.snapshot(chat.id),
    models: { main: store.product.modelSnapshot(model.id) },
  };
  const request = 'Write the storm over the harbor.';
  const { run } = store.createRun(
    chat.id,
    {
      request,
      expectedRevision: chat.headRevision,
      expectedSettingsRevision: chat.settingsRevision,
      idempotencyKey: 'mcp-failed-run',
    },
    (current) => ({
      chatId: chat.id,
      parentRevision: current.headRevision,
      settingsRevision: current.settingsRevision,
      settings: current.settings,
      request,
      history: store.history(current.headRevision),
      resources: store.profiles.resources(chat.id, profile),
      profile,
    })
  );
  store.startRun(run.id);
  const wire = {
    connectionId: connection.id,
    role: 'main' as const,
    protocol: 'openai-chat-v1' as const,
    method: 'POST' as const,
    url: 'https://provider.invalid',
    headers: {},
    body: {},
    bodySha256: 'synthetic',
    stablePrefixSha256: 'synthetic',
  };
  store.attempts.start(
    chat.id,
    run.id,
    null,
    { ...wire, modelId: model.modelId },
    { kind: 'writing' }
  );
  store.attempts.start(
    chat.id,
    run.id,
    null,
    { ...wire, modelId: 'refusal-judge-1' },
    { kind: 'judgment' }
  );
  store.finishRun(run.id, 'failed', 'PROVIDER_FAILED');

  const listed = await call(target, 'task_control', { action: 'list', status: 'failed' });
  expect(listed.value.tasks).toContainEqual(expect.objectContaining({ kind: 'run', id: run.id }));
  const inspected = await call(target, 'task_control', {
    action: 'inspect',
    kind: 'run',
    id: run.id,
  });
  expect(inspected).toMatchObject({
    isError: false,
    value: {
      status: 'failed',
      error: 'PROVIDER_FAILED',
      request: { text: request, totalChars: request.length, truncated: false },
      model: {
        title: 'Storm writer',
        providerModelId: 'storm-writer-1',
        protocol: 'openai-chat-v1',
        executionMode: 'realtime',
      },
    },
  });
  expect(JSON.stringify(inspected.value)).not.toMatch(/PRIVATE_KEY_REF|private-endpoint/u);

  const runsBefore = store.db.prepare('SELECT count(*) AS n FROM runs').get()!.n;
  const paidRefused: [string, Record<string, unknown>][] = [
    ['task_control', { action: 'scene_request', chatId: chat.id, request: 'Again.' }],
    ['task_control', { action: 'scene_translate', chatId: chat.id, sourceId: 'any' }],
    ['task_control', { action: 'retry', kind: 'run', id: run.id }],
    ['illustration_manage', { action: 'generate', chatId: chat.id }],
  ];
  for (const [name, args] of paidRefused) {
    const result = await call(target, name, args);
    expect(result, `${name}:${String(args.action)}`).toMatchObject({
      isError: true,
      value: { code: 'MCP_PAID_GENERATION_DISABLED', retryMode: 'never', outcome: 'unchanged' },
    });
  }
  const unavailable = await call(target, 'settings_manage', {
    action: 'presentation_save',
    kind: 'font',
    title: 'Remote Font',
    url: 'https://example.invalid/font.woff2',
  });
  expect(unavailable).toMatchObject({
    isError: true,
    value: { code: 'MCP_OPERATION_UNAVAILABLE', retryMode: 'never' },
  });
  expect(store.db.prepare('SELECT count(*) AS n FROM runs').get()!.n).toBe(runsBefore);

  const index = await call(target, 'chat_manage', { action: 'read', chatId: chat.id });
  expect(index).toMatchObject({ isError: false, value: { chat: { id: chat.id } } });

  expect(store.db.prepare('SELECT count(*) AS n FROM acp_sessions').get()!.n).toBe(0);
});

test('mcpAllowDelete stays on when the other switch is saved, re-locks immediately when off, and never opens paid operations', async () => {
  const target = await app({ mcpToken });
  const store = target.store;
  const allow = (mcpAllowDelete: boolean) =>
    updateAgentPermissions(store, { mcpAllowDelete }).mcpAllowDelete;
  const chat = createFixtureChat(store, 'Toggle target');

  expect(agentPermissions(store.db).mcpAllowDelete).toBe(false);
  expect(agentPermissions(store.db).mcpAllowPaidGeneration).toBe(false);
  expect(allow(true)).toBe(true);
  expect(updateAgentPermissions(store, { helperConfirmPaidGeneration: true })).toEqual({
    helperConfirmPaidGeneration: true,
    mcpAllowDelete: true,
    mcpAllowPaidGeneration: false,
  });
  expect(
    await call(target, 'task_control', {
      action: 'scene_request',
      chatId: chat.id,
      request: 'Again.',
    })
  ).toMatchObject({
    isError: true,
    value: { code: 'MCP_PAID_GENERATION_DISABLED', retryMode: 'never', outcome: 'unchanged' },
  });
  expect(allow(false)).toBe(false);
  expect(await call(target, 'chat_manage', { action: 'delete', chatId: chat.id })).toMatchObject({
    isError: true,
    value: { code: 'MCP_DELETE_DISABLED', retryMode: 'never', outcome: 'unchanged' },
  });
  expect(store.chat(chat.id).id).toBe(chat.id);
});

test('structural safety guard rejects unguarded delete or unblocked paid actions on MCP', () => {
  expect(() => assertAgentToolSafety(AGENT_TOOL_SPECS)).not.toThrow();
  expect(() =>
    assertAgentToolSafety([
      {
        name: 'bad_delete_tool',
        mcpExposed: true,
        readOnly: false,
        actions: ['read', 'delete'],
        definition: { name: 'bad_delete_tool', description: '', inputSchema: { type: 'object' } },
      },
    ])
  ).toThrow(/MCP delete action must be guarded under deletes: bad_delete_tool\.delete/u);
  expect(() =>
    assertAgentToolSafety([
      {
        name: 'bad_paid_tool',
        mcpExposed: true,
        readOnly: false,
        actions: ['scene_request'],
        definition: { name: 'bad_paid_tool', description: '', inputSchema: { type: 'object' } },
      },
    ])
  ).toThrow(/MCP paid action must be guarded under paid: bad_paid_tool\.scene_request/u);
});

test('the refusal names the delete setting and its menu', () => {
  expect(MCP_DELETE_SETTING).toBeTruthy();
  expect(MCP_SETTINGS_MENU).toBeTruthy();
});

test('MCP edits use the latest version unless an explicit resource, graph or settings guard conflicts', async () => {
  const target = await app({ mcpToken });
  const { store } = target;
  const bot = store.product.content(fixtureBotInput('Harbor'));
  const chat = store.createChat('Harbor', { botId: bot.id });
  const stale = { isError: true, value: { code: 'REVISION_CONFLICT' } };
  const patch = {
    kind: 'content',
    id: bot.id,
    changes: [{ op: 'set', path: '/description', value: 'New harbor' }],
  };
  expect(await call(target, 'resource_patch', patch)).toMatchObject({ isError: false });
  expect(
    await call(target, 'resource_patch', { ...patch, expectedRevision: bot.revision })
  ).toMatchObject(stale);

  const entity = {
    action: 'entity_upsert',
    contentId: bot.id,
    kind: 'character',
    name: 'Mira',
    slug: 'mira',
  };
  const saved = await call(target, 'entity_manage', entity);
  expect(saved).toMatchObject({ isError: false, value: { contentRevision: bot.revision + 2 } });
  const update = {
    action: 'entity_upsert',
    contentId: bot.id,
    entityId: saved.value.entity.id,
    name: 'Ada',
  };
  expect(
    await call(target, 'entity_manage', { ...update, expectedRevision: bot.revision })
  ).toMatchObject(stale);
  expect(
    await call(target, 'entity_manage', {
      ...update,
      expectedRevision: saved.value.contentRevision,
    })
  ).toMatchObject({
    isError: false,
    value: { entity: { name: 'Ada' } },
  });
  const secret = {
    action: 'epistemic_upsert',
    contentId: bot.id,
    title: 'Fog',
    truthMd: 'The bell is silent.',
  };
  expect(
    await call(target, 'entity_manage', {
      ...secret,
      expectedRevision: saved.value.contentRevision,
    })
  ).toMatchObject(stale);
  expect(await call(target, 'entity_manage', secret)).toMatchObject({ isError: false });
  const previous = store.product.stored('content', bot.id).revision;
  const undo = { action: 'undo', kind: 'content', id: bot.id };
  expect(await call(target, 'resource_save', undo)).toMatchObject({ isError: false });
  expect(
    await call(target, 'resource_save', { ...undo, expectedRevision: previous })
  ).toMatchObject(stale);

  for (const [tool, args] of [
    [
      'resource_save',
      {
        action: 'organize',
        folderAction: 'create-folder',
        body: { category: 'bot', title: 'Ships' },
      },
    ],
    [
      'resource_save',
      {
        action: 'organize',
        folderAction: 'create-folder',
        body: { category: 'illustration-preset', title: 'Watercolor' },
      },
    ],
    [
      'chat_manage',
      { action: 'organize', organizeAction: 'set-default-persona', botId: bot.id, persona: 'none' },
    ],
    ['chat_manage', { action: 'profile_update', chatId: chat.id, authorNote: 'Keep watch' }],
    ['context_notes', { action: 'variables_update', chatId: chat.id, set: { weather: 'fog' } }],
    [
      'settings_manage',
      { action: 'theme_select', scope: 'global', dimension: 'theme', themeId: null },
    ],
    ['settings_manage', { action: 'update', chatId: chat.id, setting: 'chat.maxCalls', value: 3 }],
  ] as const) {
    expect(await call(target, tool, args), JSON.stringify(args)).toMatchObject({ isError: false });
    expect(
      await call(target, tool, { ...args, expectedRevision: 0 }),
      JSON.stringify(args)
    ).toMatchObject(stale);
  }
  expect(store.libraryOrganization.snapshot().folders).toHaveLength(1);
});

test('MCP checks mixed optional settings guards against the start of the batch', async () => {
  const target = await app({ mcpToken });
  const chat = createFixtureChat(target.store, 'Mixed revisions');
  const edit = (value: number) =>
    call(target, 'settings_manage', {
      action: 'update',
      chatId: chat.id,
      updates: [
        { setting: 'chat.maxCalls', value },
        { setting: 'chat.storyUi', value: true, expectedRevision: chat.settingsRevision },
      ],
    });
  expect(await edit(4)).toMatchObject({ isError: false });
  const saved = target.store.chat(chat.id);
  expect(saved.settings).toMatchObject({ maxCalls: 4, storyUi: true });
  expect(await edit(2)).toMatchObject({ isError: true, value: { code: 'REVISION_CONFLICT' } });
  expect(target.store.chat(chat.id)).toEqual(saved);
});

test('MCP saves answer a stale or deleted target with REVISION_CONFLICT before other checks', async () => {
  const target = await app({ mcpToken });
  const store = target.store;
  const bot = store.product.content(fixtureBotInput('Lantern card')) as Content;
  const stale = await call(target, 'resource_save', {
    action: 'image_metadata',
    contentId: bot.id,
    imageId: 'no-such-image',
    expectedRevision: bot.revision + 1,
    title: 'Lantern',
    description: '',
  });
  expect(stale).toMatchObject({ isError: true, value: { code: 'REVISION_CONFLICT' } });
  deleteLibraryItem(store, 'content', bot.id, { expectedRevision: bot.revision });
  const removed = await call(target, 'resource_save', {
    action: 'image_metadata',
    contentId: bot.id,
    imageId: 'no-such-image',
    expectedRevision: bot.revision,
    title: 'Lantern',
    description: '',
  });
  expect(removed).toMatchObject({ isError: true, value: { code: 'REVISION_CONFLICT' } });

  const chat = createFixtureChat(store, 'Gone soon');
  const staleRename = await call(target, 'chat_manage', {
    action: 'rename',
    chatId: chat.id,
    title: 'Harbor dawn',
    expectedRevision: (chat.titleRevision ?? 0) + 1,
  });
  expect(staleRename).toMatchObject({ isError: true, value: { code: 'REVISION_CONFLICT' } });
  updateAgentPermissions(store, { mcpAllowDelete: true });
  const keptBot = store.product.content(fixtureBotInput('Kept card')) as Content;
  expect(
    await call(target, 'resource_save', {
      action: 'delete',
      kind: 'content',
      id: keptBot.id,
      expectedRevision: keptBot.revision + 1,
    })
  ).toMatchObject({ isError: true, value: { code: 'REVISION_CONFLICT' } });
  deleteChat(store, chat.id);
  const renamed = await call(target, 'chat_manage', {
    action: 'rename',
    chatId: chat.id,
    title: 'Back',
    expectedRevision: chat.titleRevision ?? 0,
  });
  expect(renamed).toMatchObject({ isError: true, value: { code: 'REVISION_CONFLICT' } });
  expect(await call(target, 'chat_manage', { action: 'delete', chatId: chat.id })).toMatchObject({
    isError: true,
    value: { code: 'REVISION_CONFLICT' },
  });
});

test('MCP image_metadata syncs native Risu asset names, supports batch updates, allowedUse, and cleanUriExt', async () => {
  const target = await app({ mcpToken });
  const store = target.store;
  const blobHash = 'a'.repeat(64);
  store.db
    .prepare('INSERT OR IGNORE INTO image_blobs(hash,mime,bytes,byte_length) VALUES(?,?,?,?)')
    .run(blobHash, 'image/webp', Buffer.from([1, 2, 3]), 3);
  const botInput = fixtureBotInput('Asset Rename Card');
  const pkg = botInput.package as Record<string, unknown>;
  const nr = pkg.nativeRisu as Record<string, unknown>;
  pkg.images = [
    {
      id: 'img-1',
      title: 'old_one.png',
      description: '',
      blobHash,
      mime: 'image/webp',
      allowedUse: 'both',
    },
    {
      id: 'img-2',
      title: 'old-two',
      description: '',
      blobHash,
      mime: 'image/webp',
      allowedUse: 'both',
    },
  ];
  nr.assets = [
    {
      imageId: 'img-1',
      name: 'old_one.png',
      uri: 'embeded://assets/other/image/old_one.png.png',
    },
    {
      imageId: 'img-2',
      name: 'old-two',
      uri: 'embeded://assets/other/image/old-two.webp',
    },
  ];
  (nr.card as Record<string, unknown>).assets = [
    {
      type: 'x-risu-asset',
      name: 'old_one.png',
      uri: 'embeded://assets/other/image/old_one.png.png',
      ext: 'png',
    },
    {
      type: 'x-risu-asset',
      name: 'old-two',
      uri: 'embeded://assets/other/image/old-two.webp',
      ext: 'webp',
    },
  ];
  const bot = store.product.content(botInput) as Content;

  const batch = await call(target, 'resource_save', {
    action: 'image_metadata',
    contentId: bot.id,
    expectedRevision: bot.revision,
    updates: [
      { imageId: 'img-1', title: 'ep_one', cleanUriExt: true },
      { imageId: 'img-2', title: 'char_two', allowedUse: 'profile' },
    ],
  });
  expect(batch).toMatchObject({ isError: false, value: { revision: bot.revision + 1 } });

  const updated = store.product.available(
    'content',
    bot.id
  ) as import('../core/product.js').LegacyRisuContent;
  expect(updated.package.images).toMatchObject([
    { id: 'img-1', title: 'ep_one', allowedUse: 'both' },
    { id: 'img-2', title: 'char_two', allowedUse: 'profile' },
  ]);
  expect(updated.package.nativeRisu.assets).toEqual([
    { imageId: 'img-1', name: 'ep_one', uri: 'embeded://assets/other/image/ep_one.webp' },
    { imageId: 'img-2', name: 'char_two', uri: 'embeded://assets/other/image/old-two.webp' },
  ]);
  expect(updated.package.nativeRisu.card.assets).toEqual([
    {
      type: 'x-risu-asset',
      name: 'ep_one',
      uri: 'embeded://assets/other/image/ep_one.webp',
      ext: 'webp',
    },
    {
      type: 'x-risu-asset',
      name: 'char_two',
      uri: 'embeded://assets/other/image/old-two.webp',
      ext: 'webp',
    },
  ]);

  const dup = await call(target, 'resource_save', {
    action: 'image_metadata',
    contentId: bot.id,
    expectedRevision: updated.revision,
    imageId: 'img-2',
    title: 'EP_ONE',
  });
  expect(dup).toMatchObject({ isError: true, value: { code: 'RISU_ASSET_RENAME_DUPLICATE' } });
});

test('MCP saves refuse a body field the published schema does not list', async () => {
  const target = await app({ mcpToken });
  const store = target.store;
  const created = await call(target, 'resource_save', {
    action: 'organize',
    folderAction: 'create-folder',
    body: { category: 'bot', title: 'Covered' },
  });
  const folder = (created.value.folders as { id: string; title: string }[]).find(
    (item) => item.title === 'Covered'
  )!;
  const cleared = await call(target, 'resource_save', {
    action: 'organize',
    folderAction: 'update-folder',
    body: {
      category: 'bot',
      folderId: folder.id,
      coverImageHash: null,
    },
  });
  expect(cleared).toMatchObject({ isError: true, value: { code: 'INVALID_ARGUMENTS' } });
  expect(store.libraryOrganization.snapshot().revision).toBe(created.value.revision);
});

test('a failed run inspected over MCP shows no provider key or MCP token', async () => {
  const target = await app({ mcpToken, selfHost: false });
  const store = target.store;
  const credential = 'SYNTHETIC_MCP_LEAK_TEST_CREDENTIAL';
  const secret = 'synthetic-provider-key-that-must-never-leak-0000';
  store.credentials.set(credential, secret);
  const sent: string[] = [];
  const fetched = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, options) => {
    const authorization = new Headers(options?.headers).get('authorization') ?? '';
    sent.push(authorization);
    return new Response(
      JSON.stringify({
        error: { message: `invalid key ${authorization} ${secret} ${mcpToken}` },
      }),
      { status: 401, headers: { 'content-type': 'application/json' } }
    );
  });
  const connection = store.product.connection({
    title: 'Leaky provider',
    protocol: 'openai-chat-v1',
    endpoint: 'http://127.0.0.1:44998/v1',
    credentialRef: credential,
    enabled: true,
  });
  const model = store.product.model({
    title: 'Leak check model',
    connectionId: connection.id,
    modelId: 'leak-check-1',
    maxOutputTokens: 512,
    temperature: null,
  }) as ModelPreset;
  const chat = createFixtureChat(store, 'Leak check');
  const profile = store.profiles.get(chat.id);
  updateTestProfile(store, chat.id, {
    expectedRevision: profile.revision,
    routes: { main: { id: model.id }, translation: null },
  });
  const current = store.chat(chat.id);
  const started = await injectWithFixtureBot(target, {
    method: 'POST',
    url: `/api/chats/${chat.id}/runs`,
    headers: { host: '127.0.0.1' },
    payload: {
      request: 'Continue the harbor scene.',
      expectedRevision: current.headRevision,
      expectedSettingsRevision: current.settingsRevision,
      idempotencyKey: 'mcp-leak-run',
    },
  });
  expect(started.statusCode, started.body).toBe(200);
  const runId = started.json().id as string;
  await vi.waitFor(() => expect(['queued', 'running']).not.toContain(store.run(runId).status), {
    timeout: 10_000,
    interval: 20,
  });
  expect(fetched).toHaveBeenCalled();
  expect(sent.join(' ')).toContain(secret);
  expect(store.run(runId).status).toBe('failed');

  const listed = await call(
    target,
    'task_control',
    { action: 'list', status: 'failed', chatId: chat.id },
    '127.0.0.1'
  );
  const inspected = await call(
    target,
    'task_control',
    { action: 'inspect', kind: 'run', id: runId, includeDiagnostics: true },
    '127.0.0.1'
  );
  expect(inspected.isError, JSON.stringify(inspected.value)).toBe(false);
  for (const output of [listed.value, inspected.value]) {
    const text = JSON.stringify(output);
    expect(text).not.toContain(secret);
    expect(text).not.toContain(mcpToken);
  }
});

test('the 2026-07-28 revision is discovered, checks its headers and serves skills with digests', async () => {
  const target = await app({ mcpToken });
  const discovered = (await modern(target, 'server/discover')).json().result;
  expect(discovered).toMatchObject({
    resultType: 'complete',
    supportedVersions: expect.arrayContaining([MODERN, '2025-06-18']),
    capabilities: {
      tools: {},
      resources: {},
      extensions: { 'io.modelcontextprotocol/skills': {} },
    },
    cacheScope: 'private',
  });

  const mismatch = await post(
    target,
    'tools/list',
    { _meta: meta },
    { ...bearer, 'mcp-protocol-version': '2025-11-25', 'mcp-method': 'tools/list' }
  );
  expect(mismatch.statusCode).toBe(400);
  expect(mismatch.json().error.code).toBe(-32020);
  const unsupported = await post(
    target,
    'tools/list',
    { _meta: { ...meta, 'io.modelcontextprotocol/protocolVersion': '2099-01-01' } },
    { ...bearer, 'mcp-protocol-version': '2099-01-01', 'mcp-method': 'tools/list' }
  );
  expect(unsupported.json().error).toMatchObject({
    code: -32022,
    data: { supported: expect.arrayContaining([MODERN]) },
  });

  type Manifest = { uri: string; size: number; digest: string };
  type Listed = { uri: string; frontmatter: { name: string }; resources: Manifest[] };
  const skills: Listed[] = (await modern(target, 'skills/list')).json().result.skills;
  expect(skills.length).toBeGreaterThanOrEqual(3);
  for (const listed of skills)
    expect(listed.uri).toBe(`skill://${listed.frontmatter.name}/SKILL.md`);
  const lore = skills.find((skill) => skill.frontmatter.name === 'uimori-lorebooks')!;
  const got: Listed = (await modern(target, 'skills/get', { uri: lore.uri })).json().result.skill;
  expect(got).toEqual(lore);
  const served = async (file: Manifest) => {
    const text: string = (await modern(target, 'resources/read', { uri: file.uri })).json().result
      .contents[0].text;
    const bytes = Buffer.from(text, 'utf8');
    expect(bytes.length).toBe(file.size);
    expect(`sha256:${createHash('sha256').update(bytes).digest('hex')}`).toBe(file.digest);
    return text;
  };
  await served(got.resources.find((file) => file.uri.endsWith('LORE-CONTEXT.md'))!);
  const skill = await served(got.resources.find((file) => file.uri === lore.uri)!);
  expect(skill).toContain('](guides/LORE-CONTEXT.md)');

  setMaintenance(target.store, { closed: true });
  expect((await modern(target, 'tools/list')).statusCode).toBe(503);
});

test('MCP read tools enforce the dedicated 120K MCP page token budget without appending noisy description suffixes', async () => {
  const target = await app({ mcpToken });
  const tools = (await post(target, 'tools/list')).json().result.tools as {
    name: string;
    description: string;
  }[];
  for (const name of [
    'resource_read',
    'code_check',
    'chat_manage',
    'story_edit',
    'context_notes',
  ]) {
    const tool = tools.find((item) => item.name === name);
    expect(tool?.description, name).not.toContain('Over MCP each response page is capped');
  }
  const dense = '\u0001'.repeat(5_000);
  const input = fixtureBotInput('Dense card', dense);
  input.package.nativeRisu.card.character_book = {
    entries: Array.from({ length: 10 }, (_, idx) => ({
      comment: `Entry ${idx}`,
      keys: [`k${idx}`],
      content: dense,
      enabled: true,
    })),
  };
  const bot = target.store.product.content(input) as Content;
  const single = await call(target, 'resource_read', {
    kind: 'content',
    id: bot.id,
    path: '/package/nativeRisu/card/character_book/entries/0/content',
    textLimit: 10_000,
  });
  expect(single.isError).toBe(false);
  expect(countTextTokens(JSON.stringify(single.value))).toBeGreaterThan(12_000);
  expect(single.value).toMatchObject({ text: dense, nextOffset: null });

  const many = await call(target, 'resource_read', {
    items: Array.from({ length: 10 }, (_, index) => ({
      kind: 'content',
      id: bot.id,
      path: `/package/nativeRisu/card/character_book/entries/${index}/content`,
      textLimit: 10_000,
    })),
  });
  expect(many.isError).toBe(false);
  expect(countTextTokens(JSON.stringify(many.value))).toBeLessThanOrEqual(MCP_READ_TOKEN_BUDGET);
  expect(many.value.nextIndex).not.toBeNull();
});

test('MCP exposes story domains (story guide cards, bulk replace) with CAS and chat-scope guards', async () => {
  const target = await app({ mcpToken });
  const store = target.store;
  const chat = createFixtureChat(store, 'Harbor Chronicle');
  const firstScene = completedSource(store, chat.id, 'Aria walked across the old pier.');
  const secondScene = completedSource(store, chat.id, 'Aria lit the lantern on the old pier.');

  const preview = await call(target, 'story_edit', {
    action: 'bulk_replace_preview',
    chatId: chat.id,
    find: 'old pier',
    replace: 'stone wharf',
    target: 'original',
  });
  expect(preview.isError, JSON.stringify(preview.value)).toBe(false);
  expect(preview.value).toMatchObject({
    totalMatches: 2,
    items: expect.arrayContaining([
      expect.objectContaining({ sourceId: firstScene.id, matchCount: 1 }),
      expect.objectContaining({ sourceId: secondScene.id, matchCount: 1 }),
    ]),
  });

  const applied = await call(target, 'story_edit', {
    action: 'bulk_replace_apply',
    chatId: chat.id,
    find: 'old pier',
    replace: 'stone wharf',
    target: 'original',
    targets: (preview.value.items as Record<string, unknown>[]).map((item) => ({
      sourceId: item.sourceId,
      kind: item.kind,
      expectedRevision: item.expectedRevision,
      expectedSourceHash: item.expectedSourceHash,
    })),
  });
  expect(applied.isError, JSON.stringify(applied.value)).toBe(false);
  expect(applied.value).toMatchObject({
    updatedCount: 2,
    totalReplacements: 2,
  });
  expect(store.source(firstScene.id).text).toContain('stone wharf');
  expect(store.source(secondScene.id).text).toContain('stone wharf');

  const staleBulk = await call(target, 'story_edit', {
    action: 'bulk_replace_apply',
    chatId: chat.id,
    find: 'stone wharf',
    replace: 'harbor quay',
    target: 'original',
    targets: [
      {
        sourceId: firstScene.id,
        kind: 'original',
        expectedRevision: 0,
        expectedSourceHash: firstScene.hash,
      },
    ],
  });
  expect(staleBulk).toMatchObject({
    isError: true,
    value: { code: 'REVISION_CONFLICT' },
  });
});

test('MCP chat_manage delete enforces strict argument parity and deletes without writing helper_operations rows', async () => {
  const target = await app({ mcpToken });
  const store = target.store;
  const chat = createFixtureChat(store, 'Unified delete target');
  updateAgentPermissions(store, { mcpAllowDelete: true });

  const withExtra = await call(target, 'chat_manage', {
    action: 'delete',
    chatId: chat.id,
    title: 'unexpected',
  });
  expect(withExtra).toMatchObject({ isError: true, value: { code: 'INVALID_ARGUMENTS' } });
  expect(store.chat(chat.id).id).toBe(chat.id);

  const deleted = await call(target, 'chat_manage', { action: 'delete', chatId: chat.id });
  expect(deleted).toMatchObject({
    isError: false,
    value: { deleted: true, chatId: chat.id, title: 'Unified delete target' },
  });
  expect(store.db.prepare('SELECT count(*) AS n FROM acp_sessions').get()!.n).toBe(0);
});

test('MCP resource_patch edits preset and card regex/trigger lists, supports target anchors, and clears lists atomically', async () => {
  const target = await app({ mcpToken });
  const store = target.store;

  const program = createDefaultRisuPrompt('Initial system instruction.');
  program.nativeRisuPreset.preset.customPromptTemplateToggle = 'tone=문체=select=담백,화려';
  program.nativeRisuPreset.preset.regex = [
    { comment: 'Strip A', in: '<a[^>]*>', out: '', type: 'editoutput' },
    { comment: 'Strip B', in: '<b[^>]*>', out: '', type: 'editdisplay' },
  ];
  const preset = store.product.promptPreset({
    title: 'Regex preset',
    role: 'main',
    program,
    values: { tone: '1' },
  }) as PromptPreset;

  const insertedAndMoved = await call(target, 'resource_patch', {
    kind: 'prompt-preset',
    id: preset.id,
    expectedRevision: preset.revision,
    changes: [
      {
        op: 'replaceText',
        target: '/program/nativeRisuPreset/preset/regex/1',
        path: '/out',
        oldText: '',
        newText: 'fallback',
      },
    ],
  });
  expect(insertedAndMoved).toMatchObject({
    isError: true,
    value: { code: 'PATCH_INVALID_CHANGE' },
  });

  const patchedPreset = await call(target, 'resource_patch', {
    kind: 'prompt-preset',
    id: preset.id,
    expectedRevision: preset.revision,
    changes: [
      {
        op: 'insert',
        path: '/program/nativeRisuPreset/preset/regex/0',
        value: { comment: 'Strip C', in: '<c>', out: 'C_OUT', type: 'editprocess' },
      },
      {
        op: 'replaceText',
        target: '/program/nativeRisuPreset/preset/regex/1',
        path: '/in',
        oldText: '<b[^>]*>',
        newText: '<b\\s*/>',
      },
      {
        op: 'move',
        from: '/program/nativeRisuPreset/preset/regex/2',
        path: '/program/nativeRisuPreset/preset/regex/0',
      },
    ],
  });
  expect(patchedPreset.isError, JSON.stringify(patchedPreset.value)).toBe(false);
  const afterListOps = store.product.available('prompt-preset', preset.id) as PromptPreset;
  expect(afterListOps.values).toEqual({ tone: '1' });
  if ('kind' in afterListOps.program) throw new Error('expected RisuPrompt');
  expect(afterListOps.program.nativeRisuPreset.preset.regex).toEqual([
    { comment: 'Strip B', in: '<b\\s*/>', out: '', type: 'editdisplay' },
    { comment: 'Strip C', in: '<c>', out: 'C_OUT', type: 'editprocess' },
    { comment: 'Strip A', in: '<a[^>]*>', out: '', type: 'editoutput' },
  ]);

  const clearedPreset = await call(target, 'resource_patch', {
    kind: 'prompt-preset',
    id: preset.id,
    expectedRevision: afterListOps.revision,
    changes: [
      { op: 'set', path: '/program/nativeRisuPreset/preset/regex', value: [] },
      {
        op: 'set',
        path: '/program/nativeRisuPreset/preset/promptTemplate',
        value: [
          {
            id: 'rebuilt-main',
            name: 'Main',
            type: 'plain',
            type2: 'main',
            role: 'system',
            text: 'Rebuilt system instruction.',
          },
          { id: 'rebuilt-chat', type: 'chat', rangeStart: 0, rangeEnd: 'end' },
        ],
      },
    ],
  });
  expect(clearedPreset.isError, JSON.stringify(clearedPreset.value)).toBe(false);
  const afterClear = store.product.available('prompt-preset', preset.id) as PromptPreset;
  if ('kind' in afterClear.program) throw new Error('expected RisuPrompt');
  expect(afterClear.program.nativeRisuPreset.preset.regex).toEqual([]);
  expect(
    (afterClear.program.nativeRisuPreset.preset.promptTemplate as { id: string }[]).map((x) => x.id)
  ).toEqual(['rebuilt-main', 'rebuilt-chat']);
  expect(afterClear.values).toEqual({ tone: '1' });

  const bot = store.product.content(fixtureBotInput('Scripted card', 'Hello.')) as Content;
  const overview = await call(target, 'resource_read', { kind: 'content', id: bot.id });
  expect(overview.value.source).toMatchObject({
    regexPath: '/package/nativeRisu/card/extensions/risuai/customScripts',
    triggerPath: '/package/nativeRisu/card/extensions/risuai/triggerscript',
  });

  const badRegex = await call(target, 'resource_patch', {
    kind: 'content',
    id: bot.id,
    expectedRevision: bot.revision,
    changes: [
      {
        op: 'insert',
        path: '/package/nativeRisu/card/extensions/risuai/customScripts/0',
        value: { comment: 'Missing fields' },
      },
    ],
  });
  expect(badRegex).toMatchObject({ isError: true, value: { code: 'PATCH_INVALID_CHANGE' } });

  const scripted = await call(target, 'resource_patch', {
    kind: 'content',
    id: bot.id,
    expectedRevision: bot.revision,
    changes: [
      {
        op: 'insert',
        path: '/package/nativeRisu/card/extensions/risuai/customScripts/0',
        value: { comment: 'Clean HUD', in: '\\[HUD\\]', out: '', type: 'editdisplay' },
      },
      {
        op: 'insert',
        path: '/package/nativeRisu/card/extensions/risuai/triggerscript/0',
        value: {
          comment: 'Init state',
          type: 'start',
          conditions: [],
          effect: [{ type: 'triggerlua', code: 'setState(chatId, "ready", "1")' }],
        },
      },
    ],
  });
  expect(scripted.isError, JSON.stringify(scripted.value)).toBe(false);
  const updatedBot = store.product.available(
    'content',
    bot.id
  ) as import('../core/product.js').LegacyRisuContent;
  expect(updatedBot.package.nativeRisu.card.extensions).toMatchObject({
    risuai: {
      customScripts: [{ comment: 'Clean HUD', in: '\\[HUD\\]', out: '', type: 'editdisplay' }],
      triggerscript: [
        {
          comment: 'Init state',
          type: 'start',
          conditions: [],
          effect: [{ type: 'triggerlua', code: 'setState(chatId, "ready", "1")' }],
        },
      ],
    },
  });
});

test('MCP manages prompt combinations with CAS and preserves compatibility across cosmetic toggle refinements while catching reorders', async () => {
  const target = await app({ mcpToken });
  const store = target.store;

  const program = createDefaultRisuPrompt('Combination test prompt.');
  program.nativeRisuPreset.preset.customPromptTemplateToggle = [
    '=기본 설정=group',
    'lang=응답 언어=select=한국어,영어',
    '=출력 언어를 고릅니다.=caption',
    'density=묘사 밀도=select=자동,더 간결하게,더 밀도 있게',
    'mood=심리·불안',
    '==groupEnd',
  ].join('\n');
  const preset = store.product.promptPreset({
    title: 'Combination preset',
    role: 'main',
    program,
    values: { lang: '0', density: '1', mood: '0' },
  }) as PromptPreset;

  const initialWs = promptWorkspace(store);
  applyWorkspacePromptPreset(store, {
    role: 'main',
    presetId: preset.id,
    expectedRevision: initialWs.revision,
  });
  const wsAfterSelect = promptWorkspace(store);

  const savedCombo = await call(target, 'settings_manage', {
    action: 'combination_save',
    role: 'main',
    title: '밀도 강조 조합',
    values: { lang: '0', density: '2', mood: '1' },
    workspaceRevision: wsAfterSelect.revision,
  });
  expect(savedCombo.isError, JSON.stringify(savedCombo.value)).toBe(false);
  const comboId = savedCombo.value.id as string;

  const polishedToggle = [
    '=창작 설정=group',
    'lang=응답 언어=select=한국어,영어',
    '=응답 산문의 언어를 정합니다.=caption',
    'density=묘사 밀도=select=자동,압축·간결,세밀·풍부',
    'mood=심리·공포·잔혹',
    '==groupEnd',
  ].join('\n');
  const polished = await call(target, 'resource_patch', {
    kind: 'prompt-preset',
    id: preset.id,
    expectedRevision: preset.revision,
    changes: [
      {
        op: 'set',
        path: '/program/nativeRisuPreset/preset/customPromptTemplateToggle',
        value: polishedToggle,
      },
    ],
  });
  expect(polished.isError, JSON.stringify(polished.value)).toBe(false);

  const listedAfterPolish = await call(target, 'settings_manage', {
    action: 'combinations_list',
    role: 'main',
  });
  expect(listedAfterPolish.isError).toBe(false);
  expect(listedAfterPolish.value.combinations).toMatchObject([
    { id: comboId, title: '밀도 강조 조합', compatible: true },
  ]);

  const appliedAfterPolish = await call(target, 'settings_manage', {
    action: 'combination_apply',
    role: 'main',
    id: comboId,
    workspaceRevision: listedAfterPolish.value.workspaceRevision,
  });
  expect(appliedAfterPolish.isError, JSON.stringify(appliedAfterPolish.value)).toBe(false);
  expect(promptWorkspace(store).main.values).toEqual({ lang: '0', density: '2', mood: '1' });

  const reorderedToggle = [
    '=창작 설정=group',
    'lang=응답 언어=select=영어,한국어',
    'density=묘사 밀도=select=자동,압축·간결,세밀·풍부',
    'mood=심리·공포·잔혹',
    '==groupEnd',
  ].join('\n');
  const reordered = await call(target, 'resource_patch', {
    kind: 'prompt-preset',
    id: preset.id,
    expectedRevision: polished.value.revision,
    changes: [
      {
        op: 'set',
        path: '/program/nativeRisuPreset/preset/customPromptTemplateToggle',
        value: reorderedToggle,
      },
    ],
  });
  expect(reordered.isError).toBe(false);

  const listedAfterReorder = await call(target, 'settings_manage', {
    action: 'combinations_list',
    presetId: preset.id,
  });
  expect(listedAfterReorder.value.combinations).toMatchObject([{ id: comboId, compatible: false }]);

  const storedCombo = store.product.stored('prompt-combination', comboId) as SavedPromptCombination;
  const currentPreset = store.product.stored('prompt-preset', preset.id) as PromptPreset;
  expect(repairPromptCombinationValues(storedCombo, currentPreset.program)).toEqual({
    density: '2',
    mood: '1',
  });

  const updatedCombo = await call(target, 'settings_manage', {
    action: 'combination_update',
    id: comboId,
    expectedRevision: storedCombo.revision,
    sourceRevision: currentPreset.revision,
    title: '밀도 강조 조합',
    values: { lang: '1', density: '2', mood: '1' },
  });
  expect(updatedCombo.isError, JSON.stringify(updatedCombo.value)).toBe(false);

  const listedAfterRepair = await call(target, 'settings_manage', {
    action: 'combinations_list',
    role: 'main',
  });
  expect(listedAfterRepair.value.combinations).toMatchObject([{ id: comboId, compatible: true }]);

  expect(store.db.prepare('SELECT count(*) AS n FROM acp_sessions').get()!.n).toBe(0);
});

test('MCP resource_save organize and resource_read list manage illustration-preset folders atomically', async () => {
  const target = await app({ mcpToken });
  const store = target.store;
  const nai = fixtureIllustrationPreset(store, { title: 'NAI 수채화', generator: 'novelai' });
  const comfy = fixtureIllustrationPreset(store, { title: 'Comfy Anima', generator: 'comfyui' });

  const initialList = await call(target, 'resource_read', {
    kind: 'illustration-preset',
    action: 'list',
  });
  expect(initialList.isError, JSON.stringify(initialList.value)).toBe(false);
  expect(initialList.value.folders).toEqual([]);
  expect(
    (initialList.value.presets as { id: string; folderId: string | null }[]).find(
      (item) => item.id === nai.id
    )
  ).toMatchObject({ id: nai.id, title: 'NAI 수채화', folderId: null });

  const initialRead = await call(target, 'resource_save', {
    action: 'organize',
    folderAction: 'read',
    body: { category: 'illustration-preset' },
  });
  expect(initialRead.isError, JSON.stringify(initialRead.value)).toBe(false);
  expect(initialRead.value).toMatchObject({
    category: 'illustration-preset',
    folders: [],
    presetFolders: {},
    presetOrder: [],
    pinnedPresetIds: [],
  });

  const createdA = await call(target, 'resource_save', {
    action: 'organize',
    folderAction: 'create-folder',
    body: { category: 'illustration-preset', title: '애니메 화풍' },
  });
  expect(createdA.isError, JSON.stringify(createdA.value)).toBe(false);
  const folderA = createdA.value.folder as { id: string; title: string };
  expect(folderA.title).toBe('애니메 화풍');

  const createdB = await call(target, 'resource_save', {
    action: 'organize',
    folderAction: 'create-folder',
    body: { category: 'illustration-preset', title: '실사 화풍' },
  });
  expect(createdB.isError, JSON.stringify(createdB.value)).toBe(false);
  const folderB = createdB.value.folder as { id: string; title: string };

  const renamedA = await call(target, 'resource_save', {
    action: 'organize',
    folderAction: 'update-folder',
    body: { category: 'illustration-preset', folderId: folderA.id, title: '주력 애니메' },
  });
  expect(renamedA.isError, JSON.stringify(renamedA.value)).toBe(false);
  expect(
    (renamedA.value.folders as { id: string; title: string }[]).map((item) => item.title)
  ).toEqual(['주력 애니메', '실사 화풍']);

  const reorderedB = await call(target, 'resource_save', {
    action: 'organize',
    folderAction: 'update-folder',
    body: {
      category: 'illustration-preset',
      folderId: folderB.id,
      title: '시네마틱 실사',
      beforeFolderId: folderA.id,
    },
  });
  expect(reorderedB.isError, JSON.stringify(reorderedB.value)).toBe(false);
  expect(
    (reorderedB.value.folders as { id: string; title: string }[]).map((item) => item.title)
  ).toEqual(['시네마틱 실사', '주력 애니메']);

  const movedToEnd = await call(target, 'resource_save', {
    action: 'organize',
    folderAction: 'update-folder',
    body: { category: 'illustration-preset', folderId: folderB.id, beforeFolderId: null },
  });
  expect(movedToEnd.isError, JSON.stringify(movedToEnd.value)).toBe(false);
  expect(
    (movedToEnd.value.folders as { id: string; title: string }[]).map((item) => item.id)
  ).toEqual([folderA.id, folderB.id]);

  const invalidUpdate = await call(target, 'resource_save', {
    action: 'organize',
    folderAction: 'update-folder',
    body: {
      category: 'illustration-preset',
      folderId: folderA.id,
      title: '롤백되어야 함',
      beforeFolderId: 'missing-folder-id',
    },
  });
  expect(invalidUpdate.isError).toBe(true);
  const readAfterRollback = await call(target, 'resource_save', {
    action: 'organize',
    folderAction: 'read',
    body: { category: 'illustration-preset' },
  });
  expect(
    (readAfterRollback.value.folders as { id: string; title: string }[]).map((item) => item.title)
  ).toEqual(['주력 애니메', '시네마틱 실사']);

  const movedIn = await call(target, 'resource_save', {
    action: 'organize',
    folderAction: 'move',
    body: {
      category: 'illustration-preset',
      folderId: folderA.id,
      items: [
        { kind: 'illustration-preset', id: nai.id },
        { kind: 'illustration-preset', id: comfy.id },
      ],
    },
  });
  expect(movedIn.isError, JSON.stringify(movedIn.value)).toBe(false);
  expect(movedIn.value.presetFolders).toEqual({ [nai.id]: folderA.id, [comfy.id]: folderA.id });

  const listedWithFolders = await call(target, 'resource_read', {
    kind: 'illustration-preset',
    action: 'list',
  });
  expect(listedWithFolders.isError).toBe(false);
  expect(listedWithFolders.value.folders).toEqual([
    { id: folderA.id, title: '주력 애니메' },
    { id: folderB.id, title: '시네마틱 실사' },
  ]);
  const listedPresets = listedWithFolders.value.presets as {
    id: string;
    folderId: string | null;
  }[];
  expect(listedPresets.find((item) => item.id === nai.id)?.folderId).toBe(folderA.id);
  expect(listedPresets.find((item) => item.id === comfy.id)?.folderId).toBe(folderA.id);

  const defaultRead = await call(target, 'resource_save', { action: 'organize' });
  expect(defaultRead.isError).toBe(false);
  expect(defaultRead.value).toMatchObject({
    ...store.libraryOrganization.snapshot(),
    illustrationPresets: {
      folders: [
        { id: folderA.id, title: '주력 애니메' },
        { id: folderB.id, title: '시네마틱 실사' },
      ],
      presetFolders: { [nai.id]: folderA.id, [comfy.id]: folderA.id },
    },
  });

  const wrongKindMove = await call(target, 'resource_save', {
    action: 'organize',
    folderAction: 'move',
    body: {
      category: 'illustration-preset',
      folderId: folderB.id,
      items: [{ kind: 'content', id: nai.id }],
    },
  });
  expect(wrongKindMove.isError).toBe(true);

  const partialMissingMove = await call(target, 'resource_save', {
    action: 'organize',
    folderAction: 'move',
    body: {
      category: 'illustration-preset',
      folderId: folderB.id,
      items: [
        { kind: 'illustration-preset', id: nai.id },
        { kind: 'illustration-preset', id: 'nonexistent-preset-id' },
      ],
    },
  });
  expect(partialMissingMove.isError).toBe(true);

  const movedBackToRoot = await call(target, 'resource_save', {
    action: 'organize',
    folderAction: 'move',
    body: {
      category: 'illustration-preset',
      folderId: null,
      items: [{ kind: 'illustration-preset', id: comfy.id }],
    },
  });
  expect(movedBackToRoot.isError, JSON.stringify(movedBackToRoot.value)).toBe(false);
  expect(movedBackToRoot.value.presetFolders).toEqual({ [nai.id]: folderA.id });

  const deletedFolder = await call(target, 'resource_save', {
    action: 'organize',
    folderAction: 'delete-folder',
    body: { category: 'illustration-preset', folderId: folderA.id },
  });
  expect(deletedFolder.isError, JSON.stringify(deletedFolder.value)).toBe(false);
  expect(deletedFolder.value.folders).toEqual([{ id: folderB.id, title: '시네마틱 실사' }]);
  expect(deletedFolder.value.presetFolders).toEqual({});

  const afterDeleteList = await call(target, 'resource_read', {
    kind: 'illustration-preset',
    action: 'list',
  });
  expect(afterDeleteList.isError).toBe(false);
  const afterPresets = afterDeleteList.value.presets as { id: string; folderId: string | null }[];
  expect(afterPresets.find((item) => item.id === nai.id)?.folderId).toBeNull();
  expect(afterPresets.find((item) => item.id === comfy.id)?.folderId).toBeNull();
});

test('resource_patch blocks prototype pollution and protected storage paths, and MCP blocks remote font fetches', async () => {
  const target = await app({ mcpToken });
  const input = fixtureBotInput('Protected Patch Bot', 'Desc');
  input.package.nativeRisu.card.extensions = {};
  input.package.nativeRisu.card.character_book = {
    entries: [{ id: 1, comment: 'Harbor', keys: ['harbor'], content: 'Foggy pier', enabled: true }],
  };
  const bot = target.store.product.content(input) as Content;

  const legitimate = patchHelperResource(target.store, 'content', bot.id, bot.revision, [
    { op: 'set', path: '/package/nativeRisu/card/character_book/entries/0/id', value: 42 },
  ]);
  expect(legitimate.revision).toBe(bot.revision + 1);

  const blockedPaths: Array<{ op: 'set'; path: string; value: unknown }> = [
    { op: 'set', path: '/id', value: 'hacked' },
    { op: 'set', path: '/revision', value: 999 },
    { op: 'set', path: '/package/nativeRisu/sourceHash', value: '0'.repeat(64) },
    { op: 'set', path: '/package/nativeRisu/assets', value: [] },
    { op: 'set', path: '/package/images', value: [] },
    { op: 'set', path: '/package/nativeRisu', value: { card: {} } },
    {
      op: 'set',
      path: '/package/nativeRisu/card/extensions/evil',
      value: JSON.parse('{"__proto__":{"polluted":true}}'),
    },
  ];
  for (const change of blockedPaths) {
    expect(
      () => patchHelperResource(target.store, 'content', bot.id, legitimate.revision, [change]),
      change.path
    ).toThrow();
  }

  const blockedFontFetch = await call(target, 'settings_manage', {
    action: 'presentation_save',
    kind: 'font',
    title: 'Remote Font',
    url: 'https://example.test/font.woff2',
  });
  expect(blockedFontFetch).toMatchObject({
    isError: true,
    value: { code: 'MCP_OPERATION_UNAVAILABLE' },
  });
});
