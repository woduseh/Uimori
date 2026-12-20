export type AlignmentBlockInput = {
  anchor: string;
  text: string;
  endExcerpt?: string;
};

export type DomTextRun = {
  id: number;
  text: string;
  blockBreakBefore: boolean;
};

export type AlignmentHints = {
  charName?: string;
  userName?: string;
};

export type BlockDomMatch =
  | {
      anchor: string;
      status: 'matched';
      startRunId: number;
      startCharOffset: number;
      endRunId: number;
      endCharOffset: number;
      confidence: number;
      strategy: 'exact' | 'suffix' | 'fuzzy' | 'excerpt';
    }
  | {
      anchor: string;
      status: 'unmatched';
      reason: 'empty-block' | 'not-in-dom';
    };

export type ExcerptDomMatch = {
  startRunId: number;
  startCharOffset: number;
  endRunId: number;
  endCharOffset: number;
  confidence: number;
  strategy: 'exact' | 'suffix' | 'fuzzy';
};

type CompactDom = {
  text: string;
  runIds: Int32Array;
  charStarts: Int32Array;
  charEnds: Int32Array;
  looseText: string;
  looseRunIds: Int32Array;
  looseCharStarts: Int32Array;
  looseCharEnds: Int32Array;
};

const COMPACT_CHAR = /[\p{L}\p{N}]/u;
const NAMED_ENTITIES: Record<string, string> = {
  nbsp: ' ',
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  '#39': "'",
};

function decodeHtmlEntities(value: string): string {
  if (!value.includes('&')) return value;
  return value.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/giu, (full, entity: string) => {
    const lower = entity.toLowerCase();
    if (Object.hasOwn(NAMED_ENTITIES, lower)) return NAMED_ENTITIES[lower]!;
    if (lower.startsWith('#x')) {
      const code = Number.parseInt(lower.slice(2), 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : full;
    }
    if (lower.startsWith('#')) {
      const code = Number.parseInt(lower.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : full;
    }
    return full;
  });
}

function stripCbsSyntax(text: string, hints?: AlignmentHints): string {
  let value = text;
  if (hints?.charName) {
    const charName = hints.charName;
    value = value.replace(/\{\{\s*char\s*\}\}|<(?:char|bot)>/giu, () => charName);
  }
  if (hints?.userName) {
    const userName = hints.userName;
    value = value.replace(/\{\{\s*user\s*\}\}|<user>/giu, () => userName);
  }
  if (!value.includes('{{')) return value;
  let output = '';
  let index = 0;
  while (index < value.length) {
    const open = value.indexOf('{{', index);
    if (open === -1) {
      output += value.slice(index);
      break;
    }
    output += value.slice(index, open);
    let depth = 1;
    let cursor = open + 2;
    while (cursor < value.length && depth > 0) {
      if (value[cursor] === '{' && value[cursor + 1] === '{') {
        depth++;
        cursor += 2;
      } else if (value[cursor] === '}' && value[cursor + 1] === '}') {
        depth--;
        cursor += 2;
      } else {
        cursor++;
      }
    }
    if (depth > 0) {
      output += value.slice(open);
      break;
    }
    const inner = value.slice(open + 2, cursor - 2).trim();
    if (/^(?:#if|#if_pure|#when|#each|\/if|\/when|\/each|:else)\b/iu.test(inner)) {
      output += ' ';
    } else if (
      /^(?:\/\/|comment|setvar|addvar|settempvar|hidden_key|img|image|emotion|asset|bg|audio|bgm|video|video-img|raw|path|source)\b/iu.test(
        inner
      )
    ) {
      output += ' ';
    } else {
      output += ' ';
    }
    index = cursor;
  }
  return output;
}

export function normalizeProseForAlignment(
  raw: string,
  hints?: AlignmentHints
): {
  compact: string;
  loose: string;
} {
  let text = raw;
  text = text.replace(/```uimori-ui\s*\r?\n[\s\S]*?\r?\n```(?=\r?\n|$)/gu, ' ');
  text = text.replace(/<story-ui\b[^>]*>[\s\S]*?<\/story-ui\s*>/giu, ' ');
  text = text.replace(/<a2ui>[\s\S]*?<\/a2ui>/gu, ' ');
  text = text.replace(/<style\b[^>]*>[\s\S]*?<\/style\s*>/giu, ' ');
  text = text.replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/giu, ' ');
  text = text.replace(/<!--[\s\S]*?-->/gu, ' ');
  text = stripCbsSyntax(text, hints);
  text = text.replace(/!\[[^\]\r\n]*\]\([^\r\n)]+\)/gu, ' ');
  text = text.replace(/\[([^\]\r\n]+)\]\([^\r\n)]+\)/gu, '$1');
  text = text.replace(/^ {0,3}(?:`{3,}|~{3,})[^\r\n]*$/gmu, ' ');
  text = text.replace(/^ {0,3}(?:#{1,6}[ \t]+|>[ \t]*|[-*+][ \t]+|\d+[.)][ \t]+)/gmu, '');
  text = text.replace(/<br\s*\/?>/giu, ' ');
  text = text.replace(
    /<\/?(?:p|div|li|ul|ol|h[1-6]|blockquote|tr|td|th|table|thead|tbody|section|article|header|footer|aside|details|summary|hr|figure|figcaption|pre)\b[^>]*>/giu,
    ' '
  );
  text = text.replace(/<\/?[A-Za-z][^>]*>/gu, '');
  text = decodeHtmlEntities(text);
  text = text.replace(/\*\*|__|~~|`|\*/gu, '');
  text = text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[“”„‟「」『』]/gu, '"')
    .replace(/[‘’‚‛]/gu, "'")
    .replace(/…/gu, '...')
    .replace(/[—–―]/gu, '-');

  let compact = '';
  let loose = '';
  let prevSpace = true;
  for (const ch of text) {
    if (COMPACT_CHAR.test(ch)) {
      compact += ch;
      loose += ch;
      prevSpace = false;
    } else if (/\s/u.test(ch)) {
      if (!prevSpace) {
        loose += ' ';
        prevSpace = true;
      }
    } else {
      loose += ch;
      prevSpace = false;
    }
  }
  return { compact, loose: loose.trim() };
}

const COMBINING_MARK = /\p{M}/u;
const HANGUL_L = (cp: number) => cp >= 0x1100 && cp <= 0x1112;
const HANGUL_V = (cp: number) => cp >= 0x1161 && cp <= 0x1175;
const HANGUL_T = (cp: number) => cp >= 0x11a8 && cp <= 0x11c2;

function nextNormalizableClusterEnd(text: string, start: number): number {
  const firstCp = text.codePointAt(start)!;
  let end = start + (firstCp > 0xffff ? 2 : 1);
  if (HANGUL_L(firstCp) && end < text.length && HANGUL_V(text.codePointAt(end)!)) {
    end += 1;
    if (end < text.length && HANGUL_T(text.codePointAt(end)!)) end += 1;
  }
  while (end < text.length) {
    const cp = text.codePointAt(end)!;
    const step = cp > 0xffff ? 2 : 1;
    if (!COMBINING_MARK.test(text.slice(end, end + step))) break;
    end += step;
  }
  return end;
}

function buildCompactDom(runs: readonly DomTextRun[]): CompactDom {
  const compactChars: string[] = [];
  const runIds: number[] = [];
  const charStarts: number[] = [];
  const charEnds: number[] = [];

  const looseChars: string[] = [];
  const looseRunIds: number[] = [];
  const looseCharStarts: number[] = [];
  const looseCharEnds: number[] = [];
  let prevLooseSpace = true;

  const pushCodeUnits = (
    targetChars: string[],
    targetRunIds: number[],
    targetStarts: number[],
    targetEnds: number[],
    ch: string,
    runId: number,
    start: number,
    end: number
  ) => {
    targetChars.push(ch);
    for (let u = 0; u < ch.length; u++) {
      targetRunIds.push(runId);
      targetStarts.push(start);
      targetEnds.push(end);
    }
  };

  for (const run of runs) {
    if (run.blockBreakBefore && !prevLooseSpace && looseChars.length) {
      pushCodeUnits(looseChars, looseRunIds, looseCharStarts, looseCharEnds, ' ', run.id, 0, 0);
      prevLooseSpace = true;
    }
    const text = run.text;
    for (let index = 0; index < text.length; ) {
      const nextIndex = nextNormalizableClusterEnd(text, index);
      const rawCluster = text.slice(index, nextIndex);
      const normalized = rawCluster
        .normalize('NFKC')
        .toLowerCase()
        .replace(/[“”„‟「」『』]/gu, '"')
        .replace(/[‘’‚‛]/gu, "'")
        .replace(/…/gu, '...')
        .replace(/[—–―]/gu, '-');
      for (const ch of normalized) {
        if (COMPACT_CHAR.test(ch)) {
          pushCodeUnits(compactChars, runIds, charStarts, charEnds, ch, run.id, index, nextIndex);
          pushCodeUnits(
            looseChars,
            looseRunIds,
            looseCharStarts,
            looseCharEnds,
            ch,
            run.id,
            index,
            nextIndex
          );
          prevLooseSpace = false;
        } else if (/\s/u.test(ch)) {
          if (!prevLooseSpace) {
            pushCodeUnits(
              looseChars,
              looseRunIds,
              looseCharStarts,
              looseCharEnds,
              ' ',
              run.id,
              index,
              nextIndex
            );
            prevLooseSpace = true;
          }
        } else {
          pushCodeUnits(
            looseChars,
            looseRunIds,
            looseCharStarts,
            looseCharEnds,
            ch,
            run.id,
            index,
            nextIndex
          );
          prevLooseSpace = false;
        }
      }
      index = nextIndex;
    }
  }

  return {
    text: compactChars.join(''),
    runIds: Int32Array.from(runIds),
    charStarts: Int32Array.from(charStarts),
    charEnds: Int32Array.from(charEnds),
    looseText: looseChars.join(''),
    looseRunIds: Int32Array.from(looseRunIds),
    looseCharStarts: Int32Array.from(looseCharStarts),
    looseCharEnds: Int32Array.from(looseCharEnds),
  };
}

function findOccurrences(
  haystack: string,
  needle: string,
  start: number,
  end: number,
  limit: number
): number[] {
  if (!needle || start >= end || needle.length > end - start) return [];
  const positions: number[] = [];
  let cursor = start;
  const maxStart = end - needle.length;
  while (cursor <= maxStart && positions.length < limit) {
    const found = haystack.indexOf(needle, cursor);
    if (found === -1 || found > maxStart) break;
    positions.push(found);
    cursor = found + 1;
  }
  return positions;
}

function closestOccurrence(positions: readonly number[], expectedPos: number): number {
  let best = positions[0]!;
  let bestDist = Math.abs(best - expectedPos);
  for (let i = 1; i < positions.length; i++) {
    const dist = Math.abs(positions[i]! - expectedPos);
    if (dist < bestDist) {
      best = positions[i]!;
      bestDist = dist;
    }
  }
  return best;
}

type SpanMatch = {
  domStart: number;
  domEnd: number;
  confidence: number;
  strategy: 'exact' | 'suffix' | 'fuzzy';
};

function fuzzyTailMatchInWindow(
  domText: string,
  needle: string,
  winStart: number,
  winEnd: number,
  expectedEnd: number
): SpanMatch | null {
  const tail = needle.length > 96 ? needle.slice(-96) : needle;
  const minLength = 6;
  if (tail.length < minLength || winEnd - winStart < minLength) return null;

  const gramSize = tail.length >= 12 ? 3 : 2;
  const maxSamples = 32;
  const available = tail.length - gramSize + 1;
  const step = Math.max(1, Math.floor(available / maxSamples));
  const samples: { gram: string; offset: number; weight: number }[] = [];
  for (let offset = 0; offset <= tail.length - gramSize; offset += step) {
    const weight = offset >= tail.length * 0.5 ? 2 : 1;
    samples.push({ gram: tail.slice(offset, offset + gramSize), offset, weight });
  }
  const lastOffset = tail.length - gramSize;
  if (samples.length && samples[samples.length - 1]!.offset !== lastOffset) {
    samples.push({ gram: tail.slice(lastOffset), offset: lastOffset, weight: 2.5 });
  }
  const totalWeight = samples.reduce((sum, sample) => sum + sample.weight, 0);
  if (totalWeight === 0) return null;

  const bucketSize = 4;
  const votes = new Map<number, number>();
  for (const sample of samples) {
    const hits = findOccurrences(domText, sample.gram, winStart, winEnd, 12);
    if (!hits.length) continue;
    const hitWeight = hits.length > 6 ? sample.weight * 0.5 : sample.weight;
    const seenBuckets = new Set<number>();
    for (const hit of hits) {
      const projectedEnd = hit + (tail.length - sample.offset);
      const bucket = Math.round(projectedEnd / bucketSize);
      if (seenBuckets.has(bucket)) continue;
      seenBuckets.add(bucket);
      votes.set(bucket, (votes.get(bucket) ?? 0) + hitWeight);
    }
  }
  if (!votes.size) return null;

  const candidates = [...votes.entries()]
    .map(([bucket, score]) => ({
      endGuess: Math.min(winEnd, Math.max(winStart + gramSize, bucket * bucketSize)),
      score: score + (votes.get(bucket - 1) ?? 0) * 0.5 + (votes.get(bucket + 1) ?? 0) * 0.5,
    }))
    .sort(
      (a, b) =>
        b.score - a.score || Math.abs(a.endGuess - expectedEnd) - Math.abs(b.endGuess - expectedEnd)
    )
    .slice(0, 6);

  const minThreshold = tail.length >= 12 ? 0.42 : 0.65;
  let best: SpanMatch | null = null;

  for (const candidate of candidates) {
    const searchStart = Math.max(winStart, candidate.endGuess - tail.length - 16);
    const searchEnd = Math.min(winEnd, candidate.endGuess + 16);
    if (searchEnd - searchStart < gramSize) continue;

    let matchedWeight = 0;
    let firstMatchPos = searchEnd;
    let lastMatchEnd = searchStart;
    let cursor = searchStart;

    for (const sample of samples) {
      const localStart = Math.max(searchStart, cursor - 6);
      const localEnd = Math.min(searchEnd, candidate.endGuess - (tail.length - sample.offset) + 20);
      if (localEnd - localStart < gramSize) continue;
      const found = domText.indexOf(sample.gram, localStart);
      if (found !== -1 && found + gramSize <= localEnd) {
        matchedWeight += sample.weight;
        if (found < firstMatchPos) firstMatchPos = found;
        const gramEnd = found + gramSize;
        if (gramEnd > lastMatchEnd) lastMatchEnd = gramEnd;
        cursor = Math.max(cursor, found + 1);
      }
    }

    const confidence = Math.min(1, matchedWeight / totalWeight);
    if (confidence < minThreshold || lastMatchEnd <= firstMatchPos) continue;

    // Refine the ending character when the tail suffix matches right after lastMatchEnd.
    let refinedEnd = lastMatchEnd;
    const remainingTail = Math.min(6, tail.length);
    for (let len = remainingTail; len >= 2; len--) {
      const ending = tail.slice(-len);
      const idx = domText.indexOf(ending, Math.max(searchStart, lastMatchEnd - len - 4));
      if (idx !== -1 && idx + len <= Math.min(winEnd, lastMatchEnd + 8)) {
        refinedEnd = idx + len;
        break;
      }
    }

    const domStart = Math.max(winStart, Math.min(firstMatchPos, refinedEnd - 1));
    if (
      !best ||
      confidence > best.confidence + 0.03 ||
      (Math.abs(confidence - best.confidence) <= 0.03 &&
        Math.abs(refinedEnd - expectedEnd) < Math.abs(best.domEnd - expectedEnd))
    ) {
      best = {
        domStart,
        domEnd: refinedEnd,
        confidence,
        strategy: 'fuzzy',
      };
    }
  }

  return best;
}

function matchNeedleInWindow(
  domText: string,
  needle: string,
  winStart: number,
  winEnd: number,
  expectedPos: number,
  allowFuzzy = true
): SpanMatch | null {
  if (!needle || winStart >= winEnd) return null;

  const exactHits = findOccurrences(domText, needle, winStart, winEnd, 16);
  if (exactHits.length) {
    const start = closestOccurrence(exactHits, expectedPos);
    return {
      domStart: start,
      domEnd: start + needle.length,
      confidence: 1,
      strategy: 'exact',
    };
  }

  if (needle.length >= 6) {
    const minSuffix = needle.length >= 14 ? 10 : Math.max(5, Math.ceil(needle.length * 0.7));
    const ratios = [0.75, 0.55, 0.35];
    const tried = new Set<number>();
    for (const ratio of ratios) {
      const len = Math.max(minSuffix, Math.floor(needle.length * ratio));
      if (len >= needle.length || len < minSuffix || tried.has(len)) continue;
      tried.add(len);
      const suffix = needle.slice(-len);
      const hits = findOccurrences(domText, suffix, winStart, winEnd, 12);
      if (hits.length) {
        const start = closestOccurrence(hits, expectedPos + (needle.length - len));
        return {
          domStart: Math.max(winStart, start - (needle.length - len)),
          domEnd: start + len,
          confidence: Math.min(0.95, 0.55 + (len / needle.length) * 0.4),
          strategy: 'suffix',
        };
      }
    }
    if (!tried.has(minSuffix) && minSuffix < needle.length) {
      const suffix = needle.slice(-minSuffix);
      const hits = findOccurrences(domText, suffix, winStart, winEnd, 8);
      if (hits.length === 1 || (hits.length > 0 && winEnd - winStart <= needle.length * 4)) {
        const start = closestOccurrence(hits, expectedPos + (needle.length - minSuffix));
        return {
          domStart: Math.max(winStart, start - (needle.length - minSuffix)),
          domEnd: start + minSuffix,
          confidence: 0.65,
          strategy: 'suffix',
        };
      }
    }
  }

  if (!allowFuzzy) return null;
  return fuzzyTailMatchInWindow(domText, needle, winStart, winEnd, expectedPos + needle.length);
}

type LandmarkCandidate = {
  blockIndex: number;
  domStart: number;
  domEnd: number;
  weight: number;
  strategy: 'exact' | 'suffix';
  confidence: number;
};

function selectMonotonicLandmarks(
  domText: string,
  compacts: readonly string[]
): Map<number, LandmarkCandidate> {
  const candidates: LandmarkCandidate[] = [];
  const totalBlocks = Math.max(1, compacts.length);

  for (let i = 0; i < compacts.length; i++) {
    const compact = compacts[i]!;
    if (compact.length < 10) continue;
    const expectedPos = Math.floor((i / totalBlocks) * domText.length);
    const exactHits = findOccurrences(domText, compact, 0, domText.length, 6);
    if (exactHits.length > 0 && exactHits.length <= 4) {
      const uniqueness = exactHits.length === 1 ? 1.5 : 1.0;
      for (const pos of exactHits) {
        const proximity =
          1 - Math.min(1, Math.abs(pos - expectedPos) / Math.max(1, domText.length)) * 0.15;
        candidates.push({
          blockIndex: i,
          domStart: pos,
          domEnd: pos + compact.length,
          weight: Math.min(compact.length, 120) * uniqueness * proximity,
          strategy: 'exact',
          confidence: 1,
        });
      }
      continue;
    }

    if (compact.length >= 18) {
      const tailLen = Math.min(32, Math.max(12, Math.floor(compact.length * 0.5)));
      const tail = compact.slice(-tailLen);
      const tailHits = findOccurrences(domText, tail, 0, domText.length, 4);
      if (tailHits.length === 1) {
        const pos = tailHits[0]!;
        candidates.push({
          blockIndex: i,
          domStart: Math.max(0, pos - (compact.length - tailLen)),
          domEnd: pos + tailLen,
          weight: tailLen * 0.9,
          strategy: 'suffix',
          confidence: 0.85,
        });
      }
    }
  }

  if (!candidates.length) return new Map();

  candidates.sort((a, b) => a.blockIndex - b.blockIndex || a.domStart - b.domStart);
  const dp = new Float64Array(candidates.length);
  const parent = new Int32Array(candidates.length).fill(-1);
  let bestIdx = 0;

  for (let i = 0; i < candidates.length; i++) {
    const cur = candidates[i]!;
    dp[i] = cur.weight;
    for (let j = 0; j < i; j++) {
      const prev = candidates[j]!;
      if (prev.blockIndex >= cur.blockIndex) continue;
      if (prev.domEnd > cur.domStart + 4 || prev.domEnd >= cur.domEnd) continue;
      const score = dp[j]! + cur.weight;
      if (score > dp[i]!) {
        dp[i] = score;
        parent[i] = j;
      }
    }
    if (dp[i]! > dp[bestIdx]!) bestIdx = i;
  }

  const chosen = new Map<number, LandmarkCandidate>();
  for (let idx = bestIdx; idx !== -1; idx = parent[idx]!) {
    const item = candidates[idx]!;
    chosen.set(item.blockIndex, item);
  }
  return chosen;
}

function toDomSpan(
  dom: CompactDom,
  domStart: number,
  domEnd: number,
  loose = false
): { startRunId: number; startCharOffset: number; endRunId: number; endCharOffset: number } | null {
  const runIds = loose ? dom.looseRunIds : dom.runIds;
  const charStarts = loose ? dom.looseCharStarts : dom.charStarts;
  const charEnds = loose ? dom.looseCharEnds : dom.charEnds;
  if (!runIds.length || domEnd <= domStart || domStart < 0 || domEnd > runIds.length) return null;
  const firstIdx = domStart;
  const lastIdx = domEnd - 1;
  return {
    startRunId: runIds[firstIdx]!,
    startCharOffset: charStarts[firstIdx]!,
    endRunId: runIds[lastIdx]!,
    endCharOffset: charEnds[lastIdx]!,
  };
}

export function alignExcerptToDomRuns(
  excerpt: string,
  runs: readonly DomTextRun[],
  options?: { hints?: AlignmentHints; window?: { startIndex?: number; endIndex?: number } }
): ExcerptDomMatch | null {
  const dom = buildCompactDom(runs);
  if (!dom.text.length && !dom.looseText.length) return null;
  const { compact, loose } = normalizeProseForAlignment(excerpt, options?.hints);
  const winStart = Math.max(0, options?.window?.startIndex ?? 0);
  const winEnd = Math.min(dom.text.length, options?.window?.endIndex ?? dom.text.length);
  if (compact.length) {
    const matched = matchNeedleInWindow(dom.text, compact, winStart, winEnd, winStart, true);
    if (matched) {
      const span = toDomSpan(dom, matched.domStart, matched.domEnd, false);
      if (span) {
        return {
          ...span,
          confidence: matched.confidence,
          strategy: matched.strategy,
        };
      }
    }
  }
  if (!compact.length && loose.length) {
    const hits = findOccurrences(dom.looseText, loose, 0, dom.looseText.length, 4);
    if (hits.length === 1) {
      const span = toDomSpan(dom, hits[0]!, hits[0]! + loose.length, true);
      if (span) return { ...span, confidence: 0.9, strategy: 'exact' };
    }
  }
  return null;
}

export function alignBlocksToDomRuns(
  blocks: readonly AlignmentBlockInput[],
  runs: readonly DomTextRun[],
  hints?: AlignmentHints
): BlockDomMatch[] {
  if (!blocks.length) return [];
  const dom = buildCompactDom(runs);
  const normalized = blocks.map((block) => normalizeProseForAlignment(block.text, hints));
  const compacts = normalized.map((item) => item.compact);

  if (!dom.text.length && !dom.looseText.length) {
    return blocks.map((block, index) => ({
      anchor: block.anchor,
      status: 'unmatched',
      reason:
        compacts[index]!.length || normalized[index]!.loose.length ? 'not-in-dom' : 'empty-block',
    }));
  }

  const resolvedSpans = new Map<number, SpanMatch & { loose?: boolean }>();
  const landmarks = selectMonotonicLandmarks(dom.text, compacts);
  for (const [blockIndex, mark] of landmarks) {
    resolvedSpans.set(blockIndex, {
      domStart: mark.domStart,
      domEnd: mark.domEnd,
      confidence: mark.confidence,
      strategy: mark.strategy,
    });
  }

  const landmarkIndices = [...landmarks.keys()].sort((a, b) => a - b);
  const segments: {
    blockFrom: number;
    blockTo: number;
    winStart: number;
    winEnd: number;
  }[] = [];

  let prevBlock = -1;
  let prevDomEnd = 0;
  for (const markIdx of landmarkIndices) {
    const mark = landmarks.get(markIdx)!;
    if (markIdx > prevBlock + 1) {
      segments.push({
        blockFrom: prevBlock + 1,
        blockTo: markIdx - 1,
        winStart: prevDomEnd,
        winEnd: mark.domStart,
      });
    }
    prevBlock = markIdx;
    prevDomEnd = mark.domEnd;
  }
  if (prevBlock < blocks.length - 1) {
    segments.push({
      blockFrom: prevBlock + 1,
      blockTo: blocks.length - 1,
      winStart: prevDomEnd,
      winEnd: dom.text.length,
    });
  }

  for (const segment of segments) {
    let cursor = segment.winStart;
    const count = segment.blockTo - segment.blockFrom + 1;
    const spanLen = Math.max(0, segment.winEnd - segment.winStart);
    for (let i = segment.blockFrom; i <= segment.blockTo; i++) {
      const compact = compacts[i]!;
      if (!compact.length) continue;
      const fraction = (i - segment.blockFrom) / Math.max(1, count);
      const expectedPos = Math.max(cursor, segment.winStart + Math.floor(fraction * spanLen));
      const matched = matchNeedleInWindow(
        dom.text,
        compact,
        cursor,
        segment.winEnd,
        expectedPos,
        compact.length >= 6
      );
      if (matched) {
        resolvedSpans.set(i, matched);
        cursor = Math.max(cursor, matched.domEnd);
      }
    }
  }

  // Pass 3: rescue moved blocks (e.g. @@move_top / @@move_bottom) when uniquely identifiable,
  // and handle punctuation-only blocks (e.g. "...") within surrounding matched bounds.
  for (let i = 0; i < blocks.length; i++) {
    if (resolvedSpans.has(i)) continue;
    const compact = compacts[i]!;
    if (compact.length >= 14) {
      const exactHits = findOccurrences(dom.text, compact, 0, dom.text.length, 4);
      if (exactHits.length === 1) {
        resolvedSpans.set(i, {
          domStart: exactHits[0]!,
          domEnd: exactHits[0]! + compact.length,
          confidence: 0.95,
          strategy: 'exact',
        });
        continue;
      }
      if (compact.length >= 24) {
        const tailLen = Math.min(32, Math.floor(compact.length * 0.6));
        const tailHits = findOccurrences(dom.text, compact.slice(-tailLen), 0, dom.text.length, 4);
        if (tailHits.length === 1) {
          resolvedSpans.set(i, {
            domStart: Math.max(0, tailHits[0]! - (compact.length - tailLen)),
            domEnd: tailHits[0]! + tailLen,
            confidence: 0.8,
            strategy: 'suffix',
          });
        }
      }
    } else if (!compact.length && normalized[i]!.loose.length) {
      const loose = normalized[i]!.loose;
      const hits = findOccurrences(dom.looseText, loose, 0, dom.looseText.length, 4);
      if (hits.length === 1) {
        resolvedSpans.set(i, {
          domStart: hits[0]!,
          domEnd: hits[0]! + loose.length,
          confidence: 0.85,
          strategy: 'exact',
          loose: true,
        });
      }
    }
  }

  return blocks.map((block, index): BlockDomMatch => {
    const matched = resolvedSpans.get(index);
    if (block.endExcerpt) {
      const excerptNorm = normalizeProseForAlignment(block.endExcerpt, hints).compact;
      if (excerptNorm.length) {
        const winStart = matched && !matched.loose ? matched.domStart : 0;
        const winEnd = matched && !matched.loose ? matched.domEnd : dom.text.length;
        const excerptHit =
          matchNeedleInWindow(dom.text, excerptNorm, winStart, winEnd, winStart, true) ??
          matchNeedleInWindow(dom.text, excerptNorm, 0, dom.text.length, winStart, true);
        if (excerptHit) {
          const span = toDomSpan(dom, excerptHit.domStart, excerptHit.domEnd, false);
          if (span) {
            return {
              anchor: block.anchor,
              status: 'matched',
              ...span,
              confidence: excerptHit.confidence,
              strategy: 'excerpt',
            };
          }
        }
      }
    }
    if (!matched) {
      return {
        anchor: block.anchor,
        status: 'unmatched',
        reason:
          compacts[index]!.length || normalized[index]!.loose.length ? 'not-in-dom' : 'empty-block',
      };
    }
    const span = toDomSpan(dom, matched.domStart, matched.domEnd, !!matched.loose);
    if (!span) {
      return {
        anchor: block.anchor,
        status: 'unmatched',
        reason: 'not-in-dom',
      };
    }
    return {
      anchor: block.anchor,
      status: 'matched',
      ...span,
      confidence: matched.confidence,
      strategy: matched.strategy,
    };
  });
}
