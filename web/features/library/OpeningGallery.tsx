import { narrativeGraphQuery } from './narrative-graph-query.js';
import { useQuery } from '@tanstack/react-query';
import { Shuffle } from 'lucide-react';
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { NarrativeEntity } from '../../../core/narrative-entities.js';
import type { NativeOpening } from '../../../core/native-work.js';
import {
  collectOpeningGroups,
  collectOpeningLanguages,
  filterGalleryOpenings,
  hasOpeningGalleryCards,
  initialGalleryLanguage,
  normalizeOpeningLanguage,
  pickOpeningForLanguage,
  pickRandomOpeningId,
  resolveOpeningCoverImage,
  visiblePickerOpenings,
} from '../../../core/opening-gallery.js';
import { isLegacyRisuContent, isNativeWorkContent, type Content } from '../../../core/product.js';
import { Badge } from '../../ui/Badge.js';
import { Chip } from '../../ui/Chip.js';
import { SegmentedControl } from '../../ui/SegmentedControl.js';
import { CastIcon, CheckIcon, FavoriteIcon, MapPinIcon } from '../../ui/ui-icons.js';
import { OpeningCoverMedia } from './OpeningCoverMedia.js';
import { RisuStartPreview } from './RisuStartPreview.js';
import './package-start-picker.css';
import './opening-gallery.css';

export type OpeningGalleryProps = {
  content: Content;
  value: string;
  onChange: (openingId: string) => void;
  userName?: string;
  disabled?: boolean;
  allowBlank?: boolean;
  allowSingleCardGallery?: boolean;
  previewOpen?: boolean;
  onPreviewOpenChange?: (open: boolean) => void;
  renderPreview?: (opening: { id: string; title: string }) => ReactNode;
  testId?: string;
};

function deriveStagingMeta(
  opening: NativeOpening,
  entityById: ReadonlyMap<string, NarrativeEntity>
): { locationName: string | null; castNames: string[]; extraCastCount: number } {
  const staging = opening.staging;
  if (!staging) return { locationName: null, castNames: [], extraCastCount: 0 };
  const locationName = staging.locationId
    ? (entityById.get(staging.locationId)?.name ?? null)
    : null;
  const rawCastIds = [
    ...(staging.focalEntityId ? [staging.focalEntityId] : []),
    ...(staging.presentIds ?? []),
  ];
  const uniqueNames: string[] = [];
  const seen = new Set<string>();
  for (const id of rawCastIds) {
    if (seen.has(id)) continue;
    seen.add(id);
    const entity = entityById.get(id);
    if (entity) uniqueNames.push(entity.name);
  }
  const castNames = uniqueNames.slice(0, 2);
  const extraCastCount = Math.max(0, uniqueNames.length - castNames.length);
  return { locationName, castNames, extraCastCount };
}

export function OpeningGallery({
  content,
  value,
  onChange,
  userName,
  disabled = false,
  allowBlank = true,
  allowSingleCardGallery = false,
  previewOpen,
  onPreviewOpenChange,
  renderPreview,
  testId,
}: OpeningGalleryProps) {
  const [internalExpanded, setInternalExpanded] = useState(false);
  const expanded = previewOpen ?? internalExpanded;
  const setExpanded = (next: boolean) => {
    if (onPreviewOpenChange) onPreviewOpenChange(next);
    else setInternalExpanded(next);
  };

  const isNative = isNativeWorkContent(content);
  const allNativeOpenings = useMemo(
    () => (isNative ? (content.work?.openings ?? []) : []),
    [isNative, content]
  );
  const nativeOpenings = useMemo(
    () => visiblePickerOpenings(allNativeOpenings),
    [allNativeOpenings]
  );
  const isGallery =
    isNative && hasOpeningGalleryCards(allNativeOpenings, { allowSingle: allowSingleCardGallery });

  const languages = useMemo(
    () => (isGallery ? collectOpeningLanguages(nativeOpenings) : []),
    [isGallery, nativeOpenings]
  );
  const contentKey = `${content.id}:${content.revision}`;
  const [activeLanguage, setActiveLanguage] = useState<string | null>(() =>
    isGallery ? initialGalleryLanguage(nativeOpenings, value) : null
  );
  const [activeGroup, setActiveGroup] = useState<string | null>(null);
  const previousContentKey = useRef(contentKey);
  const previousValue = useRef(value);

  useEffect(() => {
    if (!isGallery) return;
    if (previousContentKey.current !== contentKey) {
      previousContentKey.current = contentKey;
      previousValue.current = value;
      setActiveLanguage(initialGalleryLanguage(nativeOpenings, value));
      setActiveGroup(null);
      return;
    }
    if (previousValue.current !== value) {
      previousValue.current = value;
      const selectedOpening = value ? nativeOpenings.find((item) => item.id === value) : undefined;
      if (selectedOpening) {
        const selectedLang = normalizeOpeningLanguage(selectedOpening.card?.language);
        if (languages.length > 1 && selectedLang && selectedLang !== activeLanguage) {
          setActiveLanguage(selectedLang);
        }
        const selectedGroup = selectedOpening.card?.group?.trim() || null;
        if (activeGroup !== null && selectedGroup !== activeGroup) {
          setActiveGroup(selectedGroup);
        }
      }
    }
    if (languages.length <= 1) {
      if (activeLanguage !== null) setActiveLanguage(null);
      return;
    }
    if (!activeLanguage || !languages.some((item) => item.code === activeLanguage)) {
      setActiveLanguage(initialGalleryLanguage(nativeOpenings, value));
    }
  }, [isGallery, contentKey, nativeOpenings, value, languages, activeLanguage, activeGroup]);

  const effectiveLanguage = languages.length > 1 ? (activeLanguage ?? languages[0]!.code) : null;
  const groups = useMemo(
    () => (isGallery ? collectOpeningGroups(nativeOpenings, effectiveLanguage) : []),
    [isGallery, nativeOpenings, effectiveLanguage]
  );
  const effectiveGroup = activeGroup && groups.includes(activeGroup) ? activeGroup : null;

  const visibleOpenings = useMemo(
    () =>
      isGallery
        ? filterGalleryOpenings(nativeOpenings, {
            language: effectiveLanguage,
            group: effectiveGroup,
          })
        : [],
    [isGallery, nativeOpenings, effectiveLanguage, effectiveGroup]
  );

  const hasStagingEntities = useMemo(
    () =>
      isGallery &&
      nativeOpenings.some((opening) =>
        Boolean(
          opening.staging?.locationId ||
            opening.staging?.focalEntityId ||
            opening.staging?.presentIds?.length
        )
      ),
    [isGallery, nativeOpenings]
  );

  const graphQuery = useQuery({
    ...narrativeGraphQuery(content.id),
    enabled: isGallery && hasStagingEntities,
    staleTime: 60_000,
  });

  const entityById = useMemo(() => {
    const map = new Map<string, NarrativeEntity>();
    for (const entity of graphQuery.data?.entities ?? []) {
      if (!entity.archived) map.set(entity.id, entity);
    }
    return map;
  }, [graphQuery.data]);

  if (!isGallery) {
    const starts = isNative
      ? nativeOpenings.map((opening) => ({ id: opening.id, title: opening.title }))
      : isLegacyRisuContent(content)
        ? (content.package?.starts ?? [])
        : [];
    const selectedHiddenOpening =
      isNative && value && !starts.some((item) => item.id === value)
        ? allNativeOpenings.find((opening) => opening.id === value)
        : undefined;
    const selectedExists = Boolean(
      value && (starts.some((item) => item.id === value) || selectedHiddenOpening)
    );
    return (
      <div className="opening-picker-fallback" data-testid={testId}>
        <label>
          {'첫 메시지 선택'}
          <select
            aria-label={'첫 메시지 선택'}
            value={value}
            disabled={disabled}
            onChange={(event) => {
              const nextId = event.target.value;
              if (nextId !== value) onChange(nextId);
            }}
          >
            {allowBlank && <option value="">{'첫 메시지 없이 시작'}</option>}
            {selectedHiddenOpening && (
              <option value={selectedHiddenOpening.id}>
                {`${selectedHiddenOpening.title} (숨김)`}
              </option>
            )}
            {starts.map((start) => (
              <option key={start.id} value={start.id}>
                {start.title}
              </option>
            ))}
          </select>
        </label>
        {selectedExists && (
          <div className="new-story-opening-preview">
            <details
              key={`${contentKey}:${value}`}
              className="package-start-preview"
              open={expanded}
              onToggle={(event) => setExpanded(event.currentTarget.open)}
            >
              <summary>{'미리보기'}</summary>
              {expanded && (
                <div
                  className="package-start-preview-body new-story-opening-full"
                  aria-label={'첫 메시지 전체 미리보기'}
                >
                  {renderPreview ? (
                    renderPreview({
                      id: value,
                      title:
                        selectedHiddenOpening?.title ??
                        starts.find((item) => item.id === value)?.title ??
                        '',
                    })
                  ) : (
                    <RisuStartPreview content={content} startId={value} userName={userName} />
                  )}
                </div>
              )}
            </details>
          </div>
        )}
      </div>
    );
  }

  const work = content.work;
  const selectedOpening = value
    ? (allNativeOpenings.find((item) => item.id === value) ?? null)
    : null;

  return (
    <div className="opening-gallery" data-testid={testId ?? 'opening-gallery'}>
      <div className="opening-gallery-head">
        <span className="opening-gallery-title">{'첫 장면'}</span>
        {visibleOpenings.length > 1 && (
          <button
            type="button"
            className="secondary opening-gallery-random"
            disabled={disabled}
            data-testid="opening-gallery-random"
            onClick={() => {
              const randomId = pickRandomOpeningId(visibleOpenings, value);
              if (randomId) onChange(randomId);
            }}
          >
            <Shuffle size={14} aria-hidden="true" />
            {'랜덤 선택'}
          </button>
        )}
      </div>

      {languages.length > 1 && (
        <div className="opening-gallery-toolbar">
          <SegmentedControl
            label="시작 장면 언어"
            size="compact"
            scroll
            value={effectiveLanguage ?? languages[0]!.code}
            options={languages.map((lang) => ({ value: lang.code, label: lang.label }))}
            disabled={disabled}
            testId="opening-gallery-languages"
            onChange={(nextLanguage) => {
              setActiveLanguage(nextLanguage);
              const nextOpeningId = pickOpeningForLanguage(
                nativeOpenings,
                value,
                nextLanguage,
                effectiveGroup
              );
              if (nextOpeningId !== value) onChange(nextOpeningId);
            }}
          />
        </div>
      )}

      {groups.length > 1 && (
        <div
          className="opening-gallery-groups"
          role="group"
          aria-label="장면 묶음 필터"
          data-testid="opening-gallery-groups"
        >
          <Chip
            aria-pressed={effectiveGroup === null}
            disabled={disabled}
            onClick={() => setActiveGroup(null)}
          >
            {'전체'}
          </Chip>
          {groups.map((group) => (
            <Chip
              key={group}
              aria-pressed={effectiveGroup === group}
              disabled={disabled}
              onClick={() => setActiveGroup(group)}
            >
              {group}
            </Chip>
          ))}
        </div>
      )}

      <div
        className="opening-gallery-grid"
        role="group"
        aria-label="첫 장면 목록"
        data-testid="opening-gallery-grid"
      >
        {visibleOpenings.map((opening) => {
          const selected = opening.id === value;
          const cover = resolveOpeningCoverImage(work, opening);
          const staging = deriveStagingMeta(opening, entityById);
          const tags = opening.card?.tags ?? [];
          const hasMeta =
            Boolean(staging.locationName) || staging.castNames.length > 0 || tags.length > 0;
          return (
            <button
              key={opening.id}
              type="button"
              className="opening-gallery-card"
              aria-pressed={selected}
              disabled={disabled}
              data-opening-id={opening.id}
              data-route-id={opening.card?.routeId ?? undefined}
              onClick={() => {
                if (!selected) onChange(opening.id);
              }}
            >
              <div className="opening-gallery-cover">
                {cover ? (
                  <OpeningCoverMedia src={cover.thumbnailUrl} alt={cover.alt} />
                ) : (
                  <div className="opening-gallery-typo-cover" aria-hidden="true">
                    {opening.card?.group && (
                      <span className="opening-gallery-typo-group">{opening.card.group}</span>
                    )}
                    <span className="opening-gallery-typo-title">{opening.title}</span>
                  </div>
                )}
                {opening.card?.recommended && (
                  <Badge tone="accent" className="opening-gallery-rec-badge">
                    <FavoriteIcon size={12} aria-hidden="true" />
                    {'추천'}
                  </Badge>
                )}
                {selected && (
                  <span className="opening-gallery-selected-mark" aria-hidden="true">
                    <CheckIcon size={14} />
                  </span>
                )}
              </div>
              <div className="opening-gallery-card-body">
                <span className="opening-gallery-card-title">{opening.title}</span>
                {opening.card?.summary && (
                  <span className="opening-gallery-card-summary">{opening.card.summary}</span>
                )}
                {hasMeta && (
                  <div className="opening-gallery-card-meta">
                    {staging.locationName && (
                      <Badge tone="outline" className="opening-gallery-meta-badge">
                        <MapPinIcon size={12} aria-hidden="true" />
                        {staging.locationName}
                      </Badge>
                    )}
                    {staging.castNames.map((name) => (
                      <Badge key={name} tone="outline" className="opening-gallery-meta-badge">
                        <CastIcon size={12} aria-hidden="true" />
                        {name}
                      </Badge>
                    ))}
                    {staging.extraCastCount > 0 && (
                      <Badge tone="outline">{`+${staging.extraCastCount}`}</Badge>
                    )}
                    {tags.slice(0, 4).map((tag) => (
                      <Badge key={tag} tone="neutral" className="opening-gallery-tag-badge">
                        {`#${tag}`}
                      </Badge>
                    ))}
                  </div>
                )}
              </div>
            </button>
          );
        })}
      </div>

      {allowBlank && (
        <button
          type="button"
          className="opening-gallery-blank"
          aria-pressed={value === ''}
          disabled={disabled}
          data-testid="opening-gallery-blank"
          onClick={() => {
            if (value !== '') onChange('');
          }}
        >
          <span className="opening-gallery-blank-text">
            <strong>{'첫 메시지 없이 자유 시작'}</strong>
            <small>{'오프닝 없이 바로 첫 문장을 입력해 이야기를 시작해요.'}</small>
          </span>
          {value === '' && <Badge tone="accent">{'선택됨'}</Badge>}
        </button>
      )}

      {selectedOpening && (
        <div className="new-story-opening-preview">
          <details
            key={`${contentKey}:${selectedOpening.id}`}
            className="package-start-preview"
            open={expanded}
            onToggle={(event) => {
              const isOpen = event.currentTarget.open;
              setExpanded(isOpen);
              if (isOpen) {
                const target = event.currentTarget;
                requestAnimationFrame(() => target.scrollIntoView({ block: 'nearest' }));
              }
            }}
          >
            <summary>
              <span className="opening-gallery-preview-summary">
                <span>{'본문 미리보기'}</span>
                <span className="opening-gallery-preview-title">{selectedOpening.title}</span>
              </span>
            </summary>
            {expanded && (
              <div
                className="package-start-preview-body new-story-opening-full"
                aria-label={'첫 메시지 전체 미리보기'}
              >
                {renderPreview ? (
                  renderPreview({ id: selectedOpening.id, title: selectedOpening.title })
                ) : (
                  <RisuStartPreview
                    content={content}
                    startId={selectedOpening.id}
                    userName={userName}
                  />
                )}
              </div>
            )}
          </details>
        </div>
      )}
    </div>
  );
}
