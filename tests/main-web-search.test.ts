import { readerOperations } from '#contracts/operations';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  DEFAULT_CHAT_GENERATION_DEFAULTS,
  normalizeChatSettings,
  webSearchEnabled,
} from '../core/chat-settings.js';
import { webSearchCapability, resolveMainWebSearchTarget } from '../core/web-search.js';
import { defaultProfile, type ModelSnapshot, type ProviderProtocol } from '../core/product.js';
import { WEB_SEARCH_TOOL_NAME } from '../core/read-tools.js';
import type { Json, ProviderResult, WireRecord } from '../core/transport.js';
import {
  emptyUsage,
  type ReaderRun,
  type Run,
  type RunSnapshot,
  type ToolEvent,
} from '../core/types.js';
import { encodeVertex } from '../core/vertex-protocol.js';
import {
  chatGenerationDefaults,
  resolveRunSettings,
  saveChatGenerationDefaults,
} from '../server/chat/chat-generation-defaults.js';
import { readerDetail, readerRuns } from '../server/chat/reader.js';
import { releaseCompletedRunInputs } from '../server/execution/execution-retention.js';
import { settleSnapshot } from '../server/execution/execution-snapshot.js';
import { buildMainProviderRequest } from '../server/execution/main-request.js';
import { buildMainWebSearchSubRequest } from '../server/execution/main-web-search.js';
import { runMain, type MainHooks } from '../server/execution/model-runner.js';
import { chatTraceCalls } from '../server/execution/task-trace.js';
import {
  applyHelperSettingsUpdate,
  readHelperSettings,
} from '../server/helper/helper-settings-tools.js';
import { compileSnapshotPrompt } from '../server/library/prompt-snapshot.js';
import { prepareNativeRisuRun } from '../server/risu/risu-native-run.js';
import { Store } from '../server/store.js';
import { SceneInspector } from '../web/features/reader/SceneInspector.js';
import { queryKeys } from '../web/lib/query-client.js';
import { createFixtureChat } from './fixtures/chat.js';
import { loopbackProvider, sse, writeSse } from './fixtures/loopback-provider.js';
import { nativePrompt } from './fixtures/native-prompt.js';
import { createTestStore, queued } from './fixtures/story.js';

const closes: (() => Promise<void>)[] = [];
const stores: Store[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  for (const close of closes.splice(0).reverse()) await close();
  for (const store of stores.splice(0)) store.close();
});

function createTempStore(): Store {
  const store = createTestStore();
  stores.push(store);
  return store;
}

function makeModelSnapshot(
  protocol: ProviderProtocol,
  modelId: string,
  endpoint: string,
  overrides: Partial<ModelSnapshot> = {}
): ModelSnapshot {
  return {
    id: `model-${protocol}-${modelId}`,
    revision: 1,
    title: `${protocol}:${modelId}`,
    connectionId: `conn-${protocol}`,
    modelId,
    maxOutputTokens: 16_384,
    temperature: null,
    ...(protocol === 'google-gemini-v1' || protocol === 'vertex-gemini-v1'
      ? { thinkingLevel: 'HIGH' as const }
      : {}),
    ...(protocol === 'openai-responses-v1' ? { reasoningEffort: 'high' as const } : {}),
    ...(protocol === 'anthropic-messages-v1'
      ? { thinkingMode: 'adaptive' as const, outputEffort: 'high' as const }
      : {}),
    connection: {
      id: `conn-${protocol}`,
      revision: 1,
      title: protocol,
      protocol,
      endpoint,
      credentialRef: protocol === 'codex-app-server-v1' ? undefined : 'TEST_API_KEY',
      enabled: true,
      catalog: [],
      catalogError: null,
    },
    ...overrides,
  };
}

async function makeSemanticSnapshot(
  mainModel: ModelSnapshot,
  extraProfile: Partial<NonNullable<RunSnapshot['profile']>> = {}
): Promise<RunSnapshot> {
  const chatId = 'chat-web-search';
  const program = nativePrompt('Write vivid Korean literary fiction.');
  const profile: NonNullable<RunSnapshot['profile']> = {
    ...defaultProfile(chatId),
    models: { main: mainModel },
    promptPresets: {
      main: {
        id: 'preset-main',
        revision: 1,
        title: 'Main',
        role: 'main',
        program,
      },
    },
    ...extraProfile,
  };
  const prepared = await prepareNativeRisuRun({
    chatId,
    parentRevision: null,
    settingsRevision: 1,
    settings: { maxCalls: 4 },
    request: '1920년대 경성역 플랫폼의 겨울 아침 풍경을 묘사해 줘.',
    history: [],
    resources: [
      {
        id: 'lore-station',
        chatId,
        revision: 1,
        kind: 'lore',
        title: '경성역 메모',
        description: '붉은 벽돌과 돔 지붕',
        text: '경성역 본관은 붉은 벽돌과 석재 장식으로 지어졌다.',
        loading: 'discoverable',
      },
    ],
    logicalHistory: [],
    profile,
  });
  return compileSnapshotPrompt(prepared);
}

describe('main web.search capability, settings, and prefix cache invariance', () => {
  test('defaults to enabled, supports Gemini 2/3/4 + Responses + Anthropic + Codex, and falls back to selectionRevisionModel or contextModel for unsupported main protocols', async () => {
    expect(DEFAULT_CHAT_GENERATION_DEFAULTS.webSearch).toBe(true);
    expect(webSearchEnabled(undefined)).toBe(true);
    expect(webSearchEnabled({})).toBe(true);
    expect(webSearchEnabled({ webSearch: true })).toBe(true);
    expect(webSearchEnabled({ webSearch: false })).toBe(false);
    expect(normalizeChatSettings({ maxCalls: 4, webSearch: false })).toEqual({
      maxCalls: 4,
      webSearch: false,
    });
    expect(() => normalizeChatSettings({ maxCalls: 4, webSearch: 'yes' })).toThrow(
      'Invalid web search setting'
    );

    expect(webSearchCapability('google-gemini-v1', 'gemini-3.8-flash').supported).toBe(true);
    expect(webSearchCapability('vertex-gemini-v1', 'gemini-2.5-pro').supported).toBe(true);
    expect(webSearchCapability('vertex-gemini-v1', 'gemini-4-carbon').supported).toBe(true);
    expect(webSearchCapability('openai-responses-v1', 'gpt-6.2-sol').supported).toBe(true);
    expect(webSearchCapability('anthropic-messages-v1', 'claude-fable-5-2').supported).toBe(true);
    expect(webSearchCapability('codex-app-server-v1', 'gpt-5.6-sol').supported).toBe(true);
    expect(webSearchCapability('deepseek-chat-v1', 'deepseek-v4-pro').supported).toBe(false);
    expect(webSearchCapability('openai-chat-v1', 'gpt-5.6-sol').supported).toBe(false);

    const deepseekMain = makeModelSnapshot(
      'deepseek-chat-v1',
      'deepseek-v4-pro',
      'https://api.deepseek.com/v1'
    );
    const geminiRevision = makeModelSnapshot(
      'google-gemini-v1',
      'gemini-3.8-flash',
      'https://generativelanguage.googleapis.com/v1beta'
    );
    const responsesContext = makeModelSnapshot(
      'openai-responses-v1',
      'gpt-5.6-sol',
      'https://api.openai.com/v1/responses'
    );

    const noFallbackSnap = await makeSemanticSnapshot(deepseekMain);
    expect(resolveMainWebSearchTarget(noFallbackSnap.profile)).toBeUndefined();
    expect(
      buildMainProviderRequest(noFallbackSnap).request.stable.tools.map((t) => t.name)
    ).not.toContain(WEB_SEARCH_TOOL_NAME);

    const revisionFallbackSnap = await makeSemanticSnapshot(deepseekMain, {
      selectionRevisionModel: geminiRevision,
      contextModel: responsesContext,
    });
    expect(resolveMainWebSearchTarget(revisionFallbackSnap.profile)?.id).toBe(geminiRevision.id);
    expect(
      buildMainProviderRequest(revisionFallbackSnap).request.stable.tools.map((t) => t.name)
    ).toContain(WEB_SEARCH_TOOL_NAME);

    const legacyProfile = {
      ...noFallbackSnap.profile!,
      helperModel: geminiRevision,
      contextModel: responsesContext,
    };
    expect(resolveMainWebSearchTarget(legacyProfile)).toBe(geminiRevision);
    expect(
      resolveMainWebSearchTarget({ ...legacyProfile, selectionRevisionModel: responsesContext })
    ).toBe(responsesContext);

    const contextFallbackSnap = await makeSemanticSnapshot(deepseekMain, {
      contextModel: responsesContext,
    });
    expect(resolveMainWebSearchTarget(contextFallbackSnap.profile)?.id).toBe(responsesContext.id);

    const disabledSnap = structuredClone(revisionFallbackSnap);
    disabledSnap.settings.webSearch = false;
    expect(
      buildMainProviderRequest(disabledSnap).request.stable.tools.map((t) => t.name)
    ).not.toContain(WEB_SEARCH_TOOL_NAME);
  });

  test('persists global generation defaults and per-chat inheritance (including helper settings parity)', () => {
    const store = createTempStore();
    expect(chatGenerationDefaults(store.db).webSearch).toBe(true);

    const chat = createFixtureChat(store, '웹 검색 설정');

    // Inherit default true
    expect(webSearchEnabled(resolveRunSettings(store.db, store.chat(chat.id).settings))).toBe(true);

    // Flip global default to false -> inherited chat resolves to false
    saveChatGenerationDefaults(store, {
      ...chatGenerationDefaults(store.db),
      webSearch: false,
    });
    expect(chatGenerationDefaults(store.db).webSearch).toBe(false);
    expect(webSearchEnabled(resolveRunSettings(store.db, store.chat(chat.id).settings))).toBe(
      false
    );

    // Per-chat explicit true overrides global false
    applyHelperSettingsUpdate(store, { setting: 'chat.webSearch', value: true }, chat.id);
    const readOn = readHelperSettings(store, {}, chat.id);
    expect('chat' in readOn && readOn.chat.webSearch).toBe(true);
    expect('chat' in readOn && readOn.chat.effective.webSearch).toBe(true);
    expect(webSearchEnabled(resolveRunSettings(store.db, store.chat(chat.id).settings))).toBe(true);

    // Reset per-chat back to null (inherit)
    applyHelperSettingsUpdate(store, { setting: 'chat.webSearch', value: null }, chat.id);
    const readInherited = readHelperSettings(store, {}, chat.id);
    expect('chat' in readInherited ? readInherited.chat.webSearch : undefined).toBeNull();
    expect('chat' in readInherited && readInherited.chat.effective.webSearch).toBe(false);
  });

  test('preserves 0-byte prefix cache invariance across Zone 1~2 and omits nagging search mandates from contract', async () => {
    const geminiMain = makeModelSnapshot(
      'google-gemini-v1',
      'gemini-4-carbon',
      'https://generativelanguage.googleapis.com/v1beta'
    );
    const snapTurn1 = await makeSemanticSnapshot(geminiMain);
    const built1 = buildMainProviderRequest(snapTurn1);
    expect(built1.request.stable.tools.map((t) => t.name)).toContain(WEB_SEARCH_TOOL_NAME);
    expect(built1.request.stable.contract).not.toMatch(/google_search|spoiler|must search/iu);

    const searchEvent: ToolEvent = {
      callId: 'call-ws-1',
      name: WEB_SEARCH_TOOL_NAME,
      args: { query: '1925 경성역 준공 시기 건축 양식' },
      denied: false,
      result: {
        query: '1925 경성역 준공 시기 건축 양식',
        searched: true,
        summary: '1925년 9월 준공된 르네상스식 붉은 벽돌 역사.',
        sources: [{ url: 'https://enc.example/seoul-station', title: '옛 서울역사' }],
      },
    };
    const builtAfterCompactedTool = buildMainProviderRequest(snapTurn1, {
      completedToolHistory: [searchEvent],
    });

    // stable.contract and stable.tools stay byte-identical
    expect(builtAfterCompactedTool.request.stable).toEqual(built1.request.stable);

    // Zone 1 (constitution) and Zone 2 (canon) messages and Vertex system_instruction stay byte-identical
    const wire1 = encodeVertex(built1.request, 'google-gemini-v1', { executionMode: 'realtime' });
    const wire2 = encodeVertex(builtAfterCompactedTool.request, 'google-gemini-v1', {
      executionMode: 'realtime',
    });
    const body1 = wire1.body as Record<string, any>;
    const body2 = wire2.body as Record<string, any>;
    expect(body2.system_instruction).toBe(body1.system_instruction);
    expect(body2.tools).toEqual(body1.tools);
    // Main request must never mix native google_search with custom function declarations
    expect(body1.tools.some((t: Record<string, unknown>) => t.type === 'google_search')).toBe(
      false
    );
  });
});

function renderInspector(run: ReaderRun, record?: Run) {
  const client = new QueryClient();
  if (record) {
    const revision = `${run.status}:${run.phase ?? ''}:0`;
    client.setQueryData(queryKeys.record(`/runs/${run.id}`, revision), record);
  }
  return renderToStaticMarkup(
    createElement(
      QueryClientProvider,
      { client },
      createElement(SceneInspector, {
        run,
        jobs: [],
        illustrations: [],
        connected: true,
        refresh: async () => {},
        onError: () => {},
      })
    )
  );
}

test('the scene inspector keeps only search queries and safe links after replay events are released', () => {
  const store = createTempStore();
  const chat = createFixtureChat(store, 'Search history');
  const { id } = queued(store, chat.id);
  store.startRun(id);
  const event: ToolEvent = {
    name: WEB_SEARCH_TOOL_NAME,
    callId: 'search',
    denied: false,
    args: { query: '경성역', context: 'private context' },
    result: {
      queries: [' 경성역 1925 ', '경성역 1925', ''],
      summary: 'private result',
      sources: [
        { url: 'https://heritage.example', title: '건축 사료', text: 'private snippet' },
        { url: 'https://heritage.example/', title: 'duplicate' },
        { url: 'https://name:secret@heritage.example/' },
        { url: 'javascript:alert(1)' },
      ],
    },
  };
  store.tool(id, event);
  store.tool(id, {
    ...event,
    callId: 'failed',
    args: { query: '경성역 시계탑' },
    result: { searched: false, error: 'HTTP_503' },
  });
  store.tool(id, { ...event, callId: 'denied', denied: true });
  store.tool(id, { ...event, callId: 'other', name: 'knowledge.search' });
  const live = readerRuns(store, chat.id)[0] as ReaderRun;
  const before = renderInspector(live, store.run(id));

  store.completeRun(id, '역 앞에 섰다.', emptyUsage());
  const completed = store.run(id);
  expect(completed.toolEvents).toEqual([]);
  const expected = [
    {
      queries: ['경성역', '경성역 1925'],
      sources: [{ url: 'https://heritage.example/', title: '건축 사료' }],
    },
    { queries: ['경성역 시계탑'], sources: [], skipped: true },
  ];
  expect(readerOperations.readRun.output.parse(completed).snapshot?.webSearches).toEqual(expected);
  expect(settleSnapshot(completed.snapshot).webSearches).toEqual(expected);
  releaseCompletedRunInputs(store.db, id);
  const detail = readerDetail(store, chat.id, {});
  expect(readerOperations.readReader.output.parse(detail).runs[0]?.snapshot?.webSearches).toEqual(
    expected
  );
  expect(
    readerOperations.listReaderRuns.output.parse(readerRuns(store, chat.id))[0]?.snapshot
      ?.webSearches
  ).toEqual(expected);
  const projected = detail.runs[0] as ReaderRun;
  const legacy = { ...projected, snapshot: {} };
  expect(renderInspector(legacy)).not.toContain('scene-web-search');
  for (const html of [before, renderInspector(projected), renderInspector(legacy, completed)]) {
    expect(html).toContain('웹 검색 2회');
    expect(html.match(/검색 건너뜀/gu)).toHaveLength(1);
    expect(html).toContain('경성역 시계탑');
    expect(html).not.toContain('HTTP_503');
    expect(html).toContain('경성역 1925');
    expect(html).toContain('href="https://heritage.example/"');
    expect(html).toContain('건축 사료');
    expect(html).not.toMatch(/private|duplicate|secret@|javascript:/);
  }
});

describe('main web.search runtime subcall execution, parallel dedup, accounting, and failure/abort handling', () => {
  test('executes parallel web.search subcalls with deduplication, low-effort realtime override, citations, and preserves maxCalls turn budget', async () => {
    const geminiEndpoint = 'https://generativelanguage.googleapis.com/v1beta';
    const batchGeminiMain = makeModelSnapshot('vertex-gemini-v1', 'gemini-4-neon', geminiEndpoint, {
      executionMode: 'batch',
      thinkingLevel: 'XHIGH',
      cacheMode: undefined,
      endpoint: 'https://aiplatform.googleapis.com/v1beta1/projects/proj-1/locations/global',
    } as Partial<ModelSnapshot>);
    // Use google-gemini-v1 with batch-like high thinking + custom maxOutputTokens to verify subrequest normalization
    const mainModel = makeModelSnapshot('google-gemini-v1', 'gemini-3.8-flash', geminiEndpoint, {
      thinkingLevel: 'HIGH',
      maxOutputTokens: 32_768,
      stopSequences: ['### END'],
    });

    const subReq = buildMainWebSearchSubRequest(batchGeminiMain, {
      query: '경성역 1925 건축',
      context: '일제강점기 철도 역사 외관 고증',
    });
    expect(subReq.webSearch).toBe(true);
    expect(subReq.stable.tools).toEqual([]);
    expect(subReq.generation?.thinkingLevel).toBe('LOW');
    expect(subReq.generation?.maxOutputTokens).toBe(4096);
    expect(subReq.generation?.stopSequences).toBeUndefined();
    expect(subReq.input.controls).toEqual({ purpose: 'web-search', inlineCitations: false });
    expect(subReq.input.task).toContain('Query: 경성역 1925 건축');
    expect(subReq.input.task).toContain('Context: 일제강점기 철도 역사 외관 고증');

    const snap = await makeSemanticSnapshot(mainModel);
    // Tight maxCalls = 2 (Turn 1: tool calls -> Turn 2: final prose). 3 web.search calls in Turn 1 must NOT exhaust maxCalls!
    snap.settings.maxCalls = 2;

    const capturedBodies: Record<string, any>[] = [];
    const local = await loopbackProvider(async (captured, response) => {
      const body = JSON.parse(captured.body) as Record<string, any>;
      capturedBodies.push(body);
      const isWebSearchSubcall =
        Array.isArray(body.tools) &&
        body.tools.length === 1 &&
        body.tools[0]?.type === 'google_search';

      if (isWebSearchSubcall) {
        const inputStr = JSON.stringify(body.input);
        const isClockQuery = inputStr.includes('시계탑');
        const summaryText = isClockQuery
          ? '중앙 돔 아래 정면에 대형 원형 시계가 설치되어 있었다.'
          : '1925년 준공된 붉은 벽돌과 화강암 르네상스 양식 건물이다.';
        const sourceUrl = isClockQuery
          ? 'https://heritage.example/clock'
          : 'https://heritage.example/architecture';
        const sourceTitle = isClockQuery ? '경성역 시계탑 기록' : '경성역 건축 사료';
        writeSse(response, [
          {
            event_type: 'step.start',
            index: 0,
            step: {
              type: 'google_search_call',
              arguments: { queries: [isClockQuery ? '경성역 시계탑' : '경성역 1925 건축'] },
            },
          },
          { event_type: 'step.stop', index: 0 },
          { event_type: 'step.start', index: 1, step: { type: 'model_output' } },
          { event_type: 'step.delta', index: 1, delta: { type: 'text', text: summaryText } },
          {
            event_type: 'step.delta',
            index: 1,
            delta: {
              type: 'text_annotation_delta',
              annotations: [
                {
                  type: 'url_citation',
                  start_index: 0,
                  end_index: Buffer.byteLength(summaryText, 'utf8'),
                  url: sourceUrl,
                  title: sourceTitle,
                },
              ],
            },
          },
          { event_type: 'step.stop', index: 1 },
          {
            event_type: 'interaction.completed',
            interaction: {
              id: `int-sub-${capturedBodies.length}`,
              status: 'completed',
              usage: { total_input_tokens: 40, total_output_tokens: 25, total_tokens: 65 },
            },
          },
        ]);
        return;
      }

      // Main writer turn 1 vs turn 2
      const hasFunctionResult = JSON.stringify(body.input).includes('function_result');
      if (!hasFunctionResult) {
        writeSse(response, [
          {
            event_type: 'step.start',
            index: 0,
            step: {
              type: 'function_call',
              id: 'prov-ws-1',
              name: 'web.search',
              arguments: { query: '경성역 1925 건축', context: '외관 묘사' },
            },
          },
          { event_type: 'step.stop', index: 0 },
          {
            event_type: 'step.start',
            index: 1,
            step: {
              type: 'function_call',
              id: 'prov-ws-dup',
              name: 'web.search',
              arguments: { query: '  경성역 1925 건축 ', context: '외관 묘사' },
            },
          },
          { event_type: 'step.stop', index: 1 },
          {
            event_type: 'step.start',
            index: 2,
            step: {
              type: 'function_call',
              id: 'prov-ws-2',
              name: 'web.search',
              arguments: { query: '경성역 정면 시계탑' },
            },
          },
          { event_type: 'step.stop', index: 2 },
          {
            event_type: 'interaction.completed',
            interaction: {
              id: 'int-main-1',
              status: 'requires_action',
              usage: { total_input_tokens: 300, total_output_tokens: 30, total_tokens: 330 },
            },
          },
        ]);
        return;
      }

      writeSse(response, [
        { event_type: 'step.start', index: 0, step: { type: 'model_output' } },
        {
          event_type: 'step.delta',
          index: 0,
          delta: {
            type: 'text',
            text: '붉은 벽돌과 화강암으로 치장한 돔 지붕 아래, 정면 원형 시계가 아침 안개 속에서 일곱 시를 가리키고 있었다.',
          },
        },
        { event_type: 'step.stop', index: 0 },
        {
          event_type: 'interaction.completed',
          interaction: {
            id: 'int-main-2',
            status: 'completed',
            usage: { total_input_tokens: 380, total_output_tokens: 45, total_tokens: 425 },
          },
        },
      ]);
    });
    closes.push(local.close);

    const nativeFetch = globalThis.fetch;
    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url !== `${geminiEndpoint}/interactions`) {
          throw new Error(`Unexpected external fetch: ${url}`);
        }
        return nativeFetch(local.endpoint, init);
      })
    );

    const store = createTempStore();
    const chat = createFixtureChat(store, '경성 이야기');
    const { run: runRecord } = store.runs.create(
      chat.id,
      {
        request: snap.request,
        idempotencyKey: 'ws-run-1',
        expectedRevision: chat.headRevision,
        expectedSettingsRevision: chat.settingsRevision,
      },
      () => ({ ...snap, chatId: chat.id })
    );

    const toolEvents: ToolEvent[] = [];
    const wires: WireRecord[] = [];
    const executeBatchSpy = vi.fn();
    const hooks: MainHooks = {
      signal: new AbortController().signal,
      resolveCredential: () => 'SYNTHETIC_KEY',
      executeBatch: executeBatchSpy,
      authorize: (conn) => conn,
      onInput: (input) => store.runs.input(runRecord.id, input),
      onToolEvent: (event, timing) => {
        toolEvents.push(event);
        store.runs.tool(runRecord.id, event, timing);
      },
      onAttemptStart: (wire) => {
        wires.push(wire);
        return store.attempts.start(chat.id, runRecord.id, null, wire);
      },
      onAttemptFinish: (attemptId, res) => {
        store.attempts.finish(attemptId, res);
      },
    };

    const result = await runMain({ ...snap, chatId: chat.id }, hooks);
    expect(result.status).toBe('completed');
    expect(result.text).toContain('붉은 벽돌과 화강암');
    // No inline markdown URL leaked into the story prose or summary
    expect(result.text).not.toContain('https://');
    expect(executeBatchSpy).not.toHaveBeenCalled();

    // 2 main calls + 2 deduplicated web.search subcalls = 4 modelCalls (not 5!)
    expect(result.usage.modelCalls).toBe(4);
    expect(result.usage.inputTokens).toBe(300 + 40 + 40 + 380);
    expect(result.usage.outputTokens).toBe(30 + 25 + 25 + 45);

    // All 3 tool calls received deterministic results in order
    expect(toolEvents).toHaveLength(3);
    expect(toolEvents[0]?.args).toEqual({ query: '경성역 1925 건축', context: '외관 묘사' });
    expect(toolEvents[1]?.args).toEqual({ query: '경성역 1925 건축', context: '외관 묘사' });
    expect(toolEvents[0]?.result).toEqual(toolEvents[1]?.result);
    const firstRes = toolEvents[0]?.result as Record<string, any>;
    expect(firstRes.searched).toBe(true);
    expect(firstRes.summary).not.toContain('https://');
    expect(firstRes.sources).toEqual([
      { url: 'https://heritage.example/architecture', title: '경성역 건축 사료' },
    ]);
    const thirdRes = toolEvents[2]?.result as Record<string, any>;
    expect(thirdRes.sources).toEqual([
      { url: 'https://heritage.example/clock', title: '경성역 시계탑 기록' },
    ]);

    // Verify SQLite attempts accounting: writing vs web-search separation!
    const trace = chatTraceCalls(store, chat.id);
    expect(trace.map((item) => item.kind)).toEqual([
      'writing',
      'web-search',
      'web-search',
      'writing',
    ]);
    // Reader sceneUsage receipt must reflect the final writing attempt (380 input tokens), NOT the 40-token web-search subcall!
    const view = readerDetail(store, chat.id, {});
    const readerRun = view.runs.find((r) => r.id === runRecord.id);
    expect(readerRun?.sceneUsage?.inputTokens).toBe(380);
  });

  test('routes subcall to fallback selectionRevisionModel when main is DeepSeek, handles subcall errors without retrying paid calls, and aborts cleanly on cancellation', async () => {
    const deepseekEndpoint = 'https://api.deepseek.com/v1';
    const geminiEndpoint = 'https://generativelanguage.googleapis.com/v1beta';
    const deepseekMain = makeModelSnapshot('deepseek-chat-v1', 'deepseek-v4-pro', deepseekEndpoint);
    const geminiRevision = makeModelSnapshot(
      'google-gemini-v1',
      'gemini-3.8-flash',
      geminiEndpoint
    );

    const snap = await makeSemanticSnapshot(deepseekMain, {
      selectionRevisionModel: geminiRevision,
    });

    const writeChatSse = (response: Parameters<typeof writeSse>[0], events: Json[]) => {
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.end(events.map(sse).join('') + 'data: [DONE]\r\n\r\n');
    };
    let subcallHits = 0;
    const deepseekLocal = await loopbackProvider(async (captured, response) => {
      const body = JSON.parse(captured.body) as Record<string, any>;
      const hasToolMsg =
        Array.isArray(body.messages) &&
        body.messages.some((m: Record<string, unknown>) => m.role === 'tool');
      if (!hasToolMsg) {
        const wsToolName = body.tools.find((t: { function: { name: string } }) =>
          t.function.name.includes('web_search')
        ).function.name;
        writeChatSse(response, [
          {
            id: 'ds-1',
            choices: [
              {
                index: 0,
                delta: {
                  role: 'assistant',
                  reasoning_content: 'checking facts',
                  tool_calls: [
                    {
                      index: 0,
                      id: 'ds-call-1',
                      type: 'function',
                      function: {
                        name: wsToolName,
                        arguments: JSON.stringify({ query: '실패 테스트 검색어' }),
                      },
                    },
                  ],
                },
                finish_reason: 'tool_calls',
              },
            ],
            usage: { prompt_tokens: 100, completion_tokens: 12 },
          },
        ]);
        return;
      }
      writeChatSse(response, [
        {
          id: 'ds-2',
          choices: [
            {
              index: 0,
              delta: { role: 'assistant', content: '검색 실패에도 자연스럽게 이어 쓴 본문.' },
              finish_reason: 'stop',
            },
          ],
          usage: { prompt_tokens: 130, completion_tokens: 15 },
        },
      ]);
    });
    closes.push(deepseekLocal.close);

    const geminiFailLocal = await loopbackProvider(async (_captured, response) => {
      subcallHits++;
      response.writeHead(503, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: { message: 'Service unavailable' } }));
    });
    closes.push(geminiFailLocal.close);

    const nativeFetch = globalThis.fetch;
    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.startsWith(deepseekEndpoint)) return nativeFetch(deepseekLocal.endpoint, init);
        if (url === `${geminiEndpoint}/interactions`)
          return nativeFetch(geminiFailLocal.endpoint, init);
        throw new Error(`Unexpected external fetch: ${url}`);
      })
    );

    const events: ToolEvent[] = [];
    const finished: ProviderResult[] = [];
    const res = await runMain(snap, {
      signal: new AbortController().signal,
      resolveCredential: () => 'SYNTHETIC_KEY',
      authorize: (conn) => conn,
      onInput: () => {},
      onToolEvent: (ev) => {
        events.push(ev);
      },
      onAttemptStart: () => `att-${finished.length + 1}`,
      onAttemptFinish: (_id, r) => {
        finished.push(r);
      },
    });

    // Subcall failed with HTTP_503 once (NEVER retried automatically!), writer recovered and finished
    expect(subcallHits).toBe(1);
    expect(res.status).toBe('completed');
    expect(res.text).toBe('검색 실패에도 자연스럽게 이어 쓴 본문.');
    expect(events).toHaveLength(1);
    const failedEvent = events[0]!;
    expect(failedEvent.denied).toBe(false);
    expect((failedEvent.result as Record<string, unknown>).searched).toBe(false);
    expect((failedEvent.result as Record<string, unknown>).error).toBe('HTTP_503');

    // Now test AbortSignal cancellation during subcall
    const abortController = new AbortController();
    const slowGeminiLocal = await loopbackProvider(async (_captured, response) => {
      abortController.abort();
      response.destroy();
    });
    closes.push(slowGeminiLocal.close);

    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.startsWith(deepseekEndpoint)) return nativeFetch(deepseekLocal.endpoint, init);
        if (url === `${geminiEndpoint}/interactions`)
          return nativeFetch(slowGeminiLocal.endpoint, init);
        throw new Error(`Unexpected external fetch: ${url}`);
      })
    );

    const cancelledRes = await runMain(snap, {
      signal: abortController.signal,
      resolveCredential: () => 'SYNTHETIC_KEY',
      authorize: (conn) => conn,
      onInput: () => {},
      onToolEvent: () => {},
      onAttemptStart: () => 'att-cancel',
      onAttemptFinish: () => {},
    });
    expect(cancelledRes.status).toBe('cancelled');
    expect(cancelledRes.error).toBe('CANCELLED');
  });
});
