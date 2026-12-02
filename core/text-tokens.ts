import { createHash } from 'node:crypto';
import { ProviderContractError } from './provider-errors.js';
import { localTokenizer, type TokenizerInfo } from './local-tokenizers.js';
import { isTokenizerProfileId, type TokenizerProfileId } from './tokenizer-profiles.js';

const TOKEN_PIECE_CACHE_LIMIT = 4096;
const tokenPieces = new Map<string, number>();

export function countTextTokens(text: string, profile?: TokenizerProfileId): number {
  if (typeof text !== 'string') throw new ProviderContractError('INVALID_CONTEXT_INPUT');
  if (profile !== undefined && !isTokenizerProfileId(profile))
    throw new ProviderContractError('INVALID_CONTEXT_INPUT');
  if (!text.length) return 0;
  const requested = profile ?? 'openai-o200k';
  const tokenizer = localTokenizer(requested);
  let tokens = 0;
  for (let start = 0; start < text.length; ) {
    let end = Math.min(text.length, start + 4096);
    if (
      end < text.length &&
      /[\uD800-\uDBFF]/u.test(text[end - 1]) &&
      /[\uDC00-\uDFFF]/u.test(text[end])
    )
      end--;
    const piece = text.slice(start, end);
    const key = `${requested}:${tokenizer.info.effective}:${tokenizer.info.fallback}:${createHash('sha256').update(piece, 'utf16le').digest('hex')}`;
    let count = tokenPieces.get(key);
    if (count === undefined) {
      count = tokenizer.count(piece);
    } else {
      tokenPieces.delete(key);
    }
    tokenPieces.set(key, count);
    if (tokenPieces.size > TOKEN_PIECE_CACHE_LIMIT)
      tokenPieces.delete(tokenPieces.keys().next().value!);
    tokens += count;
    start = end;
  }
  return tokens;
}

export function tokenizerInfo(profile?: TokenizerProfileId): TokenizerInfo {
  return localTokenizer(profile ?? 'openai-o200k').info;
}

export function textTokenExcerpt(
  text: string,
  maxTokens: number,
  options: { side?: 'start' | 'end'; marker?: string; profile?: TokenizerProfileId } = {}
): { text: string; tokens: number; truncated: boolean } {
  if (!Number.isSafeInteger(maxTokens) || maxTokens < 0)
    throw new ProviderContractError('INVALID_CONTEXT_BUDGET');
  const tokens = countTextTokens(text, options.profile);
  if (tokens <= maxTokens) return { text, tokens, truncated: false };
  let marker = options.marker ?? '';
  const markerTokens = marker ? countTextTokens(marker, options.profile) : 0;
  if (markerTokens > maxTokens) marker = '';
  const excerpt = (length: number) => {
    let at = options.side === 'end' ? text.length - length : length;
    if (
      at > 0 &&
      at < text.length &&
      /[\uD800-\uDBFF]/u.test(text[at - 1]) &&
      /[\uDC00-\uDFFF]/u.test(text[at])
    )
      at += options.side === 'end' ? 1 : -1;
    return options.side === 'end' ? marker + text.slice(at) : text.slice(0, at) + marker;
  };

  let low = 0;
  let high = text.length;
  if (text.length > 8192) {
    const budget = Math.max(0, maxTokens - (marker ? markerTokens : 0));
    const step = 4096;
    let accumulated = 0;
    let chunkLow = 0;
    let chunkHigh = text.length;
    if (options.side === 'end') {
      let pos = text.length;
      while (pos > 0) {
        let next = Math.max(0, pos - step);
        if (
          next > 0 &&
          /[\uD800-\uDBFF]/u.test(text[next - 1]) &&
          /[\uDC00-\uDFFF]/u.test(text[next])
        )
          next++;
        const pieceTokens = countTextTokens(text.slice(next, pos), options.profile);
        if (accumulated + pieceTokens > budget) {
          chunkHigh = Math.min(text.length, text.length - next + 64);
          break;
        }
        accumulated += pieceTokens;
        chunkLow = Math.max(0, text.length - next - 64);
        pos = next;
      }
    } else {
      let pos = 0;
      while (pos < text.length) {
        let next = Math.min(text.length, pos + step);
        if (
          next < text.length &&
          /[\uD800-\uDBFF]/u.test(text[next - 1]) &&
          /[\uDC00-\uDFFF]/u.test(text[next])
        )
          next--;
        const pieceTokens = countTextTokens(text.slice(pos, next), options.profile);
        if (accumulated + pieceTokens > budget) {
          chunkHigh = Math.min(text.length, next + 64);
          break;
        }
        accumulated += pieceTokens;
        chunkLow = Math.max(0, next - 64);
        pos = next;
      }
    }
    if (chunkLow > 0 && countTextTokens(excerpt(chunkLow), options.profile) <= maxTokens)
      low = chunkLow;
    if (chunkHigh < text.length && countTextTokens(excerpt(chunkHigh), options.profile) > maxTokens)
      high = chunkHigh;
  }

  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (countTextTokens(excerpt(middle), options.profile) <= maxTokens) low = middle;
    else high = middle - 1;
  }
  const result = excerpt(low);
  return { text: result, tokens: countTextTokens(result, options.profile), truncated: true };
}

export function textHeadTailTokenExcerpt(
  text: string,
  maxTokens: number,
  options: { marker?: string; profile?: TokenizerProfileId } = {}
): { text: string; tokens: number; truncated: boolean } {
  if (!Number.isSafeInteger(maxTokens) || maxTokens < 0)
    throw new ProviderContractError('INVALID_CONTEXT_BUDGET');
  const tokens = countTextTokens(text, options.profile);
  if (tokens <= maxTokens) return { text, tokens, truncated: false };
  const marker = options.marker ?? '\n\n[...]\n\n';
  const markerTokens = marker ? countTextTokens(marker, options.profile) : 0;
  if (markerTokens >= maxTokens) {
    return textTokenExcerpt(text, maxTokens, { marker: '', profile: options.profile });
  }
  const bodyBudget = maxTokens - markerTokens;
  const headBudget = Math.ceil(bodyBudget / 2);
  const tailBudget = bodyBudget - headBudget;
  let head = textTokenExcerpt(text, headBudget, {
    side: 'start',
    marker: '',
    profile: options.profile,
  }).text;
  const tail =
    tailBudget > 0
      ? textTokenExcerpt(text, tailBudget, {
          side: 'end',
          marker: '',
          profile: options.profile,
        }).text
      : '';
  let result = `${head}${marker}${tail}`;
  let resultTokens = countTextTokens(result, options.profile);
  if (resultTokens > maxTokens) {
    head = textTokenExcerpt(head, Math.max(0, headBudget - (resultTokens - maxTokens) - 2), {
      side: 'start',
      marker: '',
      profile: options.profile,
    }).text;
    result = `${head}${marker}${tail}`;
    resultTokens = countTextTokens(result, options.profile);
  }
  return { text: result, tokens: resultTokens, truncated: true };
}
