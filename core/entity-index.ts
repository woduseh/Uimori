import type { CreativePolicy } from './creative-policy.js';
import type { NarrativeEntityKind, VoiceProfile } from './narrative-entities.js';
import type {
  VisibleEntity,
  VisibleNarrativeContext,
  VisibleVoiceSeed,
} from './narrative-visibility.js';
import { countTextTokens } from './text-tokens.js';

export const ENTITY_KIND_LABELS: Readonly<Record<NarrativeEntityKind, string>> = {
  character: '인물',
  location: '장소',
  faction: '세력',
  item: '물건',
  rule: '규칙',
  concept: '개념',
};

export const MAX_CANON_ENTITY_INDEX_TOKENS = 16_000;
export const MAX_CANON_INDEX_ALIASES = 1;
const MAX_STATIC_BASELINE_SEEDS_PER_ENTITY = 2;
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

export function formatPublicBaselineVoiceParts(profile: VoiceProfile | undefined): string[] {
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

export type CanonIndex = {
  markdown: string;
  indexedEntityIds: string[];
  indexedSummaryEntityIds: string[];
  fullySummarizedIds: string[];
  staticSheetEntityIds: string[];
  staticBaselineSeedIds: string[];
};

// The visibility gate orders these by entity, priority and stable ID. Never
// promote a conditional example into Zone 2 just because it is visible now.
export function baselineExamples(visible: VisibleNarrativeContext) {
  const groups = new Map<string, VisibleVoiceSeed[]>();
  for (const seed of visible.voiceSeeds) {
    if (!seed.publicBaseline || !seed.textMd.trim()) continue;
    const group = groups.get(seed.entityId) ?? [];
    if (group.length < MAX_STATIC_BASELINE_SEEDS_PER_ENTITY) group.push(seed);
    groups.set(seed.entityId, group);
  }
  return groups;
}

function entitySheet(entity: VisibleEntity, voice: boolean, seeds: readonly VisibleVoiceSeed[]) {
  const brief = entity.sceneBriefMd.trim();
  const lines: string[] = [];
  if (brief && brief !== entity.summaryMd.trim()) {
    lines.push(`  - 장면 브리프: ${indentContinuation(brief, '    ')}`);
  }
  if (voice) {
    const parts = formatPublicBaselineVoiceParts(entity.voiceProfile);
    if (parts.length) {
      const joined = parts.join(parts.some((part) => part.includes('\n')) ? '\n' : ' / ');
      lines.push(`  - 기본 말투: ${indentContinuation(joined, '    ')}`);
    }
  }
  for (const seed of seeds) {
    const title = seed.title.trim();
    const label = title ? `말투 예문 (${title})` : '말투 예문';
    lines.push(`  - ${label}: ${indentContinuation(seed.textMd.trim(), '    ')}`);
  }
  return lines;
}

/** Cache complete public sheets when they fit. Otherwise retain the same
 * stable keys with progressively shorter summaries, independent of the turn. */
export function buildCanonEntityIndex(
  visible: VisibleNarrativeContext,
  { voiceMode = 'situational' }: { voiceMode?: CreativePolicy['context']['voice'] } = {}
): CanonIndex {
  const examples = voiceMode === 'situational' ? baselineExamples(visible) : undefined;
  const rows = visible.entities.map((entity) => {
    const aliases = selectCanonIndexAliases(entity.name, entity.aliases);
    const aliasText = aliases.length ? ` (별칭: ${aliases.join(', ')})` : '';
    const title = `- **${entity.name}**${aliasText} ${formatCanonIndexTag(entity)}`;
    const summary = entity.summaryMd.trim().replace(/\s*\r?\n\s*/gu, ' ');
    return { entity, title, summary };
  });
  // Keep a prefix of complete rows. Compute the catalog and cache metadata only
  // after measuring the final serialized text, including tags and any footer.
  function build(level: 'sheet' | 'summary' | number): CanonIndex {
    const entries: string[] = [];
    let cost = 0;
    for (const { entity, title, summary } of rows) {
      const shown = typeof level === 'number' ? compactSingleLine(summary, level) : summary;
      const lines = [shown ? `${title}: ${shown}` : title];
      if (level === 'sheet') {
        lines.push(...entitySheet(entity, voiceMode !== 'off', examples?.get(entity.id) ?? []));
      }
      const entry = lines.join('\n');
      cost += countTextTokens(entry + '\n');
      if (cost > MAX_CANON_ENTITY_INDEX_TOKENS) break;
      entries.push(entry);
    }
    const render = () => {
      if (!rows.length) return '';
      const omitted = rows.length - entries.length;
      return [
        '<entity_index>',
        ...entries,
        ...(omitted ? [`- 외 ${omitted}개 항목은 knowledge.search로 조회 가능.`] : []),
        '</entity_index>',
      ].join('\n');
    };
    let markdown = render();
    while (entries.length && countTextTokens(markdown) > MAX_CANON_ENTITY_INDEX_TOKENS) {
      entries.pop();
      markdown = render();
    }
    const included = rows.slice(0, entries.length);
    const summaries = included.filter((row) => row.summary);
    const ids = included.map((row) => row.entity.id);
    const sheets = level === 'sheet' ? ids : [];
    return {
      markdown,
      indexedEntityIds: ids,
      indexedSummaryEntityIds: summaries.map((row) => row.entity.id),
      fullySummarizedIds: summaries
        .filter((row) => typeof level !== 'number' || row.summary.length <= level)
        .map((row) => row.entity.id),
      staticSheetEntityIds: sheets,
      staticBaselineSeedIds: sheets.flatMap(
        (id) => examples?.get(id)?.map((seed) => seed.id) ?? []
      ),
    };
  }
  for (const level of ['sheet', 'summary', 140, 80] as const) {
    const index = build(level);
    if (index.indexedEntityIds.length === rows.length) return index;
  }
  return build(48);
}

/**
 * Returns a catalog keep-predicate that omits ONLY the entity resources actually rendered
 * inside `<entity_index>`, leaving overflow secondary entities and non-entity resources visible.
 */
export function createIndexedEntityCatalogFilter(
  narrative:
    | { canonEntityIndexMd: string; indexedEntityResourceIds?: readonly string[] }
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
