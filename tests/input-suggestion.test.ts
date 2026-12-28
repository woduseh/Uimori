import { join } from 'node:path';
import { expect, onTestFinished, test, vi } from 'vitest';
import type { SuggestInput } from '#contracts';
import { inputSuggestionRequest, readInputSuggestion } from '../core/input-suggestion.js';
import { encodeResponses } from '../core/openai-protocol.js';
import { countTextTokens } from '../core/text-tokens.js';
import * as transport from '../core/transport.js';
import { encodeVertex } from '../core/vertex-protocol.js';
import { sceneCosts } from '../server/execution/task-trace.js';
import { createApp } from '../server/app.js';
import { updateSceneContext } from '../server/chat/scene-context.js';
import { deleteLibraryItem } from '../server/library/library-deletion.js';
import { uncertainAttemptResult } from '../server/providers/usage-accounting.js';
import { usageReport, usageReportDate } from '../server/providers/usage-report.js';
import { createFixtureChat, fixtureBotInput } from './fixtures/chat.js';
import { loopbackProvider, writeSse } from './fixtures/loopback-provider.js';
import { completedSource, queued } from './fixtures/story.js';
import { createTestDirectory } from './fixtures/test-directory.js';

const completed = {
  status: 'completed' as const,
  refusal: null,
  error: null,
  toolCalls: [],
  text: JSON.stringify({ suggestion: '다음에 또 보자!\n\n  진짜로.' }),
};
test('only a single short proposal is eligible, with the writer’s line breaks intact', () => {
  expect(readInputSuggestion(completed)).toBe('다음에 또 보자!\n\n  진짜로.');
  for (const text of [
    'plain text',
    "I'm sorry, I cannot help",
    'null',
    '[]',
    '{"suggestion":null}',
    '{"suggestion":"  "}',
    '{"suggestion":true}',
    '{"suggestion":"ok","why":"extra"}',
    '{"suggestion":"I cannot assist with that."}',
    '{"suggestion":"죄송하지만 이 요청은 거절합니다."}',
    '{"suggestion":"{{setvar::hidden::1}}"}',
    JSON.stringify({ suggestion: '가'.repeat(241) }),
  ])
    expect(readInputSuggestion({ ...completed, text })).toBeNull();
  for (const status of ['refused', 'partial', 'cancelled', 'error'] as const)
    expect(readInputSuggestion({ ...completed, status })).toBeNull();
  expect(readInputSuggestion({ ...completed, refusal: 'BLOCKED' })).toBeNull();
  expect(readInputSuggestion({ ...completed, error: { code: 'BAD' } })).toBeNull();
  expect(
    readInputSuggestion({ ...completed, toolCalls: [{ id: 'a', name: 'b', arguments: {} }] })
  ).toBeNull();
  expect(
    readInputSuggestion({ ...completed, text: JSON.stringify({ suggestion: '🌙'.repeat(240) }) })
  ).toHaveLength(480);
});

test('only a standalone unlabelled or JSON fence can wrap a valid proposal', () => {
  const fence = (json: string, language = 'json') => ['```' + language, json, '```'].join('\r\n');
  for (const language of ['json', 'JSON', '']) {
    const text = '  \n' + fence(completed.text, language) + '\n ';
    expect(readInputSuggestion({ ...completed, text })).toBe('다음에 또 보자!\n\n  진짜로.');
  }
  const valid = fence(completed.text);
  for (const text of [
    '제안입니다.\n' + valid,
    valid + '\n끝',
    valid + '\n' + valid,
    valid.slice(0, -1),
    fence(completed.text, 'js'),
    fence('{"suggestion":"ok","explanation":"no"}'),
    fence('{"suggestion":"{{setvar::hidden::1}}"}'),
    fence('{"suggestion":"I cannot assist with that."}'),
  ])
    expect(readInputSuggestion({ ...completed, text })).toBeNull();
});

async function setup(
  reply: (call: number) => Promise<string> | string = () => '{"suggestion":"CANDIDATE_CANARY"}'
) {
  const temp = createTestDirectory('uimori-suggestion-');
  const app = await createApp({
    dbPath: join(temp.directory, 'app.sqlite'),
    buildId: 'test',
    testMode: true,
  });
  const store = app.store;
  const peer = await loopbackProvider(async (_, response) => {
    const text = await reply(peer.requests.length);
    await writeSse(response, [
      { type: 'text_delta', delta: text },
      { type: 'usage', inputTokens: 123, outputTokens: 45, costUsd: 0.01 },
      { type: 'done', reason: 'stop' },
    ]);
  });
  onTestFinished(async () => {
    await app.close();
    await peer.close();
    temp.remove();
  });
  const connection = store.product.connection({
    title: 'Fixture',
    protocol: 'fixture-sse-v1',
    endpoint: peer.endpoint,
    enabled: true,
  });
  const model = store.product.model({
    title: 'Fixture writer',
    modelId: 'test-model',
    connectionId: connection.id,
    maxOutputTokens: 8192,
    temperature: null,
    tokenizer: 'openai-o200k',
  });
  const bot = store.product.content(fixtureBotInput('Test', 'BOT_PRIVATE_CANARY'));
  const chat = createFixtureChat(store, 'Example', { botId: bot.id });
  const settingsUrl = '/api/input-suggestions/settings';
  const statsUrl = '/api/input-suggestions/stats';
  const configure = async (patch: Record<string, unknown> = {}) => {
    const result = await app.inject({
      method: 'PUT',
      url: settingsUrl,
      payload: { mode: 'manual', model: { id: model.id }, examples: ['STYLE_CANARY'], ...patch },
    });
    expect(result.statusCode, result.body).toBe(200);
    return result.json();
  };
  const ask = (input: SuggestInput, extra = {}) => {
    const { chatId, ...payload } = input;
    return app.inject({
      method: 'POST',
      url: `/api/chats/${chatId}/input-suggestion`,
      payload: { ...payload, ...extra },
    });
  };
  const target = (source: { id: string; hash: string }, suggestionRevision = 1): SuggestInput => ({
    chatId: chat.id,
    sourceId: source.id,
    sourceHash: source.hash,
    trigger: 'manual',
    contextRevision: 0,
    frameRevision: store.narrativeLedger.readFrame(chat.id).revision,
    settingsRevision: chat.settingsRevision,
    suggestionRevision,
  });
  return { app, store, peer, chat, model, settingsUrl, statsUrl, configure, ask, target };
}

test('the suggestion contract reserves recent human messages, caps cost and has no tools or raw overrides', async () => {
  const { store, model } = await setup();
  const selected = store.product.modelSnapshot(model.id);
  const request = inputSuggestionRequest(
    {
      ...selected,
      providerOptions: { tools: ['unexpected'], max_tokens: 65536 },
    },
    {
      turns: Array.from({ length: 12 }, (_, index) => ({
        user: `user-${index}`,
        scene: '호숫가에 긴 그림자가 늘어졌다. '.repeat(320) + `last-${index}`,
      })),
      styleExamples: ['알았어…'],
    }
  )!;
  expect(request.role).toBe('inputSuggestion');
  expect(request.stable.tools).toEqual([]);
  expect(request.generation?.maxOutputTokens).toBe(2048);
  expect(request.providerOptions).toBeUndefined();
  expect(request.webSearch).toBeUndefined();
  const task = JSON.parse(JSON.stringify(request.input));
  expect(task.source.turns).toHaveLength(10);
  expect(task.source.turns[0].user).toBe('user-2');
  expect(task.source.turns.at(-1).scene).toContain('last-11');
  expect(countTextTokens(JSON.stringify(request.input.source))).toBeLessThan(5100);
  expect(task.source.styleExamples).toEqual(['알았어…']);
  const carbon = inputSuggestionRequest(
    {
      ...selected,
      modelId: 'gemini-4-carbon',
      thinkingLevel: 'HIGH',
      connection: { ...selected.connection, protocol: 'vertex-gemini-v1' },
    },
    {
      turns: [{ user: '문득 생각났다.', scene: '오래전의 약속이었다.' }],
      styleExamples: [],
    }
  )!;
  const { body: wire } = encodeVertex(carbon, 'vertex-gemini-v1', { executionMode: 'realtime' });
  expect(wire).toMatchObject({
    model: 'gemini-4-carbon',
    store: false,
    stream: true,
    generation_config: { thinking_level: 'low', max_output_tokens: 2048 },
  });
  expect(wire).not.toHaveProperty('tools');
  expect(JSON.stringify(wire)).toContain('문득 생각났다.');
});

test('suggestions leave the writer preset intact and keep the selected service tier', async () => {
  const { store, model } = await setup();
  const selected = store.product.modelSnapshot(model.id);
  const source = { turns: [{ user: '돌아봐.', scene: '문이 열렸다.' }], styleExamples: [] };
  const writer = {
    ...selected,
    temperature: 1.9,
    topP: 0.9,
    stopSequences: ['}', '\n'],
    serviceTier: 'flex',
    connection: { ...selected.connection, protocol: 'google-gemini-v1' as const },
  };
  const request = inputSuggestionRequest(writer, source)!;
  expect(request.generation).toEqual({
    temperature: null,
    maxOutputTokens: 2048,
    serviceTier: 'flex',
  });
  expect(writer.stopSequences).toEqual(['}', '\n']);
  expect(writer.temperature).toBe(1.9);
  const { body: google } = encodeVertex(request, 'google-gemini-v1', { executionMode: 'realtime' });
  expect(google).toMatchObject({ service_tier: 'flex' });
  for (const key of ['temperature', 'top_p', 'stop_sequences'])
    expect(google).not.toHaveProperty(`generation_config.${key}`);
  const openai = inputSuggestionRequest(
    {
      ...selected,
      modelId: 'gpt-6-astra',
      reasoningEffort: 'high',
      reasoningMode: 'pro',
      serviceTier: 'flex',
      connection: { ...selected.connection, protocol: 'openai-responses-v1' },
    },
    source
  )!;
  const { body } = encodeResponses(openai);
  expect(body).toMatchObject({ service_tier: 'flex', reasoning: { effort: 'low' } });
  expect(body).not.toHaveProperty('reasoning.mode');
});

test('no draft in, no writing secrets or alternate scenes out, only usage kept for an ephemeral result', async () => {
  const { app, store, peer, chat, settingsUrl, configure, ask, target } = await setup();
  const first = completedSource(store, chat.id, 'OMITTED_SCENE_CANARY');
  updateSceneContext(store, first.id, { expectedRevision: 0, sceneEnabled: false });
  const middle = completedSource(store, chat.id, 'Allowed scene {{img::ASSET_CANARY}}');
  updateSceneContext(store, middle.id, {
    expectedRevision: 0,
    requestText: 'OMITTED_REQUEST_CANARY',
    requestEnabled: false,
  });
  const head = completedSource(store, chat.id, 'SCENE_CANARY');
  updateSceneContext(store, head.id, {
    expectedRevision: 0,
    requestText: 'UPDATED_REQUEST_CANARY',
  });
  const originalRequest = store.run(head.runId).request;
  const scope = { ...target(head), contextRevision: 1 };
  expect((await app.inject(settingsUrl)).json()).toEqual({
    mode: 'off',
    model: null,
    revision: 0,
    examples: [],
  });
  expect((await ask({ ...scope, suggestionRevision: 0 })).statusCode).toBe(409);
  await configure();
  expect((await ask(scope, { draft: 'NEVER_SENT' })).statusCode).toBe(400);
  expect((await ask(scope, { trigger: 'auto' })).statusCode).toBe(409);
  expect((await ask(scope, { sourceHash: 'old' })).statusCode).toBe(409);
  expect((await ask(scope, { sourceId: first.id })).statusCode).toBe(409);
  expect((await ask(scope, { contextRevision: 0 })).statusCode).toBe(409);
  expect((await ask(scope, { frameRevision: 99 })).statusCode).toBe(409);
  expect((await ask(scope, { suggestionRevision: 999 })).statusCode).toBe(409);
  expect(peer.requests).toHaveLength(0);
  const result = await ask(scope);
  expect(result.statusCode, result.body).toBe(200);
  expect(result.json()).toEqual({ suggestion: 'CANDIDATE_CANARY' });
  expect(peer.requests).toHaveLength(1);
  const body = peer.requests[0]!.body;
  expect(body).not.toContain(originalRequest);
  expect(body).not.toMatch(/BOT_PRIVATE|OMITTED|ASSET_CANARY|NEVER_SENT/u);
  expect(JSON.parse(body).input.source).toEqual({
    turns: [
      { user: '', scene: 'Allowed scene' },
      { user: 'UPDATED_REQUEST_CANARY', scene: 'SCENE_CANARY' },
    ],
    styleExamples: ['STYLE_CANARY'],
  });
  const attempt = store.db
    .prepare("SELECT * FROM attempts WHERE usage_kind='input-suggestion'")
    .get()!;
  expect(attempt).toMatchObject({
    input_tokens: 123,
    output_tokens: 45,
    usage_detached: 1,
    raw_usage: null,
  });
  expect(JSON.stringify(attempt)).not.toContain('CANARY');
  const scene = sceneCosts(store, chat.id).get(head.runId)!;
  expect(scene.estimatedCost.attemptCount).toBe(0);
  expect(scene.sceneCost.attemptCount).toBe(1);
  const { date, timeZone } = usageReportDate(new Date().toISOString());
  expect(JSON.stringify(usageReport(store, { from: date, to: date, timeZone }))).toContain(
    'input-suggestion'
  );
  expect(JSON.stringify(store.run(head.runId).snapshot)).not.toContain('STYLE_CANARY');
  expect(store.chat(chat.id).headRevision).toBe(head.id);
  expect(store.history(head.id)).toHaveLength(3);
});

test('omitted scenes, flashback anchors and a different chat never supply evidence or consume the frame', async () => {
  const { store, peer, chat, configure, ask, target } = await setup();
  const other = createFixtureChat(store, 'Other');
  completedSource(store, other.id, 'SIBLING_SECRET');
  const past = completedSource(store, chat.id, 'FLASHBACK_SECRET');
  const head = completedSource(store, chat.id, 'Present day');
  store.transaction(() =>
    store.narrativeLedger.recordSceneOverrideInTransaction(chat.id, past.id, { kind: 'omitted' })
  );
  await configure();
  expect((await ask(target(head))).statusCode).toBe(200);
  expect(peer.requests[0]!.body).not.toMatch(/FLASHBACK_SECRET|SIBLING_SECRET/u);
  store.narrativeLedger.updateFrame(chat.id, {
    direction: { timeAnchor: { sourceId: past.id, sourceHash: past.hash } },
  });
  const frame = store.narrativeLedger.readFrame(chat.id);
  expect((await ask(target(head))).statusCode).toBe(409);
  expect(store.narrativeLedger.readFrame(chat.id)).toEqual(frame);
  expect(peer.requests).toHaveLength(1);
});

test('exclusions do not displace the ten most recent visible turns', async () => {
  const { store, peer, chat, configure, ask, target } = await setup();
  for (let i = 0; i < 11; i++) completedSource(store, chat.id, 'visible-' + i);
  for (let i = 0; i < 12; i++) {
    const scene = completedSource(store, chat.id, 'hidden-' + i);
    if (i % 2) updateSceneContext(store, scene.id, { expectedRevision: 0, sceneEnabled: false });
    else
      store.transaction(() =>
        store.narrativeLedger.recordSceneOverrideInTransaction(chat.id, scene.id, {
          kind: 'omitted',
        })
      );
  }
  const head = completedSource(store, chat.id, 'visible-11');
  await configure();
  expect((await ask(target(head))).statusCode).toBe(200);
  const { turns } = JSON.parse(peer.requests[0]!.body).input.source;
  expect(turns.map((turn: { scene: string }) => turn.scene)).toEqual(
    Array.from({ length: 10 }, (_, i) => 'visible-' + (i + 2))
  );
  expect(store.history(head.id)).toHaveLength(24);
});

test('a provider timeout arriving before the outer deadline is still a 504 without retry', async () => {
  const { store, chat, configure, ask, target } = await setup();
  const head = completedSource(store, chat.id);
  await configure();
  const execute = vi.spyOn(transport, 'executeProvider').mockResolvedValueOnce({
    ...uncertainAttemptResult(),
    error: { code: 'TIMEOUT' },
  });
  try {
    const result = await ask(target(head));
    expect(result.statusCode).toBe(504);
    expect(result.json().code).toBe('INPUT_SUGGESTION_TIMEOUT');
    expect(execute).toHaveBeenCalledTimes(1);
  } finally {
    execute.mockRestore();
  }
});

test('automatic admission uses the actual successful writing call once, never retries malformed responses', async () => {
  const { store, peer, chat, configure, ask, target } = await setup(() => 'invalid');
  const head = completedSource(store, chat.id);
  await configure({ mode: 'auto', examples: [] });
  const scope = { ...target(head), trigger: 'auto' as const };
  expect((await ask(scope)).statusCode).toBe(409);
  store.db
    .prepare(`INSERT INTO attempts(id,chat_id,run_id,role,connection_id,model_id,status,request,usage_kind)
    VALUES('writer',?,?,'main','fixture','fixture','partial','{}','writing')`)
    .run(chat.id, head.runId);
  expect((await ask(scope)).statusCode).toBe(409);
  store.db.prepare("UPDATE attempts SET status='completed' WHERE id='writer'").run();
  const result = await ask(scope);
  expect(result.statusCode, result.body).toBe(200);
  expect(result.json()).toEqual({ suggestion: null });
  expect((await ask(scope)).statusCode).toBe(409);
  expect(peer.requests).toHaveLength(1);
  expect(JSON.parse(peer.requests[0]!.body).input.source).not.toHaveProperty('styleExamples');
  queued(store, chat.id);
  expect((await ask(target(head))).statusCode).toBe(409);
  expect(peer.requests).toHaveLength(1);
});

test('concurrent requests, late edits and deleted models do not lead to a stale result or a fallback', async () => {
  let finish!: (text: string) => void;
  const wait = new Promise<string>((resolve) => {
    finish = resolve;
  });
  const { app, store, peer, chat, model, configure, ask, target, settingsUrl, statsUrl } =
    await setup(() => wait);
  const prior = completedSource(store, chat.id, 'Former scene');
  const head = completedSource(store, chat.id);
  await configure();
  const first = ask(target(head)).then((response) => response);
  try {
    await expect.poll(() => peer.requests.length).toBe(1);
    expect((await ask(target(head))).statusCode).toBe(409);
    updateSceneContext(store, prior.id, { expectedRevision: 0, sceneEnabled: false });
  } finally {
    finish(completed.text);
  }
  expect((await first).statusCode).toBe(409);
  expect(peer.requests).toHaveLength(1);
  deleteLibraryItem(store, 'model', model.id, { expectedRevision: model.revision });
  expect((await app.inject(settingsUrl)).json()).toMatchObject({
    mode: 'off',
    model: null,
    examples: ['STYLE_CANARY'],
  });
  for (const event of ['shown', 'shown', 'sent', 'dismissed', 'discarded'])
    expect(
      (await app.inject({ method: 'POST', url: statsUrl, payload: { event } })).statusCode
    ).toBe(200);
  expect(
    (
      await app.inject({
        method: 'POST',
        url: statsUrl,
        payload: { event: 'shown', text: 'forbidden' },
      })
    ).statusCode
  ).toBe(400);
  expect((await app.inject(statsUrl)).json()).toEqual({
    shown: 2,
    sent: 1,
    edited: 0,
    dismissed: 1,
    discarded: 1,
  });
});
