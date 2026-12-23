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

type MarkdownFenceScan = {
  readonly excludedFences: Array<[number, number]>;
  readonly allFences: Array<[number, number]>;
  readonly unclosedFenceStart: number;
};

function scanMarkdownFences(text: string): MarkdownFenceScan {
  if (!text.includes('```') && !text.includes('~~~')) {
    return { excludedFences: [], allFences: [], unclosedFenceStart: -1 };
  }
  const excludedFences: Array<[number, number]> = [];
  const allFences: Array<[number, number]> = [];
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
      const range: [number, number] = [opening.start, lines.lastIndex];
      allFences.push(range);
      if (!opening.canonical) excludedFences.push(range);
      opening = undefined;
    }
  }
  let unclosedFenceStart = -1;
  if (opening) {
    unclosedFenceStart = opening.start;
    const range: [number, number] = [opening.start, text.length];
    allFences.push(range);
    if (!opening.canonical) excludedFences.push(range);
  }
  return { excludedFences, allFences, unclosedFenceStart };
}

function isBlankLineBoundary(text: string, index: number): boolean {
  let i = index;
  if (text.charCodeAt(i) === 13) i++;
  if (text.charCodeAt(i) !== 10) return false;
  i++;
  while (i < text.length) {
    const ch = text.charCodeAt(i);
    if (ch === 32 || ch === 9) i++;
    else break;
  }
  if (text.charCodeAt(i) === 13) i++;
  return text.charCodeAt(i) === 10;
}

function inlineCodeRanges(
  text: string,
  allFences: readonly [number, number][]
): Array<[number, number]> {
  if (!text.includes('`')) return [];
  const ranges: Array<[number, number]> = [];
  let fenceIndex = 0;
  let position = 0;
  let segmentFloor = 0;

  while (position < text.length) {
    while (fenceIndex < allFences.length && allFences[fenceIndex]![1] <= position) {
      fenceIndex++;
    }
    const activeFence =
      fenceIndex < allFences.length && position >= allFences[fenceIndex]![0]
        ? allFences[fenceIndex]!
        : undefined;
    if (activeFence) {
      position = activeFence[1];
      segmentFloor = position;
      continue;
    }
    const tick = text.indexOf('`', position);
    if (tick < 0) break;
    if (fenceIndex < allFences.length && tick >= allFences[fenceIndex]![0]) {
      position = allFences[fenceIndex]![1];
      segmentFloor = position;
      continue;
    }
    // Check if this backtick is escaped by an odd number of consecutive preceding backslashes
    let backslashes = 0;
    for (let b = tick - 1; b >= segmentFloor && text.charCodeAt(b) === 92; b--) {
      backslashes++;
    }
    if ((backslashes & 1) === 1) {
      position = tick + 1;
      continue;
    }
    position = tick;
    const start = position;
    while (position < text.length && text.charCodeAt(position) === 96) position++;
    const length = position - start;
    let scan = position;
    let scanFenceIndex = fenceIndex;
    while (scan < text.length) {
      while (scanFenceIndex < allFences.length && allFences[scanFenceIndex]![1] <= scan) {
        scanFenceIndex++;
      }
      if (scanFenceIndex < allFences.length && scan >= allFences[scanFenceIndex]![0]) break;
      const ch = text.charCodeAt(scan);
      if ((ch === 10 || ch === 13) && isBlankLineBoundary(text, scan)) break;
      if (ch !== 96) {
        scan++;
        continue;
      }
      const endStart = scan;
      while (scan < text.length && text.charCodeAt(scan) === 96) scan++;
      if (scan - endStart === length) {
        ranges.push([start, scan]);
        position = scan;
        segmentFloor = position;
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

type InternalScanResult = {
  readonly segments: StoryUiSegment[];
  readonly allFences: readonly [number, number][];
  readonly unclosedFenceStart: number;
  readonly hasUnclosedTailBlock: boolean;
};

function scanStoryUiInternal(
  text: string,
  baseOffset: number,
  streaming: boolean
): InternalScanResult {
  const fenceScan = scanMarkdownFences(text);
  if (!STORY_UI_OPENING_RE.test(text)) {
    return {
      segments: text
        ? [
            {
              kind: 'prose',
              id: `story-ui-${baseOffset}`,
              start: baseOffset,
              end: baseOffset + text.length,
              text,
            },
          ]
        : [],
      allFences: fenceScan.allFences,
      unclosedFenceStart: fenceScan.unclosedFenceStart,
      hasUnclosedTailBlock: false,
    };
  }

  const segments: StoryUiSegment[] = [];
  const pattern = new RegExp(STORY_UI_OPENING_GLOBAL_RE.source, STORY_UI_OPENING_GLOBAL_RE.flags);
  const codeRanges = [...fenceScan.excludedFences, ...inlineCodeRanges(text, fenceScan.allFences)];
  let cursor = 0;
  let hasUnclosedTailBlock = false;

  const addText = (kind: 'prose' | 'legacy', start: number, end: number) => {
    if (end > start) {
      const globalStart = baseOffset + start;
      segments.push({
        kind,
        id: `story-ui-${globalStart}`,
        start: globalStart,
        end: baseOffset + end,
        text: text.slice(start, end),
      });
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
      if (!ending) hasUnclosedTailBlock = true;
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
        hasUnclosedTailBlock = true;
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
          const globalStart = baseOffset + start;
          segments.push({
            kind: 'ui',
            id: `story-ui-${globalStart}`,
            start: globalStart,
            end: baseOffset + end,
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
      const cached = getCachedBlock(rawBlock, rawBlock, undefined, isUnclosed);
      const globalStart = baseOffset + start;
      segments.push({
        kind: 'ui',
        id: `story-ui-${globalStart}`,
        start: globalStart,
        end: baseOffset + end,
        markup: cached.markup,
        doc: cached.doc,
        ...(effectiveStreaming ? { streaming: true } : {}),
      });
    } else {
      addText('prose', start, end);
    }
    cursor = end;
    pattern.lastIndex = end;
    if (isUnclosed) {
      hasUnclosedTailBlock = true;
      break;
    }
  }

  addText('prose', cursor, text.length);
  return {
    segments,
    allFences: fenceScan.allFences,
    unclosedFenceStart: fenceScan.unclosedFenceStart,
    hasUnclosedTailBlock,
  };
}

export function scanStoryUi(text: string, options?: ScanStoryUiOptions): StoryUiSegment[] {
  const streaming = options?.streaming === true;
  if (!STORY_UI_OPENING_RE.test(text)) {
    return text ? [{ kind: 'prose', id: 'story-ui-0', start: 0, end: text.length, text }] : [];
  }
  return scanStoryUiInternal(text, 0, streaming).segments;
}

const UNCLOSED_A2UI_TAIL_RE = /<a2ui(?:\s[^>]*)?$/iu;

function findSafeBlankLineOffset(
  tail: string,
  baseOffset: number,
  allFences: readonly [number, number][],
  unclosedFenceStart: number,
  tailSegments: readonly StoryUiSegment[],
  hasUnclosedTailBlock: boolean
): number {
  let maxLocal = tail.length;
  if (hasUnclosedTailBlock && tailSegments.length > 0) {
    maxLocal = Math.min(maxLocal, tailSegments[tailSegments.length - 1]!.start - baseOffset);
  }
  if (unclosedFenceStart >= 0) {
    maxLocal = Math.min(maxLocal, unclosedFenceStart);
  }
  if (maxLocal < 2) return baseOffset;

  let searchFrom = maxLocal - 1;
  while (searchFrom >= 1) {
    const nl2 = tail.lastIndexOf('\n', searchFrom);
    if (nl2 < 1) break;
    // Walk backward across optional \r and horizontal whitespace to check for a preceding \n
    let i = nl2 - 1;
    if (tail.charCodeAt(i) === 13) i--;
    while (i >= 0 && (tail.charCodeAt(i) === 32 || tail.charCodeAt(i) === 9)) i--;
    if (i < 0 || tail.charCodeAt(i) !== 10) {
      searchFrom = nl2 - 1;
      continue;
    }

    const localEnd = nl2 + 1;
    const insideFence = allFences.some(([from, to]) => localEnd > from && localEnd < to);
    if (insideFence) {
      searchFrom = i;
      continue;
    }

    const globalEnd = baseOffset + localEnd;
    let blockedBySegment = false;
    let containingProseStart = -1;
    for (const seg of tailSegments) {
      if (globalEnd <= seg.start) break;
      if (seg.kind !== 'prose') {
        if (globalEnd < seg.end) {
          blockedBySegment = true;
          break;
        }
      } else if (globalEnd <= seg.end) {
        containingProseStart = seg.start;
      }
    }
    if (blockedBySegment) {
      searchFrom = i;
      continue;
    }

    if (containingProseStart >= 0) {
      const localProseStart = Math.max(0, containingProseStart - baseOffset);
      const proseSlice = tail.slice(localProseStart, localEnd);
      if (proseSlice.includes('<') && UNCLOSED_A2UI_TAIL_RE.test(proseSlice)) {
        searchFrom = i;
        continue;
      }
    }

    return globalEnd;
  }

  return baseOffset;
}

export type StoryUiScanCursor = {
  readonly text: string;
  readonly streaming: boolean;
  readonly segments: readonly StoryUiSegment[];
  readonly committedSegments: readonly StoryUiSegment[];
  readonly activeProseStart: number;
  readonly tailStart: number;
};

export function createStoryUiScanCursor(): StoryUiScanCursor {
  return {
    text: '',
    streaming: false,
    segments: [],
    committedSegments: [],
    activeProseStart: -1,
    tailStart: 0,
  };
}

export function advanceStoryUiScanCursor(
  previous: StoryUiScanCursor | null,
  text: string,
  options?: ScanStoryUiOptions
): StoryUiScanCursor {
  const streaming = options?.streaming === true;
  if (previous && previous.text === text && previous.streaming === streaming) {
    return previous;
  }

  const canReuse =
    previous !== null &&
    previous.streaming === streaming &&
    previous.tailStart > 0 &&
    text.length >= previous.text.length &&
    text.slice(0, previous.text.length) === previous.text;

  const baseOffset = canReuse ? previous.tailStart : 0;
  const tail = baseOffset > 0 ? text.slice(baseOffset) : text;
  const scanResult = scanStoryUiInternal(tail, baseOffset, streaming);

  let segments: StoryUiSegment[];
  if (canReuse) {
    const tailSegments = scanResult.segments;
    const mergedTail: StoryUiSegment[] = [];
    if (previous.activeProseStart >= 0) {
      const first = tailSegments[0];
      if (first && first.kind === 'prose' && first.start === baseOffset) {
        mergedTail.push({
          kind: 'prose',
          id: `story-ui-${previous.activeProseStart}`,
          start: previous.activeProseStart,
          end: first.end,
          text: text.slice(previous.activeProseStart, first.end),
        });
        for (let i = 1; i < tailSegments.length; i++) mergedTail.push(tailSegments[i]!);
      } else {
        mergedTail.push({
          kind: 'prose',
          id: `story-ui-${previous.activeProseStart}`,
          start: previous.activeProseStart,
          end: baseOffset,
          text: text.slice(previous.activeProseStart, baseOffset),
        });
        for (const seg of tailSegments) mergedTail.push(seg);
      }
    } else {
      for (const seg of tailSegments) mergedTail.push(seg);
    }
    segments = [...previous.committedSegments, ...mergedTail];
  } else {
    segments = scanResult.segments;
  }

  const nextTailStart = findSafeBlankLineOffset(
    tail,
    baseOffset,
    scanResult.allFences,
    scanResult.unclosedFenceStart,
    scanResult.segments,
    scanResult.hasUnclosedTailBlock
  );

  if (canReuse && nextTailStart === previous.tailStart) {
    return {
      text,
      streaming,
      segments,
      committedSegments: previous.committedSegments,
      activeProseStart: previous.activeProseStart,
      tailStart: previous.tailStart,
    };
  }

  if (nextTailStart <= 0) {
    return {
      text,
      streaming,
      segments,
      committedSegments: [],
      activeProseStart: -1,
      tailStart: 0,
    };
  }

  const committedSegments: StoryUiSegment[] = [];
  let activeProseStart = -1;
  for (const seg of segments) {
    if (seg.start >= nextTailStart) break;
    if (seg.kind !== 'prose') {
      if (seg.end <= nextTailStart) committedSegments.push(seg);
    } else if (seg.end < nextTailStart) {
      committedSegments.push(seg);
    } else {
      activeProseStart = seg.start;
    }
  }

  return {
    text,
    streaming,
    segments,
    committedSegments,
    activeProseStart,
    tailStart: nextTailStart,
  };
}
