import { expect, test } from 'vitest';
import type { UsageKind } from '#contracts';
import { traceCallKind } from '../core/task-trace.js';
import type { Store } from '../server/store.js';
import { usageReport, usageCsv, usageReportDate } from '../server/providers/usage-report.js';
import {
  bucketLabel,
  groupUsageKinds,
  usageBuckets,
  usageCost,
  usageCostNote,
  usageModelCostSuffix,
  usageTokenNote,
} from '../web/lib/usage-display.js';
import { readHelperUsage } from '../server/helper/helper-settings-tools.js';
import { detachAttemptUsage, inferUsageKind } from '../server/providers/usage-accounting.js';
import { deleteChat } from '../server/chat/chat-deletion.js';
import { createFixtureChat } from './fixtures/chat.js';
import type { WireRecord, ProviderResult } from '../core/transport.js';
import { createTestStore, queued } from './fixtures/story.js';
import { executeDbQuery } from '../server/db/db-query.js';
import { executeMcpTool } from '../server/helper/mcp-tools.js';

const query = { from: '2026-09-27', to: '2026-09-27' };

test('the helper usage date is the report calendar day, not the UTC day', () => {
  expect(usageReportDate('2026-09-26T16:30:00.000Z')).toEqual({
    date: '2026-09-27',
    timeZone: 'Asia/Seoul',
  });
  expect(usageReportDate('2026-09-27T14:59:59.000Z').date).toBe('2026-09-27');
  const store = createTestStore();
  expect(usageReport(store, { from: '2026-09-27', to: '2026-09-27' }).timeZone).toBe(
    usageReportDate('2026-09-27T00:00:00.000Z').timeZone
  );
});
function wire(overrides: Partial<WireRecord> = {}): WireRecord {
  return {
    connectionId: 'recorded-provider',
    protocol: 'openai-chat-v1',
    role: 'main',
    modelId: 'usage-model',
    method: 'POST',
    url: 'https://example.invalid/private',
    headers: { 'X-Custom': 'PRIVATE_CANARY' },
    body: { prompt: 'PRIVATE_CANARY' },
    bodySha256: 'private-body',
    stablePrefixSha256: 'private-prefix',
    pricingStartedAt: '2026-09-26T15:30:00.000Z',
    pricingSnapshot: {
      version: 1,
      protocol: 'openai-chat-v1',
      modelId: 'usage-model',
      source: 'manual',
      checkedAt: '2026-09-01T00:00:00Z',
      serviceTier: 'default',
      rates: { input: 2, output: 10, cacheRead: 0, cacheWrite: null },
      notes: [],
    },
    ...overrides,
  };
}
function result(
  costUsd: number | null = null,
  status: ProviderResult['status'] = 'completed'
): ProviderResult {
  return {
    status,
    text: 'PRIVATE_CANARY output',
    toolCalls: [],
    refusal: null,
    error: status === 'error' ? { code: 'PRIVATE_CANARY diagnostic' } : null,
    opaqueState: null,
    usage: {
      inputTokens: 1000,
      outputTokens: 100,
      costUsd,
      raw: {
        prompt_tokens: 1000,
        completion_tokens: 100,
        prompt_tokens_details: { cached_tokens: 0 },
        canary: 'PRIVATE_CANARY',
      },
      priceRevision: 'PRIVATE_CANARY revision',
    },
  };
}
function add(
  store: Store,
  chatId: string | null,
  input = wire(),
  output = result(),
  at: string | null = '2026-09-26T15:30:00.000Z',
  kind?: UsageKind
) {
  const id = store.attempts.start(chatId, null, null, input, { kind });
  store.attempts.finish(id, output);
  store.db.prepare('UPDATE attempts SET started_at=? WHERE id=?').run(at, id);
  return id;
}

test('selection revision and historical helper attempts retain distinct usage and trace kinds', () => {
  const store = createTestStore();
  expect(inferUsageKind(wire({ webSearch: true }))).toBe('web-search');
  expect(inferUsageKind(wire({ role: 'selectionRevision' }))).toBe('selection-revision');
  add(store, null, wire({ role: 'selectionRevision' }));
  for (const kind of ['helper', 'helper-artifact']) {
    const id = add(store, null);
    store.db.prepare("UPDATE attempts SET role='helper', usage_kind=? WHERE id=?").run(kind, id);
  }
  const report = usageReport(store, query);
  expect(report.kinds.map((row) => row.kind).sort()).toEqual([
    'helper',
    'helper-artifact',
    'selection-revision',
  ]);
  const trace = (role: string, usageKind: string | null) =>
    traceCallKind({ role, usageKind, judgmentKind: null, diagnosticPurpose: null });
  expect(trace('selectionRevision', null)).toBe('selection-revision');
  expect(trace('helper', null)).toBe('helper');
  expect(trace('helper', 'helper-artifact')).toBe('helper-artifact');
});

test('reported values win over frozen estimates; partial, unknown, zero, failed calls, synthetic and undated records stay distinct', () => {
  const store = createTestStore();
  const chat = createFixtureChat(store, 'Usage');
  const reported = add(store, chat.id, wire(), result(0.5), '2026-09-26T15:00:00.000Z');
  add(store, chat.id, wire({ role: 'translation' }));
  const partial = wire();
  partial.pricingSnapshot!.rates.output = null;
  add(store, chat.id, partial, result(null, 'error'));
  add(store, chat.id, wire({ pricingSnapshot: undefined }), {
    ...result(),
    usage: { inputTokens: null, outputTokens: null, costUsd: null, raw: null, priceRevision: null },
  });
  add(store, chat.id, wire(), result(0));
  add(store, chat.id, wire(), result(9), '2026-09-27T15:00:00.000Z');
  add(store, chat.id, wire(), result(2), null);
  const mock = store.attempts.mock(chat.id, null, null, 'main', { fixture: true });
  store.db
    .prepare('UPDATE attempts SET started_at=?,cost_usd=1000 WHERE id=?')
    .run('2026-09-26T16:00:00Z', mock);
  const report = usageReport(store, query);
  expect(report.totals).toMatchObject({
    calls: 5,
    reportedUsd: 0.5,
    partialCalls: 1,
    unknownCostCalls: 1,
    unknownInputCalls: 1,
    unknownOutputCalls: 1,
  });
  expect(report.totals.estimatedUsd).toBeCloseTo(0.003);
  expect(report.totals.partialUsd).toBeCloseTo(0.002);
  expect(report.days).toHaveLength(1);
  expect(report.days[0].day).toBe('2026-09-27');
  expect(report.models.reduce((sum, item) => sum + item.calls, 0)).toBe(5);
  expect(report.kinds.reduce((sum, item) => sum + item.calls, 0)).toBe(5);
  expect(report.undated).toMatchObject({ calls: 1, reportedUsd: 2 });
  const { days, models, kinds, ...totals } = report;
  expect(readHelperUsage(store, query)).toEqual(totals);
  for (const [breakdown, rows] of Object.entries({ days, models, kinds }))
    expect(readHelperUsage(store, { ...query, breakdown })).toEqual({
      ...totals,
      [breakdown]: rows,
    });
  expect(readHelperUsage(store, { ...query, breakdown: 'all' })).toEqual(report);
  expect(() => readHelperUsage(store, { ...query, breakdown: 'invalid' })).toThrow(
    'Invalid usage breakdown'
  );
  store.attempts.finish(reported, result(99));
  expect(usageReport(store, query)).toEqual(report);
  for (const range of [
    { from: '2026-02-30', to: '2026-09-27' },
    { from: '2026-09-28', to: '2026-09-27' },
  ])
    expect(() => readHelperUsage(store, range)).toThrow('INVALID_REQUEST');
});

test('deleting a conversation keeps numerical usage but removes all payloads and ownership links', () => {
  const store = createTestStore();
  const chat = createFixtureChat(store, 'Private story');
  add(store, chat.id, wire(), result(1), undefined, 'advisor');
  add(
    store,
    chat.id,
    wire({ judgment: { kind: 'main-refusal', inputHash: 'source-hash' } }),
    result(0.3)
  );
  const before = usageReport(store, query);
  expect(before.kinds.map((item) => item.kind).sort()).toEqual(['advisor', 'judgment']);
  deleteChat(store, chat.id);
  expect(usageReport(store, query)).toEqual(before);
  const rows = store.db.prepare('SELECT * FROM attempts').all();
  expect(rows).toHaveLength(2);
  for (const row of rows)
    expect(row).toMatchObject({
      chat_id: null,
      run_id: null,
      job_id: null,
      usage_detached: 1,
      error: null,
      raw_usage: null,
      request: '{}',
    });
  expect(JSON.stringify(rows)).not.toContain('PRIVATE_CANARY');
  expect(store.db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
});

test('ephemeral input translation and a late detached completion never persist draft text or restore deleted prose', () => {
  const store = createTestStore();
  const chat = createFixtureChat(store, 'Ephemeral');
  const id = store.attempts.start(chat.id, null, null, wire(), {
    kind: 'input-translation',
    retainContent: false,
  });
  expect(
    JSON.stringify(store.db.prepare('SELECT * FROM attempts WHERE id=?').get(id))
  ).not.toContain('PRIVATE_CANARY');
  detachAttemptUsage(store.db, [id]);
  store.attempts.finish(id, result(0.02));
  const row = store.db.prepare('SELECT * FROM attempts WHERE id=?').get(id)!;
  expect(row).toMatchObject({
    status: 'completed',
    usage_kind: 'input-translation',
    input_tokens: 1000,
    output_tokens: 100,
    cost_usd: 0.02,
    request: '{}',
    raw_usage: null,
  });
  expect(JSON.stringify(row)).not.toContain('PRIVATE_CANARY');
  expect(Number(row.estimated_usd)).toBeCloseTo(0.003);
});

test('ephemeral attempts retain a safe failure code, but deletion prevents late error restoration', () => {
  const store = createTestStore();
  const chat = createFixtureChat(store, 'Ephemeral failure');
  const failure = {
    ...result(null),
    status: 'error' as const,
    text: 'PRIVATE_OUTPUT',
    error: { code: 'HTTP_429' },
  };
  const live = store.attempts.start(chat.id, null, null, wire(), {
    kind: 'input-translation',
    retainContent: false,
  });
  store.attempts.finish(live, failure);
  const row = store.db.prepare('SELECT * FROM attempts WHERE id=?').get(live)!;
  expect(row).toMatchObject({ error: 'HTTP_429', request: '{}', raw_usage: null });
  expect(JSON.parse(String(row.response))).toMatchObject({
    error: { code: 'HTTP_429' },
    executionDiagnostic: { elapsedMs: expect.any(Number) },
  });
  expect(JSON.stringify(row)).not.toContain('PRIVATE_OUTPUT');
  expect(JSON.stringify(row)).not.toContain('PRIVATE_CANARY');
  const late = store.attempts.start(chat.id, null, null, wire(), {
    kind: 'input-translation',
    retainContent: false,
  });
  detachAttemptUsage(store.db, [late]);
  store.attempts.finish(late, failure);
  const detached = store.db.prepare('SELECT * FROM attempts WHERE id=?').get(late)!;
  expect(detached).toMatchObject({ chat_id: null, error: null, request: '{}' });
  expect(JSON.parse(String(detached.response))).not.toHaveProperty('error');
});

test('writing rollup pairs token samples, distinguishes missing cache data and excludes non-writing attempts', () => {
  const store = createTestStore();
  const input = wire({ protocol: 'vertex-gemini-v1', pricingSnapshot: undefined });
  const record = (tokens: number, raw: ProviderResult['usage']['raw']) => {
    const output = result(0.25);
    return add(store, null, input, {
      ...output,
      usage: { ...output.usage, inputTokens: tokens, raw },
    });
  };
  record(3000, { total_input_tokens: 3000, total_cached_tokens: 2400, total_thought_tokens: 35 });
  record(1000, { total_input_tokens: 1000 });
  record(500, { total_input_tokens: 500, total_cached_tokens: null });
  record(400, { total_input_tokens: 400, total_cached_tokens: 800 });
  record(500, null);
  const synthetic = record(1, { total_input_tokens: 1 });
  store.db.prepare('UPDATE attempts SET is_synthetic=1 WHERE id=?').run(synthetic);
  add(store, null, wire(), result(), undefined, 'advisor');
  add(store, null, wire(), result(), '2026-09-27T15:00:00.000Z');
  expect(readHelperUsage(store, { ...query, breakdown: 'writing' })).toMatchObject({
    totals: { calls: 6 },
    writing: [
      {
        phase: null,
        indexMode: null,
        toolRound: null,
        calls: 5,
        cacheSamples: 2,
        cacheSampleInputTokens: 4000,
        cacheReadTokens: 2400,
        cacheReadFraction: 0.6,
        reportedUsd: 1.25,
        cacheWriteSamples: 0,
        cacheWriteTokens: null,
        reasoningTokens: 35,
        reasoningSamples: 1,
        entityReads: null,
      },
    ],
  });
  expect(readHelperUsage(store, { ...query, breakdown: 'all' })).not.toHaveProperty('writing');
});

test('agent writing breakdown and SQL retain only measurements after cleanup and lose linkage on deletion', async () => {
  const store = createTestStore();
  const chat = createFixtureChat(store, 'PRIVATE_CANARY');
  const run = queued(store, chat.id);
  store.startRun(run.id);
  const index = {
    mode: 'full' as const,
    workId: 'fixture-work',
    workRevision: 3,
    tokens: 8234,
    entities: 47,
    indexed: 47,
  };
  const receipt = {
    version: 1 as const,
    model: { modelId: 'usage-model', title: 'PRIVATE_CANARY' },
    prompt: null,
    persona: null,
    summary: null,
  };
  const tools = {
    calls: 2,
    denied: 0,
    searches: 0,
    reads: 2,
    entityReads: 2,
    entityItems: 4,
    entityResultTokens: 3456,
    entityOnly: true,
  };
  for (const writer of [
    { phase: 'initial' as const, index },
    { phase: 'tools' as const, index, tools },
    {
      phase: 'tools' as const,
      index,
      tools: { ...tools, calls: 3, searches: 1, entityOnly: false },
    },
  ]) {
    const id = store.attempts.start(
      chat.id,
      run.id,
      null,
      wire({
        requestReceipt: { ...receipt, writer },
        requestContext: { estimatedInputTokens: 9010, inputTokenLimit: 24000 },
      })
    );
    store.attempts.finish(id, { ...result(0.02), timing: { firstTextMs: 67 } });
    store.db
      .prepare('UPDATE attempts SET started_at=? WHERE id=?')
      .run('2026-09-26T15:00:00.000Z', id);
  }
  store.completeRun(run.id, 'PRIVATE_CANARY', {
    modelCalls: 3,
    inputTokens: 3000,
    outputTokens: 300,
    costUsd: 0.06,
  });
  const report = await executeMcpTool(
    'settings_manage',
    { action: 'usage_read', groupBy: 'writing', ...query },
    {
      store,
      signal: new AbortController().signal,
      chatChanged: () => {},
      chatDeleted: () => {},
      sceneChanged: () => {},
    }
  );
  expect(report.isError).not.toBe(true);
  expect(JSON.stringify(report)).not.toContain('PRIVATE_CANARY');
  const parsed = JSON.parse((report.content as { text: string }[])[0]!.text);
  expect(parsed.writing).toHaveLength(3);
  expect(parsed.writing).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        phase: 'initial',
        calls: 1,
        linkedRuns: 1,
        indexMode: 'full',
        indexTokens: 8234,
        toolRound: null,
        cacheReadFraction: 0,
      }),
      expect.objectContaining({
        phase: 'tools',
        toolRound: 'entity-only',
        calls: 1,
        toolCalls: 2,
        entityReads: 2,
        entityItems: 4,
        entityResultTokens: 3456,
        avgFirstTextMs: 67,
      }),
      expect.objectContaining({
        phase: 'tools',
        toolRound: 'mixed',
        calls: 1,
        knowledgeSearches: 1,
        entityReads: 2,
      }),
    ])
  );
  const read = () =>
    executeDbQuery(store.path, { sql: `SELECT * FROM agent_usage WHERE entity_only=1` });
  const detail = read();
  expect(detail).toMatchObject({
    rows: [
      {
        run_id: run.id,
        writer_phase: 'tools',
        work_id: 'fixture-work',
        work_revision: 3,
        entity_index_mode: 'full',
        entity_count: 47,
        indexed_entities: 47,
        entity_index_tokens: 8234,
        entity_reads: 2,
        input_token_limit: 24000,
        estimated_input_tokens: 9010,
        first_text_ms: 67,
        entity_items: 4,
        entity_result_tokens: 3456,
      },
    ],
  });
  expect(JSON.stringify(detail)).not.toContain('PRIVATE_CANARY');
  deleteChat(store, chat.id);
  expect(read()).toMatchObject({ rows: [] });
  expect(readHelperUsage(store, { ...query, breakdown: 'writing' })).toMatchObject({
    totals: parsed.totals,
    writing: [
      {
        calls: 3,
        linkedRuns: 0,
        phase: null,
        indexMode: null,
        cacheSamples: 0,
        cacheReadFraction: null,
        entityReads: null,
      },
    ],
  });
});

test('CSV exports one grouping, includes coverage columns and neutralizes spreadsheet formulas in model IDs', () => {
  const store = createTestStore();
  add(store, null, wire({ modelId: '=HYPERLINK("https://example.invalid")' }), result(0));
  const report = usageReport(store, query);
  const csv = usageCsv(report, 'model');
  expect(csv.charCodeAt(0)).toBe(0xfeff);
  expect(csv).toContain('"\'=HYPERLINK');
  expect(csv).toContain('"비용 미확인 호출"');
  expect(csv.trim().split('\r\n')).toHaveLength(2);
  expect(csv).not.toContain('PRIVATE_CANARY');
  expect(csv.startsWith('\uFEFF"구분","프로바이더 ID","호출"')).toBe(true);
});

test('usageReport separates unreported refused/cancelled/error calls from unpriced calls across KST and custom time zones', () => {
  const store = createTestStore();
  const chat = createFixtureChat(store, 'Usage breakdown');
  const unknownUsage = {
    inputTokens: null,
    outputTokens: null,
    costUsd: null,
    raw: null,
    priceRevision: null,
  };
  const paidCacheWire = (overrides: Partial<WireRecord> = {}) => {
    const base = wire(overrides);
    return base.pricingSnapshot
      ? {
          ...base,
          pricingSnapshot: {
            ...base.pricingSnapshot,
            rates: { ...base.pricingSnapshot.rates, cacheRead: 0.1 },
          },
        }
      : base;
  };
  // Priced completed call
  add(store, chat.id, paidCacheWire(), result(0.25));
  // Unreported refused, cancelled, and error calls
  add(store, chat.id, paidCacheWire({ role: 'title' }), {
    ...result(null, 'refused'),
    usage: unknownUsage,
  });
  add(store, chat.id, paidCacheWire({ role: 'inputSuggestion' }), {
    ...result(null, 'cancelled'),
    usage: unknownUsage,
  });
  add(store, chat.id, paidCacheWire({ role: 'translation' }), {
    ...result(null, 'error'),
    usage: unknownUsage,
  });
  // Genuinely unpriced completed call (tokens known, no pricing snapshot)
  add(store, chat.id, paidCacheWire({ pricingSnapshot: undefined }), result(null, 'completed'));
  // Refused call WITH reported tokens but missing pricing must stay unknown, not excluded
  add(store, chat.id, paidCacheWire({ pricingSnapshot: undefined }), result(null, 'refused'));

  const kst = usageReport(store, query);
  expect(kst.totals).toMatchObject({
    calls: 6,
    unknownInputCalls: 3,
    unknownOutputCalls: 3,
    unknownCostCalls: 5,
    unreportedRefusedCalls: 1,
    unreportedCancelledCalls: 1,
    unreportedErrorCalls: 1,
  });
  expect(kst.days[0]).toMatchObject({
    unreportedRefusedCalls: 1,
    unreportedCancelledCalls: 1,
    unreportedErrorCalls: 1,
  });

  const ny = usageReport(store, {
    from: '2026-09-26',
    to: '2026-09-26',
    timeZone: 'America/New_York',
  });
  expect(ny.days).toHaveLength(1);
  expect(ny.days[0]).toMatchObject({
    day: '2026-09-26',
    calls: 6,
    unknownCostCalls: 5,
    unreportedRefusedCalls: 1,
    unreportedCancelledCalls: 1,
    unreportedErrorCalls: 1,
  });

  expect(usageCostNote(kst.totals)).toBe('거절 1회, 중단 1회, 오류 1회 미포함, 미확인 2회');
  expect(usageTokenNote(kst.totals)).toBeNull();
  expect(usageModelCostSuffix(kst.totals)).toBe(', 일부 미확인');

  const refusedOnly = {
    ...kst.totals,
    calls: 2,
    inputTokens: 0,
    outputTokens: 0,
    reportedUsd: 0,
    estimatedUsd: 0,
    partialUsd: 0,
    partialCalls: 0,
    unknownInputCalls: 2,
    unknownOutputCalls: 2,
    unknownCostCalls: 2,
    unreportedRefusedCalls: 2,
    unreportedCancelledCalls: 0,
    unreportedErrorCalls: 0,
  };
  expect(usageCost(refusedOnly)).toBe('거절됨');
  expect(usageCostNote(refusedOnly)).toBe('거절 2회 미포함');
  expect(usageTokenNote(refusedOnly)).toBeNull();
  expect(usageModelCostSuffix(refusedOnly)).toBe(', 일부 미포함');

  const { buckets } = usageBuckets({
    from: '2026-09-27',
    to: '2026-09-27',
    days: [{ day: '2026-09-27', ...refusedOnly }],
  });
  expect(buckets[0]).toMatchObject({ unknown: 0, excluded: 2 });
  expect(bucketLabel(buckets[0]!)).toBe('2026-09-27, 비용 미포함, 2회, 미포함 2회');
});

test('groupUsageKinds aggregates raw usage kinds into clean display buckets without losing counts', () => {
  const mk = (kind: UsageKind, calls: number, reportedUsd: number, inputTokens: number) => ({
    kind,
    calls,
    inputTokens,
    outputTokens: calls * 100,
    unknownInputCalls: 0,
    unknownOutputCalls: 0,
    reportedUsd,
    estimatedUsd: 0,
    partialUsd: 0,
    partialCalls: 0,
    unknownCostCalls: 0,
    runningCalls: 0,
    unreportedRefusedCalls: 0,
    unreportedCancelledCalls: 0,
    unreportedErrorCalls: 0,
  });
  const grouped = groupUsageKinds([
    mk('writing', 4, 0.4, 4000),
    mk('web-search', 1, 0.05, 500),
    mk('translation', 2, 0.1, 2000),
    mk('input-translation', 1, 0.01, 200),
    mk('input-suggestion', 3, 0.03, 900),
    mk('judgment', 5, 0.002, 1000),
    mk('title', 2, 0.001, 300),
  ]);
  expect(grouped.map((g) => g.id)).toEqual(['writing', 'translation', 'suggestion', 'other']);
  expect(grouped[0]).toMatchObject({
    id: 'writing',
    label: '본문 작성',
    calls: 5,
    inputTokens: 4500,
    members: [
      { kind: 'writing', calls: 4 },
      { kind: 'web-search', calls: 1 },
    ],
  });
  expect(grouped[1]).toMatchObject({
    id: 'translation',
    label: '번역',
    calls: 3,
    inputTokens: 2200,
  });
  expect(grouped[2]).toMatchObject({
    id: 'suggestion',
    label: '다음 입력 제안',
    calls: 3,
  });
  expect(grouped[3]).toMatchObject({
    id: 'other',
    label: '보조 및 기타',
    calls: 7,
    members: [
      { kind: 'judgment', calls: 5 },
      { kind: 'title', calls: 2 },
    ],
  });
});
