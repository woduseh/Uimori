import { narrativeEndpoints, readerEndpoints } from '#contracts';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useMemo, useState } from 'react';
import type {
  ChatTurnFrameState,
  NarrativeLedgerEvent,
  NarrativeReadScope,
  NarrativeReceipt,
} from '../../../core/narrative-ledger.js';
import { activeFlashback, changeFlashback } from '../story/flashback.js';
import type { Source } from '../../../core/types.js';
import {
  isWorkSelectCustomValue,
  summarizeWorkValues,
  type FrozenWorkDirection,
  type WorkSession,
} from '../../../core/work-fields.js';
import { callEndpoint } from '../../lib/api.js';
import { toUiMessage } from '../../lib/api-errors.js';
import { formatNumber } from '../../lib/format.js';
import { queryKeys } from '../../lib/query-client.js';
import { Badge } from '../../ui/Badge.js';
import { InlineMarkdown } from '../../ui/InlineMarkdown.js';
import { NoticeBanner } from '../../ui/NoticeBanner.js';
import { TransientNotice } from '../../ui/TransientNotice.js';
import {
  DISCLOSURE_POLICY_LABELS,
  HOLDER_STATE_LABELS,
  formatCastReference,
  formatLedgerEventOpLabel,
  formatPerspectiveSummary,
} from '../story/narrative-labels.js';

export function SceneNarrativeSection({
  chatId,
  source,
  sourceEvents,
  receipt,
  readScope,
  workDirection,
  workSession,
  frame,
  frameLoaded = true,
  onRefresh,
}: {
  chatId: string;
  source?: Source;
  sourceEvents: readonly NarrativeLedgerEvent[];
  receipt?: NarrativeReceipt;
  readScope?: NarrativeReadScope;
  workDirection?: FrozenWorkDirection;
  workSession?: WorkSession;
  frame?: ChatTurnFrameState;
  frameLoaded?: boolean;
  onRefresh?: () => Promise<void>;
}) {
  const queryClient = useQueryClient();
  const contentId = receipt?.contentId;
  const graphQuery = useQuery({
    queryKey: queryKeys.narrativeGraph(contentId ?? ''),
    queryFn: ({ signal }) => callEndpoint(narrativeEndpoints.readGraph, { id: contentId! }, signal),
    enabled: Boolean(contentId),
  });
  const entityNameById = useMemo(
    () => new Map((graphQuery.data?.entities ?? []).map((e) => [e.id, e.name])),
    [graphQuery.data]
  );
  const epistemicTitleById = useMemo(
    () => new Map((graphQuery.data?.epistemics ?? []).map((e) => [e.id, e.title])),
    [graphQuery.data]
  );

  const isExcluded = Boolean(source && source.sceneContext?.sceneEnabled === false);
  const activeTimeAnchor = activeFlashback(frame);
  const isAnchoredHere = Boolean(source && activeTimeAnchor?.sourceId === source.id);

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const controlsDisabled = busy || !frameLoaded || !frame;

  async function clearFlashbackAnchorHere() {
    if (!source || !isAnchoredHere || busy || !frameLoaded || !frame) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await changeFlashback(queryClient, frame, null);
      setNotice('회상 시점 설정을 해제하고 현재 시점으로 되돌렸어요.');
    } catch (caught) {
      setError(toUiMessage(caught, '회상 시점을 해제하지 못했어요.'));
    } finally {
      setBusy(false);
    }
  }

  async function restoreSceneVisibility() {
    if (!source || !isExcluded || busy) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await callEndpoint(readerEndpoints.updateSceneContext, {
        sourceId: source.id,
        sceneEnabled: true,
      });
      await onRefresh?.();
      void queryClient.invalidateQueries({ queryKey: queryKeys.requestPreviewPrefix });
      void queryClient.invalidateQueries({ queryKey: queryKeys.narrativeEyesPrefix(chatId) });
      setNotice('이 장면을 컨텍스트에 다시 포함했어요.');
    } catch (caught) {
      setError(toUiMessage(caught, '장면을 컨텍스트에 다시 포함하지 못했어요.'));
    } finally {
      setBusy(false);
    }
  }

  const workDirectionItems = useMemo(() => {
    if (!workDirection) return [];
    if (workSession?.fields.length) {
      const summarized = summarizeWorkValues(workSession.fields, workDirection.values);
      const nonDefault = summarized.filter((item) => !item.isDefault);
      return nonDefault.map((item) => ({
        key: item.fieldId,
        text: `${item.label}: ${item.displayValue}`,
      }));
    }
    return Object.entries(workDirection.values).flatMap(([key, value]) => {
      if (value === false || value === '' || (Array.isArray(value) && value.length === 0)) {
        return [];
      }
      const rendered = isWorkSelectCustomValue(value)
        ? value.customText
        : Array.isArray(value)
          ? value.join(', ')
          : value === true
            ? '켜짐'
            : String(value);
      return [{ key, text: `${key}: ${rendered}` }];
    });
  }, [workDirection, workSession]);

  const effectiveReadScope = readScope ?? receipt?.readScope;
  const isFlashbackScene = Boolean(receipt?.timeAnchor) || effectiveReadScope?.mode === 'flashback';
  const isBaselineFlashback =
    effectiveReadScope?.mode === 'flashback' && effectiveReadScope.readThroughRevision === null;

  const showPerspective = Boolean(receipt?.effectivePerspective);
  const showCast = Boolean(receipt?.cast && receipt.cast.length > 0);
  const hasNonDefaultEpistemicMode = Boolean(
    receipt?.epistemicMode && receipt.epistemicMode !== 'dramatic_irony'
  );
  const hasEpistemicActivity = Boolean(
    receipt && ((receipt.withheldSecretCount ?? 0) > 0 || receipt.authorizedSecretIds.length > 0)
  );
  const showEpistemic = hasNonDefaultEpistemicMode || hasEpistemicActivity;
  const showWorkDirection = workDirectionItems.length > 0;
  const hasReceiptRows = showPerspective || showCast || showEpistemic || showWorkDirection;

  if (
    sourceEvents.length === 0 &&
    !hasReceiptRows &&
    !isFlashbackScene &&
    !isAnchoredHere &&
    !isExcluded &&
    !error &&
    !notice
  ) {
    return null;
  }

  const heading = sourceEvents.length > 0 ? '이 장면의 상태 변화' : '서사 기록';

  return (
    <section
      className="scene-inspector-region scene-narrative-region"
      aria-label={heading}
      data-testid="scene-narrative-changes"
    >
      <div className="scene-narrative-head">
        <strong>{heading}</strong>
        {sourceEvents.length > 0 && (
          <span className="scene-narrative-count">{`${formatNumber(sourceEvents.length)}건`}</span>
        )}
        {isFlashbackScene && (
          <Badge tone="info">{isBaselineFlashback ? '회상 장면 (초기 기준)' : '회상 장면'}</Badge>
        )}
        {isAnchoredHere && (
          <span className="scene-narrative-status-pill" data-testid="scene-flashback-active-status">
            <Badge tone="accent">{'회상 기준점'}</Badge>
            <button
              type="button"
              className="scene-narrative-inline-action"
              data-testid="scene-flashback-clear-inline"
              disabled={controlsDisabled}
              onClick={() => void clearFlashbackAnchorHere()}
            >
              {'해제'}
            </button>
          </span>
        )}
        {isExcluded && (
          <span className="scene-narrative-status-pill" data-testid="scene-visibility-omitted">
            <Badge tone="info">{'컨텍스트에서 제외됨'}</Badge>
            <button
              type="button"
              className="scene-narrative-inline-action"
              data-testid="scene-visibility-restore"
              disabled={busy}
              onClick={() => void restoreSceneVisibility()}
            >
              {'다시 포함'}
            </button>
          </span>
        )}
      </div>

      {error && <NoticeBanner tone="error">{error}</NoticeBanner>}
      <TransientNotice content={notice} />

      {sourceEvents.length > 0 && (
        <ul className="scene-narrative-events">
          {sourceEvents.map((ev) => {
            const editedAfter = Boolean(
              source && ev.sourceHash && ev.origin !== 'reanchored' && ev.sourceHash !== source.hash
            );
            const summary =
              ev.payload.kind === 'fact'
                ? ev.payload.textMd
                : ev.payload.kind === 'thread'
                  ? `${ev.payload.title}: ${ev.payload.summaryMd}`
                  : `${epistemicTitleById.get(ev.payload.epistemicId) ?? ev.payload.epistemicId} (${entityNameById.get(ev.payload.holderEntityId) ?? ev.payload.holderEntityId}, ${HOLDER_STATE_LABELS[ev.payload.state]})`;
            return (
              <li key={ev.id} className="scene-narrative-event-row">
                <div className="scene-narrative-event-badges">
                  <Badge tone="outline">{formatLedgerEventOpLabel(ev)}</Badge>
                  {ev.origin === 'reanchored' && <Badge tone="info">{'이전 장면에서 이관'}</Badge>}
                  {ev.origin === 'writer' && <Badge tone="accent">{'집필 반영'}</Badge>}
                  {editedAfter && <Badge tone="warning">{'원문 수정 확인 필요'}</Badge>}
                </div>
                <p className="scene-narrative-event-text">
                  <InlineMarkdown text={summary} />
                </p>
              </li>
            );
          })}
        </ul>
      )}

      {hasReceiptRows && (
        <dl className="scene-narrative-receipt">
          {showPerspective && receipt?.effectivePerspective && (
            <div>
              <dt>{'시점'}</dt>
              <dd>{formatPerspectiveSummary(receipt.effectivePerspective, entityNameById)}</dd>
            </div>
          )}
          {showCast && receipt?.cast && (
            <div>
              <dt>{'참고한 인물과 설정'}</dt>
              <dd className="scene-narrative-cast-chips">
                {receipt.cast.map((entry) => (
                  <Badge key={entry.entityId} tone={entry.role === 'focal' ? 'accent' : 'outline'}>
                    {formatCastReference(
                      entityNameById.get(entry.entityId) ?? entry.entityId,
                      entry.role
                    )}
                  </Badge>
                ))}
              </dd>
            </div>
          )}
          {showEpistemic && receipt && (
            <div>
              <dt>{'인식 경계'}</dt>
              <dd className="scene-narrative-cast-chips">
                {hasNonDefaultEpistemicMode && receipt.epistemicMode && (
                  <span>{DISCLOSURE_POLICY_LABELS[receipt.epistemicMode]}</span>
                )}
                {(receipt.withheldSecretCount ?? 0) > 0 && (
                  <Badge tone="warning">
                    {`비공개 비밀 ${formatNumber(receipt.withheldSecretCount!)}건 차단`}
                  </Badge>
                )}
                {receipt.authorizedSecretIds.length > 0 && (
                  <Badge tone="accent">
                    {`이번 장면 공개 허용 ${formatNumber(receipt.authorizedSecretIds.length)}건`}
                  </Badge>
                )}
              </dd>
            </div>
          )}
          {showWorkDirection && (
            <div data-testid="scene-work-direction">
              <dt>{'작품 설정'}</dt>
              <dd className="scene-narrative-cast-chips">
                {workDirectionItems.map((item) => (
                  <Badge key={item.key} tone="outline">
                    {item.text}
                  </Badge>
                ))}
              </dd>
            </div>
          )}
        </dl>
      )}
    </section>
  );
}
