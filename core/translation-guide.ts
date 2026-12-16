import { ValidationError } from './validation-error.js';

export type TranslationGuideSourceRole = 'bot' | 'persona' | 'module';
export type TranslationGuideSource = {
  role: TranslationGuideSourceRole;
  id: string;
  title: string;
  revision: number;
};
export type TranslationGuideEntry = TranslationGuideSource & {
  guide: TranslationGuide;
};
export type TranslationGuideTerm = { source: string; target: string; note?: string };
export type TranslationGuide = {
  instructions: string;
  terms: TranslationGuideTerm[];
};
export type BotTranslationGuide = TranslationGuide & {
  botId: string;
  botTitle: string;
  botRevision: number;
  sources?: TranslationGuideSource[];
};
export const TRANSLATION_GUIDE_LIMITS = {
  instructions: 20_000,
  terms: 500,
  term: 300,
  note: 2_000,
} as const;
export const TRANSLATION_GUIDE_POLICY =
  'Apply the supplied Translation Guide (context.translationGuide, merged from the active bot, persona, and modules—covering speech registers, address forms, and conditional term spellings) naturally in Korean: honor role-scoped sections ([봇: ...], [페르소나: ...], [모듈: ...]) and disambiguate duplicate source terms by their note context while respecting deliberate shifts in the source.';

const ROLE_ORDER: Record<TranslationGuideSourceRole, number> = {
  bot: 0,
  persona: 1,
  module: 2,
};
const ROLE_LABELS: Record<TranslationGuideSourceRole, string> = {
  bot: '봇',
  persona: '페르소나',
  module: '모듈',
};

function truncateUtf16(text: string, maxChars: number): string {
  if (maxChars <= 0) return '';
  if (text.length <= maxChars) return text;
  let end = maxChars;
  const code = text.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  return text.slice(0, end);
}

function truncateInstructionBody(body: string, maxChars: number): string {
  if (body.length <= maxChars) return body;
  const cut = truncateUtf16(body, maxChars);
  const lastBreak = cut.lastIndexOf('\n');
  if (lastBreak >= Math.floor(maxChars * 0.8)) {
    const trimmed = cut.slice(0, lastBreak).trimEnd();
    if (trimmed.length > 0) return trimmed;
  }
  return cut.trimEnd();
}

function allocateFairBudgets(sizes: readonly number[], limit: number): number[] {
  const result = sizes.map(() => 0);
  let remainingBudget = Math.max(0, limit);
  let remainingIndices = sizes.map((_, index) => index);
  while (remainingIndices.length > 0 && remainingBudget > 0) {
    const share = Math.floor(remainingBudget / remainingIndices.length);
    if (share === 0) {
      for (let i = 0; i < remainingBudget && i < remainingIndices.length; i++) {
        const idx = remainingIndices[i]!;
        if (sizes[idx]! > result[idx]!) result[idx]! += 1;
      }
      break;
    }
    const nextRemaining: number[] = [];
    let consumed = 0;
    let anyFit = false;
    for (const idx of remainingIndices) {
      const needed = sizes[idx]! - result[idx]!;
      if (needed <= share) {
        result[idx] = sizes[idx]!;
        consumed += needed;
        anyFit = true;
      } else {
        nextRemaining.push(idx);
      }
    }
    remainingBudget -= consumed;
    if (!anyFit) {
      const extra = remainingBudget - share * nextRemaining.length;
      for (let i = 0; i < nextRemaining.length; i++) {
        const idx = nextRemaining[i]!;
        result[idx]! += share + (i < extra ? 1 : 0);
      }
      break;
    }
    remainingIndices = nextRemaining;
  }
  return result;
}

function sourceLabel(source: Pick<TranslationGuideSource, 'role' | 'title'>): string {
  return `${ROLE_LABELS[source.role]}: ${source.title}`;
}

export function normalizeTranslationTermKey(value: string): string {
  return value
    .normalize('NFKC')
    .replace(/[‘’`´]/gu, "'")
    .replace(/[“”]/gu, '"')
    .trim()
    .replace(/\s+/gu, ' ')
    .toLowerCase()
    .replace(/[\u00c0-\u024f\u1e00-\u1eff]/gu, (char) =>
      char.normalize('NFD').replace(/[\u0300-\u036f]/gu, '')
    );
}

const inlineGuideText = (value: string) => value.trim().replace(/\s*\r?\n\s*/gu, ' ');

export function formatTranslationGuideForPrompt(guide: BotTranslationGuide): string {
  const sources = guide.sources?.length
    ? guide.sources.map(sourceLabel)
    : guide.botTitle
      ? [`${ROLE_LABELS.bot}: ${guide.botTitle}`]
      : [];
  const lines: string[] = ['## Translation Guide'];
  if (sources.length) lines.push(`Sources: ${sources.join(', ')}`);
  const instructions = guide.instructions.trim();
  if (instructions) lines.push('', '### Instructions', instructions);
  if (guide.terms.length) {
    lines.push('', '### Terms');
    for (const term of guide.terms) {
      const note = term.note ? inlineGuideText(term.note) : '';
      lines.push(
        `- ${inlineGuideText(term.source)} → ${inlineGuideText(term.target)}${note ? ` (${note})` : ''}`
      );
    }
  }
  return lines.join('\n');
}

export function resolveContentTranslationGuide(input: {
  projectedEntityGuide: TranslationGuide;
  explicitContentGuide: TranslationGuide;
}): TranslationGuide {
  const explicit = validateTranslationGuide(input.explicitContentGuide);
  const projected = validateTranslationGuide(input.projectedEntityGuide);
  if (!hasTranslationGuideContent(projected)) return explicit;
  if (!hasTranslationGuideContent(explicit)) return projected;

  const explicitKeys = new Set(
    explicit.terms.map((term) => normalizeTranslationTermKey(term.source))
  );
  const terms = [
    ...explicit.terms,
    ...projected.terms.filter(
      (term) => !explicitKeys.has(normalizeTranslationTermKey(term.source))
    ),
  ].slice(0, TRANSLATION_GUIDE_LIMITS.terms);

  const combinedInstructions = [explicit.instructions.trim(), projected.instructions.trim()]
    .filter(Boolean)
    .join('\n\n');
  const instructions = truncateInstructionBody(
    combinedInstructions,
    TRANSLATION_GUIDE_LIMITS.instructions
  );

  return validateTranslationGuide({ instructions, terms });
}

export function mergeTranslationGuides(
  owner: { id: string; title: string; revision: number },
  entries: readonly TranslationGuideEntry[]
): BotTranslationGuide | null {
  const ordered = [...entries].sort((a, b) => ROLE_ORDER[a.role] - ROLE_ORDER[b.role]);
  const seenIds = new Set<string>();
  const active: TranslationGuideEntry[] = [];
  for (const entry of ordered) {
    if (seenIds.has(entry.id)) continue;
    seenIds.add(entry.id);
    const guide = validateTranslationGuide(entry.guide);
    if (!guide.instructions.trim() && !guide.terms.length) continue;
    active.push({
      role: entry.role,
      id: entry.id,
      title: entry.title,
      revision: entry.revision,
      guide,
    });
  }
  if (!active.length) return null;

  const hasNonBot = active.some((entry) => entry.role !== 'bot');
  const instructionEntries = active.filter((entry) => entry.guide.instructions.trim().length > 0);
  let instructions = '';
  if (instructionEntries.length === 1 && !hasNonBot) {
    instructions = instructionEntries[0]!.guide.instructions;
  } else if (instructionEntries.length > 0) {
    const sections = instructionEntries.map((entry) => ({
      header: `[${sourceLabel(entry)}]\n`,
      body: entry.guide.instructions.trim(),
    }));
    const separatorChars = 2 * (sections.length - 1);
    const fullLengths = sections.map((section) => section.header.length + section.body.length);
    const totalLength = fullLengths.reduce((sum, len) => sum + len, 0) + separatorChars;
    if (totalLength <= TRANSLATION_GUIDE_LIMITS.instructions) {
      instructions = sections.map((section) => section.header + section.body).join('\n\n');
    } else {
      const budgets = allocateFairBudgets(
        fullLengths,
        Math.max(0, TRANSLATION_GUIDE_LIMITS.instructions - separatorChars)
      );
      instructions = sections
        .map((section, index) => {
          const budget = budgets[index]!;
          if (budget <= 0) return '';
          if (fullLengths[index]! <= budget) return section.header + section.body;
          if (budget > section.header.length) {
            const body = truncateInstructionBody(section.body, budget - section.header.length);
            return body ? section.header + body : '';
          }
          return truncateUtf16(section.header + section.body, budget);
        })
        .filter((part) => part.length > 0)
        .join('\n\n');
    }
  }

  type MergedTermBucket = {
    sourceKey: string;
    source: string;
    target: string;
    ownerIndex: number;
    sources: TranslationGuideSource[];
    sourceIds: Set<string>;
    notes: string[];
    noteSet: Set<string>;
  };
  const pairMap = new Map<string, MergedTermBucket>();
  const buckets: MergedTermBucket[] = [];
  for (const [entryIndex, entry] of active.entries()) {
    const meta: TranslationGuideSource = {
      role: entry.role,
      id: entry.id,
      title: entry.title,
      revision: entry.revision,
    };
    for (const term of entry.guide.terms) {
      const sourceKey = normalizeTranslationTermKey(term.source);
      const targetKey = normalizeTranslationTermKey(term.target);
      const pairKey = `${sourceKey}\0${targetKey}`;
      const trimmedNote = term.note?.trim() ?? '';
      const existing = pairMap.get(pairKey);
      if (!existing) {
        const bucket: MergedTermBucket = {
          sourceKey,
          source: term.source,
          target: term.target,
          ownerIndex: entryIndex,
          sources: [meta],
          sourceIds: new Set([entry.id]),
          notes: trimmedNote ? [trimmedNote] : [],
          noteSet: new Set(trimmedNote ? [trimmedNote] : []),
        };
        pairMap.set(pairKey, bucket);
        buckets.push(bucket);
      } else {
        if (!existing.sourceIds.has(entry.id)) {
          existing.sourceIds.add(entry.id);
          existing.sources.push(meta);
        }
        if (trimmedNote && !existing.noteSet.has(trimmedNote)) {
          existing.noteSet.add(trimmedNote);
          existing.notes.push(trimmedNote);
        }
      }
    }
  }

  let retainedBuckets = buckets;
  if (buckets.length > TRANSLATION_GUIDE_LIMITS.terms) {
    const countsByOwner = active.map(() => 0);
    for (const bucket of buckets) countsByOwner[bucket.ownerIndex]! += 1;
    const quotas = allocateFairBudgets(countsByOwner, TRANSLATION_GUIDE_LIMITS.terms);
    const usedByOwner = active.map(() => 0);
    retainedBuckets = buckets.filter((bucket) => {
      if (usedByOwner[bucket.ownerIndex]! >= quotas[bucket.ownerIndex]!) return false;
      usedByOwner[bucket.ownerIndex]! += 1;
      return true;
    });
  }

  const bySourceKey = new Map<string, MergedTermBucket[]>();
  for (const bucket of retainedBuckets) {
    const group = bySourceKey.get(bucket.sourceKey);
    if (group) group.push(bucket);
    else bySourceKey.set(bucket.sourceKey, [bucket]);
  }
  const conflictingSources = new Set<string>();
  for (const [sourceKey, group] of bySourceKey) {
    if (group.length < 2) continue;
    const distinctIds = new Set<string>();
    for (const bucket of group) {
      for (const id of bucket.sourceIds) distinctIds.add(id);
    }
    if (distinctIds.size >= 2) conflictingSources.add(sourceKey);
  }

  const terms: TranslationGuide['terms'] = retainedBuckets.map((bucket) => {
    const baseNote = bucket.notes.join(' / ');
    const fullNote = conflictingSources.has(bucket.sourceKey)
      ? `[${bucket.sources.map(sourceLabel).join(', ')}]${baseNote ? ` ${baseNote}` : ''}`
      : baseNote;
    if (!fullNote) return { source: bucket.source, target: bucket.target };
    return {
      source: bucket.source,
      target: bucket.target,
      note: truncateUtf16(fullNote, TRANSLATION_GUIDE_LIMITS.note),
    };
  });

  const validated = validateTranslationGuide({ instructions, terms });
  return {
    botId: owner.id,
    botTitle: owner.title,
    botRevision: owner.revision,
    ...(hasNonBot
      ? {
          sources: active.map(({ role, id, title, revision }) => ({
            role,
            id,
            title,
            revision,
          })),
        }
      : {}),
    ...validated,
  };
}

export const emptyTranslationGuide = (): TranslationGuide => ({ instructions: '', terms: [] });
const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
export function translationGuideValue(card: Record<string, unknown>): unknown {
  return object(object(card.extensions).uimori).translationGuide;
}
export function readTranslationGuide(card: Record<string, unknown>): TranslationGuide {
  return (translationGuideValue(card) as TranslationGuide | undefined) ?? emptyTranslationGuide();
}
export function readNativeTranslationGuide(native: {
  card: Record<string, unknown>;
  module?: Record<string, unknown>;
}): TranslationGuide {
  const primary = Object.keys(native.card).length ? native.card : (native.module ?? {});
  const primaryValue = translationGuideValue(primary);
  if (primaryValue !== undefined) return primaryValue as TranslationGuide;
  if (primary !== native.module && native.module) {
    const fallbackValue = translationGuideValue(native.module);
    if (fallbackValue !== undefined) return fallbackValue as TranslationGuide;
  }
  return emptyTranslationGuide();
}
export function hasTranslationGuideContent(guide: TranslationGuide): boolean {
  return guide.instructions.trim().length > 0 || guide.terms.length > 0;
}
export function withTranslationGuide(
  card: Record<string, unknown>,
  guide: TranslationGuide
): Record<string, unknown> {
  const extensions = object(card.extensions);
  return {
    ...card,
    extensions: {
      ...extensions,
      uimori: { ...object(extensions.uimori), translationGuide: guide },
    },
  };
}
function withoutTranslationGuide(document: Record<string, unknown>): Record<string, unknown> {
  if (translationGuideValue(document) === undefined) return document;
  const extensions = object(document.extensions);
  const { translationGuide: _removed, ...restUimori } = object(extensions.uimori);
  const nextExtensions = { ...extensions };
  if (Object.keys(restUimori).length > 0) nextExtensions.uimori = restUimori;
  else delete nextExtensions.uimori;
  const nextDocument = { ...document };
  if (Object.keys(nextExtensions).length > 0) nextDocument.extensions = nextExtensions;
  else delete nextDocument.extensions;
  return nextDocument;
}
export function withNativeTranslationGuide<
  T extends { card: Record<string, unknown>; module?: Record<string, unknown> },
>(native: T, guide: TranslationGuide): T {
  const standalone = !Object.keys(native.card).length && !!native.module;
  if (standalone) return { ...native, module: withTranslationGuide(native.module!, guide) };
  return {
    ...native,
    card: withTranslationGuide(native.card, guide),
    ...(native.module && translationGuideValue(native.module) !== undefined
      ? { module: withoutTranslationGuide(native.module) }
      : {}),
  };
}
export function validateTranslationGuide(value: unknown): TranslationGuide {
  const guide = object(value);
  const {
    instructions: instructionsLimit,
    terms: termsLimit,
    term: termLimit,
    note: noteLimit,
  } = TRANSLATION_GUIDE_LIMITS;
  if (
    !value ||
    Array.isArray(value) ||
    Object.keys(guide).some((key) => !['instructions', 'terms'].includes(key))
  )
    throw new ValidationError(
      400,
      'TRANSLATION_GUIDE_INVALID',
      'translationGuide: expected an object with only instructions and terms.'
    );
  if (typeof guide.instructions !== 'string' || guide.instructions.length > instructionsLimit)
    throw new ValidationError(
      400,
      'TRANSLATION_GUIDE_INSTRUCTIONS_TOO_LONG',
      `translationGuide.instructions: expected a string of at most ${instructionsLimit} characters.`,
      { limit: instructionsLimit }
    );
  if (!Array.isArray(guide.terms) || guide.terms.length > termsLimit)
    throw new ValidationError(
      400,
      'TRANSLATION_GUIDE_TERMS_TOO_MANY',
      `translationGuide.terms: expected an array of at most ${termsLimit} items.`,
      { limit: termsLimit }
    );
  for (const [index, value] of (guide.terms as unknown[]).entries()) {
    const term = object(value);
    if (
      Object.keys(term).some((key) => !['source', 'target', 'note'].includes(key)) ||
      typeof term.source !== 'string' ||
      !term.source.trim() ||
      term.source.length > termLimit ||
      typeof term.target !== 'string' ||
      !term.target.trim() ||
      term.target.length > termLimit
    )
      throw new ValidationError(
        400,
        'TRANSLATION_GUIDE_TERM_INVALID',
        `translationGuide.terms[${index}]: expected only source, target and note, with non-empty source and target of at most ${termLimit} characters each.`,
        { term: index + 1, limit: termLimit }
      );
    if (term.note !== undefined && (typeof term.note !== 'string' || term.note.length > noteLimit))
      throw new ValidationError(
        400,
        'TRANSLATION_GUIDE_NOTE_TOO_LONG',
        `translationGuide.terms[${index}].note: expected a string of at most ${noteLimit} characters.`,
        { term: index + 1, limit: noteLimit }
      );
  }
  return structuredClone(guide) as TranslationGuide;
}
