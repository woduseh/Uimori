import { Folder, FolderPlus, Star } from 'lucide-react';
import type { Dispatch, DragEvent, RefObject, SetStateAction } from 'react';
import {
  ILLUSTRATION_PRESET_MAX_FOLDERS,
  type IllustrationPresetCatalog,
  type IllustrationPresetFolder,
  type IllustrationPresetGenerator,
  reorderIllustrationPresetIds,
} from '../../../core/illustration-presets.js';
import { IconButton } from '../../ui/IconButton.js';
import { ScrollStrip } from '../../ui/ScrollStrip.js';
import type {
  IllustrationPresetGeneratorFilter,
  IllustrationPresetOrganizationAction,
} from './illustration-preset-ui.js';

export function IllustrationPresetFolderBar({
  presetsCount,
  preferences,
  generatorFilter,
  generatorCounts,
  folderFilter,
  onFolderFilterChange,
  folderCounts,
  pinnedSet,
  activeFolderObj,
  filteredCount,
  busy,
  dirty,
  draggedPresetId,
  draggedFolderId,
  folderDropTarget,
  onFolderDropTargetChange,
  folderChipDrop,
  onFolderChipDropChange,
  onClearDrag,
  onMutateOrganization,
  onOpenFolderDialog,
  onRequestDeleteFolder,
}: {
  presetsCount: number;
  preferences: IllustrationPresetCatalog['preferences'];
  generatorFilter: IllustrationPresetGeneratorFilter;
  generatorCounts: Record<IllustrationPresetGenerator, number>;
  folderFilter: 'all' | 'pinned' | 'uncategorized' | string;
  onFolderFilterChange: (next: 'all' | 'pinned' | 'uncategorized' | string) => void;
  folderCounts: { counts: Record<string, number>; uncategorized: number; pinned: number };
  pinnedSet: Set<string>;
  activeFolderObj: IllustrationPresetFolder | null;
  filteredCount: number;
  busy: boolean;
  dirty: boolean;
  draggedPresetId: RefObject<string | null>;
  draggedFolderId: RefObject<string | null>;
  folderDropTarget: string | null;
  onFolderDropTargetChange: Dispatch<SetStateAction<string | null>>;
  folderChipDrop: { id: string; edge: 'before' | 'after' } | null;
  onFolderChipDropChange: Dispatch<SetStateAction<{ id: string; edge: 'before' | 'after' } | null>>;
  onClearDrag: () => void;
  onMutateOrganization: (
    payload: IllustrationPresetOrganizationAction,
    successNotice?: string
  ) => void;
  onOpenFolderDialog: (folder: IllustrationPresetFolder | null, title: string) => void;
  onRequestDeleteFolder: (folder: IllustrationPresetFolder) => void;
}) {
  const folders = preferences.folders;

  return (
    <>
      <div className="illustration-folder-bar">
        <ScrollStrip
          className="illustration-folder-chips"
          role="group"
          aria-label={'삽화 프리셋 폴더'}
        >
          <button
            type="button"
            className="illustration-folder-chip"
            aria-pressed={folderFilter === 'all'}
            onClick={() => onFolderFilterChange('all')}
          >
            <span>{'전체 폴더'}</span>
            <small>
              {generatorFilter === 'all' ? presetsCount : generatorCounts[generatorFilter]}
            </small>
          </button>
          {preferences.pinnedPresetIds.length > 0 && (
            <div
              className="illustration-folder-chip-slot"
              data-drop-target={folderDropTarget === 'pinned' ? 'true' : undefined}
              onDragOver={(event) => {
                const movingId = draggedPresetId.current;
                if (!movingId || pinnedSet.has(movingId)) return;
                event.preventDefault();
                event.dataTransfer.dropEffect = 'move';
                onFolderDropTargetChange('pinned');
              }}
              onDragLeave={(event) => {
                if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
                onFolderDropTargetChange((current) => (current === 'pinned' ? null : current));
              }}
              onDrop={(event) => {
                event.preventDefault();
                const movingId = draggedPresetId.current;
                onClearDrag();
                if (movingId && !pinnedSet.has(movingId)) {
                  onMutateOrganization(
                    { action: 'toggle-pin', presetId: movingId, pinned: true },
                    '즐겨찾기에 추가했어요.'
                  );
                }
              }}
            >
              <button
                type="button"
                className="illustration-folder-chip"
                aria-pressed={folderFilter === 'pinned'}
                onClick={() => onFolderFilterChange('pinned')}
              >
                <Star size={14} className="illustration-chip-star" aria-hidden="true" />
                <span>{'즐겨찾기'}</span>
                <small>{folderCounts.pinned}</small>
              </button>
            </div>
          )}
          {folders.map((folder) => {
            const chipEdge = (event: DragEvent<HTMLElement>) => {
              const rect = event.currentTarget.getBoundingClientRect();
              return event.clientX < rect.left + rect.width / 2
                ? ('before' as const)
                : ('after' as const);
            };
            return (
              <div
                key={folder.id}
                className="illustration-folder-chip-slot"
                data-folder-id={folder.id}
                data-drop-target={folderDropTarget === folder.id ? 'true' : undefined}
                data-drop-position={
                  folderChipDrop?.id === folder.id ? folderChipDrop.edge : undefined
                }
                draggable={!busy && !dirty}
                onDragStart={(event) => {
                  if (busy || dirty) {
                    event.preventDefault();
                    return;
                  }
                  draggedFolderId.current = folder.id;
                  event.dataTransfer.effectAllowed = 'move';
                  event.dataTransfer.setData('text/plain', folder.title);
                }}
                onDragEnd={onClearDrag}
                onDragOver={(event) => {
                  const movingId = draggedPresetId.current;
                  if (movingId) {
                    if ((preferences.presetFolders[movingId] ?? null) === folder.id) return;
                    event.preventDefault();
                    event.dataTransfer.dropEffect = 'move';
                    onFolderDropTargetChange(folder.id);
                    return;
                  }
                  if (!draggedFolderId.current || draggedFolderId.current === folder.id) return;
                  event.preventDefault();
                  event.dataTransfer.dropEffect = 'move';
                  onFolderChipDropChange({ id: folder.id, edge: chipEdge(event) });
                }}
                onDragLeave={(event) => {
                  if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
                  onFolderDropTargetChange((current) => (current === folder.id ? null : current));
                  onFolderChipDropChange((current) => (current?.id === folder.id ? null : current));
                }}
                onDrop={(event) => {
                  event.preventDefault();
                  const movingId = draggedPresetId.current;
                  const movingFolder = draggedFolderId.current;
                  const edge = chipEdge(event);
                  onClearDrag();
                  if (movingId) {
                    if (preferences.presetFolders[movingId] !== folder.id) {
                      onMutateOrganization(
                        { action: 'move-preset', presetId: movingId, folderId: folder.id },
                        `‘${folder.title}’ 폴더로 옮겼어요.`
                      );
                    }
                    return;
                  }
                  if (movingFolder && movingFolder !== folder.id) {
                    const ids = folders.map((item) => item.id);
                    const remaining = ids.filter((item) => item !== movingFolder);
                    const targetIndex = remaining.indexOf(folder.id);
                    const beforeId =
                      edge === 'before' ? folder.id : (remaining[targetIndex + 1] ?? null);
                    const nextIds = reorderIllustrationPresetIds(ids, movingFolder, beforeId);
                    if (nextIds.some((item, index) => item !== ids[index])) {
                      onMutateOrganization({ action: 'reorder-folders', folderIds: nextIds });
                    }
                  }
                }}
              >
                <button
                  type="button"
                  className="illustration-folder-chip"
                  aria-pressed={folderFilter === folder.id}
                  onClick={() => onFolderFilterChange(folder.id)}
                >
                  <Folder size={14} aria-hidden="true" />
                  <span title={folder.title}>{folder.title}</span>
                  <small>{folderCounts.counts[folder.id] ?? 0}</small>
                </button>
              </div>
            );
          })}
          {folders.length > 0 && (
            <div
              className="illustration-folder-chip-slot"
              data-drop-target={folderDropTarget === 'uncategorized' ? 'true' : undefined}
              onDragOver={(event) => {
                const movingId = draggedPresetId.current;
                if (!movingId || !preferences.presetFolders[movingId]) return;
                event.preventDefault();
                event.dataTransfer.dropEffect = 'move';
                onFolderDropTargetChange('uncategorized');
              }}
              onDragLeave={(event) => {
                if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
                onFolderDropTargetChange((current) =>
                  current === 'uncategorized' ? null : current
                );
              }}
              onDrop={(event) => {
                event.preventDefault();
                const movingId = draggedPresetId.current;
                onClearDrag();
                if (movingId && preferences.presetFolders[movingId]) {
                  onMutateOrganization(
                    { action: 'move-preset', presetId: movingId, folderId: null },
                    '미분류로 옮겼어요.'
                  );
                }
              }}
            >
              <button
                type="button"
                className="illustration-folder-chip"
                aria-pressed={folderFilter === 'uncategorized'}
                onClick={() => onFolderFilterChange('uncategorized')}
              >
                <span>{'미분류'}</span>
                <small>{folderCounts.uncategorized}</small>
              </button>
            </div>
          )}
        </ScrollStrip>
        <IconButton
          icon={FolderPlus}
          label={'새 폴더 만들기'}
          className="secondary"
          disabled={busy || dirty || folders.length >= ILLUSTRATION_PRESET_MAX_FOLDERS}
          onClick={() => onOpenFolderDialog(null, '')}
        />
      </div>

      {activeFolderObj && (
        <div className="illustration-active-folder-bar">
          <span className="illustration-active-folder-title">
            <Folder size={16} aria-hidden="true" />
            <strong>{activeFolderObj.title}</strong>
            <small>{`${filteredCount}개`}</small>
          </span>
          <div className="illustration-active-folder-actions">
            <button
              type="button"
              className="secondary"
              disabled={busy || dirty}
              onClick={() => onOpenFolderDialog(activeFolderObj, activeFolderObj.title)}
            >
              {'이름 변경'}
            </button>
            <button
              type="button"
              className="secondary danger"
              disabled={busy || dirty}
              onClick={() => onRequestDeleteFolder(activeFolderObj)}
            >
              {'폴더 삭제'}
            </button>
          </div>
        </div>
      )}
    </>
  );
}
