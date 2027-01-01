import { narrativeEndpoints, personalWorkspaceEndpoints } from '#contracts';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Bookmark as BookmarkIcon } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import {
  EPISTEMIC_HOLDER_STATES,
  type EpistemicHolderState,
} from '../../../core/narrative-entities.js';
import type {
  ReplayedEpistemicHolderState,
  ReplayedFact,
  ReplayedNarrativeState,
  ReplayedThread,
} from '../../../core/narrative-ledger.js';
import type { ReaderTarget } from '../../../core/reader-target.js';
import type { ReaderNavigationItem } from '../../../core/types.js';
import { callEndpoint } from '../../lib/api.js';
import { toUiMessage } from '../../lib/api-errors.js';
import { formatNumber } from '../../lib/format.js';
import { queryKeys } from '../../lib/query-client.js';
import { Badge } from '../../ui/Badge.js';
import { Switch } from '../../ui/BooleanControls.js';
import { EmptyState } from '../../ui/EmptyState.js';
import { InlineMarkdown } from '../../ui/InlineMarkdown.js';
import { LoadingState } from '../../ui/LoadingState.js';
import { NoticeBanner } from '../../ui/NoticeBanner.js';
import { TransientNotice } from '../../ui/TransientNotice.js';
import { AddIcon, MapPinIcon } from '../../ui/ui-icons.js';
import { NarrativeEyesPanel } from './NarrativeEyesPanel.js';
import { activeFlashback, flashbackPoint } from './flashback.js';
import { NarrativeStateAddForm } from './NarrativeStateAddForm.js';
import {
  FACT_TYPE_LABELS,
  HOLDER_STATE_LABELS,
  VISIBILITY_KIND_LABELS,
} from './narrative-labels.js';
import './narrative-state-tab.css';

export type NarrativeDraftScope = {
  headRevision: string | null;
  state: ReplayedNarrativeState;
};

export type NarrativeDraftState = {
  dirty: boolean;
  existingScope: NarrativeDraftScope | null;
};

export function NarrativeStateTab({
  chatId,
  botId,
  headRevision,
  navigation,
  state,
  headWriteback,
  loading,
  error,
  onRetry,
  onOpenSceneTarget,
  onDraftChange,
  stale,
}: {
  chatId: string;
  botId?: string;
  headRevision: string | null;
  navigation: readonly ReaderNavigationItem[];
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
  onOpenSceneTarget?: (target: ReaderTarget) => void;
  onDraftChange: (draft: NarrativeDraftState) => void;
  stale: boolean;
}) {
  const queryClient = useQueryClient();
  const sceneCount = navigation.at(-1)?.number ?? 0;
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
  const [addFormDirty, setAddFormDirty] = useState(false);

  const [showBaselineEpistemics, setShowBaselineEpistemics] = useState(false);
  const [eyesOpen, setEyesOpen] = useState(false);
  const [editingFactId, setEditingFactId] = useState<string | null>(null);
  const [editingFactOriginalText, setEditingFactOriginalText] = useState('');
  const [editingFactText, setEditingFactText] = useState('');
  const [editingEpKey, setEditingEpKey] = useState<string | null>(null);
  const [editingEpOriginalState, setEditingEpOriginalState] =
    useState<EpistemicHolderState>('knows');
  const [editingEpOriginalPerceived, setEditingEpOriginalPerceived] = useState('');
  const [editingEpState, setEditingEpState] = useState<EpistemicHolderState>('knows');
  const [editingEpPerceived, setEditingEpPerceived] = useState('');
  const [editingEpPerceivedTouched, setEditingEpPerceivedTouched] = useState(false);
  const [resolvingThreadId, setResolvingThreadId] = useState<string | null>(null);
  const [resolutionText, setResolutionText] = useState('');

  const factDirty = Boolean(editingFactId && editingFactText !== editingFactOriginalText);
  const epDirty = Boolean(
    editingEpKey &&
      (editingEpState !== editingEpOriginalState ||
        editingEpPerceived !== editingEpOriginalPerceived)
  );
  const threadDirty = Boolean(resolvingThreadId && resolutionText.trim().length > 0);
  const existingDirty = factDirty || epDirty || threadDirty;
  const anyDirty = (adding && addFormDirty) || existingDirty;

  useEffect(() => {
    onDraftChange({
      dirty: anyDirty,
      existingScope: existingDirty && state ? { headRevision, state } : null,
    });
  }, [anyDirty, existingDirty, headRevision, state, onDraftChange]);
  useEffect(() => () => onDraftChange({ dirty: false, existingScope: null }), [onDraftChange]);

  const [saving, setSaving] = useState(false);
  const busy = saving || stale;
  const [actionError, setActionError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const frameQuery = useQuery({
    queryKey: queryKeys.narrativeFrame(chatId),
    queryFn: ({ signal }) => callEndpoint(narrativeEndpoints.readTurnFrame, { chatId }, signal),
    enabled: Boolean(chatId),
  });
  const bookmarksQuery = useQuery({
    queryKey: queryKeys.bookmarks(chatId),
    queryFn: ({ signal }) =>
      callEndpoint(personalWorkspaceEndpoints.listBookmarks, { chatId }, signal),
    enabled: Boolean(chatId),
  });
  const activeTimeAnchor = activeFlashback(frameQuery.data);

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
    setSaving(true);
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
      setSaving(false);
    }
  }

  async function supersedeFact(fact: ReplayedFact) {
    if (busy || !editingFactText.trim()) return;
    setSaving(true);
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
          ...(fact.relationship ? { relationship: fact.relationship } : {}),
          ...(fact.evidenceQuote !== undefined ? { evidenceQuote: fact.evidenceQuote } : {}),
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
      setSaving(false);
    }
  }

  async function retractFact(fact: ReplayedFact) {
    if (busy) return;
    setSaving(true);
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
      setSaving(false);
    }
  }

  async function updateEpistemicHolder(holder: ReplayedEpistemicHolderState) {
    if (busy) return;
    setSaving(true);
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
      setSaving(false);
    }
  }

  async function retractEpistemicHolder(holder: ReplayedEpistemicHolderState) {
    if (busy || !holder.claimId) return;
    setSaving(true);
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
      setSaving(false);
    }
  }

  async function resolveThread(thread: ReplayedThread) {
    if (busy) return;
    setSaving(true);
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
      setSaving(false);
    }
  }

  async function retractThread(thread: ReplayedThread) {
    if (busy) return;
    setSaving(true);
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
      setSaving(false);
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
  const bookmarks = bookmarksQuery.data ?? [];
  const recentFacts = state ? state.facts.slice(-3).reverse() : [];
  const recapThreads = state ? state.openThreads.slice(0, 3) : [];
  const recentEpistemics = changedEpistemics.slice(-3).reverse();
  const recentBookmarks = bookmarks.slice(-3).reverse();
  const hasRecap =
    recentFacts.length > 0 ||
    recapThreads.length > 0 ||
    recentEpistemics.length > 0 ||
    recentBookmarks.length > 0 ||
    Boolean(locationName) ||
    Boolean(activeTimeAnchor);

  const isEmpty =
    !state ||
    (state.facts.length === 0 &&
      changedEpistemics.length === 0 &&
      state.openThreads.length === 0 &&
      state.resolvedThreads.length === 0);

  const epistemicSection =
    state && allEpistemicHolders.length > 0 ? (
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
                  {editingEpKey !== key && (
                    <span className="narrative-ledger-head-actions">
                      <button
                        type="button"
                        className="ghost narrative-card-action"
                        disabled={busy}
                        onClick={() => {
                          setEditingEpKey(key);
                          setEditingEpOriginalState(holder.state);
                          setEditingEpOriginalPerceived(holder.perceivedMd ?? '');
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
                          className="ghost narrative-card-action"
                          disabled={busy}
                          onClick={() => void retractEpistemicHolder(holder)}
                        >
                          {'철회'}
                        </button>
                      )}
                    </span>
                  )}
                </div>
                {holder.perceivedMd && (
                  <p className="narrative-ledger-card-text">
                    <InlineMarkdown text={holder.perceivedMd} />
                  </p>
                )}
                {editingEpKey === key && (
                  <div className="narrative-inline-edit">
                    <select
                      value={editingEpState}
                      onChange={(event) => {
                        const nextState = event.target.value as EpistemicHolderState;
                        setEditingEpState(nextState);
                        if (!editingEpPerceivedTouched) {
                          setEditingEpPerceived(
                            nextState === editingEpOriginalState ? (holder.perceivedMd ?? '') : ''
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
                        disabled={saving}
                        onClick={() => setEditingEpKey(null)}
                      >
                        {'취소'}
                      </button>
                    </div>
                  </div>
                )}
              </article>
            );
          })
        )}
      </section>
    ) : null;

  return (
    <div className="narrative-state-tab" data-testid="narrative-state-tab">
      <div className="narrative-state-toolbar">
        {locationName ? (
          <span className="narrative-location-pill">
            <MapPinIcon size={14} aria-hidden="true" />
            <span>{locationName}</span>
          </span>
        ) : (
          <span className="muted">
            {stale ? '편집을 시작한 장면의 서사 상태' : '현재 분기 기준 서사 상태'}
          </span>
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

      {!stale && hasRecap && (
        <details className="narrative-recap-card" data-testid="narrative-recap-card" open>
          <summary className="narrative-recap-summary">
            <span className="narrative-recap-title">{'지난 이야기'}</span>
            <span className="narrative-recap-badges">
              {sceneCount > 0 && <Badge tone="neutral">{`${formatNumber(sceneCount)}장면`}</Badge>}
              {activeTimeAnchor && <Badge tone="info">{'회상 시점'}</Badge>}
            </span>
          </summary>
          <div className="narrative-recap-body">
            {recentFacts.length > 0 && (
              <div className="narrative-recap-group">
                <span className="narrative-recap-label">{'최근 사건'}</span>
                <ul className="narrative-recap-list">
                  {recentFacts.map((fact) => (
                    <li key={fact.claimId}>
                      <InlineMarkdown text={fact.textMd} />
                    </li>
                  ))}
                </ul>
              </div>
            )}
            {recapThreads.length > 0 && (
              <div className="narrative-recap-group">
                <span className="narrative-recap-label">{'열린 떡밥'}</span>
                <ul className="narrative-recap-list">
                  {recapThreads.map((thread) => (
                    <li key={thread.claimId}>
                      <strong>{thread.title}</strong>
                      {thread.summaryMd && (
                        <>
                          {' — '}
                          <InlineMarkdown text={thread.summaryMd} />
                        </>
                      )}
                    </li>
                  ))}
                </ul>
              </div>
            )}
            {recentEpistemics.length > 0 && (
              <div className="narrative-recap-group">
                <span className="narrative-recap-label">{'인물 인식 변화'}</span>
                <ul className="narrative-recap-list">
                  {recentEpistemics.map((holder) => (
                    <li key={`${holder.epistemicId}:${holder.holderEntityId}`}>
                      <span>
                        {`${entityNameById.get(holder.holderEntityId) ?? holder.holderEntityId}: ${epistemicTitleById.get(holder.epistemicId) ?? holder.epistemicId}`}
                      </span>{' '}
                      <Badge tone={holder.state === 'knows' ? 'accent' : 'outline'}>
                        {HOLDER_STATE_LABELS[holder.state]}
                      </Badge>
                    </li>
                  ))}
                </ul>
              </div>
            )}
            {recentBookmarks.length > 0 && (
              <div className="narrative-recap-group">
                <span className="narrative-recap-label">{'저장한 책갈피'}</span>
                <div className="narrative-recap-bookmarks">
                  {recentBookmarks.map((bookmark) => (
                    <button
                      key={bookmark.id}
                      type="button"
                      className="narrative-recap-bookmark"
                      disabled={!onOpenSceneTarget}
                      onClick={() => onOpenSceneTarget?.(bookmark.target)}
                    >
                      <BookmarkIcon size={14} aria-hidden="true" />
                      <span>{bookmark.title}</span>
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>
        </details>
      )}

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
          busy={saving}
          onBusyChange={setSaving}
          onDirtyChange={setAddFormDirty}
          onError={setActionError}
          onCancel={() => {
            setAdding(false);
            setAddFormDirty(false);
          }}
          onSaved={async (msg) => {
            setAdding(false);
            setAddFormDirty(false);
            await refreshLedger();
            setNotice(msg);
          }}
        />
      )}

      {isEmpty && !adding ? (
        <>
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
          {allEpistemicHolders.length > 0 && epistemicSection}
        </>
      ) : (
        state && (
          <>
            {state.facts.length > 0 && (
              <section className="narrative-section-block" aria-label="확정 사건">
                <div className="narrative-section-head">
                  <h3>{`확정 사건 (${state.facts.length})`}</h3>
                </div>
                {state.facts.map((fact) => (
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
                      {fact.origin === 'writer' && <Badge tone="accent">{'집필 반영'}</Badge>}
                      {editingFactId !== fact.claimId && (
                        <span className="narrative-ledger-head-actions">
                          <button
                            type="button"
                            className="ghost narrative-card-action"
                            disabled={busy}
                            onClick={() => {
                              setEditingFactId(fact.claimId);
                              setEditingFactOriginalText(fact.textMd);
                              setEditingFactText(fact.textMd);
                            }}
                          >
                            {'수정'}
                          </button>
                          <button
                            type="button"
                            className="ghost narrative-card-action"
                            disabled={busy}
                            onClick={() => void retractFact(fact)}
                          >
                            {'철회'}
                          </button>
                        </span>
                      )}
                    </div>
                    <p className="narrative-ledger-card-text">
                      <InlineMarkdown text={fact.textMd} />
                    </p>
                    {editingFactId === fact.claimId && (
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
                            disabled={saving}
                            onClick={() => setEditingFactId(null)}
                          >
                            {'취소'}
                          </button>
                        </div>
                      </div>
                    )}
                  </article>
                ))}
              </section>
            )}

            {epistemicSection}

            {(state.openThreads.length > 0 || state.resolvedThreads.length > 0) && (
              <section className="narrative-section-block" aria-label="열린 떡밥">
                {state.openThreads.length > 0 && (
                  <>
                    <div className="narrative-section-head">
                      <h3>{`열린 떡밥 (${state.openThreads.length})`}</h3>
                    </div>
                    {state.openThreads.map((thread) => (
                      <article
                        key={thread.claimId}
                        className="narrative-ledger-card"
                        data-testid="ledger-thread-item"
                      >
                        <div className="narrative-ledger-card-head">
                          <strong>{thread.title}</strong>
                          {thread.visibility && thread.visibility.kind !== 'public' && (
                            <Badge tone="info">
                              {VISIBILITY_KIND_LABELS[thread.visibility.kind]}
                            </Badge>
                          )}
                          {thread.sourceEditedAfterEvent && (
                            <Badge tone="warning">{'원문 수정 확인 필요'}</Badge>
                          )}
                          {thread.origin === 'reanchored' && <Badge tone="info">{'이관됨'}</Badge>}
                          {thread.origin === 'writer' && <Badge tone="accent">{'집필 반영'}</Badge>}
                          {resolvingThreadId !== thread.claimId && (
                            <span className="narrative-ledger-head-actions">
                              <button
                                type="button"
                                className="ghost narrative-card-action"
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
                                className="ghost narrative-card-action"
                                disabled={busy}
                                onClick={() => void retractThread(thread)}
                              >
                                {'철회'}
                              </button>
                            </span>
                          )}
                        </div>
                        <p className="narrative-ledger-card-text">
                          <InlineMarkdown text={thread.summaryMd} />
                        </p>
                        {resolvingThreadId === thread.claimId && (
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
                                disabled={saving}
                                onClick={() => setResolvingThreadId(null)}
                              >
                                {'취소'}
                              </button>
                            </div>
                          </div>
                        )}
                      </article>
                    ))}
                  </>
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
                            <span className="narrative-ledger-head-actions">
                              <button
                                type="button"
                                className="ghost narrative-card-action"
                                disabled={busy}
                                onClick={() => void retractThread(thread)}
                              >
                                {'철회'}
                              </button>
                            </span>
                          </div>
                          <p className="narrative-ledger-card-text">
                            <InlineMarkdown text={thread.summaryMd} />
                          </p>
                          {thread.resolutionMd && (
                            <p className="narrative-ledger-card-meta">
                              {'해결 메모: '}
                              <InlineMarkdown text={thread.resolutionMd} />
                            </p>
                          )}
                        </article>
                      ))}
                    </div>
                  </details>
                )}
              </section>
            )}
          </>
        )
      )}

      {!stale && botId && entities.some((e) => e.kind === 'character') && (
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
              defaultEntityId={frameQuery.data?.effectivePerspective?.focalEntityId ?? undefined}
              anchorSourceId={activeTimeAnchor?.sourceId}
              anchorPoint={
                activeTimeAnchor && flashbackPoint(navigation, activeTimeAnchor.sourceId)
              }
            />
          )}
        </details>
      )}
    </div>
  );
}
