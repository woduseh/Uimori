import { narrativeEndpoints, promptEndpoints } from '#contracts';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useMemo, useState } from 'react';
import {
  EPISTEMIC_HOLDER_STATES,
  type EpistemicHolderState,
} from '../../../core/narrative-entities.js';
import type {
  ChatNarrativeDefaults,
  NarrativeLedgerEvent,
  ReplayedEpistemicHolderState,
  ReplayedFact,
  ReplayedNarrativeState,
  ReplayedThread,
} from '../../../core/narrative-ledger.js';
import type { ModelWorkspace } from '../../../core/product.js';
import { ApiError, callEndpoint } from '../../lib/api.js';
import { toUiMessage } from '../../lib/api-errors.js';
import { queryKeys } from '../../lib/query-client.js';
import { Badge } from '../../ui/Badge.js';
import { Switch } from '../../ui/BooleanControls.js';
import { EmptyState } from '../../ui/EmptyState.js';
import { LoadingState } from '../../ui/LoadingState.js';
import { NoticeBanner } from '../../ui/NoticeBanner.js';
import { TransientNotice } from '../../ui/TransientNotice.js';
import { AddIcon, HelperIcon, MapPinIcon } from '../../ui/ui-icons.js';
import { NarrativeEyesPanel } from './NarrativeEyesPanel.js';
import { NarrativeStateAddForm } from './NarrativeStateAddForm.js';
import {
  FACT_TYPE_LABELS,
  HOLDER_STATE_LABELS,
  VISIBILITY_KIND_LABELS,
  formatLedgerEventOpLabel,
} from './narrative-labels.js';
import './narrative-state-tab.css';

export function NarrativeStateTab({
  chatId,
  botId,
  headRevision,
  state,
  headWriteback,
  loading,
  error,
  onRetry,
}: {
  chatId: string;
  botId?: string;
  headRevision: string | null;
  state: ReplayedNarrativeState | null;
  headWriteback?: {
    sourceId: string;
    eventCount: number;
    controlsUpdated: boolean;
    stateUpdated: boolean;
    appliedAt: string;
    undoneAt: string | null;
  } | null;
  loading: boolean;
  error: string | null;
  onRetry: () => void;
}) {
  const queryClient = useQueryClient();
  const graphQuery = useQuery({
    queryKey: queryKeys.narrativeGraph(botId ?? ''),
    queryFn: ({ signal }) => callEndpoint(narrativeEndpoints.readGraph, { id: botId! }, signal),
    enabled: Boolean(botId),
  });
  const entities = useMemo(
    () => (graphQuery.data?.entities ?? []).filter((e) => !e.archived),
    [graphQuery.data]
  );
  const epistemics = graphQuery.data?.epistemics ?? [];
  const locations = useMemo(() => entities.filter((e) => e.kind === 'location'), [entities]);
  const entityNameById = useMemo(
    () => new Map((graphQuery.data?.entities ?? []).map((e) => [e.id, e.name])),
    [graphQuery.data]
  );
  const epistemicTitleById = useMemo(
    () => new Map(epistemics.map((e) => [e.id, e.title])),
    [epistemics]
  );

  const [adding, setAdding] = useState(false);

  const [showBaselineEpistemics, setShowBaselineEpistemics] = useState(false);
  const [eyesOpen, setEyesOpen] = useState(false);
  const [editingFactId, setEditingFactId] = useState<string | null>(null);
  const [editingFactText, setEditingFactText] = useState('');
  const [editingEpKey, setEditingEpKey] = useState<string | null>(null);
  const [editingEpOriginalState, setEditingEpOriginalState] =
    useState<EpistemicHolderState>('knows');
  const [editingEpState, setEditingEpState] = useState<EpistemicHolderState>('knows');
  const [editingEpPerceived, setEditingEpPerceived] = useState('');
  const [editingEpPerceivedTouched, setEditingEpPerceivedTouched] = useState(false);
  const [resolvingThreadId, setResolvingThreadId] = useState<string | null>(null);
  const [resolutionText, setResolutionText] = useState('');

  const [busy, setBusy] = useState(false);
  const [extracting, setExtracting] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const frameQuery = useQuery({
    queryKey: queryKeys.narrativeFrame(chatId),
    queryFn: ({ signal }) => callEndpoint(narrativeEndpoints.readTurnFrame, { chatId }, signal),
    enabled: Boolean(chatId),
  });
  const modelWorkspaceQuery = useQuery({
    queryKey: queryKeys.modelWorkspace,
    queryFn: ({ signal }) =>
      callEndpoint(
        promptEndpoints.readModelWorkspace,
        undefined,
        signal
      ) as Promise<ModelWorkspace>,
  });
  const hasContextModel = Boolean(modelWorkspaceQuery.data?.contextModel?.id);
  const autoExtractEnabled = Boolean(frameQuery.data?.defaults.autoExtract);
  const activeTimeAnchor =
    frameQuery.data?.directionActiveForHead && frameQuery.data.direction?.timeAnchor
      ? frameQuery.data.direction.timeAnchor
      : null;

  async function toggleAutoExtract(nextEnabled: boolean) {
    if (busy || extracting) return;
    setBusy(true);
    setActionError(null);
    try {
      const saveOnce = async (
        baseDefaults: ChatNarrativeDefaults,
        expectedFrameRevision?: number
      ) =>
        callEndpoint(narrativeEndpoints.updateTurnFrame, {
          chatId,
          defaults: {
            ...baseDefaults,
            autoExtract: nextEnabled,
          },
          ...(expectedFrameRevision !== undefined ? { expectedFrameRevision } : {}),
        });
      try {
        await saveOnce(frameQuery.data?.defaults ?? {}, frameQuery.data?.revision);
      } catch (caught) {
        if (caught instanceof ApiError && caught.code === 'REVISION_CONFLICT') {
          const latest = await callEndpoint(narrativeEndpoints.readTurnFrame, { chatId });
          await saveOnce(latest.defaults, latest.revision);
        } else {
          throw caught;
        }
      }
      await queryClient.invalidateQueries({ queryKey: queryKeys.narrativeFrame(chatId) });
      setNotice(nextEnabled ? '서사 상태 자동 감지를 켰어요.' : '서사 상태 자동 감지를 껐어요.');
    } catch (caught) {
      setActionError(toUiMessage(caught, '자동 감지 설정을 저장하지 못했어요.'));
    } finally {
      setBusy(false);
    }
  }

  async function extractCurrentScene() {
    if (busy || extracting || !headRevision) return;
    setExtracting(true);
    setActionError(null);
    try {
      const result = await callEndpoint(narrativeEndpoints.extractLedgerEvents, {
        chatId,
        sourceId: headRevision,
      });
      await refreshLedger();
      if (result.events.length > 0) {
        setNotice(`이번 장면에서 서사 제안 ${result.events.length}건을 추출했어요.`);
      } else if (result.status === 'skipped-flashback') {
        setNotice('회상 장면에서는 서사 제안을 추출하지 않아요.');
      } else if (result.status === 'skipped-opening') {
        setNotice('첫 메시지에서는 서사 제안을 추출하지 않아요.');
      } else if (result.status === 'skipped-omitted') {
        setNotice('비공개로 제외된 장면에서는 서사 제안을 추출하지 않아요.');
      } else {
        setNotice('이번 장면에서 새로 기록할 변화가 없어요.');
      }
    } catch (caught) {
      setActionError(toUiMessage(caught, '장면에서 서사 제안을 추출하지 못했어요.'));
    } finally {
      setExtracting(false);
    }
  }

  async function refreshLedger() {
    await queryClient.invalidateQueries({ queryKey: queryKeys.narrativeLedgerPrefix(chatId) });
    await queryClient.invalidateQueries({
      queryKey: queryKeys.narrativeSourceEventsPrefix(chatId),
    });
    void queryClient.invalidateQueries({ queryKey: queryKeys.narrativeEyesPrefix(chatId) });
    void queryClient.invalidateQueries({ queryKey: queryKeys.requestPreviewPrefix });
  }

  async function handleUndoWriteback() {
    if (busy || !headWriteback || headWriteback.undoneAt) return;
    setBusy(true);
    setActionError(null);
    try {
      const result = await callEndpoint(narrativeEndpoints.undoWriterWriteback, {
        chatId,
        sourceId: headWriteback.sourceId,
      });
      await refreshLedger();
      void queryClient.invalidateQueries({ queryKey: queryKeys.workControls(chatId) });
      setNotice(
        result.undone
          ? '이번 장면의 서사 상태 자동 반영을 되돌렸어요.'
          : '되돌릴 자동 반영 내역이 없어요.'
      );
    } catch (caught) {
      setActionError(toUiMessage(caught, '자동 반영을 되돌리지 못했어요.'));
    } finally {
      setBusy(false);
    }
  }

  async function supersedeFact(fact: ReplayedFact) {
    if (busy || !editingFactText.trim()) return;
    setBusy(true);
    setActionError(null);
    try {
      await callEndpoint(narrativeEndpoints.appendLedgerEvent, {
        chatId,
        sourceId: headRevision,
        kind: 'fact',
        op: 'supersede',
        claimId: fact.claimId,
        supersedesEventId: fact.eventId,
        status: 'confirmed',
        payload: {
          kind: 'fact',
          factType: fact.factType,
          ...(fact.subjectEntityId ? { subjectEntityId: fact.subjectEntityId } : {}),
          ...(fact.entityIds.length ? { entityIds: fact.entityIds } : {}),
          ...(fact.locationId ? { locationId: fact.locationId } : {}),
          textMd: editingFactText.trim(),
          visibility: fact.visibility,
        },
      });
      setEditingFactId(null);
      await refreshLedger();
      setNotice('사건을 수정했어요.');
    } catch (caught) {
      setActionError(toUiMessage(caught, '사건을 수정하지 못했어요.'));
    } finally {
      setBusy(false);
    }
  }

  async function retractFact(fact: ReplayedFact) {
    if (busy) return;
    setBusy(true);
    setActionError(null);
    try {
      await callEndpoint(narrativeEndpoints.appendLedgerEvent, {
        chatId,
        sourceId: headRevision,
        kind: 'fact',
        op: 'retract',
        claimId: fact.claimId,
        supersedesEventId: fact.eventId,
        status: 'confirmed',
        payload: {
          kind: 'fact',
          factType: fact.factType,
          textMd: fact.textMd,
        },
      });
      await refreshLedger();
      setNotice('사건을 철회했어요.');
    } catch (caught) {
      setActionError(toUiMessage(caught, '사건을 철회하지 못했어요.'));
    } finally {
      setBusy(false);
    }
  }

  async function updateEpistemicHolder(holder: ReplayedEpistemicHolderState) {
    if (busy) return;
    setBusy(true);
    setActionError(null);
    try {
      await callEndpoint(narrativeEndpoints.appendLedgerEvent, {
        chatId,
        sourceId: headRevision,
        kind: 'epistemic',
        op: holder.claimId ? 'supersede' : 'assert',
        ...(holder.claimId ? { claimId: holder.claimId } : {}),
        ...(holder.eventId ? { supersedesEventId: holder.eventId } : {}),
        status: 'confirmed',
        payload: {
          kind: 'epistemic',
          epistemicId: holder.epistemicId,
          holderEntityId: holder.holderEntityId,
          state: editingEpState,
          perceivedMd: editingEpPerceived.trim(),
        },
      });
      setEditingEpKey(null);
      await refreshLedger();
      setNotice('인식 상태를 변경했어요.');
    } catch (caught) {
      setActionError(toUiMessage(caught, '인식 상태를 변경하지 못했어요.'));
    } finally {
      setBusy(false);
    }
  }

  async function retractEpistemicHolder(holder: ReplayedEpistemicHolderState) {
    if (busy || !holder.claimId) return;
    setBusy(true);
    setActionError(null);
    try {
      await callEndpoint(narrativeEndpoints.appendLedgerEvent, {
        chatId,
        sourceId: headRevision,
        kind: 'epistemic',
        op: 'retract',
        claimId: holder.claimId,
        supersedesEventId: holder.eventId,
        status: 'confirmed',
        payload: {
          kind: 'epistemic',
          epistemicId: holder.epistemicId,
          holderEntityId: holder.holderEntityId,
          state: holder.state,
        },
      });
      await refreshLedger();
      setNotice('인식 변화를 철회했어요.');
    } catch (caught) {
      setActionError(toUiMessage(caught, '인식 변화를 철회하지 못했어요.'));
    } finally {
      setBusy(false);
    }
  }

  async function resolveThread(thread: ReplayedThread) {
    if (busy) return;
    setBusy(true);
    setActionError(null);
    try {
      await callEndpoint(narrativeEndpoints.appendLedgerEvent, {
        chatId,
        sourceId: headRevision,
        kind: 'thread',
        op: 'resolve',
        claimId: thread.claimId,
        supersedesEventId: thread.eventId,
        status: 'confirmed',
        payload: {
          kind: 'thread',
          title: thread.title,
          summaryMd: thread.summaryMd,
          ...(thread.entityIds.length ? { entityIds: thread.entityIds } : {}),
          ...(resolutionText.trim() ? { resolutionMd: resolutionText.trim() } : {}),
          visibility: thread.visibility,
        },
      });
      setResolvingThreadId(null);
      setResolutionText('');
      await refreshLedger();
      setNotice('떡밥을 해결했어요.');
    } catch (caught) {
      setActionError(toUiMessage(caught, '떡밥을 해결하지 못했어요.'));
    } finally {
      setBusy(false);
    }
  }

  async function retractThread(thread: ReplayedThread) {
    if (busy) return;
    setBusy(true);
    setActionError(null);
    try {
      await callEndpoint(narrativeEndpoints.appendLedgerEvent, {
        chatId,
        sourceId: headRevision,
        kind: 'thread',
        op: 'retract',
        claimId: thread.claimId,
        supersedesEventId: thread.eventId,
        status: 'confirmed',
        payload: {
          kind: 'thread',
          title: thread.title,
          summaryMd: thread.summaryMd,
        },
      });
      await refreshLedger();
      setNotice('떡밥을 철회했어요.');
    } catch (caught) {
      setActionError(toUiMessage(caught, '떡밥을 철회하지 못했어요.'));
    } finally {
      setBusy(false);
    }
  }

  const staleEventIdSet = useMemo(
    () => new Set(state?.staleAuthorEventIds ?? []),
    [state?.staleAuthorEventIds]
  );

  async function confirmProposed(event: NarrativeLedgerEvent, forceConfirmStale = false) {
    if (busy) return;
    setBusy(true);
    setActionError(null);
    try {
      await callEndpoint(narrativeEndpoints.updateLedgerEvent, {
        chatId,
        eventId: event.id,
        status: 'confirmed',
        ...(forceConfirmStale ? { forceConfirmStale: true } : {}),
      });
      await refreshLedger();
      setNotice('제안된 기록을 확정했어요.');
    } catch (caught) {
      if (caught instanceof ApiError && caught.code === 'NARRATIVE_LEDGER_PROPOSAL_STALE') {
        await refreshLedger();
      }
      setActionError(toUiMessage(caught, '제안된 기록을 확정하지 못했어요.'));
    } finally {
      setBusy(false);
    }
  }

  async function deleteProposed(event: NarrativeLedgerEvent) {
    if (busy) return;
    setBusy(true);
    setActionError(null);
    try {
      await callEndpoint(narrativeEndpoints.deleteLedgerEvent, {
        chatId,
        eventId: event.id,
        onlyIfProposed: true,
      });
      await refreshLedger();
      setNotice('제안된 기록을 삭제했어요.');
    } catch (caught) {
      if (
        caught instanceof ApiError &&
        (caught.code === 'REVISION_CONFLICT' || caught.code === 'NARRATIVE_LEDGER_EVENT_NOT_FOUND')
      ) {
        await refreshLedger();
      }
      setActionError(toUiMessage(caught, '제안된 기록을 삭제하지 못했어요.'));
    } finally {
      setBusy(false);
    }
  }

  if (loading && !state) {
    return <LoadingState presentation="inline" loading label="서사 상태를 불러오는 중이에요…" />;
  }
  if (error && !state) {
    return <LoadingState presentation="inline" loading={false} error={error} onRetry={onRetry} />;
  }

  const allEpistemicHolders: ReplayedEpistemicHolderState[] = state
    ? Object.values(state.epistemicStates).flatMap((byHolder) => Object.values(byHolder))
    : [];
  const changedEpistemics = allEpistemicHolders.filter((h) => h.eventId !== null);
  const shownEpistemics = showBaselineEpistemics ? allEpistemicHolders : changedEpistemics;
  const locationName = state?.currentLocationId
    ? entityNameById.get(state.currentLocationId)
    : undefined;

  const isEmpty =
    !state ||
    (state.facts.length === 0 &&
      changedEpistemics.length === 0 &&
      state.openThreads.length === 0 &&
      state.resolvedThreads.length === 0 &&
      state.proposedEvents.length === 0);

  return (
    <div className="narrative-state-tab" data-testid="narrative-state-tab">
      <div className="narrative-state-toolbar">
        {locationName ? (
          <span className="narrative-location-pill">
            <MapPinIcon size={14} aria-hidden="true" />
            <span>{locationName}</span>
          </span>
        ) : (
          <span className="muted">{'현재 분기 기준 서사 상태'}</span>
        )}
        <button
          type="button"
          className="secondary"
          data-testid="narrative-add-trigger"
          aria-expanded={adding}
          disabled={busy}
          onClick={() => {
            setAdding((v) => !v);
            setActionError(null);
          }}
        >
          <AddIcon size={14} aria-hidden="true" />
          {'기록'}
        </button>
      </div>

      <div className="narrative-extract-bar" data-testid="narrative-extract-bar">
        <div className="narrative-extract-toggle-group">
          <label
            className="narrative-auto-extract-toggle"
            title="설정 → 역할별 모델의 컨텍스트 요약 모델을 사용해 새 장면 이후 서사 변화 제안을 백그라운드에서 감지해요."
          >
            <span>{'자동 감지'}</span>
            <Switch
              data-testid="narrative-auto-extract-switch"
              checked={autoExtractEnabled}
              disabled={busy || extracting || frameQuery.isPending}
              onChange={(event) => void toggleAutoExtract(event.target.checked)}
            />
          </label>
          <p className="narrative-extract-caption">
            {hasContextModel
              ? '컨텍스트 요약 모델로 다음 턴 또는 유휴 시점에 제안을 감지해요.'
              : '컨텍스트 요약 모델이 필요해요 (설정 → 역할별 모델).'}
          </p>
        </div>
        <button
          type="button"
          className="secondary"
          data-testid="narrative-extract-button"
          disabled={busy || extracting || !headRevision}
          onClick={() => void extractCurrentScene()}
        >
          <HelperIcon size={14} aria-hidden="true" />
          {extracting ? '제안 추출 중…' : '이번 장면에서 제안 추출'}
        </button>
      </div>

      {actionError && <NoticeBanner tone="error">{actionError}</NoticeBanner>}
      <TransientNotice content={notice} />
      {headWriteback && !headWriteback.undoneAt && (
        <NoticeBanner
          tone="info"
          label="자동 반영됨"
          actions={
            <button
              type="button"
              className="secondary"
              data-testid="writer-writeback-undo"
              disabled={busy}
              onClick={() => void handleUndoWriteback()}
            >
              {'자동 반영 되돌리기'}
            </button>
          }
        >
          <span data-testid="writer-writeback-banner">
            {headWriteback.eventCount > 0
              ? `이번 장면에서 서사 상태 ${headWriteback.eventCount}건이 자동 반영되었어요.`
              : '이번 장면에서 작품 상태가 자동 반영되었어요.'}
          </span>
        </NoticeBanner>
      )}

      {adding && (
        <NarrativeStateAddForm
          chatId={chatId}
          headRevision={headRevision}
          entities={entities}
          locations={locations}
          epistemics={epistemics}
          busy={busy}
          onBusyChange={setBusy}
          onError={setActionError}
          onCancel={() => setAdding(false)}
          onSaved={async (msg) => {
            setAdding(false);
            await refreshLedger();
            setNotice(msg);
          }}
        />
      )}

      {isEmpty && !adding ? (
        <EmptyState
          title="기록된 서사 상태가 없어요"
          actions={
            <button type="button" className="secondary" onClick={() => setAdding(true)}>
              <AddIcon size={16} aria-hidden="true" />
              {'첫 기록 추가'}
            </button>
          }
        >
          {'확정된 사건, 인물의 인식 변화, 열린 떡밥을 기록하면 분기를 바꿔도 자동으로 따라와요.'}
        </EmptyState>
      ) : (
        state && (
          <>
            {state.proposedEvents.length > 0 && (
              <section className="narrative-section-block" aria-label="제안된 기록">
                <div className="narrative-section-head">
                  <h3>{`제안된 기록 (${state.proposedEvents.length})`}</h3>
                </div>
                {state.proposedEvents.map((ev) => {
                  const isStale = staleEventIdSet.has(ev.id);
                  return (
                    <article
                      key={ev.id}
                      className="narrative-ledger-card"
                      data-testid="ledger-proposed-item"
                      data-stale={isStale ? 'true' : undefined}
                    >
                      <div className="narrative-ledger-card-head">
                        <Badge tone="outline">{formatLedgerEventOpLabel(ev)}</Badge>
                        <Badge tone="info">
                          {ev.origin === 'extracted' ? '자동 감지' : '제안'}
                        </Badge>
                        {isStale && <Badge tone="warning">{'원문 수정됨'}</Badge>}
                      </div>
                      <p className="narrative-ledger-card-text">
                        {ev.payload.kind === 'fact'
                          ? ev.payload.textMd
                          : ev.payload.kind === 'thread'
                            ? `${ev.payload.title}: ${ev.payload.summaryMd}`
                            : `${epistemicTitleById.get(ev.payload.epistemicId) ?? ev.payload.epistemicId} (${entityNameById.get(ev.payload.holderEntityId) ?? ev.payload.holderEntityId}: ${HOLDER_STATE_LABELS[ev.payload.state]})`}
                      </p>
                      {ev.payload.evidenceQuote && (
                        <p className="narrative-ledger-card-quote">
                          {`“${ev.payload.evidenceQuote}”`}
                        </p>
                      )}
                      {isStale && (
                        <p className="narrative-ledger-card-meta">
                          {
                            '제안 이후 장면 본문이 수정되었어요. 원문을 확인한 뒤 확정하거나 삭제해 주세요.'
                          }
                        </p>
                      )}
                      <div className="narrative-ledger-card-actions">
                        <button
                          type="button"
                          className="primary"
                          disabled={busy}
                          onClick={() => void confirmProposed(ev, isStale)}
                        >
                          {isStale ? '원문 확인 후 확정' : '확정'}
                        </button>
                        <button
                          type="button"
                          className="ghost"
                          disabled={busy}
                          onClick={() => void deleteProposed(ev)}
                        >
                          {'삭제'}
                        </button>
                      </div>
                    </article>
                  );
                })}
              </section>
            )}

            <section className="narrative-section-block" aria-label="확정 사건">
              <div className="narrative-section-head">
                <h3>{`확정 사건 (${state.facts.length})`}</h3>
              </div>
              {state.facts.length === 0 ? (
                <p className="narrative-ledger-card-meta">{'기록된 확정 사건이 없어요.'}</p>
              ) : (
                state.facts.map((fact) => (
                  <article
                    key={fact.claimId}
                    className="narrative-ledger-card"
                    data-testid="ledger-fact-item"
                  >
                    <div className="narrative-ledger-card-head">
                      <Badge tone="outline">{FACT_TYPE_LABELS[fact.factType]}</Badge>
                      {fact.subjectEntityId && (
                        <Badge tone="neutral">
                          {entityNameById.get(fact.subjectEntityId) ?? fact.subjectEntityId}
                        </Badge>
                      )}
                      {fact.visibility && fact.visibility.kind !== 'public' && (
                        <Badge tone="info">{VISIBILITY_KIND_LABELS[fact.visibility.kind]}</Badge>
                      )}
                      {fact.sourceEditedAfterEvent && (
                        <Badge tone="warning">{'원문 수정 확인 필요'}</Badge>
                      )}
                      {fact.origin === 'reanchored' && <Badge tone="info">{'이관됨'}</Badge>}
                      {fact.origin === 'handover' && <Badge tone="outline">{'인계'}</Badge>}
                      {fact.origin === 'extracted' && <Badge tone="info">{'자동 감지'}</Badge>}
                      {fact.origin === 'writer' && <Badge tone="accent">{'집필 반영'}</Badge>}
                    </div>
                    <p className="narrative-ledger-card-text">{fact.textMd}</p>
                    {editingFactId === fact.claimId ? (
                      <div className="narrative-inline-edit">
                        <textarea
                          rows={2}
                          value={editingFactText}
                          onChange={(event) => setEditingFactText(event.target.value)}
                        />
                        <div className="narrative-ledger-card-actions">
                          <button
                            type="button"
                            className="primary"
                            disabled={busy || !editingFactText.trim()}
                            onClick={() => void supersedeFact(fact)}
                          >
                            {'저장'}
                          </button>
                          <button
                            type="button"
                            className="secondary"
                            disabled={busy}
                            onClick={() => setEditingFactId(null)}
                          >
                            {'취소'}
                          </button>
                        </div>
                      </div>
                    ) : (
                      <div className="narrative-ledger-card-actions">
                        <button
                          type="button"
                          className="secondary"
                          disabled={busy}
                          onClick={() => {
                            setEditingFactId(fact.claimId);
                            setEditingFactText(fact.textMd);
                          }}
                        >
                          {'수정'}
                        </button>
                        <button
                          type="button"
                          className="ghost"
                          disabled={busy}
                          onClick={() => void retractFact(fact)}
                        >
                          {'철회'}
                        </button>
                      </div>
                    )}
                  </article>
                ))
              )}
            </section>

            {(allEpistemicHolders.length > 0 || epistemics.length > 0) && (
              <section className="narrative-section-block" aria-label="인식과 비밀">
                <div className="narrative-section-head">
                  <h3>{`인식과 비밀 (${changedEpistemics.length})`}</h3>
                  {allEpistemicHolders.length > changedEpistemics.length && (
                    <label className="narrative-baseline-toggle">
                      <span>{'작품 기본 인식도 보기'}</span>
                      <Switch
                        checked={showBaselineEpistemics}
                        onChange={(event) => setShowBaselineEpistemics(event.target.checked)}
                      />
                    </label>
                  )}
                </div>
                {shownEpistemics.length === 0 ? (
                  <p className="narrative-ledger-card-meta">
                    {'이 채팅에서 바뀐 인물 인식이 아직 없어요.'}
                  </p>
                ) : (
                  shownEpistemics.map((holder) => {
                    const key = `${holder.epistemicId}:${holder.holderEntityId}`;
                    return (
                      <article
                        key={key}
                        className="narrative-ledger-card"
                        data-testid="ledger-epistemic-item"
                      >
                        <div className="narrative-ledger-card-head">
                          <strong>
                            {epistemicTitleById.get(holder.epistemicId) ?? holder.epistemicId}
                          </strong>
                          <Badge tone="neutral">
                            {entityNameById.get(holder.holderEntityId) ?? holder.holderEntityId}
                          </Badge>
                          <Badge tone={holder.state === 'knows' ? 'accent' : 'outline'}>
                            {HOLDER_STATE_LABELS[holder.state]}
                          </Badge>
                          {holder.sourceEditedAfterEvent && (
                            <Badge tone="warning">{'원문 수정 확인 필요'}</Badge>
                          )}
                        </div>
                        {holder.perceivedMd && (
                          <p className="narrative-ledger-card-text">{holder.perceivedMd}</p>
                        )}
                        {editingEpKey === key ? (
                          <div className="narrative-inline-edit">
                            <select
                              value={editingEpState}
                              onChange={(event) => {
                                const nextState = event.target.value as EpistemicHolderState;
                                setEditingEpState(nextState);
                                if (!editingEpPerceivedTouched) {
                                  setEditingEpPerceived(
                                    nextState === editingEpOriginalState
                                      ? (holder.perceivedMd ?? '')
                                      : ''
                                  );
                                }
                              }}
                            >
                              {EPISTEMIC_HOLDER_STATES.map((st) => (
                                <option key={st} value={st}>
                                  {HOLDER_STATE_LABELS[st]}
                                </option>
                              ))}
                            </select>
                            <textarea
                              rows={2}
                              placeholder="인식 내용 (선택)"
                              value={editingEpPerceived}
                              onChange={(event) => {
                                setEditingEpPerceived(event.target.value);
                                setEditingEpPerceivedTouched(true);
                              }}
                            />
                            <div className="narrative-ledger-card-actions">
                              <button
                                type="button"
                                className="primary"
                                disabled={busy}
                                onClick={() => void updateEpistemicHolder(holder)}
                              >
                                {'저장'}
                              </button>
                              <button
                                type="button"
                                className="secondary"
                                disabled={busy}
                                onClick={() => setEditingEpKey(null)}
                              >
                                {'취소'}
                              </button>
                            </div>
                          </div>
                        ) : (
                          <div className="narrative-ledger-card-actions">
                            <button
                              type="button"
                              className="secondary"
                              disabled={busy}
                              onClick={() => {
                                setEditingEpKey(key);
                                setEditingEpOriginalState(holder.state);
                                setEditingEpState(holder.state);
                                setEditingEpPerceived(holder.perceivedMd ?? '');
                                setEditingEpPerceivedTouched(false);
                              }}
                            >
                              {'변경'}
                            </button>
                            {holder.claimId !== null && (
                              <button
                                type="button"
                                className="ghost"
                                disabled={busy}
                                onClick={() => void retractEpistemicHolder(holder)}
                              >
                                {'철회'}
                              </button>
                            )}
                          </div>
                        )}
                      </article>
                    );
                  })
                )}
              </section>
            )}

            <section className="narrative-section-block" aria-label="열린 떡밥">
              <div className="narrative-section-head">
                <h3>{`열린 떡밥 (${state.openThreads.length})`}</h3>
              </div>
              {state.openThreads.length === 0 ? (
                <p className="narrative-ledger-card-meta">{'열려 있는 떡밥이 없어요.'}</p>
              ) : (
                state.openThreads.map((thread) => (
                  <article
                    key={thread.claimId}
                    className="narrative-ledger-card"
                    data-testid="ledger-thread-item"
                  >
                    <div className="narrative-ledger-card-head">
                      <strong>{thread.title}</strong>
                      {thread.visibility && thread.visibility.kind !== 'public' && (
                        <Badge tone="info">{VISIBILITY_KIND_LABELS[thread.visibility.kind]}</Badge>
                      )}
                      {thread.sourceEditedAfterEvent && (
                        <Badge tone="warning">{'원문 수정 확인 필요'}</Badge>
                      )}
                      {thread.origin === 'reanchored' && <Badge tone="info">{'이관됨'}</Badge>}
                      {thread.origin === 'extracted' && <Badge tone="info">{'자동 감지'}</Badge>}
                      {thread.origin === 'writer' && <Badge tone="accent">{'집필 반영'}</Badge>}
                    </div>
                    <p className="narrative-ledger-card-text">{thread.summaryMd}</p>
                    {resolvingThreadId === thread.claimId ? (
                      <div className="narrative-inline-edit">
                        <input
                          type="text"
                          placeholder="해결 메모 (선택)"
                          value={resolutionText}
                          onChange={(event) => setResolutionText(event.target.value)}
                        />
                        <div className="narrative-ledger-card-actions">
                          <button
                            type="button"
                            className="primary"
                            disabled={busy}
                            onClick={() => void resolveThread(thread)}
                          >
                            {'확인'}
                          </button>
                          <button
                            type="button"
                            className="secondary"
                            disabled={busy}
                            onClick={() => setResolvingThreadId(null)}
                          >
                            {'취소'}
                          </button>
                        </div>
                      </div>
                    ) : (
                      <div className="narrative-ledger-card-actions">
                        <button
                          type="button"
                          className="secondary"
                          disabled={busy}
                          onClick={() => {
                            setResolvingThreadId(thread.claimId);
                            setResolutionText('');
                          }}
                        >
                          {'해결'}
                        </button>
                        <button
                          type="button"
                          className="ghost"
                          disabled={busy}
                          onClick={() => void retractThread(thread)}
                        >
                          {'철회'}
                        </button>
                      </div>
                    )}
                  </article>
                ))
              )}

              {state.resolvedThreads.length > 0 && (
                <details className="narrative-resolved-group">
                  <summary>{`해결된 떡밥 (${state.resolvedThreads.length})`}</summary>
                  <div className="narrative-resolved-list">
                    {state.resolvedThreads.map((thread) => (
                      <article
                        key={thread.claimId}
                        className="narrative-ledger-card"
                        data-testid="ledger-resolved-thread-item"
                      >
                        <div className="narrative-ledger-card-head">
                          <strong>{thread.title}</strong>
                          <Badge tone="success">{'해결됨'}</Badge>
                        </div>
                        <p className="narrative-ledger-card-text">{thread.summaryMd}</p>
                        {thread.resolutionMd && (
                          <p className="narrative-ledger-card-meta">
                            {`해결 메모: ${thread.resolutionMd}`}
                          </p>
                        )}
                        <div className="narrative-ledger-card-actions">
                          <button
                            type="button"
                            className="ghost"
                            disabled={busy}
                            onClick={() => void retractThread(thread)}
                          >
                            {'철회'}
                          </button>
                        </div>
                      </article>
                    ))}
                  </div>
                </details>
              )}
            </section>

            {botId && entities.some((e) => e.kind === 'character') && (
              <details
                className="narrative-eyes-disclosure"
                data-testid="directing-narrative-eyes"
                open={eyesOpen}
                onToggle={(event) => setEyesOpen(event.currentTarget.open)}
              >
                <summary>{'인물의 눈으로 보기'}</summary>
                {eyesOpen && (
                  <NarrativeEyesPanel
                    chatId={chatId}
                    botId={botId}
                    defaultEntityId={
                      frameQuery.data?.effectivePerspective?.focalEntityId ?? undefined
                    }
                    anchorSourceId={activeTimeAnchor?.sourceId}
                  />
                )}
              </details>
            )}
          </>
        )
      )}
    </div>
  );
}
