import { join } from 'node:path';
import { expect, onTestFinished, test, vi } from 'vitest';
import type { SuggestInput } from '#contracts';
import { encodeAnthropic } from '../core/anthropic-protocol.js';
import { buildCodexTurn } from '../core/codex-protocol.js';
import { assertContextBudget } from '../core/context-budget.js';
import {
  alignedPriorWindowStart,
  inputSuggestionRequest,
  inputSuggestionTimeoutMs,
  readInputSuggestion,
  readInputSuggestions,
} from '../core/input-suggestion.js';
import { encodeResponses } from '../core/openai-protocol.js';
import { NATIVE_PERSONA_FORMAT } from '../core/product.js';
import { countTextTokens } from '../core/text-tokens.js';
import * as transport from '../core/transport.js';
import { encodeVertex } from '../core/vertex-protocol.js';
import { createApp } from '../server/app.js';
import {
  mergeSuggestionHistory,
  readStoredInputSuggestions,
} from '../server/chat/input-suggestion-store.js';
import { maskForeignNames } from '../server/chat/input-suggestion-voice.js';
import { updateSceneContext } from '../server/chat/scene-context.js';
import { sceneCosts } from '../server/execution/task-trace.js';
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
  text: JSON.stringify({ suggestions: ['다음에 또 보자!\n\n  진짜로.', '잠깐, 그건 좀 다른데.'] }),
};

test('parser accepts 1 to 3 proposals, preserves line breaks, deduplicates and filters unsafe outputs', () => {
  expect(readInputSuggestions(completed)).toEqual([
    '다음에 또 보자!\n\n  진짜로.',
    '잠깐, 그건 좀 다른데.',
  ]);
  expect(readInputSuggestion(completed)).toBe('다음에 또 보자!\n\n  진짜로.');
  // Legacy single-suggestion payload remains supported.
  expect(
    readInputSuggestions({
      ...completed,
      text: JSON.stringify({ suggestion: '하나짜리 응답도 통과.' }),
    })
  ).toEqual(['하나짜리 응답도 통과.']);
  // Deduplication and max-3 cap
  expect(
    readInputSuggestions({
      ...completed,
      text: JSON.stringify({
        suggestions: ['첫째', '첫째', '둘째', '셋째', '넷째'],
      }),
    })
  ).toEqual(['첫째', '둘째', '셋째']);
  // Up to 1,000 Unicode code points allowed, 1,001 rejected
  expect(
    readInputSuggestion({
      ...completed,
      text: JSON.stringify({ suggestions: ['🌙'.repeat(1_000)] }),
    })
  ).toHaveLength(2_000);
  expect(
    readInputSuggestion({
      ...completed,
      text: JSON.stringify({ suggestions: ['가'.repeat(1_001)] }),
    })
  ).toBeNull();
  for (const text of [
    'plain text',
    "I'm sorry, I cannot help",
    'null',
    '[]',
    '{"suggestion":null}',
    '{"suggestions":[]}',
    '{"suggestion":"  "}',
    '{"suggestion":true}',
    '{"suggestion":"ok","why":"extra"}',
    '{"suggestions":["I cannot assist with that."]}',
    '{"suggestions":["죄송하지만 이 요청은 거절합니다."]}',
    '{"suggestions":["{{setvar::hidden::1}}"]}',
    '{"suggestions":["```json\\n{}"]}',
  ])
    expect(readInputSuggestions({ ...completed, text })).toEqual([]);
  for (const status of ['refused', 'partial', 'cancelled', 'error'] as const)
    expect(readInputSuggestions({ ...completed, status })).toEqual([]);
  expect(readInputSuggestions({ ...completed, refusal: 'BLOCKED' })).toEqual([]);
  expect(readInputSuggestions({ ...completed, error: { code: 'BAD' } })).toEqual([]);
  expect(
    readInputSuggestions({
      ...completed,
      toolCalls: [{ id: 'a', name: 'b', arguments: {} }],
    })
  ).toEqual([]);
});

test('Korean apologies remain dialogue unless they contain a helper refusal', () => {
  const dialogue = [
    '죄송합니다. 그 약속은 지키지 못했어요.',
    '죄송하지만 이 일은 제가...',
    '죄송하지만 그 부탁은 거절할게요.',
  ];
  const refusals = [
    '죄송하지만 해당 요청을 도와드릴 수 없습니다.',
    '죄송합니다. 이 내용은 작성할 수 없어요.',
    '죄송하지만 그 정보는 제공할 수 없습니다.',
    '죄송합니다, 해당 요청에 응할 수 없습니다.',
    '죄송하지만 이 요청은 거절합니다.',
  ];
  expect(
    readInputSuggestions({
      ...completed,
      text: JSON.stringify({ suggestions: [...refusals, ...dialogue] }),
    })
  ).toEqual(dialogue);
});

test('manual continuations allow the draft plus 1,000 code points through storage and rerolls', async () => {
  const draftPrefix = '🌙'.repeat(2_000);
  const first = draftPrefix + '가'.repeat(1_000);
  const second = draftPrefix + '나'.repeat(1_000);
  const { app, store, chat, configure, ask, target } = await setup((call) =>
    JSON.stringify({ suggestions: [first + 'x', call === 1 ? first : second] })
  );
  const head = completedSource(store, chat.id, '그는 문을 열었다.');
  const settings = await configure();
  const scope = target(head, settings.revision);
  const response = await ask({ ...scope, draftPrefix });
  expect(response.statusCode, response.body).toBe(200);
  expect(response.json().suggestions).toEqual([first]);
  expect((await ask({ ...scope, avoid: [first] })).statusCode).toBe(400);
  const reroll = await ask({ ...scope, draftPrefix, avoid: [first] });
  expect(reroll.statusCode, reroll.body).toBe(200);
  expect(reroll.json().stored.items).toEqual([first, second]);
  const saved = await app.inject(`/api/chats/${chat.id}/input-suggestion?sourceId=${head.id}`);
  expect(saved.json().draft).toMatchObject({ draftPrefix, items: [first, second], activeIndex: 1 });
});

test('only a standalone unlabelled or JSON fence can wrap a valid proposal', () => {
  const fence = (json: string, language = 'json') => ['```' + language, json, '```'].join('\r\n');
  for (const language of ['json', 'JSON', '']) {
    const text = '  \n' + fence(completed.text, language) + '\n ';
    expect(readInputSuggestions({ ...completed, text })).toEqual([
      '다음에 또 보자!\n\n  진짜로.',
      '잠깐, 그건 좀 다른데.',
    ]);
  }
  const valid = fence(completed.text);
  for (const text of [
    '제안입니다.\n' + valid,
    valid + '\n끝',
    valid + '\n' + valid,
    valid.slice(0, -1),
    fence(completed.text, 'js'),
    fence('{"suggestions":["ok"],"explanation":"no"}'),
    fence('{"suggestions":["{{setvar::hidden::1}}"]}'),
    fence('{"suggestions":["I cannot assist with that."]}'),
  ])
    expect(readInputSuggestions({ ...completed, text })).toEqual([]);
});

test('alignedPriorWindowStart keeps Zone-2 prefix stable across 7 of every 8 turns', () => {
  // Turns 1..32 keep start=0
  for (let total = 1; total <= 32; total++) {
    expect(alignedPriorWindowStart(total, total - 1)).toBe(0);
  }
  // Turn 33 slides once by 8 turns (global start = 8), staying at 8 through turn 40
  for (let total = 33; total <= 40; total++) {
    const availablePrior = 31;
    const globalAvailableStart = total - 1 - availablePrior;
    const offset = alignedPriorWindowStart(total, availablePrior);
    expect(globalAvailableStart + offset).toBe(8);
  }
  // Turn 41 slides to global start = 16
  expect(40 - 31 + alignedPriorWindowStart(41, 31)).toBe(16);
});

async function setup(
  reply: (call: number) => Promise<string> | string = () =>
    '{"suggestions":["CANDIDATE_CANARY","SECOND_CANDIDATE"]}'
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
    maxOutputTokens: 16_384,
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
      payload: {
        mode: 'manual',
        modelSource: 'custom',
        model: { id: model.id },
        effort: 'preset',
        voiceScope: 'pinned',
        examples: ['STYLE_CANARY'],
        ...patch,
      },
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
  return {
    app,
    store,
    peer,
    chat,
    bot,
    model,
    connection,
    settingsUrl,
    statsUrl,
    configure,
    ask,
    target,
  };
}

test('3-zone native multi-turn prompt preserves cache-stable spine, effort tiers and provider encoding', async () => {
  const { store, model } = await setup();
  const selected = store.product.modelSnapshot(model.id);
  const turns = Array.from({ length: 12 }, (_, index) => ({
    id: `src-${index}`,
    user: `user-${index}`,
    scene: '호숫가에 긴 그림자가 늘어졌다. '.repeat(320) + `last-${index}`,
  }));
  const request = inputSuggestionRequest(
    {
      ...selected,
      providerOptions: { tools: ['unexpected'], max_tokens: 65536 },
    },
    {
      persona: { title: '소라', profile: '말수가 적고 직설적인 반말을 쓴다.' },
      turns,
      totalVisibleTurns: turns.length,
      voicePalette: {
        pinnedExamples: ['알았어…'],
        earlierInThisChat: ['아까 그 얘기 다시 해봐.'],
        otherChatSamples: ['[인물] 쪽을 슬쩍 쳐다본다.'],
      },
      avoid: ['이미 거절된 문장'],
      draftPrefix: '잠깐만, 거기',
      effort: 'preset',
    }
  )!;
  expect(request.role).toBe('inputSuggestion');
  expect(request.stable.tools).toEqual([]);
  expect(request.generation?.maxOutputTokens).toBe(12_288);
  expect(request.providerOptions).toBeUndefined();
  expect(request.webSearch).toBeUndefined();
  expect(request.prompt).toBeDefined();
  const messages = request.prompt!.messages;
  expect(messages[0]?.role).toBe('system');
  expect(messages[0]?.content[0]).toMatchObject({
    type: 'text',
    text: expect.stringContaining('소라'),
  });
  expect(messages[0]?.content[0]).toMatchObject({
    type: 'text',
    text: expect.stringContaining('말수가 적고 직설적인'),
  });
  // Zone 2 prior turns are real alternating user/assistant messages with a cache anchor at the end
  expect(request.prompt!.cachePlan).toHaveLength(1);
  const anchorId = request.prompt!.cachePlan[0]!.afterMessageId;
  expect(anchorId).toBe('suggestion.t.src-10.s');
  // Zone 3 head turn and final prediction request come AFTER the cache anchor
  const anchorIndex = messages.findIndex((m) => m.id === anchorId);
  expect(messages[anchorIndex + 1]?.id).toBe('suggestion.head.src-11.u');
  expect(messages[anchorIndex + 2]?.id).toBe('suggestion.head.src-11.s');
  const finalMsg = messages.at(-1)!;
  expect(finalMsg.id).toBe('suggestion.request');
  expect(finalMsg.role).toBe('user');
  const finalText = finalMsg.content[0]!.type === 'text' ? finalMsg.content[0]!.text : '';
  expect(finalText).toContain('알았어…');
  expect(finalText).toContain('아까 그 얘기 다시 해봐.');
  expect(finalText).toContain('[인물] 쪽을 슬쩍 쳐다본다.');
  expect(finalText).toContain('이미 거절된 문장');
  expect(finalText).toContain('잠깐만, 거기');

  // Consecutive turn preserves byte-identical Zone 1 + Zone 2 prefix up to turn 10
  const nextTurnReq = inputSuggestionRequest(selected, {
    persona: { title: '소라', profile: '말수가 적고 직설적인 반말을 쓴다.' },
    turns: [...turns, { id: 'src-12', user: 'user-12', scene: '새로운 장면' }],
    totalVisibleTurns: turns.length + 1,
  })!;
  const beforePrefix = messages.slice(0, anchorIndex + 1);
  const afterPrefix = nextTurnReq.prompt!.messages.slice(0, anchorIndex + 1);
  expect(afterPrefix).toEqual(beforePrefix);
  expect(countTextTokens(JSON.stringify(request.prompt))).toBeLessThan(36_000);

  // Verify effort tiers and native wire encodings across Vertex, OpenAI Responses, Anthropic, Codex
  const baseSource = {
    turns: [
      { id: 't0', user: '문득 생각났다.', scene: '오래전의 약속이었다.' },
      { id: 't1', user: '그게 뭐였지?', scene: '창밖으로 눈이 내렸다.' },
    ],
  };
  const vertexHigh = inputSuggestionRequest(
    {
      ...selected,
      modelId: 'gemini-4-carbon',
      thinkingLevel: 'MEDIUM',
      connection: { ...selected.connection, protocol: 'vertex-gemini-v1' },
    },
    { ...baseSource, effort: 'high' }
  )!;
  const { body: vertexWire } = encodeVertex(vertexHigh, 'vertex-gemini-v1', {
    executionMode: 'realtime',
  });
  expect(vertexWire).toMatchObject({
    model: 'gemini-4-carbon',
    store: false,
    stream: true,
    generation_config: { thinking_level: 'high', max_output_tokens: 12_288 },
  });
  expect(vertexWire).not.toHaveProperty('tools');

  const vertexLow = inputSuggestionRequest(
    {
      ...selected,
      modelId: 'gemini-4-carbon',
      thinkingLevel: 'HIGH',
      connection: { ...selected.connection, protocol: 'vertex-gemini-v1' },
    },
    { ...baseSource, effort: 'low' }
  )!;
  expect(
    encodeVertex(vertexLow, 'vertex-gemini-v1', { executionMode: 'realtime' }).body
  ).toMatchObject({
    generation_config: { thinking_level: 'low' },
  });

  const openaiPreset = inputSuggestionRequest(
    {
      ...selected,
      modelId: 'gpt-6.3-astra',
      reasoningEffort: 'high',
      reasoningMode: 'pro',
      serviceTier: 'flex',
      connection: { ...selected.connection, protocol: 'openai-responses-v1' },
    },
    { ...baseSource, effort: 'preset' }
  )!;
  const { body: openaiWire } = encodeResponses(openaiPreset);
  expect(openaiWire).toMatchObject({
    service_tier: 'flex',
    reasoning: { effort: 'high' },
    prompt_cache_options: { mode: 'implicit' },
  });
  expect(openaiWire).not.toHaveProperty('reasoning.mode');

  const anthropicPreset = inputSuggestionRequest(
    {
      ...selected,
      modelId: 'claude-fable-5-2',
      outputEffort: 'high',
      connection: { ...selected.connection, protocol: 'anthropic-messages-v1' },
    },
    { ...baseSource, effort: 'preset' }
  )!;
  const { body: anthropicWire } = encodeAnthropic(anthropicPreset);
  expect(anthropicWire).toMatchObject({
    cache_control: { type: 'ephemeral' },
  });
  expect(JSON.stringify(anthropicWire)).toContain('cache_control');

  const codexTurn = buildCodexTurn(openaiPreset);
  expect(codexTurn.inputText).toContain('orderedMessages');
});

test('suggestions leave writer sampling presets intact while keeping service tier', async () => {
  const { store, model } = await setup();
  const selected = store.product.modelSnapshot(model.id);
  const source = { turns: [{ id: 's1', user: '돌아봐.', scene: '문이 열렸다.' }] };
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
    maxOutputTokens: 12_288,
    serviceTier: 'flex',
  });
  expect(writer.stopSequences).toEqual(['}', '\n']);
  expect(writer.temperature).toBe(1.9);
  const { body: google } = encodeVertex(request, 'google-gemini-v1', { executionMode: 'realtime' });
  expect(google).toMatchObject({ service_tier: 'flex' });
  for (const key of ['temperature', 'top_p', 'stop_sequences'])
    expect(google).not.toHaveProperty(`generation_config.${key}`);
});

test('no auto draft, no writing secrets or omitted scenes, only usage kept for ephemeral results', async () => {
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
    modelSource: 'follow-main',
    model: null,
    effort: 'preset',
    voiceScope: 'workspace',
    timeoutSeconds: null,
    revision: 0,
    examples: [],
  });
  expect((await ask({ ...scope, suggestionRevision: 0 })).statusCode).toBe(409);
  await configure();
  expect((await ask(scope, { draft: 'NEVER_SENT' })).statusCode).toBe(400);
  expect((await ask({ ...scope, trigger: 'auto', draftPrefix: 'NEVER_AUTO' })).statusCode).toBe(
    400
  );
  expect((await ask(scope, { trigger: 'auto' })).statusCode).toBe(409);
  expect((await ask(scope, { sourceHash: 'old' })).statusCode).toBe(409);
  expect((await ask(scope, { sourceId: first.id })).statusCode).toBe(409);
  expect((await ask(scope, { contextRevision: 0 })).statusCode).toBe(409);
  expect((await ask(scope, { frameRevision: 99 })).statusCode).toBe(409);
  expect((await ask(scope, { suggestionRevision: 999 })).statusCode).toBe(409);
  expect(peer.requests).toHaveLength(0);
  const result = await ask(scope);
  expect(result.statusCode, result.body).toBe(200);
  expect(result.json()).toEqual({
    suggestion: 'CANDIDATE_CANARY',
    suggestions: ['CANDIDATE_CANARY', 'SECOND_CANDIDATE'],
    stored: {
      draftPrefix: '',
      items: ['CANDIDATE_CANARY', 'SECOND_CANDIDATE'],
      activeIndex: 0,
      updatedAt: expect.any(String),
    },
  });
  expect(peer.requests).toHaveLength(1);
  const body = peer.requests[0]!.body;
  expect(body).not.toContain(originalRequest);
  expect(body).not.toMatch(/BOT_PRIVATE|OMITTED|ASSET_CANARY|NEVER_SENT/u);
  const sentMessages = JSON.parse(body).prompt.messages as {
    role: string;
    content: { text: string }[];
  }[];
  expect(
    sentMessages.some((m) => m.role === 'assistant' && m.content[0]?.text === 'Allowed scene')
  ).toBe(true);
  expect(
    sentMessages.some((m) => m.role === 'user' && m.content[0]?.text === 'UPDATED_REQUEST_CANARY')
  ).toBe(true);
  expect(
    sentMessages.some((m) => m.role === 'assistant' && m.content[0]?.text === 'SCENE_CANARY')
  ).toBe(true);
  expect(sentMessages.at(-1)?.content[0]?.text).toContain('STYLE_CANARY');

  // Manual draftPrefix and avoid work on manual trigger
  const draftResult = await ask({
    ...scope,
    draftPrefix: '손을 뻗어 보지만',
    avoid: ['CANDIDATE_CANARY'],
  });
  expect(draftResult.statusCode, draftResult.body).toBe(200);
  const secondFinal = JSON.parse(peer.requests[1]!.body).prompt.messages.at(-1).content[0].text;
  expect(secondFinal).toContain('손을 뻗어 보지만');
  expect(secondFinal).toContain('CANDIDATE_CANARY');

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
  expect(scene.sceneCost.attemptCount).toBe(2);
  const { date, timeZone } = usageReportDate(new Date().toISOString());
  expect(JSON.stringify(usageReport(store, { from: date, to: date, timeZone }))).toContain(
    'input-suggestion'
  );
  expect(JSON.stringify(store.run(head.runId).snapshot)).not.toContain('STYLE_CANARY');
  expect(store.chat(chat.id).headRevision).toBe(head.id);
  expect(store.history(head.id)).toHaveLength(3);
});

test('follow-main model inheritance, persona profile excerpt, completed translations, and dynamic 3-ring voice masking', async () => {
  const { app, store, peer, chat, model, connection, configure, ask, target } = await setup();
  const pinnedMain = store.product.model({
    title: 'Pinned chat main',
    modelId: 'pinned-main-model',
    connectionId: connection.id,
    maxOutputTokens: 16_384,
    temperature: null,
    tokenizer: 'openai-o200k',
  });
  const globalMain = store.product.model({
    title: 'Global main',
    modelId: 'global-main-model',
    connectionId: connection.id,
    maxOutputTokens: 16_384,
    temperature: null,
    tokenizer: 'openai-o200k',
  });
  const workspaceRes = await app.inject('/api/model-workspace');
  expect(workspaceRes.statusCode).toBe(200);
  const workspace = workspaceRes.json();
  const saveWs = await app.inject({
    method: 'PUT',
    url: '/api/model-workspace',
    payload: {
      expectedRevision: workspace.revision,
      routes: { main: { id: globalMain.id }, translation: null },
      titleModel: null,
      translationPolicy: workspace.translationPolicy,
    },
  });
  expect(saveWs.statusCode, saveWs.body).toBe(200);

  // Attach native persona with profileMd and library-only note (note MUST NOT leak)
  const persona = store.product.content({
    kind: 'persona',
    format: NATIVE_PERSONA_FORMAT,
    title: '은하',
    description: '',
    persona: {
      version: 1,
      profileMd: '무심하지만 따뜻한 말투의 기사.',
      note: 'PRIVATE_LIBRARY_NOTE_CANARY',
      images: [],
    },
  });
  const currentProfile = store.profiles.get(chat.id, chat);
  store.profiles.update(chat.id, {
    expectedRevision: currentProfile.revision,
    pinned: { ...currentProfile.pinned, mainModel: { id: pinnedMain.id } },
    packageAttachments: [
      ...(currentProfile.packageAttachments ?? []),
      { id: persona.id, revision: persona.revision, role: 'persona' },
    ],
  });

  // Create another bot + chat with a foreign character name that should be masked in workspace voice scope
  const foreignBot = store.product.content(
    fixtureBotInput('칼리온 연대기', 'FOREIGN_SECRET_CANARY')
  );
  const foreignChat = createFixtureChat(store, 'Other Story', { botId: foreignBot.id });
  const foreignScene = completedSource(store, foreignChat.id, 'FOREIGN_SCENE_TEXT_MUST_NOT_LEAK');
  updateSceneContext(store, foreignScene.id, {
    expectedRevision: 0,
    requestText: '칼리온 연대기 쪽으로 걸어가며 "야, 기다려!" 하고 외친다.',
  });
  const excludedForeign = completedSource(store, foreignChat.id, 'Other scene 2');
  updateSceneContext(store, excludedForeign.id, {
    expectedRevision: 0,
    requestText: 'EXCLUDED_FOREIGN_REQUEST_CANARY',
    requestEnabled: false,
  });

  // Create a scene in current chat + a valid completed translation
  const head = completedSource(store, chat.id, 'The rain fell softly over the harbor.');
  const headMeta = store.sourceMetadata(head.id);
  const jobId = 'job-trans-1';
  store.db
    .prepare(
      `INSERT INTO jobs(id,chat_id,source_revision,source_hash,kind,status,generation,created_at,updated_at,revision)
       VALUES(?,?,?,?,'translation','completed',1,datetime('now'),datetime('now'),1)`
    )
    .run(jobId, chat.id, head.id, headMeta.hash);
  store.db
    .prepare(
      `INSERT INTO job_results(job_id,generation,result,created_at) VALUES(?,1,?,datetime('now'))`
    )
    .run(
      jobId,
      JSON.stringify({
        mock: false,
        sourceRevision: head.id,
        sourceHash: headMeta.hash,
        text: '항구 위로 빗방울이 잔잔하게 내렸다.',
      })
    );

  // Configure follow-main + workspace dynamic voice scope
  await configure({
    mode: 'manual',
    modelSource: 'follow-main',
    model: null,
    voiceScope: 'workspace',
    examples: ['고정 예시야.'],
  });

  const res = await ask(target(head));
  expect(res.statusCode, res.body).toBe(200);
  const wire = JSON.parse(peer.requests[0]!.body);
  // Uses pinned chat main model
  expect(wire.modelId).toBe('pinned-main-model');
  const wireText = JSON.stringify(wire.prompt.messages);
  // Persona profile included, library-only note excluded
  expect(wireText).toContain('무심하지만 따뜻한 말투의 기사.');
  expect(wireText).not.toContain('PRIVATE_LIBRARY_NOTE_CANARY');
  // Completed translation used by default
  expect(wireText).toContain('항구 위로 빗방울이 잔잔하게 내렸다.');
  expect(wireText).not.toContain('The rain fell softly over the harbor.');
  // Foreign chat request sampled with foreign bot title masked, excluded request & scene text omitted
  expect(wireText).toContain('[인물] 쪽으로 걸어가며');
  expect(wireText).not.toContain('칼리온 연대기');
  expect(wireText).not.toContain('FOREIGN_SECRET_CANARY');
  expect(wireText).not.toContain('FOREIGN_SCENE_TEXT_MUST_NOT_LEAK');
  expect(wireText).not.toContain('EXCLUDED_FOREIGN_REQUEST_CANARY');
  // Pinned example also included
  expect(wireText).toContain('고정 예시야.');

  // preferTranslation=false uses original scene text
  const origRes = await ask({ ...target(head), preferTranslation: false });
  expect(origRes.statusCode, origRes.body).toBe(200);
  expect(JSON.stringify(JSON.parse(peer.requests[1]!.body).prompt.messages)).toContain(
    'The rain fell softly over the harbor.'
  );

  // Unpinning chat main model falls back to global main model
  const updatedProfile = store.profiles.get(chat.id, chat);
  store.profiles.update(chat.id, {
    expectedRevision: updatedProfile.revision,
    pinned: {},
  });
  const globalRes = await ask(target(head));
  expect(globalRes.statusCode, globalRes.body).toBe(200);
  expect(JSON.parse(peer.requests[2]!.body).modelId).toBe('global-main-model');

  // Deleting an unrelated custom model does not turn off follow-main mode
  deleteLibraryItem(store, 'model', model.id, { expectedRevision: model.revision });
  expect((await ask(target(head))).statusCode).toBe(200);
});

test('omitted scenes, flashback anchors and a different chat never supply evidence in pinned scope or consume the frame', async () => {
  const { store, peer, chat, configure, ask, target } = await setup();
  const other = createFixtureChat(store, 'Other');
  completedSource(store, other.id, 'SIBLING_SECRET');
  const past = completedSource(store, chat.id, 'FLASHBACK_SECRET');
  const head = completedSource(store, chat.id, 'Present day');
  store.transaction(() =>
    store.narrativeLedger.recordSceneOverrideInTransaction(chat.id, past.id, { kind: 'omitted' })
  );
  await configure({ voiceScope: 'pinned' });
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

test('exclusions do not displace the thirty-two most recent visible turns', async () => {
  const { store, peer, chat, configure, ask, target } = await setup();
  for (let i = 0; i < 33; i++) completedSource(store, chat.id, 'visible-' + i);
  for (let i = 0; i < 10; i++) {
    const scene = completedSource(store, chat.id, 'hidden-' + i);
    if (i % 2) updateSceneContext(store, scene.id, { expectedRevision: 0, sceneEnabled: false });
    else
      store.transaction(() =>
        store.narrativeLedger.recordSceneOverrideInTransaction(chat.id, scene.id, {
          kind: 'omitted',
        })
      );
  }
  const head = completedSource(store, chat.id, 'visible-33');
  await configure({ voiceScope: 'pinned', examples: [] });
  expect((await ask(target(head))).statusCode).toBe(200);
  const messages = JSON.parse(peer.requests[0]!.body).prompt.messages as {
    role: string;
    content: { text: string }[];
  }[];
  const scenes = messages
    .filter((m) => m.role === 'assistant')
    .map((m) => m.content[0]?.text ?? '');
  // 34 visible scenes total -> chunk-aligned start = 8 -> prior 8..32 (25 turns) + head 33 = 26 scenes
  expect(scenes[0]).toBe('visible-8');
  expect(scenes.at(-1)).toBe('visible-33');
  expect(scenes.some((s) => s.includes('hidden-'))).toBe(false);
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
  await configure({ mode: 'auto', voiceScope: 'off', examples: [] });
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
  expect(result.json()).toEqual({ suggestion: null, suggestions: [], stored: null });
  expect((await ask(scope)).statusCode).toBe(409);
  expect(peer.requests).toHaveLength(1);
  queued(store, chat.id);
  expect((await ask(target(head))).statusCode).toBe(409);
  expect(peer.requests).toHaveLength(1);
});

test('concurrent requests, late edits, legacy settings upgrade and deleted custom models behave safely', async () => {
  let finish!: (text: string) => void;
  const wait = new Promise<string>((resolve) => {
    finish = resolve;
  });
  const { app, store, peer, chat, model, configure, ask, target, settingsUrl, statsUrl } =
    await setup(() => wait);
  const prior = completedSource(store, chat.id, 'Former scene');
  const head = completedSource(store, chat.id);

  // Legacy settings stored without modelSource/effort/voiceScope load cleanly
  store.db
    .prepare(
      `INSERT INTO app_metadata(key,value) VALUES('input-suggestion-settings',?)
       ON CONFLICT(key) DO UPDATE SET value=excluded.value`
    )
    .run(
      JSON.stringify({ revision: 3, mode: 'manual', model: { id: model.id }, examples: ['LEGACY'] })
    );
  expect((await app.inject(settingsUrl)).json()).toEqual({
    revision: 3,
    mode: 'manual',
    modelSource: 'custom',
    model: { id: model.id },
    effort: 'preset',
    voiceScope: 'workspace',
    timeoutSeconds: null,
    examples: ['LEGACY'],
  });

  await configure({ expectedRevision: 3 });
  const first = ask(target(head, 4)).then((response) => response);
  try {
    await expect.poll(() => peer.requests.length).toBe(1);
    expect((await ask(target(head, 4))).statusCode).toBe(409);
    updateSceneContext(store, prior.id, { expectedRevision: 0, sceneEnabled: false });
  } finally {
    finish(completed.text);
  }
  expect((await first).statusCode).toBe(409);
  expect(peer.requests).toHaveLength(1);
  deleteLibraryItem(store, 'model', model.id, { expectedRevision: model.revision });
  expect((await app.inject(settingsUrl)).json()).toMatchObject({
    mode: 'off',
    modelSource: 'custom',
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

test('custom timeoutSeconds validates bounds, preserves across omitted updates, and caps with model timeout', async () => {
  expect(inputSuggestionTimeoutMs('preset', null)).toBe(120_000);
  expect(inputSuggestionTimeoutMs('low', null)).toBe(120_000);
  expect(inputSuggestionTimeoutMs('high', null)).toBe(120_000);
  expect(inputSuggestionTimeoutMs('low', 90)).toBe(90_000);

  const { app, store, chat, model, connection, settingsUrl, configure, ask, target } =
    await setup();
  const head = completedSource(store, chat.id);

  // Reject out-of-range and non-integer values
  for (const invalid of [4, 301, 12.5, 0, -5]) {
    const res = await app.inject({
      method: 'PUT',
      url: settingsUrl,
      payload: {
        mode: 'manual',
        modelSource: 'custom',
        model: { id: model.id },
        effort: 'preset',
        voiceScope: 'pinned',
        timeoutSeconds: invalid,
        examples: [],
      },
    });
    expect(res.statusCode).toBe(400);
  }

  // Save custom timeout (90s)
  const saved = await configure({ effort: 'low', timeoutSeconds: 90, examples: [] });
  expect(saved.timeoutSeconds).toBe(90);

  // Omitting timeoutSeconds preserves previously stored value
  const preserved = await configure({ effort: 'high', examples: [] });
  expect(preserved.timeoutSeconds).toBe(90);

  // Provider call receives custom timeout (90_000ms)
  const execute = vi
    .spyOn(transport, 'executeProvider')
    .mockResolvedValue({ ...uncertainAttemptResult(), ...completed });
  try {
    expect((await ask(target(head, preserved.revision))).statusCode).toBe(200);
    expect(execute).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ timeoutMs: 90_000 })
    );

    // Shorter model preset timeout still caps suggestion timeout
    const shortModel = store.product.model({
      title: 'Short timeout model',
      modelId: 'short-model',
      connectionId: connection.id,
      maxOutputTokens: 4_096,
      temperature: null,
      timeoutMs: 12_000,
      tokenizer: 'openai-o200k',
    });
    const withShort = await configure({ model: { id: shortModel.id }, timeoutSeconds: 90 });
    expect((await ask(target(head, withShort.revision))).statusCode).toBe(200);
    expect(execute).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ timeoutMs: 12_000 })
    );

    // Clearing timeoutSeconds back to null restores default (120_000ms)
    const reset = await configure({
      model: { id: model.id },
      effort: 'low',
      timeoutSeconds: null,
    });
    expect(reset.timeoutSeconds).toBeNull();
    expect((await ask(target(head, reset.revision))).statusCode).toBe(200);
    expect(execute).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ timeoutMs: 120_000 })
    );
  } finally {
    execute.mockRestore();
  }
});

test('real provider timeout records TIMEOUT (not CANCELLED) in attempts and returns 504', async () => {
  let release!: (text: string) => void;
  const hang = new Promise<string>((resolve) => {
    release = resolve;
  });
  const { store, chat, connection, configure, ask, target } = await setup(() => hang);
  const head = completedSource(store, chat.id);
  const fastTimeoutModel = store.product.model({
    title: 'Fast timeout fixture',
    modelId: 'fast-timeout-model',
    connectionId: connection.id,
    maxOutputTokens: 4_096,
    temperature: null,
    timeoutMs: 120,
    tokenizer: 'openai-o200k',
  });
  const saved = await configure({ model: { id: fastTimeoutModel.id }, examples: [] });
  try {
    const res = await ask(target(head, saved.revision));
    expect(res.statusCode).toBe(504);
    expect(res.json().code).toBe('INPUT_SUGGESTION_TIMEOUT');
    const row = store.db
      .prepare(
        `SELECT status, error FROM attempts
         WHERE chat_id=? AND usage_kind='input-suggestion'
         ORDER BY rowid DESC LIMIT 1`
      )
      .get(chat.id) as { status: string; error: string } | undefined;
    expect(row).toEqual({ status: 'error', error: 'TIMEOUT' });
  } finally {
    release(completed.text);
  }
});

test('small context budgets, consecutive omitted user turns, draft echo filtering, single-pass masking and inactive branch exclusion', async () => {
  const { store, peer, chat, bot, model, configure, ask, target } = await setup();
  const selected = store.product.modelSnapshot(model.id);

  // P1-2: Small 8,192-token input limit with max avoid + draftPrefix stays strictly inside assertContextBudget (1.1x)
  const smallModel = {
    ...selected,
    contextWindow: 12_288,
    maxOutputTokens: 4_096,
  };
  const tightReq = inputSuggestionRequest(smallModel, {
    persona: { title: '소라', profile: '긴 페르소나 설명. '.repeat(200) },
    turns: Array.from({ length: 10 }, (_, idx) => ({
      id: `t-${idx}`,
      user: '짧은 요청 '.repeat(120),
      scene: '길고 치밀한 장면 묘사. '.repeat(400),
    })),
    avoid: Array.from({ length: 8 }, (_, idx) => `거절된 긴 후보 ${idx} `.repeat(80)),
    draftPrefix: '이어 쓰고 싶은 초안 내용 '.repeat(90),
    voicePalette: {
      pinnedExamples: ['긴 고정 예시 '.repeat(80)],
      otherChatSamples: Array.from({ length: 12 }, (_, idx) => `타 작품 샘플 ${idx} `.repeat(40)),
    },
  });
  expect(tightReq).not.toBeNull();
  expect(() =>
    assertContextBudget(
      {
        protocol: 'fixture-sse-v1',
        role: tightReq!.role,
        stable: tightReq!.stable,
        modelId: tightReq!.modelId,
        generation: tightReq!.generation,
        input: tightReq!.input,
        prompt: tightReq!.prompt,
      },
      tightReq!.contextBudget
    )
  ).not.toThrow();

  // P1-3: Consecutive omitted user turns never produce adjacent assistant messages
  const altReq = inputSuggestionRequest(selected, {
    turns: [
      { id: 'dup/1', user: '', scene: '오프닝 장면이다.' },
      { id: 'dup:1', user: '', scene: '두 번째 장면이다.' },
      { id: 'dup_1', user: '', scene: '세 번째 장면이다.' },
    ],
  })!;
  const roles = altReq.prompt!.messages.map((m) => m.role);
  for (let i = 1; i < roles.length; i++) {
    expect(!(roles[i - 1] === 'assistant' && roles[i] === 'assistant')).toBe(true);
  }
  // P2-5: Sanitized colliding IDs stay unique
  const ids = altReq.prompt!.messages.map((m) => m.id);
  expect(new Set(ids).size).toBe(ids.length);

  // P2-2: Draft-echo candidates matching draftPrefix are filtered out
  expect(
    readInputSuggestions(
      {
        ...completed,
        text: JSON.stringify({
          suggestions: ['  잠깐, 거기  ', '잠깐, 거기 서 봐요.'],
        }),
      },
      { draftPrefix: '잠깐, 거기' }
    )
  ).toEqual(['잠깐, 거기 서 봐요.']);

  // P2-1: Single-pass masking avoids double-masking "[인물]" and handles hyphenated names
  expect(maskForeignNames('카일-X와 인물에게 말한다.', ['카일-X', '인물'], new Set())).toBe(
    '[인물]와 [인물]에게 말한다.'
  );

  // P1-1: Same-bot alternate playthrough names are masked, and inactive/omitted scenes in other chats are excluded
  const siblingChat = createFixtureChat(store, 'Same Bot Run 1', { botId: bot.id });
  const activeRun1 = completedSource(store, siblingChat.id, 'Run 1 active scene');
  updateSceneContext(store, activeRun1.id, {
    expectedRevision: 0,
    requestText: 'Test의 비밀 표식을 확인해 보자.',
  });
  const omittedRun1 = completedSource(store, siblingChat.id, 'Run 1 omitted scene');
  updateSceneContext(store, omittedRun1.id, {
    expectedRevision: 0,
    requestText: 'OMITTED_OTHER_CHAT_CANARY',
  });
  store.transaction(() =>
    store.narrativeLedger.recordSceneOverrideInTransaction(siblingChat.id, omittedRun1.id, {
      kind: 'omitted',
    })
  );
  // Create a rewound/abandoned sibling branch scene that is not on siblingChat.head_revision
  const abandonedId = 'abandoned-branch-src';
  store.db
    .prepare(
      `INSERT INTO sources(id,chat_id,run_id,parent_revision,text,hash,created_at,request_text,is_opening)
       VALUES(?,?,NULL,?,'Abandoned scene',?,datetime('now'),'ABANDONED_BRANCH_CANARY',0)`
    )
    .run(abandonedId, siblingChat.id, activeRun1.id, 'a'.repeat(64));

  const head = completedSource(store, chat.id, 'New playthrough scene');
  await configure({ voiceScope: 'work', examples: [] });
  const res = await ask(target(head));
  expect(res.statusCode, res.body).toBe(200);
  const wireText = JSON.stringify(JSON.parse(peer.requests[0]!.body).prompt.messages);
  // Same-bot other-chat bot title is masked so alternate playthrough spoilers don't leak real names
  expect(wireText).toContain('[인물]의 비밀 표식을 확인해 보자.');
  expect(wireText).not.toContain('OMITTED_OTHER_CHAT_CANARY');
  expect(wireText).not.toContain('ABANDONED_BRANCH_CANARY');
});

test('mergeSuggestionHistory deduplicates, focuses newest batch, and caps at maxHistory', () => {
  expect(mergeSuggestionHistory(['첫 번째', '두 번째'], ['두 번째', '세 번째', '네 번째'])).toEqual(
    {
      items: ['첫 번째', '두 번째', '세 번째', '네 번째'],
      activeIndex: 2,
    }
  );
  // All duplicates keep order and point at the first returned match
  expect(mergeSuggestionHistory(['첫 번째', '두 번째'], ['  두   번째 '])).toEqual({
    items: ['첫 번째', '두 번째'],
    activeIndex: 1,
  });
  // Overflow trims oldest candidates first and adjusts activeIndex accordingly
  const existing = Array.from({ length: 11 }, (_, i) => `후보-${i + 1}`);
  const capped = mergeSuggestionHistory(existing, ['후보-12', '후보-13', '후보-14'], 12);
  expect(capped.items).toHaveLength(12);
  expect(capped.items[0]).toBe('후보-3');
  expect(capped.items.at(-1)).toBe('후보-14');
  expect(capped.activeIndex).toBe(9);
  expect(capped.items[capped.activeIndex]).toBe('후보-12');
});

test('stored suggestions persist in SQLite, accumulate rerolls, isolate empty/draft slots, invalidate on source edits, and prune old scenes', async () => {
  let callIndex = 0;
  const batches = [
    JSON.stringify({ suggestions: ['첫 제안 A', '첫 제안 B'] }),
    JSON.stringify({ suggestions: ['첫 제안 B', '리롤 제안 C'] }),
    JSON.stringify({ suggestions: ['초안 완성 1'] }),
    JSON.stringify({ suggestions: ['초안 완성 2'] }),
    JSON.stringify({ suggestions: ['수정된 장면용 새 제안'] }),
  ];
  const { app, store, chat, configure, ask, target } = await setup(
    () => batches[callIndex++] ?? JSON.stringify({ suggestions: [`추가 제안 ${callIndex}`] })
  );
  const head = completedSource(store, chat.id, '항구에 안개가 깔렸다.');
  const savedSettings = await configure({ voiceScope: 'off', examples: [] });
  const readUrl = `/api/chats/${chat.id}/input-suggestion?sourceId=${head.id}`;

  // Empty before any generation
  expect((await app.inject(readUrl)).json()).toEqual({
    sourceId: head.id,
    sourceHash: head.hash,
    empty: null,
    draft: null,
  });

  // Initial empty-composer suggestion is persisted
  const first = await ask(target(head, savedSettings.revision));
  expect(first.statusCode, first.body).toBe(200);
  expect(first.json().stored).toMatchObject({
    draftPrefix: '',
    items: ['첫 제안 A', '첫 제안 B'],
    activeIndex: 0,
  });

  // Reroll accumulates onto the same empty slot and focuses the newly generated candidate
  const second = await ask({
    ...target(head, savedSettings.revision),
    avoid: ['첫 제안 A', '첫 제안 B'],
  });
  expect(second.statusCode, second.body).toBe(200);
  expect(second.json().stored).toMatchObject({
    draftPrefix: '',
    items: ['첫 제안 A', '첫 제안 B', '리롤 제안 C'],
    activeIndex: 2,
  });

  // Draft continuation stores into the separate draft slot without clobbering empty slot
  const draftFirst = await ask({
    ...target(head, savedSettings.revision),
    draftPrefix: '등대 쪽으로',
  });
  expect(draftFirst.statusCode, draftFirst.body).toBe(200);
  expect(draftFirst.json().stored).toMatchObject({
    draftPrefix: '등대 쪽으로',
    items: ['초안 완성 1'],
    activeIndex: 0,
  });
  const draftReroll = await ask({
    ...target(head, savedSettings.revision),
    draftPrefix: '등대 쪽으로',
    avoid: ['초안 완성 1'],
  });
  expect(draftReroll.statusCode, draftReroll.body).toBe(200);
  expect(draftReroll.json().stored).toMatchObject({
    draftPrefix: '등대 쪽으로',
    items: ['초안 완성 1', '초안 완성 2'],
    activeIndex: 1,
  });

  // GET returns both isolated slots
  const both = (await app.inject(readUrl)).json();
  expect(both.empty.items).toEqual(['첫 제안 A', '첫 제안 B', '리롤 제안 C']);
  expect(both.empty.activeIndex).toBe(2);
  expect(both.draft.draftPrefix).toBe('등대 쪽으로');
  expect(both.draft.items).toEqual(['초안 완성 1', '초안 완성 2']);
  expect(both.draft.activeIndex).toBe(1);

  // Editing the scene changes source_hash -> old suggestions automatically invalidated on read
  const edited = await app.inject({
    method: 'PUT',
    url: `/api/sources/${head.id}/text`,
    payload: { text: '항구에 거센 바람이 불었다.', expectedRevision: 0 },
  });
  expect(edited.statusCode, edited.body).toBe(200);
  const editedHash = edited.json().hash as string;
  expect((await app.inject(readUrl)).json()).toEqual({
    sourceId: head.id,
    sourceHash: editedHash,
    empty: null,
    draft: null,
  });

  // Saving for the edited scene replaces stale items instead of accumulating across hashes
  const afterEdit = await ask({
    ...target({ id: head.id, hash: editedHash }, savedSettings.revision),
  });
  expect(afterEdit.statusCode, afterEdit.body).toBe(200);
  expect(afterEdit.json().stored).toMatchObject({
    draftPrefix: '',
    items: ['수정된 장면용 새 제안'],
    activeIndex: 0,
  });

  // Generating across >8 distinct scenes prunes oldest scenes per chat to bound table growth
  for (let i = 0; i < 10; i++) {
    const nextScene = completedSource(store, chat.id, `장면 ${i + 2}`);
    const res = await ask(target(nextScene, savedSettings.revision));
    expect(res.statusCode, res.body).toBe(200);
  }
  const distinctScenes = store.db
    .prepare('SELECT COUNT(DISTINCT source_id) AS n FROM chat_input_suggestions WHERE chat_id=?')
    .get(chat.id) as { n: number };
  expect(distinctScenes.n).toBeLessThanOrEqual(8);

  // Direct store read defaults to current chat head when sourceId is omitted
  const currentHead = store.chat(chat.id).headRevision!;
  const headRead = readStoredInputSuggestions(store, chat.id);
  expect(headRead.sourceId).toBe(currentHead);
  expect(headRead.empty?.items.length).toBe(1);
});
