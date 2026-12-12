import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { ProviderBatchRun, recoverableBatchRun } from '../server/providers/provider-batch.js';
import type { Store } from '../server/store.js';
import {
  executeProvider,
  INTERNAL_FAULT,
  type ProviderConnection,
  type ProviderExecutionOptions,
  type ProviderRequest,
  type WireRecord,
} from '../core/transport.js';
import { loopbackProvider } from './fixtures/loopback-provider.js';
import { settleWithin, stalledProviderBody } from './fixtures/stalled-provider-body.js';

const closes: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of closes.splice(0).reverse()) await close();
});

function database() {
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
  `);
  return db;
}

const connection = (endpoint: string): ProviderConnection => ({
  id: 'anthropic',
  protocol: 'anthropic-messages-v1',
  endpoint,
  credentialRef: 'ANTHROPIC_TEST_KEY',
});

const request = (): ProviderRequest => ({
  role: 'main',
  modelId: 'claude-opus-5-5',
  stable: { contract: 'Write the requested prose.', tools: [] },
  generation: { maxOutputTokens: 2048, temperature: null },
  input: { task: 'Continue the scene.', controls: {} },
});

function options(
  db: DatabaseSync,
  signal: AbortSignal,
  onResume?: (attemptId: string) => void,
  cancelRemoteOnAbort = false
): ProviderExecutionOptions {
  return {
    signal,
    resolveCredential: () => 'synthetic-anthropic-key',
    cancelRemoteOnAbort: () => cancelRemoteOnAbort,
    onWire: (wire: WireRecord, resumeAttemptId?: string) => {
      if (resumeAttemptId) {
        onResume?.(resumeAttemptId);
        return resumeAttemptId;
      }
      const id = 'attempt-1';
      db.prepare('INSERT INTO attempts(id,run_id,status,request) VALUES(?,?,?,?)').run(
        id,
        'run-1',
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

async function until(predicate: () => boolean) {
  await vi.waitFor(
    () => {
      expect(predicate()).toBe(true);
    },
    { timeout: 5000, interval: 5 }
  );
}

test('Batch diagnostic copies redact accidental credential text before any network call', async () => {
  const db = database();
  const input = request();
  input.stable.contract += ' synthetic-anthropic-key';
  input.input.task += ' synthetic-anthropic-key';
  const original = structuredClone(input);
  let captured: WireRecord | undefined;
  const fetch = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('No network expected'));
  try {
    await expect(
      new ProviderBatchRun({ db } as Store, { kind: 'run', id: 'run-1' }).execute(
        connection('https://api.anthropic.com/v1'),
        input,
        {
          ...options(db, new AbortController().signal),
          onWire: (wire) => {
            captured = wire;
            throw new Error('Stop after diagnostic capture');
          },
        }
      )
    ).rejects.toThrow('Stop after diagnostic capture');
    expect(captured).toBeDefined();
    expect(JSON.stringify(captured)).not.toContain('synthetic-anthropic-key');
    expect(JSON.stringify(captured?.body)).toContain('[REDACTED]');
    expect(captured?.headers['x-api-key']).toBe('[REDACTED]');
    expect(input).toEqual(original);
    expect(fetch).not.toHaveBeenCalled();
  } finally {
    fetch.mockRestore();
    db.close();
  }
});

describe('Batch faults in our own code reach executeProvider as internal faults', () => {
  async function batchCall(db: DatabaseSync, overrides: Partial<ProviderExecutionOptions>) {
    const server = await loopbackProvider(async (captured) => {
      throw new Error(`unexpected fixture request: ${captured.url}`);
    });
    closes.push(server.close);
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      const result = await executeProvider(connection(`${server.origin}/v1`), request(), {
        ...options(db, new AbortController().signal),
        executionMode: 'batch',
        executeBatch: (target, input, execution) =>
          new ProviderBatchRun({ db } as Store, { kind: 'run', id: 'run-1' }, 1).execute(
            target,
            input,
            execution
          ),
        ...overrides,
      });
      return { result, requests: server.requests };
    } finally {
      stderr.mockRestore();
    }
  }

  test('a throwing onWire creates no Batch and reserves nothing', async () => {
    const db = database();
    const { result, requests } = await batchCall(db, {
      onWire: () => {
        throw new Error('attempt bookkeeping failed');
      },
    });
    expect(requests).toHaveLength(0);
    expect(result).toMatchObject({ status: 'error', error: { code: INTERNAL_FAULT } });
    expect(result.faults).toEqual([{ source: 'onWire', label: expect.any(String) }]);
    expect(db.prepare('SELECT COUNT(*) AS count FROM provider_batches').get()?.count).toBe(0);
    db.close();
  });

  test('a local storage failure before submission is not a transport failure', async () => {
    const db = database();
    db.exec('DROP TABLE provider_batches');
    const { result, requests } = await batchCall(db, {});
    expect(requests).toHaveLength(0);
    expect(result).toMatchObject({ status: 'error', error: { code: INTERNAL_FAULT } });
    expect(result.faults).toEqual([{ source: 'execution', label: expect.any(String) }]);
    db.close();
  });
});

describe('Anthropic Batch execution', () => {
  test.each(['poll-reject', 'poll-stall', 'results-stall'] as const)(
    '%s cancellation settles the body and requests remote cancellation once',
    async (mode) => {
      const db = database();
      const controller = new AbortController();
      const stalled = stalledProviderBody();
      const calls: string[] = [];
      const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
        const path = new URL(String(url)).pathname;
        calls.push(path);
        if (path === '/v1/messages/batches')
          return Response.json({
            id: 'batch-body',
            processing_status: mode === 'results-stall' ? 'ended' : 'in_progress',
          });
        if (path === '/v1/messages/batches/batch-body/cancel')
          return Response.json({ id: 'batch-body', processing_status: 'canceling' });
        if (
          path === '/v1/messages/batches/batch-body' ||
          path === '/v1/messages/batches/batch-body/results'
        ) {
          if (mode === 'poll-reject')
            init?.signal?.addEventListener('abort', () => stalled.fail(new Error('aborted')), {
              once: true,
            });
          return stalled.response;
        }
        throw new Error(`unexpected fixture request ${path}`);
      });
      const pending = new ProviderBatchRun(
        { db } as Store,
        { kind: 'run', id: 'run-1' },
        5
      ).execute(
        connection('https://api.anthropic.com/v1'),
        request(),
        options(db, controller.signal, undefined, true)
      );
      try {
        await stalled.pendingRead;
        controller.abort();
        expect(await settleWithin(pending)).toMatchObject({
          status: 'cancelled',
          error: { code: 'CANCELLED' },
        });
        expect(calls.filter((path) => path.endsWith('/cancel'))).toHaveLength(1);
        expect(calls.filter((path) => path === '/v1/messages/batches')).toHaveLength(1);
        if (mode !== 'poll-reject') expect(stalled.cancellations).toBe(1);
      } finally {
        stalled.release();
        await pending;
        fetch.mockRestore();
        db.close();
      }
    }
  );
  test('restarts from the durable batch id without creating a second paid request', async () => {
    const imageBytes = Buffer.from('synthetic immutable Batch image');
    const imageHash = createHash('sha256').update(imageBytes).digest('hex');
    const imageBase64 = imageBytes.toString('base64');
    const input = request();
    input.prompt = {
      compilerVersion: 'risu-native-prompt-2',
      values: {},
      cachePlan: [],
      messages: [
        {
          id: 'batch-image-input',
          role: 'user',
          completion: 'complete',
          provenance: { blockId: 'batch-image-input', origin: 'current' },
          content: [
            {
              type: 'image',
              image: {
                hash: imageHash,
                mime: 'image/webp',
                name: 'batch.webp',
                width: 32,
                height: 32,
                input: { hash: imageHash, width: 32, height: 32 },
              },
            },
            { type: 'text', text: 'Continue the scene from this reference.' },
          ],
        },
      ],
    };
    const resolveImage = () => ({
      mime: 'image/webp' as const,
      base64: imageBase64,
      width: 32,
      height: 32,
    });
    let ended = false;
    const server = await loopbackProvider(async (captured, response) => {
      if (captured.url === '/v1/messages/batches') {
        const body = JSON.parse(captured.body);
        expect(body.requests).toHaveLength(1);
        expect(body.requests[0].custom_id).toBe('attempt-1');
        expect(body.requests[0].params).not.toHaveProperty('stream');
        expect(body.requests[0].params.messages[0].content[0]).toEqual({
          type: 'image',
          source: { type: 'base64', media_type: 'image/webp', data: imageBase64 },
        });
        json(response, { id: 'batch-1', processing_status: 'in_progress' });
        return;
      }
      if (captured.url === '/v1/messages/batches/batch-1') {
        json(response, {
          id: 'batch-1',
          processing_status: ended ? 'ended' : 'in_progress',
        });
        return;
      }
      if (captured.url === '/v1/messages/batches/batch-1/results') {
        response.writeHead(200, { 'content-type': 'application/x-ndjson' });
        response.end(
          JSON.stringify({
            custom_id: 'attempt-1',
            result: {
              type: 'succeeded',
              message: {
                id: 'msg-batch-1',
                type: 'message',
                role: 'assistant',
                model: 'claude-opus-5-5',
                content: [{ type: 'text', text: 'Recovered Batch prose.' }],
                stop_reason: 'end_turn',
                stop_sequence: null,
                usage: { input_tokens: 11, output_tokens: 6 },
              },
            },
          }) + '\n'
        );
        return;
      }
      throw new Error(`unexpected fixture request: ${captured.url}`);
    });
    closes.push(server.close);

    const db = database();
    const store = { db } as Store;
    const controller = new AbortController();
    const first = new ProviderBatchRun(store, { kind: 'run', id: 'run-1' }, 5).execute(
      connection(`${server.origin}/v1`),
      input,
      { ...options(db, controller.signal), resolveImage }
    );
    await until(
      () =>
        db.prepare('SELECT batch_id FROM provider_batches WHERE run_id=?').get('run-1')
          ?.batch_id === 'batch-1'
    );
    controller.abort(new Error('Server stopping'));
    expect(await first).toMatchObject({ status: 'cancelled', error: { code: 'CANCELLED' } });
    expect(recoverableBatchRun(store, 'run-1')).toBe(true);
    expect(
      String(db.prepare('SELECT request FROM attempts WHERE id=?').get('attempt-1')?.request)
    ).not.toContain(imageBase64);

    ended = true;
    let resumed = '';
    const second = await new ProviderBatchRun(store, { kind: 'run', id: 'run-1' }, 1).execute(
      connection(`${server.origin}/v1`),
      input,
      {
        ...options(db, new AbortController().signal, (id) => {
          resumed = id;
        }),
        resolveImage,
      }
    );
    expect(resumed).toBe('attempt-1');
    expect(second).toMatchObject({
      status: 'completed',
      text: 'Recovered Batch prose.',
      usage: { inputTokens: 11, outputTokens: 6 },
    });
    expect(
      server.requests.filter(
        (item) => item.url === '/v1/messages/batches' && JSON.parse(item.body).requests
      )
    ).toHaveLength(1);
    expect(
      JSON.parse(
        String(
          db.prepare('SELECT result FROM provider_batches WHERE run_id=?').get('run-1')?.result
        )
      )
    ).toMatchObject({ custom_id: 'attempt-1', result: { type: 'succeeded' } });

    for (const role of ['context', 'main']) {
      db.prepare('INSERT OR REPLACE INTO attempts(id,run_id,status,request) VALUES(?,?,?,?)').run(
        'realtime-attempt',
        'run-1',
        'completed',
        JSON.stringify({ role })
      );
      expect(recoverableBatchRun(store, 'run-1')).toBe(false);
    }
    db.close();
  });

  test('a reserved pre-submit row safely creates the Batch after restart', async () => {
    const server = await loopbackProvider(async (captured, response) => {
      if (captured.url === '/v1/messages/batches') {
        json(response, { id: 'batch-reserved', processing_status: 'ended' });
        return;
      }
      if (captured.url === '/v1/messages/batches/batch-reserved/results') {
        response.writeHead(200, { 'content-type': 'application/x-ndjson' });
        response.end(
          JSON.stringify({
            custom_id: 'attempt-1',
            result: {
              type: 'succeeded',
              message: {
                id: 'msg-reserved',
                type: 'message',
                role: 'assistant',
                model: 'claude-opus-5-5',
                content: [{ type: 'text', text: 'Reserved restart completed.' }],
                stop_reason: 'end_turn',
                stop_sequence: null,
                usage: { input_tokens: 8, output_tokens: 4 },
              },
            },
          }) + '\n'
        );
        return;
      }
      throw new Error(`unexpected fixture request: ${captured.url}`);
    });
    closes.push(server.close);
    const db = database();
    await expect(
      new ProviderBatchRun({ db } as Store, { kind: 'run', id: 'run-1' }, 1).execute(
        connection(`${server.origin}/v1`),
        request(),
        {
          signal: new AbortController().signal,
          resolveCredential: () => 'synthetic-anthropic-key',
          onWire: (wire) => {
            const time = new Date().toISOString();
            db.prepare('INSERT INTO attempts(id,run_id,status,request) VALUES(?,?,?,?)').run(
              'attempt-1',
              'run-1',
              'running',
              JSON.stringify(wire)
            );
            db.prepare(
              `INSERT INTO provider_batches VALUES(
              'attempt-1','run','run-1',NULL,'anthropic-messages-v1',0,NULL,'attempt-1',?,'reserved',NULL,?,?
            )`
            ).run(wire.bodySha256, time, time);
            throw new Error('synthetic crash after local reservation');
          },
        }
      )
    ).rejects.toThrow('synthetic crash after local reservation');
    expect(server.requests).toHaveLength(0);
    expect(
      db.prepare('SELECT status FROM provider_batches WHERE run_id=?').get('run-1')?.status
    ).toBe('reserved');

    const result = await new ProviderBatchRun(
      { db } as Store,
      { kind: 'run', id: 'run-1' },
      1
    ).execute(
      connection(`${server.origin}/v1`),
      request(),
      options(db, new AbortController().signal, (id) => expect(id).toBe('attempt-1'))
    );
    expect(result).toMatchObject({ status: 'completed', text: 'Reserved restart completed.' });
    expect(server.requests.filter((item) => item.url === '/v1/messages/batches')).toHaveLength(1);
    db.close();
  });

  test('cancellation before dispatch creates neither a batch nor a recorded attempt', async () => {
    const server = await loopbackProvider((_request, response) => {
      response.end();
    });
    closes.push(server.close);
    const db = database();
    const result = await new ProviderBatchRun(
      { db } as Store,
      { kind: 'run', id: 'run-1' },
      1
    ).execute(connection(`${server.origin}/v1`), request(), options(db, AbortSignal.abort()));
    expect(result.status).toBe('cancelled');
    expect(db.prepare('SELECT * FROM attempts').all()).toEqual([]);
    expect(db.prepare('SELECT * FROM provider_batches').all()).toEqual([]);
    expect(server.requests).toHaveLength(0);
    db.close();
  });

  test('never resubmits an acknowledgement-uncertain create', async () => {
    const firstController = new AbortController();
    const server = await loopbackProvider((_request, response) => {
      firstController.abort(new Error('server stopping after upload'));
      response.destroy();
    });
    closes.push(server.close);
    const db = database();
    const setup = await new ProviderBatchRun(
      { db } as Store,
      { kind: 'run', id: 'run-1' },
      1
    ).execute(connection(`${server.origin}/v1`), request(), options(db, firstController.signal));
    expect(setup.status).toBe('cancelled');
    expect(server.requests.map((r) => r.url)).toEqual(['/v1/messages/batches']);
    expect(
      db.prepare('SELECT status FROM provider_batches WHERE run_id=?').get('run-1')?.status
    ).toBe('creating');

    const result = await new ProviderBatchRun(
      { db } as Store,
      { kind: 'run', id: 'run-1' },
      1
    ).execute(
      connection(`${server.origin}/v1`),
      request(),
      options(db, new AbortController().signal, (id) => expect(id).toBe('attempt-1'))
    );
    expect(result).toMatchObject({
      status: 'error',
      error: { code: 'ANTHROPIC_BATCH_CREATE_UNCERTAIN' },
    });
    expect(server.requests).toHaveLength(1);
    db.close();
  });

  test.each([429, 504])(
    'a rejected batch POST records HTTP %i once without a resubmit',
    async (status) => {
      const server = await loopbackProvider((_request, response) => {
        response.writeHead(status, { 'retry-after': '0' });
        response.end();
      });
      closes.push(server.close);
      const db = database();
      try {
        const result = await new ProviderBatchRun(
          { db } as Store,
          { kind: 'run', id: 'run-1' },
          1
        ).execute(
          connection(`${server.origin}/v1`),
          request(),
          options(db, new AbortController().signal)
        );
        const tokens = status === 429 ? 0 : null;
        expect(server.requests).toHaveLength(1);
        expect(db.prepare('SELECT id FROM attempts').all()).toHaveLength(1);
        expect(result).toMatchObject({
          status: 'error',
          error: { code: `HTTP_${status}` },
          usage: { inputTokens: tokens, outputTokens: tokens },
        });
      } finally {
        db.close();
      }
    }
  );

  test('survives transient poll and results failures after batchId creation', async () => {
    let pollCalls = 0;
    let resultCalls = 0;
    const server = await loopbackProvider(async (captured, response) => {
      if (captured.url === '/v1/messages/batches') {
        json(response, { id: 'batch-resilient', processing_status: 'in_progress' });
        return;
      }
      if (captured.url === '/v1/messages/batches/batch-resilient') {
        pollCalls++;
        if (pollCalls === 1) return json(response, { error: 'overloaded' }, 529);
        if (pollCalls === 2) return json(response, { error: 'unavailable' }, 503);
        if (pollCalls === 3) {
          response.socket?.destroy();
          return;
        }
        if (pollCalls === 4) {
          response.writeHead(429, { 'content-type': 'application/json', 'retry-after': '0' });
          response.end(JSON.stringify({ error: 'rate limited' }));
          return;
        }
        json(response, { id: 'batch-resilient', processing_status: 'ended' });
        return;
      }
      if (captured.url === '/v1/messages/batches/batch-resilient/results') {
        resultCalls++;
        if (resultCalls === 1) return json(response, { error: 'bad gateway' }, 502);
        if (resultCalls === 2) {
          response.socket?.destroy();
          return;
        }
        response.writeHead(200, { 'content-type': 'application/x-jsonl' });
        response.end(
          `${JSON.stringify({
            custom_id: 'attempt-1',
            result: {
              type: 'succeeded',
              message: {
                id: 'msg-resilient',
                type: 'message',
                role: 'assistant',
                model: 'claude-opus-5-5',
                content: [{ type: 'text', text: 'Recovered after transient faults.' }],
                stop_reason: 'end_turn',
                stop_sequence: null,
                usage: { input_tokens: 10, output_tokens: 5 },
              },
            },
          })}\n`
        );
        return;
      }
      throw new Error(`unexpected request ${captured.url}`);
    });
    closes.push(server.close);
    const db = database();
    const result = await new ProviderBatchRun(
      { db } as Store,
      { kind: 'run', id: 'run-1' },
      1
    ).execute(
      connection(`${server.origin}/v1`),
      request(),
      options(db, new AbortController().signal)
    );
    expect(result).toMatchObject({
      status: 'completed',
      text: 'Recovered after transient faults.',
    });
    expect(pollCalls).toBe(5);
    expect(resultCalls).toBe(3);
    expect(server.requests.filter((item) => item.url.endsWith('/cancel'))).toHaveLength(0);
    db.close();
  });

  test('cancels the remote batch when polling gives up on fatal or exhausted failures', async () => {
    let pollCalls = 0;
    const server = await loopbackProvider(async (captured, response) => {
      if (captured.url === '/v1/messages/batches') {
        json(response, { id: 'batch-giveup', processing_status: 'in_progress' });
        return;
      }
      if (captured.url === '/v1/messages/batches/batch-giveup') {
        pollCalls++;
        json(response, { error: 'still overloaded' }, 503);
        return;
      }
      if (captured.url === '/v1/messages/batches/batch-giveup/cancel') {
        json(response, { id: 'batch-giveup', processing_status: 'canceling' });
        return;
      }
      throw new Error(`unexpected request ${captured.url}`);
    });
    closes.push(server.close);
    const db = database();
    const result = await new ProviderBatchRun(
      { db } as Store,
      { kind: 'run', id: 'run-1' },
      1
    ).execute(
      connection(`${server.origin}/v1`),
      request(),
      options(db, new AbortController().signal)
    );
    expect(result).toMatchObject({
      status: 'error',
      error: { code: 'HTTP_503' },
    });
    expect(pollCalls).toBe(9);
    expect(server.requests.filter((item) => item.url.endsWith('/cancel'))).toHaveLength(1);
    db.close();
  });

  test('preserves redacted provider error diagnostic on errored batch items', async () => {
    const server = await loopbackProvider(async (captured, response) => {
      if (captured.url === '/v1/messages/batches') {
        json(response, { id: 'batch-err', processing_status: 'ended' });
        return;
      }
      if (captured.url === '/v1/messages/batches/batch-err/results') {
        response.writeHead(200, { 'content-type': 'application/x-jsonl' });
        response.end(
          `${JSON.stringify({
            custom_id: 'attempt-1',
            result: {
              type: 'errored',
              error: {
                type: 'error',
                error: {
                  type: 'invalid_request_error',
                  message: "Invalid 'max_tokens' with synthetic-anthropic-key",
                },
              },
            },
          })}\n`
        );
        return;
      }
      throw new Error(`unexpected request ${captured.url}`);
    });
    closes.push(server.close);
    const db = database();
    const result = await new ProviderBatchRun(
      { db } as Store,
      { kind: 'run', id: 'run-1' },
      1
    ).execute(
      connection(`${server.origin}/v1`),
      request(),
      options(db, new AbortController().signal)
    );
    expect(result).toMatchObject({
      status: 'error',
      error: {
        code: 'ANTHROPIC_BATCH_ERRORED',
        diagnostic: {
          httpStatus: 400,
          providerCode: 'invalid_request_error',
          fields: ['max_tokens'],
          bodyState: 'parsed',
        },
      },
    });
    expect(result.error?.diagnostic?.message).toContain('[REDACTED]');
    expect(result.error?.diagnostic?.message).not.toContain('synthetic-anthropic-key');
    db.close();
  });
});
