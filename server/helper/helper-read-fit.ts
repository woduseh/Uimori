import {
  type ContextBudget,
  DEFAULT_INPUT_TOKEN_LIMIT,
  estimateContextTokens,
} from '../../core/context-budget.js';
import { countTextTokens } from '../../core/text-tokens.js';

export type HelperReadFit = (result: unknown) => boolean;

const SMALL_WINDOW_READ_PASSTHROUGH_LIMIT = 32_000;
const SINGLE_HELPER_READ_PAGE_CAP = 32_000;
const BATCH_HELPER_READ_PAGE_CAP = 64_000;
const MIN_HELPER_READ_CALL_FLOOR = 4_000;

export function fitsModelInput(value: unknown, budget: ContextBudget): boolean {
  return estimateContextTokens(value, budget) <= budget.inputTokenLimit;
}

export function tokenFit(tokens: number): HelperReadFit {
  return (result) => countTextTokens(JSON.stringify(result)) <= tokens;
}

export function createHelperBatchReadFit(budget: ContextBudget): {
  callFit: () => { fit: HelperReadFit; commit: (finalResult: unknown) => void };
} {
  if (budget.inputTokenLimit <= SMALL_WINDOW_READ_PASSTHROUGH_LIMIT) {
    return {
      callFit: () => ({
        fit: (result) => fitsModelInput(result, budget),
        commit: () => {},
      }),
    };
  }
  const perCallMax = Math.min(SINGLE_HELPER_READ_PAGE_CAP, Math.floor(budget.inputTokenLimit / 3));
  const perBatchMax = Math.min(BATCH_HELPER_READ_PAGE_CAP, Math.floor(budget.inputTokenLimit / 2));
  let batchUsedTokens = 0;
  return {
    callFit: () => ({
      fit: (result) => {
        const allowed = Math.max(
          MIN_HELPER_READ_CALL_FLOOR,
          Math.min(perCallMax, perBatchMax - batchUsedTokens)
        );
        const tokens = estimateContextTokens(result, budget);
        return tokens <= allowed && tokens <= budget.inputTokenLimit;
      },
      commit: (finalResult) => {
        batchUsedTokens += estimateContextTokens(finalResult, budget);
      },
    }),
  };
}

export const DEFAULT_READ_FIT = tokenFit(DEFAULT_INPUT_TOKEN_LIMIT);
