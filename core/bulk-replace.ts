export type BulkReplaceKind = 'translation' | 'original';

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

export function replaceAllOccurrences(
  source: string,
  find: string,
  replace: string,
  caseSensitive: boolean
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
      out += source.slice(index, hit) + replace;
      count++;
      index = hit + find.length;
    }
    return { text: count > 0 ? out : source, count };
  }
  const escaped = find.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
  const pattern = new RegExp(escaped, 'giu');
  let count = 0;
  const text = source.replace(pattern, () => {
    count++;
    return replace;
  });
  return { text, count };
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
