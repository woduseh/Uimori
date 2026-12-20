import type { NarrativeEntity, NarrativeEpistemic } from '../../../core/narrative-entities.js';
import type {
  NarrativeCastReceiptEntry,
  NarrativeLedgerEvent,
  ReplayedNarrativeState,
  RevealAuthorization,
} from '../../../core/narrative-ledger.js';

/**
 * Post-turn inline ledger strip item at the bottom of the latest scene ($0 `reveal-confirmation`).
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

export type SceneLedgerStripItem = RevealConfirmationStripItem;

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
  return deriveRevealConfirmationItems({
    sourceId,
    revealAuthorizations,
    cast,
    entities,
    epistemics,
    ledgerEvents,
    replayedState,
    dismissedKeys,
  });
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
