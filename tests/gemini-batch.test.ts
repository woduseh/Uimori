import { createHash } from 'node:crypto';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { resolveModelPricing } from '../core/model-pricing.js';
import {
  executeProvider,
  INTERNAL_FAULT,
  type ProviderConnection,
  type ProviderExecutionOptions,
  type ProviderRequest,
  type WireRecord,
} from '../core/transport.js';
import { createApp, type App } from '../server/app.js';
import { rejudgeTranslation } from '../server/chat/source-editing.js';
import { updateModelWorkspace, modelWorkspace } from '../server/library/prompt-workspace.js';
import { GEMINI_BATCH_INLINE_MAX_BYTES } from '../server/providers/gemini-batch-adapter.js';
import {
  ProviderBatchRun,
  recoverableBatchJob,
  recoverableBatchRun,
} from '../server/providers/provider-batch.js';
import { backfillUnpricedCalls } from '../server/providers/usage-backfill.js';
import type { Store } from '../server/store.js';
import { auxiliaryErrorDiagnostic } from '../web/features/story/auxiliary-error.js';
import { resolveActivityDiagnostic } from '../web/features/workspace/activity-diagnostics.js';
import { fixtureBotInput } from './fixtures/chat.js';
import { loopbackProvider } from './fixtures/loopback-provider.js';
import { settleWithin, stalledProviderBody } from './fixtures/stalled-provider-body.js';

const closes: (() => Promise<void>)[] = [];
const apps: { app: App; directory: string }[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const close of closes.splice(0).reverse()) await close();
  for (const { app, directory } of apps.splice(0).reverse()) {
    await app.close();
    await rm(directory, { recursive: true, force: true });
  }
});

function memoryDb() {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE runs(id TEXT PRIMARY KEY);
    CREATE TABLE jobs(id TEXT PRIMARY KEY);
    CREATE TABLE attempts(id TEXT PRIMARY KEY,run_id TEXT,job_id TEXT,status TEXT,request TEXT);
    CREATE TABLE provider_batches(
      attempt_id TEXT PRIMARY KEY REFERENCES attempts(id),
      owner_kind TEXT NOT NULL CHECK(owner_kind IN ('run','job')),
      run_id TEXT REFERENCES runs(id),
      job_id TEXT REFERENCES jobs(id),
      protocol TEXT NOT NULL CHECK(protocol IN ('anthropic-messages-v1','google-gemini-v1')),
      ordinal INTEGER NOT NULL,
      batch_id TEXT,
      custom_id TEXT NOT NULL,
      request_sha256 TEXT NOT NULL,
      status TEXT NOT NULL,
      result TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(protocol, batch_id)
    );
    CREATE UNIQUE INDEX provider_batches_run_ordinal
      ON provider_batches(run_id, ordinal) WHERE owner_kind='run';
    CREATE UNIQUE INDEX provider_batches_job_ordinal
      ON provider_batches(job_id, ordinal) WHERE owner_kind='job';
    INSERT INTO runs VALUES('run-1');
    INSERT INTO jobs VALUES('job-1');
  `);
  return db;
}

const geminiConnection = (endpoint: string): ProviderConnection => ({
  id: 'aistudio',
  protocol: 'google-gemini-v1',
  endpoint,
  credentialRef: 'GEMINI_TEST_KEY',
});

const geminiRequest = (overrides: Partial<ProviderRequest> = {}): ProviderRequest => ({
  role: 'main',
  modelId: 'gemini-4-carbon',
  stable: { contract: 'Write the requested prose.', tools: [] },
  generation: { maxOutputTokens: 2048, temperature: null, thinkingLevel: 'LOW' },
  input: { task: 'Continue the scene.', controls: {} },
  ...overrides,
});

function unitOptions(
  db: DatabaseSync,
  owner: { kind: 'run' | 'job'; id: string },
  signal: AbortSignal,
  onResume?: (attemptId: string) => void,
  cancelRemoteOnAbort = false
): ProviderExecutionOptions {
  let seq = 0;
  return {
    signal,
    resolveCredential: () => 'synthetic-gemini-key',
    cancelRemoteOnAbort: () => cancelRemoteOnAbort,
    onWire: (wire: WireRecord, resumeAttemptId?: string) => {
      if (resumeAttemptId) {
        onResume?.(resumeAttemptId);
        return resumeAttemptId;
      }
      const id = `attempt-${++seq}`;
      db.prepare('INSERT INTO attempts(id,run_id,job_id,status,request) VALUES(?,?,?,?,?)').run(
        id,
        owner.kind === 'run' ? owner.id : null,
        owner.kind === 'job' ? owner.id : null,
        'running',
        JSON.stringify(wire)
      );
      return id;
    },
  };
}

function json(response: import('node:http').ServerResponse, value: unknown, status = 200) {
  response.writeHead(status, { 'content-type': 'application/json' });
  response.end(JSON.stringify(value));
}

async function until<T>(
  predicate: () => T | Promise<T>,
  check: (value: T) => boolean = Boolean,
  label = 'condition'
) {
  let latest!: T;
  await vi.waitFor(
    async () => {
      latest = await predicate();
      expect(check(latest), `${label}: ${JSON.stringify(latest)}`).toBe(true);
    },
    { timeout: 10_000, interval: 10 }
  );
  return latest;
}

async function bootApp(directory?: string) {
  const dir = directory ?? (await mkdtemp(join(await realpath(tmpdir()), 'uimori-gemini-batch-')));
  const app = await createApp({
    dbPath: join(dir, 'story.sqlite'),
    buildId: 'gemini-batch-test',
    testMode: true,
  });
  apps.push({ app, directory: dir });
  await app.listen({ host: '127.0.0.1', port: 0 });
  return { app, directory: dir };
}

function geminiResponsePayload(text: string, extraUsage: Record<string, unknown> = {}) {
  return {
    candidates: [
      {
        index: 0,
        content: {
          role: 'model',
          parts: [{ thought: true, text: 'Brief reasoning.' }, { text }],
        },
        finishReason: 'STOP',
      },
    ],
    usageMetadata: {
      promptTokenCount: 1000,
      cachedContentTokenCount: 400,
      candidatesTokenCount: 200,
      thoughtsTokenCount: 300,
      totalTokenCount: 1500,
      serviceTier: 'standard',
      ...extraUsage,
    },
  };
}

describe('Google AI Studio Batch adapter', () => {
  test('redacts credential text before any network call and strips service_tier from batch body', async () => {
    const db = memoryDb();
    const input = geminiRequest({
      generation: {
        maxOutputTokens: 2048,
        temperature: null,
        thinkingLevel: 'LOW',
        serviceTier: 'flex',
      },
    });
    input.stable.contract += ' synthetic-gemini-key';
    input.input.task += ' synthetic-gemini-key';
    const original = structuredClone(input);
    let captured: WireRecord | undefined;
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockRejectedValue(new Error('No network expected'));
    try {
      await expect(
        new ProviderBatchRun({ db } as Store, { kind: 'run', id: 'run-1' }).execute(
          geminiConnection('https://generativelanguage.googleapis.com/v1beta'),
          input,
          {
            ...unitOptions(db, { kind: 'run', id: 'run-1' }, new AbortController().signal),
            onWire: (wire) => {
              captured = wire;
              throw new Error('Stop after diagnostic capture');
            },
          }
        )
      ).rejects.toThrow('Stop after diagnostic capture');
      expect(captured).toBeDefined();
      expect(captured?.url).toBe(
        'https://generativelanguage.googleapis.com/v1beta/models/gemini-4-carbon:batchGenerateContent'
      );
      expect(captured?.headers['x-goog-api-key']).toBe('[REDACTED]');
      expect(JSON.stringify(captured)).not.toContain('synthetic-gemini-key');
      expect(JSON.stringify(captured?.body)).toContain('[REDACTED]');
      expect((captured!.body as { request?: Record<string, unknown> }).request).not.toHaveProperty(
        'service_tier'
      );
      expect(input).toEqual(original);
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      db.close();
    }
  });

  test('rejects inline batch payloads exceeding 20MB before network submission', async () => {
    const db = memoryDb();
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockRejectedValue(new Error('No network expected'));
    const oversizedText = 'a'.repeat(GEMINI_BATCH_INLINE_MAX_BYTES + 1024);
    try {
      const result = await executeProvider(
        geminiConnection('https://generativelanguage.googleapis.com/v1beta'),
        geminiRequest({
          input: { task: oversizedText, controls: {} },
        }),
        {
          ...unitOptions(db, { kind: 'run', id: 'run-1' }, new AbortController().signal),
          executionMode: 'batch',
          executeBatch: (conn, req, exec) =>
            new ProviderBatchRun({ db } as Store, { kind: 'run', id: 'run-1' }, 1).execute(
              conn,
              req,
              exec
            ),
        }
      );
      expect(result).toMatchObject({
        status: 'error',
        error: { code: 'GEMINI_BATCH_INLINE_TOO_LARGE' },
      });
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(db.prepare('SELECT COUNT(*) AS n FROM provider_batches').get()).toEqual({ n: 0 });
    } finally {
      db.close();
    }
  });

  test('executes inline batch with image, recovers from restart without duplicate creation, and decodes usage', async () => {
    const imageBytes = Buffer.from('synthetic immutable gemini batch image');
    const imageHash = createHash('sha256').update(imageBytes).digest('hex');
    const imageBase64 = imageBytes.toString('base64');
    const input = geminiRequest({
      prompt: {
        compilerVersion: 'risu-native-prompt-2',
        values: {},
        cachePlan: [],
        messages: [
          {
            id: 'gemini-img-input',
            role: 'user',
            completion: 'complete',
            provenance: { blockId: 'gemini-img-input', origin: 'current' },
            content: [
              {
                type: 'image',
                image: {
                  hash: imageHash,
                  mime: 'image/webp',
                  name: 'ref.webp',
                  width: 32,
                  height: 32,
                  input: { hash: imageHash, width: 32, height: 32 },
                },
              },
              { type: 'text', text: 'Describe the dusk.' },
            ],
          },
        ],
      },
    });
    const resolveImage = () => ({
      mime: 'image/webp' as const,
      base64: imageBase64,
      width: 32,
      height: 32,
    });

    let completed = false;
    const server = await loopbackProvider(async (captured, response) => {
      if (captured.url === '/v1beta/models/gemini-4-carbon:batchGenerateContent') {
        expect(captured.headers['x-goog-api-key']).toBe('synthetic-gemini-key');
        const body = JSON.parse(captured.body);
        expect(body.batch.inputConfig.requests.requests).toHaveLength(1);
        const entry = body.batch.inputConfig.requests.requests[0];
        expect(entry.metadata).toEqual({ key: 'attempt-1' });
        expect(entry.request).not.toHaveProperty('service_tier');
        expect(entry.request.contents[0].parts[0]).toEqual({
          inlineData: { mimeType: 'image/webp', data: imageBase64 },
        });
        json(response, {
          name: 'batches/gem-batch-1',
          metadata: { state: 'BATCH_STATE_PENDING' },
        });
        return;
      }
      if (captured.url === '/v1beta/batches/gem-batch-1') {
        if (!completed) {
          json(response, {
            name: 'batches/gem-batch-1',
            metadata: { state: 'BATCH_STATE_RUNNING' },
          });
          return;
        }
        json(response, {
          name: 'batches/gem-batch-1',
          done: true,
          metadata: {
            state: 'BATCH_STATE_SUCCEEDED',
            output: {
              inlinedResponses: {
                inlinedResponses: [
                  {
                    metadata: { key: 'attempt-1' },
                    response: geminiResponsePayload('Recovered Gemini Batch prose.'),
                  },
                ],
              },
            },
          },
        });
        return;
      }
      throw new Error(`unexpected request: ${captured.url}`);
    });
    closes.push(server.close);

    const db = memoryDb();
    const store = { db } as Store;
    const controller = new AbortController();
    const first = new ProviderBatchRun(store, { kind: 'run', id: 'run-1' }, 5).execute(
      geminiConnection(`${server.origin}/v1beta`),
      input,
      { ...unitOptions(db, { kind: 'run', id: 'run-1' }, controller.signal), resolveImage }
    );
    await until(
      () =>
        db.prepare('SELECT batch_id FROM provider_batches WHERE run_id=?').get('run-1')
          ?.batch_id === 'batches/gem-batch-1'
    );
    controller.abort(new Error('Server stopping'));
    expect(await first).toMatchObject({ status: 'cancelled', error: { code: 'CANCELLED' } });
    expect(recoverableBatchRun(store, 'run-1')).toBe(true);
    expect(
      String(db.prepare('SELECT request FROM attempts WHERE id=?').get('attempt-1')?.request)
    ).not.toContain(imageBase64);

    completed = true;
    let resumed = '';
    const second = await new ProviderBatchRun(store, { kind: 'run', id: 'run-1' }, 1).execute(
      geminiConnection(`${server.origin}/v1beta`),
      input,
      {
        ...unitOptions(db, { kind: 'run', id: 'run-1' }, new AbortController().signal, (id) => {
          resumed = id;
        }),
        resolveImage,
      }
    );
    expect(resumed).toBe('attempt-1');
    expect(second).toMatchObject({
      status: 'completed',
      text: 'Recovered Gemini Batch prose.',
      usage: {
        inputTokens: 1000,
        outputTokens: 500,
        raw: expect.objectContaining({
          cachedContentTokenCount: 400,
          thoughtsTokenCount: 300,
          serviceTier: 'standard',
        }),
      },
    });
    expect(server.requests.filter((r) => r.url.endsWith(':batchGenerateContent'))).toHaveLength(1);
    db.close();
  });

  test('cancels remote Gemini batch once when user aborts mid-poll', async () => {
    const db = memoryDb();
    const controller = new AbortController();
    const stalled = stalledProviderBody();
    const calls: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      const path = new URL(String(url)).pathname;
      calls.push(path);
      if (path === '/v1beta/models/gemini-4-carbon:batchGenerateContent') {
        return Response.json({
          name: 'batches/gem-cancel',
          metadata: { state: 'BATCH_STATE_PENDING' },
        });
      }
      if (path === '/v1beta/batches/gem-cancel:cancel') {
        return Response.json({});
      }
      if (path === '/v1beta/batches/gem-cancel') {
        init?.signal?.addEventListener('abort', () => stalled.fail(new Error('aborted')), {
          once: true,
        });
        return stalled.response;
      }
      throw new Error(`unexpected url: ${path}`);
    });
    const pending = new ProviderBatchRun({ db } as Store, { kind: 'job', id: 'job-1' }, 5).execute(
      geminiConnection('https://generativelanguage.googleapis.com/v1beta'),
      geminiRequest({ role: 'translation' }),
      unitOptions(db, { kind: 'job', id: 'job-1' }, controller.signal, undefined, true)
    );
    try {
      await stalled.pendingRead;
      controller.abort();
      expect(await settleWithin(pending)).toMatchObject({
        status: 'cancelled',
        error: { code: 'CANCELLED' },
      });
      expect(calls.filter((p) => p === '/v1beta/batches/gem-cancel:cancel')).toHaveLength(1);
      expect(calls.filter((p) => p.endsWith(':batchGenerateContent'))).toHaveLength(1);
    } finally {
      stalled.release();
      await pending;
      db.close();
    }
  });

  test.each([
    ['BATCH_STATE_CANCELLED', 'cancelled', 'CANCELLED'],
    ['BATCH_STATE_EXPIRED', 'error', 'GEMINI_BATCH_EXPIRED'],
    ['BATCH_STATE_FAILED', 'error', 'GEMINI_BATCH_ERRORED'],
  ] as const)(
    'handles terminal %s state accurately',
    async (state, expectedStatus, expectedCode) => {
      const server = await loopbackProvider(async (captured, response) => {
        if (captured.url.endsWith(':batchGenerateContent')) {
          json(response, { name: 'batches/gem-term', metadata: { state: 'BATCH_STATE_PENDING' } });
          return;
        }
        if (captured.url === '/v1beta/batches/gem-term') {
          json(response, {
            name: 'batches/gem-term',
            done: true,
            metadata: { state },
            ...(state === 'BATCH_STATE_FAILED'
              ? { error: { code: 13, message: 'internal failure' } }
              : {}),
          });
          return;
        }
        throw new Error(`unexpected url: ${captured.url}`);
      });
      closes.push(server.close);
      const db = memoryDb();
      try {
        const result = await new ProviderBatchRun(
          { db } as Store,
          { kind: 'run', id: 'run-1' },
          1
        ).execute(
          geminiConnection(`${server.origin}/v1beta`),
          geminiRequest(),
          unitOptions(db, { kind: 'run', id: 'run-1' }, new AbortController().signal)
        );
        expect(result).toMatchObject({
          status: expectedStatus,
          error: { code: expectedCode },
        });
      } finally {
        db.close();
      }
    }
  );

  test('detects metadata key mismatch and rejects acknowledgement-uncertain create', async () => {
    const server = await loopbackProvider(async (captured, response) => {
      if (captured.url.endsWith(':batchGenerateContent')) {
        json(response, {
          name: 'batches/gem-mismatch',
          done: true,
          metadata: {
            state: 'BATCH_STATE_SUCCEEDED',
            output: {
              inlinedResponses: {
                inlinedResponses: [
                  {
                    metadata: { key: 'wrong-key' },
                    response: geminiResponsePayload('Wrong item.'),
                  },
                ],
              },
            },
          },
        });
        return;
      }
      throw new Error(`unexpected url: ${captured.url}`);
    });
    closes.push(server.close);
    const db = memoryDb();
    try {
      const mismatch = await new ProviderBatchRun(
        { db } as Store,
        { kind: 'run', id: 'run-1' },
        1
      ).execute(
        geminiConnection(`${server.origin}/v1beta`),
        geminiRequest(),
        unitOptions(db, { kind: 'run', id: 'run-1' }, new AbortController().signal)
      );
      expect(mismatch).toMatchObject({
        status: 'error',
        error: { code: 'GEMINI_BATCH_INVALID_RESPONSE' },
      });

      const uncertain = await new ProviderBatchRun(
        { db } as Store,
        { kind: 'run', id: 'run-1' },
        1
      ).execute(
        geminiConnection(`${server.origin}/v1beta`),
        geminiRequest(),
        unitOptions(db, { kind: 'run', id: 'run-1' }, new AbortController().signal)
      );
      expect(uncertain).toMatchObject({
        status: 'error',
        error: { code: 'GEMINI_BATCH_CREATE_UNCERTAIN' },
      });
    } finally {
      db.close();
    }
  });

  test('survives transient poll errors and surfaces internal faults cleanly', async () => {
    let polls = 0;
    const server = await loopbackProvider(async (captured, response) => {
      if (captured.url.endsWith(':batchGenerateContent')) {
        json(response, { name: 'batches/gem-retry', metadata: { state: 'BATCH_STATE_PENDING' } });
        return;
      }
      if (captured.url === '/v1beta/batches/gem-retry') {
        polls++;
        if (polls === 1) return json(response, { error: 'high demand' }, 503);
        if (polls === 2) {
          response.socket?.destroy();
          return;
        }
        json(response, {
          name: 'batches/gem-retry',
          done: true,
          metadata: { state: 'BATCH_STATE_SUCCEEDED' },
          response: {
            inlinedResponses: {
              inlinedResponses: [
                {
                  metadata: { key: 'attempt-1' },
                  response: geminiResponsePayload('Resilient Gemini Batch.'),
                },
              ],
            },
          },
        });
        return;
      }
      throw new Error(`unexpected url: ${captured.url}`);
    });
    closes.push(server.close);
    const db = memoryDb();
    try {
      const ok = await new ProviderBatchRun(
        { db } as Store,
        { kind: 'job', id: 'job-1' },
        1
      ).execute(
        geminiConnection(`${server.origin}/v1beta`),
        geminiRequest({ role: 'translation' }),
        unitOptions(db, { kind: 'job', id: 'job-1' }, new AbortController().signal)
      );
      expect(ok).toMatchObject({ status: 'completed', text: 'Resilient Gemini Batch.' });
      expect(polls).toBe(3);

      db.exec('DROP TABLE provider_batches');
      const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
      try {
        const fault = await executeProvider(
          geminiConnection(`${server.origin}/v1beta`),
          geminiRequest(),
          {
            ...unitOptions(db, { kind: 'run', id: 'run-1' }, new AbortController().signal),
            executionMode: 'batch',
            executeBatch: (conn, req, exec) =>
              new ProviderBatchRun({ db } as Store, { kind: 'run', id: 'run-1' }, 1).execute(
                conn,
                req,
                exec
              ),
          }
        );
        expect(fault).toMatchObject({ status: 'error', error: { code: INTERNAL_FAULT } });
      } finally {
        stderr.mockRestore();
      }
    } finally {
      db.close();
    }
  });
});

describe('End-to-end Gemini Batch for main runs and translation jobs', () => {
  test('validates batch execution constraints on model creation', async () => {
    const { app } = await bootApp();
    const aiStudioRes = await app.inject({
      method: 'POST',
      url: '/api/connections',
      payload: {
        title: 'AI Studio',
        protocol: 'google-gemini-v1',
        endpoint: 'https://generativelanguage.googleapis.com/v1beta',
        apiKey: 'synthetic-gemini-key',
        enabled: true,
      },
    });
    expect(aiStudioRes.statusCode).toBe(200);
    const aiStudio = aiStudioRes.json() as { id: string };
    const vertexRes = await app.inject({
      method: 'POST',
      url: '/api/connections',
      payload: {
        title: 'Vertex',
        protocol: 'vertex-gemini-v1',
        endpoint:
          'https://aiplatform.googleapis.com/v1/projects/demo-project/locations/global/publishers/google/models',
        enabled: true,
      },
    });
    expect(vertexRes.statusCode).toBe(200);
    const vertex = vertexRes.json() as { id: string };

    const flexPlusBatch = await app.inject({
      method: 'POST',
      url: '/api/model-presets',
      payload: {
        title: 'Bad Gemini Batch',
        connectionId: aiStudio.id,
        modelId: 'gemini-4-carbon',
        maxOutputTokens: 2048,
        temperature: null,
        executionMode: 'batch',
        serviceTier: 'flex',
      },
    });
    expect(flexPlusBatch.statusCode).toBe(400);

    const vertexBatch = await app.inject({
      method: 'POST',
      url: '/api/model-presets',
      payload: {
        title: 'Bad Vertex Batch',
        connectionId: vertex.id,
        modelId: 'gemini-4-carbon',
        maxOutputTokens: 2048,
        temperature: null,
        executionMode: 'batch',
      },
    });
    expect(vertexBatch.statusCode).toBe(400);

    const validBatch = await app.inject({
      method: 'POST',
      url: '/api/model-presets',
      payload: {
        title: 'Gemini Batch',
        connectionId: aiStudio.id,
        modelId: 'gemini-4-carbon',
        maxOutputTokens: 2048,
        temperature: null,
        executionMode: 'batch',
        pricing: {
          mode: 'manual',
          rates: { input: 4, cacheRead: 0.2, cacheWrite: null, output: 20 },
          batchRates: { input: 2, cacheRead: 0.1, cacheWrite: null, output: 10 },
        },
      },
    });
    expect(validBatch.statusCode).toBe(200);
    expect(validBatch.json()).toMatchObject({ executionMode: 'batch' });
  });

  test('runs Gemini Batch main + translation jobs, prices with batchRates despite standard serviceTier, recovers translation across restart with tool replay, and supports user cancellation', async () => {
    let phase = 0;
    const createdBatches: { id: string; key: string; url: string }[] = [];
    const cancelledBatches: string[] = [];
    let nextBatchSeq = 0;

    const server = await loopbackProvider(async (captured, response) => {
      if (captured.url === '/v1beta/models/gemini-4-carbon:streamGenerateContent?alt=sse') {
        response.writeHead(200, { 'content-type': 'text/event-stream' });
        response.end(
          `data: ${JSON.stringify({
            candidates: [
              {
                index: 0,
                content: { role: 'model', parts: [{ text: 'OK' }] },
                finishReason: 'STOP',
              },
            ],
            usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 2, totalTokenCount: 12 },
          })}\n\n`
        );
        return;
      }
      if (captured.url === '/v1beta/models/gemini-4-carbon:batchGenerateContent') {
        const body = JSON.parse(captured.body);
        const item = body.batch.inputConfig.requests.requests[0];
        const key = String(item.metadata.key);
        const batchId = `batches/e2e-${++nextBatchSeq}`;
        createdBatches.push({ id: batchId, key, url: captured.url });
        json(response, { name: batchId, metadata: { state: 'BATCH_STATE_PENDING' } });
        return;
      }
      if (captured.url.endsWith(':cancel')) {
        const batchId = captured.url.replace(/^\/v1beta\//u, '').replace(/:cancel$/u, '');
        cancelledBatches.push(batchId);
        json(response, {});
        return;
      }
      const match = /^\/v1beta\/(batches\/e2e-(\d+))$/u.exec(captured.url);
      if (match) {
        const batchId = match[1]!;
        const seq = Number(match[2]);
        const entry = createdBatches.find((b) => b.id === batchId);
        if (!entry) return json(response, { error: 'not found' }, 404);
        if (seq === 1) {
          json(response, {
            name: batchId,
            done: true,
            metadata: {
              state: 'BATCH_STATE_SUCCEEDED',
              output: {
                inlinedResponses: {
                  inlinedResponses: [
                    {
                      metadata: { key: entry.key },
                      response: geminiResponsePayload(
                        'The lantern flickered over the quiet harbor.'
                      ),
                    },
                  ],
                },
              },
            },
          });
          return;
        }
        if (seq === 2) {
          if (phase < 1) {
            json(response, { name: batchId, metadata: { state: 'BATCH_STATE_RUNNING' } });
            return;
          }
          json(response, {
            name: batchId,
            done: true,
            metadata: {
              state: 'BATCH_STATE_SUCCEEDED',
              output: {
                inlinedResponses: {
                  inlinedResponses: [
                    {
                      metadata: { key: entry.key },
                      response: {
                        candidates: [
                          {
                            index: 0,
                            content: {
                              role: 'model',
                              parts: [
                                {
                                  functionCall: {
                                    id: 'call-tr-1',
                                    name: 'knowledge.search',
                                    args: { query: 'harbor' },
                                  },
                                  thoughtSignature: 'sig-tr-1',
                                },
                              ],
                            },
                            finishReason: 'STOP',
                          },
                        ],
                        usageMetadata: {
                          promptTokenCount: 500,
                          candidatesTokenCount: 40,
                          totalTokenCount: 540,
                          serviceTier: 'standard',
                        },
                      },
                    },
                  ],
                },
              },
            },
          });
          return;
        }
        if (seq === 3) {
          if (phase < 2) {
            json(response, { name: batchId, metadata: { state: 'BATCH_STATE_RUNNING' } });
            return;
          }
          json(response, {
            name: batchId,
            done: true,
            metadata: {
              state: 'BATCH_STATE_SUCCEEDED',
              output: {
                inlinedResponses: {
                  inlinedResponses: [
                    {
                      metadata: { key: entry.key },
                      response: geminiResponsePayload('고요한 항구 위로 등불이 흔들렸다.'),
                    },
                  ],
                },
              },
            },
          });
          return;
        }
        // seq >= 4: stay running for cancel test
        json(response, { name: batchId, metadata: { state: 'BATCH_STATE_RUNNING' } });
        return;
      }
      throw new Error(`unexpected request: ${captured.url}`);
    });
    closes.push(server.close);

    const firstBoot = await bootApp();
    let app = firstBoot.app;
    const directory = firstBoot.directory;

    const connectionRes = await app.inject({
      method: 'POST',
      url: '/api/connections',
      payload: {
        title: 'AI Studio Loopback',
        protocol: 'google-gemini-v1',
        endpoint: `${server.origin}/v1beta`,
        apiKey: 'synthetic-gemini-key',
        enabled: true,
      },
    });
    expect(connectionRes.statusCode).toBe(200);
    const connection = connectionRes.json() as { id: string };
    const model = app.store.product.model({
      title: 'Gemini 4 Carbon Batch',
      connectionId: connection.id,
      modelId: 'gemini-4-carbon',
      maxOutputTokens: 2048,
      temperature: null,
      thinkingLevel: 'LOW',
      executionMode: 'batch',
      pricing: {
        mode: 'manual',
        rates: { input: 4, cacheRead: 0.2, cacheWrite: null, output: 20 },
        batchRates: { input: 2, cacheRead: 0.1, cacheWrite: null, output: 10 },
      },
    });

    // Connection test stays realtime and uses realtime pricing snapshot
    const testStart = await app.inject({
      method: 'POST',
      url: `/api/provider-management/models/${model.id}/test`,
      payload: { expectedRevision: model.revision, idempotencyKey: 'conn-test-1' },
    });
    expect(testStart.statusCode).toBe(202);
    const testId = testStart.json().id as string;
    const testDone = await until(
      async () =>
        (
          await app.inject({ method: 'GET', url: `/api/provider-management/tests/${testId}` })
        ).json(),
      (view) => view.status !== 'running'
    );
    expect(testDone).toMatchObject({
      status: 'completed',
      text: 'OK',
      estimatedCost: { status: 'estimated' },
    });
    // Standard rate: 10 * 4/1e6 + 2 * 20/1e6 = 0.00008
    expect(testDone.estimatedCost.usd).toBeCloseTo(0.00008, 8);

    const ws = modelWorkspace(app.store);
    updateModelWorkspace(app.store, {
      expectedRevision: ws.revision,
      routes: { main: { id: model.id }, translation: { id: model.id } },
      translationPolicy: {
        ...ws.translationPolicy,
        contextMode: 'full',
        judgment: { ...ws.translationPolicy.judgment, enabled: false },
      },
      mainJudgmentEnabled: false,
    });

    const bot = fixtureBotInput('Gemini Batch Bot');
    bot.package.nativeRisu.card.character_book = {
      entries: [
        {
          keys: ['harbor'],
          comment: 'Harbor glossary',
          content: 'The lantern harbor is called 등불 항구.',
          enabled: true,
        },
      ],
    };
    bot.package.loreActivation = { mode: 'discoverable' };
    const savedBot = app.store.product.content(bot);
    const chatRes = await app.inject({
      method: 'POST',
      url: '/api/chats',
      payload: { title: 'Gemini Batch Chat', botId: savedBot.id },
    });
    expect(chatRes.statusCode).toBe(200);
    const chat = chatRes.json() as {
      id: string;
      headRevision: string | null;
      settingsRevision: number;
    };
    const createdRun = await app.inject({
      method: 'POST',
      url: `/api/chats/${chat.id}/runs`,
      payload: {
        request: 'Write a harbor scene.',
        idempotencyKey: 'req-1',
        expectedRevision: chat.headRevision,
        expectedSettingsRevision: chat.settingsRevision,
      },
    });
    expect([200, 202]).toContain(createdRun.statusCode);
    const runId = createdRun.json().id as string;

    const doneRun = await until(
      async () => (await app.inject({ method: 'GET', url: `/api/runs/${runId}` })).json(),
      (r) => !['queued', 'running'].includes(r.status)
    );
    expect(doneRun.status).toBe('completed');
    expect(createdBatches).toHaveLength(1);

    // Check batch pricing despite Gemini reporting serviceTier: 'standard'
    // 600 base input * $2/1M + 400 cached * $0.1/1M + 500 output * $10/1M
    // = 0.0012 + 0.00004 + 0.005 = 0.00624
    const mainAttempt = app.store.db
      .prepare('SELECT estimate_status, estimated_usd FROM attempts WHERE run_id=?')
      .get(runId) as { estimate_status: string; estimated_usd: number };
    expect(mainAttempt.estimate_status).toBe('estimated');
    expect(mainAttempt.estimated_usd).toBeCloseTo(0.00624, 6);
    expect(
      app.store.db
        .prepare('SELECT count(*) AS n FROM provider_batches WHERE run_id=? AND result IS NOT NULL')
        .get(runId)
    ).toEqual({ n: 0 });

    const sourceId = doneRun.sourceRevision as string;
    const trStart = await app.inject({
      method: 'POST',
      url: `/api/sources/${sourceId}/translation`,
    });
    expect([200, 202]).toContain(trStart.statusCode);
    const trJobId = trStart.json().id as string;

    // Wait for translation batch round 1 to be created and running
    await until(() => createdBatches.length === 2);
    await until(
      () =>
        app.store.db
          .prepare('SELECT batch_id FROM provider_batches WHERE job_id=? AND ordinal=0')
          .get(trJobId)?.batch_id === 'batches/e2e-2'
    );
    expect(recoverableBatchJob(app.store, trJobId)).toBe(true);
    const readerWhileRunning = (
      await app.inject({ method: 'GET', url: `/api/chats/${chat.id}/reader` })
    ).json();
    expect(
      readerWhileRunning.jobs.find((j: { id: string }) => j.id === trJobId)?.executionMode
    ).toBe('batch');

    // Simulate server restart #1 while round 1 is still running
    await app.close();
    apps.pop();
    phase = 1;
    app = (await bootApp(directory)).app;

    // Round 1 finishes with a tool call, triggering round 2 batch creation
    await until(() => createdBatches.length === 3);
    await until(
      () =>
        app.store.db
          .prepare('SELECT batch_id FROM provider_batches WHERE job_id=? AND ordinal=1')
          .get(trJobId)?.batch_id === 'batches/e2e-3'
    );

    // Simulate server restart #2 while round 2 is running (must replay tool result from round 1!)
    await app.close();
    apps.pop();
    phase = 2;
    app = (await bootApp(directory)).app;

    const doneJob = await until(
      () => app.store.job(trJobId),
      (j) => !['queued', 'running'].includes(j.status)
    );
    expect(doneJob.status).toBe('completed');
    expect(doneJob.result?.text).toBe('고요한 항구 위로 등불이 흔들렸다.');
    // Exactly 1 main batch + 2 translation batches (zero duplicate submissions across 2 restarts!)
    expect(createdBatches).toHaveLength(3);
    expect(
      app.store.db
        .prepare('SELECT count(*) AS n FROM provider_batches WHERE job_id=? AND result IS NOT NULL')
        .get(trJobId)
    ).toEqual({ n: 0 });

    // Trigger retranslation and verify user cancellation sends remote :cancel
    const retr = await app.inject({
      method: 'POST',
      url: `/api/sources/${sourceId}/retranslate`,
    });
    expect([200, 202]).toContain(retr.statusCode);
    const cancelJobId = retr.json().id as string;
    await until(() => createdBatches.length === 4);
    await until(
      () =>
        app.store.db
          .prepare('SELECT batch_id FROM provider_batches WHERE job_id=?')
          .get(cancelJobId)?.batch_id === 'batches/e2e-4'
    );

    const cancelRes = await app.inject({
      method: 'POST',
      url: `/api/jobs/${cancelJobId}/cancel`,
    });
    expect(cancelRes.statusCode).toBe(200);
    await until(() => cancelledBatches.includes('batches/e2e-4'));
    expect(app.store.job(cancelJobId).status).toBe('cancelled');

    // Verify chat deletion cleans up all provider_batches (both run_id and job_id) without FK errors
    const delRes = await app.inject({ method: 'DELETE', url: `/api/chats/${chat.id}` });
    expect(delRes.statusCode).toBe(200);
    expect(app.store.db.prepare('SELECT count(*) AS n FROM provider_batches').get()).toEqual({
      n: 0,
    });
  });

  test('handles proto3 omitted LRO state, strips camelCase serviceTier, and preserves redacted error diagnostics', async () => {
    let polls = 0;
    const server = await loopbackProvider(async (captured, response) => {
      if (captured.url === '/v1beta/models/gemini-4-carbon:batchGenerateContent') {
        const body = JSON.parse(captured.body);
        expect(body.batch.inputConfig.requests.requests[0].request).not.toHaveProperty(
          'serviceTier'
        );
        expect(body.batch.inputConfig.requests.requests[0].request).not.toHaveProperty(
          'service_tier'
        );
        // Proto3 default omission: both done and metadata.state omitted
        json(response, { name: 'batches/gem-proto3', metadata: { '@type': 'BatchMetadata' } });
        return;
      }
      if (captured.url === '/v1beta/batches/gem-proto3') {
        polls++;
        if (polls === 1) {
          json(response, { name: 'batches/gem-proto3', metadata: { '@type': 'BatchMetadata' } });
          return;
        }
        json(response, {
          name: 'batches/gem-proto3',
          done: true,
          metadata: { state: 'BATCH_STATE_SUCCEEDED' },
          response: {
            inlinedResponses: {
              inlinedResponses: [
                {
                  metadata: { key: 'attempt-1' },
                  error: {
                    code: 3,
                    status: 'INVALID_ARGUMENT',
                    message:
                      "Invalid 'thinkingConfig' option leaked synthetic-gemini-key in response",
                  },
                },
              ],
            },
          },
        });
        return;
      }
      throw new Error(`unexpected request: ${captured.url}`);
    });
    closes.push(server.close);
    const db = memoryDb();
    const result = await new ProviderBatchRun(
      { db } as Store,
      { kind: 'run', id: 'run-1' },
      1
    ).execute(
      geminiConnection(`${server.origin}/v1beta`),
      geminiRequest({ providerOptions: { serviceTier: 'flex' } }),
      unitOptions(db, { kind: 'run', id: 'run-1' }, new AbortController().signal)
    );
    expect(polls).toBe(2);
    expect(result).toMatchObject({
      status: 'error',
      error: {
        code: 'GEMINI_BATCH_ERRORED',
        diagnostic: {
          httpStatus: 400,
          providerCode: 'INVALID_ARGUMENT',
          providerStatus: 'INVALID_ARGUMENT',
          fields: ['thinkingConfig'],
          bodyState: 'parsed',
        },
      },
    });
    expect(result.error?.diagnostic?.message).toContain('[REDACTED]');
    expect(result.error?.diagnostic?.message).not.toContain('synthetic-gemini-key');
    db.close();
  });

  test('downshifts batch pricing snapshots for realtime calls, backfills batch vs realtime separately, recovers translation across concurrent scene completion, and cleans rejudge jobs', async () => {
    const conn = {
      id: 'aistudio',
      revision: 1,
      title: 'AI Studio',
      protocol: 'google-gemini-v1' as const,
      endpoint: 'https://generativelanguage.googleapis.com/v1beta',
      credentialRef: 'GEMINI_TEST_KEY',
      enabled: true,
      catalog: [],
      catalogError: null,
    };
    const manualPricing = {
      mode: 'manual' as const,
      rates: { input: 4, cacheRead: 0.4, cacheWrite: null, output: 20 },
      batchRates: { input: 2, cacheRead: 0.2, cacheWrite: null, output: 10 },
      checkedAt: '2026-12-07',
    };
    const batchSnapshot = resolveModelPricing(
      { modelId: 'gemini-4-carbon', executionMode: 'batch', pricing: manualPricing },
      conn
    );
    expect(batchSnapshot?.serviceTier).toBe('batch');
    expect(batchSnapshot?.standardRates).toEqual(manualPricing.rates);

    // Direct executeProvider realtime downshift invariant
    const realtimeServer = await loopbackProvider((captured, response) => {
      expect(captured.url).toBe('/v1beta/models/gemini-4-carbon:streamGenerateContent?alt=sse');
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.end(
        `data: ${JSON.stringify({
          candidates: [
            {
              content: { role: 'model', parts: [{ text: 'Translated realtime draft' }] },
              finishReason: 'STOP',
            },
          ],
          usageMetadata: {
            promptTokenCount: 1000,
            candidatesTokenCount: 500,
            serviceTier: 'standard',
          },
        })}\n\n`
      );
    });
    closes.push(realtimeServer.close);

    let capturedWire: WireRecord | undefined;
    const directRes = await executeProvider(
      geminiConnection(`${realtimeServer.origin}/v1beta`),
      geminiRequest({ pricingSnapshot: batchSnapshot }),
      {
        signal: new AbortController().signal,
        resolveCredential: () => 'synthetic-gemini-key',
        onWire: (wire) => {
          capturedWire = wire;
        },
      }
    );
    expect(directRes.status).toBe('completed');
    expect(capturedWire?.pricingSnapshot?.serviceTier).toBe('standard');
    expect(capturedWire?.pricingSnapshot?.rates).toEqual(manualPricing.rates);

    // Batch snapshot without standardRates must be omitted on realtime execution
    let omittedWire: WireRecord | undefined;
    const { standardRates: _drop, ...snapshotWithoutStandard } = batchSnapshot!;
    await executeProvider(
      geminiConnection(`${realtimeServer.origin}/v1beta`),
      geminiRequest({ pricingSnapshot: snapshotWithoutStandard }),
      {
        signal: new AbortController().signal,
        resolveCredential: () => 'synthetic-gemini-key',
        onWire: (wire) => {
          omittedWire = wire;
        },
      }
    );
    expect(omittedWire?.pricingSnapshot).toBeUndefined();

    // E2E: input-translation (realtime pricing), backfill separation, concurrent translation recovery, rejudge cleanup
    let allowTranslationDone = false;
    const createdBatches: string[] = [];
    const e2eServer = await loopbackProvider((captured, response) => {
      if (captured.url === '/v1beta/models/gemini-4-carbon:streamGenerateContent?alt=sse') {
        response.writeHead(200, { 'content-type': 'text/event-stream' });
        response.end(
          `data: ${JSON.stringify({
            candidates: [
              {
                content: { role: 'model', parts: [{ text: 'Hello harbor.' }] },
                finishReason: 'STOP',
              },
            ],
            usageMetadata: {
              promptTokenCount: 1000,
              candidatesTokenCount: 500,
              serviceTier: 'standard',
            },
          })}\n\n`
        );
        return;
      }
      if (captured.url === '/v1beta/models/gemini-4-carbon:batchGenerateContent') {
        const body = JSON.parse(captured.body);
        const key = body.batch.inputConfig.requests.requests[0].metadata.key as string;
        const batchId = `batches/audit-${createdBatches.length + 1}`;
        createdBatches.push(batchId);
        // Remember customId per batch on the test server
        batchKeys.set(batchId, key);
        json(response, { name: batchId, metadata: { state: 'BATCH_STATE_PENDING' } });
        return;
      }
      const pollMatch = /^\/v1beta\/(batches\/audit-\d+)$/u.exec(captured.url);
      if (pollMatch) {
        const batchId = pollMatch[1]!;
        if (!allowTranslationDone) {
          json(response, { name: batchId, metadata: { state: 'BATCH_STATE_RUNNING' } });
          return;
        }
        json(response, {
          name: batchId,
          done: true,
          metadata: { state: 'BATCH_STATE_SUCCEEDED' },
          response: {
            inlinedResponses: {
              inlinedResponses: [
                {
                  metadata: { key: batchKeys.get(batchId) },
                  response: {
                    candidates: [
                      {
                        content: { role: 'model', parts: [{ text: '두 번째 장면 번역.' }] },
                        finishReason: 'STOP',
                      },
                    ],
                    usageMetadata: {
                      promptTokenCount: 1000,
                      candidatesTokenCount: 500,
                      serviceTier: 'standard',
                    },
                  },
                },
              ],
            },
          },
        });
        return;
      }
      throw new Error(`unexpected audit server request: ${captured.url}`);
    });
    const batchKeys = new Map<string, string>();
    closes.push(e2eServer.close);

    let { app, directory } = await bootApp();

    const connRes = await app.inject({
      method: 'POST',
      url: '/api/connections',
      payload: {
        title: 'AI Studio Audit',
        protocol: 'google-gemini-v1',
        endpoint: `${e2eServer.origin}/v1beta`,
        apiKey: 'synthetic-gemini-key',
        enabled: true,
      },
    });
    expect(connRes.statusCode).toBe(200);
    const connectionId = connRes.json().id as string;
    const model = app.store.product.model({
      title: 'Gemini Audit Batch',
      connectionId,
      modelId: 'gemini-4-carbon',
      maxOutputTokens: 2048,
      temperature: null,
      executionMode: 'batch',
      enabled: true,
      pricing: manualPricing,
    });
    const modelId = model.id;

    const ws = modelWorkspace(app.store);
    updateModelWorkspace(app.store, {
      expectedRevision: ws.revision,
      routes: { ...ws.routes, translation: { id: modelId } },
      translationPolicy: {
        ...ws.translationPolicy,
        contextMode: 'full',
        judgment: { ...ws.translationPolicy.judgment, enabled: false },
      },
      mainJudgmentEnabled: false,
    });

    const savedBot = app.store.product.content(fixtureBotInput('Audit Bot'));
    const chatRes = await app.inject({
      method: 'POST',
      url: '/api/chats',
      payload: { title: 'Audit Chat', botId: savedBot.id },
    });
    expect(chatRes.statusCode).toBe(200);
    const chat = chatRes.json() as {
      id: string;
      headRevision: string | null;
      settingsRevision: number;
    };
    // Create two scenes using default scripted main model so source2 has source1 in its history
    const run1Res = await app.inject({
      method: 'POST',
      url: `/api/chats/${chat.id}/runs`,
      payload: {
        request: 'First harbor scene.',
        idempotencyKey: 'audit-run-1',
        expectedRevision: chat.headRevision,
        expectedSettingsRevision: chat.settingsRevision,
      },
    });
    expect([200, 202]).toContain(run1Res.statusCode);
    const run1Done = await until(
      async () =>
        (await app.inject({ method: 'GET', url: `/api/runs/${run1Res.json().id}` })).json(),
      (r) => !['queued', 'running'].includes(r.status)
    );
    expect(run1Done.status).toBe('completed');
    const source1 = app.store.source(run1Done.sourceRevision as string);
    const run2Res = await app.inject({
      method: 'POST',
      url: `/api/chats/${chat.id}/runs`,
      payload: {
        request: 'Second harbor scene.',
        idempotencyKey: 'audit-run-2',
        expectedRevision: source1.id,
        expectedSettingsRevision: chat.settingsRevision,
      },
    });
    expect([200, 202]).toContain(run2Res.statusCode);
    const run2Id = run2Res.json().id as string;
    const run2Done = await until(
      async () => (await app.inject({ method: 'GET', url: `/api/runs/${run2Id}` })).json(),
      (r) => !['queued', 'running'].includes(r.status)
    );
    expect(run2Done.status).toBe('completed');
    const source2 = app.store.source(run2Done.sourceRevision as string);

    // 1. Non-batch roles & input-translation use realtime standard rates (1000 * $4 + 500 * $20) / 1M = $0.014, NOT $0.007
    expect(app.store.product.modelSnapshot(modelId, 'helper').pricingSnapshot?.serviceTier).toBe(
      'default'
    );
    expect(
      app.store.product.modelSnapshot(modelId, 'translation', true, { executionMode: 'realtime' })
        .pricingSnapshot?.serviceTier
    ).toBe('default');
    const inputTr = await app.inject({
      method: 'POST',
      url: `/api/chats/${chat.id}/input-translation`,
      payload: { text: '안녕 항구야.', targetLanguage: 'en' },
    });
    expect(inputTr.statusCode).toBe(200);
    const inputTrAttempt = app.store.db
      .prepare(
        "SELECT estimate_status, estimated_usd FROM attempts WHERE usage_kind='input-translation'"
      )
      .get() as { estimate_status: string; estimated_usd: number };
    expect(inputTrAttempt.estimate_status).toBe('estimated');
    expect(inputTrAttempt.estimated_usd).toBeCloseTo(0.014, 6);

    // 2. Backfill unpriced calls separates batch ($0.007) vs realtime ($0.014) on the same batch model preset
    const nowIso = new Date().toISOString();
    app.store.db
      .prepare(
        `INSERT INTO attempts(id,chat_id,role,connection_id,model_id,status,request,response,input_tokens,output_tokens,raw_usage,started_at,usage_kind,is_synthetic)
         VALUES(?,?,?,?,?,'completed',?,?,1000,500,?,?,?,0)`
      )
      .run(
        'unpriced-rt',
        chat.id,
        'translation',
        connectionId,
        'gemini-4-carbon',
        JSON.stringify({ protocol: 'google-gemini-v1', role: 'translation' }),
        JSON.stringify({ status: 'completed' }),
        JSON.stringify({
          promptTokenCount: 1000,
          candidatesTokenCount: 500,
          serviceTier: 'standard',
        }),
        nowIso,
        'input-translation'
      );
    app.store.db
      .prepare(
        `INSERT INTO attempts(id,chat_id,role,connection_id,model_id,status,request,response,input_tokens,output_tokens,raw_usage,started_at,usage_kind,is_synthetic)
         VALUES(?,?,?,?,?,'completed',?,?,1000,500,?,?,?,0)`
      )
      .run(
        'unpriced-batch',
        chat.id,
        'translation',
        connectionId,
        'gemini-4-carbon',
        JSON.stringify({
          protocol: 'google-gemini-v1',
          role: 'translation',
          executionMode: 'batch',
        }),
        JSON.stringify({ status: 'completed' }),
        JSON.stringify({
          promptTokenCount: 1000,
          candidatesTokenCount: 500,
          serviceTier: 'standard',
        }),
        nowIso,
        'translation'
      );
    const backfill = backfillUnpricedCalls(app.store, modelId);
    expect(backfill.estimatedCalls).toBe(2);
    expect(
      (
        app.store.db
          .prepare('SELECT estimated_usd FROM attempts WHERE id=?')
          .get('unpriced-rt') as { estimated_usd: number }
      ).estimated_usd
    ).toBeCloseTo(0.014, 6);
    expect(
      (
        app.store.db
          .prepare('SELECT estimated_usd FROM attempts WHERE id=?')
          .get('unpriced-batch') as { estimated_usd: number }
      ).estimated_usd
    ).toBeCloseTo(0.007, 6);

    // 3. Start Scene 2 Batch translation while Scene 1 has NO translation (references.count === 0)
    const tr2Start = await app.inject({
      method: 'POST',
      url: `/api/sources/${source2.id}/translation`,
    });
    expect([200, 202]).toContain(tr2Start.statusCode);
    const tr2JobId = tr2Start.json().id as string;
    await until(() => createdBatches.length === 1);
    await until(
      () =>
        app.store.db.prepare('SELECT batch_id FROM provider_batches WHERE job_id=?').get(tr2JobId)
          ?.batch_id === 'batches/audit-1'
    );

    // While Scene 2 batch is polling, Scene 1 completes a translation (live references.count changes 0 -> 1!)
    app.store.db
      .prepare(
        `INSERT INTO jobs(id,chat_id,source_revision,source_hash,kind,status,revision,input,created_at,updated_at)
         VALUES('src1-tr',?,?,?,'translation','completed',1,'{}',?,?)`
      )
      .run(chat.id, source1.id, source1.hash, nowIso, nowIso);
    app.store.db
      .prepare('INSERT INTO job_results(job_id,generation,result,created_at) VALUES(?,1,?,?)')
      .run(
        'src1-tr',
        JSON.stringify({
          mock: false,
          sourceRevision: source1.id,
          sourceHash: source1.hash,
          text: '첫 번째 장면 번역.',
        }),
        nowIso
      );

    // Restart server: Scene 2 must reuse frozen jobs.input.initial and recover batches/audit-1 without mismatch!
    await app.close();
    apps.pop();
    allowTranslationDone = true;
    app = (await bootApp(directory)).app;

    const tr2Done = await until(
      () => app.store.job(tr2JobId),
      (j) => !['queued', 'running'].includes(j.status)
    );
    expect(tr2Done.status).toBe('completed');
    expect(tr2Done.result?.text).toBe('두 번째 장면 번역.');
    expect(createdBatches).toHaveLength(1);

    // 4. rejudgeTranslation from a Batch job must strip stale batch inputs and not report executionMode='batch'
    const ws2 = modelWorkspace(app.store);
    const enabledPolicy = {
      ...ws2.translationPolicy,
      judgment: { ...ws2.translationPolicy.judgment, enabled: true },
    };
    updateModelWorkspace(app.store, {
      expectedRevision: ws2.revision,
      routes: ws2.routes,
      translationPolicy: enabledPolicy,
    });
    const failedJobId = 'batch-judgment-pending-job';
    app.store.db
      .prepare(
        `INSERT INTO jobs(id,chat_id,source_revision,source_hash,kind,status,revision,input,error,created_at,updated_at)
         VALUES(?,?,?,?, 'translation','failed',2,?,'TRANSLATION_REFUSAL_CHECK_FAILED',?,?)`
      )
      .run(
        failedJobId,
        chat.id,
        source2.id,
        source2.hash,
        JSON.stringify({
          translationModelSelection: { id: modelId },
          translationModelSnapshot: app.store.product.modelSnapshot(modelId, 'translation'),
          translationPolicy: enabledPolicy,
          initial: { role: 'translation' },
          toolEvents: [{ callId: 't1', name: 'story.read', args: {}, result: {}, denied: false }],
        }),
        nowIso,
        nowIso
      );
    app.store.db
      .prepare('INSERT INTO job_results(job_id,generation,result,created_at) VALUES(?,1,?,?)')
      .run(
        failedJobId,
        JSON.stringify({
          mock: false,
          sourceRevision: source2.id,
          sourceHash: source2.hash,
          text: '판정 대기 번역.',
          judgmentPending: true,
        }),
        nowIso
      );
    const rejudged = rejudgeTranslation(app.store, failedJobId);
    expect(rejudged.executionMode).toBeUndefined();
    expect((rejudged.input as Record<string, unknown>).toolEvents).toBeUndefined();
    expect((rejudged.input as Record<string, unknown>).initial).toBeUndefined();

    // 5. Korean UI error diagnostics for Batch codes
    expect(auxiliaryErrorDiagnostic('AUXILIARY_PROVIDER_GEMINI_BATCH_INLINE_TOO_LARGE')).toEqual({
      code: 'AUXILIARY_PROVIDER_GEMINI_BATCH_INLINE_TOO_LARGE',
      summary: expect.stringContaining('20MB'),
      action: expect.any(String),
    });
    expect(
      resolveActivityDiagnostic({
        kind: 'main',
        status: 'failed',
        error: 'GEMINI_BATCH_INLINE_TOO_LARGE',
      })
    ).toMatchObject({
      code: 'GEMINI_BATCH_INLINE_TOO_LARGE',
      summary: expect.stringContaining('20MB'),
      settingsTarget: { scope: 'app', tab: 'models' },
    });
    expect(
      resolveActivityDiagnostic({
        kind: 'translation',
        status: 'failed',
        error: 'AUXILIARY_PROVIDER_GEMINI_BATCH_EXPIRED',
      })
    ).toMatchObject({
      code: 'AUXILIARY_PROVIDER_GEMINI_BATCH_EXPIRED',
      summary: expect.stringContaining('24시간'),
    });
  });
});
