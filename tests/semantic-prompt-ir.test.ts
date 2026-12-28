import { describe, expect, test } from 'vitest';
import { acceptsMidConversationSystem, promptCapabilities } from '../core/model-capabilities.js';
import {
  isLegacyRisuProviderPrompt,
  isSemanticProviderPrompt,
  providerPromptFromCompilation,
} from '../core/provider-prompt.js';
import { validateRequest } from '../core/provider-request.js';
import {
  compileRisuPrompt,
  PROMPT_COMPILER_VERSION,
  PROMPT_COMPILER_VERSIONS,
  validateProviderPrompt,
  type PromptCompilation,
} from '../core/risu-prompt.js';
import { createDefaultRisuPrompt } from '../core/prompt-defaults.js';
import {
  appendSemanticToolHistory,
  appendSemanticTurnDirective,
  compileSemanticPromptIR,
  defaultSemanticCacheAnchors,
  SEMANTIC_MERGED_DIRECTIVES_ID,
  SEMANTIC_PROMPT_IR_VERSION,
  SEMANTIC_TOOL_HISTORY_BLOCK_ID,
  SemanticPromptError,
  type SemanticBlock,
  type SemanticPromptIR,
} from '../core/semantic-prompt-ir.js';
import { AppError, asAppError } from '../server/app-errors.js';
import type { RequestImage } from '../core/request-images.js';

const sampleImage: RequestImage = {
  hash: 'a'.repeat(64),
  mime: 'image/webp',
  name: 'harbor.webp',
  width: 512,
  height: 512,
  input: { hash: 'b'.repeat(64), width: 256, height: 256 },
};

function block(
  overrides: Partial<SemanticBlock> &
    Pick<SemanticBlock, 'id' | 'zone' | 'authority' | 'stability' | 'category'> & { text?: string }
): SemanticBlock {
  const { text = 'Sample prose.', ...rest } = overrides;
  return {
    content: [{ type: 'text', text }],
    provenance: { blockId: rest.id, origin: rest.zone === 'currentInput' ? 'current' : 'prompt' },
    ...rest,
  };
}

function fullIR(overrides: Partial<SemanticPromptIR> = {}): SemanticPromptIR {
  const base: SemanticPromptIR = {
    version: SEMANTIC_PROMPT_IR_VERSION,
    constitution: [
      block({
        id: 'const.creative',
        zone: 'constitution',
        authority: 'creative-policy',
        stability: 'session-static',
        category: 'creative-policy',
        text: 'Write vivid Korean literary prose.\n"대사는 원문 그대로 유지."',
      }),
    ],
    canon: [
      block({
        id: 'canon.world',
        zone: 'canon',
        authority: 'reference',
        stability: 'session-static',
        category: 'canon-world',
        text: '## 세계관\n해안 도시 오르카의 안개 낀 등대.',
      }),
    ],
    workingMemory: [
      block({
        id: 'memory.summary',
        zone: 'workingMemory',
        authority: 'derived-memory',
        stability: 'epoch-stable',
        category: 'working-memory',
        text: '서하는 유진에게 부두에서 열쇠를 건넸다.',
      }),
    ],
    immutableTranscript: [
      {
        id: 'turn.u1',
        role: 'user',
        content: [{ type: 'text', text: '등대 문을 두드린다.' }],
        provenance: { blockId: 'turn.u1', origin: 'history', sourceRevision: 'rev-1' },
      },
      {
        id: 'turn.a1',
        role: 'assistant',
        content: [{ type: 'text', text: '녹슨 경첩이 신음하며 열렸다.' }],
        provenance: { blockId: 'turn.a1', origin: 'history', sourceRevision: 'rev-2' },
      },
    ],
    turnFrame: {
      context: [
        block({
          id: 'frame.cast',
          zone: 'turnFrame',
          authority: 'reference',
          stability: 'volatile',
          category: 'turn-context',
          text: '### 등장 인물\n- 서하: 등대지기',
        }),
      ],
      directives: [
        block({
          id: 'frame.dir.1',
          zone: 'turnFrame',
          authority: 'author-direction',
          stability: 'volatile',
          category: 'turn-directive',
          text: '  서하의 침착한 시선을 살려 주세요.  ',
        }),
        block({
          id: 'frame.dir.2',
          zone: 'turnFrame',
          authority: 'creative-policy',
          stability: 'volatile',
          category: 'turn-directive',
          text: '분량은 두 문단 안팎으로.',
        }),
      ],
    },
    currentInput: block({
      id: 'input.current',
      zone: 'currentInput',
      authority: 'conversation',
      stability: 'volatile',
      category: 'current-input',
      text: '"안으로 들어가도 될까요?"',
    }),
    meta: {
      presetFamily: 'pheme',
      presetEdition: 'v6.1.1',
      policyDigest: 'sha256:abc',
      withheldSecretCount: 2,
    },
  };
  return { ...base, ...overrides };
}

describe('Semantic Prompt IR compilation and validation', () => {
  test('compiles 6-zone IR into SemanticProviderPrompt with pure unescaped prose and merged directives', () => {
    const ir = fullIR();
    ir.cacheAnchors = defaultSemanticCacheAnchors(ir);
    const compiled = compileSemanticPromptIR(ir);

    expect(compiled.compilerVersion).toBe(SEMANTIC_PROMPT_IR_VERSION);
    expect(isSemanticProviderPrompt(compiled)).toBe(true);
    expect(isLegacyRisuProviderPrompt(compiled)).toBe(false);
    expect(PROMPT_COMPILER_VERSIONS.has(SEMANTIC_PROMPT_IR_VERSION)).toBe(true);
    expect(PROMPT_COMPILER_VERSIONS.has(PROMPT_COMPILER_VERSION)).toBe(true);

    // Validates cleanly through validateProviderPrompt and validateRequest.
    expect(() => validateProviderPrompt(compiled)).not.toThrow();
    expect(() =>
      validateRequest({
        role: 'main',
        modelId: 'claude-fable-5-2',
        stable: { contract: 'Write prose.', tools: [] },
        input: { task: 'Continue.', controls: {} },
        prompt: compiled,
      })
    ).not.toThrow();

    // Pure unescaped prose (no JSON string escaping of quotes or newlines).
    const constitutionMsg = compiled.messages.find((m) => m.id === 'const.creative')!;
    expect(constitutionMsg.content[0]).toEqual({
      type: 'text',
      text: 'Write vivid Korean literary prose.\n"대사는 원문 그대로 유지."',
    });

    // Canon preserves authority='reference' in layout (not system/host-policy).
    expect(compiled.layout.blocks['canon.world']).toMatchObject({
      zone: 'canon',
      authority: 'reference',
      stability: 'session-static',
      category: 'canon-world',
    });

    // Directives trimmed and merged into ONE single message with original blockIds preserved.
    const directiveMsgs = compiled.messages.filter(
      (m) => compiled.layout.blocks[m.id]?.turnFrameSlot === 'directives'
    );
    expect(directiveMsgs).toHaveLength(1);
    expect(directiveMsgs[0]!.id).toBe(SEMANTIC_MERGED_DIRECTIVES_ID);
    expect(directiveMsgs[0]!.content).toEqual([
      {
        type: 'text',
        text: '서하의 침착한 시선을 살려 주세요.\n\n분량은 두 문단 안팎으로.',
      },
    ]);
    expect(compiled.layout.blocks[SEMANTIC_MERGED_DIRECTIVES_ID]?.mergedBlockIds).toEqual([
      'frame.dir.1',
      'frame.dir.2',
    ]);

    // 3 default anchors: canon, workingMemory, immutableTranscript.
    expect(compiled.cachePlan).toHaveLength(3);
    expect(compiled.cachePlan.map((a) => a.afterMessageId)).toEqual([
      'canon.world',
      'memory.summary',
      'turn.a1',
    ]);
  });

  test('omits directive block completely when all directives are empty or whitespace-only', () => {
    const ir = fullIR({
      turnFrame: {
        context: [],
        directives: [
          block({
            id: 'dir.blank',
            zone: 'turnFrame',
            authority: 'author-direction',
            stability: 'volatile',
            category: 'turn-directive',
            text: '   \n\t  ',
          }),
        ],
      },
    });
    const compiled = compileSemanticPromptIR(ir);
    const directiveMsgs = compiled.messages.filter(
      (m) => compiled.layout.blocks[m.id]?.turnFrameSlot === 'directives'
    );
    expect(directiveMsgs).toHaveLength(0);
    expect(() => validateProviderPrompt(compiled)).not.toThrow();
  });

  test('enforces opaque ASCII IDs and rejects Korean slugs, spaces, and duplicates', () => {
    for (const badId of ['인물-서하', 'has space', '', 'bad/slash']) {
      const ir = fullIR({
        canon: [
          block({
            id: badId,
            zone: 'canon',
            authority: 'reference',
            stability: 'session-static',
            category: 'canon-world',
          }),
        ],
      });
      expect(() => compileSemanticPromptIR(ir)).toThrow('PROMPT_INVALID_ID');
    }

    const dup = fullIR({
      canon: [
        block({
          id: 'const.creative',
          zone: 'canon',
          authority: 'reference',
          stability: 'session-static',
          category: 'canon-world',
        }),
      ],
    });
    expect(() => compileSemanticPromptIR(dup)).toThrow('PROMPT_DUPLICATE_MESSAGE');
  });

  test('enforces strict authority separation: canon MUST have authority=reference', () => {
    for (const badAuthority of ['host-policy', 'creative-policy', 'author-direction'] as const) {
      const ir = fullIR({
        canon: [
          block({
            id: 'canon.bad',
            zone: 'canon',
            authority: badAuthority,
            stability: 'session-static',
            category: 'canon-world',
          }),
        ],
      });
      expect(() => compileSemanticPromptIR(ir)).toThrow('SEMANTIC_IR_CANON_AUTHORITY');
    }
  });

  test('rejects media in directives and non-user zones, while allowing media in turnFrame.context and currentInput', () => {
    const badDirective = fullIR({
      turnFrame: {
        context: [],
        directives: [
          {
            id: 'dir.img',
            zone: 'turnFrame',
            authority: 'author-direction',
            stability: 'volatile',
            category: 'turn-directive',
            content: [{ type: 'image', image: sampleImage }],
            provenance: { blockId: 'dir.img', origin: 'prompt' },
          },
        ],
      },
    });
    expect(() => compileSemanticPromptIR(badDirective)).toThrow('SEMANTIC_IR_DIRECTIVE_TEXT_ONLY');

    const badCanon = fullIR({
      canon: [
        {
          id: 'canon.img',
          zone: 'canon',
          authority: 'reference',
          stability: 'session-static',
          category: 'canon-world',
          content: [{ type: 'image', image: sampleImage }],
          provenance: { blockId: 'canon.img', origin: 'prompt' },
        },
      ],
    });
    expect(() => compileSemanticPromptIR(badCanon)).toThrow('PROMPT_INVALID_IMAGE');

    const goodMedia = fullIR({
      currentInput: {
        id: 'input.mm',
        zone: 'currentInput',
        authority: 'conversation',
        stability: 'volatile',
        category: 'current-input',
        content: [
          { type: 'text', text: '이 삽화를 참고해서 이어 써줘.' },
          { type: 'image', image: sampleImage },
        ],
        provenance: { blockId: 'input.mm', origin: 'current' },
      },
    });
    const compiled = compileSemanticPromptIR(goodMedia);
    expect(() => validateProviderPrompt(compiled)).not.toThrow();
  });

  test('enforces single currentInput invariant and authoredStart role invariant', () => {
    const misplacedOrigin = fullIR({
      turnFrame: {
        context: [
          {
            id: 'frame.bad',
            zone: 'turnFrame',
            authority: 'reference',
            stability: 'volatile',
            category: 'turn-context',
            content: [{ type: 'text', text: 'bad' }],
            provenance: { blockId: 'frame.bad', origin: 'current' },
          },
        ],
        directives: [],
      },
    });
    expect(() => compileSemanticPromptIR(misplacedOrigin)).toThrow(
      'SEMANTIC_IR_SINGLE_CURRENT_INPUT'
    );

    const emptyCurrent = fullIR({
      currentInput: block({
        id: 'input.empty',
        zone: 'currentInput',
        authority: 'conversation',
        stability: 'volatile',
        category: 'current-input',
        text: '   ',
      }),
    });
    expect(() => compileSemanticPromptIR(emptyCurrent)).toThrow('SEMANTIC_IR_EMPTY_CURRENT_INPUT');

    const badAuthoredStart = fullIR({
      immutableTranscript: [
        {
          id: 'turn.bad-start',
          role: 'user',
          authoredStart: true,
          content: [{ type: 'text', text: 'not assistant' }],
          provenance: { blockId: 'turn.bad-start', origin: 'history' },
        },
      ],
    });
    expect(() => compileSemanticPromptIR(badAuthoredStart)).toThrow(
      'PROMPT_INVALID_HISTORY_SOURCE'
    );
  });

  test('enforces cache anchor bounds (<=3, existing non-empty non-volatile targets only)', () => {
    const turn1 = fullIR({ immutableTranscript: [], workingMemory: [] });
    expect(defaultSemanticCacheAnchors(turn1).map((a) => a.afterBlockId)).toEqual(['canon.world']);

    // Missing target
    expect(() =>
      compileSemanticPromptIR(
        fullIR({
          cacheAnchors: [{ blockId: 'c1', afterBlockId: 'does.not.exist', policy: 'prefer' }],
        })
      )
    ).toThrow('PROMPT_INVALID_CACHE');

    // Volatile target
    expect(() =>
      compileSemanticPromptIR(
        fullIR({
          cacheAnchors: [{ blockId: 'c1', afterBlockId: 'frame.cast', policy: 'prefer' }],
        })
      )
    ).toThrow('PROMPT_INVALID_CACHE');

    // Empty transcript turn is rejected explicitly
    expect(() =>
      compileSemanticPromptIR(
        fullIR({
          immutableTranscript: [
            {
              id: 'turn.empty',
              role: 'assistant',
              content: [{ type: 'text', text: '   ' }],
              provenance: { blockId: 'turn.empty', origin: 'history' },
            },
          ],
        })
      )
    ).toThrow('SEMANTIC_IR_EMPTY_TRANSCRIPT_TURN');

    // Empty optional canon block omitted -> anchor targeting it fails with PROMPT_INVALID_CACHE
    expect(() =>
      compileSemanticPromptIR(
        fullIR({
          canon: [
            block({
              id: 'canon.empty',
              zone: 'canon',
              authority: 'reference',
              stability: 'session-static',
              category: 'canon-world',
              text: '   ',
            }),
          ],
          cacheAnchors: [{ blockId: 'c1', afterBlockId: 'canon.empty', policy: 'prefer' }],
        })
      )
    ).toThrow('PROMPT_INVALID_CACHE');

    // Empty text part alongside an image is stripped cleanly during compilation
    const imageOnly = compileSemanticPromptIR(
      fullIR({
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
      })
    );
    expect(imageOnly.messages.find((m) => m.id === 'input.img-only')!.content).toEqual([
      { type: 'image', image: sampleImage },
    ]);

    // SemanticPromptError maps to AppError cleanly in server/app-errors.ts
    const mappedInvalid = asAppError(new SemanticPromptError('SEMANTIC_IR_CANON_AUTHORITY'));
    expect(mappedInvalid).toBeInstanceOf(AppError);
    expect((mappedInvalid as AppError).code).toBe('RISU_PROMPT_INVALID');
    const mappedLimit = asAppError(new SemanticPromptError('PROMPT_PROGRAM_LIMIT'));
    expect((mappedLimit as AppError).code).toBe('RISU_PROMPT_TOO_LARGE');

    // >3 distinct explicit anchors rejected
    expect(() =>
      compileSemanticPromptIR(
        fullIR({
          cacheAnchors: [
            { blockId: 'c1', afterBlockId: 'const.creative', policy: 'prefer' },
            { blockId: 'c2', afterBlockId: 'canon.world', policy: 'prefer' },
            { blockId: 'c3', afterBlockId: 'memory.summary', policy: 'prefer' },
            { blockId: 'c4', afterBlockId: 'turn.a1', policy: 'prefer' },
          ],
        })
      )
    ).toThrow('PROMPT_CACHE_LIMIT');
  });

  test('validateProviderPrompt rejects extra unknown fields and layout mismatches', () => {
    const compiled = compileSemanticPromptIR(fullIR());
    expect(() => validateProviderPrompt({ ...compiled, unknownField: 123 })).toThrow(
      'PROMPT_INVALID_FIELDS'
    );

    const brokenLayout = structuredClone(compiled);
    delete brokenLayout.layout.blocks['canon.world'];
    expect(() => validateProviderPrompt(brokenLayout)).toThrow('SEMANTIC_IR_LAYOUT_MISMATCH');

    // Two turnFrame blocks with authority='author-direction' and omitted turnFrameSlot must trigger SEMANTIC_IR_SINGLE_DIRECTIVE_BLOCK
    const duplicateInferredDirectives = structuredClone(compiled);
    const existingDir = duplicateInferredDirectives.messages.find(
      (m) => duplicateInferredDirectives.layout.blocks[m.id]?.turnFrameSlot === 'directives'
    )!;
    delete duplicateInferredDirectives.layout.blocks[existingDir.id]!.turnFrameSlot;
    duplicateInferredDirectives.messages.push({
      id: 'dir.inferred.second',
      role: 'system',
      content: [{ type: 'text', text: 'Second inferred directive.' }],
      completion: 'complete',
      provenance: { blockId: 'dir.inferred.second', origin: 'prompt' },
    });
    duplicateInferredDirectives.layout.blocks['dir.inferred.second'] = {
      zone: 'turnFrame',
      authority: 'author-direction',
      stability: 'volatile',
      category: 'turn-directive',
      provenance: { blockId: 'dir.inferred.second', origin: 'prompt' },
    };
    expect(() => validateProviderPrompt(duplicateInferredDirectives)).toThrow(
      'SEMANTIC_IR_SINGLE_DIRECTIVE_BLOCK'
    );

    // Wrong message roles for zones must be rejected with PROMPT_INVALID_MESSAGE
    for (const [targetId, badRole] of [
      ['const.creative', 'user'],
      ['canon.world', 'user'],
      ['memory.summary', 'system'],
      ['frame.cast', 'system'],
      [SEMANTIC_MERGED_DIRECTIVES_ID, 'user'],
    ] as const) {
      const wrongRole = structuredClone(compiled);
      wrongRole.messages.find((m) => m.id === targetId)!.role = badRole;
      expect(() => validateProviderPrompt(wrongRole)).toThrow('PROMPT_INVALID_MESSAGE');
    }

    // compileRisuPrompt strictly rejects non-legacy compilerVersion (cannot emit layout-less IR)
    expect(() =>
      compileRisuPrompt(createDefaultRisuPrompt('Write cleanly.'), {
        slots: {},
        history: [{ id: 'u1', role: 'user', text: 'Hello.', current: true }],
        compilerVersion: SEMANTIC_PROMPT_IR_VERSION,
      })
    ).toThrow('PROMPT_INVALID_COMPILED');

    // Helper conversion from PromptCompilation
    const compilation: PromptCompilation = {
      compilerVersion: SEMANTIC_PROMPT_IR_VERSION,
      values: {},
      messages: compiled.messages,
      cachePlan: compiled.cachePlan,
      layout: compiled.layout,
      meta: compiled.meta,
      trace: [],
      historyScope: 'm2-recent-or-full',
      warnings: [],
    };
    const prompt = providerPromptFromCompilation(compilation);
    expect(isSemanticProviderPrompt(prompt)).toBe(true);
    expect(() => validateProviderPrompt(prompt)).not.toThrow();
  });

  test('appendSemanticToolHistory and appendSemanticTurnDirective preserve all IR invariants', () => {
    const compiled = compileSemanticPromptIR(fullIR());
    const withTools = appendSemanticToolHistory(compiled, [
      {
        callId: 'call-1',
        name: 'knowledge.read',
        args: { ids: ['lore-1'] },
        result: { title: '등대 일지', text: '1924년 폭풍의 기록.' },
        denied: false,
      },
    ]);
    expect(() => validateProviderPrompt(withTools)).not.toThrow();
    const toolMsg = withTools.messages.find((m) => m.id === SEMANTIC_TOOL_HISTORY_BLOCK_ID)!;
    expect(withTools.layout.blocks[toolMsg.id]).toMatchObject({
      zone: 'turnFrame',
      turnFrameSlot: 'context',
      authority: 'reference',
      category: 'tool-history',
    });

    const withLastCall = appendSemanticTurnDirective(withTools, 'Finish cleanly now.');
    expect(() => validateProviderPrompt(withLastCall)).not.toThrow();
    const dirMsgs = withLastCall.messages.filter(
      (m) => withLastCall.layout.blocks[m.id]?.turnFrameSlot === 'directives'
    );
    expect(dirMsgs).toHaveLength(1);
    expect((dirMsgs[0]!.content[0] as { text: string }).text).toContain('Finish cleanly now.');
  });

  test('promptCapabilities classifies every protocol cleanly while acceptsMidConversationSystem stays untouched', () => {
    expect(promptCapabilities('anthropic-messages-v1', 'claude-fable-5-2')).toEqual({
      instructionPlacement: 'anthropic-after-user',
      supportsAssistantFirst: false,
      cacheStrategy: 'hybrid',
      maxCacheBreakpoints: 3,
    });
    expect(
      promptCapabilities('anthropic-messages-v1', 'claude-opus-5-5').instructionPlacement
    ).toBe('anthropic-after-user');
    expect(
      promptCapabilities('anthropic-messages-v1', 'claude-unverified-4').instructionPlacement
    ).toBe('fold-into-user');

    expect(promptCapabilities('vertex-gemini-v1', 'gemini-4-carbon')).toMatchObject({
      instructionPlacement: 'gemini-before-user',
      supportsAssistantFirst: true,
      cacheStrategy: 'implicit',
    });
    expect(
      promptCapabilities('google-gemini-v1', 'models/gemini-4-neon').instructionPlacement
    ).toBe('gemini-before-user');
    expect(promptCapabilities('vertex-gemini-v1', 'gemini-3.5-pro').instructionPlacement).toBe(
      'fold-into-user'
    );

    expect(promptCapabilities('openai-responses-v1', 'gpt-6.2-astra')).toMatchObject({
      instructionPlacement: 'responses-turn-instructions',
      cacheStrategy: 'hybrid',
      maxCacheBreakpoints: 3,
    });
    expect(promptCapabilities('openai-responses-v1', 'gpt-6.3-astra')).toMatchObject({
      instructionPlacement: 'responses-turn-instructions',
      cacheStrategy: 'hybrid',
      maxCacheBreakpoints: 3,
    });
    expect(
      promptCapabilities('openai-responses-v1', 'gpt-6.9-unverified').instructionPlacement
    ).toBe('ordered-system');
    expect(promptCapabilities('openai-responses-v1', 'gpt-5.6-sol').instructionPlacement).toBe(
      'ordered-system'
    );

    expect(promptCapabilities('deepseek-chat-v1', 'deepseek-v4-pro').instructionPlacement).toBe(
      'ordered-system'
    );
    expect(promptCapabilities('openai-chat-v1', 'custom-proxy-model').instructionPlacement).toBe(
      'fold-into-user'
    );
    expect(promptCapabilities('vercel-chat-v1', 'google/gemini-3-pro').instructionPlacement).toBe(
      'fold-into-user'
    );

    // Legacy acceptsMidConversationSystem remains untouched.
    expect(acceptsMidConversationSystem('gemini-4-carbon', 'vertex-gemini-v1')).toBe(true);
    expect(acceptsMidConversationSystem('gemini-3.5-pro', 'vertex-gemini-v1')).toBe(false);
    expect(acceptsMidConversationSystem('claude-fable-5-2', 'anthropic-messages-v1')).toBe(true);
    expect(acceptsMidConversationSystem('google/gemini-2.5-pro', 'vercel-chat-v1')).toBe(false);
  });
});
