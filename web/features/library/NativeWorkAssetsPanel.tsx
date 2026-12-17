import { useEffect, useMemo, useRef, useState, type DragEvent } from 'react';
import type { NarrativeEntity } from '../../../core/narrative-entities.js';
import {
  buildNativeVisualCatalog,
  canonicalNativeVisualTag,
  collectArchivedOnlyImageIds,
} from '../../../core/native-visuals.js';
import { pruneNativeWorkImageId, type NativeWork } from '../../../core/native-work.js';
import {
  PACKAGE_IMAGE_MIMES,
  packageImageBlobUrl,
  packageImageThumbnailUrl,
  type PackageImage,
} from '../../../core/package-images.js';
import { toUiMessage } from '../../lib/api-errors.js';
import { formatNumber } from '../../lib/format.js';
import { Badge } from '../../ui/Badge.js';
import { EmptyState } from '../../ui/EmptyState.js';
import { NoticeBanner } from '../../ui/NoticeBanner.js';
import { SegmentedControl } from '../../ui/SegmentedControl.js';
import {
  CheckIcon,
  CopyIcon,
  DeleteIcon,
  FavoriteIcon,
  ImagesIcon,
  SearchIcon,
  UploadIcon,
} from '../../ui/ui-icons.js';
import { maxPackageImages, uploadPackageImage } from './package-image-upload.js';

type AssetUsageFilter = 'all' | 'profile' | 'inline';
const ASSETS_PAGE_SIZE = 48;

export function NativeWorkAssetsPanel({
  work,
  entities,
  disabled,
  onChangeWork,
}: {
  work: NativeWork;
  entities: readonly NarrativeEntity[];
  disabled: boolean;
  onChangeWork: (updater: (current: NativeWork) => NativeWork) => void;
}) {
  const [search, setSearch] = useState('');
  const [usageFilter, setUsageFilter] = useState<AssetUsageFilter>('all');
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

  const visualCatalog = useMemo(() => {
    const activeEntities = entities.filter((entity) => !entity.archived);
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
  }, [work.images, work.visuals, work.portraitImageId, entities]);

  const filteredImages = useMemo(() => {
    const needle = search.trim().toLocaleLowerCase();
    return work.images.filter((img) => {
      if (usageFilter === 'profile' && img.allowedUse === 'inline') return false;
      if (usageFilter === 'inline' && img.allowedUse === 'profile') return false;
      if (!needle) return true;
      return `${img.title} ${img.description} ${img.id}`.toLocaleLowerCase().includes(needle);
    });
  }, [work.images, search, usageFilter]);

  const selectedImage = useMemo(() => {
    if (!work.images.length) return null;
    return (
      work.images.find((img) => img.id === selectedId) ??
      filteredImages[0] ??
      work.images[0] ??
      null
    );
  }, [work.images, filteredImages, selectedId]);

  useEffect(() => {
    if (selectedImage && selectedImage.id !== selectedId) {
      setSelectedId(selectedImage.id);
    } else if (!selectedImage && selectedId) {
      setSelectedId('');
    }
  }, [selectedImage, selectedId]);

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
          <div className="studio-assets-filterbar">
            <div className="studio-search-box">
              <SearchIcon size={16} aria-hidden="true" />
              <input
                type="search"
                aria-label="에셋 검색"
                placeholder="이름이나 설명으로 찾기"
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

          <div className="studio-assets-body">
            <div className="studio-assets-gallery-col">
              {filteredImages.length === 0 ? (
                <EmptyState className="native-empty" title="조건에 맞는 이미지가 없어요">
                  {'검색어나 사용 위치 필터를 조정해 보세요.'}
                </EmptyState>
              ) : (
                <>
                  <div className="studio-asset-grid" role="group" aria-label="작품 에셋 목록">
                    {visibleImages.map((image) => {
                      const isPortrait = work.portraitImageId === image.id;
                      const isSelected = selectedImage?.id === image.id;
                      return (
                        <button
                          key={image.id}
                          type="button"
                          className="studio-asset-tile"
                          aria-pressed={isSelected}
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

            {selectedImage && (
              <aside
                className="studio-asset-inspector"
                aria-label="선택한 에셋 편집"
                data-testid="native-asset-inspector"
              >
                <div className="studio-asset-inspector-preview">
                  <img
                    src={packageImageBlobUrl(selectedImage.blobHash)}
                    alt={selectedImage.title}
                  />
                  {work.portraitImageId === selectedImage.id && (
                    <Badge tone="accent" className="studio-asset-inspector-badge">
                      {'대표 이미지'}
                    </Badge>
                  )}
                </div>

                <div className="studio-asset-copy-bar">
                  <button
                    type="button"
                    className="secondary studio-copy-chip"
                    disabled={!primaryCopyTag}
                    onClick={() => primaryCopyTag && void copyText('tag', primaryCopyTag)}
                  >
                    {copiedKey === 'tag' ? (
                      <CheckIcon size={14} aria-hidden="true" />
                    ) : (
                      <CopyIcon size={14} aria-hidden="true" />
                    )}
                    <span>
                      {copiedKey === 'tag'
                        ? '태그 복사됨'
                        : primaryCopyTag || '본문 태그 사용 불가'}
                    </span>
                  </button>
                  <button
                    type="button"
                    className="ghost studio-copy-id"
                    onClick={() => void copyText('id', selectedImage.id)}
                  >
                    {copiedKey === 'id' ? 'ID 복사됨' : 'ID 복사'}
                  </button>
                </div>

                <label>
                  <span>{'이름'}</span>
                  <input
                    type="text"
                    maxLength={200}
                    disabled={disabled}
                    value={selectedImage.title}
                    onChange={(event) => {
                      const nextTitle = event.target.value;
                      onChangeWork((current) => ({
                        ...current,
                        images: current.images.map((img) =>
                          img.id === selectedImage.id ? { ...img, title: nextTitle } : img
                        ),
                      }));
                    }}
                  />
                </label>

                <label>
                  <span>{'설명'}</span>
                  <textarea
                    rows={2}
                    maxLength={2000}
                    disabled={disabled}
                    placeholder="선택 입력"
                    value={selectedImage.description}
                    onChange={(event) => {
                      const nextDesc = event.target.value;
                      onChangeWork((current) => ({
                        ...current,
                        images: current.images.map((img) =>
                          img.id === selectedImage.id ? { ...img, description: nextDesc } : img
                        ),
                      }));
                    }}
                  />
                </label>

                <label>
                  <span>{'사용 위치'}</span>
                  <select
                    disabled={disabled}
                    value={selectedImage.allowedUse}
                    onChange={(event) => {
                      const allowedUse = event.target.value as PackageImage['allowedUse'];
                      onChangeWork((current) => {
                        const next: NativeWork = {
                          ...current,
                          images: current.images.map((img) =>
                            img.id === selectedImage.id ? { ...img, allowedUse } : img
                          ),
                        };
                        if (allowedUse === 'inline' && next.portraitImageId === selectedImage.id) {
                          delete next.portraitImageId;
                        }
                        return next;
                      });
                    }}
                  >
                    <option value="profile">{'대표 이미지 전용'}</option>
                    <option value="inline">{'본문 전용'}</option>
                    <option value="both">{'대표 이미지와 본문'}</option>
                  </select>
                </label>

                <div className="studio-asset-inspector-actions">
                  {work.portraitImageId === selectedImage.id ? (
                    <Badge tone="accent">{'대표 이미지'}</Badge>
                  ) : (
                    <button
                      type="button"
                      className="secondary"
                      disabled={disabled}
                      onClick={() => setPortraitFromAsset(selectedImage.id)}
                    >
                      {'대표로 지정'}
                    </button>
                  )}
                  <button
                    type="button"
                    className="ghost"
                    disabled={disabled}
                    onClick={() => deleteAsset(selectedImage.id)}
                  >
                    <DeleteIcon size={16} aria-hidden="true" />
                    {'삭제'}
                  </button>
                </div>
              </aside>
            )}
          </div>
        </>
      )}
    </div>
  );
}
