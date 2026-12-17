import { narrativeEndpoints } from '#contracts';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useState } from 'react';
import type {
  ChatNarrativeDefaults,
  ChatTurnFrameState,
  NarrativeLedgerEvent,
  NarrativeReadScope,
  NarrativeReceipt,
  TurnDirection,
} from '../../../core/narrative-ledger.js';
import { hasNonEmptyTurnDirection } from '../../../core/narrative-ledger-validation.js';
import type { Source } from '../../../core/types.js';
import {
  isWorkSelectCustomValue,
  summarizeWorkValues,
  type FrozenWorkDirection,
  type WorkSession,
} from '../../../core/work-fields.js';
import { ApiError, callEndpoint } from '../../lib/api.js';
import { toUiMessage } from '../../lib/api-errors.js';
import { formatNumber } from '../../lib/format.js';
import { queryKeys } from '../../lib/query-client.js';
import { Badge } from '../../ui/Badge.js';
import { NoticeBanner } from '../../ui/NoticeBanner.js';
import { SegmentedControl } from '../../ui/SegmentedControl.js';
import { TransientNotice } from '../../ui/TransientNotice.js';
import { HistoryIcon } from '../../ui/ui-icons.js';
import {
  CAST_ROLE_LABELS,
  DISCLOSURE_POLICY_LABELS,
  HOLDER_STATE_LABELS,
  formatLedgerEventOpLabel,
  formatPerspectiveSummary,
  hasTurnFrameHeadChanged,
} from '../story/narrative-labels.js';

type SceneOverrideMode = 'verbatim' | 'restricted' | 'omitted';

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
  frameError = null,
  onRetryFrame,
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
  frameError?: string | null;
  onRetryFrame?: () => void;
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

  const existingOverride = source ? frame?.defaults.sceneOverrides?.[source.id] : undefined;
  const currentMode: SceneOverrideMode =
    existingOverride?.kind === 'omitted'
      ? 'omitted'
      : existingOverride?.kind === 'restricted'
        ? 'restricted'
        : 'verbatim';
  const savedVisibleText =
    existingOverride?.kind === 'restricted' ? existingOverride.visibleText : '';

  const [mode, setMode] = useState<SceneOverrideMode>(currentMode);
  const [visibleText, setVisibleText] = useState(savedVisibleText);
  const [draftDirty, setDraftDirty] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    if (draftDirty) return;
    setMode(currentMode);
    setVisibleText(savedVisibleText);
  }, [currentMode, savedVisibleText, draftDirty]);

  const overrideStale = Boolean(
    source &&
      existingOverride?.kind === 'restricted' &&
      existingOverride.sourceHash &&
      existingOverride.sourceHash !== source.hash
  );

  const controlsDisabled = busy || !frameLoaded || !frame;
  const activeTimeAnchor =
    frame?.directionActiveForHead && frame.direction?.timeAnchor
      ? frame.direction.timeAnchor
      : null;
  const isAnchoredHere = Boolean(source && activeTimeAnchor?.sourceId === source.id);

  async function toggleFlashbackAnchorHere() {
    if (!source || busy || !frameLoaded || !frame) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    const originalHeadRevision = frame.chatHeadRevision;
    const submitOnce = async (latest: ChatTurnFrameState): Promise<ChatTurnFrameState> => {
      const currentDir: TurnDirection =
        latest.directionActiveForHead && latest.direction ? { ...latest.direction } : {};
      if (currentDir.timeAnchor?.sourceId === source.id) {
        delete currentDir.timeAnchor;
      } else {
        currentDir.timeAnchor = { sourceId: source.id, sourceHash: source.hash };
      }
      const nextDirection = hasNonEmptyTurnDirection(currentDir) ? currentDir : null;
      return (await callEndpoint(narrativeEndpoints.updateTurnFrame, {
        chatId,
        direction: nextDirection,
        expectedFrameRevision: latest.revision,
        ...(latest.chatHeadRevision !== undefined
          ? { expectedHeadRevision: latest.chatHeadRevision }
          : {}),
      })) as ChatTurnFrameState;
    };
    try {
      let latest = (await callEndpoint(narrativeEndpoints.readTurnFrame, {
        chatId,
      })) as ChatTurnFrameState;
      const targetHeadRevision =
        originalHeadRevision !== undefined ? originalHeadRevision : latest.chatHeadRevision;
      if (hasTurnFrameHeadChanged(originalHeadRevision, latest.chatHeadRevision)) {
        queryClient.setQueryData(queryKeys.narrativeFrame(chatId), latest);
        setError(
          '현재 장면이나 분기가 바뀌어 저장을 중단했어요. 최신 상태를 확인한 뒤 다시 설정해 주세요.'
        );
        return;
      }
      let updated: ChatTurnFrameState;
      try {
        updated = await submitOnce(latest);
      } catch (caught) {
        if (
          caught instanceof ApiError &&
          caught.status === 409 &&
          caught.code === 'REVISION_CONFLICT'
        ) {
          latest = (await callEndpoint(narrativeEndpoints.readTurnFrame, {
            chatId,
          })) as ChatTurnFrameState;
          if (hasTurnFrameHeadChanged(targetHeadRevision, latest.chatHeadRevision)) {
            queryClient.setQueryData(queryKeys.narrativeFrame(chatId), latest);
            setError(
              '현재 장면이나 분기가 바뀌어 저장을 중단했어요. 최신 상태를 확인한 뒤 다시 설정해 주세요.'
            );
            return;
          }
          updated = await submitOnce(latest);
        } else {
          throw caught;
        }
      }
      queryClient.setQueryData(queryKeys.narrativeFrame(chatId), updated);
      void queryClient.invalidateQueries({ queryKey: queryKeys.requestPreviewPrefix });
      void queryClient.invalidateQueries({ queryKey: queryKeys.narrativeEyesPrefix(chatId) });
      setNotice(
        updated.direction?.timeAnchor?.sourceId === source.id
          ? '이 장면 직후 시점을 회상 기준으로 잡았어요. 입력창에서 회상 장면을 이어 써 보세요.'
          : '회상 시점 설정을 해제하고 현재 시점으로 되돌렸어요.'
      );
    } catch (caught) {
      setError(toUiMessage(caught, '회상 시점을 설정하지 못했어요.'));
    } finally {
      setBusy(false);
    }
  }

  async function saveSceneOverride(nextMode: SceneOverrideMode, text?: string) {
    if (!source || busy || !frameLoaded || !frame) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    const submitOnce = async (latest: ChatTurnFrameState): Promise<ChatTurnFrameState> => {
      const nextDefaults: ChatNarrativeDefaults = { ...latest.defaults };
      const overrides = { ...(nextDefaults.sceneOverrides ?? {}) };
      if (nextMode === 'verbatim') {
        delete overrides[source.id];
      } else if (nextMode === 'omitted') {
        overrides[source.id] = { kind: 'omitted' };
      } else {
        overrides[source.id] = {
          kind: 'restricted',
          visibleText: (text ?? visibleText).trim(),
          sourceHash: source.hash,
        };
      }
      if (Object.keys(overrides).length > 0) nextDefaults.sceneOverrides = overrides;
      else delete nextDefaults.sceneOverrides;

      return (await callEndpoint(narrativeEndpoints.updateTurnFrame, {
        chatId,
        defaults: nextDefaults,
        expectedFrameRevision: latest.revision,
        ...(latest.chatHeadRevision !== undefined
          ? { expectedHeadRevision: latest.chatHeadRevision }
          : {}),
      })) as ChatTurnFrameState;
    };
    try {
      // Always merge against fresh server defaults with optimistic revision guard
      let latest = (await callEndpoint(narrativeEndpoints.readTurnFrame, {
        chatId,
      })) as ChatTurnFrameState;
      let updated: ChatTurnFrameState;
      try {
        updated = await submitOnce(latest);
      } catch (caught) {
        if (
          caught instanceof ApiError &&
          caught.status === 409 &&
          caught.code === 'REVISION_CONFLICT'
        ) {
          latest = (await callEndpoint(narrativeEndpoints.readTurnFrame, {
            chatId,
          })) as ChatTurnFrameState;
          updated = await submitOnce(latest);
        } else {
          throw caught;
        }
      }
      queryClient.setQueryData(queryKeys.narrativeFrame(chatId), updated);
      void queryClient.invalidateQueries({ queryKey: queryKeys.requestPreviewPrefix });
      setDraftDirty(false);
      setNotice(
        nextMode === 'verbatim'
          ? '이 장면을 원문 그대로 참고하도록 되돌렸어요.'
          : nextMode === 'omitted'
            ? '이 장면을 다음 서사 범위에서 제외했어요.'
            : '이 장면의 공개 대체문을 저장했어요.'
      );
    } catch (caught) {
      setError(toUiMessage(caught, '장면 공개 범위를 저장하지 못했어요.'));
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

  return (
    <section
      className="scene-inspector-region scene-narrative-region"
      aria-label="이 장면의 상태 변화"
      data-testid="scene-narrative-changes"
    >
      <div className="scene-narrative-head">
        <strong>{'이 장면의 상태 변화'}</strong>
        {sourceEvents.length > 0 && (
          <Badge tone="outline">{`${formatNumber(sourceEvents.length)}건`}</Badge>
        )}
        {receipt?.compilerVersion === 'uimori-semantic-ir-1' && (
          <Badge tone="accent">{'Semantic IR'}</Badge>
        )}
        {(() => {
          const effectiveReadScope = readScope ?? receipt?.readScope;
          const isFlashbackScene =
            Boolean(receipt?.timeAnchor) || effectiveReadScope?.mode === 'flashback';
          if (!isFlashbackScene) return null;
          const isBaseline =
            effectiveReadScope?.mode === 'flashback' &&
            effectiveReadScope.readThroughRevision === null;
          return <Badge tone="info">{isBaseline ? '회상 장면 (초기 기준)' : '회상 장면'}</Badge>;
        })()}
      </div>

      {source && (
        <div className="scene-flashback-action">
          <button
            type="button"
            className="secondary"
            data-testid="scene-flashback-anchor-button"
            aria-pressed={isAnchoredHere}
            disabled={controlsDisabled}
            onClick={() => void toggleFlashbackAnchorHere()}
          >
            <HistoryIcon size={14} aria-hidden="true" />
            {isAnchoredHere ? '회상 시점 해제' : '이 장면 시점으로 회상 쓰기'}
          </button>
        </div>
      )}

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
                  {ev.origin === 'extracted' && <Badge tone="info">{'자동 감지'}</Badge>}
                  {editedAfter && <Badge tone="warning">{'원문 수정 확인 필요'}</Badge>}
                  {ev.status === 'proposed' && <Badge tone="outline">{'제안'}</Badge>}
                </div>
                <p className="scene-narrative-event-text">{summary}</p>
              </li>
            );
          })}
        </ul>
      )}

      {(receipt || workDirection) && (
        <dl className="scene-narrative-receipt">
          {receipt?.effectivePerspective && (
            <div>
              <dt>{'시점'}</dt>
              <dd>{formatPerspectiveSummary(receipt.effectivePerspective, entityNameById)}</dd>
            </div>
          )}
          {receipt?.cast && receipt.cast.length > 0 && (
            <div>
              <dt>{'등장 인물'}</dt>
              <dd className="scene-narrative-cast-chips">
                {receipt.cast.map((entry) => (
                  <Badge key={entry.entityId} tone="outline">
                    {`${entityNameById.get(entry.entityId) ?? entry.entityId} (${CAST_ROLE_LABELS[entry.role]}, T${entry.tiers.join('+')})`}
                  </Badge>
                ))}
              </dd>
            </div>
          )}
          {receipt &&
            (receipt.epistemicMode ||
              (receipt.withheldSecretCount ?? 0) > 0 ||
              receipt.authorizedSecretIds.length > 0) && (
              <div>
                <dt>{'인식 경계'}</dt>
                <dd className="scene-narrative-cast-chips">
                  {receipt.epistemicMode && (
                    <Badge tone="outline">{DISCLOSURE_POLICY_LABELS[receipt.epistemicMode]}</Badge>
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
          {workDirection && (
            <div data-testid="scene-work-direction">
              <dt>{'작품 설정'}</dt>
              <dd className="scene-work-direction-chips">
                {workDirectionItems.length > 0 ? (
                  workDirectionItems.map((item) => (
                    <Badge key={item.key} tone="outline">
                      {item.text}
                    </Badge>
                  ))
                ) : (
                  <Badge tone="outline">{'기본 설정'}</Badge>
                )}
              </dd>
            </div>
          )}
        </dl>
      )}

      {source && (
        <details
          className="scene-visibility-disclosure"
          open={currentMode !== 'verbatim'}
          data-testid="scene-visibility-control"
        >
          <summary>
            <span>{'이 장면의 공개 범위'}</span>
            {currentMode !== 'verbatim' && (
              <Badge tone={overrideStale ? 'warning' : 'info'}>
                {currentMode === 'omitted' ? '범위에서 제외' : '대체문 사용'}
              </Badge>
            )}
          </summary>
          <div className="scene-visibility-body">
            {frameError && (
              <NoticeBanner
                tone="error"
                actions={
                  onRetryFrame && (
                    <button type="button" className="secondary" onClick={onRetryFrame}>
                      {'다시 시도'}
                    </button>
                  )
                }
              >
                {frameError}
              </NoticeBanner>
            )}
            {!frameLoaded && !frameError && (
              <p className="muted">{'장면 공개 설정을 불러오는 중이에요…'}</p>
            )}
            {overrideStale && (
              <NoticeBanner tone="info">
                {
                  '장면 원문이 수정돼 안전하게 제외 처리 중이에요. 대체문을 확인해 다시 저장해 주세요.'
                }
              </NoticeBanner>
            )}
            {error && <NoticeBanner tone="error">{error}</NoticeBanner>}
            <TransientNotice content={notice} />
            <SegmentedControl
              label="이 장면의 공개 범위"
              size="compact"
              fullWidth
              value={mode}
              disabled={controlsDisabled}
              options={[
                { value: 'verbatim', label: '원문 사용' },
                { value: 'restricted', label: '대체문 사용' },
                { value: 'omitted', label: '범위에서 제외' },
              ]}
              onChange={(nextMode: SceneOverrideMode) => {
                setMode(nextMode);
                if (nextMode === 'verbatim' || nextMode === 'omitted') {
                  void saveSceneOverride(nextMode);
                } else {
                  setDraftDirty(true);
                }
              }}
            />
            {mode === 'restricted' && (
              <div className="scene-visibility-restricted">
                <textarea
                  rows={3}
                  aria-label="이 장면의 공개 대체문"
                  placeholder="다른 시점이나 이후 장면에 전달해도 되는 안전한 요약 문구를 적어 주세요."
                  value={visibleText}
                  disabled={controlsDisabled}
                  onChange={(event) => {
                    setVisibleText(event.target.value);
                    setDraftDirty(true);
                  }}
                />
                <div className="scene-visibility-actions">
                  <button
                    type="button"
                    className="secondary"
                    disabled={controlsDisabled || !visibleText.trim()}
                    onClick={() => void saveSceneOverride('restricted', visibleText)}
                  >
                    {'대체문 저장'}
                  </button>
                </div>
              </div>
            )}
          </div>
        </details>
      )}
    </section>
  );
}
