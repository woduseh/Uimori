export type StoryUiComponentRecord = {
  id: string;
  component: string;
  [key: string]: unknown;
};

export type StoryUiCreateSurface = {
  surfaceId: string;
  catalogId: string;
  components: StoryUiComponentRecord[];
  dataModel?: Record<string, unknown>;
};

export type StoryUiMessage = {
  version: '1.0';
  createSurface: StoryUiCreateSurface;
};

export type StoryUiAction = {
  sourceRevision: string;
  sourceHash: string;
  blockId: string;
  surfaceId: string;
  componentId?: string;
  name: string;
  context: Record<string, unknown>;
  mode: 'short' | 'continue';
  roll?: { sides: number; results: number[] };
};
export type StoryUiSegment =
  | { kind: 'prose' | 'invalid' | 'pending'; id: string; start: number; end: number; text: string }
  | {
      kind: 'ui';
      id: string;
      start: number;
      end: number;
      expression: string;
      messages: StoryUiMessage[];
      imageUrls?: Record<string, string>;
      surfaceId: string;
    };

const MAX_BLOCK = 400_000;
const BLOCK_CACHE_LIMIT = 64;

type StoryUiMessagesValidator = (value: unknown) => value is StoryUiMessage[];
type CachedStoryUiBlock =
  | {
      readonly valid: true;
      readonly expression: string;
      readonly messages: StoryUiMessage[];
      readonly imageUrls?: Record<string, string>;
    }
  | { readonly valid: false };

const blockValidationCaches = new WeakMap<
  StoryUiMessagesValidator,
  Map<string, CachedStoryUiBlock>
>();

function deepFreeze<T>(value: T): T {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return value;
  Object.freeze(value);
  if (Array.isArray(value)) {
    for (const item of value) deepFreeze(item);
  } else {
    for (const item of Object.values(value as Record<string, unknown>)) deepFreeze(item);
  }
  return value;
}

function getBlockValidationCache(
  validMessages: StoryUiMessagesValidator
): Map<string, CachedStoryUiBlock> {
  let cache = blockValidationCaches.get(validMessages);
  if (!cache) {
    cache = new Map();
    blockValidationCaches.set(validMessages, cache);
  }
  return cache;
}

function validateCanonicalStoryUiBlock(
  block: string,
  payloadJson: string,
  validMessages: StoryUiMessagesValidator,
  cache: Map<string, CachedStoryUiBlock>
): CachedStoryUiBlock {
  const cached = cache.get(block);
  if (cached) return cached;
  let result: CachedStoryUiBlock = { valid: false };
  try {
    const parsed: unknown = JSON.parse(payloadJson);
    if (
      record(parsed) &&
      Object.keys(parsed).every((key) =>
        ['version', 'expression', 'messages', 'imageUrls'].includes(key)
      ) &&
      parsed.version === 1 &&
      typeof parsed.expression === 'string' &&
      parsed.expression.startsWith('<a2ui>') &&
      parsed.expression.endsWith('</a2ui>') &&
      (parsed.imageUrls === undefined || validImageUrls(parsed.imageUrls)) &&
      validMessages(parsed.messages)
    ) {
      const messages = deepFreeze(parsed.messages);
      const imageUrls = parsed.imageUrls ? deepFreeze(parsed.imageUrls) : undefined;
      result = Object.freeze({
        valid: true as const,
        expression: parsed.expression,
        messages,
        ...(imageUrls && { imageUrls }),
      });
    }
  } catch {}
  if (cache.size >= BLOCK_CACHE_LIMIT) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(block, result);
  return result;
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

const storyUiOpening = /```uimori-ui\s*\r?\n|<a2ui>/;

export function untaggedStoryUiSegments(text: string): StoryUiSegment[] | null {
  if (storyUiOpening.test(text)) return null;
  return text ? [{ kind: 'prose', id: 'story-ui-0', start: 0, end: text.length, text }] : [];
}

export function storyUiEditableText(text: string): string {
  if (!storyUiOpening.test(text)) return text;
  return scanStoryUi(text, (value): value is StoryUiMessage[] => Array.isArray(value))
    .map((segment) => (segment.kind === 'ui' ? segment.expression : segment.text))
    .join('');
}

export function encodeStoryUi(
  expression: string,
  messages: StoryUiMessage[],
  imageUrls?: Record<string, string>
): string {
  return `\`\`\`uimori-ui\n${JSON.stringify({ version: 1, expression, messages, imageUrls })}\n\`\`\``;
}

function markdownCodeRanges(text: string, includeCanonical = false): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  const lines = /^ {0,3}(`{3,}|~{3,})([^\r\n]*)(?:\r?\n|$)/gm;
  let opening: { start: number; marker: string; canonical: boolean } | undefined;
  for (let match = lines.exec(text); match; match = lines.exec(text)) {
    if (!opening) {
      if (match[1][0] === '`' && match[2].includes('`')) continue;
      opening = {
        start: match.index,
        marker: match[1],
        canonical: match[1] === '```' && match[2].trim() === 'uimori-ui',
      };
    } else if (
      match[1][0] === opening.marker[0] &&
      match[1].length >= opening.marker.length &&
      !match[2].trim()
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

export function scanStoryUi(
  text: string,
  validMessages: (value: unknown) => value is StoryUiMessage[]
): StoryUiSegment[] {
  const segments: StoryUiSegment[] = [];
  const pattern = new RegExp(storyUiOpening.source, 'g');
  let cursor = 0;
  const first = pattern.exec(text);
  const codeRanges = first ? [...markdownCodeRanges(text), ...inlineCodeRanges(text)] : [];
  const blockCache = first ? getBlockValidationCache(validMessages) : undefined;
  const addText = (kind: 'prose' | 'invalid' | 'pending', start: number, end: number) => {
    if (end > start)
      segments.push({ kind, id: `story-ui-${start}`, start, end, text: text.slice(start, end) });
  };
  for (let match = first; match; match = pattern.exec(text)) {
    const start = match.index;
    const codeRange = codeRanges.find(([from, to]) => start >= from && start < to);
    if (codeRange) {
      pattern.lastIndex = codeRange[1];
      continue;
    }
    if (start < cursor) continue;
    addText('prose', cursor, start);
    const canonical = match[0].startsWith('```');
    const close = canonical ? /\r?\n```[ \t]*(?=\r?\n|$)/g : /<\/a2ui>/g;
    close.lastIndex = pattern.lastIndex;
    const ending = close.exec(text);
    if (!ending) {
      addText('pending', start, text.length);
      cursor = text.length;
      break;
    }
    const end = close.lastIndex;
    const block = text.slice(start, end);
    let valid = false;
    if (canonical && block.length <= MAX_BLOCK && blockCache) {
      const validated = validateCanonicalStoryUiBlock(
        block,
        text.slice(pattern.lastIndex, ending.index),
        validMessages,
        blockCache
      );
      if (validated.valid) {
        segments.push({
          kind: 'ui',
          id: `story-ui-${start}`,
          start,
          end,
          expression: validated.expression,
          messages: validated.messages,
          ...(validated.imageUrls && { imageUrls: validated.imageUrls }),
          surfaceId: 'main',
        });
        valid = true;
      }
    }
    if (!valid) addText('invalid', start, end);
    cursor = end;
    pattern.lastIndex = end;
  }
  addText('prose', cursor, text.length);
  return segments;
}
