import type { InlineBotAssetEntry } from './bot-asset-placement.js';
import {
  sceneParticipants,
  type CastRole,
  type CastSelection,
  type CastSelectionResult,
} from './cast-selection.js';
import type { CreativePolicy } from './creative-policy.js';
import type { IllustrationCharacterProfile, IllustrationOutfitSlot } from './illustration.js';
import { resolveIllustrationGender } from './illustration-profiles.js';
import {
  type CanonIndex,
  ENTITY_KIND_LABELS,
  baselineExamples,
  entityReferenceKey,
  formatPublicBaselineVoiceParts,
} from './entity-index.js';
import type { NarrativeReadScope, NarrativeTimeAnchor } from './narrative-ledger.js';
import type {
  ProjectedScene,
  VisibleEntity,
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
import type { SelectedEntityVoice, UnmatchedVoiceTagCandidate } from './voice-selection.js';
import { projectLedgerResource, renderTurnLedger } from './turn-frame-ledger.js';

export type TurnFrameSectionKey =
  | 'perspectiveAndLocation'
  | 'activeCast'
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
    references: number;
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

export type EntityIndexTelemetry = {
  mode: 'full' | 'compact';
  tokens: number;
  entities: number;
  indexed: number;
};

export type NarrativeVisualJevCandidate = {
  id: string;
  imageId: string;
  role: 'cg' | 'background';
  canonicalAlias: string;
  label: string;
  description: string;
  entityName?: string;
  locationName?: string;
};

export type NarrativeVoiceJevCandidate = UnmatchedVoiceTagCandidate & { id: string };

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
  activeLocationId?: string;
  canonEntityIndexMd: string;
  entityIndexTelemetry?: EntityIndexTelemetry;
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
  /** Only needed when disclosures can change which references fit the writer frame. */
  readerJevFrame?: {
    loadedResourceIds: readonly string[];
    entityIds: readonly string[];
  };
  visibleHistory: readonly ProjectedScene[];
  storyUiAssetUrls: Readonly<Record<string, string | null>>;
  allowedVisualImageIds?: readonly string[];
  allowedVisualImageUrls?: readonly string[];
  /** Static image IDs owned exclusively by archived entities (session-static, excluded from Zone 2 catalog). */
  archivedVisualImageIds?: readonly string[];
  visualEntities?: readonly NativeVisualEntityLike[];
  visualScene?: FrozenVisualScene;
  /** Reader-visible options for the volatile writer frame, never retained lore. */
  visualJevCandidates?: readonly NarrativeVisualJevCandidate[];
  voiceJevCandidates?: readonly NarrativeVoiceJevCandidate[];
  voiceJevRemainingTokens?: number;
  /** Writer-only reveals can fill slots or change an alias. Apply these vetoes after judgment. */
  unavailableJevCandidateIds?: readonly string[];
  inlineBotAssets: readonly InlineBotAssetEntry[];
  povLabel: string;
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
  readScope?: NarrativeReadScope;
  timeAnchor?: NarrativeTimeAnchor;
  flashbackSceneNumber?: number;
};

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

const MAX_SCENE_REFERENCE_TOKENS = 12_000;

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

const referenceLabel: Record<CastRole, string> = {
  focal: '초점 인물',
  present: '도입 장면에 등장',
  absent: '도입 장면에 부재',
  reference: '참고',
};

export function renderNarrativeTurnFrame(
  visible: VisibleNarrativeContext,
  { cast, activeLocationId }: CastSelectionResult,
  voices: readonly SelectedEntityVoice[],
  policy: CreativePolicy,
  contentId: string,
  options: {
    request?: string;
    flashback?: { sceneNumber: number; sourceId: string | null };
    visualPaletteMd?: string;
    canon?: CanonIndex;
    canonDocumentsMd?: string;
    sceneStateMd?: string;
    maxInputTokens?: number;
  } = {}
): {
  turnFrameMd: string;
  loadedResourceIds: string[];
  hasOmittedLedgerItems: boolean;
  telemetry: TurnFrameTelemetry;
} {
  const entities = new Map(visible.entities.map((entity) => [entity.id, entity]));
  const voiceById = new Map(voices.map((voice) => [voice.entityId, voice]));
  const summaryInCanon = new Set(options.canon?.fullySummarizedIds);
  const sheetInCanon = new Set(options.canon?.staticSheetEntityIds);
  const referenceIds = new Set(cast.map((entry) => entry.entityId));
  const participantIds = new Set(sceneParticipants(cast).map((entry) => entry.entityId));
  const header: string[] = [];
  const pov = policy.perspective;
  if (
    pov.person !== 'auto' ||
    pov.distance !== 'auto' ||
    pov.focalEntityId ||
    pov.focalCharacterName
  ) {
    header.push(`- 시점: ${formatPerspectiveLabel(policy, entities)}`);
  }
  if (pov.unreliableNarrator) header.push('- 서술 특성: 믿을 수 없는 서술자');
  if (options.flashback) {
    header.push(
      options.flashback.sourceId === null
        ? '- 시간 기준: 회상 장면 (이야기 시작 전 초기 설정 기준)'
        : `- 시간 기준: 회상 장면 (${options.flashback.sceneNumber}장 직후 시점의 인식과 관계 기준)`
    );
  }

  // A reference is an optional aid, never a stage direction. Keep complete
  // blocks or leave their short key available to knowledge.read.
  const loadedResourceIds: string[] = [];
  const manifest: string[] = [];
  const blocks: string[] = [];
  let remaining = MAX_SCENE_REFERENCE_TOKENS;
  let renderedVoiceSeeds = 0;
  let renderedRelations = 0;
  function fits(text: string) {
    const cost = countTextTokens(text + '\n\n');
    if (cost > remaining) return false;
    remaining -= cost;
    return true;
  }
  function record(entity: VisibleEntity, omitted: boolean) {
    if (omitted || entity.canonDetailMd.trim()) {
      manifest.push(
        `- ${entity.name} · ${omitted ? '추가 자료' : '상세 설정'}: \`${entityReferenceKey(entity, contentId)}\``
      );
    } else {
      loadedResourceIds.push(`entity:${contentId}:${entity.id}`);
    }
  }
  const location = activeLocationId ? entities.get(activeLocationId) : undefined;
  if (location) {
    referenceIds.add(location.id);
    const title = `- 현재 장소: ${location.name}`;
    const summary = summaryInCanon.has(location.id) ? '' : location.summaryMd.trim();
    const brief = sheetInCanon.has(location.id) ? '' : location.sceneBriefMd.trim();
    const text =
      title +
      (summary ? ` — ${summary}` : '') +
      (brief && brief !== location.summaryMd.trim() ? `\n  - 장소 참고: ${brief}` : '');
    const included = fits(text);
    header.push(included ? text : title);
    record(location, !included);
  }

  for (const member of cast) {
    const entity = entities.get(member.entityId);
    if (!entity || entity.id === activeLocationId) continue;
    const cached = sheetInCanon.has(entity.id);
    const voice = voiceById.get(entity.id);
    const lines: string[] = [];
    if (!summaryInCanon.has(entity.id) && entity.summaryMd.trim())
      lines.push(entity.summaryMd.trim());
    if (!cached && member.role !== 'absent') {
      const brief = entity.sceneBriefMd.trim();
      if (brief && brief !== entity.summaryMd.trim()) lines.push(brief);
      lines.push(...formatPublicBaselineVoiceParts(voice?.voiceProfile));
    }
    const interior = voice?.voiceProfile?.interiorityMd?.trim();
    if (interior) lines.push(`내면: ${interior}`);
    for (const seed of voice?.seeds ?? []) {
      const title = seed.title.trim();
      lines.push((title ? `말투 예문 (${title})\n` : '말투 예문\n') + seed.textMd.trim());
    }
    const title = `${entity.name} (${referenceLabel[member.role]})`;
    const block = lines.length ? `### ${title}\n${lines.join('\n\n')}` : `- ${title}`;
    const included = fits(block);
    if (included) {
      blocks.push(block);
      renderedVoiceSeeds += voice?.seeds.length ?? 0;
    }
    record(entity, !included);
  }

  // Relations already passed the visibility gate. Traverse each edge once;
  // do not add a third party to the scene by following a link.
  const relations = visible.relations.filter(
    (rel) => referenceIds.has(rel.fromEntityId) && referenceIds.has(rel.toEntityId)
  );
  const betweenParticipants = (rel: (typeof relations)[number]) =>
    participantIds.has(rel.fromEntityId) && participantIds.has(rel.toEntityId);
  relations.sort((a, b) => Number(betweenParticipants(b)) - Number(betweenParticipants(a)));
  for (const rel of relations) {
    if (renderedRelations >= 12) break;
    const from = entities.get(rel.fromEntityId);
    const to = entities.get(rel.toEntityId);
    if (!from || !to) continue;
    const arrow = rel.direction === 'mutual' ? '↔' : '→';
    const hint =
      policy.context.voice !== 'off' && betweenParticipants(rel) ? rel.voiceHintMd.trim() : '';
    const line =
      `- ${from.name} ${arrow} ${to.name} (${rel.relationKind})` +
      (rel.summaryMd.trim() ? `: ${rel.summaryMd.trim()}` : '') +
      (hint ? `\n  - 말투 참고: ${hint}` : '');
    if (fits(line)) {
      blocks.push(line);
      renderedRelations++;
    }
  }
  const ledger = renderTurnLedger(visible, {
    request: options.request,
    referenceIds,
    participantIds,
    activeLocationId,
    ...(options.maxInputTokens !== undefined ? { maxInputTokens: options.maxInputTokens } : {}),
  });
  const perspectiveAndLocation = header.length ? ['## 시점과 장면 구도', ...header].join('\n') : '';
  const activeCast = blocks.length ? ['## 관련 인물과 설정', ...blocks].join('\n\n') : '';
  const loadedReferences = manifest.length
    ? ['<loaded_references>', ...manifest, '</loaded_references>'].join('\n')
    : '';
  const visualPalette = options.visualPaletteMd?.trim() ?? '';
  const sections = [
    perspectiveAndLocation,
    activeCast,
    ledger.epistemicsMd,
    ledger.ledgerMd,
    options.sceneStateMd?.trim(),
    visualPalette,
    options.canonDocumentsMd?.trim(),
    loadedReferences,
  ].filter(Boolean);
  const turnFrameMd = sections.length
    ? `<turn_frame>\n${sections.join('\n\n')}\n</turn_frame>`
    : '';
  const measure = (text: string) => ({
    bytes: utf8ByteLength(text),
    tokens: countTextTokens(text),
  });
  return {
    turnFrameMd,
    loadedResourceIds,
    hasOmittedLedgerItems: ledger.hasOmittedLedgerItems,
    telemetry: {
      totalBytes: utf8ByteLength(turnFrameMd),
      totalTokens: countTextTokens(turnFrameMd),
      sections: {
        perspectiveAndLocation: measure(perspectiveAndLocation),
        activeCast: measure(activeCast),
        epistemics: measure(ledger.epistemicsMd),
        ledger: measure(ledger.ledgerMd),
        visualPalette: measure(visualPalette),
        loadedReferences: measure(loadedReferences),
      },
      counts: {
        references: referenceIds.size,
        renderedRelations,
        renderedVoiceSeeds,
        ...ledger.counts,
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
    /** Public sheets left out of the static index remain available to the writer. */
    uncachedVoice?: CreativePolicy['context']['voice'];
    documents?: readonly NativeWorkDocument[];
    documentScope?: VisibilityRuleScope;
  } = {}
): Resource[] {
  const entitiesById = new Map(visible.entities.map((entity) => [entity.id, entity]));
  const resources: Resource[] = [];
  const voice = visible.scope.audience === 'writer' ? options.uncachedVoice : undefined;
  const examples = voice === 'situational' ? baselineExamples(visible) : undefined;
  // Build both directions together. A directed edge links both pages but
  // describes the relationship only from its author's side.
  const links = new Map<string, { ids: Set<string>; lines: string[] }>();
  for (const rel of visible.relations) {
    const connect = (from: string, to: string, describe: boolean) => {
      const other = entitiesById.get(to);
      if (!other) return;
      const entry = links.get(from) ?? { ids: new Set<string>(), lines: [] as string[] };
      entry.ids.add(`entity:${contentId}:${to}`);
      if (describe) {
        const summary = rel.summaryMd.trim();
        entry.lines.push(`- ${other.name} (${rel.relationKind})` + (summary ? `: ${summary}` : ''));
      }
      links.set(from, entry);
    };
    connect(rel.fromEntityId, rel.toEntityId, true);
    connect(rel.toEntityId, rel.fromEntityId, rel.direction === 'mutual');
  }

  for (const entity of visible.entities) {
    const { ids, lines: relationLines } = links.get(entity.id) ?? { lines: [] };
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
    if (voice && voice !== 'off') {
      // Public baseline only. A temporary reveal or point of view must never
      // turn interior or targeted examples into a general-purpose lookup.
      const lines = formatPublicBaselineVoiceParts(entity.voiceProfile);
      for (const seed of examples?.get(entity.id) ?? []) {
        lines.push(
          seed.title.trim() ? `${seed.title.trim()}\n${seed.textMd.trim()}` : seed.textMd.trim()
        );
      }
      if (lines.length) parts.push(`## 기본 말투\n${lines.join('\n\n')}`);
    }
    if (canon) {
      parts.push(`## 상세 설정\n${canon}`);
    }
    if (relationLines.length > 0) {
      parts.push(`## 관계\n${relationLines.join('\n')}`);
    }

    // The public index advertises a readable key even for a name-only sheet.
    const text = parts.join('\n\n').trim() || entity.name;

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
      ...(ids?.size ? { relatedIds: [...ids] } : {}),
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

  const ledger = projectLedgerResource(
    visible,
    contentId,
    chatId,
    contentRevision,
    options.includeLedgerResource
  );
  if (ledger) resources.push(ledger);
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
  availableImages: readonly PackageImage[],
  options: { activeOutfitByEntity?: Readonly<Record<string, string>> } = {}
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

    const gender = resolveIllustrationGender(ill.gender);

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

    const liveOutfitKey = options.activeOutfitByEntity?.[entity.id]?.trim();
    const resolvedLiveOutfitId =
      liveOutfitKey && outfits
        ? outfits.find(
            (outfit) =>
              outfit.id === liveOutfitKey ||
              outfit.id.toLowerCase() === liveOutfitKey.toLowerCase() ||
              outfit.label.trim().toLowerCase() === liveOutfitKey.toLowerCase()
          )?.id
        : undefined;
    const activeOutfitId =
      resolvedLiveOutfitId ??
      (ill.activeOutfitId && outfits?.some((outfit) => outfit.id === ill.activeOutfitId)
        ? ill.activeOutfitId
        : undefined);

    profiles.push({
      id: `entity:${contentId}:${entity.id}`,
      name: entity.name,
      ...(gender ? { gender } : {}),
      appearance,
      ...(referenceRef ? { referenceRef } : {}),
      ...(referenceRef && ill.referenceCrop ? { referenceCrop: ill.referenceCrop } : {}),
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
