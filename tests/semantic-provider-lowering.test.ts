import { describe, expect, test } from 'vitest';
import { AnthropicDecoder, encodeAnthropic } from '../core/anthropic-protocol.js';
import {
  buildCodexNativeRequest,
  buildCodexTurn,
  renderSemanticCodexInput,
} from '../core/codex-protocol.js';
import { encodeChat } from '../core/openai-chat-protocol.js';
import { encodeResponses } from '../core/openai-protocol.js';
import { buildPrefixFingerprint } from '../core/prefix-fingerprint.js';
import {
  NATIVE_HOST_CONTEXT_ID,
  NATIVE_STATIC_HOST_CONTEXT_ID,
  planNativeMessages,
} from '../core/provider-messages.js';
import { isSemanticProviderPrompt, type SemanticProviderPrompt } from '../core/provider-prompt.js';
import type { RequestImage } from '../core/request-images.js';
import {
  compileSemanticPromptIR,
  defaultSemanticCacheAnchors,
  SEMANTIC_PROMPT_IR_VERSION,
  SEMANTIC_STORY_OPENING_TEXT,
  SEMANTIC_TOOL_HISTORY_BLOCK_ID,
  type SemanticBlock,
  type SemanticPromptIR,
} from '../core/semantic-prompt-ir.js';
import type { Json, ProviderRequest, ProviderResult } from '../core/transport.js';
import type { RunSnapshot } from '../core/types.js';
import { encodeVertex, VertexDecoder } from '../core/vertex-protocol.js';
import { buildMainProviderRequest, encodeMainPreview } from '../server/execution/main-request.js';
import { requestLore } from '../server/execution/request-lore.js';
import { runMain } from '../server/execution/model-runner.js';

const rec = (value: Json) => value as Record<string, any>;

const sampleImage: RequestImage = {
  hash: 'c'.repeat(64),
  mime: 'image/webp',
  name: 'scene.webp',
  width: 512,
  height: 512,
  input: { hash: 'd'.repeat(64), width: 256, height: 256 },
};

function makeBlock(
  id: string,
  zone: SemanticBlock['zone'],
  authority: SemanticBlock['authority'],
  stability: SemanticBlock['stability'],
  category: SemanticBlock['category'],
  text: string
): SemanticBlock {
  return {
    id,
    zone,
    authority,
    stability,
    category,
    content: [{ type: 'text', text }],
    provenance: { blockId: id, origin: zone === 'currentInput' ? 'current' : 'prompt' },
  };
}

function makeIR(overrides: Partial<SemanticPromptIR> = {}): SemanticPromptIR {
  const base: SemanticPromptIR = {
    version: SEMANTIC_PROMPT_IR_VERSION,
    constitution: [
      makeBlock(
        'const.core',
        'constitution',
        'creative-policy',
        'session-static',
        'creative-policy',
        'Write literary Korean prose with natural cadence.'
      ),
    ],
    canon: [
      makeBlock(
        'canon.setting',
        'canon',
        'reference',
        'session-static',
        'canon-world',
        '항구 도시 오르카에는 밤마다 안개가 낀다.'
      ),
    ],
    workingMemory: [
      makeBlock(
        'memory.epoch1',
        'workingMemory',
        'derived-memory',
        'epoch-stable',
        'working-memory',
        '두 사람은 부두 창고 앞에서 재회했다.'
      ),
    ],
    immutableTranscript: [
      {
        id: 'turn.u1',
        role: 'user',
        content: [{ type: 'text', text: '서하에게 다가간다.' }],
        provenance: { blockId: 'turn.u1', origin: 'history', sourceRevision: 's-1' },
      },
      {
        id: 'turn.a1',
        role: 'assistant',
        content: [{ type: 'text', text: '서하가 고개를 들었다. "왔네요."' }],
        provenance: { blockId: 'turn.a1', origin: 'history', sourceRevision: 's-2' },
      },
    ],
    turnFrame: {
      context: [
        makeBlock(
          'frame.cast',
          'turnFrame',
          'reference',
          'volatile',
          'turn-context',
          '현재 장면 인물: 서하, 유진'
        ),
      ],
      directives: [
        makeBlock(
          'frame.dir',
          'turnFrame',
          'author-direction',
          'volatile',
          'turn-directive',
          '서하의 망설임을 은근히 드러내 주세요.'
        ),
      ],
    },
    currentInput: makeBlock(
      'input.now',
      'currentInput',
      'conversation',
      'volatile',
      'current-input',
      '"늦어서 미안해요."'
    ),
  };
  return { ...base, ...overrides };
}

function baseRequest(
  modelId: string,
  prompt: SemanticProviderPrompt,
  extra: Partial<ProviderRequest> = {}
): ProviderRequest {
  return {
    role: 'main',
    modelId,
    stable: {
      contract: 'Write the story cleanly.',
      tools: [
        {
          name: 'knowledge.read',
          description: 'Read reference entries.',
          inputSchema: {
            type: 'object',
            properties: { id: { type: 'string' } },
            required: ['id'],
            additionalProperties: false,
          },
        },
        {
          name: 'story.read',
          description: 'Read earlier scenes.',
          inputSchema: {
            type: 'object',
            properties: { id: { type: 'string' } },
            required: ['id'],
            additionalProperties: false,
          },
        },
      ],
    },
    generation: { maxOutputTokens: 8192, temperature: null },
    input: { task: '"늦어서 미안해요."', controls: {}, results: [] },
    prompt,
    ...extra,
  };
}

describe('Anthropic semantic lowering (Claude Fable 5.2 & Opus 5.5)', () => {
  test.each(['claude-fable-5-2', 'claude-opus-5-5'])(
    '%s emits terminal role=system with zero synthetic assistant boundary',
    (modelId) => {
      const ir = makeIR();
      ir.cacheAnchors = defaultSemanticCacheAnchors(ir);
      const prompt = compileSemanticPromptIR(ir);
      const encoded = encodeAnthropic(
        baseRequest(modelId, prompt, {
          generation: {
            maxOutputTokens: 8192,
            temperature: null,
            thinkingMode: 'adaptive',
            cacheMode: 'automatic',
            cacheTtl: '5m',
          },
        })
      );
      const body = rec(encoded.body);
      expect(encoded.messageMetadata?.capabilityVersion).toBe('semantic-ir-2026-12');
      expect(encoded.messageMetadata?.diagnostics).not.toContainEqual(
        expect.objectContaining({ code: 'ANTHROPIC_SYSTEM_BOUNDARY_ASSISTANT_INSERTED' })
      );

      // Top-level automatic cache stays active with 3 explicit anchors!
      expect(body.cache_control).toEqual({ type: 'ephemeral', ttl: '5m' });
      expect(body.system.at(-1).cache_control).toEqual({ type: 'ephemeral', ttl: '5m' });

      // messages layout: workingMemory(user) -> u1(user) -> a1(assistant) -> context+input(user) -> directives(system)
      expect(body.messages.map((m: Record<string, unknown>) => m.role)).toEqual([
        'user',
        'user',
        'assistant',
        'user',
        'system',
      ]);
      expect(body.messages[0].content[0].cache_control).toEqual({ type: 'ephemeral', ttl: '5m' });
      expect(body.messages[2].content[0].cache_control).toEqual({ type: 'ephemeral', ttl: '5m' });
      expect(body.messages[3].content).toEqual([
        { type: 'text', text: '현재 장면 인물: 서하, 유진' },
        { type: 'text', text: '"늦어서 미안해요."' },
      ]);
      expect(body.messages[4]).toEqual({
        role: 'system',
        content: [{ type: 'text', text: '서하의 망설임을 은근히 드러내 주세요.' }],
      });
    }
  );

  test('supports 0, 1, 2, and 3 explicit anchors while preserving automatic caching', () => {
    const ir = makeIR();
    const allAnchors = defaultSemanticCacheAnchors(ir);
    for (const count of [0, 1, 2, 3]) {
      const prompt = compileSemanticPromptIR({ ...ir, cacheAnchors: allAnchors.slice(0, count) });
      const encoded = encodeAnthropic(
        baseRequest('claude-fable-5-2', prompt, {
          generation: {
            maxOutputTokens: 8192,
            temperature: null,
            cacheMode: 'automatic',
          },
        })
      );
      const body = rec(encoded.body);
      expect(body.cache_control).toEqual({ type: 'ephemeral' });
      const partAnchors = [
        ...body.system.filter((p: Record<string, unknown>) => p.cache_control),
        ...body.messages.flatMap((m: { content: Record<string, unknown>[] }) =>
          m.content.filter((p) => p.cache_control)
        ),
      ];
      expect(partAnchors).toHaveLength(count);
    }
  });

  test('prepends static <story_opening/> user message when authored-start has no workingMemory', () => {
    const prompt = compileSemanticPromptIR(
      makeIR({
        workingMemory: [],
        immutableTranscript: [
          {
            id: 'opening.1',
            role: 'assistant',
            authoredStart: true,
            content: [{ type: 'text', text: '안개 속에서 등대 불빛이 돌았다.' }],
            provenance: { blockId: 'opening.1', origin: 'history', sourceKind: 'authored-start' },
          },
        ],
      })
    );
    const encoded = encodeAnthropic(baseRequest('claude-fable-5-2', prompt));
    const body = rec(encoded.body);
    expect(body.messages[0]).toEqual({
      role: 'user',
      content: [{ type: 'text', text: SEMANTIC_STORY_OPENING_TEXT }],
    });
    expect(body.messages[1].role).toBe('assistant');
    expect(body.messages[2].role).toBe('user');
    expect(body.messages[3].role).toBe('system');
  });

  test.each(['claude-fable-5-2', 'claude-opus-5-5'])(
    '%s preserves signed thinking and reorders reversed parallel tool results across tool continuation',
    (modelId) => {
      const prompt = compileSemanticPromptIR(makeIR());
      const req1 = baseRequest(modelId, prompt, {
        generation: { maxOutputTokens: 8192, temperature: null, thinkingMode: 'adaptive' },
      });
      const first = encodeAnthropic(req1);
      const decoder = new AnthropicDecoder(first.context);
      decoder.accept({
        type: 'message_start',
        message: {
          id: 'msg_1',
          type: 'message',
          role: 'assistant',
          content: [],
          stop_reason: null,
        },
      });
      decoder.accept({
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'thinking', thinking: '', signature: '' },
      });
      decoder.accept({
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'thinking_delta', thinking: 'Checking lore and prior scene.' },
      });
      decoder.accept({
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'signature_delta', signature: 'sig_verified_abc123' },
      });
      decoder.accept({ type: 'content_block_stop', index: 0 });
      decoder.accept({
        type: 'content_block_start',
        index: 1,
        content_block: {
          type: 'tool_use',
          id: 'call_A',
          name: 'knowledge_read',
          input: { id: 'k1' },
        },
      });
      decoder.accept({ type: 'content_block_stop', index: 1 });
      decoder.accept({
        type: 'content_block_start',
        index: 2,
        content_block: { type: 'tool_use', id: 'call_B', name: 'story_read', input: { id: 's1' } },
      });
      decoder.accept({ type: 'content_block_stop', index: 2 });
      decoder.accept({
        type: 'message_delta',
        delta: { stop_reason: 'tool_use', stop_sequence: null },
      });
      decoder.accept({ type: 'message_stop' });
      const turn1: ProviderResult = decoder.finish();
      expect(turn1.status).toBe('tool_calls');

      // Return parallel tool results in REVERSED order [call_B, call_A] with continuationInput!
      const req2: ProviderRequest = {
        ...structuredClone(req1),
        opaqueState: turn1.opaqueState,
        continuationInput: 'Write the final prose now.',
        input: {
          ...structuredClone(req1.input),
          results: [
            {
              callId: 'call_B',
              name: 'story.read',
              args: { id: 's1' },
              result: { text: 'Scene 1' },
              denied: false,
            },
            {
              callId: 'call_A',
              name: 'knowledge.read',
              args: { id: 'k1' },
              result: { text: 'Lore 1' },
              denied: false,
            },
          ],
        },
      };
      const second = encodeAnthropic(req2);
      const body2 = rec(second.body);
      // Initial terminal system preserved, followed by assistant(thinking+tool_use) -> user(tool_result A, B, text)
      expect(body2.messages.map((m: Record<string, unknown>) => m.role)).toEqual([
        'user',
        'user',
        'assistant',
        'user',
        'system',
        'assistant',
        'user',
      ]);
      expect(body2.messages[5].content[0]).toEqual({
        type: 'thinking',
        thinking: 'Checking lore and prior scene.',
        signature: 'sig_verified_abc123',
      });
      // Tool results are reordered back to [call_A, call_B] BEFORE the text block!
      expect(
        body2.messages[6].content.map((p: Record<string, unknown>) => p.tool_use_id ?? p.type)
      ).toEqual(['call_A', 'call_B', 'text']);
    }
  );

  test('falls back to folding directives into user for unverified Anthropic models', () => {
    const prompt = compileSemanticPromptIR(makeIR());
    const encoded = encodeAnthropic(baseRequest('claude-sonnet-4-5', prompt));
    const body = rec(encoded.body);
    expect(body.messages.every((m: Record<string, unknown>) => m.role !== 'system')).toBe(true);
    const lastContent = body.messages.at(-1).content as { type: string; text: string }[];
    expect(lastContent.at(-1)!.text).toContain('<turn_directives>');
    expect(lastContent.at(-1)!.text).toContain('서하의 망설임을 은근히 드러내 주세요.');
  });

  test('never emits empty text parts or places cache_control on empty text parts on Anthropic wire', () => {
    const prompt = compileSemanticPromptIR(
      makeIR({
        currentInput: {
          id: 'input.img-only',
          zone: 'currentInput',
          authority: 'conversation',
          stability: 'volatile',
          category: 'current-input',
          content: [
            { type: 'text', text: '' },
            { type: 'image', image: sampleImage },
          ],
          provenance: { blockId: 'input.img-only', origin: 'current' },
        },
        cacheAnchors: [{ blockId: 'c.canon', afterBlockId: 'canon.setting', policy: 'prefer' }],
      })
    );
    // Also inject a trailing blank text part on a hand-crafted prompt to verify lowering defense-in-depth
    const handCrafted = structuredClone(prompt);
    handCrafted.messages
      .find((m) => m.id === 'canon.setting')!
      .content.push({
        type: 'text',
        text: '   ',
      });
    const encoded = encodeAnthropic(
      baseRequest('claude-fable-5-2', handCrafted, {
        generation: { maxOutputTokens: 8192, temperature: null, cacheMode: 'explicit' },
      })
    );
    const body = rec(encoded.body);
    const allParts = [
      ...body.system,
      ...body.messages.flatMap((m: { content: Record<string, unknown>[] }) => m.content),
    ];
    for (const part of allParts) {
      if (part.type === 'text') {
        expect((part.text as string).trim().length).toBeGreaterThan(0);
      }
    }
    const anchoredSystem = body.system.find((p: Record<string, unknown>) => p.cache_control);
    expect(anchoredSystem).toBeDefined();
    expect(anchoredSystem.text).toBe('항구 도시 오르카에는 밤마다 안개가 낀다.');
  });
});

describe('Gemini 4 & 3.x semantic lowering (Vertex & Google Gemini)', () => {
  test('Turn 1 folds directives into user_input BEFORE resolver so system_instruction stays byte-identical to Turn 2 (Lia G1)', () => {
    const turn1IR = makeIR({ workingMemory: [], immutableTranscript: [] });
    const turn2IR = makeIR({ workingMemory: [] });

    const turn1 = encodeVertex(
      baseRequest('gemini-4-carbon', compileSemanticPromptIR(turn1IR)),
      'vertex-gemini-v1',
      { executionMode: 'realtime' }
    );
    const turn2 = encodeVertex(
      baseRequest('gemini-4-carbon', compileSemanticPromptIR(turn2IR)),
      'vertex-gemini-v1',
      { executionMode: 'realtime' }
    );

    const b1 = rec(turn1.body);
    const b2 = rec(turn2.body);

    // Lia G1: Turn 1 directives MUST NOT enter system_instruction!
    expect(b1.system_instruction).not.toContain('서하의 망설임을 은근히 드러내 주세요.');
    expect(b1.system_instruction).toBe(b2.system_instruction);

    // Turn 1 folds directives into user_input
    expect(b1.input).toHaveLength(1);
    expect(b1.input[0].type).toBe('user_input');
    expect(b1.input[0].content[0].text).toContain('<turn_directives>');
    expect(turn1.messageMetadata?.diagnostics).not.toContainEqual(
      expect.objectContaining({ code: 'GEMINI_MID_SYSTEM_PLACEMENT_TO_USER' })
    );

    // Turn 2 emits native system_input -> user_input with zero downgrade!
    expect(b2.input.map((s: Record<string, unknown>) => s.type)).toEqual([
      'user_input',
      'model_output',
      'system_input',
      'user_input',
    ]);
    expect(b2.input[2]).toEqual({
      type: 'system_input',
      content: [{ type: 'text', text: '서하의 망설임을 은근히 드러내 주세요.' }],
    });
    expect(turn2.messageMetadata?.diagnostics).not.toContainEqual(
      expect.objectContaining({ code: 'GEMINI_MID_SYSTEM_PLACEMENT_TO_USER' })
    );
  });

  test('authored-start on Gemini 4 prepends <story_opening/> user_input when workingMemory is empty and omits it when workingMemory exists', () => {
    const openingTurn = {
      id: 'open.1',
      role: 'assistant' as const,
      authoredStart: true,
      content: [{ type: 'text' as const, text: '비 내리는 부두에 불이 켜졌다.' }],
      provenance: { blockId: 'open.1', origin: 'history' as const, sourceKind: 'authored-start' },
    };
    const turn1Prompt = compileSemanticPromptIR(
      makeIR({
        workingMemory: [],
        immutableTranscript: [openingTurn],
      })
    );
    const encoded = encodeVertex(baseRequest('gemini-4-neon', turn1Prompt), 'google-gemini-v1', {
      executionMode: 'realtime',
    });
    const body = rec(encoded.body);
    expect(body.input.map((s: Record<string, unknown>) => s.type)).toEqual([
      'user_input',
      'model_output',
      'system_input',
      'user_input',
    ]);
    expect(body.input[0]).toEqual({
      type: 'user_input',
      content: [{ type: 'text', text: SEMANTIC_STORY_OPENING_TEXT }],
    });
    expect(encoded.messageMetadata?.diagnostics).not.toContainEqual(
      expect.objectContaining({ code: 'GEMINI_MID_SYSTEM_PLACEMENT_TO_USER' })
    );

    // Turn 2 on Vertex deferred keeps identical opening user_input + model_output prefix
    const turn2Prompt = compileSemanticPromptIR(
      makeIR({
        workingMemory: [],
        immutableTranscript: [
          openingTurn,
          {
            id: 't1.user',
            role: 'user',
            content: [{ type: 'text', text: '등대 쪽으로 걸어간다.' }],
            provenance: { blockId: 't1.user', origin: 'history' },
          },
          {
            id: 't1.model',
            role: 'assistant',
            content: [{ type: 'text', text: '빗물이 부두 판자를 적셨다.' }],
            provenance: { blockId: 't1.model', origin: 'history' },
          },
        ],
      })
    );
    const req1 = baseRequest('gemini-4-carbon', turn1Prompt);
    const req2 = baseRequest('gemini-4-carbon', turn2Prompt);
    const enc1 = encodeVertex(req1, 'vertex-gemini-v1', { executionMode: 'batch' });
    const enc2 = encodeVertex(req2, 'vertex-gemini-v1', { executionMode: 'batch' });
    const fp1 = buildPrefixFingerprint(
      'vertex-gemini-v1',
      'gemini-4-carbon',
      enc1.body,
      req1,
      enc1.messageMetadata?.wireBlockMap
    )!;
    const fp2 = buildPrefixFingerprint(
      'vertex-gemini-v1',
      'gemini-4-carbon',
      enc2.body,
      req2,
      enc2.messageMetadata?.wireBlockMap
    )!;
    expect(fp1.blocks.find((b) => b.key === 'input[0].content[0]')?.blockId).toBe(
      'semantic.story-opening'
    );
    expect(fp1.blocks[3]?.prefixHash).toBe(fp2.blocks[3]?.prefixHash);

    // When workingMemory is present, workingMemory already supplies leading user_input
    const withMemory = encodeVertex(
      baseRequest(
        'gemini-4-carbon',
        compileSemanticPromptIR(
          makeIR({
            immutableTranscript: [openingTurn],
          })
        )
      ),
      'vertex-gemini-v1',
      { executionMode: 'batch' }
    );
    const memBody = rec(withMemory.body);
    expect(memBody.input.map((s: Record<string, unknown>) => s.type)).toEqual([
      'user_input',
      'model_output',
      'system_input',
      'user_input',
    ]);
    expect(memBody.input[0].content[0].text).not.toBe(SEMANTIC_STORY_OPENING_TEXT);
  });

  test('handles no-input (with/without context), Gemini 3.x fold, multimodal images, and tool continuation', () => {
    // No currentInput WITH context -> native system_input -> user_input(context)
    const noInputWithCtx = encodeVertex(
      baseRequest(
        'gemini-4-hydrogen',
        compileSemanticPromptIR(makeIR({ currentInput: undefined }))
      ),
      'vertex-gemini-v1',
      { executionMode: 'realtime' }
    );
    expect(rec(noInputWithCtx.body).input.map((s: Record<string, unknown>) => s.type)).toEqual([
      'user_input',
      'model_output',
      'system_input',
      'user_input',
    ]);

    // No currentInput WITHOUT context -> folds directives into user_input
    const noInputNoCtx = encodeVertex(
      baseRequest(
        'gemini-4-hydrogen',
        compileSemanticPromptIR(
          makeIR({
            currentInput: undefined,
            turnFrame: { context: [], directives: makeIR().turnFrame.directives },
          })
        )
      ),
      'vertex-gemini-v1',
      { executionMode: 'realtime' }
    );
    expect(rec(noInputNoCtx.body).input.map((s: Record<string, unknown>) => s.type)).toEqual([
      'user_input',
      'model_output',
      'user_input',
    ]);

    // Ends-in-user transcript folds directives into user_input cleanly (zero GEMINI_MID_SYSTEM_PLACEMENT_TO_USER)
    const endsInUser = encodeVertex(
      baseRequest(
        'gemini-4-carbon',
        compileSemanticPromptIR(
          makeIR({
            workingMemory: [],
            immutableTranscript: [
              {
                id: 'turn.only-user',
                role: 'user',
                content: [{ type: 'text', text: '먼저 건넨 인사.' }],
                provenance: { blockId: 'turn.only-user', origin: 'history', sourceRevision: 's-1' },
              },
            ],
          })
        )
      ),
      'vertex-gemini-v1',
      { executionMode: 'realtime' }
    );
    expect(rec(endsInUser.body).input).toHaveLength(1);
    expect(rec(endsInUser.body).input[0].type).toBe('user_input');
    expect(endsInUser.messageMetadata?.diagnostics).not.toContainEqual(
      expect.objectContaining({ code: 'GEMINI_MID_SYSTEM_PLACEMENT_TO_USER' })
    );

    // Gemini 3.x folds directives into user_input
    const gem3 = encodeVertex(
      baseRequest('gemini-3.5-pro', compileSemanticPromptIR(makeIR())),
      'vertex-gemini-v1',
      { executionMode: 'realtime' }
    );
    expect(
      rec(gem3.body).input.every((s: Record<string, unknown>) => s.type !== 'system_input')
    ).toBe(true);

    // Multimodal image stays in user_input while system_input stays pure text
    const mmIR = makeIR({
      currentInput: {
        id: 'input.mm',
        zone: 'currentInput',
        authority: 'conversation',
        stability: 'volatile',
        category: 'current-input',
        content: [
          { type: 'text', text: '이 장면을 그려줘.' },
          { type: 'image', image: sampleImage },
        ],
        provenance: { blockId: 'input.mm', origin: 'current' },
      },
    });
    const mmReq = baseRequest('gemini-4-carbon', compileSemanticPromptIR(mmIR), {
      input: { task: '이 장면을 그려줘.', controls: {}, results: [] },
    });
    const mmEncoded = encodeVertex(mmReq, 'vertex-gemini-v1', { executionMode: 'realtime' });
    const mmBody = rec(mmEncoded.body);
    expect(mmBody.input.map((s: Record<string, unknown>) => s.type)).toEqual([
      'user_input',
      'model_output',
      'system_input',
      'user_input',
    ]);
    expect(mmBody.input[3].content.some((p: Record<string, unknown>) => p.type === 'image')).toBe(
      true
    );

    // Tool continuation appends function_result without inserting a new system_input
    const decoder = new VertexDecoder(mmEncoded.context);
    decoder.accept({
      event_type: 'step.start',
      index: 0,
      step: { type: 'function_call', id: 'fc-1', name: 'knowledge.read', arguments: { id: 'k1' } },
    });
    decoder.accept({ event_type: 'step.stop', index: 0 });
    decoder.accept({
      event_type: 'interaction.completed',
      interaction: { id: 'int-1', status: 'requires_action' },
    });
    const toolTurn = decoder.finish();
    const cont = encodeVertex(
      {
        ...structuredClone(mmReq),
        opaqueState: toolTurn.opaqueState,
        input: {
          ...structuredClone(mmReq.input),
          results: [
            {
              callId: 'fc-1',
              name: 'knowledge.read',
              args: { id: 'k1' },
              result: { ok: true },
              denied: false,
            },
          ],
        },
      },
      'vertex-gemini-v1',
      { executionMode: 'realtime' }
    );
    expect(rec(cont.body).input.map((s: Record<string, unknown>) => s.type)).toEqual([
      'user_input',
      'model_output',
      'system_input',
      'user_input',
      'function_call',
      'function_result',
    ]);
  });
});

describe('OpenAI Responses, Chat/DeepSeek, and Codex semantic lowering', () => {
  test('GPT-6.2 puts contract+constitution+canon in input[0] developer and volatile directives in top-level instructions', () => {
    const ir = makeIR();
    ir.cacheAnchors = defaultSemanticCacheAnchors(ir);
    const prompt = compileSemanticPromptIR(ir);
    const encoded = encodeResponses(
      baseRequest('gpt-6.2-astra', prompt, {
        generation: {
          maxOutputTokens: 8192,
          temperature: null,
          cacheMode: 'explicit',
          cacheTtl: '30m',
        },
      })
    );
    const body = rec(encoded.body);
    expect(encoded.messageMetadata?.capabilityVersion).toBe('semantic-ir-2026-12');
    expect(body.input[0].role).toBe('developer');
    expect(body.input[0].content).toHaveLength(3);
    expect(body.input[0].content[2].prompt_cache_breakpoint).toEqual({ mode: 'explicit' });
    expect(body.input.map((item: Record<string, unknown>) => item.role)).toEqual([
      'developer',
      'user',
      'user',
      'assistant',
      'user',
    ]);
    expect(body.instructions).toBe('서하의 망설임을 은근히 드러내 주세요.');

    // Other Responses models (gpt-5.6-sol) use leading instructions + ordered system(directives) -> user
    const other = encodeResponses(baseRequest('gpt-5.6-sol', prompt));
    const otherBody = rec(other.body);
    expect(otherBody.instructions).toContain('Write the story cleanly.');
    expect(otherBody.input.map((item: Record<string, unknown>) => item.role)).toEqual([
      'system',
      'system',
      'user',
      'user',
      'assistant',
      'system',
      'user',
    ]);
  });

  test('DeepSeek preserves string-only content, \\n\\n part separation, and reasoning_content on assistant turns', () => {
    const prompt = compileSemanticPromptIR(makeIR());
    const encoded = encodeChat(baseRequest('deepseek-v4-pro', prompt), 'deepseek-chat-v1');
    const body = rec(encoded.body);
    for (const message of body.messages) {
      expect(typeof message.content).toBe('string');
      if (message.role === 'assistant') {
        expect(message.reasoning_content).toBe('');
      }
    }
    expect(body.messages.map((m: Record<string, unknown>) => m.role)).toEqual([
      'system',
      'system',
      'system',
      'user',
      'user',
      'assistant',
      'system',
      'user',
    ]);
    // Multi-part user message (turnContext + currentInput) must join with '\n\n', never glued together
    expect(body.messages.at(-1).content).toBe('현재 장면 인물: 서하, 유진\n\n"늦어서 미안해요."');

    // wireBlockMap spans on string-flattened DeepSeek messages must reference ['messages', i, 'content'] with exact start/end offsets
    const lastIndex = body.messages.length - 1;
    const ctxSpan = encoded.messageMetadata!.wireBlockMap!.find((e) =>
      e.blockIds.includes('frame.cast')
    )!.spans[0]!;
    const inputSpan = encoded.messageMetadata!.wireBlockMap!.find((e) =>
      e.blockIds.includes('input.now')
    )!.spans[0]!;
    expect(ctxSpan.path).toEqual(['messages', lastIndex, 'content']);
    expect(inputSpan.path).toEqual(['messages', lastIndex, 'content']);
    expect(body.messages[lastIndex].content.slice(ctxSpan.start, ctxSpan.end)).toBe(
      '현재 장면 인물: 서하, 유진'
    );
    expect(body.messages[lastIndex].content.slice(inputSpan.start, inputSpan.end)).toBe(
      '"늦어서 미안해요."'
    );
  });

  test('providerOptions cannot overwrite IR-owned instructions, system, or system_instruction', () => {
    const prompt = compileSemanticPromptIR(makeIR());

    const responses = rec(
      encodeResponses(
        baseRequest('gpt-6.2-astra', prompt, {
          providerOptions: { instructions: 'HIJACKED', metadata: { ok: true } },
        })
      ).body
    );
    expect(responses.instructions).toBe('서하의 망설임을 은근히 드러내 주세요.');
    expect(responses.metadata).toEqual({ ok: true });

    const anthropic = rec(
      encodeAnthropic(
        baseRequest('claude-fable-5-2', prompt, {
          providerOptions: { system: 'HIJACKED', metadata: { user_id: 'u1' } },
        })
      ).body
    );
    expect(Array.isArray(anthropic.system)).toBe(true);
    expect(anthropic.metadata).toEqual({ user_id: 'u1' });

    const vertex = rec(
      encodeVertex(
        baseRequest('gemini-4-carbon', prompt, {
          providerOptions: { system_instruction: 'HIJACKED' },
        }),
        'vertex-gemini-v1',
        { executionMode: 'realtime' }
      ).body
    );
    expect(vertex.system_instruction).toContain('항구 도시 오르카에는 밤마다 안개가 낀다.');
    expect(vertex.system_instruction).not.toBe('HIJACKED');
  });

  test('Codex renderSemanticCodexInput emits pure unescaped prose items without JSON.stringify trapping', () => {
    const prompt = compileSemanticPromptIR(makeIR());
    const items = renderSemanticCodexInput(prompt) as { type: string; text?: string }[];
    expect(items.some((item) => item.type === 'text' && item.text === '"늦어서 미안해요."')).toBe(
      true
    );
    expect(
      items.some((item) => item.type === 'text' && item.text === '서하가 고개를 들었다. "왔네요."')
    ).toBe(true);

    const turn = buildCodexTurn(baseRequest('gpt-5.4', prompt));
    expect(
      (turn.input as { type: string; text?: string }[]).some(
        (item) => item.type === 'text' && item.text === '항구 도시 오르카에는 밤마다 안개가 낀다.'
      )
    ).toBe(true);
    expect(turn.inputText).not.toContain('항구 도시 오르카에는 밤마다 안개가 낀다.');

    const nativeReq = buildCodexNativeRequest(baseRequest('gpt-5.4', prompt));
    expect(nativeReq.input).toBeDefined();
    expect(
      (nativeReq.input as { type: string; text?: string }[]).some(
        (item) => item.type === 'text' && item.text === '"늦어서 미안해요."'
      )
    ).toBe(true);
  });
});

describe('Execution safety on Semantic IR (Lia A1, A3 & Sia §2.4)', () => {
  function semanticSnapshot(
    storySubmission = false,
    irOverrides: Partial<SemanticPromptIR> = {}
  ): RunSnapshot {
    const prompt = compileSemanticPromptIR(makeIR(irOverrides));
    return {
      chatId: 'chat-1',
      parentRevision: 's-2',
      settingsRevision: 1,
      settings: { maxCalls: 2 },
      request: '"늦어서 미안해요."',
      history: [{ revision: 's-2', text: '서하가 고개를 들었다. "왔네요."' }],
      resources: [
        {
          id: 'lore-1',
          chatId: 'chat-1',
          kind: 'lore',
          revision: 1,
          title: '등대 일지',
          description: '오래된 기록',
          text: '1924년 폭풍 기록',
          loading: 'discoverable',
        },
      ],
      promptCompilation: {
        compilerVersion: SEMANTIC_PROMPT_IR_VERSION,
        execution: { storySubmission },
        values: {},
        messages: prompt.messages,
        cachePlan: prompt.cachePlan,
        layout: prompt.layout,
        meta: prompt.meta,
        trace: [],
        historyScope: 'm2-recent-or-full',
        warnings: [],
      },
      profile: {
        chatId: 'chat-1',
        revision: 1,
        routes: {
          main: { id: 'preset-main' },
          translation: null,
        },
        models: {
          main: {
            id: 'preset-main',
            revision: 1,
            title: 'Fable',
            connectionId: 'conn-1',
            modelId: 'claude-fable-5-2',
            maxOutputTokens: 4096,
            temperature: null,
            connection: {
              id: 'conn-1',
              title: 'Anthropic',
              protocol: 'anthropic-messages-v1',
              endpoint: 'https://api.anthropic.com/v1',
              credentialRef: 'ANTHROPIC_API_KEY',
              enabled: true,
              revision: 1,
              catalog: [],
              catalogError: null,
            },
          },
        },
      },
    };
  }

  test('Lia A1: buildMainProviderRequest skips native host JSON and renders completedToolHistory inside turnFrame.context', () => {
    const built = buildMainProviderRequest(semanticSnapshot(false), {
      completedToolHistory: [
        {
          callId: 'c-1',
          name: 'knowledge.read',
          args: { ids: ['lore-1'] },
          result: { title: '등대 일지', text: '1924년 폭풍 기록' },
          denied: false,
        },
      ],
    });
    expect(isSemanticProviderPrompt(built.request.prompt)).toBe(true);
    const ids = built.request.prompt!.messages.map((m) => m.id);
    expect(ids).not.toContain(NATIVE_HOST_CONTEXT_ID);
    expect(ids).not.toContain(NATIVE_STATIC_HOST_CONTEXT_ID);
    expect(ids).toContain(SEMANTIC_TOOL_HISTORY_BLOCK_ID);

    const plan = planNativeMessages(built.request, 'anthropic-messages-v1')!;
    const userTail = plan.messages.findLast((m) => rec(m).role === 'user')!;
    expect(JSON.stringify(userTail)).toContain('1924년 폭풍 기록');
    expect(JSON.stringify(plan.messages)).not.toContain('Host context (JSON reference data):');

    // Full Anthropic wire encoding after tool compaction preserves terminal system with zero synthetic boundary
    const encoded = encodeAnthropic(built.request);
    const body = rec(encoded.body);
    expect(body.messages.at(-1).role).toBe('system');
    expect(body.messages.at(-2).role).toBe('user');
    expect(JSON.stringify(body.messages.at(-2))).toContain('1924년 폭풍 기록');
    expect(encoded.messageMetadata?.diagnostics).not.toContainEqual(
      expect.objectContaining({ code: 'ANTHROPIC_SYSTEM_BOUNDARY_ASSISTANT_INSERTED' })
    );

    // requestLore verifies post-compaction completedToolHistory lore receipts on Semantic IR
    const readToolHistory = [
      {
        callId: 'c-lore',
        name: 'knowledge.read',
        args: { ids: ['lore-1'] },
        result: {
          items: [
            {
              read: {
                source: { id: 'lore-1', title: '등대 일지', kind: 'lore' },
                text: '1924년 폭풍 기록',
                range: { start: 0, end: 11 },
                totalChars: 11,
              },
            },
          ],
        },
        denied: false,
      },
    ];
    const snapWithLore = semanticSnapshot(false);
    const builtLore = buildMainProviderRequest(snapWithLore, {
      completedToolHistory: readToolHistory,
    });
    const encodedLore = encodeAnthropic(builtLore.request);
    const loreReceipt = requestLore(
      snapWithLore,
      builtLore.request,
      {
        connectionId: 'conn-1',
        protocol: 'anthropic-messages-v1',
        role: 'main',
        modelId: 'claude-fable-5-2',
        method: 'POST',
        url: 'https://api.anthropic.com/v1/messages',
        headers: {},
        body: encodedLore.body,
        bodySha256: '0'.repeat(64),
        stablePrefixSha256: '0'.repeat(64),
      },
      { pinned: [], completedToolHistory: readToolHistory }
    );
    expect(loreReceipt.status).toBe('complete');
    expect(loreReceipt.entries).toContainEqual(
      expect.objectContaining({ id: 'lore-1', via: 'tool-result', delivery: 'full' })
    );

    // Codex preview (normal + native) receives completedToolHistory ONCE in pure prose (never duplicated in JSON) and wireBlockMap aligns with input[]
    const codexSnap = semanticSnapshot(false);
    const codexTarget = {
      ...codexSnap.profile!.models.main!,
      modelId: 'gpt-5.4',
      connection: {
        ...codexSnap.profile!.models.main!.connection,
        protocol: 'codex-app-server-v1' as const,
        endpoint: 'codex://local',
        credentialRef: undefined,
      },
    };
    codexSnap.profile!.models.main = codexTarget;
    const codexBuilt = buildMainProviderRequest(codexSnap, {
      completedToolHistory: [
        {
          callId: 'c-1',
          name: 'knowledge.read',
          args: { ids: ['lore-1'] },
          result: { title: '등대 일지', text: '1924년 폭풍 기록' },
          denied: false,
        },
      ],
    });
    for (const codexNative of [false, true]) {
      const preview = encodeMainPreview(codexBuilt.request, codexTarget, { codexNative });
      const serialized = JSON.stringify(preview.body);
      const matches = serialized.match(/1924년 폭풍 기록/gu) ?? [];
      expect(matches).toHaveLength(1);
      const toolEntry = preview.wireBlockMap!.find((e) =>
        e.blockIds.includes(SEMANTIC_TOOL_HISTORY_BLOCK_ID)
      )!;
      const span = toolEntry.spans[0]!;
      expect(span.path[0]).toBe('input');
      const idx = span.path[1] as number;
      expect(rec(preview.body).input[idx].text).toContain('1924년 폭풍 기록');
    }
  });

  test('Lia A3 / Sia §2.4: last-call handling never mutates stable.contract across all 3 branches', async () => {
    const observed: ProviderRequest[] = [];
    // Enable batch execution mode so executeBatch receives the exact post-last-call ProviderRequest
    const runWithCapturedRequest = async (
      storySubmission: boolean,
      opaque?: Json,
      irOverrides: Partial<SemanticPromptIR> = {}
    ) => {
      observed.length = 0;
      const snap = semanticSnapshot(storySubmission, irOverrides);
      snap.settings.maxCalls = 1;
      snap.profile!.models.main!.executionMode = 'batch';
      const initialContract = buildMainProviderRequest(snap).request.stable.contract;
      await runMain(snap, {
        signal: new AbortController().signal,
        authorize: (conn) => conn,
        onInput: () => {},
        onToolEvent: () => {},
        onAttemptStart: () => 'attempt-1',
        onAttemptFinish: () => {},
        prepareRequest: async (req) =>
          opaque !== undefined ? { ...req, opaqueState: opaque } : req,
        executeBatch: async (_conn, req) => {
          observed.push(structuredClone(req));
          return {
            status: 'completed',
            text: '완성된 장면.',
            toolCalls: [],
            refusal: null,
            error: null,
            usage: {
              inputTokens: 10,
              outputTokens: 10,
              costUsd: 0,
              raw: null,
              priceRevision: null,
            },
            opaqueState: null,
          };
        },
      });
      return { request: observed[0]!, initialContract };
    };

    // Branch 1: Plain prose -> toolChoice: 'none', stable.contract untouched
    const plain = await runWithCapturedRequest(false);
    expect(plain.request.toolChoice).toBe('none');
    expect(plain.request.stable.contract).toBe(plain.initialContract);

    // Branch 2: story.submit + opaqueState != null -> toolChoice auto, continuationInput set, contract untouched
    const cont = await runWithCapturedRequest(true, { dummy: true });
    expect(cont.request.toolChoice).toBeUndefined();
    expect(cont.request.continuationInput).toContain('This is the last call.');
    expect(cont.request.stable.contract).toBe(cont.initialContract);

    // Branch 3: story.submit + opaqueState == null -> toolChoice auto, wrap-up appended to turnFrame.directives, NEVER mutates stable.contract!
    const firstLast = await runWithCapturedRequest(true);
    expect(firstLast.request.toolChoice).toBeUndefined();
    expect(firstLast.request.continuationInput).toBeUndefined();
    expect(firstLast.request.stable.contract).toBe(firstLast.initialContract);
    expect(isSemanticProviderPrompt(firstLast.request.prompt)).toBe(true);
    const dirMsg = firstLast.request.prompt!.messages.find(
      (m) =>
        isSemanticProviderPrompt(firstLast.request.prompt) &&
        firstLast.request.prompt.layout.blocks[m.id]?.turnFrameSlot === 'directives'
    )!;
    expect((dirMsg.content[0] as { text: string }).text).toContain('This is the last call.');

    // Branch 3b: story.submit + opaqueState == null with empty initial directives creates a new directive block without mutating stable.contract
    const emptyDirLast = await runWithCapturedRequest(true, undefined, {
      turnFrame: { context: makeIR().turnFrame.context, directives: [] },
    });
    expect(emptyDirLast.request.toolChoice).toBeUndefined();
    expect(emptyDirLast.request.stable.contract).toBe(emptyDirLast.initialContract);
    const encodedEmptyDir = encodeAnthropic(emptyDirLast.request);
    expect(rec(encodedEmptyDir.body).messages.at(-1)).toEqual({
      role: 'system',
      content: [
        {
          type: 'text',
          text: 'This is the last call. Finish with story.submit alone or plain final text, using the material already available.',
        },
      ],
    });
    expect(encodedEmptyDir.messageMetadata?.diagnostics).not.toContainEqual(
      expect.objectContaining({ code: 'ANTHROPIC_SYSTEM_BOUNDARY_ASSISTANT_INSERTED' })
    );
  });
});
