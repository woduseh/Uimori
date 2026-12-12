import { DEFAULT_INPUT_TOKEN_LIMIT } from '../../core/context-budget.js';
import { countTextTokens } from '../../core/text-tokens.js';

export type HelperReadFit = (result: unknown) => boolean;

export const DEFAULT_TEXT_PAGE_CHARS = 200_000;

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

export function tokenFit(tokens: number): HelperReadFit {
  return (result) => countTextTokens(JSON.stringify(result)) <= tokens;
}

export const DEFAULT_READ_FIT = tokenFit(DEFAULT_INPUT_TOKEN_LIMIT);
