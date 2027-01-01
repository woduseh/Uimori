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
import { judgmentSettings } from '../server/library/prompt-workspace.js';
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
      const started = runner.start(
        {
          id: currentModel.id,
          expectedRevision: currentModel.revision,
          idempotencyKey: randomUUID(),
        },
        () => {}
      );
      await started.done;
      const finalTest = runner.get(started.view.id);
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
});
