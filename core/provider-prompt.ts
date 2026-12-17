import {
  PROMPT_COMPILER_VERSION,
  type LegacyPromptCompilerVersion,
  type LogicalMessage,
  type PromptCacheAnchor,
  type PromptCompilation,
  type PromptValue,
} from './risu-prompt.js';
import {
  effectiveTurnFrameSlot,
  SEMANTIC_PROMPT_IR_VERSION,
  SemanticPromptError,
  type FlattenedSemanticOrigin,
  type SemanticLayout,
  type SemanticPromptIRVersion,
  type SemanticPromptMeta,
} from './semantic-prompt-ir.js';

export type LegacyRisuProviderPrompt = {
  compilerVersion: LegacyPromptCompilerVersion;
  messages: LogicalMessage[];
  cachePlan: PromptCacheAnchor[];
  values: Record<string, PromptValue>;
  /** Present when this prompt was flattened in-memory from a SemanticProviderPrompt for Risu editRequest hooks. */
  semanticOrigin?: FlattenedSemanticOrigin;
};

export type SemanticProviderPrompt = {
  compilerVersion: SemanticPromptIRVersion;
  messages: LogicalMessage[];
  cachePlan: PromptCacheAnchor[];
  layout: SemanticLayout;
  meta?: SemanticPromptMeta;
};

export type ResolvedProviderPrompt = LegacyRisuProviderPrompt | SemanticProviderPrompt;

export function isSemanticProviderPrompt(
  prompt: ResolvedProviderPrompt | PromptCompilation | null | undefined
): prompt is SemanticProviderPrompt {
  return (
    prompt !== null &&
    prompt !== undefined &&
    prompt.compilerVersion === SEMANTIC_PROMPT_IR_VERSION &&
    'layout' in prompt &&
    prompt.layout !== undefined
  );
}

export function semanticLayoutOfPrompt(
  prompt: ResolvedProviderPrompt | PromptCompilation | null | undefined
): SemanticLayout | undefined {
  if (!prompt) return undefined;
  if (isSemanticProviderPrompt(prompt)) return prompt.layout;
  if ('semanticOrigin' in prompt && prompt.semanticOrigin) return prompt.semanticOrigin.layout;
  return undefined;
}

export function isSemanticOriginPrompt(
  prompt: ResolvedProviderPrompt | PromptCompilation | null | undefined
): boolean {
  return semanticLayoutOfPrompt(prompt) !== undefined;
}

export function isLegacyRisuProviderPrompt(
  prompt: ResolvedProviderPrompt | null | undefined
): prompt is LegacyRisuProviderPrompt {
  return (
    prompt !== null && prompt !== undefined && prompt.compilerVersion === PROMPT_COMPILER_VERSION
  );
}

export function providerPromptFromCompilation(
  compilation: PromptCompilation
): ResolvedProviderPrompt {
  if (compilation.compilerVersion === SEMANTIC_PROMPT_IR_VERSION) {
    if (!compilation.layout) throw new SemanticPromptError('SEMANTIC_IR_LAYOUT_MISMATCH');
    return {
      compilerVersion: SEMANTIC_PROMPT_IR_VERSION,
      messages: compilation.messages,
      cachePlan: compilation.cachePlan,
      layout: compilation.layout,
      ...(compilation.meta !== undefined ? { meta: compilation.meta } : {}),
    };
  }
  return {
    compilerVersion: compilation.compilerVersion,
    messages: compilation.messages,
    cachePlan: compilation.cachePlan,
    values: compilation.values,
  };
}

/**
 * Safely flattens a compiled Semantic IR prompt into an in-memory legacy message prompt
 * so Risu `editRequest` hooks can inspect and transform `messages` without dropping any
 * authored native preset sections, declarative controls, or host context.
 *
 * Places `turnDirectives` (e.g. `native.turn.response-controls`) before `turnContext` and
 * `currentInput` so Risu `.risup` ordering (21 -> 23) is preserved, `data[#data]` stays
 * the user's current input, and Gemini 4 keeps `system_input` directly between `model_output`
 * and `user_input` without placement downgrade. Original semantic layout/meta is retained on
 * `semanticOrigin` for downstream lore verification and context-part accounting.
 */
export function flattenSemanticProviderPrompt(
  prompt: SemanticProviderPrompt,
  values: Readonly<Record<string, PromptValue>> = {}
): LegacyRisuProviderPrompt {
  const constitution: LogicalMessage[] = [];
  const canon: LogicalMessage[] = [];
  const workingMemory: LogicalMessage[] = [];
  const immutableTranscript: LogicalMessage[] = [];
  const turnDirectives: LogicalMessage[] = [];
  const turnContext: LogicalMessage[] = [];
  const other: LogicalMessage[] = [];
  const currentInput: LogicalMessage[] = [];

  for (const message of prompt.messages) {
    const cloned = structuredClone(message);
    const layout = prompt.layout.blocks[message.id];
    if (!layout) {
      other.push(cloned);
    } else if (layout.zone === 'constitution') {
      constitution.push(cloned);
    } else if (layout.zone === 'canon') {
      canon.push(cloned);
    } else if (layout.zone === 'workingMemory') {
      workingMemory.push(cloned);
    } else if (layout.zone === 'immutableTranscript') {
      immutableTranscript.push(cloned);
    } else if (layout.zone === 'turnFrame') {
      if (effectiveTurnFrameSlot(layout) === 'directives') turnDirectives.push(cloned);
      else turnContext.push(cloned);
    } else if (layout.zone === 'currentInput') {
      currentInput.push(cloned);
    } else {
      other.push(cloned);
    }
  }

  return {
    compilerVersion: PROMPT_COMPILER_VERSION,
    messages: [
      ...constitution,
      ...canon,
      ...workingMemory,
      ...immutableTranscript,
      ...turnDirectives,
      ...turnContext,
      ...other,
      ...currentInput,
    ],
    cachePlan: structuredClone(prompt.cachePlan),
    values: structuredClone(values) as Record<string, PromptValue>,
    semanticOrigin: {
      version: SEMANTIC_PROMPT_IR_VERSION,
      layout: structuredClone(prompt.layout),
      ...(prompt.meta !== undefined ? { meta: structuredClone(prompt.meta) } : {}),
    },
  };
}
