import type { IllustrationPrompt } from './illustration.js';
import { isIllustrationAspectSizeId } from './illustration-compiler.js';
import {
  decodePartialJsonString,
  scanPartialJsonArray,
  scanPartialJsonObject,
  trimPartialTagPrompt,
} from './illustration-json.js';
import {
  parseIllustrationPlan,
  parseIllustrationPromptFields,
  parseIllustrationSkipReason,
  parseNovelAICharacters,
  parseNovelAIReferences,
  type IllustrationPlan,
} from './illustration-prompts.js';
import { novelAIMaxCharacters, type NovelAICharacterPrompt } from './novelai-settings.js';
import type { Json, ProviderRequest } from './transport.js';

export type PartialIllustrationPromptResult =
  | { kind: 'skip'; reason: string }
  | { kind: 'usable'; prompt: IllustrationPrompt; captionFallback: boolean }
  | { kind: 'partial'; partialPrompt: Record<string, Json>; substantive: boolean }
  | { kind: 'none' };

function validPartialCharacters(items: unknown[], novelaiModel?: string): NovelAICharacterPrompt[] {
  const maxChars = novelAIMaxCharacters(novelaiModel);
  const recovered: NovelAICharacterPrompt[] = [];
  for (const item of items) {
    if (recovered.length >= maxChars) break;
    try {
      const parsed = parseNovelAICharacters([item], maxChars);
      if (parsed?.[0]) recovered.push(parsed[0]);
    } catch {}
  }
  return recovered;
}

function cleanPartialCaption(raw: string, fallback?: string): string {
  const decoded = decodePartialJsonString(raw).replace(/\s+/gu, ' ').trim();
  const base = decoded.length >= 4 ? decoded : (fallback ?? '').trim();
  return Array.from(base).slice(0, 300).join('');
}

function expectedNovelAICharacterCount(basePrompt: string): number {
  if (/\b(?:no humans|scenery|landscape)\b/iu.test(basePrompt)) return 0;
  let total = 0;
  for (const match of basePrompt.matchAll(/\b(\d+)\+?(?:girls?|boys?|others?)\b/giu)) {
    total += Number(match[1]);
  }
  if (total > 0) return total;
  if (/\b(?:multiple girls|multiple boys)\b/iu.test(basePrompt)) return 2;
  return 0;
}

function mergePartialCharacters(
  existing: unknown,
  incoming: unknown,
  novelaiModel?: string
): NovelAICharacterPrompt[] | undefined {
  const prev = Array.isArray(existing) ? validPartialCharacters(existing, novelaiModel) : [];
  const next = Array.isArray(incoming) ? validPartialCharacters(incoming, novelaiModel) : [];
  if (!prev.length && !next.length) return undefined;
  const max = novelAIMaxCharacters(novelaiModel);
  const merged = [...prev];
  for (const entry of next) {
    const key = entry.name?.trim().toLowerCase();
    const index = key
      ? merged.findIndex((item) => item.name?.trim().toLowerCase() === key)
      : merged.findIndex((item) => item.prompt === entry.prompt);
    if (index >= 0) merged[index] = entry;
    else if (merged.length < max) merged.push(entry);
  }
  return merged.length ? merged : undefined;
}

export function parsePartialIllustrationPrompt(
  text: string,
  allowSkip: boolean,
  options: {
    preservePrompt?: boolean;
    novelai?: boolean;
    novelaiModel?: string;
    fallbackCaption?: string;
    omitTruncatedText?: boolean;
    basePartial?: Record<string, Json>;
  } = {}
): PartialIllustrationPromptResult {
  if (!text.trim()) return { kind: 'none' };
  const preservePrompt = options.preservePrompt ?? false;
  const novelai = options.novelai ?? false;
  const omitTruncatedText = options.omitTruncatedText === true;
  const basePartial = options.basePartial;
  if (!basePartial) {
    try {
      const full = parseIllustrationPlan(text, allowSkip, options);
      return full.kind === 'skip'
        ? full
        : { kind: 'usable', prompt: full.prompt, captionFallback: false };
    } catch {}
  }

  const scanned = scanPartialJsonObject(text);
  const { fields, truncated } = scanned;
  if (allowSkip && (fields.decision === 'skip' || fields.skip === true)) {
    return {
      kind: 'skip',
      reason: parseIllustrationSkipReason(fields.reason),
    };
  }

  const usesBasePrompt =
    !preservePrompt &&
    (fields.basePrompt !== undefined ||
      basePartial?.basePrompt !== undefined ||
      truncated?.key === 'basePrompt');
  const mainKey = usesBasePrompt ? 'basePrompt' : 'prompt';
  const mainValue =
    typeof fields[mainKey] === 'string'
      ? (fields[mainKey] as string)
      : typeof basePartial?.[mainKey] === 'string'
        ? (basePartial[mainKey] as string)
        : undefined;
  const hasMain = typeof mainValue === 'string' && mainValue.trim().length > 0;
  const negValue =
    typeof fields.negativePrompt === 'string'
      ? fields.negativePrompt
      : typeof basePartial?.negativePrompt === 'string'
        ? basePartial.negativePrompt
        : undefined;
  const aspectValue = isIllustrationAspectSizeId(fields.aspect)
    ? fields.aspect
    : isIllustrationAspectSizeId(basePartial?.aspect)
      ? basePartial.aspect
      : undefined;

  let completedCharacters: NovelAICharacterPrompt[] | undefined =
    novelai && Array.isArray(basePartial?.characters)
      ? validPartialCharacters(basePartial.characters, options.novelaiModel)
      : undefined;
  if (completedCharacters && !completedCharacters.length) completedCharacters = undefined;
  let incompleteCharacter: Record<string, Json> | undefined;
  if (novelai) {
    if (Array.isArray(fields.characters)) {
      completedCharacters = mergePartialCharacters(
        completedCharacters,
        fields.characters,
        options.novelaiModel
      );
    } else if (truncated?.key === 'characters') {
      const arr = scanPartialJsonArray(truncated.raw);
      const recovered = validPartialCharacters(arr.items, options.novelaiModel);
      if (recovered.length) {
        completedCharacters = mergePartialCharacters(
          completedCharacters,
          recovered,
          options.novelaiModel
        );
      }
      if (arr.truncatedRaw?.trimStart().startsWith('{')) {
        const charScan = scanPartialJsonObject(arr.truncatedRaw);
        const charName =
          typeof charScan.fields.name === 'string' && charScan.fields.name.trim()
            ? charScan.fields.name.trim()
            : undefined;
        const charPromptComplete =
          typeof charScan.fields.prompt === 'string' &&
          charScan.fields.prompt.trim().length > 0 &&
          charScan.truncated?.key !== 'prompt';
        if (charPromptComplete) {
          const promoted = validPartialCharacters(
            [
              {
                ...(charName ? { name: charName } : {}),
                prompt: charScan.fields.prompt,
                ...(typeof charScan.fields.negativePrompt === 'string'
                  ? { negativePrompt: charScan.fields.negativePrompt }
                  : {}),
                ...(charScan.fields.position !== undefined
                  ? { position: charScan.fields.position }
                  : {}),
              },
            ],
            options.novelaiModel
          );
          if (promoted.length) {
            completedCharacters = mergePartialCharacters(
              completedCharacters,
              promoted,
              options.novelaiModel
            );
          }
        } else {
          const promptPrefix = omitTruncatedText
            ? ''
            : typeof charScan.fields.prompt === 'string' && charScan.fields.prompt.trim()
              ? charScan.fields.prompt.trim()
              : charScan.truncated?.key === 'prompt'
                ? trimPartialTagPrompt(decodePartialJsonString(charScan.truncated.raw))
                : '';
          if (charName || promptPrefix) {
            incompleteCharacter = {
              ...(charName ? { name: charName } : {}),
              ...(promptPrefix ? { promptPrefix } : {}),
            };
          }
        }
      }
    }
  }

  const truncatedKey = truncated?.key;
  const expectedCharCount = hasMain ? expectedNovelAICharacterCount(mainValue!) : 0;
  const novelaiCharactersSettled =
    !novelai ||
    (truncatedKey !== 'characters' &&
      (Array.isArray(fields.characters) ||
        fields.caption !== undefined ||
        truncatedKey === 'caption' ||
        fields.references !== undefined ||
        expectedCharCount === 0 ||
        (Boolean(completedCharacters?.length) &&
          completedCharacters!.length >= expectedCharCount))) ||
    (truncatedKey === 'characters' &&
      !incompleteCharacter &&
      Boolean(completedCharacters?.length) &&
      expectedCharCount > 0 &&
      completedCharacters!.length >= expectedCharCount);
  const directUsable =
    hasMain &&
    truncatedKey !== 'basePrompt' &&
    truncatedKey !== 'prompt' &&
    truncatedKey !== 'negativePrompt' &&
    (preservePrompt || negValue !== undefined) &&
    novelaiCharactersSettled;

  if (directUsable) {
    const completeCaption =
      typeof fields.caption === 'string' && fields.caption.trim()
        ? fields.caption.trim()
        : typeof basePartial?.caption === 'string' && basePartial.caption.trim()
          ? basePartial.caption.trim()
          : '';
    const caption =
      completeCaption ||
      (truncatedKey === 'caption'
        ? cleanPartialCaption(truncated!.raw, options.fallbackCaption)
        : Array.from((options.fallbackCaption ?? '').trim())
            .slice(0, 300)
            .join(''));
    const candidateCharacters = novelai
      ? (completedCharacters ?? (Array.isArray(fields.characters) ? fields.characters : undefined))
      : undefined;
    const candidateReferences = Array.isArray(fields.references)
      ? fields.references
      : Array.isArray(basePartial?.references)
        ? basePartial.references
        : undefined;
    const candidate: Record<string, unknown> = {
      ...(aspectValue ? { aspect: aspectValue } : {}),
      [mainKey]: mainValue,
      negativePrompt: negValue ?? '',
      ...(candidateCharacters?.length ? { characters: candidateCharacters } : {}),
      ...(candidateReferences ? { references: candidateReferences } : {}),
      caption,
    };
    try {
      const prompt = parseIllustrationPromptFields(candidate, {
        preservePrompt,
        novelai,
        novelaiModel: options.novelaiModel,
      });
      return { kind: 'usable', prompt, captionFallback: !completeCaption };
    } catch {}
  }

  const partialPrompt: Record<string, Json> = {};
  if (aspectValue) partialPrompt.aspect = aspectValue;
  if (hasMain) partialPrompt[mainKey] = mainValue!;
  else if (!omitTruncatedText && (truncatedKey === 'basePrompt' || truncatedKey === 'prompt')) {
    const prefix = trimPartialTagPrompt(decodePartialJsonString(truncated!.raw));
    if (prefix) partialPrompt[`${truncatedKey}Prefix`] = prefix;
  }
  if (negValue !== undefined) partialPrompt.negativePrompt = negValue;
  if (completedCharacters?.length) {
    partialPrompt.characters = completedCharacters.map((entry) => ({
      ...(entry.name ? { name: entry.name } : {}),
      prompt: entry.prompt,
      ...(entry.negativePrompt ? { negativePrompt: entry.negativePrompt } : {}),
      ...(entry.position ? { position: entry.position } : {}),
    })) as Json;
  }
  if (incompleteCharacter) partialPrompt.incompleteCharacter = incompleteCharacter;
  if (Array.isArray(fields.references)) {
    try {
      const refs = parseNovelAIReferences(
        fields.references,
        novelAIMaxCharacters(options.novelaiModel)
      );
      if (refs?.length) partialPrompt.references = refs;
    } catch {}
  }
  if (typeof fields.caption === 'string' && fields.caption.trim()) {
    partialPrompt.caption = fields.caption.trim();
  }
  const substantive = omitTruncatedText
    ? hasMain || Boolean(completedCharacters?.length)
    : Object.keys(partialPrompt).length > 0;
  return substantive ? { kind: 'partial', partialPrompt, substantive: true } : { kind: 'none' };
}

export function illustrationPromptContinuationRequest(
  original: ProviderRequest,
  partialPrompt: Record<string, Json>,
  options: { refused?: boolean; generation?: ProviderRequest['generation'] } = {}
): ProviderRequest {
  const source =
    original.input.source &&
    typeof original.input.source === 'object' &&
    !Array.isArray(original.input.source)
      ? (original.input.source as Record<string, Json>)
      : {};
  const task = [
    'Your previous illustration prompt JSON was interrupted mid-output. Already-completed fields are preserved in source.partialPrompt.',
    'Do NOT repeat basePrompt, prompt, negativePrompt, or already-completed entries in source.partialPrompt.characters—the server merges your JSON with source.partialPrompt automatically.',
    'Return ONE compact valid JSON object containing ONLY the missing or unfinished fields (such as remaining characters to append, negativePrompt if missing, and caption).',
    ...(options.refused
      ? [
          'Preserve the scene’s true mood, pose, framing, lighting, and visual chemistry while avoiding repetitive phrasing that may trigger an automated output interruption.',
        ]
      : []),
  ].join(' ');
  return {
    ...original,
    ...(options.generation ? { generation: options.generation } : {}),
    input: {
      ...original.input,
      task,
      source: {
        ...source,
        partialPrompt,
      },
    },
  };
}

export function parseContinuedIllustrationPlan(
  text: string,
  partialPrompt: Record<string, Json>,
  allowSkip: boolean,
  options: { preservePrompt?: boolean; novelai?: boolean; novelaiModel?: string } = {}
): IllustrationPlan {
  const scanned = scanPartialJsonObject(text);
  if (scanned.complete && Object.keys(scanned.fields).length) {
    if (allowSkip && (scanned.fields.decision === 'skip' || scanned.fields.skip === true)) {
      return {
        kind: 'skip',
        reason: parseIllustrationSkipReason(scanned.fields.reason),
      };
    }
    const mergedCharacters =
      options.novelai &&
      (partialPrompt.characters !== undefined || scanned.fields.characters !== undefined)
        ? mergePartialCharacters(
            partialPrompt.characters,
            scanned.fields.characters,
            options.novelaiModel
          )
        : undefined;
    const merged: Record<string, unknown> = {
      ...(partialPrompt.aspect !== undefined ? { aspect: partialPrompt.aspect } : {}),
      ...(partialPrompt.basePrompt !== undefined ? { basePrompt: partialPrompt.basePrompt } : {}),
      ...(partialPrompt.prompt !== undefined ? { prompt: partialPrompt.prompt } : {}),
      ...(partialPrompt.negativePrompt !== undefined
        ? { negativePrompt: partialPrompt.negativePrompt }
        : {}),
      ...(partialPrompt.references !== undefined ? { references: partialPrompt.references } : {}),
      ...(partialPrompt.caption !== undefined ? { caption: partialPrompt.caption } : {}),
      ...scanned.fields,
      ...(mergedCharacters ? { characters: mergedCharacters } : {}),
    };
    return parseIllustrationPlan(JSON.stringify(merged), allowSkip, options);
  }
  return parseIllustrationPlan(text, allowSkip, options);
}
