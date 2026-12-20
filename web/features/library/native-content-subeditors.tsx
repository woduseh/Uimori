import { useId, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  NATIVE_CONTENT_MAX_DOCUMENTS,
  type NativeContentDocument,
  type NativeContentDocumentMode,
  type NativeContentLoreActivationMode,
} from '../../../core/native-content-document.js';
import {
  PACKAGE_IMAGE_MIMES,
  packageImageThumbnailUrl,
  type PackageImage,
} from '../../../core/package-images.js';
import type { Content } from '../../../core/product.js';
import { toUiMessage } from '../../lib/api-errors.js';
import { formatNumber } from '../../lib/format.js';
import { ActionMenu } from '../../ui/ActionMenu.js';
import { DelimitedListInput } from '../../ui/DelimitedListInput.js';
import { EmptyState } from '../../ui/EmptyState.js';
import { LoadingState } from '../../ui/LoadingState.js';
import { NoticeBanner } from '../../ui/NoticeBanner.js';
import { SegmentedControl } from '../../ui/SegmentedControl.js';
import {
  AddIcon,
  CloseIcon,
  DeleteIcon,
  EditIcon,
  FavoriteIcon,
  PromptIcon,
  SearchIcon,
  UploadIcon,
} from '../../ui/ui-icons.js';
import { ContentAvatar } from './ContentAvatar.js';
import { maxPackageImages, uploadPackageImage } from './package-image-upload.js';

function nextContentDocumentId(existing: readonly NativeContentDocument[]): string {
  const taken = new Set(existing.map((doc) => doc.id));
  let index = existing.length + 1;
  while (taken.has(`doc_${index}`)) index++;
  return `doc_${index}`;
}

const DOCUMENT_MODE_OPTIONS: readonly { value: NativeContentDocumentMode; label: string }[] = [
  { value: 'always', label: '항상 포함' },
  { value: 'on-demand', label: '필요할 때 조회' },
];

const ACTIVATION_MODE_OPTIONS: readonly {
  value: NativeContentLoreActivationMode;
  label: string;
}[] = [
  { value: 'model', label: 'AI 판단 (기본)' },
  { value: 'discoverable', label: '도구 조회' },
  { value: 'risu-keyword', label: '키워드 일치' },
];

const ALLOWED_USE_OPTIONS: readonly { value: PackageImage['allowedUse']; label: string }[] = [
  { value: 'both', label: '프로필과 본문' },
  { value: 'profile', label: '프로필 전용' },
  { value: 'inline', label: '본문 전용' },
];

export function buildNativeDocumentsExcerpt(documents: readonly NativeContentDocument[]): string {
  const parts: string[] = [];
  let total = 0;
  for (const doc of documents) {
    if (doc.enabled === false) continue;
    const label = doc.title.trim();
    const body = doc.textMd.trim().slice(0, 400);
    if (!label && !body) continue;
    const line = label && body ? `${label}: ${body}` : label || body;
    if (total + line.length > 8_000) break;
    parts.push(line);
    total += line.length + 1;
  }
  return parts.join('\n');
}

export function NativeContentPortraitEditor({
  previewContent,
  images,
  portraitImageId,
  disabled,
  onAddPortrait,
  onClearPortrait,
  onBusyChange,
  children,
}: {
  previewContent: Content;
  images: readonly PackageImage[];
  portraitImageId: string | undefined;
  disabled: boolean;
  onAddPortrait: (image: PackageImage) => void;
  onClearPortrait: () => void;
  onBusyChange: (busy: boolean) => void;
  children?: ReactNode;
}) {
  const fileInput = useRef<HTMLInputElement>(null);
  const uploadRef = useRef<AbortController | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  async function uploadPortrait(file: File) {
    if (disabled || uploadRef.current) return;
    if (images.length >= maxPackageImages) {
      setError('자료 하나에 이미지를 더 추가할 수 없어요.');
      return;
    }
    const controller = new AbortController();
    uploadRef.current = controller;
    setBusy(true);
    setError(null);
    setNotice(null);
    onBusyChange(true);
    try {
      const image = await uploadPackageImage(file, controller.signal, 'profile');
      if (controller.signal.aborted) return;
      onAddPortrait(image);
      setNotice('대표 이미지로 추가했어요.');
    } catch (caught) {
      if (!controller.signal.aborted) setError(toUiMessage(caught, '업로드하지 못했어요.'));
    } finally {
      uploadRef.current = null;
      setBusy(false);
      onBusyChange(false);
    }
  }

  return (
    <section className="package-portrait-editor" aria-label="대표 이미지 설정">
      <div className="package-portrait-media">
        <ContentAvatar className="package-portrait-avatar" content={previewContent} />
        <ActionMenu
          label="대표 이미지 변경"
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
            {portraitImageId && (
              <button
                type="button"
                disabled={disabled || busy}
                onClick={() => {
                  onClearPortrait();
                  setNotice('대표 지정을 해제했어요.');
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
        aria-label="대표 이미지 업로드"
        disabled={disabled || busy}
        onChange={(event) => {
          const file = event.target.files?.[0];
          event.target.value = '';
          if (file) void uploadPortrait(file);
        }}
      />
      {(busy || notice || error) && (
        <div className="package-portrait-status">
          {busy && <LoadingState presentation="inline" label="대표 이미지를 업로드하고 있어요…" />}
          {notice && <NoticeBanner>{notice}</NoticeBanner>}
          {error && <NoticeBanner tone="error">{error}</NoticeBanner>}
        </div>
      )}
    </section>
  );
}

export function NativeContentDocumentsEditor({
  documents,
  loreActivationMode,
  emptyTitle,
  emptyDescription,
  defaultNewMode,
  disabled,
  onChange,
}: {
  documents: readonly NativeContentDocument[];
  loreActivationMode: NativeContentLoreActivationMode | undefined;
  emptyTitle: string;
  emptyDescription: string;
  defaultNewMode: NativeContentDocumentMode;
  disabled: boolean;
  onChange: (
    nextDocuments: NativeContentDocument[],
    nextMode: NativeContentLoreActivationMode | undefined
  ) => void;
}) {
  const titleInputId = useId();
  const keywordsInputId = useId();
  const bodyInputId = useId();
  const [selectedDocId, setSelectedDocId] = useState<string>(() => documents[0]?.id ?? '');
  const [search, setSearch] = useState('');

  const selectedDoc = documents.find((doc) => doc.id === selectedDocId) ?? documents[0] ?? null;
  const hasOnDemand = documents.some((doc) => doc.mode === 'on-demand' && doc.enabled !== false);
  const effectiveActivationMode: NativeContentLoreActivationMode = loreActivationMode ?? 'model';

  const filteredDocuments = useMemo(() => {
    const q = search.trim().toLocaleLowerCase();
    if (!q) return documents;
    return documents.filter((doc) =>
      `${doc.id} ${doc.title} ${(doc.keywords ?? []).join(' ')} ${doc.textMd}`
        .toLocaleLowerCase()
        .includes(q)
    );
  }, [documents, search]);

  function addDocument() {
    if (disabled || documents.length >= NATIVE_CONTENT_MAX_DOCUMENTS) return;
    const id = nextContentDocumentId(documents);
    const created: NativeContentDocument = {
      id,
      title: `문서 ${documents.length + 1}`,
      mode: defaultNewMode,
      textMd: '',
    };
    onChange([...documents, created], loreActivationMode);
    setSelectedDocId(id);
  }

  function updateDocument(
    targetId: string,
    updater: (current: NativeContentDocument) => NativeContentDocument
  ) {
    onChange(
      documents.map((doc) => (doc.id === targetId ? updater(doc) : doc)),
      loreActivationMode
    );
  }

  function removeDocument(targetId: string) {
    const remaining = documents.filter((doc) => doc.id !== targetId);
    onChange(remaining, remaining.length > 0 ? loreActivationMode : undefined);
    setSelectedDocId(remaining[0]?.id ?? '');
  }

  if (documents.length === 0) {
    return (
      <div className="native-section-body">
        <EmptyState
          className="native-empty"
          title={emptyTitle}
          actions={
            <button
              type="button"
              className="primary"
              disabled={disabled}
              data-testid="native-content-document-add-empty"
              onClick={addDocument}
            >
              <AddIcon size={18} aria-hidden="true" />
              {'문서 추가'}
            </button>
          }
        >
          {emptyDescription}
        </EmptyState>
      </div>
    );
  }

  return (
    <div
      className="native-editor-split studio-entity-split"
      data-testid="native-content-documents-panel"
    >
      <div className="studio-mobile-switcher" aria-label="문서 전환">
        <select
          aria-label="편집할 문서 선택"
          value={selectedDoc?.id ?? ''}
          onChange={(event) => setSelectedDocId(event.target.value)}
        >
          {documents.map((doc) => (
            <option key={doc.id} value={doc.id}>
              {doc.title || doc.id}
            </option>
          ))}
        </select>
        <button
          type="button"
          className="secondary"
          disabled={disabled || documents.length >= NATIVE_CONTENT_MAX_DOCUMENTS}
          onClick={addDocument}
        >
          <AddIcon size={16} aria-hidden="true" />
          {'추가'}
        </button>
      </div>

      <div className="native-item-list studio-directory-rail">
        <div className="native-list-heading">
          <strong>{`문서 (${formatNumber(documents.length)})`}</strong>
          <button
            type="button"
            className="secondary"
            disabled={disabled || documents.length >= NATIVE_CONTENT_MAX_DOCUMENTS}
            data-testid="native-content-document-add-button"
            onClick={addDocument}
          >
            <AddIcon size={16} aria-hidden="true" />
            {'추가'}
          </button>
        </div>

        {hasOnDemand && (
          <div className="studio-prose-block">
            <span className="studio-field-label">{'필요시 조회 활성화 방식'}</span>
            <SegmentedControl
              label="필요시 조회 활성화 방식"
              value={effectiveActivationMode}
              options={ACTIVATION_MODE_OPTIONS}
              disabled={disabled}
              onChange={(nextMode) => onChange([...documents], nextMode)}
            />
          </div>
        )}

        {documents.length > 4 && (
          <div className="entity-list-filters">
            <div className="studio-search-box">
              <SearchIcon size={14} aria-hidden="true" />
              <input
                type="search"
                aria-label="문서 검색"
                placeholder="제목, 키워드, 본문으로 찾기"
                value={search}
                onChange={(event) => setSearch(event.target.value)}
              />
            </div>
          </div>
        )}

        {filteredDocuments.map((doc) => {
          const badge =
            doc.enabled === false ? '비활성' : doc.mode === 'always' ? '항상 포함' : '필요시 조회';
          return (
            <button
              key={doc.id}
              type="button"
              className="studio-opening-row"
              aria-current={selectedDoc?.id === doc.id ? 'true' : undefined}
              onClick={() => setSelectedDocId(doc.id)}
            >
              <span className="studio-opening-thumb" aria-hidden="true">
                <PromptIcon size={14} />
              </span>
              <span className="studio-opening-row-body">
                <span className="native-opening-row-head">
                  <strong className="studio-opening-row-title">{doc.title || doc.id}</strong>
                  <span className="studio-inline-tag">{badge}</span>
                </span>
                <small className="studio-opening-excerpt">
                  {doc.keywords?.length
                    ? `키워드: ${doc.keywords.join(', ')}`
                    : doc.textMd.trim()
                      ? `${doc.textMd.trim().slice(0, 44)}…`
                      : '내용 없음'}
                </small>
              </span>
            </button>
          );
        })}
      </div>

      {selectedDoc && (
        <div className="studio-writing-sheet">
          <div className="studio-prose-block">
            <div className="studio-field-head">
              <label htmlFor={titleInputId} className="studio-field-label">
                {'문서 제목'}
              </label>
              <div className="ui-meta-row">
                <label className="checkbox-inline">
                  <input
                    type="checkbox"
                    checked={selectedDoc.enabled !== false}
                    disabled={disabled}
                    onChange={(event) =>
                      updateDocument(selectedDoc.id, (current) => {
                        const next = { ...current };
                        if (event.target.checked) delete next.enabled;
                        else next.enabled = false;
                        return next;
                      })
                    }
                  />
                  {'문서 활성화'}
                </label>
                <button
                  type="button"
                  className="ghost"
                  disabled={disabled}
                  onClick={() => removeDocument(selectedDoc.id)}
                >
                  <DeleteIcon size={16} aria-hidden="true" />
                  {'문서 삭제'}
                </button>
              </div>
            </div>
            <input
              id={titleInputId}
              type="text"
              maxLength={200}
              placeholder="문서 제목을 입력해 주세요."
              value={selectedDoc.title}
              disabled={disabled}
              onChange={(event) =>
                updateDocument(selectedDoc.id, (current) => ({
                  ...current,
                  title: event.target.value,
                }))
              }
            />
          </div>

          <div className="studio-prose-block">
            <span className="studio-field-label">{'포함 방식'}</span>
            <SegmentedControl
              label="문서 포함 방식"
              value={selectedDoc.mode}
              options={DOCUMENT_MODE_OPTIONS}
              disabled={disabled}
              onChange={(nextMode) =>
                updateDocument(selectedDoc.id, (current) => ({
                  ...current,
                  mode: nextMode,
                }))
              }
            />
          </div>

          {(selectedDoc.mode === 'on-demand' || Boolean(selectedDoc.keywords?.length)) && (
            <div className="studio-prose-block">
              <label htmlFor={keywordsInputId} className="studio-field-label">
                {'활성화 키워드 (선택, 쉼표로 구분)'}
              </label>
              <DelimitedListInput
                id={keywordsInputId}
                aria-label="활성화 키워드"
                placeholder="예: 학생회, 규율, 비공개 서고"
                value={selectedDoc.keywords ?? []}
                disabled={disabled}
                onChange={(nextKeywords) =>
                  updateDocument(selectedDoc.id, (current) => {
                    const next = { ...current };
                    if (nextKeywords.length > 0) next.keywords = nextKeywords;
                    else delete next.keywords;
                    return next;
                  })
                }
              />
            </div>
          )}

          <div className="studio-prose-block studio-prose-divider">
            <div className="studio-field-head">
              <label htmlFor={bodyInputId} className="studio-field-label">
                {'문서 본문'}
              </label>
              <span className="studio-char-count" aria-hidden="true">
                {`${formatNumber(selectedDoc.textMd.length)}자`}
              </span>
            </div>
            <textarea
              id={bodyInputId}
              className="studio-prose-area"
              rows={18}
              placeholder="배경 설정, 관계 기록, Story UI 가이드 등을 마크다운으로 작성해 보세요."
              value={selectedDoc.textMd}
              disabled={disabled}
              onChange={(event) =>
                updateDocument(selectedDoc.id, (current) => ({
                  ...current,
                  textMd: event.target.value,
                }))
              }
            />
          </div>
        </div>
      )}
    </div>
  );
}

export function NativeContentImagesEditor({
  images,
  portraitImageId,
  disabled,
  onAddImages,
  onUpdateImage,
  onSelectPortrait,
  onDeleteImage,
}: {
  images: readonly PackageImage[];
  portraitImageId: string | undefined;
  disabled: boolean;
  onAddImages: (added: PackageImage[]) => void;
  onUpdateImage: (imageId: string, updater: (current: PackageImage) => PackageImage) => void;
  onSelectPortrait: (imageId: string | undefined) => void;
  onDeleteImage: (imageId: string) => void;
}) {
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string>(() => images[0]?.id ?? '');

  const selectedImage = images.find((img) => img.id === selectedId) ?? images[0] ?? null;

  async function handleFiles(files: FileList | null) {
    if (!files?.length || disabled || busy) return;
    if (images.length + files.length > maxPackageImages) {
      setError('이미지 개수 한도를 초과했어요.');
      return;
    }
    setBusy(true);
    setError(null);
    const controller = new AbortController();
    try {
      const uploaded: PackageImage[] = [];
      for (const file of Array.from(files)) {
        const img = await uploadPackageImage(file, controller.signal, 'both');
        uploaded.push(img);
      }
      if (uploaded.length > 0) {
        onAddImages(uploaded);
        setSelectedId(uploaded[0]!.id);
      }
    } catch (caught) {
      setError(toUiMessage(caught, '이미지를 업로드하지 못했어요.'));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="native-section-body">
      {error && <NoticeBanner tone="error">{error}</NoticeBanner>}
      {busy && <LoadingState presentation="inline" label="이미지를 업로드하고 있어요…" />}
      <input
        ref={fileInputRef}
        type="file"
        hidden
        multiple
        accept={PACKAGE_IMAGE_MIMES.join(',')}
        disabled={disabled || busy}
        onChange={(event) => {
          const files = event.target.files;
          void handleFiles(files);
          event.target.value = '';
        }}
      />
      {images.length === 0 ? (
        <EmptyState
          className="native-empty"
          title="등록한 이미지가 없어요"
          actions={
            <button
              type="button"
              className="primary"
              disabled={disabled || busy}
              onClick={() => fileInputRef.current?.click()}
            >
              <UploadIcon size={18} aria-hidden="true" />
              {'이미지 업로드'}
            </button>
          }
        >
          {'초상화나 외형 레퍼런스로 사용할 이미지를 업로드해 보세요.'}
        </EmptyState>
      ) : (
        <div className="native-editor-split studio-entity-split">
          <div className="native-item-list studio-directory-rail">
            <div className="native-list-heading">
              <strong>{`이미지 (${formatNumber(images.length)})`}</strong>
              <button
                type="button"
                className="secondary"
                disabled={disabled || busy || images.length >= maxPackageImages}
                onClick={() => fileInputRef.current?.click()}
              >
                <UploadIcon size={16} aria-hidden="true" />
                {'추가'}
              </button>
            </div>
            {images.map((image) => {
              const isPortrait = portraitImageId === image.id;
              return (
                <button
                  key={image.id}
                  type="button"
                  className="studio-opening-row"
                  aria-current={selectedImage?.id === image.id ? 'true' : undefined}
                  onClick={() => setSelectedId(image.id)}
                >
                  <img
                    className="studio-opening-thumb"
                    src={packageImageThumbnailUrl(image.blobHash, 256)}
                    alt=""
                    loading="lazy"
                  />
                  <span className="studio-opening-row-body">
                    <span className="native-opening-row-head">
                      <strong className="studio-opening-row-title">
                        {image.title || image.id}
                      </strong>
                      {isPortrait && <span className="studio-inline-tag">{'대표'}</span>}
                    </span>
                    <small className="studio-opening-excerpt">{image.id}</small>
                  </span>
                </button>
              );
            })}
          </div>

          {selectedImage && (
            <div className="studio-writing-sheet">
              <div className="studio-prose-block">
                <div className="studio-field-head">
                  <strong className="studio-field-label">{selectedImage.title}</strong>
                  <div className="ui-meta-row">
                    {portraitImageId === selectedImage.id ? (
                      <button
                        type="button"
                        className="secondary"
                        disabled={disabled}
                        onClick={() => onSelectPortrait(undefined)}
                      >
                        <CloseIcon size={16} aria-hidden="true" />
                        {'대표 해제'}
                      </button>
                    ) : (
                      <button
                        type="button"
                        className="secondary"
                        disabled={disabled}
                        onClick={() => onSelectPortrait(selectedImage.id)}
                      >
                        <FavoriteIcon size={16} aria-hidden="true" />
                        {'대표 이미지로 지정'}
                      </button>
                    )}
                    <button
                      type="button"
                      className="ghost"
                      disabled={disabled}
                      onClick={() => {
                        const remaining = images.filter((item) => item.id !== selectedImage.id);
                        onDeleteImage(selectedImage.id);
                        setSelectedId(remaining[0]?.id ?? '');
                      }}
                    >
                      <DeleteIcon size={16} aria-hidden="true" />
                      {'삭제'}
                    </button>
                  </div>
                </div>
                <img
                  src={packageImageThumbnailUrl(selectedImage.blobHash, 512)}
                  alt={selectedImage.title}
                  style={{ maxWidth: '240px', borderRadius: '10px' }}
                />
              </div>

              <div className="studio-prose-block">
                <label className="studio-field-label">
                  {'이미지 이름'}
                  <input
                    type="text"
                    maxLength={200}
                    value={selectedImage.title}
                    disabled={disabled}
                    onChange={(event) =>
                      onUpdateImage(selectedImage.id, (current) => ({
                        ...current,
                        title: event.target.value,
                      }))
                    }
                  />
                </label>
              </div>

              <div className="studio-prose-block">
                <span className="studio-field-label">{'사용 범위'}</span>
                <SegmentedControl
                  label="이미지 사용 범위"
                  value={selectedImage.allowedUse}
                  options={ALLOWED_USE_OPTIONS}
                  disabled={disabled}
                  onChange={(nextUse) => {
                    onUpdateImage(selectedImage.id, (current) => ({
                      ...current,
                      allowedUse: nextUse,
                    }));
                    if (nextUse === 'inline' && portraitImageId === selectedImage.id) {
                      onSelectPortrait(undefined);
                    }
                  }}
                />
              </div>

              <div className="studio-prose-block">
                <label className="studio-field-label">
                  {'이미지 메모 (선택)'}
                  <textarea
                    rows={3}
                    maxLength={2000}
                    value={selectedImage.description}
                    disabled={disabled}
                    onChange={(event) =>
                      onUpdateImage(selectedImage.id, (current) => ({
                        ...current,
                        description: event.target.value,
                      }))
                    }
                  />
                </label>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
