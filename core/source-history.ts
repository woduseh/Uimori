import { sha256Hex } from './sha256.js';
import { textTokenExcerpt } from './text-tokens.js';

export const STORY_READ_DEFAULT_TOKENS = 8_192;
export const STORY_READ_MAX_TOKENS = 24_576;
export const STORY_READ_MAX_CHARS = 48_000;
const STORY_SEARCH_EXCERPT_TOKENS = 120;
const STORY_SEARCH_MAX_EXCERPT_TOKENS = 2000;

export type SourceHistoryItem = {
  revision: string;
  text: string;
  contentHash?: string;
  requestText?: string | null;
};
export type SourceScope = { chatId: string; history: readonly SourceHistoryItem[] };
export function sourceSceneScope(scope: SourceScope) {
  const head = scope.history.at(-1);
  return {
    chatId: scope.chatId,
    headRevision: head?.revision ?? null,
    headHash: head ? (head.contentHash ?? sourceHash(head.text)) : null,
    numbering: 'source-ancestry-1-based' as const,
  };
}
export const sourceHash = sha256Hex;
const validatedHashes = new WeakMap<SourceHistoryItem, { text: string; hash: string }>();
const fail = (code: string): never => {
  throw new Error(`STORY_${code}`);
};
export function validateSourceHistory(scope: SourceScope) {
  if (!scope.chatId?.trim() || !Array.isArray(scope.history)) return fail('INVALID_SCOPE');
  const seen = new Set<string>();
  return scope.history.map((item) => {
    if (!item.revision?.trim() || typeof item.text !== 'string' || seen.has(item.revision))
      return fail('INVALID_HISTORY');
    seen.add(item.revision);
    const cached = validatedHashes.get(item);
    const contentHash = cached && cached.text === item.text ? cached.hash : sourceHash(item.text);
    if (item.contentHash !== undefined && item.contentHash !== contentHash)
      fail('SOURCE_HASH_MISMATCH');
    if (cached?.text !== item.text)
      validatedHashes.set(item, { text: item.text, hash: contentHash });
    return { ...item, contentHash };
  });
}
const limitValue = (value: number | undefined, fallback: number, max: number) => {
  const n = value ?? fallback;
  if (!Number.isSafeInteger(n) || n < 1 || n > max) return fail('INVALID_LIMIT');
  return n;
};
export function readStorySource(
  scope: SourceScope,
  request: { revision: string; offset?: number; limit?: number; maxTokens?: number }
) {
  const source = validateSourceHistory(scope).find((item) => item.revision === request.revision);
  if (!source) return fail('OUT_OF_SCOPE');
  const start = request.offset ?? 0,
    maxTokens = limitValue(request.maxTokens, STORY_READ_DEFAULT_TOKENS, STORY_READ_MAX_TOKENS);
  const legacyLimit =
    request.limit === undefined ? undefined : limitValue(request.limit, 4000, STORY_READ_MAX_CHARS);
  if (!Number.isSafeInteger(start) || start < 0 || start > source.text.length)
    fail('INVALID_OFFSET');
  const available = source.text.slice(
    start,
    legacyLimit === undefined ? undefined : start + legacyLimit
  );
  const quote =
    legacyLimit !== undefined && request.maxTokens === undefined
      ? available
      : textTokenExcerpt(available, maxTokens).text;
  const end = start + quote.length;
  return {
    text: quote,
    source: { revision: source.revision, hash: source.contentHash, start, end, quote },
    totalChars: source.text.length,
    truncated: end < source.text.length,
    nextOffset: end < source.text.length ? end : null,
  };
}
const fold = (text: string) => text.normalize('NFKC').toLocaleLowerCase('en');
const WORD_OR_CJK_RE = /[\p{L}\p{M}\p{N}_-]+/gu;
const CJK_RUN_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu;
const KOREAN_PARTICLE_SUFFIX_RE =
  /(?:에게서|한테서|로부터|으로부터|이라고|라고도|에서는|에서도|에게는|한테는|으로는|까지는|부터는|처럼은|보다는|이라는|이라서|였지만|었지만|았지만|였는데|었는데|았는데|했던|하던|았던|었던|였을|었을|았을|에게|한테|에서|으로|부터|까지|처럼|보다|라고|이랑|이나|마저|조차|밖에|마다|만의|에도|에는|에겐|과의|와의|은|는|이|가|을|를|의|에|로|와|과|랑|도|만)$/u;

export function stemKoreanTerm(term: string): string {
  const folded = fold(term);
  const stripped = folded.replace(KOREAN_PARTICLE_SUFFIX_RE, '');
  const hangulChars = [...stripped].filter((ch) => /\p{Script=Hangul}/u.test(ch)).length;
  return stripped.length >= 2 && (hangulChars >= 2 || stripped.length >= 3) ? stripped : folded;
}

export function searchTerms(query: string): string[] {
  const raw = fold(query)
    .split(/[\s,.;:!?()[\]{}"'“”‘’<>|\\/]+/u)
    .filter(Boolean);
  return raw.length > 0 ? raw : fold(query).split(/\s+/u).filter(Boolean);
}

type QueryTermGroup = {
  raw: string;
  stem: string;
  ngrams: string[];
};

function buildQueryTermGroups(query: string): QueryTermGroup[] {
  const tokens = fold(query).match(WORD_OR_CJK_RE) ?? searchTerms(query);
  const seen = new Set<string>();
  const groups: QueryTermGroup[] = [];
  for (const raw of tokens) {
    if (!raw || seen.has(raw)) continue;
    seen.add(raw);
    const stem = stemKoreanTerm(raw);
    const ngrams: string[] = [];
    for (const run of stem.matchAll(CJK_RUN_RE)) {
      const chars = [...run[0]];
      for (let i = 0; i + 2 <= chars.length; i++) {
        const bg = chars.slice(i, i + 2).join('');
        if (bg !== raw && bg !== stem && !ngrams.includes(bg)) ngrams.push(bg);
      }
      for (let i = 0; i + 3 <= chars.length; i++) {
        const tg = chars.slice(i, i + 3).join('');
        if (tg !== raw && tg !== stem && !ngrams.includes(tg)) ngrams.push(tg);
      }
    }
    groups.push({ raw, stem, ngrams });
  }
  return groups;
}

function countOccurrences(haystack: string, needle: string): number {
  if (!needle) return 0;
  let count = 0;
  let pos = 0;
  while (count < 32) {
    const found = haystack.indexOf(needle, pos);
    if (found < 0) break;
    count++;
    pos = found + Math.max(1, needle.length);
  }
  return count;
}

const NFKC_CLUSTER_RE = /[\u1100-\u11FF]+|.\p{M}*/gsu;

function clampSurrogateOffset(text: string, offset: number): number {
  if (offset <= 0) return 0;
  if (offset >= text.length) return text.length;
  const code = text.charCodeAt(offset);
  if (code >= 0xdc00 && code <= 0xdfff) {
    const prev = text.charCodeAt(offset - 1);
    if (prev >= 0xd800 && prev <= 0xdbff) return offset - 1;
  }
  return offset;
}

function foldWithOffsets(rawText: string): { folded: string; toRawOffset: number[] } {
  let folded = '';
  const toRawOffset: number[] = [];
  for (const match of rawText.matchAll(NFKC_CLUSTER_RE)) {
    const rawIdx = match.index ?? 0;
    const piece = fold(match[0]);
    for (let k = 0; k < piece.length; k++) {
      toRawOffset.push(rawIdx);
    }
    folded += piece;
  }
  toRawOffset.push(rawText.length);
  return { folded, toRawOffset };
}

function bestClusterOffset(rawText: string, needles: readonly string[]): number {
  if (!rawText.length || !needles.length) return 0;
  const { folded, toRawOffset } = foldWithOffsets(rawText);
  const hits: { offset: number; termIdx: number; weight: number }[] = [];
  needles.forEach((needle, termIdx) => {
    if (!needle) return;
    let pos = 0;
    let seenForTerm = 0;
    while (seenForTerm < 16) {
      const found = folded.indexOf(needle, pos);
      if (found < 0) break;
      hits.push({ offset: found, termIdx, weight: needle.length >= 2 ? 2 : 1 });
      seenForTerm++;
      pos = found + Math.max(1, needle.length);
    }
  });
  if (!hits.length) return 0;
  hits.sort((a, b) => a.offset - b.offset);
  const windowChars = 360;
  let bestStart = hits[0]!.offset;
  let bestScore = -1;
  for (let i = 0; i < hits.length; i++) {
    const anchor = hits[i]!.offset;
    const distinct = new Set<number>();
    let density = 0;
    for (let j = i; j < hits.length && hits[j]!.offset <= anchor + windowChars; j++) {
      if (!distinct.has(hits[j]!.termIdx)) {
        distinct.add(hits[j]!.termIdx);
        density += hits[j]!.weight * 4;
      } else {
        density += 0.5;
      }
    }
    if (density > bestScore) {
      bestScore = density;
      bestStart = anchor;
    }
  }
  const mapped = toRawOffset[bestStart] ?? 0;
  return clampSurrogateOffset(rawText, mapped);
}

export function matchSourceSpan(text: string, terms: readonly string[]): number {
  if (!terms.length) return -1;
  const folded = fold(text);
  const stems = terms.map(stemKoreanTerm);
  const matchedNeedles = stems.filter(
    (stem, idx) => folded.includes(terms[idx]!) || folded.includes(stem)
  );
  if (!matchedNeedles.length) return -1;
  return bestClusterOffset(text, matchedNeedles);
}

export function searchStorySources(
  scope: SourceScope,
  request: {
    query: string;
    offset?: number;
    limit?: number;
    excerptChars?: number;
    excerptTokens?: number;
  }
) {
  if (!request.query?.trim()) return fail('QUERY_REQUIRED');
  const offset = request.offset ?? 0,
    limit = limitValue(request.limit, 10, 100),
    excerptChars =
      request.excerptChars === undefined ? undefined : limitValue(request.excerptChars, 240, 4000),
    excerptTokens = limitValue(
      request.excerptTokens,
      STORY_SEARCH_EXCERPT_TOKENS,
      STORY_SEARCH_MAX_EXCERPT_TOKENS
    );
  if (!Number.isSafeInteger(offset) || offset < 0) fail('INVALID_OFFSET');

  const items = validateSourceHistory(scope);
  if (!items.length) {
    return { results: [], total: 0, nextOffset: null };
  }
  const exactPhrase = fold(request.query.trim()).replace(/\s+/gu, ' ');
  const groups = buildQueryTermGroups(request.query);
  if (!groups.length) {
    return { results: [], total: 0, nextOffset: null };
  }

  const foldedDocs = items.map((item) => ({
    item,
    body: fold(item.text),
    req: item.requestText ? fold(item.requestText) : '',
  }));
  const N = foldedDocs.length;
  const avgLen =
    foldedDocs.reduce((sum, doc) => sum + Math.max(1, doc.body.length), 0) / Math.max(1, N);

  const groupIdf = groups.map((g) => {
    let df = 0;
    for (const doc of foldedDocs) {
      if (
        doc.body.includes(g.raw) ||
        doc.body.includes(g.stem) ||
        (doc.req && (doc.req.includes(g.raw) || doc.req.includes(g.stem)))
      ) {
        df++;
      }
    }
    return Math.log(1 + (N - df + 0.5) / (df + 0.5)) + 0.5;
  });

  const k1 = 1.2;
  const b = 0.75;
  const scored: {
    item: (typeof items)[number];
    index: number;
    score: number;
    order: number;
  }[] = [];

  foldedDocs.forEach((doc, order) => {
    const dl = Math.max(1, doc.body.length);
    const norm = k1 * (1 - b + (b * dl) / avgLen);
    let bm25 = 0;
    let primaryMatched = 0;
    const matchedBodyNeedles: string[] = [];

    groups.forEach((g, idx) => {
      const rawTf = countOccurrences(doc.body, g.raw);
      const stemTf = g.stem !== g.raw ? countOccurrences(doc.body, g.stem) : rawTf;
      const reqTf = doc.req
        ? Math.max(countOccurrences(doc.req, g.raw), countOccurrences(doc.req, g.stem))
        : 0;
      const effectiveTf = rawTf * 1.15 + Math.max(0, stemTf - rawTf) * 0.9 + reqTf * 0.45;
      if (effectiveTf > 0) {
        primaryMatched++;
        const idf = groupIdf[idx]!;
        bm25 += idf * ((effectiveTf * (k1 + 1)) / (effectiveTf + norm));
        if (rawTf > 0) matchedBodyNeedles.push(g.raw);
        else if (stemTf > 0) matchedBodyNeedles.push(g.stem);
      } else if (g.ngrams.length > 0) {
        let localNgram = 0;
        for (const ng of g.ngrams) {
          if (doc.body.includes(ng)) {
            localNgram++;
            matchedBodyNeedles.push(ng);
          } else if (doc.req && doc.req.includes(ng)) {
            localNgram += 0.5;
          }
        }
        if (localNgram > 0) {
          bm25 += (groupIdf[idx]! * 0.35 * Math.min(2, localNgram)) / Math.max(1, g.ngrams.length);
        }
      }
    });

    const hasPhrase =
      exactPhrase.length >= 2 &&
      (doc.body.replace(/\s+/gu, ' ').includes(exactPhrase) ||
        (Boolean(doc.req) && doc.req.replace(/\s+/gu, ' ').includes(exactPhrase)));

    const isFullCompoundHangulRecall = (() => {
      if (primaryMatched > 0 || groups.length !== 1) return false;
      const stem = groups[0]!.stem;
      if (!/^[\p{Script=Hangul}]{4,}$/u.test(stem)) return false;
      let covered = 0;
      for (let i = 0; i + 2 <= stem.length; ) {
        const piece = stem.slice(i, i + 2);
        if (doc.body.includes(piece) || (doc.req && doc.req.includes(piece))) {
          covered += 2;
          i += 2;
        } else {
          i += 1;
        }
      }
      return covered >= Math.ceil(stem.length * 0.8);
    })();

    // Require at least one primary term/stem match, exact phrase match, or >=80% pure-Hangul compound split recall.
    if (primaryMatched === 0 && !hasPhrase && !isFullCompoundHangulRecall) return;

    const coverage = groups.length > 0 ? primaryMatched / groups.length : 0;
    const coverageBoost = 0.45 + 1.55 * Math.pow(coverage, 1.35);
    const phraseBoost = hasPhrase ? 6.0 : 0;
    const totalScore = bm25 * coverageBoost + phraseBoost;
    if (totalScore <= 0) return;

    const bestIdx = matchedBodyNeedles.length
      ? bestClusterOffset(doc.item.text, matchedBodyNeedles)
      : hasPhrase
        ? bestClusterOffset(doc.item.text, [exactPhrase])
        : 0;
    scored.push({
      item: doc.item,
      index: bestIdx,
      score: Math.round(totalScore * 1000) / 1000,
      order,
    });
  });

  scored.sort((a, b) => b.score - a.score || a.order - b.order);

  const results = scored.slice(offset, offset + limit).map(({ item, index, score }) => {
    const safeIndex = clampSurrogateOffset(item.text, index);
    const before =
      excerptChars === undefined
        ? textTokenExcerpt(item.text.slice(0, safeIndex), Math.floor(excerptTokens / 4), {
            side: 'end',
          }).text.length
        : Math.floor(excerptChars / 4);
    const start = clampSurrogateOffset(item.text, Math.max(0, safeIndex - before));
    const rawLimitEnd =
      excerptChars === undefined
        ? undefined
        : clampSurrogateOffset(item.text, Math.min(item.text.length, start + excerptChars));
    const available = item.text.slice(start, rawLimitEnd);
    const rawQuote =
      excerptChars !== undefined && request.excerptTokens === undefined
        ? available
        : textTokenExcerpt(available, excerptTokens).text;
    const end = clampSurrogateOffset(item.text, start + rawQuote.length);
    const quote = item.text.slice(start, end);
    return {
      revision: item.revision,
      score,
      text: quote,
      source: { revision: item.revision, hash: item.contentHash, start, end, quote },
      truncated: start > 0 || end < item.text.length,
      nextOffset: end < item.text.length ? end : null,
    };
  });
  return {
    results,
    total: scored.length,
    nextOffset: offset + results.length < scored.length ? offset + results.length : null,
  };
}
