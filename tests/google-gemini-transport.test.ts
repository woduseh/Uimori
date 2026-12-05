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
const resultEvent = (parts: Json[]) => ({
  candidates: [{ index: 0, content: { role: 'model', parts }, finishReason: 'STOP' }],
  usageMetadata: {
    promptTokenCount: 20,
    candidatesTokenCount: 4,
    thoughtsTokenCount: 3,
    totalTokenCount: 27,
  },
});
async function localProvider(handler: Parameters<typeof loopbackProvider>[0]) {
  const local = await loopbackProvider(handler);
  callbacks.push(local.close);
  const nativeFetch = globalThis.fetch;
  const urls: string[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (!url.startsWith(connection.endpoint + '/models/'))
        throw new Error('Unexpected external request');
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
  const local = await loopbackProvider(async (_captured, response) =>
    writeSse(response, [
      { candidates: [{ content: { parts: [{ text: '그는 등대를 지켰다.' }] } }] },
      {
        candidates: [
          {
            finishReason: 'STOP',
            groundingMetadata: {
              webSearchQueries: ['등대 원작'],
              groundingChunks: [{ web: { uri: 'https://source.example/canon', title: '원작' } }],
              groundingSupports: [
                { segment: { text: '그는 등대를 지켰다.' }, groundingChunkIndices: [0] },
              ],
            },
          },
        ],
        usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 4, totalTokenCount: 24 },
      },
    ])
  );
  callbacks.push(local.close);
  const nativeFetch = globalThis.fetch;
  vi.stubGlobal(
    'fetch',
    vi.fn((url: RequestInfo | URL, init?: RequestInit) => {
      expect(String(url)).toMatch(/^https:\/\/generativelanguage\.googleapis\.com\//u);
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
  expect(body.tools).toEqual([{ googleSearch: {} }]);
  expect(body).not.toHaveProperty('toolConfig');
});

test.each(['standard', 'flex'])(
  'Studio %s uses API-key auth and its native body tier, ignoring Cloud overrides',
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
      writeSse(response, [resultEvent([{ text: 'Studio response.' }])])
    );
    const output = await executeProvider(connection, input, {
      ...options(),
      vertexRequestTier: 'flex',
      onWire: (wire) => {
        wires.push(wire);
      },
    });
    expect(output.status).toBe('completed');
    expect(output.text).toBe('Studio response.');
    expect(output.usage.inputTokens).toBe(20);
    expect(output.usage.outputTokens).toBe(7);
    expect(input).toEqual(original);
    expect(local.urls).toEqual([
      connection.endpoint + '/models/gemini-4-carbon:streamGenerateContent?alt=sse',
    ]);
    const captured = local.requests[0],
      body = JSON.parse(captured.body);
    expect(captured.headers['x-goog-api-key']).toBe(key);
    expect(captured.headers.authorization).toBeUndefined();
    expect(captured.headers['x-vertex-ai-llm-shared-request-type']).toBeUndefined();
    expect(body.safetySettings).toEqual([
      { category: 'HARM_CATEGORY_HARASSMENT', threshold: 'OFF' },
      { category: 'HARM_CATEGORY_SEXUALLY_EXPLICIT', threshold: 'BLOCK_NONE' },
      { category: 'HARM_CATEGORY_JAILBREAK', threshold: 'BLOCK_ONLY_HIGH' },
    ]);
    expect(body.systemInstruction.parts[0].text).toBe(input.stable.contract);
    expect(JSON.stringify(body.contents)).toContain('한글');
    expect(body.generationConfig.thinkingConfig).toEqual({ thinkingLevel: 'MEDIUM' });
    expect(body.tools[0].functionDeclarations[0].parametersJsonSchema).toEqual(
      input.stable.tools[0].inputSchema
    );
    expect(body.toolConfig).toBeUndefined();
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
  const signed: Json[] = [
    { thought: true, text: 'PRIVATE_THOUGHT' },
    {
      functionCall: { id: 'studio-call', name: 'knowledge.read', args: { id: 'lore' } },
      thoughtSignature: 'opaque+/=',
    },
  ];
  const bodies: any[] = [],
    wires: WireRecord[] = [];
  const local = await localProvider(async (captured, response) => {
    bodies.push(JSON.parse(captured.body));
    await writeSse(response, [
      resultEvent(bodies.length === 1 ? signed : [{ text: 'After the tool.' }]),
    ]);
  });
  const onWire = (wire: WireRecord) => {
    wires.push(wire);
  };
  const first = await executeProvider(connection, input, { ...options(), onWire });
  expect(first.status).toBe('tool_calls');
  expect(first.toolCalls).toHaveLength(1);
  expect(bodies[0].toolConfig.functionCallingConfig).toEqual({
    mode: 'ANY',
    allowedFunctionNames: ['knowledge.read'],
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
  expect(bodies[1].contents[0]).toEqual(bodies[0].contents[0]);
  expect(bodies[1].contents[1].parts).toEqual(signed);
  expect(bodies[1].contents[2].parts[0].functionResponse).toEqual({
    id: 'studio-call',
    name: 'knowledge.read',
    response: { text: 'Tool lore result.' },
  });
  expect(JSON.stringify(wires)).not.toContain('opaque+/=');
  expect(() => encodeVertex(continued)).toThrow('VERTEX_CONTINUATION_MISMATCH');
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
      image: false,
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
        return geminiSse({
          candidates: [
            {
              content: {
                role: 'model',
                parts: [
                  {
                    functionCall: {
                      id: 'fc-search-1',
                      name: 'web.search',
                      args: { query: 'Query 1' },
                    },
                  },
                  {
                    functionCall: {
                      id: 'fc-search-dup',
                      name: 'web.search',
                      args: { query: 'query 1' },
                    },
                  },
                  ...Array.from({ length: 8 }, (_, idx) => ({
                    functionCall: {
                      id: `fc-search-${idx + 2}`,
                      name: 'web.search',
                      args: { query: `Query ${idx + 2}` },
                    },
                  })),
                ],
              },
              finishReason: 'STOP',
            },
          ],
        });
      }
      const rawBody = String(init?.body ?? '');
      if (rawBody.includes('"googleSearch"')) {
        const n = /Query (\d+)/u.exec(rawBody)?.[1] ?? '0';
        return geminiSse({
          candidates: [
            {
              content: { role: 'model', parts: [{ text: `검색 결과 ${n}` }] },
              finishReason: 'STOP',
              groundingMetadata: {
                webSearchQueries: [`Query ${n}`],
                groundingChunks: [
                  { web: { uri: `https://example.com/result-${n}`, title: `Result ${n}` } },
                ],
              },
            },
          ],
        });
      }
      return geminiSse({
        candidates: [
          {
            content: {
              role: 'model',
              parts: [{ text: '예산 내 검색 결과로 정리한 브리프입니다.' }],
            },
            finishReason: 'STOP',
          },
        ],
      });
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
