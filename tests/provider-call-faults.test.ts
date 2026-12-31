import { mkdtempSync, rmSync } from 'node:fs';
import type { ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { resetProviderCooldowns } from '../core/provider-fetch.js';
import type { ModelSnapshot } from '../core/product.js';
import {
  executeProvider,
  INTERNAL_FAULT,
  ProviderContractError,
  type Json,
  type ProviderConnection,
  type ProviderExecutionOptions,
  type ProviderRequest,
  type ProviderResult,
  type WireRecord,
} from '../core/transport.js';
import { releaseAttemptById } from '../server/execution/execution-retention.js';
import { runTranslationJob } from '../server/execution/translation-executor.js';
import { Store } from '../server/store.js';
import { createFixtureChat } from './fixtures/chat.js';
import { loopbackProvider, sse, writeSse } from './fixtures/loopback-provider.js';
import { bridge, bundle, hooks } from './fixtures/translation-job.js';

const closes: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  resetProviderCooldowns();
  vi.restoreAllMocks();
  for (const close of closes.splice(0).reverse()) await close();
});

const DELTAS = ['첫 조각 ', '둘째 조각'];
const FULL_TEXT = DELTAS.join('');
const SECRET_MESSAGE = 'listener failed while holding 비밀 본문';

const request = (): ProviderRequest => ({
  role: 'main',
  modelId: 'synthetic-model',
  stable: { contract: 'Synthetic response', tools: [] },
  generation: { maxOutputTokens: 2048, temperature: null },
  input: { task: 'Answer.', controls: {} },
});

const chatEvent = (delta: Record<string, unknown>, finishReason: string | null) =>
  `data: ${JSON.stringify({
    choices: [{ index: 0, delta, finish_reason: finishReason }],
    ...(finishReason ? { usage: { prompt_tokens: 10, completion_tokens: 10 } } : {}),
  })}\n\n`;

function fixtureHead(response: ServerResponse) {
  response.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const delta of DELTAS) response.write(sse({ type: 'text_delta', delta }));
}

function fixtureStream(response: ServerResponse) {
  fixtureHead(response);
  response.end(sse({ type: 'done', reason: 'stop' }));
}

function chatHead(response: ServerResponse) {
  response.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const delta of DELTAS) response.write(chatEvent({ content: delta }, null));
}

function chatStream(response: ServerResponse) {
  chatHead(response);
  response.write(chatEvent({}, 'stop'));
  response.end('data: [DONE]\n\n');
}

const geminiStreamEvents = (deltas: readonly string[]): Json[] => [
  { event_type: 'step.start', index: 0, step: { type: 'model_output' } },
  ...deltas.map((text) => ({
    event_type: 'step.delta',
    index: 0,
    delta: { type: 'text', text },
  })),
  { event_type: 'step.stop', index: 0 },
  {
    event_type: 'interaction.completed',
    interaction: {
      id: 'int-fault-1',
      status: 'completed',
      usage: { total_input_tokens: 20, total_output_tokens: 4, total_tokens: 24 },
    },
  },
];

type Family = {
  protocol: ProviderConnection['protocol'];
  connection: (provider: { origin: string; endpoint: string }) => ProviderConnection;
  head: (response: ServerResponse) => void | Promise<void>;
  stream: (response: ServerResponse) => void | Promise<void>;
};

const families: Family[] = [
  {
    protocol: 'fixture-sse-v1',
    connection: ({ endpoint }) => ({
      id: 'synthetic',
      protocol: 'fixture-sse-v1',
      endpoint,
      credentialRef: 'SYNTHETIC_API_KEY',
    }),
    head: fixtureHead,
    stream: fixtureStream,
  },
  {
    protocol: 'openai-chat-v1',
    connection: ({ origin }) => ({
      id: 'synthetic',
      protocol: 'openai-chat-v1',
      endpoint: `${origin}/v1`,
      credentialRef: 'SYNTHETIC_API_KEY',
    }),
    head: chatHead,
    stream: chatStream,
  },
  {
    protocol: 'google-gemini-v1',
    connection: ({ origin }) => ({
      id: 'synthetic',
      protocol: 'google-gemini-v1',
      endpoint: `${origin}/v1beta`,
      credentialRef: 'SYNTHETIC_API_KEY',
    }),
    head: (response) => {
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.write(sse({ event_type: 'step.start', index: 0, step: { type: 'model_output' } }));
      response.write(
        sse({ event_type: 'step.delta', index: 0, delta: { type: 'text', text: DELTAS[0] } })
      );
    },
    stream: (response) => writeSse(response, geminiStreamEvents(DELTAS)),
  },
];

const options = (overrides: Partial<ProviderExecutionOptions> = {}): ProviderExecutionOptions => ({
  signal: new AbortController().signal,
  resolveCredential: () => 'synthetic-key',
  ...overrides,
});

async function provider(handler: (response: ServerResponse) => void | Promise<void>) {
  const local = await loopbackProvider((_request, response) => handler(response));
  closes.push(local.close);
  return local;
}

function faultLines() {
  const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  return () =>
    stderr.mock.calls
      .map(([chunk]) => String(chunk))
      .filter((line) => line.startsWith('PROVIDER_CALL_FAULT '));
}

describe.each(families)('$protocol provider call', (family) => {
  test('a throwing progress listener is silenced and reported once while the call returns its full text', async () => {
    const local = await provider((response) => family.stream(response));
    const healthy: string[] = [];
    await executeProvider(
      family.connection(local),
      request(),
      options({ onProgress: (progress) => void healthy.push(progress.text) })
    );
    expect(healthy.length).toBeGreaterThan(1);

    const lines = faultLines();
    const delivered: string[] = [];
    const result = await executeProvider(
      family.connection(local),
      request(),
      options({
        onProgress: (progress) => {
          delivered.push(progress.text);
          throw new Error(SECRET_MESSAGE);
        },
      })
    );

    expect(result).toMatchObject({ status: 'completed', text: FULL_TEXT, error: null });
    expect(delivered).toEqual([healthy[0]]);
    expect(result.faults).toEqual([{ source: 'onProgress', label: expect.any(String) }]);
    const [fault] = result.faults!;
    expect(lines()).toEqual([
      `PROVIDER_CALL_FAULT onProgress main ${family.protocol} ${fault.label}\n`,
    ]);
    expect(fault.label).not.toContain('비밀');
    expect(fault.label).not.toContain('조각');
    expect(local.requests).toHaveLength(2);
  });

  test('a throwing onWire sends no request and surfaces as an internal fault, not a transport failure', async () => {
    const local = await provider((response) => family.stream(response));
    const lines = faultLines();
    const result = await executeProvider(
      family.connection(local),
      request(),
      options({
        onWire: () => {
          throw new Error(SECRET_MESSAGE);
        },
      })
    );

    expect(local.requests).toHaveLength(0);
    expect(result).toMatchObject({ status: 'error', text: '', error: { code: INTERNAL_FAULT } });
    expect(result.error?.code).not.toBe('TRANSPORT_ERROR');
    expect(result.faults).toEqual([{ source: 'onWire', label: expect.any(String) }]);
    expect(lines()).toHaveLength(1);
    expect(lines()[0]).not.toContain('비밀');
  });

  test('a typed onWire veto keeps its own code and is not reported as a fault', async () => {
    const local = await provider((response) => family.stream(response));
    const lines = faultLines();
    const result = await executeProvider(
      family.connection(local),
      request(),
      options({
        onWire: () => {
          throw new ProviderContractError('RECORDING_FAILED');
        },
      })
    );

    expect(local.requests).toHaveLength(0);
    expect(result).toMatchObject({ status: 'error', error: { code: 'RECORDING_FAILED' } });
    expect(result.faults).toBeUndefined();
    expect(lines()).toEqual([]);
  });

  test('an exception from our own code inside the call is an internal fault, not a transport failure', async () => {
    const local = await provider((response) => family.stream(response));
    const lines = faultLines();
    const result = await executeProvider(
      family.connection(local),
      request(),
      options({
        resolveCredential: () => {
          throw new Error(SECRET_MESSAGE);
        },
      })
    );

    expect(local.requests).toHaveLength(0);
    expect(result).toMatchObject({ status: 'error', error: { code: INTERNAL_FAULT } });
    expect(result.faults).toEqual([{ source: 'execution', label: expect.any(String) }]);
    expect(lines()).toHaveLength(1);
  });

  test('a connection dropped mid-stream stays a transport failure and reports no fault', async () => {
    const local = await provider(async (response) => {
      await family.head(response);
      await new Promise<void>((resolve) => setImmediate(resolve));
      response.destroy();
    });
    const lines = faultLines();
    const result = await executeProvider(family.connection(local), request(), options());

    expect(local.requests).toHaveLength(1);
    expect(['TRANSPORT_ERROR', 'UND_ERR_SOCKET']).toContain(result.error?.code);
    expect(result.faults).toBeUndefined();
    expect(lines()).toEqual([]);
  });
});

test.each(families.filter((family) => family.protocol !== 'fixture-sse-v1'))(
  '$protocol cancels a follow-up waiting for Retry-After before recording an attempt',
  async (family) => {
    const local = await provider((response) => {
      response.writeHead(429, { 'retry-after': '10' });
      response.end();
    });
    const connection = family.connection(local);
    const onWire = vi.fn();
    expect((await executeProvider(connection, request(), options({ onWire }))).error?.code).toBe(
      'HTTP_429'
    );
    const controller = new AbortController();
    const second = executeProvider(
      connection,
      request(),
      options({ signal: controller.signal, onWire })
    );
    await new Promise<void>((resolve) => setImmediate(resolve));
    controller.abort();
    expect((await second).status).toBe('cancelled');
    expect(onWire).toHaveBeenCalledTimes(1);
    expect(local.requests).toHaveLength(1);
  }
);

test('a throwing thought listener is silenced and reported once while the call returns its full text', async () => {
  const gemini = families[2];
  const local = await provider((response) =>
    writeSse(response, [
      { event_type: 'step.start', index: 0, step: { type: 'thought' } },
      {
        event_type: 'step.delta',
        index: 0,
        delta: { type: 'thought_summary', content: { type: 'text', text: '생각 하나' } },
      },
      {
        event_type: 'step.delta',
        index: 0,
        delta: { type: 'thought_summary', content: { type: 'text', text: '생각 둘' } },
      },
      { event_type: 'step.stop', index: 0 },
      { event_type: 'step.start', index: 1, step: { type: 'model_output' } },
      ...DELTAS.map((text) => ({
        event_type: 'step.delta',
        index: 1,
        delta: { type: 'text', text },
      })),
      { event_type: 'step.stop', index: 1 },
      {
        event_type: 'interaction.completed',
        interaction: {
          id: 'int-thought-1',
          status: 'completed',
          usage: { total_input_tokens: 20, total_output_tokens: 4, total_tokens: 24 },
        },
      },
    ])
  );
  const lines = faultLines();
  const thoughts: string[] = [];
  const result = await executeProvider(
    gemini.connection(local),
    { ...request(), thoughtSummary: true },
    options({
      onThought: (thought) => {
        thoughts.push(thought);
        throw new Error(SECRET_MESSAGE);
      },
    })
  );

  expect(result).toMatchObject({ status: 'completed', text: FULL_TEXT, error: null });
  expect(thoughts).toEqual(['생각 하나']);
  expect(result.faults).toEqual([{ source: 'onThought', label: expect.any(String) }]);
  expect(lines()).toHaveLength(1);
});

test('an unparseable JSON response body is a response contract failure, not a transport failure', async () => {
  const local = await provider((response) => {
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end('{"status":"completed"');
  });
  const result = await executeProvider(
    {
      id: 'synthetic',
      protocol: 'openai-responses-v1',
      endpoint: `${local.origin}/v1`,
      credentialRef: 'SYNTHETIC_API_KEY',
    },
    request(),
    options()
  );

  expect(result).toMatchObject({ status: 'error', error: { code: 'INVALID_JSON_RESPONSE' } });
  expect(result.faults).toBeUndefined();
});

function translationModel(endpoint: string, credentialRef?: string): ModelSnapshot {
  return {
    id: 'model-a',
    revision: 1,
    title: 'model-a',
    connectionId: 'conn-local',
    modelId: 'model-a',
    maxOutputTokens: 4000,
    temperature: null,
    connection: {
      id: 'conn-local',
      revision: 1,
      title: 'Local OpenAI-compatible',
      protocol: 'openai-chat-v1',
      endpoint,
      enabled: true,
      catalog: [],
      catalogError: null,
      ...(credentialRef ? { credentialRef } : {}),
    },
  };
}

function translationJob(endpoint: string, credentialRef?: string) {
  const seed = bundle('Mira waited quietly beside the pier.');
  seed.snapshot.profile!.models.translation = translationModel(endpoint, credentialRef);
  seed.translationPolicy = {
    judgment: { threshold: 0.9, enabled: false },
    maxRetries: 1,
    maxCalls: 8,
  };
  const harness = hooks(endpoint);
  harness.options.resolveCredential = () => 'test-key';
  return { seed, state: bridge(seed), harness };
}

describe('translation job', () => {
  test.each([429, 504])(
    'records HTTP %i exactly once even with a retry-after header',
    async (status) => {
      const local = await provider((response) => {
        response.writeHead(status, { 'retry-after': '0' });
        response.end();
      });
      const { seed, state, harness } = translationJob(`${local.origin}/v1`);
      const outcome = await runTranslationJob(state.store, seed.job.id, 'owner', harness.options);
      expect(outcome).toMatchObject({
        status: 'failed',
        error: `AUXILIARY_PROVIDER_HTTP_${status}`,
      });
      expect(harness.wire).toHaveLength(1);
      const tokens = status === 429 ? 0 : null;
      expect(harness.finishes).toMatchObject([
        {
          id: 'attempt-1',
          result: {
            error: { code: `HTTP_${status}` },
            usage: { inputTokens: tokens, outputTokens: tokens },
          },
        },
      ]);
      expect(local.requests).toHaveLength(1);
    }
  );

  test('a configured explicit refusal retry records both independent sends', async () => {
    const local = await provider((response) => {
      if (local.requests.length > 1) return chatStream(response);
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.end(chatEvent({ refusal: 'Declined' }, 'stop') + 'data: [DONE]\n\n');
    });
    const { seed, state, harness } = translationJob(`${local.origin}/v1`);
    state.data.translationPolicy!.retryProviderRefusal = true;
    const outcome = await runTranslationJob(state.store, seed.job.id, 'owner', harness.options);
    expect(outcome).toMatchObject({ status: 'completed', result: { text: FULL_TEXT } });
    expect(local.requests).toHaveLength(2);
    expect(harness.wire).toHaveLength(2);
    expect(harness.finishes.map(({ result }) => result.status)).toEqual(['refused', 'completed']);
  });

  test('a throwing stream consumer costs one provider call, keeps the translation, and records the cause', async () => {
    const local = await provider(chatStream);
    const { seed, state, harness } = translationJob(`${local.origin}/v1`);
    const streamed: string[] = [];
    harness.options.openResponseStream = () => ({
      progress: (progress) => {
        streamed.push(progress.text);
        throw new Error('RESPONSE_STREAM_OFFSET_MISMATCH');
      },
      finish: () => {},
    });
    const lines = faultLines();

    const outcome = await runTranslationJob(state.store, seed.job.id, 'owner-1', harness.options);

    expect(local.requests).toHaveLength(1);
    expect(outcome).toMatchObject({ status: 'completed', error: null });
    expect(outcome?.result?.text).toBe(FULL_TEXT);
    expect(streamed).toHaveLength(1);
    expect(harness.finishes).toHaveLength(1);
    expect(harness.finishes[0].result).toMatchObject({
      status: 'completed',
      text: FULL_TEXT,
      faults: [{ source: 'onProgress', label: 'RESPONSE_STREAM_OFFSET_MISMATCH' }],
    });
    expect(lines()).toEqual([
      'PROVIDER_CALL_FAULT onProgress translation openai-chat-v1 RESPONSE_STREAM_OFFSET_MISMATCH\n',
    ]);
  });

  test('an internal fault inside the provider call is not retried as a transient transport failure', async () => {
    const local = await provider(chatStream);
    const { seed, state, harness } = translationJob(`${local.origin}/v1`, 'SYNTHETIC_API_KEY');
    let resolutions = 0;
    harness.options.resolveCredential = () => {
      resolutions++;
      throw new Error(SECRET_MESSAGE);
    };
    faultLines();

    const outcome = await runTranslationJob(state.store, seed.job.id, 'owner-1', harness.options);

    expect(resolutions).toBe(1);
    expect(local.requests).toHaveLength(0);
    expect(outcome).toMatchObject({ status: 'failed', error: 'AUXILIARY_EXECUTION_FAILED' });
  });

  test('preserves partial text on EOF and never restarts a disconnected stream automatically', async () => {
    let mode: 'partial-eof' | 'empty-eof' = 'partial-eof';
    let calls = 0;
    const local = await provider((res) => {
      calls++;
      if (mode === 'partial-eof') {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(chatEvent({ content: '부분 번역' }, null));
        res.end();
        return;
      }
      if (calls === 1) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.end();
        return;
      }
      chatStream(res);
    });

    const partial = translationJob(`${local.origin}/v1`);
    const partialOutcome = await runTranslationJob(
      partial.state.store,
      partial.seed.job.id,
      'owner-partial',
      partial.harness.options
    );
    expect(partialOutcome).toMatchObject({
      status: 'failed',
      error: 'AUXILIARY_PROVIDER_PARTIAL',
      result: { partial: true, partialText: '부분 번역' },
    });
    expect(calls).toBe(1);

    mode = 'empty-eof';
    calls = 0;
    const empty = translationJob(`${local.origin}/v1`);
    const emptyOutcome = await runTranslationJob(
      empty.state.store,
      empty.seed.job.id,
      'owner-empty',
      empty.harness.options
    );
    expect(emptyOutcome).toMatchObject({
      status: 'failed',
      error: 'AUXILIARY_PROVIDER_UNEXPECTED_EOF',
    });
    expect(calls).toBe(1);
    expect(empty.harness.wire).toHaveLength(1);
    expect(empty.harness.finishes).toMatchObject([
      { id: 'attempt-1', result: { status: 'error' } },
    ]);
  });
});

test('faults are stored with the attempt as execution diagnostics and survive body retention', () => {
  const directory = mkdtempSync(join(tmpdir(), 'uimori-call-faults-'));
  const store = new Store(join(directory, 'app.sqlite'));
  closes.push(() => {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const chat = createFixtureChat(store, 'Call faults');
  const wire: WireRecord = {
    connectionId: 'synthetic',
    protocol: 'openai-chat-v1',
    role: 'translation',
    modelId: 'synthetic-model',
    method: 'POST',
    url: 'https://example.invalid/v1/chat/completions',
    headers: {},
    body: { prompt: 'synthetic' },
    bodySha256: 'body',
    stablePrefixSha256: 'prefix',
  };
  const result: ProviderResult = {
    status: 'completed',
    text: FULL_TEXT,
    toolCalls: [],
    refusal: null,
    error: null,
    usage: { inputTokens: 10, outputTokens: 10, costUsd: null, raw: null, priceRevision: null },
    opaqueState: null,
    faults: [{ source: 'onProgress', label: 'RESPONSE_STREAM_OFFSET_MISMATCH' }],
  };
  const stored = (id: string) =>
    JSON.parse(
      String(store.db.prepare('SELECT response FROM attempts WHERE id=?').get(id)!.response)
    );

  const id = store.attempts.start(chat.id, null, null, wire);
  store.attempts.finish(id, result);

  expect(stored(id)).not.toHaveProperty('faults');
  expect(stored(id).executionDiagnostic.faults).toEqual(result.faults);
  expect(
    store.db
      .prepare(
        "SELECT id FROM attempts WHERE json_extract(response,'$.executionDiagnostic.faults[0].source')='onProgress'"
      )
      .all()
  ).toEqual([{ id }]);

  releaseAttemptById(store.db, id);

  expect(stored(id).detailsOmitted).toBe(true);
  expect(stored(id).executionDiagnostic.faults).toEqual(result.faults);
});
