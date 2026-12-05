import { scanStoryUi, type StoryUiMessage } from '#story-ui/scan';

const isStoryUiMessageArray = (value: unknown): value is StoryUiMessage[] => Array.isArray(value);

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
  before: string;
  after: string;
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
  /<!--[\s\S]*?-->|<(script|style)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)|<(?:uimori-ui|a2ui)\b[^>]*>[\s\S]*?(?:<\/(?:uimori-ui|a2ui)\s*>|$)|\{\{|<\/?[A-Za-z][^>]*>/giu;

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
  while (cursor < chunk.length) {
    re.lastIndex = cursor;
    const match = re.exec(chunk);
    if (!match) {
      onProse(chunk.slice(cursor), baseOffset + cursor);
      break;
    }
    const start = match.index;
    let end = start + match[0].length;
    if (match[0] === '{{') {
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

export function findOccurrenceRanges(
  source: string,
  find: string,
  caseSensitive: boolean,
  protectMarkup = false
): { start: number; end: number }[] {
  if (!find) return [];
  const hitOffsets: number[] = [];
  if (!protectMarkup) {
    replaceRawOccurrences(source, find, find, caseSensitive, 0, hitOffsets);
  } else {
    for (const segment of scanStoryUi(source, isStoryUiMessageArray)) {
      if (segment.kind !== 'ui') {
        walkProtectedProseChunk(segment.text, segment.start, (prose, offset) => {
          replaceRawOccurrences(prose, find, find, caseSensitive, offset, hitOffsets);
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
  for (const segment of scanStoryUi(source, isStoryUiMessageArray)) {
    if (segment.kind === 'ui') {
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
