import {
  type ContextBudget,
  DEFAULT_INPUT_TOKEN_LIMIT,
  estimateContextTokens,
} from '../../core/context-budget.js';
import { countTextTokens } from '../../core/text-tokens.js';

export type HelperReadFit = (result: unknown) => boolean;

export const DEFAULT_TEXT_PAGE_CHARS = 200_000;

const SMALL_WINDOW_READ_PASSTHROUGH_LIMIT = 32_000;
const SINGLE_HELPER_READ_PAGE_CAP = 120_000;
const BATCH_HELPER_READ_PAGE_CAP = 240_000;
const MIN_HELPER_READ_CALL_FLOOR = 8_000;

function clampUtf16Boundary(value: string, index: number): number {
  return index > 0 && index < value.length && /[\uDC00-\uDFFF]/u.test(value[index]!)
    ? index - 1
    : index;
}

export function fitTextPageEnd(
  value: string,
  start: number,
  maxEnd: number,
  fitsAt: (end: number) => boolean
): number {
  const upper = clampUtf16Boundary(value, Math.min(value.length, maxEnd));
  if (upper <= start) return start;
  if (fitsAt(upper)) return upper;
  let low = start + 1;
  let high = upper - 1;
  let best = start;
  while (low <= high) {
    const mid = Math.floor((low + high) / 2);
    const end = clampUtf16Boundary(value, mid);
    if (end <= start) {
      low = mid + 1;
      continue;
    }
    if (fitsAt(end)) {
      best = end;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return best;
}

export function fitsModelInput(value: unknown, budget: ContextBudget): boolean {
  return estimateContextTokens(value, budget) <= budget.inputTokenLimit;
}

export function tokenFit(tokens: number): HelperReadFit {
  return (result) => countTextTokens(JSON.stringify(result)) <= tokens;
}

export function createHelperBatchReadFit(budget: ContextBudget): {
  callFit: (pendingInGroup?: () => number) => {
    fit: HelperReadFit;
    commit: (finalResult: unknown) => void;
    release: () => void;
  };
} {
  if (budget.inputTokenLimit <= SMALL_WINDOW_READ_PASSTHROUGH_LIMIT) {
    return {
      callFit: () => ({
        fit: (result) => fitsModelInput(result, budget),
        commit: () => {},
        release: () => {},
      }),
    };
  }
  const perCallMax = Math.min(
    SINGLE_HELPER_READ_PAGE_CAP,
    Math.floor(budget.inputTokenLimit * 0.35)
  );
  const perBatchMax = Math.min(
    BATCH_HELPER_READ_PAGE_CAP,
    Math.floor(budget.inputTokenLimit * 0.5)
  );
  let batchUsedTokens = 0;
  let activeCalls = 0;
  return {
    callFit: (pendingInGroup) => {
      activeCalls++;
      let settled = false;
      const settle = (tokens = 0) => {
        if (settled) return;
        settled = true;
        activeCalls = Math.max(0, activeCalls - 1);
        batchUsedTokens += tokens;
      };
      return {
        fit: (result) => {
          const share = Math.max(1, activeCalls, pendingInGroup?.() ?? 1);
          const remaining = Math.max(0, perBatchMax - batchUsedTokens);
          const allowed = Math.max(
            MIN_HELPER_READ_CALL_FLOOR,
            Math.min(perCallMax, Math.floor(remaining / share))
          );
          const tokens = estimateContextTokens(result, budget);
          return tokens <= allowed && tokens <= budget.inputTokenLimit;
        },
        commit: (finalResult) => {
          settle(estimateContextTokens(finalResult, budget));
        },
        release: () => {
          settle(0);
        },
      };
    },
  };
}

export const DEFAULT_READ_FIT = tokenFit(DEFAULT_INPUT_TOKEN_LIMIT);
