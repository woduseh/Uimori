import type { InlineBotAssetEntry } from './bot-asset-placement.js';
import type { CastRole, CastSelection, CastSelectionResult } from './cast-selection.js';
import type { CreativePolicy } from './creative-policy.js';
import type { IllustrationCharacterProfile, IllustrationOutfitSlot } from './illustration.js';
import {
  ILLUSTRATION_CHARACTER_GENDERS,
  type IllustrationCharacterGender,
} from './illustration-profiles.js';
import type {
  EpistemicHolderState,
  NarrativeEntityKind,
  VoiceProfile,
} from './narrative-entities.js';
import type {
  FactType,
  NarrativeReadScope,
  NarrativeTimeAnchor,
  PerspectiveOverride,
  ReplayedFact,
} from './narrative-ledger.js';
import type {
  ProjectedScene,
  VisibleDisclosure,
  VisibleEntity,
  VisibleHolderSurface,
  VisibleNarrativeContext,
} from './narrative-visibility.js';
import type { FrozenVisualScene } from './native-visual-scene.js';
import {
  buildNativeVisualCatalog,
  type NativeVisualCatalog,
  type NativeVisualCatalogAudience,
  type NativeVisualEntityLike,
} from './native-visuals.js';
import type { NativeVisualDefinition, NativeWorkDocument } from './native-work.js';
import { isVisibilityRuleAllowed, type VisibilityRuleScope } from './visibility-rule.js';
import type { PackageImage } from './package-images.js';
import { countTextTokens } from './text-tokens.js';
import {
  emptyTranslationGuide,
  TRANSLATION_GUIDE_LIMITS,
  type TranslationGuide,
} from './translation-guide.js';
import type { Resource } from './types.js';
import type { SelectedEntityVoice } from './voice-selection.js';

export type TurnFrameSectionKey =
  | 'perspectiveAndLocation'
  | 'activeCast'
  | 'secondaryCast'
  | 'epistemics'
  | 'ledger'
  | 'visualPalette'
  | 'loadedReferences';

export type TurnFrameSectionMetric = {
  bytes: number;
  tokens: number;
};

export type TurnFrameTelemetry = {
  totalBytes: number;
  totalTokens: number;
  sections: Readonly<Record<TurnFrameSectionKey, TurnFrameSectionMetric>>;
  counts: {
    primaryCast: number;
    secondaryCast: number;
    renderedRelations: number;
    renderedVoiceSeeds: number;
    renderedDisclosures: number;
    renderedKnownFacts?: number;
    renderedDramaticIrony?: number;
    omittedDisclosures?: number;
    renderedSurfaceHolders: number;
    renderedFacts: number;
    renderedOpenThreads: number;
  };
};

export type FrozenNarrativeInput = {
  workId: string;
  workRevision: number;
  isNativeWork: boolean;
  graphDigest: string;
  ledgerDigest: string;
  visibilityKey: string;
  policyKey: string;
  effectivePolicy: CreativePolicy;
  cast: readonly CastSelection[];
  candidates: readonly CastSelection[];
  activeLocationId?: string;
  canonEntityIndexMd: string;
  /** Exact `entity:${workId}:${entityId}` resource IDs rendered inside `canonEntityIndexMd` before the token cutoff. */
  indexedEntityResourceIds?: readonly string[];
  /** Post-visibility short stable reference aliases (`entity:<slug>`) mapped to canonical `entity:${workId}:${entityId}` IDs. */
  entityResourceAliases?: Readonly<Record<string, string>>;
  turnFrameMd: string;
  /** Optional Zone 5 script-projected briefing/hints (never placed in Zones 1–3). */
  scriptContextMd?: string;
  /** Determined by the work's exported hooks, independent of this turn's hook output. */
  scriptStateOwner?: 'script' | 'writer';
  turnFrameTelemetry?: TurnFrameTelemetry;
  loadedResourceIds: readonly string[];
  visibleResources: readonly Resource[];
  /**
   * Separate resource set evaluated under `audience: 'reader'` (excluding 1-shot writer
   * `revealAuthorizations` and writer-only `dramatic_irony` secret relations) whenever it differs
   * from `visibleResources`.
   */
  readerVisibleResources?: readonly Resource[];
  visibleHistory: readonly ProjectedScene[];
  storyUiAssetUrls: Readonly<Record<string, string | null>>;
  allowedVisualImageIds?: readonly string[];
  allowedVisualImageUrls?: readonly string[];
  visualEntities?: readonly NativeVisualEntityLike[];
  visualScene?: FrozenVisualScene;
  inlineBotAssets: readonly InlineBotAssetEntry[];
  povLabel: string;
  inheritedPerspective?: PerspectiveOverride;
  activeCastSummary: readonly { entityId: string; name: string; role: CastRole }[];
  /** Writer-visible known/dramatic-irony disclosure titles only (ZERO truthMd, revealConditionMd, or withheld secret metadata). */
  visibleDisclosureSummary?: readonly {
    title: string;
    mode: 'known' | 'authorized' | 'dramatic_irony';
  }[];
  surfaceOnlyDisclosureCount?: number;
  factCount: number;
  openThreadCount: number;
  hasStrictEpistemics: boolean;
  hasAuthoritativePerspective: boolean;
  readScope?: NarrativeReadScope;
  timeAnchor?: NarrativeTimeAnchor;
  flashbackSceneNumber?: number;
};

const ENTITY_KIND_LABELS: Readonly<Record<NarrativeEntityKind, string>> = {
  character: '인물',
  location: '장소',
  faction: '세력',
  item: '물건',
  rule: '규칙',
  concept: '개념',
};

const CAST_ROLE_LABELS: Readonly<Record<CastRole, string>> = {
  focal: '초점 인물',
  present: '함께 있음',
  remote: '원격 소통',
  mentioned: '언급',
  absent: '부재',
  background: '배경',
};

const FACT_TYPE_LABELS: Readonly<Record<FactType, string>> = {
  possession: '소지품',
  location: '위치',
  injury: '부상·상태',
  status: '상태',
  relationship: '관계',
  event: '사건',
  world: '세계 변화',
};

const EPISTEMIC_HOLDER_STATE_LABELS: Readonly<Record<EpistemicHolderState, string>> = {
  knows: '알고 있음',
  believes: '다르게 믿고 있음',
  suspects: '의심함',
  unaware: '모르고 있음',
};

function formatFactLine(fact: Pick<ReplayedFact, 'factType' | 'textMd'>): string {
  const text = fact.textMd.trim();
  if (fact.factType === 'event') return `- ${text}`;
  const label = FACT_TYPE_LABELS[fact.factType] ?? fact.factType;
  return `- [${label}] ${text}`;
}

const ILLUSTRATION_GENDER_SET = new Set<string>(ILLUSTRATION_CHARACTER_GENDERS);
const MAX_ILLUSTRATION_APPEARANCE_CHARS = 4_000;

export function formatPerspectiveLabel(
  policy: CreativePolicy,
  entitiesById?: ReadonlyMap<string, Pick<VisibleEntity, 'name'>>
): string {
  const { person, distance, focalEntityId, focalCharacterName } = policy.perspective;
  const focalName =
    (focalEntityId ? entitiesById?.get(focalEntityId)?.name : undefined) ?? focalCharacterName;

  if (distance === 'omniscient') return '전지적 작가 시점';
  if (distance === 'objective') return '3인칭 관찰자';

  let base: string;
  if (person === 'first') base = '1인칭';
  else if (person === 'second') base = '2인칭';
  else if (person === 'third') {
    if (distance === 'deep') base = '3인칭 밀착';
    else if (distance === 'limited') base = '3인칭 제한';
    else base = '3인칭';
  } else if (distance === 'deep') {
    base = '3인칭 밀착';
  } else if (distance === 'limited') {
    base = '3인칭 제한';
  } else {
    base = '자동 시점';
  }

  return focalName ? `${base} (${focalName})` : base;
}

const utf8Encoder = new TextEncoder();
const utf8ByteLength = (text: string): number => (text ? utf8Encoder.encode(text).byteLength : 0);

function emptyTurnFrameTelemetry(): TurnFrameTelemetry {
  return {
    totalBytes: 0,
    totalTokens: 0,
    sections: {
      perspectiveAndLocation: { bytes: 0, tokens: 0 },
      activeCast: { bytes: 0, tokens: 0 },
      secondaryCast: { bytes: 0, tokens: 0 },
      epistemics: { bytes: 0, tokens: 0 },
      ledger: { bytes: 0, tokens: 0 },
      visualPalette: { bytes: 0, tokens: 0 },
      loadedReferences: { bytes: 0, tokens: 0 },
    },
    counts: {
      primaryCast: 0,
      secondaryCast: 0,
      renderedRelations: 0,
      renderedVoiceSeeds: 0,
      renderedDisclosures: 0,
      renderedSurfaceHolders: 0,
      renderedFacts: 0,
      renderedOpenThreads: 0,
    },
  };
}

export const MAX_CANON_ENTITY_INDEX_TOKENS = 16_000;
export const STATIC_CANON_SHEET_BUDGET_TOKENS = 8_000;
export const MAX_STATIC_BASELINE_SEEDS_PER_ENTITY = 2;
const CANON_INDEX_ADAPTIVE_SUMMARY_STEPS = [null, 240, 140, 80, 48] as const;

export type PublicBaselineVoiceSeed = {
  id: string;
  title: string;
  textMd: string;
};

export type BuildCanonEntityIndexOptions = {
  publicBaselineSeedsByEntity?: ReadonlyMap<string, readonly PublicBaselineVoiceSeed[]>;
  voiceMode?: CreativePolicy['context']['voice'];
};
export const MAX_CANON_INDEX_ALIASES = 1;
export const MAX_TURN_FRAME_DISCLOSURES = 32;
export const MAX_TURN_FRAME_DISCLOSURE_TOKENS = 4_000;
export const MAX_TURN_FRAME_FACTS = 32;
export const MAX_TURN_FRAME_FACT_TOKENS = 2_400;
const MAX_UNRELATED_BACKGROUND_FACTS = 3;
export const MAX_TURN_FRAME_THREADS = 24;
export const MAX_TURN_FRAME_THREAD_TOKENS = 1_600;

export function entityReferenceKey(
  entity: Pick<VisibleEntity, 'id' | 'slug'>,
  contentId: string
): string {
  const slug = entity.slug.trim();
  return slug ? `entity:${slug}` : `entity:${contentId}:${entity.id}`;
}

export function buildEntityResourceAliases(
  entities: readonly Pick<VisibleEntity, 'id' | 'slug'>[],
  contentId: string
): Record<string, string> {
  const aliases: Record<string, string> = {};
  for (const entity of entities) {
    const slug = entity.slug.trim();
    if (!slug) continue;
    aliases[`entity:${slug}`] = `entity:${contentId}:${entity.id}`;
  }
  return aliases;
}

function compactSingleLine(value: string, maxChars: number): string {
  const flat = value.trim().replace(/\s*\r?\n\s*/gu, ' ');
  if (flat.length <= maxChars) return flat;
  return `${flat.slice(0, maxChars - 1).trimEnd()}…`;
}

function normalizeAliasForDedup(value: string): string {
  return value
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s·•.,:;'"`()[\]{}<>~…—–_-]+/gu, '');
}

/**
 * Picks at most `MAX_CANON_INDEX_ALIASES` (1) representative, non-duplicate alias for `<entity_index>`.
 * Full `entity.aliases` remain intact for auto-casting and `knowledge.search`; omitting redundant
 * search keywords from the static prompt index prevents multi-thousand-token CJK alias bloat on large casts.
 */
export function selectCanonIndexAliases(name: string, aliases: readonly string[]): string[] {
  const normalizedName = normalizeAliasForDedup(name);
  const candidates: string[] = [];
  const seen = new Set<string>();
  for (const raw of aliases) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const normalized = normalizeAliasForDedup(trimmed);
    if (!normalized || normalizedName.includes(normalized) || seen.has(normalized)) continue;
    seen.add(normalized);
    candidates.push(trimmed);
  }
  if (candidates.length === 0) return [];
  const nameHasLatin = /[A-Za-z]/u.test(name);
  const nameHasHangul = /[가-힣]/u.test(name);
  if (nameHasHangul && !nameHasLatin) {
    const latin = candidates.find(
      (c) => /[A-Za-z]/u.test(c) && !/[가-힣\u3040-\u30ff\u4e00-\u9fff]/u.test(c)
    );
    if (latin) return [latin];
  } else if (nameHasLatin && !nameHasHangul) {
    const hangul = candidates.find((c) => /[가-힣]/u.test(c));
    if (hangul) return [hangul];
  } else if (nameHasLatin && nameHasHangul) {
    const readable = candidates.find((c) => /[A-Za-z가-힣]/u.test(c));
    if (readable) return [readable];
  }
  return candidates.slice(0, MAX_CANON_INDEX_ALIASES);
}

function formatAvoidanceLine(avoidanceMd: string): string {
  const avoidance = avoidanceMd.trim();
  if (!avoidance) return '';
  return /^피하는\s*표현\s*[:：]/u.test(avoidance)
    ? avoidance
    : avoidance.includes('\n')
      ? `피하는 표현:\n${avoidance}`
      : `피하는 표현: ${avoidance}`;
}

function formatPublicBaselineVoiceParts(profile: VoiceProfile | undefined): string[] {
  if (!profile) return [];
  const parts: string[] = [];
  if (profile.baselineMd?.trim()) parts.push(profile.baselineMd.trim());
  if (profile.addressFormsMd?.trim()) parts.push(profile.addressFormsMd.trim());
  if (profile.avoidanceMd?.trim()) parts.push(formatAvoidanceLine(profile.avoidanceMd));
  return parts;
}

function indentContinuation(text: string, indent: string): string {
  return text.replace(/\r?\n/gu, `\n${indent}`);
}

function formatCanonIndexTag(entity: Pick<VisibleEntity, 'kind' | 'slug'>): string {
  const kindLabel = ENTITY_KIND_LABELS[entity.kind] ?? entity.kind;
  const slug = entity.slug.trim();
  return slug ? `[${kindLabel} · entity:${slug}]` : `[${kindLabel}]`;
}

function normalizeForEntityDedup(value: string): string {
  return value.trim().replace(/\s+/gu, ' ');
}

function markdownHeadingLevel(line: string): number {
  const match = /^(#{1,6})\s+\S/u.exec(line.trim());
  return match ? match[1]!.length : 0;
}

function pruneEmptyMarkdownHeadings(lines: readonly string[]): string[] {
  const kept: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const level = markdownHeadingLevel(line);
    if (level > 0) {
      let hasBody = false;
      for (let j = i + 1; j < lines.length; j++) {
        const next = lines[j]!;
        if (!next.trim()) continue;
        const nextLevel = markdownHeadingLevel(next);
        if (nextLevel > 0 && nextLevel <= level) break;
        if (nextLevel === 0) {
          hasBody = true;
          break;
        }
      }
      if (!hasBody) continue;
    }
    kept.push(line);
  }
  return kept;
}

/**
 * Losslessly removes lines from `sceneBriefMd` that already appear verbatim in `canonDetailMd`,
 * pruning any orphaned headings while preserving every unique line untouched.
 */
function deduplicateBriefAgainstCanon(sceneBriefMd: string, canonDetailMd: string): string {
  const brief = sceneBriefMd.trim();
  const canon = canonDetailMd.trim();
  if (!brief) return '';
  if (!canon) return brief;
  const canonFlat = normalizeForEntityDedup(canon);
  const canonLines = new Set(
    canon
      .split(/\r?\n/u)
      .map((line) => normalizeForEntityDedup(line))
      .filter(Boolean)
  );
  const keptLines: string[] = [];
  for (const rawLine of brief.split(/\r?\n/u)) {
    const norm = normalizeForEntityDedup(rawLine);
    if (!norm) {
      if (keptLines.length > 0 && keptLines[keptLines.length - 1] !== '') {
        keptLines.push('');
      }
      continue;
    }
    if (canonLines.has(norm) || (norm.length >= 24 && canonFlat.includes(norm))) {
      continue;
    }
    keptLines.push(rawLine);
  }
  const pruned = pruneEmptyMarkdownHeadings(keptLines);
  const collapsed: string[] = [];
  for (const line of pruned) {
    if (!line.trim()) {
      if (collapsed.length > 0 && collapsed[collapsed.length - 1] !== '') {
        collapsed.push('');
      }
    } else {
      collapsed.push(line);
    }
  }
  while (collapsed.length > 0 && collapsed[collapsed.length - 1] === '') {
    collapsed.pop();
  }
  return collapsed.join('\n').trim();
}

/**
 * Renders a deterministic, cache-stable static `<entity_index>` strictly over post-visibility entities
 * within `MAX_CANON_ENTITY_INDEX_TOKENS`, returning both the markdown and the exact entity IDs included
 * before the cutoff. For standard-sized works whose complete non-secret sheets (`summaryMd` + `sceneBriefMd` +
 * public baseline `voiceProfile` + untargeted public baseline `voiceSeeds`) fit within
 * `STATIC_CANON_SHEET_BUDGET_TOKENS` (`8_000`), places full character/location sheets directly in static
 * Zone 2 so the frontier writer model sees every character's brief and baseline voice without regex gatekeeping
 * or per-turn prefix-cache churn. Large casts automatically fall back to adaptive Tier-0 `<entity_index>`.
 */
export function buildCanonEntityIndex(
  visible: VisibleNarrativeContext,
  options: BuildCanonEntityIndexOptions = {}
): {
  markdown: string;
  indexedEntityIds: string[];
  indexedSummaryEntityIds: string[];
  fullySummarizedIds: string[];
  staticSheetEntityIds: string[];
  staticBaselineSeedIds: string[];
} {
  if (!visible.entities.length) {
    return {
      markdown: '',
      indexedEntityIds: [],
      indexedSummaryEntityIds: [],
      fullySummarizedIds: [],
      staticSheetEntityIds: [],
      staticBaselineSeedIds: [],
    };
  }

  const voiceEnabled = options.voiceMode !== 'off';
  const baselineSeedsEnabled =
    options.voiceMode === undefined || options.voiceMode === 'situational';
  const hasEnrichableSheetContent = visible.entities.some((entity) => {
    const brief = entity.sceneBriefMd.trim();
    if (brief.length > 0 && brief !== entity.summaryMd.trim()) return true;
    if (voiceEnabled && formatPublicBaselineVoiceParts(entity.voiceProfile).length > 0) return true;
    if (
      voiceEnabled &&
      baselineSeedsEnabled &&
      (options.publicBaselineSeedsByEntity?.get(entity.id)?.length ?? 0) > 0
    ) {
      return true;
    }
    return false;
  });

  if (hasEnrichableSheetContent) {
    const lines: string[] = ['<entity_index>'];
    const indexedEntityIds: string[] = [];
    const withSummaryIds: string[] = [];
    const staticBaselineSeedIds: string[] = [];

    for (const entity of visible.entities) {
      const shownAliases = selectCanonIndexAliases(entity.name, entity.aliases);
      const aliasText = shownAliases.length ? ` (별칭: ${shownAliases.join(', ')})` : '';
      const tag = formatCanonIndexTag(entity);
      const rawFlatSummary = entity.summaryMd.trim().replace(/\s*\r?\n\s*/gu, ' ');
      lines.push(
        rawFlatSummary
          ? `- **${entity.name}**${aliasText} ${tag}: ${rawFlatSummary}`
          : `- **${entity.name}**${aliasText} ${tag}`
      );
      indexedEntityIds.push(entity.id);
      if (rawFlatSummary) withSummaryIds.push(entity.id);

      const brief = entity.sceneBriefMd.trim();
      if (brief && brief !== entity.summaryMd.trim()) {
        lines.push(`  - 장면 브리프: ${indentContinuation(brief, '    ')}`);
      }
      if (voiceEnabled) {
        const voiceParts = formatPublicBaselineVoiceParts(entity.voiceProfile);
        if (voiceParts.length > 0) {
          const joinedVoice = voiceParts.some((part) => part.includes('\n'))
            ? voiceParts.join('\n')
            : voiceParts.join(' / ');
          lines.push(`  - 기본 말투: ${indentContinuation(joinedVoice, '    ')}`);
        }
        if (baselineSeedsEnabled) {
          const seeds = (options.publicBaselineSeedsByEntity?.get(entity.id) ?? []).slice(
            0,
            MAX_STATIC_BASELINE_SEEDS_PER_ENTITY
          );
          for (const seed of seeds) {
            const text = seed.textMd.trim();
            if (!text) continue;
            const title = seed.title.trim();
            lines.push(
              title
                ? `  - 말투 예문 (${title}): ${indentContinuation(text, '    ')}`
                : `  - 말투 예문: ${indentContinuation(text, '    ')}`
            );
            staticBaselineSeedIds.push(seed.id);
          }
        }
      }
    }

    lines.push('</entity_index>');
    const enrichedMarkdown = lines.join('\n');
    if (countTextTokens(enrichedMarkdown) <= STATIC_CANON_SHEET_BUDGET_TOKENS) {
      return {
        markdown: enrichedMarkdown,
        indexedEntityIds,
        indexedSummaryEntityIds: withSummaryIds,
        fullySummarizedIds: [...withSummaryIds],
        staticSheetEntityIds: [...indexedEntityIds],
        staticBaselineSeedIds,
      };
    }
  }

  const budgetLimit = MAX_CANON_ENTITY_INDEX_TOKENS - 40;
  const wrapperTokens = countTextTokens('<entity_index>\n</entity_index>');

  const attemptBuild = (summaryMaxChars: number | null) => {
    const lines: string[] = ['<entity_index>'];
    const indexedEntityIds: string[] = [];
    const indexedSummaryEntityIds: string[] = [];
    const fullySummarizedIds: string[] = [];
    let usedTokens = wrapperTokens;

    for (const entity of visible.entities) {
      const shownAliases = selectCanonIndexAliases(entity.name, entity.aliases);
      const aliasText = shownAliases.length ? ` (별칭: ${shownAliases.join(', ')})` : '';
      const tag = formatCanonIndexTag(entity);
      const rawFlatSummary = entity.summaryMd.trim().replace(/\s*\r?\n\s*/gu, ' ');
      const summary =
        summaryMaxChars !== null
          ? compactSingleLine(entity.summaryMd, summaryMaxChars)
          : rawFlatSummary;
      const summaryTruncated = summaryMaxChars !== null && rawFlatSummary.length > summaryMaxChars;
      const fullLine = summary
        ? `- **${entity.name}**${aliasText} ${tag}: ${summary}`
        : `- **${entity.name}**${aliasText} ${tag}`;
      const minimalLine = `- **${entity.name}**${aliasText} ${tag}`;
      const fullCost = countTextTokens(fullLine);
      if (usedTokens + fullCost <= budgetLimit) {
        lines.push(fullLine);
        usedTokens += fullCost;
        indexedEntityIds.push(entity.id);
        if (summary) {
          indexedSummaryEntityIds.push(entity.id);
          if (!summaryTruncated) fullySummarizedIds.push(entity.id);
        }
        continue;
      }
      const minCost = countTextTokens(minimalLine);
      if (usedTokens + minCost <= budgetLimit) {
        lines.push(minimalLine);
        usedTokens += minCost;
        indexedEntityIds.push(entity.id);
        continue;
      }
      break;
    }

    const omitted = visible.entities.length - indexedEntityIds.length;
    if (omitted > 0) {
      lines.push(`- 외 ${omitted}개 항목은 knowledge.search로 조회 가능.`);
    }
    lines.push('</entity_index>');
    return {
      markdown: lines.join('\n'),
      indexedEntityIds,
      indexedSummaryEntityIds,
      fullySummarizedIds,
      staticSheetEntityIds: [] as string[],
      staticBaselineSeedIds: [] as string[],
    };
  };

  let best = attemptBuild(null);
  if (
    best.indexedEntityIds.length === visible.entities.length &&
    best.fullySummarizedIds.length ===
      visible.entities.filter((e) => e.summaryMd.trim().length > 0).length
  ) {
    return best;
  }
  const expectedWithSummary = visible.entities.filter((e) => e.summaryMd.trim().length > 0).length;
  for (const maxChars of CANON_INDEX_ADAPTIVE_SUMMARY_STEPS.slice(1)) {
    const candidate = attemptBuild(maxChars);
    best = candidate;
    if (
      candidate.indexedEntityIds.length === visible.entities.length &&
      candidate.indexedSummaryEntityIds.length === expectedWithSummary
    ) {
      return candidate;
    }
  }
  return best;
}

export function renderCanonEntityIndex(visible: VisibleNarrativeContext): string {
  return buildCanonEntityIndex(visible).markdown;
}

/**
 * Returns a catalog keep-predicate that omits ONLY the entity resources actually rendered
 * inside `<entity_index>`, leaving overflow secondary entities and non-entity resources visible.
 */
export function createIndexedEntityCatalogFilter(
  narrative:
    | Pick<FrozenNarrativeInput, 'canonEntityIndexMd' | 'indexedEntityResourceIds'>
    | undefined
): ((item: { id: string; sourceKind?: string }) => boolean) | null {
  if (!narrative?.canonEntityIndexMd.trim()) return null;
  const indexedIds = narrative.indexedEntityResourceIds
    ? new Set(narrative.indexedEntityResourceIds)
    : null;
  return (item) => {
    if (!(item.sourceKind === 'narrative-entity' && item.id.startsWith('entity:'))) {
      return true;
    }
    return indexedIds ? !indexedIds.has(item.id) : false;
  };
}

function renderVoiceProfileLines(
  voice: SelectedEntityVoice,
  options: { includeInteriority: boolean; includePublicBaseline?: boolean }
): string[] {
  const profile = voice.voiceProfile;
  if (!profile) return [];
  const includePublicBaseline = options.includePublicBaseline !== false;
  const parts: string[] = [];
  if (includePublicBaseline && profile.baselineMd?.trim()) parts.push(profile.baselineMd.trim());
  if (options.includeInteriority && profile.interiorityMd?.trim()) {
    parts.push(profile.interiorityMd.trim());
  }
  if (includePublicBaseline && profile.addressFormsMd?.trim()) {
    parts.push(profile.addressFormsMd.trim());
  }
  if (includePublicBaseline && profile.avoidanceMd?.trim()) {
    parts.push(formatAvoidanceLine(profile.avoidanceMd));
  }
  if (!parts.length) return [];
  return ['#### 평소의 말투와 경향 (참고)', parts.join('\n\n')];
}

export function renderNarrativeTurnFrame(
  visible: VisibleNarrativeContext,
  castResult: CastSelectionResult,
  voices: readonly SelectedEntityVoice[],
  policy: CreativePolicy,
  contentId: string,
  options: {
    request?: string;
    flashback?: { sceneNumber: number; sourceId: string | null };
    visualPaletteMd?: string;
    /** Entity IDs whose complete, untruncated summaryMd is already cached in Zone 2 `<entity_index>`. */
    fullySummarizedIds?: Iterable<string>;
    /** Entity IDs whose full sceneBriefMd and public baseline voiceProfile are already cached in Zone 2 `<entity_index>`. */
    staticSheetEntityIds?: Iterable<string>;
    /** Untargeted public baseline voice seed IDs already cached in Zone 2 `<entity_index>`. */
    staticBaselineSeedIds?: Iterable<string>;
    canonDocumentsMd?: string;
    sceneStateMd?: string;
  } = {}
): {
  turnFrameMd: string;
  loadedResourceIds: string[];
  hasOmittedLedgerItems: boolean;
  telemetry: TurnFrameTelemetry;
} {
  const entitiesById = new Map(visible.entities.map((entity) => [entity.id, entity]));
  const voicesByEntity = new Map(voices.map((voice) => [voice.entityId, voice]));
  const relationsById = new Map(visible.relations.map((rel) => [rel.id, rel]));
  const activeRelations = castResult.activeRelationIds
    .map((id) => relationsById.get(id))
    .filter((rel): rel is NonNullable<typeof rel> => Boolean(rel));

  const primaryCast = castResult.cast.filter(
    (entry) => entry.role === 'focal' || entry.role === 'present' || entry.role === 'remote'
  );
  const secondaryCast = castResult.cast.filter(
    (entry) => entry.role === 'mentioned' || entry.role === 'absent'
  );
  const visualPaletteMd = options.visualPaletteMd?.trim() ?? '';
  const canonDocumentsMd = options.canonDocumentsMd?.trim() ?? '';
  const sceneStateMd = options.sceneStateMd?.trim() ?? '';

  const hasSceneContent =
    primaryCast.length > 0 ||
    secondaryCast.length > 0 ||
    castResult.candidates.length > 0 ||
    castResult.activeLocationId !== undefined ||
    visible.disclosures.length > 0 ||
    visible.facts.length > 0 ||
    visible.openThreads.length > 0 ||
    options.flashback !== undefined ||
    visualPaletteMd.length > 0 ||
    canonDocumentsMd.length > 0 ||
    sceneStateMd.length > 0;

  if (!hasSceneContent) {
    return {
      turnFrameMd: '',
      loadedResourceIds: [],
      hasOmittedLedgerItems: false,
      telemetry: emptyTurnFrameTelemetry(),
    };
  }

  const indexedSummarySet = new Set<string>(
    options.fullySummarizedIds !== undefined
      ? options.fullySummarizedIds
      : buildCanonEntityIndex(visible).fullySummarizedIds
  );
  const staticSheetSet = new Set<string>(options.staticSheetEntityIds ?? []);
  const staticSeedSet = new Set<string>(options.staticBaselineSeedIds ?? []);

  const activeCastIds = new Set(primaryCast.map((member) => member.entityId));
  const secondaryCastIds = new Set(secondaryCast.map((member) => member.entityId));
  const focalId = visible.scope.focalEntityId;
  const activeLocId = castResult.activeLocationId;
  const isOmniscient =
    visible.scope.narration === 'omniscient' || policy.perspective.distance === 'omniscient';

  const sections: string[] = [];
  const sectionMetrics: Record<TurnFrameSectionKey, TurnFrameSectionMetric> = {
    perspectiveAndLocation: { bytes: 0, tokens: 0 },
    activeCast: { bytes: 0, tokens: 0 },
    secondaryCast: { bytes: 0, tokens: 0 },
    epistemics: { bytes: 0, tokens: 0 },
    ledger: { bytes: 0, tokens: 0 },
    visualPalette: { bytes: 0, tokens: 0 },
    loadedReferences: { bytes: 0, tokens: 0 },
  };
  const pushSection = (key: TurnFrameSectionKey, text: string) => {
    sections.push(text);
    sectionMetrics[key] = {
      bytes: utf8ByteLength(text),
      tokens: countTextTokens(text),
    };
  };

  const loadedResourceIds: string[] = [];
  const manifestItems: string[] = [];
  let hasOmittedLedgerItems = false;
  let hasOmittedEpistemics = false;
  let renderedRelations = 0;
  let renderedVoiceSeeds = 0;
  let renderedDisclosures = 0;
  let renderedKnownFacts = 0;
  let renderedDramaticIrony = 0;
  let omittedDisclosures = 0;
  let renderedSurfaceHolders = 0;
  let renderedFacts = 0;
  let renderedOpenThreads = 0;

  // 1. Perspective & Staging Header (omit '- 시점: 자동 시점' when auto without focal override)
  const hasExplicitPerspective =
    policy.perspective.person !== 'auto' ||
    policy.perspective.distance !== 'auto' ||
    Boolean(policy.perspective.focalEntityId) ||
    Boolean(policy.perspective.focalCharacterName);
  const headerLines: string[] = [];
  if (hasExplicitPerspective) {
    headerLines.push(`- 시점: ${formatPerspectiveLabel(policy, entitiesById)}`);
  }
  if (policy.perspective.unreliableNarrator) {
    headerLines.push('- 서술 특성: 믿을 수 없는 서술자');
  }
  if (options.flashback) {
    headerLines.push(
      options.flashback.sourceId === null
        ? '- 시간 기준: 회상 장면 (이야기 시작 전 초기 설정 기준)'
        : `- 시간 기준: 회상 장면 (${options.flashback.sceneNumber}장 직후 시점의 인식과 관계 기준)`
    );
  }
  if (castResult.activeLocationId) {
    const location = entitiesById.get(castResult.activeLocationId);
    if (location) {
      const locSummary = location.summaryMd.trim();
      const showLocSummary = locSummary.length > 0 && !indexedSummarySet.has(location.id);
      headerLines.push(
        showLocSummary
          ? `- 현재 장소: ${location.name} — ${locSummary}`
          : `- 현재 장소: ${location.name}`
      );
      if (location.sceneBriefMd.trim() && !staticSheetSet.has(location.id)) {
        headerLines.push(`  - 장소 참고: ${location.sceneBriefMd.trim()}`);
      }
      const locResId = `entity:${contentId}:${location.id}`;
      const locRefKey = entityReferenceKey(location, contentId);
      const locHasDetail = location.canonDetailMd.trim().length > 0;
      manifestItems.push(
        locHasDetail
          ? `- ${location.name} · 장소 설정 (상세 설정: \`${locRefKey}\`)`
          : `- ${location.name} · 장소 설정`
      );
      if (!locHasDetail) {
        loadedResourceIds.push(locResId);
      }
    }
  }
  if (headerLines.length > 0) {
    pushSection('perspectiveAndLocation', ['## 시점과 장면 구도', ...headerLines].join('\n'));
  }

  // 2. Active Scene Cast (Tier 0/Tier 1 + Visible Relations + Situational Voice)
  if (primaryCast.length > 0) {
    const castBlocks: string[] = ['## 현재 장면의 인물'];
    const emittedMutualRelationIds = new Set<string>();
    const emittedMutualVoiceHints = new Map<string, Set<string>>();

    for (const member of primaryCast) {
      const entity = entitiesById.get(member.entityId);
      if (!entity) continue;
      // Sia #7: Reserve strong role labels ("함께 있음" / "원격 소통") for high-confidence evidence;
      // use calm neutral reference framing when confidence is medium/low.
      const heading =
        member.confidence === 'high' || member.role === 'focal'
          ? `### ${entity.name} (${CAST_ROLE_LABELS[member.role]})`
          : `### ${entity.name} (참고)`;
      const lines: string[] = [heading];
      const entitySheetCachedInStaticZone = staticSheetSet.has(entity.id);
      if (!entitySheetCachedInStaticZone) {
        const hasBrief = entity.sceneBriefMd.trim().length > 0;
        // Sia #6: Avoid repeating exact same summaryMd in Turn Frame when sceneBriefMd already provides
        // the scene brief (summaryMd is already present in Canon's <entity_index>).
        if (hasBrief) {
          lines.push(entity.sceneBriefMd.trim());
        } else if (entity.summaryMd.trim()) {
          lines.push(entity.summaryMd.trim());
        }
      }

      // Visible pairwise relations involving this character (deduplicating mutual relations once across cast,
      // and omitting voiceHintMd for non-active partners).
      const candidateMemberRelations = activeRelations.filter(
        (rel) =>
          rel.fromEntityId === entity.id ||
          (rel.direction === 'mutual' && rel.toEntityId === entity.id)
      );
      const memberRelations: typeof candidateMemberRelations = [];
      const shownRelationPartners = new Set<string>();
      for (const rel of candidateMemberRelations) {
        if (rel.direction === 'mutual' && emittedMutualRelationIds.has(rel.id)) {
          continue;
        }
        memberRelations.push(rel);
      }
      if (memberRelations.length > 0) {
        lines.push('', '#### 관계 참고');
        for (const rel of memberRelations) {
          if (rel.direction === 'mutual') {
            emittedMutualRelationIds.add(rel.id);
          }
          const otherId = rel.fromEntityId === entity.id ? rel.toEntityId : rel.fromEntityId;
          const otherName = entitiesById.get(otherId)?.name ?? otherId;
          const summary = rel.summaryMd.trim();
          lines.push(
            summary
              ? `- ${otherName}과의 관계 (${rel.relationKind}): ${summary}`
              : `- ${otherName}과의 관계 (${rel.relationKind})`
          );
          renderedRelations++;
          const voiceHint = rel.voiceHintMd.trim();
          if (voiceHint && activeCastIds.has(otherId)) {
            lines.push(`  - 말투 참고: ${voiceHint}`);
            shownRelationPartners.add(otherId);
            if (rel.direction === 'mutual') {
              const reverseKey = `${otherId}\0${entity.id}`;
              let hintSet = emittedMutualVoiceHints.get(reverseKey);
              if (!hintSet) {
                hintSet = new Set<string>();
                emittedMutualVoiceHints.set(reverseKey, hintSet);
              }
              hintSet.add(voiceHint);
            }
          }
        }
      }

      const voice = voicesByEntity.get(entity.id);
      const includeInteriority = member.role === 'focal' || isOmniscient;
      const profileLines = voice
        ? renderVoiceProfileLines(voice, {
            includeInteriority,
            includePublicBaseline: !entitySheetCachedInStaticZone,
          })
        : [];
      const dynamicSeeds = voice
        ? staticSeedSet.size > 0
          ? voice.seeds.filter((seed) => !staticSeedSet.has(seed.id))
          : voice.seeds
        : [];
      if (voice) {
        if (profileLines.length > 0) {
          lines.push('', ...profileLines);
        }
        // Include any active-partner relation voice hints not already emitted under memberRelations
        const extraHints = voice.relationVoiceHints.filter((hint) => {
          if (!activeCastIds.has(hint.partnerId)) return false;
          if (shownRelationPartners.has(hint.partnerId)) return false;
          const alreadyEmittedMutual = emittedMutualVoiceHints
            .get(`${entity.id}\0${hint.partnerId}`)
            ?.has(hint.hintMd.trim());
          return !alreadyEmittedMutual;
        });
        if (extraHints.length > 0) {
          lines.push('', '#### 상대별 말투 참고');
          for (const hint of extraHints) {
            lines.push(`- ${hint.partnerName}에게: ${hint.hintMd.trim()}`);
          }
        }
        if (dynamicSeeds.length > 0) {
          lines.push('', '#### 말투·문체 참고 예문');
          for (const seed of dynamicSeeds) {
            if (seed.title.trim()) lines.push(`##### ${seed.title.trim()}`);
            lines.push(seed.textMd.trim());
            renderedVoiceSeeds++;
          }
        }
      }

      castBlocks.push(lines.join('\n'));

      const resourceId = `entity:${contentId}:${entity.id}`;
      const refKey = entityReferenceKey(entity, contentId);
      const hasCanonDetail = entity.canonDetailMd.trim().length > 0;
      const summaryParts: string[] = ['장면 브리프'];
      if (candidateMemberRelations.length > 0) summaryParts.push('관계');
      const hasCachedPublicVoice =
        entitySheetCachedInStaticZone &&
        formatPublicBaselineVoiceParts(voice?.voiceProfile).length > 0;
      if (voice && (voice.seeds.length > 0 || profileLines.length > 0 || hasCachedPublicVoice)) {
        summaryParts.push('말투');
      }
      const descLabel = summaryParts.join('·');
      manifestItems.push(
        hasCanonDetail
          ? `- ${entity.name} · ${descLabel} (상세 설정: \`${refKey}\`)`
          : `- ${entity.name} · ${descLabel}`
      );
      if (!hasCanonDetail) {
        loadedResourceIds.push(resourceId);
      }
    }
    pushSection('activeCast', castBlocks.join('\n\n'));
  }

  // 3. Mentioned / Absent / Conservative Candidates (Tier 0 only — zero voice seeds, no duplicate cached summary)
  if (secondaryCast.length > 0 || castResult.candidates.length > 0) {
    const refLines: string[] = ['## 언급·부재 인물 참고'];
    for (const member of secondaryCast) {
      const entity = entitiesById.get(member.entityId);
      if (!entity) continue;
      const summary = indexedSummarySet.has(entity.id) ? '' : entity.summaryMd.trim();
      const roleTag = member.confidence === 'high' ? CAST_ROLE_LABELS[member.role] : '참고';
      refLines.push(
        summary ? `- ${entity.name} (${roleTag}): ${summary}` : `- ${entity.name} (${roleTag})`
      );
    }
    for (const candidate of castResult.candidates) {
      const entity = entitiesById.get(candidate.entityId);
      if (!entity) continue;
      const reason = candidate.evidence[0]?.detail ?? '장면 흐름상 연관 가능성';
      const summary = indexedSummarySet.has(entity.id) ? '' : entity.summaryMd.trim();
      refLines.push(
        summary
          ? `- 함께 있을 가능성이 있는 인물 (참고): ${entity.name} — ${reason} (${summary})`
          : `- 함께 있을 가능성이 있는 인물 (참고): ${entity.name} — ${reason}`
      );
    }
    pushSection('secondaryCast', refLines.join('\n'));
  }

  const requestTokens = (options.request ?? '')
    .normalize('NFKC')
    .toLowerCase()
    .split(/[\s,.!?;:'"“”‘’()[\]{}<>~…—–-]+/u)
    .filter((token) => token.length >= 2);
  const requestTokenSet = new Set(requestTokens);
  const activeCastNames = primaryCast
    .map((member) => entitiesById.get(member.entityId)?.name?.normalize('NFKC').toLowerCase())
    .filter((name): name is string => Boolean(name && name.length >= 2));

  // 4. Epistemic Surfaces & Disclosures (strict scene-participant holder scoping, score > 0 filter,
  //    rendered-only tokenCost accounting, ZERO nagging warnings!)
  if (visible.disclosures.length > 0) {
    const sceneParticipantIds = new Set<string>(activeCastIds);
    if (focalId) sceneParticipantIds.add(focalId);
    const focalName = focalId ? (entitiesById.get(focalId)?.name ?? '초점 인물') : '초점 인물';

    type RenderedSurfaceEntry = {
      surface: VisibleHolderSurface;
      focalPerception?: string;
      observable?: string;
      clue?: string;
      lines: string[];
    };

    const renderSurfaceEntry = (surface: VisibleHolderSurface): RenderedSurfaceEntry | null => {
      const holderName = entitiesById.get(surface.holderEntityId)?.name ?? surface.holderEntityId;
      const lines: string[] = [];
      let focalPerception: string | undefined;
      let observable: string | undefined;
      let clue: string | undefined;

      if (surface.perceivedMd?.trim() && surface.holderEntityId === focalId) {
        focalPerception = `- ${surface.perceivedMd.trim()}`;
        lines.push(focalPerception);
      }
      const outward = [surface.coverStoryMd?.trim(), surface.observableBehaviorMd?.trim()]
        .filter(Boolean)
        .join(' / ');
      if (outward) {
        observable = `- ${holderName}: ${outward}`;
        lines.push(observable);
      }
      if (surface.permittedCluesMd?.trim()) {
        clue = `- ${holderName} (드러날 수 있는 단서): ${surface.permittedCluesMd.trim()}`;
        lines.push(clue);
      }
      if (lines.length === 0) return null;
      return {
        surface,
        ...(focalPerception ? { focalPerception } : {}),
        ...(observable ? { observable } : {}),
        ...(clue ? { clue } : {}),
        lines,
      };
    };

    const renderKnownFactLines = (
      disclosure: Extract<VisibleDisclosure, { kind: 'known-fact' }>
    ): { authorizedLines: string[]; knownFactLines: string[]; allLines: string[] } => {
      if (disclosure.authorizedForTurn) {
        const lines: string[] = [`- ${disclosure.title}: ${disclosure.truthMd.trim()}`];
        if (disclosure.intendedRecipients?.length) {
          const names = disclosure.intendedRecipients.map((id) => entitiesById.get(id)?.name ?? id);
          lines.push(`  - 공개 대상 참고: ${names.join(', ')}`);
        }
        lines.push('  - 장면의 자연스러운 흐름에 따라 공개 여부와 시점을 판단한다.');
        return { authorizedLines: lines, knownFactLines: [], allLines: lines };
      }

      const lines: string[] = [`- ${disclosure.title}: ${disclosure.truthMd.trim()}`];
      if (disclosure.authorizedShareForTurn) {
        if (disclosure.intendedRecipients?.length) {
          const names = disclosure.intendedRecipients.map((id) => entitiesById.get(id)?.name ?? id);
          lines.push(
            `  - 이번 장면에서 ${names.join(', ')}에게 털어놓거나 밝힐 수 있음 (선택 — 장면의 자연스러운 흐름에 따라 여부와 시점을 판단한다.)`
          );
        } else {
          lines.push(
            '  - 이번 장면에서 상대에게 밝힐 수 있음 (선택 — 장면의 자연스러운 흐름에 따라 여부와 시점을 판단한다.)'
          );
        }
      }
      if (visible.scope.narration === 'omniscient' && disclosure.holderStates?.length) {
        for (const holder of disclosure.holderStates) {
          if (holder.state === 'knows' && !holder.perceivedMd?.trim()) continue;
          const holderName = entitiesById.get(holder.holderEntityId)?.name ?? holder.holderEntityId;
          const stateLabel = EPISTEMIC_HOLDER_STATE_LABELS[holder.state] ?? holder.state;
          const detail = holder.perceivedMd?.trim()
            ? `${stateLabel} — ${holder.perceivedMd.trim()}`
            : stateLabel;
          lines.push(`  - ${holderName}의 인식: ${detail}`);
        }
      }
      return { authorizedLines: [], knownFactLines: lines, allLines: lines };
    };

    const scoreDisclosure = (disclosure: VisibleDisclosure, index: number) => {
      let score = 0;
      let mandatory = false;
      const entityRefs = new Set<string>();
      const renderedLines: string[] = [];
      let renderedSurfaces: RenderedSurfaceEntry[] = [];
      let renderedKnown:
        | { authorizedLines: string[]; knownFactLines: string[]; allLines: string[] }
        | undefined;
      let renderedIronyLines: string[] = [];

      if (disclosure.kind === 'surface-only') {
        renderedSurfaces = disclosure.holderSurfaces
          .filter((surface) => sceneParticipantIds.has(surface.holderEntityId))
          .map(renderSurfaceEntry)
          .filter((entry): entry is RenderedSurfaceEntry => entry !== null);
        if (renderedSurfaces.length === 0) {
          return {
            disclosure,
            index,
            score: 0,
            mandatory: false,
            tokenCost: 0,
            renderedSurfaces,
            renderedKnown,
            renderedIronyLines,
          };
        }
        for (const entry of renderedSurfaces) {
          entityRefs.add(entry.surface.holderEntityId);
          renderedLines.push(...entry.lines);
        }
      } else if (disclosure.kind === 'known-fact') {
        if (disclosure.subjectEntityId) entityRefs.add(disclosure.subjectEntityId);
        if (disclosure.authorizedForTurn || disclosure.authorizedShareForTurn) {
          score += 1000;
          mandatory = true;
        }
        for (const recipient of disclosure.intendedRecipients ?? []) entityRefs.add(recipient);
        for (const holder of disclosure.holderStates ?? []) {
          entityRefs.add(holder.holderEntityId);
        }
        renderedKnown = renderKnownFactLines(disclosure);
        renderedLines.push(...renderedKnown.allLines);
      } else {
        if (disclosure.subjectEntityId) entityRefs.add(disclosure.subjectEntityId);
        renderedIronyLines = [`- 사실 (${disclosure.title}): ${disclosure.truthMd.trim()}`];
        if (disclosure.focalPerceivedMd?.trim()) {
          if (focalId) entityRefs.add(focalId);
          renderedIronyLines.push(`  - ${focalName}의 인식: ${disclosure.focalPerceivedMd.trim()}`);
        }
        renderedLines.push(...renderedIronyLines);
        renderedSurfaces = disclosure.holderSurfaces
          .filter((surface) => sceneParticipantIds.has(surface.holderEntityId))
          .map(renderSurfaceEntry)
          .filter((entry): entry is RenderedSurfaceEntry => entry !== null);
        for (const entry of renderedSurfaces) {
          entityRefs.add(entry.surface.holderEntityId);
          renderedLines.push(...entry.lines);
        }
      }

      if ([...entityRefs].some((id) => activeCastIds.has(id))) score += 100;
      if (focalId && entityRefs.has(focalId)) score += 40;
      if (activeLocId && entityRefs.has(activeLocId)) score += 80;
      if ([...entityRefs].some((id) => secondaryCastIds.has(id))) score += 30;
      const normalizedText = renderedLines.join(' ').normalize('NFKC').toLowerCase();
      if (activeCastNames.some((name) => normalizedText.includes(name))) score += 60;
      if (requestTokenSet.size > 0) {
        for (const token of requestTokenSet) {
          if (normalizedText.includes(token)) {
            score += 25;
            break;
          }
        }
      }
      if (disclosure.kind !== 'surface-only' && entityRefs.size === 0) score += 15;
      const tokenCost = Math.max(1, countTextTokens(renderedLines.join('\n')));
      return {
        disclosure,
        index,
        score,
        mandatory,
        tokenCost,
        renderedSurfaces,
        renderedKnown,
        renderedIronyLines,
      };
    };

    const scoredDisclosures = visible.disclosures.map(scoreDisclosure);
    const orderedDisclosures = [...scoredDisclosures].sort(
      (a, b) =>
        (a.mandatory !== b.mandatory ? (a.mandatory ? -1 : 1) : 0) ||
        b.score - a.score ||
        a.index - b.index
    );

    const chosenDisclosures: typeof scoredDisclosures = [];
    let disclosureTokens = 0;
    for (const item of orderedDisclosures) {
      if (!item.mandatory) {
        if (item.disclosure.kind === 'surface-only' && item.score <= 0) continue;
        if (chosenDisclosures.length >= MAX_TURN_FRAME_DISCLOSURES) continue;
        if (
          chosenDisclosures.length > 0 &&
          disclosureTokens + item.tokenCost > MAX_TURN_FRAME_DISCLOSURE_TOKENS
        ) {
          continue;
        }
      }
      disclosureTokens += item.tokenCost;
      chosenDisclosures.push(item);
    }
    chosenDisclosures.sort((a, b) => a.index - b.index);

    const chosenSet = new Set(chosenDisclosures.map((item) => item.index));
    const omittedKnownCount = scoredDisclosures.filter(
      (item) => !chosenSet.has(item.index) && item.disclosure.kind !== 'surface-only'
    ).length;
    if (omittedKnownCount > 0) {
      hasOmittedEpistemics = true;
      hasOmittedLedgerItems = true;
    }

    const epistemicBlocks: string[] = [];
    const focalPerceptions: string[] = [];
    const observableLines: string[] = [];
    const clueLines: string[] = [];
    const ironyLines: string[] = [];
    const authorizedLines: string[] = [];
    const knownFactLines: string[] = [];

    const appendRenderedSurfaces = (entries: readonly RenderedSurfaceEntry[]) => {
      for (const entry of entries) {
        renderedSurfaceHolders++;
        if (entry.focalPerception) focalPerceptions.push(entry.focalPerception);
        if (entry.observable) observableLines.push(entry.observable);
        if (entry.clue) clueLines.push(entry.clue);
      }
    };

    for (const item of chosenDisclosures) {
      renderedDisclosures++;
      if (item.disclosure.kind === 'surface-only') {
        appendRenderedSurfaces(item.renderedSurfaces);
      } else if (item.disclosure.kind === 'dramatic-irony') {
        renderedDramaticIrony++;
        ironyLines.push(...item.renderedIronyLines);
        appendRenderedSurfaces(item.renderedSurfaces);
      } else if (item.renderedKnown) {
        renderedKnownFacts++;
        authorizedLines.push(...item.renderedKnown.authorizedLines);
        knownFactLines.push(...item.renderedKnown.knownFactLines);
      }
    }
    omittedDisclosures = omittedKnownCount;

    if (omittedKnownCount > 0) {
      knownFactLines.push(
        `- 외 ${omittedKnownCount}건의 공개된 인식 기록은 knowledge.search로 조회 가능.`
      );
    }

    if (focalPerceptions.length > 0) {
      epistemicBlocks.push(`### ${focalName}의 현재 인식\n${focalPerceptions.join('\n')}`);
    }
    if (observableLines.length > 0 || clueLines.length > 0) {
      epistemicBlocks.push(
        `### 겉으로 드러나는 정황과 태도\n${[...observableLines, ...clueLines].join('\n')}`
      );
    }
    if (ironyLines.length > 0) {
      epistemicBlocks.push(
        `### 서사 사실과 인물의 인식 (집필 참고 — 시점 인물은 아직 모르는 사실이므로 직접 알고 있는 것처럼 드러내지 말고 행동·분위기·복선에만 반영)\n${ironyLines.join('\n')}`
      );
    }
    if (knownFactLines.length > 0) {
      epistemicBlocks.push(`### 알고 있는 서사 사실\n${knownFactLines.join('\n')}`);
    }
    if (authorizedLines.length > 0) {
      epistemicBlocks.push(
        `### 이번 장면에서 공개할 수 있는 사실 (선택)\n${authorizedLines.join('\n')}`
      );
    }

    if (epistemicBlocks.length > 0) {
      pushSection('epistemics', `## 인식과 단서\n\n${epistemicBlocks.join('\n\n')}`);
    }
  }

  // 5. Replayed Branch Facts & Open Threads (Sia #6: post-visibility relevance + token budget!)
  if (visible.facts.length > 0 || visible.openThreads.length > 0) {
    const ledgerBlocks: string[] = [];

    if (visible.facts.length > 0) {
      const scoredFacts = visible.facts.map((fact, index) => {
        const refs = new Set<string>([
          ...(fact.subjectEntityId ? [fact.subjectEntityId] : []),
          ...fact.entityIds,
        ]);
        const normalizedText = fact.textMd.normalize('NFKC').toLowerCase();
        let score = 0;
        let isRelevant = false;
        if ([...refs].some((id) => activeCastIds.has(id))) {
          score += 100;
          isRelevant = true;
        }
        if (focalId && refs.has(focalId)) {
          score += 40;
          isRelevant = true;
        }
        if (activeLocId && fact.locationId === activeLocId) {
          score += 50;
          isRelevant = true;
        }
        if (isRelevant && (fact.factType === 'possession' || fact.factType === 'status')) {
          score += 45;
        }
        if ([...refs].some((id) => secondaryCastIds.has(id))) {
          score += 30;
          isRelevant = true;
        }
        if (activeCastNames.some((name) => normalizedText.includes(name))) {
          score += 60;
          isRelevant = true;
        }
        if (requestTokenSet.size > 0) {
          for (const token of requestTokenSet) {
            if (normalizedText.includes(token)) {
              score += 25;
              isRelevant = true;
              break;
            }
          }
        }
        // Global/unscoped facts (no specific entityIds) stay modestly relevant
        if (refs.size === 0 && !fact.locationId) {
          score += 20;
          isRelevant = true;
        }
        const recency = Math.floor(((index + 1) / Math.max(1, visible.facts.length)) * 15);
        return { fact, index, score: score + recency, isRelevant };
      });

      const relevantFacts = scoredFacts
        .filter((item) => item.isRelevant)
        .sort((a, b) => b.score - a.score || b.index - a.index);
      const backgroundFacts = scoredFacts
        .filter((item) => !item.isRelevant)
        .sort((a, b) => b.index - a.index)
        .slice(
          0,
          visible.facts.length > MAX_TURN_FRAME_FACTS
            ? MAX_UNRELATED_BACKGROUND_FACTS
            : MAX_TURN_FRAME_FACTS
        );

      const orderedCandidates = [...relevantFacts, ...backgroundFacts];
      const chosenFacts: typeof scoredFacts = [];
      let factTokens = 0;
      for (const item of orderedCandidates) {
        if (chosenFacts.length >= MAX_TURN_FRAME_FACTS) break;
        const line = formatFactLine(item.fact);
        const cost = countTextTokens(line);
        if (chosenFacts.length > 0 && factTokens + cost > MAX_TURN_FRAME_FACT_TOKENS) continue;
        factTokens += cost;
        chosenFacts.push(item);
      }
      // Restore chronological order for natural reading
      chosenFacts.sort((a, b) => a.index - b.index);

      if (chosenFacts.length > 0) {
        renderedFacts = chosenFacts.length;
        const factLines = chosenFacts.map(({ fact }) => formatFactLine(fact));
        const omittedFacts = visible.facts.length - chosenFacts.length;
        if (omittedFacts > 0) {
          hasOmittedLedgerItems = true;
          factLines.push(`- 외 ${omittedFacts}건의 분기 기록은 knowledge.search로 조회 가능.`);
        }
        ledgerBlocks.push(`### 현재까지 확인된 사실\n${factLines.join('\n')}`);
      }
    }

    if (visible.openThreads.length > 0) {
      const scoredThreads = visible.openThreads.map((thread, index) => {
        let score = 0;
        if (thread.entityIds.some((id) => activeCastIds.has(id))) score += 100;
        if (focalId && thread.entityIds.includes(focalId)) score += 40;
        if (thread.entityIds.some((id) => secondaryCastIds.has(id))) score += 30;
        if (thread.entityIds.length === 0) score += 25;
        const recency = Math.floor(((index + 1) / Math.max(1, visible.openThreads.length)) * 15);
        return { thread, index, score: score + recency };
      });
      scoredThreads.sort((a, b) => b.score - a.score || b.index - a.index);
      const chosenThreads: typeof scoredThreads = [];
      let threadTokens = 0;
      for (const item of scoredThreads) {
        if (chosenThreads.length >= MAX_TURN_FRAME_THREADS) break;
        const line = item.thread.summaryMd.trim()
          ? `- ${item.thread.title}: ${item.thread.summaryMd.trim()}`
          : `- ${item.thread.title}`;
        const cost = countTextTokens(line);
        if (chosenThreads.length > 0 && threadTokens + cost > MAX_TURN_FRAME_THREAD_TOKENS) {
          continue;
        }
        threadTokens += cost;
        chosenThreads.push(item);
      }
      chosenThreads.sort((a, b) => a.index - b.index);
      if (chosenThreads.length > 0) {
        renderedOpenThreads = chosenThreads.length;
        const threadLines = chosenThreads.map(({ thread }) =>
          thread.summaryMd.trim()
            ? `- ${thread.title}: ${thread.summaryMd.trim()}`
            : `- ${thread.title}`
        );
        const omittedThreads = visible.openThreads.length - chosenThreads.length;
        if (omittedThreads > 0) {
          hasOmittedLedgerItems = true;
          threadLines.push(`- 외 ${omittedThreads}건의 열린 흐름은 knowledge.search로 조회 가능.`);
        }
        ledgerBlocks.push(`### 열려 있는 흐름과 약속\n${threadLines.join('\n')}`);
      }
    }

    if (ledgerBlocks.length > 0) {
      pushSection('ledger', `## 현재 분기 사실과 열린 흐름\n\n${ledgerBlocks.join('\n\n')}`);
    }
  }

  // 5b. Active Stage Visual Palette & Persisted Scene State (Zone 5 volatile cues — strictly visibility-gated)
  if (sceneStateMd.length > 0) {
    sections.push(sceneStateMd);
  }
  if (visualPaletteMd.length > 0) {
    pushSection('visualPalette', visualPaletteMd);
  }
  if (canonDocumentsMd.length > 0) {
    sections.push(canonDocumentsMd);
  }

  // 6. Quiet <loaded_references> manifest (guidance stays once in SEMANTIC_IR_RETRIEVAL_GUIDANCE)
  if (manifestItems.length > 0) {
    pushSection(
      'loadedReferences',
      ['<loaded_references>', ...manifestItems, '</loaded_references>'].join('\n')
    );
  }

  const turnFrameMd =
    sections.length > 0 ? `<turn_frame>\n${sections.join('\n\n')}\n</turn_frame>` : '';

  return {
    turnFrameMd,
    loadedResourceIds,
    hasOmittedLedgerItems: hasOmittedLedgerItems || hasOmittedEpistemics,
    telemetry: {
      totalBytes: utf8ByteLength(turnFrameMd),
      totalTokens: turnFrameMd ? countTextTokens(turnFrameMd) : 0,
      sections: sectionMetrics,
      counts: {
        primaryCast: primaryCast.length,
        secondaryCast: secondaryCast.length,
        renderedRelations,
        renderedVoiceSeeds,
        renderedDisclosures,
        renderedKnownFacts,
        renderedDramaticIrony,
        omittedDisclosures,
        renderedSurfaceHolders,
        renderedFacts,
        renderedOpenThreads,
      },
    },
  };
}

export function projectVisibleEntityResources(
  visible: VisibleNarrativeContext,
  contentId: string,
  chatId: string,
  contentRevision: number,
  options: {
    includeLedgerResource?: boolean;
    documents?: readonly NativeWorkDocument[];
    documentScope?: VisibilityRuleScope;
  } = {}
): Resource[] {
  const entitiesById = new Map(visible.entities.map((entity) => [entity.id, entity]));
  const resources: Resource[] = [];

  for (const entity of visible.entities) {
    const relatedIds: string[] = [];
    const relationLines: string[] = [];

    for (const relation of visible.relations) {
      if (relation.fromEntityId === entity.id || relation.toEntityId === entity.id) {
        const otherId =
          relation.fromEntityId === entity.id ? relation.toEntityId : relation.fromEntityId;
        const other = entitiesById.get(otherId);
        if (!other) continue;
        const relResId = `entity:${contentId}:${otherId}`;
        if (!relatedIds.includes(relResId)) relatedIds.push(relResId);
        if (relation.fromEntityId === entity.id || relation.direction === 'mutual') {
          const summary = relation.summaryMd.trim();
          relationLines.push(
            summary
              ? `- ${other.name} (${relation.relationKind}): ${summary}`
              : `- ${other.name} (${relation.relationKind})`
          );
        }
      }
    }

    const parts: string[] = [];
    if (entity.aliases.length > 0) {
      parts.push(`별칭: ${entity.aliases.join(', ')}`);
    }
    const summary = entity.summaryMd.trim();
    const canon = entity.canonDetailMd.trim();
    const dedupBrief = deduplicateBriefAgainstCanon(entity.sceneBriefMd, canon);
    const summaryNorm = summary ? normalizeForEntityDedup(summary) : '';
    const summaryCovered =
      Boolean(summaryNorm) &&
      ((canon && normalizeForEntityDedup(canon).includes(summaryNorm)) ||
        (dedupBrief && normalizeForEntityDedup(dedupBrief).includes(summaryNorm)));
    if (summary && !summaryCovered) {
      parts.push(`## 요약\n${summary}`);
    }
    if (dedupBrief) {
      parts.push(`## 장면 브리프\n${dedupBrief}`);
    }
    if (canon) {
      parts.push(`## 상세 설정\n${canon}`);
    }
    if (relationLines.length > 0) {
      parts.push(`## 관계\n${relationLines.join('\n')}`);
    }

    const text = parts.join('\n\n').trim();
    if (!text) continue;

    resources.push({
      id: `entity:${contentId}:${entity.id}`,
      chatId,
      kind: 'lore',
      revision: contentRevision,
      title: entity.name,
      description: entity.summaryMd.trim() || ENTITY_KIND_LABELS[entity.kind] || entity.kind,
      text,
      loading: 'discoverable',
      sourceKind: 'narrative-entity',
      ...(relatedIds.length > 0 ? { relatedIds } : {}),
    });
  }

  if (options.documents?.length && options.documentScope) {
    const truthSet = new Set(visible.truthVisibleEpistemicIds);
    for (const doc of options.documents) {
      if (doc.mode === 'canon') continue;
      const body = doc.textMd.trim();
      if (!body) continue;
      const rule = doc.visibility ?? { kind: 'public' as const };
      if (!isVisibilityRuleAllowed(rule, options.documentScope, truthSet)) continue;
      const relatedIds = (doc.entityIds ?? [])
        .filter((eid) => entitiesById.has(eid))
        .map((eid) => `entity:${contentId}:${eid}`);
      const headerParts: string[] = [];
      if (doc.summary?.trim()) headerParts.push(doc.summary.trim());
      if (doc.tags?.length) headerParts.push(`태그: ${doc.tags.join(', ')}`);
      const fullText = headerParts.length > 0 ? `${headerParts.join('\n')}\n\n${body}` : body;
      resources.push({
        id: `doc:${contentId}:${doc.id}`,
        chatId,
        kind: 'lore',
        revision: contentRevision,
        title: doc.title,
        description:
          doc.summary?.trim() || (doc.tags?.length ? doc.tags.join(', ') : '작품 참고 문서'),
        text: fullText,
        loading: 'discoverable',
        ...(relatedIds.length > 0 ? { relatedIds } : {}),
      });
    }
  }

  // Sia #6 & §2-3: When visible branch facts, open threads, or visible disclosures exceed Turn Frame budgets,
  // expose the full post-visibility list as a discoverable resource so older/off-screen items stay searchable via knowledge.*.
  // Evaluate count + token thresholds strictly from `visible` itself so non-writer audiences never inherit writer-only overflow.
  const knownDisclosures = visible.disclosures.filter(
    (disclosure): disclosure is Extract<VisibleDisclosure, { kind: 'known-fact' }> =>
      disclosure.kind === 'known-fact'
  );
  const ironyDisclosures = visible.disclosures.filter(
    (disclosure): disclosure is Extract<VisibleDisclosure, { kind: 'dramatic-irony' }> =>
      disclosure.kind === 'dramatic-irony'
  );
  const truthDisclosureCount = knownDisclosures.length + ironyDisclosures.length;
  const factsExceedBudget =
    visible.facts.length > MAX_TURN_FRAME_FACTS ||
    (visible.facts.length > 0 &&
      countTextTokens(visible.facts.map((fact) => formatFactLine(fact)).join('\n')) >
        MAX_TURN_FRAME_FACT_TOKENS);
  const threadsExceedBudget =
    visible.openThreads.length > MAX_TURN_FRAME_THREADS ||
    (visible.openThreads.length > 0 &&
      countTextTokens(
        visible.openThreads
          .map((thread) =>
            thread.summaryMd.trim()
              ? `- ${thread.title}: ${thread.summaryMd.trim()}`
              : `- ${thread.title}`
          )
          .join('\n')
      ) > MAX_TURN_FRAME_THREAD_TOKENS);
  const disclosuresExceedBudget =
    truthDisclosureCount > MAX_TURN_FRAME_DISCLOSURES ||
    (truthDisclosureCount > 0 &&
      countTextTokens(
        [...knownDisclosures, ...ironyDisclosures]
          .map((disclosure) => `${disclosure.title}: ${disclosure.truthMd.trim()}`)
          .join('\n')
      ) > MAX_TURN_FRAME_DISCLOSURE_TOKENS);
  if (
    options.includeLedgerResource ||
    factsExceedBudget ||
    threadsExceedBudget ||
    disclosuresExceedBudget
  ) {
    const ledgerSections: string[] = [];
    if (visible.facts.length > 0) {
      ledgerSections.push(
        `## 현재 분기 사실\n${visible.facts.map((fact) => formatFactLine(fact)).join('\n')}`
      );
    }
    if (visible.openThreads.length > 0) {
      ledgerSections.push(
        `## 열려 있는 흐름\n${visible.openThreads
          .map((thread) =>
            thread.summaryMd.trim()
              ? `- ${thread.title}: ${thread.summaryMd.trim()}`
              : `- ${thread.title}`
          )
          .join('\n')}`
      );
    }
    if (knownDisclosures.length > 0) {
      ledgerSections.push(
        `## 공개된 인식 기록\n${knownDisclosures
          .map((disclosure) => `- ${disclosure.title}: ${disclosure.truthMd.trim()}`)
          .join('\n')}`
      );
    }
    if (ironyDisclosures.length > 0) {
      const focalName = visible.scope.focalEntityId
        ? (entitiesById.get(visible.scope.focalEntityId)?.name ?? '초점 인물')
        : '초점 인물';
      const ironyLines: string[] = [];
      for (const disclosure of ironyDisclosures) {
        ironyLines.push(`- 사실 (${disclosure.title}): ${disclosure.truthMd.trim()}`);
        ironyLines.push(
          disclosure.focalPerceivedMd?.trim()
            ? `  - ${focalName}의 인식 (진실을 알지 못함): ${disclosure.focalPerceivedMd.trim()}`
            : `  - ${focalName}의 인식: 이 사실을 알지 못함`
        );
      }
      ledgerSections.push(`## 서사 사실과 인물의 인식\n${ironyLines.join('\n')}`);
    }
    const ledgerText = ledgerSections.join('\n\n').trim();
    if (ledgerText) {
      const descParts = [
        `확인된 사실 ${visible.facts.length}건`,
        `열린 흐름 ${visible.openThreads.length}건`,
        ...(knownDisclosures.length > 0 ? [`공개된 인식 ${knownDisclosures.length}건`] : []),
        ...(ironyDisclosures.length > 0 ? [`극적 아이러니 ${ironyDisclosures.length}건`] : []),
      ];
      resources.push({
        id: `ledger:${contentId}:facts`,
        chatId,
        kind: 'lore',
        revision: contentRevision,
        title: '현재 분기 서사 기록',
        description: `현재 분기의 ${descParts.join(', ')}`,
        text: ledgerText,
        loading: 'discoverable',
        sourceKind: 'narrative-entity',
      });
    }
  }

  return resources;
}

export function projectEntitiesToTranslationGuide(
  visible: VisibleNarrativeContext
): TranslationGuide {
  const guide = emptyTranslationGuide();
  const registerLines: string[] = [];

  for (const entity of visible.entities) {
    const tr = entity.projection.translation;
    if (!tr) continue;
    const targetTerm = tr.targetTerm?.trim();
    if (targetTerm && guide.terms.length < TRANSLATION_GUIDE_LIMITS.terms) {
      const sourceTerm = (tr.sourceTerm?.trim() || entity.name).slice(
        0,
        TRANSLATION_GUIDE_LIMITS.term
      );
      const target = targetTerm.slice(0, TRANSLATION_GUIDE_LIMITS.term);
      const note = tr.note?.trim().slice(0, TRANSLATION_GUIDE_LIMITS.note);
      if (sourceTerm && target) {
        guide.terms.push({
          source: sourceTerm,
          target,
          ...(note ? { note } : {}),
        });
      }
    }
    const registerMd = tr.registerMd?.trim();
    if (registerMd) {
      registerLines.push(`- ${entity.name}: ${registerMd}`);
    }
  }

  if (registerLines.length > 0) {
    const combined = registerLines.join('\n');
    guide.instructions =
      combined.length <= TRANSLATION_GUIDE_LIMITS.instructions
        ? combined
        : combined.slice(0, TRANSLATION_GUIDE_LIMITS.instructions).trimEnd();
  }

  return guide;
}

export function projectEntitiesToIllustrationProfiles(
  visible: VisibleNarrativeContext,
  contentId: string,
  availableImages: readonly PackageImage[]
): IllustrationCharacterProfile[] {
  const imageIds = new Set(availableImages.map((image) => image.id));
  const profiles: IllustrationCharacterProfile[] = [];

  for (const entity of visible.entities) {
    const ill = entity.projection.illustration;
    const baseAppearance = ill?.appearanceMd?.trim();
    if (!ill || !baseAppearance) continue;

    const stateFacts = visible.facts
      .filter(
        (fact) =>
          (fact.factType === 'injury' || fact.factType === 'status') &&
          (fact.subjectEntityId === entity.id || fact.entityIds.includes(entity.id)) &&
          fact.textMd.trim().length > 0
      )
      .map((fact) => fact.textMd.trim());

    let appearance = baseAppearance;
    if (stateFacts.length > 0) {
      const stateSuffix = `\nCurrent scene state: ${stateFacts.join('; ')}`;
      if (appearance.length + stateSuffix.length <= MAX_ILLUSTRATION_APPEARANCE_CHARS) {
        appearance += stateSuffix;
      } else {
        appearance = (appearance + stateSuffix)
          .slice(0, MAX_ILLUSTRATION_APPEARANCE_CHARS)
          .trimEnd();
      }
    } else if (appearance.length > MAX_ILLUSTRATION_APPEARANCE_CHARS) {
      appearance = appearance.slice(0, MAX_ILLUSTRATION_APPEARANCE_CHARS).trimEnd();
    }

    const gender: IllustrationCharacterGender | undefined =
      ill.gender && ILLUSTRATION_GENDER_SET.has(ill.gender)
        ? (ill.gender as IllustrationCharacterGender)
        : undefined;

    const referenceRef =
      ill.referenceImageId && imageIds.has(ill.referenceImageId)
        ? `package:${contentId}:bot:${ill.referenceImageId}`
        : undefined;

    const outfits: IllustrationOutfitSlot[] | undefined = ill.outfits?.length
      ? ill.outfits.map((outfit) => {
          const outfitRef =
            outfit.referenceImageId && imageIds.has(outfit.referenceImageId)
              ? `package:${contentId}:bot:${outfit.referenceImageId}`
              : undefined;
          return {
            id: outfit.id,
            label: outfit.name,
            prompt: outfit.promptMd,
            ...(outfitRef ? { referenceRef: outfitRef } : {}),
            ...(outfitRef && outfit.referenceCrop ? { referenceCrop: outfit.referenceCrop } : {}),
          };
        })
      : undefined;

    const activeOutfitId =
      ill.activeOutfitId && outfits?.some((outfit) => outfit.id === ill.activeOutfitId)
        ? ill.activeOutfitId
        : undefined;

    profiles.push({
      id: `entity:${contentId}:${entity.id}`,
      name: entity.name,
      ...(gender ? { gender } : {}),
      appearance,
      ...(referenceRef ? { referenceRef } : {}),
      ...(outfits ? { outfits } : {}),
      ...(activeOutfitId ? { activeOutfitId } : {}),
    });
  }

  return profiles;
}

export function projectVisibleStoryUiAssets(
  visible: VisibleNarrativeContext,
  _contentId: string,
  images: readonly PackageImage[],
  existingRisuUrls: ReadonlyMap<string, string | null>,
  botAssetsEnabled: boolean,
  options: {
    visuals?: NativeVisualDefinition;
    portraitImageId?: string;
    archivedEntityIds?: ReadonlySet<string>;
    archivedOnlyImageIds?: ReadonlySet<string>;
    audience?: Exclude<NativeVisualCatalogAudience, 'studio'>;
    /** When false (legacy RisuAI cards), only explicitly aliased entity images are projected. */
    includeDefaultAliases?: boolean;
  } = {}
): {
  urlMap: Map<string, string | null>;
  inlineAssets: InlineBotAssetEntry[];
  allowedImageUrls: string[];
  catalog: NativeVisualCatalog;
} {
  const includeDefaultAliases = options.includeDefaultAliases !== false;
  const catalog = buildNativeVisualCatalog({
    images,
    visuals: options.visuals,
    entities: visible.entities,
    archivedEntityIds: options.archivedEntityIds,
    archivedOnlyImageIds: options.archivedOnlyImageIds,
    visibility: {
      scope: visible.scope,
      truthVisibleEpistemicIds: visible.truthVisibleEpistemicIds,
      disclosures: visible.disclosures,
    },
    audience: options.audience ?? (visible.scope.audience === 'writer' ? 'writer' : 'reader'),
    portraitImageId: options.portraitImageId,
    existingRisuUrls,
    botAssetsEnabled,
    includeDefaultAliases,
  });

  if (!botAssetsEnabled) {
    return {
      urlMap: catalog.urlMap,
      inlineAssets: [],
      allowedImageUrls: [],
      catalog,
    };
  }

  const inlineAssets: InlineBotAssetEntry[] = [];
  const seenAliases = new Set<string>();
  for (const item of catalog.items) {
    if (!includeDefaultAliases && !item.explicitlyAliased) {
      continue;
    }
    // Do not dump unaliased icon/portrait assets into writer inline prompt catalog
    if (
      !item.explicitlyAliased &&
      (item.role === 'icon' || item.imageId === options.portraitImageId)
    ) {
      continue;
    }
    const resolvedAlias = item.canonicalAlias;
    const normalizedAlias = resolvedAlias.toLowerCase();
    if (!resolvedAlias || seenAliases.has(normalizedAlias)) continue;
    seenAliases.add(normalizedAlias);
    const trimmedTitle = item.title.trim();
    const trimmedDescription = item.description.trim();
    inlineAssets.push({
      ...(trimmedTitle && trimmedTitle.toLowerCase() !== normalizedAlias
        ? { title: item.title }
        : {}),
      ...(trimmedDescription ? { description: item.description } : {}),
      name: resolvedAlias,
      tag: `{{img::${resolvedAlias}}}`,
    });
  }

  return {
    urlMap: catalog.urlMap,
    inlineAssets,
    allowedImageUrls: [...catalog.allowedUrls],
    catalog,
  };
}
