import { matchEntityMentions } from './cast-selection.js';
import {
  EPISTEMIC_HOLDER_STATES,
  type EpistemicHolderState,
  type NarrativeEntity,
  type NarrativeEntityKind,
  type VisibilityRule,
} from './narrative-entities.js';
import {
  FACT_TYPES,
  validateClaimId,
  validateLedgerPayload,
  type EpistemicLedgerPayload,
  type FactLedgerPayload,
  type FactType,
  type NarrativeLedgerEvent,
  type NarrativeLedgerKind,
  type NarrativeLedgerOp,
  type NarrativeLedgerPayload,
  type ReplayedFact,
  type ReplayedNarrativeState,
  type ReplayedThread,
  type ThreadLedgerPayload,
} from './narrative-ledger.js';
import { sha256Hex } from './sha256.js';
import { textHeadTailTokenExcerpt, textTokenExcerpt } from './text-tokens.js';
import { isVisibilityRuleAllowed } from './visibility-rule.js';

export const NARRATIVE_EXTRACTOR_VERSION = 1;
export const MAX_EXTRACTED_CANDIDATES_PER_SCENE = 5;
export const MIN_EVIDENCE_QUOTE_CHARS = 6;
export const MAX_EVIDENCE_QUOTE_CHARS = 400;
export const EXTRACTOR_SCENE_TOKEN_BUDGET = 16_000;
export const EXTRACTOR_PREV_SCENE_TOKEN_BUDGET = 600;

export type NarrativeExtractorEntity = {
  id: string;
  slug: string;
  kind: NarrativeEntityKind;
  name: string;
  aliases: readonly string[];
};

/**
 * Spoiler-safe epistemic descriptor passed into the extraction prompt.
 * Structurally omits `truthMd` and `revealConditionMd` so unrevealed secret prose
 * can never be fed to the extractor model.
 */
export type NarrativeExtractorEpistemicHint = {
  id: string;
  slug: string;
  title: string;
  subjectEntityId?: string | null;
  defaultRevealed: boolean;
  holders: readonly {
    holderEntityId: string;
    state: EpistemicHolderState;
  }[];
  authorizedInScene?: boolean;
  authorizedRecipientIds?: readonly string[];
};

/**
 * Server-side-only secret truth entries used solely by local TypeScript spoiler guardrails
 * after the LLM responds. Never included in LLM prompts.
 */
export type NarrativeExtractorSecretTruthGuard = {
  epistemicId: string;
  truthMd: string;
  defaultRevealed?: boolean;
};

export type NarrativeExtractionPrefilterInput = {
  sceneText: string;
  entities: readonly Pick<NarrativeEntity, 'id' | 'kind' | 'name' | 'aliases' | 'archived'>[];
  epistemicHints: readonly NarrativeExtractorEpistemicHint[];
  openThreads: readonly (Pick<ReplayedThread, 'claimId' | 'title' | 'entityIds'> & {
    visibility?: VisibilityRule;
  })[];
  authorizedSecretIds?: readonly string[];
};

export type NarrativeExtractionPrefilterResult = {
  shouldExtract: boolean;
  reasons: string[];
  matchedEntityIds: string[];
  matchedEpistemicIds: string[];
  matchedThreadClaimIds: string[];
};

export type NarrativeExtractionPromptInput = {
  sceneText: string;
  previousSceneText?: string;
  entities: readonly NarrativeExtractorEntity[];
  epistemicHints: readonly NarrativeExtractorEpistemicHint[];
  activeLocationId?: string;
  activeFacts: readonly (Pick<
    ReplayedFact,
    'claimId' | 'factType' | 'subjectEntityId' | 'locationId' | 'textMd'
  > & {
    visibility?: VisibilityRule;
  })[];
  openThreads: readonly (Pick<ReplayedThread, 'claimId' | 'title' | 'summaryMd' | 'entityIds'> & {
    visibility?: VisibilityRule;
  })[];
};

export type ValidatedExtractedProposal = {
  kind: NarrativeLedgerKind;
  op: NarrativeLedgerOp;
  claimId: string;
  supersedesEventId: string | null;
  payload: NarrativeLedgerPayload;
};

export type RejectedExtractedCandidate = {
  index: number;
  reason: string;
};

export type ExtractionValidationResult = {
  proposals: ValidatedExtractedProposal[];
  rejected: RejectedExtractedCandidate[];
  duplicates: RejectedExtractedCandidate[];
  sanitizedSpoilerCount: number;
  parseError?: string;
};

const FACT_TYPE_SET = new Set<string>(FACT_TYPES);
const HOLDER_STATE_SET = new Set<string>(EPISTEMIC_HOLDER_STATES);

const PREFILTER_STOPWORDS = new Set([
  'the',
  'and',
  'for',
  'that',
  'this',
  'with',
  'from',
  'about',
  'into',
  'over',
  'under',
  '있는',
  '없는',
  '대한',
  '관한',
  '그것',
  '이것',
  '저것',
]);

const SHORT_SECRET_STOPWORDS = new Set([
  ...PREFILTER_STOPWORDS,
  '그녀',
  '그가',
  '그는',
  '그를',
  '우리',
  '여기',
  '거기',
  '저기',
  '모두',
  '아무',
  '무엇',
  '누구',
  '어디',
  '언제',
  '하나',
  '아니',
  '없다',
  '있다',
  '했다',
  '한다',
  '됐다',
  '된다',
  '이다',
  '아님',
  'yes',
  'no',
  'not',
  'are',
  'was',
  'were',
  'has',
  'have',
  'had',
  'all',
  'any',
  'one',
  'two',
]);

const SHORT_SECRET_KO_SUFFIX_PART =
  '(?:에게서|한테서|으로부터|로부터|이었다가|이었다는|이었다고|이었다며|이었으면|이었지만|이었는데|이었다|이었음|이었|였다는|였다고|였다며|였으면|였지만|였는데|였다|였음|였|이라면|이라도|이라는|이라고|이라서|이라|이다가|이다는|이다고|이다며|이다|이며|이고|이나|이면|임이|임을|임은|임에|임|라는|라고|라니|라서|라면|라도|처럼|같이|보다|까지|부터|마저|조차|에게|한테|께서|이랑|으로|에서|에는|에도|에만|와는|과는|로는|로도|이여|지만|는데|더니|은|는|이|가|을|를|의|에|께|와|과|랑|도|만|야|아|여|로|고|며|면|인|다)';

const EXTRACTOR_VISIBILITY_SCOPE = {
  audience: 'extractor',
  narration: 'limited',
} as const;

function isExtractorVisibilityAllowed(
  visibility: VisibilityRule | undefined,
  defaultRevealedSecretIds: ReadonlySet<string>
): boolean {
  if (!visibility) return true;
  return isVisibilityRuleAllowed(visibility, EXTRACTOR_VISIBILITY_SCOPE, defaultRevealedSecretIds);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

function matchesShortSecretWithBoundary(normCandidate: string, normTruth: string): boolean {
  const escaped = escapeRegExp(normTruth);
  const re = new RegExp(`(?:^| )${escaped}(?:$| |${SHORT_SECRET_KO_SUFFIX_PART}(?=$| ))`, 'u');
  return re.test(normCandidate);
}

const SUBJECTIVE_EMOTION_ONLY_RE =
  /(?:더\s*이상\s*사랑하지\s*않|속으로\s*(?:상처|원망|질투|미워|후회|슬퍼|기뻐|두려워|불안|안도|분노)|내심\s*(?:원망|질투|미워|기뻐|슬퍼|불안|안도|실망|경멸)|마음이\s*(?:식었|흔들렸|돌아섰|무거웠|놓였|열렸|닫혔)|질투를?\s*느꼈|상처를?\s*받았|호감을?\s*느꼈|감정이\s*(?:식었|흔들렸|복잡|깊어졌)|속마음을?\s*숨겼|신뢰가\s*(?:무너졌|회복됐|깨졌)|no\s+longer\s+loves|secretly\s+(?:hates|resents|feels|loves|fears)|felt\s+(?:hurt|jealous|betrayed|sad|conflicted|relieved))/iu;

const graphemeSegmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

function graphemeLength(value: string): number {
  let count = 0;
  for (const _ of graphemeSegmenter.segment(value)) count++;
  return count;
}

function shortHash(value: string): string {
  return sha256Hex(value).slice(0, 12);
}

function normalizeLookupKey(value: string): string {
  return value
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, ' ')
    .trim();
}

function extractPrefilterKeywords(text: string): string[] {
  const normalized = text.normalize('NFKC').toLowerCase();
  const rawTokens = normalized.split(/[\s\p{P}\p{S}]+/gu);
  const out: string[] = [];
  const seen = new Set<string>();
  for (const token of rawTokens) {
    if (!token || PREFILTER_STOPWORDS.has(token) || seen.has(token)) continue;
    if (graphemeLength(token) < 2) continue;
    seen.add(token);
    out.push(token);
  }
  return out;
}

/**
 * Normalizes whitespace and curly quote variants for strict verbatim evidenceQuote matching.
 * Preserves every word, character order, and sentence structure so fabricated/paraphrased
 * quotes are rejected.
 */
export function normalizeEvidenceWhitespace(text: string): string {
  return text
    .normalize('NFKC')
    .replace(/[\u200B-\u200D\uFEFF]/gu, '')
    .replace(/[“”]/gu, '"')
    .replace(/[‘’]/gu, "'")
    .replace(/\s+/gu, ' ')
    .trim();
}

export function matchesEvidenceQuote(sceneText: string, evidenceQuote: string): boolean {
  if (!evidenceQuote || evidenceQuote.length > MAX_EVIDENCE_QUOTE_CHARS) return false;
  const normalizedQuote = normalizeEvidenceWhitespace(evidenceQuote);
  if (normalizedQuote.length < MIN_EVIDENCE_QUOTE_CHARS) return false;
  const normalizedScene = normalizeEvidenceWhitespace(sceneText);
  return normalizedScene.includes(normalizedQuote);
}

/**
 * Sub-millisecond local prefilter that skips ordinary scenes with zero registered entity,
 * location, secret keyword, or open-thread overlap so no LLM call is wasted.
 */
export function shouldRunNarrativeLedgerExtraction(
  input: NarrativeExtractionPrefilterInput
): NarrativeExtractionPrefilterResult {
  const activeEntities = input.entities.filter((entity) => !entity.archived);
  const defaultRevealedSecretIds = new Set(
    input.epistemicHints.filter((hint) => hint.defaultRevealed).map((hint) => hint.id)
  );
  const visibleOpenThreads = input.openThreads.filter((thread) =>
    isExtractorVisibilityAllowed(thread.visibility, defaultRevealedSecretIds)
  );
  if (input.sceneText.trim().length < 20) {
    return {
      shouldExtract: false,
      reasons: ['scene-too-short'],
      matchedEntityIds: [],
      matchedEpistemicIds: [],
      matchedThreadClaimIds: [],
    };
  }
  if (
    activeEntities.length === 0 &&
    input.epistemicHints.length === 0 &&
    visibleOpenThreads.length === 0
  ) {
    return {
      shouldExtract: false,
      reasons: ['no-narrative-targets'],
      matchedEntityIds: [],
      matchedEpistemicIds: [],
      matchedThreadClaimIds: [],
    };
  }

  const reasons: string[] = [];
  if (input.authorizedSecretIds && input.authorizedSecretIds.length > 0) {
    reasons.push('reveal-authorized');
  }

  const entityMatches = matchEntityMentions(input.sceneText, activeEntities);
  const matchedEntityIds = [...new Set(entityMatches.map((match) => match.entityId))];
  if (matchedEntityIds.length > 0) {
    reasons.push('entity-mention');
  }

  const normalizedScene = input.sceneText.normalize('NFKC').toLowerCase();
  const matchedEpistemicIds: string[] = [];
  for (const hint of input.epistemicHints) {
    const keywords = [
      ...extractPrefilterKeywords(hint.title),
      ...extractPrefilterKeywords(hint.slug.replaceAll(/[-_]+/gu, ' ')),
    ];
    if (keywords.some((kw) => normalizedScene.includes(kw))) {
      matchedEpistemicIds.push(hint.id);
    }
  }
  if (matchedEpistemicIds.length > 0) {
    reasons.push('secret-keyword');
  }

  const matchedThreadClaimIds: string[] = [];
  for (const thread of visibleOpenThreads) {
    const keywords = extractPrefilterKeywords(thread.title);
    if (keywords.some((kw) => normalizedScene.includes(kw))) {
      matchedThreadClaimIds.push(thread.claimId);
    }
  }
  if (matchedThreadClaimIds.length > 0) {
    reasons.push('thread-keyword');
  }

  return {
    shouldExtract: reasons.length > 0,
    reasons,
    matchedEntityIds,
    matchedEpistemicIds,
    matchedThreadClaimIds,
  };
}

const NARRATIVE_EXTRACTOR_CONTRACT = [
  'You are a strict narrative state delta extractor for a Korean/multilingual fiction writing studio.',
  'Read `sceneText` and extract ONLY concrete, explicitly observed state changes for the deterministic narrative ledger.',
  'Returning {"candidates": []} is completely normal and preferred for ordinary dialogue, atmosphere, or quiet scenes without durable state changes.',
  '',
  'Allowed candidate kinds (maximum 5 candidates, typically 0 to 3):',
  '1. fact (factType: "event" | "possession" | "injury" | "status" | "relationship" | "world"):',
  '   - Concrete established in-scene events, item transfers/acquisitions/losses, physical injuries, or durable status changes.',
  '2. location (kind: "fact", factType: "location"):',
  '   - Explicit physical arrival or movement of the scene or a registered character to one of the registered `location` entities (`locationId`).',
  '   - Do NOT extract planned travel ("내일 가자"), memories ("예전에 갔었다"), or negations ("가지 않았다").',
  '3. epistemic (kind: "epistemic"):',
  '   - Explicit change in what a registered character (`holderEntityId`) knows/suspects/believes (`state`: "knows" | "suspects" | "believes" | "unaware") about one of the listed `secrets` (`epistemicId`).',
  '   - Require clear textual evidence of disclosure, discovery, confession, or explicit suspicion in `sceneText`.',
  '   - Leave `perceivedMd` omitted unless the character explicitly voiced a specific belief in `sceneText`; NEVER invent secret details.',
  '4. thread (kind: "thread"):',
  '   - `op: "assert"` for a newly introduced concrete promise, mystery, deadline, or plot hook.',
  '   - `op: "resolve"` with `existingClaimId` from `currentState.openThreads` ONLY when that open thread is clearly resolved in `sceneText`.',
  '',
  'STRICT PROHIBITIONS:',
  '- NEVER extract subjective emotional or psychological interpretations (e.g. "더 이상 사랑하지 않는다", "속으로 상처받았다", "마음이 식었다", "질투를 느꼈다", "신뢰가 깨졌다").',
  '- EVERY candidate MUST include `evidenceQuote`: an EXACT contiguous verbatim substring copied from `sceneText` (10 to 300 characters) proving the change. Any candidate whose `evidenceQuote` is paraphrased or not found verbatim in `sceneText` will be discarded.',
  '- Do NOT duplicate facts, locations, epistemic states, or threads already present in `currentState`.',
  '- Write summaries (`textMd`, `title`, `summaryMd`, `resolutionMd`) concisely in Korean (matching the scene tone and names).',
  '',
  'Output strictly a single JSON object (no markdown fences, no commentary):',
  '{"candidates": [{"kind": "fact"|"epistemic"|"thread", "op"?: "assert"|"supersede"|"resolve", "factType"?: "location"|"event"|"possession"|"injury"|"status"|"relationship"|"world", "subjectEntityId"?: string, "entityIds"?: string[], "locationId"?: string, "textMd"?: string, "epistemicId"?: string, "holderEntityId"?: string, "state"?: "knows"|"suspects"|"believes"|"unaware", "perceivedMd"?: string, "existingClaimId"?: string, "title"?: string, "summaryMd"?: string, "resolutionMd"?: string, "evidenceQuote": string}]}',
].join('\n');

/**
 * Builds the spoiler-safe extraction prompt and task payload.
 * Unrevealed secret `truthMd` and `revealConditionMd` are never accepted or transmitted.
 */
export function buildNarrativeExtractionPrompt(input: NarrativeExtractionPromptInput): {
  contract: string;
  task: string;
} {
  const sceneExcerpt = textHeadTailTokenExcerpt(input.sceneText, EXTRACTOR_SCENE_TOKEN_BUDGET, {
    marker: '\n[중간 본문 생략]\n',
  }).text;

  const previousSceneExcerpt = input.previousSceneText?.trim()
    ? textTokenExcerpt(input.previousSceneText.trim(), EXTRACTOR_PREV_SCENE_TOKEN_BUDGET, {
        side: 'end',
        marker: '[앞부분 생략]\n',
      }).text
    : undefined;

  const defaultRevealedSecretIds = new Set(
    input.epistemicHints.filter((hint) => hint.defaultRevealed).map((hint) => hint.id)
  );
  const visibleFacts = input.activeFacts.filter((fact) =>
    isExtractorVisibilityAllowed(fact.visibility, defaultRevealedSecretIds)
  );
  const visibleOpenThreads = input.openThreads.filter((thread) =>
    isExtractorVisibilityAllowed(thread.visibility, defaultRevealedSecretIds)
  );

  const taskPayload = {
    sceneText: sceneExcerpt,
    ...(previousSceneExcerpt ? { previousSceneExcerpt } : {}),
    entities: input.entities.map((entity) => ({
      id: entity.id,
      kind: entity.kind,
      name: entity.name,
      ...(entity.aliases.length ? { aliases: entity.aliases } : {}),
    })),
    secrets: input.epistemicHints.map((hint) => ({
      id: hint.id,
      title: hint.title,
      ...(hint.subjectEntityId ? { subjectEntityId: hint.subjectEntityId } : {}),
      holders: hint.holders.map((holder) => ({
        holderEntityId: holder.holderEntityId,
        state: holder.state,
      })),
      ...(hint.authorizedInScene ? { authorizedInScene: true } : {}),
      ...(hint.authorizedRecipientIds?.length
        ? { authorizedRecipientIds: hint.authorizedRecipientIds }
        : {}),
    })),
    currentState: {
      ...(input.activeLocationId ? { activeLocationId: input.activeLocationId } : {}),
      facts: visibleFacts.slice(-24).map((fact) => ({
        claimId: fact.claimId,
        factType: fact.factType,
        ...(fact.subjectEntityId ? { subjectEntityId: fact.subjectEntityId } : {}),
        ...(fact.locationId ? { locationId: fact.locationId } : {}),
        textMd: fact.textMd,
      })),
      openThreads: visibleOpenThreads.slice(-24).map((thread) => ({
        claimId: thread.claimId,
        title: thread.title,
        summaryMd: thread.summaryMd,
        ...(thread.entityIds.length ? { entityIds: thread.entityIds } : {}),
      })),
    },
  };

  return {
    contract: NARRATIVE_EXTRACTOR_CONTRACT,
    task: JSON.stringify(taskPayload),
  };
}

/**
 * Hard code-level spoiler detector. Returns true if `candidateText` copies or substantially
 * reproduces any hidden (`!defaultRevealed`) secret's `truthMd`.
 */
export function containsSecretTruthLeak(
  candidateText: string | undefined,
  secretTruths: readonly NarrativeExtractorSecretTruthGuard[]
): boolean {
  if (!candidateText?.trim() || !secretTruths.length) return false;
  const normCandidate = normalizeLookupKey(candidateText);
  if (!normCandidate) return false;
  const candidateTokens = new Set(extractPrefilterKeywords(candidateText));

  for (const secret of secretTruths) {
    if (secret.defaultRevealed) continue;
    const rawTruth = secret.truthMd.trim();
    if (!rawTruth) continue;
    const normTruth = normalizeLookupKey(rawTruth);
    if (!normTruth) continue;

    // 1. Direct normalized substring match of the full truth (handles canary tokens & longer secrets)
    if (normTruth.length >= 6 && normCandidate.includes(normTruth)) {
      return true;
    }

    // 1b. Word / Korean particle boundary match for short non-stopword secrets (2..5 chars/syllables)
    if (
      graphemeLength(normTruth) >= 2 &&
      normTruth.length < 6 &&
      !SHORT_SECRET_STOPWORDS.has(normTruth) &&
      matchesShortSecretWithBoundary(normCandidate, normTruth)
    ) {
      return true;
    }

    // 2. Clause / sentence match (>= 12 normalized chars)
    const clauses = rawTruth.split(/[.!?\n;—–]+/u);
    for (const clause of clauses) {
      const normClause = normalizeLookupKey(clause);
      if (normClause.length >= 12 && normCandidate.includes(normClause)) {
        return true;
      }
    }

    // 3. Sliding 16-char contiguous substring check for partial copy attempts
    if (normTruth.length >= 16) {
      for (let offset = 0; offset + 16 <= normTruth.length; offset += 6) {
        const chunk = normTruth.slice(offset, offset + 16);
        if (chunk.trim().length >= 12 && normCandidate.includes(chunk)) {
          return true;
        }
      }
    }

    // 4. High token overlap for 3+ meaningful tokens
    const truthTokens = extractPrefilterKeywords(rawTruth);
    if (truthTokens.length >= 3) {
      let overlap = 0;
      for (const token of truthTokens) {
        if (candidateTokens.has(token)) overlap++;
      }
      if (overlap / truthTokens.length >= 0.65) {
        return true;
      }
    }
  }

  return false;
}

export function isSubjectiveEmotionOnlyFact(factType: FactType, textMd: string): boolean {
  if (factType === 'location' || factType === 'possession' || factType === 'injury') return false;
  return SUBJECTIVE_EMOTION_ONLY_RE.test(textMd);
}

function extractJsonObjectFromResponse(rawText: string): unknown {
  const trimmed = rawText.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/iu);
  const candidate = fenced ? fenced[1]!.trim() : trimmed;
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start < 0 || end <= start) {
    throw new Error('EXTRACTOR_INVALID_JSON');
  }
  return JSON.parse(candidate.slice(start, end + 1)) as unknown;
}

function asNonEmptyString(value: unknown, maxLen: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  return trimmed.slice(0, maxLen);
}

function asValidEntityIdList(
  value: unknown,
  validEntityIds: ReadonlySet<string>
): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    if (typeof item !== 'string' || !validEntityIds.has(item) || seen.has(item)) continue;
    seen.add(item);
    out.push(item);
    if (out.length >= 20) break;
  }
  return out.length > 0 ? out : undefined;
}

export function sameProposedCandidate(
  existing: NarrativeLedgerEvent,
  proposal: ValidatedExtractedProposal
): boolean {
  if (existing.kind !== proposal.kind) return false;
  if (existing.claimId === proposal.claimId) {
    if (existing.payload.kind === 'epistemic' && proposal.payload.kind === 'epistemic') {
      return (
        existing.payload.epistemicId === proposal.payload.epistemicId &&
        existing.payload.holderEntityId === proposal.payload.holderEntityId &&
        existing.payload.state === proposal.payload.state
      );
    }
    if (existing.payload.kind === 'fact' && proposal.payload.kind === 'fact') {
      if (existing.payload.factType === 'location' && proposal.payload.factType === 'location') {
        return existing.payload.locationId === proposal.payload.locationId;
      }
      return (
        existing.payload.factType === proposal.payload.factType &&
        normalizeLookupKey(existing.payload.textMd) === normalizeLookupKey(proposal.payload.textMd)
      );
    }
    if (existing.payload.kind === 'thread' && proposal.payload.kind === 'thread') {
      return (
        existing.op === proposal.op &&
        normalizeLookupKey(existing.payload.title) === normalizeLookupKey(proposal.payload.title)
      );
    }
  }
  if (existing.payload.kind === 'epistemic' && proposal.payload.kind === 'epistemic') {
    return (
      existing.payload.epistemicId === proposal.payload.epistemicId &&
      existing.payload.holderEntityId === proposal.payload.holderEntityId &&
      existing.payload.state === proposal.payload.state
    );
  }
  return false;
}

export type ValidateExtractedCandidatesOptions = {
  sceneText: string;
  entities: readonly NarrativeExtractorEntity[];
  epistemicHints: readonly NarrativeExtractorEpistemicHint[];
  secretTruths: readonly NarrativeExtractorSecretTruthGuard[];
  replayedState: ReplayedNarrativeState;
  existingProposedEvents?: readonly NarrativeLedgerEvent[];
  maxCandidates?: number;
};

/**
 * Strictly parses, validates, deduplicates, and spoiler-guards LLM extractor output.
 * Every surviving proposal is guaranteed to have:
 * - Verbatim `evidenceQuote` matching `sceneText` (whitespace-normalized)
 * - Valid entity / location / epistemic references
 * - Zero leakage of hidden `truthMd` into `perceivedMd` or fact/thread summaries
 * - Deterministic `claimId` and zero duplication against confirmed or pending proposed events
 */
export function parseAndValidateExtractedCandidates(
  rawText: string,
  options: ValidateExtractedCandidatesOptions
): ExtractionValidationResult {
  const rejected: RejectedExtractedCandidate[] = [];
  const duplicates: RejectedExtractedCandidate[] = [];
  let sanitizedSpoilerCount = 0;

  let parsed: unknown;
  try {
    parsed = extractJsonObjectFromResponse(rawText);
  } catch {
    return {
      proposals: [],
      rejected: [],
      duplicates: [],
      sanitizedSpoilerCount: 0,
      parseError: 'EXTRACTOR_INVALID_JSON',
    };
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return {
      proposals: [],
      rejected: [],
      duplicates: [],
      sanitizedSpoilerCount: 0,
      parseError: 'EXTRACTOR_INVALID_OBJECT',
    };
  }

  const rawCandidates = (parsed as { candidates?: unknown }).candidates;
  if (!Array.isArray(rawCandidates)) {
    return {
      proposals: [],
      rejected: [],
      duplicates: [],
      sanitizedSpoilerCount: 0,
      parseError: 'EXTRACTOR_MISSING_CANDIDATES',
    };
  }

  const entityById = new Map(options.entities.map((entity) => [entity.id, entity]));
  const validEntityIds = new Set(entityById.keys());
  const locationEntityIds = new Set(
    options.entities.filter((entity) => entity.kind === 'location').map((entity) => entity.id)
  );
  const epistemicById = new Map(options.epistemicHints.map((hint) => [hint.id, hint]));
  const openThreadByClaimId = new Map(
    options.replayedState.openThreads.map((thread) => [thread.claimId, thread])
  );
  const staleEventIds = new Set(options.replayedState.staleAuthorEventIds ?? []);
  const existingProposed = (
    options.existingProposedEvents ?? options.replayedState.proposedEvents
  ).filter((ev) => !staleEventIds.has(ev.id));
  const maxCandidates = options.maxCandidates ?? MAX_EXTRACTED_CANDIDATES_PER_SCENE;

  const proposals: ValidatedExtractedProposal[] = [];
  const seenBatchKeys = new Set<string>();

  for (let index = 0; index < rawCandidates.length; index++) {
    if (proposals.length >= maxCandidates) break;
    const rawEntry = rawCandidates[index];
    if (!rawEntry || typeof rawEntry !== 'object' || Array.isArray(rawEntry)) {
      rejected.push({ index, reason: 'invalid-candidate-object' });
      continue;
    }
    const item = rawEntry as Record<string, unknown>;
    const kind = item.kind;
    if (kind !== 'fact' && kind !== 'epistemic' && kind !== 'thread') {
      rejected.push({ index, reason: 'unsupported-kind' });
      continue;
    }

    // Hard Guardrail 1: Mandatory verbatim `evidenceQuote` substring verification
    const evidenceQuote = asNonEmptyString(item.evidenceQuote, MAX_EVIDENCE_QUOTE_CHARS);
    if (!evidenceQuote || !matchesEvidenceQuote(options.sceneText, evidenceQuote)) {
      rejected.push({ index, reason: 'evidence-quote-mismatch' });
      continue;
    }

    if (kind === 'fact') {
      const rawFactType = typeof item.factType === 'string' ? item.factType.trim() : '';
      if (!FACT_TYPE_SET.has(rawFactType)) {
        rejected.push({ index, reason: 'invalid-fact-type' });
        continue;
      }
      const factType = rawFactType as FactType;
      const subjectEntityId =
        typeof item.subjectEntityId === 'string' && validEntityIds.has(item.subjectEntityId)
          ? item.subjectEntityId
          : undefined;
      if (item.subjectEntityId !== undefined && !subjectEntityId) {
        rejected.push({ index, reason: 'unknown-subject-entity' });
        continue;
      }
      const entityIds = asValidEntityIdList(item.entityIds, validEntityIds);
      const locationId =
        typeof item.locationId === 'string' && locationEntityIds.has(item.locationId)
          ? item.locationId
          : undefined;
      if (factType === 'location' && !locationId) {
        rejected.push({ index, reason: 'invalid-location-entity' });
        continue;
      }
      if (item.locationId !== undefined && !locationId) {
        rejected.push({ index, reason: 'unknown-location-entity' });
        continue;
      }

      const locationEntity = locationId ? entityById.get(locationId) : undefined;
      const defaultLocationText = locationEntity
        ? subjectEntityId && entityById.get(subjectEntityId)
          ? `${entityById.get(subjectEntityId)!.name}의 위치: ${locationEntity.name}`
          : `장면 위치 이동: ${locationEntity.name}`
        : undefined;
      const textMd = asNonEmptyString(item.textMd, 4_000) ?? defaultLocationText;
      if (!textMd) {
        rejected.push({ index, reason: 'empty-fact-text' });
        continue;
      }

      // Hard Guardrail 2: Subjective emotional speculation filter
      if (isSubjectiveEmotionOnlyFact(factType, textMd)) {
        rejected.push({ index, reason: 'subjective-emotion-interpretation' });
        continue;
      }

      // Hard Guardrail 3: Spoiler truth_md protection on fact summary
      if (containsSecretTruthLeak(textMd, options.secretTruths)) {
        rejected.push({ index, reason: 'spoiler-truth-leak' });
        continue;
      }

      let claimId: string;
      let op: NarrativeLedgerOp = 'assert';
      let supersedesEventId: string | null = null;

      if (factType === 'location' && locationId) {
        const isSceneLevel = !subjectEntityId && (!entityIds || entityIds.length === 0);
        if (isSceneLevel) {
          if (options.replayedState.currentLocationId === locationId) {
            duplicates.push({ index, reason: 'duplicate-confirmed-location' });
            continue;
          }
          const priorSceneLoc = [...options.replayedState.facts]
            .reverse()
            .find(
              (f) =>
                f.factType === 'location' &&
                f.locationId &&
                !f.subjectEntityId &&
                f.entityIds.length === 0
            );
          claimId = priorSceneLoc?.claimId ?? 'ext.loc.scene';
          if (priorSceneLoc) {
            op = 'supersede';
            supersedesEventId = priorSceneLoc.eventId;
          }
        } else if (subjectEntityId) {
          const priorEntityLoc = [...options.replayedState.facts]
            .reverse()
            .find((f) => f.factType === 'location' && f.subjectEntityId === subjectEntityId);
          if (priorEntityLoc?.locationId === locationId) {
            duplicates.push({ index, reason: 'duplicate-confirmed-location' });
            continue;
          }
          claimId = priorEntityLoc?.claimId ?? `ext.loc.${shortHash(subjectEntityId)}`;
          if (priorEntityLoc) {
            op = 'supersede';
            supersedesEventId = priorEntityLoc.eventId;
          }
        } else {
          claimId = `ext.loc.${shortHash(`${locationId}|${(entityIds ?? []).join(',')}`)}`;
        }
      } else {
        const normalizedKey = normalizeLookupKey(textMd);
        const alreadyConfirmed = options.replayedState.facts.some(
          (f) =>
            f.factType === factType &&
            (f.subjectEntityId ?? undefined) === subjectEntityId &&
            normalizeLookupKey(f.textMd) === normalizedKey
        );
        if (alreadyConfirmed) {
          duplicates.push({ index, reason: 'duplicate-confirmed-fact' });
          continue;
        }
        claimId = `ext.fact.${factType}.${shortHash(`${subjectEntityId ?? ''}|${locationId ?? ''}|${normalizedKey}`)}`;
        if (options.replayedState.facts.some((f) => f.claimId === claimId)) {
          duplicates.push({ index, reason: 'duplicate-confirmed-fact' });
          continue;
        }
      }

      const payload: FactLedgerPayload = {
        kind: 'fact',
        factType,
        ...(subjectEntityId ? { subjectEntityId } : {}),
        ...(entityIds ? { entityIds } : {}),
        ...(locationId ? { locationId } : {}),
        textMd,
        evidenceQuote,
      };

      try {
        validateClaimId(claimId);
        const validatedPayload = validateLedgerPayload('fact', op, payload);
        const proposal: ValidatedExtractedProposal = {
          kind: 'fact',
          op,
          claimId,
          supersedesEventId,
          payload: validatedPayload,
        };
        const batchKey = `fact:${claimId}`;
        if (seenBatchKeys.has(batchKey)) {
          duplicates.push({ index, reason: 'duplicate-in-batch' });
          continue;
        }
        if (existingProposed.some((ev) => sameProposedCandidate(ev, proposal))) {
          duplicates.push({ index, reason: 'duplicate-proposed' });
          continue;
        }
        seenBatchKeys.add(batchKey);
        proposals.push(proposal);
      } catch {
        rejected.push({ index, reason: 'payload-validation-failed' });
      }
      continue;
    }

    if (kind === 'epistemic') {
      const epistemicId = typeof item.epistemicId === 'string' ? item.epistemicId.trim() : '';
      const holderEntityId =
        typeof item.holderEntityId === 'string' ? item.holderEntityId.trim() : '';
      const rawState = typeof item.state === 'string' ? item.state.trim() : '';

      if (!epistemicById.has(epistemicId)) {
        rejected.push({ index, reason: 'unknown-epistemic' });
        continue;
      }
      if (!validEntityIds.has(holderEntityId)) {
        rejected.push({ index, reason: 'unknown-holder-entity' });
        continue;
      }
      if (!HOLDER_STATE_SET.has(rawState)) {
        rejected.push({ index, reason: 'invalid-epistemic-state' });
        continue;
      }
      const state = rawState as EpistemicHolderState;

      // Hard Guardrail 3: Never allow hidden secret `truthMd` inside `perceivedMd`
      let perceivedMd = asNonEmptyString(item.perceivedMd, 2_000);
      if (perceivedMd && containsSecretTruthLeak(perceivedMd, options.secretTruths)) {
        perceivedMd = undefined;
        sanitizedSpoilerCount++;
      }

      const activeHolder = options.replayedState.epistemicStates[epistemicId]?.[holderEntityId];
      if (activeHolder?.state === state) {
        duplicates.push({ index, reason: 'duplicate-confirmed-epistemic' });
        continue;
      }

      const claimId =
        activeHolder?.claimId ?? `ext.ep.${shortHash(`${epistemicId}:${holderEntityId}`)}`;
      const op: NarrativeLedgerOp = activeHolder?.eventId ? 'supersede' : 'assert';
      const supersedesEventId = activeHolder?.eventId ?? null;

      const payload: EpistemicLedgerPayload = {
        kind: 'epistemic',
        epistemicId,
        holderEntityId,
        state,
        ...(perceivedMd ? { perceivedMd } : {}),
        evidenceQuote,
      };

      try {
        validateClaimId(claimId);
        const validatedPayload = validateLedgerPayload('epistemic', op, payload);
        const proposal: ValidatedExtractedProposal = {
          kind: 'epistemic',
          op,
          claimId,
          supersedesEventId,
          payload: validatedPayload,
        };
        const batchKey = `epistemic:${epistemicId}:${holderEntityId}`;
        if (seenBatchKeys.has(batchKey)) {
          duplicates.push({ index, reason: 'duplicate-in-batch' });
          continue;
        }
        if (existingProposed.some((ev) => sameProposedCandidate(ev, proposal))) {
          duplicates.push({ index, reason: 'duplicate-proposed' });
          continue;
        }
        seenBatchKeys.add(batchKey);
        proposals.push(proposal);
      } catch {
        rejected.push({ index, reason: 'payload-validation-failed' });
      }
      continue;
    }

    // kind === 'thread'
    const rawOp = typeof item.op === 'string' ? item.op.trim() : 'assert';
    if (rawOp !== 'assert' && rawOp !== 'resolve') {
      rejected.push({ index, reason: 'unsupported-thread-op' });
      continue;
    }

    if (rawOp === 'resolve') {
      const existingClaimId =
        typeof item.existingClaimId === 'string' ? item.existingClaimId.trim() : '';
      const targetThread = openThreadByClaimId.get(existingClaimId);
      if (!targetThread) {
        rejected.push({ index, reason: 'thread-not-open' });
        continue;
      }
      const resolutionMd = asNonEmptyString(item.resolutionMd, 2_000);
      if (resolutionMd && containsSecretTruthLeak(resolutionMd, options.secretTruths)) {
        rejected.push({ index, reason: 'spoiler-truth-leak' });
        continue;
      }
      const payload: ThreadLedgerPayload = {
        kind: 'thread',
        title: targetThread.title,
        summaryMd: targetThread.summaryMd,
        ...(targetThread.entityIds.length ? { entityIds: targetThread.entityIds } : {}),
        ...(resolutionMd ? { resolutionMd } : {}),
        evidenceQuote,
      };
      try {
        const validatedPayload = validateLedgerPayload('thread', 'resolve', payload);
        const proposal: ValidatedExtractedProposal = {
          kind: 'thread',
          op: 'resolve',
          claimId: targetThread.claimId,
          supersedesEventId: targetThread.eventId,
          payload: validatedPayload,
        };
        const batchKey = `thread:resolve:${targetThread.claimId}`;
        if (seenBatchKeys.has(batchKey)) {
          duplicates.push({ index, reason: 'duplicate-in-batch' });
          continue;
        }
        if (existingProposed.some((ev) => sameProposedCandidate(ev, proposal))) {
          duplicates.push({ index, reason: 'duplicate-proposed' });
          continue;
        }
        seenBatchKeys.add(batchKey);
        proposals.push(proposal);
      } catch {
        rejected.push({ index, reason: 'payload-validation-failed' });
      }
      continue;
    }

    const title = asNonEmptyString(item.title, 200);
    const summaryMd = asNonEmptyString(item.summaryMd, 2_000);
    if (!title || !summaryMd) {
      rejected.push({ index, reason: 'empty-thread-fields' });
      continue;
    }
    if (
      containsSecretTruthLeak(title, options.secretTruths) ||
      containsSecretTruthLeak(summaryMd, options.secretTruths)
    ) {
      rejected.push({ index, reason: 'spoiler-truth-leak' });
      continue;
    }

    const normalizedTitle = normalizeLookupKey(title);
    const alreadyExists =
      options.replayedState.openThreads.some(
        (t) => normalizeLookupKey(t.title) === normalizedTitle
      ) ||
      options.replayedState.resolvedThreads.some(
        (t) => normalizeLookupKey(t.title) === normalizedTitle
      );
    if (alreadyExists) {
      duplicates.push({ index, reason: 'duplicate-confirmed-thread' });
      continue;
    }

    const entityIds = asValidEntityIdList(item.entityIds, validEntityIds);
    const claimId = `ext.thread.${shortHash(normalizedTitle)}`;
    const payload: ThreadLedgerPayload = {
      kind: 'thread',
      title,
      summaryMd,
      ...(entityIds ? { entityIds } : {}),
      evidenceQuote,
    };

    try {
      validateClaimId(claimId);
      const validatedPayload = validateLedgerPayload('thread', 'assert', payload);
      const proposal: ValidatedExtractedProposal = {
        kind: 'thread',
        op: 'assert',
        claimId,
        supersedesEventId: null,
        payload: validatedPayload,
      };
      const batchKey = `thread:assert:${claimId}`;
      if (seenBatchKeys.has(batchKey)) {
        duplicates.push({ index, reason: 'duplicate-in-batch' });
        continue;
      }
      if (existingProposed.some((ev) => sameProposedCandidate(ev, proposal))) {
        duplicates.push({ index, reason: 'duplicate-proposed' });
        continue;
      }
      seenBatchKeys.add(batchKey);
      proposals.push(proposal);
    } catch {
      rejected.push({ index, reason: 'payload-validation-failed' });
    }
  }

  return {
    proposals,
    rejected,
    duplicates,
    sanitizedSpoilerCount,
  };
}
