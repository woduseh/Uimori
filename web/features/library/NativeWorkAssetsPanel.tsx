import { useEffect, useMemo, useRef, useState, type DragEvent } from 'react';
import type { NarrativeEntity, NarrativeEpistemic } from '../../../core/narrative-entities.js';
import {
  buildNativeVisualCatalog,
  canonicalNativeVisualTag,
  collectArchivedOnlyImageIds,
  inferNativeVisualRole,
} from '../../../core/native-visuals.js';
import {
  NATIVE_VISUAL_ROLES,
  pruneNativeWorkImageId,
  type NativeVisualAsset,
  type NativeVisualDefinition,
  type NativeVisualRole,
  type NativeWork,
} from '../../../core/native-work.js';
import {
  PACKAGE_IMAGE_MIMES,
  packageImageBlobUrl,
  packageImageThumbnailUrl,
  type PackageImage,
} from '../../../core/package-images.js';
import { toUiMessage } from '../../lib/api-errors.js';
import { formatNumber } from '../../lib/format.js';
import { Chip } from '../../ui/Chip.js';
import { EmptyState } from '../../ui/EmptyState.js';
import { NoticeBanner } from '../../ui/NoticeBanner.js';
import { SegmentedControl } from '../../ui/SegmentedControl.js';
import { FavoriteIcon, ImagesIcon, SearchIcon, UploadIcon } from '../../ui/ui-icons.js';
import { NativeWorkAssetInspector } from './NativeWorkAssetInspector.js';
import { maxPackageImages, uploadPackageImage } from './package-image-upload.js';
import { VISUAL_ROLE_LABELS } from './visual-labels.js';

type AssetUsageFilter = 'all' | 'profile' | 'inline';
type AssetRoleFilter = 'all' | NativeVisualRole;
const ASSETS_PAGE_SIZE = 48;

function cleanVisualAsset(asset: NativeVisualAsset): NativeVisualAsset {
  const out: NativeVisualAsset = { role: asset.role };
  if (asset.entityId) out.entityId = asset.entityId;
  if (asset.locationId) out.locationId = asset.locationId;
  if (asset.outfitId) out.outfitId = asset.outfitId;
  if (asset.expression && asset.expression.trim().length > 0) out.expression = asset.expression;
  if (asset.event && asset.event.trim().length > 0) out.event = asset.event;
  if (asset.aliases?.length) out.aliases = asset.aliases;
  if (asset.tags?.length) out.tags = asset.tags;
  if (asset.use) out.use = asset.use;
  if (asset.visibility && asset.visibility.kind !== 'public') out.visibility = asset.visibility;
  if (asset.framing && Object.keys(asset.framing).length > 0) out.framing = asset.framing;
  if (asset.alt && asset.alt.trim().length > 0) out.alt = asset.alt;
  return out;
}

function cleanVisualsRecord(
  visuals: NativeVisualDefinition | undefined
): NativeVisualDefinition | undefined {
  if (!visuals) return undefined;
  const out: NativeVisualDefinition = {};
  if (visuals.guideMd && visuals.guideMd.trim().length > 0) out.guideMd = visuals.guideMd;
  if (visuals.defaultDensity) out.defaultDensity = visuals.defaultDensity;
  if (visuals.assets && Object.keys(visuals.assets).length > 0) out.assets = visuals.assets;
  if (visuals.expressionAliases && Object.keys(visuals.expressionAliases).length > 0) {
    out.expressionAliases = visuals.expressionAliases;
  }
  if (visuals.presets && Object.keys(visuals.presets).length > 0) out.presets = visuals.presets;
  if (visuals.variants && visuals.variants.length > 0) out.variants = visuals.variants;
  return Object.keys(out).length > 0 ? out : undefined;
}

export function NativeWorkAssetsPanel({
  work,
  entities,
  epistemics = [],
  disabled,
  onChangeWork,
}: {
  work: NativeWork;
  entities: readonly NarrativeEntity[];
  epistemics?: readonly NarrativeEpistemic[];
  disabled: boolean;
  onChangeWork: (updater: (current: NativeWork) => NativeWork) => void;
}) {
  const [search, setSearch] = useState('');
  const [usageFilter, setUsageFilter] = useState<AssetUsageFilter>('all');
  const [roleFilter, setRoleFilter] = useState<AssetRoleFilter>('all');
  const [selectedId, setSelectedId] = useState<string>(() => work.images[0]?.id ?? '');
  const [visibleLimit, setVisibleLimit] = useState(ASSETS_PAGE_SIZE);
  const [assetBusy, setAssetBusy] = useState(false);
  const [assetError, setAssetError] = useState<string | null>(null);
  const [draggingFiles, setDraggingFiles] = useState(false);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const dragDepthRef = useRef(0);
  const copyTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    };
  }, []);

  const activeEntities = useMemo(() => entities.filter((entity) => !entity.archived), [entities]);
  const characters = useMemo(
    () => activeEntities.filter((entity) => entity.kind === 'character'),
    [activeEntities]
  );
  const locations = useMemo(
    () => activeEntities.filter((entity) => entity.kind === 'location'),
    [activeEntities]
  );
  const entityById = useMemo(
    () => new Map(activeEntities.map((entity) => [entity.id, entity])),
    [activeEntities]
  );

  const visualCatalog = useMemo(() => {
    const { archivedEntityIds, archivedOnlyImageIds } = collectArchivedOnlyImageIds(entities);
    const eligibleImages = work.images.filter((image) => {
      if (image.allowedUse === 'profile') return false;
      if (archivedOnlyImageIds.has(image.id)) return false;
      const meta = work.visuals?.assets?.[image.id];
      if (meta?.use === 'hidden') return false;
      if (meta?.entityId && archivedEntityIds.has(meta.entityId)) return false;
      if (meta?.locationId && archivedEntityIds.has(meta.locationId)) return false;
      return true;
    });
    return buildNativeVisualCatalog({
      images: eligibleImages,
      visuals: work.visuals,
      entities: activeEntities,
      audience: 'studio',
      portraitImageId: work.portraitImageId,
      botAssetsEnabled: true,
    });
  }, [work.images, work.visuals, work.portraitImageId, entities, activeEntities]);

  const roleInfoByImageId = useMemo(() => {
    const map = new Map<
      string,
      { role: NativeVisualRole; inferredRole: NativeVisualRole; explicit: boolean }
    >();
    for (const image of work.images) {
      const explicitAsset = work.visuals?.assets?.[image.id];
      const inferredRole = inferNativeVisualRole({
        image,
        explicitAsset: explicitAsset
          ? {
              entityId: explicitAsset.entityId,
              locationId: explicitAsset.locationId,
              event: explicitAsset.event,
            }
          : undefined,
        entities: activeEntities,
        portraitImageId: work.portraitImageId,
      });
      map.set(image.id, {
        role: explicitAsset?.role ?? inferredRole,
        inferredRole,
        explicit: Boolean(explicitAsset?.role),
      });
    }
    return map;
  }, [work.images, work.visuals?.assets, activeEntities, work.portraitImageId]);

  const roleCounts = useMemo(() => {
    const counts = new Map<NativeVisualRole, number>();
    for (const info of roleInfoByImageId.values()) {
      counts.set(info.role, (counts.get(info.role) ?? 0) + 1);
    }
    return counts;
  }, [roleInfoByImageId]);

  const visibleRoleChips = useMemo(
    () =>
      NATIVE_VISUAL_ROLES.filter((role) => (roleCounts.get(role) ?? 0) > 0 || roleFilter === role),
    [roleCounts, roleFilter]
  );

  const filteredImages = useMemo(() => {
    const needle = search.trim().toLocaleLowerCase();
    return work.images.filter((img) => {
      if (usageFilter === 'profile' && img.allowedUse === 'inline') return false;
      if (usageFilter === 'inline' && img.allowedUse === 'profile') return false;
      const roleInfo = roleInfoByImageId.get(img.id);
      if (roleFilter !== 'all' && roleInfo?.role !== roleFilter) return false;
      if (!needle) return true;
      const meta = work.visuals?.assets?.[img.id];
      const roleLabel = roleInfo ? VISUAL_ROLE_LABELS[roleInfo.role] : '';
      return `${img.title} ${img.description} ${img.id} ${roleLabel} ${meta?.expression ?? ''} ${meta?.outfitId ?? ''} ${meta?.alt ?? ''}`
        .toLocaleLowerCase()
        .includes(needle);
    });
  }, [work.images, work.visuals?.assets, search, usageFilter, roleFilter, roleInfoByImageId]);

  const selectedImage = useMemo(() => {
    if (!work.images.length) return null;
    return (
      work.images.find((img) => img.id === selectedId) ??
      filteredImages[0] ??
      work.images[0] ??
      null
    );
  }, [work.images, filteredImages, selectedId]);

  const selectedAsset = selectedImage ? work.visuals?.assets?.[selectedImage.id] : undefined;
  const selectedRoleInfo = selectedImage ? roleInfoByImageId.get(selectedImage.id) : undefined;

  useEffect(() => {
    if (selectedImage && selectedImage.id !== selectedId) {
      setSelectedId(selectedImage.id);
    } else if (!selectedImage && selectedId) {
      setSelectedId('');
    }
  }, [selectedImage, selectedId]);

  function updateAssetVisuals(
    imageId: string,
    inferredRole: NativeVisualRole,
    updater: (current: NativeVisualAsset) => NativeVisualAsset | null
  ) {
    onChangeWork((current) => {
      const existing = current.visuals?.assets?.[imageId];
      const base: NativeVisualAsset = existing ? { ...existing } : { role: inferredRole };
      const updated = updater(base);
      const nextAssets = { ...(current.visuals?.assets ?? {}) };
      if (updated === null) {
        delete nextAssets[imageId];
      } else {
        nextAssets[imageId] = cleanVisualAsset(updated);
      }
      const nextVisuals: NativeVisualDefinition = { ...(current.visuals ?? {}) };
      if (Object.keys(nextAssets).length > 0) nextVisuals.assets = nextAssets;
      else delete nextVisuals.assets;
      const cleaned = cleanVisualsRecord(nextVisuals);
      const next: NativeWork = { ...current };
      if (cleaned) next.visuals = cleaned;
      else delete next.visuals;
      return next;
    });
  }

  async function uploadAssetFiles(files: FileList | readonly File[] | null) {
    const list = files ? Array.from(files).filter((file) => file.type.startsWith('image/')) : [];
    if (!list.length || disabled || assetBusy) return;
    setAssetBusy(true);
    setAssetError(null);
    const controller = new AbortController();
    try {
      const uploaded: PackageImage[] = [];
      for (const file of list) {
        if (work.images.length + uploaded.length >= maxPackageImages) break;
        uploaded.push(await uploadPackageImage(file, controller.signal, 'both'));
      }
      if (uploaded.length) {
        onChangeWork((current) => ({ ...current, images: [...current.images, ...uploaded] }));
        setSelectedId(uploaded[0]!.id);
      }
    } catch (caught) {
      setAssetError(toUiMessage(caught, '이미지를 업로드하지 못했어요.'));
    } finally {
      setAssetBusy(false);
    }
  }

  function setPortraitFromAsset(imageId: string) {
    onChangeWork((current) => ({
      ...current,
      portraitImageId: imageId,
      images: current.images.map((img) =>
        img.id === imageId && img.allowedUse === 'inline' ? { ...img, allowedUse: 'both' } : img
      ),
    }));
  }

  function deleteAsset(imageId: string) {
    const idx = work.images.findIndex((img) => img.id === imageId);
    const nextFallback = work.images[idx + 1] ?? work.images[idx - 1] ?? null;
    onChangeWork((current) => pruneNativeWorkImageId(current, imageId).work);
    setSelectedId(nextFallback?.id ?? '');
  }

  async function copyText(key: string, text: string) {
    try {
      if (!navigator.clipboard?.writeText) return;
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => setCopiedKey(null), 1600);
    } catch {
      // Ignore clipboard failures in restricted environments
    }
  }

  function handleDragEnter(event: DragEvent<HTMLDivElement>) {
    if (disabled || !event.dataTransfer.types.includes('Files')) return;
    event.preventDefault();
    dragDepthRef.current += 1;
    setDraggingFiles(true);
  }

  function handleDragOver(event: DragEvent<HTMLDivElement>) {
    if (disabled || !event.dataTransfer.types.includes('Files')) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'copy';
  }

  function handleDragLeave(event: DragEvent<HTMLDivElement>) {
    if (disabled) return;
    event.preventDefault();
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) setDraggingFiles(false);
  }

  function handleDrop(event: DragEvent<HTMLDivElement>) {
    if (disabled) return;
    event.preventDefault();
    dragDepthRef.current = 0;
    setDraggingFiles(false);
    void uploadAssetFiles(event.dataTransfer.files);
  }

  const visibleImages = filteredImages.slice(0, visibleLimit);
  const remainingCount = Math.max(0, filteredImages.length - visibleImages.length);
  const primaryCopyTag = selectedImage
    ? (canonicalNativeVisualTag(visualCatalog, selectedImage.id) ?? '')
    : '';

  return (
    <div
      className="native-section-body studio-wide-canvas studio-assets-workbench"
      data-dragging={draggingFiles ? 'true' : undefined}
      onDragEnter={handleDragEnter}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      <div className="studio-assets-header">
        <div className="studio-assets-heading">
          <div className="studio-assets-title-row">
            <h3>{'작품 에셋'}</h3>
            <span className="studio-tabular-count">
              {filteredImages.length === work.images.length
                ? `${formatNumber(work.images.length)}개`
                : `${formatNumber(filteredImages.length)} / ${formatNumber(work.images.length)}개`}
            </span>
          </div>
          <p className="entity-helper-text">
            {
              '대표 이미지, 인물 삽화 참고, 본문 장면에 연결할 이미지를 한곳에서 관리해요. 파일을 끌어다 놓아 바로 올릴 수 있어요.'
            }
          </p>
        </div>
        <button
          type="button"
          className="secondary"
          disabled={disabled || assetBusy}
          onClick={() => fileInputRef.current?.click()}
        >
          <UploadIcon size={16} aria-hidden="true" />
          {assetBusy ? '업로드 중…' : '이미지 추가'}
        </button>
        <input
          ref={fileInputRef}
          type="file"
          hidden
          multiple
          accept={PACKAGE_IMAGE_MIMES.join(',')}
          aria-label="작품 이미지 추가"
          onChange={(event) => {
            void uploadAssetFiles(event.target.files);
            event.target.value = '';
          }}
        />
      </div>

      {assetError && <NoticeBanner tone="error">{assetError}</NoticeBanner>}

      {draggingFiles && (
        <div className="studio-assets-drop-hint" role="status">
          <UploadIcon size={18} aria-hidden="true" />
          <span>{'여기에 이미지를 놓으면 작품 에셋으로 추가돼요.'}</span>
        </div>
      )}

      {work.images.length === 0 ? (
        <EmptyState
          className="native-empty"
          title="등록한 이미지가 없어요"
          actions={
            <button
              type="button"
              className="secondary"
              disabled={disabled || assetBusy}
              onClick={() => fileInputRef.current?.click()}
            >
              <ImagesIcon size={18} aria-hidden="true" />
              {'이미지 업로드'}
            </button>
          }
        >
          {'대표 이미지나 본문 장면에 쓸 이미지를 추가하거나 이 영역에 끌어다 놓아 보세요.'}
        </EmptyState>
      ) : (
        <>
          <div className="studio-assets-filters">
            <div className="studio-assets-filterbar">
              <div className="studio-search-box">
                <SearchIcon size={16} aria-hidden="true" />
                <input
                  type="search"
                  aria-label="에셋 검색"
                  placeholder="이름, 설명, 역할, 표정으로 찾기"
                  value={search}
                  onChange={(event) => {
                    setSearch(event.target.value);
                    setVisibleLimit(ASSETS_PAGE_SIZE);
                  }}
                />
              </div>
              <SegmentedControl<AssetUsageFilter>
                label="사용 위치 필터"
                size="compact"
                value={usageFilter}
                options={[
                  { value: 'all', label: '전체' },
                  { value: 'profile', label: '대표' },
                  { value: 'inline', label: '본문' },
                ]}
                onChange={(next) => {
                  setUsageFilter(next);
                  setVisibleLimit(ASSETS_PAGE_SIZE);
                }}
              />
            </div>

            {visibleRoleChips.length > 0 && (
              <div
                className="studio-kind-chips studio-asset-role-chips"
                role="group"
                aria-label="에셋 역할 필터"
                data-testid="asset-role-filter"
              >
                <Chip
                  aria-pressed={roleFilter === 'all'}
                  onClick={() => {
                    setRoleFilter('all');
                    setVisibleLimit(ASSETS_PAGE_SIZE);
                  }}
                >
                  {`전체 ${formatNumber(work.images.length)}`}
                </Chip>
                {visibleRoleChips.map((role) => (
                  <Chip
                    key={role}
                    aria-pressed={roleFilter === role}
                    onClick={() => {
                      setRoleFilter(role);
                      setVisibleLimit(ASSETS_PAGE_SIZE);
                    }}
                  >
                    {`${VISUAL_ROLE_LABELS[role]} ${formatNumber(roleCounts.get(role) ?? 0)}`}
                  </Chip>
                ))}
              </div>
            )}
          </div>

          <div className="studio-assets-body">
            <div className="studio-assets-gallery-col">
              {filteredImages.length === 0 ? (
                <EmptyState className="native-empty" title="조건에 맞는 이미지가 없어요">
                  {'검색어나 필터를 조정해 보세요.'}
                </EmptyState>
              ) : (
                <>
                  <div className="studio-asset-grid" role="group" aria-label="작품 에셋 목록">
                    {visibleImages.map((image) => {
                      const isPortrait = work.portraitImageId === image.id;
                      const isSelected = selectedImage?.id === image.id;
                      const roleInfo = roleInfoByImageId.get(image.id);
                      const assetMeta = work.visuals?.assets?.[image.id];
                      return (
                        <button
                          key={image.id}
                          type="button"
                          className="studio-asset-tile"
                          aria-pressed={isSelected}
                          data-asset-id={image.id}
                          onClick={() => setSelectedId(image.id)}
                        >
                          <span className="studio-asset-tile-thumb">
                            <img
                              src={packageImageThumbnailUrl(packageImageBlobUrl(image.blobHash))}
                              alt={image.title}
                              loading="lazy"
                            />
                            {isPortrait && (
                              <span className="studio-asset-portrait-mark">
                                <FavoriteIcon size={12} aria-hidden="true" />
                                {'대표'}
                              </span>
                            )}
                          </span>
                          <span className="studio-asset-tile-title">
                            {image.title || '이름 없음'}
                          </span>
                          {roleInfo && (
                            <span className="studio-asset-tile-footer">
                              <span
                                className="studio-inline-tag studio-asset-role-tag"
                                data-asset-role={roleInfo.role}
                                data-explicit-role={roleInfo.explicit ? 'true' : undefined}
                              >
                                {VISUAL_ROLE_LABELS[roleInfo.role]}
                              </span>
                              {assetMeta?.use === 'hidden' && (
                                <span className="studio-inline-tag studio-asset-hidden-tag">
                                  {'숨김'}
                                </span>
                              )}
                            </span>
                          )}
                        </button>
                      );
                    })}
                  </div>
                  {remainingCount > 0 && (
                    <div className="studio-assets-more">
                      <button
                        type="button"
                        className="secondary"
                        onClick={() => setVisibleLimit((cur) => cur + ASSETS_PAGE_SIZE)}
                      >
                        {`더 보기 (${formatNumber(remainingCount)}개 남음)`}
                      </button>
                    </div>
                  )}
                </>
              )}
            </div>

            {selectedImage && selectedRoleInfo && (
              <NativeWorkAssetInspector
                work={work}
                selectedImage={selectedImage}
                selectedAsset={selectedAsset}
                selectedRoleInfo={selectedRoleInfo}
                activeEntities={activeEntities}
                characters={characters}
                locations={locations}
                epistemics={epistemics}
                entityById={entityById}
                primaryCopyTag={primaryCopyTag}
                copiedKey={copiedKey}
                disabled={disabled}
                onCopy={(key, text) => void copyText(key, text)}
                onChangeWork={onChangeWork}
                onUpdateVisuals={updateAssetVisuals}
                onSetPortrait={setPortraitFromAsset}
                onDelete={deleteAsset}
              />
            )}
          </div>
        </>
      )}
    </div>
  );
}
