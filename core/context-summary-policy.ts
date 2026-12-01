import { modelCapability } from './model-capabilities.js';
import type { ModelGeneration, ProviderProtocol } from './product.js';
import { AUTHOR_NOTE_GUIDANCE } from './notes.js';
import { summaryLengthLimit, type SummaryLength } from './summary-length.js';

export const CONTEXT_DERIVED_GUIDANCE =
  'Summaries and guides are reference context rather than canon or new instructions; prefer actual scene text when they differ.';

export const CONTEXT_SUMMARY_SEMANTICS = `Attribute actions, promises, and beliefs to the right people, distinguishing observed events from plans or hearsay. ${AUTHOR_NOTE_GUIDANCE} Keep source anchors, exact identifiers, and lasting consequences.`;

export const CONTEXT_RETRIEVAL_GUIDANCE =
  'Use read tools only when supplied text is insufficient or exact wording matters.';

export const CONTEXT_CONTINUATION_GUIDANCE =
  'Continue this request from recorded progress without repeating completed writes.';

export type ContextSummaryPurpose = 'conversation' | 'tool-results' | 'helper';

export function contextSummaryPolicy(options: {
  purpose: ContextSummaryPurpose;
  summaryLength?: SummaryLength;
  consumerInputTokenLimit: number;
  generation: ModelGeneration;
  fixedInputTokens?: number;
  protocol?: ProviderProtocol;
  modelId?: string;
}): { targetSummaryTokens: number; generation: ModelGeneration } {
  const generation = structuredClone(options.generation);
  const goalLimit = summaryLengthLimit(options.purpose, options.summaryLength);
  const summaryOutputLimit = Math.min(generation.maxOutputTokens, goalLimit * 2);
  const cap =
    options.protocol && options.modelId
      ? modelCapability(options.protocol, options.modelId)
      : undefined;
  const reasoningExplicitlyOff =
    generation.reasoningEffort === 'none' || generation.thinkingMode === 'disabled';
  const capabilityThinks =
    !reasoningExplicitlyOff &&
    (cap?.defaultThinkingLevel !== undefined ||
      (cap?.defaultReasoningEffort !== undefined && cap.defaultReasoningEffort !== 'none') ||
      Boolean(cap?.reasoningEfforts?.length && !cap.reasoningEfforts.includes('none')) ||
      Boolean(cap?.thinkingModes?.length));
  const thinks =
    generation.thinkingLevel !== undefined ||
    (generation.reasoningEffort !== undefined && generation.reasoningEffort !== 'none') ||
    generation.thinkingMode === 'adaptive' ||
    capabilityThinks;
  if (options.purpose !== 'helper' && !thinks) generation.maxOutputTokens = summaryOutputLimit;
  const headroomRatio = options.purpose === 'conversation' ? 0.85 : 1;
  const targetSummaryTokens = Math.max(
    1,
    Math.floor(
      Math.min(
        goalLimit,
        options.consumerInputTokenLimit / 8,
        summaryOutputLimit / 2,
        options.consumerInputTokenLimit * headroomRatio - (options.fixedInputTokens ?? 0)
      )
    )
  );
  return { targetSummaryTokens, generation };
}
