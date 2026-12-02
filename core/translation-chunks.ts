import { parseStoryUi } from '#story-ui';

export const TRANSLATION_CHUNK_THRESHOLD_CHARS = 10_000;

type ExtractedBlock = {
  text: string;
  atomic: boolean;
};

function splitOversizedProse(block: string, maxChars: number): string[] {
  if (block.length <= maxChars) return [block];
  const lines = block.split('\n');
  const pieces: string[] = [];
  let buf: string[] = [];
  let bufLen = 0;

  const flushBuf = () => {
    if (!buf.length) return;
    pieces.push(buf.join('\n'));
    buf = [];
    bufLen = 0;
  };

  for (const line of lines) {
    if (line.length > maxChars) {
      flushBuf();
      const sentences = line.split(
        /(?<=[.!?。！？][”"’'」』》〉）)\]]*)\s+|(?<=[。！？][」』》〉）)\]]*)(?=[^\s」』》〉）)\]”"’'.!?。！？])/u
      );
      if (sentences.length <= 1) {
        pieces.push(line);
      } else {
        let sentBuf = '';
        for (const sentence of sentences) {
          const joiner = sentBuf && !/[。！？」「』》〉）)\]]$/u.test(sentBuf) ? ' ' : '';
          const next = sentBuf ? `${sentBuf}${joiner}${sentence}` : sentence;
          if (sentBuf && next.length > maxChars) {
            pieces.push(sentBuf);
            sentBuf = sentence;
          } else {
            sentBuf = next;
          }
        }
        if (sentBuf) pieces.push(sentBuf);
      }
      continue;
    }
    const sep = buf.length > 0 ? 1 : 0;
    if (buf.length > 0 && bufLen + sep + line.length > maxChars) {
      flushBuf();
    }
    buf.push(line);
    bufLen += (buf.length > 1 ? 1 : 0) + line.length;
  }
  flushBuf();
  return pieces;
}

function extractAtomicBlocks(text: string): ExtractedBlock[] {
  const lines = text.split('\n');
  const blocks: ExtractedBlock[] = [];
  let current: string[] = [];
  let currentAtomic = false;
  let inFence: { char: string; length: number } | null = null;
  let inTag: string | null = null;

  const flush = () => {
    if (!current.length) return;
    blocks.push({ text: current.join('\n'), atomic: currentAtomic });
    current = [];
    currentAtomic = false;
  };

  for (const line of lines) {
    const trimmed = line.trim();

    if (inFence) {
      current.push(line);
      const closeFenceRe = new RegExp(`^${inFence.char}{${inFence.length},}\\s*$`, 'u');
      if (closeFenceRe.test(trimmed)) {
        inFence = null;
        flush();
      }
      continue;
    }

    if (inTag) {
      current.push(line);
      const closeRe = new RegExp(`</${inTag}\\s*>`, 'iu');
      if (closeRe.test(line)) {
        inTag = null;
        flush();
      }
      continue;
    }

    if (trimmed === '') {
      flush();
      continue;
    }

    const fenceMatch = trimmed.match(/^(`{3,}|~{3,})/u);
    if (fenceMatch) {
      flush();
      current.push(line);
      currentAtomic = true;
      inFence = { char: fenceMatch[1]![0]!, length: fenceMatch[1]!.length };
      continue;
    }

    const openTagMatch = trimmed.match(/^<(a2ui|style|script|table|details)(?:\s|>|$)/iu);
    if (openTagMatch) {
      flush();
      const tag = openTagMatch[1]!.toLowerCase();
      current.push(line);
      currentAtomic = true;
      const closeRe = new RegExp(`</${tag}\\s*>`, 'iu');
      if (closeRe.test(line)) {
        flush();
      } else {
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
  const rawBlocks = extractAtomicBlocks(text);
  const blocks: string[] = [];
  for (const block of rawBlocks) {
    if (!block.atomic && block.text.length > maxChars) {
      blocks.push(...splitOversizedProse(block.text, maxChars));
    } else {
      blocks.push(block.text);
    }
  }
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
