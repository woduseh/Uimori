import {
  parseStoryUiMarkup,
  STORY_UI_MAX_MARKUP_CHARS,
  type StoryUiDocument,
} from './story-ui-markup.js';

export type StoryUiAction = {
  sourceRevision: string;
  sourceHash: string;
  blockId: string;
  componentId?: string;
  name: string;
  context: Record<string, unknown>;
  mode: 'short' | 'continue';
  roll?: { sides: number; results: number[] };
};

export type StoryUiBlockSegment = {
  kind: 'ui';
  id: string;
  start: number;
  end: number;
  markup: string;
  doc: StoryUiDocument;
  imageUrls?: Record<string, string>;
  streaming?: boolean;
};

export type StoryUiSegment =
  | { kind: 'prose' | 'legacy'; id: string; start: number; end: number; text: string }
  | StoryUiBlockSegment;

export type ScanStoryUiOptions = {
  streaming?: boolean;
};

const MAX_BLOCK = 400_000;
const BLOCK_CACHE_LIMIT = 96;

type CachedParsedBlock = {
  readonly markup: string;
  readonly doc: StoryUiDocument;
  readonly imageUrls?: Record<string, string>;
};

const parsedBlockCache = new Map<string, CachedParsedBlock>();

function getCachedBlock(
  cacheKey: string,
  markup: string,
  imageUrls: Record<string, string> | undefined,
  streaming: boolean
): CachedParsedBlock {
  if (!streaming) {
    const cached = parsedBlockCache.get(cacheKey);
    if (cached) return cached;
  }
  const doc = parseStoryUiMarkup(markup, { streaming });
  const entry: CachedParsedBlock = {
    markup,
    doc,
    ...(imageUrls && Object.keys(imageUrls).length > 0 ? { imageUrls } : {}),
  };
  if (!streaming) {
    if (parsedBlockCache.size >= BLOCK_CACHE_LIMIT) {
      const oldest = parsedBlockCache.keys().next().value;
      if (oldest !== undefined) parsedBlockCache.delete(oldest);
    }
    parsedBlockCache.set(cacheKey, entry);
  }
  return entry;
}

export const record = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);

export function isStoryUiImageUrl(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    /^\/api\/(?:assets|package-image-blobs|illustration-images)\/[A-Za-z0-9_-]+$/.test(value)
  );
}

export function storyUiImageName(value: unknown): string | undefined {
  return typeof value === 'string'
    ? /^\s*\{\{\s*(?:img|image|asset|emotion|raw|path)::([^{}\r\n]+)\}\}\s*$/iu
        .exec(value)?.[1]
        .trim() || undefined
    : undefined;
}

const validImageUrls = (value: unknown): value is Record<string, string> =>
  record(value) && Object.values(value).every(isStoryUiImageUrl);

const STORY_UI_OPENING_RE = /```uimori-ui\s*\r?\n|<story-ui(?=[\s/>])|<a2ui(?:\s[^>]*)?>/iu;
const STORY_UI_OPENING_GLOBAL_RE = /```uimori-ui\s*\r?\n|<story-ui(?=[\s/>])|<a2ui(?:\s[^>]*)?>/giu;

export function hasStoryUiMarkup(text: string): boolean {
  return STORY_UI_OPENING_RE.test(text);
}

export function untaggedStoryUiSegments(text: string): StoryUiSegment[] | null {
  if (STORY_UI_OPENING_RE.test(text)) return null;
  return text ? [{ kind: 'prose', id: 'story-ui-0', start: 0, end: text.length, text }] : [];
}

export function storyUiEditableText(text: string): string {
  if (!STORY_UI_OPENING_RE.test(text)) return text;
  return scanStoryUi(text)
    .map((segment) => (segment.kind === 'ui' ? segment.markup : segment.text))
    .join('');
}

export function encodeStoryUi(markup: string, imageUrls?: Record<string, string>): string {
  const cleanMarkup = markup.trim();
  if (!imageUrls || Object.keys(imageUrls).length === 0) {
    return cleanMarkup;
  }
  return `\`\`\`uimori-ui\n${JSON.stringify({ version: 2, markup: cleanMarkup, imageUrls })}\n\`\`\``;
}

function markdownCodeRanges(text: string, includeCanonical = false): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  const lines = /^ {0,3}(`{3,}|~{3,})([^\r\n]*)(?:\r?\n|$)/gm;
  let opening: { start: number; marker: string; canonical: boolean } | undefined;
  for (let match = lines.exec(text); match; match = lines.exec(text)) {
    if (!opening) {
      if (match[1]![0] === '`' && match[2]!.includes('`')) continue;
      opening = {
        start: match.index,
        marker: match[1]!,
        canonical: match[1] === '```' && match[2]!.trim() === 'uimori-ui',
      };
    } else if (
      match[1]![0] === opening.marker[0] &&
      match[1]!.length >= opening.marker.length &&
      !match[2]!.trim()
    ) {
      if (includeCanonical || !opening.canonical) ranges.push([opening.start, lines.lastIndex]);
      opening = undefined;
    }
  }
  if (opening && (includeCanonical || !opening.canonical))
    ranges.push([opening.start, text.length]);
  return ranges;
}

function inlineCodeRanges(text: string): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  const fences = markdownCodeRanges(text, true);
  const excluded = (position: number) =>
    fences.find(([start, end]) => position >= start && position < end);
  let position = 0;
  while (position < text.length) {
    const fence = excluded(position);
    if (fence) {
      position = fence[1];
      continue;
    }
    if (text[position] === '\\') {
      position += 2;
      continue;
    }
    if (text[position] !== '`') {
      position++;
      continue;
    }
    const start = position;
    while (text[position] === '`') position++;
    const length = position - start;
    let scan = position;
    while (scan < text.length) {
      if (excluded(scan) || /^\r?\n[ \t]*\r?\n/.test(text.slice(scan))) break;
      if (text[scan] !== '`') {
        scan++;
        continue;
      }
      const endStart = scan;
      while (text[scan] === '`') scan++;
      if (scan - endStart === length) {
        ranges.push([start, scan]);
        position = scan;
        break;
      }
    }
  }
  return ranges;
}

function parseStoredFenceV2(payloadJson: string): {
  markup: string;
  imageUrls?: Record<string, string>;
} | null {
  try {
    const parsed: unknown = JSON.parse(payloadJson);
    if (
      record(parsed) &&
      parsed.version === 2 &&
      typeof parsed.markup === 'string' &&
      parsed.markup.length <= STORY_UI_MAX_MARKUP_CHARS &&
      (parsed.imageUrls === undefined || validImageUrls(parsed.imageUrls))
    ) {
      return {
        markup: parsed.markup,
        ...(parsed.imageUrls ? { imageUrls: parsed.imageUrls } : {}),
      };
    }
  } catch {
    // Fall through to legacy classification
  }
  return null;
}

export function scanStoryUi(text: string, options?: ScanStoryUiOptions): StoryUiSegment[] {
  const streaming = options?.streaming === true;
  if (!STORY_UI_OPENING_RE.test(text)) {
    return text ? [{ kind: 'prose', id: 'story-ui-0', start: 0, end: text.length, text }] : [];
  }

  const segments: StoryUiSegment[] = [];
  const pattern = new RegExp(STORY_UI_OPENING_GLOBAL_RE.source, STORY_UI_OPENING_GLOBAL_RE.flags);
  const codeRanges = [...markdownCodeRanges(text), ...inlineCodeRanges(text)];
  let cursor = 0;

  const addText = (kind: 'prose' | 'legacy', start: number, end: number) => {
    if (end > start) {
      segments.push({ kind, id: `story-ui-${start}`, start, end, text: text.slice(start, end) });
    }
  };

  for (let match = pattern.exec(text); match; match = pattern.exec(text)) {
    const start = match.index;
    const codeRange = codeRanges.find(([from, to]) => start >= from && start < to);
    if (codeRange) {
      pattern.lastIndex = codeRange[1];
      continue;
    }
    if (start < cursor) continue;
    addText('prose', cursor, start);

    const token = match[0]!;
    const isFence = token.startsWith('```');
    const isLegacyA2ui = token.toLowerCase().startsWith('<a2ui');

    if (isLegacyA2ui) {
      const closeRe = /<\/a2ui\s*>/giu;
      closeRe.lastIndex = pattern.lastIndex;
      const ending = closeRe.exec(text);
      const end = ending ? closeRe.lastIndex : text.length;
      addText('legacy', start, end);
      cursor = end;
      pattern.lastIndex = end;
      continue;
    }

    if (isFence) {
      const closeRe = /\r?\n```[ \t]*(?=\r?\n|$)/gu;
      closeRe.lastIndex = pattern.lastIndex;
      const ending = closeRe.exec(text);
      if (!ending) {
        addText('legacy', start, text.length);
        cursor = text.length;
        break;
      }
      const end = closeRe.lastIndex;
      const block = text.slice(start, end);
      if (block.length <= MAX_BLOCK) {
        const v2 = parseStoredFenceV2(text.slice(pattern.lastIndex, ending.index));
        if (v2) {
          const cached = getCachedBlock(block, v2.markup, v2.imageUrls, false);
          segments.push({
            kind: 'ui',
            id: `story-ui-${start}`,
            start,
            end,
            markup: cached.markup,
            doc: cached.doc,
            ...(cached.imageUrls ? { imageUrls: cached.imageUrls } : {}),
          });
          cursor = end;
          pattern.lastIndex = end;
          continue;
        }
      }
      // v1 A2UI JSON fence or unrecognized fence → safe non-crashing legacy fallback
      addText('legacy', start, end);
      cursor = end;
      pattern.lastIndex = end;
      continue;
    }

    // Raw `<story-ui ...>...</story-ui>` (including self-closing or streaming auto-close)
    const closeTagRe = /<\/story-ui\s*>/giu;
    closeTagRe.lastIndex = pattern.lastIndex;
    const ending = closeTagRe.exec(text);
    const end = ending ? closeTagRe.lastIndex : text.length;
    const isUnclosed = !ending;
    const rawBlock = text.slice(start, end);

    if (rawBlock.length <= MAX_BLOCK) {
      const effectiveStreaming = streaming || isUnclosed;
      const cached = getCachedBlock(rawBlock, rawBlock, undefined, effectiveStreaming);
      segments.push({
        kind: 'ui',
        id: `story-ui-${start}`,
        start,
        end,
        markup: cached.markup,
        doc: cached.doc,
        ...(effectiveStreaming ? { streaming: true } : {}),
      });
    } else {
      addText('prose', start, end);
    }
    cursor = end;
    pattern.lastIndex = end;
    if (isUnclosed) break;
  }

  addText('prose', cursor, text.length);
  return segments;
}
