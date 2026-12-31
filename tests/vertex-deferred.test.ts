import { createHash, generateKeyPairSync } from 'node:crypto';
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
import { readerDetail } from '../server/chat/reader.js';
import { encodeMainPreview } from '../server/execution/main-request.js';
import { modelWorkspace, updateModelWorkspace } from '../server/library/prompt-workspace.js';
import { backfillModelPricing, updateModelPricing } from '../server/helper/helper-pricing-tools.js';
import {
  ProviderBatchRun,
  recoverableBatchJob,
  recoverableBatchRun,
} from '../server/providers/provider-batch.js';
import { detachAttemptUsage } from '../server/providers/usage-accounting.js';
import { backfillUnpricedCalls } from '../server/providers/usage-backfill.js';
import { prepareVertexAccount } from '../server/providers/vertex-credentials.js';
import { VERTEX_DEFERRED_MAX_BYTES } from '../server/providers/vertex-deferred-adapter.js';
import type { Store } from '../server/store.js';
import { asyncExecutionLabel } from '../web/features/providers/pricing-display.js';
import { providerFailureMessage } from '../web/features/providers/provider-failure.js';
import { jobErrorDiagnostic } from '../web/features/story/job-error-diagnostics.js';
import { resolveActivityDiagnostic } from '../web/features/workspace/activity-diagnostics.js';
import { activityStatusLabel } from '../web/features/workspace/ActivityStatus.js';
import { fixtureBotInput } from './fixtures/chat.js';
import { settleWithin, stalledProviderBody } from './fixtures/stalled-provider-body.js';

const apps: { app: App; directory: string }[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  for (const { app, directory } of apps.splice(0).reverse()) {
    await app.close();
    await rm(directory, { recursive: true, force: true });
  }
});

const VERTEX_GLOBAL_ENDPOINT =
  'https://aiplatform.googleapis.com/v1/projects/demo-project/locations/global/publishers/google/models';
const VERTEX_US_ENDPOINT =
  'https://aiplatform.us.rep.googleapis.com/v1/projects/demo-project/locations/us/publishers/google/models';
const { privateKey: TEST_VERTEX_KEY } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
});

function saveVertexTestAccount(store: Store) {
  const prepared = prepareVertexAccount({
    type: 'service_account',
    project_id: 'demo-project',
    client_email: 'uimori-test@demo-project.iam.gserviceaccount.com',
    private_key: TEST_VERTEX_KEY,
    token_uri: 'https://oauth2.googleapis.com/token',
  });
  store.db
    .prepare('INSERT INTO credentials(id,revision,value) VALUES(?,1,?)')
    .run(prepared.reference, prepared.value);
  return prepared.reference;
}

const VERTEX_DEFERRED_URL =
  'https://aiplatform.googleapis.com/v1beta1/projects/demo-project/locations/global/interactions';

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
      protocol TEXT NOT NULL CHECK(protocol IN ('anthropic-messages-v1','google-gemini-v1','vertex-gemini-v1')),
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

const vertexConnection = (endpoint = VERTEX_GLOBAL_ENDPOINT): ProviderConnection => ({
  id: 'vertex-global',
  protocol: 'vertex-gemini-v1',
  endpoint,
  credentialRef: 'VERTEX_TEST_TOKEN',
});

const vertexRequest = (overrides: Partial<ProviderRequest> = {}): ProviderRequest => ({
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
  {
    onResume,
    cancelRemoteOnAbort = false,
    resolveCredential = () => 'synthetic-vertex-token',
  }: {
    onResume?: (attemptId: string) => void;
    cancelRemoteOnAbort?: boolean;
    resolveCredential?: ProviderExecutionOptions['resolveCredential'];
  } = {}
): ProviderExecutionOptions {
  let seq = 0;
  return {
    signal,
    resolveCredential,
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

async function bootApp(directory?: string, envToken = 'synthetic-vertex-token') {
  process.env.VERTEX_TEST_TOKEN = envToken;
  const dir =
    directory ?? (await mkdtemp(join(await realpath(tmpdir()), 'uimori-vertex-deferred-')));
  const app = await createApp({
    dbPath: join(dir, 'story.sqlite'),
    buildId: 'vertex-deferred-test',
    testMode: true,
  });
  apps.push({ app, directory: dir });
  await app.listen({ host: '127.0.0.1', port: 0 });
  return { app, directory: dir };
}

function deferredInteraction(
  id: string,
  text: string,
  extraUsage: Record<string, unknown> = {},
  echoedInputSteps: unknown[] = [
    { type: 'user_input', content: [{ type: 'text', text: 'Prompt' }] },
  ]
) {
  return {
    id,
    status: 'completed',
    service_tier: 'deferred',
    steps: [
      ...echoedInputSteps,
      { type: 'thought', summary: [{ type: 'text', text: 'Brief reasoning.' }] },
      { type: 'model_output', content: [{ type: 'text', text }] },
    ],
    usage: {
      total_input_tokens: 1000,
      total_cached_tokens: 400,
      total_output_tokens: 200,
      total_thought_tokens: 300,
      total_tokens: 1500,
      ...extraUsage,
    },
  };
}

function realtimeSse(text: string, inputTokens = 10, outputTokens = 2) {
  const events = [
    { event_type: 'step.start', index: 0, step: { type: 'model_output' } },
    { event_type: 'step.delta', index: 0, delta: { type: 'text', text } },
    { event_type: 'step.stop', index: 0 },
    {
      event_type: 'interaction.completed',
      interaction: {
        id: 'int-rt-1',
        status: 'completed',
        service_tier: 'standard',
        usage: {
          total_input_tokens: inputTokens,
          total_output_tokens: outputTokens,
          total_tokens: inputTokens + outputTokens,
        },
      },
    },
  ];
  return new Response(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(''), {
    headers: { 'content-type': 'text/event-stream' },
  });
}

describe('Vertex AI Deferred adapter', () => {
  test('redacts bearer token before any network call and sets service_tier deferred, background=true, store=true', async () => {
    const db = memoryDb();
    const input = vertexRequest();
    input.stable.contract += ' synthetic-vertex-token';
    input.input.task += ' synthetic-vertex-token';
    const original = structuredClone(input);
    let captured: WireRecord | undefined;
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockRejectedValue(new Error('No network expected'));
    try {
      await expect(
        new ProviderBatchRun({ db } as Store, { kind: 'run', id: 'run-1' }).execute(
          vertexConnection(),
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
      expect(captured?.url).toBe(VERTEX_DEFERRED_URL);
      expect(captured?.headers.authorization).toBe('[REDACTED]');
      expect(JSON.stringify(captured)).not.toContain('synthetic-vertex-token');
      expect(JSON.stringify(captured?.body)).toContain('[REDACTED]');
      expect(captured?.body).toMatchObject({
        model: 'gemini-4-carbon',
        service_tier: 'deferred',
        background: true,
        store: true,
      });
      expect(captured?.body).not.toHaveProperty('stream');
      expect(input).toEqual(original);
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      db.close();
    }
  });

  test('enforces global location and 9.75 MiB uncompressed payload limit before any network submission', async () => {
    const db = memoryDb();
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockRejectedValue(new Error('No network expected'));
    try {
      const nonGlobal = await executeProvider(
        vertexConnection(VERTEX_US_ENDPOINT),
        vertexRequest(),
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
      expect(nonGlobal).toMatchObject({
        status: 'error',
        error: { code: 'VERTEX_DEFERRED_GLOBAL_LOCATION_REQUIRED' },
      });

      const oversizedText = 'a'.repeat(VERTEX_DEFERRED_MAX_BYTES + 1024);
      const tooLarge = await executeProvider(
        vertexConnection(),
        vertexRequest({ input: { task: oversizedText, controls: {} } }),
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
      expect(tooLarge).toMatchObject({
        status: 'error',
        error: { code: 'VERTEX_DEFERRED_TOO_LARGE' },
      });
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(db.prepare('SELECT COUNT(*) AS n FROM provider_batches').get()).toEqual({ n: 0 });
    } finally {
      db.close();
    }
  });

  test('refreshes OAuth2 bearer tokens across create, poll, and cancel and decodes deferred interaction with image', async () => {
    const imageBytes = Buffer.from('synthetic immutable vertex deferred image');
    const imageHash = createHash('sha256').update(imageBytes).digest('hex');
    const imageBase64 = imageBytes.toString('base64');
    const input = vertexRequest({
      prompt: {
        compilerVersion: 'risu-native-prompt-2',
        values: {},
        cachePlan: [],
        messages: [
          {
            id: 'vertex-img-input',
            role: 'user',
            completion: 'complete',
            provenance: { blockId: 'vertex-img-input', origin: 'current' },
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

    let tokenSeq = 0;
    const resolveCredential = () => `oauth-token-${++tokenSeq}`;
    const seenAuthHeaders: { method: string; url: string; auth: string | null }[] = [];
    let completed = false;
    let createCount = 0;

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      const urlStr = String(url);
      const method = init?.method ?? 'GET';
      const headers = new Headers(init?.headers);
      seenAuthHeaders.push({ method, url: urlStr, auth: headers.get('authorization') });

      if (method === 'POST' && urlStr === VERTEX_DEFERRED_URL) {
        createCount++;
        const body = JSON.parse(String(init?.body));
        expect(body.service_tier).toBe('deferred');
        expect(body.background).toBe(true);
        expect(body.store).toBe(true);
        expect(body.input[0].content[0]).toEqual({
          type: 'image',
          mime_type: 'image/webp',
          data: imageBase64,
        });
        return Response.json({ id: 'int-def-1', status: 'queued' });
      }
      if (method === 'GET' && urlStr === `${VERTEX_DEFERRED_URL}/int-def-1`) {
        if (!completed) {
          return Response.json({ id: 'int-def-1', status: 'in_progress' });
        }
        return Response.json(deferredInteraction('int-def-1', 'Recovered Vertex Deferred prose.'));
      }
      throw new Error(`unexpected request: ${method} ${urlStr}`);
    });

    const db = memoryDb();
    const store = { db } as Store;
    const controller = new AbortController();
    const first = new ProviderBatchRun(store, { kind: 'run', id: 'run-1' }, 5).execute(
      vertexConnection(),
      input,
      {
        ...unitOptions(db, { kind: 'run', id: 'run-1' }, controller.signal, { resolveCredential }),
        resolveImage,
      }
    );
    await until(
      () =>
        db.prepare('SELECT batch_id FROM provider_batches WHERE run_id=?').get('run-1')
          ?.batch_id === 'int-def-1'
    );
    await until(() => seenAuthHeaders.filter((h) => h.method === 'GET').length >= 1);
    controller.abort(new Error('Server stopping'));
    expect(await first).toMatchObject({ status: 'cancelled', error: { code: 'CANCELLED' } });
    expect(recoverableBatchRun(store, 'run-1')).toBe(true);
    expect(
      String(db.prepare('SELECT request FROM attempts WHERE id=?').get('attempt-1')?.request)
    ).not.toContain(imageBase64);

    // Every create/poll HTTP request resolved a fresh bearer token
    const distinctTokens = new Set(seenAuthHeaders.map((h) => h.auth));
    expect(distinctTokens.size).toBe(seenAuthHeaders.length);

    completed = true;
    let resumed = '';
    const second = await new ProviderBatchRun(store, { kind: 'run', id: 'run-1' }, 1).execute(
      vertexConnection(),
      input,
      {
        ...unitOptions(db, { kind: 'run', id: 'run-1' }, new AbortController().signal, {
          resolveCredential,
          onResume: (id) => {
            resumed = id;
          },
        }),
        resolveImage,
      }
    );
    expect(resumed).toBe('attempt-1');
    expect(second).toMatchObject({
      status: 'completed',
      text: 'Recovered Vertex Deferred prose.',
      usage: {
        inputTokens: 1000,
        outputTokens: 500,
        raw: expect.objectContaining({
          total_cached_tokens: 400,
          total_thought_tokens: 300,
          service_tier: 'deferred',
        }),
      },
    });
    expect(createCount).toBe(1);
    db.close();
  });

  test('cancels remote Deferred interaction via POST /interactions/{id}/cancel with fresh token when user aborts mid-poll', async () => {
    const db = memoryDb();
    const controller = new AbortController();
    const stalled = stalledProviderBody();
    const calls: { method: string; path: string; auth: string | null }[] = [];
    let tokenSeq = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      const path = new URL(String(url)).pathname;
      const method = init?.method ?? 'GET';
      const auth = new Headers(init?.headers).get('authorization');
      calls.push({ method, path, auth });
      if (method === 'POST' && path.endsWith('/locations/global/interactions')) {
        return Response.json({ id: 'int-cancel-1', status: 'queued' });
      }
      if (method === 'POST' && path.endsWith('/interactions/int-cancel-1/cancel')) {
        return Response.json({ id: 'int-cancel-1', status: 'cancelled' });
      }
      if (method === 'GET' && path.endsWith('/interactions/int-cancel-1')) {
        init?.signal?.addEventListener('abort', () => stalled.fail(new Error('aborted')), {
          once: true,
        });
        return stalled.response;
      }
      throw new Error(`unexpected request: ${method} ${path}`);
    });
    const pending = new ProviderBatchRun({ db } as Store, { kind: 'job', id: 'job-1' }, 5).execute(
      vertexConnection(),
      vertexRequest({ role: 'translation' }),
      unitOptions(db, { kind: 'job', id: 'job-1' }, controller.signal, {
        cancelRemoteOnAbort: true,
        resolveCredential: () => `cancel-token-${++tokenSeq}`,
      })
    );
    try {
      await stalled.pendingRead;
      controller.abort();
      expect(await settleWithin(pending)).toMatchObject({
        status: 'cancelled',
        error: { code: 'CANCELLED' },
      });
      const cancelCalls = calls.filter((c) => c.path.endsWith('/interactions/int-cancel-1/cancel'));
      expect(cancelCalls).toHaveLength(1);
      expect(cancelCalls[0]!.method).toBe('POST');
      // Cancel used a freshly resolved bearer token distinct from the create call
      expect(cancelCalls[0]!.auth).not.toBe(calls[0]!.auth);
      expect(
        db.prepare('SELECT status FROM provider_batches WHERE job_id=?').get('job-1')?.status
      ).toBe('cancelled');
    } finally {
      stalled.release();
      await pending;
      db.close();
    }
  });

  test('maps safety/jailbreak HTTP 400 on create to refusal and handles failed/cancelled/incomplete terminal interactions', async () => {
    const db = memoryDb();
    try {
      vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            error: { code: 'jailbreak', message: 'Blocked by jailbreak filter' },
          }),
          { status: 400, headers: { 'content-type': 'application/json' } }
        )
      );
      const createRefused = await new ProviderBatchRun(
        { db } as Store,
        { kind: 'run', id: 'run-1' },
        1
      ).execute(
        vertexConnection(),
        vertexRequest(),
        unitOptions(db, { kind: 'run', id: 'run-1' }, new AbortController().signal)
      );
      expect(createRefused).toMatchObject({
        status: 'refused',
        refusal: 'JAILBREAK',
        usage: { inputTokens: 0, outputTokens: 0, costUsd: null, raw: null, priceRevision: null },
      });
      expect(
        db.prepare('SELECT status FROM provider_batches WHERE run_id=?').get('run-1')?.status
      ).toBe('refused');
      const replayedRefused = await new ProviderBatchRun(
        { db } as Store,
        { kind: 'run', id: 'run-1' },
        1
      ).execute(
        vertexConnection(),
        vertexRequest(),
        unitOptions(db, { kind: 'run', id: 'run-1' }, new AbortController().signal)
      );
      expect(replayedRefused).toMatchObject({
        status: 'refused',
        refusal: 'JAILBREAK',
        usage: { inputTokens: 0, outputTokens: 0, costUsd: null, raw: null, priceRevision: null },
      });
    } finally {
      db.close();
    }

    const failedDb = memoryDb();
    try {
      vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            error: { code: 'invalid_request', message: 'Malformed step sequence' },
          }),
          { status: 400, headers: { 'content-type': 'application/json' } }
        )
      );
      const createFailed = await new ProviderBatchRun(
        { db: failedDb } as Store,
        { kind: 'run', id: 'run-1' },
        1
      ).execute(
        vertexConnection(),
        vertexRequest(),
        unitOptions(failedDb, { kind: 'run', id: 'run-1' }, new AbortController().signal)
      );
      expect(createFailed).toMatchObject({
        status: 'error',
        error: { code: 'HTTP_400' },
      });
      expect(
        failedDb.prepare('SELECT status FROM provider_batches WHERE run_id=?').get('run-1')?.status
      ).toBe('failed');
    } finally {
      failedDb.close();
    }

    const preview = encodeMainPreview(vertexRequest(), {
      id: 'model-deferred',
      revision: 1,
      title: 'Carbon Deferred',
      connectionId: 'vertex-global',
      modelId: 'gemini-4-carbon',
      maxOutputTokens: 2048,
      temperature: null,
      thinkingLevel: 'MEDIUM',
      executionMode: 'batch',
      enabled: true,
      connection: {
        id: 'vertex-global',
        revision: 1,
        title: 'Vertex Global',
        protocol: 'vertex-gemini-v1',
        endpoint:
          'https://aiplatform.googleapis.com/v1/projects/my-story-proj/locations/global/publishers/google/models',
        enabled: true,
        catalog: [],
        catalogError: null,
      },
    });
    expect(preview.body).toMatchObject({
      model: 'gemini-4-carbon',
      service_tier: 'deferred',
      background: true,
      store: true,
    });
    expect(preview.body).not.toHaveProperty('stream');

    for (const [interaction, expected] of [
      [
        { id: 'int-c', status: 'cancelled' },
        { status: 'cancelled', error: { code: 'CANCELLED' } },
      ],
      [
        {
          id: 'int-r',
          status: 'failed',
          errors: [{ code: 'safety', message: 'blocked by safety' }],
        },
        {
          status: 'refused',
          refusal: 'SAFETY',
          usage: { inputTokens: null, outputTokens: null, raw: null },
        },
      ],
      [
        {
          id: 'int-p',
          status: 'failed',
          errors: [{ code: 'prohibited_content', message: 'Input blocked: policy' }],
        },
        {
          status: 'refused',
          refusal: 'PROHIBITED_CONTENT',
          usage: { inputTokens: 0, outputTokens: 0, raw: null },
        },
      ],
      [
        {
          id: 'int-f',
          status: 'failed',
          errors: [
            {
              code: 'invalid_argument',
              message: "Invalid 'thinking_level' leaked synthetic-vertex-token",
            },
          ],
        },
        { status: 'error', error: { code: 'INVALID_ARGUMENT' } },
      ],
    ] as const) {
      const caseDb = memoryDb();
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
        if (init?.method === 'POST') return Response.json({ id: interaction.id, status: 'queued' });
        if (String(url).endsWith(`/${interaction.id}`)) return Response.json(interaction);
        throw new Error(`unexpected url: ${String(url)}`);
      });
      try {
        const res = await new ProviderBatchRun(
          { db: caseDb } as Store,
          { kind: 'run', id: 'run-1' },
          1
        ).execute(
          vertexConnection(),
          vertexRequest(),
          unitOptions(caseDb, { kind: 'run', id: 'run-1' }, new AbortController().signal)
        );
        expect(res).toMatchObject(expected);
        expect(JSON.stringify(res)).not.toContain('synthetic-vertex-token');
      } finally {
        caseDb.close();
      }
    }
  });

  test('survives transient poll errors and surfaces internal faults cleanly', async () => {
    let polls = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      if (init?.method === 'POST') return Response.json({ id: 'int-retry', status: 'queued' });
      polls++;
      if (polls === 1) return Response.json({ error: 'high demand' }, { status: 503 });
      if (polls === 2) throw new TypeError('socket hang up');
      return Response.json(deferredInteraction('int-retry', 'Resilient Vertex Deferred.'));
    });
    const db = memoryDb();
    try {
      const ok = await new ProviderBatchRun(
        { db } as Store,
        { kind: 'job', id: 'job-1' },
        1
      ).execute(
        vertexConnection(),
        vertexRequest({ role: 'translation' }),
        unitOptions(db, { kind: 'job', id: 'job-1' }, new AbortController().signal)
      );
      expect(ok).toMatchObject({ status: 'completed', text: 'Resilient Vertex Deferred.' });
      expect(polls).toBe(3);

      db.exec('DROP TABLE provider_batches');
      const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
      try {
        const fault = await executeProvider(vertexConnection(), vertexRequest(), {
          ...unitOptions(db, { kind: 'run', id: 'run-1' }, new AbortController().signal),
          executionMode: 'batch',
          executeBatch: (conn, req, exec) =>
            new ProviderBatchRun({ db } as Store, { kind: 'run', id: 'run-1' }, 1).execute(
              conn,
              req,
              exec
            ),
        });
        expect(fault).toMatchObject({ status: 'error', error: { code: INTERNAL_FAULT } });
      } finally {
        stderr.mockRestore();
      }
    } finally {
      db.close();
    }
  });
});

describe('End-to-end Vertex Deferred for main runs, translation jobs, pricing, and diagnostics', () => {
  test('validates executionMode constraints: accepts Vertex global Deferred, rejects Vertex non-global Deferred, rejects AIS batch and Vertex serviceTier', async () => {
    const { app } = await bootApp();
    const aiStudio = (
      await app.inject({
        method: 'POST',
        url: '/api/connections',
        payload: {
          title: 'AI Studio',
          protocol: 'google-gemini-v1',
          endpoint: 'https://generativelanguage.googleapis.com/v1beta',
          apiKey: 'synthetic-gemini-key',
          enabled: true,
        },
      })
    ).json() as { id: string };
    const vertexGlobal = (
      await app.inject({
        method: 'POST',
        url: '/api/connections',
        payload: {
          title: 'Vertex Global',
          protocol: 'vertex-gemini-v1',
          endpoint: VERTEX_GLOBAL_ENDPOINT,
          enabled: true,
        },
      })
    ).json() as { id: string };
    const vertexUs = (
      await app.inject({
        method: 'POST',
        url: '/api/connections',
        payload: {
          title: 'Vertex US',
          protocol: 'vertex-gemini-v1',
          endpoint: VERTEX_US_ENDPOINT,
          enabled: true,
        },
      })
    ).json() as { id: string };

    // AIS batch is removed -> 400
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/model-presets',
          payload: {
            title: 'Disallowed AIS Batch',
            connectionId: aiStudio.id,
            modelId: 'gemini-4-carbon',
            maxOutputTokens: 2048,
            temperature: null,
            executionMode: 'batch',
          },
        })
      ).statusCode
    ).toBe(400);

    // Vertex non-global Deferred -> 400
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/model-presets',
          payload: {
            title: 'Disallowed US Deferred',
            connectionId: vertexUs.id,
            modelId: 'gemini-4-carbon',
            maxOutputTokens: 2048,
            temperature: null,
            executionMode: 'batch',
          },
        })
      ).statusCode
    ).toBe(400);

    // Vertex serviceTier flex -> 400
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/model-presets',
          payload: {
            title: 'Disallowed Vertex Flex',
            connectionId: vertexGlobal.id,
            modelId: 'gemini-4-carbon',
            maxOutputTokens: 2048,
            temperature: null,
            serviceTier: 'flex',
          },
        })
      ).statusCode
    ).toBe(400);

    // Vertex global Deferred -> 200
    const validDeferred = await app.inject({
      method: 'POST',
      url: '/api/model-presets',
      payload: {
        title: 'Vertex Global Deferred',
        connectionId: vertexGlobal.id,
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
    expect(validDeferred.statusCode).toBe(200);
    expect(validDeferred.json()).toMatchObject({ executionMode: 'batch' });
  });

  test('runs Vertex Deferred main + translation jobs, prices deferred vs realtime fallback, recovers across restarts with tool replay, and cancels remotely', async () => {
    let phase = 0;
    const created: { id: string; body: Record<string, unknown> }[] = [];
    const cancelled: string[] = [];
    let seq = 0;

    const nativeFetch = globalThis.fetch;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.startsWith('http://127.0.0.1:')) return nativeFetch(input, init);
        if (url === 'https://oauth2.googleapis.com/token') {
          return Response.json({ access_token: 'synthetic-oauth-token', expires_in: 3600 });
        }
        const method = init?.method ?? 'GET';
        if (method === 'POST' && url === VERTEX_DEFERRED_URL) {
          const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
          if (body.stream === true) {
            return realtimeSse('OK', 10, 2);
          }
          const id = `int-e2e-${++seq}`;
          created.push({ id, body });
          return Response.json({ id, status: 'queued' });
        }
        if (method === 'POST' && url.endsWith('/cancel')) {
          const id = /\/interactions\/([^/]+)\/cancel$/u.exec(url)?.[1];
          if (id) cancelled.push(id);
          return Response.json({ id, status: 'cancelled' });
        }
        const pollMatch = /\/interactions\/(int-e2e-(\d+))$/u.exec(url);
        if (method === 'GET' && pollMatch) {
          const id = pollMatch[1]!;
          const n = Number(pollMatch[2]);
          if (n === 1) {
            return Response.json(
              deferredInteraction(id, 'The lantern flickered over the quiet harbor.')
            );
          }
          if (n === 2) {
            if (phase < 1) return Response.json({ id, status: 'in_progress' });
            return Response.json({
              id,
              status: 'requires_action',
              service_tier: 'deferred',
              steps: [
                { type: 'user_input', content: [{ type: 'text', text: 'Translate' }] },
                { type: 'thought', signature: 'sig-tr-1' },
                {
                  type: 'function_call',
                  id: 'call-tr-1',
                  name: 'knowledge.search',
                  arguments: { query: 'harbor' },
                },
              ],
              usage: { total_input_tokens: 500, total_output_tokens: 40, total_tokens: 540 },
            });
          }
          if (n === 3) {
            if (phase < 2) return Response.json({ id, status: 'in_progress' });
            return Response.json(
              deferredInteraction(id, '고요한 항구 위로 등불이 흔들렸다.', {}, [
                { type: 'user_input', content: [{ type: 'text', text: 'Translate' }] },
                {
                  type: 'function_call',
                  id: 'call-tr-1',
                  name: 'knowledge.search',
                  arguments: { query: 'harbor' },
                },
                {
                  type: 'function_result',
                  call_id: 'call-tr-1',
                  name: 'knowledge.search',
                  result: '{}',
                },
              ])
            );
          }
          return Response.json({ id, status: 'in_progress' });
        }
        throw new Error(`unexpected fetch: ${method} ${url}`);
      })
    );

    const firstBoot = await bootApp();
    let app = firstBoot.app;
    const directory = firstBoot.directory;

    const credentialRef = saveVertexTestAccount(app.store);
    const connection = app.store.product.connection({
      title: 'Vertex Global',
      protocol: 'vertex-gemini-v1',
      endpoint: VERTEX_GLOBAL_ENDPOINT,
      credentialRef,
      enabled: true,
    });
    const model = app.store.product.model({
      title: 'Gemini 4 Carbon Deferred',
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

    // Connection test runs realtime (stream: true) with standard pricing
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

    const bot = fixtureBotInput('Vertex Deferred Bot');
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
    const chat = (
      await app.inject({
        method: 'POST',
        url: '/api/chats',
        payload: { title: 'Vertex Deferred Chat', botId: savedBot.id },
      })
    ).json() as { id: string; headRevision: string | null; settingsRevision: number };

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
    expect(created).toHaveLength(1);

    // Deferred pricing: 600 base * $2/1M + 400 cached * $0.1/1M + 500 output * $10/1M = $0.00624
    const mainAttempt = app.store.db
      .prepare('SELECT estimate_status, estimated_usd FROM attempts WHERE run_id=?')
      .get(runId) as { estimate_status: string; estimated_usd: number };
    expect(mainAttempt.estimate_status).toBe('estimated');
    expect(mainAttempt.estimated_usd).toBeCloseTo(0.00624, 6);

    const sourceId = doneRun.sourceRevision as string;
    const trStart = await app.inject({
      method: 'POST',
      url: `/api/sources/${sourceId}/translation`,
    });
    expect([200, 202]).toContain(trStart.statusCode);
    const trJobId = trStart.json().id as string;

    await until(() => created.length === 2);
    await until(
      () =>
        app.store.db
          .prepare('SELECT batch_id FROM provider_batches WHERE job_id=? AND ordinal=0')
          .get(trJobId)?.batch_id === 'int-e2e-2'
    );
    expect(recoverableBatchJob(app.store, trJobId)).toBe(true);

    // Restart #1 during round 1
    await app.close();
    apps.pop();
    phase = 1;
    app = (await bootApp(directory)).app;

    await until(() => created.length === 3);
    await until(
      () =>
        app.store.db
          .prepare('SELECT batch_id FROM provider_batches WHERE job_id=? AND ordinal=1')
          .get(trJobId)?.batch_id === 'int-e2e-3'
    );

    // Restart #2 during round 2 (replays round 1 tool result without duplicate submissions)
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
    expect(created).toHaveLength(3);

    // Trigger retranslation and verify user cancellation sends remote POST .../cancel
    const retr = await app.inject({
      method: 'POST',
      url: `/api/sources/${sourceId}/retranslate`,
    });
    expect([200, 202]).toContain(retr.statusCode);
    const cancelJobId = retr.json().id as string;
    await until(() => created.length === 4);
    await until(
      () =>
        app.store.db
          .prepare('SELECT batch_id FROM provider_batches WHERE job_id=?')
          .get(cancelJobId)?.batch_id === 'int-e2e-4'
    );

    const cancelRes = await app.inject({ method: 'POST', url: `/api/jobs/${cancelJobId}/cancel` });
    expect(cancelRes.statusCode).toBe(200);
    await until(() => cancelled.includes('int-e2e-4'));
    expect(app.store.job(cancelJobId).status).toBe('cancelled');

    const delRes = await app.inject({ method: 'DELETE', url: `/api/chats/${chat.id}` });
    expect(delRes.statusCode).toBe(200);
    expect(app.store.db.prepare('SELECT count(*) AS n FROM provider_batches').get()).toEqual({
      n: 0,
    });
  });

  test('downshifts deferred pricing for realtime callers, backfills deferred vs realtime separately, cleans rejudge jobs, and exposes Korean diagnostics', async () => {
    const conn = {
      id: 'vertex-global',
      revision: 1,
      title: 'Vertex Global',
      protocol: 'vertex-gemini-v1' as const,
      endpoint: VERTEX_GLOBAL_ENDPOINT,
      credentialRef: 'VERTEX_TEST_TOKEN',
      enabled: true,
      catalog: [],
      catalogError: null,
    };
    const manualPricing = {
      mode: 'manual' as const,
      rates: { input: 4, cacheRead: 0.4, cacheWrite: null, output: 20 },
      batchRates: { input: 2, cacheRead: 0.2, cacheWrite: null, output: 10 },
      checkedAt: '2026-12-08',
    };
    const deferredSnapshot = resolveModelPricing(
      { modelId: 'gemini-4-carbon', executionMode: 'batch', pricing: manualPricing },
      conn
    );
    expect(deferredSnapshot?.serviceTier).toBe('deferred');
    expect(deferredSnapshot?.standardRates).toEqual(manualPricing.rates);

    vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      realtimeSse('Translated realtime draft', 1000, 500)
    );
    let capturedWire: WireRecord | undefined;
    const directRes = await executeProvider(
      vertexConnection(),
      vertexRequest({ pricingSnapshot: deferredSnapshot }),
      {
        signal: new AbortController().signal,
        resolveCredential: () => 'synthetic-vertex-token',
        onWire: (wire) => {
          capturedWire = wire;
        },
      }
    );
    expect(directRes.status).toBe('completed');
    expect(capturedWire?.pricingSnapshot?.serviceTier).toBe('standard');
    expect(capturedWire?.pricingSnapshot?.rates).toEqual(manualPricing.rates);

    // Backfill separates deferred ($0.007) vs realtime ($0.014) on the same Vertex Deferred model
    const { app } = await bootApp();
    const savedConn = app.store.product.connection({
      title: 'Vertex Global',
      protocol: 'vertex-gemini-v1',
      endpoint: VERTEX_GLOBAL_ENDPOINT,
      credentialRef: 'VERTEX_TEST_TOKEN',
      enabled: true,
    });
    const model = app.store.product.model({
      title: 'Vertex Backfill Deferred',
      connectionId: savedConn.id,
      modelId: 'gemini-4-carbon',
      maxOutputTokens: 2048,
      temperature: null,
      executionMode: 'batch',
      enabled: true,
      pricing: manualPricing,
    });
    const savedBot = app.store.product.content(fixtureBotInput('Backfill Bot'));
    const chat = (
      await app.inject({
        method: 'POST',
        url: '/api/chats',
        payload: { title: 'Backfill Chat', botId: savedBot.id },
      })
    ).json() as { id: string };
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
        savedConn.id,
        'gemini-4-carbon',
        JSON.stringify({ protocol: 'vertex-gemini-v1', role: 'translation' }),
        JSON.stringify({ status: 'completed' }),
        JSON.stringify({
          total_input_tokens: 1000,
          total_output_tokens: 500,
          service_tier: 'standard',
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
        'unpriced-deferred',
        chat.id,
        'translation',
        savedConn.id,
        'gemini-4-carbon',
        JSON.stringify({
          protocol: 'vertex-gemini-v1',
          role: 'translation',
          executionMode: 'batch',
        }),
        JSON.stringify({ status: 'completed' }),
        JSON.stringify({
          total_input_tokens: 1000,
          total_output_tokens: 500,
          service_tier: 'deferred',
        }),
        nowIso,
        'translation'
      );
    const backfill = backfillUnpricedCalls(app.store, model.id);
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
          .get('unpriced-deferred') as { estimated_usd: number }
      ).estimated_usd
    ).toBeCloseTo(0.007, 6);

    // Non-batch roles resolve to realtime standard snapshot
    expect(
      app.store.product.modelSnapshot(model.id, 'selectionRevision').pricingSnapshot?.serviceTier
    ).toBe('standard');

    // rejudgeTranslation strips stale batch inputs
    const ws = modelWorkspace(app.store);
    const enabledPolicy = {
      ...ws.translationPolicy,
      judgment: { ...ws.translationPolicy.judgment, enabled: true },
    };
    updateModelWorkspace(app.store, {
      expectedRevision: ws.revision,
      routes: { ...ws.routes, translation: { id: model.id } },
      translationPolicy: enabledPolicy,
    });
    const runId = 'rejudge-run-1';
    const sourceId = 'rejudge-src-1';
    const sourceText = 'Source prose.';
    const sourceHash = createHash('sha256').update(sourceText).digest('hex');
    app.store.db.exec(`
      INSERT INTO runs(id,chat_id,status,request,snapshot,request_key,command,created_at,updated_at)
        VALUES('${runId}','${chat.id}','completed','req','{}','rk','{}','${nowIso}','${nowIso}');
      INSERT INTO sources(id,chat_id,run_id,text,hash,created_at)
        VALUES('${sourceId}','${chat.id}','${runId}','${sourceText}','${sourceHash}','${nowIso}');
    `);
    app.store.db
      .prepare(
        `INSERT INTO jobs(id,chat_id,source_revision,source_hash,kind,status,revision,input,error,created_at,updated_at)
         VALUES('rejudge-job',?,?,?,'translation','failed',2,?,'TRANSLATION_REFUSAL_CHECK_FAILED',?,?)`
      )
      .run(
        chat.id,
        sourceId,
        sourceHash,
        JSON.stringify({
          translationModelSelection: { id: model.id },
          translationModelSnapshot: app.store.product.modelSnapshot(model.id, 'translation'),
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
        'rejudge-job',
        JSON.stringify({
          mock: false,
          sourceRevision: sourceId,
          sourceHash,
          text: '판정 대기 번역.',
          judgmentPending: true,
        }),
        nowIso
      );
    const rejudged = rejudgeTranslation(app.store, 'rejudge-job');
    expect(rejudged.executionMode).toBeUndefined();
    expect(rejudged.executionProtocol).toBeUndefined();
    expect((rejudged.input as Record<string, unknown>).toolEvents).toBeUndefined();
    expect((rejudged.input as Record<string, unknown>).initial).toBeUndefined();

    // ReaderRun and Job project executionProtocol for Deferred vs Batch UI labels
    const deferredRunId = 'deferred-proto-run';
    const mainSnapshot = app.store.product.modelSnapshot(model.id, 'main');
    app.store.db
      .prepare(
        `INSERT INTO runs(id,chat_id,status,request,snapshot,request_key,command,created_at,updated_at)
         VALUES(?,?,'running','req',?,?,?,?,?)`
      )
      .run(
        deferredRunId,
        chat.id,
        JSON.stringify({
          chatId: chat.id,
          parentRevision: null,
          settingsRevision: 1,
          settings: { maxCalls: 8 },
          request: 'req',
          history: [],
          resources: [],
          profile: { models: { main: mainSnapshot } },
        }),
        'rk-deferred-proto',
        '{}',
        nowIso,
        nowIso
      );
    app.store.db
      .prepare(
        `INSERT INTO jobs(id,chat_id,source_revision,source_hash,kind,status,revision,input,created_at,updated_at)
         VALUES('deferred-trans-job',?,?,?,'translation','running',4,?,?,?)`
      )
      .run(
        chat.id,
        sourceId,
        sourceHash,
        JSON.stringify({
          translationModelSelection: { id: model.id },
          translationModelSnapshot: app.store.product.modelSnapshot(model.id, 'translation'),
        }),
        nowIso,
        nowIso
      );
    app.store.db.prepare('UPDATE chats SET head_revision=? WHERE id=?').run(sourceId, chat.id);
    const reader = readerDetail(app.store, chat.id, {});
    expect(reader.runs.find((item) => item.id === deferredRunId)).toMatchObject({
      executionMode: 'batch',
      executionProtocol: 'vertex-gemini-v1',
    });
    expect(reader.jobs.find((item) => item.id === 'deferred-trans-job')).toMatchObject({
      executionMode: 'batch',
      executionProtocol: 'vertex-gemini-v1',
    });
    const deferredActivity = reader.reader.activity?.find((item) => item.id === deferredRunId);
    expect(deferredActivity?.summary).toMatchObject({
      executionMode: 'batch',
      executionProtocol: 'vertex-gemini-v1',
    });
    expect(activityStatusLabel(deferredActivity!)).toBe('Deferred 처리 중');
    expect(
      activityStatusLabel({
        kind: 'translation',
        status: 'running',
        summary: { executionMode: 'batch', executionProtocol: 'vertex-gemini-v1' },
      })
    ).toBe('번역 Deferred 처리 중');
    expect(asyncExecutionLabel('vertex-gemini-v1')).toBe('Deferred');
    expect(asyncExecutionLabel('anthropic-messages-v1')).toBe('Batch');
    expect(providerFailureMessage('VERTEX_INTERACTIONS_LOCATION_UNSUPPORTED')).toContain('global');
    expect(providerFailureMessage('VERTEX_DEFERRED_GLOBAL_LOCATION_REQUIRED')).toContain('global');

    // Korean UI diagnostics for Vertex Deferred & Interactions location codes
    expect(jobErrorDiagnostic('AUXILIARY_PROVIDER_VERTEX_DEFERRED_TOO_LARGE')).toEqual({
      code: 'AUXILIARY_PROVIDER_VERTEX_DEFERRED_TOO_LARGE',
      summary: expect.stringContaining('9.75MiB'),
      action: expect.any(String),
    });
    expect(
      resolveActivityDiagnostic({
        kind: 'main',
        status: 'failed',
        error: 'VERTEX_DEFERRED_TOO_LARGE',
      })
    ).toMatchObject({
      code: 'VERTEX_DEFERRED_TOO_LARGE',
      summary: expect.stringContaining('9.75MiB'),
      settingsTarget: { scope: 'app', tab: 'models' },
    });
    expect(
      resolveActivityDiagnostic({
        kind: 'main',
        status: 'failed',
        error: 'VERTEX_DEFERRED_GLOBAL_LOCATION_REQUIRED',
      })
    ).toMatchObject({
      code: 'VERTEX_DEFERRED_GLOBAL_LOCATION_REQUIRED',
      summary: expect.stringContaining('global'),
      settingsTarget: { scope: 'app', tab: 'connections' },
    });
    expect(
      resolveActivityDiagnostic({
        kind: 'translation',
        status: 'failed',
        error: 'AUXILIARY_PROVIDER_VERTEX_INTERACTIONS_LOCATION_UNSUPPORTED',
      })
    ).toMatchObject({
      code: 'AUXILIARY_PROVIDER_VERTEX_INTERACTIONS_LOCATION_UNSUPPORTED',
      settingsTarget: { scope: 'app', tab: 'connections' },
    });
  });

  test('enforces Vertex Deferred service_tier match while preserving Anthropic Batch compatibility', async () => {
    const { app } = await bootApp();
    const vertexConn = app.store.product.connection({
      title: 'Vertex Global Tier Check',
      protocol: 'vertex-gemini-v1',
      endpoint: VERTEX_GLOBAL_ENDPOINT,
      credentialRef: 'VERTEX_TEST_TOKEN',
      enabled: true,
    });
    const anthropicConn = app.store.product.connection({
      title: 'Anthropic Batch Tier Check',
      protocol: 'anthropic-messages-v1',
      endpoint: 'https://api.anthropic.com/v1',
      credentialRef: 'ANTHROPIC_TEST_KEY',
      enabled: true,
    });
    const vertexPricing = resolveModelPricing(
      {
        modelId: 'gemini-4-carbon',
        executionMode: 'batch',
        pricing: {
          mode: 'manual',
          rates: { input: 4, cacheRead: 0.2, cacheWrite: null, output: 20 },
          batchRates: { input: 2, cacheRead: 0.1, cacheWrite: null, output: 10 },
          checkedAt: '2026-12-08',
        },
      },
      vertexConn
    )!;
    const anthropicPricing = resolveModelPricing(
      {
        modelId: 'claude-opus-5-5',
        executionMode: 'batch',
        pricing: {
          mode: 'manual',
          rates: { input: 4, cacheRead: 0.2, cacheWrite: 5, output: 20 },
          batchRates: { input: 2, cacheRead: 0.1, cacheWrite: 2.5, output: 10 },
          checkedAt: '2026-12-08',
        },
      },
      anthropicConn
    )!;

    const vertexMismatchId = app.store.attempts.start(null, null, null, {
      connectionId: vertexConn.id,
      protocol: 'vertex-gemini-v1',
      role: 'main',
      modelId: 'gemini-4-carbon',
      method: 'POST',
      url: 'https://aiplatform.googleapis.com/v1beta1/projects/demo/locations/global/interactions',
      headers: {},
      body: {},
      bodySha256: 'hash-v-mismatch',
      stablePrefixSha256: 'prefix-v-mismatch',
      executionMode: 'batch',
      pricingSnapshot: vertexPricing,
    });
    app.store.attempts.finish(vertexMismatchId, {
      status: 'completed',
      text: 'ok',
      toolCalls: [],
      refusal: null,
      opaqueState: null,
      error: null,
      usage: {
        inputTokens: 1000,
        outputTokens: 500,
        costUsd: null,
        raw: { total_input_tokens: 1000, total_output_tokens: 500, service_tier: 'standard' },
        priceRevision: null,
      },
    });
    const vertexMismatchRow = app.store.db
      .prepare('SELECT estimate_status, estimated_usd, response FROM attempts WHERE id=?')
      .get(vertexMismatchId) as {
      estimate_status: string;
      estimated_usd: number | null;
      response: string;
    };
    expect(vertexMismatchRow.estimate_status).toBe('unavailable');
    expect(vertexMismatchRow.estimated_usd).toBeNull();
    expect(JSON.parse(vertexMismatchRow.response).estimatedCost.notes).toContain(
      'SERVICE_TIER_MISMATCH'
    );

    const anthropicBatchId = app.store.attempts.start(null, null, null, {
      connectionId: anthropicConn.id,
      protocol: 'anthropic-messages-v1',
      role: 'main',
      modelId: 'claude-opus-5-5',
      method: 'POST',
      url: 'https://api.anthropic.com/v1/messages/batches',
      headers: {},
      body: {},
      bodySha256: 'hash-a-batch',
      stablePrefixSha256: 'prefix-a-batch',
      executionMode: 'batch',
      pricingSnapshot: anthropicPricing,
    });
    app.store.attempts.finish(anthropicBatchId, {
      status: 'completed',
      text: 'ok',
      toolCalls: [],
      refusal: null,
      opaqueState: null,
      error: null,
      usage: {
        inputTokens: 1000,
        outputTokens: 500,
        costUsd: null,
        raw: {
          input_tokens: 1000,
          cache_read_input_tokens: 0,
          cache_creation_input_tokens: 0,
          output_tokens: 500,
          service_tier: 'standard',
        },
        priceRevision: null,
      },
    });
    const anthropicBatchRow = app.store.db
      .prepare('SELECT estimate_status, estimated_usd FROM attempts WHERE id=?')
      .get(anthropicBatchId) as { estimate_status: string; estimated_usd: number };
    expect(anthropicBatchRow.estimate_status).toBe('estimated');
    expect(anthropicBatchRow.estimated_usd).toBeCloseTo(0.007, 6);
  });

  test('filters backfill by KST date range and executionMode, preserves detached batch mode, and skips ambiguous detached rows and tier mismatches', async () => {
    const { app } = await bootApp();
    const savedConn = app.store.product.connection({
      title: 'Vertex Scoped Backfill',
      protocol: 'vertex-gemini-v1',
      endpoint: VERTEX_GLOBAL_ENDPOINT,
      credentialRef: 'VERTEX_TEST_TOKEN',
      enabled: true,
    });
    const model = app.store.product.model({
      title: 'GAP Carbon Scoped',
      connectionId: savedConn.id,
      modelId: 'gemini-4-carbon',
      maxOutputTokens: 2048,
      temperature: null,
      executionMode: 'batch',
      enabled: true,
      pricing: {
        mode: 'manual',
        rates: { input: 4, cacheRead: 0.2, cacheWrite: null, output: 20 },
        batchRates: { input: 2, cacheRead: 0.1, cacheWrite: null, output: 10 },
        checkedAt: '2026-12-08',
      },
    });
    const savedBot = app.store.product.content(fixtureBotInput('Scoped Bot'));
    const chat = (
      await app.inject({
        method: 'POST',
        url: '/api/chats',
        payload: { title: 'Scoped Chat', botId: savedBot.id },
      })
    ).json() as { id: string };

    const insertAttempt = app.store.db.prepare(
      `INSERT INTO attempts(id,chat_id,role,connection_id,model_id,status,request,response,input_tokens,output_tokens,raw_usage,started_at,usage_kind,is_synthetic,usage_detached)
       VALUES(?,?,?,?,?,'completed',?,?,1000,500,?,?,?,0,?)`
    );
    // 1. November realtime row (outside 2026-12-08 KST)
    insertAttempt.run(
      'nov-rt',
      chat.id,
      'main',
      savedConn.id,
      'gemini-4-carbon',
      JSON.stringify({ protocol: 'vertex-gemini-v1', role: 'main' }),
      JSON.stringify({ status: 'completed' }),
      JSON.stringify({
        total_input_tokens: 1000,
        total_output_tokens: 500,
        service_tier: 'standard',
      }),
      '2026-11-22T05:00:00.000Z',
      'writing',
      0
    );
    // 2. 2026-12-08 KST early morning (2026-12-07T21:36:07Z) Deferred call
    insertAttempt.run(
      'dec8-deferred',
      chat.id,
      'main',
      savedConn.id,
      'gemini-4-carbon',
      JSON.stringify({ protocol: 'vertex-gemini-v1', role: 'main', executionMode: 'batch' }),
      JSON.stringify({ status: 'completed' }),
      JSON.stringify({
        total_input_tokens: 1000,
        total_output_tokens: 500,
        service_tier: 'deferred',
      }),
      '2026-12-07T21:36:07.000Z',
      'writing',
      0
    );
    // 3. 2026-12-08 KST Deferred request whose response reported standard (tier mismatch)
    insertAttempt.run(
      'dec8-deferred-mismatch',
      chat.id,
      'main',
      savedConn.id,
      'gemini-4-carbon',
      JSON.stringify({ protocol: 'vertex-gemini-v1', role: 'main', executionMode: 'batch' }),
      JSON.stringify({ status: 'completed' }),
      JSON.stringify({
        total_input_tokens: 1000,
        total_output_tokens: 500,
        service_tier: 'standard',
      }),
      '2026-12-08T05:00:00.000Z',
      'writing',
      0
    );
    // 4. 2026-12-08 KST legacy detached row with empty request & null raw_usage (mode unknown)
    insertAttempt.run(
      'dec8-detached-legacy',
      null,
      'main',
      savedConn.id,
      'gemini-4-carbon',
      '{}',
      JSON.stringify({ status: 'completed', detailsOmitted: true }),
      null,
      '2026-12-08T09:40:00.000Z',
      'writing',
      1
    );
    // 5. 2026-12-08 KST realtime call
    insertAttempt.run(
      'dec8-rt',
      chat.id,
      'title',
      savedConn.id,
      'gemini-4-carbon',
      JSON.stringify({ protocol: 'vertex-gemini-v1', role: 'title' }),
      JSON.stringify({ status: 'completed' }),
      JSON.stringify({
        total_input_tokens: 1000,
        total_output_tokens: 500,
        service_tier: 'standard',
      }),
      '2026-12-08T09:45:00.000Z',
      'title',
      0
    );

    // Scoped batch backfill for 2026-12-08 KST prices only dec8-deferred and skips tier mismatch
    const batchResult = backfillModelPricing(app.store, {
      modelId: model.id,
      from: '2026-12-08',
      to: '2026-12-08',
      executionMode: 'batch',
    }) as Record<string, unknown>;
    expect(batchResult).toMatchObject({
      modelId: model.id,
      from: '2026-12-08',
      to: '2026-12-08',
      executionMode: 'batch',
      unpricedCalls: 2,
      estimatedCalls: 1,
      partialCalls: 0,
      stillUnknownCalls: 1,
    });
    expect(Number(batchResult.addedUsd)).toBeCloseTo(0.007, 6);

    const statusOf = (id: string) =>
      app.store.db
        .prepare('SELECT estimate_status, estimated_usd FROM attempts WHERE id=?')
        .get(id) as { estimate_status: string | null; estimated_usd: number | null };
    expect(statusOf('dec8-deferred')).toEqual({
      estimate_status: 'estimated',
      estimated_usd: expect.closeTo(0.007, 6),
    });
    expect(statusOf('dec8-deferred-mismatch').estimate_status).toBeNull();
    expect(statusOf('nov-rt').estimate_status).toBeNull();
    expect(statusOf('dec8-rt').estimate_status).toBeNull();
    expect(statusOf('dec8-detached-legacy').estimate_status).toBeNull();

    // Unscoped mode for 2026-12-08 KST prices dec8-rt, keeps legacy detached row unknown, and never touches November
    const dayResult = backfillUnpricedCalls(app.store, model.id, {
      from: '2026-12-08',
      to: '2026-12-08',
    });
    expect(dayResult).toMatchObject({
      unpricedCalls: 3,
      estimatedCalls: 1,
      partialCalls: 0,
      stillUnknownCalls: 2,
    });
    expect(statusOf('dec8-rt')).toEqual({
      estimate_status: 'estimated',
      estimated_usd: expect.closeTo(0.014, 6),
    });
    expect(statusOf('dec8-detached-legacy').estimate_status).toBeNull();
    expect(statusOf('nov-rt').estimate_status).toBeNull();

    // detachAttemptUsage preserves executionMode:'batch' on completed batch rows while keeping realtime rows '{}'
    detachAttemptUsage(app.store.db, ['dec8-deferred', 'dec8-rt']);
    expect(
      (
        app.store.db.prepare('SELECT request FROM attempts WHERE id=?').get('dec8-deferred') as {
          request: string;
        }
      ).request
    ).toBe('{"executionMode":"batch"}');
    expect(
      (
        app.store.db.prepare('SELECT request FROM attempts WHERE id=?').get('dec8-rt') as {
          request: string;
        }
      ).request
    ).toBe('{}');

    // Validation guards for backfill filters
    expect(() =>
      updateModelPricing(app.store, {
        modelId: model.id,
        expectedRevision: model.revision,
        pricing: model.pricing,
        backfill: false,
        from: '2026-12-08',
      })
    ).toThrow(/Backfill filters require backfill:true/);
    expect(() =>
      backfillModelPricing(app.store, {
        modelId: model.id,
        from: '2026-12-09',
        to: '2026-12-08',
      })
    ).toThrow(/start date/i);
    expect(() =>
      backfillModelPricing(app.store, {
        judgment: true,
        executionMode: 'batch',
      })
    ).toThrow(/Judgment backfill does not accept executionMode/);
  });
});
