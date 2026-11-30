import type { IllustrationPrompt } from './illustration.js';
import type { StructuredIllustrationCut } from './illustration-compiler.js';

export const COMFY_PROMPT_CODECS = ['anima', 'anima-ilxl', 'ilxl', 'natural', 'raw'] as const;
export type ComfyPromptCodec = (typeof COMFY_PROMPT_CODECS)[number];

export function isComfyPromptCodec(value: unknown): value is ComfyPromptCodec {
  return typeof value === 'string' && (COMFY_PROMPT_CODECS as readonly string[]).includes(value);
}

type EmphasisNode =
  | { type: 'text'; value: string }
  | { type: 'weighted'; weight: number; children: EmphasisNode[] };

const SCORE_TAG_PATTERN = /^score_\d+(?:_up)?$/iu;
const KAOMOJI_PATTERN =
  /^(?:[<>^;:=@\-_+*oOuUvVwWtTqQdDpPbB]{1,2}_[<>^;:=@\-_+*oOuUvVwWtTqQdDpPbB]{1,2}|[^A-Za-z0-9\s]+)$/u;
const INTERACTION_PREFIX_PATTERN = /^(source|target|mutual)#\s*(.+)$/iu;
const ARTIST_TAG_PATTERN = /(^|[\s,])artist\s*:\s*([^,\r\n]+)/giu;
const AT_ARTIST_PATTERN = /^@\s*(.+)$/u;
const COMFY_WEIGHT_SEGMENT_PATTERN = /^\(([^()]+):(\d+(?:\.\d+)?)\)$/u;

function findNumericOpener(
  text: string,
  from: number,
  colonIndex: number
): { weight: number; offset: number } | null {
  let start = colonIndex;
  while (start > from && /[0-9.+-]/u.test(text[start - 1]!)) start--;
  if (start === colonIndex) return null;
  if (start > from && /[A-Za-z0-9_]/u.test(text[start - 1]!)) return null;
  const raw = text.slice(start, colonIndex);
  if (!/^[+-]?(?:\d+(?:\.\d+)?|\.\d+)$/u.test(raw)) return null;
  const weight = Number(raw);
  return Number.isFinite(weight) ? { weight, offset: start } : null;
}

function pushText(nodes: EmphasisNode[], value: string): void {
  if (!value) return;
  const last = nodes[nodes.length - 1];
  if (last && last.type === 'text') last.value += value;
  else nodes.push({ type: 'text', value });
}

function parseNovelAIEmphasisTree(text: string): EmphasisNode[] {
  const root: EmphasisNode[] = [];
  const stack: { weight: number; children: EmphasisNode[] }[] = [];
  const target = () => (stack.length ? stack[stack.length - 1]!.children : root);
  let cursor = 0;

  while (cursor < text.length) {
    const colonIndex = text.indexOf('::', cursor);
    if (colonIndex === -1) break;
    const opener = findNumericOpener(text, cursor, colonIndex);
    if (opener) {
      pushText(target(), text.slice(cursor, opener.offset));
      stack.push({ weight: opener.weight, children: [] });
      cursor = colonIndex + 2;
      continue;
    }
    if (stack.length) {
      pushText(target(), text.slice(cursor, colonIndex));
      const frame = stack.pop()!;
      if (frame.children.length) {
        target().push({ type: 'weighted', weight: frame.weight, children: frame.children });
      }
      cursor = colonIndex + 2;
      continue;
    }
    pushText(root, text.slice(cursor, colonIndex));
    cursor = colonIndex + 2;
  }

  pushText(target(), text.slice(cursor));
  while (stack.length) {
    const frame = stack.pop()!;
    if (frame.children.length) {
      target().push({ type: 'weighted', weight: frame.weight, children: frame.children });
    }
  }
  return root;
}

function unwrapNovelAIBrackets(text: string): string {
  let current = text;
  for (let pass = 0; pass < 6; pass++) {
    const next = current.replace(/\{([^{}]+)\}/gu, '$1').replace(/\[([^\[\]]+)\]/gu, '$1');
    if (next === current) break;
    current = next;
  }
  return current;
}

function escapeUnescapedParens(text: string): string {
  let out = '';
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    const next = text[i + 1];
    if (ch === '\\' && (next === '(' || next === ')')) {
      out += ch + next;
      i++;
      continue;
    }
    out += ch === '(' || ch === ')' ? `\\${ch}` : ch;
  }
  return out;
}

function replaceUnderscoresInTag(tag: string): string {
  const trimmed = tag.trim();
  if (!trimmed) return '';
  if (SCORE_TAG_PATTERN.test(trimmed) || KAOMOJI_PATTERN.test(trimmed)) return trimmed;
  return trimmed.replace(/\S+/gu, (token) => {
    const clean = token.replace(/^[,;:.!?()\\]+|[,;:.!?()\\]+$/gu, '');
    if (SCORE_TAG_PATTERN.test(clean) || KAOMOJI_PATTERN.test(clean)) return token;
    return token.replaceAll('_', ' ');
  });
}

function stripInteractionPrefix(segment: string): string {
  const match = INTERACTION_PREFIX_PATTERN.exec(segment.trim());
  if (!match) return segment.trim();
  const kind = match[1]!.toLowerCase();
  if (kind === 'target') return '';
  return match[2]!.trim();
}

function looksLikeProseSegment(segment: string): boolean {
  const trimmed = segment.trim();
  if (!trimmed) return false;
  if (/[.!?]$/u.test(trimmed) && trimmed.split(/\s+/u).length >= 5) return true;
  if (
    /\b(?:the|she|he|they|her|his|their|with|across|through|into|onto|while|as)\b/iu.test(
      trimmed
    ) &&
    trimmed.split(/\s+/u).length >= 7
  ) {
    return true;
  }
  return false;
}

function normalizeTagKey(tag: string): string {
  const lowered = tag
    .trim()
    .replace(/^artist\s*:\s*/iu, '@')
    .replace(/\s+/gu, ' ')
    .toLowerCase();
  return SCORE_TAG_PATTERN.test(lowered) ? lowered : lowered.replaceAll('_', ' ');
}

function renderAnimaNodes(nodes: EmphasisNode[]): string {
  return nodes
    .map((node) => {
      if (node.type === 'text') return node.value;
      if (!Number.isFinite(node.weight) || node.weight <= 0) return '';
      return renderAnimaNodes(node.children);
    })
    .join('');
}

function formatAnimaTagChunk(chunk: string): string {
  const converted = chunk.replace(ARTIST_TAG_PATTERN, (_full, lead: string, artist: string) => {
    const name = artist.trim().replaceAll('_', ' ');
    return name ? `${lead}@${name}` : '';
  });
  const tags: string[] = [];
  const seen = new Set<string>();
  for (const raw of converted.split(',')) {
    const unwrapped = stripInteractionPrefix(raw);
    if (!unwrapped) continue;
    const spaced = replaceUnderscoresInTag(unwrapped).replace(/\s+/gu, ' ').trim();
    if (!spaced) continue;
    const escaped = escapeUnescapedParens(spaced);
    const key = normalizeTagKey(escaped);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    tags.push(escaped);
  }
  return tags.join(', ');
}

export function compileAnimaText(
  text: string,
  options: { preserveBlankLineGroups?: boolean } = {}
): string {
  const preserveGroups = options.preserveBlankLineGroups ?? true;
  if (!text.trim()) return '';
  const unwrapped = unwrapNovelAIBrackets(renderAnimaNodes(parseNovelAIEmphasisTree(text)));
  if (!preserveGroups) {
    return formatAnimaTagChunk(unwrapped.replace(/\r?\n/gu, ', '));
  }
  const paragraphs = unwrapped
    .split(/\r?\n(?:[^\S\r\n]*\r?\n)+/u)
    .map((part) => part.trim())
    .filter(Boolean);
  const formatted: string[] = [];
  for (const paragraph of paragraphs) {
    if (looksLikeProseSegment(paragraph) && !paragraph.includes(',')) {
      formatted.push(escapeUnescapedParens(paragraph.replace(/\s+/gu, ' ').trim()));
      continue;
    }
    // Check for trailing prose sentence attached after ". " at the end of a tag line
    const tagLine = formatAnimaTagChunk(paragraph.replace(/\r?\n/gu, ', '));
    if (tagLine) formatted.push(tagLine);
  }
  return formatted.join('\n\n');
}

function renderIlxlNodes(nodes: EmphasisNode[]): string {
  return nodes
    .map((node) => {
      if (node.type === 'text') return node.value;
      if (!Number.isFinite(node.weight) || node.weight <= 0) return '';
      const inner = renderIlxlNodes(node.children).trim();
      if (!inner) return '';
      const clamped = Math.round(Math.min(1.3, Math.max(0.5, node.weight)) * 100) / 100;
      if (Math.abs(clamped - 1) < 0.01) return inner;
      return `(${inner}:${clamped})`;
    })
    .join('');
}

export function compileIlxlText(text: string): string {
  if (!text.trim()) return '';
  const unwrapped = unwrapNovelAIBrackets(renderIlxlNodes(parseNovelAIEmphasisTree(text)));
  const flat = unwrapped.replace(/\r?\n+/gu, ', ');
  const tags: string[] = [];
  const seen = new Set<string>();
  for (const raw of flat.split(',')) {
    const cleaned = stripInteractionPrefix(raw).replace(/\s+/gu, ' ').trim();
    if (!cleaned || looksLikeProseSegment(cleaned)) continue;
    const weightMatch = COMFY_WEIGHT_SEGMENT_PATTERN.exec(cleaned);
    let formatted: string;
    if (weightMatch) {
      const inner = weightMatch[1]!.trim();
      const weight = Math.round(Math.min(1.3, Math.max(0.5, Number(weightMatch[2]))) * 100) / 100;
      const normalizedInner = AT_ARTIST_PATTERN.test(inner)
        ? `artist:${inner.slice(1).trim()}`
        : inner;
      formatted = `(${escapeUnescapedParens(normalizedInner)}:${weight})`;
    } else {
      const normalized = AT_ARTIST_PATTERN.test(cleaned)
        ? `artist:${cleaned.slice(1).trim()}`
        : cleaned;
      formatted = escapeUnescapedParens(normalized);
    }
    const key = normalizeTagKey(formatted);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    tags.push(formatted);
  }
  return tags.join(', ');
}

export function compileNaturalText(text: string): string {
  if (!text.trim()) return '';
  const unwrapped = unwrapNovelAIBrackets(renderAnimaNodes(parseNovelAIEmphasisTree(text)));
  const paragraphs = unwrapped
    .split(/\r?\n(?:[^\S\r\n]*\r?\n)+/u)
    .map((part) => {
      const cleaned = part
        .split(',')
        .map((segment) => {
          const unwrappedSeg = stripInteractionPrefix(segment);
          if (!unwrappedSeg) return '';
          return replaceUnderscoresInTag(
            unwrappedSeg.replace(ARTIST_TAG_PATTERN, (_m, lead: string, artist: string) => {
              const name = artist.trim().replaceAll('_', ' ');
              return name ? `${lead}${name} style` : '';
            })
          );
        })
        .filter(Boolean)
        .join(', ');
      return cleaned.replace(/\s+/gu, ' ').trim();
    })
    .filter(Boolean);
  return paragraphs.join('\n\n');
}

function collectStructuredProse(cut?: StructuredIllustrationCut): string {
  if (!cut) return '';
  const sentences: string[] = [];
  if (cut.scene.prose?.trim()) sentences.push(cut.scene.prose.trim());
  for (const char of cut.characters ?? []) {
    if (char.prose?.trim()) sentences.push(char.prose.trim());
  }
  return sentences.join(' ');
}

function stripProseFromCompiledBody(body: string, cut?: StructuredIllustrationCut): string {
  if (!cut) return body;
  let stripped = body;
  const proseList = [
    cut.scene.prose?.trim(),
    ...(cut.characters ?? []).map((char) => char.prose?.trim()),
  ].filter((item): item is string => !!item);
  for (const sentence of proseList) {
    stripped = stripped.replace(sentence, '');
  }
  return stripped
    .replace(/\.\s*(?=,|\n|$)/gu, '')
    .replace(/\n{3,}/gu, '\n\n')
    .trim();
}

export type ComfyPromptBundleInput = {
  codec: ComfyPromptCodec;
  prompt: Pick<IllustrationPrompt, 'prompt' | 'negativePrompt' | 'structured'>;
  fixedPositivePrefix?: string;
  fixedPositiveSuffix?: string;
  fixedNegative?: string;
  ilxlPositivePrefix?: string;
  ilxlNegative?: string;
};

export type ComfyPromptBundle = {
  prompt: string;
  negativePrompt: string;
  promptAnima: string;
  promptIlxl: string;
  negativeIlxl: string;
  tags: string;
  natural: string;
};

function joinNonEmpty(parts: readonly (string | undefined)[], sep = ', '): string {
  return parts
    .map((part) => part?.trim() ?? '')
    .filter(Boolean)
    .join(sep);
}

function stripLeadingSegment(text: string, prefix?: string): string {
  const cleanPrefix = prefix?.trim();
  const cleanText = text.trim();
  if (!cleanPrefix || !cleanText) return cleanText;
  if (cleanText.toLowerCase().startsWith(cleanPrefix.toLowerCase())) {
    return cleanText
      .slice(cleanPrefix.length)
      .replace(/^[\s,]+/u, '')
      .trim();
  }
  return cleanText;
}

function withPrefix(body: string, prefix?: string): string {
  const cleanPrefix = prefix?.trim();
  const cleanBody = body.trim();
  if (!cleanPrefix) return cleanBody;
  if (cleanBody.toLowerCase().startsWith(cleanPrefix.toLowerCase())) return cleanBody;
  return joinNonEmpty([cleanPrefix, cleanBody]);
}

function withSuffix(body: string, suffix?: string): string {
  const cleanSuffix = suffix?.trim();
  const cleanBody = body.trim();
  if (!cleanSuffix) return cleanBody;
  if (cleanBody.toLowerCase().endsWith(cleanSuffix.toLowerCase())) return cleanBody;
  return joinNonEmpty([cleanBody, cleanSuffix]);
}

export function compileComfyPromptBundle(input: ComfyPromptBundleInput): ComfyPromptBundle {
  const structured = input.prompt.structured;
  const prose = collectStructuredProse(structured);
  const tagOnlyBody = stripProseFromCompiledBody(input.prompt.prompt, structured);

  const animaTagSource = withSuffix(
    withPrefix(tagOnlyBody, input.fixedPositivePrefix),
    input.fixedPositiveSuffix
  );
  const animaTags = compileAnimaText(animaTagSource, { preserveBlankLineGroups: true });
  const animaProse = prose ? escapeUnescapedParens(prose.replace(/\s+/gu, ' ').trim()) : '';
  const promptAnima = joinNonEmpty([animaTags, animaProse], '\n\n');
  const negativeAnima = compileAnimaText(
    withPrefix(input.prompt.negativePrompt, input.fixedNegative),
    { preserveBlankLineGroups: false }
  );

  const ilxlBodyCore = input.ilxlPositivePrefix?.trim()
    ? stripLeadingSegment(tagOnlyBody, input.fixedPositivePrefix)
    : tagOnlyBody;
  const ilxlPrefix = input.ilxlPositivePrefix?.trim() || input.fixedPositivePrefix?.trim() || '';
  const promptIlxl = compileIlxlText(
    withSuffix(withPrefix(ilxlBodyCore, ilxlPrefix), input.fixedPositiveSuffix)
  );
  const ilxlNegCore = input.ilxlNegative?.trim()
    ? stripLeadingSegment(input.prompt.negativePrompt, input.fixedNegative)
    : input.prompt.negativePrompt;
  const ilxlNegBase = input.ilxlNegative?.trim() || input.fixedNegative?.trim() || '';
  const negativeIlxl = compileIlxlText(withPrefix(ilxlNegCore, ilxlNegBase));

  const naturalPrompt = prose
    ? joinNonEmpty([prose, compileNaturalText(tagOnlyBody)], '\n\n')
    : compileNaturalText(input.prompt.prompt);
  const naturalNegative = compileNaturalText(
    withPrefix(input.prompt.negativePrompt, input.fixedNegative)
  );

  const rawPrompt = withSuffix(
    withPrefix(input.prompt.prompt, input.fixedPositivePrefix),
    input.fixedPositiveSuffix
  );
  const rawNegative = withPrefix(input.prompt.negativePrompt, input.fixedNegative);

  let primaryPrompt: string;
  let primaryNegative: string;
  switch (input.codec) {
    case 'anima':
    case 'anima-ilxl':
      primaryPrompt = promptAnima || rawPrompt;
      primaryNegative = negativeAnima;
      break;
    case 'ilxl':
      primaryPrompt = promptIlxl || rawPrompt;
      primaryNegative = negativeIlxl;
      break;
    case 'natural':
      primaryPrompt = naturalPrompt || rawPrompt;
      primaryNegative = naturalNegative;
      break;
    case 'raw':
      primaryPrompt = rawPrompt;
      primaryNegative = rawNegative;
      break;
  }

  return {
    prompt: primaryPrompt,
    negativePrompt: primaryNegative,
    promptAnima: promptAnima || rawPrompt,
    promptIlxl: promptIlxl || rawPrompt,
    negativeIlxl,
    tags: input.codec === 'ilxl' ? promptIlxl : animaTags || rawPrompt,
    natural: prose || naturalPrompt || rawPrompt,
  };
}
