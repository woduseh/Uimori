import { normalizeProseForAlignment } from './anchor-alignment.js';
import { splitSource, type AuxiliarySource, type SourceBlock } from './source-blocks.js';

export type StoryboardSegment = {
  alias: string;
  blockAnchor: string;
  blockIndex: number;
  text: string;
  endExcerpt?: string;
  isSubBlock: boolean;
};

const NON_NARRATIVE_TAGS =
  'thinking|thought|thoughts|cot|ooc|system|hidden|status|statusbar|stat|stats|meta|debug|infobox';
const NON_NARRATIVE_SINGLE_BLOCK = new RegExp(
  `^<(${NON_NARRATIVE_TAGS})\\b[^>]*>[\\s\\S]*?<\\/\\1\\s*>$`,
  'iu'
);
const STYLE_ONLY_BLOCK = /^<style\b[^>]*>[\s\S]*?<\/style\s*>$/iu;
const COMMENT_ONLY_BLOCK = /^<!--[\s\S]*?-->$/u;
const HR_ONLY_BLOCK = /^(?:[-*_]\s*){3,}$/u;
const STORY_UI_ONLY_BLOCK =
  /^(?:```uimori-ui\s*\r?\n[\s\S]*?\r?\n```|<story-ui\b[^>]*>[\s\S]*?<\/story-ui\s*>|<a2ui>[\s\S]*?<\/a2ui>)$/iu;
const HTML_SPLIT_BOUNDARY =
  /(?:<\/(?:p|div|blockquote|section|article|li|h[1-6])>|(?:<br\s*\/?>\s*){2,})/giu;
const SENTENCE_TERMINATOR = /[.!?。！？…"”'’」』)\]]$/u;

function readableProseText(raw: string): string {
  let text = raw;
  text = text.replace(/```uimori-ui\s*\r?\n[\s\S]*?\r?\n```(?=\r?\n|$)/gu, ' ');
  text = text.replace(/<story-ui\b[^>]*>[\s\S]*?<\/story-ui\s*>/giu, ' ');
  text = text.replace(/<a2ui>[\s\S]*?<\/a2ui>/gu, ' ');
  text = text.replace(/<style\b[^>]*>[\s\S]*?<\/style\s*>/giu, ' ');
  text = text.replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/giu, ' ');
  text = text.replace(/<!--[\s\S]*?-->/gu, ' ');
  text = text.replace(/\{\{[\s\S]*?\}\}/gu, ' ');
  text = text.replace(/!\[[^\]\r\n]*\]\([^\r\n)]+\)/gu, ' ');
  text = text.replace(/\[([^\]\r\n]+)\]\([^\r\n)]+\)/gu, '$1');
  text = text.replace(/<br\s*\/?>/giu, ' ');
  text = text.replace(/<\/?[A-Za-z][^>]*>/gu, ' ');
  text = text
    .replaceAll('&nbsp;', ' ')
    .replaceAll('&amp;', '&')
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&#39;', "'")
    .replaceAll('&apos;', "'");
  text = text.replace(/\*\*|__|~~|`/gu, '');
  return text.replace(/\s+/gu, ' ').trim();
}

export function extractReadableExcerpt(raw: string, maxChars = 84): string | undefined {
  const clean = readableProseText(raw);
  if (clean.length < 4) return undefined;
  if (clean.length <= maxChars) return clean;
  const tail = clean.slice(-maxChars);
  const spaceAt = tail.indexOf(' ');
  const trimmed = spaceAt > 0 && spaceAt < 24 ? tail.slice(spaceAt + 1).trim() : tail.trim();
  return trimmed.length >= 4 ? trimmed : tail.trim();
}

export function isNonNarrativeBlock(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return true;
  if (STYLE_ONLY_BLOCK.test(trimmed)) return true;
  if (STORY_UI_ONLY_BLOCK.test(trimmed)) return true;
  if (COMMENT_ONLY_BLOCK.test(trimmed)) return true;
  if (HR_ONLY_BLOCK.test(trimmed)) return true;
  if (NON_NARRATIVE_SINGLE_BLOCK.test(trimmed)) {
    const tag = /^<([a-z]+)/iu.exec(trimmed)?.[1]?.toLowerCase();
    if (tag) {
      const openings = trimmed.match(new RegExp(`<${tag}\\b`, 'giu'))?.length ?? 0;
      if (openings === 1) return true;
    }
  }
  const normalized = normalizeProseForAlignment(trimmed);
  return normalized.compact.length === 0;
}

function mergeTinyLabelFragments(parts: string[]): string[] {
  const merged: string[] = [];
  let carry = '';
  for (const raw of parts) {
    const piece = raw.trim();
    if (!piece) continue;
    const readable = readableProseText(piece);
    if (!readable) continue;
    const isTinyLabel = readable.length <= 12 && !SENTENCE_TERMINATOR.test(readable);
    if (isTinyLabel) {
      carry = carry ? `${carry}\n${piece}` : piece;
      continue;
    }
    merged.push(carry ? `${carry}\n${piece}` : piece);
    carry = '';
  }
  if (carry) {
    if (merged.length) merged[merged.length - 1] = `${merged[merged.length - 1]}\n${carry}`;
    else merged.push(carry);
  }
  return merged;
}

export function splitBlockIntoSubSegments(blockText: string): string[] {
  const trimmed = blockText.trim();
  if (!trimmed) return [];
  if (/^ {0,3}(?:`{3,}|~{3,})/u.test(trimmed)) return [blockText];
  if (/^\|.+\|\r?\n\|[\t |:\-]+\|/u.test(trimmed)) return [blockText];

  const htmlBoundaries = [...trimmed.matchAll(HTML_SPLIT_BOUNDARY)];
  if (htmlBoundaries.length >= 1) {
    const rawParts: string[] = [];
    let cursor = 0;
    for (const match of htmlBoundaries) {
      const end = match.index + match[0].length;
      rawParts.push(trimmed.slice(cursor, end));
      cursor = end;
    }
    if (cursor < trimmed.length) rawParts.push(trimmed.slice(cursor));
    const merged = mergeTinyLabelFragments(rawParts);
    if (merged.length >= 2) return merged;
  }

  const lines = trimmed
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length >= 2) {
    const looksLikeMarkdownListOrQuote = lines.every((line) =>
      /^(?:>|[-*+]\s+|\d+[.)]\s+|\|)/u.test(line)
    );
    const totalReadable = lines.reduce((sum, line) => sum + readableProseText(line).length, 0);
    const substantialLines = lines.filter((line) => {
      const readable = readableProseText(line);
      return readable.length >= 20 || SENTENCE_TERMINATOR.test(readable);
    });
    if (!looksLikeMarkdownListOrQuote && totalReadable >= 80 && substantialLines.length >= 2) {
      const merged = mergeTinyLabelFragments(lines);
      if (merged.length >= 2) return merged;
    }
  }

  return [blockText];
}

export function extractStoryboardSegments(
  sourceOrBlocks: AuxiliarySource | readonly SourceBlock[]
): StoryboardSegment[] {
  const blocks = Array.isArray(sourceOrBlocks)
    ? sourceOrBlocks
    : splitSource(sourceOrBlocks as AuxiliarySource);
  const narrative = blocks.filter((block) => !isNonNarrativeBlock(block.text));
  const selected = narrative.length ? narrative : blocks;

  const segments: StoryboardSegment[] = [];
  for (const block of selected) {
    const parts = splitBlockIntoSubSegments(block.text);
    const isSubBlock = parts.length >= 2;
    for (const part of parts) {
      const endExcerpt = isSubBlock ? extractReadableExcerpt(part) : undefined;
      segments.push({
        alias: `s${segments.length.toString(36)}`,
        blockAnchor: block.anchor,
        blockIndex: block.index,
        text: part,
        ...(endExcerpt ? { endExcerpt } : {}),
        isSubBlock,
      });
    }
  }
  return segments;
}
