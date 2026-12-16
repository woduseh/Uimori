import type { EpistemicMode } from './creative-policy.js';
import type {
  DisclosurePolicy,
  EntityProjectionConfig,
  EpistemicHolderState,
  NarrativeEntityKind,
  NarrativeGraph,
  RelationDirection,
  VisibilityRule,
  VoiceProfile,
  VoiceSeedChannel,
} from './narrative-entities.js';
import type {
  NarrativeTimeAnchor,
  RelationshipFactDetails,
  ReplayedFact,
  ReplayedNarrativeState,
  ReplayedThread,
} from './narrative-ledger.js';
export {
  detectPublicSecretOverlap,
  type PublicSecretOverlapWarning,
} from './narrative-overlap.js';
import { sceneInContext } from './scene-context.js';
import { sha256Hex } from './sha256.js';
import { compareStoryGuideCardRecency, type StoryGuideCharacterCard } from './story-guide.js';
import type { RunSnapshot } from './types.js';

export type VisibilityAudience = 'writer' | 'translator' | 'illustrator' | 'story-guide';
export type VisibilityNarration = 'limited' | 'omniscient' | 'objective';

export type VisibilityScope = {
  focalEntityId?: string;
  audience: VisibilityAudience;
  narration: VisibilityNarration;
  epistemicMode: EpistemicMode;
  /** ONLY populated for audience === 'writer' from 1-shot TurnDirection.revealAuthorizations. */
  authorizedSecretIds: readonly string[];
  /** Optional map of secretId -> intendedRecipients from TurnDirection.revealAuthorizations. */
  authorizedRecipientsBySecret?: Readonly<Record<string, readonly string[]>>;
  branchHead: string | null;
  timeAnchor?: NarrativeTimeAnchor;
};

export type SceneVisibilityOverride =
  | { kind: 'verbatim' }
  | { kind: 'restricted'; visibleText: string; sourceHash?: string }
  | { kind: 'omitted' };

export type ProjectedScene =
  | { kind: 'verbatim'; sourceId: string; sourceHash: string; text: string }
  | { kind: 'restricted'; sourceId: string; visibleText: string; projectionHash: string }
  | { kind: 'omitted'; sourceId: string };

export type VisibleEntity = {
  id: string;
  slug: string;
  kind: NarrativeEntityKind;
  name: string;
  aliases: readonly string[];
  summaryMd: string;
  sceneBriefMd: string;
  canonDetailMd: string;
  voiceProfile: VoiceProfile;
  projection: EntityProjectionConfig;
  sortOrder: number;
};

export type VisibleRelation = {
  id: string;
  fromEntityId: string;
  toEntityId: string;
  relationKind: string;
  direction: RelationDirection;
  summaryMd: string;
  voiceHintMd: string;
};

export type VisibleVoiceSeed = {
  id: string;
  entityId: string;
  title: string;
  channel: VoiceSeedChannel;
  partnerIds: readonly string[];
  situationTags: readonly string[];
  intentTags: readonly string[];
  textMd: string;
  priority: number;
};

export type VisibleHolderSurface = {
  holderEntityId: string;
  /** Present ONLY when holderEntityId === scope.focalEntityId (or omniscient/dramatic_irony). */
  perceivedMd?: string;
  observableBehaviorMd?: string;
  coverStoryMd?: string;
  /** Omitted under 'strict'; included under 'hint_only' / 'dramatic_irony'. */
  permittedCluesMd?: string;
};

export type VisibleDisclosure =
  | {
      kind: 'known-fact';
      epistemicId: string;
      title: string;
      subjectEntityId: string | null;
      truthMd: string;
      authorizedForTurn?: boolean;
      /** True when focal character already knows this fact and the author authorized sharing/confiding it this turn. */
      authorizedShareForTurn?: boolean;
      intendedRecipients?: readonly string[];
      holderStates?: readonly {
        holderEntityId: string;
        state: EpistemicHolderState;
        perceivedMd?: string;
      }[];
    }
  | {
      kind: 'dramatic-irony';
      epistemicId: string;
      title: string;
      subjectEntityId: string | null;
      truthMd: string;
      focalPerceivedMd?: string;
      holderSurfaces: readonly VisibleHolderSurface[];
    }
  | {
      /** ZERO truthMd, ZERO revealConditionMd, ZERO secret id/slug/title/subjectEntityId! */
      kind: 'surface-only';
      holderSurfaces: readonly VisibleHolderSurface[];
    };

export type VisibleNarrativeContext = {
  /**
   * Non-interfering full-request visibility digest: hashes ONLY (audience, narration, epistemicMode,
   * focalEntityId, sorted truthVisibleEpistemicIds, sorted authorizedSecretIds, projectedSceneDigests).
   * NEVER hashes withheld truth_md or withheld counts!
   */
  visibilityKey: string;
  /**
   * Scene-independent, 1-shot-independent durable epistemic policy digest used for compaction
   * summary reuse and durable character card validation (excludes newly appended verbatim scenes
   * and 1-shot revealAuthorizations).
   */
  policyKey: string;
  scope: VisibilityScope;
  entities: readonly VisibleEntity[];
  relations: readonly VisibleRelation[];
  voiceSeeds: readonly VisibleVoiceSeed[];
  disclosures: readonly VisibleDisclosure[];
  facts: readonly ReplayedFact[];
  openThreads: readonly ReplayedThread[];
  /**
   * Post-visibility current scene location derived strictly from visible scene-wide or
   * focal-character location facts (or work defaultLocationId). NEVER leaks author-only/
   * secret/known-by private locations, and NEVER gets hijacked by off-screen non-focal travel!
   */
  currentLocationId?: string;
  /**
   * Post-visibility individual character whereabouts keyed by entityId -> locationId.
   * Derived strictly from visible location facts; kept decoupled from scene-level location.
   */
  entityLocations: Readonly<Record<string, string>>;
  history: readonly ProjectedScene[];
  /** Author/receipt diagnostic ONLY — NEVER rendered to any model or tool output! */
  withheldSecretCount: number;
  /** Visible secret IDs (for internal diagnostics/policy checks only). */
  truthVisibleEpistemicIds: readonly string[];
};

const POLICY_RANK: Readonly<Record<DisclosurePolicy, number>> = {
  strict: 2,
  hint_only: 1,
  dramatic_irony: 0,
};

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
}

export function strictestEpistemicPolicy(
  scopeMode: EpistemicMode,
  itemPolicy: DisclosurePolicy
): DisclosurePolicy {
  return POLICY_RANK[scopeMode] >= POLICY_RANK[itemPolicy] ? scopeMode : itemPolicy;
}

export function isVisibilityRuleAllowed(
  rule: VisibilityRule,
  scope: VisibilityScope,
  truthVisibleSet: ReadonlySet<string>
): boolean {
  switch (rule.kind) {
    case 'public':
      return true;
    case 'author-only':
      return false;
    case 'known-by': {
      if (scope.audience === 'translator' || scope.audience === 'illustrator') return false;
      if (rule.entityIds.length === 0) return false;
      if (scope.narration === 'omniscient') return true;
      return scope.focalEntityId !== undefined && rule.entityIds.includes(scope.focalEntityId);
    }
    case 'requires-secret':
      return truthVisibleSet.has(rule.secretId);
  }
}

export function evaluateNarrativeVisibility(
  graph: NarrativeGraph,
  replayedState: ReplayedNarrativeState,
  scope: VisibilityScope,
  history: RunSnapshot['history'],
  sceneOverrides?: Readonly<Record<string, SceneVisibilityOverride>>,
  defaultLocationId?: string
): VisibleNarrativeContext {
  const normalizedAuthorized =
    scope.audience === 'writer' ? [...new Set(scope.authorizedSecretIds)].sort() : [];
  const authorizedSet = new Set(normalizedAuthorized);
  const effectiveScope: VisibilityScope = {
    ...scope,
    authorizedSecretIds: normalizedAuthorized,
    ...(scope.audience === 'writer' && scope.authorizedRecipientsBySecret
      ? { authorizedRecipientsBySecret: scope.authorizedRecipientsBySecret }
      : {}),
  };

  const entities: VisibleEntity[] = graph.entities
    .filter((entity) => !entity.archived)
    .sort(
      (a, b) =>
        a.sortOrder - b.sortOrder ||
        (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0) ||
        (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
    )
    .map((entity) => ({
      id: entity.id,
      slug: entity.slug,
      kind: entity.kind,
      name: entity.name,
      aliases: [...entity.aliases],
      summaryMd: entity.summaryMd,
      sceneBriefMd: entity.sceneBriefMd,
      canonDetailMd: entity.canonDetailMd,
      voiceProfile: structuredClone(entity.voiceProfile),
      projection: structuredClone(entity.projection),
      sortOrder: entity.sortOrder,
    }));
  const visibleEntityIds = new Set(entities.map((entity) => entity.id));
  const entityOrderById = new Map(entities.map((entity, index) => [entity.id, index]));

  const truthVisibleEpistemicIds: string[] = [];
  const durableTruthVisibleEpistemicIds: string[] = [];
  const knownOrIronyDisclosures: VisibleDisclosure[] = [];
  const surfaceOnlyDisclosures: Extract<VisibleDisclosure, { kind: 'surface-only' }>[] = [];
  let withheldSecretCount = 0;

  const sortedEpistemics = [...graph.epistemics].sort((a, b) =>
    a.id < b.id ? -1 : a.id > b.id ? 1 : 0
  );

  const isNonWriterAudience =
    effectiveScope.audience === 'translator' || effectiveScope.audience === 'illustrator';

  for (const epistemic of sortedEpistemics) {
    const effectivePolicy = strictestEpistemicPolicy(
      effectiveScope.epistemicMode,
      epistemic.disclosurePolicy
    );

    if (isNonWriterAudience) {
      if (epistemic.defaultRevealed) {
        truthVisibleEpistemicIds.push(epistemic.id);
        durableTruthVisibleEpistemicIds.push(epistemic.id);
        knownOrIronyDisclosures.push({
          kind: 'known-fact',
          epistemicId: epistemic.id,
          title: epistemic.title,
          subjectEntityId: epistemic.subjectEntityId,
          truthMd: epistemic.truthMd,
        });
      } else {
        withheldSecretCount++;
      }
      continue;
    }

    const replayedHolders = replayedState.epistemicStates[epistemic.id] ?? {};
    const focalReplayed = effectiveScope.focalEntityId
      ? replayedHolders[effectiveScope.focalEntityId]
      : undefined;
    const focalState: EpistemicHolderState = focalReplayed?.state ?? 'unaware';
    const isAuthorized = effectiveScope.audience === 'writer' && authorizedSet.has(epistemic.id);
    const isDurablyKnown =
      epistemic.defaultRevealed ||
      effectiveScope.narration === 'omniscient' ||
      focalState === 'knows';
    const isDurablyVisible =
      isDurablyKnown ||
      (effectivePolicy === 'dramatic_irony' && effectiveScope.audience === 'writer');
    const isKnownFact = isDurablyKnown || isAuthorized;

    const baseHolderMap = new Map(epistemic.holders.map((h) => [h.holderEntityId, h]));
    const holderIds = [
      ...new Set([
        ...epistemic.holders.map((h) => h.holderEntityId),
        ...Object.keys(replayedHolders),
      ]),
    ]
      .filter((id) => visibleEntityIds.has(id))
      .sort(
        (a, b) =>
          (entityOrderById.get(a) ?? Number.MAX_SAFE_INTEGER) -
            (entityOrderById.get(b) ?? Number.MAX_SAFE_INTEGER) || (a < b ? -1 : a > b ? 1 : 0)
      );

    // Sia #4: When a holder exists in replayedHolders, replayNarrativeLedger already finalized
    // its state and perceivedMd — NEVER fall back to baseHolder.perceivedMd after a state change!
    const resolveHolderPerceived = (holderEntityId: string): string => {
      if (Object.hasOwn(replayedHolders, holderEntityId)) {
        return replayedHolders[holderEntityId]?.perceivedMd ?? '';
      }
      return baseHolderMap.get(holderEntityId)?.perceivedMd ?? '';
    };

    const buildHolderSurfaces = (allowAllPerceived: boolean, allowClues: boolean) => {
      const surfaces: VisibleHolderSurface[] = [];
      for (const holderEntityId of holderIds) {
        const baseHolder = baseHolderMap.get(holderEntityId);
        const perceivedRaw = resolveHolderPerceived(holderEntityId);
        const allowPerceived = allowAllPerceived || holderEntityId === effectiveScope.focalEntityId;
        const perceivedMd = allowPerceived && perceivedRaw.trim() ? perceivedRaw : undefined;
        const observableBehaviorMd = baseHolder?.observableBehaviorMd?.trim()
          ? baseHolder.observableBehaviorMd
          : undefined;
        const coverStoryMd = baseHolder?.coverStoryMd?.trim() ? baseHolder.coverStoryMd : undefined;
        const permittedCluesMd =
          allowClues && baseHolder?.permittedCluesMd?.trim()
            ? baseHolder.permittedCluesMd
            : undefined;
        if (perceivedMd || observableBehaviorMd || coverStoryMd || permittedCluesMd) {
          surfaces.push({
            holderEntityId,
            ...(perceivedMd ? { perceivedMd } : {}),
            ...(observableBehaviorMd ? { observableBehaviorMd } : {}),
            ...(coverStoryMd ? { coverStoryMd } : {}),
            ...(permittedCluesMd ? { permittedCluesMd } : {}),
          });
        }
      }
      return surfaces;
    };

    if (isKnownFact) {
      truthVisibleEpistemicIds.push(epistemic.id);
      if (isDurablyVisible) durableTruthVisibleEpistemicIds.push(epistemic.id);
      const authorizedForTurn = isAuthorized && !isDurablyKnown;
      const authorizedShareForTurn = isAuthorized && isDurablyKnown;
      const intendedRecipients = isAuthorized
        ? effectiveScope.authorizedRecipientsBySecret?.[epistemic.id]
        : undefined;
      const holderStates = holderIds.map((holderEntityId) => {
        const baseHolder = baseHolderMap.get(holderEntityId);
        const replayed = replayedHolders[holderEntityId];
        const state = replayed?.state ?? baseHolder?.state ?? 'unaware';
        const perceivedRaw = resolveHolderPerceived(holderEntityId);
        return {
          holderEntityId,
          state,
          ...(perceivedRaw.trim() ? { perceivedMd: perceivedRaw } : {}),
        };
      });
      knownOrIronyDisclosures.push({
        kind: 'known-fact',
        epistemicId: epistemic.id,
        title: epistemic.title,
        subjectEntityId: epistemic.subjectEntityId,
        truthMd: epistemic.truthMd,
        ...(authorizedForTurn ? { authorizedForTurn: true } : {}),
        ...(authorizedShareForTurn ? { authorizedShareForTurn: true } : {}),
        ...(intendedRecipients?.length ? { intendedRecipients: [...intendedRecipients] } : {}),
        ...(holderStates.length ? { holderStates } : {}),
      });
      continue;
    }

    if (effectivePolicy === 'dramatic_irony' && effectiveScope.audience === 'writer') {
      truthVisibleEpistemicIds.push(epistemic.id);
      durableTruthVisibleEpistemicIds.push(epistemic.id);
      const focalPerceivedRaw = effectiveScope.focalEntityId
        ? resolveHolderPerceived(effectiveScope.focalEntityId)
        : '';
      knownOrIronyDisclosures.push({
        kind: 'dramatic-irony',
        epistemicId: epistemic.id,
        title: epistemic.title,
        subjectEntityId: epistemic.subjectEntityId,
        truthMd: epistemic.truthMd,
        ...(focalPerceivedRaw.trim() ? { focalPerceivedMd: focalPerceivedRaw } : {}),
        holderSurfaces: buildHolderSurfaces(true, true),
      });
      continue;
    }

    // Withheld under strict / hint_only (or story-guide non-known).
    // ZERO truthMd, revealConditionMd, epistemicId, slug, title, or subjectEntityId!
    withheldSecretCount++;
    const holderSurfaces = buildHolderSurfaces(false, effectivePolicy === 'hint_only');
    if (holderSurfaces.length > 0) {
      surfaceOnlyDisclosures.push({
        kind: 'surface-only',
        holderSurfaces,
      });
    }
  }

  // Sort surface-only disclosures strictly by their visible content (NEVER secret id/slug)
  // so withheld secret ordering/identifiers cannot leak via array order.
  surfaceOnlyDisclosures.sort((a, b) => {
    const ka = canonicalJson(a.holderSurfaces);
    const kb = canonicalJson(b.holderSurfaces);
    return ka < kb ? -1 : ka > kb ? 1 : 0;
  });

  const disclosures: VisibleDisclosure[] = [...knownOrIronyDisclosures, ...surfaceOnlyDisclosures];
  const sortedTruthVisibleIds = [...truthVisibleEpistemicIds].sort();
  const truthVisibleSet = new Set(sortedTruthVisibleIds);

  const facts = replayedState.facts.filter((fact) =>
    isVisibilityRuleAllowed(fact.visibility, effectiveScope, truthVisibleSet)
  );
  const openThreads = replayedState.openThreads.filter((thread) =>
    isVisibilityRuleAllowed(thread.visibility, effectiveScope, truthVisibleSet)
  );

  // Fold visible relationship ledger facts (already scoped up to readThroughRevision in flashback mode)
  // onto baseline graph relations AFTER verifying original relation visibility/epistemic gates.
  const relationOverlays = new Map<string, RelationshipFactDetails>();
  for (const fact of facts) {
    if (fact.factType === 'relationship' && fact.relationship) {
      relationOverlays.set(fact.relationship.relationId, fact.relationship);
    }
  }

  const relations: VisibleRelation[] = graph.relations
    .filter((relation) => {
      if (
        !visibleEntityIds.has(relation.fromEntityId) ||
        !visibleEntityIds.has(relation.toEntityId)
      )
        return false;
      if (relation.visibility === 'public') return true;
      if (relation.epistemicId === null) {
        if (effectiveScope.narration === 'omniscient' && effectiveScope.audience === 'writer') {
          return true;
        }
        if (
          relation.visibility === 'known-by' &&
          effectiveScope.audience !== 'translator' &&
          effectiveScope.audience !== 'illustrator' &&
          effectiveScope.focalEntityId !== undefined
        ) {
          return (
            effectiveScope.focalEntityId === relation.fromEntityId ||
            effectiveScope.focalEntityId === relation.toEntityId
          );
        }
        return false;
      }
      return truthVisibleSet.has(relation.epistemicId);
    })
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .flatMap((relation) => {
      const overlay = relationOverlays.get(relation.id);
      if (overlay?.state === 'inactive') return [];
      return [
        {
          id: relation.id,
          fromEntityId: relation.fromEntityId,
          toEntityId: relation.toEntityId,
          relationKind: relation.relationKind,
          direction: relation.direction,
          summaryMd: overlay?.summaryMd !== undefined ? overlay.summaryMd : relation.summaryMd,
          voiceHintMd:
            overlay?.voiceHintMd !== undefined ? overlay.voiceHintMd : relation.voiceHintMd,
        },
      ];
    });

  const voiceSeeds: VisibleVoiceSeed[] = graph.voiceSeeds
    .filter(
      (seed) =>
        visibleEntityIds.has(seed.entityId) &&
        isVisibilityRuleAllowed(seed.visibility, effectiveScope, truthVisibleSet)
    )
    .sort(
      (a, b) =>
        (a.entityId < b.entityId ? -1 : a.entityId > b.entityId ? 1 : 0) ||
        b.priority - a.priority ||
        (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
    )
    .map((seed) => ({
      id: seed.id,
      entityId: seed.entityId,
      title: seed.title,
      channel: seed.channel,
      partnerIds: [...seed.partnerIds],
      situationTags: [...seed.situationTags],
      intentTags: [...seed.intentTags],
      textMd: seed.textMd,
      priority: seed.priority,
    }));

  // Sia #1 + v0.58.2: Compute visible currentLocationId strictly from post-visibility facts
  // (never raw ledgerState!), and decouple individual character whereabouts (`entityLocations`)
  // from scene-level location:
  // - Explicit scene-wide location facts (no subjectEntityId/entityIds) always update currentLocationId.
  // - Entity-scoped location facts update `entityLocations[entityId]`, and only update
  //   `currentLocationId` when `focalEntityId` is explicitly set and referenced.
  //   (When `focalEntityId` is unset in automatic/omniscient/objective POV, `selectActiveCast`
  //    resolves active scene participants so off-screen travel NEVER hijacks the scene location.)
  let currentLocationId: string | undefined =
    defaultLocationId && visibleEntityIds.has(defaultLocationId) ? defaultLocationId : undefined;
  const entityLocations: Record<string, string> = {};
  for (const fact of facts) {
    if (
      fact.factType !== 'location' ||
      !fact.locationId ||
      !visibleEntityIds.has(fact.locationId)
    ) {
      continue;
    }
    const referencedEntities = new Set<string>([
      ...(fact.subjectEntityId ? [fact.subjectEntityId] : []),
      ...fact.entityIds,
    ]);
    for (const entityId of referencedEntities) {
      if (visibleEntityIds.has(entityId)) {
        entityLocations[entityId] = fact.locationId;
      }
    }
    const isSceneWide = referencedEntities.size === 0;
    const involvesFocal =
      effectiveScope.focalEntityId !== undefined &&
      referencedEntities.has(effectiveScope.focalEntityId);
    if (isSceneWide || involvesFocal) {
      currentLocationId = fact.locationId;
    }
  }

  const projectedHistory: ProjectedScene[] = history.map((entry) => {
    const override = sceneOverrides?.[entry.revision];
    const currentHash = entry.contentHash ?? sha256Hex(entry.text);
    if (!sceneInContext(entry) || override?.kind === 'omitted') {
      return { kind: 'omitted', sourceId: entry.revision };
    }
    if (override?.kind === 'restricted') {
      // Sia #5 fail-closed rule: if explicitly restricted but visibleText is empty or sourceHash
      // became stale after an edit, fail closed to 'omitted' — NEVER revert silently to verbatim!
      const staleHash = Boolean(override.sourceHash && override.sourceHash !== currentHash);
      if (!override.visibleText.trim() || staleHash) {
        return { kind: 'omitted', sourceId: entry.revision };
      }
      return {
        kind: 'restricted',
        sourceId: entry.revision,
        visibleText: override.visibleText,
        projectionHash: sha256Hex(override.visibleText),
      };
    }
    return {
      kind: 'verbatim',
      sourceId: entry.revision,
      sourceHash: currentHash,
      text: entry.text,
    };
  });

  const sortedDurableTruthVisibleIds = [...durableTruthVisibleEpistemicIds].sort();
  const policyKey = sha256Hex(
    canonicalJson({
      audience: effectiveScope.audience,
      narration: effectiveScope.narration,
      epistemicMode: effectiveScope.epistemicMode,
      focalEntityId: effectiveScope.focalEntityId ?? null,
      truthVisibleEpistemicIds: sortedDurableTruthVisibleIds,
    })
  );

  const visibilityKey = sha256Hex(
    canonicalJson({
      audience: effectiveScope.audience,
      narration: effectiveScope.narration,
      epistemicMode: effectiveScope.epistemicMode,
      focalEntityId: effectiveScope.focalEntityId ?? null,
      truthVisibleEpistemicIds: sortedTruthVisibleIds,
      authorizedSecretIds: normalizedAuthorized,
      projectedSceneDigests: projectedHistory.map((scene) =>
        scene.kind === 'omitted'
          ? ['omitted', scene.sourceId]
          : scene.kind === 'restricted'
            ? ['restricted', scene.sourceId, scene.projectionHash]
            : ['verbatim', scene.sourceId, scene.sourceHash]
      ),
      ...(effectiveScope.timeAnchor ? { timeAnchor: effectiveScope.timeAnchor } : {}),
    })
  );

  return {
    visibilityKey,
    policyKey,
    scope: effectiveScope,
    entities,
    relations,
    voiceSeeds,
    disclosures,
    facts,
    openThreads,
    ...(currentLocationId !== undefined ? { currentLocationId } : {}),
    entityLocations,
    history: projectedHistory,
    withheldSecretCount,
    truthVisibleEpistemicIds: sortedTruthVisibleIds,
  };
}

/**
 * Returns true when a work or replayed branch state has any epistemic secrets or
 * visibility-gated items that require per-policy Story Guide card isolation.
 * When false, `cardPolicyHash` is omitted so hash-less legacy/manual cards stay active
 * when the user first adopts POV settings or public ledger facts.
 */
export function hasNarrativeCardPolicyIsolation(
  graph: Pick<NarrativeGraph, 'epistemics' | 'relations' | 'voiceSeeds'>,
  replayedState?: Pick<ReplayedNarrativeState, 'facts' | 'openThreads'>
): boolean {
  if (graph.epistemics.length > 0) return true;
  if (graph.relations.some((relation) => relation.visibility !== 'public')) return true;
  if (graph.voiceSeeds.some((seed) => seed.visibility.kind !== 'public')) return true;
  if (replayedState?.facts.some((fact) => fact.visibility.kind !== 'public')) return true;
  if (replayedState?.openThreads.some((thread) => thread.visibility.kind !== 'public')) {
    return true;
  }
  return false;
}

/**
 * Durable policy hash for Story Guide character cards.
 * Uses `policyKey` only — scene exclusions/restrictions on generated cards are verified
 * independently via `card.basis.historyDigest`, so auto-omitted flashback scenes never
 * disable existing cards.
 */
export function computeDurableCardPolicyHash(policyKey: string): string {
  return policyKey;
}

export function computeVisibleHistoryDigest(visibleHistory: readonly ProjectedScene[]): string {
  return sha256Hex(
    canonicalJson(
      visibleHistory.map((scene) =>
        scene.kind === 'omitted'
          ? ['omitted', scene.sourceId]
          : scene.kind === 'restricted'
            ? ['restricted', scene.sourceId, scene.projectionHash]
            : ['verbatim', scene.sourceId, scene.sourceHash]
      )
    )
  );
}

export function resolveVisibleHistoryBasis(
  visibleHistory: readonly ProjectedScene[]
): { sourceId: string; historyDigest: string } | undefined {
  const last = visibleHistory.at(-1);
  if (!last) return undefined;
  return {
    sourceId: last.sourceId,
    historyDigest: computeVisibleHistoryDigest(visibleHistory),
  };
}

export function isStoryGuideCardEligible(
  card: Pick<StoryGuideCharacterCard, 'policyHash' | 'basis'>,
  cardPolicyHash: string | undefined,
  visibleHistory: readonly ProjectedScene[] | undefined
): boolean {
  if (cardPolicyHash && card.policyHash !== cardPolicyHash) return false;
  if (!card.basis) return true;
  if (!visibleHistory?.length) return false;
  const idx = visibleHistory.findIndex((scene) => scene.sourceId === card.basis!.sourceId);
  if (idx < 0) return false;
  return computeVisibleHistoryDigest(visibleHistory.slice(0, idx + 1)) === card.basis.historyDigest;
}

/**
 * Filters eligible Story Guide cards and picks only the single newest card per normalized
 * character name (by `updatedAt`, breaking exact timestamp ties deterministically via
 * deeper branch `basis` index, then later array position, then `id`).
 */
export function selectLatestEligibleStoryGuideCards(
  cards: readonly StoryGuideCharacterCard[],
  cardPolicyHash: string | undefined,
  visibleHistory: readonly ProjectedScene[] | undefined
): StoryGuideCharacterCard[] {
  if (!cards.length) return [];
  const historyIndexBySourceId = visibleHistory?.length
    ? new Map(visibleHistory.map((scene, index) => [scene.sourceId, index]))
    : undefined;
  const bestByName = new Map<
    string,
    { card: StoryGuideCharacterCard; index: number; basisIndex: number }
  >();

  for (let index = 0; index < cards.length; index++) {
    const card = cards[index]!;
    if (!isStoryGuideCardEligible(card, cardPolicyHash, visibleHistory)) continue;
    const nameKey = card.name.trim().toLowerCase();
    if (!nameKey) continue;
    const basisIndex = card.basis ? (historyIndexBySourceId?.get(card.basis.sourceId) ?? -1) : -1;
    const prev = bestByName.get(nameKey);
    if (!prev) {
      bestByName.set(nameKey, { card, index, basisIndex });
      continue;
    }
    const tsA = Date.parse(card.updatedAt);
    const tsB = Date.parse(prev.card.updatedAt);
    const validA = Number.isFinite(tsA);
    const validB = Number.isFinite(tsB);
    let cmp = 0;
    if (validA !== validB) cmp = validA ? 1 : -1;
    else if (validA && validB && tsA !== tsB) cmp = tsA > tsB ? 1 : -1;
    else if (card.updatedAt !== prev.card.updatedAt)
      cmp = card.updatedAt > prev.card.updatedAt ? 1 : -1;
    else if (basisIndex !== prev.basisIndex) cmp = basisIndex > prev.basisIndex ? 1 : -1;
    else cmp = compareStoryGuideCardRecency(card, index, prev.card, prev.index);
    if (cmp > 0) {
      bestByName.set(nameKey, { card, index, basisIndex });
    }
  }

  return [...bestByName.values()].map((entry) => entry.card);
}

export function applyVisibleHistory(
  history: RunSnapshot['history'],
  projected: readonly ProjectedScene[] | undefined
): RunSnapshot['history'] {
  if (!projected) return history;
  const bySource = new Map(projected.map((scene) => [scene.sourceId, scene]));
  return history.map((entry) => {
    const scene = bySource.get(entry.revision);
    if (!scene || scene.kind === 'verbatim') return entry;
    if (scene.kind === 'omitted') {
      return {
        ...entry,
        text: '',
        contentHash: undefined,
        sceneContext: {
          revision: entry.sceneContext?.revision ?? 1,
          sceneEnabled: false,
          requestEnabled: false,
          requestText: null,
        },
      };
    }
    return {
      ...entry,
      text: scene.visibleText,
      contentHash: scene.projectionHash,
      sceneContext: {
        revision: entry.sceneContext?.revision ?? 1,
        sceneEnabled: true,
        requestEnabled: false,
        requestText: null,
      },
    };
  });
}

export function visibleStoryHistory(snapshot: RunSnapshot): RunSnapshot['history'] {
  return applyVisibleHistory(snapshot.history, snapshot.narrative?.visibleHistory);
}

export function projectVisibleLogicalHistory<
  T extends {
    role: 'user' | 'assistant';
    text: string;
    sourceRevision?: string;
    sourceHash?: string;
  },
>(snapshot: RunSnapshot, turns: readonly T[]): T[] {
  const projected = snapshot.narrative?.visibleHistory;
  if (!projected) return [...turns];
  const bySource = new Map(projected.map((scene) => [scene.sourceId, scene]));
  const out: T[] = [];
  for (const turn of turns) {
    const rev = turn.sourceRevision;
    if (!rev) {
      out.push(turn);
      continue;
    }
    const scene = bySource.get(rev);
    if (!scene || scene.kind === 'verbatim') {
      out.push(turn);
      continue;
    }
    if (scene.kind === 'omitted') continue;
    // For restricted scenes, emit only the restricted visibleText on assistant turns
    // and never leak unprojected user request text for that restricted scene.
    if (turn.role === 'assistant') {
      out.push({
        ...turn,
        text: scene.visibleText,
        ...(turn.sourceHash !== undefined ? { sourceHash: scene.projectionHash } : {}),
      });
    }
  }
  return out;
}
