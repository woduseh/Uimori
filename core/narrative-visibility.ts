import type { EpistemicMode } from './creative-policy.js';
import type {
  DisclosurePolicy,
  EntityProjectionConfig,
  EpistemicHolderState,
  NarrativeEntity,
  NarrativeEntityKind,
  NarrativeEpistemic,
  NarrativeGraph,
  RelationDirection,
  VisibilityRule,
  VoiceProfile,
  VoiceSeedChannel,
} from './narrative-entities.js';
import type { ReplayedFact, ReplayedNarrativeState, ReplayedThread } from './narrative-ledger.js';
import { sceneInContext } from './scene-context.js';
import { sha256Hex } from './sha256.js';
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
   * Post-visibility current scene location derived strictly from visible location facts
   * (or work defaultLocationId). NEVER leaks author-only/secret/known-by private locations!
   */
  currentLocationId?: string;
  history: readonly ProjectedScene[];
  /** Author/receipt diagnostic ONLY — NEVER rendered to any model or tool output! */
  withheldSecretCount: number;
  /** Visible secret IDs (for internal diagnostics/policy checks only). */
  truthVisibleEpistemicIds: readonly string[];
};

export type PublicSecretOverlapWarning = {
  epistemicId: string;
  epistemicSlug: string;
  entityId: string;
  entityName: string;
  field: 'summaryMd' | 'sceneBriefMd' | 'canonDetailMd';
  matchedTerm: string;
  message: string;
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
      const intendedRecipients = authorizedForTurn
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

  const relations: VisibleRelation[] = graph.relations
    .filter((relation) => {
      if (
        !visibleEntityIds.has(relation.fromEntityId) ||
        !visibleEntityIds.has(relation.toEntityId)
      )
        return false;
      if (relation.visibility === 'public') return true;
      if (relation.epistemicId === null) {
        return effectiveScope.narration === 'omniscient' && effectiveScope.audience === 'writer';
      }
      return truthVisibleSet.has(relation.epistemicId);
    })
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .map((relation) => ({
      id: relation.id,
      fromEntityId: relation.fromEntityId,
      toEntityId: relation.toEntityId,
      relationKind: relation.relationKind,
      direction: relation.direction,
      summaryMd: relation.summaryMd,
      voiceHintMd: relation.voiceHintMd,
    }));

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

  const facts = replayedState.facts.filter((fact) =>
    isVisibilityRuleAllowed(fact.visibility, effectiveScope, truthVisibleSet)
  );
  const openThreads = replayedState.openThreads.filter((thread) =>
    isVisibilityRuleAllowed(thread.visibility, effectiveScope, truthVisibleSet)
  );

  // Sia #1: Compute visible currentLocationId strictly from post-visibility facts (never raw ledgerState!).
  // Distinguish scene-wide location facts (no entityIds/subjectEntityId, or involving focalEntityId)
  // from off-screen single-character travel of a non-focal character.
  let currentLocationId: string | undefined =
    defaultLocationId && visibleEntityIds.has(defaultLocationId) ? defaultLocationId : undefined;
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
    const isSceneWide = referencedEntities.size === 0;
    const involvesFocal =
      !effectiveScope.focalEntityId || referencedEntities.has(effectiveScope.focalEntityId);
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
    history: projectedHistory,
    withheldSecretCount,
    truthVisibleEpistemicIds: sortedTruthVisibleIds,
  };
}

export function computeDurableCardPolicyHash(
  policyKey: string,
  visibleHistory?: readonly ProjectedScene[]
): string {
  const nonVerbatim = (visibleHistory ?? []).flatMap((scene) =>
    scene.kind === 'verbatim'
      ? []
      : [
          scene.kind === 'restricted'
            ? ['restricted', scene.sourceId, scene.projectionHash]
            : ['omitted', scene.sourceId],
        ]
  );
  if (nonVerbatim.length === 0) return policyKey;
  return sha256Hex(canonicalJson({ policyKey, nonVerbatim }));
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

const OVERLAP_STOPWORDS = new Set([
  '그리고',
  '하지만',
  '그러나',
  '그런데',
  '때문에',
  '것이다',
  '있었다',
  '없었다',
  '사실은',
  '비밀은',
  'actually',
  'because',
  'between',
  'through',
  'without',
  'another',
  'character',
]);

function normalizeOverlapText(value: string): string {
  return value.normalize('NFKC').toLowerCase();
}

function extractDistinctiveTerms(truthMd: string, excludedNames: ReadonlySet<string>): string[] {
  const normalized = normalizeOverlapText(truthMd);
  const tokens = normalized
    .split(/[\s.,!?;:()[\]{}<>'"`~“”‘’「」『』/|\\\-_*#]+/u)
    .map((t) => t.trim())
    .filter((t) => t.length >= 6 && !OVERLAP_STOPWORDS.has(t) && !excludedNames.has(t));
  const phrases: string[] = [];
  const rawWords = normalized
    .split(/[\s.,!?;:()[\]{}<>'"`~“”‘’「」『』/|\\]+/u)
    .map((t) => t.trim())
    .filter(Boolean);
  for (let i = 0; i + 1 < rawWords.length; i++) {
    const pair = `${rawWords[i]} ${rawWords[i + 1]}`;
    if (
      pair.length >= 6 &&
      !excludedNames.has(rawWords[i]!) &&
      !excludedNames.has(rawWords[i + 1]!) &&
      !excludedNames.has(pair)
    ) {
      phrases.push(pair);
    }
  }
  return [...new Set([...tokens, ...phrases])].sort((a, b) => b.length - a.length);
}

export function detectPublicSecretOverlap(
  entities: readonly Pick<
    NarrativeEntity,
    'id' | 'name' | 'aliases' | 'summaryMd' | 'sceneBriefMd' | 'canonDetailMd' | 'archived'
  >[],
  epistemics: readonly Pick<
    NarrativeEpistemic,
    'id' | 'slug' | 'title' | 'truthMd' | 'disclosurePolicy' | 'defaultRevealed'
  >[]
): PublicSecretOverlapWarning[] {
  const activeEntities = entities.filter((e) => !e.archived);
  if (!activeEntities.length || !epistemics.length) return [];

  const excludedNames = new Set<string>();
  for (const entity of activeEntities) {
    excludedNames.add(normalizeOverlapText(entity.name));
    for (const alias of entity.aliases) excludedNames.add(normalizeOverlapText(alias));
  }

  const warnings: PublicSecretOverlapWarning[] = [];
  const fields: readonly ('summaryMd' | 'sceneBriefMd' | 'canonDetailMd')[] = [
    'summaryMd',
    'sceneBriefMd',
    'canonDetailMd',
  ];

  for (const epistemic of epistemics) {
    if (epistemic.defaultRevealed || epistemic.disclosurePolicy !== 'strict') continue;
    const terms = extractDistinctiveTerms(epistemic.truthMd, excludedNames);
    if (!terms.length) continue;

    for (const entity of activeEntities) {
      for (const field of fields) {
        const text = normalizeOverlapText(entity[field]);
        if (!text.trim()) continue;
        const hit = terms.find((term) => text.includes(term));
        if (!hit) continue;
        warnings.push({
          epistemicId: epistemic.id,
          epistemicSlug: epistemic.slug,
          entityId: entity.id,
          entityName: entity.name,
          field,
          matchedTerm: hit,
          message: `공개 필드(${entity.name}.${field})에 비공개 비밀(${epistemic.slug})과 겹치는 표현("${hit}")이 포함되어 있어요.`,
        });
      }
    }
  }

  return warnings;
}
