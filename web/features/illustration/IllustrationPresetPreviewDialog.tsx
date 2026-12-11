import { illustrationEndpoints } from '#contracts';
import { useInfiniteQuery } from '@tanstack/react-query';
import { type DragEvent, useEffect, useMemo, useRef, useState } from 'react';
import type {
  IllustrationGalleryItem,
  IllustrationGalleryResponse,
} from '../../../core/illustration-gallery.js';
import {
  PACKAGE_IMAGE_BANNER_WIDTH,
  PACKAGE_IMAGE_MIMES,
  PACKAGE_IMAGE_THUMBNAIL_WIDTH,
  packageImageBlobUrl,
  packageImageThumbnailUrl,
} from '../../../core/package-images.js';
import { callEndpoint } from '../../lib/api.js';
import { toUiMessage } from '../../lib/api-errors.js';
import { queryKeys } from '../../lib/query-client.js';
import { Dialog } from '../../ui/Dialog.js';
import { EmptyState } from '../../ui/EmptyState.js';
import { LoadingState } from '../../ui/LoadingState.js';
import { NoticeBanner } from '../../ui/NoticeBanner.js';
import { SegmentedControl } from '../../ui/SegmentedControl.js';
import {
  CheckIcon,
  DeleteIcon,
  FocusEnterIcon,
  ImagesIcon,
  UploadIcon,
} from '../../ui/ui-icons.js';
import { uploadPackageImage } from '../library/package-image-upload.js';
import { presetPreviewOriginalUrl, presetPreviewThumbnailUrl } from './illustration-preset-ui.js';
import './illustration-preset-preview.css';

type PreviewSourceTab = 'preset' | 'all';

function galleryItemLabel(item: IllustrationGalleryItem): string {
  return item.sceneTitle || item.focus || item.caption || item.chatTitle || '생성 삽화';
}

export function IllustrationPresetLightbox({
  open,
  title,
  subtitle,
  imageSrc,
  onChangePreview,
  onClose,
}: {
  open: boolean;
  title: string;
  subtitle?: string;
  imageSrc: string | null;
  onChangePreview?: () => void;
  onClose: () => void;
}) {
  return (
    <Dialog
      open={open && !!imageSrc}
      wide
      title={title ? `${title} 화풍 미리보기` : '화풍 미리보기'}
      className="illustration-preset-lightbox-dialog"
      scopeKey={imageSrc ?? ''}
      onClose={onClose}
    >
      {imageSrc && (
        <div className="illustration-preset-lightbox">
          <div className="illustration-preset-lightbox-stage">
            <img src={imageSrc} alt={`${title} 화풍 미리보기`} decoding="async" />
          </div>
          <div className="illustration-preset-lightbox-bar">
            <div className="illustration-preset-lightbox-caption">
              <strong>{title}</strong>
              {subtitle && <small>{subtitle}</small>}
            </div>
            {onChangePreview && (
              <button
                type="button"
                className="secondary"
                onClick={() => {
                  onClose();
                  onChangePreview();
                }}
              >
                <ImagesIcon size={16} aria-hidden="true" />
                {'미리보기 변경'}
              </button>
            )}
          </div>
        </div>
      )}
    </Dialog>
  );
}

export function IllustrationPresetPreviewDialog({
  open,
  presetId,
  presetTitle,
  currentHash,
  currentSrc,
  busy = false,
  uploadMode = 'immediate',
  onSelectHash,
  onSelectFile,
  onClose,
}: {
  open: boolean;
  presetId: string | null;
  presetTitle: string;
  currentHash: string | null;
  currentSrc?: string | null;
  busy?: boolean;
  uploadMode?: 'immediate' | 'defer-file';
  onSelectHash: (imageHash: string | null) => Promise<boolean> | boolean;
  onSelectFile?: (file: File) => void;
  onClose: () => void;
}) {
  const canFilterByPreset = !!presetId;
  const [sourceTab, setSourceTab] = useState<PreviewSourceTab>(
    canFilterByPreset ? 'preset' : 'all'
  );
  const [uploading, setUploading] = useState(false);
  const [dragActive, setDragActive] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [zoomOpen, setZoomOpen] = useState(false);
  const uploadController = useRef<AbortController | null>(null);

  useEffect(() => {
    if (!open) return;
    setSourceTab(presetId ? 'preset' : 'all');
    setError(null);
    setDragActive(false);
    setZoomOpen(false);
  }, [open, presetId]);

  useEffect(() => () => uploadController.current?.abort(), []);

  const activePresetFilter = sourceTab === 'preset' && presetId ? presetId : '';
  const galleryFilters = useMemo(
    () => ({
      chatId: '',
      botId: '',
      generator: '',
      presetId: activePresetFilter,
      q: '',
    }),
    [activePresetFilter]
  );

  const galleryQuery = useInfiniteQuery<IllustrationGalleryResponse>({
    queryKey: queryKeys.illustrationGallery(galleryFilters),
    initialPageParam: null as string | null,
    enabled: open,
    queryFn: ({ pageParam, signal }) =>
      callEndpoint(
        illustrationEndpoints.listGallery,
        {
          ...(activePresetFilter ? { presetId: activePresetFilter } : {}),
          ...(typeof pageParam === 'string' && pageParam ? { cursor: pageParam } : {}),
          limit: 24,
        },
        signal
      ) as Promise<IllustrationGalleryResponse>,
    getNextPageParam: (lastPage) => lastPage.nextCursor ?? undefined,
  });

  const pages = galleryQuery.data?.pages;
  const items = useMemo(() => {
    const raw = pages?.flatMap((page) => page.items) ?? [];
    const seen = new Set<string>();
    return raw.filter((item) => {
      if (seen.has(item.hash)) return false;
      seen.add(item.hash);
      return true;
    });
  }, [pages]);

  const nextCursor = pages?.at(-1)?.nextCursor ?? null;
  const loading = galleryQuery.isPending;
  const loadingMore = galleryQuery.isFetchingNextPage;
  const loadError = galleryQuery.error
    ? toUiMessage(galleryQuery.error, '삽화 목록을 불러오지 못했어요.')
    : null;
  const disabled = busy || uploading;

  const currentThumbSrc =
    currentSrc ?? presetPreviewThumbnailUrl(currentHash, PACKAGE_IMAGE_BANNER_WIDTH);
  const currentOriginalSrc = currentSrc ?? presetPreviewOriginalUrl(currentHash);

  function closeDialog() {
    uploadController.current?.abort();
    setUploading(false);
    setDragActive(false);
    setError(null);
    onClose();
  }

  async function applyHash(hash: string | null) {
    setError(null);
    try {
      const ok = await onSelectHash(hash);
      if (ok) closeDialog();
    } catch (reason) {
      setError(toUiMessage(reason, '미리보기를 저장하지 못했어요.'));
    }
  }

  async function handleFile(file: File) {
    setError(null);
    if (
      !PACKAGE_IMAGE_MIMES.includes(file.type as (typeof PACKAGE_IMAGE_MIMES)[number]) ||
      file.size === 0 ||
      file.size > 64 * 1024 * 1024
    ) {
      setError('64MiB 이하 PNG, JPEG, WebP, AVIF 또는 GIF 이미지를 선택해 주세요.');
      return;
    }
    if (uploadMode === 'defer-file' && onSelectFile) {
      onSelectFile(file);
      closeDialog();
      return;
    }
    uploadController.current?.abort();
    const controller = new AbortController();
    uploadController.current = controller;
    setUploading(true);
    try {
      const uploaded = await uploadPackageImage(file, controller.signal, 'profile');
      if (controller.signal.aborted) return;
      await applyHash(uploaded.blobHash);
    } catch (reason) {
      if (!controller.signal.aborted) {
        setError(toUiMessage(reason, '이미지를 올리지 못했어요.'));
      }
    } finally {
      if (uploadController.current === controller) setUploading(false);
    }
  }

  function handleDrop(event: DragEvent<HTMLDivElement>) {
    event.preventDefault();
    setDragActive(false);
    if (disabled) return;
    const file = event.dataTransfer.files?.[0];
    if (file) void handleFile(file);
  }

  return (
    <>
      <Dialog
        open={open}
        wide
        sheet
        title={`${presetTitle} 그림체 미리보기`}
        className="illustration-preset-preview-dialog"
        scopeKey={`${presetId ?? 'draft'}:${currentHash ?? ''}`}
        onClose={() => {
          if (!disabled) closeDialog();
        }}
      >
        <div className="illustration-preview-picker">
          {currentThumbSrc && (
            <div className="illustration-preview-current">
              <button
                type="button"
                className="illustration-preview-current-thumb"
                aria-label={`${presetTitle} 현재 미리보기 크게 보기`}
                onClick={() => setZoomOpen(true)}
              >
                <img src={currentThumbSrc} alt="" decoding="async" />
                <span className="illustration-preview-zoom-hint" aria-hidden="true">
                  <FocusEnterIcon size={14} />
                </span>
              </button>
              <div className="illustration-preview-current-body">
                <strong>{'현재 등록된 미리보기'}</strong>
                <p>{'다른 삽화를 고르거나 새 이미지를 올려 교체할 수 있어요.'}</p>
              </div>
              <div className="illustration-preview-current-actions">
                <button
                  type="button"
                  className="secondary danger"
                  disabled={disabled}
                  onClick={() => void applyHash(null)}
                >
                  <DeleteIcon size={16} aria-hidden="true" />
                  {'미리보기 해제'}
                </button>
              </div>
            </div>
          )}

          <div
            className={`illustration-preview-upload${dragActive ? ' is-drag-active' : ''}`}
            onDragOver={(event) => {
              if (disabled) return;
              event.preventDefault();
              event.dataTransfer.dropEffect = 'copy';
              setDragActive(true);
            }}
            onDragLeave={(event) => {
              if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
              setDragActive(false);
            }}
            onDrop={handleDrop}
          >
            <div className="illustration-preview-upload-copy">
              <strong>{'직접 이미지 등록'}</strong>
              <span>{'그림체 예시 이미지를 끌어다 놓거나 파일에서 골라요.'}</span>
            </div>
            <label
              className={`secondary file-picker-button illustration-preview-upload-btn${disabled ? ' is-disabled' : ''}`}
            >
              <UploadIcon size={16} aria-hidden="true" />
              <span>{uploading ? '올리는 중…' : '이미지 업로드'}</span>
              <input
                type="file"
                accept={PACKAGE_IMAGE_MIMES.join(',')}
                aria-label={'프리셋 미리보기 이미지 업로드'}
                disabled={disabled}
                onChange={(event) => {
                  const file = event.target.files?.[0];
                  event.target.value = '';
                  if (file) void handleFile(file);
                }}
              />
            </label>
          </div>

          {(error || loadError) && (
            <NoticeBanner tone="error">{(error ?? loadError)!}</NoticeBanner>
          )}

          <div className="illustration-preview-gallery-section">
            <div className="illustration-preview-gallery-head">
              <strong>{'만든 삽화에서 고르기'}</strong>
              {canFilterByPreset && (
                <SegmentedControl
                  label={'삽화 후보 범위'}
                  size="compact"
                  value={sourceTab}
                  disabled={disabled}
                  options={[
                    { value: 'preset' as const, label: '이 프리셋 삽화' },
                    { value: 'all' as const, label: '전체 삽화' },
                  ]}
                  onChange={setSourceTab}
                />
              )}
            </div>

            {loading ? (
              <LoadingState presentation="inline" loading label={'삽화를 불러오는 중이에요…'} />
            ) : items.length === 0 ? (
              <EmptyState
                icon={ImagesIcon}
                title={
                  sourceTab === 'preset'
                    ? '이 프리셋으로 만든 삽화가 아직 없어요.'
                    : '선택할 수 있는 생성 삽화가 아직 없어요.'
                }
                actions={
                  sourceTab === 'preset' ? (
                    <button
                      type="button"
                      className="secondary"
                      disabled={disabled}
                      onClick={() => setSourceTab('all')}
                    >
                      {'전체 삽화에서 고르기'}
                    </button>
                  ) : undefined
                }
              >
                {sourceTab === 'preset'
                  ? '다른 프리셋으로 만든 삽화를 보거나 위에서 예시 이미지를 직접 올릴 수 있어요.'
                  : '위에서 그림체 예시 이미지를 직접 업로드해 등록할 수 있어요.'}
              </EmptyState>
            ) : (
              <>
                <div
                  className="illustration-preview-grid"
                  role="group"
                  aria-label={'삽화 후보 목록'}
                >
                  {items.map((item) => {
                    const selected = !currentSrc && currentHash === item.hash;
                    const label = galleryItemLabel(item);
                    const thumbSrc = packageImageThumbnailUrl(
                      packageImageBlobUrl(item.hash),
                      PACKAGE_IMAGE_THUMBNAIL_WIDTH
                    );
                    return (
                      <button
                        key={item.imageId}
                        type="button"
                        className={`illustration-preview-tile${selected ? ' is-selected' : ''}`}
                        aria-label={`${label} 미리보기로 선택`}
                        aria-pressed={selected}
                        disabled={disabled}
                        onClick={() => void applyHash(item.hash)}
                      >
                        <img
                          src={thumbSrc}
                          alt=""
                          loading="lazy"
                          decoding="async"
                          draggable={false}
                        />
                        {selected && (
                          <span className="illustration-preview-tile-check" aria-hidden="true">
                            <CheckIcon size={14} />
                          </span>
                        )}
                        <span className="illustration-preview-tile-caption">{label}</span>
                      </button>
                    );
                  })}
                </div>
                {nextCursor && (
                  <div className="illustration-preview-more">
                    <button
                      type="button"
                      className="secondary"
                      disabled={disabled || loadingMore}
                      onClick={() => void galleryQuery.fetchNextPage()}
                    >
                      {loadingMore ? '불러오는 중…' : '삽화 더 보기'}
                    </button>
                  </div>
                )}
              </>
            )}
          </div>
        </div>
      </Dialog>

      <IllustrationPresetLightbox
        open={zoomOpen}
        title={presetTitle}
        imageSrc={currentOriginalSrc}
        onClose={() => setZoomOpen(false)}
      />
    </>
  );
}
