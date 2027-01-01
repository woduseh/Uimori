import { join } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, onTestFinished, test, vi } from 'vitest';
import { estimateCost } from '../core/pricing-estimate.js';
import { aggregateSceneCacheUsage } from '../core/scene-usage.js';
import type { TraceCall } from '../core/task-trace.js';
import {
  executeProvider,
  type ProviderConnection,
  type ProviderRequest,
} from '../core/transport.js';
import { createApp } from '../server/app.js';
import { SceneCache } from '../web/features/reader/SceneUsage.js';
import {
  classifyChatUsageBucket,
  summarizeCallBuckets,
  TraceCallTable,
  TraceSummary,
} from '../web/features/story/TaskTrace.js';
import {
  traceGroupFallbackLabel,
  traceUnknownReasonSummary,
} from '../web/features/story/task-trace.js';
import { createFixtureChat } from './fixtures/chat.js';
import { completedSource } from './fixtures/story.js';
import { createTestDirectory } from './fixtures/test-directory.js';

function makeTraceCall(overrides: Partial<TraceCall> = {}): TraceCall {
  return {
    id: overrides.id ?? 'call-1',
    kind: overrides.kind ?? 'writing',
    owner: overrides.owner ?? 'run',
    sceneRunId: overrides.sceneRunId ?? 'run-1',
    modelId: overrides.modelId ?? 'gemini-4-carbon',
    status: overrides.status ?? 'completed',
    startedAt: '2026-12-31T22:45:46.000Z',
    finishedAt: '2026-12-31T22:45:50.000Z',
    elapsedMs: 4000,
    firstByteMs: null,
    firstTextMs: null,
    firstThoughtMs: null,
    streamMs: null,
    inputTokens: 10_000,
    outputTokens: 1_000,
    cachedInputTokens: 5_000,
    reasoningTokens: 200,
    internalModelCalls: null,
    costUsd: null,
    estimatedUsd: 0.05,
    estimatedSubtotalUsd: 0.05,
    tools: [],
    ...overrides,
  };
}

describe('aggregateSceneCacheUsage and SceneCache', () => {
  test('aggregates all writing calls across a tool loop and exposes first-request hit rate', () => {
    const coldMiss = aggregateSceneCacheUsage([
      {
        protocol: 'vertex-gemini-v1',
        inputTokens: 27_831,
        rawUsage: { total_input_tokens: 27_831 },
      },
      {
        protocol: 'vertex-gemini-v1',
        inputTokens: 32_333,
        rawUsage: { total_input_tokens: 32_333, total_cached_tokens: 27_832 },
      },
      {
        protocol: 'vertex-gemini-v1',
        inputTokens: 34_201,
        rawUsage: { total_input_tokens: 34_201, total_cached_tokens: 30_284 },
      },
    ]);
    expect(coldMiss).toEqual({
      readTokens: 58_116,
      writeTokens: null,
      inputTokens: 94_365,
      writingCalls: 3,
      firstReadTokens: 0,
      firstInputTokens: 27_831,
    });
    const html = renderToStaticMarkup(
      createElement(SceneCache, { cache: coldMiss!, inputTokens: 34_201 })
    );
    expect(html).toContain('읽기 58,116 (62%)');
    expect(html).toContain('첫 요청 0%');
    expect(html).toContain('본문 3회 누적 58,116 / 94,365');
    expect(html).toContain('첫 요청 0 / 27,831');

    const single = aggregateSceneCacheUsage([
      {
        protocol: 'vertex-gemini-v1',
        inputTokens: 27_821,
        rawUsage: { total_input_tokens: 27_821, total_cached_tokens: 25_641 },
      },
    ]);
    expect(single).toEqual({
      readTokens: 25_641,
      writeTokens: null,
      inputTokens: 27_821,
      writingCalls: 1,
    });
    const singleHtml = renderToStaticMarkup(
      createElement(SceneCache, { cache: single!, inputTokens: 27_821 })
    );
    expect(singleHtml).toContain('읽기 25,641 (92%)');
    expect(singleHtml).not.toContain('첫 요청');
  });

  test('hides cache hit rate instead of exceeding 100% when cumulative inputTokens is null, and only computes first-request rate from the actual first attempt', () => {
    // 1. Cumulative inputTokens becomes null if any read call omitted inputTokens: SceneCache must NOT divide by the last call's inputTokens.
    const missingDenom = aggregateSceneCacheUsage([
      {
        protocol: 'vertex-gemini-v1',
        inputTokens: null,
        rawUsage: { total_cached_tokens: 20_000 },
      },
      {
        protocol: 'vertex-gemini-v1',
        inputTokens: 32_000,
        rawUsage: { total_input_tokens: 32_000, total_cached_tokens: 28_000 },
      },
      {
        protocol: 'vertex-gemini-v1',
        inputTokens: 34_000,
        rawUsage: { total_input_tokens: 34_000, total_cached_tokens: 30_000 },
      },
    ]);
    expect(missingDenom).toEqual({
      readTokens: 78_000,
      writeTokens: null,
      inputTokens: null,
      writingCalls: 3,
    });
    const html = renderToStaticMarkup(
      createElement(SceneCache, { cache: missingDenom!, inputTokens: 34_000 })
    );
    expect(html).toContain('읽기 78,000');
    expect(html).not.toContain('%');
    expect(html).not.toContain('첫 요청');

    // 2. When attempt #1 has no usage at all (e.g. failed/unreported), attempt #2 must NOT be mislabeled as "첫 요청".
    const skippedFirst = aggregateSceneCacheUsage([
      {
        protocol: 'vertex-gemini-v1',
        inputTokens: null,
        rawUsage: null,
      },
      {
        protocol: 'vertex-gemini-v1',
        inputTokens: 32_000,
        rawUsage: { total_input_tokens: 32_000, total_cached_tokens: 28_000 },
      },
      {
        protocol: 'vertex-gemini-v1',
        inputTokens: 34_000,
        rawUsage: { total_input_tokens: 34_000, total_cached_tokens: 30_000 },
      },
    ]);
    expect(skippedFirst).toEqual({
      readTokens: 58_000,
      writeTokens: null,
      inputTokens: 66_000,
      writingCalls: 2,
    });
    const skippedHtml = renderToStaticMarkup(
      createElement(SceneCache, { cache: skippedFirst!, inputTokens: 34_000 })
    );
    expect(skippedHtml).toContain('읽기 58,000 (88%)');
    expect(skippedHtml).not.toContain('첫 요청');
  });

  test('retains earlier writing cache when the final writing call was refused without usage, and sums Anthropic writes', () => {
    const partialRefusal = aggregateSceneCacheUsage([
      {
        protocol: 'vertex-gemini-v1',
        inputTokens: 49_403,
        rawUsage: { total_input_tokens: 49_403 },
      },
      {
        protocol: 'vertex-gemini-v1',
        inputTokens: 54_942,
        rawUsage: { total_input_tokens: 54_942, total_cached_tokens: 49_404 },
      },
      {
        protocol: 'vertex-gemini-v1',
        inputTokens: null,
        rawUsage: null,
      },
    ]);
    expect(partialRefusal).toEqual({
      readTokens: 49_404,
      writeTokens: null,
      inputTokens: 104_345,
      writingCalls: 2,
      firstReadTokens: 0,
      firstInputTokens: 49_403,
    });

    const anthropic = aggregateSceneCacheUsage([
      {
        protocol: 'anthropic-messages-v1',
        inputTokens: 20_000,
        rawUsage: {
          cache_read_input_tokens: 10_000,
          cache_creation_input_tokens: 2_000,
          cache_creation: { ephemeral_5m_input_tokens: 2_000, ephemeral_1h_input_tokens: 0 },
        },
      },
      {
        protocol: 'anthropic-messages-v1',
        inputTokens: 25_000,
        rawUsage: {
          cache_read_input_tokens: 20_000,
          cache_creation_input_tokens: 1_500,
          cache_creation: { ephemeral_5m_input_tokens: 1_000, ephemeral_1h_input_tokens: 500 },
        },
      },
    ]);
    expect(anthropic).toEqual({
      readTokens: 30_000,
      writeTokens: 3_500,
      write5mTokens: 3_000,
      write1hTokens: 500,
      inputTokens: 45_000,
      writingCalls: 2,
      firstReadTokens: 10_000,
      firstInputTokens: 20_000,
    });
  });

  test('readAttemptSceneUsage returns run-wide writing cache with first-request hit rate and final attempt lore', async () => {
    const dir = createTestDirectory('uimori-scene-cache-');
    onTestFinished(dir.remove);
    const app = await createApp({
      dbPath: join(dir.directory, 'app.sqlite'),
      buildId: 'test-scene-cache',
      testMode: true,
      updateCheck: false,
    });
    onTestFinished(() => app.close());
    const { store } = app;
    const { id: chatId } = createFixtureChat(store, '캐시 집계 채팅');
    const source = completedSource(store, chatId, '장면 본문');
    const insert = store.db.prepare(
      `INSERT INTO attempts(id,chat_id,run_id,job_id,role,usage_kind,connection_id,model_id,status,request,response,started_at,input_tokens,output_tokens,raw_usage)
       VALUES(?,?,?,NULL,'main','writing','vertex','gemini-4-carbon',?,?,?,?,?,?,?)`
    );
    insert.run(
      'att-1',
      chatId,
      source.runId,
      'tool_calls',
      JSON.stringify({
        protocol: 'vertex-gemini-v1',
        requestLore: {
          status: 'complete',
          entries: [{ id: 'l1', title: 'L1', via: 'pinned', delivery: 'full' }],
        },
      }),
      '{}',
      '2026-12-31T22:45:46.000Z',
      27_821,
      334,
      JSON.stringify({ total_input_tokens: 27_821, total_cached_tokens: 25_641 })
    );
    insert.run(
      'att-2',
      chatId,
      source.runId,
      'completed',
      JSON.stringify({
        protocol: 'vertex-gemini-v1',
        requestLore: {
          status: 'complete',
          entries: [
            { id: 'l1', title: 'L1', via: 'pinned', delivery: 'full' },
            { id: 'l2', title: 'L2', via: 'tool-result', delivery: 'full' },
          ],
        },
      }),
      '{}',
      '2026-12-31T22:46:10.000Z',
      37_579,
      14_417,
      JSON.stringify({ total_input_tokens: 37_579, total_cached_tokens: 34_002 })
    );

    const response = await app.inject('/api/attempts/att-2/scene-detail');
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toEqual({
      cache: {
        readTokens: 59_643,
        writeTokens: null,
        inputTokens: 65_400,
        writingCalls: 2,
        firstReadTokens: 25_641,
        firstInputTokens: 27_821,
      },
      lore: {
        status: 'complete',
        entries: [
          { id: 'l1', title: 'L1', via: 'pinned', delivery: 'full' },
          { id: 'l2', title: 'L2', via: 'tool-result', delivery: 'full' },
        ],
      },
    });
  });
});

describe('Vertex HTTP 400 refusal zero-token accounting', () => {
  test('realtime HTTP 400 refusal records zero input/output tokens and estimates to $0', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        JSON.stringify({ error: { code: 'prohibited_content', message: 'Input blocked' } }),
        { status: 400, headers: { 'content-type': 'application/json' } }
      )
    );
    const connection: ProviderConnection = {
      id: 'vertex-global',
      protocol: 'vertex-gemini-v1',
      endpoint:
        'https://aiplatform.googleapis.com/v1/projects/my-proj/locations/global/publishers/google/models',
      credentialRef: 'TEST_VERTEX_TOKEN',
    };
    const request: ProviderRequest = {
      role: 'title',
      modelId: 'gemini-helium',
      stable: { contract: 'Write a concise chat title.', tools: [] },
      input: { task: 'Generate title.', controls: {} },
      generation: { maxOutputTokens: 128, temperature: null },
    };
    const result = await executeProvider(connection, request, {
      signal: new AbortController().signal,
      resolveCredential: async () => 'fake-token',
    });
    expect(result).toMatchObject({
      status: 'refused',
      refusal: 'PROHIBITED_CONTENT',
      error: null,
      usage: { inputTokens: 0, outputTokens: 0, costUsd: null, raw: null, priceRevision: null },
    });
    const estimated = estimateCost(
      {
        version: 1,
        protocol: 'vertex-gemini-v1',
        modelId: 'gemini-helium',
        source: 'manual',
        checkedAt: '2026-12-31',
        serviceTier: 'standard',
        rates: { input: 1.5, cacheRead: 0.075, cacheWrite: null, output: 7.5 },
        notes: [],
      },
      result.usage
    );
    expect(estimated).toMatchObject({ status: 'estimated', usd: 0 });
  });
});

describe('TraceSummary unknown-call presentation', () => {
  test('summarizes refused, cancelled, error, and genuinely unknown calls concisely', () => {
    const refused = makeTraceCall({
      id: 'ref-1',
      kind: 'chat-title',
      status: 'refused',
      inputTokens: null,
      outputTokens: null,
      cachedInputTokens: null,
      reasoningTokens: null,
      estimatedUsd: null,
      estimatedSubtotalUsd: 0,
    });
    const cancelled = makeTraceCall({
      id: 'can-1',
      kind: 'input-suggestion',
      status: 'cancelled',
      inputTokens: null,
      outputTokens: null,
      cachedInputTokens: null,
      reasoningTokens: null,
      estimatedUsd: null,
      estimatedSubtotalUsd: 0,
    });
    const unpricedCompleted = makeTraceCall({
      id: 'unp-1',
      kind: 'writing',
      status: 'completed',
      inputTokens: 5000,
      outputTokens: 500,
      estimatedUsd: null,
      estimatedSubtotalUsd: 0,
    });
    const pricedRefusedMissingRate = makeTraceCall({
      id: 'ref-tokens',
      kind: 'writing',
      status: 'refused',
      inputTokens: 5000,
      outputTokens: 100,
      estimatedUsd: null,
      estimatedSubtotalUsd: 0,
    });

    expect(traceUnknownReasonSummary([refused, { ...refused, id: 'ref-2' }])).toBe(
      '거절 2회 미포함'
    );
    expect(traceUnknownReasonSummary([cancelled])).toBe('중단 1회 미포함');
    expect(traceUnknownReasonSummary([refused, cancelled])).toBe('거절 1회, 중단 1회 미포함');
    expect(traceUnknownReasonSummary([unpricedCompleted])).toBe('미확인 1회');
    expect(traceUnknownReasonSummary([refused, unpricedCompleted])).toBe(
      '거절 1회 미포함, 미확인 1회'
    );
    expect(traceUnknownReasonSummary([pricedRefusedMissingRate])).toBe('미확인 1회');

    expect(traceGroupFallbackLabel([refused])).toBe('거절됨');
    expect(traceGroupFallbackLabel([cancelled])).toBe('중단됨');
    expect(traceGroupFallbackLabel([refused, cancelled])).toBe('미포함');
    expect(traceGroupFallbackLabel([unpricedCompleted])).toBe('미확인');
  });

  test('TraceSummary avoids repeating unknown counts on input/output when cost row covers the same refused calls', () => {
    const html = renderToStaticMarkup(
      createElement(TraceSummary, {
        groups: true,
        calls: [
          makeTraceCall({
            id: 'w-1',
            kind: 'writing',
            owner: 'run',
            estimatedUsd: 0.22,
            estimatedSubtotalUsd: 0.22,
          }),
          makeTraceCall({
            id: 't-1',
            kind: 'scene-translation',
            owner: 'job',
            status: 'refused',
            inputTokens: null,
            outputTokens: null,
            cachedInputTokens: null,
            reasoningTokens: null,
            estimatedUsd: null,
            estimatedSubtotalUsd: 0,
          }),
          makeTraceCall({
            id: 't-2',
            kind: 'scene-translation',
            owner: 'job',
            estimatedUsd: 0.098,
            estimatedSubtotalUsd: 0.098,
          }),
          makeTraceCall({
            id: 'title-1',
            kind: 'chat-title',
            owner: 'run',
            status: 'refused',
            inputTokens: null,
            outputTokens: null,
            cachedInputTokens: null,
            reasoningTokens: null,
            estimatedUsd: null,
            estimatedSubtotalUsd: 0,
          }),
        ],
      })
    );
    expect(html).not.toContain('미확인');
    expect(html).toContain('거절 2회 미포함');
    expect(html).toContain('채팅 제목 거절됨');
    expect(html.match(/거절 2회 미포함/gu)).toHaveLength(1);
  });

  test('TraceCallTable omits X-Ray/TTL/sub-timing noise and rounds micro-dollar costs while grouping buckets concisely', () => {
    const calls = [
      makeTraceCall({
        id: 'c-1',
        kind: 'writing',
        status: 'tool_calls',
        inputTokens: 27_821,
        outputTokens: 334,
        cachedInputTokens: 25_600,
        reasoningTokens: 160,
        elapsedMs: 13_000,
        firstByteMs: 87,
        firstTextMs: 15_000,
        firstThoughtMs: 5_000,
        streamMs: 12_000,
        estimatedUsd: 0.00019467,
        estimatedSubtotalUsd: 0.00019467,
        tools: [{ name: 'knowledge.read', resultChars: 15_765, elapsedMs: 24, failed: false }],
        prefixXray: {
          previousAttemptId: 'c-0',
          previousSameRun: true,
          startGapMs: 34_000,
          idleGapMs: 1_000,
          diff: {
            reason: 'appended',
            matchedBlocks: 2,
            previousBlocks: 2,
            currentBlocks: 3,
            matchedBytes: 48_000,
            previousBytes: 48_000,
            currentBytes: 50_000,
            matchRatio: 0.96,
            divergedAtIndex: 2,
            divergedKey: 'input[1]',
            divergedKind: 'part',
            divergedBlockId: 'current-input',
            divergedRole: 'user',
            previousKey: null,
            previousBlockId: null,
            previousHash: null,
            currentHash: 'abcdef',
          },
        },
      }),
      makeTraceCall({ id: 'c-2', kind: 'web-search', status: 'completed' }),
      makeTraceCall({ id: 'c-3', kind: 'scene-translation', owner: 'job', status: 'completed' }),
      makeTraceCall({
        id: 'c-4',
        kind: 'illustration',
        owner: 'illustration',
        status: 'completed',
      }),
      makeTraceCall({ id: 'c-5', kind: 'chat-title', status: 'completed' }),
    ];
    expect(classifyChatUsageBucket(calls[0]!)).toBe('writing');
    expect(classifyChatUsageBucket(calls[1]!)).toBe('web-search');
    expect(classifyChatUsageBucket(calls[2]!)).toBe('translation');
    expect(classifyChatUsageBucket(calls[3]!)).toBe('image');
    expect(classifyChatUsageBucket(calls[4]!)).toBe('other');
    expect(summarizeCallBuckets(calls)).toBe('본문 1, 웹 검색 1, 번역 1, 삽화 1, 기타 보조 1');

    const html = renderToStaticMarkup(
      createElement(TraceCallTable, { calls: [calls[0]!], revision: 1, label: '호출 내역' })
    );
    expect(html).toContain('knowledge.read');
    expect(html).toContain('<span title="$0.00019467">&lt; $0.001</span>');
    expect(html).not.toContain('프리픽스');
    expect(html).not.toContain('시작 간격');
    expect(html).not.toContain('첫 응답');
    expect(html).not.toContain('첫 생각');
    expect(html).not.toContain('스트림');
    expect(html).not.toContain('15,765자');
  });
});
