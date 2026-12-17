import type { CastSelection } from './cast-selection.js';
import type { CreativePolicy } from './creative-policy.js';
import type { VoiceProfile, VoiceSeedChannel } from './narrative-entities.js';
import type { TurnDirection } from './narrative-ledger.js';
import type { VisibleNarrativeContext, VisibleVoiceSeed } from './narrative-visibility.js';
import type { NativeOpeningStaging } from './native-work.js';
import { countTextTokens } from './text-tokens.js';

export const MAX_VOICE_TOKENS = 10_000;
export const MAX_VOICE_SEEDS_PER_ENTITY = 5;

export type SelectedEntityVoice = {
  entityId: string;
  role: 'focal' | 'present' | 'remote';
  voiceProfile?: VoiceProfile;
  relationVoiceHints: { partnerId: string; partnerName: string; hintMd: string }[];
  seeds: VisibleVoiceSeed[];
};

export type SelectVoicesOptions = {
  policy: CreativePolicy;
  request: string;
  direction?: TurnDirection | null;
  openingStaging?: NativeOpeningStaging | null;
  maxVoiceTokens?: number;
};

function normalizeTag(value: string): string {
  return value.normalize('NFKC').trim().toLowerCase();
}

function hasVoiceProfileContent(profile: VoiceProfile): boolean {
  return Boolean(
    profile.baselineMd?.trim() ||
      profile.interiorityMd?.trim() ||
      profile.addressFormsMd?.trim() ||
      profile.avoidanceMd?.trim()
  );
}

function allowedChannelsForRole(
  role: 'focal' | 'present' | 'remote',
  policy: CreativePolicy
): readonly VoiceSeedChannel[] {
  if (role === 'focal') return ['dialogue', 'interior', 'narration', 'letter'];
  if (role === 'present') {
    return policy.perspective.distance === 'omniscient' ? ['dialogue', 'interior'] : ['dialogue'];
  }
  return ['letter', 'dialogue'];
}

function seedTokenCost(seed: VisibleVoiceSeed): number {
  const combined = seed.title.trim() ? `${seed.title}\n${seed.textMd}` : seed.textMd;
  return countTextTokens(combined);
}

export function selectVoicesForCast(
  visible: VisibleNarrativeContext,
  cast: readonly CastSelection[],
  options: SelectVoicesOptions
): SelectedEntityVoice[] {
  const { policy } = options;
  if (policy.context.voice === 'off') return [];

  const eligibleCast = cast.filter(
    (entry): entry is CastSelection & { role: 'focal' | 'present' | 'remote' } =>
      entry.role === 'focal' || entry.role === 'present' || entry.role === 'remote'
  );
  if (!eligibleCast.length) return [];

  const entitiesById = new Map(visible.entities.map((entity) => [entity.id, entity]));
  const activeCastIds = new Set(eligibleCast.map((entry) => entry.entityId));
  const normalizedRequest = normalizeTag(options.request);
  const activeSituationTags = new Set<string>(
    [
      ...(options.direction?.situationTags ?? []).map(normalizeTag),
      ...(options.openingStaging?.situationTags ?? []).map(normalizeTag),
    ].filter(Boolean)
  );

  const maxTokens = options.maxVoiceTokens ?? MAX_VOICE_TOKENS;
  type PendingVoiceDraft = {
    entityId: string;
    role: 'focal' | 'present' | 'remote';
    voiceProfile?: VoiceProfile;
    relationVoiceHints: { partnerId: string; partnerName: string; hintMd: string }[];
    chosen: { seed: VisibleVoiceSeed; score: number; cost: number }[];
  };
  const drafts: PendingVoiceDraft[] = [];

  for (const member of eligibleCast) {
    const entity = entitiesById.get(member.entityId);
    if (!entity) continue;

    const activePartnerIds = new Set<string>();
    for (const id of activeCastIds) {
      if (id !== member.entityId) activePartnerIds.add(id);
    }

    const relationVoiceHints: SelectedEntityVoice['relationVoiceHints'] = [];
    const seenPartnerHints = new Set<string>();
    for (const relation of visible.relations) {
      if (!relation.voiceHintMd.trim()) continue;
      let partnerId: string | undefined;
      if (relation.fromEntityId === entity.id && activePartnerIds.has(relation.toEntityId)) {
        partnerId = relation.toEntityId;
      } else if (
        relation.direction === 'mutual' &&
        relation.toEntityId === entity.id &&
        activePartnerIds.has(relation.fromEntityId)
      ) {
        partnerId = relation.fromEntityId;
      }
      if (!partnerId) continue;
      const key = `${partnerId}\0${relation.voiceHintMd}`;
      if (seenPartnerHints.has(key)) continue;
      seenPartnerHints.add(key);
      const partner = entitiesById.get(partnerId);
      if (!partner) continue;
      relationVoiceHints.push({
        partnerId,
        partnerName: partner.name,
        hintMd: relation.voiceHintMd,
      });
    }

    const voiceProfile = hasVoiceProfileContent(entity.voiceProfile)
      ? entity.voiceProfile
      : undefined;

    if (policy.context.voice === 'compact') {
      if (voiceProfile || relationVoiceHints.length > 0) {
        drafts.push({
          entityId: entity.id,
          role: member.role,
          ...(voiceProfile ? { voiceProfile } : {}),
          relationVoiceHints,
          chosen: [],
        });
      }
      continue;
    }

    const allowedChannels = new Set(allowedChannelsForRole(member.role, policy));
    const letterBoost =
      policy.form === 'epistolary' || (member.role === 'remote' && member.confidence === 'high')
        ? 15
        : 0;

    type ScoredSeed = {
      seed: VisibleVoiceSeed;
      matchesPartner: boolean;
      situationHits: number;
      isBaseline: boolean;
      score: number;
    };

    const scored: ScoredSeed[] = [];
    for (const seed of visible.voiceSeeds) {
      if (seed.entityId !== entity.id) continue;
      if (!allowedChannels.has(seed.channel)) continue;

      // Never auto-dump seeds addressed exclusively to absent third parties.
      const hasPartners = seed.partnerIds.length > 0;
      const partnerHits = hasPartners
        ? seed.partnerIds.filter((pid) => activePartnerIds.has(pid)).length
        : 0;
      if (hasPartners && partnerHits === 0) continue;

      const allTags = [...seed.situationTags, ...seed.intentTags].map(normalizeTag).filter(Boolean);
      let situationHits = 0;
      for (const tag of allTags) {
        if (
          activeSituationTags.has(tag) ||
          (normalizedRequest && normalizedRequest.includes(tag))
        ) {
          situationHits++;
        }
      }

      const isBaseline = seed.partnerIds.length === 0 && allTags.length === 0;

      // Do not dump situation-gated seeds whose tags do not apply to this scene.
      if (!hasPartners && !isBaseline && situationHits === 0) continue;

      // Sia #6: Penalize explicitly tagged situations that conflict/don't match active tags even when partner matches.
      const unmatchedSituationPenalty =
        allTags.length > 0 && situationHits === 0 ? (activeSituationTags.size > 0 ? -90 : -45) : 0;

      const score =
        (partnerHits > 0 ? 100 + partnerHits * 10 : 0) +
        situationHits * 60 +
        unmatchedSituationPenalty +
        (isBaseline ? 30 : 0) +
        (seed.channel === 'letter' ? letterBoost : 0) +
        seed.priority;

      scored.push({
        seed,
        matchesPartner: partnerHits > 0,
        situationHits,
        isBaseline,
        score,
      });
    }

    const compareScored = (a: ScoredSeed, b: ScoredSeed) =>
      b.score - a.score ||
      b.seed.priority - a.seed.priority ||
      (a.seed.id < b.seed.id ? -1 : a.seed.id > b.seed.id ? 1 : 0);

    const chosen: ScoredSeed[] = [];
    const chosenIds = new Set<string>();
    const pickBest = (predicate: (item: ScoredSeed) => boolean) => {
      const candidate = scored
        .filter((item) => !chosenIds.has(item.seed.id) && predicate(item))
        .sort(compareScored)[0];
      if (candidate) {
        chosen.push(candidate);
        chosenIds.add(candidate.seed.id);
      }
    };

    // 3-slot priority per character: Partner/Relation -> Situational/Intent -> Baseline
    pickBest((item) => item.matchesPartner);
    pickBest((item) => item.situationHits > 0);
    pickBest((item) => item.isBaseline);

    // Fill remaining slots up to MAX_VOICE_SEEDS_PER_ENTITY with highest-scoring relevant seeds
    const remaining = scored.filter((item) => !chosenIds.has(item.seed.id)).sort(compareScored);
    for (const item of remaining) {
      if (chosen.length >= MAX_VOICE_SEEDS_PER_ENTITY) break;
      chosen.push(item);
      chosenIds.add(item.seed.id);
    }

    drafts.push({
      entityId: entity.id,
      role: member.role,
      ...(voiceProfile ? { voiceProfile } : {}),
      relationVoiceHints,
      chosen: chosen.map((item) => ({
        seed: item.seed,
        score: item.score,
        cost: seedTokenCost(item.seed),
      })),
    });
  }

  // Sia #6: Apply global voice token budget by retaining highest-scored whole seeds first
  // (dropping lowest-scored seeds first across all cast, NEVER truncating a seed mid-sentence).
  const allCandidates = drafts.flatMap((draft, draftIndex) =>
    draft.chosen.map((item, slotIndex) => ({
      draftIndex,
      slotIndex,
      seedId: item.seed.id,
      score: item.score,
      cost: item.cost,
    }))
  );
  allCandidates.sort(
    (a, b) =>
      b.score - a.score ||
      a.slotIndex - b.slotIndex ||
      a.draftIndex - b.draftIndex ||
      (a.seedId < b.seedId ? -1 : a.seedId > b.seedId ? 1 : 0)
  );
  const keptSeedIds = new Set<string>();
  let usedTokens = 0;
  for (const item of allCandidates) {
    if (usedTokens + item.cost > maxTokens) continue;
    usedTokens += item.cost;
    keptSeedIds.add(item.seedId);
  }

  const results: SelectedEntityVoice[] = [];
  for (const draft of drafts) {
    const fittedSeeds = draft.chosen
      .filter((item) => keptSeedIds.has(item.seed.id))
      .map((item) => item.seed);
    if (draft.voiceProfile || draft.relationVoiceHints.length > 0 || fittedSeeds.length > 0) {
      results.push({
        entityId: draft.entityId,
        role: draft.role,
        ...(draft.voiceProfile ? { voiceProfile: draft.voiceProfile } : {}),
        relationVoiceHints: draft.relationVoiceHints,
        seeds: fittedSeeds,
      });
    }
  }

  return results;
}
