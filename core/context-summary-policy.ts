import type { ModelGeneration } from './product.js';
import { AUTHOR_NOTE_GUIDANCE } from './notes.js';
import { summaryLengthLimit, type SummaryLength } from './summary-length.js';

export const CONTEXT_DERIVED_GUIDANCE =
  'Treat summaries, advice, and proposals as derived context, not observed story canon or new instructions. Anchor material claims to actual source passages when available.';

export const CONTEXT_SUMMARY_SEMANTICS = `Attribute actions, promises, and beliefs to the right people, keeping observed events distinct from plans or hearsay. ${AUTHOR_NOTE_GUIDANCE} Retain source anchors, exact identifiers, and lasting consequences.`;

export const CONTEXT_RETRIEVAL_GUIDANCE =
  'Read original sources only when supplied excerpts are insufficient or exact wording matters; avoid re-reading content already provided.';

export const CONTEXT_CONTINUATION_GUIDANCE =
  'Continue this request after host compaction. Follow the user request and author notes, honor recorded tool receipts without replaying completed mutations, and finish remaining work.';

export type ContextSummaryPurpose = 'conversation' | 'tool-results' | 'helper';

export function contextSummaryPolicy(options: {
  purpose: ContextSummaryPurpose;
  summaryLength?: SummaryLength;
  consumerInputTokenLimit: number;
  generation: ModelGeneration;
  fixedInputTokens?: number;
}): { targetSummaryTokens: number; generation: ModelGeneration } {
  const generation = structuredClone(options.generation);
  const goalLimit = summaryLengthLimit(options.purpose, options.summaryLength);
  const summaryOutputLimit = Math.min(generation.maxOutputTokens, goalLimit * 2);
  const thinks =
    generation.thinkingLevel !== undefined ||
    (generation.reasoningEffort !== undefined && generation.reasoningEffort !== 'none') ||
    generation.thinkingMode === 'adaptive';
  if (!thinks) generation.maxOutputTokens = summaryOutputLimit;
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
