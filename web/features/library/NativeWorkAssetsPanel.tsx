import {
  Fragment,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent,
} from 'react';
import { buildAssetDirectoryTree } from '../../../core/asset-tree.js';
import { analyzeAssetNames, IMAGE_PLACEMENT_INLINE_MAX_CHARS } from '../../../core/image-names.js';
import type { NarrativeEntity, NarrativeEpistemic } from '../../../core/narrative-entities.js';
import {
  buildNativeVisualCatalog,
  canonicalNativeVisualTag,
  collectArchivedOnlyImageIds,
  collectArchivedVisualImageIds,
  collectPublicNativeVisualNames,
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
import { isImeCompositionEvent } from '../../lib/keyboard-submit.js';
import { Chip } from '../../ui/Chip.js';
import { Dialog } from '../../ui/Dialog.js';
import { EmptyState } from '../../ui/EmptyState.js';
import { NoticeBanner } from '../../ui/NoticeBanner.js';
import { SegmentedControl } from '../../ui/SegmentedControl.js';
import {
  ExpandIcon,
  FavoriteIcon,
  FolderIcon,
  ImagesIcon,
  SearchIcon,
  UploadIcon,
} from '../../ui/ui-icons.js';
import { AssetDirectoryTreeRail, OTHER_FOLDER_ID } from './AssetDirectoryTreeRail.js';
import { ItemDeleteDialog } from './ItemDeleteDialog.js';
import { NativeWorkAssetInspector } from './NativeWorkAssetInspector.js';
import { cleanVisualsRecord } from './native-editor-helpers.js';
import {
  formatPackageImageBatchIssue,
  uploadPackageImage,
  uploadPackageImageBatch,
} from './package-image-upload.js';
import { VISUAL_ROLE_LABELS } from './visual-labels.js';
import './native-risu-assets.css';

type AssetUsageFilter = 'all' | 'profile' | 'inline';
type AssetRoleFilter = 'all' | NativeVisualRole;
const PAGE_SIZE = 60;
const NARROW_WIDTH = 640;
const WIDE_TREE_INSPECTOR_WIDTH = 880;

function folderMatches(itemFolderId: string, selectedFolderId: string): boolean {
  if (!selectedFolderId) return true;
  if (selectedFolderId === OTHER_FOLDER_ID) return itemFolderId === '';
  return itemFolderId === selectedFolderId || itemFolderId.startsWith(`${selectedFolderId}/`);
}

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

export function NativeWorkAssetsPanel({
  work,
  entities,
  epistemics = [],
  disabled,
  onBusyChange,
  onChangeWork,
}: {
  work: NativeWork;
  entities: readonly NarrativeEntity[];
  epistemics?: readonly NarrativeEpistemic[];
  disabled: boolean;
  onBusyChange?: (busy: boolean) => void;
  onChangeWork: (updater: (current: NativeWork) => NativeWork) => void;
}) {
  const variantSelectId = useId();
  const [area, setArea] = useState<HTMLDivElement | null>(null);
  const [areaWidth, setAreaWidth] = useState(1000);
  const narrow = areaWidth < NARROW_WIDTH;

  const [search, setSearch] = useState('');
  const [usageFilter, setUsageFilter] = useState<AssetUsageFilter>('all');
  const [roleFilter, setRoleFilter] = useState<AssetRoleFilter>('all');
  const [viewMode, setViewMode] = useState<'tree' | 'all'>('tree');
  const [folderId, setFolderId] = useState('');
  const [expandedFolders, setExpandedFolders] = useState<Set<string>>(() => new Set());
  const [treeFilter, setTreeFilter] = useState('');
  const [variantFilter, setVariantFilter] = useState('');
  const [mobileTreeOpen, setMobileTreeOpen] = useState(false);
  const [page, setPage] = useState(0);
  const [selectedId, setSelectedId] = useState<string>(() => work.images[0]?.id ?? '');
  const [dialogOpen, setDialogOpen] = useState(false);

  const [assetBusy, setAssetBusy] = useState(false);
  const [assetNotice, setAssetNotice] = useState<string | null>(null);
  const [assetError, setAssetError] = useState<string | null>(null);
  const [pendingDeleteImage, setPendingDeleteImage] = useState<PackageImage | null>(null);
  const [draggingFiles, setDraggingFiles] = useState(false);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const stageScrollRef = useRef<HTMLDivElement>(null);
  const dragDepthRef = useRef(0);
  const copyTimerRef = useRef<number | null>(null);
  const uploadAbortRef = useRef<AbortController | null>(null);

  useLayoutEffect(() => {
    if (!area) return;
    const observer = new ResizeObserver(([entry]) => setAreaWidth(entry!.contentRect.width));
    observer.observe(area);
    return () => observer.disconnect();
  }, [area]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
      uploadAbortRef.current?.abort();
    };
  }, []);

  useEffect(() => {
    onBusyChange?.(assetBusy);
  }, [assetBusy, onBusyChange]);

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

  const { archivedEntityIds, archivedOnlyImageIds, excludedArchivedIds } = useMemo(() => {
    const collected = collectArchivedOnlyImageIds(entities);
    const excluded = new Set(
      collectArchivedVisualImageIds(
        work,
        collected.archivedEntityIds,
        collected.archivedOnlyImageIds
      )
    );
    return { ...collected, excludedArchivedIds: excluded };
  }, [entities, work]);

  const visualCatalog = useMemo(() => {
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
  }, [
    work.images,
    work.visuals,
    work.portraitImageId,
    archivedEntityIds,
    archivedOnlyImageIds,
    activeEntities,
  ]);

  const imageKeyById = useMemo(() => {
    const map = new Map<string, string>();
    for (const image of work.images) {
      const explicitAlias = work.visuals?.assets?.[image.id]?.aliases?.[0]?.trim();
      map.set(image.id, explicitAlias || image.id);
    }
    return map;
  }, [work.images, work.visuals?.assets]);

  const { tree, estimatedCompressedTokens } = useMemo(() => {
    const keys = work.images.map((image) => imageKeyById.get(image.id) ?? image.id);
    const rawTree = buildAssetDirectoryTree(keys);
    const publicNames = collectPublicNativeVisualNames(work, {
      ...(excludedArchivedIds.size ? { excludedImageIds: excludedArchivedIds } : {}),
    });
    const compression = publicNames.length
      ? analyzeAssetNames(publicNames).compression
      : {
          total: 0,
          unique: 0,
          kind: 'flat' as const,
          rawChars: 0,
          compressedChars: 0,
          savedPercent: 0,
        };
    return {
      tree: { ...rawTree, compression },
      estimatedCompressedTokens: Math.max(1, Math.ceil(compression.compressedChars / 3.5)),
    };
  }, [work, imageKeyById, excludedArchivedIds]);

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

  const variantOptions = useMemo(() => {
    const counts = new Map<string, number>();
    for (const image of work.images) {
      if (usageFilter === 'profile' && image.allowedUse === 'inline') continue;
      if (usageFilter === 'inline' && image.allowedUse === 'profile') continue;
      if (roleFilter !== 'all' && roleInfoByImageId.get(image.id)?.role !== roleFilter) continue;
      const key = imageKeyById.get(image.id) ?? image.id;
      const entry = tree.items[key];
      if (!entry?.variant) continue;
      if (effectiveViewMode === 'tree' && !folderMatches(entry.folderId, effectiveFolderId)) {
        continue;
      }
      counts.set(entry.variant, (counts.get(entry.variant) ?? 0) + 1);
    }
    const repeated = [...counts.entries()]
      .filter(([, count]) => count >= 2)
      .sort((a, b) => a[0].localeCompare(b[0]));
    return repeated.length >= 2 ? repeated : [];
  }, [
    effectiveFolderId,
    effectiveViewMode,
    imageKeyById,
    roleFilter,
    roleInfoByImageId,
    tree.items,
    usageFilter,
    work.images,
  ]);

  const effectiveVariant = variantOptions.some(([variant]) => variant === variantFilter)
    ? variantFilter
    : '';

  const filteredImages = useMemo(() => {
    const needle = search.trim().toLocaleLowerCase();
    return work.images.filter((img) => {
      if (usageFilter === 'profile' && img.allowedUse === 'inline') return false;
      if (usageFilter === 'inline' && img.allowedUse === 'profile') return false;
      const roleInfo = roleInfoByImageId.get(img.id);
      if (roleFilter !== 'all' && roleInfo?.role !== roleFilter) return false;
      const key = imageKeyById.get(img.id) ?? img.id;
      const entry = tree.items[key];
      if (effectiveViewMode === 'tree' && effectiveFolderId) {
        if (!folderMatches(entry?.folderId ?? '', effectiveFolderId)) return false;
      }
      if (effectiveVariant && entry?.variant !== effectiveVariant) return false;
      if (!needle) return true;
      const meta = work.visuals?.assets?.[img.id];
      const roleLabel = roleInfo ? VISUAL_ROLE_LABELS[roleInfo.role] : '';
      return `${img.title} ${img.description} ${img.id} ${roleLabel} ${meta?.expression ?? ''} ${meta?.outfitId ?? ''} ${meta?.alt ?? ''} ${(meta?.aliases ?? []).join(' ')} ${(meta?.tags ?? []).join(' ')}`
        .toLocaleLowerCase()
        .includes(needle);
    });
  }, [
    work.images,
    work.visuals?.assets,
    search,
    usageFilter,
    roleFilter,
    roleInfoByImageId,
    imageKeyById,
    tree.items,
    effectiveViewMode,
    effectiveFolderId,
    effectiveVariant,
  ]);

  const inLeafFolder = useMemo(() => {
    if (effectiveViewMode !== 'tree' || !effectiveFolderId || effectiveFolderId === OTHER_FOLDER_ID)
      return false;
    return filteredImages.every((image) => {
      const key = imageKeyById.get(image.id) ?? image.id;
      return tree.items[key]?.folderId === effectiveFolderId;
    });
  }, [effectiveFolderId, effectiveViewMode, filteredImages, imageKeyById, tree.items]);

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
  const selectedTreeItem = selectedImage
    ? tree.items[imageKeyById.get(selectedImage.id) ?? selectedImage.id]
    : undefined;

  useEffect(() => {
    if (selectedImage && selectedImage.id !== selectedId) {
      setSelectedId(selectedImage.id);
    } else if (!selectedImage && selectedId) {
      setSelectedId('');
    }
  }, [selectedImage, selectedId]);

  const inlineInspector =
    !narrow && (effectiveViewMode !== 'tree' || areaWidth >= WIDE_TREE_INSPECTOR_WIDTH);
  const showInlineInspector = inlineInspector && Boolean(selectedImage && selectedRoleInfo);
  const showDialogInspector =
    !inlineInspector && dialogOpen && Boolean(selectedImage && selectedRoleInfo);

  const totalPages = Math.max(1, Math.ceil(filteredImages.length / PAGE_SIZE));
  const currentPage = Math.min(page, totalPages - 1);
  const pageImages = filteredImages.slice(currentPage * PAGE_SIZE, (currentPage + 1) * PAGE_SIZE);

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

  function tileDisplayLabel(image: PackageImage): string {
    const key = imageKeyById.get(image.id) ?? image.id;
    const item = tree.items[key];
    if (!item || effectiveViewMode !== 'tree') return image.title || image.id;
    if (inLeafFolder) return item.leaf;
    if (item.path.length) return `${item.path.join(' / ')} / ${item.leaf}`;
    return image.title || image.id;
  }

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
    setAssetNotice(null);
    uploadAbortRef.current?.abort();
    const controller = new AbortController();
    uploadAbortRef.current = controller;
    try {
      const result = await uploadPackageImageBatch({
        files: list,
        existingCount: work.images.length,
        signal: controller.signal,
        allowedUse: 'both',
      });
      if (!controller.signal.aborted && result.uploaded.length) {
        onChangeWork((current) => ({
          ...current,
          images: [...current.images, ...result.uploaded],
        }));
        setSelectedId(result.uploaded[0]!.id);
        setAssetNotice(`이미지 ${formatNumber(result.uploaded.length)}개를 추가했어요.`);
      }
      const issue = formatPackageImageBatchIssue(result);
      if (!controller.signal.aborted && issue) setAssetError(issue);
    } finally {
      if (uploadAbortRef.current === controller) uploadAbortRef.current = null;
      if (!controller.signal.aborted) setAssetBusy(false);
    }
  }

  async function replaceAssetFile(imageId: string, file: File) {
    if (disabled || assetBusy) return;
    const target = work.images.find((img) => img.id === imageId);
    if (!target) return;
    setAssetBusy(true);
    setAssetError(null);
    setAssetNotice(null);
    uploadAbortRef.current?.abort();
    const controller = new AbortController();
    uploadAbortRef.current = controller;
    try {
      const uploaded = await uploadPackageImage(file, controller.signal, target.allowedUse);
      if (controller.signal.aborted) return;
      onChangeWork((current) => ({
        ...current,
        images: current.images.map((img) =>
          img.id === imageId ? { ...img, blobHash: uploaded.blobHash, mime: uploaded.mime } : img
        ),
      }));
      setAssetNotice('이미지 파일을 교체했어요. 기존 ID와 연결 설정은 그대로 유지돼요.');
    } catch (cause) {
      if (!controller.signal.aborted) {
        setAssetError(toUiMessage(cause, '이미지를 교체하지 못했어요.'));
      }
    } finally {
      if (uploadAbortRef.current === controller) uploadAbortRef.current = null;
      if (!controller.signal.aborted) setAssetBusy(false);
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
    if (!nextFallback) setDialogOpen(false);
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

  const primaryCopyTag = selectedImage
    ? (canonicalNativeVisualTag(visualCatalog, selectedImage.id) ?? '')
    : '';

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

  const inspectorNode =
    selectedImage && selectedRoleInfo ? (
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
        virtualPath={selectedTreeItem?.path}
        disabled={disabled}
        busy={assetBusy}
        onCopy={(key, text) => void copyText(key, text)}
        onChangeWork={onChangeWork}
        onUpdateVisuals={updateAssetVisuals}
        onSetPortrait={setPortraitFromAsset}
        onReplaceFile={(imageId, file) => void replaceAssetFile(imageId, file)}
        onDelete={() => setPendingDeleteImage(selectedImage)}
      />
    ) : null;

  const hasActiveFilters = Boolean(
    search || usageFilter !== 'all' || roleFilter !== 'all' || effectiveVariant || effectiveFolderId
  );

  const showCompressionFooter =
    work.visuals?.defaultDensity !== 'off' &&
    tree.compression.compressedChars <= IMAGE_PLACEMENT_INLINE_MAX_CHARS;

  return (
    <div
      ref={setArea}
      className="native-section-body studio-wide-canvas studio-assets-workbench native-risu-assets"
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
        <div className="studio-assets-header-actions">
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
          <button
            type="button"
            className="secondary"
            disabled={disabled || assetBusy}
            onClick={() => fileInputRef.current?.click()}
          >
            <UploadIcon size={16} aria-hidden="true" />
            {assetBusy ? '업로드 중…' : '이미지 추가'}
          </button>
        </div>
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

      {assetNotice && <NoticeBanner>{assetNotice}</NoticeBanner>}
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
                  placeholder="이름, 설명, 역할, 표정, 태그로 찾기"
                  value={search}
                  onChange={(event) => {
                    setSearch(event.target.value);
                    setPage(0);
                    resetStageScroll();
                  }}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter' && !isImeCompositionEvent(event))
                      event.preventDefault();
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
                  setPage(0);
                  resetStageScroll();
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
                    setPage(0);
                    resetStageScroll();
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
                      setPage(0);
                      resetStageScroll();
                    }}
                  >
                    {`${VISUAL_ROLE_LABELS[role]} ${formatNumber(roleCounts.get(role) ?? 0)}`}
                  </Chip>
                ))}
              </div>
            )}
          </div>

          <div
            className={`native-assets-workbench studio-assets-shell${effectiveViewMode === 'tree' ? ' is-tree' : ''}${showInlineInspector ? ' has-inspector' : ''}`}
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
                    <span>{`${formatNumber(filteredImages.length)}개`}</span>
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
                      totalImages={work.images.length}
                      folderId={effectiveFolderId}
                      expanded={effectiveExpanded}
                      treeFilter={treeFilter}
                      estimatedCompressedTokens={estimatedCompressedTokens}
                      showFooter={showCompressionFooter}
                      onTreeFilterChange={setTreeFilter}
                      onSelectFolder={selectFolder}
                      onToggleFolder={toggleFolder}
                    />
                  </div>
                )}
              </div>
            )}

            <div className="native-assets-workbench-body studio-assets-shell-body">
              {effectiveViewMode === 'tree' && !narrow && (
                <aside className="native-assets-tree-rail" aria-label={'에셋 폴더 탐색'}>
                  <AssetDirectoryTreeRail
                    tree={tree}
                    totalImages={work.images.length}
                    folderId={effectiveFolderId}
                    expanded={effectiveExpanded}
                    treeFilter={treeFilter}
                    estimatedCompressedTokens={estimatedCompressedTokens}
                    showFooter={showCompressionFooter}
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
                          <span className="native-assets-crumb-current">{'전체 에셋'}</span>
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
                            <span className="native-assets-crumb-current">{'기타 단독 에셋'}</span>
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
                                    <span className="native-assets-crumb-current">{part}</span>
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
                        <span className="native-assets-stage-count">{`${formatNumber(filteredImages.length)}개`}</span>
                      )}
                    </div>
                  </div>
                )}

                <div ref={stageScrollRef} className="native-assets-stage-content">
                  {filteredImages.length === 0 ? (
                    <EmptyState
                      className="native-empty"
                      title="조건에 맞는 이미지가 없어요"
                      actions={
                        hasActiveFilters && (
                          <button
                            type="button"
                            className="secondary"
                            onClick={() => {
                              setSearch('');
                              setUsageFilter('all');
                              setRoleFilter('all');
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
                      {'검색어나 필터를 조정해 보세요.'}
                    </EmptyState>
                  ) : (
                    <>
                      <div className="studio-asset-grid" role="group" aria-label="작품 에셋 목록">
                        {pageImages.map((image) => {
                          const isPortrait = work.portraitImageId === image.id;
                          const isSelected = selectedImage?.id === image.id;
                          const roleInfo = roleInfoByImageId.get(image.id);
                          const assetMeta = work.visuals?.assets?.[image.id];
                          return (
                            <button
                              key={image.id}
                              type="button"
                              className="studio-asset-tile"
                              title={image.title || image.id}
                              aria-pressed={isSelected}
                              data-asset-id={image.id}
                              onClick={() => {
                                setSelectedId(image.id);
                                if (!inlineInspector) setDialogOpen(true);
                              }}
                            >
                              <span className="studio-asset-tile-thumb">
                                <img
                                  src={packageImageThumbnailUrl(
                                    packageImageBlobUrl(image.blobHash)
                                  )}
                                  alt={image.title}
                                  loading="lazy"
                                  draggable={false}
                                />
                                {isPortrait && (
                                  <span className="studio-asset-portrait-mark">
                                    <FavoriteIcon size={12} aria-hidden="true" />
                                    {'대표'}
                                  </span>
                                )}
                              </span>
                              <span className="studio-asset-tile-title">
                                {tileDisplayLabel(image)}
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
                      {filteredImages.length > PAGE_SIZE && (
                        <div className="native-assets-pages">
                          <button
                            type="button"
                            className="secondary"
                            disabled={currentPage === 0}
                            onClick={() => {
                              setPage(currentPage - 1);
                              resetStageScroll();
                            }}
                          >
                            {'이전'}
                          </button>
                          <span>{`${currentPage + 1} / ${totalPages}`}</span>
                          <button
                            type="button"
                            className="secondary"
                            disabled={currentPage + 1 >= totalPages}
                            onClick={() => {
                              setPage(currentPage + 1);
                              resetStageScroll();
                            }}
                          >
                            {'다음'}
                          </button>
                        </div>
                      )}
                    </>
                  )}
                </div>
              </div>

              {showInlineInspector && (
                <div className="studio-assets-inspector-col">{inspectorNode}</div>
              )}
            </div>
          </div>
        </>
      )}

      <Dialog
        open={showDialogInspector}
        title={selectedImage?.title || selectedImage?.id || '선택한 에셋'}
        onClose={() => setDialogOpen(false)}
        className="native-assets-detail-dialog"
      >
        {inspectorNode}
      </Dialog>

      <ItemDeleteDialog
        target={pendingDeleteImage ? pendingDeleteImage.title || pendingDeleteImage.id : null}
        action={'에셋 삭제'}
        onCancel={() => setPendingDeleteImage(null)}
        onConfirm={() => {
          if (!pendingDeleteImage) return;
          deleteAsset(pendingDeleteImage.id);
          setPendingDeleteImage(null);
        }}
      />
    </div>
  );
}
