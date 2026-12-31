import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { fetch as undiciFetch, type RequestInit as UndiciRequestInit } from 'undici';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { resolveModelPricing } from '../core/model-pricing.js';
import { encodeOpenAIBatch, decodeOpenAIBatchBody } from '../core/openai-batch-protocol.js';
import { estimateCost } from '../core/pricing-estimate.js';
import {
  OPENAI_API_ENDPOINT,
  supportsBatchExecution,
  type OpenAIProtocol,
} from '../core/product.js';
import {
  executeProvider,
  type ProviderExecutionOptions,
  type ProviderRequest,
} from '../core/transport.js';
import { validateModelSnapshot } from '../server/providers/provider-archive.js';
import { encodeMainPreview } from '../server/execution/main-request.js';
import { buildMainWebSearchSubRequest } from '../server/execution/main-web-search.js';
import {
  ProviderBatchRun,
  batchRecoveryMismatchCode,
  recoverableBatchRun,
} from '../server/providers/provider-batch.js';
import { attemptRejection, readerActivities } from '../server/chat/reader.js';
import { auxiliaryErrorDiagnostic } from '../web/features/story/auxiliary-error.js';
import { resolveMainRunDiagnostic } from '../web/features/story/main-run-diagnostics.js';
import { createFixtureChat, fixtureBotInput } from './fixtures/chat.js';
import { createTestDirectory } from './fixtures/test-directory.js';
import { createApp } from '../server/app.js';
import { modelWorkspace, updateModelWorkspace } from '../server/library/prompt-workspace.js';
import { backfillUnpricedCalls } from '../server/providers/usage-backfill.js';
import { until } from './fixtures/server-http.js';
import { loopbackProvider } from './fixtures/loopback-provider.js';
import { stalledProviderBody, settleWithin } from './fixtures/stalled-provider-body.js';
import { createTestStore, queued } from './fixtures/story.js';

const key = 'synthetic-openai-batch-key';
const modelId = 'gpt-6.2-astra';
const protocols = ['openai-responses-v1', 'openai-chat-v1'] as const;

afterEach(() => vi.restoreAllMocks());

// Keep the actual endpoint policy and multipart serialization in the test.
// Only the last network hop is redirected to the local HTTP fixture.
function routeOpenAITo(origin: string) {
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = new URL(String(input));
    expect(url.origin).toBe('https://api.openai.com');
    return (await undiciFetch(
      origin + url.pathname,
      init as UndiciRequestInit
    )) as unknown as Response;
  });
}

function request(): ProviderRequest {
  return {
    role: 'main',
    modelId,
    stable: { contract: 'Continue the requested story.', tools: [] },
    generation: { maxOutputTokens: 2048, temperature: null, serviceTier: 'flex' },
    providerOptions: {
      stream_options: { include_usage: true },
      service_tier: 'priority',
      background: true,
    },
    input: { task: 'A quiet harbor.\n계속 써 주세요.', controls: {} },
  };
}

function fixture(protocol: OpenAIProtocol = 'openai-responses-v1', endpoint = OPENAI_API_ENDPOINT) {
  const store = createTestStore();
  const chat = createFixtureChat(store, 'OpenAI Batch');
  const run = queued(store, chat.id);
  const owner = { kind: 'run' as const, id: run.id };
  const connection = store.product.connection({
    title: protocol,
    protocol,
    endpoint,
    credentialRef: 'OPENAI_TEST',
    enabled: true,
  });
  const target = store.product.model({
    title: '비동기',
    connectionId: connection.id,
    modelId,
    maxOutputTokens: 2048,
    temperature: null,
    executionMode: supportsBatchExecution(connection) ? 'batch' : 'realtime',
  });
  let id = '';
  const execute = (input = request(), overrides: Partial<ProviderExecutionOptions> = {}) =>
    executeProvider(
      { id: connection.id, protocol, endpoint, credentialRef: 'OPENAI_TEST' },
      input,
      {
        signal: new AbortController().signal,
        resolveCredential: () => key,
        executionMode: 'batch',
        peekRecordedBatch: () => new ProviderBatchRun(store, owner).peekNextBatch(),
        executeBatch: (c, r, opts) => new ProviderBatchRun(store, owner, 1).execute(c, r, opts),
        onWire(wire, existing) {
          id = existing
            ? store.attempts.resume(existing, owner, wire)
            : store.attempts.start(chat.id, run.id, null, wire);
          return id;
        },
        ...overrides,
      }
    );
  return {
    store,
    chat,
    run,
    execute,
    target: { ...target, connection },
    get id() {
      return id;
    },
    row: () => store.db.prepare('SELECT * FROM provider_batches WHERE run_id=?').get(run.id),
  };
}

function completion(text = '안개 속의 등불.') {
  return {
    id: 'resp_1',
    status: 'completed',
    service_tier: 'default',
    output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] }],
    usage: {
      input_tokens: 100,
      output_tokens: 12,
      input_tokens_details: { cached_tokens: 20, cache_write_tokens: 0 },
    },
  };
}

function resultLine(id: string, body: unknown = completion()) {
  return (
    JSON.stringify({
      id: 'batch_req_1',
      custom_id: id,
      response: { status_code: 200, request_id: 'req_1', body },
      error: null,
    }) + '\n'
  );
}

test.each([
  ['openai-chat-v1', OPENAI_API_ENDPOINT],
  ['openai-chat-v1', 'https://compatible.invalid/v1'],
  ['openai-responses-v1', 'https://compatible.invalid/v1'],
  ['openai-responses-v1', 'https://api.openai.com.invalid/v1'],
  ['openai-responses-v1', 'https://api.openai.com/v1/proxy'],
  ['openai-responses-v1', 'http://api.openai.com/v1'],
] as const)(
  '%s at %s rejects a new batch before credentials, uploads or realtime fallback',
  async (protocol, endpoint) => {
    const ctx = fixture(protocol, endpoint);
    const { connection } = ctx.target;
    const model = {
      title: 'Batch',
      modelId,
      temperature: null,
      maxOutputTokens: 2048,
      connectionId: connection.id,
      executionMode: 'batch' as const,
    };
    expect(() => ctx.store.product.model(model)).toThrow(/official OpenAI Responses/);
    expect(
      resolveModelPricing(
        {
          ...model,
          pricing: {
            mode: 'manual',
            rates: { input: 4, output: 20, cacheRead: null, cacheWrite: null },
            batchRates: { input: 2, output: 10, cacheRead: null, cacheWrite: null },
          },
        },
        connection
      )
    ).toBeUndefined();
    const fetch = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('No network expected'));
    const resolveCredential = vi.fn(() => key);
    const executeBatch = vi.fn();
    await expect(ctx.execute(request(), { resolveCredential, executeBatch })).rejects.toThrow(
      'BATCH_EXECUTION_UNSUPPORTED_PROTOCOL'
    );
    expect(executeBatch).not.toHaveBeenCalled();
    expect(
      await new ProviderBatchRun(ctx.store, { kind: 'run', id: ctx.run.id }).execute(
        { id: connection.id, protocol, endpoint, credentialRef: 'OPENAI_TEST' },
        request(),
        { signal: new AbortController().signal, resolveCredential }
      )
    ).toMatchObject({ error: { code: 'BATCH_EXECUTION_UNSUPPORTED_PROTOCOL' } });
    expect(resolveCredential).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
    expect(ctx.row()).toBeUndefined();
  }
);

test.each(protocols)(
  'v1.9.0 %s at a custom address may only recover an already submitted batch',
  async (protocol) => {
    const endpoint = 'https://compatible.invalid/v1';
    const ctx = fixture(protocol, endpoint);
    const { connection } = ctx.target;
    expect(validateModelSnapshot({ ...ctx.target, executionMode: 'batch' }).executionMode).toBe(
      'batch'
    );
    const input = request();
    const { body } = encodeOpenAIBatch(input, protocol);
    const hash = (value: unknown) =>
      createHash('sha256').update(JSON.stringify(value)).digest('hex');
    const id = ctx.store.attempts.start(ctx.chat.id, ctx.run.id, null, {
      connectionId: connection.id,
      protocol,
      role: 'main',
      modelId,
      method: 'POST',
      url: endpoint + '/batches',
      headers: {},
      body,
      bodySha256: hash(body),
      stablePrefixSha256: hash(input.stable),
      executionMode: 'batch',
    });
    const now = new Date().toISOString();
    ctx.store.db
      .prepare(
        "INSERT INTO provider_batches(attempt_id,owner_kind,run_id,protocol,ordinal,custom_id,request_sha256,status,created_at,updated_at) VALUES(?,'run',?,?,0,?,?,'reserved',?,?)"
      )
      .run(id, ctx.run.id, protocol, id, hash(body), now, now);
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      expect(init?.method).toBe('GET');
      if (String(url) === endpoint + '/batches/batch_legacy')
        return Response.json({
          id: 'batch_legacy',
          status: 'completed',
          output_file_id: 'file_out',
        });
      expect(String(url)).toBe(endpoint + '/files/file_out/content');
      return new Response(
        resultLine(
          id,
          protocol === 'openai-responses-v1'
            ? completion()
            : {
                choices: [
                  {
                    index: 0,
                    message: { role: 'assistant', content: '안개 속의 등불.' },
                    finish_reason: 'stop',
                  },
                ],
              }
        )
      );
    });
    expect((await ctx.execute()).error?.code).toBe('BATCH_EXECUTION_UNSUPPORTED_PROTOCOL');
    ctx.store.db
      .prepare("UPDATE provider_batches SET status='creating' WHERE attempt_id=?")
      .run(id);
    expect((await ctx.execute()).error?.code).toBe('OPENAI_BATCH_CREATE_UNCERTAIN');
    expect(fetch).not.toHaveBeenCalled();
    ctx.store.db
      .prepare(
        "UPDATE provider_batches SET status='in_progress',batch_id='batch_legacy' WHERE attempt_id=?"
      )
      .run(id);
    const result = await ctx.execute();
    expect(result).toMatchObject({ status: 'completed', text: '안개 속의 등불.' });
    expect(await ctx.execute()).toEqual(result);
    expect(fetch).toHaveBeenCalledTimes(2);
  }
);

test('official Responses uploads one real multipart JSONL file, resumes a durable ID and replays only its own result', async () => {
  const protocol = 'openai-responses-v1';
  const path = '/v1/responses';
  let status = 'in_progress';
  const controller = new AbortController();
  let poll = 0;
  let downloads = 0;
  const server = await loopbackProvider((req, res) => {
    if (req.url === '/v1/files') return void res.end('{"id":"file-input"}');
    if (req.url === '/v1/batches') return void res.end('{"id":"batch_test","status":"validating"}');
    if (req.url === '/v1/batches/batch_test') {
      if (++poll === 1) {
        res.writeHead(503);
        res.end();
        return;
      }
      res.end(
        JSON.stringify({
          id: 'batch_test',
          status,
          output_file_id: status === 'completed' ? 'file-output' : null,
        })
      );
      return;
    }
    if (req.url === '/v1/files/file-output/content') {
      if (++downloads === 1) {
        res.writeHead(502);
        res.end();
        return;
      }
      const body = completion();
      res.end(
        resultLine('someone-else', completion('unrelated')) + '\r\n' + resultLine(ctx.id, body)
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });
  onTestFinished(server.close);
  routeOpenAITo(server.origin);
  const ctx = fixture();
  const input = request();
  const data = Buffer.from('synthetic immutable image');
  const hash = createHash('sha256').update(data).digest('hex');
  input.prompt = {
    compilerVersion: 'risu-native-prompt-2',
    values: {},
    cachePlan: [],
    messages: [
      {
        id: 'image',
        role: 'user',
        completion: 'complete',
        provenance: { blockId: 'image', origin: 'current' },
        content: [
          {
            type: 'image',
            image: {
              hash,
              mime: 'image/webp',
              name: 'test.webp',
              width: 32,
              height: 32,
              input: { hash, width: 32, height: 32 },
            },
          },
          { type: 'text', text: '원고\n다음 문장 ' + key },
        ],
      },
    ],
  };
  const original = structuredClone(input);
  const resolveImage = () => ({
    mime: 'image/webp' as const,
    base64: data.toString('base64'),
    width: 32,
    height: 32,
  });
  const first = ctx.execute(input, { signal: controller.signal, resolveImage });
  await vi.waitFor(() => expect(ctx.row()?.status).toBe('in_progress'), {
    timeout: 4000,
    interval: 5,
  });
  controller.abort(new Error('server stopping'));
  expect((await first).status).toBe('cancelled');
  expect(recoverableBatchRun(ctx.store, ctx.run.id)).toBe(true);
  expect(ctx.row()).toMatchObject({ batch_id: 'batch_test', custom_id: ctx.id, protocol });
  const upload = server.requests[0];
  expect(upload.headers['content-type']).toMatch(/^multipart\/form-data; boundary=/);
  const form = await new Response(upload.body, {
    headers: { 'content-type': upload.headers['content-type']! },
  }).formData();
  expect(form.get('purpose')).toBe('batch');
  expect(form.get('expires_after[anchor]')).toBe('created_at');
  expect(form.get('expires_after[seconds]')).toBe('172800');
  const file = form.get('file') as File;
  expect(file.name).toMatch(/\.jsonl$/);
  const jsonl = await file.text();
  expect(jsonl.trimEnd().split('\n')).toHaveLength(1);
  const line = JSON.parse(jsonl);
  expect(line).toMatchObject({
    custom_id: ctx.id,
    method: 'POST',
    url: path,
    body: { model: modelId },
  });
  const preview = encodeMainPreview(input, ctx.target);
  for (const field of ['stream', 'stream_options', 'service_tier', 'background']) {
    expect(line.body).not.toHaveProperty(field);
    expect(preview.body).not.toHaveProperty(field);
  }
  expect(jsonl).toContain('data:image/webp;base64,' + data.toString('base64'));
  expect(jsonl).toContain(key);
  const saved = String(
    ctx.store.db.prepare('SELECT request FROM attempts WHERE id=?').get(ctx.id)?.request
  );
  expect(saved).not.toContain(key);
  expect(saved).not.toContain(data.toString('base64'));
  expect(saved).toContain('uimori-image://');
  expect(JSON.parse(saved)).toMatchObject({
    headers: { authorization: '[REDACTED]' },
    executionMode: 'batch',
    protocol,
    url: OPENAI_API_ENDPOINT + '/batches',
    bodySha256: createHash('sha256').update(JSON.stringify(line.body)).digest('hex'),
  });
  expect(JSON.parse(server.requests[1].body)).toEqual({
    input_file_id: 'file-input',
    endpoint: path,
    completion_window: '24h',
    output_expires_after: { anchor: 'created_at', seconds: 7 * 24 * 3600 },
  });
  expect(input).toEqual(original);
  const before = server.requests.length;
  const changed = { ...input, generation: { ...input.generation!, maxOutputTokens: 4096 } };
  expect((await ctx.execute(changed, { resolveImage })).error?.code).toBe(
    'OPENAI_BATCH_RECOVERY_MISMATCH'
  );
  expect(server.requests).toHaveLength(before);
  status = 'completed';
  const result = await ctx.execute(input, { resolveImage });
  expect(result).toMatchObject({
    status: 'completed',
    text: '안개 속의 등불.',
    usage: { inputTokens: 100, outputTokens: 12 },
  });
  expect(downloads).toBe(2);
  expect(server.requests.every((r) => r.headers.authorization === 'Bearer ' + key)).toBe(true);
  const pollReq = server.requests.find((r) => r.url.endsWith('/batches/batch_test'))!;
  expect(pollReq.headers['content-type']).toBeUndefined();
  expect(pollReq.headers.accept).toBe('application/json');
  const resultReq = server.requests.find((r) => r.url.endsWith('/files/file-output/content'))!;
  expect(resultReq.headers['content-type']).toBeUndefined();
  expect(resultReq.headers.accept).toBe('*/*');
  expect(server.requests.filter((r) => r.url.endsWith('/batches'))).toHaveLength(1);
  expect(server.requests.filter((r) => r.url.endsWith('/files'))).toHaveLength(1);
  expect(String(ctx.row()?.result)).not.toContain('unrelated');
  const after = server.requests.length;
  expect(await ctx.execute(input, { resolveImage })).toEqual(result);
  expect(server.requests).toHaveLength(after);
  expect(batchRecoveryMismatchCode(protocol)).toBe('OPENAI_BATCH_RECOVERY_MISMATCH');
});

function mockBatch(handle: (path: string) => Response | Promise<Response>) {
  const calls: string[] = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = new URL(String(input));
    expect(url.origin).toBe('https://api.openai.com');
    expect(init?.redirect).toBe('error');
    calls.push(url.pathname);
    return handle(url.pathname);
  });
  return calls;
}

test('recovery retains prose and opaque results verbatim, without storing echoed instructions', async () => {
  const ctx = fixture();
  const text = 'a quiet harbor in autumn';
  const calls = mockBatch((path) => {
    if (path === '/v1/files') return Response.json({ id: 'file_input' });
    if (path === '/v1/batches')
      return Response.json({ id: 'batch_a', status: 'completed', output_file_id: 'file_output' });
    return new Response(
      resultLine(ctx.id, {
        ...completion(text),
        instructions: 'Do not retain this prompt',
        metadata: { foo: 'echo' },
      })
    );
  });
  const options = { resolveCredential: () => 'a' };
  expect(await ctx.execute(request(), options)).toMatchObject({ status: 'completed', text });
  expect(await ctx.execute(request(), options)).toMatchObject({ status: 'completed', text });
  expect(String(ctx.row()?.result)).not.toContain('Do not retain');
  expect(String(ctx.row()?.result)).not.toContain('echo');
  expect(calls).toHaveLength(3);
});

test('a disconnected create is uncertain, and restart never repeats upload or creation', async () => {
  const ctx = fixture();
  const calls = mockBatch((path) => {
    if (path === '/v1/files') return Response.json({ id: 'file_batch' });
    throw new Error('lost acknowledgement');
  });
  expect((await ctx.execute()).error?.code).toBe('OPENAI_BATCH_CREATE_UNCERTAIN');
  expect(ctx.row()).toMatchObject({ batch_id: null, status: 'creating' });
  expect((await ctx.execute()).error?.code).toBe('OPENAI_BATCH_CREATE_UNCERTAIN');
  expect(calls).toEqual(['/v1/files', '/v1/batches']);
  expect(
    resolveMainRunDiagnostic({ status: 'interrupted', error: 'OPENAI_BATCH_CREATE_UNCERTAIN' })
      ?.summary
  ).toContain('중복 과금');
});

test('a stop during upload leaves a pre-submit reservation that can safely resume', async () => {
  const ctx = fixture();
  const controller = new AbortController();
  const calls = mockBatch((path) => {
    if (path === '/v1/files') {
      controller.abort();
      return Response.json({ id: 'file_batch' });
    }
    return Response.json({ id: 'batch_pending', status: 'expired' });
  });
  expect((await ctx.execute(request(), { signal: controller.signal })).status).toBe('cancelled');
  expect(ctx.row()?.status).toBe('reserved');
  expect((await ctx.execute()).error?.code).toBe('OPENAI_BATCH_EXPIRED');
  expect(calls).toEqual(['/v1/files', '/v1/files', '/v1/batches']);
});

test('overlapping recovery may upload a file twice but can claim a single paid creation', async () => {
  const ctx = fixture();
  let release!: (response: Response) => void;
  const gate = new Promise<Response>((resolve) => {
    release = resolve;
  });
  let uploads = 0;
  const calls = mockBatch((path) => {
    if (path === '/v1/files') return ++uploads === 1 ? gate : Response.json({ id: 'file_two' });
    return Response.json({ id: 'batch_one', status: 'expired' });
  });
  const late = ctx.execute();
  await vi.waitFor(() => expect(uploads).toBe(1));
  expect((await ctx.execute()).error?.code).toBe('OPENAI_BATCH_EXPIRED');
  release(Response.json({ id: 'file_one' }));
  expect((await late).error?.code).toBe('OPENAI_BATCH_CREATE_UNCERTAIN');
  expect(calls.filter((path) => path === '/v1/batches')).toHaveLength(1);
  expect(ctx.row()?.batch_id).toBe('batch_one');
});

test.each(['upload', 'create', 'poll', 'result'] as const)(
  'user cancellation during %s body read never commits a late result',
  async (phase) => {
    const ctx = fixture();
    const controller = new AbortController();
    const stalled = stalledProviderBody();
    const calls = mockBatch((path) => {
      if (path === '/v1/files')
        return phase === 'upload' ? stalled.response : Response.json({ id: 'file_input' });
      if (path === '/v1/batches')
        return phase === 'create'
          ? stalled.response
          : Response.json({ id: 'batch_cancel', status: 'in_progress' });
      if (path === '/v1/batches/batch_cancel')
        return phase === 'poll'
          ? stalled.response
          : Response.json({
              id: 'batch_cancel',
              status: 'completed',
              output_file_id: 'file-result',
            });
      if (path === '/v1/files/file-result/content') return stalled.response;
      return Response.json({ id: 'batch_cancel', status: 'cancelling' });
    });
    try {
      const pending = ctx.execute(request(), {
        signal: controller.signal,
        cancelRemoteOnAbort: () => true,
      });
      await stalled.pendingRead;
      controller.abort();
      expect(await settleWithin(pending)).toMatchObject({ status: 'cancelled' });
      expect(stalled.cancellations).toBe(1);
      expect(calls.filter((path) => path.endsWith('/cancel'))).toEqual(
        phase === 'upload' || phase === 'create' ? [] : ['/v1/batches/batch_cancel/cancel']
      );
      expect(ctx.row()).toMatchObject({ status: 'cancelled', result: null });
    } finally {
      stalled.release();
    }
  }
);

test.each(['inline', 'error_file', 'http'] as const)(
  'handles %s errors with redacted diagnostics in storage and both readers',
  async (mode) => {
    const ctx = fixture();
    const error = {
      code: 'invalid_request_error',
      message: "Invalid 'max_output_tokens' " + key,
      param: 'max_output_tokens',
    };
    const calls = mockBatch((path) => {
      if (path === '/v1/files') return Response.json({ id: 'file_input' });
      if (path === '/v1/batches')
        return Response.json(
          mode === 'inline'
            ? { id: 'batch_err', status: 'failed', errors: { data: [error] } }
            : {
                id: 'batch_err',
                status: 'completed',
                error_file_id: 'file_errors',
                output_file_id: null,
              }
        );
      return new Response(
        JSON.stringify(
          mode === 'http'
            ? { custom_id: ctx.id, response: { status_code: 400, body: { error } }, error: null }
            : { custom_id: ctx.id, response: null, error }
        )
      );
    });
    const result = await ctx.execute();
    expect(result.error).toMatchObject({
      code: 'OPENAI_BATCH_ERRORED',
      diagnostic: { httpStatus: 400, providerCode: error.code, fields: ['max_output_tokens'] },
    });
    expect(JSON.stringify(result)).not.toContain(key);
    expect(String(ctx.row()?.result)).not.toContain(key);
    ctx.store.attempts.finish(ctx.id, result);
    expect(
      attemptRejection(ctx.store, 'run_id', ctx.run.id, result.error?.code)?.providerCode
    ).toBe(error.code);
    expect(auxiliaryErrorDiagnostic('AUXILIARY_PROVIDER_OPENAI_BATCH_ERRORED').summary).toContain(
      '비동기'
    );
    expect(calls).toHaveLength(mode === 'inline' ? 2 : 3);
    expect(await ctx.execute()).toEqual(result);
    expect(calls).toHaveLength(mode === 'inline' ? 2 : 3);
  }
);

test.each([
  ['expired', 'OPENAI_BATCH_EXPIRED'],
  ['cancelled', 'CANCELLED'],
  ['missing', 'OPENAI_BATCH_RESULT_MISMATCH'],
  ['duplicate', 'OPENAI_BATCH_RESULT_MISMATCH'],
  ['malformed', 'OPENAI_BATCH_INVALID_RESULT'],
  ['no-file', 'OPENAI_BATCH_INVALID_RESULT'],
  ['unknown-status', 'OPENAI_BATCH_INVALID_RESPONSE'],
  ['other-id', 'OPENAI_BATCH_INVALID_RESPONSE'],
  ['unsafe-id', 'OPENAI_BATCH_INVALID_RESPONSE'],
] as const)('rejects %s batch output without another paid request', async (mode, code) => {
  const ctx = fixture();
  const calls = mockBatch((path) => {
    if (path === '/v1/files') return Response.json({ id: 'file_input' });
    if (path === '/v1/batches') return Response.json({ id: 'batch_test', status: 'validating' });
    if (path === '/v1/batches/batch_test')
      return Response.json({
        id: mode === 'other-id' ? 'batch_other' : 'batch_test',
        status: mode === 'unknown-status' ? 'other' : 'completed',
        error_file_id:
          mode === 'no-file' ? null : mode === 'unsafe-id' ? '../files?url=wrong' : 'file-errors',
      });
    if (path === '/v1/files/file-errors/content') {
      if (mode === 'malformed') return new Response('{');
      if (mode === 'duplicate') return new Response(resultLine(ctx.id) + resultLine(ctx.id));
      if (mode === 'missing') return new Response(resultLine('other'));
      return new Response(
        JSON.stringify({ custom_id: ctx.id, error: { code: 'batch_' + mode }, response: null })
      );
    }
    return Response.json({});
  });
  expect((await ctx.execute()).error?.code).toBe(code);
  expect(calls.filter((p) => p === '/v1/batches')).toHaveLength(1);
  if (mode === 'unsafe-id')
    expect(calls).toEqual([
      '/v1/files',
      '/v1/batches',
      '/v1/batches/batch_test',
      '/v1/batches/batch_test/cancel',
    ]);
});

test.each(protocols)(
  '%s decodes non-streamed tools, continuation, partial completions, and refusals',
  (protocol) => {
    const responses = protocol === 'openai-responses-v1';
    const r = request();
    r.stable.tools = [
      {
        name: 'knowledge.search',
        description: 'Find notes',
        inputSchema: { type: 'object', properties: { query: { type: 'string' } } },
      },
    ];
    const { context } = encodeOpenAIBatch(r, protocol);
    const fn = { name: 'knowledge_search', arguments: JSON.stringify({ query: 'harbor' }) };
    const result = decodeOpenAIBatchBody(
      responses
        ? {
            status: 'completed',
            output: [{ type: 'function_call', id: 'fc_1', call_id: 'call_1', ...fn }],
          }
        : {
            choices: [
              {
                index: 0,
                finish_reason: 'tool_calls',
                message: {
                  role: 'assistant',
                  content: null,
                  tool_calls: [{ id: 'call_1', type: 'function', function: fn }],
                },
              },
            ],
          },
      context
    );
    expect(result).toMatchObject({
      status: 'tool_calls',
      toolCalls: [{ id: 'call_1', name: 'knowledge.search', arguments: { query: 'harbor' } }],
    });
    const next = encodeOpenAIBatch(
      {
        ...r,
        opaqueState: result.opaqueState,
        input: {
          ...r.input,
          results: [{ callId: 'call_1', name: 'knowledge.search', result: { title: '등불 항구' } }],
        },
      },
      protocol
    );
    expect(JSON.stringify(next.body)).toContain('등불 항구');
    expect(JSON.stringify(next.body)).toContain('call_1');
    const partial = decodeOpenAIBatchBody(
      responses
        ? {
            ...completion('미완성'),
            status: 'incomplete',
            incomplete_details: { reason: 'max_output_tokens' },
          }
        : {
            choices: [
              {
                index: 0,
                message: { role: 'assistant', content: '미완성' },
                finish_reason: 'length',
              },
            ],
          },
      context
    );
    expect(partial).toMatchObject({
      status: 'partial',
      text: '미완성',
      error: { code: 'MAX_OUTPUT_TOKENS' },
    });
    const refused = decodeOpenAIBatchBody(
      responses
        ? {
            status: 'completed',
            output: [
              {
                type: 'message',
                role: 'assistant',
                content: [{ type: 'refusal', refusal: 'red' }],
              },
            ],
          }
        : {
            choices: [
              {
                index: 0,
                message: { role: 'assistant', content: null, refusal: 'red' },
                finish_reason: 'stop',
              },
            ],
          },
      context
    );
    expect(refused).toMatchObject({ status: 'refused', refusal: 'red' });
  }
);

test.each(protocols)(
  '%s preserves the source-bound translation schema without streaming options',
  (protocol) => {
    const input = request();
    input.role = 'translation';
    input.input.source = { sourceRevision: 's-1', sourceHash: 'hash' };
    input.generation!.structuredOutput = true;
    const { body } = encodeOpenAIBatch(input, protocol);
    const schema = {
      name: 'translation_result',
      strict: true,
      schema: { required: ['sourceRevision', 'sourceHash', 'text'] },
    };
    expect(body).toMatchObject(
      protocol === 'openai-responses-v1'
        ? { store: false, text: { format: schema } }
        : { response_format: { type: 'json_schema', json_schema: schema } }
    );
    expect(body).not.toHaveProperty('stream_options');
  }
);

test('a rejected or malformed file id cannot start model processing', async () => {
  const ctx = fixture();
  const calls = mockBatch(() => Response.json({ id: 'file-bad', status: 'error' }));
  expect((await ctx.execute()).error?.code).toBe('OPENAI_BATCH_INVALID_RESPONSE');
  expect(ctx.row()?.status).toBe('failed');
  expect(calls).toEqual(['/v1/files']);
});

test('upload failure is redacted, marks the reservation failed, and does not submit a batch', async () => {
  const ctx = fixture();
  const calls = mockBatch(() =>
    Response.json({ error: { message: 'No access for ' + key } }, { status: 403 })
  );
  expect((await ctx.execute()).error).toMatchObject({
    code: 'HTTP_403',
    diagnostic: { message: 'No access for [REDACTED]' },
  });
  expect(ctx.row()?.status).toBe('failed');
  expect(calls).toEqual(['/v1/files']);
});

test('official OpenAI endpoint sets input/output expiration and retries transient upload errors', async () => {
  const ctx = fixture('openai-responses-v1', 'https://api.openai.com/v1/');
  let uploadCalls = 0;
  let seenUploadForm: FormData | undefined;
  let seenCreateBody: Record<string, unknown> | undefined;
  let seenPollHeaders: HeadersInit | undefined;
  let seenResultHeaders: HeadersInit | undefined;
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname === '/v1/files') {
      uploadCalls++;
      if (uploadCalls === 1) return new Response('try again', { status: 503 });
      seenUploadForm = init?.body as FormData;
      return Response.json({ id: 'file_official' });
    }
    if (url.pathname === '/v1/batches') {
      seenCreateBody = JSON.parse(String(init?.body));
      return Response.json({ id: 'batch_official', status: 'in_progress' });
    }
    if (url.pathname === '/v1/batches/batch_official') {
      seenPollHeaders = init?.headers;
      return Response.json({
        id: 'batch_official',
        status: 'completed',
        output_file_id: 'file_out',
      });
    }
    seenResultHeaders = init?.headers;
    return new Response(resultLine(ctx.id));
  });
  const result = await ctx.execute();
  expect(result).toMatchObject({ status: 'completed', text: '안개 속의 등불.' });
  expect(uploadCalls).toBe(2);
  expect(seenUploadForm?.get('purpose')).toBe('batch');
  expect(seenUploadForm?.get('expires_after[anchor]')).toBe('created_at');
  expect(seenUploadForm?.get('expires_after[seconds]')).toBe('172800');
  expect(seenCreateBody).toEqual({
    input_file_id: 'file_official',
    endpoint: '/v1/responses',
    completion_window: '24h',
    output_expires_after: { anchor: 'created_at', seconds: 604800 },
  });
  expect(seenPollHeaders).toEqual({
    authorization: 'Bearer ' + key,
    accept: 'application/json',
  });
  expect(seenResultHeaders).toEqual({ authorization: 'Bearer ' + key });
});

test('chat batch tool continuation strips response-only annotations/audio and tolerates missing choice index', () => {
  const r = request();
  r.stable.tools = [
    {
      name: 'knowledge.search',
      description: 'Find notes',
      inputSchema: { type: 'object', properties: { query: { type: 'string' } } },
    },
  ];
  const { context } = encodeOpenAIBatch(r, 'openai-chat-v1');
  const first = decodeOpenAIBatchBody(
    {
      choices: [
        {
          finish_reason: 'tool_calls',
          message: {
            role: 'assistant',
            content: null,
            refusal: null,
            function_call: null,
            audio: null,
            annotations: [
              { type: 'url_citation', url_citation: { url: 'https://example.com', title: 'Ref' } },
            ],
            reasoning_content: 'keep-reasoning',
            tool_calls: [
              {
                id: 'call_1',
                type: 'function',
                function: { name: 'knowledge_search', arguments: '{"query":"harbor"}' },
              },
            ],
          },
        },
      ],
    },
    context
  );
  expect(first.status).toBe('tool_calls');
  const next = encodeOpenAIBatch(
    {
      ...r,
      opaqueState: first.opaqueState,
      input: {
        ...r.input,
        results: [{ callId: 'call_1', name: 'knowledge.search', result: { title: '등불 항구' } }],
      },
    },
    'openai-chat-v1'
  );
  const messages = (next.body as { messages: Record<string, unknown>[] }).messages;
  const assistant = messages.find((item) => item.role === 'assistant');
  expect(assistant).toBeDefined();
  expect(assistant).not.toHaveProperty('annotations');
  expect(assistant).not.toHaveProperty('audio');
  expect(assistant).not.toHaveProperty('function_call');
  expect(assistant).toHaveProperty('reasoning_content', 'keep-reasoning');
});

test.each([
  ['expired', 'OPENAI_BATCH_EXPIRED', 'error'],
  ['cancelled', 'CANCELLED', 'cancelled'],
] as const)(
  'terminal %s batch falls back cleanly when file ids are empty strings or result files are empty',
  async (status, code, resultStatus) => {
    const ctx = fixture();
    const calls = mockBatch((path) => {
      if (path === '/v1/files') return Response.json({ id: 'file_input' });
      if (path === '/v1/batches')
        return Response.json({
          id: 'batch_fallback',
          status,
          output_file_id: '',
          error_file_id: 'file_empty',
        });
      return new Response('');
    });
    const result = await ctx.execute();
    expect(result).toMatchObject({ status: resultStatus, error: { code } });
    expect(calls).toEqual(['/v1/files', '/v1/batches', '/v1/files/file_empty/content']);
  }
);

test('batch + flex model prices realtime web search subcalls using flexRates without SERVICE_TIER_MISMATCH', async () => {
  const store = createTestStore();
  const connection = store.product.connection({
    title: 'OpenAI Flex Batch',
    protocol: 'openai-responses-v1',
    endpoint: 'https://api.openai.com/v1',
    credentialRef: 'OPENAI_TEST',
    enabled: true,
  });
  const saved = store.product.model({
    title: 'Flex + Batch',
    connectionId: connection.id,
    modelId,
    maxOutputTokens: 2048,
    temperature: null,
    executionMode: 'batch',
    serviceTier: 'flex',
    pricing: {
      mode: 'manual',
      rates: { input: 4, cacheRead: 1, cacheWrite: 4, output: 20 },
      flexRates: { input: 2, cacheRead: 0.5, cacheWrite: 2, output: 10 },
      batchRates: { input: 2, cacheRead: 0.5, cacheWrite: 2, output: 10 },
    },
  });
  const snapshot = store.product.modelSnapshot(saved.id, 'main');
  expect(snapshot.pricingSnapshot?.serviceTier).toBe('batch');
  expect(snapshot.pricingSnapshot?.flexRates).toEqual({
    input: 2,
    cacheRead: 0.5,
    cacheWrite: 2,
    output: 10,
  });
  const sub = buildMainWebSearchSubRequest(snapshot, { query: 'harbor weather' });
  expect(sub.pricingSnapshot?.serviceTier).toBe('flex');
  expect(
    estimateCost(sub.pricingSnapshot, {
      inputTokens: 100,
      outputTokens: 12,
      raw: {
        service_tier: 'flex',
        input_tokens_details: { cached_tokens: 20, cache_write_tokens: 0 },
      },
    })
  ).toMatchObject({ status: 'estimated', usd: expect.closeTo(0.00029, 8) });

  // Also verify transport-level downshift when a batch snapshot is executed in realtime mode.
  let seenWireTier: string | undefined;
  vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
    Response.json({
      ...completion('Sunny harbor.'),
      service_tier: 'flex',
    })
  );
  const direct = await executeProvider(
    {
      id: connection.id,
      protocol: 'openai-responses-v1',
      endpoint: connection.endpoint,
      credentialRef: 'OPENAI_TEST',
    },
    {
      ...request(),
      pricingSnapshot: resolveModelPricing(saved, connection),
    },
    {
      signal: new AbortController().signal,
      resolveCredential: () => key,
      executionMode: 'realtime',
      onWire: (wire) => {
        seenWireTier = wire.pricingSnapshot?.serviceTier;
      },
    }
  );
  expect(direct.status).toBe('completed');
  expect(seenWireTier).toBe('flex');

  // If flexRates are omitted on a batch+flex preset, realtime downshift clears pricingSnapshot instead of causing SERVICE_TIER_MISMATCH.
  const withoutFlex = store.product.model({
    title: 'Batch No Flex Price',
    connectionId: connection.id,
    modelId,
    maxOutputTokens: 2048,
    temperature: null,
    executionMode: 'batch',
    serviceTier: 'flex',
    pricing: {
      mode: 'manual',
      rates: { input: 4, cacheRead: 1, cacheWrite: 4, output: 20 },
      batchRates: { input: 2, cacheRead: 0.5, cacheWrite: 2, output: 10 },
    },
  });
  let seenWithoutFlex: unknown = 'unset';
  vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
    Response.json({
      ...completion('Sunny harbor.'),
      service_tier: 'flex',
    })
  );
  await executeProvider(
    {
      id: connection.id,
      protocol: 'openai-responses-v1',
      endpoint: connection.endpoint,
      credentialRef: 'OPENAI_TEST',
    },
    {
      ...request(),
      pricingSnapshot: resolveModelPricing(withoutFlex, connection),
    },
    {
      signal: new AbortController().signal,
      resolveCredential: () => key,
      executionMode: 'realtime',
      onWire: (wire) => {
        seenWithoutFlex = wire.pricingSnapshot;
      },
    }
  );
  expect(seenWithoutFlex).toBeUndefined();
});

test('main run records OPENAI_BATCH_CREATE_UNCERTAIN as interrupted with executionUncertain', async () => {
  const server = await loopbackProvider((req, res) => {
    if (req.url === '/v1/files') return void res.end('{"id":"file-1"}');
    if (req.url === '/v1/batches') {
      res.socket?.destroy();
      return;
    }
    res.writeHead(404);
    res.end();
  });
  onTestFinished(server.close);
  routeOpenAITo(server.origin);
  const temp = createTestDirectory('uimori-openai-batch-uncertain-');
  onTestFinished(temp.remove);
  const app = await createApp({
    dbPath: join(temp.directory, 'app.sqlite'),
    buildId: 'openai-uncertain-test',
    testMode: true,
  });
  await app.listen({ host: '127.0.0.1', port: 0 });
  onTestFinished(async () => {
    await app.close();
  });
  const conn = app.store.product.connection({
    title: 'OpenAI',
    protocol: 'openai-responses-v1',
    endpoint: OPENAI_API_ENDPOINT,
    apiKey: key,
    enabled: true,
  });
  const main = app.store.product.model({
    title: 'batch-main',
    modelId,
    connectionId: conn.id,
    temperature: null,
    maxOutputTokens: 2048,
    executionMode: 'batch',
  });
  const ws = modelWorkspace(app.store);
  updateModelWorkspace(app.store, {
    expectedRevision: ws.revision,
    routes: { main: { id: main.id } },
    mainJudgmentEnabled: false,
  });
  const savedBot = app.store.product.content(fixtureBotInput('Uncertain Batch Bot'));
  const chat = (
    await app.inject({
      method: 'POST',
      url: '/api/chats',
      payload: { title: 'Uncertain', botId: savedBot.id },
    })
  ).json();
  const start = await app.inject({
    method: 'POST',
    url: '/api/chats/' + chat.id + '/runs',
    payload: {
      request: 'Write a harbor scene.',
      idempotencyKey: 'uncertain-scene-1',
      expectedRevision: chat.headRevision,
      expectedSettingsRevision: chat.settingsRevision,
    },
  });
  const runId = start.json().id as string;
  const finished = await until(
    async () => app.store.run(runId),
    (r) => !['running', 'queued'].includes(r.status)
  );
  expect(finished.status).toBe('interrupted');
  expect(finished.error).toBe('OPENAI_BATCH_CREATE_UNCERTAIN');
  const activities = readerActivities(app.store, chat.id, {});
  expect(activities.items.find((item) => item.id === runId)).toMatchObject({
    status: 'interrupted',
    executionUncertain: true,
  });
});

test('terminal batches can still return completed work, including after expiration', async () => {
  const ctx = fixture();
  const calls = mockBatch((path) => {
    if (path === '/v1/files') return Response.json({ id: 'file_input' });
    if (path === '/v1/batches')
      return Response.json({
        id: 'batch_test',
        status: 'expired',
        output_file_id: 'file_output',
        error_file_id: 'file_errors',
      });
    return new Response(resultLine(ctx.id));
  });
  expect((await ctx.execute()).text).toBe('안개 속의 등불.');
  expect(calls).toEqual(['/v1/files', '/v1/batches', '/v1/files/file_output/content']);
});

test('the app resumes OpenAI writing and translation across server restarts, including a tool round, with batch-only pricing', async () => {
  const inputs: { custom_id: string; url: string; body: Record<string, unknown> }[] = [];
  const batches: { endpoint: string; input_file_id: string }[] = [];
  let ready = 0;
  const server = await loopbackProvider(async (req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.url === '/v1/responses') return void res.end(JSON.stringify(completion('OK')));
    if (req.url === '/v1/files') {
      const form = await new Response(req.body, {
        headers: { 'content-type': req.headers['content-type']! },
      }).formData();
      const file = form.get('file') as File;
      inputs.push(JSON.parse(await file.text()));
      return void res.end(JSON.stringify({ id: 'file-' + inputs.length }));
    }
    if (req.url === '/v1/batches') {
      batches.push(JSON.parse(req.body));
      return void res.end(JSON.stringify({ id: 'batch_' + batches.length, status: 'validating' }));
    }
    if (req.url.endsWith('/cancel')) return void res.end('{"status":"cancelling"}');
    const batch = /^\/v1\/batches\/batch_(\d+)$/u.exec(req.url);
    if (batch) {
      const n = Number(batch[1]);
      return void res.end(
        JSON.stringify({
          id: 'batch_' + n,
          ...(n <= ready
            ? { status: 'completed', output_file_id: 'file-result-' + n }
            : { status: 'finalizing' }),
        })
      );
    }
    const output = /^\/v1\/files\/file-result-(\d+)\/content$/u.exec(req.url);
    if (output) {
      const n = Number(output[1]);
      const id = inputs[n - 1].custom_id;
      if (n === 1)
        return void res.end(resultLine(id, completion('A lantern appeared in the harbor.')));
      const body =
        n === 2
          ? {
              ...completion(),
              output: [
                {
                  type: 'function_call',
                  id: 'fc_harbor',
                  call_id: 'call_harbor',
                  name: 'knowledge_search',
                  arguments: '{"query":"harbor"}',
                },
              ],
            }
          : completion('항구에 등불 하나가 나타났다.');
      return void res.end(resultLine(id, body));
    }
    res.writeHead(404);
    res.end();
  });
  onTestFinished(server.close);
  routeOpenAITo(server.origin);
  const temp = createTestDirectory('uimori-openai-batch-');
  onTestFinished(temp.remove);
  async function boot() {
    const app = await createApp({
      dbPath: join(temp.directory, 'app.sqlite'),
      buildId: 'openai-test',
      testMode: true,
    });
    await app.listen({ host: '127.0.0.1', port: 0 });
    return app;
  }
  let app = await boot();
  onTestFinished(async () => {
    await app.close();
  });
  const conn = app.store.product.connection({
    title: 'OpenAI',
    protocol: 'openai-responses-v1',
    endpoint: OPENAI_API_ENDPOINT,
    apiKey: key,
    enabled: true,
  });
  const [main, translation] = ['main', 'translation'].map((role) =>
    app.store.product.model({
      title: 'batch-' + role,
      modelId,
      connectionId: conn.id,
      temperature: null,
      maxOutputTokens: 2048,
      executionMode: 'batch',
      pricing: {
        mode: 'manual',
        rates: { input: 4, cacheRead: 1, cacheWrite: 4, output: 20 },
        batchRates: { input: 2, cacheRead: 0.5, cacheWrite: 2, output: 10 },
      },
    })
  );
  const testRun = await app.inject({
    method: 'POST',
    url: '/api/provider-management/models/' + main.id + '/test',
    payload: { idempotencyKey: 'openai-test-key' },
  });
  expect(testRun.statusCode).toBe(202);
  const tested = await until(
    async () =>
      (
        await app.inject({
          method: 'GET',
          url: '/api/provider-management/tests/' + testRun.json().id,
        })
      ).json(),
    (r) => r.status !== 'running'
  );
  expect(tested).toMatchObject({ status: 'completed', text: 'OK' });
  expect(tested.estimatedCost.usd).toBeCloseTo(0.00058, 8);
  expect(server.requests.map((r) => r.url)).toEqual(['/v1/responses']);
  expect(JSON.parse(server.requests[0].body).stream).toBe(true);
  const ws = modelWorkspace(app.store);
  updateModelWorkspace(app.store, {
    expectedRevision: ws.revision,
    routes: { main: { id: main.id }, translation: { id: translation.id } },
    translationPolicy: {
      ...ws.translationPolicy,
      contextMode: 'full',
      judgment: { ...ws.translationPolicy.judgment, enabled: false },
    },
    mainJudgmentEnabled: false,
  });
  const bot = fixtureBotInput('OpenAI Batch Bot');
  bot.package.nativeRisu.card.character_book = {
    entries: [
      { keys: ['harbor'], comment: 'glossary', content: 'harbor means 항구.', enabled: true },
    ],
  };
  bot.package.loreActivation = { mode: 'discoverable' };
  const savedBot = app.store.product.content(bot);
  const chat = (
    await app.inject({
      method: 'POST',
      url: '/api/chats',
      payload: { title: 'Batch', botId: savedBot.id },
    })
  ).json();
  const start = await app.inject({
    method: 'POST',
    url: '/api/chats/' + chat.id + '/runs',
    payload: {
      request: 'Write a harbor scene.',
      idempotencyKey: 'scene-1',
      expectedRevision: chat.headRevision,
      expectedSettingsRevision: chat.settingsRevision,
    },
  });
  expect([200, 202]).toContain(start.statusCode);
  const runId = start.json().id;
  async function waitForBatch(n: number) {
    await vi.waitFor(
      () => {
        const row = app.store.db
          .prepare('SELECT status FROM provider_batches WHERE batch_id=?')
          .get('batch_' + n);
        expect(row?.status).toBe('finalizing');
      },
      { timeout: 5000, interval: 10 }
    );
  }
  async function restart(n: number) {
    await waitForBatch(n);
    await app.close();
    ready = n;
    app = await boot();
  }
  await restart(1);
  const run = await until(
    async () => app.store.run(runId),
    (r) => !['running', 'queued'].includes(r.status)
  );
  expect(run.status).toBe('completed');
  const source = run.sourceRevision!;
  expect(app.store.source(source).text).toContain('A lantern');
  const begin = await app.inject({
    method: 'POST',
    url: '/api/sources/' + source + '/translation',
  });
  expect([200, 202]).toContain(begin.statusCode);
  const jobId = begin.json().id;
  await restart(2);
  await restart(3);
  const job = await until(
    async () => app.store.job(jobId),
    (j) => !['running', 'queued'].includes(j.status)
  );
  expect(job.status).toBe('completed');
  expect(job.result?.text).toBe('항구에 등불 하나가 나타났다.');
  expect(batches.map((b) => b.endpoint)).toEqual([
    '/v1/responses',
    '/v1/responses',
    '/v1/responses',
  ]);
  expect(batches.map((b) => b.input_file_id)).toEqual(['file-1', 'file-2', 'file-3']);
  expect(inputs).toHaveLength(3);
  expect(inputs[2].body.input).toContainEqual(
    expect.objectContaining({ type: 'function_call_output', call_id: 'call_harbor' })
  );
  const prices = app.store.db
    .prepare(
      "SELECT role,estimated_usd,estimate_status,raw_usage,json_extract(response,'$.estimatedCost') as est FROM attempts WHERE run_id=? OR job_id=?"
    )
    .all(runId, jobId);
  expect(prices).toHaveLength(3);
  for (const row of prices) expect(row.estimated_usd, JSON.stringify(row)).toBeCloseTo(0.00029, 8);
  expect(server.requests.some((r) => r.url.endsWith('/cancel'))).toBe(false);
  app.store.db
    .prepare(
      "UPDATE attempts SET request=json_remove(request,'$.pricingSnapshot'),estimate_status='unavailable',estimated_usd=NULL WHERE run_id=?"
    )
    .run(runId);
  expect(backfillUnpricedCalls(app.store, main.id, { executionMode: 'batch' }).estimatedCalls).toBe(
    1
  );
  expect(
    app.store.db.prepare('SELECT estimated_usd FROM attempts WHERE run_id=?').get(runId)
      ?.estimated_usd
  ).toBeCloseTo(0.00029, 8);
  const retr = await app.inject({ method: 'POST', url: '/api/sources/' + source + '/retranslate' });
  const cancelId = retr.json().id;
  await waitForBatch(4);
  await app.inject({ method: 'POST', url: '/api/jobs/' + cancelId + '/cancel' });
  await vi.waitFor(() =>
    expect(server.requests.filter((r) => r.url === '/v1/batches/batch_4/cancel')).toHaveLength(1)
  );
  expect(app.store.job(cancelId).status).toBe('cancelled');
  expect(batches).toHaveLength(4);
  expect(inputs).toHaveLength(4);
});
