import type { NarrativeEntity, NarrativeEpistemic } from '../../../core/narrative-entities.js';
import type {
  NarrativeCastReceiptEntry,
  NarrativeLedgerEvent,
  NarrativeLedgerKind,
  NarrativeLedgerOp,
  ReplayedNarrativeState,
  RevealAuthorization,
} from '../../../core/narrative-ledger.js';
import { FACT_TYPE_LABELS, HOLDER_STATE_LABELS } from '../story/narrative-labels.js';

/**
 * Discriminated union for post-turn inline ledger strip items at the bottom of the latest scene.
 * Supports both $0 `reveal-confirmation` items and opt-in async `extracted-proposal` chips
 * inside the same quiet single-line strip.
 */
export type RevealConfirmationStripItem = {
  kind: 'reveal-confirmation';
  key: string;
  secretId: string;
  secretTitle: string;
  holderEntityId: string;
  holderName: string;
  existingClaimId: string | null;
  existingEventId: string | null;
};

export type ExtractedProposalStripItem = {
  kind: 'extracted-proposal';
  key: string;
  eventId: string;
  eventKind: NarrativeLedgerKind;
  op: NarrativeLedgerOp;
  badgeLabel: string;
  summaryText: string;
  evidenceQuote?: string;
  /** Present on epistemic proposals (`${epistemicId}:${holderEntityId}`) for cross-chip dismiss sync. */
  epistemicPairKey?: string;
  stale: boolean;
};

export type SceneLedgerStripItem = RevealConfirmationStripItem | ExtractedProposalStripItem;

function truncateInlineSummary(value: string, maxChars = 110): string {
  const singleLine = value.replace(/\s+/gu, ' ').trim();
  if (singleLine.length <= maxChars) return singleLine;
  return `${singleLine.slice(0, maxChars - 1).trimEnd()}…`;
}

export function deriveExtractedProposalItems({
  sourceId,
  entities,
  epistemics,
  proposedEvents,
  staleEventIds,
}: {
  sourceId: string;
  entities: readonly NarrativeEntity[];
  epistemics: readonly NarrativeEpistemic[];
  proposedEvents: readonly NarrativeLedgerEvent[];
  staleEventIds?: ReadonlySet<string>;
}): ExtractedProposalStripItem[] {
  if (!proposedEvents.length) return [];

  const entityNameById = new Map(entities.map((entity) => [entity.id, entity.name]));
  const epistemicTitleById = new Map(epistemics.map((ep) => [ep.id, ep.title]));

  const items: ExtractedProposalStripItem[] = [];
  for (const ev of proposedEvents) {
    if (ev.status !== 'proposed' || ev.origin !== 'extracted' || ev.sourceId !== sourceId) {
      continue;
    }
    const stale = staleEventIds?.has(ev.id) ?? false;
    if (ev.payload.kind === 'fact') {
      const badgeLabel =
        ev.payload.factType === 'location'
          ? '위치 이동'
          : (FACT_TYPE_LABELS[ev.payload.factType] ?? '사건');
      const locName = ev.payload.locationId ? entityNameById.get(ev.payload.locationId) : undefined;
      const summaryBase = ev.payload.textMd.trim()
        ? ev.payload.textMd
        : locName
          ? `위치: ${locName}`
          : '';
      items.push({
        kind: 'extracted-proposal',
        key: `extracted:${ev.id}`,
        eventId: ev.id,
        eventKind: ev.kind,
        op: ev.op,
        badgeLabel,
        summaryText: truncateInlineSummary(summaryBase),
        ...(ev.payload.evidenceQuote ? { evidenceQuote: ev.payload.evidenceQuote } : {}),
        stale,
      });
      continue;
    }

    if (ev.payload.kind === 'epistemic') {
      const holderName = entityNameById.get(ev.payload.holderEntityId) ?? ev.payload.holderEntityId;
      const secretTitle = epistemicTitleById.get(ev.payload.epistemicId) ?? ev.payload.epistemicId;
      const stateLabel = HOLDER_STATE_LABELS[ev.payload.state];
      const particle = koreanSubjectParticle(holderName);
      // Never render truthMd here; only holder name + secret title + proposed epistemic state.
      const summaryText = `${holderName}${particle} ‘${secretTitle}’ — ${stateLabel}`;
      items.push({
        kind: 'extracted-proposal',
        key: `extracted:${ev.id}`,
        eventId: ev.id,
        eventKind: ev.kind,
        op: ev.op,
        badgeLabel: '인식 변화',
        summaryText: truncateInlineSummary(summaryText),
        ...(ev.payload.evidenceQuote ? { evidenceQuote: ev.payload.evidenceQuote } : {}),
        epistemicPairKey: `${ev.payload.epistemicId}:${ev.payload.holderEntityId}`,
        stale,
      });
      continue;
    }

    const badgeLabel = ev.op === 'resolve' ? '떡밥 해결' : '새 떡밥';
    const summaryBase =
      ev.op === 'resolve' && ev.payload.resolutionMd?.trim()
        ? `${ev.payload.title} — ${ev.payload.resolutionMd}`
        : ev.payload.summaryMd.trim()
          ? `${ev.payload.title}: ${ev.payload.summaryMd}`
          : ev.payload.title;
    items.push({
      kind: 'extracted-proposal',
      key: `extracted:${ev.id}`,
      eventId: ev.id,
      eventKind: ev.kind,
      op: ev.op,
      badgeLabel,
      summaryText: truncateInlineSummary(summaryBase),
      ...(ev.payload.evidenceQuote ? { evidenceQuote: ev.payload.evidenceQuote } : {}),
      stale,
    });
  }

  return items;
}

export function deriveSceneLedgerStripItems({
  sourceId,
  revealAuthorizations,
  cast,
  entities,
  epistemics,
  ledgerEvents,
  replayedState,
  dismissedKeys,
}: {
  sourceId: string;
  revealAuthorizations: readonly RevealAuthorization[];
  cast?: readonly Pick<NarrativeCastReceiptEntry, 'entityId' | 'role'>[];
  entities: readonly NarrativeEntity[];
  epistemics: readonly NarrativeEpistemic[];
  ledgerEvents: readonly NarrativeLedgerEvent[];
  replayedState: ReplayedNarrativeState | null;
  dismissedKeys: ReadonlySet<string>;
}): SceneLedgerStripItem[] {
  const revealItems = deriveRevealConfirmationItems({
    sourceId,
    revealAuthorizations,
    cast,
    entities,
    epistemics,
    ledgerEvents,
    replayedState,
    dismissedKeys,
  });
  const staleIds = new Set(replayedState?.staleAuthorEventIds ?? []);
  const extractedItems = deriveExtractedProposalItems({
    sourceId,
    entities,
    epistemics,
    proposedEvents: replayedState?.proposedEvents ?? [],
    staleEventIds: staleIds,
  }).filter(
    (item) =>
      !dismissedKeys.has(item.key) &&
      (!item.epistemicPairKey || !dismissedKeys.has(item.epistemicPairKey))
  );

  return [...revealItems, ...extractedItems];
}

function hasHangulFinalConsonant(word: string): boolean | null {
  const trimmed = word.trim();
  for (let i = trimmed.length - 1; i >= 0; i--) {
    const code = trimmed.charCodeAt(i);
    if (code >= 0xac00 && code <= 0xd7a3) {
      return (code - 0xac00) % 28 !== 0;
    }
    if (
      (code >= 0x30 && code <= 0x39) ||
      (code >= 0x41 && code <= 0x5a) ||
      (code >= 0x61 && code <= 0x7a)
    ) {
      return null;
    }
  }
  return null;
}

export function koreanSubjectParticle(word: string): string {
  const final = hasHangulFinalConsonant(word);
  if (final === null) return '이(가)';
  return final ? '이' : '가';
}

export function koreanObjectParticle(word: string): string {
  const final = hasHangulFinalConsonant(word);
  if (final === null) return '을(를)';
  return final ? '을' : '를';
}

export function formatRevealPromptText(holderName: string, secretTitle: string): string {
  return `${holderName}${koreanSubjectParticle(holderName)} ‘${secretTitle}’${koreanObjectParticle(secretTitle)} 알게 되었나요?`;
}

const ACTIVE_CAST_ROLES = new Set<NarrativeCastReceiptEntry['role']>([
  'focal',
  'present',
  'remote',
]);

export function deriveRevealConfirmationItems({
  sourceId,
  revealAuthorizations,
  cast,
  entities,
  epistemics,
  ledgerEvents,
  replayedState,
  dismissedKeys,
}: {
  sourceId: string;
  revealAuthorizations: readonly RevealAuthorization[];
  cast?: readonly Pick<NarrativeCastReceiptEntry, 'entityId' | 'role'>[];
  entities: readonly NarrativeEntity[];
  epistemics: readonly NarrativeEpistemic[];
  ledgerEvents: readonly NarrativeLedgerEvent[];
  replayedState: ReplayedNarrativeState | null;
  dismissedKeys: ReadonlySet<string>;
}): RevealConfirmationStripItem[] {
  if (!revealAuthorizations.length) return [];

  const entityById = new Map(entities.map((entity) => [entity.id, entity]));
  const epistemicById = new Map(epistemics.map((ep) => [ep.id, ep]));

  // Pairs already confirmed or proposed on this exact scene must not prompt again.
  const recordedOnScene = new Set<string>();
  for (const event of ledgerEvents) {
    if (
      event.sourceId === sourceId &&
      event.kind === 'epistemic' &&
      event.payload.kind === 'epistemic'
    ) {
      recordedOnScene.add(`${event.payload.epistemicId}:${event.payload.holderEntityId}`);
    }
  }

  const activeCastCharacterIds: string[] = [];
  if (cast?.length) {
    for (const member of cast) {
      if (!ACTIVE_CAST_ROLES.has(member.role)) continue;
      const entity = entityById.get(member.entityId);
      if (entity && !entity.archived && entity.kind === 'character') {
        if (!activeCastCharacterIds.includes(entity.id)) {
          activeCastCharacterIds.push(entity.id);
        }
      }
    }
  }
  const fallbackCharacterIds = entities
    .filter((entity) => !entity.archived && entity.kind === 'character')
    .map((entity) => entity.id);

  const seenKeys = new Set<string>();
  const items: RevealConfirmationStripItem[] = [];

  for (const auth of revealAuthorizations) {
    const epistemic = epistemicById.get(auth.secretId);
    if (!epistemic || epistemic.defaultRevealed) continue;

    const explicitRecipients = Boolean(auth.intendedRecipients?.length);
    const candidateHolderIds = explicitRecipients
      ? auth.intendedRecipients!.filter((id) => {
          const entity = entityById.get(id);
          return Boolean(entity && !entity.archived);
        })
      : (activeCastCharacterIds.length > 0 ? activeCastCharacterIds : fallbackCharacterIds).filter(
          (id) => replayedState?.epistemicStates[epistemic.id]?.[id]?.state !== 'knows'
        );

    for (const holderEntityId of candidateHolderIds) {
      const entity = entityById.get(holderEntityId);
      if (!entity) continue;
      const key = `${epistemic.id}:${holderEntityId}`;
      if (seenKeys.has(key) || recordedOnScene.has(key) || dismissedKeys.has(key)) continue;
      const existingHolder = replayedState?.epistemicStates[epistemic.id]?.[holderEntityId];
      // If recipient already knew this secret prior to this scene and wasn't explicitly changed, skip.
      if (!explicitRecipients && existingHolder?.state === 'knows') continue;
      seenKeys.add(key);
      items.push({
        kind: 'reveal-confirmation',
        key,
        secretId: epistemic.id,
        secretTitle: epistemic.title,
        holderEntityId,
        holderName: entity.name,
        existingClaimId: existingHolder?.claimId ?? null,
        existingEventId: existingHolder?.eventId ?? null,
      });
    }
  }

  return items;
}
