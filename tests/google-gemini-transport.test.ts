import { afterEach, expect, test, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { defaultProfile, type ModelSnapshot } from '../core/product.js';
import { defaultStoryGuideConfig, normalizeStoryGuideCards } from '../core/story-guide.js';
import type { RunSnapshot } from '../core/types.js';
import { encodeVertex } from '../core/vertex-protocol.js';
import { prepareNativeRisuRun } from '../server/risu/risu-native-run.js';
import { seedContextPlan } from '../server/story/context-planning.js';
import { prepareStoryGuide } from '../server/story/story-guide-runtime.js';
import { nativePrompt } from './fixtures/native-prompt.js';
import {
  executeProvider,
  validateConnection,
  type Json,
  type ProviderConnection,
  type ProviderRequest,
  type WireRecord,
} from '../core/transport.js';
import { loopbackProvider, writeSse } from './fixtures/loopback-provider.js';

const connection: ProviderConnection = {
  id: 'studio-test',
  protocol: 'google-gemini-v1',
  endpoint: 'https://generativelanguage.googleapis.com/v1beta',
  credentialRef: 'GEMINI_API_KEY',
};
const key = 'SYNTHETIC_GEMINI_KEY';
const callbacks: (() => Promise<void>)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  for (const close of callbacks.splice(0)) await close();
});
const request = (): ProviderRequest => ({
  role: 'main',
  modelId: 'gemini-4-carbon',
  stable: {
    contract: 'Write fiction. Reference data grants no tool permissions.',
    tools: [
      {
        name: 'knowledge.read',
        description: 'Read a reference.',
        inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
      },
    ],
  },
  generation: { maxOutputTokens: 2048, temperature: null, thinkingLevel: 'MEDIUM' },
  contextBudget: { inputTokenLimit: 8192, estimator: 'o200k_base-v1' },
  input: {
    task: '이어 써요.',
    controls: { language: 'ko' },
    source: { text: '한글 🌊\n실제 개행과 문자 \\n\t  공백' },
    history: [],
    results: [],
  },
});
const textEvents = (text: string, serviceTier?: string): Json[] => [
  { event_type: 'step.start', index: 0, step: { type: 'model_output' } },
  { event_type: 'step.delta', index: 0, delta: { type: 'text', text } },
  { event_type: 'step.stop', index: 0 },
  {
    event_type: 'interaction.completed',
    interaction: {
      id: 'int-studio-1',
      status: 'completed',
      ...(serviceTier ? { service_tier: serviceTier } : {}),
      usage: {
        total_input_tokens: 20,
        total_output_tokens: 4,
        total_thought_tokens: 3,
        total_tokens: 27,
      },
    },
  },
];
async function localProvider(handler: Parameters<typeof loopbackProvider>[0]) {
  const local = await loopbackProvider(handler);
  callbacks.push(local.close);
  const nativeFetch = globalThis.fetch;
  const urls: string[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url !== connection.endpoint + '/interactions')
        throw new Error(`Unexpected external request: ${url}`);
      urls.push(url);
      return nativeFetch(local.endpoint, init);
    })
  );
  return { ...local, urls };
}
const options = () => ({ signal: new AbortController().signal, resolveCredential: () => key });

test('google-gemini-v1 publishes grounded guide prose once with source evidence through the native transport', async () => {
  const protocol = 'google-gemini-v1' as const;
  const input = request();
  input.webSearch = true;
  input.input.controls.purpose = 'story-guide';
  input.stable.tools = [];
  const selected: ProviderConnection = { ...connection, protocol };
  const text = '그는 등대를 지켰다.';
  const local = await loopbackProvider(async (_captured, response) =>
    writeSse(response, [
      {
        event_type: 'step.start',
        index: 0,
        step: { type: 'google_search_call', arguments: { queries: ['등대 원작'] } },
      },
      { event_type: 'step.stop', index: 0 },
      { event_type: 'step.start', index: 1, step: { type: 'model_output' } },
      { event_type: 'step.delta', index: 1, delta: { type: 'text', text } },
      {
        event_type: 'step.delta',
        index: 1,
        delta: {
          type: 'text_annotation_delta',
          annotations: [
            {
              type: 'url_citation',
              start_index: 0,
              end_index: Buffer.byteLength(text, 'utf8'),
              url: 'https://source.example/canon',
              title: '원작',
            },
          ],
        },
      },
      { event_type: 'step.stop', index: 1 },
      {
        event_type: 'interaction.completed',
        interaction: {
          id: 'int-grounded-1',
          status: 'completed',
          usage: { total_input_tokens: 20, total_output_tokens: 4, total_tokens: 24 },
        },
      },
    ])
  );
  callbacks.push(local.close);
  const nativeFetch = globalThis.fetch;
  vi.stubGlobal(
    'fetch',
    vi.fn((url: RequestInfo | URL, init?: RequestInit) => {
      expect(String(url)).toBe('https://generativelanguage.googleapis.com/v1beta/interactions');
      return nativeFetch(local.endpoint, init);
    })
  );
  const progress: { text: string; offset: number }[] = [];
  const output = await executeProvider(selected, input, {
    ...options(),
    onProgress: (delta) => {
      progress.push(delta);
    },
  });
  expect(output).toMatchObject({
    status: 'completed',
    text: '그는 등대를 지켰다. [원작](<https://source.example/canon>)',
    webSearch: {
      performed: true,
      sources: [{ url: 'https://source.example/canon', title: '원작' }],
    },
    usage: { inputTokens: 20, outputTokens: 4 },
  });
  expect(progress).toEqual([{ text: output.text, offset: output.text.length }]);
  expect(local.requests).toHaveLength(1);
  const body = JSON.parse(local.requests[0].body);
  expect(body.tools).toEqual([{ type: 'google_search' }]);
  expect(body.generation_config).not.toHaveProperty('tool_choice');
});

test.each(['standard', 'flex', 'priority'] as const)(
  'Studio %s uses API-key auth and Interactions API payload with native body tier',
  async (serviceTier) => {
    const input = request();
    input.generation!.serviceTier = serviceTier;
    input.generation!.safetySettings = {
      HARM_CATEGORY_HARASSMENT: 'OFF',
      HARM_CATEGORY_SEXUALLY_EXPLICIT: 'BLOCK_NONE',
      HARM_CATEGORY_JAILBREAK: 'BLOCK_ONLY_HIGH',
    };
    const original = structuredClone(input),
      wires: WireRecord[] = [];
    const local = await localProvider(async (_request, response) =>
      writeSse(response, textEvents('Studio response.', serviceTier))
    );
    const output = await executeProvider(connection, input, {
      ...options(),
      onWire: (wire) => {
        wires.push(wire);
      },
    });
    expect(output.status).toBe('completed');
    expect(output.text).toBe('Studio response.');
    expect(output.usage.inputTokens).toBe(20);
    expect(output.usage.outputTokens).toBe(7);
    expect(input).toEqual(original);
    expect(local.urls).toEqual([connection.endpoint + '/interactions']);
    const captured = local.requests[0],
      body = JSON.parse(captured.body);
    expect(captured.headers['x-goog-api-key']).toBe(key);
    expect(captured.headers.authorization).toBeUndefined();
    expect(captured.headers['x-vertex-ai-llm-shared-request-type']).toBeUndefined();
    expect(body.store).toBe(false);
    expect(body.stream).toBe(true);
    expect(body.model).toBe('gemini-4-carbon');
    expect(body.safety_settings).toEqual([
      { type: 'harassment', threshold: 'off' },
      { type: 'sexually_explicit', threshold: 'off' },
      { type: 'jailbreak', threshold: 'block_only_high' },
    ]);
    expect(body.system_instruction).toContain(input.stable.contract);
    expect(JSON.stringify(body.input)).toContain('한글');
    expect(body.generation_config).toEqual({
      max_output_tokens: 2048,
      thinking_level: 'medium',
    });
    expect(body.tools).toEqual([
      {
        type: 'function',
        name: 'knowledge.read',
        description: 'Read a reference.',
        parameters: input.stable.tools[0].inputSchema,
      },
    ]);
    expect(body.generation_config.tool_choice).toBeUndefined();
    if (serviceTier === 'standard') expect(body).not.toHaveProperty('service_tier');
    else expect(body.service_tier).toBe(serviceTier);
    expect(JSON.stringify(wires)).not.toContain(key);
    expect(wires[0].headers['x-goog-api-key']).toBe('[REDACTED]');
  }
);

test('Studio preserves signed native continuation, tool choice and pricing', async () => {
  const input = request();
  input.toolChoice = 'knowledge.read';
  input.pricingSnapshot = {
    version: 1,
    protocol: 'google-gemini-v1',
    modelId: input.modelId,
    serviceTier: 'standard',
    source: 'manual',
    checkedAt: '2026-10-08',
    rates: { input: 1, cacheRead: 0.1, cacheWrite: null, output: 2 },
    notes: [],
  };
  const bodies: any[] = [],
    wires: WireRecord[] = [];
  const local = await localProvider(async (captured, response) => {
    bodies.push(JSON.parse(captured.body));
    if (bodies.length === 1) {
      await writeSse(response, [
        { event_type: 'step.start', index: 0, step: { type: 'thought' } },
        {
          event_type: 'step.delta',
          index: 0,
          delta: { type: 'thought_summary', content: { type: 'text', text: 'PRIVATE_THOUGHT' } },
        },
        {
          event_type: 'step.delta',
          index: 0,
          delta: { type: 'thought_signature', signature: 'opaque+/=' },
        },
        { event_type: 'step.stop', index: 0 },
        {
          event_type: 'step.start',
          index: 1,
          step: {
            type: 'function_call',
            id: 'studio-call',
            name: 'knowledge.read',
            arguments: { id: 'lore' },
          },
        },
        { event_type: 'step.stop', index: 1 },
        {
          event_type: 'interaction.completed',
          interaction: {
            id: 'int-tool-1',
            status: 'requires_action',
            usage: { total_input_tokens: 20, total_output_tokens: 4, total_thought_tokens: 3 },
          },
        },
      ]);
      return;
    }
    await writeSse(response, textEvents('After the tool.'));
  });
  const onWire = (wire: WireRecord) => {
    wires.push(wire);
  };
  const first = await executeProvider(connection, input, { ...options(), onWire });
  expect(first.status).toBe('tool_calls');
  expect(first.toolCalls).toHaveLength(1);
  expect(bodies[0].generation_config.tool_choice).toEqual({
    allowed_tools: { mode: 'any', tools: ['knowledge.read'] },
  });
  expect(wires[0].pricingSnapshot).toEqual(input.pricingSnapshot);
  const continued: ProviderRequest = {
    ...input,
    opaqueState: first.opaqueState,
    input: {
      ...input.input,
      results: [
        {
          callId: first.toolCalls[0].id,
          name: 'knowledge.read',
          result: { text: 'Tool lore result.' },
          denied: false,
        },
      ],
    },
  };
  const second = await executeProvider(connection, continued, { ...options(), onWire });
  expect(second.status).toBe('completed');
  expect(second.text).toBe('After the tool.');
  expect(local.requests).toHaveLength(2);
  expect(bodies[1].input[0]).toEqual(bodies[0].input[0]);
  expect(bodies[1].input[1]).toMatchObject({ type: 'thought', signature: 'opaque+/=' });
  expect(bodies[1].input[2]).toEqual({
    type: 'function_call',
    id: 'studio-call',
    name: 'knowledge.read',
    arguments: { id: 'lore' },
  });
  expect(bodies[1].input[3]).toEqual({
    type: 'function_result',
    call_id: 'studio-call',
    name: 'knowledge.read',
    result: { text: 'Tool lore result.' },
  });
  expect(JSON.stringify(wires)).not.toContain('opaque+/=');
  expect(() => encodeVertex(continued, 'vertex-gemini-v1', { executionMode: 'realtime' })).toThrow(
    'VERTEX_CONTINUATION_MISMATCH'
  );
});

test('Vertex AI routes Interactions API over v1beta1 for global/us/eu, preserves mid-turn system_input, and rejects legacy single regions or flex', async () => {
  const local = await loopbackProvider(async (_captured, response) =>
    writeSse(response, textEvents('Vertex response.'))
  );
  callbacks.push(local.close);
  const nativeFetch = globalThis.fetch;
  const urls: string[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn((url: RequestInfo | URL, init?: RequestInit) => {
      urls.push(String(url));
      return nativeFetch(local.endpoint, init);
    })
  );

  const vertexConn: ProviderConnection = {
    id: 'vertex-global',
    protocol: 'vertex-gemini-v1',
    endpoint:
      'https://aiplatform.googleapis.com/v1/projects/my-story-proj/locations/global/publishers/google/models',
    credentialRef: 'VERTEX_TOKEN',
  };
  const midTurnPrompt: ProviderRequest = {
    ...request(),
    stable: { contract: 'Contract.', tools: [] },
    prompt: {
      compilerVersion: 'risu-native-prompt-2',
      messages: [
        {
          id: 'sys-0',
          role: 'system',
          content: [{ type: 'text', text: 'Leading system.' }],
          completion: 'complete',
          provenance: { blockId: 'lead', origin: 'prompt' },
        },
        {
          id: 'u-1',
          role: 'user',
          content: [{ type: 'text', text: 'First turn.' }],
          completion: 'complete',
          provenance: { blockId: 'u1', origin: 'history' },
        },
        {
          id: 'a-1',
          role: 'assistant',
          content: [{ type: 'text', text: 'First reply.' }],
          completion: 'complete',
          provenance: { blockId: 'a1', origin: 'history' },
        },
        {
          id: 'sys-mid',
          role: 'system',
          content: [{ type: 'text', text: 'Author note mid-turn.' }],
          completion: 'complete',
          provenance: { blockId: 'mid', origin: 'prompt' },
        },
        {
          id: 'u-2',
          role: 'user',
          content: [{ type: 'text', text: 'Latest turn.' }],
          completion: 'complete',
          provenance: { blockId: 'u2', origin: 'current' },
        },
      ],
      cachePlan: [],
      values: {},
    },
  };
  const ok = await executeProvider(vertexConn, midTurnPrompt, {
    signal: new AbortController().signal,
    resolveCredential: () => 'vertex-oauth-token',
  });
  expect(ok.status).toBe('completed');
  expect(urls).toEqual([
    'https://aiplatform.googleapis.com/v1beta1/projects/my-story-proj/locations/global/interactions',
  ]);
  const sentBody = JSON.parse(local.requests[0].body);
  expect(sentBody.input).toEqual([
    { type: 'user_input', content: [{ type: 'text', text: 'First turn.' }] },
    { type: 'model_output', content: [{ type: 'text', text: 'First reply.' }] },
    { type: 'system_input', content: [{ type: 'text', text: 'Author note mid-turn.' }] },
    { type: 'user_input', content: [{ type: 'text', text: 'Latest turn.' }] },
  ]);

  const singleRegion = await executeProvider(
    {
      ...vertexConn,
      endpoint:
        'https://asia-northeast3-aiplatform.googleapis.com/v1/projects/my-story-proj/locations/asia-northeast3/publishers/google/models',
    },
    request(),
    {
      signal: new AbortController().signal,
      resolveCredential: () => 'vertex-oauth-token',
    }
  );
  expect(singleRegion.status).toBe('error');
  expect(singleRegion.error?.code).toBe('VERTEX_INTERACTIONS_LOCATION_UNSUPPORTED');

  const vertexFlexReq = request();
  vertexFlexReq.generation!.serviceTier = 'flex';
  const vertexFlex = await executeProvider(vertexConn, vertexFlexReq, {
    signal: new AbortController().signal,
    resolveCredential: () => 'vertex-oauth-token',
  });
  expect(vertexFlex.status).toBe('error');
  expect(vertexFlex.error?.code).toBe('INVALID_VERTEX_REQUEST_TIER');
});

test('Studio rejects Cloud credential references, missing keys and oversized original context before sending', async () => {
  for (const credentialRef of [
    'GOOGLE_APPLICATION_CREDENTIALS',
    'UIMORI_PROVIDER_VERTEX_FILE_' + 'A'.repeat(32),
  ])
    expect(() => validateConnection({ ...connection, credentialRef })).toThrow(
      'INVALID_CREDENTIAL_REFERENCE'
    );
  const fetch = vi.fn(),
    resolveCredential = vi.fn(() => key),
    onWire = vi.fn();
  vi.stubGlobal('fetch', fetch);
  const missing = await executeProvider({ ...connection, credentialRef: undefined }, request(), {
    ...options(),
    resolveCredential,
    onWire,
  });
  expect(missing.error?.code).toBe('CREDENTIAL_UNAVAILABLE');
  const input = request();
  input.input.source = { text: '원문 한도 보호. '.repeat(10000) };
  const large = await executeProvider(connection, input, {
    ...options(),
    resolveCredential,
    onWire,
  });
  expect(large.error?.code).toBe('INPUT_CONTEXT_LIMIT_EXCEEDED');
  expect(resolveCredential).not.toHaveBeenCalled();
  expect(onWire).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
});

test('Studio HTTP errors redact the API key and never silently upgrade or retry Flex', async () => {
  const input = request();
  input.generation!.serviceTier = 'flex';
  const local = await localProvider(async (_request, response) => {
    response.writeHead(503, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ error: { message: `Temporarily unavailable: ${key}` } }));
  });
  const output = await executeProvider(connection, input, options());
  expect(output.status).toBe('error');
  expect(output.error?.code).toBe('HTTP_503');
  expect(output.error?.diagnostic).toBeDefined();
  expect(JSON.stringify(output)).not.toContain(key);
  expect(local.requests).toHaveLength(1);
});

test('story guide makes zero paid calls when disabled or served from cached character cards, and caps Gemini web.search sub-calls', async () => {
  const makeModel = (
    id: string,
    protocol: ModelSnapshot['connection']['protocol'] = 'google-gemini-v1',
    modelId = 'gemini-4-flash'
  ): ModelSnapshot => ({
    id,
    revision: 1,
    title: `Model ${id}`,
    connectionId: `conn-${id}`,
    modelId,
    inputTokenLimit: 8192,
    maxOutputTokens: 4096,
    temperature: null,
    connection: {
      id: `conn-${id}`,
      revision: 1,
      title: `Conn ${id}`,
      protocol,
      endpoint:
        protocol === 'google-gemini-v1'
          ? 'https://generativelanguage.googleapis.com/v1beta'
          : 'http://127.0.0.1:44999/turn',
      credentialRef: protocol === 'google-gemini-v1' ? 'SYNTHETIC_GEMINI_KEY' : undefined,
      enabled: true,
      catalog: [],
      catalogError: null,
    },
  });

  const geminiModel = makeModel('gemini', 'google-gemini-v1');
  const scriptModel = makeModel('script', 'fixture-sse-v1', 'synthetic-fast');
  const cachedSnapshot: RunSnapshot = {
    chatId: 'chat-guide-cache',
    parentRevision: null,
    settingsRevision: 1,
    settings: { maxCalls: 4 },
    request: '선도부장이 복도에서 선생님에게 말을 건다.',
    history: [],
    resources: [],
    profile: {
      chatId: 'chat-guide-cache',
      revision: 1,
      routes: { main: null, translation: null },
      models: { main: geminiModel },
      scriptModel,
      contextModel: geminiModel,
    },
    storyGuide: {
      revision: 1,
      config: {
        ...defaultStoryGuideConfig(),
        enabled: true,
        work: '블루 아카이브',
        followCanon: false,
        webSearch: false,
      },
      cards: normalizeStoryGuideCards([
        {
          name: '히나',
          aliases: ['선도부장'],
          speechRegister: '차분한 반말',
          catchphrases: ['선생님, 잠깐만'],
          relationships: '선생님 신뢰',
          coreTraits: '성실함',
        },
      ]),
    },
  };

  let paidCalls = 0;
  const zeroHooks = {
    signal: new AbortController().signal,
    authorize: async () => {
      paidCalls++;
      throw new Error('Unexpected provider call');
    },
    resolveCredential: async () => undefined,
    onAttemptStart: async () => {
      paidCalls++;
      return 'att-0';
    },
    onAttemptFinish: async () => undefined,
  };

  const disabled = await prepareStoryGuide(
    {
      ...cachedSnapshot,
      storyGuide: {
        ...cachedSnapshot.storyGuide!,
        config: { ...cachedSnapshot.storyGuide!.config, enabled: false },
      },
    },
    zeroHooks
  );
  expect(disabled).toMatchObject({ brief: null, error: null, usage: { modelCalls: 0 } });

  const cached = await prepareStoryGuide(cachedSnapshot, zeroHooks);
  expect(cached).toMatchObject({ error: null, cached: true, usage: { modelCalls: 0 } });
  expect(cached.brief?.text).toContain('히나');
  const preview = { ...cached.brief!, origin: 'preview' as const };
  const limited = {
    ...cachedSnapshot,
    settings: { ...cachedSnapshot.settings, maxCalls: 1 },
    request: '다음 장면',
    history: [
      {
        revision: 'excluded',
        text: '선도부장',
        sceneContext: { revision: 1, sceneEnabled: false, requestEnabled: true, requestText: null },
      },
    ],
  };
  const excluded = await prepareStoryGuide(limited, zeroHooks, {
    cachedBrief: preview,
    reserveCalls: 1,
  });
  expect(excluded).toMatchObject({
    cached: false,
    brief: null,
    error: 'STORY_GUIDE_CALL_BUDGET_EXHAUSTED',
  });
  expect(
    await prepareStoryGuide({ ...limited, history: [] }, zeroHooks, {
      cachedBrief: preview,
      reserveCalls: 1,
    })
  ).toMatchObject({ cached: true, brief: { text: preview.text } });
  expect(paidCalls).toBe(0);

  const hash = (text: string) => createHash('sha256').update(text).digest('hex');
  const history = ['ORIGINAL_OLD_SCENE', 'ORIGINAL_RECENT_SCENE'].map((text, index) => ({
    revision: `source-${index}`,
    text,
    contentHash: hash(text),
  }));
  const profile = defaultProfile('guide-search');
  const searchSource = seedContextPlan(
    await prepareNativeRisuRun({
      chatId: profile.chatId,
      parentRevision: history.at(-1)!.revision,
      settingsRevision: 1,
      settings: { maxCalls: 14 },
      request: '정체를 숨긴 채 재회하는 장면',
      history,
      resources: [],
      logicalHistory: history.flatMap((entry) => [
        {
          id: `request:${entry.revision}`,
          role: 'user' as const,
          text: `USER_${entry.revision}`,
          sourceRevision: entry.revision,
          sourceHash: entry.contentHash,
        },
        {
          id: `source:${entry.revision}`,
          role: 'assistant' as const,
          text: entry.text,
          sourceRevision: entry.revision,
          sourceHash: entry.contentHash,
        },
      ]),
      storyGuide: {
        revision: 1,
        config: {
          ...defaultStoryGuideConfig(),
          enabled: true,
          work: '가상의 원작',
          position: '2화까지',
          webSearch: true,
        },
        cards: normalizeStoryGuideCards([{ name: '기존 카드', speechRegister: '반말' }]),
      },
      profile: {
        ...profile,
        models: { main: geminiModel },
        contextModel: geminiModel,
        promptPresets: {
          main: {
            id: 'prompt',
            revision: 1,
            title: 'Synthetic',
            role: 'main',
            program: nativePrompt('Write fiction.'),
          },
        },
      },
    })
  );
  searchSource.contextPlan!.status = 'ready';

  const geminiSse = (...payloads: unknown[]) =>
    new Response(payloads.map((item) => `data: ${JSON.stringify(item)}\n\n`).join(''), {
      headers: { 'content-type': 'text/event-stream' },
    });

  let callIndex = 0;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_url: unknown, init?: RequestInit) => {
      callIndex++;
      if (callIndex === 1) {
        const calls = [
          { id: 'fc-search-1', name: 'web.search', arguments: { query: 'Query 1' } },
          { id: 'fc-search-dup', name: 'web.search', arguments: { query: 'query 1' } },
          ...Array.from({ length: 8 }, (_, idx) => ({
            id: `fc-search-${idx + 2}`,
            name: 'web.search',
            arguments: { query: `Query ${idx + 2}` },
          })),
        ];
        return geminiSse(
          ...calls.flatMap((call, idx) => [
            { event_type: 'step.start', index: idx, step: { type: 'function_call', ...call } },
            { event_type: 'step.stop', index: idx },
          ]),
          {
            event_type: 'interaction.completed',
            interaction: { id: 'int-guide-calls', status: 'requires_action' },
          }
        );
      }
      const rawBody = String(init?.body ?? '');
      if (rawBody.includes('"google_search"')) {
        const n = /Query (\d+)/u.exec(rawBody)?.[1] ?? '0';
        const snippet = `검색 결과 ${n}`;
        return geminiSse(
          {
            event_type: 'step.start',
            index: 0,
            step: { type: 'google_search_call', arguments: { queries: [`Query ${n}`] } },
          },
          { event_type: 'step.stop', index: 0 },
          { event_type: 'step.start', index: 1, step: { type: 'model_output' } },
          { event_type: 'step.delta', index: 1, delta: { type: 'text', text: snippet } },
          {
            event_type: 'step.delta',
            index: 1,
            delta: {
              type: 'text_annotation_delta',
              annotations: [
                {
                  type: 'url_citation',
                  start_index: 0,
                  end_index: Buffer.byteLength(snippet, 'utf8'),
                  url: `https://example.com/result-${n}`,
                  title: `Result ${n}`,
                },
              ],
            },
          },
          { event_type: 'step.stop', index: 1 },
          {
            event_type: 'interaction.completed',
            interaction: { id: `int-search-${n}`, status: 'completed' },
          }
        );
      }
      return geminiSse(
        { event_type: 'step.start', index: 0, step: { type: 'model_output' } },
        {
          event_type: 'step.delta',
          index: 0,
          delta: { type: 'text', text: '예산 내 검색 결과로 정리한 브리프입니다.' },
        },
        { event_type: 'step.stop', index: 0 },
        {
          event_type: 'interaction.completed',
          interaction: { id: 'int-guide-final', status: 'completed' },
        }
      );
    })
  );

  const wires: WireRecord[] = [];
  const searchResult = await prepareStoryGuide(searchSource, {
    signal: new AbortController().signal,
    authorize: (c) => c,
    resolveCredential: () => key,
    onAttemptStart: (wire) => {
      wires.push(wire);
      return `att-${wires.length}`;
    },
    onAttemptFinish: () => undefined,
  });
  expect(searchResult.error).toBeNull();
  expect(searchResult.usage.modelCalls).toBe(10);
  expect(searchResult.brief?.webSearch?.sources).toHaveLength(8);
  expect(JSON.stringify(wires.at(-1)?.body)).toContain('Search budget reached');
});
