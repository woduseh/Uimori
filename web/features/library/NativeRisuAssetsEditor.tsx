import { formatNumber } from '../../lib/format.js';
import { ImageMetadataFields } from './ImageMetadataFields.js';
import { Fragment, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ActionMenu } from '../../ui/ActionMenu.js';
import { SegmentedControl } from '../../ui/SegmentedControl.js';
import { withPortraitImage } from './content-portrait.js';
import type { RisuContent } from '../../../core/risu-content.js';
import { buildAssetDirectoryTree } from '../../../core/asset-tree.js';
import { PACKAGE_IMAGE_MIMES } from '../../../core/package-images.js';
import {
  addNativeRisuImage,
  nativeImageNames,
  removeNativeRisuImage,
  replaceNativeRisuImage,
  unmappedNativeAssetCount,
} from '../../../core/risu-native-assets.js';
import { uploadPackageImage } from './package-image-upload.js';
import { toUiMessage } from '../../lib/api-errors.js';
import { Dialog } from '../../ui/Dialog.js';
import { LoadingState } from '../../ui/LoadingState.js';
import { NoticeBanner } from '../../ui/NoticeBanner.js';
import { IconButton } from '../../ui/IconButton.js';
import {
  CheckIcon,
  CloseIcon,
  CopyIcon,
  DeleteIcon,
  ExpandIcon,
  FolderIcon,
  ImageAddIcon,
  ImagesIcon,
  PersonaIcon,
  SearchIcon,
} from '../../ui/ui-icons.js';
import { AssetDirectoryTreeRail, OTHER_FOLDER_ID } from './AssetDirectoryTreeRail.js';
import './content-picker.css';
import './native-risu-assets.css';
import '../../ui/deletion.css';
import { EmptyState } from '../../ui/EmptyState.js';

type Props = {
  value: RisuContent;
  onChange: (value: RisuContent) => void;
  onBusyChange?: (busy: boolean) => void;
};
const pageSize = 60;
const NARROW_WIDTH = 640;
const WIDE_TREE_INSPECTOR_WIDTH = 880;

function folderMatches(itemFolderId: string, selectedFolderId: string): boolean {
  if (!selectedFolderId) return true;
  if (selectedFolderId === OTHER_FOLDER_ID) return itemFolderId === '';
  return itemFolderId === selectedFolderId || itemFolderId.startsWith(`${selectedFolderId}/`);
}

export function NativeRisuAssetsEditor({ value, onChange, onBusyChange }: Props) {
  const variantSelectId = useId();
  const scope = `${value.id}@${value.revision}`;
  const [areaWidth, setAreaWidth] = useState(1000);
  const narrow = areaWidth < NARROW_WIDTH;
  const latest = useRef({ value, onChange, onBusyChange, scope, narrow });
  latest.current = { value, onChange, onBusyChange, scope, narrow };
  const upload = useRef<AbortController | null>(null),
    generation = useRef(0),
    stageScrollRef = useRef<HTMLDivElement>(null);
  const [query, setQuery] = useState(''),
    [selected, setSelected] = useState(''),
    [page, setPage] = useState(0),
    [viewMode, setViewMode] = useState<'tree' | 'all'>('tree'),
    [folderId, setFolderId] = useState(''),
    [expandedFolders, setExpandedFolders] = useState<Set<string>>(() => new Set()),
    [treeFilter, setTreeFilter] = useState(''),
    [variantFilter, setVariantFilter] = useState(''),
    [mobileTreeOpen, setMobileTreeOpen] = useState(false);
  const [uploadFailures, setUploadFailures] = useState<{ file: string; error: string }[]>([]);
  const [busy, setBusy] = useState(false),
    [notice, setNotice] = useState<string | null>(null),
    [error, setError] = useState<string | null>(null),
    [removing, setRemoving] = useState(''),
    [dropActive, setDropActive] = useState(false),
    [area, setArea] = useState<HTMLElement | null>(null);

  useLayoutEffect(() => {
    if (!area) return;
    const observer = new ResizeObserver(([entry]) => setAreaWidth(entry!.contentRect.width));
    observer.observe(area);
    return () => observer.disconnect();
  }, [area]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: Revision changes invalidate upload ownership and local browser state.
  useLayoutEffect(() => {
    generation.current++;
    setBusy(false);
    setSelected('');
    setQuery('');
    setPage(0);
    setViewMode('tree');
    setFolderId('');
    setExpandedFolders(new Set());
    setTreeFilter('');
    setVariantFilter('');
    setMobileTreeOpen(false);
    setNotice(null);
    setError(null);
    setUploadFailures([]);
    setRemoving('');
    return () => {
      generation.current++;
      upload.current?.abort();
      upload.current = null;
      latest.current.onBusyChange?.(false);
    };
  }, [scope]);

  const change = (next: RisuContent) => {
    latest.current.value = next;
    latest.current.onChange(next);
  };

  async function filesChosen(files: File[], replacing?: string) {
    if (!files.length || upload.current) return;
    if (!replacing && (latest.current.value.images?.length ?? 0) + files.length > 2000) {
      setError('자료 하나에 이미지를 2,000개까지 등록할 수 있어요.');
      return;
    }
    const token = ++generation.current,
      owner = latest.current.scope,
      controller = new AbortController();
    upload.current = controller;
    setBusy(true);
    setError(null);
    setUploadFailures([]);
    setNotice(null);
    latest.current.onBusyChange?.(true);
    const current = () =>
      generation.current === token && latest.current.scope === owner && !controller.signal.aborted;
    let completed = 0;
    const failures: { file: string; error: string }[] = [];
    try {
      for (const file of files) {
        if (!current()) return;
        try {
          const image = await uploadPackageImage(file, controller.signal, 'both');
          if (!current()) return;
          const next = replacing
            ? replaceNativeRisuImage(latest.current.value, replacing, image)
            : addNativeRisuImage(latest.current.value, image);
          change(next);
          if (replacing || !latest.current.narrow) setSelected(replacing ?? image.id);
          completed++;
        } catch (cause) {
          if (!current()) return;
          failures.push({
            file: file.name,
            error: toUiMessage(cause, '이미지를 업로드하지 못했어요.'),
          });
        }
      }
      if (current()) {
        setNotice(
          replacing && completed
            ? '이미지를 교체했어요.'
            : `이미지 ${formatNumber(completed)}개를 추가했어요.`
        );
        setUploadFailures(failures.slice(0, 5));
      }
    } finally {
      if (current()) {
        upload.current = null;
        setBusy(false);
        latest.current.onBusyChange?.(false);
      }
    }
  }

  function setPortrait(imageId: string) {
    if (busy) return;
    const chosen = withPortraitImage(latest.current.value, imageId);
    if (!chosen) return;
    change(chosen.value);
    setError(null);
    setNotice(
      chosen.widenedUse
        ? '본문용 이미지의 사용 위치를 대표 이미지와 본문으로 바꿨어요.'
        : '대표 이미지로 지정했어요. 자료를 저장하면 반영돼요.'
    );
  }

  async function copyReference(imageId: string) {
    const current = latest.current.value;
    const name =
      nativeImageNames(current, imageId)[0] ??
      current.images?.find((image) => image.id === imageId)?.title ??
      '';
    try {
      if (!navigator.clipboard) throw new Error('Clipboard unavailable');
      await navigator.clipboard.writeText(name);
      setError(null);
      setNotice('참조 이름을 복사했어요.');
    } catch {
      setNotice(null);
      setError('복사하지 못했어요.');
    }
  }

  const images = value.images ?? [],
    needle = query.trim().toLocaleLowerCase();

  const { imageNameMap, tree } = useMemo(() => {
    const map = new Map<string, string[]>();
    const names: string[] = [];
    for (const image of images) {
      const nativeNames = nativeImageNames(value, image.id);
      const keys = nativeNames.length ? nativeNames : [image.title];
      map.set(image.id, keys);
      names.push(...keys);
    }
    return { imageNameMap: map, tree: buildAssetDirectoryTree(names) };
  }, [images, value]);

  const effectiveViewMode = tree.hasTree ? viewMode : 'all';
  const validFolderIds = useMemo(() => {
    const ids = new Set<string>(['']);
    if (tree.ungroupedCount > 0) ids.add(OTHER_FOLDER_ID);
    const walk = (nodes: typeof tree.root.children) => {
      for (const node of nodes) {
        ids.add(node.id);
        walk(node.children);
      }
    };
    walk(tree.root.children);
    return ids;
  }, [tree]);
  const effectiveFolderId = validFolderIds.has(folderId) ? folderId : '';

  const effectiveExpanded = useMemo(() => {
    if (tree.root.children.length === 1 && tree.root.children[0]!.children.length > 0) {
      const next = new Set(expandedFolders);
      next.add(tree.root.children[0]!.id);
      return next;
    }
    return expandedFolders;
  }, [expandedFolders, tree.root.children]);

  const variantOptions = useMemo(() => {
    const counts = new Map<string, number>();
    for (const image of images) {
      const keys = imageNameMap.get(image.id) ?? [image.title];
      const matchedVariants = new Set<string>();
      for (const key of keys) {
        const entry = tree.items[key];
        if (!entry?.variant) continue;
        if (effectiveViewMode === 'tree' && !folderMatches(entry.folderId, effectiveFolderId))
          continue;
        matchedVariants.add(entry.variant);
      }
      for (const variant of matchedVariants) {
        counts.set(variant, (counts.get(variant) ?? 0) + 1);
      }
    }
    const repeated = [...counts.entries()]
      .filter(([, count]) => count >= 2)
      .sort((a, b) => a[0].localeCompare(b[0]));
    return repeated.length >= 2 ? repeated : [];
  }, [effectiveFolderId, effectiveViewMode, imageNameMap, images, tree.items]);

  const effectiveVariant = variantOptions.some(([variant]) => variant === variantFilter)
    ? variantFilter
    : '';

  const found = useMemo(() => {
    return images.filter((image) => {
      const keys = imageNameMap.get(image.id) ?? [image.title];
      if (effectiveViewMode === 'tree' && effectiveFolderId) {
        const inFolder = keys.some((key) => {
          const entry = tree.items[key];
          return folderMatches(entry?.folderId ?? '', effectiveFolderId);
        });
        if (!inFolder) return false;
      }
      if (effectiveVariant) {
        const hasVariant = keys.some((key) => {
          const entry = tree.items[key];
          if (!entry || entry.variant !== effectiveVariant) return false;
          return effectiveViewMode !== 'tree' || folderMatches(entry.folderId, effectiveFolderId);
        });
        if (!hasVariant) return false;
      }
      if (!needle) return true;
      return `${image.title} ${image.description} ${keys.join(' ')}`
        .toLocaleLowerCase()
        .includes(needle);
    });
  }, [
    effectiveFolderId,
    effectiveVariant,
    effectiveViewMode,
    imageNameMap,
    images,
    needle,
    tree.items,
  ]);

  const inLeafFolder = useMemo(() => {
    if (effectiveViewMode !== 'tree' || !effectiveFolderId || effectiveFolderId === OTHER_FOLDER_ID)
      return false;
    return found.every((image) => {
      const primary = (imageNameMap.get(image.id) ?? [image.title])[0]!;
      return tree.items[primary]?.folderId === effectiveFolderId;
    });
  }, [effectiveFolderId, effectiveViewMode, found, imageNameMap, tree.items]);

  const estimatedCompressedTokens = Math.max(1, Math.ceil(tree.compression.compressedChars / 3.5));
  const currentPage = Math.min(page, Math.max(0, Math.ceil(found.length / pageSize) - 1));
  const active = images.find((image) => image.id === selected),
    pending = images.find((image) => image.id === removing);
  const missing = unmappedNativeAssetCount(value);

  const inlineInspector =
    !narrow && (effectiveViewMode !== 'tree' || areaWidth >= WIDE_TREE_INSPECTOR_WIDTH);
  const showInlineInspector = inlineInspector && (effectiveViewMode !== 'tree' || !!active);
  const showDialogInspector = !inlineInspector && !!active;

  function resetStageScroll() {
    stageScrollRef.current?.scrollTo({ top: 0 });
  }

  function selectFolder(nextFolder: string) {
    setFolderId(nextFolder);
    setPage(0);
    setMobileTreeOpen(false);
    resetStageScroll();
    if (nextFolder && nextFolder !== OTHER_FOLDER_ID) {
      setExpandedFolders((prev) => {
        if (prev.has(nextFolder)) return prev;
        const next = new Set(prev);
        next.add(nextFolder);
        return next;
      });
    }
  }

  function toggleFolder(targetId: string) {
    setExpandedFolders((prev) => {
      const next = new Set(prev);
      if (next.has(targetId)) next.delete(targetId);
      else next.add(targetId);
      return next;
    });
  }

  function tileDisplayLabel(image: NonNullable<RisuContent['images']>[number]): string {
    const primary = (imageNameMap.get(image.id) ?? [image.title])[0]!;
    const item = tree.items[primary];
    if (!item || effectiveViewMode !== 'tree') return image.title;
    if (inLeafFolder) return item.leaf;
    if (item.path.length) return `${item.path.join(' / ')} / ${item.leaf}`;
    return image.title;
  }

  const folderBreadcrumbParts =
    effectiveFolderId === '' || effectiveFolderId === OTHER_FOLDER_ID
      ? []
      : effectiveFolderId.split('/');

  const mobileFolderDisplay =
    effectiveFolderId === ''
      ? '전체 에셋'
      : effectiveFolderId === OTHER_FOLDER_ID
        ? '기타 단독 에셋'
        : folderBreadcrumbParts.join(' / ');

  const detail = (currentActive: NonNullable<RisuContent['images']>[number]) => {
    const names = nativeImageNames(value, currentActive.id);
    const primaryItem = tree.items[names[0] ?? currentActive.title];
    return (
      <>
        <img
          className="native-assets-preview"
          src={`/api/package-image-blobs/${currentActive.blobHash}`}
          alt={currentActive.title}
        />
        <ImageMetadataFields
          image={currentActive}
          portrait={currentActive.id === value.portraitImageId}
          onChange={(next) =>
            change({
              ...value,
              images: images.map((image) => (image.id === next.id ? next : image)),
            })
          }
        />
        {primaryItem && primaryItem.path.length > 0 && (
          <p className="muted native-assets-virtual-path">
            {`가상 폴더: ${primaryItem.path.join(' / ')}`}
          </p>
        )}
        <details>
          <summary>{'스크립트 참조 이름'}</summary>
          <code>{names.join(', ') || currentActive.id}</code>
        </details>
        <div className="native-assets-actions">
          <label className={`secondary file-picker-button${busy ? ' is-disabled' : ''}`}>
            {'파일 교체'}
            <input
              type="file"
              accept={PACKAGE_IMAGE_MIMES.join(',')}
              disabled={busy}
              aria-label={'선택한 Risu 이미지 파일 교체'}
              onChange={(event) => {
                const file = event.target.files?.[0];
                event.target.value = '';
                if (file) void filesChosen([file], currentActive.id);
              }}
            />
          </label>
          <IconButton
            label={'선택한 에셋 삭제'}
            icon={DeleteIcon}
            disabled={busy}
            onClick={() => setRemoving(currentActive.id)}
          />
          {inlineInspector && (
            <IconButton
              label={`${currentActive.title} 닫기`}
              icon={CloseIcon}
              className="secondary"
              onClick={() => setSelected('')}
            />
          )}
        </div>
      </>
    );
  };

  return (
    <section
      ref={setArea}
      className="native-risu-assets"
      aria-label={'Risu 에셋 편집'}
      data-drop-active={dropActive || undefined}
      onDragOver={(event) => {
        if (busy || !event.dataTransfer.types.includes('Files')) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = 'copy';
        setDropActive(true);
      }}
      onDragLeave={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDropActive(false);
      }}
      onDrop={(event) => {
        if (!event.dataTransfer.types.includes('Files')) return;
        event.preventDefault();
        setDropActive(false);
        if (!busy) void filesChosen(Array.from(event.dataTransfer.files));
      }}
    >
      <div className="native-assets-toolbar">
        <label className="native-assets-search">
          <span className="sr-only">{'에셋 검색'}</span>
          <span className="content-picker-search-field">
            <SearchIcon size={18} aria-hidden="true" />
            <input
              type="search"
              value={query}
              placeholder={'에셋 이름으로 검색'}
              onChange={(event) => {
                setQuery(event.target.value);
                setPage(0);
                resetStageScroll();
              }}
              onKeyDown={(event) => {
                if (event.key === 'Enter') event.preventDefault();
              }}
            />
          </span>
        </label>
        {tree.hasTree && (
          <SegmentedControl<'tree' | 'all'>
            label={'에셋 보기 방식'}
            size="compact"
            value={effectiveViewMode}
            options={[
              { value: 'tree', label: '트리 보기' },
              { value: 'all', label: '전체 보기' },
            ]}
            onChange={(next) => {
              setViewMode(next);
              setPage(0);
              resetStageScroll();
            }}
          />
        )}
        <label className={`secondary file-picker-button${busy ? ' is-disabled' : ''}`}>
          <ImageAddIcon size={18} aria-hidden="true" />
          {'이미지 추가'}
          <input
            type="file"
            multiple
            accept={PACKAGE_IMAGE_MIMES.join(',')}
            disabled={busy}
            aria-label={'Risu 이미지 추가'}
            onChange={(event) => {
              const files = Array.from(event.target.files ?? []);
              event.target.value = '';
              void filesChosen(files);
            }}
          />
        </label>
      </div>
      {missing > 0 && (
        <p className="muted native-assets-unavailable">
          {`이미지로 읽지 못한 원문 에셋 ${formatNumber(Number(missing))}개는 보존하고 있어요. 이 화면에서는 편집할 수 없으며, 내장 파일이 누락된 자료는 CHARX 내보내기가 제한될 수 있어요.`}
        </p>
      )}
      {busy && (
        <LoadingState
          presentation="inline"
          label={'이미지를 업로드하고 있어요. 업로드가 끝난 뒤 저장해 주세요.'}
        />
      )}
      {notice && <NoticeBanner>{notice}</NoticeBanner>}
      {(error || uploadFailures.length > 0) && (
        <NoticeBanner tone="error" className="native-assets-error">
          {error && error}
          {uploadFailures.map((failure, index) => (
            <p key={index}>{`${failure.file}: ${failure.error}`}</p>
          ))}
        </NoticeBanner>
      )}
      <div
        className={`native-assets-workbench${effectiveViewMode === 'tree' ? ' is-tree' : ''}${showInlineInspector ? ' has-inspector' : ''}`}
        data-narrow={narrow || undefined}
      >
        {effectiveViewMode === 'tree' && narrow && (
          <div className="native-assets-mobile-tree">
            <button
              type="button"
              className="native-assets-mobile-tree-trigger"
              aria-expanded={mobileTreeOpen}
              onClick={() => setMobileTreeOpen((open) => !open)}
            >
              <span className="native-assets-mobile-tree-label">
                <FolderIcon size={16} aria-hidden="true" />
                <span>{mobileFolderDisplay}</span>
              </span>
              <span className="native-assets-mobile-tree-meta">
                <span>{`${formatNumber(found.length)}개`}</span>
                <ExpandIcon
                  size={16}
                  className="native-tree-chevron"
                  data-open={mobileTreeOpen || undefined}
                  aria-hidden="true"
                />
              </span>
            </button>
            {mobileTreeOpen && (
              <div className="native-assets-mobile-tree-drawer">
                <AssetDirectoryTreeRail
                  tree={tree}
                  totalImages={images.length}
                  folderId={effectiveFolderId}
                  expanded={effectiveExpanded}
                  treeFilter={treeFilter}
                  estimatedCompressedTokens={estimatedCompressedTokens}
                  onTreeFilterChange={setTreeFilter}
                  onSelectFolder={selectFolder}
                  onToggleFolder={toggleFolder}
                />
              </div>
            )}
          </div>
        )}
        <div className="native-assets-workbench-body">
          {effectiveViewMode === 'tree' && !narrow && (
            <aside className="native-assets-tree-rail" aria-label={'에셋 폴더 탐색'}>
              <AssetDirectoryTreeRail
                tree={tree}
                totalImages={images.length}
                folderId={effectiveFolderId}
                expanded={effectiveExpanded}
                treeFilter={treeFilter}
                estimatedCompressedTokens={estimatedCompressedTokens}
                onTreeFilterChange={setTreeFilter}
                onSelectFolder={selectFolder}
                onToggleFolder={toggleFolder}
              />
            </aside>
          )}
          <div className="native-assets-stage">
            {((effectiveViewMode === 'tree' &&
              (!narrow || effectiveFolderId !== '' || variantOptions.length > 0)) ||
              variantOptions.length > 0) && (
              <div className="native-assets-stage-header">
                {!(narrow && effectiveViewMode === 'tree' && effectiveFolderId === '') && (
                  <nav className="native-assets-breadcrumb" aria-label={'현재 폴더 경로'}>
                    {effectiveViewMode !== 'tree' || effectiveFolderId === '' ? (
                      <span className="native-assets-crumb-current" aria-current="location">
                        {'전체 에셋'}
                      </span>
                    ) : effectiveFolderId === OTHER_FOLDER_ID ? (
                      <>
                        <button
                          type="button"
                          className="native-assets-crumb-link"
                          onClick={() => selectFolder('')}
                        >
                          {'전체 에셋'}
                        </button>
                        <span className="native-assets-crumb-sep" aria-hidden="true">
                          {'/'}
                        </span>
                        <span className="native-assets-crumb-current" aria-current="location">
                          {'기타 단독 에셋'}
                        </span>
                      </>
                    ) : (
                      <>
                        <button
                          type="button"
                          className="native-assets-crumb-link"
                          onClick={() => selectFolder('')}
                        >
                          {'전체 에셋'}
                        </button>
                        {folderBreadcrumbParts.map((part, index) => {
                          const targetId = folderBreadcrumbParts.slice(0, index + 1).join('/');
                          const isLast = index === folderBreadcrumbParts.length - 1;
                          return (
                            <Fragment key={targetId}>
                              <span className="native-assets-crumb-sep" aria-hidden="true">
                                {'/'}
                              </span>
                              {isLast ? (
                                <span
                                  className="native-assets-crumb-current"
                                  aria-current="location"
                                >
                                  {part}
                                </span>
                              ) : (
                                <button
                                  type="button"
                                  className="native-assets-crumb-link"
                                  onClick={() => selectFolder(targetId)}
                                >
                                  {part}
                                </button>
                              )}
                            </Fragment>
                          );
                        })}
                      </>
                    )}
                  </nav>
                )}
                <div className="native-assets-stage-controls">
                  {variantOptions.length > 0 && (
                    <div className="native-assets-variant-field">
                      <label htmlFor={variantSelectId}>{'변형'}</label>
                      <select
                        id={variantSelectId}
                        aria-label={'교차 변형 필터'}
                        value={effectiveVariant}
                        onChange={(event) => {
                          setVariantFilter(event.target.value);
                          setPage(0);
                          resetStageScroll();
                        }}
                      >
                        <option value="">{`전체 (${formatNumber(variantOptions.length)})`}</option>
                        {variantOptions.map(([variant, count]) => (
                          <option key={variant} value={variant}>
                            {`${variant} (${formatNumber(count)})`}
                          </option>
                        ))}
                      </select>
                    </div>
                  )}
                  {!(narrow && effectiveViewMode === 'tree') && (
                    <span className="native-assets-stage-count">{`${formatNumber(found.length)}개`}</span>
                  )}
                </div>
              </div>
            )}
            <div ref={stageScrollRef} className="native-assets-stage-content">
              <div className="native-assets-grid" role="list" aria-label={'Risu 이미지 목록'}>
                {found.slice(currentPage * pageSize, (currentPage + 1) * pageSize).map((image) => (
                  <div
                    key={image.id}
                    role="listitem"
                    className={`native-assets-tile${image.id === selected ? ' is-selected' : ''}`}
                  >
                    <button
                      type="button"
                      className="secondary native-assets-tile-select"
                      title={image.title}
                      aria-pressed={image.id === selected}
                      onClick={() => setSelected(image.id === selected ? '' : image.id)}
                    >
                      <span className="native-assets-tile-media">
                        <img
                          src={`/api/package-image-blobs/${image.blobHash}`}
                          alt=""
                          loading="lazy"
                          draggable={false}
                        />
                      </span>
                      <span className="native-assets-tile-footer">
                        <span className="native-assets-tile-label">{tileDisplayLabel(image)}</span>
                        {image.id === value.portraitImageId && <small>{'대표 이미지'}</small>}
                      </span>
                      {image.id === selected && (
                        <CheckIcon
                          className="native-assets-selected"
                          size={16}
                          aria-hidden="true"
                        />
                      )}
                    </button>
                    <ActionMenu label={`${image.title} 작업`} className="native-assets-tile-menu">
                      <div className="action-menu-group">
                        <button
                          type="button"
                          disabled={busy || image.id === value.portraitImageId}
                          onClick={() => setPortrait(image.id)}
                        >
                          <PersonaIcon size={18} aria-hidden="true" />
                          {'대표 이미지로 지정'}
                        </button>
                        <button type="button" onClick={() => void copyReference(image.id)}>
                          <CopyIcon size={18} aria-hidden="true" />
                          {'참조 이름 복사'}
                        </button>
                      </div>
                      <div className="action-menu-group">
                        <button
                          type="button"
                          className="danger"
                          disabled={busy}
                          onClick={() => setRemoving(image.id)}
                        >
                          <DeleteIcon size={18} aria-hidden="true" />
                          {'에셋 삭제'}
                        </button>
                      </div>
                    </ActionMenu>
                  </div>
                ))}
              </div>
              {!found.length && (
                <EmptyState
                  icon={ImagesIcon}
                  title={images.length ? '조건에 맞는 에셋이 없어요.' : '등록한 이미지가 없어요.'}
                  actions={
                    (query || effectiveVariant || effectiveFolderId) && (
                      <button
                        type="button"
                        className="secondary"
                        onClick={() => {
                          setQuery('');
                          setVariantFilter('');
                          setFolderId('');
                          setPage(0);
                          resetStageScroll();
                        }}
                      >
                        {'검색과 필터 지우기'}
                      </button>
                    )
                  }
                >
                  {!images.length && '이미지 파일을 이 영역에 끌어 놓아도 추가돼요.'}
                </EmptyState>
              )}
              {found.length > pageSize && (
                <div className="native-assets-pages">
                  <button
                    type="button"
                    className="secondary"
                    disabled={!currentPage}
                    onClick={() => {
                      setPage(currentPage - 1);
                      resetStageScroll();
                    }}
                  >
                    {'이전'}
                  </button>
                  <span>
                    {currentPage + 1} / {Math.ceil(found.length / pageSize)}
                  </span>
                  <button
                    type="button"
                    className="secondary"
                    disabled={(currentPage + 1) * pageSize >= found.length}
                    onClick={() => {
                      setPage(currentPage + 1);
                      resetStageScroll();
                    }}
                  >
                    {'다음'}
                  </button>
                </div>
              )}
            </div>
          </div>
          {showInlineInspector && (
            <aside className="native-assets-detail" aria-label={'선택한 에셋'}>
              {active ? (
                detail(active)
              ) : (
                <p className="native-assets-detail-empty">
                  {'에셋을 선택하면 이름과 설명을 편집할 수 있어요.'}
                </p>
              )}
            </aside>
          )}
        </div>
      </div>
      <Dialog
        open={showDialogInspector}
        title={active?.title ?? '선택한 에셋'}
        onClose={() => setSelected('')}
        scopeKey={scope}
        className="native-assets-detail-dialog"
      >
        {active && <div className="native-assets-detail">{detail(active)}</div>}
      </Dialog>
      <Dialog
        open={!!pending}
        title={'이 에셋을 자료에서 제거할까요?'}
        variant="confirmation"
        className="delete-dialog"
        onClose={() => setRemoving('')}
        scopeKey={scope}
        role="alertdialog"
      >
        <p>
          {`${pending ? nativeImageNames(value, pending.id).join(', ') || pending.title : ''} 이미지와 이 자료의 에셋 연결을 제거해요. 원본 파일은 삭제하지 않아요.`}
        </p>
        <p className="muted">
          {
            '본문, 로어, HTML, 스크립트에서 이 에셋을 참조하는 이름은 그대로 남아요. 제거하면 해당 이미지가 표시되지 않을 수 있어요.'
          }
        </p>
        <div className="form-actions">
          <button type="button" className="secondary" onClick={() => setRemoving('')}>
            {'취소'}
          </button>
          <button
            type="button"
            className="delete-button"
            onClick={() => {
              if (!pending || busy) return;
              try {
                change(removeNativeRisuImage(latest.current.value, pending.id));
                setSelected('');
                setRemoving('');
                setNotice('자료에서 제거했어요.');
                setError(null);
                setUploadFailures([]);
              } catch (cause) {
                setRemoving('');
                setError(toUiMessage(cause, '제거하지 못했어요.'));
              }
            }}
          >
            {'에셋 삭제'}
          </button>
        </div>
      </Dialog>
    </section>
  );
}
