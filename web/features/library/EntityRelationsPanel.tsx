import { narrativeEndpoints } from '#contracts';
import { type Ref, useImperativeHandle, useMemo, useState } from 'react';
import { type GraphPanelReporter, useGraphPanelStatus } from './graph-panel-status.js';
import {
  RELATION_DIRECTIONS,
  RELATION_VISIBILITIES,
  type NarrativeEntity,
  type NarrativeEpistemic,
  type NarrativeRelation,
  type RelationDirection,
  type RelationVisibility,
} from '../../../core/narrative-entities.js';
import type { PackageImage } from '../../../core/package-images.js';
import { callEndpoint } from '../../lib/api.js';
import { toUiMessage } from '../../lib/api-errors.js';
import { formatNumber } from '../../lib/format.js';
import { Badge } from '../../ui/Badge.js';
import { ConfirmDialog } from '../../ui/ConfirmDialog.js';
import { EmptyState } from '../../ui/EmptyState.js';
import { NoticeBanner } from '../../ui/NoticeBanner.js';
import { TransientNotice } from '../../ui/TransientNotice.js';
import { AddIcon } from '../../ui/ui-icons.js';
import {
  RELATION_DIRECTION_LABELS,
  RELATION_VISIBILITY_LABELS,
} from '../story/narrative-labels.js';
import { EntityAvatar } from './EntityAvatar.js';
import type { GraphMutationOptions } from './EntityGraphEditor.js';
import { EntityPicker } from './EntityPicker.js';
import { GraphConflictBanner } from './GraphConflictBanner.js';
import {
  diffRelationPatch,
  formatRelationFieldValue,
  parseGraphConflictError,
  RELATION_FIELD_LABELS,
  upsertGraphItem,
  type RelationPatchCandidate,
  type RelationPatchFieldKey,
} from './graph-edit-diff.js';

type RelationDraft = {
  id: string | null;
  fromEntityId: string;
  toEntityId: string;
  relationKind: string;
  direction: RelationDirection;
  summaryMd: string;
  voiceHintMd: string;
  visibility: RelationVisibility;
  epistemicId: string;
};

type RelationConflictState = {
  conflictingFields: RelationPatchFieldKey[];
  latest: NarrativeRelation;
  localCandidate: RelationPatchCandidate;
  choices: Record<string, 'local' | 'server'>;
};

function applyRelationFieldToDraft(
  draft: RelationDraft,
  field: RelationPatchFieldKey,
  source: RelationPatchCandidate | NarrativeRelation
): RelationDraft {
  switch (field) {
    case 'fromEntityId':
      return { ...draft, fromEntityId: source.fromEntityId };
    case 'toEntityId':
      return { ...draft, toEntityId: source.toEntityId };
    case 'relationKind':
      return { ...draft, relationKind: source.relationKind };
    case 'direction':
      return { ...draft, direction: source.direction };
    case 'summaryMd':
      return { ...draft, summaryMd: source.summaryMd };
    case 'voiceHintMd':
      return { ...draft, voiceHintMd: source.voiceHintMd };
    case 'visibility':
      return { ...draft, visibility: source.visibility };
    case 'epistemicId':
      return { ...draft, epistemicId: source.epistemicId ?? '' };
  }
}

export type EntityRelationsPanelHandle = {
  saveDirty: () => Promise<boolean>;
};

export function EntityRelationsPanel({
  ref,
  contentId,
  entities,
  relations,
  epistemics,
  images = [],
  onMutated,
  onStatusChange,
}: {
  ref?: Ref<EntityRelationsPanelHandle>;
  contentId: string;
  entities: readonly NarrativeEntity[];
  relations: readonly NarrativeRelation[];
  epistemics: readonly NarrativeEpistemic[];
  images?: readonly PackageImage[];
  onMutated: (contentRevision: number, options?: GraphMutationOptions) => Promise<void>;
  onStatusChange: GraphPanelReporter;
}) {
  const [filterEntityId, setFilterEntityId] = useState('all');
  const [draft, setDraft] = useState<RelationDraft | null>(null);
  const [baseRelation, setBaseRelation] = useState<NarrativeRelation | null>(null);
  const [conflict, setConflict] = useState<RelationConflictState | null>(null);
  const [pendingSwitch, setPendingSwitch] = useState<
    { kind: 'new' } | { kind: 'edit'; relation: NarrativeRelation } | null
  >(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  useGraphPanelStatus(onStatusChange, draft !== null, busy);

  const activeEntities = useMemo(() => entities.filter((e) => !e.archived), [entities]);
  const entityById = useMemo(() => new Map(entities.map((e) => [e.id, e])), [entities]);
  const entityNameById = useMemo(() => new Map(entities.map((e) => [e.id, e.name])), [entities]);
  const imagesById = useMemo(() => new Map(images.map((img) => [img.id, img])), [images]);
  const epistemicTitleById = useMemo(
    () => new Map(epistemics.map((e) => [e.id, e.title])),
    [epistemics]
  );

  const missingSecret = Boolean(
    draft &&
      draft.visibility !== 'public' &&
      draft.epistemicId &&
      !epistemicTitleById.has(draft.epistemicId)
  );

  const visibleRelations = useMemo(
    () =>
      filterEntityId === 'all'
        ? relations
        : relations.filter(
            (rel) => rel.fromEntityId === filterEntityId || rel.toEntityId === filterEntityId
          ),
    [relations, filterEntityId]
  );

  function applyOpenNew() {
    if (activeEntities.length < 2) return;
    setError(null);
    setNotice(null);
    setBaseRelation(null);
    setConflict(null);
    setDraft({
      id: null,
      fromEntityId: activeEntities[0]!.id,
      toEntityId: activeEntities[1]!.id,
      relationKind: '',
      direction: 'directed',
      summaryMd: '',
      voiceHintMd: '',
      visibility: 'public',
      epistemicId: '',
    });
  }

  function openNew() {
    if (busy || activeEntities.length < 2) return;
    if (draft !== null) {
      setPendingSwitch({ kind: 'new' });
      return;
    }
    applyOpenNew();
  }

  function applyOpenEdit(rel: NarrativeRelation) {
    setError(null);
    setNotice(null);
    setBaseRelation(rel);
    setConflict(null);
    setDraft({
      id: rel.id,
      fromEntityId: rel.fromEntityId,
      toEntityId: rel.toEntityId,
      relationKind: rel.relationKind,
      direction: rel.direction,
      summaryMd: rel.summaryMd,
      voiceHintMd: rel.voiceHintMd,
      visibility: rel.visibility,
      epistemicId: rel.epistemicId ?? '',
    });
  }

  function openEdit(rel: NarrativeRelation) {
    if (busy || draft?.id === rel.id) return;
    if (draft !== null) {
      setPendingSwitch({ kind: 'edit', relation: rel });
      return;
    }
    applyOpenEdit(rel);
  }

  async function saveRelation(): Promise<boolean> {
    if (!draft) return true;
    if (busy || missingSecret) return false;
    if (draft.fromEntityId === draft.toEntityId) {
      setError('서로 다른 두 항목을 선택해 주세요.');
      return false;
    }
    if (!draft.relationKind.trim()) {
      setError('관계 이름을 입력해 주세요.');
      return false;
    }
    setBusy(true);
    setError(null);
    const epistemicId =
      draft.visibility !== 'public' && draft.epistemicId ? draft.epistemicId : null;
    const candidate: RelationPatchCandidate = {
      fromEntityId: draft.fromEntityId,
      toEntityId: draft.toEntityId,
      relationKind: draft.relationKind.trim(),
      direction: draft.direction,
      summaryMd: draft.summaryMd,
      voiceHintMd: draft.voiceHintMd,
      visibility: draft.visibility,
      epistemicId,
    };
    try {
      if (draft.id === null) {
        const res = await callEndpoint(narrativeEndpoints.createRelation, {
          id: contentId,
          ...candidate,
        });
        setDraft(null);
        setBaseRelation(null);
        setConflict(null);
        await onMutated(res.contentRevision, {
          patchGraph: (graph) => ({
            ...graph,
            relations: upsertGraphItem(graph.relations, res.relation),
          }),
        });
        setNotice('관계를 추가했어요.');
        return true;
      } else {
        const base =
          baseRelation && baseRelation.id === draft.id
            ? baseRelation
            : (relations.find((r) => r.id === draft.id) ?? null);
        const diff = base
          ? diffRelationPatch(base, candidate)
          : {
              patch: candidate,
              baseFields: {} as Partial<RelationPatchCandidate>,
              dirtyKeys: Object.keys(candidate) as RelationPatchFieldKey[],
            };
        if (diff.dirtyKeys.length === 0) {
          setDraft(null);
          setBaseRelation(null);
          setConflict(null);
          setNotice('변경된 내용이 없어요.');
          return true;
        }
        const res = await callEndpoint(narrativeEndpoints.updateRelation, {
          id: contentId,
          relationId: draft.id,
          ...diff.patch,
          ...(base ? { expectedUpdatedAt: base.updatedAt, baseFields: diff.baseFields } : {}),
        });
        setDraft(null);
        setBaseRelation(null);
        setConflict(null);
        await onMutated(res.contentRevision, {
          patchGraph: (graph) => ({
            ...graph,
            relations: upsertGraphItem(graph.relations, res.relation),
          }),
        });
        setNotice('관계를 저장했어요.');
        return true;
      }
    } catch (caught) {
      const conflictInfo = parseGraphConflictError<NarrativeRelation>(caught, 'relation');
      if (conflictInfo && draft.id !== null) {
        const latest = conflictInfo.latest;
        const base =
          baseRelation && baseRelation.id === draft.id
            ? baseRelation
            : (relations.find((r) => r.id === draft.id) ?? null);
        const dirtySet = new Set(
          base ? diffRelationPatch(base, candidate).dirtyKeys : Object.keys(candidate)
        );
        setDraft((cur) => {
          if (!cur || cur.id !== draft.id) return cur;
          let merged: RelationDraft = { ...cur };
          for (const key of Object.keys(candidate) as RelationPatchFieldKey[]) {
            if (!dirtySet.has(key)) {
              merged = applyRelationFieldToDraft(merged, key, latest);
            }
          }
          return merged;
        });
        setBaseRelation(latest);
        const fields = conflictInfo.conflictingFields as RelationPatchFieldKey[];
        setConflict({
          conflictingFields: fields,
          latest,
          localCandidate: candidate,
          choices: Object.fromEntries(fields.map((field) => [field, 'local' as const])),
        });
        if (conflictInfo.contentRevision > 0) {
          void onMutated(conflictInfo.contentRevision);
        }
      } else {
        setError(toUiMessage(caught, '관계를 저장하지 못했어요.'));
      }
      return false;
    } finally {
      setBusy(false);
    }
  }

  useImperativeHandle(ref, () => ({
    saveDirty: () => (draft ? saveRelation() : Promise.resolve(true)),
  }));

  function handleChooseConflictField(field: string, choice: 'local' | 'server') {
    if (!conflict) return;
    const key = field as RelationPatchFieldKey;
    const source = choice === 'local' ? conflict.localCandidate : conflict.latest;
    setDraft((cur) => (cur ? applyRelationFieldToDraft(cur, key, source) : cur));
    setConflict((cur) => (cur ? { ...cur, choices: { ...cur.choices, [field]: choice } } : cur));
  }

  function handleAdoptServerAll() {
    if (!conflict) return;
    const latest = conflict.latest;
    setBaseRelation(latest);
    setConflict(null);
    setDraft({
      id: latest.id,
      fromEntityId: latest.fromEntityId,
      toEntityId: latest.toEntityId,
      relationKind: latest.relationKind,
      direction: latest.direction,
      summaryMd: latest.summaryMd,
      voiceHintMd: latest.voiceHintMd,
      visibility: latest.visibility,
      epistemicId: latest.epistemicId ?? '',
    });
    setError(null);
    setNotice('서버 최신본으로 불러왔어요.');
  }

  async function deleteRelationItem(relationId: string) {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const res = await callEndpoint(narrativeEndpoints.deleteRelation, {
        id: contentId,
        relationId,
      });
      if (draft?.id === relationId) setDraft(null);
      await onMutated(res.contentRevision, {
        patchGraph: (graph) => ({
          ...graph,
          relations: graph.relations.filter((item) => item.id !== relationId),
        }),
      });
      setNotice('관계를 삭제했어요.');
    } catch (caught) {
      setError(toUiMessage(caught, '관계를 삭제하지 못했어요.'));
    } finally {
      setBusy(false);
    }
  }

  if (activeEntities.length < 2) {
    return (
      <div data-testid="entity-graph-relations">
        <EmptyState className="native-empty" title="관계를 연결할 항목이 부족해요">
          {'항목을 2개 이상 등록하면 인물이나 세력 사이의 관계를 정리할 수 있어요.'}
        </EmptyState>
      </div>
    );
  }

  return (
    <div className="studio-relations-body" data-testid="entity-graph-relations">
      <div className="entity-relations-toolbar studio-relations-toolbar">
        <div className="studio-relations-filter">
          <EntityPicker
            entities={activeEntities}
            imagesById={imagesById}
            label="인물별 관계 필터"
            value={filterEntityId}
            emptyOption={{ value: 'all', label: '전체 관계' }}
            onChange={setFilterEntityId}
          />
          <span className="studio-tabular-count">{`${formatNumber(visibleRelations.length)}개`}</span>
        </div>
        <button
          type="button"
          className="secondary"
          data-testid="relation-add-button"
          disabled={busy}
          onClick={openNew}
        >
          <AddIcon size={16} aria-hidden="true" />
          {'관계 추가'}
        </button>
      </div>

      {conflict && (
        <GraphConflictBanner
          entries={conflict.conflictingFields.map((field) => ({
            field,
            label: RELATION_FIELD_LABELS[field] ?? field,
            localDisplay: formatRelationFieldValue(field, conflict.localCandidate[field], {
              entityNameById,
              epistemicTitleById,
            }),
            serverDisplay: formatRelationFieldValue(field, conflict.latest[field], {
              entityNameById,
              epistemicTitleById,
            }),
            selected: conflict.choices[field] ?? 'local',
          }))}
          busy={busy}
          onChooseField={handleChooseConflictField}
          onSaveMerged={() => void saveRelation()}
          onAdoptServerAll={handleAdoptServerAll}
          onDismissKeepEditing={() => setConflict(null)}
        />
      )}
      {error && <NoticeBanner tone="error">{error}</NoticeBanner>}
      <TransientNotice content={notice} />

      {draft && (
        <fieldset
          className="entity-subcard native-form-fieldset"
          data-testid="relation-editor"
          disabled={busy}
        >
          <div className="native-work-grid-2">
            <div className="native-picker-field">
              <span>{'주체 항목'}</span>
              <EntityPicker
                entities={activeEntities}
                imagesById={imagesById}
                label="주체 항목"
                value={draft.fromEntityId}
                disabled={busy}
                onChange={(fromEntityId) =>
                  setDraft((cur) => (cur ? { ...cur, fromEntityId } : cur))
                }
              />
            </div>
            <div className="native-picker-field">
              <span>{'대상 항목'}</span>
              <EntityPicker
                entities={activeEntities}
                imagesById={imagesById}
                label="대상 항목"
                value={draft.toEntityId}
                disabled={busy}
                onChange={(toEntityId) => setDraft((cur) => (cur ? { ...cur, toEntityId } : cur))}
              />
            </div>
            <label>
              <span>{'관계 이름'}</span>
              <input
                type="text"
                maxLength={100}
                placeholder="예: 동료, 친언니, 라이벌"
                value={draft.relationKind}
                onChange={(event) =>
                  setDraft((cur) => (cur ? { ...cur, relationKind: event.target.value } : cur))
                }
              />
            </label>
            <label>
              <span>{'방향'}</span>
              <select
                value={draft.direction}
                onChange={(event) =>
                  setDraft((cur) =>
                    cur ? { ...cur, direction: event.target.value as RelationDirection } : cur
                  )
                }
              >
                {RELATION_DIRECTIONS.map((dir) => (
                  <option key={dir} value={dir}>
                    {RELATION_DIRECTION_LABELS[dir]}
                  </option>
                ))}
              </select>
            </label>
            <label>
              <span>{'공개 범위'}</span>
              <select
                value={draft.visibility}
                onChange={(event) =>
                  setDraft((cur) =>
                    cur ? { ...cur, visibility: event.target.value as RelationVisibility } : cur
                  )
                }
              >
                {RELATION_VISIBILITIES.map((vis) => (
                  <option key={vis} value={vis}>
                    {RELATION_VISIBILITY_LABELS[vis]}
                  </option>
                ))}
              </select>
            </label>
            {draft.visibility !== 'public' && (
              <label>
                <span>
                  {draft.visibility === 'known-by'
                    ? '연동 비밀 (비워 두면 당사자 시점만)'
                    : '연동 비밀 (비워 두면 전지적 시점 전용)'}
                </span>
                <select
                  value={draft.epistemicId}
                  aria-invalid={missingSecret}
                  onChange={(event) =>
                    setDraft((cur) => (cur ? { ...cur, epistemicId: event.target.value } : cur))
                  }
                >
                  <option value="">
                    {draft.visibility === 'known-by'
                      ? '지정 안 함 (관계 당사자만 앎)'
                      : '지정 안 함 (전지적 시점 전용)'}
                  </option>
                  {missingSecret && (
                    <option disabled value={draft.epistemicId}>
                      {'삭제된 비밀 (다시 선택해 주세요)'}
                    </option>
                  )}
                  {epistemics.map((ep) => (
                    <option key={ep.id} value={ep.id}>
                      {ep.title}
                    </option>
                  ))}
                </select>
                {missingSecret && (
                  <span role="alert">
                    {'연동한 비밀이 삭제됐어요. 다른 비밀이나 ‘지정 안 함’을 선택해 주세요.'}
                  </span>
                )}
                <small className="muted">
                  {draft.visibility === 'known-by'
                    ? '비밀을 연동하지 않으면 주체와 대상 인물이 시점 인물일 때만 노출되고, 제3자 시점에서는 숨겨져요.'
                    : '비밀을 연동하면 해당 비밀을 아는 인물의 시점에서만 공개되고, 비워 두면 전지적 시점에서만 다뤄요.'}
                </small>
              </label>
            )}
          </div>

          <label>
            <span>{'관계 설명'}</span>
            <textarea
              rows={3}
              placeholder="두 사람 사이의 현재 거리감이나 배경을 적어 보세요."
              value={draft.summaryMd}
              onChange={(event) =>
                setDraft((cur) => (cur ? { ...cur, summaryMd: event.target.value } : cur))
              }
            />
          </label>

          <label>
            <span>{'대화 시 어조 힌트 (선택)'}</span>
            <textarea
              rows={2}
              placeholder="이 상대를 대할 때만 달라지는 어조나 호칭"
              value={draft.voiceHintMd}
              onChange={(event) =>
                setDraft((cur) => (cur ? { ...cur, voiceHintMd: event.target.value } : cur))
              }
            />
          </label>

          <div className="entity-subcard-actions">
            <button
              type="button"
              className="primary"
              disabled={
                busy ||
                missingSecret ||
                !draft.relationKind.trim() ||
                draft.fromEntityId === draft.toEntityId
              }
              onClick={() => void saveRelation()}
            >
              {draft.id === null ? '관계 추가' : '관계 저장'}
            </button>
            <button
              type="button"
              className="secondary"
              disabled={busy}
              onClick={() => {
                setDraft(null);
                setBaseRelation(null);
                setConflict(null);
              }}
            >
              {'취소'}
            </button>
          </div>
        </fieldset>
      )}

      {visibleRelations.length === 0 && !draft ? (
        <EmptyState
          className="native-empty"
          title="아직 등록한 관계가 없어요"
          actions={
            <button type="button" className="secondary" onClick={openNew}>
              <AddIcon size={16} aria-hidden="true" />
              {'첫 관계 추가'}
            </button>
          }
        >
          {'인물과 세력 사이의 공개 관계나 비밀 관계를 등록하면 장면에 맞춰 문맥이 정리돼요.'}
        </EmptyState>
      ) : (
        <div className="entity-relations-list">
          {visibleRelations.map((rel) => {
            const fromEntity = entityById.get(rel.fromEntityId);
            const toEntity = entityById.get(rel.toEntityId);
            const fromName = fromEntity?.name ?? rel.fromEntityId;
            const toName = toEntity?.name ?? rel.toEntityId;
            const arrow = rel.direction === 'mutual' ? '↔' : '→';
            const linkedTitle = rel.epistemicId ? epistemicTitleById.get(rel.epistemicId) : null;
            return (
              <article
                key={rel.id}
                className="entity-subcard studio-relation-card"
                data-testid="relation-card"
              >
                <div className="entity-subcard-head">
                  <div className="entity-subcard-meta">
                    <span className="studio-relation-pair">
                      <EntityAvatar
                        entity={fromEntity}
                        name={fromName}
                        imagesById={imagesById}
                        size="sm"
                      />
                      <span className="entity-relation-title">
                        {`${fromName} ${arrow} ${toName}`}
                      </span>
                      <EntityAvatar
                        entity={toEntity}
                        name={toName}
                        imagesById={imagesById}
                        size="sm"
                      />
                    </span>
                    <Badge tone="neutral">{rel.relationKind}</Badge>
                    <Badge tone={rel.visibility === 'public' ? 'outline' : 'warning'}>
                      {RELATION_VISIBILITY_LABELS[rel.visibility]}
                    </Badge>
                    {linkedTitle && <Badge tone="info">{`비밀: ${linkedTitle}`}</Badge>}
                  </div>
                  <div className="entity-subcard-actions">
                    <button
                      type="button"
                      className="secondary"
                      disabled={busy}
                      onClick={() => openEdit(rel)}
                    >
                      {'편집'}
                    </button>
                    <button
                      type="button"
                      className="ghost"
                      disabled={busy}
                      onClick={() => void deleteRelationItem(rel.id)}
                    >
                      {'삭제'}
                    </button>
                  </div>
                </div>
                {rel.summaryMd && <p className="entity-subcard-prose">{rel.summaryMd}</p>}
                {rel.voiceHintMd && (
                  <p className="entity-helper-text">{`어조 힌트: ${rel.voiceHintMd}`}</p>
                )}
              </article>
            );
          })}
        </div>
      )}
      <ConfirmDialog
        open={pendingSwitch !== null}
        title="저장하지 않은 관계 변경이 있어요"
        body="다른 관계로 이동하면 지금 입력 중인 내용이 저장되지 않고 사라져요."
        action="저장하지 않고 이동"
        onCancel={() => setPendingSwitch(null)}
        onConfirm={() => {
          const target = pendingSwitch;
          setPendingSwitch(null);
          if (target?.kind === 'edit') applyOpenEdit(target.relation);
          else if (target?.kind === 'new') applyOpenNew();
        }}
      />
    </div>
  );
}
