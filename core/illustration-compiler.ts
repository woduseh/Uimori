import type { NovelAICharacterPrompt } from './novelai-settings.js';
import type { IllustrationJobInput } from './illustration.js';

export const ILLUSTRATION_ASPECT_SIZES = [
  { id: 'portrait', label: '세로 832×1216', width: 832, height: 1216 },
  { id: 'landscape', label: '가로 1216×832', width: 1216, height: 832 },
  { id: 'tall', label: '준세로 896×1152', width: 896, height: 1152 },
  { id: 'wide', label: '준가로 1152×896', width: 1152, height: 896 },
  { id: 'square', label: '정사각 1024×1024', width: 1024, height: 1024 },
] as const;

export type IllustrationAspectSizeId = (typeof ILLUSTRATION_ASPECT_SIZES)[number]['id'];
export type IllustrationAspectMode = 'fixed' | 'auto';
export const DEFAULT_ALLOWED_ASPECTS: readonly IllustrationAspectSizeId[] = [
  'portrait',
  'landscape',
  'square',
];

const ASPECT_BY_ID = new Map<string, (typeof ILLUSTRATION_ASPECT_SIZES)[number]>(
  ILLUSTRATION_ASPECT_SIZES.map((entry) => [entry.id, entry])
);

export function isIllustrationAspectSizeId(value: unknown): value is IllustrationAspectSizeId {
  return typeof value === 'string' && ASPECT_BY_ID.has(value);
}

export function resolveIllustrationAspectSize(
  aspect: IllustrationAspectSizeId | undefined,
  aspectMode: IllustrationAspectMode | undefined,
  allowedAspects: readonly IllustrationAspectSizeId[] | undefined,
  fallback: { width: number; height: number }
): { width: number; height: number; aspect?: IllustrationAspectSizeId } {
  if (aspectMode !== 'auto' || !aspect) return fallback;
  const allowed = allowedAspects?.length ? allowedAspects : DEFAULT_ALLOWED_ASPECTS;
  if (!allowed.includes(aspect)) return fallback;
  const matched = ASPECT_BY_ID.get(aspect);
  return matched ? { width: matched.width, height: matched.height, aspect: matched.id } : fallback;
}

export const LEGACY_OUTFIT_PARTS = ['head', 'top', 'bottom', 'legs', 'feet'] as const;
export type LegacyOutfitPart = (typeof LEGACY_OUTFIT_PARTS)[number];
export type LegacyOutfitParts = Partial<Record<LegacyOutfitPart, string>>;

export type IllustrationCropRect = {
  x: number;
  y: number;
  w: number;
  h: number;
};

export function isValidIllustrationCropRect(value: unknown): value is IllustrationCropRect {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const r = value as Record<string, unknown>;
  if (Object.keys(r).some((k) => !['x', 'y', 'w', 'h'].includes(k))) return false;
  const x = r.x;
  const y = r.y;
  const w = r.w;
  const h = r.h;
  if (
    typeof x !== 'number' ||
    typeof y !== 'number' ||
    typeof w !== 'number' ||
    typeof h !== 'number' ||
    !Number.isFinite(x) ||
    !Number.isFinite(y) ||
    !Number.isFinite(w) ||
    !Number.isFinite(h)
  ) {
    return false;
  }
  return x >= 0 && y >= 0 && w > 0.01 && h > 0.01 && x + w <= 1.0001 && y + h <= 1.0001;
}

export function normalizeIllustrationCropRect(value: IllustrationCropRect): IllustrationCropRect {
  const round4 = (n: number) => Math.round(n * 10_000) / 10_000;
  const x = Math.max(0, Math.min(0.99, round4(value.x)));
  const y = Math.max(0, Math.min(0.99, round4(value.y)));
  const w = Math.max(0.01, Math.min(round4(1 - x), round4(value.w)));
  const h = Math.max(0.01, Math.min(round4(1 - y), round4(value.h)));
  return { x, y, w, h };
}

export const ILLUSTRATION_DIRECTING_MODES = ['standard', 'pov', 'ensemble', 'comic'] as const;
export type IllustrationDirectingMode = (typeof ILLUSTRATION_DIRECTING_MODES)[number];
type PromptSource = Pick<IllustrationJobInput, 'generator' | 'preset' | 'directingMode'>;

export function canReuseIllustrationPrompt(from: PromptSource, to: PromptSource): boolean {
  // Codex passes the draft verbatim by default, so changing the style or direction needs a new draft.
  if (from.generator === 'codex' || to.generator === 'codex') {
    return (
      from.generator === to.generator &&
      !!from.preset &&
      from.preset.id === to.preset?.id &&
      from.preset.revision === to.preset.revision &&
      (from.directingMode ?? 'standard') === (to.directingMode ?? 'standard')
    );
  }
  return (
    (from.generator === 'novelai' || from.generator === 'comfyui') &&
    (to.generator === 'novelai' || to.generator === 'comfyui')
  );
}
export function isIllustrationDirectingMode(value: unknown): value is IllustrationDirectingMode {
  return (
    typeof value === 'string' && (ILLUSTRATION_DIRECTING_MODES as readonly string[]).includes(value)
  );
}

export function outfitPartsSummary(parts?: LegacyOutfitParts | null): string {
  if (!parts || typeof parts !== 'object' || Array.isArray(parts)) return '';
  return LEGACY_OUTFIT_PARTS.map((part) =>
    typeof parts[part] === 'string' ? parts[part].trim() : ''
  )
    .filter(Boolean)
    .join(', ');
}

export function promoteLegacyOutfitPrompt(
  prompt: string,
  parts?: unknown,
  maxLength = 8_000
): string {
  const trimmedPrompt = prompt.trim();
  const summary =
    parts && typeof parts === 'object' && !Array.isArray(parts)
      ? outfitPartsSummary(parts as LegacyOutfitParts)
      : '';
  if (!summary) return trimmedPrompt;
  const merged = trimmedPrompt ? mergeOutfitTagChunks([trimmedPrompt, summary]) : summary;
  return merged.slice(0, maxLength).replace(/[\uD800-\uDBFF]$/u, '');
}

const EMPHASIS_NUMBER_END = /[-+]?(?:\d+(?:\.\d*)?|\.\d+)$/u;

function hasEmphasisBodyAfter(text: string, afterColon: number): boolean {
  let cursor = afterColon;
  while (cursor < text.length && /\s/u.test(text[cursor] ?? '')) cursor += 1;
  if (cursor >= text.length) return false;
  const ch = text[cursor]!;
  if (ch === ',' || ch === ')' || ch === ']' || ch === '}') return false;
  if (ch === ':' && text[cursor + 1] === ':') return false;
  return true;
}

function isOpeningEmphasis(text: string, index: number, depthZero: boolean): boolean {
  const prefix = text.slice(0, index);
  const match = EMPHASIS_NUMBER_END.exec(prefix);
  if (!match) return false;
  const start = index - match[0].length;
  if (start === 0 || (depthZero && /\s/u.test(text[start - 1] ?? ''))) return true;
  let cursor = start - 1;
  while (cursor >= 0 && /\s/u.test(text[cursor] ?? '')) cursor -= 1;
  if (cursor < 0) return true;
  const prev = text[cursor] ?? '';
  if (/[,|([{]/u.test(prev)) return true;
  return prev === ':' && text[cursor - 1] === ':' && hasEmphasisBodyAfter(text, index + 2);
}

function balancedParenIndices(input: string): Set<number> {
  const matched = new Set<number>();
  const stack: number[] = [];
  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!;
    if (ch === '\\' && i + 1 < input.length) {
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

export function fixNovelAIEmphasisSpacing(input: string): string {
  if (!input.includes('::')) return input;
  let out = '';
  let last = 0;
  let depth = 0;
  for (const match of input.matchAll(/\\[\s\S]|::/gu)) {
    if (match[0] !== '::') continue;
    const index = match.index;
    out += input.slice(last, index);
    if (isOpeningEmphasis(input, index, depth === 0)) {
      depth += 1;
    } else if (depth > 0) {
      if (EMPHASIS_NUMBER_END.test(out)) out += ' ';
      depth -= 1;
    }
    out += '::';
    last = index + 2;
  }
  out += input.slice(last);
  while (depth > 0) {
    if (EMPHASIS_NUMBER_END.test(out)) out += ' ';
    out += ' ::';
    depth -= 1;
  }
  return out;
}

export function splitPromptSegments(input: string): string[] {
  const segments: string[] = [];
  const parens = balancedParenIndices(input);
  let start = 0;
  let emphasisDepth = 0;
  let parenDepth = 0;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!;
    if (ch === '\\' && i + 1 < input.length) {
      i += 1;
      continue;
    }
    if (ch === ':' && input[i + 1] === ':') {
      if (isOpeningEmphasis(input, i, emphasisDepth === 0)) {
        emphasisDepth += 1;
      } else if (emphasisDepth > 0) {
        emphasisDepth -= 1;
      }
      i += 1;
      continue;
    }
    if (ch === '(' && parens.has(i)) {
      parenDepth += 1;
      continue;
    }
    if (ch === ')' && parens.has(i) && parenDepth > 0) {
      parenDepth -= 1;
      continue;
    }
    if (ch === ',' && emphasisDepth === 0 && parenDepth === 0) {
      const part = input.slice(start, i).trim();
      if (part) segments.push(part);
      start = i + 1;
    }
  }
  const tail = input.slice(start).trim();
  if (tail) segments.push(tail);
  return segments;
}

const EMPHASIS_TAG_WRAPPER = /^([-+]?(?:\d+(?:\.\d*)?|\.\d+))::\s*([\s\S]*?)\s*::$/u;

function normalizeTagBody(text: string): string {
  return text
    .trim()
    .replace(/_/gu, ' ')
    .replace(/\s*,\s*/gu, ', ')
    .replace(/\s+/gu, ' ')
    .toLocaleLowerCase('en-US');
}

function normalizeTagKey(segment: string): string {
  return normalizeTagBody(segment.trim().replace(EMPHASIS_TAG_WRAPPER, '$2'));
}

function parseEmphasisTag(segment: string): { weight: string | null; bodyKey: string } {
  const trimmed = segment.trim();
  const match = EMPHASIS_TAG_WRAPPER.exec(trimmed);
  const bodyKey = normalizeTagBody(match ? match[2]! : trimmed);
  const weight = match ? String(Number(match[1])) : null;
  return { weight, bodyKey };
}

function mergeOutfitTagChunks(chunks: readonly string[]): string {
  const segments: string[] = [];
  for (const chunk of chunks) {
    if (!chunk.trim()) continue;
    segments.push(...splitPromptSegments(chunk));
  }
  const indexByBody = new Map<string, { index: number; weight: string | null }>();
  const seenExact = new Set<string>();
  const result: string[] = [];
  for (const raw of segments) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const { weight, bodyKey } = parseEmphasisTag(trimmed);
    if (!bodyKey) continue;
    const exactKey = `${weight ?? ''}\0${bodyKey}`;
    if (seenExact.has(exactKey)) continue;
    const existing = indexByBody.get(bodyKey);
    if (!existing) {
      seenExact.add(exactKey);
      indexByBody.set(bodyKey, { index: result.length, weight });
      result.push(trimmed);
    } else if (existing.weight === null && weight !== null) {
      result[existing.index] = trimmed;
      existing.weight = weight;
      seenExact.add(exactKey);
    } else if (existing.weight !== null && weight === null) {
      seenExact.add(exactKey);
    } else {
      seenExact.add(exactKey);
      result.push(trimmed);
    }
  }
  return result.join(', ');
}

export function dedupeTagSegments(segments: readonly string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of segments) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const key = normalizeTagKey(trimmed);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    result.push(trimmed);
  }
  return result;
}

export function joinTagList(
  chunks: readonly (string | undefined)[],
  novelaiSpacing = false
): string {
  const segments: string[] = [];
  for (const chunk of chunks) {
    if (!chunk?.trim()) continue;
    segments.push(...splitPromptSegments(chunk));
  }
  const joined = dedupeTagSegments(segments).join(', ');
  return novelaiSpacing ? fixNovelAIEmphasisSpacing(joined) : joined;
}

function extractNovelAITextTail(input: string): { coreBody: string; textTail: string } | null {
  if (!/text:/iu.test(input)) return null;
  const lineMatch = /(?:^|\r?\n)[ \t]*(text:[ \t]*\S[\s\S]*)$/iu.exec(input);
  if (lineMatch) {
    return {
      coreBody: input.slice(0, lineMatch.index).trim(),
      textTail: lineMatch[1]!.replace(/^text:\s*/iu, 'Text: ').trim(),
    };
  }
  const inlineMatch = /(?:,\s*|[.!?]\s+)(text:\s*\S[\s\S]*)$/iu.exec(input);
  if (inlineMatch) {
    return {
      coreBody: input.slice(0, inlineMatch.index).trim(),
      textTail: inlineMatch[1]!.replace(/^text:\s*/iu, 'Text: ').trim(),
    };
  }
  return null;
}

export function composeFixedPrompt(options: {
  prefix?: string;
  body: string;
  suffix?: string;
  novelaiSpacing?: boolean;
}): string {
  const prefix = options.prefix?.trim() ?? '';
  const rawBody = options.body.trim();
  const suffix = options.suffix?.trim() ?? '';
  const spacing = options.novelaiSpacing ?? false;
  const extractedText = spacing ? extractNovelAITextTail(rawBody) : null;
  const body = extractedText ? extractedText.coreBody : rawBody;
  const withTextTail = (composed: string): string =>
    extractedText
      ? composed
        ? `${composed}\n${extractedText.textTail}`
        : extractedText.textTail
      : composed;

  if (!prefix && !suffix) {
    if (!body) return withTextTail('');
    return withTextTail(spacing ? fixNovelAIEmphasisSpacing(body) : body);
  }
  if (!body) return withTextTail(joinTagList([prefix, suffix], spacing));

  let tagPart = body;
  let prosePart = '';
  const newlineIndex = body.search(/\r?\n/u);
  if (newlineIndex >= 0) {
    tagPart = body.slice(0, newlineIndex).trim();
    prosePart = body.slice(newlineIndex).trim();
  } else {
    const sentenceBoundary = /\.\s+(?=[A-Z])/u.exec(body);
    if (sentenceBoundary && body.slice(0, sentenceBoundary.index).includes(',')) {
      tagPart = body.slice(0, sentenceBoundary.index).trim();
      prosePart = body.slice(sentenceBoundary.index + 1).trim();
    }
  }

  const pureSentence = !prosePart && /[.!?]$/u.test(tagPart) && !tagPart.includes(',');
  if (pureSentence) {
    const fixed = joinTagList([prefix, suffix], spacing);
    const cleanSentence = spacing ? fixNovelAIEmphasisSpacing(tagPart) : tagPart;
    return withTextTail(fixed ? `${fixed}\n${cleanSentence}` : cleanSentence);
  }

  const cleanTagPart = tagPart.replace(/\.+$/u, '').trim();
  const combinedTags = joinTagList([prefix, cleanTagPart, suffix], spacing);
  const finalProse = prosePart && spacing ? fixNovelAIEmphasisSpacing(prosePart) : prosePart;
  if (!finalProse) return withTextTail(combinedTags);
  return withTextTail(combinedTags ? `${combinedTags}\n${finalProse}` : finalProse);
}

export type CompileIllustrationOptions = {
  mode: 'novelai' | 'comfyui';
  fixedPositivePrefix?: string;
  fixedPositiveSuffix?: string;
  fixedNegative?: string;
  aspectMode?: IllustrationAspectMode;
  allowedAspects?: readonly IllustrationAspectSizeId[];
  directingMode?: IllustrationDirectingMode;
  novelaiMediumEffort?: boolean;
};

export function extractContinuitySummary(
  promptText: string,
  caption: string,
  characters?: readonly NovelAICharacterPrompt[]
): string {
  const parts: string[] = [];
  if (caption.trim()) parts.push(caption.trim());
  const sceneSummary = promptText.replace(/\s+/gu, ' ').trim().slice(0, 800);
  if (sceneSummary) parts.push(sceneSummary);
  if (characters?.length) {
    const charNotes = characters
      .slice(0, 12)
      .map((character) => {
        const label = character.name?.trim();
        const detail = character.prompt.replace(/\s+/gu, ' ').trim().slice(0, 300);
        return label ? `${label}: ${detail}` : detail;
      })
      .filter(Boolean)
      .join('; ');
    if (charNotes) parts.push(charNotes);
  }
  return parts.join(' — ').slice(0, 2_400);
}

export function selectNovelAIReferences<
  T extends { ref: string; role: 'character' | 'style' | 'outfit' },
>(
  available: readonly T[],
  options: {
    policy?: 'ai' | 'prompt' | 'female' | 'male' | 'persona';
    aiSelectedIndices?: readonly number[];
    characters?: readonly { name?: string; prompt?: string }[];
    characterProfiles?: readonly {
      name: string;
      gender?: 'girl' | 'boy' | 'other';
      referenceRef?: string;
    }[];
    personaName?: string;
  }
): T[] {
  const policy = options.policy ?? 'ai';
  const aiPicked: T[] = [];
  const seenAi = new Set<string>();
  for (const number of options.aiSelectedIndices ?? []) {
    const entry = available[number - 1];
    if (!entry) continue;
    const key = `${entry.role}:${entry.ref}`;
    if (seenAi.has(key)) continue;
    seenAi.add(key);
    aiPicked.push(entry);
  }
  if (policy === 'ai') return aiPicked;

  const nonCharacter = aiPicked.filter((entry) => entry.role !== 'character');
  const charRefMap = new Map(
    available.filter((entry) => entry.role === 'character').map((entry) => [entry.ref, entry])
  );
  const profiles = options.characterProfiles ?? [];
  type Candidate = { ref: T; name: string; gender?: 'girl' | 'boy' | 'other' };
  const candidates: Candidate[] = [];
  const seenCharRefs = new Set<string>();
  for (const character of options.characters ?? []) {
    const charName = character.name?.trim().toLowerCase() ?? '';
    const charPrompt = character.prompt?.toLowerCase() ?? '';
    const matchedProfile = profiles.find((profile) => {
      if (!profile.referenceRef || !charRefMap.has(profile.referenceRef)) return false;
      const pName = profile.name.trim().toLowerCase();
      if (!pName) return false;
      return (charName && pName === charName) || (pName.length >= 2 && charPrompt.includes(pName));
    });
    if (!matchedProfile?.referenceRef || seenCharRefs.has(matchedProfile.referenceRef)) continue;
    const refEntry = charRefMap.get(matchedProfile.referenceRef);
    if (!refEntry) continue;
    seenCharRefs.add(matchedProfile.referenceRef);
    const inferredGender: 'girl' | 'boy' | 'other' | undefined =
      matchedProfile.gender ??
      (/^\s*girl\b/iu.test(charPrompt)
        ? 'girl'
        : /^\s*boy\b/iu.test(charPrompt)
          ? 'boy'
          : undefined);
    candidates.push({ ref: refEntry, name: matchedProfile.name, gender: inferredGender });
  }

  let chosenChar: T | undefined;
  if (candidates.length) {
    if (policy === 'female') {
      chosenChar = (candidates.find((c) => c.gender === 'girl') ?? candidates[0])!.ref;
    } else if (policy === 'male') {
      chosenChar = (candidates.find((c) => c.gender === 'boy') ?? candidates[0])!.ref;
    } else if (policy === 'persona') {
      const target = options.personaName?.trim().toLowerCase() ?? '';
      chosenChar = ((target
        ? candidates.find((c) => c.name.trim().toLowerCase() === target)
        : undefined) ?? candidates[0])!.ref;
    } else {
      chosenChar = candidates[0]!.ref;
    }
  } else {
    chosenChar = aiPicked.find((entry) => entry.role === 'character');
  }

  const result: T[] = [];
  const added = new Set<string>();
  for (const item of [...(chosenChar ? [chosenChar] : []), ...nonCharacter]) {
    const key = `${item.role}:${item.ref}`;
    if (added.has(key)) continue;
    added.add(key);
    result.push(item);
  }
  return result;
}
