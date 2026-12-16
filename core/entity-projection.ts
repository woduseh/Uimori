import type { InlineBotAssetEntry } from './bot-asset-placement.js';
import type { CastRole, CastSelection, CastSelectionResult } from './cast-selection.js';
import type { CreativePolicy } from './creative-policy.js';
import type { IllustrationCharacterProfile, IllustrationOutfitSlot } from './illustration.js';
import {
  ILLUSTRATION_CHARACTER_GENDERS,
  type IllustrationCharacterGender,
} from './illustration-profiles.js';
import type { NarrativeEntityKind } from './narrative-entities.js';
import type { FactType } from './narrative-ledger.js';
import type {
  ProjectedScene,
  VisibleEntity,
  VisibleHolderSurface,
  VisibleNarrativeContext,
} from './narrative-visibility.js';
import type { PackageImage } from './package-images.js';
import { countTextTokens } from './text-tokens.js';
import {
  emptyTranslationGuide,
  TRANSLATION_GUIDE_LIMITS,
  type TranslationGuide,
} from './translation-guide.js';
import type { Resource } from './types.js';
import type { SelectedEntityVoice } from './voice-selection.js';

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
  turnFrameMd: string;
  loadedResourceIds: readonly string[];
  visibleResources: readonly Resource[];
  /**
   * Separate resource set evaluated under `audience: 'story-guide'` (excluding 1-shot writer
   * `revealAuthorizations` and writer-only `dramatic_irony` secret relations) whenever it differs
   * from `visibleResources`.
   */
  storyGuideVisibleResources?: readonly Resource[];
  visibleHistory: readonly ProjectedScene[];
  storyUiAssetUrls: Readonly<Record<string, string | null>>;
  inlineBotAssets: readonly InlineBotAssetEntry[];
  povLabel: string;
  activeCastSummary: readonly { entityId: string; name: string; role: CastRole }[];
  factCount: number;
  openThreadCount: number;
  hasStrictEpistemics: boolean;
  hasAuthoritativePerspective: boolean;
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

const MAX_CANON_ENTITY_INDEX_TOKENS = 1_600;
const MAX_CANON_INDEX_SUMMARY_CHARS = 120;
const MAX_TURN_FRAME_FACTS = 16;
const MAX_TURN_FRAME_FACT_TOKENS = 800;
const MAX_UNRELATED_BACKGROUND_FACTS = 3;
const MAX_TURN_FRAME_THREADS = 12;
const MAX_TURN_FRAME_THREAD_TOKENS = 600;

function compactSingleLine(value: string, maxChars: number): string {
  const flat = value.trim().replace(/\s*\r?\n\s*/gu, ' ');
  if (flat.length <= maxChars) return flat;
  return `${flat.slice(0, maxChars - 1).trimEnd()}…`;
}

/**
 * Renders a deterministic, cache-stable static `<entity_index>` strictly over post-visibility entities
 * within `MAX_CANON_ENTITY_INDEX_TOKENS`. Overflow entities stay 100% discoverable via `knowledge.search`.
 */
export function renderCanonEntityIndex(visible: VisibleNarrativeContext): string {
  if (!visible.entities.length) return '';
  const lines: string[] = ['<entity_index>'];
  const denseMode = visible.entities.length > 30;
  let usedTokens = countTextTokens('<entity_index>\n</entity_index>');
  let includedCount = 0;

  for (const entity of visible.entities) {
    const aliasText = entity.aliases.length ? ` (별칭: ${entity.aliases.join(', ')})` : '';
    const kindLabel = ENTITY_KIND_LABELS[entity.kind] ?? entity.kind;
    const summary = denseMode
      ? compactSingleLine(entity.summaryMd, MAX_CANON_INDEX_SUMMARY_CHARS)
      : entity.summaryMd.trim().replace(/\s*\r?\n\s*/gu, ' ');
    const fullLine = summary
      ? `- **${entity.name}**${aliasText} [${kindLabel}]: ${summary}`
      : `- **${entity.name}**${aliasText} [${kindLabel}]`;
    const minimalLine = `- **${entity.name}**${aliasText} [${kindLabel}]`;
    const fullCost = countTextTokens(fullLine);
    if (usedTokens + fullCost <= MAX_CANON_ENTITY_INDEX_TOKENS - 40) {
      lines.push(fullLine);
      usedTokens += fullCost;
      includedCount++;
      continue;
    }
    const minCost = countTextTokens(minimalLine);
    if (usedTokens + minCost <= MAX_CANON_ENTITY_INDEX_TOKENS - 40) {
      lines.push(minimalLine);
      usedTokens += minCost;
      includedCount++;
      continue;
    }
    break;
  }

  const omitted = visible.entities.length - includedCount;
  if (omitted > 0) {
    lines.push(`- 외 ${omitted}개 항목은 knowledge.search로 언제든 조회할 수 있어요.`);
  }
  lines.push('</entity_index>');
  return lines.join('\n');
}

function renderVoiceProfileLines(voice: SelectedEntityVoice): string[] {
  const profile = voice.voiceProfile;
  if (!profile) return [];
  const parts: string[] = [];
  if (profile.baselineMd?.trim()) parts.push(profile.baselineMd.trim());
  if (profile.interiorityMd?.trim()) parts.push(profile.interiorityMd.trim());
  if (profile.addressFormsMd?.trim()) parts.push(profile.addressFormsMd.trim());
  if (profile.avoidanceMd?.trim()) parts.push(profile.avoidanceMd.trim());
  if (!parts.length) return [];
  return ['#### 평소의 말투와 경향 (참고)', parts.join('\n\n')];
}

export function renderNarrativeTurnFrame(
  visible: VisibleNarrativeContext,
  castResult: CastSelectionResult,
  voices: readonly SelectedEntityVoice[],
  policy: CreativePolicy,
  contentId: string,
  options: { request?: string } = {}
): { turnFrameMd: string; loadedResourceIds: string[]; hasOmittedLedgerItems: boolean } {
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

  const hasSceneContent =
    primaryCast.length > 0 ||
    secondaryCast.length > 0 ||
    castResult.candidates.length > 0 ||
    castResult.activeLocationId !== undefined ||
    visible.disclosures.length > 0 ||
    visible.facts.length > 0 ||
    visible.openThreads.length > 0;

  if (!hasSceneContent) {
    return { turnFrameMd: '', loadedResourceIds: [], hasOmittedLedgerItems: false };
  }

  const sections: string[] = [];
  const loadedResourceIds: string[] = [];
  const manifestItems: string[] = [];
  let hasOmittedLedgerItems = false;

  // 1. Perspective & Staging Header
  const headerLines: string[] = ['## 시점과 장면 구도'];
  headerLines.push(`- 시점: ${formatPerspectiveLabel(policy, entitiesById)}`);
  if (policy.perspective.unreliableNarrator) {
    headerLines.push('- 서술 특성: 믿을 수 없는 서술자');
  }
  if (castResult.activeLocationId) {
    const location = entitiesById.get(castResult.activeLocationId);
    if (location) {
      headerLines.push(
        location.summaryMd.trim()
          ? `- 현재 장소: ${location.name} — ${location.summaryMd.trim()}`
          : `- 현재 장소: ${location.name}`
      );
      if (location.sceneBriefMd.trim()) {
        headerLines.push(`  - 장소 참고: ${location.sceneBriefMd.trim()}`);
      }
      manifestItems.push(`entity:${contentId}:${location.id} (${location.name}, 장소 참고)`);
      if (!location.canonDetailMd.trim()) {
        loadedResourceIds.push(`entity:${contentId}:${location.id}`);
      }
    }
  }
  sections.push(headerLines.join('\n'));

  // 2. Active Scene Cast (Tier 0/Tier 1 + Visible Relations + Situational Voice)
  if (primaryCast.length > 0) {
    const castBlocks: string[] = ['## 현재 장면의 인물'];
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
      const hasBrief = entity.sceneBriefMd.trim().length > 0;
      // Sia #6: Avoid repeating exact same summaryMd in Turn Frame when sceneBriefMd already provides
      // the scene brief (summaryMd is already present in Canon's <entity_index>).
      if (hasBrief) {
        lines.push(entity.sceneBriefMd.trim());
      } else if (entity.summaryMd.trim()) {
        lines.push(entity.summaryMd.trim());
      }

      // Visible pairwise relations involving this character
      const memberRelations = activeRelations.filter(
        (rel) =>
          rel.fromEntityId === entity.id ||
          (rel.direction === 'mutual' && rel.toEntityId === entity.id)
      );
      if (memberRelations.length > 0) {
        lines.push('', '#### 관계 참고');
        for (const rel of memberRelations) {
          const otherId = rel.fromEntityId === entity.id ? rel.toEntityId : rel.fromEntityId;
          const otherName = entitiesById.get(otherId)?.name ?? otherId;
          const summary = rel.summaryMd.trim();
          lines.push(
            summary
              ? `- ${otherName}과의 관계 (${rel.relationKind}): ${summary}`
              : `- ${otherName}과의 관계 (${rel.relationKind})`
          );
          if (rel.voiceHintMd.trim()) {
            lines.push(`  - 말투 참고: ${rel.voiceHintMd.trim()}`);
          }
        }
      }

      const voice = voicesByEntity.get(entity.id);
      if (voice) {
        const profileLines = renderVoiceProfileLines(voice);
        if (profileLines.length > 0) {
          lines.push('', ...profileLines);
        }
        // Include any relation voice hints not already emitted under memberRelations
        const shownRelationPartners = new Set(
          memberRelations
            .filter((r) => r.voiceHintMd.trim())
            .map((r) => (r.fromEntityId === entity.id ? r.toEntityId : r.fromEntityId))
        );
        const extraHints = voice.relationVoiceHints.filter(
          (hint) => !shownRelationPartners.has(hint.partnerId)
        );
        if (extraHints.length > 0) {
          lines.push('', '#### 상대별 말투 참고');
          for (const hint of extraHints) {
            lines.push(`- ${hint.partnerName}에게: ${hint.hintMd.trim()}`);
          }
        }
        if (voice.seeds.length > 0) {
          lines.push('', '#### 말투·문체 참고 예문');
          for (const seed of voice.seeds) {
            if (seed.title.trim()) lines.push(`##### ${seed.title.trim()}`);
            lines.push(seed.textMd.trim());
          }
        }
      }

      castBlocks.push(lines.join('\n'));

      const resourceId = `entity:${contentId}:${entity.id}`;
      const hasCanonDetail = entity.canonDetailMd.trim().length > 0;
      manifestItems.push(
        hasCanonDetail
          ? `${resourceId} (${entity.name}, 요약·장면 브리프; 상세 배경은 knowledge.read 가능)`
          : `${resourceId} (${entity.name}, 요약·장면 브리프)`
      );
      if (!hasCanonDetail) {
        loadedResourceIds.push(resourceId);
      }
    }
    sections.push(castBlocks.join('\n\n'));
  }

  // 3. Mentioned / Absent / Conservative Candidates (Tier 0 only — zero voice seeds)
  if (secondaryCast.length > 0 || castResult.candidates.length > 0) {
    const refLines: string[] = ['## 언급·부재 인물 참고'];
    for (const member of secondaryCast) {
      const entity = entitiesById.get(member.entityId);
      if (!entity) continue;
      const summary = entity.summaryMd.trim();
      const roleTag = member.confidence === 'high' ? CAST_ROLE_LABELS[member.role] : '참고';
      refLines.push(
        summary ? `- ${entity.name} (${roleTag}): ${summary}` : `- ${entity.name} (${roleTag})`
      );
    }
    for (const candidate of castResult.candidates) {
      const entity = entitiesById.get(candidate.entityId);
      if (!entity) continue;
      const reason = candidate.evidence[0]?.detail ?? '장면 흐름상 연관 가능성';
      const summary = entity.summaryMd.trim();
      refLines.push(
        summary
          ? `- 함께 있을 가능성이 있는 인물 (참고): ${entity.name} — ${reason} (${summary})`
          : `- 함께 있을 가능성이 있는 인물 (참고): ${entity.name} — ${reason}`
      );
    }
    sections.push(refLines.join('\n'));
  }

  // 4. Epistemic Surfaces & Disclosures (calm separation, ZERO nagging warnings!)
  if (visible.disclosures.length > 0) {
    const epistemicBlocks: string[] = [];
    const focalName = visible.scope.focalEntityId
      ? (entitiesById.get(visible.scope.focalEntityId)?.name ?? '초점 인물')
      : '초점 인물';

    const focalPerceptions: string[] = [];
    const observableLines: string[] = [];
    const clueLines: string[] = [];
    const ironyLines: string[] = [];
    const authorizedLines: string[] = [];
    const knownFactLines: string[] = [];

    const collectSurfaces = (surfaces: readonly VisibleHolderSurface[]) => {
      for (const surface of surfaces) {
        const holderName = entitiesById.get(surface.holderEntityId)?.name ?? surface.holderEntityId;
        if (surface.perceivedMd?.trim() && surface.holderEntityId === visible.scope.focalEntityId) {
          focalPerceptions.push(`- ${surface.perceivedMd.trim()}`);
        }
        const outward = [surface.coverStoryMd?.trim(), surface.observableBehaviorMd?.trim()]
          .filter(Boolean)
          .join(' / ');
        if (outward) {
          observableLines.push(`- ${holderName}: ${outward}`);
        }
        if (surface.permittedCluesMd?.trim()) {
          clueLines.push(
            `- ${holderName} (드러날 수 있는 단서): ${surface.permittedCluesMd.trim()}`
          );
        }
      }
    };

    for (const disclosure of visible.disclosures) {
      if (disclosure.kind === 'surface-only') {
        collectSurfaces(disclosure.holderSurfaces);
      } else if (disclosure.kind === 'dramatic-irony') {
        ironyLines.push(`- 사실 (${disclosure.title}): ${disclosure.truthMd.trim()}`);
        if (disclosure.focalPerceivedMd?.trim()) {
          ironyLines.push(`  - ${focalName}의 인식: ${disclosure.focalPerceivedMd.trim()}`);
        }
        collectSurfaces(disclosure.holderSurfaces);
      } else if (disclosure.authorizedForTurn) {
        authorizedLines.push(`- ${disclosure.title}: ${disclosure.truthMd.trim()}`);
        if (disclosure.intendedRecipients?.length) {
          const names = disclosure.intendedRecipients.map((id) => entitiesById.get(id)?.name ?? id);
          authorizedLines.push(`  - 공개 대상 참고: ${names.join(', ')}`);
        }
        authorizedLines.push('  - 장면의 자연스러운 흐름에 따라 공개 여부와 시점을 판단하세요.');
      } else {
        knownFactLines.push(`- ${disclosure.title}: ${disclosure.truthMd.trim()}`);
        if (visible.scope.narration === 'omniscient' && disclosure.holderStates?.length) {
          for (const holder of disclosure.holderStates) {
            if (holder.state === 'knows' && !holder.perceivedMd?.trim()) continue;
            const holderName =
              entitiesById.get(holder.holderEntityId)?.name ?? holder.holderEntityId;
            const detail = holder.perceivedMd?.trim()
              ? `${holder.state} — ${holder.perceivedMd.trim()}`
              : holder.state;
            knownFactLines.push(`  - ${holderName}의 인식: ${detail}`);
          }
        }
      }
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
      epistemicBlocks.push(`### 서사 사실과 인물의 인식\n${ironyLines.join('\n')}`);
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
      sections.push(`## 인식과 단서\n\n${epistemicBlocks.join('\n\n')}`);
    }
  }

  // 5. Replayed Branch Facts & Open Threads (Sia #6: post-visibility relevance + token budget!)
  if (visible.facts.length > 0 || visible.openThreads.length > 0) {
    const activeCastIds = new Set(primaryCast.map((member) => member.entityId));
    const secondaryCastIds = new Set(secondaryCast.map((member) => member.entityId));
    const focalId = visible.scope.focalEntityId;
    const activeLocId = castResult.activeLocationId;
    const requestTokens = (options.request ?? '')
      .normalize('NFKC')
      .toLowerCase()
      .split(/[\s,.!?;:'"“”‘’()[\]{}<>~…—–-]+/u)
      .filter((token) => token.length >= 2);
    const requestTokenSet = new Set(requestTokens);
    const activeCastNames = primaryCast
      .map((member) => entitiesById.get(member.entityId)?.name?.normalize('NFKC').toLowerCase())
      .filter((name): name is string => Boolean(name && name.length >= 2));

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
        const line = `- [${FACT_TYPE_LABELS[item.fact.factType] ?? item.fact.factType}] ${item.fact.textMd.trim()}`;
        const cost = countTextTokens(line);
        if (chosenFacts.length > 0 && factTokens + cost > MAX_TURN_FRAME_FACT_TOKENS) continue;
        factTokens += cost;
        chosenFacts.push(item);
      }
      // Restore chronological order for natural reading
      chosenFacts.sort((a, b) => a.index - b.index);

      if (chosenFacts.length > 0) {
        const factLines = chosenFacts.map(
          ({ fact }) =>
            `- [${FACT_TYPE_LABELS[fact.factType] ?? fact.factType}] ${fact.textMd.trim()}`
        );
        const omittedFacts = visible.facts.length - chosenFacts.length;
        if (omittedFacts > 0) {
          hasOmittedLedgerItems = true;
          factLines.push(
            `- 외 ${omittedFacts}건의 분기 기록은 knowledge.search로 필요할 때 확인할 수 있어요.`
          );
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
        const threadLines = chosenThreads.map(({ thread }) =>
          thread.summaryMd.trim()
            ? `- ${thread.title}: ${thread.summaryMd.trim()}`
            : `- ${thread.title}`
        );
        const omittedThreads = visible.openThreads.length - chosenThreads.length;
        if (omittedThreads > 0) {
          hasOmittedLedgerItems = true;
          threadLines.push(
            `- 외 ${omittedThreads}건의 열린 흐름은 knowledge.search로 확인할 수 있어요.`
          );
        }
        ledgerBlocks.push(`### 열려 있는 흐름과 약속\n${threadLines.join('\n')}`);
      }
    }

    if (ledgerBlocks.length > 0) {
      sections.push(`## 현재 분기 사실과 열린 흐름\n\n${ledgerBlocks.join('\n\n')}`);
    }
  }

  // 6. Calm <loaded_references> manifest (Phēmē #22 non-restrictive framing)
  if (manifestItems.length > 0) {
    sections.push(
      [
        '<loaded_references>',
        `이미 정리된 항목: ${manifestItems.join(', ')}`,
        '이 장면에 필요한 주요 인물·말투·흐름을 위에 정리해 두었어요. 충분하면 바로 집필하고, 더 깊은 배경 원문이나 다른 항목이 필요할 때만 knowledge.*를 자유롭게 참고하세요.',
        '</loaded_references>',
      ].join('\n')
    );
  }

  return {
    turnFrameMd: `<turn_frame>\n${sections.join('\n\n')}\n</turn_frame>`,
    loadedResourceIds,
    hasOmittedLedgerItems,
  };
}

export function projectVisibleEntityResources(
  visible: VisibleNarrativeContext,
  contentId: string,
  chatId: string,
  contentRevision: number,
  options: { includeLedgerResource?: boolean } = {}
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
    if (entity.summaryMd.trim()) {
      parts.push(`## 요약\n${entity.summaryMd.trim()}`);
    }
    if (entity.sceneBriefMd.trim()) {
      parts.push(`## 장면 브리프\n${entity.sceneBriefMd.trim()}`);
    }
    if (entity.canonDetailMd.trim()) {
      parts.push(`## 상세 설정\n${entity.canonDetailMd.trim()}`);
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

  // Sia #6: When visible branch facts or open threads are omitted from Turn Frame (by count OR token budget),
  // expose the full post-visibility list as a discoverable resource so older/off-screen facts stay searchable via knowledge.*.
  if (
    options.includeLedgerResource ||
    visible.facts.length > MAX_TURN_FRAME_FACTS ||
    visible.openThreads.length > MAX_TURN_FRAME_THREADS
  ) {
    const ledgerSections: string[] = [];
    if (visible.facts.length > 0) {
      ledgerSections.push(
        `## 현재 분기 사실\n${visible.facts
          .map(
            (fact) =>
              `- [${FACT_TYPE_LABELS[fact.factType] ?? fact.factType}] ${fact.textMd.trim()}`
          )
          .join('\n')}`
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
    const ledgerText = ledgerSections.join('\n\n').trim();
    if (ledgerText) {
      resources.push({
        id: `ledger:${contentId}:facts`,
        chatId,
        kind: 'lore',
        revision: contentRevision,
        title: '현재 분기 서사 기록',
        description: `현재 분기의 확인된 사실 ${visible.facts.length}건, 열린 흐름 ${visible.openThreads.length}건`,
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
      ? ill.outfits.map((outfit) => ({
          id: outfit.id,
          label: outfit.name,
          prompt: outfit.promptMd,
        }))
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
  botAssetsEnabled: boolean
): { urlMap: Map<string, string | null>; inlineAssets: InlineBotAssetEntry[] } {
  const urlMap = new Map<string, string | null>();
  if (!botAssetsEnabled) return { urlMap, inlineAssets: [] };

  const imagesById = new Map(images.map((image) => [image.id, image]));
  const entries: {
    namespacedKey: string;
    shortKey: string;
    url: string;
    image: PackageImage;
  }[] = [];

  for (const entity of visible.entities) {
    const aliases = entity.projection.storyUi?.assetAliases;
    if (!aliases?.length) continue;
    for (const item of aliases) {
      const image = imagesById.get(item.imageId);
      if (!image || image.allowedUse === 'profile') continue;
      const shortKey = item.alias.trim().toLowerCase();
      if (!shortKey) continue;
      const namespacedKey = `${entity.slug.toLowerCase()}/${shortKey}`;
      const url = `/api/package-image-blobs/${image.blobHash}`;

      // Namespaced alias registration
      const prevNamespaced = urlMap.get(namespacedKey);
      urlMap.set(
        namespacedKey,
        prevNamespaced === undefined || prevNamespaced === url ? url : null
      );

      // Short alias registration: NEVER overwrite existing Risu alias; mark ambiguous conflicts null
      if (!existingRisuUrls.has(shortKey)) {
        const prevShort = urlMap.get(shortKey);
        urlMap.set(shortKey, prevShort === undefined || prevShort === url ? url : null);
      }

      entries.push({ namespacedKey, shortKey, url, image });
    }
  }

  const inlineAssets: InlineBotAssetEntry[] = [];
  const seenAliases = new Set<string>();
  for (const entry of entries) {
    // Prefer short alias if unambiguously resolved to this URL; else use namespaced alias
    const shortResolves =
      !existingRisuUrls.has(entry.shortKey) && urlMap.get(entry.shortKey) === entry.url;
    const namespacedResolves = urlMap.get(entry.namespacedKey) === entry.url;
    const resolvedAlias = shortResolves
      ? entry.shortKey
      : namespacedResolves
        ? entry.namespacedKey
        : null;
    if (!resolvedAlias || seenAliases.has(resolvedAlias)) continue;
    seenAliases.add(resolvedAlias);
    inlineAssets.push({
      ...(entry.image.title && entry.image.title !== resolvedAlias
        ? { title: entry.image.title }
        : {}),
      ...(entry.image.description ? { description: entry.image.description } : {}),
      name: resolvedAlias,
      tag: `{{img::${resolvedAlias}}}`,
    });
  }

  return { urlMap, inlineAssets };
}
