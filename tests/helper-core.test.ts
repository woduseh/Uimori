import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { helperGenerationFromModel } from '../core/model-capabilities.js';
import { validateModelPricing } from '../core/model-pricing.js';
import { sha256Hex } from '../core/sha256.js';
import { evaluateAcpPermission } from '../server/acp/permission-gate.js';
import { executeDbQuery } from '../server/db/db-query.js';
import { updateAgentPermissions } from '../server/helper/agent-permissions.js';
import {
  assertAgentToolSafety,
  assertRegistryIntegrity,
  findAgentToolSpec,
} from '../server/helper/agent-tools.js';
import { invokeHelperGuideTool } from '../server/helper/helper-guide-tools.js';
import {
  backfillModelPricing,
  readModelPricing,
  updateModelPricing,
} from '../server/helper/helper-pricing-tools.js';
import { listContents, listPromptPresets } from '../server/helper/helper-resource-tools.js';
import {
  applyHelperSettingsUpdate,
  readHelperUsage,
} from '../server/helper/helper-settings-tools.js';
import { executeMcpTool } from '../server/helper/mcp-tools.js';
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

test('sha256Hex matches Web Crypto across ASCII, multi-block, Korean UTF-8, and emoji inputs', async () => {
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
    const bytes = new TextEncoder().encode(sample);
    const expected = Buffer.from(await crypto.subtle.digest('SHA-256', bytes)).toString('hex');
    expect(sha256Hex(sample)).toBe(expected);
    expect(sha256Hex(bytes)).toBe(expected);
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

test('pricing schema exposes longContext/batchLongContext fields and reports actionable validation errors', () => {
  const settingsSpec = findAgentToolSpec('settings_manage');
  const rootSchema = settingsSpec?.definition.inputSchema as
    | { properties?: Record<string, unknown> }
    | undefined;
  const pricingSchema = rootSchema?.properties?.pricing as
    | { anyOf?: Record<string, unknown>[]; properties?: Record<string, unknown> }
    | undefined;
  const pricingObj =
    pricingSchema?.properties ??
    (
      pricingSchema?.anyOf?.find(
        (branch) => branch && typeof branch === 'object' && 'properties' in branch
      ) as { properties?: Record<string, unknown> } | undefined
    )?.properties;
  expect(pricingObj).toBeDefined();
  expect(Object.keys(pricingObj!)).toEqual(
    expect.arrayContaining([
      'mode',
      'rates',
      'flexRates',
      'batchRates',
      'longContext',
      'flexLongContext',
      'batchLongContext',
      'sourceUrl',
      'checkedAt',
    ])
  );

  expect(() =>
    validateModelPricing({
      mode: 'manual',
      rates: { input: 8, cacheRead: 0.4, cacheWrite: 10, output: 40 },
      longContext: {
        thresholdTokens: 272000,
        rates: { input: 16, cacheRead: 0.8, cacheWrite: 20, output: 60 },
      },
    })
  ).toThrow(/INVALID_MODEL_PRICING:.*thresholdTokens.*aboveInputTokens/u);

  expect(() =>
    validateModelPricing({
      mode: 'manual',
      rates: { input: 8, cacheRead: 0.4, cacheWrite: 10, output: 40 },
      batchLongContext: {
        aboveInputTokens: 272000,
        rates: { input: 8, cacheRead: 0.4, cacheWrite: 10, output: 30 },
      },
    })
  ).toThrow(/INVALID_MODEL_PRICING:.*batchLongContext requires pricing\.batchRates/u);
});

test('model_pricing_read unpricedSummary, backfill dryRun/missingRateFields/includePartial, and agent_usage cache columns work together', () => {
  const store = createStore();
  const conn = store.product.connection({
    title: 'OpenAI Test',
    protocol: 'openai-responses-v1',
    endpoint: 'https://api.openai.com/v1/responses',
    credentialRef: 'TEST_KEY',
    enabled: true,
  });
  const model = store.product.model({
    title: 'gpt-6.3-astra',
    connectionId: conn.id,
    modelId: 'gpt-6.3-astra',
    maxOutputTokens: 16384,
    temperature: null,
    enabled: true,
  });

  const now = '2026-12-12T00:00:00.000Z';
  const insertAttempt = store.db.prepare(
    `INSERT INTO attempts(id,chat_id,run_id,job_id,role,connection_id,model_id,status,request,response,input_tokens,output_tokens,cost_usd,raw_usage,started_at,usage_kind,is_synthetic,usage_detached,estimated_usd,estimated_subtotal_usd,estimate_status)
     VALUES(?,NULL,NULL,NULL,'main',?,?, 'completed', ?, '{}', ?, ?, ?, ?, ?, 'main', 0, 0, ?, ?, ?)`
  );
  // Two unpriced calls with cache_write_tokens (10_000 each -> $0.10 cacheWrite each at $10/1M)
  const rawUsage = JSON.stringify({
    input_tokens: 20_000,
    output_tokens: 1_000,
    input_tokens_details: { cached_tokens: 2_000, cache_write_tokens: 10_000 },
  });
  insertAttempt.run(
    'att-1',
    conn.id,
    'gpt-6.3-astra',
    '{}',
    20_000,
    1_000,
    null,
    rawUsage,
    now,
    null,
    0,
    'unavailable'
  );
  insertAttempt.run(
    'att-2',
    conn.id,
    'gpt-6.3-astra',
    '{}',
    20_000,
    1_000,
    null,
    rawUsage,
    now,
    null,
    0,
    'unavailable'
  );
  // Already-estimated call and provider-reported call must remain untouched by includePartial
  insertAttempt.run(
    'att-estimated',
    conn.id,
    'gpt-6.3-astra',
    JSON.stringify({ pricingSnapshot: { version: 1 } }),
    10_000,
    500,
    null,
    rawUsage,
    now,
    0.123,
    0.123,
    'estimated'
  );
  insertAttempt.run(
    'att-reported',
    conn.id,
    'gpt-6.3-astra',
    '{}',
    10_000,
    500,
    0.5,
    rawUsage,
    now,
    null,
    0,
    'unavailable'
  );

  // 1) model_pricing_read reports unpricedSummary including cache-write detection
  const readBefore = readModelPricing(store, { modelId: model.id }) as {
    revision: number;
    unpricedSummary: {
      unpricedCalls: number;
      partialCalls: number;
      hasCacheRead: boolean;
      hasCacheWrite: boolean;
      maxInputTokens: number;
      modes: { realtime: number; batch: number };
    };
  };
  expect(readBefore.unpricedSummary).toMatchObject({
    unpricedCalls: 2,
    partialCalls: 0,
    hasCacheRead: true,
    hasCacheWrite: true,
    maxInputTokens: 20_000,
    modes: { realtime: 2, batch: 0 },
  });

  // 2) Save pricing without cacheWrite, dryRun backfill previews partial + missingRateFields without mutating DB
  const savedPartial = updateModelPricing(store, {
    modelId: model.id,
    expectedRevision: readBefore.revision,
    pricing: {
      mode: 'manual',
      rates: { input: 8, cacheRead: 0.4, cacheWrite: null, output: 40 },
    },
  }) as { revision: number };

  const preview = backfillModelPricing(store, { modelId: model.id, dryRun: true }) as {
    dryRun?: boolean;
    partialCalls: number;
    missingRateFields?: string[];
  };
  expect(preview.dryRun).toBe(true);
  expect(preview.partialCalls).toBe(2);
  expect(preview.missingRateFields).toEqual(['cacheWrite']);
  expect(
    (
      store.db.prepare("SELECT estimate_status FROM attempts WHERE id='att-1'").get() as {
        estimate_status: string;
      }
    ).estimate_status
  ).toBe('unavailable');

  // 3) Run actual backfill -> 2 calls become partial, missingRateFields identifies cacheWrite
  const firstBackfill = backfillModelPricing(store, { modelId: model.id }) as {
    partialCalls: number;
    missingRateFields?: string[];
    addedUsd: number;
  };
  expect(firstBackfill.partialCalls).toBe(2);
  expect(firstBackfill.missingRateFields).toEqual(['cacheWrite']);
  expect(firstBackfill.addedUsd).toBeCloseTo(2 * ((8_000 * 8 + 2_000 * 0.4 + 1_000 * 40) / 1e6), 6);

  // 4) Add cacheWrite=10; default backfill leaves partial alone, includePartial completes them with net addedUsd only
  updateModelPricing(store, {
    modelId: model.id,
    expectedRevision: savedPartial.revision,
    pricing: {
      mode: 'manual',
      rates: { input: 8, cacheRead: 0.4, cacheWrite: 10, output: 40 },
      longContext: {
        aboveInputTokens: 272_000,
        rates: { input: 16, cacheRead: 0.8, cacheWrite: 20, output: 60 },
      },
    },
  });
  const defaultRetry = backfillModelPricing(store, { modelId: model.id }) as {
    unpricedCalls: number;
    estimatedCalls: number;
  };
  expect(defaultRetry).toMatchObject({ unpricedCalls: 0, estimatedCalls: 0 });

  const completed = backfillModelPricing(store, {
    modelId: model.id,
    includePartial: true,
  }) as {
    unpricedCalls: number;
    estimatedCalls: number;
    partialCalls: number;
    addedUsd: number;
    missingRateFields?: string[];
  };
  expect(completed.unpricedCalls).toBe(2);
  expect(completed.estimatedCalls).toBe(2);
  expect(completed.partialCalls).toBe(0);
  expect(completed.missingRateFields).toBeUndefined();
  expect(completed.addedUsd).toBeCloseTo(0.2, 6);

  // Already-estimated and provider-reported calls stayed unchanged
  expect(
    (
      store.db.prepare("SELECT estimated_usd FROM attempts WHERE id='att-estimated'").get() as {
        estimated_usd: number;
      }
    ).estimated_usd
  ).toBe(0.123);
  expect(
    store.db
      .prepare("SELECT cost_usd, estimate_status FROM attempts WHERE id='att-reported'")
      .get() as {
      cost_usd: number;
      estimate_status: string;
    }
  ).toEqual({ cost_usd: 0.5, estimate_status: 'unavailable' });

  // 5) agent_usage SQL view exposes cache_read_tokens, cache_write_tokens, execution_mode, started_at, estimate_notes
  const usageRows = executeDbQuery(store.path, {
    sql: "SELECT id, started_at, execution_mode, cache_read_tokens, cache_write_tokens, estimate_status, estimate_notes FROM agent_usage WHERE id='att-1'",
  }) as { rows: Record<string, unknown>[] };
  expect(usageRows.rows[0]).toMatchObject({
    id: 'att-1',
    started_at: now,
    execution_mode: 'realtime',
    cache_read_tokens: 2_000,
    cache_write_tokens: 10_000,
    estimate_status: 'estimated',
  });
  expect(String(usageRows.rows[0]?.estimate_notes)).toContain('PRICED_AFTER_CALL');
});

test('guide_read supports scoped name+query search, resource_read lists content/prompt-preset, and usage_read defaults to last 30 days', async () => {
  const store = createStore();
  const bot = store.product.content(fixtureBotInput('Harbor Oracle', 'Watches the tide.'));
  const preset = store.product.promptPreset({
    title: 'Evening Prose',
    role: 'main',
    text: 'Write calmly.',
  });

  // Scoped guide search with name + query
  const scoped = invokeHelperGuideTool({ name: 'MODEL-PRICING', query: '장문' }) as {
    name?: string;
    matches: { name: string }[];
  };
  expect(scoped.name).toBe('MODEL-PRICING');
  expect(scoped.matches.length).toBeGreaterThan(0);
  expect(scoped.matches.every((m) => m.name === 'MODEL-PRICING')).toBe(true);
  expect(() => invokeHelperGuideTool({ name: 'NONEXISTENT-GUIDE', query: '장문' })).toThrow(
    /GUIDE_NOT_FOUND/u
  );

  // resource_read action=list for content and prompt-preset (direct + through MCP dispatcher)
  const listedContent = listContents(store, { query: 'harbor' });
  expect(listedContent.items).toEqual([
    expect.objectContaining({ id: bot.id, title: 'Harbor Oracle', kind: 'bot' }),
  ]);
  const listedPresets = listPromptPresets(store, { query: 'evening' });
  expect(listedPresets.items).toEqual([
    expect.objectContaining({ id: preset.id, title: 'Evening Prose', role: 'main' }),
  ]);
  const mcpListed = await executeMcpTool(
    'resource_read',
    { kind: 'content', action: 'list', query: 'harbor' },
    {
      store,
      signal: new AbortController().signal,
      chatChanged: () => {},
      chatDeleted: () => {},
      sceneChanged: () => {},
    }
  );
  expect(mcpListed.isError).not.toBe(true);
  expect(JSON.parse((mcpListed.content as { text: string }[])[0]!.text)).toMatchObject({
    items: [expect.objectContaining({ id: bot.id, title: 'Harbor Oracle' })],
  });

  // usage_read without from/to defaults cleanly to 30-day KST window
  const report = readHelperUsage(store, { breakdown: 'models' }) as {
    from: string;
    to: string;
    timeZone: string;
  };
  expect(report.timeZone).toBe('Asia/Seoul');
  expect(report.from).toMatch(/^\d{4}-\d{2}-\d{2}$/u);
  expect(report.to).toMatch(/^\d{4}-\d{2}-\d{2}$/u);
  expect(report.from <= report.to).toBe(true);

  // INVALID_SETTING includes allowed setting names
  expect(() =>
    applyHelperSettingsUpdate(store, { setting: 'nonexistent.key', expectedRevision: 0, value: 1 })
  ).toThrow(/INVALID_SETTING:.*global\.mainModel/u);
});
