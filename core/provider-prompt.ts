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
