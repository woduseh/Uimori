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
  /<(script|style)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)|<(?:uimori-ui|a2ui)\b[^>]*>[\s\S]*?(?:<\/(?:uimori-ui|a2ui)\s*>|$)|\{\{[\s\S]*?\}\}|<\/?[A-Za-z][^>]*>/giu;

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
  let lastIndex = 0;
  for (const match of chunk.matchAll(PROTECTED_PROSE_TOKEN_RE)) {
    const start = match.index ?? 0;
    if (start > lastIndex) {
      const res = replaceRawOccurrences(
        chunk.slice(lastIndex, start),
        find,
        replace,
        caseSensitive,
        baseOffset + lastIndex,
        hitOffsets
      );
      out += res.text;
      count += res.count;
    }
    out += match[0];
    lastIndex = start + match[0].length;
  }
  if (lastIndex < chunk.length) {
    const res = replaceRawOccurrences(
      chunk.slice(lastIndex),
      find,
      replace,
      caseSensitive,
      baseOffset + lastIndex,
      hitOffsets
    );
    out += res.text;
    count += res.count;
  }
  return { text: count > 0 ? out : chunk, count };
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
  const hitOffsets: number[] = [];
  if (!protectMarkup) {
    replaceRawOccurrences(source, find, replace, caseSensitive, 0, hitOffsets);
  } else {
    for (const segment of scanStoryUi(source, isStoryUiMessageArray)) {
      if (segment.kind !== 'ui') {
        replaceWithinProseChunk(
          segment.text,
          find,
          replace,
          caseSensitive,
          segment.start,
          hitOffsets
        );
      }
    }
  }
  return hitOffsets.slice(0, maxExcerpts).map((start) => {
    const end = start + find.length;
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
