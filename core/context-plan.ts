import type { Usage } from './types.js';
import type { ContextBudget } from './context-budget.js';
import { isStoredRequestImageError, type StoredRequestImageError } from './request-images.js';

export type ContextPlan = {
  version: 1;
  status: 'pending' | 'ready' | 'failed';
  budget: ContextBudget;
  dependencyKey: string;
  estimatedInputTokens: number | null;
  compacted: { revision: string; hash: string; viewHash?: string }[];
  recentSourceRevisions: string[];
  summary: string | null;
  summaryCalls: number;
  usage: Usage;
  error: string | null;
};

export const CONTEXT_ERROR_CODES = [
  'CANCELLED',
  'CONTEXT_CANCELLED',
  'CONNECTION_NOT_AUTHORIZED',
  'CONTEXT_ATTEMPT_START_FAILED',
  'CONTEXT_ATTEMPT_FINISH_FAILED',
  'CONTEXT_ATTEMPT_MISSING',
  'CONTEXT_BUDGET_MISMATCH',
  'CONTEXT_CHECKPOINT_INVALID',
  'CONTEXT_COMPACTION_CALL_LIMIT',
  'CONTEXT_COMPACTION_EMPTY',
  'CONTEXT_COMPACTION_EOF',
  'CONTEXT_COMPACTION_FAILED',
  'CONTEXT_COMPACTION_PARTIAL',
  'CONTEXT_COMPACTION_PROVIDER_ERROR',
  'CONTEXT_COMPACTION_REFUSED',
  'CONTEXT_COMPACTION_TIMEOUT',
  'CONTEXT_COMPACTION_UNEXPECTED_TOOLS',
  'CONTEXT_DEPENDENCIES_CHANGED',
  'CONTEXT_FIXED_INPUT_TOO_LARGE',
  'CONTEXT_INPUT_MISSING',
  'CONTEXT_JOB_NOT_RUNNING',
  'CONTEXT_LOGICAL_PAIR_MISSING',
  'CONTEXT_PLAN_REQUIRED',
  'CONTEXT_PROGRESS_SAVE_FAILED',
  'CONTEXT_SOURCE_HASH_MISMATCH',
  'CONTEXT_SOURCE_MISMATCH',
  'CONTEXT_SUMMARY_MODEL_DISABLED',
  'CONTEXT_SUMMARY_TARGET_TOO_SMALL',
  'CONTEXT_SUMMARY_TOO_LARGE',
  'CONTEXT_TOOL_COMPACTION_CALL_LIMIT',
  'CONTEXT_TOOL_COMPACTION_EOF',
  'CONTEXT_TOOL_COMPACTION_FAILED',
  'CONTEXT_TOOL_COMPACTION_FIXED_INPUT_TOO_LARGE',
  'CONTEXT_TOOL_COMPACTION_NO_PROGRESS',
  'CONTEXT_TOOL_RESULTS_TOO_LARGE',
  'CONTEXT_WINDOW_EXCEEDED',
] as const;
export type ContextErrorCode = (typeof CONTEXT_ERROR_CODES)[number];
const contextErrorCodes: ReadonlySet<string> = new Set(CONTEXT_ERROR_CODES);
export const isContextErrorCode = (value: string): value is ContextErrorCode =>
  contextErrorCodes.has(value);
export const MODEL_REQUIRED_PATTERN = /^MODEL_REQUIRED:([a-z][a-zA-Z]*)$/u;
export const CONTEXT_PROMPT_ERROR_CODES = [
  'PROMPT_PREFILL_UNSUPPORTED',
  'PROMPT_COMPLETED_ASSISTANT_AT_END_UNSUPPORTED',
  'PROMPT_MID_SYSTEM_UNSUPPORTED',
  'PROMPT_MID_SYSTEM_PLACEMENT_UNSUPPORTED',
  'PROMPT_CACHE_UNSUPPORTED',
  'PROMPT_CACHE_LIMIT',
] as const;
export type ContextPromptErrorCode = (typeof CONTEXT_PROMPT_ERROR_CODES)[number];
const contextPromptErrorCodes: ReadonlySet<string> = new Set(CONTEXT_PROMPT_ERROR_CODES);
export type ModelRequiredCode = `MODEL_REQUIRED:${string}`;
export type ContextFailureCode =
  | ContextErrorCode
  | ContextPromptErrorCode
  | StoredRequestImageError
  | ModelRequiredCode;
export function asContextFailureCode(value: string): ContextFailureCode | undefined {
  if (MODEL_REQUIRED_PATTERN.test(value)) return value as ModelRequiredCode;
  const base = value.split(':', 1)[0];
  return isContextErrorCode(base) ||
    contextPromptErrorCodes.has(base) ||
    isStoredRequestImageError(base)
    ? (base as ContextFailureCode)
    : undefined;
}
