import type {
  CreativeFrame,
  CreativeMode,
  CreativePolicy,
  EpistemicMode,
  LiteraryForm,
  PerspectiveDistance,
  PerspectivePerson,
} from './creative-policy.js';
import type {
  EpistemicHolderState,
  NarrativeEpistemic,
  VisibilityRule,
} from './narrative-entities.js';
import {
  FACT_TYPES,
  NARRATIVE_CLAIM_ID_PATTERN,
  NARRATIVE_LEDGER_KINDS,
  NARRATIVE_LEDGER_MAX_EVENTS_PER_BACKUP,
  NARRATIVE_LEDGER_OPS,
  NARRATIVE_LEDGER_ORIGINS,
  NARRATIVE_LEDGER_STATUSES,
  type FactType,
  type NarrativeLedgerKind,
  type NarrativeLedgerOp,
  type NarrativeLedgerOrigin,
  type NarrativeLedgerStatus,
} from './narrative-ledger-validation.js';
import { sha256Hex } from './sha256.js';

export {
  FACT_TYPES,
  NARRATIVE_CLAIM_ID_PATTERN,
  NARRATIVE_LEDGER_KINDS,
  NARRATIVE_LEDGER_MAX_EVENTS_PER_BACKUP,
  NARRATIVE_LEDGER_OPS,
  NARRATIVE_LEDGER_ORIGINS,
  NARRATIVE_LEDGER_STATUSES,
  type FactType,
  type NarrativeLedgerKind,
  type NarrativeLedgerOp,
  type NarrativeLedgerOrigin,
  type NarrativeLedgerStatus,
};

export type RelationshipFactDetails = {
  relationId: string;
  state: 'active' | 'inactive';
  summaryMd?: string;
  voiceHintMd?: string;
};

export type FactLedgerPayload = {
  kind: 'fact';
  factType: FactType;
  subjectEntityId?: string;
  entityIds?: string[];
  locationId?: string;
  textMd: string;
  relationship?: RelationshipFactDetails;
  visibility?: VisibilityRule;
  evidenceQuote?: string;
};

/** Actual in-story KnowledgeChange — strictly separated from 1-shot RevealAuthorization. */
export type EpistemicLedgerPayload = {
  kind: 'epistemic';
  epistemicId: string;
  holderEntityId: string;
  state: EpistemicHolderState;
  perceivedMd?: string;
  evidenceQuote?: string;
};

export type ThreadLedgerPayload = {
  kind: 'thread';
  title: string;
  summaryMd: string;
  entityIds?: string[];
  resolutionMd?: string;
  visibility?: VisibilityRule;
  evidenceQuote?: string;
};

export type NarrativeLedgerPayload =
  | FactLedgerPayload
  | EpistemicLedgerPayload
  | ThreadLedgerPayload;

export type NarrativeLedgerEvent = {
  id: string;
  chatId: string;
  sourceId: string | null;
  sourceHash: string | null;
  seq: number;
  kind: NarrativeLedgerKind;
  op: NarrativeLedgerOp;
  claimId: string;
  supersedesEventId: string | null;
  status: NarrativeLedgerStatus;
  origin: NarrativeLedgerOrigin;
  payload: NarrativeLedgerPayload;
  createdAt: string;
};

export type PerspectiveOverride = {
  person?: PerspectivePerson;
  distance?: PerspectiveDistance;
  /** null explicitly clears inherited focalEntityId (falls back to auto/omniscient). */
  focalEntityId?: string | null;
  unreliableNarrator?: boolean;
};

export type PartialCreativePolicyOverrides = {
  mode?: CreativeMode;
  frame?: CreativeFrame;
  authorship?: Partial<CreativePolicy['authorship']>;
  form?: LiteraryForm;
  context?: Partial<CreativePolicy['context']>;
};

export type SceneVisibilityOverride =
  | { kind: 'omitted' }
  | { kind: 'restricted'; visibleText: string; sourceHash?: string };

/** Durable per-chat defaults in chat_turn_frame.defaults_json (survives branch switch/rewind/delete). */
export type ChatNarrativeDefaults = {
  defaultPerspective?: PerspectiveOverride;
  creativeOverrides?: PartialCreativePolicyOverrides;
  autoExtract?: boolean;
  sceneOverrides?: Record<string, SceneVisibilityOverride>;
};

export type RevealAuthorization = {
  secretId: string;
  intendedRecipients?: string[];
  scope: 'next-generation';
};

export type NarrativeTimeAnchor = {
  sourceId: string;
  sourceHash: string;
};

export type NarrativeReadScope = {
  writeParentRevision: string | null;
  readThroughRevision: string | null;
  mode: 'present' | 'flashback';
};

/** Volatile 1-shot directing in chat_turn_frame.direction_json (bound strictly to head_source_id). */
export type TurnDirection = {
  includeIds?: string[];
  excludeIds?: string[];
  locationId?: string | null;
  perspective?: PerspectiveOverride;
  revealAuthorizations?: RevealAuthorization[];
  situationTags?: string[];
  /** Optional flashback anchor pinned to a past scene id + exact hash; null explicitly clears. */
  timeAnchor?: NarrativeTimeAnchor | null;
};

export type ChatTurnFrameState = {
  chatId: string;
  headSourceId: string | null;
  chatHeadRevision?: string | null;
  defaults: ChatNarrativeDefaults;
  direction: TurnDirection | null;
  /** True iff direction !== null && headSourceId === currentChatHeadRevision. */
  directionActiveForHead: boolean;
  revision: number;
  updatedAt: string | null;
  /** Perspective inherited from work, preset, and opening before chat defaults / turn direction. */
  inheritedPerspective?: PerspectiveOverride;
  /** Fully resolved perspective after work, preset, opening, chat defaults, and active turn direction. */
  effectivePerspective?: PerspectiveOverride;
};

export type NarrativeCastReceiptEntry = {
  entityId: string;
  role: 'focal' | 'present' | 'remote' | 'mentioned' | 'absent' | 'background';
  tiers: readonly number[];
  reasons: readonly string[];
};

/**
 * Lightweight provenance receipt persisted on RunSnapshot across settle/release/retry/preview.
 * MUST NEVER contain truth_md or reveal_condition_md!
 */
export type NarrativeReceipt = {
  version: 1;
  contentId?: string;
  contentRevision?: number;
  ledgerDigest: string;
  ledgerEventCount: number;
  frameRevision: number;
  consumedDirection?: TurnDirection;
  authorizedSecretIds: string[];
  effectivePerspective?: PerspectiveOverride;
  // Populated by PR 5 Visibility Gate / Auto-Cast / IR compiler:
  visibilityKey?: string;
  /** Scene-independent, 1-shot-independent durable epistemic policy key for compaction/card reuse. */
  policyKey?: string;
  epistemicMode?: EpistemicMode;
  withheldSecretCount?: number;
  cast?: readonly NarrativeCastReceiptEntry[];
  compilerVersion?: string;
  policyDigest?: string;
  graphDigest?: string;
  wireLayoutDigest?: string;
  timeAnchor?: NarrativeTimeAnchor;
  readScope?: NarrativeReadScope;
};

export type NarrativeAncestryEntry = {
  revision: string;
  contentHash: string;
};

export type NarrativeBaseline = {
  epistemics: readonly Pick<NarrativeEpistemic, 'id' | 'defaultRevealed' | 'holders'>[];
  defaultLocationId?: string;
};

export type ReplayedFact = {
  claimId: string;
  eventId: string;
  sourceId: string | null;
  origin: NarrativeLedgerOrigin;
  factType: FactType;
  subjectEntityId?: string;
  entityIds: string[];
  locationId?: string;
  textMd: string;
  relationship?: RelationshipFactDetails;
  visibility: VisibilityRule;
  evidenceQuote?: string;
  sourceEditedAfterEvent: boolean;
};

export type ReplayedEpistemicHolderState = {
  epistemicId: string;
  holderEntityId: string;
  state: EpistemicHolderState;
  perceivedMd?: string;
  claimId: string | null;
  eventId: string | null;
  sourceId: string | null;
  sourceEditedAfterEvent: boolean;
};

export type ReplayedThread = {
  claimId: string;
  eventId: string;
  sourceId: string | null;
  origin: NarrativeLedgerOrigin;
  title: string;
  summaryMd: string;
  entityIds: string[];
  status: 'open' | 'resolved';
  resolutionMd?: string;
  visibility: VisibilityRule;
  evidenceQuote?: string;
  sourceEditedAfterEvent: boolean;
};

export type ReplayedNarrativeState = {
  facts: ReplayedFact[];
  openThreads: ReplayedThread[];
  resolvedThreads: ReplayedThread[];
  /** Map keyed by epistemicId -> holderEntityId -> current holder state */
  epistemicStates: Record<string, Record<string, ReplayedEpistemicHolderState>>;
  currentLocationId?: string;
  appliedEventCount: number;
  proposedEvents: NarrativeLedgerEvent[];
  staleAuthorEventIds: string[];
  orphanReferences: { eventId: string; missingEventId: string }[];
  digest: string;
};

export {
  canonicalTurnDirection,
  hasNonEmptyNarrativeDefaults,
  hasNonEmptyTurnDirection,
  mapLedgerPayloadTexts,
  mergeTurnDirections,
  remapLedgerPayloadIds,
  remapNarrativeDefaultsIds,
  remapTurnDirectionIds,
  resolveEffectivePerspective,
  stripRevealAuthorizations,
  validateChatNarrativeDefaults,
  validateClaimId,
  validateLedgerKind,
  validateLedgerOp,
  validateLedgerOrigin,
  validateLedgerPayload,
  validateLedgerStatus,
  validateNarrativeReadScope,
  validatePerspectiveOverride,
  validateTurnDirection,
} from './narrative-ledger-validation.js';

const PUBLIC_VISIBILITY: VisibilityRule = { kind: 'public' };

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
}

export function replayNarrativeLedger(
  baseline: NarrativeBaseline,
  ancestry: readonly NarrativeAncestryEntry[],
  events: readonly NarrativeLedgerEvent[]
): ReplayedNarrativeState {
  const ancestryIndex = new Map<string, number>();
  const ancestryHash = new Map<string, string>();
  for (let i = 0; i < ancestry.length; i++) {
    const entry = ancestry[i]!;
    ancestryIndex.set(entry.revision, i);
    ancestryHash.set(entry.revision, entry.contentHash);
  }

  const activeEvents = events
    .filter((event) => event.sourceId === null || ancestryIndex.has(event.sourceId))
    .sort((a, b) => {
      const bucketA = a.sourceId === null ? -1 : ancestryIndex.get(a.sourceId)!;
      const bucketB = b.sourceId === null ? -1 : ancestryIndex.get(b.sourceId)!;
      if (bucketA !== bucketB) return bucketA - bucketB;
      if (a.seq !== b.seq) return a.seq - b.seq;
      if (a.createdAt !== b.createdAt) return a.createdAt < b.createdAt ? -1 : 1;
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    });

  const baselineEpistemics = new Map<string, ReplayedEpistemicHolderState>();
  for (const epistemic of baseline.epistemics) {
    for (const holder of epistemic.holders) {
      const key = `${epistemic.id}\0${holder.holderEntityId}`;
      baselineEpistemics.set(key, {
        epistemicId: epistemic.id,
        holderEntityId: holder.holderEntityId,
        state: holder.state,
        ...(holder.perceivedMd ? { perceivedMd: holder.perceivedMd } : {}),
        claimId: null,
        eventId: null,
        sourceId: null,
        sourceEditedAfterEvent: false,
      });
    }
  }

  const seenConfirmedIds = new Set<string>();
  const proposedEvents: NarrativeLedgerEvent[] = [];
  const staleAuthorEventIds: string[] = [];
  const orphanReferences: { eventId: string; missingEventId: string }[] = [];
  const activeFacts = new Map<string, ReplayedFact>();
  const activeThreads = new Map<string, ReplayedThread>();
  const resolvedThreadMap = new Map<string, ReplayedThread>();
  const epistemicHistory = new Map<
    string,
    { claimId: string; value: ReplayedEpistemicHolderState }[]
  >();
  let appliedEventCount = 0;

  for (const event of activeEvents) {
    if (event.status === 'proposed') {
      proposedEvents.push(event);
      continue;
    }

    const sourceEditedAfterEvent =
      event.sourceId !== null &&
      event.sourceHash !== null &&
      event.origin !== 'reanchored' &&
      ancestryHash.get(event.sourceId) !== event.sourceHash;

    if (sourceEditedAfterEvent) {
      staleAuthorEventIds.push(event.id);
    }

    if (event.supersedesEventId && !seenConfirmedIds.has(event.supersedesEventId)) {
      orphanReferences.push({ eventId: event.id, missingEventId: event.supersedesEventId });
    }

    seenConfirmedIds.add(event.id);
    appliedEventCount++;

    if (event.kind === 'fact' && event.payload.kind === 'fact') {
      if (event.op === 'retract' || event.op === 'resolve') {
        activeFacts.delete(event.claimId);
      } else {
        activeFacts.delete(event.claimId);
        activeFacts.set(event.claimId, {
          claimId: event.claimId,
          eventId: event.id,
          sourceId: event.sourceId,
          origin: event.origin,
          factType: event.payload.factType,
          ...(event.payload.subjectEntityId !== undefined
            ? { subjectEntityId: event.payload.subjectEntityId }
            : {}),
          entityIds: [...(event.payload.entityIds ?? [])],
          ...(event.payload.locationId !== undefined
            ? { locationId: event.payload.locationId }
            : {}),
          textMd: event.payload.textMd,
          ...(event.payload.relationship !== undefined
            ? { relationship: structuredClone(event.payload.relationship) }
            : {}),
          visibility: event.payload.visibility ?? PUBLIC_VISIBILITY,
          ...(event.payload.evidenceQuote !== undefined
            ? { evidenceQuote: event.payload.evidenceQuote }
            : {}),
          sourceEditedAfterEvent,
        });
      }
      continue;
    }

    if (event.kind === 'thread' && event.payload.kind === 'thread') {
      if (event.op === 'retract') {
        activeThreads.delete(event.claimId);
        resolvedThreadMap.delete(event.claimId);
      } else if (event.op === 'resolve') {
        const prior = activeThreads.get(event.claimId) ?? resolvedThreadMap.get(event.claimId);
        activeThreads.delete(event.claimId);
        resolvedThreadMap.delete(event.claimId);
        resolvedThreadMap.set(event.claimId, {
          claimId: event.claimId,
          eventId: event.id,
          sourceId: event.sourceId,
          origin: event.origin,
          title: event.payload.title.trim() ? event.payload.title : (prior?.title ?? ''),
          summaryMd: event.payload.summaryMd.trim()
            ? event.payload.summaryMd
            : (prior?.summaryMd ?? ''),
          entityIds:
            event.payload.entityIds !== undefined
              ? [...event.payload.entityIds]
              : [...(prior?.entityIds ?? [])],
          status: 'resolved',
          ...(event.payload.resolutionMd !== undefined
            ? { resolutionMd: event.payload.resolutionMd }
            : prior?.resolutionMd !== undefined
              ? { resolutionMd: prior.resolutionMd }
              : {}),
          visibility: event.payload.visibility ?? prior?.visibility ?? PUBLIC_VISIBILITY,
          ...(event.payload.evidenceQuote !== undefined
            ? { evidenceQuote: event.payload.evidenceQuote }
            : prior?.evidenceQuote !== undefined
              ? { evidenceQuote: prior.evidenceQuote }
              : {}),
          sourceEditedAfterEvent,
        });
      } else {
        resolvedThreadMap.delete(event.claimId);
        activeThreads.delete(event.claimId);
        activeThreads.set(event.claimId, {
          claimId: event.claimId,
          eventId: event.id,
          sourceId: event.sourceId,
          origin: event.origin,
          title: event.payload.title,
          summaryMd: event.payload.summaryMd,
          entityIds: [...(event.payload.entityIds ?? [])],
          status: 'open',
          ...(event.payload.resolutionMd !== undefined
            ? { resolutionMd: event.payload.resolutionMd }
            : {}),
          visibility: event.payload.visibility ?? PUBLIC_VISIBILITY,
          ...(event.payload.evidenceQuote !== undefined
            ? { evidenceQuote: event.payload.evidenceQuote }
            : {}),
          sourceEditedAfterEvent,
        });
      }
      continue;
    }

    if (event.kind === 'epistemic' && event.payload.kind === 'epistemic') {
      const key = `${event.payload.epistemicId}\0${event.payload.holderEntityId}`;
      const list = epistemicHistory.get(key) ?? [];
      const activeBeforeEvent = list.at(-1)?.value ?? baselineEpistemics.get(key);
      const filtered = list.filter((item) => item.claimId !== event.claimId);
      if (event.op !== 'retract') {
        // Sia #4: finalize holder state + perceivedMd cleanly during replay.
        // Compare against active state BEFORE filtering same-claimId entries so a same-claim
        // transition (e.g. knows -> unaware) does not resurrect baseline's old belief text.
        // Retract still restores filtered.at(-1) ?? baselineEpistemics cleanly.
        const resolvedPerceivedMd =
          event.payload.perceivedMd !== undefined
            ? event.payload.perceivedMd
            : activeBeforeEvent && activeBeforeEvent.state === event.payload.state
              ? activeBeforeEvent.perceivedMd
              : undefined;
        filtered.push({
          claimId: event.claimId,
          value: {
            epistemicId: event.payload.epistemicId,
            holderEntityId: event.payload.holderEntityId,
            state: event.payload.state,
            ...(resolvedPerceivedMd !== undefined ? { perceivedMd: resolvedPerceivedMd } : {}),
            claimId: event.claimId,
            eventId: event.id,
            sourceId: event.sourceId,
            sourceEditedAfterEvent,
          },
        });
      }
      if (filtered.length) epistemicHistory.set(key, filtered);
      else epistemicHistory.delete(key);
    }
  }

  const epistemicStates: Record<string, Record<string, ReplayedEpistemicHolderState>> = {};
  const allEpistemicKeys = new Set<string>([
    ...baselineEpistemics.keys(),
    ...epistemicHistory.keys(),
  ]);
  for (const key of [...allEpistemicKeys].sort()) {
    const active = epistemicHistory.get(key)?.at(-1)?.value ?? baselineEpistemics.get(key);
    if (!active) continue;
    const byHolder = epistemicStates[active.epistemicId] ?? {};
    byHolder[active.holderEntityId] = active;
    epistemicStates[active.epistemicId] = byHolder;
  }

  const facts = [...activeFacts.values()];
  const openThreads = [...activeThreads.values()];
  const resolvedThreads = [...resolvedThreadMap.values()];

  let currentLocationId: string | undefined = baseline.defaultLocationId;
  for (const fact of facts) {
    if (
      fact.factType === 'location' &&
      fact.locationId &&
      !fact.subjectEntityId &&
      fact.entityIds.length === 0
    ) {
      currentLocationId = fact.locationId;
    }
  }

  const digest = sha256Hex(
    canonicalJson({
      facts: facts.map((f) => ({
        claimId: f.claimId,
        factType: f.factType,
        subjectEntityId: f.subjectEntityId,
        entityIds: f.entityIds,
        locationId: f.locationId,
        textMd: f.textMd,
        ...(f.relationship !== undefined ? { relationship: f.relationship } : {}),
        visibility: f.visibility,
        evidenceQuote: f.evidenceQuote,
      })),
      openThreads: openThreads.map((t) => ({
        claimId: t.claimId,
        title: t.title,
        summaryMd: t.summaryMd,
        entityIds: t.entityIds,
        status: t.status,
        visibility: t.visibility,
        evidenceQuote: t.evidenceQuote,
      })),
      resolvedThreads: resolvedThreads.map((t) => ({
        claimId: t.claimId,
        title: t.title,
        summaryMd: t.summaryMd,
        entityIds: t.entityIds,
        status: t.status,
        resolutionMd: t.resolutionMd,
        visibility: t.visibility,
        evidenceQuote: t.evidenceQuote,
      })),
      epistemicStates: Object.fromEntries(
        Object.entries(epistemicStates).map(([epId, holders]) => [
          epId,
          Object.fromEntries(
            Object.entries(holders).map(([hId, h]) => [
              hId,
              {
                epistemicId: h.epistemicId,
                holderEntityId: h.holderEntityId,
                state: h.state,
                perceivedMd: h.perceivedMd,
              },
            ])
          ),
        ])
      ),
      currentLocationId,
    })
  );

  return {
    facts,
    openThreads,
    resolvedThreads,
    epistemicStates,
    ...(currentLocationId !== undefined ? { currentLocationId } : {}),
    appliedEventCount,
    proposedEvents,
    staleAuthorEventIds,
    orphanReferences,
    digest,
  };
}
