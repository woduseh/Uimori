import {
  ArrowDown,
  ArrowUp,
  ChevronRight,
  Folder,
  Pencil,
  Plus,
  RotateCcw,
  Search,
  Trash2,
} from 'lucide-react';
import { useMemo, useRef, useState } from 'react';
import {
  ILLUSTRATION_PRESET_GENERATORS,
  type IllustrationPreset,
  type IllustrationPresetCatalog,
  type IllustrationPresetFolder,
  type IllustrationPresetGenerator,
  type IllustrationPresetScope,
  neighborIllustrationPresetTarget,
  reorderIllustrationPresetIds,
} from '../../../core/illustration-presets.js';
import type { IllustrationSettingsView } from '../../../core/illustration.js';
import type { Library } from '../../../core/product.js';
import { ActionMenu } from '../../ui/ActionMenu.js';
import {
  IllustrationPresetCard,
  type PresetDropState,
  type PresetSection,
} from './IllustrationPresetCard.js';
import { IllustrationPresetFolderBar } from './IllustrationPresetFolderBar.js';
import {
  ILLUSTRATION_GENERATOR_META,
  type IllustrationPresetGeneratorFilter,
  type IllustrationPresetGroupMode,
  type IllustrationPresetOrganizationAction,
  generatorEnvironmentStatus,
  matchesIllustrationPresetQuery,
  readIllustrationPresetCollapsed,
  readIllustrationPresetGroupMode,
  saveIllustrationPresetCollapsed,
  saveIllustrationPresetGroupMode,
} from './illustration-preset-ui.js';

export function IllustrationPresetCatalogSection({
  library,
  environment,
  scope,
  presets,
  preferences,
  folderMap,
  target,
  selectedId,
  generatorFilter,
  onGeneratorFilterChange,
  folderFilter,
  onFolderFilterChange,
  searchQuery,
  onSearchQueryChange,
  busy,
  dirty,
  onChoose,
  onMutateOrganization,
  onEdit,
  onOpenFolderDialog,
  onRequestDeleteFolder,
  onOpenMoveDialog,
  onRunAction,
  onRequestDeletePreset,
}: {
  library: Library;
  environment: IllustrationSettingsView | null;
  scope: IllustrationPresetScope;
  presets: IllustrationPreset[];
  preferences: IllustrationPresetCatalog['preferences'];
  folderMap: Map<string, IllustrationPresetFolder>;
  target: 'global' | 'bot' | 'chat';
  selectedId?: string | null;
  generatorFilter: IllustrationPresetGeneratorFilter;
  onGeneratorFilterChange: (next: IllustrationPresetGeneratorFilter) => void;
  folderFilter: 'all' | 'pinned' | 'uncategorized' | string;
  onFolderFilterChange: (next: 'all' | 'pinned' | 'uncategorized' | string) => void;
  searchQuery: string;
  onSearchQueryChange: (next: string) => void;
  busy: boolean;
  dirty: boolean;
  onChoose: (presetId: string) => void;
  onMutateOrganization: (
    payload: IllustrationPresetOrganizationAction,
    successNotice?: string
  ) => void;
  onEdit: (preset?: IllustrationPreset, copy?: boolean) => void;
  onOpenFolderDialog: (folder: IllustrationPresetFolder | null, title: string) => void;
  onRequestDeleteFolder: (folder: IllustrationPresetFolder) => void;
  onOpenMoveDialog: (preset: IllustrationPreset, folderId: string) => void;
  onRunAction: (work: () => Promise<void>) => void;
  onRequestDeletePreset: (preset: IllustrationPreset) => void;
}) {
  const [groupMode, setGroupMode] = useState<IllustrationPresetGroupMode>(
    readIllustrationPresetGroupMode
  );
  const [collapsedGroups, setCollapsedGroups] = useState<string[]>(readIllustrationPresetCollapsed);

  const draggedPresetId = useRef<string | null>(null);
  const draggedFolderId = useRef<string | null>(null);
  const [draggingId, setDraggingId] = useState<string | null>(null);
  const [presetDrop, setPresetDrop] = useState<PresetDropState | null>(null);
  const [folderDropTarget, setFolderDropTarget] = useState<string | null>(null);
  const [folderChipDrop, setFolderChipDrop] = useState<{
    id: string;
    edge: 'before' | 'after';
  } | null>(null);

  const folders = preferences.folders;
  const allPresetIds = presets.map((preset) => preset.id);
  const filtersActive = generatorFilter !== 'all' || folderFilter !== 'all' || !!searchQuery.trim();

  const generatorCounts = useMemo(() => {
    const counts: Record<IllustrationPresetGenerator, number> = {
      novelai: 0,
      comfyui: 0,
      codex: 0,
    };
    for (const preset of presets) counts[preset.generator] += 1;
    return counts;
  }, [presets]);

  const pinnedSet = useMemo(
    () => new Set(preferences.pinnedPresetIds),
    [preferences.pinnedPresetIds]
  );

  const folderCounts = useMemo(() => {
    const counts: Record<string, number> = {};
    let uncategorized = 0;
    let pinned = 0;
    for (const preset of presets) {
      if (generatorFilter !== 'all' && preset.generator !== generatorFilter) continue;
      if (pinnedSet.has(preset.id)) pinned += 1;
      const folderId = preferences.presetFolders[preset.id];
      if (folderId && folderMap.has(folderId)) {
        counts[folderId] = (counts[folderId] ?? 0) + 1;
      } else {
        uncategorized += 1;
      }
    }
    return { counts, uncategorized, pinned };
  }, [presets, generatorFilter, preferences.presetFolders, folderMap, pinnedSet]);

  const filteredPresets = useMemo(() => {
    return presets.filter((preset) => {
      if (generatorFilter !== 'all' && preset.generator !== generatorFilter) return false;
      if (folderFilter === 'pinned' && !pinnedSet.has(preset.id)) return false;
      const assignedFolderId = preferences.presetFolders[preset.id];
      const validFolderId =
        assignedFolderId && folderMap.has(assignedFolderId) ? assignedFolderId : null;
      if (folderFilter === 'uncategorized' && validFolderId !== null) return false;
      if (
        folderFilter !== 'all' &&
        folderFilter !== 'pinned' &&
        folderFilter !== 'uncategorized' &&
        validFolderId !== folderFilter
      ) {
        return false;
      }
      const folderTitle = validFolderId ? folderMap.get(validFolderId)?.title : null;
      return matchesIllustrationPresetQuery(preset, searchQuery, folderTitle);
    });
  }, [
    presets,
    generatorFilter,
    folderFilter,
    searchQuery,
    preferences.presetFolders,
    folderMap,
    pinnedSet,
  ]);

  function toggleGroupCollapse(groupKey: string) {
    const next = collapsedGroups.includes(groupKey)
      ? collapsedGroups.filter((item) => item !== groupKey)
      : [...collapsedGroups, groupKey];
    setCollapsedGroups(next);
    saveIllustrationPresetCollapsed(next);
  }

  function changeGroupMode(next: IllustrationPresetGroupMode) {
    setGroupMode(next);
    saveIllustrationPresetGroupMode(next);
  }

  function clearDrag() {
    draggedPresetId.current = null;
    draggedFolderId.current = null;
    setDraggingId(null);
    setPresetDrop(null);
    setFolderDropTarget(null);
    setFolderChipDrop(null);
  }

  function reorderByBeforeId(id: string, beforeId: string | null, nextFolderId?: string | null) {
    const nextOrder = reorderIllustrationPresetIds(allPresetIds, id, beforeId);
    const orderChanged =
      nextOrder.length !== allPresetIds.length ||
      nextOrder.some((item, index) => item !== allPresetIds[index]);
    if (nextFolderId !== undefined) {
      onMutateOrganization({
        action: 'move-preset',
        presetId: id,
        folderId: nextFolderId,
        ...(orderChanged ? { presetOrder: nextOrder } : {}),
      });
      return;
    }
    if (!orderChanged) return;
    onMutateOrganization({ action: 'reorder-presets', presetOrder: nextOrder });
  }

  function movePresetInList(list: IllustrationPreset[], id: string, offset: -1 | 1) {
    const beforeId = neighborIllustrationPresetTarget(
      list.map((item) => item.id),
      id,
      offset
    );
    if (beforeId === undefined) return;
    const globalBeforeId =
      beforeId === null
        ? (() => {
            const last = list.at(-1)?.id;
            if (!last) return null;
            const lastIdx = allPresetIds.indexOf(last);
            return lastIdx >= 0 ? (allPresetIds[lastIdx + 1] ?? null) : null;
          })()
        : beforeId;
    reorderByBeforeId(id, globalBeforeId);
  }

  function moveFolderByOffset(folderId: string, offset: -1 | 1) {
    const folderIds = folders.map((item) => item.id);
    const beforeId = neighborIllustrationPresetTarget(folderIds, folderId, offset);
    if (beforeId === undefined) return;
    const nextIds = reorderIllustrationPresetIds(folderIds, folderId, beforeId);
    onMutateOrganization({ action: 'reorder-folders', folderIds: nextIds });
  }

  const effectiveGroupMode: IllustrationPresetGroupMode = searchQuery.trim()
    ? 'flat'
    : groupMode === 'generator'
      ? 'generator'
      : folderFilter !== 'all'
        ? 'flat'
        : groupMode === 'folders' && folders.length === 0
          ? 'flat'
          : groupMode;

  const sections: PresetSection[] = (() => {
    if (effectiveGroupMode === 'flat') {
      return filteredPresets.length
        ? [
            {
              key: 'flat',
              title: '',
              count: filteredPresets.length,
              kind: 'uncategorized',
              items: filteredPresets,
            },
          ]
        : [];
    }

    const result: PresetSection[] = [];

    if (effectiveGroupMode === 'generator') {
      for (const generator of ILLUSTRATION_PRESET_GENERATORS) {
        const items = filteredPresets.filter((preset) => preset.generator === generator);
        if (!items.length) continue;
        const envStatus = generatorEnvironmentStatus(generator, library, environment);
        result.push({
          key: `gen:${generator}`,
          title: ILLUSTRATION_GENERATOR_META[generator].label,
          count: items.length,
          kind: 'generator',
          generator,
          statusNote: envStatus.note,
          statusReady: envStatus.ready,
          items,
        });
      }
      return result;
    }

    const byFolder = new Map<string | null, IllustrationPreset[]>();
    for (const preset of filteredPresets) {
      const assigned = preferences.presetFolders[preset.id];
      const key = assigned && folderMap.has(assigned) ? assigned : null;
      const list = byFolder.get(key);
      if (list) list.push(preset);
      else byFolder.set(key, [preset]);
    }
    for (const folder of folders) {
      const items = byFolder.get(folder.id) ?? [];
      if (!items.length && generatorFilter !== 'all') continue;
      result.push({
        key: `folder:${folder.id}`,
        title: folder.title,
        count: items.length,
        kind: 'folder',
        folder,
        items,
      });
    }
    const loose = byFolder.get(null) ?? [];
    const draggingAssigned = !!draggingId && !!preferences.presetFolders[draggingId];
    if (loose.length > 0 || (folders.length > 0 && draggingAssigned)) {
      result.push({
        key: 'uncategorized',
        title: '미분류',
        count: loose.length,
        kind: 'uncategorized',
        items: loose,
      });
    }
    return result;
  })();

  const activeFolderObj =
    folderFilter !== 'all' && folderFilter !== 'pinned' && folderFilter !== 'uncategorized'
      ? (folderMap.get(folderFilter) ?? null)
      : null;

  return (
    <>
      <div className="illustration-preset-controls">
        <div className="illustration-preset-controls-row">
          <div
            className="illustration-segmented illustration-generator-filter"
            role="group"
            aria-label={'생성기 종류 필터'}
          >
            <button
              type="button"
              aria-pressed={generatorFilter === 'all'}
              onClick={() => onGeneratorFilterChange('all')}
            >
              <span>{'전체'}</span>
              <small>{presets.length}</small>
            </button>
            {ILLUSTRATION_PRESET_GENERATORS.map((generator) => (
              <button
                key={generator}
                type="button"
                aria-label={`${ILLUSTRATION_GENERATOR_META[generator].label} ${generatorCounts[generator]}개`}
                aria-pressed={generatorFilter === generator}
                onClick={() => onGeneratorFilterChange(generator)}
              >
                <span
                  className="illustration-generator-dot"
                  data-generator={generator}
                  aria-hidden="true"
                />
                <span className="illustration-gen-label-full" aria-hidden="true">
                  {ILLUSTRATION_GENERATOR_META[generator].label}
                </span>
                <span className="illustration-gen-label-short" aria-hidden="true">
                  {ILLUSTRATION_GENERATOR_META[generator].shortLabel}
                </span>
                <small aria-hidden="true">{generatorCounts[generator]}</small>
              </button>
            ))}
          </div>
          <div className="illustration-preset-controls-end">
            <div
              className="illustration-segmented illustration-view-mode"
              role="group"
              aria-label={'프리셋 모아보기 방식'}
            >
              <button
                type="button"
                aria-pressed={groupMode === 'folders'}
                onClick={() => changeGroupMode('folders')}
              >
                {'폴더별'}
              </button>
              <button
                type="button"
                aria-pressed={groupMode === 'generator'}
                onClick={() => changeGroupMode('generator')}
              >
                {'종류별'}
              </button>
              <button
                type="button"
                aria-pressed={groupMode === 'flat'}
                onClick={() => changeGroupMode('flat')}
              >
                {'순서대로'}
              </button>
            </div>
            <label className="illustration-preset-search">
              <Search size={16} aria-hidden="true" />
              <input
                type="search"
                aria-label={'삽화 프리셋 검색'}
                placeholder={'이름, NAI, ComfyUI, GPT 검색'}
                value={searchQuery}
                onChange={(event) => onSearchQueryChange(event.target.value)}
              />
            </label>
          </div>
        </div>
      </div>

      <IllustrationPresetFolderBar
        presetsCount={presets.length}
        preferences={preferences}
        generatorFilter={generatorFilter}
        generatorCounts={generatorCounts}
        folderFilter={folderFilter}
        onFolderFilterChange={onFolderFilterChange}
        folderCounts={folderCounts}
        pinnedSet={pinnedSet}
        activeFolderObj={activeFolderObj}
        filteredCount={filteredPresets.length}
        busy={busy}
        dirty={dirty}
        draggedPresetId={draggedPresetId}
        draggedFolderId={draggedFolderId}
        folderDropTarget={folderDropTarget}
        onFolderDropTargetChange={setFolderDropTarget}
        folderChipDrop={folderChipDrop}
        onFolderChipDropChange={setFolderChipDrop}
        onClearDrag={clearDrag}
        onMutateOrganization={onMutateOrganization}
        onOpenFolderDialog={onOpenFolderDialog}
        onRequestDeleteFolder={onRequestDeleteFolder}
      />

      {presets.length === 0 ? (
        <div className="illustration-preset-empty">
          <p>{'표시할 삽화 프리셋이 없어요.'}</p>
          <div className="illustration-preset-empty-actions">
            <button
              type="button"
              className="primary"
              disabled={busy || dirty}
              onClick={() => onEdit()}
            >
              <Plus size={16} aria-hidden="true" />
              {'새 프리셋 만들기'}
            </button>
            {preferences.hideBuiltinDefault && (
              <button
                type="button"
                className="secondary"
                disabled={busy || dirty}
                onClick={() =>
                  onMutateOrganization(
                    { action: 'set-builtin-hidden', hidden: false },
                    "내장 '기본' 프리셋을 복원했어요."
                  )
                }
              >
                <RotateCcw size={16} aria-hidden="true" />
                {"내장 '기본' 프리셋 복원"}
              </button>
            )}
          </div>
        </div>
      ) : sections.length === 0 ? (
        <div className="illustration-preset-empty">
          {activeFolderObj && generatorFilter === 'all' && !searchQuery.trim() ? (
            <>
              <p>{'이 폴더에는 아직 삽화 프리셋이 없어요.'}</p>
              <div className="illustration-preset-empty-actions">
                <button
                  type="button"
                  className="primary"
                  disabled={busy || dirty}
                  onClick={() => onEdit()}
                >
                  <Plus size={16} aria-hidden="true" />
                  {'새 프리셋 만들기'}
                </button>
                <button
                  type="button"
                  className="secondary"
                  onClick={() => onFolderFilterChange('all')}
                >
                  {'전체 폴더 보기'}
                </button>
              </div>
            </>
          ) : (
            <>
              <p>{'조건에 맞는 삽화 프리셋이 없어요.'}</p>
              {filtersActive && (
                <button
                  type="button"
                  className="secondary"
                  onClick={() => {
                    onGeneratorFilterChange('all');
                    onFolderFilterChange('all');
                    onSearchQueryChange('');
                  }}
                >
                  {'필터 초기화'}
                </button>
              )}
            </>
          )}
        </div>
      ) : (
        <div className="illustration-preset-sections" aria-label={'저장된 삽화 프리셋'}>
          {sections.map((section) => {
            const isFlat = effectiveGroupMode === 'flat';
            const collapsed = !isFlat && collapsedGroups.includes(section.key);
            const dropFolderId =
              section.kind === 'folder'
                ? section.folder!.id
                : section.kind === 'uncategorized' && effectiveGroupMode === 'folders'
                  ? 'uncategorized'
                  : null;
            const folderIndex = section.folder
              ? folders.findIndex((item) => item.id === section.folder?.id)
              : -1;

            return (
              <section
                key={section.key}
                className={`illustration-preset-section${isFlat ? ' is-flat' : ''}`}
                data-section-kind={section.kind}
                data-drop-target={
                  dropFolderId && folderDropTarget === `section:${dropFolderId}`
                    ? 'true'
                    : undefined
                }
                onDragOver={
                  dropFolderId
                    ? (event) => {
                        const movingId = draggedPresetId.current;
                        if (!movingId) return;
                        const targetFolder = dropFolderId === 'uncategorized' ? null : dropFolderId;
                        if ((preferences.presetFolders[movingId] ?? null) === targetFolder) return;
                        event.preventDefault();
                        event.dataTransfer.dropEffect = 'move';
                        setFolderDropTarget(`section:${dropFolderId}`);
                      }
                    : undefined
                }
                onDragLeave={
                  dropFolderId
                    ? (event) => {
                        if (event.currentTarget.contains(event.relatedTarget as Node | null))
                          return;
                        setFolderDropTarget((current) =>
                          current === `section:${dropFolderId}` ? null : current
                        );
                      }
                    : undefined
                }
                onDrop={
                  dropFolderId
                    ? (event) => {
                        if (!draggedPresetId.current) return;
                        event.preventDefault();
                        const movingId = draggedPresetId.current;
                        clearDrag();
                        const targetFolder = dropFolderId === 'uncategorized' ? null : dropFolderId;
                        if ((preferences.presetFolders[movingId] ?? null) !== targetFolder) {
                          onMutateOrganization({
                            action: 'move-preset',
                            presetId: movingId,
                            folderId: targetFolder,
                          });
                        }
                      }
                    : undefined
                }
              >
                {!isFlat && (
                  <div className="illustration-section-header">
                    <button
                      type="button"
                      className="illustration-section-toggle"
                      aria-expanded={!collapsed}
                      onClick={() => toggleGroupCollapse(section.key)}
                    >
                      <ChevronRight
                        size={16}
                        className="illustration-section-chevron"
                        aria-hidden="true"
                      />
                      {section.kind === 'folder' && <Folder size={15} aria-hidden="true" />}
                      {section.kind === 'generator' && section.generator && (
                        <span
                          className="illustration-generator-dot"
                          data-generator={section.generator}
                          aria-hidden="true"
                        />
                      )}
                      <span className="illustration-section-title">{section.title}</span>
                      <small className="illustration-section-count">{`${section.count}개`}</small>
                      {section.statusNote && (
                        <small
                          className={`illustration-section-status${section.statusReady === false ? ' is-warning' : ''}`}
                        >
                          {section.statusNote}
                        </small>
                      )}
                    </button>
                    {section.folder && (
                      <ActionMenu label={`${section.folder.title} 폴더 메뉴`} viewport>
                        <div className="action-menu-group">
                          <button
                            type="button"
                            disabled={busy || dirty}
                            onClick={() =>
                              onOpenFolderDialog(section.folder!, section.folder!.title)
                            }
                          >
                            <Pencil size={16} aria-hidden="true" />
                            {'이름 변경'}
                          </button>
                          {folderIndex > 0 && (
                            <button
                              type="button"
                              disabled={busy || dirty}
                              onClick={() => moveFolderByOffset(section.folder!.id, -1)}
                            >
                              <ArrowUp size={16} aria-hidden="true" />
                              {'폴더 위로'}
                            </button>
                          )}
                          {folderIndex >= 0 && folderIndex < folders.length - 1 && (
                            <button
                              type="button"
                              disabled={busy || dirty}
                              onClick={() => moveFolderByOffset(section.folder!.id, 1)}
                            >
                              <ArrowDown size={16} aria-hidden="true" />
                              {'폴더 아래로'}
                            </button>
                          )}
                        </div>
                        <div className="action-menu-group">
                          <button
                            type="button"
                            className="danger"
                            disabled={busy || dirty}
                            onClick={() => onRequestDeleteFolder(section.folder!)}
                          >
                            <Trash2 size={16} aria-hidden="true" />
                            {'폴더 삭제'}
                          </button>
                        </div>
                      </ActionMenu>
                    )}
                  </div>
                )}
                {!collapsed &&
                  (section.items.length > 0 ? (
                    <div className="illustration-preset-grid">
                      {section.items.map((preset, index) => (
                        <IllustrationPresetCard
                          key={preset.id}
                          preset={preset}
                          section={section}
                          sectionIndex={index}
                          preferences={preferences}
                          folderMap={folderMap}
                          pinnedSet={pinnedSet}
                          target={target}
                          scope={scope}
                          selectedId={selectedId}
                          effectiveGroupMode={effectiveGroupMode}
                          allPresetIds={allPresetIds}
                          busy={busy}
                          dirty={dirty}
                          draggingId={draggingId}
                          presetDrop={presetDrop}
                          draggedPresetId={draggedPresetId}
                          onDraggingIdChange={setDraggingId}
                          onPresetDropChange={setPresetDrop}
                          onClearFolderDrop={() => setFolderDropTarget(null)}
                          onClearDrag={clearDrag}
                          onReorderByBeforeId={reorderByBeforeId}
                          onMovePresetInList={movePresetInList}
                          onChoose={onChoose}
                          onMutateOrganization={onMutateOrganization}
                          onEdit={(item, copy) => onEdit(item, copy)}
                          onOpenMoveDialog={onOpenMoveDialog}
                          onRunAction={onRunAction}
                          onRequestDelete={onRequestDeletePreset}
                        />
                      ))}
                    </div>
                  ) : (
                    <p className="illustration-folder-empty-hint">
                      {'프리셋을 이 폴더로 끌어다 놓거나 메뉴에서 옮길 수 있어요.'}
                    </p>
                  ))}
              </section>
            );
          })}
        </div>
      )}
    </>
  );
}
