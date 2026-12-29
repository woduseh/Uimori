import { scanStoryUi } from '#story-ui/scan';
import { protectedProseRanges, rangeAt } from './story-ui-ranges.js';
import type { TextDiffHunk, TextDiffSegment } from './text-diff.js';

export type BulkReplaceKind = 'translation' | 'original';

export type BulkReplacePrefill = {
  find: string;
  replace: string;
  kind: BulkReplaceKind;
  caseSensitive: boolean;
  protectMarkup: boolean;
};

export type BulkReplacePreviewItem = {
  sourceId: string;
  sceneNumber: number;
  sceneLabel: string;
  kind: BulkReplaceKind;
  matchCount: number;
  hunks: TextDiffHunk[];
  expectedRevision: number;
  expectedSourceHash: string;
  expectedTextHash?: string;
};

export type BulkReplacePreviewResult = {
  find: string;
  replace: string;
  kind: BulkReplaceKind;
  caseSensitive: boolean;
  protectMarkup?: boolean;
  totalMatches: number;
  items: BulkReplacePreviewItem[];
};

export type BulkReplaceApplyItem = {
  sourceId: string;
  kind: BulkReplaceKind;
  expectedRevision: number;
  expectedSourceHash: string;
  expectedTextHash?: string;
};

export type BulkReplaceApplyResult = {
  updatedCount: number;
  totalReplacements: number;
  sourceIds: string[];
};

function replaceRawOccurrences(
  source: string,
  find: string,
  replace: string,
  caseSensitive: boolean,
  baseOffset = 0,
  hitOffsets?: number[]
): { text: string; count: number } {
  if (!find) return { text: source, count: 0 };
  if (caseSensitive) {
    let count = 0;
    let index = 0;
    let out = '';
    while (index <= source.length) {
      const hit = source.indexOf(find, index);
      if (hit < 0) {
        out += source.slice(index);
        break;
      }
      hitOffsets?.push(baseOffset + hit);
      out += source.slice(index, hit) + replace;
      count++;
      index = hit + find.length;
    }
    return { text: count > 0 ? out : source, count };
  }
  const escaped = find.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
  const pattern = new RegExp(escaped, 'giu');
  let count = 0;
  const text = source.replace(pattern, (...args) => {
    const offset = args.at(-2) as number;
    hitOffsets?.push(baseOffset + offset);
    count++;
    return replace;
  });
  return { text, count };
}

const PROTECTED_PROSE_TOKEN_RE =
  /<!--[\s\S]*?-->|<(script|style)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)|<(story-ui|uimori-ui|a2ui)(?=[\s/>])|\{\{|<\/?[A-Za-z][^>]*>/giu;

function findBalancedCbsEnd(text: string, openIndex: number): number {
  let depth = 0;
  let i = openIndex;
  while (i < text.length - 1) {
    if (text[i] === '{' && text[i + 1] === '{') {
      depth++;
      i += 2;
      continue;
    }
    if (text[i] === '}' && text[i + 1] === '}') {
      depth--;
      i += 2;
      if (depth === 0) return i;
      continue;
    }
    i++;
  }
  return -1;
}

function walkProtectedProseChunk(
  chunk: string,
  baseOffset: number,
  onProse: (text: string, offset: number) => void,
  onProtected?: (text: string) => void
): void {
  let cursor = 0;
  const re = new RegExp(PROTECTED_PROSE_TOKEN_RE.source, PROTECTED_PROSE_TOKEN_RE.flags);
  let ranges: ReturnType<typeof protectedProseRanges> | undefined;
  while (cursor < chunk.length) {
    re.lastIndex = cursor;
    const match = re.exec(chunk);
    if (!match) {
      onProse(chunk.slice(cursor), baseOffset + cursor);
      break;
    }
    const start = match.index;
    let end = start + match[0].length;
    if (match[2]) {
      // A literal UI opener inside a Markdown example is still in the prose segment.
      // Protect only that example, not the rest of the manuscript.
      ranges ??= protectedProseRanges(chunk);
      end = rangeAt(ranges, start)?.[1] ?? chunk.length;
    } else if (match[0] === '{{') {
      const cbsEnd = findBalancedCbsEnd(chunk, start);
      if (cbsEnd < 0) {
        onProse(chunk.slice(cursor, end), baseOffset + cursor);
        cursor = end;
        continue;
      }
      end = cbsEnd;
    }
    if (start > cursor) {
      onProse(chunk.slice(cursor, start), baseOffset + cursor);
    }
    onProtected?.(chunk.slice(start, end));
    cursor = end;
  }
}

function replaceWithinProseChunk(
  chunk: string,
  find: string,
  replace: string,
  caseSensitive: boolean,
  baseOffset = 0,
  hitOffsets?: number[]
): { text: string; count: number } {
  let out = '';
  let count = 0;
  walkProtectedProseChunk(
    chunk,
    baseOffset,
    (prose, offset) => {
      const res = replaceRawOccurrences(prose, find, replace, caseSensitive, offset, hitOffsets);
      out += res.text;
      count += res.count;
    },
    (protectedToken) => {
      out += protectedToken;
    }
  );
  return { text: count > 0 ? out : chunk, count };
}

function collectRawOccurrenceOffsets(
  source: string,
  find: string,
  caseSensitive: boolean,
  baseOffset: number,
  hitOffsets: number[]
): void {
  if (!find) return;
  if (caseSensitive) {
    let index = 0;
    while (index <= source.length) {
      const hit = source.indexOf(find, index);
      if (hit < 0) break;
      hitOffsets.push(baseOffset + hit);
      index = hit + find.length;
    }
    return;
  }
  const escaped = find.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
  const pattern = new RegExp(escaped, 'giu');
  for (let match = pattern.exec(source); match; match = pattern.exec(source)) {
    hitOffsets.push(baseOffset + match.index);
    if (match[0].length === 0) pattern.lastIndex += 1;
  }
}

export function findOccurrenceRanges(
  source: string,
  find: string,
  caseSensitive: boolean,
  protectMarkup = false
): OccurrenceRange[] {
  if (!find) return [];
  const hitOffsets: number[] = [];
  if (!protectMarkup) {
    collectRawOccurrenceOffsets(source, find, caseSensitive, 0, hitOffsets);
  } else {
    for (const segment of scanStoryUi(source)) {
      if (segment.kind === 'prose') {
        walkProtectedProseChunk(segment.text, segment.start, (prose, offset) => {
          collectRawOccurrenceOffsets(prose, find, caseSensitive, offset, hitOffsets);
        });
      }
    }
  }
  return hitOffsets.map((start) => ({ start, end: start + find.length }));
}

export function replaceAllOccurrences(
  source: string,
  find: string,
  replace: string,
  caseSensitive: boolean,
  protectMarkup = false
): { text: string; count: number } {
  if (!find) return { text: source, count: 0 };
  if (!protectMarkup) return replaceRawOccurrences(source, find, replace, caseSensitive);
  let out = '';
  let count = 0;
  for (const segment of scanStoryUi(source)) {
    if (segment.kind !== 'prose') {
      out += source.slice(segment.start, segment.end);
    } else {
      const res = replaceWithinProseChunk(
        segment.text,
        find,
        replace,
        caseSensitive,
        segment.start
      );
      out += res.text;
      count += res.count;
    }
  }
  return { text: count > 0 ? out : source, count };
}

export type OccurrenceRange = { start: number; end: number };

const DEFAULT_BULK_REPLACE_MAX_HUNKS = 4;
const DEFAULT_BULK_REPLACE_HUNK_CONTEXT_CHARS = 40;
const DEFAULT_BULK_REPLACE_MAX_HUNK_SPAN_CHARS = 200;

function safeSliceStart(source: string, pos: number, maxPos: number): number {
  if (pos > 0 && pos < maxPos) {
    const code = source.charCodeAt(pos);
    if (code >= 0xdc00 && code <= 0xdfff) return pos + 1;
  }
  return pos;
}

function safeSliceEnd(source: string, pos: number, minPos: number): number {
  if (pos > minPos && pos < source.length) {
    const code = source.charCodeAt(pos - 1);
    if (code >= 0xd800 && code <= 0xdbff) return pos - 1;
  }
  return pos;
}

export function bulkReplaceHunksFromRanges(
  source: string,
  ranges: readonly OccurrenceRange[],
  replace: string,
  maxHunks = DEFAULT_BULK_REPLACE_MAX_HUNKS,
  contextChars = DEFAULT_BULK_REPLACE_HUNK_CONTEXT_CHARS,
  maxHunkSpanChars = DEFAULT_BULK_REPLACE_MAX_HUNK_SPAN_CHARS
): TextDiffHunk[] {
  if (maxHunks <= 0 || ranges.length === 0) return [];
  const context = Math.max(0, contextChars);
  const changed = ranges.filter(({ start, end }) => source.slice(start, end) !== replace);
  if (changed.length === 0) return [];

  const groups: OccurrenceRange[][] = [];
  for (const range of changed) {
    const current = groups.at(-1);
    if (current) {
      const first = current[0]!;
      const prev = current.at(-1)!;
      if (range.start - prev.end <= context * 2 && range.end - first.start <= maxHunkSpanChars) {
        current.push(range);
        continue;
      }
    }
    if (groups.length >= maxHunks) break;
    groups.push([range]);
  }

  const hunks: TextDiffHunk[] = [];
  let cumulativeDelta = 0;
  let prevWindowEnd = 0;

  for (let groupIndex = 0; groupIndex < groups.length; groupIndex++) {
    const group = groups[groupIndex]!;
    const first = group[0]!;
    const last = group.at(-1)!;
    const nextGroupFirst = groups[groupIndex + 1]?.[0];

    const rawStart = Math.max(prevWindowEnd, first.start - context);
    const windowStart = safeSliceStart(source, rawStart, first.start);

    let rawEnd = Math.min(source.length, last.end + context);
    if (nextGroupFirst && nextGroupFirst.start - last.end <= context * 2) {
      rawEnd = Math.min(rawEnd, Math.floor((last.end + nextGroupFirst.start) / 2));
    }
    const windowEnd = safeSliceEnd(source, rawEnd, last.end);

    const segments: TextDiffSegment[] = [];
    let cursor = windowStart;
    for (const range of group) {
      if (range.start > cursor) {
        segments.push({ op: 'equal', text: source.slice(cursor, range.start) });
      }
      const deleted = source.slice(range.start, range.end);
      if (deleted) segments.push({ op: 'delete', text: deleted });
      if (replace) segments.push({ op: 'insert', text: replace });
      cursor = range.end;
    }
    if (windowEnd > cursor) {
      segments.push({ op: 'equal', text: source.slice(cursor, windowEnd) });
    }

    hunks.push({
      beforeOffset: windowStart,
      afterOffset: windowStart + cumulativeDelta,
      segments,
    });

    for (const range of group) {
      cumulativeDelta += replace.length - (range.end - range.start);
    }
    prevWindowEnd = windowEnd;
  }

  return hunks;
}

export function bulkReplaceHunks(
  source: string,
  find: string,
  replace: string,
  caseSensitive: boolean,
  protectMarkup = false,
  maxHunks = DEFAULT_BULK_REPLACE_MAX_HUNKS,
  contextChars = DEFAULT_BULK_REPLACE_HUNK_CONTEXT_CHARS,
  maxHunkSpanChars = DEFAULT_BULK_REPLACE_MAX_HUNK_SPAN_CHARS
): TextDiffHunk[] {
  if (!find || maxHunks <= 0) return [];
  const ranges = findOccurrenceRanges(source, find, caseSensitive, protectMarkup);
  return bulkReplaceHunksFromRanges(
    source,
    ranges,
    replace,
    maxHunks,
    contextChars,
    maxHunkSpanChars
  );
}

export function bulkReplaceExcerptsFromRanges(
  source: string,
  ranges: readonly OccurrenceRange[],
  replace: string,
  maxExcerpts = 5,
  contextChars = 60
): { before: string; after: string }[] {
  if (maxExcerpts <= 0 || ranges.length === 0) return [];
  return ranges.slice(0, maxExcerpts).map(({ start, end }) => {
    const sliceStart = Math.max(0, start - contextChars);
    const sliceEnd = Math.min(source.length, end + contextChars);
    return {
      before: source.slice(sliceStart, sliceEnd).slice(0, 240),
      after: (source.slice(sliceStart, start) + replace + source.slice(end, sliceEnd)).slice(
        0,
        240
      ),
    };
  });
}

export function bulkReplaceExcerpts(
  source: string,
  find: string,
  replace: string,
  caseSensitive: boolean,
  protectMarkup = false,
  maxExcerpts = 5,
  contextChars = 60
): { before: string; after: string }[] {
  if (!find || maxExcerpts <= 0) return [];
  const ranges = findOccurrenceRanges(source, find, caseSensitive, protectMarkup);
  return bulkReplaceExcerptsFromRanges(source, ranges, replace, maxExcerpts, contextChars);
}

function splitParagraphs(text: string): { text: string; start: number; end: number }[] {
  const result: { text: string; start: number; end: number }[] = [];
  const pattern = /[^\n]+(?:\n(?!\n)[^\n]+)*/gu;
  for (const match of text.matchAll(pattern)) {
    const start = match.index ?? 0;
    const body = match[0];
    if (body.trim()) result.push({ text: body.trim(), start, end: start + body.length });
  }
  return result;
}

export function matchingOriginalExcerpt(
  translationFull: string,
  start: number,
  end: number,
  originalFull: string
): string | null {
  if (!originalFull.trim() || !translationFull.trim()) return null;
  const translatedParagraphs = splitParagraphs(translationFull);
  const originalParagraphs = splitParagraphs(originalFull);
  if (!originalParagraphs.length) return null;
  if (!translatedParagraphs.length) return originalParagraphs[0].text;

  let firstIdx = translatedParagraphs.findIndex((p) => p.end > start);
  if (firstIdx < 0) firstIdx = translatedParagraphs.length - 1;
  let lastIdx = translatedParagraphs.findIndex((p) => p.start >= end) - 1;
  if (lastIdx < firstIdx) lastIdx = firstIdx;

  const mapIndex = (idx: number) => {
    if (translatedParagraphs.length === 1) return 0;
    const ratio = idx / (translatedParagraphs.length - 1);
    return Math.min(
      originalParagraphs.length - 1,
      Math.max(0, Math.round(ratio * (originalParagraphs.length - 1)))
    );
  };
  const origStart = mapIndex(firstIdx);
  const origEnd = Math.max(origStart, mapIndex(lastIdx));
  return originalParagraphs
    .slice(origStart, Math.min(originalParagraphs.length, origEnd + 1))
    .map((p) => p.text)
    .join('\n\n');
}
