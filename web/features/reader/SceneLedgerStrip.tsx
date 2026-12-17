import { narrativeEndpoints } from '#contracts';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useState } from 'react';
import type {
  NarrativeCastReceiptEntry,
  RevealAuthorization,
} from '../../../core/narrative-ledger.js';
import { ApiError, callEndpoint } from '../../lib/api.js';
import { toUiMessage } from '../../lib/api-errors.js';
import { readOptionalJson } from '../../lib/optional-storage.js';
import { queryKeys } from '../../lib/query-client.js';
import { storageKeys, writeRecentStorage } from '../../lib/storage-keys.js';
import { HelperIcon, LedgerIcon } from '../../ui/ui-icons.js';
import {
  deriveSceneLedgerStripItems,
  koreanObjectParticle,
  koreanSubjectParticle,
  type ExtractedProposalStripItem,
  type RevealConfirmationStripItem,
} from './scene-ledger-strip-model.js';
import './scene-ledger-strip.css';

function readDismissedKeys(chatId: string, sourceId: string): string[] {
  const stored = readOptionalJson('local', storageKeys.dismissedRevealChips(chatId, sourceId), []);
  return Array.isArray(stored) ? stored.filter((v): v is string => typeof v === 'string') : [];
}

function RevealConfirmationRow({
  item,
  busy,
  onConfirm,
  onDismiss,
}: {
  item: RevealConfirmationStripItem;
  busy: boolean;
  onConfirm: (item: RevealConfirmationStripItem, state: 'knows' | 'suspects') => void;
  onDismiss: (item: RevealConfirmationStripItem) => void;
}) {
  const subjectParticle = koreanSubjectParticle(item.holderName);
  const objectParticle = koreanObjectParticle(item.secretTitle);
  return (
    <div
      className="scene-ledger-strip-row"
      data-testid="scene-reveal-confirm-chip"
      data-secret-id={item.secretId}
      data-holder-id={item.holderEntityId}
    >
      <span className="scene-ledger-strip-prompt">
        <LedgerIcon size={14} aria-hidden="true" />
        <span>
          <strong>{item.holderName}</strong>
          {`${subjectParticle} `}
          <span className="scene-ledger-strip-secret">{`‘${item.secretTitle}’`}</span>
          {`${objectParticle} 알게 되었나요?`}
        </span>
      </span>
      <div className="scene-ledger-strip-actions">
        <button
          type="button"
          className="scene-ledger-strip-chip"
          data-testid="reveal-chip-knows"
          disabled={busy}
          onClick={() => onConfirm(item, 'knows')}
        >
          {'알게 됨'}
        </button>
        <button
          type="button"
          className="scene-ledger-strip-chip"
          data-testid="reveal-chip-suspects"
          disabled={busy}
          onClick={() => onConfirm(item, 'suspects')}
        >
          {'의심함'}
        </button>
        <button
          type="button"
          className="scene-ledger-strip-chip scene-ledger-strip-chip-muted"
          data-testid="reveal-chip-dismiss"
          disabled={busy}
          onClick={() => onDismiss(item)}
        >
          {'변화 없음'}
        </button>
      </div>
    </div>
  );
}

function ExtractedProposalRow({
  item,
  busy,
  onAccept,
  onDismiss,
}: {
  item: ExtractedProposalStripItem;
  busy: boolean;
  onAccept: (item: ExtractedProposalStripItem) => void;
  onDismiss: (item: ExtractedProposalStripItem) => void;
}) {
  return (
    <div
      className="scene-ledger-strip-row"
      data-testid="scene-extracted-proposal-chip"
      data-event-id={item.eventId}
      data-event-kind={item.eventKind}
      data-stale={item.stale ? 'true' : undefined}
    >
      <span
        className="scene-ledger-strip-prompt"
        title={item.evidenceQuote ? `근거: “${item.evidenceQuote}”` : undefined}
      >
        <HelperIcon size={14} aria-hidden="true" />
        <span className="scene-ledger-strip-tag">{item.badgeLabel}</span>
        <span className="scene-ledger-strip-summary">{item.summaryText}</span>
        {item.stale && <span className="scene-ledger-strip-stale">{'원문 수정됨'}</span>}
      </span>
      <div className="scene-ledger-strip-actions">
        <button
          type="button"
          className="scene-ledger-strip-chip"
          data-testid="extracted-chip-accept"
          disabled={busy}
          onClick={() => onAccept(item)}
        >
          {'반영'}
        </button>
        <button
          type="button"
          className="scene-ledger-strip-chip scene-ledger-strip-chip-muted"
          data-testid="extracted-chip-dismiss"
          disabled={busy}
          onClick={() => onDismiss(item)}
        >
          {'무시'}
        </button>
      </div>
    </div>
  );
}

/**
 * Quiet post-turn 1-line inline ledger strip rendered at the bottom of the latest head scene.
 * Unifies $0 revealAuthorization confirmation chips and opt-in async extracted proposal chips.
 */
export function SceneLedgerStrip({
  chatId,
  botId,
  sourceId,
  revealAuthorizations = [],
  cast,
  isNarrativeEligible = false,
}: {
  chatId: string;
  botId: string;
  sourceId: string;
  revealAuthorizations?: readonly RevealAuthorization[];
  cast?: readonly Pick<NarrativeCastReceiptEntry, 'entityId' | 'role'>[];
  isNarrativeEligible?: boolean;
}) {
  const queryClient = useQueryClient();
  const hasRevealAuths = revealAuthorizations.length > 0;
  const shouldLoad = Boolean(botId && chatId) && (hasRevealAuths || isNarrativeEligible);
  const [dismissedList, setDismissedList] = useState<string[]>(() =>
    readDismissedKeys(chatId, sourceId)
  );
  const [locallyResolvedKeys, setLocallyResolvedKeys] = useState<string[]>([]);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setDismissedList(readDismissedKeys(chatId, sourceId));
    setLocallyResolvedKeys([]);
    setBusyKey(null);
    setError(null);
  }, [chatId, sourceId]);

  const graphQuery = useQuery({
    queryKey: queryKeys.narrativeGraph(botId),
    queryFn: ({ signal }) => callEndpoint(narrativeEndpoints.readGraph, { id: botId }, signal),
    enabled: shouldLoad,
  });

  const ledgerQuery = useQuery({
    queryKey: queryKeys.narrativeLedger(chatId, sourceId),
    queryFn: ({ signal }) =>
      callEndpoint(narrativeEndpoints.readLedger, { chatId, headRevision: sourceId }, signal),
    enabled: shouldLoad,
  });

  const dismissedSet = useMemo(
    () => new Set([...dismissedList, ...locallyResolvedKeys]),
    [dismissedList, locallyResolvedKeys]
  );

  const items = useMemo(() => {
    if (!shouldLoad || !graphQuery.data || !ledgerQuery.data) return [];
    return deriveSceneLedgerStripItems({
      sourceId,
      revealAuthorizations,
      cast,
      entities: graphQuery.data.entities,
      epistemics: graphQuery.data.epistemics,
      ledgerEvents: ledgerQuery.data.events,
      replayedState: ledgerQuery.data.state,
      dismissedKeys: dismissedSet,
    });
  }, [
    shouldLoad,
    graphQuery.data,
    ledgerQuery.data,
    sourceId,
    revealAuthorizations,
    cast,
    dismissedSet,
  ]);

  const activeWriteback =
    ledgerQuery.data?.headWriteback &&
    ledgerQuery.data.headWriteback.sourceId === sourceId &&
    !ledgerQuery.data.headWriteback.undoneAt &&
    !dismissedSet.has(`writer-wb:${sourceId}`)
      ? ledgerQuery.data.headWriteback
      : null;

  if (!items.length && !activeWriteback && !error) return null;

  async function invalidateLedgerQueries() {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: queryKeys.narrativeLedgerPrefix(chatId) }),
      queryClient.invalidateQueries({ queryKey: queryKeys.narrativeSourceEventsPrefix(chatId) }),
      queryClient.invalidateQueries({ queryKey: queryKeys.narrativeEyesPrefix(chatId) }),
      queryClient.invalidateQueries({ queryKey: queryKeys.requestPreviewPrefix }),
      queryClient.invalidateQueries({ queryKey: queryKeys.workControls(chatId) }),
    ]);
  }

  async function handleUndoWriteback() {
    if (busyKey !== null || !activeWriteback) return;
    setBusyKey(`writer-wb:${sourceId}`);
    setError(null);
    try {
      await callEndpoint(narrativeEndpoints.undoWriterWriteback, {
        chatId,
        sourceId,
      });
      await invalidateLedgerQueries();
    } catch (caught) {
      setError(toUiMessage(caught, '자동 반영을 되돌리지 못했어요.'));
    } finally {
      setBusyKey(null);
    }
  }

  async function handleConfirmReveal(
    item: RevealConfirmationStripItem,
    state: 'knows' | 'suspects'
  ) {
    if (busyKey !== null) return;
    setBusyKey(item.key);
    setError(null);
    try {
      await callEndpoint(narrativeEndpoints.appendLedgerEvent, {
        chatId,
        sourceId,
        kind: 'epistemic',
        op: item.existingClaimId ? 'supersede' : 'assert',
        ...(item.existingClaimId ? { claimId: item.existingClaimId } : {}),
        ...(item.existingEventId ? { supersedesEventId: item.existingEventId } : {}),
        status: 'confirmed',
        payload: {
          kind: 'epistemic',
          epistemicId: item.secretId,
          holderEntityId: item.holderEntityId,
          state,
        },
      });
      setLocallyResolvedKeys((prev) => (prev.includes(item.key) ? prev : [...prev, item.key]));
      await invalidateLedgerQueries();
    } catch (caught) {
      setError(toUiMessage(caught, '인식 상태를 기록하지 못했어요.'));
    } finally {
      setBusyKey(null);
    }
  }

  function persistDismissedKey(key: string) {
    setDismissedList((prev) => {
      if (prev.includes(key)) return prev;
      const next = [...prev, key];
      writeRecentStorage(storageKeys.dismissedRevealChips(chatId, sourceId), JSON.stringify(next));
      return next;
    });
  }

  function handleDismissReveal(item: RevealConfirmationStripItem) {
    setError(null);
    persistDismissedKey(item.key);
  }

  async function handleAcceptExtracted(item: ExtractedProposalStripItem) {
    if (busyKey !== null) return;
    setBusyKey(item.key);
    setError(null);
    try {
      await callEndpoint(narrativeEndpoints.updateLedgerEvent, {
        chatId,
        eventId: item.eventId,
        status: 'confirmed',
        ...(item.stale ? { forceConfirmStale: true } : {}),
      });
      setLocallyResolvedKeys((prev) => (prev.includes(item.key) ? prev : [...prev, item.key]));
      await invalidateLedgerQueries();
    } catch (caught) {
      if (caught instanceof ApiError && caught.code === 'NARRATIVE_LEDGER_PROPOSAL_STALE') {
        await invalidateLedgerQueries();
      }
      setError(toUiMessage(caught, '제안된 기록을 반영하지 못했어요.'));
    } finally {
      setBusyKey(null);
    }
  }

  async function handleDismissExtracted(item: ExtractedProposalStripItem) {
    if (busyKey !== null) return;
    setBusyKey(item.key);
    setError(null);
    try {
      await callEndpoint(narrativeEndpoints.deleteLedgerEvent, {
        chatId,
        eventId: item.eventId,
        onlyIfProposed: true,
      });
      if (item.epistemicPairKey) {
        persistDismissedKey(item.epistemicPairKey);
      }
      setLocallyResolvedKeys((prev) => (prev.includes(item.key) ? prev : [...prev, item.key]));
      await invalidateLedgerQueries();
    } catch (caught) {
      if (
        caught instanceof ApiError &&
        (caught.code === 'REVISION_CONFLICT' || caught.code === 'NARRATIVE_LEDGER_EVENT_NOT_FOUND')
      ) {
        await invalidateLedgerQueries();
      }
      setError(toUiMessage(caught, '제안된 기록을 무시하지 못했어요.'));
    } finally {
      setBusyKey(null);
    }
  }

  return (
    <section
      className="scene-ledger-strip"
      role="region"
      aria-label="장면 서사 확인"
      data-testid="scene-ledger-strip"
    >
      {activeWriteback && (
        <div
          className="scene-ledger-strip-row"
          data-testid="scene-writer-writeback-chip"
          data-source-id={sourceId}
        >
          <span className="scene-ledger-strip-prompt">
            <LedgerIcon size={14} aria-hidden="true" />
            <span className="scene-ledger-strip-tag">{'집필 반영'}</span>
            <span className="scene-ledger-strip-summary">
              {activeWriteback.eventCount > 0
                ? `서사 상태 ${activeWriteback.eventCount}건 자동 반영됨`
                : '작품 상태 자동 반영됨'}
            </span>
          </span>
          <div className="scene-ledger-strip-actions">
            <button
              type="button"
              className="scene-ledger-strip-chip"
              data-testid="writer-writeback-strip-undo"
              disabled={busyKey !== null}
              onClick={() => void handleUndoWriteback()}
            >
              {'되돌리기'}
            </button>
            <button
              type="button"
              className="scene-ledger-strip-chip scene-ledger-strip-chip-muted"
              data-testid="writer-writeback-strip-dismiss"
              disabled={busyKey !== null}
              onClick={() => persistDismissedKey(`writer-wb:${sourceId}`)}
            >
              {'닫기'}
            </button>
          </div>
        </div>
      )}
      {items.map((item) =>
        item.kind === 'reveal-confirmation' ? (
          <RevealConfirmationRow
            key={item.key}
            item={item}
            busy={busyKey !== null}
            onConfirm={(target, state) => void handleConfirmReveal(target, state)}
            onDismiss={handleDismissReveal}
          />
        ) : (
          <ExtractedProposalRow
            key={item.key}
            item={item}
            busy={busyKey !== null}
            onAccept={(target) => void handleAcceptExtracted(target)}
            onDismiss={(target) => void handleDismissExtracted(target)}
          />
        )
      )}
      {error && (
        <p className="scene-ledger-strip-error" role="alert">
          {error}
        </p>
      )}
    </section>
  );
}
