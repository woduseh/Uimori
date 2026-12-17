import {
  PROMPT_COMPILER_VERSION,
  type LegacyPromptCompilerVersion,
  type LogicalMessage,
  type PromptCacheAnchor,
  type PromptCompilation,
  type PromptValue,
} from './risu-prompt.js';
import {
  SEMANTIC_PROMPT_IR_VERSION,
  SemanticPromptError,
  type SemanticLayout,
  type SemanticPromptIRVersion,
  type SemanticPromptMeta,
} from './semantic-prompt-ir.js';

export type LegacyRisuProviderPrompt = {
  compilerVersion: LegacyPromptCompilerVersion;
  messages: LogicalMessage[];
  cachePlan: PromptCacheAnchor[];
  values: Record<string, PromptValue>;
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
 */
export function flattenSemanticProviderPrompt(
  prompt: SemanticProviderPrompt,
  values: Readonly<Record<string, PromptValue>> = {}
): LegacyRisuProviderPrompt {
  return {
    compilerVersion: PROMPT_COMPILER_VERSION,
    messages: structuredClone(prompt.messages),
    cachePlan: structuredClone(prompt.cachePlan),
    values: structuredClone(values) as Record<string, PromptValue>,
  };
}
