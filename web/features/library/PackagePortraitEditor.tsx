import { formatNumber } from '../../lib/format.js';
import { isImeCompositionEvent } from '../../lib/keyboard-submit.js';
import { UiError } from '../../lib/ui-error.js';

import { toUiMessage } from '../../lib/api-errors.js';
import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import type { Content } from '../../../core/product.js';
import type { RisuContent } from '../../../core/risu-content.js';
import {
  PACKAGE_IMAGE_MIMES,
  packageImageBlobUrl,
  packageImageThumbnailUrl,
  type PackageImage,
} from '../../../core/package-images.js';
import { ActionMenu } from '../../ui/ActionMenu.js';
import { ContentAvatar } from './ContentAvatar.js';
import { withPortraitImage } from './content-portrait.js';
import { Dialog } from '../../ui/Dialog.js';
import { LoadingState } from '../../ui/LoadingState.js';
import { NoticeBanner } from '../../ui/NoticeBanner.js';
import { maxPackageImages, uploadPackageImage } from './package-image-upload.js';
import {
  CheckIcon,
  CloseIcon,
  EditIcon,
  ImagesIcon,
  SearchIcon,
  UploadIcon,
} from '../../ui/ui-icons.js';
import './content-picker.css';

export function GenericPortraitEditor({
  scope,
  previewContent,
  images,
  portraitImageId,
  disabled = false,
  onAddPortrait,
  onSelectPortrait,
  onClearPortrait,
  onDirtyChange,
  children,
}: {
  scope: string;
  previewContent: Content;
  images: readonly PackageImage[];
  portraitImageId: string | undefined;
  disabled?: boolean;
  onAddPortrait: (image: PackageImage) => void;
  onSelectPortrait?: (imageId: string) => { widenedUse?: boolean } | undefined;
  onClearPortrait: () => void;
  onDirtyChange?: (dirty: boolean) => void;
  children?: ReactNode;
}) {
  const latest = useRef({
    images,
    onAddPortrait,
    onSelectPortrait,
    onClearPortrait,
    onDirtyChange,
    scope,
  });
  latest.current = {
    images,
    onAddPortrait,
    onSelectPortrait,
    onClearPortrait,
    onDirtyChange,
    scope,
  };
  const generation = useRef(0),
    upload = useRef<AbortController | null>(null),
    fileInput = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false),
    [open, setOpen] = useState(false),
    [query, setQuery] = useState(''),
    [visibleCount, setVisibleCount] = useState(50),
    [error, setError] = useState<string | null>(null),
    [notice, setNotice] = useState<string | null>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: Only a resource/revision switch invalidates upload ownership and its local dialog state.
  useLayoutEffect(() => {
    generation.current++;
    setBusy(false);
    setOpen(false);
    setQuery('');
    setVisibleCount(50);
    setError(null);
    setNotice(null);
    return () => {
      generation.current++;
      upload.current?.abort();
      upload.current = null;
      latest.current.onDirtyChange?.(false);
    };
  }, [scope]);

  function selectImage(imageId: string) {
    if (disabled || busy || !latest.current.onSelectPortrait) return;
    const outcome = latest.current.onSelectPortrait(imageId);
    setOpen(false);
    setError(null);
    setNotice(
      outcome?.widenedUse ? '본문용 이미지의 사용 위치를 대표 이미지와 본문으로 바꿨어요.' : null
    );
  }
  async function addFile(file: File) {
    if (disabled || upload.current) return;
    if (latest.current.images.length >= maxPackageImages) {
      setError('자료 하나에 이미지를 2,000개까지 등록할 수 있어요.');
      return;
    }
    const token = ++generation.current,
      originalScope = latest.current.scope,
      controller = new AbortController();
    upload.current = controller;
    setBusy(true);
    setError(null);
    setNotice(null);
    latest.current.onDirtyChange?.(true);
    const current = () =>
      generation.current === token &&
      latest.current.scope === originalScope &&
      !controller.signal.aborted;
    try {
      const image = await uploadPackageImage(file, controller.signal, 'profile');
      if (!current()) return;
      if (latest.current.images.length >= maxPackageImages)
        throw new UiError('자료 하나에 이미지를 2,000개까지 등록할 수 있어요.');
      latest.current.onAddPortrait(image);
      setNotice('대표 이미지 전용으로 추가했어요.');
    } catch (cause) {
      if (current()) setError(toUiMessage(cause, '업로드하지 못했어요.'));
    } finally {
      if (current()) {
        upload.current = null;
        setBusy(false);
        latest.current.onDirtyChange?.(false);
      }
    }
  }
  const needle = query.trim().toLocaleLowerCase();
  const found = images.filter((image) =>
    `${image.title} ${image.description}`.toLocaleLowerCase().includes(needle)
  );
  return (
    <section className="package-portrait-editor" aria-label={'대표 이미지 설정'}>
      <div className="package-portrait-media">
        <ContentAvatar className="package-portrait-avatar" content={previewContent} />
        <ActionMenu
          label={'대표 이미지 변경'}
          icon={EditIcon}
          align="start"
          className="package-portrait-menu"
        >
          <div className="action-menu-group">
            <button
              type="button"
              disabled={disabled || busy}
              onClick={() => fileInput.current?.click()}
            >
              <UploadIcon size={18} aria-hidden="true" />
              {'이미지 업로드'}
            </button>
            {onSelectPortrait && images.length > 0 && (
              <button
                type="button"
                disabled={disabled || busy}
                onClick={() => {
                  setQuery('');
                  setVisibleCount(50);
                  setOpen(true);
                }}
              >
                <ImagesIcon size={18} aria-hidden="true" />
                {'기존 이미지에서 선택'}
              </button>
            )}
            {portraitImageId && (
              <button
                type="button"
                disabled={disabled || busy}
                onClick={() => {
                  latest.current.onClearPortrait();
                  setError(null);
                  setNotice('대표 지정을 해제했어요. 이미지 파일은 자료에 남아요.');
                }}
              >
                <CloseIcon size={18} aria-hidden="true" />
                {'대표 이미지 해제'}
              </button>
            )}
          </div>
        </ActionMenu>
      </div>
      <div className="package-portrait-identity">{children}</div>
      <input
        ref={fileInput}
        type="file"
        hidden
        accept={PACKAGE_IMAGE_MIMES.join(',')}
        aria-label={'대표 이미지 업로드'}
        disabled={disabled || busy}
        onChange={(event) => {
          const file = event.target.files?.[0];
          event.target.value = '';
          if (file) void addFile(file);
        }}
      />
      {(busy || notice || error) && (
        <div className="package-portrait-status">
          {busy && (
            <div className="package-portrait-actions">
              <LoadingState presentation="inline" label={'대표 이미지를 업로드하고 있어요…'} />
              <button
                type="button"
                className="ghost"
                onClick={() => {
                  generation.current++;
                  upload.current?.abort();
                  upload.current = null;
                  setBusy(false);
                  latest.current.onDirtyChange?.(false);
                  setNotice('이미지 업로드를 취소했어요.');
                }}
              >
                {'업로드 취소'}
              </button>
            </div>
          )}
          {notice && <NoticeBanner>{notice}</NoticeBanner>}
          {error && <NoticeBanner tone="error">{error}</NoticeBanner>}
        </div>
      )}
      <Dialog
        open={open}
        title={'대표 이미지 선택'}
        onClose={() => setOpen(false)}
        scopeKey={scope}
      >
        <label>
          <span className="sr-only">{'이미지 검색'}</span>
          <span className="content-picker-search-field">
            <SearchIcon size={18} aria-hidden="true" />
            <input
              type="search"
              aria-label={'대표 이미지 검색'}
              value={query}
              onChange={(event) => {
                setQuery(event.target.value);
                setVisibleCount(50);
              }}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && !isImeCompositionEvent(event)) event.preventDefault();
              }}
              placeholder={'이름 또는 설명'}
            />
          </span>
        </label>
        <div className="package-portrait-choices">
          {found.slice(0, visibleCount).map((image) => (
            <button
              type="button"
              className="secondary content-picker-choice"
              key={image.id}
              aria-pressed={portraitImageId === image.id}
              disabled={disabled || busy}
              onClick={() => selectImage(image.id)}
            >
              <span className="content-avatar" aria-hidden="true">
                <img
                  src={packageImageThumbnailUrl(packageImageBlobUrl(image.blobHash))}
                  alt=""
                  loading="lazy"
                />
              </span>
              <span className="content-picker-copy">
                <strong>{image.title}</strong>
                <small>
                  {image.allowedUse === 'inline'
                    ? '본문 전용'
                    : image.allowedUse === 'profile'
                      ? '대표 이미지 전용'
                      : '대표 이미지와 본문'}
                </small>
              </span>
              {portraitImageId === image.id && <CheckIcon size={18} aria-hidden="true" />}
            </button>
          ))}
          {!found.length && <p className="muted">{'검색 결과가 없어요.'}</p>}
        </div>
        {found.length > visibleCount && (
          <button
            type="button"
            className="secondary"
            onClick={() => setVisibleCount((count) => count + 50)}
          >
            {`이미지 더 보기 (${formatNumber(Number(visibleCount))} / ${formatNumber(Number(found.length))})`}
          </button>
        )}
      </Dialog>
    </section>
  );
}

export function PackagePortraitEditor({
  value,
  onChange,
  onDirtyChange,
  disabled = false,
  children,
}: {
  value: RisuContent;
  onChange: (value: RisuContent) => void;
  onDirtyChange?: (dirty: boolean) => void;
  disabled?: boolean;
  children?: ReactNode;
}) {
  const latest = useRef({ value, onChange });
  latest.current = { value, onChange };
  const update = (next: RisuContent) => {
    latest.current.value = next;
    latest.current.onChange(next);
  };
  return (
    <GenericPortraitEditor
      scope={`${value.id}@${value.revision}`}
      previewContent={{
        id: value.id,
        revision: value.revision,
        title: value.title,
        description: '',
        kind: 'module',
        text: '',
        loading: 'pinned',
        relatedIds: [],
        package: value,
      }}
      images={value.images ?? []}
      portraitImageId={value.portraitImageId}
      disabled={disabled}
      onDirtyChange={onDirtyChange}
      onAddPortrait={(image) =>
        update({
          ...latest.current.value,
          images: [...(latest.current.value.images ?? []), image],
          portraitImageId: image.id,
        })
      }
      onSelectPortrait={(imageId) => {
        const chosen = withPortraitImage(latest.current.value, imageId);
        if (!chosen) return undefined;
        update(chosen.value);
        return { widenedUse: chosen.widenedUse };
      }}
      onClearPortrait={() => {
        const next = { ...latest.current.value };
        delete next.portraitImageId;
        update(next);
      }}
    >
      {children}
    </GenericPortraitEditor>
  );
}
