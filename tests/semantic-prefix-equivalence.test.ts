import { describe, expect, test } from 'vitest';
import { encodeAnthropic } from '../core/anthropic-protocol.js';
import { encodeChat } from '../core/openai-chat-protocol.js';
import { encodeResponses } from '../core/openai-protocol.js';
import { buildPrefixFingerprint, diffPrefixFingerprints } from '../core/prefix-fingerprint.js';
import { providerCacheBoundaries } from '../core/provider-cache-diagnostics.js';
import {
  compileSemanticPromptIR,
  defaultSemanticCacheAnchors,
  SEMANTIC_PROMPT_IR_VERSION,
  type SemanticBlock,
  type SemanticPromptIR,
  type SemanticTranscriptTurn,
} from '../core/semantic-prompt-ir.js';
import type { Json, ProviderRequest } from '../core/transport.js';
import { encodeVertex } from '../core/vertex-protocol.js';

const rec = (value: Json) => value as Record<string, any>;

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

function buildTurnIR(turn: 1 | 2 | 3): SemanticPromptIR {
  const transcript: SemanticTranscriptTurn[] = [];
  if (turn >= 2) {
    transcript.push(
      {
        id: 'turn.u1',
        role: 'user',
        content: [{ type: 'text', text: '부두 끝에 서 있는 등대 문을 두드린다.' }],
        provenance: { blockId: 'turn.u1', origin: 'history', sourceRevision: 's-1' },
      },
      {
        id: 'turn.a1',
        role: 'assistant',
        content: [{ type: 'text', text: '문이 열리며 짠 바닷바람이 안으로 밀려들었다.' }],
        provenance: { blockId: 'turn.a1', origin: 'history', sourceRevision: 's-2' },
      }
    );
  }
  if (turn >= 3) {
    transcript.push(
      {
        id: 'turn.u2',
        role: 'user',
        content: [{ type: 'text', text: '서하에게 작은 황동 열쇠를 내민다.' }],
        provenance: { blockId: 'turn.u2', origin: 'history', sourceRevision: 's-3' },
      },
      {
        id: 'turn.a2',
        role: 'assistant',
        content: [{ type: 'text', text: '서하는 열쇠를 잠시 내려다보다가 천천히 받았다.' }],
        provenance: { blockId: 'turn.a2', origin: 'history', sourceRevision: 's-4' },
      }
    );
  }
  const hasWorkingMemory = turn >= 2;
  return {
    version: SEMANTIC_PROMPT_IR_VERSION,
    constitution: [
      makeBlock(
        'const.literary',
        'constitution',
        'creative-policy',
        'session-static',
        'creative-policy',
        'Write unhurried Korean prose with restrained emotional subtext.'
      ),
    ],
    canon: [
      makeBlock(
        'canon.harbor',
        'canon',
        'reference',
        'session-static',
        'canon-world',
        '## 오르카 항구\n등대는 1924년에 세워진 화강암 탑이다.'
      ),
    ],
    workingMemory: hasWorkingMemory
      ? [
          makeBlock(
            'memory.epoch',
            'workingMemory',
            'derived-memory',
            'epoch-stable',
            'working-memory',
            '안개 낀 밤, 두 사람은 오래전 약속을 떠올렸다.'
          ),
        ]
      : [],
    immutableTranscript: transcript,
    turnFrame: {
      context: [
        makeBlock(
          'frame.ctx',
          'turnFrame',
          'reference',
          'volatile',
          'turn-context',
          `Turn ${turn} dynamic cast & scene notes.`
        ),
      ],
      directives: [
        makeBlock(
          'frame.dir',
          'turnFrame',
          'author-direction',
          'volatile',
          'turn-directive',
          `Turn ${turn} specific pacing direction.`
        ),
      ],
    },
    currentInput: makeBlock(
      'input.current',
      'currentInput',
      'conversation',
      'volatile',
      'current-input',
      `Turn ${turn} author input.`
    ),
    // Anchor static canon + epoch workingMemory (so transcript prefix stays 100% byte-identical Turn 2 -> Turn 3!)
    cacheAnchors: [
      { blockId: 'cache.canon', afterBlockId: 'canon.harbor', policy: 'prefer' },
      ...(hasWorkingMemory
        ? [{ blockId: 'cache.memory', afterBlockId: 'memory.epoch', policy: 'prefer' as const }]
        : []),
    ],
  };
}

function makeRequest(
  modelId: string,
  turn: 1 | 2 | 3,
  generation: ProviderRequest['generation']
): ProviderRequest {
  const prompt = compileSemanticPromptIR(buildTurnIR(turn));
  return {
    role: 'main',
    modelId,
    stable: {
      contract: 'Write the next scene cleanly.',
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
      ],
    },
    generation,
    input: { task: `Turn ${turn} author input.`, controls: {}, results: [] },
    prompt,
  };
}

describe('Cross-turn actual wire-body append-only prefix equivalence', () => {
  test('Gemini 4: system_instruction is byte-identical Turn 1..3 and input prefix is byte-identical Turn 2 -> Turn 3', () => {
    const gen: ProviderRequest['generation'] = {
      maxOutputTokens: 8192,
      temperature: null,
      thinkingLevel: 'MEDIUM',
    };
    const r1 = makeRequest('gemini-4-carbon', 1, gen);
    const r2 = makeRequest('gemini-4-carbon', 2, gen);
    const r3 = makeRequest('gemini-4-carbon', 3, gen);

    const e1 = encodeVertex(r1, 'vertex-gemini-v1', { executionMode: 'realtime' });
    const e2 = encodeVertex(r2, 'vertex-gemini-v1', { executionMode: 'realtime' });
    const e3 = encodeVertex(r3, 'vertex-gemini-v1', { executionMode: 'realtime' });

    const b1 = rec(e1.body);
    const b2 = rec(e2.body);
    const b3 = rec(e3.body);

    // Byte-identical system_instruction Turn 1 == Turn 2 == Turn 3
    expect(b1.system_instruction).toBe(b2.system_instruction);
    expect(b2.system_instruction).toBe(b3.system_instruction);

    // Turn 2 vs Turn 3 actual wire steps for workingMemory + u1 + a1 are byte-identical!
    expect(JSON.stringify(b3.input.slice(0, 2))).toBe(JSON.stringify(b2.input.slice(0, 2)));
    expect(b2.input.map((s: Record<string, unknown>) => s.type)).toEqual([
      'user_input',
      'model_output',
      'system_input',
      'user_input',
    ]);
    expect(b3.input.map((s: Record<string, unknown>) => s.type)).toEqual([
      'user_input',
      'model_output',
      'user_input',
      'model_output',
      'system_input',
      'user_input',
    ]);

    // Verify wireBlockMap character offsets in system_instruction match exact slices
    const canonEntry = e2.messageMetadata!.wireBlockMap!.find((entry) =>
      entry.blockIds.includes('canon.harbor')
    )!;
    const canonSpan = canonEntry.spans[0]!;
    expect(b2.system_instruction.slice(canonSpan.start, canonSpan.end)).toBe(
      '## 오르카 항구\n등대는 1924년에 세워진 화강암 탑이다.'
    );

    // Regression: empty text part inside multi-part constitution must not shift subsequent canon offsets
    const multiPartIR = buildTurnIR(2);
    multiPartIR.constitution = [
      {
        ...multiPartIR.constitution[0]!,
        content: [
          { type: 'text', text: '' },
          { type: 'text', text: 'Write unhurried Korean prose.' },
        ],
      },
    ];
    const multiPartEncoded = encodeVertex(
      {
        ...r2,
        prompt: compileSemanticPromptIR(multiPartIR),
      },
      'vertex-gemini-v1',
      { executionMode: 'realtime' }
    );
    const mpCanonSpan = multiPartEncoded.messageMetadata!.wireBlockMap!.find((entry) =>
      entry.blockIds.includes('canon.harbor')
    )!.spans[0]!;
    expect(
      rec(multiPartEncoded.body).system_instruction.slice(mpCanonSpan.start, mpCanonSpan.end)
    ).toBe('## 오르카 항구\n등대는 1924년에 세워진 화강암 탑이다.');

    // PrefixFingerprint parity: explicit wireBlockMap == derived wireBlockMap
    const fp2Direct = buildPrefixFingerprint('vertex-gemini-v1', r2.modelId, e2.body, r2);
    const fp2Passed = buildPrefixFingerprint(
      'vertex-gemini-v1',
      r2.modelId,
      e2.body,
      r2,
      e2.messageMetadata?.wireBlockMap
    );
    expect(fp2Direct).toEqual(fp2Passed);

    const fp3 = buildPrefixFingerprint('vertex-gemini-v1', r3.modelId, e3.body, r3);
    const diff = diffPrefixFingerprints(fp2Direct!, fp3!);
    expect(diff.divergedBlockId).toBe('turn.u2');
    expect(diff.matchedBlocks).toBeGreaterThanOrEqual(5);
  });

  test('Claude Fable 5.2: system[] is byte-identical Turn 1..3 and messages prefix is byte-identical Turn 2 -> Turn 3', () => {
    const gen: ProviderRequest['generation'] = {
      maxOutputTokens: 8192,
      temperature: null,
      thinkingMode: 'adaptive',
      cacheMode: 'automatic',
      cacheTtl: '5m',
    };
    const r1 = makeRequest('claude-fable-5-2', 1, gen);
    const r2 = makeRequest('claude-fable-5-2', 2, gen);
    const r3 = makeRequest('claude-fable-5-2', 3, gen);

    const e1 = encodeAnthropic(r1);
    const e2 = encodeAnthropic(r2);
    const e3 = encodeAnthropic(r3);

    const b1 = rec(e1.body);
    const b2 = rec(e2.body);
    const b3 = rec(e3.body);

    expect(JSON.stringify(b1.system)).toBe(JSON.stringify(b2.system));
    expect(JSON.stringify(b2.system)).toBe(JSON.stringify(b3.system));
    // workingMemory + u1 + a1 (messages[0..2]) are 100% byte-identical Turn 2 -> Turn 3!
    expect(JSON.stringify(b3.messages.slice(0, 3))).toBe(JSON.stringify(b2.messages.slice(0, 3)));

    // Cache boundary digests on system & workingMemory are 100% identical Turn 2 -> Turn 3!
    const cb2 = providerCacheBoundaries('anthropic-messages-v1', e2.body);
    const cb3 = providerCacheBoundaries('anthropic-messages-v1', e3.body);
    expect(cb2).toHaveLength(2);
    expect(cb3).toHaveLength(2);
    expect(cb3).toEqual(cb2);

    // PrefixFingerprint parity + exact divergence at new turn (turn.u2)
    const fp2Direct = buildPrefixFingerprint('anthropic-messages-v1', r2.modelId, e2.body, r2);
    const fp2Passed = buildPrefixFingerprint(
      'anthropic-messages-v1',
      r2.modelId,
      e2.body,
      r2,
      e2.messageMetadata?.wireBlockMap
    );
    expect(fp2Direct).toEqual(fp2Passed);
    expect(fp2Direct!.blocks.at(-1)?.blockId).toBe('frame.dir');

    const fp3 = buildPrefixFingerprint('anthropic-messages-v1', r3.modelId, e3.body, r3);
    const diff = diffPrefixFingerprints(fp2Direct!, fp3!);
    expect(diff.divergedBlockId).toBe('turn.u2');

    // Moving transcript cache anchors (defaultSemanticCacheAnchors moves anchor #3 from turn.a1 -> turn.a2)
    // must NOT show turn.a1 as false content-changed in PrefixFingerprint
    const movingIr2 = buildTurnIR(2);
    movingIr2.cacheAnchors = defaultSemanticCacheAnchors(movingIr2);
    const movingIr3 = buildTurnIR(3);
    movingIr3.cacheAnchors = defaultSemanticCacheAnchors(movingIr3);
    const mr2 = { ...r2, prompt: compileSemanticPromptIR(movingIr2) };
    const mr3 = { ...r3, prompt: compileSemanticPromptIR(movingIr3) };
    const me2 = encodeAnthropic(mr2);
    const me3 = encodeAnthropic(mr3);
    const mfp2 = buildPrefixFingerprint(
      'anthropic-messages-v1',
      mr2.modelId,
      me2.body,
      mr2,
      me2.messageMetadata?.wireBlockMap
    )!;
    const mfp3 = buildPrefixFingerprint(
      'anthropic-messages-v1',
      mr3.modelId,
      me3.body,
      mr3,
      me3.messageMetadata?.wireBlockMap
    )!;
    expect(diffPrefixFingerprints(mfp2, mfp3).divergedBlockId).toBe('turn.u2');
  });

  test('OpenAI Responses GPT-6.2: developer input[0] and transcript prefix stay byte-identical even when top-level instructions change', () => {
    const gen: ProviderRequest['generation'] = {
      maxOutputTokens: 8192,
      temperature: null,
      cacheMode: 'explicit',
      cacheTtl: '30m',
    };
    const r1 = makeRequest('gpt-6.2-astra', 1, gen);
    const r2 = makeRequest('gpt-6.2-astra', 2, gen);
    const r3 = makeRequest('gpt-6.2-astra', 3, gen);

    const e1 = encodeResponses(r1);
    const e2 = encodeResponses(r2);
    const e3 = encodeResponses(r3);

    const b1 = rec(e1.body);
    const b2 = rec(e2.body);
    const b3 = rec(e3.body);

    // input[0] developer is 100% byte-identical Turn 1..3
    expect(JSON.stringify(b1.input[0])).toBe(JSON.stringify(b2.input[0]));
    expect(JSON.stringify(b2.input[0])).toBe(JSON.stringify(b3.input[0]));

    // input[0..3] (developer + workingMemory + u1 + a1) are 100% byte-identical Turn 2 -> Turn 3
    expect(JSON.stringify(b3.input.slice(0, 4))).toBe(JSON.stringify(b2.input.slice(0, 4)));
    expect(b2.instructions).toBe('Turn 2 specific pacing direction.');
    expect(b3.instructions).toBe('Turn 3 specific pacing direction.');

    // Cache boundaries stay 100% identical despite changing volatile `instructions`!
    const cb2 = providerCacheBoundaries('openai-responses-v1', e2.body);
    const cb3 = providerCacheBoundaries('openai-responses-v1', e3.body);
    expect(cb2).toHaveLength(2);
    expect(cb3).toEqual(cb2);

    // PrefixFingerprint places volatile `instructions` AFTER `input[]` on GPT-6.2 so prefix diff matches `tools` + `input[0..3]`!
    const fp2Direct = buildPrefixFingerprint('openai-responses-v1', r2.modelId, e2.body, r2);
    const fp2Passed = buildPrefixFingerprint(
      'openai-responses-v1',
      r2.modelId,
      e2.body,
      r2,
      e2.messageMetadata?.wireBlockMap
    );
    expect(fp2Direct).toEqual(fp2Passed);
    expect(fp2Direct!.blocks.at(-1)?.key).toBe('instructions');
    expect(fp2Direct!.blocks.at(-1)?.blockId).toBe('frame.dir');

    const fp3 = buildPrefixFingerprint('openai-responses-v1', r3.modelId, e3.body, r3);
    const diff = diffPrefixFingerprints(fp2Direct!, fp3!);
    expect(diff.divergedKey).toBe('input[4]');
    expect(diff.divergedBlockId).toBe('turn.u2');
    expect(diff.matchedBlocks).toBe(5); // tools + input[0..3]
  });

  test('DeepSeek Chat: wireBlockMap matches buildPrefixFingerprint cleanly across turns', () => {
    const gen: ProviderRequest['generation'] = {
      maxOutputTokens: 8192,
      temperature: null,
      reasoningEffort: 'high',
    };
    const r2 = makeRequest('deepseek-v4-pro', 2, gen);
    const e2 = encodeChat(r2, 'deepseek-chat-v1');
    const fpDirect = buildPrefixFingerprint('deepseek-chat-v1', r2.modelId, e2.body, r2);
    const fpPassed = buildPrefixFingerprint(
      'deepseek-chat-v1',
      r2.modelId,
      e2.body,
      r2,
      e2.messageMetadata?.wireBlockMap
    );
    expect(fpDirect).toEqual(fpPassed);
    expect(fpDirect!.blocks.find((b) => b.blockId === 'canon.harbor')).toBeDefined();
    expect(fpDirect!.blocks.find((b) => b.blockId === 'frame.dir')).toBeDefined();
    // Merged multi-block message preserves '+' separator in PrefixFingerprint blockId
    expect(fpDirect!.blocks.at(-1)?.blockId).toBe('frame.ctx+input.current');
  });
});
