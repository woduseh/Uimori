import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { generationWithDefaultAutomaticCache } from '../core/model-capabilities.js';
import { validateModelPricing } from '../core/model-pricing.js';
import { sha256Hex } from '../core/sha256.js';
import { emptyTheme } from '../core/themes.js';
import { evaluateAcpPermission } from '../server/acp/permission-gate.js';
import { executeDbQuery } from '../server/db/db-query.js';
import { inspectNextRequest } from '../server/execution/request-preview.js';
import { updateAgentPermissions } from '../server/helper/agent-permissions.js';
import {
  assertAgentToolSafety,
  assertRegistryIntegrity,
  findAgentToolSpec,
} from '../server/helper/agent-tools.js';
import { invokeHelperGuideTool } from '../server/helper/helper-guide-tools.js';
import {
  readModelParameters,
  updateModelParameters,
} from '../server/helper/helper-model-parameter-tools.js';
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
import { modelWorkspace } from '../server/library/prompt-workspace.js';
import { saveTheme, selectTheme, storyUiThemeChoices } from '../server/library/themes.js';
import { REPRICED_AFTER_CALL } from '../server/providers/usage-backfill.js';
import { Store } from '../server/store.js';
import { pricingNote } from '../web/features/providers/pricing-display.js';
import { NATIVE_WORK_FORMAT } from '../core/content-model.js';
import { createEmptyNativeWork } from '../core/native-work.js';
import {
  createEntity,
  createEpistemic,
  createRelation,
  createVoiceSeed,
  upsertEpistemicHolder,
} from '../server/library/narrative-graph-store.js';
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
    'agent_narrative_entities',
    'agent_narrative_relations',
    'agent_narrative_voice_seeds',
    'agent_narrative_epistemics',
    'agent_narrative_epistemic_holders',
    'agent_narrative_ledger',
    'agent_turn_frames',
    'agent_scene_checkpoints',
  ]);

  const nativeWork = store.product.content({
    format: NATIVE_WORK_FORMAT,
    kind: 'bot',
    title: 'Native Harbor',
    description: 'Pure prose world',
    work: { ...createEmptyNativeWork(), premiseMd: 'Foggy coast premise' },
  });
  const e1 = createEntity(store, nativeWork.id, {
    slug: 'serin',
    kind: 'character',
    name: '세린',
    summaryMd: 'Public keeper',
  }).entity;
  const e2 = createEntity(store, nativeWork.id, {
    slug: 'dohan',
    kind: 'character',
    name: '도한',
    summaryMd: 'Public guest',
  }).entity;
  const ep = createEpistemic(store, nativeWork.id, {
    slug: 'harbor-secret',
    subjectEntityId: e1.id,
    title: 'Hidden oath',
    truthMd: 'TOP_SECRET_TRUTH_NEVER_EXPOSED',
  }).epistemic;
  upsertEpistemicHolder(store, nativeWork.id, ep.id, e1.id, {
    state: 'knows',
    perceivedMd: 'SECRET_PERCEPTION',
  });
  createRelation(store, nativeWork.id, {
    fromEntityId: e1.id,
    toEntityId: e2.id,
    relationKind: 'public-ally',
    visibility: 'public',
  });
  createRelation(store, nativeWork.id, {
    fromEntityId: e2.id,
    toEntityId: e1.id,
    relationKind: 'secret-betrayal',
    visibility: 'secret',
    epistemicId: ep.id,
  });
  createVoiceSeed(store, nativeWork.id, {
    entityId: e1.id,
    textMd: 'Public greeting line',
    visibility: { kind: 'public' },
  });
  createVoiceSeed(store, nativeWork.id, {
    entityId: e1.id,
    textMd: 'Secret confession line',
    visibility: { kind: 'requires-secret', secretId: ep.id },
  });

  const hiddenWork = store.product.content({
    format: NATIVE_WORK_FORMAT,
    kind: 'bot',
    title: 'Hidden Work',
    description: '',
    work: createEmptyNativeWork(),
  });
  createEntity(store, hiddenWork.id, {
    slug: 'ghost',
    kind: 'character',
    name: 'HIDDEN_ENTITY_NAME',
  });
  store.db.prepare("INSERT INTO library_hidden(kind,id) VALUES('content',?)").run(hiddenWork.id);

  const nativeDoc = executeDbQuery(store.path, {
    sql: "SELECT id, json_extract(document, '$.format') AS fmt, json_extract(document, '$.work.premiseMd') AS premise FROM agent_resources WHERE id=?",
    params: [nativeWork.id],
  }) as { rows: Record<string, unknown>[] };
  expect(nativeDoc.rows).toEqual([
    { id: nativeWork.id, fmt: 'native-work-v1', premise: 'Foggy coast premise' },
  ]);

  const publicEntities = executeDbQuery(store.path, {
    sql: 'SELECT slug, name FROM agent_narrative_entities ORDER BY slug',
  }) as { rows: Record<string, unknown>[] };
  expect(publicEntities.rows).toEqual([
    { slug: 'dohan', name: '도한' },
    { slug: 'serin', name: '세린' },
  ]);

  const allRelations = executeDbQuery(store.path, {
    sql: 'SELECT relation_kind, visibility, epistemic_id FROM agent_narrative_relations ORDER BY relation_kind',
  }) as { rows: Record<string, unknown>[] };
  expect(allRelations.rows).toEqual([
    { relation_kind: 'public-ally', visibility: 'public', epistemic_id: null },
    { relation_kind: 'secret-betrayal', visibility: 'secret', epistemic_id: ep.id },
  ]);

  const allSeeds = executeDbQuery(store.path, {
    sql: 'SELECT text_md FROM agent_narrative_voice_seeds ORDER BY text_md',
  }) as { rows: Record<string, unknown>[] };
  expect(allSeeds.rows).toEqual([
    { text_md: 'Public greeting line' },
    { text_md: 'Secret confession line' },
  ]);

  const epistemics = executeDbQuery(store.path, {
    sql: 'SELECT slug, truth_md FROM agent_narrative_epistemics',
  }) as { rows: Record<string, unknown>[] };
  expect(epistemics.rows).toEqual([
    { slug: 'harbor-secret', truth_md: 'TOP_SECRET_TRUTH_NEVER_EXPOSED' },
  ]);

  const holders = executeDbQuery(store.path, {
    sql: 'SELECT state, perceived_md FROM agent_narrative_epistemic_holders',
  }) as { rows: Record<string, unknown>[] };
  expect(holders.rows).toEqual([{ state: 'knows', perceived_md: 'SECRET_PERCEPTION' }]);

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
    'SELECT * FROM narrative_epistemics',
    'SELECT truth_md FROM narrative_epistemics',
    'SELECT * FROM narrative_epistemic_holders',
    'SELECT * FROM narrative_ledger_events',
    'SELECT * FROM chat_turn_frame',
    'SELECT * FROM narrative_entities',
    'SELECT * FROM narrative_relations',
    'SELECT * FROM narrative_voice_seeds',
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

test('generationWithDefaultAutomaticCache enables automatic prompt cache on OpenAI Responses and Anthropic when unset', () => {
  expect(
    generationWithDefaultAutomaticCache(
      { modelId: 'gpt-5.6-sol', maxOutputTokens: 4096, temperature: null },
      'openai-responses-v1'
    ).cacheMode
  ).toBe('automatic');
  expect(
    generationWithDefaultAutomaticCache(
      { modelId: 'gpt-5.6-sol', maxOutputTokens: 4096, temperature: null, cacheMode: 'disabled' },
      'openai-responses-v1'
    ).cacheMode
  ).toBe('disabled');
  expect(
    generationWithDefaultAutomaticCache(
      { modelId: 'claude-fable-5-2', maxOutputTokens: 4096, temperature: null },
      'anthropic-messages-v1'
    )
  ).toMatchObject({ cacheMode: 'automatic' });
  expect(
    generationWithDefaultAutomaticCache(
      { modelId: 'claude-fable-5-2', maxOutputTokens: 4096, temperature: null },
      'anthropic-messages-v1'
    ).cacheTtl
  ).toBeUndefined();
  expect(
    generationWithDefaultAutomaticCache(
      {
        modelId: 'claude-fable-5-2',
        maxOutputTokens: 4096,
        temperature: null,
        executionMode: 'batch',
      },
      'anthropic-messages-v1'
    )
  ).toMatchObject({ cacheMode: 'automatic', cacheTtl: '1h' });
  expect(
    generationWithDefaultAutomaticCache(
      {
        modelId: 'claude-opus-5-5',
        maxOutputTokens: 4096,
        temperature: null,
        executionMode: 'batch',
      },
      'anthropic-messages-v1'
    )
  ).toMatchObject({ cacheMode: 'automatic', cacheTtl: '1h' });
  expect(
    generationWithDefaultAutomaticCache(
      {
        modelId: 'claude-fable-5-2',
        maxOutputTokens: 4096,
        temperature: null,
        executionMode: 'batch',
        cacheMode: 'disabled',
      },
      'anthropic-messages-v1'
    )
  ).toEqual({ maxOutputTokens: 4096, temperature: null, cacheMode: 'disabled' });
  expect(
    generationWithDefaultAutomaticCache(
      {
        modelId: 'claude-fable-5-2',
        maxOutputTokens: 4096,
        temperature: null,
        executionMode: 'batch',
        cacheMode: 'explicit',
      },
      'anthropic-messages-v1'
    )
  ).toEqual({ maxOutputTokens: 4096, temperature: null, cacheMode: 'explicit' });
  expect(
    generationWithDefaultAutomaticCache(
      { modelId: 'custom-unverified-claude', maxOutputTokens: 4096, temperature: null },
      'anthropic-messages-v1'
    ).cacheMode
  ).toBeUndefined();
});

test('model_parameters_read and model_parameters_update support cacheMode and cacheTtl on Anthropic models', () => {
  const store = createStore();
  const connection = store.product.connection({
    title: 'Anthropic Messages',
    protocol: 'anthropic-messages-v1',
    endpoint: 'https://api.anthropic.com/v1',
    enabled: true,
  });
  const model = store.product.model({
    title: 'Claude Fable 5.2',
    connectionId: connection.id,
    modelId: 'claude-fable-5-2',
    maxOutputTokens: 128000,
    temperature: null,
    outputEffort: 'xhigh',
    enabled: true,
  });

  const initial = readModelParameters(store, { modelId: model.id });
  expect(initial.supported).toContain('cacheMode');
  expect(initial.supported).toContain('cacheTtl');
  expect(initial.parameters.cacheMode).toBeNull();
  expect(initial.parameters.cacheTtl).toBeNull();

  const enabled = updateModelParameters(store, {
    modelId: model.id,
    expectedRevision: model.revision,
    changes: { cacheMode: 'automatic', cacheTtl: '1h' },
  });
  expect(enabled.changed).toBe(true);
  expect(enabled.parameters.cacheMode).toBe('automatic');
  expect(enabled.parameters.cacheTtl).toBe('1h');

  // Disabling cacheMode automatically clears lingering cacheTtl when caller omits cacheTtl
  const disabled = updateModelParameters(store, {
    modelId: model.id,
    expectedRevision: enabled.revision,
    changes: { cacheMode: 'disabled' },
  });
  expect(disabled.parameters.cacheMode).toBe('disabled');
  expect(disabled.parameters.cacheTtl).toBeNull();

  // Passing an explicit contradictory pair still fails validation
  expect(() =>
    updateModelParameters(store, {
      modelId: model.id,
      expectedRevision: disabled.revision,
      changes: { cacheMode: 'disabled', cacheTtl: '1h' },
    })
  ).toThrow();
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

test('storyUiThemeChoices omits choices when presentation is fixed and isolates bot-owned Story UI themes while preserving deleted-theme fallback', async () => {
  const store = createStore();
  const botA = store.product.content(fixtureBotInput('Bot Alpha', 'Alpha world.'));
  const botB = store.product.content(fixtureBotInput('Bot Beta', 'Beta world.'));
  const botC = store.product.content(fixtureBotInput('Bot Gamma', 'Gamma world.'));
  const botD = store.product.content(fixtureBotInput('Bot Delta', 'Delta world.'));

  const makeStoryTheme = (title: string, description: string, baseStyle: 'neon' | 'modern') =>
    saveTheme(store, {
      ...emptyTheme(),
      title,
      description,
      storyUi: { baseStyle, css: '& { border-radius: 8px; }' },
    });

  const alphaTheme = makeStoryTheme('Alpha Dedicated', 'Only for Alpha.', 'neon');
  const betaTheme = makeStoryTheme('Beta Dedicated', 'Only for Beta.', 'modern');
  const sharedSeriesTheme = makeStoryTheme(
    'Alpha+Delta Series',
    'Shared by Alpha and Delta.',
    'neon'
  );
  const unassignedTheme = makeStoryTheme('Global Editorial', 'Shared unassigned theme.', 'modern');
  const chromeOnlyTheme = makeStoryTheme('Beta Chrome Only', 'Used only for app chrome.', 'modern');

  selectTheme(store, {
    dimension: 'storyUi',
    scope: 'bot',
    targetId: botA.id,
    themeId: alphaTheme.id,
  });
  selectTheme(store, {
    dimension: 'storyUi',
    scope: 'bot',
    targetId: botB.id,
    themeId: betaTheme.id,
  });
  // App-appearance binding (`dimension: 'theme'`) must not hide an unassigned Story UI theme
  selectTheme(store, {
    dimension: 'theme',
    scope: 'bot',
    targetId: botB.id,
    themeId: chromeOnlyTheme.id,
  });
  // Bind sharedSeriesTheme to Delta in Story UI, and later also test multi-bot sharing
  selectTheme(store, {
    dimension: 'storyUi',
    scope: 'bot',
    targetId: botD.id,
    themeId: sharedSeriesTheme.id,
  });

  // 1) Fixed built-in style, fixed live custom theme, or bot with live botStoryUiTheme -> undefined (0 bytes)
  expect(storyUiThemeChoices(store, botC.id, 'modern')).toBeUndefined();
  expect(storyUiThemeChoices(store, botC.id, `theme:${unassignedTheme.id}`)).toBeUndefined();
  expect(storyUiThemeChoices(store, botA.id, 'auto')).toBeUndefined();
  expect(storyUiThemeChoices(store, botA.id, undefined)).toBeUndefined();

  // 2) Bot without botStoryUiTheme in auto mode gets only unassigned Story UI themes (not Alpha/Beta/Delta dedicated themes, while keeping chromeOnlyTheme)
  const autoChoices = storyUiThemeChoices(store, botC.id, 'auto');
  expect(autoChoices?.botThemeId).toBeUndefined();
  expect(autoChoices?.themes.map((t) => t.title).sort()).toEqual([
    'Beta Chrome Only',
    'Global Editorial',
  ]);

  // 3) Deleted fixed `theme:<id>` falls back to model selection in renderer, so choices (including botA's own theme, excluding other bots' exclusive themes) are delivered
  const deletedFallbackChoices = storyUiThemeChoices(store, botA.id, 'theme:deleted-theme-id');
  expect(deletedFallbackChoices?.botThemeId).toBe(`theme:${alphaTheme.id}`);
  expect(deletedFallbackChoices?.themes.map((t) => t.title).sort()).toEqual([
    'Alpha Dedicated',
    'Beta Chrome Only',
    'Global Editorial',
  ]);

  // 4) Multi-bot shared theme (`sharedSeriesTheme` assigned to both botA and botD) stays visible to botA under deleted-theme fallback, but stays hidden from unrelated botC
  selectTheme(store, {
    dimension: 'storyUi',
    scope: 'bot',
    targetId: botA.id,
    themeId: sharedSeriesTheme.id,
  });
  expect(
    storyUiThemeChoices(store, botA.id, 'theme:deleted-theme-id')?.themes.map((t) => t.id)
  ).toContain(`theme:${sharedSeriesTheme.id}`);
  expect(storyUiThemeChoices(store, botC.id, 'auto')?.themes.map((t) => t.id)).not.toContain(
    `theme:${sharedSeriesTheme.id}`
  );

  // 5) Request preview staleness stays false across both fixed-theme suppression and auto filtering
  const conn = store.product.connection({
    title: 'Anthropic',
    protocol: 'anthropic-messages-v1',
    endpoint: 'https://api.anthropic.com/v1/messages',
    credentialRef: 'TEST_KEY',
    enabled: true,
  });
  const model = store.product.model({
    title: 'Claude Fable 5.2',
    connectionId: conn.id,
    modelId: 'claude-fable-5-2',
    maxOutputTokens: 8192,
    temperature: null,
    enabled: true,
  });
  applyHelperSettingsUpdate(store, {
    setting: 'global.mainModel',
    expectedRevision: modelWorkspace(store).revision,
    value: model.id,
  });
  const chatFixed = store.createChat('Alpha Chat', { botId: botA.id });
  applyHelperSettingsUpdate(
    store,
    { setting: 'chat.storyUi', expectedRevision: chatFixed.settingsRevision, value: true },
    chatFixed.id
  );
  const previewFixed = await inspectNextRequest(store, chatFixed.id, 'Open status screen.');
  expect(previewFixed.preview.snapshot.stale).toBe(false);
  expect(JSON.stringify(previewFixed.compilation?.messages ?? [])).not.toContain('themeChoices');

  const chatAuto = store.createChat('Gamma Chat', { botId: botC.id });
  applyHelperSettingsUpdate(
    store,
    { setting: 'chat.storyUi', expectedRevision: chatAuto.settingsRevision, value: true },
    chatAuto.id
  );
  const previewAuto = await inspectNextRequest(store, chatAuto.id, 'Open status screen.');
  expect(previewAuto.preview.snapshot.stale).toBe(false);
  const compiledText = JSON.stringify(previewAuto.compilation?.messages ?? []);
  expect(compiledText).toContain('Global Editorial');
  expect(compiledText).not.toContain('Beta Dedicated');
  expect(compiledText).not.toContain('Alpha+Delta Series');
});

test('model_pricing_backfill reestimate safely reprices non-reported estimated calls without degrading detached, partial, or mismatched-tier rows', () => {
  const store = createStore();
  const conn = store.product.connection({
    title: 'Anthropic Direct',
    protocol: 'anthropic-messages-v1',
    endpoint: 'https://api.anthropic.com/v1/messages',
    credentialRef: 'TEST_KEY',
    enabled: true,
  });
  const model = store.product.model({
    title: 'Claude Fable 5.2 (Batch)',
    connectionId: conn.id,
    modelId: 'claude-fable-5-2',
    maxOutputTokens: 65536,
    temperature: null,
    executionMode: 'batch',
    cacheMode: 'automatic',
    cacheTtl: '1h',
    enabled: true,
    pricing: {
      mode: 'manual',
      rates: { input: 10, cacheRead: 0.25, cacheWrite: 12.5, cacheWrite1h: 20, output: 50 },
      batchRates: { input: 5, cacheRead: 0.125, cacheWrite: 6.25, cacheWrite1h: 10, output: 25 },
      sourceUrl: 'https://claude.com/pricing#api',
      checkedAt: '2026-11-24',
    },
  });

  const now = '2026-12-10T03:00:00.000Z';
  const insert = store.db.prepare(
    `INSERT INTO attempts(id,chat_id,run_id,job_id,role,connection_id,model_id,status,request,response,input_tokens,output_tokens,cost_usd,raw_usage,started_at,usage_kind,is_synthetic,usage_detached,estimated_usd,estimated_subtotal_usd,estimate_status)
     VALUES(?,NULL,NULL,NULL,'main',?,?, 'completed', ?, ?, ?, ?, ?, ?, ?, 'writing', 0, ?, ?, ?, ?)`
  );
  const anthropicRaw = JSON.stringify({
    input_tokens: 10_000,
    cache_read_input_tokens: 40_000,
    cache_creation_input_tokens: 20_000,
    cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 20_000 },
    output_tokens: 50_000,
  });
  // Old batch estimate at (5 / 0.125 / 10 / 25): (10k*5 + 40k*0.125 + 20k*10 + 50k*25) / 1e6 = (50k + 5k + 200k + 1250k)/1e6 = 1.505 USD
  const oldBatchUsd = 1.505;
  // New official batch estimate at (4 / 0.10 / 8 / 20): exactly 0.8 * 1.505 = 1.204 USD
  const newBatchUsd = 1.204;

  insert.run(
    'fable-live-batch',
    conn.id,
    'claude-fable-5-2',
    JSON.stringify({
      executionMode: 'batch',
      pricingSnapshot: { version: 1, serviceTier: 'batch' },
    }),
    JSON.stringify({ estimatedCost: { status: 'estimated', usd: oldBatchUsd, lines: [] } }),
    70_000,
    50_000,
    null,
    anthropicRaw,
    now,
    0,
    oldBatchUsd,
    oldBatchUsd,
    'estimated'
  );
  // Detached deleted-chat row (`usage_detached = 1`, scrubbed raw_usage) must keep its historical estimate
  insert.run(
    'fable-detached',
    conn.id,
    'claude-fable-5-2',
    JSON.stringify({ executionMode: 'batch' }),
    JSON.stringify({ estimatedCost: { status: 'estimated', usd: 2.393, lines: [] } }),
    70_000,
    50_000,
    null,
    null,
    now,
    1,
    2.393,
    2.393,
    'estimated'
  );
  // Missing raw_usage even with usage_detached = 0 must not degrade from estimated to partial
  insert.run(
    'fable-no-raw',
    conn.id,
    'claude-fable-5-2',
    JSON.stringify({
      executionMode: 'batch',
      pricingSnapshot: { version: 1, serviceTier: 'batch' },
    }),
    JSON.stringify({ estimatedCost: { status: 'estimated', usd: 0.9, lines: [] } }),
    70_000,
    50_000,
    null,
    null,
    now,
    0,
    0.9,
    0.9,
    'estimated'
  );
  // Mismatched historical serviceTier (`flex` vs `standard` realtime) must stay untouched
  insert.run(
    'fable-tier-mismatch',
    conn.id,
    'claude-fable-5-2',
    JSON.stringify({
      executionMode: 'realtime',
      pricingSnapshot: { version: 1, serviceTier: 'flex' },
    }),
    JSON.stringify({ estimatedCost: { status: 'estimated', usd: 0.75, lines: [] } }),
    70_000,
    50_000,
    null,
    anthropicRaw,
    now,
    0,
    0.75,
    0.75,
    'estimated'
  );
  // Provider-reported cost (`cost_usd = 0` or `> 0`) must never be overwritten
  insert.run(
    'fable-reported-zero',
    conn.id,
    'claude-fable-5-2',
    JSON.stringify({
      executionMode: 'batch',
      pricingSnapshot: { version: 1, serviceTier: 'batch' },
    }),
    '{}',
    0,
    0,
    0,
    anthropicRaw,
    now,
    0,
    0.5,
    0.5,
    'estimated'
  );

  // Judgment backfill rejects `reestimate` explicitly
  expect(() => backfillModelPricing(store, { judgment: true, reestimate: true })).toThrow(
    /Judgment backfill does not accept reestimate/u
  );

  // Update rates to official Fable 5.2 pricing with `backfill: true, reestimate: true`
  const updated = updateModelPricing(store, {
    modelId: model.id,
    expectedRevision: model.revision,
    pricing: {
      mode: 'manual',
      rates: { input: 8, cacheRead: 0.2, cacheWrite: 10, cacheWrite1h: 16, output: 40 },
      batchRates: { input: 4, cacheRead: 0.1, cacheWrite: 5, cacheWrite1h: 8, output: 20 },
      sourceUrl: 'https://platform.claude.com/docs/en/about-claude/pricing',
      checkedAt: '2026-12-16',
    },
    backfill: true,
    reestimate: true,
  }) as {
    revision: number;
    backfill: {
      unpricedCalls: number;
      reestimatedCalls: number;
      unchangedCalls: number;
      addedUsd: number;
      netDeltaUsd: number;
    };
  };

  expect(updated.backfill).toMatchObject({
    unpricedCalls: 0,
    reestimatedCalls: 1,
    unchangedCalls: 1, // fable-tier-mismatch scanned and skipped; detached/no-raw/reported excluded by SQL
    addedUsd: 0,
  });
  expect(updated.backfill.netDeltaUsd).toBeCloseTo(newBatchUsd - oldBatchUsd, 6);

  const liveRow = store.db
    .prepare(
      "SELECT estimated_usd, estimate_status, json_extract(response,'$.estimatedCost.notes') AS notes FROM attempts WHERE id='fable-live-batch'"
    )
    .get() as { estimated_usd: number; estimate_status: string; notes: string };
  expect(liveRow.estimate_status).toBe('estimated');
  expect(liveRow.estimated_usd).toBeCloseTo(newBatchUsd, 6);
  expect(JSON.parse(liveRow.notes)).toContain(REPRICED_AFTER_CALL);
  expect(pricingNote(REPRICED_AFTER_CALL)).toBe('호출 이후 수정된 단가로 다시 계산한 추정이에요.');

  // Protected rows remain intact
  const amountOf = (id: string) =>
    (
      store.db.prepare('SELECT estimated_usd FROM attempts WHERE id=?').get(id) as {
        estimated_usd: number;
      }
    ).estimated_usd;
  expect(amountOf('fable-detached')).toBe(2.393);
  expect(amountOf('fable-no-raw')).toBe(0.9);
  expect(amountOf('fable-tier-mismatch')).toBe(0.75);
  expect(amountOf('fable-reported-zero')).toBe(0.5);

  // Second run (even after updating `checkedAt` metadata) is a 0-write idempotent no-op
  const metadataOnly = updateModelPricing(store, {
    modelId: model.id,
    expectedRevision: updated.revision,
    pricing: {
      mode: 'manual',
      rates: { input: 8, cacheRead: 0.2, cacheWrite: 10, cacheWrite1h: 16, output: 40 },
      batchRates: { input: 4, cacheRead: 0.1, cacheWrite: 5, cacheWrite1h: 8, output: 20 },
      sourceUrl: 'https://platform.claude.com/docs/en/models/fable-5-2/whats-new-fable-5-2',
      checkedAt: '2026-12-16T08:00:00Z',
    },
    backfill: true,
    reestimate: true,
  }) as {
    revision: number;
    backfill: {
      reestimatedCalls: number;
      unchangedCalls: number;
      addedUsd: number;
      netDeltaUsd: number;
    };
  };
  expect(metadataOnly.backfill).toMatchObject({
    reestimatedCalls: 0,
    unchangedCalls: 2,
    addedUsd: 0,
    netDeltaUsd: 0,
  });

  // Dropping cacheWrite1h to null so new estimate would degrade to `partial` must NOT downgrade existing `estimated` row
  const partialUpdate = updateModelPricing(store, {
    modelId: model.id,
    expectedRevision: metadataOnly.revision,
    pricing: {
      mode: 'manual',
      rates: { input: 8, cacheRead: 0.2, cacheWrite: 10, cacheWrite1h: null, output: 40 },
      batchRates: { input: 4, cacheRead: 0.1, cacheWrite: 5, cacheWrite1h: null, output: 20 },
    },
    backfill: true,
    reestimate: true,
  }) as { backfill: { reestimatedCalls: number; unchangedCalls: number } };
  expect(partialUpdate.backfill.reestimatedCalls).toBe(0);
  expect(amountOf('fable-live-batch')).toBeCloseTo(newBatchUsd, 6);
});
