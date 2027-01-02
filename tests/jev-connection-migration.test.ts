import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { TYPESAFE_JUDGMENT_MODEL } from '../core/judgment-settings.js';
import { TYPESAFE_API_ENDPOINT } from '../core/product.js';
import { createApp } from '../server/app.js';
import {
  LEGACY_JEV_MIGRATION_KEY,
  LEGACY_JEV_SETTINGS_KEY,
  migratedJevConnectionId,
} from '../server/execution/jev-migration.js';
import { executeJudgment, type JudgmentRequest } from '../server/execution/judgment.js';
import { judgmentRuntime } from '../server/execution/judgment-runtime.js';
import { deleteLibraryItem } from '../server/library/library-deletion.js';
import {
  judgmentSettings,
  modelWorkspace,
  updateModelWorkspace,
} from '../server/library/prompt-workspace.js';
import { updateModelParameters } from '../server/helper/helper-model-parameter-tools.js';
import {
  backfillModelPricing,
  readModelPricing,
  updateModelPricing,
} from '../server/helper/helper-pricing-tools.js';
import { createModelTestRunner } from '../server/providers/provider-model-test.js';
import { assertModelSelection } from '../server/providers/provider-selection.js';
import { backfillUnpricedJudgmentCalls } from '../server/providers/usage-backfill.js';
import { Store } from '../server/store.js';
import { createTestDirectory } from './fixtures/test-directory.js';

function createTempDbPath(prefix: string): string {
  const { directory, remove } = createTestDirectory(prefix);
  onTestFinished(remove);
  return join(directory, 'story.sqlite');
}

function seedLegacyJevDb(
  dbPath: string,
  options: {
    apiKey?: string;
    images?: boolean;
    longContext?: boolean;
    judgment?: Record<string, unknown>;
    judgmentPricing?: unknown[];
  } = {}
) {
  const seed = new Store(dbPath);
  try {
    if (options.apiKey !== undefined) {
      seed.db
        .prepare(
          'INSERT INTO credentials(id,revision,value) VALUES(?,1,?) ON CONFLICT(id) DO UPDATE SET revision=revision+1, value=excluded.value'
        )
        .run('jev', options.apiKey);
    }
    if (options.images !== undefined || options.longContext !== undefined) {
      seed.db
        .prepare(
          'INSERT INTO app_metadata(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value'
        )
        .run(
          LEGACY_JEV_SETTINGS_KEY,
          JSON.stringify({
            revision: 3,
            images: options.images === true,
            longContext: options.longContext === true,
          })
        );
    }
    const row = seed.db.prepare('SELECT body FROM prompt_workspace WHERE id=1').get() as {
      body: string;
    };
    const workspace = JSON.parse(row.body) as Record<string, unknown>;
    if (options.judgment !== undefined) workspace.judgment = options.judgment;
    if (options.judgmentPricing !== undefined) workspace.judgmentPricing = options.judgmentPricing;
    seed.db.prepare('UPDATE prompt_workspace SET body=? WHERE id=1').run(JSON.stringify(workspace));
  } finally {
    seed.close();
  }
}

describe('legacy JEV to unified TypeSafe AI connection migration', () => {
  it('losslessly migrates legacy JEV key, longContext, images, and pricing into a standard typesafe-systemone-v1 connection and runs judgment through it', async () => {
    const dbPath = createTempDbPath('jev-migration-lossless-');
    const legacyKey = 'ts-legacy-secret-1234567890-!@#';

    seedLegacyJevDb(dbPath, {
      apiKey: legacyKey,
      images: true,
      longContext: true,
      judgment: { provider: 'typesafe' },
      judgmentPricing: [
        {
          provider: 'typesafe',
          modelId: TYPESAFE_JUDGMENT_MODEL,
          pricing: {
            mode: 'manual',
            rates: { input: 0.042, cacheRead: null, cacheWrite: null, output: 0 },
            sourceUrl: 'https://docs.typesafe.ai/models',
            checkedAt: '2026-11-25',
          },
        },
      ],
    });

    const store = new Store(dbPath);
    onTestFinished(() => store.close());

    // 1. Standard connection and model preset created losslessly
    const connections = store.product
      .all('connection')
      .filter((item) => item.protocol === 'typesafe-systemone-v1');
    expect(connections).toHaveLength(1);
    const connection = connections[0]!;
    expect(connection).toMatchObject({
      title: 'TypeSafe AI',
      protocol: 'typesafe-systemone-v1',
      endpoint: TYPESAFE_API_ENDPOINT,
      enabled: true,
    });
    expect(connection.credentialRef).toBeTruthy();
    expect(store.credentials.get(connection.credentialRef!)).toBe(legacyKey);
    expect(migratedJevConnectionId(store.db)).toBe(connection.id);

    const models = store.product.all('model').filter((item) => item.connectionId === connection.id);
    expect(models).toHaveLength(1);
    const model = models[0]!;
    expect(model).toMatchObject({
      title: 'JEV',
      connectionId: connection.id,
      modelId: TYPESAFE_JUDGMENT_MODEL,
      longContext: true,
      enabled: true,
      pricing: {
        mode: 'manual',
        rates: { input: 0.042, cacheRead: null, cacheWrite: null, output: 0 },
        sourceUrl: 'https://docs.typesafe.ai/models',
        checkedAt: '2026-11-25',
      },
    });

    // 2. prompt_workspace judgment selection & pricing promoted cleanly
    const settings = judgmentSettings(store);
    expect(settings.selection).toEqual({
      provider: 'typesafe-compatible',
      connectionId: connection.id,
      modelId: TYPESAFE_JUDGMENT_MODEL,
      images: true,
      longContext: true,
    });
    expect(settings.prices).toHaveLength(1);
    expect(settings.prices[0]).toMatchObject({
      provider: 'typesafe-compatible',
      connectionId: connection.id,
      modelId: TYPESAFE_JUDGMENT_MODEL,
      pricing: {
        mode: 'manual',
        rates: { input: 0.042, cacheRead: null, cacheWrite: null, output: 0 },
      },
    });

    // 3. Legacy dedicated JEV rows cleaned up
    expect(store.db.prepare("SELECT value FROM credentials WHERE id='jev'").get()).toBeUndefined();
    expect(
      store.db.prepare('SELECT value FROM app_metadata WHERE key=?').get(LEGACY_JEV_SETTINGS_KEY)
    ).toBeUndefined();

    // 4. judgmentRuntime + executeJudgment uses the migrated connection, API key, and 262K long-context header
    const runtime = judgmentRuntime(store);
    expect(runtime.target).toEqual({
      provider: 'typesafe-compatible',
      connectionId: connection.id,
      modelId: TYPESAFE_JUDGMENT_MODEL,
      endpoint: `${TYPESAFE_API_ENDPOINT}/systemone`,
    });
    expect(runtime.settings).toEqual({ images: true, longContext: true });
    expect(runtime.pricingSnapshot?.protocol).toBe('typesafe-compatible-systemone-v1');
    expect(runtime.pricingSnapshot?.rates.input).toBe(0.042);

    const request: JudgmentRequest = {
      state: { message: 'The lantern glows near the library door.' },
      questions: {
        relevant: { type: 'noul', instructions: 'Is the library lore relevant?' },
      },
    };
    const send = vi.fn(async (_url: string, _init?: RequestInit) => {
      return new Response(
        JSON.stringify({
          model: TYPESAFE_JUDGMENT_MODEL,
          answers: { relevant: { type: 'noul', noul: 0.91 } },
          usage: { input_tokens: 1000, output_tokens: 12 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    });
    const started: unknown[] = [];
    const finished: unknown[] = [];
    const result = await executeJudgment(request, 'a'.repeat(64), 262_000, {
      ...runtime,
      signal: new AbortController().signal,
      fetch: send as unknown as typeof fetch,
      onAttemptStart: (wire) => {
        started.push(wire);
        return 'att-1';
      },
      onAttemptFinish: (outcome) => {
        finished.push(outcome);
      },
    });

    expect(result.scores.relevant).toBeCloseTo(0.91);
    expect(send).toHaveBeenCalledTimes(1);
    const [url, init] = send.mock.calls[0]!;
    expect(url).toBe(`${TYPESAFE_API_ENDPOINT}/systemone`);
    const headers = init?.headers as Record<string, string>;
    expect(headers.authorization).toBe(`Bearer ${legacyKey}`);
    expect(headers['TypeSafe-Danger-Zone-Long-Context']).toBe('true');
    const body = JSON.parse(String(init?.body)) as { model: string };
    expect(body.model).toBe(TYPESAFE_JUDGMENT_MODEL);
    expect(started).toHaveLength(1);
    expect(finished).toHaveLength(1);
  });

  it('is idempotent across restarts and does not resurrect a deleted migrated connection', () => {
    const dbPath = createTempDbPath('jev-migration-idempotent-');
    seedLegacyJevDb(dbPath, {
      apiKey: 'ts-idempotent-key',
      images: false,
      longContext: true,
      judgment: { provider: 'typesafe' },
    });

    const first = new Store(dbPath);
    const firstConnections = first.product
      .all('connection')
      .filter((item) => item.protocol === 'typesafe-systemone-v1');
    const firstModels = first.product
      .all('model')
      .filter((item) => item.connectionId === firstConnections[0]!.id);
    expect(firstConnections).toHaveLength(1);
    expect(firstModels).toHaveLength(1);
    first.close();

    // Reopen second time -> exact same single connection and model, zero duplicates
    const second = new Store(dbPath);
    const secondConnections = second.product
      .all('connection')
      .filter((item) => item.protocol === 'typesafe-systemone-v1');
    const secondModels = second.product
      .all('model')
      .filter((item) => item.connectionId === secondConnections[0]!.id);
    expect(secondConnections).toHaveLength(1);
    expect(secondConnections[0]!.id).toBe(firstConnections[0]!.id);
    expect(secondModels).toHaveLength(1);
    expect(secondModels[0]!.id).toBe(firstModels[0]!.id);
    expect(second.credentials.get(secondConnections[0]!.credentialRef!)).toBe('ts-idempotent-key');

    // User deletes migrated model and connection; reopening must NOT resurrect them
    deleteLibraryItem(second, 'model', secondModels[0]!.id, {
      expectedRevision: secondModels[0]!.revision,
    });
    deleteLibraryItem(second, 'connection', secondConnections[0]!.id, {
      expectedRevision: secondConnections[0]!.revision,
    });
    second.close();

    const third = new Store(dbPath);
    onTestFinished(() => third.close());
    expect(
      third.product.all('connection').filter((item) => item.protocol === 'typesafe-systemone-v1')
    ).toHaveLength(0);
  });

  it('preserves an active non-typesafe judgment provider while still migrating legacy JEV credentials', () => {
    const dbPath = createTempDbPath('jev-migration-preserve-openai-');
    const seed = new Store(dbPath);
    const openaiConn = seed.product.save('connection', {
      title: 'OpenAI',
      protocol: 'openai-responses-v1',
      endpoint: 'https://api.openai.com/v1',
      enabled: true,
      catalog: [],
      catalogError: null,
      catalogUpdatedAt: null,
    });
    seed.close();

    seedLegacyJevDb(dbPath, {
      apiKey: 'ts-background-key',
      images: false,
      longContext: true,
      judgment: {
        provider: 'openai',
        connectionId: openaiConn.id,
        modelId: 'gpt-6-luna',
        images: false,
      },
    });

    const store = new Store(dbPath);
    onTestFinished(() => store.close());

    const tsConn = store.product
      .all('connection')
      .find((item) => item.protocol === 'typesafe-systemone-v1');
    expect(tsConn).toBeTruthy();
    expect(store.credentials.get(tsConn!.credentialRef!)).toBe('ts-background-key');

    // Active OpenAI judgment provider must stay untouched
    expect(judgmentSettings(store).selection).toEqual({
      provider: 'openai',
      connectionId: openaiConn.id,
      modelId: 'gpt-6-luna',
      images: false,
    });
  });

  it('writes no migration marker and creates no connection on a fresh DB without legacy JEV data', () => {
    const dbPath = createTempDbPath('jev-migration-fresh-');
    const store = new Store(dbPath);
    onTestFinished(() => store.close());

    expect(
      store.product.all('connection').filter((item) => item.protocol === 'typesafe-systemone-v1')
    ).toHaveLength(0);
    expect(
      store.db.prepare('SELECT value FROM app_metadata WHERE key=?').get(LEGACY_JEV_MIGRATION_KEY)
    ).toBeUndefined();
  });

  it('blocks prose selection for typesafe-systemone-v1, syncs longContext bidirectionally, runs standard model test, and backfills historical typesafe-judgment attempts', async () => {
    const dbPath = createTempDbPath('jev-migration-runtime-');
    seedLegacyJevDb(dbPath, {
      apiKey: 'ts-runtime-key',
      images: false,
      longContext: false,
      judgment: { provider: 'typesafe' },
    });

    const app = await createApp({
      dbPath,
      instanceId: randomUUID(),
      buildId: 'jev-migration-test',
      testMode: true,
    });
    onTestFinished(() => app.close());
    const url = await app.listen({ port: 0, host: '127.0.0.1' });

    const libRes = await fetch(`${url}/api/library`);
    const lib = (await libRes.json()) as {
      connections: Array<{ id: string; protocol: string }>;
      models: Array<{ id: string; connectionId: string; modelId: string; longContext?: boolean }>;
    };
    const conn = lib.connections.find((c) => c.protocol === 'typesafe-systemone-v1')!;
    const model = lib.models.find((m) => m.connectionId === conn.id)!;

    // 1. Editing model longContext=true syncs into prompt_workspace.judgment
    const updateModelRes = await fetch(`${url}/api/model-presets/${model.id}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        title: 'JEV',
        connectionId: conn.id,
        modelId: TYPESAFE_JUDGMENT_MODEL,
        maxOutputTokens: 256,
        temperature: null,
        longContext: true,
        enabled: true,
      }),
    });
    expect(updateModelRes.status).toBe(200);
    const wsAfterModel = (await (await fetch(`${url}/api/model-workspace`)).json()) as {
      judgment: { longContext?: boolean };
    };
    expect(wsAfterModel.judgment.longContext).toBe(true);

    // 2. Editing model-workspace judgment longContext=false syncs back into the ModelPreset
    const updateWsRes = await fetch(`${url}/api/model-workspace`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        judgment: {
          provider: 'typesafe-compatible',
          connectionId: conn.id,
          modelId: TYPESAFE_JUDGMENT_MODEL,
          images: false,
          longContext: false,
        },
      }),
    });
    expect(updateWsRes.status).toBe(200);
    const libAfterWs = (await (await fetch(`${url}/api/library`)).json()) as {
      models: Array<{ id: string; longContext?: boolean }>;
    };
    expect(Boolean(libAfterWs.models.find((m) => m.id === model.id)?.longContext)).toBe(false);

    // 3. Dedicated legacy JEV routes are removed (404)
    expect((await fetch(`${url}/api/provider-management/jev`)).status).toBe(404);
    await app.close();

    // 4. Direct Store checks: assertModelSelection rejects prose assignment, standard test runner executes judgment, backfill prices historical typesafe-judgment attempts
    const store = new Store(dbPath);
    onTestFinished(() => store.close());

    expect(() => assertModelSelection(store.product, { id: model.id })).toThrow();

    // Standard model test runner executes System One judgment test
    const originalFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async () => {
      return new Response(
        JSON.stringify({
          model: TYPESAFE_JUDGMENT_MODEL,
          answers: { relevant: { type: 'noul', noul: 0.87 } },
          usage: { input_tokens: 42, output_tokens: 3 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }) as unknown as typeof fetch;
    try {
      const currentModel = store.product.stored('model', model.id);
      const runner = createModelTestRunner(store, {
        signal: new AbortController().signal,
        track: () => {},
      });
      const finalTest = await runner(
        { id: currentModel.id, expectedRevision: currentModel.revision },
        () => {},
        new AbortController().signal
      );
      expect(
        store.db.prepare("SELECT status FROM attempts WHERE usage_kind='connection-test'").all()
      ).toEqual([{ status: 'completed' }]);
      expect(finalTest.status).toBe('completed');
      expect(JSON.parse(finalTest.text ?? '{}')).toEqual({ scores: { relevant: 0.87 } });
      expect(finalTest.usage).toEqual({ inputTokens: 42, outputTokens: 3, costUsd: null });
    } finally {
      globalThis.fetch = originalFetch;
    }

    // Historical unpriced typesafe-judgment attempt is backfilled through the migrated connection
    const attemptId = randomUUID();
    store.db
      .prepare(
        `INSERT INTO attempts(id,role,connection_id,model_id,status,request,input_tokens,output_tokens,usage_kind,is_synthetic,estimate_status,started_at)
         VALUES(?,'lore','typesafe-judgment',?,'completed',?,1000000,5000,'judgment',0,'unavailable','2026-10-01T00:00:00.000Z')`
      )
      .run(
        attemptId,
        TYPESAFE_JUDGMENT_MODEL,
        JSON.stringify({
          protocol: 'typesafe-systemone-v1',
          modelId: TYPESAFE_JUDGMENT_MODEL,
          endpoint: `${TYPESAFE_API_ENDPOINT}/systemone`,
        })
      );

    const backfill = backfillUnpricedJudgmentCalls(
      store,
      {
        provider: 'typesafe-compatible',
        connectionId: conn.id,
        modelId: TYPESAFE_JUDGMENT_MODEL,
      },
      {
        mode: 'manual',
        rates: { input: 0.042, cacheRead: null, cacheWrite: null, output: 0 },
      }
    );
    expect(backfill.unpricedCalls).toBe(1);
    expect(backfill.estimatedCalls).toBe(1);
    expect(backfill.addedUsd).toBeCloseTo(0.042, 6);
  });

  it('never implicitly routes unassigned judgment to a TypeSafe connection, blocks disabled/deleted presets, and honors preset timeoutMs', async () => {
    const dbPath = createTempDbPath('jev-explicit-validation-');
    const store = new Store(dbPath);
    onTestFinished(() => store.close());

    const tsConn = store.product.connection({
      title: 'TypeSafe AI',
      protocol: 'typesafe-systemone-v1',
      endpoint: TYPESAFE_API_ENDPOINT,
      apiKey: 'ts-explicit-key',
      enabled: true,
    });
    const tsModel = store.product.model({
      title: 'JEV',
      connectionId: tsConn.id,
      modelId: TYPESAFE_JUDGMENT_MODEL,
      maxOutputTokens: 256,
      temperature: null,
      timeoutMs: 25,
      enabled: true,
    });

    const sampleRequest: JudgmentRequest = {
      state: { message: 'Lantern light.' },
      questions: { relevant: { type: 'noul', instructions: 'Relevant?' } },
    };
    const send = vi.fn(async () => {
      return new Response(
        JSON.stringify({
          model: TYPESAFE_JUDGMENT_MODEL,
          answers: { relevant: { type: 'noul', noul: 0.7 } },
          usage: { input_tokens: 100, output_tokens: 5 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    });

    // 1. Without explicit judgment assignment, judgmentRuntime must NOT implicitly pick tsConn.
    const unassigned = judgmentRuntime(store);
    expect(unassigned.target).toBeUndefined();
    await expect(
      executeJudgment(sampleRequest, 'b'.repeat(64), null, {
        ...unassigned,
        signal: new AbortController().signal,
        fetch: send as unknown as typeof fetch,
        onAttemptStart: () => 'att-unassigned',
        onAttemptFinish: () => {},
      })
    ).rejects.toThrow('JEV_CREDENTIAL_REQUIRED');
    expect(send).not.toHaveBeenCalled();

    // 2. Explicit assignment propagates timeoutMs and aborts slow requests on timeout.
    updateModelWorkspace(store, {
      judgment: {
        provider: 'typesafe-compatible',
        connectionId: tsConn.id,
        modelId: TYPESAFE_JUDGMENT_MODEL,
        images: false,
        longContext: false,
      },
    });
    const assigned = judgmentRuntime(store);
    expect(assigned.timeoutMs).toBe(25);
    const slowFetch = vi.fn(
      (_url: string, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), {
            once: true,
          });
        })
    );
    await expect(
      executeJudgment(sampleRequest, 'c'.repeat(64), null, {
        ...assigned,
        signal: new AbortController().signal,
        fetch: slowFetch as unknown as typeof fetch,
        onAttemptStart: () => 'att-timeout',
        onAttemptFinish: () => {},
      })
    ).rejects.toThrow('JUDGMENT_TIMEOUT');
    expect(slowFetch).toHaveBeenCalledTimes(1);

    // 3. Disabling the typesafe-systemone-v1 model preset blocks execution.
    const disabledTs = store.product.model(
      {
        title: tsModel.title,
        connectionId: tsConn.id,
        modelId: tsModel.modelId,
        maxOutputTokens: 256,
        temperature: null,
        timeoutMs: 25,
        enabled: false,
        expectedRevision: tsModel.revision,
      },
      tsModel.id
    );
    await expect(
      executeJudgment(sampleRequest, 'd'.repeat(64), null, {
        ...judgmentRuntime(store),
        signal: new AbortController().signal,
        fetch: send as unknown as typeof fetch,
        onAttemptStart: () => 'att-disabled',
        onAttemptFinish: () => {},
      })
    ).rejects.toThrow('JUDGMENT_CONNECTION_UNAVAILABLE');
    expect(send).not.toHaveBeenCalled();

    // 4. Deleting the typesafe-systemone-v1 model preset also blocks execution.
    deleteLibraryItem(store, 'model', disabledTs.id, { expectedRevision: disabledTs.revision });
    await expect(
      executeJudgment(sampleRequest, 'e'.repeat(64), null, {
        ...judgmentRuntime(store),
        signal: new AbortController().signal,
        fetch: send as unknown as typeof fetch,
        onAttemptStart: () => 'att-deleted',
        onAttemptFinish: () => {},
      })
    ).rejects.toThrow('JUDGMENT_CONNECTION_UNAVAILABLE');
    expect(send).not.toHaveBeenCalled();

    // 5. OpenAI-compatible connection still allows custom un-preset model IDs, but blocks a disabled matching preset.
    const compatConn = store.product.connection({
      title: 'Compat API',
      protocol: 'openai-responses-v1',
      endpoint: 'https://compat.example.test/v1',
      apiKey: 'compat-secret',
      enabled: true,
    });
    updateModelWorkspace(store, {
      judgment: {
        provider: 'openai-compatible',
        connectionId: compatConn.id,
        modelId: 'custom-unregistered-decision',
        images: false,
      },
    });
    expect(await judgmentRuntime(store).credential?.()).toBe('compat-secret');

    const compatPreset = store.product.model({
      title: 'Disabled Compat Decision',
      connectionId: compatConn.id,
      modelId: 'custom-unregistered-decision',
      maxOutputTokens: 1024,
      temperature: null,
      enabled: false,
    });
    expect(compatPreset.enabled).toBe(false);
    expect(() => judgmentRuntime(store).credential?.()).toThrow('JUDGMENT_CONNECTION_UNAVAILABLE');
  });

  it('syncs JEV pricing bidirectionally across preset/workspace/MCP tools and syncs MCP longContext updates', () => {
    const dbPath = createTempDbPath('jev-pricing-mcp-sync-');
    const store = new Store(dbPath);
    onTestFinished(() => store.close());

    const conn = store.product.connection({
      title: 'TypeSafe AI',
      protocol: 'typesafe-systemone-v1',
      endpoint: TYPESAFE_API_ENDPOINT,
      apiKey: 'ts-sync-key',
      enabled: true,
    });
    const model = store.product.model({
      title: 'JEV',
      connectionId: conn.id,
      modelId: TYPESAFE_JUDGMENT_MODEL,
      maxOutputTokens: 256,
      temperature: null,
      enabled: true,
      pricing: {
        mode: 'manual',
        rates: { input: 0.05, cacheRead: null, cacheWrite: null, output: 0 },
        checkedAt: '2026-12-01',
      },
    });
    updateModelWorkspace(store, {
      judgment: {
        provider: 'typesafe-compatible',
        connectionId: conn.id,
        modelId: TYPESAFE_JUDGMENT_MODEL,
        images: false,
        longContext: false,
      },
    });

    // 1. Model creation synced manual pricing into prompt_workspace.judgmentPricing.
    expect(modelWorkspace(store).judgmentPricing).toEqual([
      {
        provider: 'typesafe-compatible',
        connectionId: conn.id,
        modelId: TYPESAFE_JUDGMENT_MODEL,
        pricing: {
          mode: 'manual',
          rates: { input: 0.05, cacheRead: null, cacheWrite: null, output: 0 },
          checkedAt: '2026-12-01',
        },
      },
    ]);

    // 2. MCP model_parameters_update syncs longContext into prompt_workspace.judgment.
    updateModelParameters(store, {
      modelId: model.id,
      expectedRevision: model.revision,
      changes: { longContext: true },
    });
    expect(judgmentSettings(store).selection).toMatchObject({
      provider: 'typesafe-compatible',
      connectionId: conn.id,
      modelId: TYPESAFE_JUDGMENT_MODEL,
      longContext: true,
    });

    // 3. Updating judgmentPricing via MCP judgment:true syncs back to the JEV ModelPreset.
    updateModelPricing(store, {
      judgment: true,
      pricing: {
        mode: 'manual',
        rates: { input: 0.09, output: 0.01 },
        checkedAt: '2026-12-15',
      },
    });
    const presetAfterWsPricing = store.product.stored('model', model.id);
    expect(presetAfterWsPricing.pricing).toEqual({
      mode: 'manual',
      rates: { input: 0.09, cacheRead: null, cacheWrite: null, output: 0.01 },
      checkedAt: '2026-12-15',
    });

    // 4. Updating pricing via MCP modelId path syncs into judgmentPricing and judgment:true read/backfill.
    updateModelPricing(store, {
      modelId: model.id,
      expectedRevision: presetAfterWsPricing.revision,
      pricing: {
        mode: 'manual',
        rates: { input: 0.12, cacheRead: null, cacheWrite: null, output: 0 },
        checkedAt: '2026-12-20',
      },
    });
    const readJudgment = readModelPricing(store, { judgment: true }) as {
      pricing: { rates: { input: number | null; output: number | null } } | null;
    };
    expect(readJudgment.pricing?.rates.input).toBe(0.12);
    expect(judgmentRuntime(store).pricingSnapshot?.rates.input).toBe(0.12);

    // Seed an unpriced judgment attempt and verify judgment:true backfill uses synced pricing.
    const attemptId = randomUUID();
    store.db
      .prepare(
        `INSERT INTO attempts(id,role,connection_id,model_id,status,request,input_tokens,output_tokens,usage_kind,is_synthetic,estimate_status,started_at)
         VALUES(?,'lore',?,?,'completed',?,1000000,0,'judgment',0,'unavailable','2026-12-20T00:00:00.000Z')`
      )
      .run(
        attemptId,
        conn.id,
        TYPESAFE_JUDGMENT_MODEL,
        JSON.stringify({
          protocol: 'typesafe-compatible-systemone-v1',
          modelId: TYPESAFE_JUDGMENT_MODEL,
        })
      );
    const backfillResult = backfillModelPricing(store, { judgment: true }) as {
      estimatedCalls: number;
      addedUsd: number;
    };
    expect(backfillResult.estimatedCalls).toBe(1);
    expect(backfillResult.addedUsd).toBeCloseTo(0.12, 6);

    // 5. Clearing pricing via judgment:true (pricing: null) clears the model preset's manual pricing too.
    updateModelPricing(store, { judgment: true, pricing: null });
    expect(store.product.stored('model', model.id).pricing).toBeUndefined();
    expect(modelWorkspace(store).judgmentPricing).toEqual([]);
  });
});
