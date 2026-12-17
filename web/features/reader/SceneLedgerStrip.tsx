import { narrativeEndpoints } from '#contracts';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useState } from 'react';
import type {
  NarrativeCastReceiptEntry,
  RevealAuthorization,
} from '../../../core/narrative-ledger.js';
import { callEndpoint } from '../../lib/api.js';
import { toUiMessage } from '../../lib/api-errors.js';
import { readOptionalJson } from '../../lib/optional-storage.js';
import { queryKeys } from '../../lib/query-client.js';
import { storageKeys, writeRecentStorage } from '../../lib/storage-keys.js';
import { LedgerIcon } from '../../ui/ui-icons.js';
import {
  deriveRevealConfirmationItems,
  koreanObjectParticle,
  koreanSubjectParticle,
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

/**
 * Quiet post-turn 1-line inline ledger strip rendered at the bottom of the latest head scene.
 * Currently renders $0 revealAuthorization confirmations; designed around `SceneLedgerStripItem`
 * so PR 4 async extraction chips slot into the exact same strip without duplicating layout.
 */
export function SceneLedgerStrip({
  chatId,
  botId,
  sourceId,
  revealAuthorizations,
  cast,
}: {
  chatId: string;
  botId: string;
  sourceId: string;
  revealAuthorizations: readonly RevealAuthorization[];
  cast?: readonly Pick<NarrativeCastReceiptEntry, 'entityId' | 'role'>[];
}) {
  const queryClient = useQueryClient();
  const hasRevealAuths = revealAuthorizations.length > 0;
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
    enabled: hasRevealAuths && Boolean(botId),
  });

  const ledgerQuery = useQuery({
    queryKey: queryKeys.narrativeLedger(chatId, sourceId),
    queryFn: ({ signal }) =>
      callEndpoint(narrativeEndpoints.readLedger, { chatId, headRevision: sourceId }, signal),
    enabled: hasRevealAuths && Boolean(chatId),
  });

  const dismissedSet = useMemo(
    () => new Set([...dismissedList, ...locallyResolvedKeys]),
    [dismissedList, locallyResolvedKeys]
  );

  const items = useMemo(() => {
    if (!hasRevealAuths || !graphQuery.data || !ledgerQuery.data) return [];
    return deriveRevealConfirmationItems({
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
    hasRevealAuths,
    graphQuery.data,
    ledgerQuery.data,
    sourceId,
    revealAuthorizations,
    cast,
    dismissedSet,
  ]);

  if (!items.length && !error) return null;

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
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.narrativeLedgerPrefix(chatId) }),
        queryClient.invalidateQueries({ queryKey: queryKeys.narrativeSourceEventsPrefix(chatId) }),
        queryClient.invalidateQueries({ queryKey: queryKeys.narrativeEyesPrefix(chatId) }),
        queryClient.invalidateQueries({ queryKey: queryKeys.requestPreviewPrefix }),
      ]);
    } catch (caught) {
      setError(toUiMessage(caught, '인식 상태를 기록하지 못했어요.'));
    } finally {
      setBusyKey(null);
    }
  }

  function handleDismissReveal(item: RevealConfirmationStripItem) {
    setError(null);
    setDismissedList((prev) => {
      if (prev.includes(item.key)) return prev;
      const next = [...prev, item.key];
      writeRecentStorage(storageKeys.dismissedRevealChips(chatId, sourceId), JSON.stringify(next));
      return next;
    });
  }

  return (
    <section
      className="scene-ledger-strip"
      role="region"
      aria-label="장면 서사 확인"
      data-testid="scene-ledger-strip"
    >
      {items.map((item) => (
        <RevealConfirmationRow
          key={item.key}
          item={item}
          busy={busyKey !== null}
          onConfirm={(target, state) => void handleConfirmReveal(target, state)}
          onDismiss={handleDismissReveal}
        />
      ))}
      {error && (
        <p className="scene-ledger-strip-error" role="alert">
          {error}
        </p>
      )}
    </section>
  );
}
