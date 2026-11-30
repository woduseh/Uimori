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

function balancedParenIndices(text: string): Set<number> {
  const matched = new Set<number>();
  const stack: number[] = [];
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === '\\' && i + 1 < text.length) {
      i += 1;
      continue;
    }
    if (ch === '(') {
      stack.push(i);
    } else if (ch === ')' && stack.length) {
      const open = stack.pop()!;
      matched.add(open);
      matched.add(i);
    }
  }
  return matched;
}

function splitTopLevelCommas(text: string): string[] {
  const parts: string[] = [];
  const parens = balancedParenIndices(text);
  let start = 0;
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === '\\' && i + 1 < text.length) {
      i += 1;
      continue;
    }
    if (ch === '(' && parens.has(i)) {
      depth += 1;
      continue;
    }
    if (ch === ')' && parens.has(i) && depth > 0) {
      depth -= 1;
      continue;
    }
    if (ch === ',' && depth === 0) {
      const part = text.slice(start, i).trim();
      if (part) parts.push(part);
      start = i + 1;
    }
  }
  const tail = text.slice(start).trim();
  if (tail) parts.push(tail);
  return parts;
}

function parseComfyWeightSegment(segment: string): { inner: string; weight: number } | null {
  const trimmed = segment.trim();
  if (!trimmed.startsWith('(') || !trimmed.endsWith(')')) return null;
  let depth = 0;
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i]!;
    if (ch === '\\' && i + 1 < trimmed.length) {
      i += 1;
      continue;
    }
    if (ch === '(') {
      depth += 1;
    } else if (ch === ')') {
      depth -= 1;
      if (depth === 0 && i !== trimmed.length - 1) return null;
    }
  }
  if (depth !== 0) return null;
  const body = trimmed.slice(1, -1);
  const match = /:([+-]?(?:\d+(?:\.\d+)?|\.\d+))\s*$/u.exec(body);
  if (!match) return null;
  const weight = Number(match[1]);
  const inner = body.slice(0, match.index).trim();
  if (!inner || !Number.isFinite(weight)) return null;
  return { inner, weight };
}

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
  const weighted = parseComfyWeightSegment(tag);
  const core = weighted ? weighted.inner : tag;
  const lowered = core
    .trim()
    .replace(/^[-+]?(?:\d+(?:\.\d*)?|\.\d+)::\s*([\s\S]*?)\s*::$/u, '$1')
    .replace(/\\([()])/gu, '$1')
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

function formatSingleAnimaTag(raw: string): string {
  const converted = raw.replace(ARTIST_TAG_PATTERN, (_full, lead: string, artist: string) => {
    const name = artist.trim().replaceAll('_', ' ');
    return name ? `${lead}@${name}` : '';
  });
  const unwrapped = stripInteractionPrefix(converted);
  if (!unwrapped) return '';
  const spaced = replaceUnderscoresInTag(unwrapped).replace(/\s+/gu, ' ').trim();
  if (!spaced) return '';
  return escapeUnescapedParens(spaced);
}

function formatAnimaTagChunk(chunk: string): string {
  const tags: string[] = [];
  const seen = new Set<string>();
  for (const raw of splitTopLevelCommas(chunk)) {
    const weighted = parseComfyWeightSegment(raw);
    let formatted: string;
    if (weighted) {
      if (weighted.weight <= 0) continue;
      const innerTags = splitTopLevelCommas(weighted.inner)
        .map(formatSingleAnimaTag)
        .filter(Boolean);
      if (!innerTags.length) continue;
      const roundedWeight = Math.round(weighted.weight * 100) / 100;
      formatted =
        Math.abs(roundedWeight - 1) < 0.01
          ? innerTags.join(', ')
          : `(${innerTags.join(', ')}:${roundedWeight})`;
    } else {
      formatted = formatSingleAnimaTag(raw);
      if (!formatted) continue;
    }
    const key = normalizeTagKey(formatted);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    tags.push(formatted);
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

function formatSingleIlxlTag(raw: string): string {
  const cleaned = stripInteractionPrefix(raw).replace(/\s+/gu, ' ').trim();
  if (!cleaned || looksLikeProseSegment(cleaned)) return '';
  const normalized = AT_ARTIST_PATTERN.test(cleaned)
    ? `artist:${cleaned.slice(1).trim()}`
    : cleaned;
  return escapeUnescapedParens(normalized);
}

export function compileIlxlText(text: string): string {
  if (!text.trim()) return '';
  const unwrapped = unwrapNovelAIBrackets(renderIlxlNodes(parseNovelAIEmphasisTree(text)));
  const flat = unwrapped.replace(/\r?\n+/gu, ', ');
  const tags: string[] = [];
  const seen = new Set<string>();
  for (const raw of splitTopLevelCommas(flat)) {
    const cleaned = raw.replace(/\s+/gu, ' ').trim();
    if (!cleaned || looksLikeProseSegment(cleaned)) continue;
    const weighted = parseComfyWeightSegment(cleaned);
    let formatted: string;
    if (weighted) {
      if (weighted.weight <= 0) continue;
      const innerTags = splitTopLevelCommas(weighted.inner)
        .map(formatSingleIlxlTag)
        .filter(Boolean);
      if (!innerTags.length) continue;
      const weight = Math.round(Math.min(1.3, Math.max(0.5, weighted.weight)) * 100) / 100;
      formatted =
        Math.abs(weight - 1) < 0.01 ? innerTags.join(', ') : `(${innerTags.join(', ')}:${weight})`;
    } else {
      formatted = formatSingleIlxlTag(cleaned);
      if (!formatted) continue;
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
  prompt: Pick<
    IllustrationPrompt,
    'prompt' | 'negativePrompt' | 'rawNegativePrompt' | 'structured'
  >;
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

function tagKeySet(text?: string): Set<string> {
  const keys = new Set<string>();
  if (!text?.trim()) return keys;
  for (const segment of splitTopLevelCommas(text.replace(/\r?\n+/gu, ', '))) {
    const key = normalizeTagKey(segment);
    if (key) keys.add(key);
  }
  return keys;
}

function stripAffixTags(text: string, prefix?: string, suffix?: string): string {
  const segments = splitTopLevelCommas(text);
  if (!segments.length) return '';
  const prefixKeys = tagKeySet(prefix);
  const suffixKeys = tagKeySet(suffix);
  let start = 0;
  while (start < segments.length && prefixKeys.has(normalizeTagKey(segments[start]!))) {
    start += 1;
  }
  let end = segments.length;
  while (end > start && suffixKeys.has(normalizeTagKey(segments[end - 1]!))) {
    end -= 1;
  }
  return segments.slice(start, end).join(', ');
}

function splitParagraphs(text: string): string[] {
  return text
    .split(/\r?\n(?:[^\S\r\n]*\r?\n)+/u)
    .map((part) => part.trim())
    .filter(Boolean);
}

function assembleParagraphsWithAffixes(
  body: string,
  options: {
    stripPrefix?: string;
    stripSuffix?: string;
    prefix?: string;
    suffix?: string;
  }
): string {
  const paragraphs = splitParagraphs(body);
  if (!paragraphs.length) {
    return joinNonEmpty([options.prefix, options.suffix]);
  }
  const [first, ...rest] = paragraphs;
  const coreFirst = stripAffixTags(first!, options.stripPrefix, options.stripSuffix);
  const rebuiltFirst = joinNonEmpty([options.prefix, coreFirst, options.suffix]);
  const cleanedRest = options.stripSuffix
    ? rest.map((paragraph, index) =>
        index === rest.length - 1
          ? stripAffixTags(paragraph, undefined, options.stripSuffix)
          : paragraph
      )
    : rest;
  return [rebuiltFirst, ...cleanedRest].filter(Boolean).join('\n\n');
}

export function compileComfyPromptBundle(input: ComfyPromptBundleInput): ComfyPromptBundle {
  const structured = input.prompt.structured;
  const prose = collectStructuredProse(structured);
  const tagOnlyBody = stripProseFromCompiledBody(input.prompt.prompt, structured);

  const animaTagSource = assembleParagraphsWithAffixes(tagOnlyBody, {
    stripPrefix: input.fixedPositivePrefix,
    stripSuffix: input.fixedPositiveSuffix,
    prefix: input.fixedPositivePrefix,
    suffix: input.fixedPositiveSuffix,
  });
  const animaTags = compileAnimaText(animaTagSource, { preserveBlankLineGroups: true });
  const animaProse = prose ? escapeUnescapedParens(prose.replace(/\s+/gu, ' ').trim()) : '';
  const promptAnima = joinNonEmpty([animaTags, animaProse], '\n\n');

  const dynamicNegative =
    input.prompt.rawNegativePrompt !== undefined
      ? input.prompt.rawNegativePrompt
      : stripAffixTags(input.prompt.negativePrompt, input.fixedNegative);

  const negativeAnima = compileAnimaText(joinNonEmpty([input.fixedNegative, dynamicNegative]), {
    preserveBlankLineGroups: false,
  });

  const ilxlPrefix = input.ilxlPositivePrefix?.trim() || input.fixedPositivePrefix?.trim() || '';
  const ilxlTagSource = assembleParagraphsWithAffixes(tagOnlyBody, {
    stripPrefix: input.fixedPositivePrefix,
    stripSuffix: input.fixedPositiveSuffix,
    prefix: ilxlPrefix,
    suffix: input.fixedPositiveSuffix,
  });
  const promptIlxl = compileIlxlText(ilxlTagSource);

  const ilxlNegBase = input.ilxlNegative?.trim() || input.fixedNegative?.trim() || '';
  const negativeIlxl = compileIlxlText(joinNonEmpty([ilxlNegBase, dynamicNegative]));

  const naturalTagSource = assembleParagraphsWithAffixes(tagOnlyBody, {
    stripPrefix: input.fixedPositivePrefix,
    stripSuffix: input.fixedPositiveSuffix,
    prefix: input.fixedPositivePrefix,
    suffix: input.fixedPositiveSuffix,
  });
  const naturalPrompt = prose
    ? joinNonEmpty([prose, compileNaturalText(naturalTagSource)], '\n\n')
    : compileNaturalText(naturalTagSource);
  const naturalNegative = compileNaturalText(joinNonEmpty([input.fixedNegative, dynamicNegative]));

  const rawPrompt = assembleParagraphsWithAffixes(input.prompt.prompt, {
    stripPrefix: input.fixedPositivePrefix,
    stripSuffix: input.fixedPositiveSuffix,
    prefix: input.fixedPositivePrefix,
    suffix: input.fixedPositiveSuffix,
  });
  const rawNegative = joinNonEmpty([input.fixedNegative, dynamicNegative]);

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
