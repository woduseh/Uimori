import { narrativeEndpoints } from '#contracts';
import { useId, useMemo, useState } from 'react';
import {
  NARRATIVE_ENTITY_KINDS,
  normalizeEntitySlug,
  type EntityProjectionConfig,
  type NarrativeEntity,
  type NarrativeEntityKind,
  type NarrativeEpistemic,
  type NarrativeVoiceSeed,
  type VoiceProfile,
} from '../../../core/narrative-entities.js';
import type { PackageImage } from '../../../core/package-images.js';
import { callEndpoint } from '../../lib/api.js';
import { toUiMessage } from '../../lib/api-errors.js';
import { formatNumber } from '../../lib/format.js';
import { Chip } from '../../ui/Chip.js';
import { ConfirmDialog } from '../../ui/ConfirmDialog.js';
import { DelimitedListInput } from '../../ui/DelimitedListInput.js';
import { EmptyState } from '../../ui/EmptyState.js';
import { NoticeBanner } from '../../ui/NoticeBanner.js';
import { SaveButton } from '../../ui/SaveButton.js';
import { TransientNotice } from '../../ui/TransientNotice.js';
import { AddIcon, DeleteIcon, SearchIcon } from '../../ui/ui-icons.js';
import { formatEntityKindLabel } from '../story/narrative-labels.js';
import { EntityAvatar } from './EntityAvatar.js';
import { EntityProjectionSection, projectionBadges } from './EntityProjectionSection.js';
import { EntityVoiceSection } from './EntityVoiceSection.js';
import { GraphConflictBanner } from './GraphConflictBanner.js';
import {
  diffEntityPatch,
  ENTITY_FIELD_LABELS,
  formatEntityFieldValue,
  makeUniqueSlug,
  mergeVoiceProfileConflict,
  resolveEntityConflictVoiceProfile,
  type EntityPatchCandidate,
  type EntityPatchFieldKey,
} from './graph-edit-diff.js';
import { useGraphConflictFlow, useGraphMasterDetailSelection } from './graph-editor-hooks.js';

type EntityDraft = {
  id: string | null;
  slug: string;
  slugTouched: boolean;
  kind: NarrativeEntityKind;
  name: string;
  aliases: string[];
  summaryMd: string;
  sceneBriefMd: string;
  canonDetailMd: string;
  voiceProfile: VoiceProfile;
  projection: EntityProjectionConfig;
  archived: boolean;
};

function emptyEntityDraft(takenSlugs: ReadonlySet<string>): EntityDraft {
  return {
    id: null,
    slug: makeUniqueSlug(`entry-${crypto.randomUUID().slice(0, 6)}`, takenSlugs),
    slugTouched: false,
    kind: 'character',
    name: '',
    aliases: [],
    summaryMd: '',
    sceneBriefMd: '',
    canonDetailMd: '',
    voiceProfile: {},
    projection: {},
    archived: false,
  };
}

function draftFromEntity(entity: NarrativeEntity): EntityDraft {
  return {
    id: entity.id,
    slug: entity.slug,
    slugTouched: true,
    kind: entity.kind,
    name: entity.name,
    aliases: [...entity.aliases],
    summaryMd: entity.summaryMd,
    sceneBriefMd: entity.sceneBriefMd,
    canonDetailMd: entity.canonDetailMd,
    voiceProfile: structuredClone(entity.voiceProfile ?? {}),
    projection: structuredClone(entity.projection ?? {}),
    archived: entity.archived,
  };
}

function cleanVoiceProfile(profile: VoiceProfile): VoiceProfile {
  const out: VoiceProfile = {};
  if (profile.baselineMd?.trim()) out.baselineMd = profile.baselineMd;
  if (profile.interiorityMd?.trim()) out.interiorityMd = profile.interiorityMd;
  if (profile.addressFormsMd?.trim()) out.addressFormsMd = profile.addressFormsMd;
  if (profile.avoidanceMd?.trim()) out.avoidanceMd = profile.avoidanceMd;
  return out;
}

function cleanProjection(projection: EntityProjectionConfig): EntityProjectionConfig {
  const out: EntityProjectionConfig = {};
  if (projection.translation) {
    const tr = projection.translation;
    const next: NonNullable<EntityProjectionConfig['translation']> = {};
    if (tr.sourceTerm?.trim()) next.sourceTerm = tr.sourceTerm.trim();
    if (tr.targetTerm?.trim()) next.targetTerm = tr.targetTerm.trim();
    if (tr.note?.trim()) next.note = tr.note;
    if (tr.registerMd?.trim()) next.registerMd = tr.registerMd;
    if (Object.keys(next).length > 0) out.translation = next;
  }
  if (projection.illustration) {
    const ill = projection.illustration;
    const next: NonNullable<EntityProjectionConfig['illustration']> = {};
    if (ill.appearanceMd?.trim()) next.appearanceMd = ill.appearanceMd;
    if (ill.gender?.trim()) next.gender = ill.gender.trim();
    if (ill.referenceImageId) next.referenceImageId = ill.referenceImageId;
    const outfits = (ill.outfits ?? []).filter((o) => o.name.trim());
    if (outfits.length > 0) {
      next.outfits = outfits.map((o) => ({
        id: o.id,
        name: o.name.trim(),
        promptMd: o.promptMd,
        ...(o.referenceImageId ? { referenceImageId: o.referenceImageId } : {}),
        ...(o.referenceImageId && o.referenceCrop ? { referenceCrop: o.referenceCrop } : {}),
      }));
      if (ill.activeOutfitId && outfits.some((o) => o.id === ill.activeOutfitId)) {
        next.activeOutfitId = ill.activeOutfitId;
      }
    }
    if (Object.keys(next).length > 0) out.illustration = next;
  }
  if (projection.storyUi?.assetAliases?.length) {
    const seen = new Set<string>();
    const aliases = projection.storyUi.assetAliases
      .map((item) => ({ alias: item.alias.trim(), imageId: item.imageId }))
      .filter((item) => {
        if (!item.alias || !item.imageId || seen.has(item.alias)) return false;
        seen.add(item.alias);
        return true;
      });
    if (aliases.length > 0) out.storyUi = { assetAliases: aliases };
  }
  return out;
}

function applyEntityFieldToDraft(
  draft: EntityDraft,
  field: EntityPatchFieldKey,
  source: EntityPatchCandidate | NarrativeEntity
): EntityDraft {
  switch (field) {
    case 'slug':
      return { ...draft, slug: source.slug, slugTouched: true };
    case 'kind':
      return { ...draft, kind: source.kind };
    case 'name':
      return { ...draft, name: source.name };
    case 'aliases':
      return { ...draft, aliases: [...source.aliases] };
    case 'summaryMd':
      return { ...draft, summaryMd: source.summaryMd };
    case 'sceneBriefMd':
      return { ...draft, sceneBriefMd: source.sceneBriefMd };
    case 'canonDetailMd':
      return { ...draft, canonDetailMd: source.canonDetailMd };
    case 'voiceProfile':
      return { ...draft, voiceProfile: structuredClone(source.voiceProfile ?? {}) };
    case 'projection':
      return { ...draft, projection: structuredClone(source.projection ?? {}) };
    case 'archived':
      return { ...draft, archived: source.archived };
  }
}

export function EntityDetailPanel({
  contentId,
  entities,
  voiceSeeds,
  epistemics,
  images,
  onMutated,
  onDirtyChange,
}: {
  contentId: string;
  entities: readonly NarrativeEntity[];
  voiceSeeds: readonly NarrativeVoiceSeed[];
  epistemics: readonly NarrativeEpistemic[];
  images: readonly PackageImage[];
  onMutated: (contentRevision: number, options?: { deletedEntityId?: string }) => Promise<void>;
  onDirtyChange?: (dirty: boolean) => void;
}) {
  const [search, setSearch] = useState('');
  const [kindFilter, setKindFilter] = useState<'all' | NarrativeEntityKind>('all');
  const takenSlugs = useMemo(() => new Set(entities.map((e) => e.slug)), [entities]);
  const [voiceDirty, setVoiceDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [customKindMode, setCustomKindMode] = useState(false);

  const summaryId = useId();
  const sceneBriefId = useId();
  const canonDetailId = useId();
  const entityNameById = useMemo(() => new Map(entities.map((e) => [e.id, e.name])), [entities]);
  const imagesById = useMemo(() => new Map(images.map((img) => [img.id, img])), [images]);
  const kindCounts = useMemo(() => {
    const map = new Map<NarrativeEntityKind, number>();
    for (const entity of entities) {
      map.set(entity.kind, (map.get(entity.kind) ?? 0) + 1);
    }
    return map;
  }, [entities]);
  const presentKinds = useMemo(() => {
    const builtin = NARRATIVE_ENTITY_KINDS.filter((kind) => (kindCounts.get(kind) ?? 0) > 0);
    const builtinSet = new Set<string>(NARRATIVE_ENTITY_KINDS);
    const custom = [...kindCounts.keys()].filter((k) => !builtinSet.has(k)).sort();
    return [...builtin, ...custom];
  }, [kindCounts]);

  const {
    selectedId,
    setSelectedId,
    draft,
    setDraft,
    baseItem: baseEntity,
    setBaseItem: setBaseEntity,
    currentItem: currentEntity,
    dirty,
    setDirty,
    editGenRef,
    clearConflictRef,
    pendingSwitch,
    selectItem: selectEntity,
    startNew: startNewEntity,
    confirmPendingSwitch,
    cancelPendingSwitch,
    patchDraft,
  } = useGraphMasterDetailSelection({
    items: entities,
    draftFromItem: draftFromEntity,
    emptyDraft: () => emptyEntityDraft(takenSlugs),
    busy: saving,
    extraDirty: voiceDirty,
    onDirtyChange,
    onDraftPatched: () => setError(null),
    onSelectionReset: () => {
      setVoiceDirty(false);
      setError(null);
      setNotice(null);
    },
  });

  const { conflict, setConflict, submitSave, handleChooseConflictField, handleAdoptServerAll } =
    useGraphConflictFlow<NarrativeEntity, EntityDraft, EntityPatchCandidate, EntityPatchFieldKey>({
      kind: 'entity',
      diffPatch: diffEntityPatch,
      applyFieldToDraft: applyEntityFieldToDraft,
      draftFromItem: draftFromEntity,
      setDraft,
      setBaseItem: setBaseEntity,
      setSelectedId,
      setDirty,
      setSaving,
      setError,
      setNotice,
      editGenRef,
      clearConflictRef,
      onMutated: (rev) => onMutated(rev),
      createItem: async (candidate) => {
        const res = await callEndpoint(narrativeEndpoints.createEntity, {
          id: contentId,
          ...candidate,
        });
        return { item: res.entity, contentRevision: res.contentRevision };
      },
      updateItem: async (targetId, diff, base) => {
        const res = await callEndpoint(narrativeEndpoints.updateEntity, {
          id: contentId,
          entityId: targetId,
          ...diff.patch,
          ...(base ? { expectedUpdatedAt: base.updatedAt, baseFields: diff.baseFields } : {}),
        });
        return { item: res.entity, contentRevision: res.contentRevision };
      },
      formatCreateNotice: (entity) => `${entity.name} 항목을 추가했어요.`,
      formatUpdateNotice: (entity) => `${entity.name} 항목을 저장했어요.`,
      saveErrorFallback: '항목을 저장하지 못했어요.',
      resolveConflictCandidate: ({ base, latest, localCandidate, dirtySet, mergedFields }) => {
        const mergedVoiceProfile = dirtySet.has('voiceProfile')
          ? resolveEntityConflictVoiceProfile(
              base?.voiceProfile,
              latest.voiceProfile,
              localCandidate.voiceProfile,
              mergedFields
            )
          : structuredClone(latest.voiceProfile ?? {});
        return {
          ...localCandidate,
          voiceProfile: mergedVoiceProfile,
        };
      },
      mergeSpecialConflictField: ({
        draft: mergedDraft,
        currentDraft,
        field,
        dirtySet,
        base,
        latest,
        resolvedLocalCandidate,
      }) => {
        if (field !== 'voiceProfile') return undefined;
        // 3-way merge voiceProfile sub-fields so non-conflicting sub-field edits from another tab survive conflict re-save.
        const curClean = cleanVoiceProfile(currentDraft.voiceProfile);
        const nextVoiceProfile = dirtySet.has('voiceProfile')
          ? mergeVoiceProfileConflict(base?.voiceProfile, latest.voiceProfile, curClean)
          : structuredClone(latest.voiceProfile ?? {});
        return {
          ...mergedDraft,
          voiceProfile:
            !base && dirtySet.has('voiceProfile')
              ? structuredClone(resolvedLocalCandidate.voiceProfile)
              : nextVoiceProfile,
        };
      },
    });

  const filteredEntities = useMemo(() => {
    const q = search.trim().toLocaleLowerCase();
    return entities.filter((entity) => {
      if (kindFilter !== 'all' && entity.kind !== kindFilter) return false;
      if (!q) return true;
      return `${entity.name} ${entity.aliases.join(' ')} ${entity.slug}`
        .toLocaleLowerCase()
        .includes(q);
    });
  }, [entities, kindFilter, search]);

  const currentSeeds = useMemo(
    () => (currentEntity ? voiceSeeds.filter((s) => s.entityId === currentEntity.id) : []),
    [currentEntity, voiceSeeds]
  );

  const otherEntities = useMemo(
    () => entities.filter((e) => e.id !== currentEntity?.id && !e.archived),
    [entities, currentEntity]
  );

  async function saveEntity() {
    if (!draft || saving) return;
    const trimmedName = draft.name.trim();
    if (!trimmedName) {
      setError('항목 이름을 입력해 주세요.');
      return;
    }
    const resolvedSlug = draft.slug.trim()
      ? normalizeEntitySlug(draft.slug, 'item')
      : makeUniqueSlug(
          normalizeEntitySlug(trimmedName, `entry-${crypto.randomUUID().slice(0, 6)}`),
          takenSlugs
        );
    const candidate: EntityPatchCandidate = {
      slug: resolvedSlug,
      kind: draft.kind,
      name: trimmedName,
      aliases: [...new Set(draft.aliases.map((a) => a.trim()).filter(Boolean))],
      summaryMd: draft.summaryMd,
      sceneBriefMd: draft.sceneBriefMd,
      canonDetailMd: draft.canonDetailMd,
      voiceProfile: cleanVoiceProfile(draft.voiceProfile),
      projection: cleanProjection(draft.projection),
      archived: draft.archived,
    };
    const base =
      draft.id !== null
        ? baseEntity && baseEntity.id === draft.id
          ? baseEntity
          : currentEntity
        : null;
    await submitSave({ targetId: draft.id, candidate, base });
  }

  async function deleteCurrentEntity() {
    if (!currentEntity || deleting) return;
    setDeleting(true);
    setError(null);
    try {
      const res = await callEndpoint(narrativeEndpoints.deleteEntity, {
        id: contentId,
        entityId: currentEntity.id,
      });
      setConfirmDelete(false);
      setDirty(false);
      await onMutated(res.contentRevision, { deletedEntityId: currentEntity.id });
      setNotice(`${currentEntity.name} 항목을 삭제했어요.`);
    } catch (caught) {
      setError(toUiMessage(caught, '항목을 삭제하지 못했어요.'));
    } finally {
      setDeleting(false);
    }
  }

  if (entities.length === 0 && !draft) {
    return (
      <div data-testid="entity-graph-entities">
        <EmptyState
          className="native-empty"
          title="아직 등록한 인물이나 세계 항목이 없어요"
          actions={
            <button type="button" className="primary" onClick={startNewEntity}>
              <AddIcon size={18} aria-hidden="true" />
              {'첫 항목 추가'}
            </button>
          }
        >
          {
            '인물, 장소, 세력을 추가하면 장면에 맞춰 자동으로 문맥을 준비해 줘요. 항목 없이도 바로 집필을 시작할 수 있어요.'
          }
        </EmptyState>
      </div>
    );
  }

  const hasExtendedProse = Boolean(draft?.sceneBriefMd.trim() || draft?.canonDetailMd.trim());

  return (
    <div className="native-editor-split studio-entity-split" data-testid="entity-graph-entities">
      <div className="studio-mobile-switcher" aria-label="항목 전환">
        <select
          aria-label="편집할 항목 선택"
          value={selectedId ?? ''}
          onChange={(event) => {
            const targetId = event.target.value;
            if (targetId === '__new__') {
              startNewEntity();
              return;
            }
            const matched = entities.find((item) => item.id === targetId);
            if (matched) selectEntity(matched);
          }}
        >
          {selectedId === '__new__' && (
            <option value="__new__">{draft?.name.trim() || '새 항목 (작성 중)'}</option>
          )}
          {entities.map((entity) => (
            <option key={entity.id} value={entity.id}>
              {`${entity.name} (${formatEntityKindLabel(entity.kind)})`}
            </option>
          ))}
        </select>
        <button
          type="button"
          className="secondary"
          data-testid="entity-mobile-add-button"
          onClick={startNewEntity}
        >
          <AddIcon size={16} aria-hidden="true" />
          {'새 항목'}
        </button>
      </div>

      <div className="native-item-list studio-directory-rail">
        <div className="native-list-heading">
          <strong>{'인물과 항목'}</strong>
          <button
            type="button"
            className="secondary"
            data-testid="entity-add-button"
            onClick={startNewEntity}
          >
            <AddIcon size={16} aria-hidden="true" />
            {'새 항목'}
          </button>
        </div>

        <div className="entity-list-filters">
          <div className="studio-search-box">
            <SearchIcon size={14} aria-hidden="true" />
            <input
              type="search"
              aria-label="인물과 항목 검색"
              placeholder="이름이나 별칭으로 찾기"
              value={search}
              onChange={(event) => setSearch(event.target.value)}
            />
          </div>
          {presentKinds.length > 1 && (
            <div className="studio-kind-chips" role="group" aria-label="항목 종류 필터">
              <Chip aria-pressed={kindFilter === 'all'} onClick={() => setKindFilter('all')}>
                {`전체 ${formatNumber(entities.length)}`}
              </Chip>
              {presentKinds.map((kind) => (
                <Chip
                  key={kind}
                  aria-pressed={kindFilter === kind}
                  onClick={() => setKindFilter(kind)}
                >
                  {`${formatEntityKindLabel(kind)} ${formatNumber(kindCounts.get(kind) ?? 0)}`}
                </Chip>
              ))}
            </div>
          )}
        </div>

        {selectedId === '__new__' && (
          <button
            type="button"
            className="studio-entity-row"
            aria-current="true"
            onClick={() => {}}
          >
            <EntityAvatar
              name={draft?.name || '새'}
              kind={draft?.kind ?? 'character'}
              imagesById={imagesById}
              size="md"
            />
            <span className="studio-entity-row-body">
              <span className="entity-list-row-top">
                <strong>{draft?.name.trim() || '새 항목 (작성 중)'}</strong>
                <small>{draft ? formatEntityKindLabel(draft.kind) : '인물'}</small>
              </span>
            </span>
          </button>
        )}

        {filteredEntities.map((entity) => {
          const itemBadges = projectionBadges(entity.projection);
          return (
            <button
              key={entity.id}
              type="button"
              className="studio-entity-row"
              aria-current={selectedId === entity.id ? 'true' : undefined}
              onClick={() => selectEntity(entity)}
            >
              <EntityAvatar entity={entity} imagesById={imagesById} size="md" />
              <span className="studio-entity-row-body">
                <span className="entity-list-row-top">
                  <strong>{entity.name}</strong>
                  <small>{formatEntityKindLabel(entity.kind)}</small>
                </span>
                {(entity.archived ||
                  itemBadges.hasTranslation ||
                  itemBadges.hasIllustration ||
                  itemBadges.hasStoryUi) && (
                  <span className="entity-list-row-badges">
                    {entity.archived && <span className="studio-inline-tag">{'보관됨'}</span>}
                    {itemBadges.hasTranslation && (
                      <span className="studio-inline-tag">{'번역'}</span>
                    )}
                    {itemBadges.hasIllustration && (
                      <span className="studio-inline-tag">{'삽화'}</span>
                    )}
                    {itemBadges.hasStoryUi && <span className="studio-inline-tag">{'에셋'}</span>}
                  </span>
                )}
              </span>
            </button>
          );
        })}
      </div>

      {draft && (
        <div className="native-item-detail studio-detail-sheet" data-testid="entity-detail-form">
          {conflict && (
            <GraphConflictBanner
              entries={conflict.conflictingFields.map((field) => ({
                field,
                label: ENTITY_FIELD_LABELS[field] ?? field,
                localDisplay: formatEntityFieldValue(field, conflict.localCandidate[field]),
                serverDisplay: formatEntityFieldValue(field, conflict.latest[field]),
                selected: conflict.choices[field] ?? 'local',
              }))}
              busy={saving}
              onChooseField={handleChooseConflictField}
              onSaveMerged={() => void saveEntity()}
              onAdoptServerAll={handleAdoptServerAll}
              onDismissKeepEditing={() => setConflict(null)}
            />
          )}
          {error && <NoticeBanner tone="error">{error}</NoticeBanner>}
          <TransientNotice content={notice} />

          <fieldset className="native-form-fieldset" disabled={saving}>
            <div className="entity-detail-header studio-detail-bar">
              <EntityAvatar
                name={draft.name}
                kind={draft.kind}
                entity={{
                  name: draft.name,
                  kind: draft.kind,
                  projection: draft.projection,
                }}
                imagesById={imagesById}
                size="md"
              />
              <div className="entity-detail-header-inputs">
                <input
                  type="text"
                  aria-label="항목 이름"
                  maxLength={200}
                  placeholder="인물, 장소 또는 세력 이름"
                  value={draft.name}
                  onChange={(event) => {
                    const nextName = event.target.value;
                    patchDraft((current) => ({
                      ...current,
                      name: nextName,
                      slug:
                        current.id === null && !current.slugTouched
                          ? makeUniqueSlug(
                              normalizeEntitySlug(nextName, current.slug || 'entry'),
                              takenSlugs
                            )
                          : current.slug,
                    }));
                  }}
                />
                <select
                  aria-label="항목 종류"
                  value={
                    customKindMode ||
                    !(NARRATIVE_ENTITY_KINDS as readonly string[]).includes(draft.kind)
                      ? '__custom__'
                      : draft.kind
                  }
                  onChange={(event) => {
                    if (event.target.value === '__custom__') {
                      setCustomKindMode(true);
                      return;
                    }
                    setCustomKindMode(false);
                    patchDraft((current) => ({
                      ...current,
                      kind: event.target.value as NarrativeEntityKind,
                    }));
                  }}
                >
                  {NARRATIVE_ENTITY_KINDS.map((kind) => (
                    <option key={kind} value={kind}>
                      {formatEntityKindLabel(kind)}
                    </option>
                  ))}
                  <option value="__custom__">{'직접 입력…'}</option>
                </select>
                {(customKindMode ||
                  !(NARRATIVE_ENTITY_KINDS as readonly string[]).includes(draft.kind)) && (
                  <input
                    type="text"
                    aria-label="사용자 정의 항목 종류"
                    maxLength={40}
                    placeholder="예: spell, archive, clue"
                    value={
                      (NARRATIVE_ENTITY_KINDS as readonly string[]).includes(draft.kind)
                        ? ''
                        : draft.kind
                    }
                    onChange={(event) => {
                      const cleaned = event.target.value
                        .toLowerCase()
                        .replace(/[^a-z0-9_-]+/gu, '')
                        .replace(/^[-_]+/gu, '')
                        .slice(0, 40);
                      patchDraft((current) => ({
                        ...current,
                        kind: (cleaned || 'concept') as NarrativeEntityKind,
                      }));
                    }}
                  />
                )}
              </div>
              <div className="entity-detail-header-actions">
                <SaveButton
                  type="button"
                  className="primary"
                  label={draft.id === null ? '항목 추가' : '항목 저장'}
                  text={draft.id === null ? '추가' : '저장'}
                  disabled={saving || !draft.name.trim() || (draft.id !== null && !dirty)}
                  aria-busy={saving}
                  onClick={() => void saveEntity()}
                />
                {currentEntity && (
                  <button
                    type="button"
                    className="ghost"
                    disabled={saving || deleting}
                    onClick={() => setConfirmDelete(true)}
                  >
                    <DeleteIcon size={16} aria-hidden="true" />
                    {'삭제'}
                  </button>
                )}
              </div>
            </div>

            <div className="studio-section-block">
              <label>
                <span>{'별칭'}</span>
                <DelimitedListInput
                  placeholder="예: 서하, 한 팀장"
                  value={draft.aliases}
                  onChange={(aliases) => patchDraft((current) => ({ ...current, aliases }))}
                />
                <span className="entity-helper-text">
                  {'한 글자 별칭과 공용 호칭은 자동 등판에서 제외돼요.'}
                </span>
              </label>

              <div className="studio-prose-block">
                <div className="studio-field-head">
                  <label htmlFor={summaryId} className="studio-field-label">
                    {'핵심 요약'}
                  </label>
                  <span className="studio-char-count" aria-hidden="true">
                    {`${formatNumber(draft.summaryMd.length)}자`}
                  </span>
                </div>
                <textarea
                  id={summaryId}
                  className="studio-prose-area studio-prose-area-sm"
                  rows={3}
                  placeholder="공개 정체성 위주로 1~2문장 자유롭게 적어 보세요."
                  value={draft.summaryMd}
                  onChange={(event) =>
                    patchDraft((current) => ({ ...current, summaryMd: event.target.value }))
                  }
                />
                <p className="entity-helper-text">
                  {
                    '공개 설정은 인물의 인식과 관계없이 모델이 참고할 수 있어요. 숨겨야 할 진실은 ‘비밀과 인식’에 작성해 주세요.'
                  }
                </p>
              </div>
            </div>

            <details className="entity-disclosure studio-disclosure" open={hasExtendedProse}>
              <summary>
                <span>{'장면 상태와 상세 설정'}</span>
                {hasExtendedProse && (
                  <span className="studio-summary-meta">
                    {`${formatNumber(draft.sceneBriefMd.length + draft.canonDetailMd.length)}자`}
                  </span>
                )}
              </summary>
              <div className="entity-disclosure-body">
                <div className="studio-prose-block">
                  <div className="studio-field-head">
                    <label htmlFor={sceneBriefId} className="studio-field-label">
                      {'장면 상태'}
                    </label>
                    <span className="studio-char-count" aria-hidden="true">
                      {`${formatNumber(draft.sceneBriefMd.length)}자`}
                    </span>
                  </div>
                  <textarea
                    id={sceneBriefId}
                    className="studio-prose-area studio-prose-area-sm"
                    rows={4}
                    placeholder="현재 장면에서의 태도, 처지, 동기를 자유롭게 적어 보세요."
                    value={draft.sceneBriefMd}
                    onChange={(event) =>
                      patchDraft((current) => ({ ...current, sceneBriefMd: event.target.value }))
                    }
                  />
                </div>

                <div className="studio-prose-block">
                  <div className="studio-field-head">
                    <label htmlFor={canonDetailId} className="studio-field-label">
                      {'상세 설정'}
                    </label>
                    <span className="studio-char-count" aria-hidden="true">
                      {`${formatNumber(draft.canonDetailMd.length)}자`}
                    </span>
                  </div>
                  <textarea
                    id={canonDetailId}
                    className="studio-prose-area"
                    rows={6}
                    placeholder="배경, 과거, 습관 등 깊이 참고할 설정을 적어 두세요."
                    value={draft.canonDetailMd}
                    onChange={(event) =>
                      patchDraft((current) => ({ ...current, canonDetailMd: event.target.value }))
                    }
                  />
                </div>

                <label>
                  <span>{'세부 식별자'}</span>
                  <input
                    type="text"
                    maxLength={100}
                    spellCheck={false}
                    value={draft.slug}
                    onChange={(event) =>
                      patchDraft((current) => ({
                        ...current,
                        slug: event.target.value,
                        slugTouched: true,
                      }))
                    }
                  />
                </label>
                <label className="studio-inline-check">
                  <input
                    type="checkbox"
                    checked={draft.archived}
                    onChange={(event) =>
                      patchDraft((current) => ({
                        ...current,
                        archived: event.target.checked,
                      }))
                    }
                  />
                  <span>{'이 항목 보관 (기본 등장, 선택 목록에서 숨김)'}</span>
                </label>
              </div>
            </details>

            <EntityVoiceSection
              key={draft.id ?? '__new__'}
              contentId={contentId}
              entityId={currentEntity?.id ?? null}
              voiceProfile={draft.voiceProfile}
              seeds={currentSeeds}
              otherEntities={otherEntities}
              entityNameById={entityNameById}
              epistemics={epistemics}
              onChangeVoiceProfile={(updater) =>
                patchDraft((current) => ({
                  ...current,
                  voiceProfile: updater(current.voiceProfile),
                }))
              }
              onMutated={(rev) => onMutated(rev)}
              onNotice={setNotice}
              onDirtyChange={setVoiceDirty}
            />

            <EntityProjectionSection
              slug={draft.slug}
              projection={draft.projection}
              images={images}
              onChange={(updater) =>
                patchDraft((current) => ({
                  ...current,
                  projection: updater(current.projection),
                }))
              }
            />
          </fieldset>

          <ConfirmDialog
            open={confirmDelete}
            title="항목 삭제"
            body={`${currentEntity?.name ?? ''} 항목을 삭제할까요? 연결된 관계, 말투 예문, 비밀 인식 항목도 함께 정리돼요.`}
            action="삭제"
            busy={deleting}
            onCancel={() => setConfirmDelete(false)}
            onConfirm={() => void deleteCurrentEntity()}
          />
          <ConfirmDialog
            open={pendingSwitch !== null}
            title="저장하지 않은 항목 변경이 있어요"
            body="다른 항목으로 이동하면 지금 입력 중인 내용이 저장되지 않고 사라져요."
            action="저장하지 않고 이동"
            onCancel={cancelPendingSwitch}
            onConfirm={confirmPendingSwitch}
          />
        </div>
      )}
    </div>
  );
}
