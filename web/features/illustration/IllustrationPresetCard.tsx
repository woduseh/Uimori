import {
  ArrowDown,
  ArrowUp,
  Check,
  Copy,
  Download,
  FolderInput,
  GripVertical,
  Image,
  Maximize,
  Pencil,
  Star,
  Trash2,
} from 'lucide-react';
import type { DragEvent, RefObject } from 'react';
import {
  type IllustrationPreset,
  type IllustrationPresetCatalog,
  type IllustrationPresetDefinition,
  type IllustrationPresetFolder,
  type IllustrationPresetGenerator,
  type IllustrationPresetScope,
  illustrationPresetDefinition,
  illustrationPresetFile,
} from '../../../core/illustration-presets.js';
import { PACKAGE_IMAGE_BANNER_WIDTH } from '../../../core/package-images.js';
import { saveDownload } from '../../lib/api.js';
import { illustrationPresetText, illustrationPresetTitle } from '../library/builtin-labels.js';
import { ActionMenu } from '../../ui/ActionMenu.js';
import { IconButton } from '../../ui/IconButton.js';
import {
  type IllustrationPresetGroupMode,
  type IllustrationPresetOrganizationAction,
  presetPreviewLine,
  presetPreviewOriginalUrl,
  presetPreviewThumbnailUrl,
  presetSummaryMeta,
} from './illustration-preset-ui.js';

export type PresetSection = {
  key: string;
  title: string;
  count: number;
  kind: 'folder' | 'uncategorized' | 'generator';
  folder?: IllustrationPresetFolder;
  generator?: IllustrationPresetGenerator;
  statusNote?: string;
  statusReady?: boolean;
  items: IllustrationPreset[];
};

export type PresetDropState = {
  id: string;
  edge: 'before' | 'after';
  axis: 'x' | 'y';
};

const localizedDefinition = (preset: IllustrationPreset): IllustrationPresetDefinition => ({
  ...illustrationPresetDefinition(preset),
  ...illustrationPresetText(preset),
});

function cardDropSpec(event: DragEvent<HTMLElement>) {
  const rect = event.currentTarget.getBoundingClientRect();
  const parent = event.currentTarget.parentElement;
  const columns = parent
    ? getComputedStyle(parent).gridTemplateColumns.trim().split(/\s+/u).filter(Boolean).length
    : 2;
  if (columns <= 1) {
    return {
      axis: 'y' as const,
      edge: event.clientY < rect.top + rect.height / 2 ? ('before' as const) : ('after' as const),
    };
  }
  return {
    axis: 'x' as const,
    edge: event.clientX < rect.left + rect.width / 2 ? ('before' as const) : ('after' as const),
  };
}

export function IllustrationPresetCard({
  preset,
  section,
  sectionIndex,
  preferences,
  folderMap,
  pinnedSet,
  target,
  scope,
  selectedId,
  effectiveGroupMode,
  allPresetIds,
  busy,
  dirty,
  draggingId,
  presetDrop,
  draggedPresetId,
  onDraggingIdChange,
  onPresetDropChange,
  onClearFolderDrop,
  onClearDrag,
  onReorderByBeforeId,
  onMovePresetInList,
  onChoose,
  onMutateOrganization,
  onEdit,
  onOpenMoveDialog,
  onOpenPreviewDialog,
  onInspectPreview,
  onRunAction,
  onRequestDelete,
}: {
  preset: IllustrationPreset;
  section: PresetSection;
  sectionIndex: number;
  preferences: IllustrationPresetCatalog['preferences'];
  folderMap: Map<string, IllustrationPresetFolder>;
  pinnedSet: Set<string>;
  target: 'global' | 'bot' | 'chat';
  scope: IllustrationPresetScope;
  selectedId?: string | null;
  effectiveGroupMode: IllustrationPresetGroupMode;
  allPresetIds: string[];
  busy: boolean;
  dirty: boolean;
  draggingId: string | null;
  presetDrop: PresetDropState | null;
  draggedPresetId: RefObject<string | null>;
  onDraggingIdChange: (id: string | null) => void;
  onPresetDropChange: (
    next: PresetDropState | null | ((current: PresetDropState | null) => PresetDropState | null)
  ) => void;
  onClearFolderDrop: () => void;
  onClearDrag: () => void;
  onReorderByBeforeId: (id: string, beforeId: string | null, nextFolderId?: string | null) => void;
  onMovePresetInList: (list: IllustrationPreset[], id: string, offset: -1 | 1) => void;
  onChoose: (presetId: string) => void;
  onMutateOrganization: (
    payload: IllustrationPresetOrganizationAction,
    successNotice?: string
  ) => void;
  onEdit: (preset: IllustrationPreset, copy?: boolean) => void;
  onOpenMoveDialog: (preset: IllustrationPreset, folderId: string) => void;
  onOpenPreviewDialog: (preset: IllustrationPreset) => void;
  onInspectPreview: (preset: IllustrationPreset, imageSrc: string) => void;
  onRunAction: (work: () => Promise<void>) => void;
  onRequestDelete: (preset: IllustrationPreset) => void;
}) {
  const title = illustrationPresetTitle(preset);
  const isBuiltin = preset.id.startsWith('builtin:');
  const isSelected = selectedId === preset.id;
  const isPinned = pinnedSet.has(preset.id);
  const previewHash = preferences.presetPreviews[preset.id] ?? null;
  const previewBannerSrc = presetPreviewThumbnailUrl(previewHash, PACKAGE_IMAGE_BANNER_WIDTH);
  const previewOriginalSrc = presetPreviewOriginalUrl(previewHash);
  const hasPreview = Boolean(previewBannerSrc && previewOriginalSrc);
  const assignedFolderId = preferences.presetFolders[preset.id];
  const assignedFolder = assignedFolderId ? folderMap.get(assignedFolderId) : undefined;
  const showFolderInMeta = section.kind !== 'folder';
  const meta = presetSummaryMeta(preset, showFolderInMeta ? assignedFolder?.title : null);
  const preview = presetPreviewLine(preset);

  const otherScopes: string[] = [];
  if (target !== 'global' && preferences.defaultPresetId === preset.id)
    otherScopes.push('전체 기본');
  if (target !== 'bot' && scope.botId && preferences.botPresets[scope.botId] === preset.id)
    otherScopes.push('이 봇');
  if (target !== 'chat' && scope.chatId && preferences.chatPresets[scope.chatId] === preset.id)
    otherScopes.push('이 채팅');

  const canMoveUp = sectionIndex > 0;
  const canMoveDown = sectionIndex < section.items.length - 1;
  const canDrag = !busy && !dirty;

  return (
    <article
      className={`illustration-preset-card${isSelected ? ' selected' : ''}${isBuiltin ? ' is-builtin' : ''}${hasPreview ? ' has-preview' : ''}`}
      data-generator={preset.generator}
      data-preset-id={preset.id}
      data-dragging={draggingId === preset.id ? 'true' : undefined}
      data-drop-position={presetDrop?.id === preset.id ? presetDrop.edge : undefined}
      data-drop-axis={presetDrop?.id === preset.id ? presetDrop.axis : undefined}
      draggable={canDrag}
      onKeyDown={(event) => {
        if (!canDrag || !event.altKey) return;
        if (event.key === 'ArrowUp' || event.key === 'ArrowLeft') {
          if (!canMoveUp) return;
          event.preventDefault();
          event.stopPropagation();
          onMovePresetInList(section.items, preset.id, -1);
        } else if (event.key === 'ArrowDown' || event.key === 'ArrowRight') {
          if (!canMoveDown) return;
          event.preventDefault();
          event.stopPropagation();
          onMovePresetInList(section.items, preset.id, 1);
        }
      }}
      onDragStart={(event) => {
        if (
          !canDrag ||
          (event.target as HTMLElement).closest(
            '.action-menu, .illustration-preset-actions, .illustration-preset-banner'
          )
        ) {
          event.preventDefault();
          return;
        }
        draggedPresetId.current = preset.id;
        onDraggingIdChange(preset.id);
        event.dataTransfer.effectAllowed = 'move';
        event.dataTransfer.setData('text/plain', preset.id);
      }}
      onDragEnd={onClearDrag}
      onDragOver={(event) => {
        const sourceId = draggedPresetId.current;
        if (!sourceId || sourceId === preset.id || busy || dirty) return;
        event.preventDefault();
        event.stopPropagation();
        event.dataTransfer.dropEffect = 'move';
        onClearFolderDrop();
        const scrollport = event.currentTarget.closest('.settings-page, .dialog-body');
        if (scrollport) {
          const bounds = scrollport.getBoundingClientRect();
          if (event.clientY < bounds.top + 40) scrollport.scrollTop -= 14;
          else if (event.clientY > bounds.bottom - 40) scrollport.scrollTop += 14;
        }
        const next = cardDropSpec(event);
        onPresetDropChange((current) =>
          current?.id === preset.id && current.edge === next.edge && current.axis === next.axis
            ? current
            : { id: preset.id, ...next }
        );
      }}
      onDragLeave={(event) => {
        if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
        onPresetDropChange((current) => (current?.id === preset.id ? null : current));
      }}
      onDrop={(event) => {
        const sourceId = draggedPresetId.current;
        if (!sourceId || sourceId === preset.id || busy || dirty) return;
        event.preventDefault();
        event.stopPropagation();
        const { edge } = cardDropSpec(event);
        onClearDrag();
        const remaining = allPresetIds.filter((item) => item !== sourceId);
        const targetIdx = remaining.indexOf(preset.id);
        const beforeId = edge === 'before' ? preset.id : (remaining[targetIdx + 1] ?? null);
        const sourceFolder = preferences.presetFolders[sourceId] ?? null;
        const destFolder =
          section.kind === 'folder'
            ? (section.folder?.id ?? null)
            : section.kind === 'uncategorized' && effectiveGroupMode === 'folders'
              ? null
              : undefined;
        const crossFolder = destFolder !== undefined && destFolder !== sourceFolder;
        onReorderByBeforeId(sourceId, beforeId, crossFolder ? destFolder : undefined);
      }}
    >
      {hasPreview && previewBannerSrc && previewOriginalSrc && (
        <button
          type="button"
          className="illustration-preset-banner"
          aria-label={`${title} 화풍 미리보기 크게 보기`}
          onClick={() => onInspectPreview(preset, previewOriginalSrc)}
        >
          <img src={previewBannerSrc} alt="" loading="lazy" decoding="async" draggable={false} />
          <span className="illustration-preset-banner-zoom" aria-hidden="true">
            <Maximize size={14} />
          </span>
        </button>
      )}
      <div className="illustration-preset-card-body">
        <span
          className="illustration-card-stripe"
          data-generator={preset.generator}
          aria-hidden="true"
        />
        <button
          type="button"
          className="illustration-preset-apply"
          aria-label={`${title} 삽화 프리셋 적용`}
          aria-pressed={isSelected}
          disabled={busy || dirty}
          onClick={() => onChoose(preset.id)}
        >
          <div className="illustration-preset-title">
            <span className="illustration-preset-heading-main">
              {canDrag && (
                <GripVertical size={16} className="illustration-preset-grip" aria-hidden="true" />
              )}
              <strong>{title}</strong>
              {isBuiltin && <small className="illustration-preset-origin">{'내장'}</small>}
            </span>
            {isSelected && (
              <span className="illustration-preset-selected">
                <Check size={14} aria-hidden="true" />
                <span>{'선택됨'}</span>
              </span>
            )}
          </div>
          {preview && <span className="illustration-preset-excerpt">{preview}</span>}
          <div className="illustration-preset-meta">
            <span
              className="illustration-generator-dot"
              data-generator={preset.generator}
              aria-hidden="true"
            />
            {meta.items.map((item, itemIndex) => (
              <span key={`${itemIndex}:${item}`} className="illustration-preset-meta-item">
                {item}
              </span>
            ))}
            {meta.warning && (
              <span className="illustration-preset-meta-warning">{meta.warning}</span>
            )}
            {otherScopes.map((label) => (
              <span key={label} className="illustration-preset-meta-scope">
                {label}
              </span>
            ))}
          </div>
        </button>
        <div className="illustration-preset-actions">
          <IconButton
            className={`secondary illustration-preset-pin${isPinned ? ' is-pinned' : ''}`}
            disabled={busy || dirty}
            size={16}
            aria-pressed={isPinned}
            label={isPinned ? `${title} 즐겨찾기 해제` : `${title} 즐겨찾기 추가`}
            icon={Star}
            onClick={() =>
              onMutateOrganization({
                action: 'toggle-pin',
                presetId: preset.id,
                pinned: !isPinned,
              })
            }
          />
          <IconButton
            className="secondary illustration-preset-preview-action"
            disabled={busy || dirty}
            size={16}
            label={hasPreview ? `${title} 그림체 미리보기 변경` : `${title} 그림체 미리보기 설정`}
            icon={Image}
            onClick={() => onOpenPreviewDialog(preset)}
          />
          <IconButton
            className="secondary illustration-preset-edit-action"
            disabled={busy}
            size={16}
            label={`${title} 삽화 프리셋 편집`}
            title={isBuiltin ? `${title} 삽화 프리셋 복제 후 편집` : undefined}
            icon={isBuiltin ? Copy : Pencil}
            onClick={() => onEdit(preset)}
          />
          <ActionMenu label={`${title} 프리셋 메뉴`}>
            <div className="action-menu-group">
              <button
                type="button"
                className="illustration-preset-edit-action"
                disabled={busy}
                onClick={() => onEdit(preset)}
              >
                {isBuiltin ? (
                  <Copy size={16} aria-hidden="true" />
                ) : (
                  <Pencil size={16} aria-hidden="true" />
                )}
                {isBuiltin ? '복제 후 편집' : '편집'}
              </button>
              <button
                type="button"
                className="illustration-preset-preview-action"
                disabled={busy || dirty}
                onClick={() => onOpenPreviewDialog(preset)}
              >
                <Image size={16} aria-hidden="true" />
                {hasPreview ? '미리보기 변경' : '미리보기 설정'}
              </button>
              <button
                type="button"
                disabled={busy || dirty}
                onClick={() => onOpenMoveDialog(preset, assignedFolder?.id ?? '')}
              >
                <FolderInput size={16} aria-hidden="true" />
                {'폴더로 이동'}
              </button>
              {canMoveUp && (
                <button
                  type="button"
                  disabled={busy || dirty}
                  onClick={() => onMovePresetInList(section.items, preset.id, -1)}
                >
                  <ArrowUp size={16} aria-hidden="true" />
                  {'앞으로 이동'}
                </button>
              )}
              {canMoveDown && (
                <button
                  type="button"
                  disabled={busy || dirty}
                  onClick={() => onMovePresetInList(section.items, preset.id, 1)}
                >
                  <ArrowDown size={16} aria-hidden="true" />
                  {'뒤로 이동'}
                </button>
              )}
            </div>
            <div className="action-menu-group">
              {!isBuiltin && (
                <button
                  type="button"
                  disabled={busy || dirty}
                  aria-label={`${title} 삽화 프리셋 복제`}
                  onClick={() => onEdit(preset, true)}
                >
                  <Copy size={16} aria-hidden="true" />
                  {'복제'}
                </button>
              )}
              <button
                type="button"
                disabled={busy}
                aria-label={`${title} 삽화 프리셋 내보내기`}
                onClick={() => {
                  onRunAction(async () =>
                    saveDownload(
                      `${title}.uimori-illustration.json`,
                      illustrationPresetFile(localizedDefinition(preset))
                    )
                  );
                }}
              >
                <Download size={16} aria-hidden="true" />
                {'내보내기'}
              </button>
            </div>
            <div className="action-menu-group">
              {isBuiltin ? (
                <button
                  type="button"
                  disabled={busy || dirty}
                  className="danger"
                  aria-label={`${title} 삽화 프리셋 목록에서 제거`}
                  onClick={() =>
                    onMutateOrganization(
                      { action: 'set-builtin-hidden', hidden: true },
                      "내장 '기본' 프리셋을 숨겼어요."
                    )
                  }
                >
                  <Trash2 size={16} aria-hidden="true" />
                  {'목록에서 제거'}
                </button>
              ) : (
                <button
                  type="button"
                  disabled={busy || dirty}
                  className="danger"
                  aria-label={`${title} 삽화 프리셋 삭제`}
                  onClick={() => onRequestDelete(preset)}
                >
                  <Trash2 size={16} aria-hidden="true" />
                  {'삭제'}
                </button>
              )}
            </div>
          </ActionMenu>
        </div>
      </div>
    </article>
  );
}
