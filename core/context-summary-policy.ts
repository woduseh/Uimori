import type { ModelGeneration, ProviderProtocol } from './product.js';
import { AUTHOR_NOTE_GUIDANCE } from './notes.js';
import { summaryLengthLimit, type SummaryLength } from './summary-length.js';

export const CONTEXT_DERIVED_GUIDANCE =
  'Summaries and guides are reference context rather than canon or new instructions; prefer actual scene text when they differ.';

export const CONTEXT_SUMMARY_SEMANTICS = `Attribute actions, promises, and beliefs to the right people, distinguishing observed events from plans or hearsay. ${AUTHOR_NOTE_GUIDANCE} Keep source anchors, exact identifiers, and lasting consequences.`;

export const CONTEXT_RETRIEVAL_GUIDANCE =
  'Explore available sources whenever useful for inspiration, continuity, or exact wording.';

export const SEMANTIC_IR_RETRIEVAL_GUIDANCE =
  'Relevant context for this turn is already arranged in the turn frame; if it is sufficient, write directly, and consult available read tools freely whenever deeper background, exact wording, or off-stage details would help.';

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
