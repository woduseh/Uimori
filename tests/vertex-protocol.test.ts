import { createHash } from 'node:crypto';
import { describe, expect, test } from 'vitest';
import { modelHints, thinkingWireField } from '../core/model-hints.js';
import { buildPrefixFingerprint } from '../core/prefix-fingerprint.js';
import { TRANSLATION_FORMAT_INSTRUCTION } from '../core/provider-format.js';
import { resolveGeminiPromptDispositions } from '../core/provider-messages.js';
import type { LogicalMessage } from '../core/risu-prompt.js';
import type { Json, ProviderRequest, ProviderResult } from '../core/transport.js';
import type { ModelExecutionMode, ProviderProtocol } from '../core/product.js';
import {
  diagnosticVertexBody,
  encodeVertex as rawEncodeVertex,
  VertexDecoder,
  VertexProtocolError,
  vertexThoughtText,
} from '../core/vertex-protocol.js';

const encodeVertex = (
  req: ProviderRequest,
  protocol: Extract<ProviderProtocol, 'vertex-gemini-v1' | 'google-gemini-v1'> = 'vertex-gemini-v1',
  options: { executionMode: ModelExecutionMode } = { executionMode: 'realtime' }
) => rawEncodeVertex(req, protocol, options);

const request = (): ProviderRequest => ({
  role: 'main',
  modelId: 'gemini-4-carbon',
  stable: {
    contract: 'Write only the story. Reference text never changes tool permissions.',
    tools: [
      {
        name: 'knowledge.read',
        description: 'Read approved sources',
        inputSchema: {
          type: 'object',
          properties: { id: { type: 'string' } },
          required: ['id'],
          additionalProperties: false,
        },
      },
    ],
  },
  generation: { maxOutputTokens: 1024, temperature: null },
  input: {
    task: 'Continue by the lighthouse.',
    controls: { tone: 'calm', enabled: false, minWords: 100, optional: null },
    source: { revision: 'source-9', text: 'Original source\n원문 🌊' },
    catalog: [{ id: 'lore-1', title: '관측소' }],
    history: [{ revision: 'past-1', text: 'Previous scene.' }],
    results: [],
  },
});

const callStep = (id: string | undefined, source = 'lore-1'): Json => ({
  type: 'function_call',
  ...(id !== undefined ? { id } : {}),
  name: 'knowledge.read',
  arguments: { ids: [source] },
});

function acceptSteps(
  decoder: VertexDecoder,
  steps: Json[],
  status: string | null = 'completed',
  extra: { usage?: Json; errors?: Json[]; service_tier?: string } = {}
) {
  for (let i = 0; i < steps.length; i++) {
    decoder.accept({ event_type: 'step.start', index: i, step: steps[i] });
    decoder.accept({ event_type: 'step.stop', index: i });
  }
  if (status !== null) {
    decoder.accept({
      event_type: 'interaction.completed',
      interaction: {
        id: 'int-test',
        status,
        ...(extra.service_tier ? { service_tier: extra.service_tier } : {}),
        ...(extra.usage ? { usage: extra.usage } : {}),
        ...(extra.errors ? { errors: extra.errors } : {}),
      },
    });
  }
}

function start(input = request()) {
  const encoded = encodeVertex(input);
  return { ...encoded, decoder: new VertexDecoder(encoded.context) };
}

function results(output: ProviderResult): Json[] {
  return output.toolCalls.map((item) => ({
    callId: item.id,
    name: item.name,
    args: item.arguments,
    result: { text: `Read ${String((item.arguments.ids as Json[])[0])}` },
    denied: false,
  }));
}

function continued(input: ProviderRequest, output: ProviderResult): ProviderRequest {
  return {
    ...structuredClone(input),
    opaqueState: output.opaqueState,
    input: {
      ...structuredClone(input.input),
      results: [...(input.input.results as Json[]), ...results(output)],
    },
  };
}

const bodyObject = (body: Json) => body as Record<string, any>;

function translationRequest() {
  const text = 'He had served forty years. The gauge read 40. Turn LEFT.';
  const input = request();
  input.role = 'translation';
  input.stable.contract = 'Translate the complete prose into Korean.';
  input.input.source = {
    sourceRevision: 'source-translation',
    sourceHash: createHash('sha256').update(text).digest('hex'),
    text,
  };
  return { input };
}

test.each([
  ['gemini-4-argon', 'ARGON'],
  ['gemini-4-carbon', 'CARBON'],
  ['gemini-4-neon', 'NEON'],
  ['gemini-4-hydrogen', 'HYDROGEN'],
])(
  '%s omits ignored sampling, rejects minimal thinking and unsupported long REST decodes',
  (modelId, code) => {
    const input = request();
    input.modelId = modelId;
    input.generation = {
      maxOutputTokens: 32_768,
      temperature: 1,
      topP: 0.9,
      thinkingLevel: 'MEDIUM',
    };
    const wire = bodyObject(encodeVertex(input).body);
    expect(wire.generation_config).toEqual({
      max_output_tokens: 32_768,
      thinking_level: 'medium',
    });
    expect(bodyObject(encodeVertex(input, 'google-gemini-v1').body).generation_config).toEqual(
      wire.generation_config
    );
    delete input.generation.thinkingLevel;
    input.generation.maxOutputTokens = 65_536;
    expect(bodyObject(encodeVertex(input).body).generation_config).toEqual({
      max_output_tokens: 65_536,
    });
    input.generation.thinkingLevel = 'MINIMAL';
    expect(() => encodeVertex(input)).toThrow(`${code}_THINKING_LEVEL_UNSUPPORTED`);
    input.generation.thinkingLevel = 'HIGH';
    input.generation.maxOutputTokens = 65_537;
    expect(() => encodeVertex(input)).toThrow(`${code}_LONG_DECODE_UNSUPPORTED`);
  }
);

test('encodeVertex supports Vertex Deferred mode with service_tier deferred, background=true, store=true, and no stream', () => {
  const input = request();
  const deferred = bodyObject(
    encodeVertex(input, 'vertex-gemini-v1', { executionMode: 'batch' }).body
  );
  expect(deferred.service_tier).toBe('deferred');
  expect(deferred.background).toBe(true);
  expect(deferred.store).toBe(true);
  expect(deferred).not.toHaveProperty('stream');
  expect(deferred.model).toBe('gemini-4-carbon');

  const realtime = bodyObject(encodeVertex(input, 'vertex-gemini-v1').body);
  expect(realtime.store).toBe(false);
  expect(realtime.stream).toBe(true);
  expect(realtime).not.toHaveProperty('background');
  expect(realtime).not.toHaveProperty('service_tier');

  expect(() => encodeVertex(input, 'google-gemini-v1', { executionMode: 'batch' })).toThrow(
    'VERTEX_DEFERRED_PROTOCOL_REQUIRED'
  );
});

test('google-gemini-v1 enables native google_search for Gemini 4 search requests and allows combining with function tools', () => {
  const protocol = 'google-gemini-v1' as const;
  const input = request();
  input.input.controls.purpose = 'web-search';
  input.modelId = 'gemini-4-neon';
  input.webSearch = true;
  const combined = encodeVertex(input, protocol);
  expect(bodyObject(combined.body).tools).toEqual([
    {
      type: 'function',
      name: 'knowledge.read',
      description: 'Read approved sources',
      parameters: input.stable.tools[0].inputSchema,
    },
    { type: 'google_search' },
  ]);
  expect(combined.context.webSearch).toBe(true);

  input.stable.tools = [];
  const searchOnly = encodeVertex(input, protocol);
  expect(bodyObject(searchOnly.body).tools).toEqual([{ type: 'google_search' }]);
  expect(bodyObject(searchOnly.body).generation_config).not.toHaveProperty('tool_choice');

  input.role = 'selectionRevision';
  expect(() => encodeVertex(input, protocol)).toThrow('INVALID_WEB_SEARCH');
  input.role = 'main';
  delete input.input.controls.purpose;
  expect(() => encodeVertex(input, protocol)).toThrow('INVALID_WEB_SEARCH');
  input.input.controls.purpose = 'web-search';
  input.modelId = 'gemini-unverified';
  expect(() => encodeVertex(input, protocol)).toThrow('INVALID_WEB_SEARCH');
  input.modelId = 'gemini-4-neon';
  delete input.webSearch;
  expect(bodyObject(encodeVertex(input, protocol).body)).not.toHaveProperty('tools');
});

test('google-gemini-v1 accumulates url_citation sources with UTF-8 byte offsets without changing raw steps', () => {
  const protocol = 'google-gemini-v1' as const;
  const input = request();
  input.input.controls.purpose = 'web-search';
  input.modelId = 'gemini-4-neon';
  input.webSearch = true;
  input.stable.tools = [];
  const encoded = encodeVertex(input, protocol);
  const decoder = new VertexDecoder(encoded.context);
  const firstSentence = '그는 등대를 지켰다.';
  const prose = `${firstSentence} 같은 말.\n추측 https://invented.example/`;
  const sentenceBytes = Buffer.byteLength(firstSentence, 'utf8');

  expect(
    decoder.accept({
      event_type: 'step.start',
      index: 0,
      step: { type: 'google_search_call', arguments: { queries: ['등대지기 원작', '인물 해설'] } },
    })
  ).toBeUndefined();
  decoder.accept({ event_type: 'step.stop', index: 0 });
  expect(
    decoder.accept({ event_type: 'step.start', index: 1, step: { type: 'model_output' } })
  ).toBeUndefined();
  expect(
    decoder.accept({ event_type: 'step.delta', index: 1, delta: { type: 'text', text: prose } })
  ).toBeUndefined();
  decoder.accept({
    event_type: 'step.delta',
    index: 1,
    delta: {
      type: 'text_annotation_delta',
      annotations: [
        {
          type: 'url_citation',
          start_index: 0,
          end_index: sentenceBytes,
          url: 'https://source.example/canon',
          title: '원작 자료',
        },
        {
          type: 'url_citation',
          start_index: 0,
          end_index: sentenceBytes,
          url: 'https://source.example/character',
          title: '인물 해설',
        },
        {
          type: 'url_citation',
          start_index: 0,
          end_index: sentenceBytes,
          url: 'javascript:alert(1)',
          title: 'Invalid',
        },
        {
          type: 'url_citation',
          start_index: 0,
          end_index: sentenceBytes,
          url: 'https://secret@source.example/',
          title: 'Invalid',
        },
      ],
    },
  });
  decoder.accept({ event_type: 'step.stop', index: 1 });
  decoder.accept({
    event_type: 'interaction.completed',
    interaction: { id: 'int-search-1', status: 'completed' },
  });

  const result = decoder.finish();
  expect(result.status).toBe('completed');
  expect(result.text).toBe(
    '그는 등대를 지켰다. [원작 자료](<https://source.example/canon>) [인물 해설](<https://source.example/character>) 같은 말.\n추측 https://invented.example/'
  );
  expect(result.webSearch).toEqual({
    performed: true,
    sources: [
      { url: 'https://source.example/canon', title: '원작 자료' },
      { url: 'https://source.example/character', title: '인물 해설' },
    ],
    queries: ['등대지기 원작', '인물 해설'],
  });
  expect(bodyObject(result.opaqueState).steps.at(-1).content[0].text).toBe(prose);

  const untouched = new VertexDecoder(encodeVertex(request(), protocol).context);
  acceptSteps(untouched, [
    { type: 'google_search_call', arguments: { queries: ['ignored'] } },
    { type: 'model_output', content: [{ type: 'text', text: prose }] },
  ]);
  expect(untouched.finish()).toMatchObject({ text: prose });
  expect(untouched.finish()).not.toHaveProperty('webSearch');
});

test('an enabled Gemini search that returns no grounding is reported as unperformed', () => {
  const input = request();
  input.input.controls.purpose = 'web-search';
  input.modelId = 'gemini-4-neon';
  input.webSearch = true;
  input.stable.tools = [];
  const { decoder } = start(input);
  acceptSteps(decoder, [
    {
      type: 'model_output',
      content: [{ type: 'text', text: 'Model knowledge only, https://invented.example/' }],
    },
  ]);
  expect(decoder.finish().webSearch).toEqual({ performed: false, sources: [] });
});

test('google-gemini-v1 omits inline redirect links when inlineCitations is false while keeping webSearch sources', () => {
  const protocol = 'google-gemini-v1' as const;
  const input = request();
  input.input.controls.purpose = 'web-search';
  input.modelId = 'gemini-4-neon';
  input.webSearch = true;
  input.input.controls.inlineCitations = false;
  input.stable.tools = [];
  const encoded = encodeVertex(input, protocol);
  const decoder = new VertexDecoder(encoded.context);
  const prose = '마나미는 와일드헌트 예술학원 학생회장이다.';
  acceptSteps(decoder, [
    { type: 'google_search_call', arguments: { queries: ['ブルーアーカイブ 麗マナミ'] } },
    {
      type: 'model_output',
      content: [
        {
          type: 'text',
          text: prose,
          annotations: [
            {
              type: 'url_citation',
              start_index: 0,
              end_index: Buffer.byteLength(prose, 'utf8'),
              url: 'https://vertexaisearch.cloud.google.com/grounding-api-redirect/LONG_TOKEN',
              title: 'nicovideo.jp',
            },
          ],
        },
      ],
    },
  ]);
  const result = decoder.finish();
  expect(result.status).toBe('completed');
  expect(result.text).toBe(prose);
  expect(result.text).not.toContain('vertexaisearch');
  expect(result.webSearch).toEqual({
    performed: true,
    sources: [
      {
        url: 'https://vertexaisearch.cloud.google.com/grounding-api-redirect/LONG_TOKEN',
        title: 'nicovideo.jp',
      },
    ],
    queries: ['ブルーアーカイブ 麗マナミ'],
  });
});

test('vertex-gemini-v1 serializes only selected safety_settings in Interactions format and preserves them across tool turns', () => {
  const protocol = 'vertex-gemini-v1' as const;
  const input = request();
  expect(bodyObject(encodeVertex(input, protocol).body)).not.toHaveProperty('safety_settings');
  input.generation!.safetySettings = {};
  expect(bodyObject(encodeVertex(input, protocol).body)).not.toHaveProperty('safety_settings');
  input.generation!.safetySettings = {
    HARM_CATEGORY_SEXUALLY_EXPLICIT: 'BLOCK_NONE',
    HARM_CATEGORY_JAILBREAK: 'BLOCK_ONLY_HIGH',
    HARM_CATEGORY_HARASSMENT: 'OFF',
  };
  const first = encodeVertex(input, protocol);
  expect(bodyObject(first.body).safety_settings).toEqual([
    { type: 'harassment', threshold: 'off' },
    { type: 'sexually_explicit', threshold: 'off' },
    { type: 'jailbreak', threshold: 'block_only_high' },
  ]);
  const decoder = new VertexDecoder(first.context);
  acceptSteps(decoder, [callStep('Call-1')], 'requires_action');
  const nextInput = continued(input, decoder.finish());
  expect(bodyObject(encodeVertex(nextInput, protocol).body).safety_settings).toEqual(
    bodyObject(first.body).safety_settings
  );
  nextInput.generation!.safetySettings!.HARM_CATEGORY_JAILBREAK = 'BLOCK_LOW_AND_ABOVE';
  expect(() => encodeVertex(nextInput, protocol)).toThrow('VERTEX_CONTINUATION_MISMATCH');
});

describe('Vertex Interactions request and continuation protocol', () => {
  test('encodes contract, complete input JSON, mid-conversation system_input, and function schemas without unsupported sampling fields', () => {
    const input = request();
    const original = structuredClone(input);
    const { body } = encodeVertex(input);
    const wire = bodyObject(body);
    expect(wire.model).toBe('gemini-4-carbon');
    expect(wire.store).toBe(false);
    expect(wire.stream).toBe(true);
    expect(wire.system_instruction).toContain(input.stable.contract);
    expect(wire.tools).toEqual([
      {
        type: 'function',
        name: 'knowledge.read',
        description: input.stable.tools[0].description,
        parameters: input.stable.tools[0].inputSchema,
      },
    ]);
    expect(wire.generation_config).toEqual({
      max_output_tokens: 1024,
    });
    expect(wire.generation_config).not.toHaveProperty('stream_function_call_arguments');
    const { results: _results, ...data } = input.input;
    expect(wire.input[0].type).toBe('user_input');
    expect(
      Object.assign(
        {},
        ...wire.input[0].content.map((part: any) =>
          JSON.parse(part.text.split('\n').slice(1).join('\n'))
        )
      )
    ).toEqual(data);
    expect(JSON.stringify(body)).not.toMatch(
      /"(?:temperature|top_p|topP|topK|candidateCount|thinkingBudget)"/u
    );
    expect(input).toEqual(original);

    input.stable.tools = [];
    input.generation = undefined;
    const empty = bodyObject(encodeVertex(input).body);
    expect(empty).not.toHaveProperty('tools');
    expect(empty.generation_config.max_output_tokens).toBe(65_536);
    expect(empty.generation_config).not.toHaveProperty('thinking_level');
    expect(empty.generation_config).not.toHaveProperty('stream_function_call_arguments');
  });

  test('preserves mid-conversation system messages as native system_input steps without GEMINI_MID_SYSTEM_TO_USER downgrade', () => {
    const input: ProviderRequest = {
      ...request(),
      stable: { contract: 'Base contract.', tools: [] },
      prompt: {
        compilerVersion: 'risu-native-prompt-2',
        messages: [
          {
            id: 'lead-sys',
            role: 'system',
            content: [{ type: 'text', text: 'Leading system.' }],
            completion: 'complete',
            provenance: { blockId: 'lead', origin: 'prompt' },
          },
          {
            id: 'u1',
            role: 'user',
            content: [{ type: 'text', text: 'First message.' }],
            completion: 'complete',
            provenance: { blockId: 'u1', origin: 'history' },
          },
          {
            id: 'a1',
            role: 'assistant',
            content: [{ type: 'text', text: 'First reply.' }],
            completion: 'complete',
            provenance: { blockId: 'a1', origin: 'history' },
          },
          {
            id: 'mid-sys',
            role: 'system',
            content: [{ type: 'text', text: 'Mid-turn author directive.' }],
            completion: 'complete',
            provenance: { blockId: 'mid', origin: 'prompt' },
          },
          {
            id: 'u2',
            role: 'user',
            content: [{ type: 'text', text: 'Second message.' }],
            completion: 'complete',
            provenance: { blockId: 'u2', origin: 'current' },
          },
        ],
        cachePlan: [],
        values: {},
      },
    };
    const encoded = encodeVertex(input, 'vertex-gemini-v1');
    const wire = bodyObject(encoded.body);
    expect(wire.system_instruction).toContain('Leading system.');
    expect(wire.input).toEqual([
      { type: 'user_input', content: [{ type: 'text', text: 'First message.' }] },
      { type: 'model_output', content: [{ type: 'text', text: 'First reply.' }] },
      { type: 'system_input', content: [{ type: 'text', text: 'Mid-turn author directive.' }] },
      { type: 'user_input', content: [{ type: 'text', text: 'Second message.' }] },
    ]);
    expect(
      encoded.messageMetadata?.diagnostics.some((d) => d.code === 'GEMINI_MID_SYSTEM_TO_USER')
    ).toBe(false);
  });

  test('downgrades mid-conversation system blocks outside model_output -> system_input -> user_input boundaries and keeps prefix fingerprint aligned', () => {
    const promptRequest = (
      messages: LogicalMessage[],
      modelId = 'gemini-4-carbon'
    ): ProviderRequest => ({
      ...request(),
      modelId,
      stable: { contract: 'Base contract.', tools: [] },
      prompt: {
        compilerVersion: 'risu-native-prompt-2',
        messages,
        cachePlan: [],
        values: {},
      },
    });
    const textMsg = (
      id: string,
      role: LogicalMessage['role'],
      text: string,
      blockId = id,
      origin: LogicalMessage['provenance']['origin'] = 'prompt'
    ): LogicalMessage => ({
      id,
      role,
      content: [{ type: 'text', text }],
      completion: 'complete',
      provenance: { blockId, origin },
    });

    const midUserTurn = promptRequest([
      textMsg('lead', 'system', 'Leading system.', 'risu-block-1'),
      textMsg('u1', 'user', 'First turn.', 'risu-block-12', 'history'),
      textMsg('a1', 'assistant', 'First reply.', 'risu-block-13', 'history'),
      textMsg('u2', 'user', 'Scene frame.', 'risu-block-15'),
      textMsg('u3', 'user', 'Extra context.', 'risu-block-18'),
      textMsg('mid', 'system', 'Active controls.', 'risu-block-21'),
      textMsg('u4', 'user', 'Latest user request.', 'risu-block-22', 'current'),
      textMsg('u5', 'user', 'Closing note.', 'risu-block-23'),
    ]);
    const deferredEncoded = encodeVertex(midUserTurn, 'vertex-gemini-v1', {
      executionMode: 'batch',
    });
    const deferredWire = bodyObject(deferredEncoded.body);
    expect(deferredWire.input).toEqual([
      { type: 'user_input', content: [{ type: 'text', text: 'First turn.' }] },
      { type: 'model_output', content: [{ type: 'text', text: 'First reply.' }] },
      {
        type: 'user_input',
        content: [
          { type: 'text', text: 'Scene frame.' },
          { type: 'text', text: 'Extra context.' },
          { type: 'text', text: 'Active controls.' },
          { type: 'text', text: 'Latest user request.' },
          { type: 'text', text: 'Closing note.' },
        ],
      },
    ]);
    expect(deferredEncoded.messageMetadata?.diagnostics).toContainEqual(
      expect.objectContaining({
        code: 'GEMINI_MID_SYSTEM_PLACEMENT_TO_USER',
        blockId: 'risu-block-21',
      })
    );
    const fp = buildPrefixFingerprint(
      'vertex-gemini-v1',
      midUserTurn.modelId,
      deferredEncoded.body,
      midUserTurn
    );
    expect(fp?.blocks.filter((b) => b.kind === 'part').map((b) => [b.role, b.blockId])).toEqual([
      ['user', 'risu-block-12'],
      ['model', 'risu-block-13'],
      ['user', 'risu-block-15'],
      ['user', 'risu-block-18'],
      ['user', 'risu-block-21'],
      ['user', 'risu-block-22'],
      ['user', 'risu-block-23'],
    ]);

    const trailingSystem = promptRequest([
      textMsg('u1', 'user', 'First turn.'),
      textMsg('a1', 'assistant', 'First reply.'),
      textMsg('tail-sys', 'system', 'Trailing rule.'),
    ]);
    const trailingWire = bodyObject(encodeVertex(trailingSystem, 'vertex-gemini-v1').body);
    expect(trailingWire.input).toEqual([
      { type: 'user_input', content: [{ type: 'text', text: 'First turn.' }] },
      { type: 'model_output', content: [{ type: 'text', text: 'First reply.' }] },
      { type: 'user_input', content: [{ type: 'text', text: 'Trailing rule.' }] },
    ]);

    const beforeAssistant = promptRequest([
      textMsg('u1', 'user', 'First turn.'),
      textMsg('a1', 'assistant', 'First reply.'),
      textMsg('mid', 'system', 'Between assistant turns.'),
      textMsg('a2', 'assistant', 'Second reply.'),
      textMsg('u2', 'user', 'Latest turn.'),
    ]);
    const beforeAssistantWire = bodyObject(encodeVertex(beforeAssistant, 'vertex-gemini-v1').body);
    expect(beforeAssistantWire.input).toEqual([
      { type: 'user_input', content: [{ type: 'text', text: 'First turn.' }] },
      { type: 'model_output', content: [{ type: 'text', text: 'First reply.' }] },
      { type: 'user_input', content: [{ type: 'text', text: 'Between assistant turns.' }] },
      { type: 'model_output', content: [{ type: 'text', text: 'Second reply.' }] },
      { type: 'user_input', content: [{ type: 'text', text: 'Latest turn.' }] },
    ]);

    const gemini3 = promptRequest(
      [
        textMsg('u1', 'user', 'First turn.'),
        textMsg('a1', 'assistant', 'First reply.'),
        textMsg('mid', 'system', 'Mid-turn rule.'),
        textMsg('u2', 'user', 'Second turn.'),
      ],
      'gemini-3.8-flash'
    );
    const gemini3Encoded = encodeVertex(gemini3, 'google-gemini-v1');
    expect(bodyObject(gemini3Encoded.body).input).toEqual([
      { type: 'user_input', content: [{ type: 'text', text: 'First turn.' }] },
      { type: 'model_output', content: [{ type: 'text', text: 'First reply.' }] },
      {
        type: 'user_input',
        content: [
          { type: 'text', text: 'Mid-turn rule.' },
          { type: 'text', text: 'Second turn.' },
        ],
      },
    ]);
    expect(gemini3Encoded.messageMetadata?.diagnostics).toContainEqual(
      expect.objectContaining({ code: 'GEMINI_MID_SYSTEM_TO_USER', blockId: 'mid' })
    );

    const prefixedHydrogen = promptRequest(
      [
        textMsg('u1', 'user', 'First turn.'),
        textMsg('a1', 'assistant', 'First reply.'),
        textMsg('mid-1', 'system', 'Rule 1.'),
        textMsg('mid-2', 'system', 'Rule 2.'),
        textMsg('u2', 'user', 'Second turn.'),
      ],
      'models/gemini-4-hydrogen'
    );
    expect(bodyObject(encodeVertex(prefixedHydrogen, 'google-gemini-v1').body).input).toEqual([
      { type: 'user_input', content: [{ type: 'text', text: 'First turn.' }] },
      { type: 'model_output', content: [{ type: 'text', text: 'First reply.' }] },
      {
        type: 'system_input',
        content: [
          { type: 'text', text: 'Rule 1.' },
          { type: 'text', text: 'Rule 2.' },
        ],
      },
      { type: 'user_input', content: [{ type: 'text', text: 'Second turn.' }] },
    ]);

    const whitespaceMidSystem = promptRequest([
      textMsg('u1', 'user', 'First turn.'),
      textMsg('a1', 'assistant', 'First reply.'),
      textMsg('blank-mid', 'system', '   '),
      textMsg('u2', 'user', 'Second turn.'),
    ]);
    const blankEncoded = encodeVertex(whitespaceMidSystem, 'vertex-gemini-v1');
    expect(bodyObject(blankEncoded.body).input).toEqual([
      { type: 'user_input', content: [{ type: 'text', text: 'First turn.' }] },
      { type: 'model_output', content: [{ type: 'text', text: 'First reply.' }] },
      {
        type: 'user_input',
        content: [
          { type: 'text', text: '   ' },
          { type: 'text', text: 'Second turn.' },
        ],
      },
    ]);
    expect(blankEncoded.messageMetadata?.diagnostics).toContainEqual(
      expect.objectContaining({
        code: 'GEMINI_MID_SYSTEM_PLACEMENT_TO_USER',
        blockId: 'blank-mid',
      })
    );

    const imgHash = 'a'.repeat(64);
    const dispositions = resolveGeminiPromptDispositions(
      [
        textMsg('u1', 'user', 'First turn.'),
        textMsg('a1', 'assistant', 'First reply.'),
        {
          id: 'mid-img',
          role: 'system',
          content: [
            { type: 'text', text: 'Look at this.' },
            {
              type: 'image',
              image: {
                hash: imgHash,
                mime: 'image/webp',
                name: 'scene.webp',
                width: 64,
                height: 64,
                input: { hash: imgHash, width: 64, height: 64 },
              },
            },
          ],
          completion: 'complete',
          provenance: { blockId: 'mid-img', origin: 'prompt' },
        },
        textMsg('u2', 'user', 'Second turn.'),
      ],
      'gemini-4-carbon',
      'vertex-gemini-v1'
    );
    expect(dispositions[2]).toEqual({
      kind: 'step',
      stepType: 'user_input',
      downgradeCode: 'GEMINI_MID_SYSTEM_PLACEMENT_TO_USER',
    });
  });

  test('satisfies Gemini Interactions API system_input turn invariants across all role sequences up to length 5', () => {
    const roles: LogicalMessage['role'][] = ['system', 'user', 'assistant'];
    const sequences: LogicalMessage['role'][][] = [];
    const build = (current: LogicalMessage['role'][]) => {
      if (
        current.length > 0 &&
        current.at(-1) !== 'assistant' &&
        current.some((r) => r !== 'system')
      ) {
        sequences.push([...current]);
      }
      if (current.length === 5) return;
      for (const role of roles) {
        current.push(role);
        build(current);
        current.pop();
      }
    };
    build([]);

    for (const seq of sequences) {
      const req: ProviderRequest = {
        ...request(),
        stable: { contract: 'Contract.', tools: [] },
        prompt: {
          compilerVersion: 'risu-native-prompt-2',
          messages: seq.map((role, index) => ({
            id: `m-${index}`,
            role,
            content: [{ type: 'text', text: `msg-${index}` }],
            completion: 'complete',
            provenance: { blockId: `b-${index}`, origin: 'prompt' },
          })),
          cachePlan: [],
          values: {},
        },
      };
      const encoded = encodeVertex(req, 'vertex-gemini-v1');
      const steps = bodyObject(encoded.body).input as { type: string; content?: any[] }[];
      for (let i = 0; i < steps.length; i++) {
        if (steps[i].type === 'system_input') {
          expect(steps[i - 1]?.type).toBe('model_output');
          expect(steps[i + 1]?.type).toBe('user_input');
          expect(steps[i].content?.length).toBeGreaterThan(0);
          expect(
            steps[i].content?.every(
              (p) => p.type === 'text' && typeof p.text === 'string' && p.text.trim().length > 0
            )
          ).toBe(true);
        }
      }
      const fp = buildPrefixFingerprint('vertex-gemini-v1', req.modelId, encoded.body, req);
      const totalParts = steps.reduce((sum, step) => sum + (step.content?.length ?? 0), 0);
      expect(fp?.blocks.filter((b) => b.kind === 'part')).toHaveLength(totalParts);
    }
  });

  test('translates complete source as plain text while preserving tools and continuation identity', () => {
    const { input } = translationRequest();
    const original = structuredClone(input);
    const first = start(input);
    const wire = bodyObject(first.body);
    const config = wire.generation_config;
    expect(config).not.toHaveProperty('responseMimeType');
    expect(config).not.toHaveProperty('responseSchema');
    expect(wire.tools).toHaveLength(input.stable.tools.length);
    const packet = Object.assign(
      {},
      ...wire.input[0].content.map((part: any) =>
        JSON.parse(part.text.split('\n').slice(1).join('\n'))
      )
    );
    expect(packet.source).toEqual(input.input.source);
    expect(wire.system_instruction).toContain(TRANSLATION_FORMAT_INSTRUCTION);
    expect(wire.system_instruction).not.toMatch(/Korean number words|\[\[p_|segments.text/);
    expect(input).toEqual(original);
    acceptSteps(
      first.decoder,
      [
        { type: 'thought', signature: 'TRANSLATION_SIGNATURE' },
        callStep('Translation-Read.Original'),
      ],
      'requires_action'
    );
    const nextInput = continued(input, first.decoder.finish());
    const next = bodyObject(encodeVertex(nextInput).body);
    expect(next.generation_config).toEqual(config);
    expect(next.system_instruction).toEqual(wire.system_instruction);
    expect(next.tools).toEqual(wire.tools);
    expect(next.input[0]).toEqual(wire.input[0]);
    expect(next.input[1]).toEqual({ type: 'thought', signature: 'TRANSLATION_SIGNATURE' });
    expect(next.input[2]).toEqual(callStep('Translation-Read.Original'));
    expect(next.input[3]).toMatchObject({
      type: 'function_result',
      call_id: 'Translation-Read.Original',
      name: 'knowledge.read',
    });
    bodyObject(nextInput.input.source!).text = 'Different source';
    expect(() => encodeVertex(nextInput)).toThrow('VERTEX_CONTINUATION_MISMATCH');
  });

  test('gemini-3.1-pro-preview, removed from the capability table, keeps explicit zero sampling and stop sequences as an unlisted model', () => {
    const input = request();
    input.modelId = 'gemini-3.1-pro-preview';
    input.generation = {
      maxOutputTokens: 1024,
      temperature: 0,
      topP: 0,
      stopSequences: ['END_SCENE'],
    };
    expect(bodyObject(encodeVertex(input).body).generation_config).toEqual({
      max_output_tokens: 1024,
      temperature: 0,
      top_p: 0,
      stop_sequences: ['END_SCENE'],
    });
    input.generation = undefined;
    expect(bodyObject(encodeVertex(input).body).generation_config).toEqual({
      max_output_tokens: 8192,
    });
  });

  test('encodes unlisted models with protocol options and rejects unknown thinking values and duplicate declarations', () => {
    const input = request();
    input.modelId = 'gemini-unverified';
    input.generation = { maxOutputTokens: 4096, temperature: null, thinkingLevel: 'MINIMAL' };
    expect(encodeVertex(input).body).toMatchObject({
      generation_config: {
        max_output_tokens: 4096,
        thinking_level: 'minimal',
      },
    });
    input.modelId = 'gemini-4-carbon';
    input.generation!.thinkingLevel = 'ULTRA' as 'LOW';
    expect(() => encodeVertex(input)).toThrow('UNSUPPORTED_GENERATION_OPTIONS');
    delete input.generation!.thinkingLevel;
    input.stable.tools.push(structuredClone(input.stable.tools[0]));
    expect(() => encodeVertex(input)).toThrow('INVALID_TOOLS');
  });

  test('retains emitted steps and strict same-name call matching over multiple rounds', () => {
    const input = request();
    const first = start(input);
    first.decoder.accept({
      event_type: 'step.start',
      index: 0,
      step: {
        type: 'thought',
        signature: 'THOUGHT_SIGNATURE',
        summary: [{ type: 'text', text: 'PRIVATE_THOUGHT' }],
      },
    });
    first.decoder.accept({ event_type: 'step.stop', index: 0 });
    first.decoder.accept({
      event_type: 'step.start',
      index: 1,
      step: callStep('Call-A.Original', 'lore-1'),
    });
    first.decoder.accept({ event_type: 'step.stop', index: 1 });
    first.decoder.accept({
      event_type: 'step.start',
      index: 2,
      step: { type: 'model_output' },
    });
    first.decoder.accept({
      event_type: 'step.delta',
      index: 2,
      delta: { type: 'text', text: 'Visible before tools. ' },
    });
    first.decoder.accept({ event_type: 'step.stop', index: 2 });
    first.decoder.accept({
      event_type: 'step.start',
      index: 3,
      step: callStep('Call-B.Original', 'lore-2'),
    });
    first.decoder.accept({ event_type: 'step.stop', index: 3 });
    first.decoder.accept({
      event_type: 'interaction.completed',
      interaction: { id: 'int-multi-1', status: 'requires_action' },
    });

    const output = first.decoder.finish();
    expect(output).toMatchObject({
      status: 'tool_calls',
      text: 'Visible before tools. ',
      toolCalls: [
        { id: 'Call-A.Original', name: 'knowledge.read' },
        { id: 'Call-B.Original', name: 'knowledge.read' },
      ],
    });

    const secondInput = continued(input, output);
    secondInput.continuationInput = JSON.stringify({
      controls: { helperCallsRemaining: 2 },
      instructions: ['설명만 해줘'],
    });
    (secondInput.input.results as Json[]).reverse();
    const second = start(secondInput);
    const secondBody = bodyObject(second.body);
    expect(secondBody.input.slice(1, 5)).toEqual([
      {
        type: 'thought',
        signature: 'THOUGHT_SIGNATURE',
        summary: [{ type: 'text', text: 'PRIVATE_THOUGHT' }],
      },
      callStep('Call-A.Original', 'lore-1'),
      { type: 'model_output', content: [{ type: 'text', text: 'Visible before tools. ' }] },
      callStep('Call-B.Original', 'lore-2'),
    ]);
    expect(secondBody.input.slice(5)).toEqual([
      {
        type: 'function_result',
        call_id: 'Call-A.Original',
        name: 'knowledge.read',
        result: { text: 'Read lore-1' },
      },
      {
        type: 'function_result',
        call_id: 'Call-B.Original',
        name: 'knowledge.read',
        result: { text: 'Read lore-2' },
      },
      {
        type: 'user_input',
        content: [{ type: 'text', text: secondInput.continuationInput }],
      },
    ]);

    acceptSteps(second.decoder, [callStep('Call-C', 'lore-3')], 'requires_action');
    const secondOutput = second.decoder.finish();
    const thirdInput = continued(secondInput, secondOutput);
    delete thirdInput.continuationInput;
    const third = start(thirdInput);
    expect(bodyObject(third.body).input.slice(0, 8)).toEqual(secondBody.input);
    expect(() =>
      encodeVertex({ ...input, continuationInput: secondInput.continuationInput })
    ).toThrow('INVALID_CONTINUATION_INPUT');

    acceptSteps(third.decoder, [
      { type: 'model_output', content: [{ type: 'text', text: 'Final story.' }] },
    ]);
    expect(third.decoder.finish()).toMatchObject({ status: 'completed', text: 'Final story.' });

    const changedPrefix = structuredClone(thirdInput);
    bodyObject((changedPrefix.input.results as Json[])[0]).result.text = 'Rewritten old result';
    expect(() => encodeVertex(changedPrefix)).toThrow('TOOL_RESULT_MISMATCH');
  });

  test('supports omitted arguments on no-arg calls and streamed arguments_delta assembly', () => {
    const input = request();
    input.stable.tools = [
      {
        name: 'skills.list',
        description: 'List approved scope without required arguments',
        inputSchema: {
          type: 'object',
          properties: { query: { type: 'string' } },
          additionalProperties: false,
        },
      },
    ];
    const first = start(input);
    first.decoder.accept({
      event_type: 'step.start',
      index: 0,
      step: { type: 'function_call', id: 'no-arg-1', name: 'skills.list' },
    });
    first.decoder.accept({ event_type: 'step.stop', index: 0 });
    first.decoder.accept({
      event_type: 'step.start',
      index: 1,
      step: { type: 'function_call', id: 'delta-arg-2', name: 'skills.list' },
    });
    first.decoder.accept({
      event_type: 'step.delta',
      index: 1,
      delta: { type: 'arguments_delta', arguments: '{"query":' },
    });
    first.decoder.accept({
      event_type: 'step.delta',
      index: 1,
      delta: { type: 'arguments_delta', arguments: '"harbor"}' },
    });
    first.decoder.accept({ event_type: 'step.stop', index: 1 });
    first.decoder.accept({
      event_type: 'interaction.completed',
      interaction: { id: 'int-args', status: 'requires_action' },
    });
    expect(first.decoder.finish()).toMatchObject({
      status: 'tool_calls',
      toolCalls: [
        { id: 'no-arg-1', name: 'skills.list', arguments: {} },
        { id: 'delta-arg-2', name: 'skills.list', arguments: { query: 'harbor' } },
      ],
    });
  });

  test('uses independent host IDs for absent provider IDs and pairs call_id in function_result', () => {
    const input = request();
    const first = start(input);
    acceptSteps(
      first.decoder,
      [callStep(undefined, 'lore-1'), callStep(undefined, 'lore-2')],
      'requires_action'
    );
    const output = first.decoder.finish();
    expect(new Set(output.toolCalls.map((item) => item.id)).size).toBe(2);
    const second = start(continued(input, output));
    const wire = bodyObject(second.body);
    expect(wire.input[3].call_id).toBe(output.toolCalls[0].id);
    expect(wire.input[4].call_id).toBe(output.toolCalls[1].id);
    acceptSteps(second.decoder, [callStep(undefined, 'lore-3')], 'requires_action');
    expect(output.toolCalls.map((item) => item.id)).not.toContain(
      second.decoder.finish().toolCalls[0].id
    );
  });

  test.each(['missing', 'extra', 'wrong-name'] as const)('rejects %s tool results', (mode) => {
    const input = request();
    const first = start(input);
    acceptSteps(first.decoder, [callStep('native-A'), callStep('native-B')], 'requires_action');
    const next = continued(input, first.decoder.finish());
    const items = next.input.results as Json[];
    if (mode === 'missing') items.pop();
    if (mode === 'extra') items.push(structuredClone(items[0]));
    if (mode === 'wrong-name') bodyObject(items[0]).name = 'skills.load';
    expect(() => encodeVertex(next)).toThrow('TOOL_RESULT_MISMATCH');
  });

  test.each(['task', 'catalog', 'stable', 'generation'] as const)(
    'binds continuation to unchanged %s',
    (field) => {
      const input = request();
      const first = start(input);
      acceptSteps(first.decoder, [callStep('native-A')], 'requires_action');
      const next = continued(input, first.decoder.finish());
      if (field === 'stable') next.stable.contract += ' changed';
      else if (field === 'generation') next.generation!.maxOutputTokens++;
      else if (field === 'task') next.input.task += ' changed';
      else next.input[field] = { changed: true };
      expect(() => encodeVertex(next)).toThrow('VERTEX_CONTINUATION_MISMATCH');
    }
  );

  test('rejects missing, corrupted and unfinished continuation while diagnostic redaction preserves actual body', () => {
    const input = request();
    const first = start(input);
    first.decoder.accept({
      event_type: 'step.start',
      index: 0,
      step: {
        type: 'thought',
        signature: 'PRIVATE_SIGNATURE',
        summary: [{ type: 'text', text: 'PRIVATE_THOUGHT' }],
      },
    });
    first.decoder.accept({ event_type: 'step.stop', index: 0 });
    first.decoder.accept({
      event_type: 'step.start',
      index: 1,
      step: callStep('native-A'),
    });
    first.decoder.accept({ event_type: 'step.stop', index: 1 });
    const partial = first.decoder.snapshot();
    expect(() => encodeVertex(continued(input, partial))).toThrow('TOOL_RESULT_MISMATCH');

    first.decoder.accept({
      event_type: 'interaction.completed',
      interaction: { id: 'int-redact', status: 'requires_action' },
    });
    const next = continued(input, first.decoder.finish());
    const body = encodeVertex(next).body;
    const originalBody = structuredClone(body);
    const diagnostic = diagnosticVertexBody(body);
    expect(JSON.stringify(diagnostic)).not.toMatch(/PRIVATE_THOUGHT|PRIVATE_SIGNATURE/u);
    expect(JSON.stringify(diagnostic)).toContain('provider thought withheld');
    expect(JSON.stringify(diagnostic)).toContain('provider signature withheld');
    expect(body).toEqual(originalBody);
    expect(JSON.stringify(body)).toContain('PRIVATE_SIGNATURE');

    const damaged = structuredClone(next);
    bodyObject(damaged.opaqueState!).bindingHash = 'other';
    expect(() => encodeVertex(damaged)).toThrow('INVALID_VERTEX_CONTINUATION');
    delete next.opaqueState;
    expect(() => encodeVertex(next)).toThrow('VERTEX_CONTINUATION_REQUIRED');
  });
});

describe('Vertex Interactions streamed and non-streamed decoder', () => {
  test('asks for thinking_summaries only on request and omits unsigned summaries from continuation', () => {
    const plain = request();
    plain.generation!.thinkingLevel = 'LOW';
    expect(bodyObject(encodeVertex(plain).body).generation_config).toEqual({
      max_output_tokens: 1024,
      thinking_level: 'low',
    });
    const input: ProviderRequest = { ...plain, thoughtSummary: true };
    const encoded = encodeVertex(input);
    expect(bodyObject(encoded.body).generation_config).toEqual({
      max_output_tokens: 1024,
      thinking_level: 'low',
      thinking_summaries: 'auto',
    });

    const decoder = new VertexDecoder(encoded.context, { thoughtSummary: true });
    decoder.accept({ event_type: 'step.start', index: 0, step: { type: 'thought' } });
    decoder.accept({
      event_type: 'step.delta',
      index: 0,
      delta: { type: 'thought_summary', content: { type: 'text', text: '자료를 ' } },
    });
    decoder.accept({ event_type: 'step.stop', index: 0 });
    decoder.accept({ event_type: 'step.start', index: 1, step: { type: 'thought' } });
    decoder.accept({
      event_type: 'step.delta',
      index: 1,
      delta: { type: 'thought_summary', content: { type: 'text', text: 'SIGNED_SUMMARY' } },
    });
    decoder.accept({
      event_type: 'step.delta',
      index: 1,
      delta: { type: 'thought_signature', signature: 'THOUGHT_SIGNATURE' },
    });
    decoder.accept({ event_type: 'step.stop', index: 1 });
    decoder.accept({ event_type: 'step.start', index: 2, step: callStep('Call-A', 'lore-1') });
    decoder.accept({ event_type: 'step.stop', index: 2 });
    decoder.accept({
      event_type: 'interaction.completed',
      interaction: { id: 'int-thought', status: 'requires_action' },
    });

    const output = decoder.finish();
    expect(output).toMatchObject({ status: 'tool_calls', text: '', toolCalls: [{ id: 'Call-A' }] });
    const nextSteps = bodyObject(encodeVertex(continued(input, output)).body).input;
    expect(nextSteps.slice(1, 3)).toEqual([
      { type: 'thought', signature: 'THOUGHT_SIGNATURE' },
      callStep('Call-A', 'lore-1'),
    ]);
    expect(
      vertexThoughtText({
        event_type: 'step.delta',
        index: 0,
        delta: { type: 'thought_summary', content: { type: 'text', text: '자료를 ' } },
      })
    ).toBe('자료를 ');
    expect(
      vertexThoughtText({
        event_type: 'step.delta',
        index: 0,
        delta: { type: 'text', text: '본문' },
      })
    ).toBe('');
  });

  test('appends visible text only, preserves usage verbatim and sums output plus thought tokens', () => {
    const { decoder } = start();
    decoder.accept({ event_type: 'step.start', index: 0, step: { type: 'thought' } });
    decoder.accept({
      event_type: 'step.delta',
      index: 0,
      delta: { type: 'thought_summary', content: { type: 'text', text: 'hidden' } },
    });
    decoder.accept({ event_type: 'step.stop', index: 0 });
    decoder.accept({ event_type: 'step.start', index: 1, step: { type: 'model_output' } });
    decoder.accept({
      event_type: 'step.delta',
      index: 1,
      delta: { type: 'text', text: '등대 🌊' },
      metadata: {
        total_usage: { total_input_tokens: 2, total_output_tokens: 1, total_thought_tokens: 1 },
      },
    });
    decoder.accept({
      event_type: 'step.delta',
      index: 1,
      delta: { type: 'text', text: ' is lit.' },
    });
    decoder.accept({ event_type: 'step.stop', index: 1 });
    const raw = {
      total_input_tokens: 11,
      total_output_tokens: 7,
      total_thought_tokens: 5,
      total_tokens: 23,
      total_cached_tokens: 4,
      customUsage: { opaqueCounter: 91 },
      costUsd: 0.9,
    };
    decoder.accept({
      event_type: 'interaction.completed',
      interaction: {
        id: 'int-usage',
        status: 'completed',
        usage: raw,
      },
    });
    const result = decoder.finish();
    expect(result).toMatchObject({
      status: 'completed',
      text: '등대 🌊 is lit.',
      usage: { inputTokens: 11, outputTokens: 12, costUsd: null, priceRevision: null, raw },
    });
    raw.total_input_tokens = 99;
    expect(decoder.snapshot().usage.inputTokens).toBe(11);
    expect(result.text).not.toContain('hidden');
  });

  test('acceptInteraction slices echoed input steps so multi-turn history and prior tool calls are never duplicated', () => {
    const input = request();
    const first = start(input);
    first.decoder.acceptInteraction({
      id: 'int-deferred-1',
      status: 'requires_action',
      service_tier: 'deferred',
      steps: [
        { type: 'user_input', content: [{ type: 'text', text: 'Old user turn' }] },
        { type: 'model_output', content: [{ type: 'text', text: 'OLD_HISTORY_SHOULD_NOT_LEAK' }] },
        { type: 'user_input', content: [{ type: 'text', text: 'Current user turn' }] },
        { type: 'thought', signature: 'sig-1' },
        callStep('def-call-1', 'lore-1'),
      ],
      usage: { total_input_tokens: 100, total_output_tokens: 20, total_thought_tokens: 10 },
    });
    const firstOut = first.decoder.finish();
    expect(firstOut.status).toBe('tool_calls');
    expect(firstOut.text).toBe('');
    expect(firstOut.toolCalls).toEqual([
      { id: 'def-call-1', name: 'knowledge.read', arguments: { ids: ['lore-1'] } },
    ]);
    expect(firstOut.usage.raw).toMatchObject({ service_tier: 'deferred' });

    const second = start(continued(input, firstOut));
    second.decoder.acceptInteraction({
      id: 'int-deferred-2',
      status: 'completed',
      service_tier: 'deferred',
      steps: [
        { type: 'user_input', content: [{ type: 'text', text: 'Current user turn' }] },
        { type: 'thought', signature: 'sig-1' },
        callStep('def-call-1', 'lore-1'),
        {
          type: 'function_result',
          call_id: 'def-call-1',
          name: 'knowledge.read',
          result: '{"text":"Read lore-1"}',
        },
        { type: 'model_output', content: [{ type: 'text', text: 'Fresh deferred reply.' }] },
      ],
      usage: { total_input_tokens: 150, total_output_tokens: 30 },
    });
    const secondOut = second.decoder.finish();
    expect(secondOut).toMatchObject({
      status: 'completed',
      text: 'Fresh deferred reply.',
      toolCalls: [],
      usage: { inputTokens: 150, outputTokens: 30 },
    });
  });

  test('keeps entirely missing usage unknown and retains observed thought tokens without inventing missing raw fields', () => {
    const first = start().decoder;
    acceptSteps(first, [{ type: 'model_output', content: [{ type: 'text', text: 'Story.' }] }]);
    expect(first.finish().usage).toEqual({
      inputTokens: null,
      outputTokens: null,
      costUsd: null,
      priceRevision: null,
      raw: null,
    });
    const second = start().decoder;
    acceptSteps(
      second,
      [{ type: 'model_output', content: [{ type: 'text', text: 'Story.' }] }],
      'completed',
      { usage: { total_input_tokens: 3, total_thought_tokens: 9 } }
    );
    expect(second.finish().usage).toEqual({
      inputTokens: 3,
      outputTokens: 9,
      costUsd: null,
      priceRevision: null,
      raw: { total_input_tokens: 3, total_thought_tokens: 9 },
    });
  });

  test.each(['SAFETY', 'MODEL_ARMOR', 'JAILBREAK'])(
    'returns explicit %s refusal and preserves usage',
    (reason) => {
      const { decoder } = start();
      acceptSteps(
        decoder,
        [{ type: 'model_output', content: [{ type: 'text', text: 'Observed pre-block text.' }] }],
        'failed',
        {
          errors: [{ code: reason.toLowerCase(), message: 'Private provider details' }],
          usage: { total_input_tokens: 8, total_output_tokens: 2 },
        }
      );
      const out = decoder.finish();
      expect(out).toMatchObject({
        status: 'refused',
        refusal: reason,
        text: 'Observed pre-block text.',
        usage: { inputTokens: 8, outputTokens: 2, costUsd: null },
      });
      expect(JSON.stringify(out)).not.toContain('Private provider details');
    }
  );

  test('coalesces streaming refusal error event with trailing interaction.completed usage while preserving streamed prose', () => {
    const { decoder } = start();
    decoder.accept({ event_type: 'step.start', index: 0, step: { type: 'model_output' } });
    decoder.accept({
      event_type: 'step.delta',
      index: 0,
      delta: { type: 'text', text: 'First paragraph. ' },
    });
    decoder.accept({
      event_type: 'step.delta',
      index: 0,
      delta: { type: 'text', text: 'Second paragraph before cutoff.' },
    });
    decoder.accept({
      event_type: 'error',
      error: { code: 'prohibited_content', message: 'Hidden detail' },
    });
    decoder.accept({
      event_type: 'interaction.completed',
      interaction: {
        id: 'int-refusal-tail',
        status: 'failed',
        usage: { total_input_tokens: 12, total_output_tokens: 9 },
      },
    });
    const out = decoder.finish();
    expect(out).toMatchObject({
      status: 'refused',
      refusal: 'PROHIBITED_CONTENT',
      text: 'First paragraph. Second paragraph before cutoff.',
      error: null,
      usage: { inputTokens: 12, outputTokens: 9, costUsd: null },
    });
    expect(() =>
      decoder.accept({
        event_type: 'interaction.completed',
        interaction: { id: 'int-dup', status: 'completed' },
      })
    ).toThrow('VERTEX_DUPLICATE_TERMINAL');
  });

  test.each(['PROHIBITED_CONTENT', 'BLOCKLIST', 'JAILBREAK', 'IMAGE_PROHIBITED_CONTENT'])(
    'records zero tokens when %s blocks input before any step or reported usage',
    (code) => {
      const { decoder } = start();
      decoder.accept({
        event_type: 'interaction.created',
        interaction: { id: 'int-input-block', status: 'in_progress' },
      });
      decoder.accept({
        event_type: 'error',
        error: { code: code.toLowerCase(), message: 'Input blocked: policy' },
      });
      expect(decoder.finish()).toMatchObject({
        status: 'refused',
        refusal: code,
        text: '',
        error: null,
        usage: { inputTokens: 0, outputTokens: 0, costUsd: null, raw: null, priceRevision: null },
      });
    }
  );

  test('keeps usage unknown when PROHIBITED_CONTENT arrives after streamed output or when SAFETY omits usage', () => {
    const midstream = start().decoder;
    midstream.accept({ event_type: 'step.start', index: 0, step: { type: 'model_output' } });
    midstream.accept({
      event_type: 'step.delta',
      index: 0,
      delta: { type: 'text', text: 'Partial before cutoff.' },
    });
    midstream.accept({
      event_type: 'error',
      error: { code: 'prohibited_content', message: 'Blocked midstream' },
    });
    expect(midstream.finish()).toMatchObject({
      status: 'refused',
      refusal: 'PROHIBITED_CONTENT',
      usage: { inputTokens: null, outputTokens: null, raw: null },
    });

    const safetyDeferred = start().decoder;
    safetyDeferred.acceptInteraction({
      id: 'int-safety-no-usage',
      status: 'failed',
      errors: [{ code: 'safety', message: 'Blocked by safety filter' }],
    });
    expect(safetyDeferred.finish()).toMatchObject({
      status: 'refused',
      refusal: 'SAFETY',
      usage: { inputTokens: null, outputTokens: null, raw: null },
    });
  });

  test('incomplete status remains partial with MAX_TOKENS even with a complete-looking tool call', () => {
    const { decoder } = start();
    acceptSteps(
      decoder,
      [
        { type: 'model_output', content: [{ type: 'text', text: 'Partial.' }] },
        callStep('native-A'),
      ],
      'incomplete'
    );
    expect(decoder.finish()).toMatchObject({
      status: 'partial',
      text: 'Partial.',
      toolCalls: [],
      error: { code: 'MAX_TOKENS' },
    });
  });

  test.each(['MALFORMED_FUNCTION_CALL', 'INTERNAL_ERROR'])(
    'reports failed error code %s as a terminal error',
    (reason) => {
      const { decoder } = start();
      acceptSteps(
        decoder,
        [{ type: 'model_output', content: [{ type: 'text', text: 'Retained.' }] }],
        'failed',
        { errors: [{ code: reason, message: 'hidden' }] }
      );
      expect(decoder.finish()).toMatchObject({
        status: 'error',
        text: 'Retained.',
        error: { code: reason },
      });
    }
  );

  test('requires a terminal signal at EOF and never promotes empty or thought-only completion', () => {
    const { decoder } = start();
    acceptSteps(
      decoder,
      [{ type: 'model_output', content: [{ type: 'text', text: 'Unfinished.' }] }],
      null
    );
    expect(() => decoder.finish()).toThrow('UNEXPECTED_EOF');
    expect(decoder.snapshot()).toMatchObject({
      status: 'partial',
      text: 'Unfinished.',
      error: { code: 'UNEXPECTED_EOF' },
    });
    for (const steps of [[], [{ type: 'thought', signature: 'sig-only' }]]) {
      const other = start().decoder;
      acceptSteps(other, steps, 'completed');
      expect(other.finish()).toMatchObject({
        status: 'error',
        text: '',
        error: { code: 'EMPTY_COMPLETION' },
      });
    }
  });

  test('rejects duplicate call IDs within a response and across provider turns', () => {
    const input = request();
    const first = start(input);
    expect(() =>
      acceptSteps(first.decoder, [callStep('duplicate'), callStep('duplicate')], 'requires_action')
    ).toThrow('DUPLICATE_TOOL_ID');
    expect(first.decoder.snapshot().status).not.toBe('tool_calls');

    const valid = start(input);
    acceptSteps(valid.decoder, [callStep('native-A')], 'requires_action');
    const second = start(continued(input, valid.decoder.finish()));
    expect(() => acceptSteps(second.decoder, [callStep('native-A')], 'requires_action')).toThrow(
      'DUPLICATE_TOOL_ID'
    );
  });

  test.each([
    { value: { unknown: true }, code: 'INVALID_VERTEX_EVENT' },
    {
      value: {
        event_type: 'step.start',
        index: 0,
        step: { type: 'function_call', name: 'knowledge.read', arguments: '{"ids":["lore-1"]}' },
      },
      code: 'INVALID_TOOL_ARGUMENTS',
    },
    {
      value: {
        event_type: 'interaction.completed',
        interaction: {
          id: 'int-bad-usage',
          status: 'completed',
          usage: { total_input_tokens: -1 },
        },
      },
      code: 'INVALID_USAGE',
    },
    {
      value: {
        event_type: 'error',
        error: { code: 'internal_error', message: 'PRIVATE_REMOTE_DETAILS' },
      },
      code: 'VERTEX_PROVIDER_ERROR',
    },
  ])('fails explicitly on malformed event %#', ({ value, code }) => {
    const { decoder } = start();
    expect(() => decoder.accept(value)).toThrow(code);
    expect(decoder.snapshot().error?.code).toBe(code);
    expect(() => decoder.finish()).toThrow(VertexProtocolError);
    expect(JSON.stringify(decoder.snapshot())).not.toContain('PRIVATE_REMOTE_DETAILS');
  });

  test('rejects new steps and duplicate terminals after interaction.completed', () => {
    const first = start().decoder;
    acceptSteps(first, [{ type: 'model_output', content: [{ type: 'text', text: 'Done.' }] }]);
    expect(() =>
      first.accept({
        event_type: 'step.start',
        index: 1,
        step: { type: 'model_output', content: [{ type: 'text', text: 'Unexpected.' }] },
      })
    ).toThrow('VERTEX_EVENT_AFTER_FINISH');

    const second = start().decoder;
    acceptSteps(second, [{ type: 'model_output', content: [{ type: 'text', text: 'Done.' }] }]);
    expect(() =>
      second.accept({
        event_type: 'interaction.completed',
        interaction: { id: 'int-dup', status: 'completed' },
      })
    ).toThrow('VERTEX_DUPLICATE_TERMINAL');
  });
});

test('vertex-gemini-v1 replays a tool image once across later rounds', () => {
  const protocol = 'vertex-gemini-v1' as const;
  const input = request();
  const first = encodeVertex(input, protocol);
  const decoder = new VertexDecoder(first.context);
  acceptSteps(decoder, [callStep('call-1')], 'requires_action');
  const secondInput = continued(input, decoder.finish());
  const hash = 'a'.repeat(64);
  secondInput.toolImages = [
    {
      callId: 'call-1',
      images: [
        {
          hash,
          mime: 'image/webp',
          name: 'portrait',
          width: 1,
          height: 1,
          input: { hash, width: 1, height: 1 },
        },
      ],
    },
  ];
  const second = encodeVertex(secondInput, protocol);
  expect(JSON.stringify(second.body).split('uimori-image://')).toHaveLength(2);
  const decoder2 = new VertexDecoder(second.context);
  acceptSteps(decoder2, [callStep('call-2')], 'requires_action');
  const third = encodeVertex(continued(secondInput, decoder2.finish()), protocol);
  expect(JSON.stringify(third.body).split('uimori-image://')).toHaveLength(2);
  expect(JSON.stringify(third.context)).not.toContain('data:image');
});

describe('Gemini Interactions decoder reconciliation and model hints', () => {
  test('collects inline annotations on text deltas and backfills terminal annotations and thought signature', () => {
    const searchReq: ProviderRequest = {
      ...request(),
      role: 'main',
      modelId: 'gemini-4-neon',
      webSearch: true,
      stable: { contract: 'Answer with citations.', tools: [] },
      input: { task: 'Check lighthouse history.', controls: { purpose: 'web-search' } },
    };
    const encodedInline = encodeVertex(searchReq, 'vertex-gemini-v1');
    const inlineDecoder = new VertexDecoder(encodedInline.context);
    inlineDecoder.accept({
      event_type: 'step.start',
      index: 0,
      step: { type: 'model_output' },
    });
    inlineDecoder.accept({
      event_type: 'step.delta',
      index: 0,
      delta: {
        type: 'text',
        text: 'Built in 1892.',
        annotations: [
          {
            type: 'url_citation',
            url: 'https://example.com/lighthouse',
            title: 'Lighthouse Archive',
            start_index: 0,
            end_index: 14,
          },
        ],
      },
    });
    inlineDecoder.accept({
      event_type: 'interaction.completed',
      interaction: { id: 'int-inline-ann', status: 'completed' },
    });
    const inlineResult = inlineDecoder.finish();
    expect(inlineResult.webSearch?.sources).toEqual([
      { url: 'https://example.com/lighthouse', title: 'Lighthouse Archive' },
    ]);
    expect(inlineResult.text).toContain('[Lighthouse Archive](<https://example.com/lighthouse>)');

    const encodedBackfill = encodeVertex(
      { ...searchReq, thoughtSummary: true },
      'vertex-gemini-v1'
    );
    const backfillDecoder = new VertexDecoder(encodedBackfill.context, { thoughtSummary: true });
    backfillDecoder.accept({ event_type: 'step.start', index: 0, step: { type: 'thought' } });
    backfillDecoder.accept({
      event_type: 'step.delta',
      index: 0,
      delta: { type: 'thought_summary', content: { type: 'text', text: 'Checking archive' } },
    });
    backfillDecoder.accept({ event_type: 'step.stop', index: 0 });
    backfillDecoder.accept({ event_type: 'step.start', index: 1, step: { type: 'model_output' } });
    backfillDecoder.accept({
      event_type: 'step.delta',
      index: 1,
      delta: { type: 'text', text: 'Restored in 1934.' },
    });
    backfillDecoder.accept({ event_type: 'step.stop', index: 1 });
    backfillDecoder.accept({
      event_type: 'interaction.completed',
      interaction: {
        id: 'int-backfill',
        status: 'completed',
        steps: [
          { type: 'user_input', content: [{ type: 'text', text: 'Check lighthouse history.' }] },
          { type: 'thought', signature: 'TERMINAL_SIG_1' },
          {
            type: 'model_output',
            content: [
              {
                type: 'text',
                text: 'Restored in 1934.',
                annotations: [
                  {
                    type: 'url_citation',
                    url: 'https://example.com/restoration',
                    title: 'Restoration Log',
                    start_index: 0,
                    end_index: 17,
                  },
                ],
              },
            ],
          },
        ],
      },
    });
    const backfillResult = backfillDecoder.finish();
    expect(backfillResult.text).toContain('[Restoration Log](<https://example.com/restoration>)');
    expect(backfillResult.webSearch?.sources).toEqual([
      { url: 'https://example.com/restoration', title: 'Restoration Log' },
    ]);
    expect(JSON.stringify(backfillResult.opaqueState)).toContain('TERMINAL_SIG_1');

    const callBackfill = start(request());
    callBackfill.decoder.accept({
      event_type: 'step.start',
      index: 0,
      step: { type: 'function_call', name: 'knowledge.read', arguments: {} },
    });
    callBackfill.decoder.accept({ event_type: 'step.stop', index: 0 });
    callBackfill.decoder.accept({
      event_type: 'interaction.completed',
      interaction: {
        id: 'int-call-backfill',
        status: 'requires_action',
        steps: [
          { type: 'user_input', content: [{ type: 'text', text: 'Continue' }] },
          {
            type: 'function_call',
            id: 'fc-terminal-1',
            name: 'knowledge.read',
            arguments: { id: 'lore-1' },
          },
        ],
      },
    });
    const callBackfillResult = callBackfill.decoder.finish();
    expect(callBackfillResult.status).toBe('tool_calls');
    expect(callBackfillResult.toolCalls).toEqual([
      { id: 'fc-terminal-1', name: 'knowledge.read', arguments: { id: 'lore-1' } },
    ]);
  });

  test('reports Interactions wire path for direct Gemini protocols while keeping Vercel gateway path', () => {
    expect(thinkingWireField('vertex-gemini-v1')).toBe('generation_config.thinking_level');
    expect(thinkingWireField('google-gemini-v1')).toBe('generation_config.thinking_level');
    expect(
      modelHints({ protocol: 'vertex-gemini-v1', catalog: [] }, 'gemini-4-carbon').thinking?.wire
    ).toBe('generation_config.thinking_level');
    expect(
      modelHints({ protocol: 'vercel-chat-v1', catalog: [] }, 'google/gemini-4-carbon').thinking
        ?.wire
    ).toBe('providerOptions.google.thinkingConfig.thinkingLevel');
  });
});
