import { parseStoryUi } from '#story-ui';

export const TRANSLATION_CHUNK_THRESHOLD_CHARS = 10_000;

function extractAtomicBlocks(text: string): string[] {
  const lines = text.split('\n');
  const blocks: string[] = [];
  let current: string[] = [];
  let inFence: string | null = null;
  let inTag: string | null = null;

  const flush = () => {
    if (!current.length) return;
    blocks.push(current.join('\n'));
    current = [];
  };

  for (const line of lines) {
    const trimmed = line.trim();

    if (inFence) {
      current.push(line);
      if (trimmed.startsWith(inFence)) {
        inFence = null;
      }
      continue;
    }

    if (inTag) {
      current.push(line);
      const closeRe = new RegExp(`</${inTag}\\s*>`, 'iu');
      if (closeRe.test(line)) {
        inTag = null;
      }
      continue;
    }

    if (trimmed === '') {
      flush();
      continue;
    }

    const fenceMatch = trimmed.match(/^(`{3,}|~{3,})/u);
    if (fenceMatch) {
      current.push(line);
      inFence = fenceMatch[1]!.slice(0, 3);
      continue;
    }

    const openTagMatch = trimmed.match(/^<(a2ui|style|script|table|details)(?:\s|>|$)/iu);
    if (openTagMatch) {
      const tag = openTagMatch[1]!.toLowerCase();
      current.push(line);
      const closeRe = new RegExp(`</${tag}\\s*>`, 'iu');
      if (!closeRe.test(line)) {
        inTag = tag;
      }
      continue;
    }

    current.push(line);
  }
  flush();
  return blocks;
}

export function splitTranslationChunks(
  text: string,
  maxChars = TRANSLATION_CHUNK_THRESHOLD_CHARS
): string[] {
  if (text.length <= maxChars) return [text];
  const blocks = extractAtomicBlocks(text);
  if (blocks.length <= 1) return [text];

  const chunks: string[] = [];
  let buffer: string[] = [];
  let bufferLen = 0;

  for (const block of blocks) {
    const sep = buffer.length > 0 ? 2 : 0;
    if (buffer.length > 0 && bufferLen + sep + block.length > maxChars) {
      chunks.push(buffer.join('\n\n'));
      buffer = [block];
      bufferLen = block.length;
    } else {
      buffer.push(block);
      bufferLen += sep + block.length;
    }
  }
  if (buffer.length > 0) chunks.push(buffer.join('\n\n'));
  return chunks;
}

const STORY_UI_BLOCK_RE = /(?:```uimori-ui\r?\n[\s\S]*?```|<a2ui\b[^>]*>[\s\S]*?<\/a2ui>)/giu;

function repairChunkStoryUi(originalChunk: string, translatedChunk: string): string {
  const originalBlocks = originalChunk.match(STORY_UI_BLOCK_RE);
  if (!originalBlocks?.length) return translatedChunk;

  const originalUiCount = parseStoryUi(originalChunk).filter((part) => part.kind === 'ui').length;
  if (originalUiCount === 0) return translatedChunk;

  const translatedUiCount = parseStoryUi(translatedChunk).filter(
    (part) => part.kind === 'ui'
  ).length;
  if (translatedUiCount >= originalUiCount) return translatedChunk;

  const translatedMatches = translatedChunk.match(STORY_UI_BLOCK_RE);
  if (translatedMatches && translatedMatches.length === originalBlocks.length) {
    let idx = 0;
    return translatedChunk.replace(STORY_UI_BLOCK_RE, (match) => {
      const orig = originalBlocks[idx++]!;
      const valid = parseStoryUi(match).some((part) => part.kind === 'ui');
      return valid ? match : orig;
    });
  }

  const stripped = translatedChunk.replace(STORY_UI_BLOCK_RE, '').trimEnd();
  return `${stripped}\n\n${originalBlocks.join('\n\n')}`.trim();
}

export function reassembleTranslatedChunks(
  originalChunks: string[],
  translatedChunks: string[]
): string {
  return originalChunks
    .map((orig, index) => repairChunkStoryUi(orig, translatedChunks[index] ?? ''))
    .join('\n\n');
}
