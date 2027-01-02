import { useEffect, useId, useMemo, useRef, useState } from 'react';
import type { NarrativeEntity } from '../../../core/narrative-entities.js';
import { extractNativeMediaTokens } from '../../../core/native-media.js';
import { buildNativeVisualCatalog, resolveNativeVisualCue } from '../../../core/native-visuals.js';
import {
  NATIVE_WORK_MAX_OPENINGS,
  type NativeOpening,
  type NativeOpeningCard,
  type NativeWork,
} from '../../../core/native-work.js';
import {
  collectOpeningLanguages,
  hasOpeningGalleryCards,
  normalizeOpeningLanguage,
  resolveOpeningCoverImage,
  visiblePickerOpenings,
} from '../../../core/opening-gallery.js';
import { packageImageBlobUrl, type PackageImage } from '../../../core/package-images.js';
import { NATIVE_WORK_FORMAT, type Content } from '../../../core/product.js';
import type { ReadingImageAliases } from '../../../core/reading-markdown.js';
import { formatNumber } from '../../lib/format.js';
import { Badge } from '../../ui/Badge.js';
import { Chip } from '../../ui/Chip.js';
import { CodeField } from '../../ui/CodeField.js';
import { codeFieldName } from '../../ui/code-field-reveal.js';
import { ConfirmDialog } from '../../ui/ConfirmDialog.js';
import { DelimitedListInput } from '../../ui/DelimitedListInput.js';
import { EmptyState } from '../../ui/EmptyState.js';
import { IconButton } from '../../ui/IconButton.js';
import { SegmentedControl } from '../../ui/SegmentedControl.js';
import { ToggleRow } from '../../ui/ToggleRow.js';
import {
  AddIcon,
  CardsIcon,
  CopyIcon,
  DeleteIcon,
  DownIcon,
  PromptIcon,
  SearchIcon,
  UpIcon,
} from '../../ui/ui-icons.js';
import { Prose } from '../reader/Prose.js';
import { SceneStage, type SceneStageActorInput } from '../reader/visuals/SceneStage.js';
import '../reader/visuals/reader-visuals.css';
import { useStudioItem } from './EditorStudio.js';
import { NativeOpeningCardFields } from './NativeOpeningCardFields.js';
import { OpeningCoverMedia } from './OpeningCoverMedia.js';
import { OpeningGallery } from './OpeningGallery.js';
import { VISUAL_ATMOSPHERE_LABELS, VISUAL_PRESET_MODE_LABELS } from './visual-labels.js';

function toggleId(list: readonly string[], id: string): string[] {
  return list.includes(id) ? list.filter((item) => item !== id) : [...list, id];
}

export function NativeWorkOpeningsPanel({
  saved,
  title,
  description,
  work,
  activeEntities,
  characters,
  locations,
  focus = null,
  onChangeWork,
}: {
  saved: { id: string; revision: number } | null;
  title: string;
  description: string;
  work: NativeWork;
  activeEntities: readonly NarrativeEntity[];
  characters: readonly NarrativeEntity[];
  locations: readonly NarrativeEntity[];
  focus?: { index: number; epoch: number } | null;
  onChangeWork: (updater: (current: NativeWork) => NativeWork) => void;
}) {
  const openingBodyId = useId();
  const defaultOpeningSelectId = useId();
  const [selectedOpeningId, setSelectedOpeningId] = useState<string>(
    () => work.openings[0]?.id ?? ''
  );
  const [openingSearch, setOpeningSearch] = useState('');
  const [openingLangFilter, setOpeningLangFilter] = useState<string>('all');
  const [openingView, setOpeningView] = useState<'write' | 'preview'>('write');
  const [galleryPreviewOpen, setGalleryPreviewOpen] = useState(false);
  const [pendingDeleteOpening, setPendingDeleteOpening] = useState<NativeOpening | null>(null);

  const focusEpoch = focus?.epoch;
  const focusIndex = focus?.index;
  const lastFocusEpoch = useRef<number | undefined>(undefined);
  useEffect(() => {
    if (
      focusEpoch === undefined ||
      focusIndex === undefined ||
      lastFocusEpoch.current === focusEpoch
    )
      return;
    lastFocusEpoch.current = focusEpoch;
    const target = work.openings[focusIndex];
    if (target) {
      setSelectedOpeningId(target.id);
      setOpeningView('write');
    }
  }, [focusEpoch, focusIndex, work.openings]);

  const selectedOpening =
    work.openings.find((item) => item.id === selectedOpeningId) ?? work.openings[0] ?? null;
  const selectedOpeningIndex = selectedOpening
    ? work.openings.findIndex((item) => item.id === selectedOpening.id)
    : -1;
  const isFiltered = Boolean(openingSearch.trim() || openingLangFilter !== 'all');
  useStudioItem(
    selectedOpeningIndex >= 0 ? selectedOpeningIndex : null,
    selectedOpening?.title || selectedOpening?.id || ''
  );

  const presetEntries = useMemo(
    () => Object.entries(work.visuals?.presets ?? {}),
    [work.visuals?.presets]
  );
  const imageById = useMemo(
    () => new Map<string, PackageImage>(work.images.map((image) => [image.id, image])),
    [work.images]
  );
  const entityById = useMemo(
    () => new Map<string, NarrativeEntity>(activeEntities.map((entity) => [entity.id, entity])),
    [activeEntities]
  );
  const selectedPreset =
    selectedOpening?.visualPresetId && work.visuals?.presets
      ? work.visuals.presets[selectedOpening.visualPresetId]
      : undefined;
  const presetPreviewData = useMemo(() => {
    if (!selectedPreset) return null;
    const backdropImage = selectedPreset.backdropImageId
      ? imageById.get(selectedPreset.backdropImageId)
      : undefined;
    const backdropMeta = backdropImage ? work.visuals?.assets?.[backdropImage.id] : undefined;
    const backdrop = backdropImage
      ? {
          url: packageImageBlobUrl(backdropImage.blobHash),
          alt: backdropMeta?.alt || backdropImage.title,
          framing: backdropMeta?.framing,
        }
      : undefined;
    const rawActors = selectedPreset.actors ?? [];
    const focusEntityIndex = selectedPreset.focusEntityId
      ? rawActors.findIndex(
          (actor) =>
            (actor.entityId ?? work.visuals?.assets?.[actor.imageId]?.entityId) ===
            selectedPreset.focusEntityId
        )
      : -1;
    const actors: SceneStageActorInput[] = [];
    const actorLabels: string[] = [];
    let focusIndex: number | undefined;
    for (let i = 0; i < rawActors.length; i++) {
      const entry = rawActors[i]!;
      const image = imageById.get(entry.imageId);
      const meta = image ? work.visuals?.assets?.[image.id] : undefined;
      const entityId = entry.entityId ?? meta?.entityId;
      const entity = entityId ? entityById.get(entityId) : undefined;
      const baseLabel = entity?.name || image?.title || entry.imageId;
      const isFocused =
        (focusEntityIndex >= 0 ? focusEntityIndex : selectedPreset.focusIndex) === i;
      if (isFocused && focusIndex === undefined && image) {
        focusIndex = actors.length;
      }
      actorLabels.push(isFocused ? `${baseLabel} (초점)` : baseLabel);
      if (image) {
        actors.push({
          slotKey: `img:${image.id}:${i}`,
          url: packageImageBlobUrl(image.blobHash),
          label: baseLabel,
          alt: meta?.alt || baseLabel,
          expression: meta?.expression,
          framing: meta?.framing,
        });
      }
    }
    return {
      backdropImage,
      backdrop,
      actors,
      actorLabels,
      focusIndex,
      mode: selectedPreset.mode ?? 'stage',
      atmosphere:
        selectedPreset.atmosphere ?? work.presentation?.reader?.stage?.atmosphere ?? 'clear',
    };
  }, [
    selectedPreset,
    imageById,
    entityById,
    work.visuals?.assets,
    work.presentation?.reader?.stage?.atmosphere,
  ]);

  const openingLanguages = useMemo(() => collectOpeningLanguages(work.openings), [work.openings]);
  const filteredOpenings = useMemo(() => {
    const q = openingSearch.trim().toLocaleLowerCase();
    return work.openings.filter((opening) => {
      if (
        openingLangFilter !== 'all' &&
        normalizeOpeningLanguage(opening.card?.language) !== openingLangFilter
      ) {
        return false;
      }
      if (!q) return true;
      return `${opening.title} ${opening.textMd} ${opening.card?.group ?? ''}`
        .toLocaleLowerCase()
        .includes(q);
    });
  }, [work.openings, openingSearch, openingLangFilter]);

  const liveContentForGallery = useMemo<Content>(
    () => ({
      format: NATIVE_WORK_FORMAT,
      id: saved?.id ?? 'new-work',
      revision: saved?.revision ?? 1,
      kind: 'bot',
      title,
      description,
      work,
    }),
    [saved?.id, saved?.revision, title, description, work]
  );

  const { openingImageAliases, allowedInlineUrls } = useMemo(() => {
    const eligibleImages = work.images.filter((image) => {
      if (image.allowedUse === 'profile') return false;
      const meta = work.visuals?.assets?.[image.id];
      if (meta?.use === 'hidden') return false;
      return true;
    });
    const catalog = buildNativeVisualCatalog({
      images: eligibleImages,
      visuals: work.visuals,
      entities: activeEntities,
      audience: 'studio',
      portraitImageId: work.portraitImageId,
      botAssetsEnabled: true,
    });
    const aliases: Record<string, string | null> = Object.fromEntries(catalog.urlMap.entries());
    const urls = new Set<string>(catalog.allowedUrls);
    if (selectedOpening?.textMd) {
      for (const token of extractNativeMediaTokens(selectedOpening.textMd, { kinds: ['image'] })) {
        const key = token.alias.trim().toLowerCase();
        if (!key || Object.hasOwn(aliases, key)) continue;
        const resolved = resolveNativeVisualCue(catalog, token.alias);
        if (resolved) {
          aliases[key] = resolved.url;
          urls.add(resolved.url);
        }
      }
    }
    return {
      openingImageAliases: aliases as ReadingImageAliases,
      allowedInlineUrls: [...urls],
    };
  }, [work.images, work.visuals, work.portraitImageId, activeEntities, selectedOpening?.textMd]);

  function addOpening() {
    if (work.openings.length >= NATIVE_WORK_MAX_OPENINGS) return;
    const id = `opening-${crypto.randomUUID().slice(0, 8)}`;
    const nextOpening: NativeOpening = {
      id,
      title: `첫 장면 ${work.openings.length + 1}`,
      textMd: '',
    };
    onChangeWork((current) => ({ ...current, openings: [...current.openings, nextOpening] }));
    setSelectedOpeningId(id);
  }

  function updateOpening(id: string, updater: (opening: NativeOpening) => NativeOpening) {
    onChangeWork((current) => ({
      ...current,
      openings: current.openings.map((item) => (item.id === id ? updater(item) : item)),
    }));
  }

  function updateOpeningCard(id: string, updater: (card: NativeOpeningCard) => NativeOpeningCard) {
    updateOpening(id, (current) => {
      const nextCard = updater({ ...(current.card ?? {}) });
      if (nextCard.routeId === '') delete nextCard.routeId;
      if (nextCard.language === '') delete nextCard.language;
      if (nextCard.group === '') delete nextCard.group;
      if (nextCard.coverImageId === '') delete nextCard.coverImageId;
      if (nextCard.summary === '') delete nextCard.summary;
      if (!nextCard.tags?.length) delete nextCard.tags;
      if (nextCard.recommended !== true) delete nextCard.recommended;
      if (Object.keys(nextCard).length === 0) {
        const { card: _removed, ...rest } = current;
        return rest;
      }
      return { ...current, card: nextCard };
    });
  }

  function removeOpening(id: string) {
    const remaining = work.openings.filter((item) => item.id !== id);
    onChangeWork((current) => {
      const next: NativeWork = {
        ...current,
        openings: current.openings.filter((item) => item.id !== id),
      };
      if (next.defaultOpeningId === id) delete next.defaultOpeningId;
      return next;
    });
    setSelectedOpeningId(remaining[0]?.id ?? '');
  }

  function moveOpening(id: string, delta: -1 | 1) {
    const from = work.openings.findIndex((item) => item.id === id);
    const to = from + delta;
    if (from < 0 || to < 0 || to >= work.openings.length) return;
    onChangeWork((current) => {
      const list = [...current.openings];
      const [moved] = list.splice(from, 1);
      if (!moved) return current;
      list.splice(to, 0, moved);
      return { ...current, openings: list };
    });
  }

  function duplicateOpening(target: NativeOpening) {
    if (work.openings.length >= NATIVE_WORK_MAX_OPENINGS) return;
    const id = `opening-${crypto.randomUUID().slice(0, 8)}`;
    const copy: NativeOpening = {
      ...structuredClone(target),
      id,
      title: `${target.title || '첫 장면'} 사본`.slice(0, 200),
    };
    if (copy.card?.routeId && copy.card?.language) {
      delete copy.card.routeId;
      if (Object.keys(copy.card).length === 0) delete copy.card;
    }
    const at = work.openings.findIndex((item) => item.id === target.id);
    onChangeWork((current) => {
      const list = [...current.openings];
      list.splice(at >= 0 ? at + 1 : list.length, 0, copy);
      return { ...current, openings: list };
    });
    setSelectedOpeningId(id);
  }

  return (
    <>
      <div className="studio-openings-topbar">
        <div className="studio-openings-default-group">
          <div className="studio-inline-select-row">
            <label htmlFor={defaultOpeningSelectId} className="studio-inline-select-heading">
              {'기본 첫 장면'}
            </label>
            <select
              id={defaultOpeningSelectId}
              aria-label="기본 첫 장면"
              value={work.defaultOpeningId === null ? '__none__' : (work.defaultOpeningId ?? '')}
              onChange={(event) => {
                const raw = event.target.value;
                onChangeWork((current) => {
                  const next: NativeWork = { ...current };
                  if (raw === '') delete next.defaultOpeningId;
                  else if (raw === '__none__') next.defaultOpeningId = null;
                  else next.defaultOpeningId = raw;
                  return next;
                });
              }}
            >
              <option value="">{'첫 번째 장면 자동 선택'}</option>
              <option value="__none__">{'첫 메시지 없이 시작'}</option>
              {work.openings.map((opening) => (
                <option key={opening.id} value={opening.id}>
                  {opening.hidden
                    ? `${opening.title || opening.id} (숨김)`
                    : opening.title || opening.id}
                </option>
              ))}
            </select>
          </div>
        </div>
        {work.openings.length > 0 && (
          <button
            type="button"
            className="secondary studio-gallery-preview-btn"
            aria-pressed={galleryPreviewOpen}
            data-testid="opening-gallery-preview-toggle"
            onClick={() => setGalleryPreviewOpen((prev) => !prev)}
          >
            <CardsIcon size={16} aria-hidden="true" />
            <span>{galleryPreviewOpen ? '갤러리 미리보기 닫기' : '갤러리 미리보기'}</span>
          </button>
        )}
      </div>

      {galleryPreviewOpen &&
        work.openings.length > 0 &&
        (() => {
          const visibleOpenings = visiblePickerOpenings(work.openings);
          const hiddenCount = work.openings.length - visibleOpenings.length;
          return (
            <section
              className="studio-openings-gallery-stage"
              aria-label="첫 장면 갤러리 실시간 미리보기"
              data-testid="studio-opening-gallery-preview"
            >
              {visibleOpenings.length === 0 ? (
                <p className="entity-helper-text">
                  {
                    '모든 첫 장면이 숨김 상태라 새 채팅 목록과 갤러리에 표시되지 않아요. 기본 첫 장면 설정이나 스크립트(selectOpening)로 바로 진입할 수 있어요.'
                  }
                </p>
              ) : (
                <>
                  {hiddenCount > 0 && (
                    <p className="entity-helper-text">
                      {`숨김 처리된 첫 장면 ${formatNumber(hiddenCount)}개는 새 채팅 목록과 갤러리에서 제외돼요.${visibleOpenings.length === 1 ? ' 보이는 첫 장면이 1개뿐이라 일반 새 채팅은 모달 없이 바로 시작해요.' : ''}`}
                    </p>
                  )}
                  {!hasOpeningGalleryCards(work.openings, { allowSingle: true }) && (
                    <p className="entity-helper-text">
                      {
                        '아직 갤러리 카드 설정이 비어 있어 목록형으로 표시돼요. 아래의 ‘갤러리 카드 설정’에서 커버나 요약을 채우면 화보형 카드 그리드로 전환돼요.'
                      }
                    </p>
                  )}
                  <OpeningGallery
                    content={liveContentForGallery}
                    value={selectedOpening?.id ?? ''}
                    onChange={(nextId) => {
                      if (nextId) setSelectedOpeningId(nextId);
                    }}
                    allowBlank={false}
                    allowSingleCardGallery
                    renderPreview={({ id }) => {
                      const targetOpening = work.openings.find((item) => item.id === id);
                      if (!targetOpening || !targetOpening.textMd.trim()) {
                        return <p className="entity-helper-text">{'본문이 비어 있어요.'}</p>;
                      }
                      return (
                        <>
                          {work.scripts ? (
                            <p className="entity-helper-text">
                              {
                                '편집 중인 초안 본문이에요. 작품 스크립트 효과는 저장 후 새 채팅에서 반영돼요.'
                              }
                            </p>
                          ) : null}
                          <Prose
                            text={targetOpening.textMd}
                            imageAliases={openingImageAliases}
                            allowedImageUrls={allowedInlineUrls}
                          />
                        </>
                      );
                    }}
                    testId="studio-live-opening-gallery"
                  />
                </>
              )}
            </section>
          );
        })()}

      {work.openings.length === 0 ? (
        <div className="native-section-body">
          <EmptyState
            className="native-empty"
            title="등록한 첫 장면이 없어요"
            actions={
              <button type="button" className="primary" onClick={addOpening}>
                <AddIcon size={18} aria-hidden="true" />
                {'첫 장면 추가'}
              </button>
            }
          >
            {'비워 두면 자유 시작으로 열려요.'}
          </EmptyState>
        </div>
      ) : (
        <div className="native-editor-split studio-entity-split">
          <div className="studio-mobile-switcher" aria-label="첫 장면 전환">
            <select
              aria-label="편집할 첫 장면 선택"
              value={selectedOpening?.id ?? ''}
              onChange={(event) => setSelectedOpeningId(event.target.value)}
            >
              {work.openings.map((opening) => (
                <option key={opening.id} value={opening.id}>
                  {opening.hidden
                    ? `${opening.title || '제목 없음'} (숨김)`
                    : opening.title || '제목 없음'}
                </option>
              ))}
            </select>
            <button
              type="button"
              className="secondary"
              disabled={work.openings.length >= NATIVE_WORK_MAX_OPENINGS}
              data-testid="opening-mobile-add-button"
              onClick={addOpening}
            >
              <AddIcon size={16} aria-hidden="true" />
              {'추가'}
            </button>
          </div>

          <div className="native-item-list studio-directory-rail">
            <div className="native-list-heading">
              <strong>{'첫 장면'}</strong>
              <button
                type="button"
                className="secondary"
                disabled={work.openings.length >= NATIVE_WORK_MAX_OPENINGS}
                onClick={addOpening}
              >
                <AddIcon size={16} aria-hidden="true" />
                {'추가'}
              </button>
            </div>

            {(work.openings.length > 4 || isFiltered) && (
              <div className="entity-list-filters">
                <div className="studio-search-box">
                  <SearchIcon size={14} aria-hidden="true" />
                  <input
                    type="search"
                    aria-label="첫 장면 검색"
                    placeholder="제목이나 본문으로 찾기"
                    value={openingSearch}
                    onChange={(event) => setOpeningSearch(event.target.value)}
                  />
                </div>
                {openingLanguages.length > 1 && (
                  <div className="studio-kind-chips" role="group" aria-label="언어 필터">
                    <Chip
                      aria-pressed={openingLangFilter === 'all'}
                      onClick={() => setOpeningLangFilter('all')}
                    >
                      {'전체'}
                    </Chip>
                    {openingLanguages.map((lang) => (
                      <Chip
                        key={lang.code}
                        aria-pressed={openingLangFilter === lang.code}
                        onClick={() => setOpeningLangFilter(lang.code)}
                      >
                        {lang.label}
                      </Chip>
                    ))}
                  </div>
                )}
              </div>
            )}

            {filteredOpenings.map((opening) => {
              const cover = resolveOpeningCoverImage(work, opening);
              return (
                <button
                  key={opening.id}
                  type="button"
                  className="studio-opening-row"
                  aria-current={selectedOpening?.id === opening.id ? 'true' : undefined}
                  onClick={() => setSelectedOpeningId(opening.id)}
                >
                  <span className="studio-opening-thumb" aria-hidden="true">
                    {cover ? (
                      <OpeningCoverMedia src={cover.thumbnailUrl} alt="" />
                    ) : (
                      <PromptIcon size={14} />
                    )}
                  </span>
                  <span className="studio-opening-row-body">
                    <span className="native-opening-row-head">
                      <strong className="studio-opening-row-title">
                        {opening.title || '제목 없음'}
                      </strong>
                      {(work.defaultOpeningId === opening.id ||
                        opening.hidden ||
                        opening.card?.language ||
                        opening.card?.recommended ||
                        opening.visualPresetId) && (
                        <span className="native-opening-row-badges">
                          {work.defaultOpeningId === opening.id && (
                            <Badge tone="accent">{'기본'}</Badge>
                          )}
                          {opening.hidden && <span className="studio-inline-tag">{'숨김'}</span>}
                          {opening.card?.language && (
                            <span className="studio-inline-tag">{opening.card.language}</span>
                          )}
                          {opening.card?.recommended && (
                            <span className="studio-inline-tag">{'추천'}</span>
                          )}
                          {opening.visualPresetId && (
                            <span className="studio-inline-tag">{'프리셋'}</span>
                          )}
                        </span>
                      )}
                    </span>
                    <small className="studio-opening-excerpt">
                      {opening.textMd.trim()
                        ? `${opening.textMd.trim().slice(0, 40)}…`
                        : '본문 비어 있음'}
                    </small>
                  </span>
                </button>
              );
            })}
          </div>

          {selectedOpening && (
            <div className="native-item-detail studio-detail-sheet">
              <div className="native-detail-heading studio-detail-bar">
                <h3>{selectedOpening.title || '첫 장면'}</h3>
                <div className="form-actions">
                  <IconButton
                    className="ghost"
                    icon={UpIcon}
                    size={16}
                    label="첫 장면 위로 이동"
                    disabled={isFiltered || selectedOpeningIndex <= 0}
                    onClick={() => moveOpening(selectedOpening.id, -1)}
                  />
                  <IconButton
                    className="ghost"
                    icon={DownIcon}
                    size={16}
                    label="첫 장면 아래로 이동"
                    disabled={
                      isFiltered ||
                      selectedOpeningIndex < 0 ||
                      selectedOpeningIndex >= work.openings.length - 1
                    }
                    onClick={() => moveOpening(selectedOpening.id, 1)}
                  />
                  <button
                    type="button"
                    className="ghost"
                    disabled={work.openings.length >= NATIVE_WORK_MAX_OPENINGS}
                    onClick={() => duplicateOpening(selectedOpening)}
                  >
                    <CopyIcon size={16} aria-hidden="true" />
                    {'복제'}
                  </button>
                  <button
                    type="button"
                    className="ghost"
                    onClick={() => {
                      if (
                        selectedOpening.textMd.trim() ||
                        selectedOpening.card ||
                        selectedOpening.visualPresetId
                      ) {
                        setPendingDeleteOpening(selectedOpening);
                      } else {
                        removeOpening(selectedOpening.id);
                      }
                    }}
                  >
                    <DeleteIcon size={16} aria-hidden="true" />
                    {'삭제'}
                  </button>
                </div>
              </div>
              <label>
                <span>{'제목'}</span>
                <input
                  type="text"
                  maxLength={200}
                  value={selectedOpening.title}
                  onChange={(event) =>
                    updateOpening(selectedOpening.id, (current) => ({
                      ...current,
                      title: event.target.value,
                    }))
                  }
                />
              </label>

              <ToggleRow
                label="새 채팅 목록에서 숨김"
                description="갤러리에서도 숨겨요. 런처와 스크립트에서는 계속 사용할 수 있어요."
                checked={Boolean(selectedOpening.hidden)}
                onChange={(checked) =>
                  updateOpening(selectedOpening.id, (current) => {
                    if (checked) return { ...current, hidden: true };
                    const { hidden: _removed, ...rest } = current;
                    return rest;
                  })
                }
              />

              <div className="studio-prose-block">
                <div className="studio-field-head">
                  <label htmlFor={openingBodyId} className="studio-field-label">
                    {'본문'}
                  </label>
                  <div className="studio-field-head-right">
                    <span className="studio-char-count" aria-hidden="true">
                      {`${formatNumber(selectedOpening.textMd.length)}자`}
                    </span>
                    <SegmentedControl<'write' | 'preview'>
                      label="첫 장면 본문 보기 방식"
                      size="compact"
                      value={openingView}
                      options={[
                        { value: 'write', label: '작성' },
                        { value: 'preview', label: '미리보기' },
                      ]}
                      onChange={setOpeningView}
                    />
                  </div>
                </div>
                {openingView === 'write' ? (
                  <CodeField
                    id={openingBodyId}
                    language="markdown"
                    font="body"
                    name={codeFieldName(
                      'openings',
                      selectedOpeningIndex >= 0 ? selectedOpeningIndex : null,
                      'textMd'
                    )}
                    aria-label="첫 장면 본문"
                    className="native-main-text studio-prose-area"
                    value={selectedOpening.textMd}
                    placeholder="첫 장면에 표시할 본문"
                    onChange={(textMd) =>
                      updateOpening(selectedOpening.id, (current) => ({
                        ...current,
                        textMd,
                      }))
                    }
                  />
                ) : (
                  <div
                    className="studio-prose-preview"
                    aria-label="첫 장면 본문 미리보기"
                    data-testid="opening-prose-preview"
                  >
                    {selectedOpening.textMd.trim() ? (
                      <Prose
                        text={selectedOpening.textMd}
                        imageAliases={openingImageAliases}
                        allowedImageUrls={allowedInlineUrls}
                      />
                    ) : (
                      <p className="entity-helper-text">{'본문이 비어 있어요.'}</p>
                    )}
                  </div>
                )}
              </div>

              <NativeOpeningCardFields
                opening={selectedOpening}
                images={work.images}
                portraitImageId={work.portraitImageId}
                visuals={work.visuals}
                onChangeCard={(updater) => updateOpeningCard(selectedOpening.id, updater)}
              />

              <div
                className="studio-opening-visual-preset"
                data-testid="opening-visual-preset-section"
              >
                <label>
                  <span>{'시각 프리셋'}</span>
                  <select
                    aria-label="시각 프리셋"
                    value={selectedOpening.visualPresetId ?? ''}
                    onChange={(event) => {
                      const presetId = event.target.value;
                      updateOpening(selectedOpening.id, (current) => {
                        if (presetId) return { ...current, visualPresetId: presetId };
                        const { visualPresetId: _removed, ...rest } = current;
                        return rest;
                      });
                    }}
                  >
                    <option value="">{'없음'}</option>
                    {presetEntries.map(([id, preset]) => (
                      <option key={id} value={id}>
                        {`${id} (${VISUAL_PRESET_MODE_LABELS[preset.mode ?? 'stage']})`}
                      </option>
                    ))}
                  </select>
                </label>

                {presetEntries.length === 0 ? (
                  <p className="entity-helper-text">
                    {
                      '표현과 UI → 첫 장면 시각 프리셋에서 배경과 인물을 배치한 뒤 여기에 연결하세요.'
                    }
                  </p>
                ) : presetPreviewData && selectedPreset ? (
                  <div
                    className="studio-opening-preset-preview"
                    data-testid="opening-visual-preset-preview"
                  >
                    {presetPreviewData.mode !== 'none' &&
                      (presetPreviewData.backdrop || presetPreviewData.actors.length > 0) && (
                        <div className="studio-opening-preset-stage">
                          <SceneStage
                            mode="embedded"
                            backdrop={presetPreviewData.backdrop}
                            actors={presetPreviewData.actors}
                            focus={presetPreviewData.focusIndex}
                            atmosphere={presetPreviewData.atmosphere}
                            aspect={work.presentation?.reader?.stage?.aspect ?? '16:9'}
                            framing={work.presentation?.reader?.stage?.framing ?? 'knee'}
                            locationName={presetPreviewData.backdropImage?.title}
                          />
                        </div>
                      )}
                    <dl className="studio-opening-preset-meta">
                      <div className="studio-opening-preset-meta-row">
                        <dt>{'모드'}</dt>
                        <dd>
                          {VISUAL_PRESET_MODE_LABELS[presetPreviewData.mode]}
                          {selectedPreset.atmosphere
                            ? `, ${VISUAL_ATMOSPHERE_LABELS[selectedPreset.atmosphere]}`
                            : ''}
                        </dd>
                      </div>
                      <div className="studio-opening-preset-meta-row">
                        <dt>{'배경'}</dt>
                        <dd>
                          {presetPreviewData.backdropImage
                            ? presetPreviewData.backdropImage.title ||
                              presetPreviewData.backdropImage.id
                            : '없음'}
                        </dd>
                      </div>
                      <div className="studio-opening-preset-meta-row">
                        <dt>{'등장 스탠딩'}</dt>
                        <dd>
                          {presetPreviewData.actorLabels.length > 0
                            ? `${formatNumber(presetPreviewData.actorLabels.length)}명 (${presetPreviewData.actorLabels.join(', ')})`
                            : '없음'}
                        </dd>
                      </div>
                    </dl>
                  </div>
                ) : null}
              </div>

              <details className="native-advanced studio-disclosure">
                <summary>{'첫 장면 연출 설정 (선택)'}</summary>
                <div className="entity-disclosure-body">
                  {(characters.length > 0 ||
                    Boolean(selectedOpening.staging?.focalEntityId) ||
                    Boolean(selectedOpening.staging?.presentIds?.length) ||
                    Boolean(selectedOpening.staging?.absentIds?.length)) && (
                    <>
                      <label>
                        <span>{'초점 인물'}</span>
                        <select
                          value={selectedOpening.staging?.focalEntityId ?? ''}
                          onChange={(event) => {
                            const focalId = event.target.value;
                            updateOpening(selectedOpening.id, (current) => {
                              const staging = { ...(current.staging ?? {}) };
                              if (focalId) staging.focalEntityId = focalId;
                              else delete staging.focalEntityId;
                              return { ...current, staging };
                            });
                          }}
                        >
                          <option value="">{'자동'}</option>
                          {selectedOpening.staging?.focalEntityId &&
                            !characters.some(
                              (entity) => entity.id === selectedOpening.staging?.focalEntityId
                            ) && (
                              <option value={selectedOpening.staging.focalEntityId}>
                                {`${selectedOpening.staging.focalEntityId} (보관 또는 누락)`}
                              </option>
                            )}
                          {characters.map((entity) => (
                            <option key={entity.id} value={entity.id}>
                              {entity.name}
                            </option>
                          ))}
                        </select>
                      </label>
                      <div className="native-form-stack">
                        <span className="entity-helper-text">{'함께 있는 인물'}</span>
                        <div className="native-chip-picker">
                          {[
                            ...characters,
                            ...(selectedOpening.staging?.presentIds ?? [])
                              .filter((id) => !characters.some((e) => e.id === id))
                              .map((id) => ({ id, name: `${id} (해제 가능)` })),
                          ].map((entity) => {
                            const present = (selectedOpening.staging?.presentIds ?? []).includes(
                              entity.id
                            );
                            return (
                              <Chip
                                key={entity.id}
                                aria-pressed={present}
                                onClick={() =>
                                  updateOpening(selectedOpening.id, (current) => {
                                    const staging = { ...(current.staging ?? {}) };
                                    const nextPresent = toggleId(
                                      staging.presentIds ?? [],
                                      entity.id
                                    );
                                    if (nextPresent.length) staging.presentIds = nextPresent;
                                    else delete staging.presentIds;
                                    if (staging.absentIds?.includes(entity.id)) {
                                      const nextAbsent = staging.absentIds.filter(
                                        (item) => item !== entity.id
                                      );
                                      if (nextAbsent.length) staging.absentIds = nextAbsent;
                                      else delete staging.absentIds;
                                    }
                                    return { ...current, staging };
                                  })
                                }
                              >
                                {entity.name}
                              </Chip>
                            );
                          })}
                        </div>
                      </div>
                      <div className="native-form-stack">
                        <span className="entity-helper-text">{'부재 인물'}</span>
                        <div className="native-chip-picker">
                          {[
                            ...characters,
                            ...(selectedOpening.staging?.absentIds ?? [])
                              .filter((id) => !characters.some((e) => e.id === id))
                              .map((id) => ({ id, name: `${id} (해제 가능)` })),
                          ].map((entity) => {
                            const absent = (selectedOpening.staging?.absentIds ?? []).includes(
                              entity.id
                            );
                            return (
                              <Chip
                                key={entity.id}
                                aria-pressed={absent}
                                onClick={() =>
                                  updateOpening(selectedOpening.id, (current) => {
                                    const staging = { ...(current.staging ?? {}) };
                                    const nextAbsent = toggleId(staging.absentIds ?? [], entity.id);
                                    if (nextAbsent.length) staging.absentIds = nextAbsent;
                                    else delete staging.absentIds;
                                    if (staging.presentIds?.includes(entity.id)) {
                                      const nextPresent = staging.presentIds.filter(
                                        (item) => item !== entity.id
                                      );
                                      if (nextPresent.length) staging.presentIds = nextPresent;
                                      else delete staging.presentIds;
                                    }
                                    return { ...current, staging };
                                  })
                                }
                              >
                                {entity.name}
                              </Chip>
                            );
                          })}
                        </div>
                      </div>
                    </>
                  )}
                  {(locations.length > 0 || Boolean(selectedOpening.staging?.locationId)) && (
                    <label>
                      <span>{'장소'}</span>
                      <select
                        value={selectedOpening.staging?.locationId ?? ''}
                        onChange={(event) => {
                          const locId = event.target.value;
                          updateOpening(selectedOpening.id, (current) => {
                            const staging = { ...(current.staging ?? {}) };
                            if (locId) staging.locationId = locId;
                            else delete staging.locationId;
                            return { ...current, staging };
                          });
                        }}
                      >
                        <option value="">{'지정 안 함'}</option>
                        {selectedOpening.staging?.locationId &&
                          !locations.some(
                            (entity) => entity.id === selectedOpening.staging?.locationId
                          ) && (
                            <option value={selectedOpening.staging.locationId}>
                              {`${selectedOpening.staging.locationId} (보관 또는 누락)`}
                            </option>
                          )}
                        {locations.map((entity) => (
                          <option key={entity.id} value={entity.id}>
                            {entity.name}
                          </option>
                        ))}
                      </select>
                    </label>
                  )}
                  <label>
                    <span>{'상황 태그'}</span>
                    <DelimitedListInput
                      placeholder="예: 비 오는 밤, 첫 만남"
                      value={selectedOpening.staging?.situationTags ?? []}
                      onChange={(tags) =>
                        updateOpening(selectedOpening.id, (current) => {
                          const staging = { ...(current.staging ?? {}) };
                          if (tags.length) staging.situationTags = tags;
                          else delete staging.situationTags;
                          return { ...current, staging };
                        })
                      }
                    />
                  </label>
                  <label>
                    <span>{'활성 떡밥 ID'}</span>
                    <DelimitedListInput
                      placeholder="예: lost-key, last-letter"
                      value={selectedOpening.staging?.activeThreadIds ?? []}
                      onChange={(ids) =>
                        updateOpening(selectedOpening.id, (current) => {
                          const staging = { ...(current.staging ?? {}) };
                          if (ids.length) staging.activeThreadIds = [...new Set(ids)];
                          else delete staging.activeThreadIds;
                          return { ...current, staging };
                        })
                      }
                    />
                    <span className="entity-helper-text">
                      {
                        '원장에 열린 떡밥의 claimId를 쉼표로 구분해요. 관련 인물을 언급 후보에 넣어요.'
                      }
                    </span>
                  </label>
                </div>
              </details>
            </div>
          )}
        </div>
      )}

      <ConfirmDialog
        open={pendingDeleteOpening !== null}
        title="첫 장면 삭제"
        body={`'${pendingDeleteOpening?.title || pendingDeleteOpening?.id || '첫 장면'}' 장면을 삭제할까요? 저장 전에는 편집 취소로 되돌릴 수 있어요.`}
        action="삭제"
        onCancel={() => setPendingDeleteOpening(null)}
        onConfirm={() => {
          if (pendingDeleteOpening) removeOpening(pendingDeleteOpening.id);
          setPendingDeleteOpening(null);
        }}
      />
    </>
  );
}
