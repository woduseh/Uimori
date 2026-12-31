import fc from 'fast-check';
import { describe, expect, test } from 'vitest';
import { AnthropicDecoder, encodeAnthropic } from '../core/anthropic-protocol.js';
import { encodeChat, ChatDecoder } from '../core/openai-chat-protocol.js';
import { encodeResponses, ResponsesDecoder } from '../core/openai-protocol.js';
import { buildPrefixFingerprint, diffPrefixFingerprints } from '../core/prefix-fingerprint.js';
import { ProviderContractError } from '../core/provider-errors.js';
import { requestImages } from '../core/provider-image-reference.js';
import { validateRequest } from '../core/provider-request.js';
import { createPublicTextProgress } from '../core/provider-progress.js';
import type { Json, ProviderRequest, ProviderResult } from '../core/transport.js';
import { VertexDecoder } from '../core/vertex-decoder.js';
import { encodeVertex } from '../core/vertex-protocol.js';
import { consumeSse } from '../core/provider-sse.js';
import { pbtOptions } from './fixtures/pbt.js';

function baseRequest(overrides: Partial<ProviderRequest> = {}): ProviderRequest {
  return {
    role: 'main',
    modelId: 'claude-sonnet-4-6',
    generation: { maxOutputTokens: 1024, temperature: null },
    stable: {
      contract: 'System contract.',
      tools: [
        {
          name: 'read.scene',
          description: 'Read a scene.',
          inputSchema: { type: 'object', properties: { id: { type: 'string' } } },
        },
        {
          name: 'skills.list',
          description: 'List available skills.',
          inputSchema: { type: 'object', properties: {} },
        },
      ],
    },
    input: { task: 'Continue the story.', controls: {} },
    ...overrides,
  };
}

function splitStringByPoints(text: string, points: number[]): string[] {
  if (points.length === 0) return [text];
  const cuts = [...new Set(points.map((p) => Math.max(0, Math.min(text.length, p))))].sort(
    (a, b) => a - b
  );
  const parts: string[] = [];
  let prev = 0;
  for (const cut of cuts) {
    parts.push(text.slice(prev, cut));
    prev = cut;
  }
  parts.push(text.slice(prev));
  return parts;
}

function assertTerminalInvariants(result: ProviderResult, allowedToolNames: Set<string>): void {
  if (result.status === 'tool_calls') {
    expect(result.toolCalls.length).toBeGreaterThan(0);
    expect(result.refusal).toBeNull();
    expect(result.error).toBeNull();
    for (const call of result.toolCalls) {
      expect(allowedToolNames.has(call.name)).toBe(true);
    }
  } else if (result.status === 'refused') {
    expect(result.refusal).not.toBeNull();
    expect(result.toolCalls).toEqual([]);
    const state = result.opaqueState as { pending?: unknown[] } | null;
    if (state && Array.isArray(state.pending)) expect(state.pending).toEqual([]);
  } else if (result.status === 'partial') {
    expect(result.toolCalls).toEqual([]);
    const state = result.opaqueState as { pending?: unknown[] } | null;
    if (state && Array.isArray(state.pending)) expect(state.pending).toEqual([]);
  } else if (result.status === 'completed') {
    expect(result.toolCalls).toEqual([]);
    expect(result.refusal).toBeNull();
    expect(result.error).toBeNull();
  }
}

describe('PBT: validateRequest & providerOptions sandbox', () => {
  test('validateRequest rejects malformed toolImages with ProviderContractError (never uncaught TypeError)', () => {
    const badToolImagesArb = fc.oneof(
      fc.constant('not-an-array'),
      fc.constant(123),
      fc.constant({}),
      fc.constant([null]),
      fc.constant([{ callId: '', images: [] }]),
      fc.constant([{ callId: 'c1', images: 'not-array' }]),
      fc.constant([{ callId: 'c1', images: [{ mime: 'image/png' }] }]),
      fc.constant([
        {
          callId: 'c1',
          images: [{ mime: 'image/svg+xml', input: { hash: 'bad', width: 0, height: -1 } }],
        },
      ])
    );

    fc.assert(
      fc.property(badToolImagesArb, fc.boolean(), (badToolImages, emptyTask) => {
        const req = {
          ...baseRequest({
            input: { task: emptyTask ? '' : 'hello', controls: {} },
          }),
          toolImages: badToolImages,
        };
        let threw: unknown = null;
        try {
          const validated = validateRequest(req);
          // If validateRequest accepted it, downstream requestImages must never crash
          requestImages(validated);
        } catch (err) {
          threw = err;
        }
        expect(threw).toBeInstanceOf(ProviderContractError);
      }),
      pbtOptions(40)
    );
  });

  test('validateRequest rejects non-JSON bootstrap values instead of silently stripping result or coercing NaN', () => {
    const nonJsonBootstrapArb = fc.oneof(
      fc.constant([
        { callId: 'b1', name: 'skills.list', args: {}, result: undefined, denied: false },
      ]),
      fc.constant([
        { callId: 'b1', name: 'skills.list', args: { x: Number.NaN }, result: 'ok', denied: false },
      ]),
      fc.constant([
        {
          callId: 'b1',
          name: 'skills.list',
          args: { x: Number.POSITIVE_INFINITY },
          result: 'ok',
          denied: false,
        },
      ]),
      fc.constant([
        { callId: 'b1', name: 'skills.list', args: {}, result: { bad: Number.NaN }, denied: false },
      ])
    );

    fc.assert(
      fc.property(nonJsonBootstrapArb, (bootstrap) => {
        const req = { ...baseRequest(), bootstrap };
        expect(() => validateRequest(req)).toThrow(ProviderContractError);
      }),
      pbtOptions(20)
    );
  });

  test('providerOptions can never overwrite reserved transport/identity keys on any protocol', () => {
    const optionKeys = fc.dictionary(
      fc.constantFrom(
        'model',
        'stream',
        'store',
        'background',
        'messages',
        'input',
        'stream_options',
        'custom_flag'
      ),
      fc.oneof(fc.string({ maxLength: 20 }), fc.boolean(), fc.integer({ min: 0, max: 10 })),
      { minKeys: 1, maxKeys: 5 }
    );

    fc.assert(
      fc.property(optionKeys, (providerOptions) => {
        // Vertex Interactions
        const vertexReq = baseRequest({
          modelId: 'gemini-4-carbon',
          providerOptions: providerOptions as Record<string, Json>,
        });
        const vBody = encodeVertex(vertexReq, 'vertex-gemini-v1', {
          executionMode: 'realtime',
        }).body as Record<string, Json>;
        expect(vBody.model).toBe('gemini-4-carbon');
        expect(vBody.stream).toBe(true);
        expect(vBody.store).toBe(false);
        expect(vBody.background).toBeUndefined();
        expect(Array.isArray(vBody.input)).toBe(true);

        // Anthropic
        const aBody = encodeAnthropic(
          baseRequest({
            modelId: 'claude-sonnet-4-6',
            providerOptions: providerOptions as Record<string, Json>,
          })
        ).body as Record<string, Json>;
        expect(aBody.model).toBe('claude-sonnet-4-6');
        expect(aBody.stream).toBe(true);
        expect(Array.isArray(aBody.messages)).toBe(true);

        // OpenAI Responses
        const rBody = encodeResponses(
          baseRequest({
            modelId: 'gpt-6.2',
            providerOptions: providerOptions as Record<string, Json>,
          })
        ).body as Record<string, Json>;
        expect(rBody.model).toBe('gpt-6.2');
        expect(rBody.stream).toBe(true);
        expect(rBody.store).toBe(false);
        expect(Array.isArray(rBody.input)).toBe(true);

        // OpenAI Chat
        const cBody = encodeChat(
          baseRequest({
            modelId: 'gpt-6.2',
            providerOptions: providerOptions as Record<string, Json>,
          }),
          'openai-chat-v1'
        ).body as Record<string, Json>;
        expect(cBody.model).toBe('gpt-6.2');
        expect(cBody.stream).toBe(true);
        expect(cBody.stream_options).toEqual({ include_usage: true });
        expect(Array.isArray(cBody.messages)).toBe(true);
      }),
      pbtOptions(60)
    );
  });
});

describe('PBT: SSE consumeSse byte-boundary invariance', () => {
  test('arbitrary byte-level chunk splitting preserves decoded SSE events identically', async () => {
    const payloadArb = fc.record({
      n: fc.integer({ min: -100, max: 100 }),
      text: fc.string({ unit: 'grapheme', maxLength: 30 }),
    });

    await fc.assert(
      fc.asyncProperty(
        fc.array(payloadArb, { minLength: 1, maxLength: 8 }),
        fc.constantFrom('\n', '\r\n', '\r'),
        fc.array(fc.integer({ min: 1, max: 16 }), { minLength: 1, maxLength: 20 }),
        async (events, eol, chunkSizes) => {
          const raw =
            events
              .map((ev) => `: keepalive${eol}data: ${JSON.stringify(ev)}${eol}${eol}`)
              .join('') + `data: [DONE]${eol}${eol}`;
          const bytes = new TextEncoder().encode(raw);

          const readStream = async (chunks: Uint8Array[]) => {
            const received: unknown[] = [];
            const stream = new ReadableStream<Uint8Array>({
              start(controller) {
                for (const chunk of chunks) controller.enqueue(chunk);
                controller.close();
              },
            });
            await consumeSse(
              stream.getReader(),
              (value) => {
                received.push(value);
                return false;
              },
              new AbortController().signal,
              true
            );
            return received;
          };

          const single = await readStream([bytes]);
          const split: Uint8Array[] = [];
          let offset = 0;
          let sizeIdx = 0;
          while (offset < bytes.byteLength) {
            const size = chunkSizes[sizeIdx % chunkSizes.length]!;
            split.push(bytes.subarray(offset, Math.min(bytes.byteLength, offset + size)));
            offset += size;
            sizeIdx++;
          }
          const multi = await readStream(split);
          expect(multi).toEqual(single);
          expect(multi).toEqual([...events, '[DONE]']);
        }
      ),
      pbtOptions(60)
    );
  });
});

describe('PBT: Decoder delta-splitting, salvage, status partition, usage & fault stickiness', () => {
  test('AnthropicDecoder: arbitrary delta splitting (including empty partial_json) preserves text, tool calls, and monotonic public text', async () => {
    const req = baseRequest({ modelId: 'claude-sonnet-4-6' });
    const encoded = encodeAnthropic(req);

    await fc.assert(
      fc.asyncProperty(
        fc.string({ minLength: 1, maxLength: 40 }),
        fc.array(fc.integer({ min: 0, max: 40 }), { maxLength: 6 }),
        fc.record({ id: fc.string({ maxLength: 12 }) }),
        fc.array(fc.integer({ min: 0, max: 40 }), { maxLength: 6 }),
        fc.boolean(),
        async (prose, textCuts, toolArgs, jsonCuts, zeroArgTool) => {
          const decoder = new AnthropicDecoder(encoded.context);
          const streamed: string[] = [];
          const progress = createPublicTextProgress(req, 'anthropic-messages-v1', {
            signal: new AbortController().signal,
            onProgress: (delta) => {
              streamed.push(delta.text);
            },
          });
          const push = async (ev: unknown) => {
            const upd = decoder.accept(ev);
            if (upd !== undefined) await progress(upd);
          };

          await push({
            type: 'message_start',
            message: {
              id: 'msg-1',
              type: 'message',
              role: 'assistant',
              model: 'claude-sonnet-4-6',
              content: [],
              stop_reason: null,
              usage: { input_tokens: 100, output_tokens: 1, cache_read_input_tokens: 20 },
            },
          });

          // Text block 0
          await push({
            type: 'content_block_start',
            index: 0,
            content_block: { type: 'text', text: '' },
          });
          for (const part of splitStringByPoints(prose, textCuts)) {
            await push({
              type: 'content_block_delta',
              index: 0,
              delta: { type: 'text_delta', text: part },
            });
          }
          await push({ type: 'content_block_stop', index: 0 });

          // Tool block 1 (either 0-arg with empty partial_json or JSON split at random points)
          const toolName = zeroArgTool ? 'skills_list' : 'read_scene';
          await push({
            type: 'content_block_start',
            index: 1,
            content_block: { type: 'tool_use', id: 'call-1', name: toolName, input: {} },
          });
          const rawJson = zeroArgTool ? '' : JSON.stringify(toolArgs);
          const jsonParts = zeroArgTool ? [''] : splitStringByPoints(rawJson, jsonCuts);
          for (const part of jsonParts) {
            await push({
              type: 'content_block_delta',
              index: 1,
              delta: { type: 'input_json_delta', partial_json: part },
            });
          }
          await push({ type: 'content_block_stop', index: 1 });

          // message_delta with null optional usage fields must not wipe prior input_tokens
          await push({
            type: 'message_delta',
            delta: { stop_reason: 'tool_use', stop_sequence: null },
            usage: { input_tokens: null, cache_read_input_tokens: null, output_tokens: 15 },
          });
          await push({ type: 'message_stop' });

          const result = decoder.finish();
          progress.finish(result.text);
          expect(streamed.join('')).toBe(prose);
          assertTerminalInvariants(result, new Set(['read.scene', 'skills.list']));
          expect(result.status).toBe('tool_calls');
          expect(result.text).toBe(prose);
          expect(result.toolCalls).toEqual([
            {
              id: 'call-1',
              name: zeroArgTool ? 'skills.list' : 'read.scene',
              arguments: zeroArgTool ? {} : toolArgs,
            },
          ]);
          expect(result.usage.inputTokens).toBe(120);
          expect(result.usage.outputTokens).toBe(15);
        }
      ),
      pbtOptions(80)
    );
  });

  test('AnthropicDecoder & ResponsesDecoder never leak toolCalls/pending on refused or partial results', () => {
    const allowed = new Set(['read.scene', 'skills.list']);

    fc.assert(
      fc.property(
        fc.constantFrom('max_tokens', 'refusal') as fc.Arbitrary<'max_tokens' | 'refusal'>,
        fc.string({ minLength: 1, maxLength: 30 }),
        (stopReason, prose) => {
          // Anthropic: closed tool_use at index 0 + truncated/refused stop_reason
          const aEnc = encodeAnthropic(baseRequest({ modelId: 'claude-sonnet-4-6' }));
          const aDec = new AnthropicDecoder(aEnc.context);
          aDec.accept({
            type: 'message_start',
            message: {
              id: 'msg-a',
              type: 'message',
              role: 'assistant',
              model: 'claude-sonnet-4-6',
              content: [],
              stop_reason: null,
              usage: { input_tokens: 10, output_tokens: 1 },
            },
          });
          aDec.accept({
            type: 'content_block_start',
            index: 0,
            content_block: { type: 'text', text: '' },
          });
          aDec.accept({
            type: 'content_block_delta',
            index: 0,
            delta: { type: 'text_delta', text: prose },
          });
          aDec.accept({ type: 'content_block_stop', index: 0 });
          aDec.accept({
            type: 'content_block_start',
            index: 1,
            content_block: { type: 'tool_use', id: 'c1', name: 'read_scene', input: {} },
          });
          aDec.accept({
            type: 'content_block_delta',
            index: 1,
            delta: { type: 'input_json_delta', partial_json: '{"id":"1"}' },
          });
          aDec.accept({ type: 'content_block_stop', index: 1 });
          aDec.accept({
            type: 'message_delta',
            delta: { stop_reason: stopReason, stop_sequence: null },
            usage: { output_tokens: 10 },
          });
          aDec.accept({ type: 'message_stop' });
          const aRes = aDec.finish();
          expect(aRes.status).toBe(stopReason === 'refusal' ? 'refused' : 'partial');
          assertTerminalInvariants(aRes, allowed);

          // OpenAI Responses: completed refusal + function_call OR output_item.done + response.failed/incomplete
          const rEnc = encodeResponses(baseRequest({ modelId: 'gpt-6.2' }));
          const rDec = new ResponsesDecoder(rEnc.context);
          rDec.accept({
            type: 'response.created',
            response: { id: 'resp-1', status: 'in_progress' },
          });
          if (stopReason === 'refusal') {
            rDec.accept({
              type: 'response.completed',
              response: {
                id: 'resp-1',
                status: 'completed',
                output: [
                  {
                    type: 'message',
                    id: 'm1',
                    role: 'assistant',
                    status: 'completed',
                    content: [{ type: 'refusal', refusal: 'Cannot comply.' }],
                  },
                  {
                    type: 'function_call',
                    id: 'fc_1',
                    call_id: 'call_1',
                    name: 'read_scene',
                    arguments: '{"id":"1"}',
                    status: 'completed',
                  },
                ],
                usage: { input_tokens: 10, output_tokens: 5 },
              },
            });
            const rRes = rDec.finish();
            expect(rRes.status).toBe('refused');
            assertTerminalInvariants(rRes, allowed);
          } else {
            rDec.accept({
              type: 'response.output_item.done',
              output_index: 0,
              item: {
                type: 'function_call',
                id: 'fc_1',
                call_id: 'call_1',
                name: 'read_scene',
                arguments: '{"id":"1"}',
                status: 'completed',
              },
            });
            rDec.accept({
              type: 'response.output_item.added',
              output_index: 1,
              item: {
                type: 'message',
                id: 'm1',
                role: 'assistant',
                status: 'in_progress',
                content: [],
              },
            });
            rDec.accept({
              type: 'response.content_part.added',
              output_index: 1,
              item_id: 'm1',
              content_index: 0,
              part: { type: 'output_text', text: '' },
            });
            rDec.accept({
              type: 'response.output_text.delta',
              output_index: 1,
              item_id: 'm1',
              content_index: 0,
              delta: prose,
            });
            rDec.accept({
              type: 'response.incomplete',
              response: {
                id: 'resp-1',
                status: 'incomplete',
                incomplete_details: { reason: 'max_output_tokens' },
                output: [],
                usage: { input_tokens: 10, output_tokens: 5 },
              },
            });
            const rRes = rDec.finish();
            expect(rRes.status).toBe('partial');
            expect(rRes.text).toBe(prose);
            assertTerminalInvariants(rRes, allowed);
          }
        }
      ),
      pbtOptions(40)
    );
  });

  test('VertexDecoder: salvages prose on truncated tool JSON during incomplete/refusal, validates tool names, reconciles unstreamed steps, and handles null usage safely', () => {
    const allowed = new Set(['read.scene', 'skills.list']);

    // 1. Truncated tool JSON under incomplete/refusal must salvage prose, not throw INVALID_TOOL_ARGUMENTS
    fc.assert(
      fc.property(
        fc.string({ minLength: 1, maxLength: 30 }).filter((s) => s.trim().length > 0),
        fc.constantFrom('{"id":', '{', '{"id":"unterminated'),
        fc.constantFrom('incomplete', 'budget_exceeded') as fc.Arbitrary<
          'incomplete' | 'budget_exceeded'
        >,
        (prose, truncatedJson, terminalStatus) => {
          const enc = encodeVertex(
            baseRequest({ modelId: 'gemini-4-carbon' }),
            'vertex-gemini-v1',
            {
              executionMode: 'realtime',
            }
          );
          const dec = new VertexDecoder(enc.context);
          dec.accept({ event_type: 'interaction.created', interaction: { status: 'in_progress' } });
          dec.accept({
            event_type: 'step.start',
            index: 0,
            step: { type: 'model_output', content: [] },
          });
          dec.accept({ event_type: 'step.delta', index: 0, delta: { type: 'text', text: prose } });
          dec.accept({ event_type: 'step.stop', index: 0 });
          dec.accept({
            event_type: 'step.start',
            index: 1,
            step: { type: 'function_call', name: 'read.scene', id: 'fc1' },
          });
          dec.accept({
            event_type: 'step.delta',
            index: 1,
            delta: { type: 'arguments_delta', arguments: truncatedJson },
          });
          dec.accept({ event_type: 'step.stop', index: 1 });
          dec.accept({
            event_type: 'interaction.completed',
            interaction: {
              status: terminalStatus,
              usage: { total_input_tokens: 50, total_output_tokens: 12, total_cached_tokens: null },
              steps: [],
            },
          });
          const res = dec.finish();
          expect(res.status).toBe('partial');
          expect(res.text).toBe(prose);
          expect(res.error?.code).toBe('MAX_TOKENS');
          assertTerminalInvariants(res, allowed);
        }
      ),
      pbtOptions(40)
    );

    // 2. Unknown hallucinated tool name must be rejected
    const encNoTools = encodeVertex(
      baseRequest({
        modelId: 'gemini-4-carbon',
        stable: { contract: 'System.', tools: [] },
      }),
      'vertex-gemini-v1',
      { executionMode: 'realtime' }
    );
    const decUnknown = new VertexDecoder(encNoTools.context);
    expect(() => {
      decUnknown.accept({
        event_type: 'interaction.completed',
        interaction: {
          status: 'requires_action',
          steps: [{ type: 'function_call', id: 'c1', name: 'hallucinated.tool', arguments: {} }],
        },
      });
      decUnknown.finish();
    }).toThrow();

    // 3. Streamed thought followed by unstreamed model_output in interaction.completed must not drop the answer
    const encReconcile = encodeVertex(
      baseRequest({ modelId: 'gemini-4-carbon' }),
      'vertex-gemini-v1',
      { executionMode: 'realtime' }
    );
    const decReconcile = new VertexDecoder(encReconcile.context);
    decReconcile.accept({
      event_type: 'step.start',
      index: 0,
      step: { type: 'thought', summary: [] },
    });
    decReconcile.accept({
      event_type: 'step.delta',
      index: 0,
      delta: { type: 'thought_summary', content: { type: 'text', text: 'thinking...' } },
    });
    decReconcile.accept({
      event_type: 'step.stop',
      index: 0,
      usage: { total_input_tokens: 40, total_thought_tokens: 10 },
    });
    decReconcile.accept({
      event_type: 'interaction.completed',
      interaction: {
        status: 'completed',
        usage: null,
        steps: [
          { type: 'user_input', content: [{ type: 'text', text: 'Continue' }] },
          { type: 'thought', summary: [{ type: 'text', text: 'thinking...' }], signature: 'sig-1' },
          { type: 'model_output', content: [{ type: 'text', text: 'Final answer.' }] },
        ],
      },
    });
    const reconciled = decReconcile.finish();
    expect(reconciled.status).toBe('completed');
    expect(reconciled.text).toBe('Final answer.');
    expect(reconciled.usage.inputTokens).toBe(40);

    // 4. Empty arguments_delta must not clobber pre-populated step.start arguments
    const encClobber = encodeVertex(
      baseRequest({ modelId: 'gemini-4-carbon' }),
      'vertex-gemini-v1',
      { executionMode: 'realtime' }
    );
    const decClobber = new VertexDecoder(encClobber.context);
    decClobber.accept({
      event_type: 'step.start',
      index: 0,
      step: { type: 'function_call', id: 'c1', name: 'read.scene', arguments: { id: 'scene-7' } },
    });
    decClobber.accept({
      event_type: 'step.delta',
      index: 0,
      delta: { type: 'arguments_delta', arguments: '' },
    });
    decClobber.accept({ event_type: 'step.stop', index: 0 });
    decClobber.accept({
      event_type: 'interaction.completed',
      interaction: { status: 'requires_action', steps: [] },
    });
    const clobberRes = decClobber.finish();
    expect(clobberRes.toolCalls).toEqual([
      { id: 'c1', name: 'read.scene', arguments: { id: 'scene-7' } },
    ]);
  });

  test('ChatDecoder ignores empty finish_reason from proxies, rejects non-strings, and rolls back on finalize errors', () => {
    const enc = encodeChat(baseRequest({ modelId: 'gpt-6.2' }), 'openai-chat-v1');

    // Empty string finish_reason on intermediate chunks (common in OpenAI-compatible proxies) is ignored
    const decEmpty = new ChatDecoder(enc.context);
    decEmpty.accept({
      id: 'chat-1',
      choices: [{ index: 0, delta: { role: 'assistant', content: 'Hi' }, finish_reason: '' }],
    });
    expect(decEmpty.isTerminal()).toBe(false);
    decEmpty.accept({
      id: 'chat-1',
      choices: [{ index: 0, delta: { content: '!' }, finish_reason: 'stop' }],
    });
    decEmpty.accept('[DONE]');
    expect(decEmpty.finish().text).toBe('Hi!');

    // Non-string finish_reason still throws INVALID_FINISH_REASON
    const decBadType = new ChatDecoder(enc.context);
    expect(() =>
      decBadType.accept({
        id: 'chat-1',
        choices: [
          {
            index: 0,
            delta: { role: 'assistant', content: 'Hi' },
            finish_reason: 123 as unknown as string,
          },
        ],
      })
    ).toThrow('INVALID_FINISH_REASON');

    // Atomic rollback: after INVALID_TOOL_ARGUMENTS, finishReason is not committed so [DONE]/finish must still reject
    const decFault = new ChatDecoder(enc.context);
    decFault.accept({
      id: 'chat-2',
      choices: [
        {
          index: 0,
          delta: {
            role: 'assistant',
            tool_calls: [
              {
                index: 0,
                id: 'c1',
                type: 'function',
                function: { name: 'read_scene', arguments: '{bad' },
              },
            ],
          },
          finish_reason: null,
        },
      ],
    });
    expect(() =>
      decFault.accept({
        id: 'chat-2',
        choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
      })
    ).toThrow('INVALID_TOOL_ARGUMENTS');
    expect(() => decFault.accept('[DONE]')).toThrow('MISSING_FINISH_REASON');
    expect(() => decFault.finish()).toThrow('UNEXPECTED_EOF');
  });
});

describe('PBT: Cross-protocol continuation & bootstrap callId uniqueness', () => {
  test('prompt-less chat continuation cannot cross openai-chat-v1 / deepseek-chat-v1 / vercel-chat-v1', () => {
    const protocols = ['openai-chat-v1', 'deepseek-chat-v1', 'vercel-chat-v1'] as const;
    fc.assert(
      fc.property(fc.constantFrom(...protocols), fc.constantFrom(...protocols), (p1, p2) => {
        fc.pre(p1 !== p2);
        const req1 = baseRequest({ modelId: 'shared-model' });
        const enc1 = encodeChat(req1, p1);
        const dec1 = new ChatDecoder(enc1.context);
        dec1.accept({
          id: 'chat-x',
          choices: [
            {
              index: 0,
              delta: {
                role: 'assistant',
                tool_calls: [
                  {
                    index: 0,
                    id: 'call-1',
                    type: 'function',
                    function: { name: 'skills_list', arguments: '{}' },
                  },
                ],
              },
              finish_reason: 'tool_calls',
            },
          ],
        });
        dec1.accept('[DONE]');
        const res1 = dec1.finish();
        const req2: ProviderRequest = {
          ...req1,
          opaqueState: res1.opaqueState,
          input: {
            ...req1.input,
            results: [
              { callId: 'call-1', name: 'skills.list', result: { ok: true }, denied: false },
            ],
          },
        };
        expect(() => encodeChat(req2, p2)).toThrow('OPENAI_CONTINUATION_MISMATCH');
      }),
      pbtOptions(12)
    );
  });

  test('bootstrap callIds are seeded into usedIds so duplicate model tool call IDs are rejected on all 4 protocols', () => {
    const bootId = 'boot-call-42';
    const withBootstrap = (modelId: string) =>
      baseRequest({
        modelId,
        bootstrap: [
          { callId: bootId, name: 'skills.list', args: {}, result: { ok: true }, denied: false },
        ],
      });

    // Anthropic
    const aEnc = encodeAnthropic(withBootstrap('claude-sonnet-4-6'));
    const aDec = new AnthropicDecoder(aEnc.context);
    aDec.accept({
      type: 'message_start',
      message: {
        id: 'm1',
        type: 'message',
        role: 'assistant',
        model: 'claude-sonnet-4-6',
        content: [],
        stop_reason: null,
        usage: { input_tokens: 1, output_tokens: 1 },
      },
    });
    expect(() =>
      aDec.accept({
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'tool_use', id: bootId, name: 'skills_list', input: {} },
      })
    ).toThrow('DUPLICATE_TOOL_ID');

    // OpenAI Responses
    const rEnc = encodeResponses(withBootstrap('gpt-6.2'));
    expect(rEnc.context.usedIds).toContain(bootId);

    // OpenAI Chat
    const cEnc = encodeChat(withBootstrap('gpt-6.2'), 'openai-chat-v1');
    expect(cEnc.context.usedIds).toContain(bootId);

    // Vertex
    const vEnc = encodeVertex(withBootstrap('gemini-4-carbon'), 'vertex-gemini-v1', {
      executionMode: 'realtime',
    });
    expect(vEnc.context.usedIds).toContain(bootId);
  });
});

describe('PBT: prefix-fingerprint algebraic properties & provenance alignment', () => {
  test('pure appends preserve reason=appended within tracking window and preserve all 127 non-overflow prefix blocks past overflow', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 135 }),
        fc.integer({ min: 1, max: 10 }),
        (baseCount, extraCount) => {
          const makeMsgs = (count: number) =>
            Array.from({ length: count }, (_, i) => ({
              role: i % 2 === 0 ? 'user' : 'assistant',
              content: `turn-${i}`,
            }));
          const fp1 = buildPrefixFingerprint('openai-chat-v1', 'gpt-6.2', {
            messages: makeMsgs(baseCount),
          })!;
          const fp2 = buildPrefixFingerprint('openai-chat-v1', 'gpt-6.2', {
            messages: makeMsgs(baseCount + extraCount),
          })!;
          const same = diffPrefixFingerprints(fp1, fp1);
          expect(same.reason).toBe('identical');
          expect(same.matchRatio).toBe(1);

          const diff = diffPrefixFingerprints(fp1, fp2);
          expect(diff.matchedBytes).toBeGreaterThanOrEqual(0);
          expect(diff.matchedBytes).toBeLessThanOrEqual(Math.min(fp1.totalBytes, fp2.totalBytes));
          expect(diff.matchRatio).toBeGreaterThanOrEqual(0);
          expect(diff.matchRatio).toBeLessThanOrEqual(1);
          if (baseCount <= 127) {
            expect(diff.reason).toBe('appended');
            expect(diff.matchedBytes).toBe(fp1.totalBytes);
          } else {
            expect(diff.matchedBlocks).toBe(127);
            expect(diff.divergedAtIndex).toBe(127);
            expect(diff.divergedKind).toBe('overflow');
          }
        }
      ),
      pbtOptions(60)
    );
  });

  test('bootstrap + toolImages preserves exact prompt blockId alignment on Responses and Chat', () => {
    const imageHash = 'a'.repeat(64);
    const req = baseRequest({
      modelId: 'gpt-6.2',
      bootstrap: [
        {
          callId: 'b1',
          name: 'read.scene',
          args: { id: 's1' },
          result: { ok: true },
          denied: false,
        },
      ],
      toolImages: [
        {
          callId: 'b1',
          images: [
            {
              hash: imageHash,
              mime: 'image/webp',
              name: 'preview.webp',
              width: 64,
              height: 64,
              input: { hash: imageHash, width: 64, height: 64 },
            },
          ],
        },
      ],
      prompt: {
        compilerVersion: 'risu-native-prompt-2',
        messages: [
          {
            id: 'm1',
            role: 'user',
            content: [{ type: 'text', text: 'First prompt message' }],
            completion: 'complete',
            provenance: { blockId: 'scene.latest', origin: 'prompt' },
          },
        ],
        cachePlan: [],
        values: {},
      },
    });

    const rEnc = encodeResponses(req);
    const rFp = buildPrefixFingerprint('openai-responses-v1', 'gpt-6.2', rEnc.body, req)!;
    const rBlockIds = rFp.blocks.map((b) => b.blockId);
    expect(rBlockIds).toContain('bootstrap.image');
    expect(rFp.blocks.at(-1)?.blockId).toBe('scene.latest');

    const cEnc = encodeChat(req, 'openai-chat-v1');
    const cFp = buildPrefixFingerprint('openai-chat-v1', 'gpt-6.2', cEnc.body, req)!;
    const cBlockIds = cFp.blocks.map((b) => b.blockId);
    expect(cBlockIds).toContain('bootstrap.image');
    expect(cFp.blocks.at(-1)?.blockId).toBe('scene.latest');
  });

  test('changing tool_choice changes prefix fingerprint fullHash on all 4 protocols', () => {
    const reqAuto = baseRequest({ modelId: 'gpt-6.2', toolChoice: 'auto' });
    const reqNone = baseRequest({ modelId: 'gpt-6.2', toolChoice: 'none' });

    const r1 = buildPrefixFingerprint(
      'openai-responses-v1',
      'gpt-6.2',
      encodeResponses(reqAuto).body,
      reqAuto
    )!;
    const r2 = buildPrefixFingerprint(
      'openai-responses-v1',
      'gpt-6.2',
      encodeResponses(reqNone).body,
      reqNone
    )!;
    expect(r1.fullHash).not.toBe(r2.fullHash);

    const c1 = buildPrefixFingerprint(
      'openai-chat-v1',
      'gpt-6.2',
      encodeChat(reqAuto, 'openai-chat-v1').body,
      reqAuto
    )!;
    const c2 = buildPrefixFingerprint(
      'openai-chat-v1',
      'gpt-6.2',
      encodeChat(reqNone, 'openai-chat-v1').body,
      reqNone
    )!;
    expect(c1.fullHash).not.toBe(c2.fullHash);

    const aAuto = baseRequest({ modelId: 'claude-sonnet-4-6', toolChoice: 'auto' });
    const aNone = baseRequest({ modelId: 'claude-sonnet-4-6', toolChoice: 'none' });
    const a1 = buildPrefixFingerprint(
      'anthropic-messages-v1',
      'claude-sonnet-4-6',
      encodeAnthropic(aAuto).body,
      aAuto
    )!;
    const a2 = buildPrefixFingerprint(
      'anthropic-messages-v1',
      'claude-sonnet-4-6',
      encodeAnthropic(aNone).body,
      aNone
    )!;
    expect(a1.fullHash).not.toBe(a2.fullHash);
  });
});
