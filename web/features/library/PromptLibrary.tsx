import { formatNumber } from '../../lib/format.js';
import { copiedTitle } from '../story/copy-title.js';
import { RESOURCE_TITLE_MAX_CHARS } from '../../../core/content-limits.js';
import { toUiMessage } from '../../lib/api-errors.js';

import { ActionMenu } from '../../ui/ActionMenu.js';
import { IconButton } from '../../ui/IconButton.js';
import { LoadingState } from '../../ui/LoadingState.js';
import { DraftDiscardActions } from '../../ui/DraftDiscardActions.js';
import { SelectionCheckbox } from '../../ui/BooleanControls.js';
import { DestinationHeader } from '../../ui/DestinationHeader.js';
import { SegmentedControl } from '../../ui/SegmentedControl.js';
import { LibraryCategoryTabs } from './LibraryCategoryTabs.js';
import type { LibraryTab } from '../workspace/workspace-nav-reducer.js';
import { TransientNotice } from '../../ui/TransientNotice.js';
import { useEffect, useEffectEvent, useRef, useState, type ReactNode } from 'react';
import { useAction } from '../../lib/useAction.js';
import {
  AddIcon,
  BackIcon,
  CheckIcon,
  CopyIcon,
  DownIcon,
  UpIcon,
  EditIcon,
  HelperIcon,
  MoveIcon,
  PromptIcon,
  SearchIcon,
  SelectIcon,
  SettingsIcon,
  SortIcon,
  TemplateIcon,
  UploadIcon,
} from '../../ui/ui-icons.js';
import type {
  Library,
  PromptPreset,
  PromptPresetSummary,
  PromptRole,
} from '../../../core/product.js';
import type { LibraryItemKey } from '../../../core/library-organization.js';
import {
  deletionEndpoints,
  libraryEndpoints,
  promptEndpoints,
  resourceEditorEndpoints,
} from '#contracts';
import { callEndpoint } from '../../lib/api.js';
import { Dialog } from '../../ui/Dialog.js';
import { DeleteButton } from '../../ui/DeleteButton.js';
import { PromptEditor } from './PromptEditor.js';
import { RisuPresetImport } from './RisuPresetImport.js';
import { PromptTemplatesDialog, type PromptTemplate } from './PromptTemplatesDialog.js';
import { usePromptWorkspace } from './usePromptWorkspace.js';
import {
  discardActiveEditor,
  saveActiveEditor,
  ResourceEditorLeaveWarning,
} from './resource-editor.js';
import {
  LibraryFolderChips,
  LibraryFolderSection,
  LibraryItemMenu,
  LibraryMoveDialog,
  sortedFolders,
  useCollapsedFolders,
  useLibraryFolderEditor,
  useLibraryItemDrag,
  useLibraryOrganization,
  type FolderFilter,
} from './LibraryFolders.js';
import {
  librarySections,
  libraryPlacements,
  neighbourTarget,
  placementOf,
  reorderManually,
  sortLibraryItems,
} from './library-list.js';
import './library.css';
import {
  saveLibrarySort,
  saveLibraryManualOrder,
  type LibrarySort,
} from './library-list-preferences.js';
import { readOptionalJson } from '../../lib/optional-storage.js';
import { storageKeys } from '../../lib/storage-keys.js';
import { Badge } from '../../ui/Badge.js';
import { EmptyState } from '../../ui/EmptyState.js';

type PromptSort = LibrarySort;
function savedPromptPreference(key: string) {
  return (readOptionalJson('local', key, null) as { prompts?: unknown } | null)?.prompts;
}
function savedPromptSort(): PromptSort {
  const value = savedPromptPreference(storageKeys.librarySorts);
  if (value === 'name' || value === 'name-desc' || value === 'manual') return value;
  return 'name';
}
function savedPromptOrder(): string[] {
  const value = savedPromptPreference(storageKeys.libraryManualOrders);
  if (Array.isArray(value)) return value.filter((id): id is string => typeof id === 'string');
  return [];
}

const promptRoleTabs = [
  { id: 'all', titleKey: '전체' },
  { id: 'main', titleKey: '창작' },
  { id: 'translation', titleKey: '번역' },
] as const;
type PromptRoleFilter = (typeof promptRoleTabs)[number]['id'];

export function PromptLibrary({
  library,
  reload,
  onError,
  onDirtyChange,
  onEditingChange,
  headerLeading,
  headerTrailing,
  onOpenCurrentPrompts,
  onAskHelper,
  onEditorOpened,
  initialPresetId,
  onInitialPresetHandled,
  onNavigateLibraryTab,
  listRequest = 0,
}: {
  library: Library | null;
  reload: () => Promise<void>;
  onError: (error: string | null) => void;
  onDirtyChange?: (dirty: boolean) => void;
  onEditingChange?: (editing: boolean) => void;
  headerLeading?: ReactNode;
  headerTrailing?: ReactNode;
  onOpenCurrentPrompts: () => void;
  onAskHelper: (preset: PromptPresetSummary) => void;
  onEditorOpened: () => void;
  initialPresetId?: string | null;
  onInitialPresetHandled?: () => void;
  onNavigateLibraryTab: (tab: LibraryTab) => void;
  listRequest?: number;
}) {
  const locale = 'ko';
  const [folder, setFolder] = useState<FolderFilter>('all');
  const [query, setQuery] = useState('');
  const [role, setRole] = useState<PromptRoleFilter>('all');
  const [sort, setSort] = useState<PromptSort>(savedPromptSort);
  const [manualOrder, setManualOrder] = useState(savedPromptOrder);
  const [editing, setEditing] = useState<{
    preset: PromptPreset | null;
    role: PromptRole;
    programKind?: 'risu' | 'native-semantic';
  } | null>(null);
  const pendingEditing = useRef<typeof editing>(null);
  useEffect(() => {
    if (editing) onEditorOpened();
  }, [editing, onEditorOpened]);
  const handledPreset = useRef<string | null>(null);
  const opening = useRef<AbortController | null>(null);
  const cancelInitialOpening = useEffectEvent(() => cancelOpening());
  const openInitialPreset = useEffectEvent((preset: PromptPresetSummary | undefined) => {
    if (preset) void editPreset(preset, onInitialPresetHandled);
    else {
      cancelOpening();
      onError('선택한 프롬프트를 찾을 수 없어요.');
      onInitialPresetHandled?.();
    }
  });
  useEffect(() => {
    if (!initialPresetId) {
      if (handledPreset.current) cancelInitialOpening();
      handledPreset.current = null;
      return;
    }
    if (!library || handledPreset.current === initialPresetId) return;
    handledPreset.current = initialPresetId;
    openInitialPreset(library.promptPresets?.find((item) => item.id === initialPresetId));
  }, [initialPresetId, library]);

  const [dirty, setDirty] = useState(false);
  const currentDirty = useRef(dirty);
  currentDirty.current = dirty;
  const [discard, setDiscard] = useState(false);
  const [savingNavigation, setSavingNavigation] = useState(false);
  const externalList = useRef(listRequest);
  const [moving, setMoving] = useState<LibraryItemKey[] | null>(null);
  const [selecting, setSelecting] = useState(false);
  const [selection, setSelection] = useState<string[]>([]);
  const selectionExit = useRef<HTMLButtonElement>(null);
  const selectionStart = useRef<HTMLButtonElement>(null);
  const wasSelecting = useRef(false);
  const organizer = useLibraryOrganization(library, reload, onError);
  const mutation = useAction();
  const [readingPreset, setReadingPreset] = useState(false);
  const busy = mutation.busy || readingPreset;
  const [templatesOpen, setTemplatesOpen] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const createdPresetFocus = useRef<string | null>(null);
  const editorHeading = useRef<HTMLHeadingElement>(null);
  const { workspace, refresh: refreshWorkspace } = usePromptWorkspace();
  const defaultAction = useAction();
  const applyingDefault = defaultAction.busy;
  const [defaultNotice, setDefaultNotice] = useState<string | null>(null);
  const organization = organizer.organization ?? library?.organization ?? null;
  const placements = libraryPlacements(organization);
  const folderOf = (id: string) =>
    placementOf(placements, { kind: 'prompt-preset', id })?.folderId ?? null;
  const presets = library?.promptPresets ?? [];
  const folders = sortedFolders(organization, 'prompts');
  const counts: Record<string, number> = {};
  for (const preset of presets) {
    const key = folderOf(preset.id);
    if (key !== null) counts[key] = (counts[key] ?? 0) + 1;
  }
  const searching = !!query.trim();
  const sectioned = folder === 'all' && !searching;
  const loweredQuery = query.toLocaleLowerCase();
  const ordered = sortLibraryItems(
    presets.filter(
      (item) =>
        (folder === 'all' || folderOf(item.id) === folder) &&
        (role === 'all' || item.role === role) &&
        item.title.toLocaleLowerCase().includes(loweredQuery)
    ),
    sort,
    manualOrder,
    locale
  );
  const collapsedFolders = useCollapsedFolders(organization);
  const isCollapsed = (folderId: string) => collapsedFolders.collapsed.includes(folderId);
  const sections = sectioned
    ? librarySections(ordered, folders, (item) => folderOf(item.id))
    : [{ folder: null, items: ordered }];
  const visible = sections
    .filter((section) => !section.folder || !isCollapsed(section.folder.id))
    .flatMap((section) => section.items);
  const visibleKey = visible.map((item) => item.id).join('\n');
  const listOf = (id: string) =>
    sections.find((section) => section.items.some((item) => item.id === id))?.items ?? [];
  const categoryEmpty = !!library && presets.length === 0 && !query;
  const folderEditor = useLibraryFolderEditor({
    category: 'prompts',
    organizer,
    reload,
    onError,
  });
  const itemDrag = useLibraryItemDrag({
    category: 'prompts',
    organizer,
    folderOf,
    manual: sort === 'manual',
    sectioned,
    disabled: selecting || busy,
    onReorder: moveManualItem,
  });
  useEffect(() => {
    onDirtyChange?.(dirty);
  }, [dirty, onDirtyChange]);
  useEffect(() => () => onDirtyChange?.(false), [onDirtyChange]);
  useEffect(() => {
    onEditingChange?.(!!editing);
  }, [editing, onEditingChange]);
  useEffect(() => () => onEditingChange?.(false), [onEditingChange]);
  useEffect(
    () => () => {
      opening.current?.abort();
      opening.current = null;
    },
    []
  );
  useEffect(() => {
    if (!editing?.preset || createdPresetFocus.current !== editing.preset.id) return;
    createdPresetFocus.current = null;
    const frame = requestAnimationFrame(() => editorHeading.current?.focus());
    return () => cancelAnimationFrame(frame);
  }, [editing]);
  useEffect(() => {
    if (selecting) selectionExit.current?.focus();
    else if (wasSelecting.current) selectionStart.current?.focus();
    wasSelecting.current = selecting;
  }, [selecting]);
  useEffect(() => {
    if (
      folder !== 'all' &&
      organizer.organization &&
      !organizer.organization.folders.some(
        (item) => item.id === folder && item.category === 'prompts'
      )
    )
      setFolder('all');
  }, [folder, organizer.organization]);
  useEffect(() => {
    const shown = new Set(visibleKey.split('\n'));
    setSelection((current) =>
      current.every((id) => shown.has(id)) ? current : current.filter((id) => shown.has(id))
    );
  }, [visibleKey]);
  useEffect(() => {
    const available = new Set(library?.promptPresets?.map((item) => item.id));
    setMoving((current) => (current?.some((item) => !available.has(item.id)) ? null : current));
  }, [library]);
  function changeSort(next: PromptSort) {
    setSort(next);
    saveLibrarySort('prompts', next);
  }
  function changeFolder(next: FolderFilter) {
    setFolder(next);
    setSelection([]);
  }
  function moveManualItem(id: string, beforeId: string | null) {
    const next = reorderManually(presets, manualOrder, locale, id, beforeId);
    setManualOrder(next);
    saveLibraryManualOrder('prompts', next);
  }
  function moveByOffset(id: string, offset: -1 | 1) {
    const beforeId = neighbourTarget(listOf(id), id, offset);
    if (beforeId !== undefined) moveManualItem(id, beforeId);
  }
  async function applyAsDefault(item: PromptPresetSummary) {
    if (!workspace) return;
    await defaultAction.run(async () => {
      setDefaultNotice(null);
      try {
        await callEndpoint(promptEndpoints.applyPreset, {
          expectedRevision: workspace.revision,
          role: item.role,
          presetId: item.id,
        });
        setDefaultNotice(
          `${String(item.role) === 'translation' ? `${item.title} 프롬프트를 기본 번역으로 정했어요.` : `${item.title} 프롬프트를 기본 창작으로 정했어요.`}`
        );
      } catch (error) {
        onError(toUiMessage(error));
        await refreshWorkspace().catch(() => {});
      }
    });
  }
  function cancelOpening() {
    if (!opening.current) return;
    opening.current.abort();
    opening.current = null;
    setReadingPreset(false);
  }
  async function editPreset(item: PromptPresetSummary, onHandled?: () => void) {
    cancelOpening();
    const controller = new AbortController();
    opening.current = controller;
    setReadingPreset(true);
    try {
      const preset = (await callEndpoint(
        promptEndpoints.readPreset,
        { id: item.id },
        controller.signal
      )) as PromptPreset;
      if (opening.current !== controller) return;
      changeEditing({ preset, role: preset.role });
      onHandled?.();
    } catch (cause) {
      if (opening.current === controller) {
        onError(toUiMessage(cause));
        onHandled?.();
      }
    } finally {
      if (opening.current === controller) {
        opening.current = null;
        setReadingPreset(false);
      }
    }
  }
  function changeEditing(next: typeof editing) {
    cancelOpening();
    pendingEditing.current = next;
    if (currentDirty.current) setDiscard(true);
    else setEditing(next);
  }
  function close() {
    changeEditing(null);
  }
  function createPreset() {
    changeEditing({
      preset: null,
      role: role === 'translation' ? role : 'main',
      programKind: 'risu',
    });
  }
  function createNativePreset() {
    changeEditing({ preset: null, role: 'main', programKind: 'native-semantic' });
  }
  async function cloneToNativePreset(item: PromptPresetSummary) {
    await mutation.run(
      async () => {
        const created = (await callEndpoint(promptEndpoints.cloneNativePreset, {
          id: item.id,
        })) as PromptPreset;
        const warnings: string[] = [];
        try {
          if (!(await placeCreated(created, true, null)))
            warnings.push(`네이티브 프리셋은 만들었지만 폴더에 배치하지 못했어요.`);
        } catch (error) {
          warnings.push(
            `네이티브 프리셋은 만들었지만 폴더에 배치하지 못했어요. ${toUiMessage(error)}`
          );
        }
        try {
          await reload();
        } catch (error) {
          warnings.push(
            `네이티브 프리셋은 만들었지만 목록을 다시 불러오지 못했어요. ${toUiMessage(error)}`
          );
        }
        if (warnings.length) onError(warnings.join('\n'));
        createdPresetFocus.current = created.id;
        changeEditing({ preset: created, role: created.role });
      },
      { onError }
    );
  }
  const leaveEditorForList = useEffectEvent(() => {
    cancelOpening();
    if (editing) close();
  });
  useEffect(() => {
    if (externalList.current === listRequest) return;
    externalList.current = listRequest;
    leaveEditorForList();
  }, [listRequest]);
  async function placeCreated(
    preset: PromptPreset,
    created: boolean,
    creationOrganizationRevision?: number | null
  ): Promise<boolean> {
    if (!created || folder === 'all') return true;
    if (creationOrganizationRevision === null) return false;
    const placed = await organizer.mutate(libraryEndpoints.moveItems, {
      items: [{ kind: 'prompt-preset', id: preset.id }],
      category: 'prompts',
      folderId: folder,
    });
    return !!placed;
  }
  async function clone(item: PromptPresetSummary) {
    await mutation.run(
      async () => {
        const result = await callEndpoint(resourceEditorEndpoints.cloneResource, {
          kind: 'prompt-preset',
          sourceId: item.id,
          expectedSourceRevision: item.revision,
          title: copiedTitle(item.title, RESOURCE_TITLE_MAX_CHARS),
        });
        const copy = result.saved as PromptPreset;
        const warnings: string[] = [];
        try {
          if (!(await placeCreated(copy, true, result.creationOrganizationRevision ?? null)))
            warnings.push(`프롬프트는 복제됐지만 폴더에 배치하지 못했어요. ${''}`);
        } catch (error) {
          warnings.push(`프롬프트는 복제됐지만 폴더에 배치하지 못했어요. ${toUiMessage(error)}`);
        }
        try {
          await reload();
        } catch (error) {
          warnings.push(
            `프롬프트는 복제됐지만 목록을 다시 불러오지 못했어요. ${toUiMessage(error)}`
          );
        }
        if (warnings.length)
          onError(
            warnings.length === 1
              ? warnings[0]
              : `${warnings[0]}
${warnings[1]}`
          );
      },
      { onError }
    );
  }
  async function addTemplate(id: string): Promise<PromptPreset | null> {
    return (
      (await mutation.run(
        async () => {
          const template = (await callEndpoint(promptEndpoints.readTemplate, {
            id,
          })) as PromptTemplate;
          const created = (await callEndpoint(promptEndpoints.createPreset, {
            title: template.title,
            role: template.role,
            program: template.program,
            values: template.values,
          })) as PromptPreset;
          try {
            if (!(await placeCreated(created, true)))
              onError(`프롬프트는 추가됐지만 폴더에 배치하지 못했어요. ${''}`);
          } catch (error) {
            onError(`프롬프트는 추가됐지만 폴더에 배치하지 못했어요. ${toUiMessage(error)}`);
          }
          try {
            await reload();
          } catch (error) {
            onError(`프롬프트는 추가됐지만 목록을 다시 불러오지 못했어요. ${toUiMessage(error)}`);
          }
          return created;
        },
        { rethrow: true }
      )) ?? null
    );
  }
  function renderItem(item: PromptPresetSummary) {
    const isDefault = workspace?.[item.role].presetId === item.id;
    const badgeId = `prompt-default-${item.id}`;
    return (
      <article
        className="library-list-item"
        key={item.id}
        data-library-item-id={item.id}
        data-selected={selecting && selection.includes(item.id) ? 'true' : undefined}
        {...itemDrag.item(item.id)}
      >
        {selecting && (
          <label className="library-select-check">
            <span className="sr-only">{`${item.title} 선택`}</span>
            <SelectionCheckbox
              aria-label={`${item.title} 선택`}
              checked={selection.includes(item.id)}
              onChange={(event) =>
                setSelection((current) =>
                  event.target.checked
                    ? [...current, item.id]
                    : current.filter((id) => id !== item.id)
                )
              }
            />
          </label>
        )}
        <button
          type="button"
          className="library-open-content"
          aria-label={`${item.title} 프롬프트 편집`}
          aria-describedby={isDefault ? badgeId : undefined}
          disabled={busy}
          onClick={() => void editPreset(item)}
        >
          <span className="library-prompt-icon" aria-hidden="true">
            <PromptIcon size={20} />
          </span>
          <span className="library-item-copy">
            <strong>{item.title}</strong>
            {isDefault || item.programKind === 'native-semantic' ? (
              <span className="library-item-badges">
                {isDefault && (
                  <Badge id={badgeId} tone="accent">
                    {item.role === 'main' ? '기본 창작' : '기본 번역'}
                  </Badge>
                )}
                {item.programKind === 'native-semantic' && <Badge tone="info">{'네이티브'}</Badge>}
                {!isDefault && <span>{item.role === 'main' ? '창작' : '번역'}</span>}
              </span>
            ) : (
              <span>{item.role === 'main' ? '창작' : '번역'}</span>
            )}
          </span>
        </button>
        {!selecting && (
          <LibraryItemMenu title={`${item.title} 메뉴`}>
            <div className="action-menu-group">
              {workspace && !isDefault && (
                <button
                  type="button"
                  className="secondary"
                  disabled={applyingDefault}
                  onClick={() => void applyAsDefault(item)}
                >
                  <CheckIcon size={18} aria-hidden="true" />
                  {'기본으로 사용'}
                </button>
              )}
              <button
                type="button"
                className="secondary"
                disabled={busy}
                onClick={() => void editPreset(item)}
              >
                <EditIcon size={18} aria-hidden="true" />
                {'편집'}
              </button>
              <button type="button" className="secondary" onClick={() => onAskHelper(item)}>
                <HelperIcon size={18} aria-hidden="true" />
                {'도우미에게 묻기'}
              </button>
              {item.phemeBuiltin && (
                <button
                  type="button"
                  className="secondary"
                  data-testid={`clone-native-preset-${item.id}`}
                  disabled={busy}
                  onClick={() => void cloneToNativePreset(item)}
                >
                  <CopyIcon size={18} aria-hidden="true" />
                  {'네이티브 프리셋으로 복제'}
                </button>
              )}
              <button
                type="button"
                className="secondary"
                disabled={busy}
                onClick={() => void clone(item)}
              >
                <CopyIcon size={18} aria-hidden="true" />
                {'복제'}
              </button>
            </div>
            <div className="action-menu-group">
              <button
                type="button"
                className="secondary"
                disabled={organizer.busy}
                onClick={() => setMoving([{ kind: 'prompt-preset', id: item.id }])}
              >
                <MoveIcon size={18} aria-hidden="true" />
                {'폴더 이동'}
              </button>
              {sort === 'manual' && (
                <>
                  <button
                    type="button"
                    className="secondary"
                    disabled={listOf(item.id)[0]?.id === item.id}
                    onClick={() => moveByOffset(item.id, -1)}
                  >
                    <UpIcon size={18} aria-hidden="true" />
                    {'위로 이동'}
                  </button>
                  <button
                    type="button"
                    className="secondary"
                    disabled={listOf(item.id).at(-1)?.id === item.id}
                    onClick={() => moveByOffset(item.id, 1)}
                  >
                    <DownIcon size={18} aria-hidden="true" />
                    {'아래로 이동'}
                  </button>
                </>
              )}
            </div>
            <div className="action-menu-group">
              <DeleteButton
                endpoint={deletionEndpoints.deletePromptPreset}
                params={{ id: item.id }}
                revision={item.revision}
                title={item.title}
                onDeleted={reload}
                onError={onError}
              />
            </div>
          </LibraryItemMenu>
        )}
      </article>
    );
  }
  function renderItems(items: PromptPresetSummary[]) {
    return <div className="library-list">{items.map(renderItem)}</div>;
  }
  const selectedFolder = folders.find((item) => item.id === folder);
  const emptyState = !ordered.length && !(sectioned && folders.length && role === 'all') && (
    <EmptyState
      size="page"
      className="library-empty"
      title={
        searching || role !== 'all'
          ? '찾는 프롬프트가 없어요'
          : selectedFolder
            ? '이 폴더는 비어 있어요'
            : '아직 프롬프트가 없어요'
      }
      actions={
        <>
          {!searching && (
            <>
              <button
                type="button"
                className="primary"
                data-testid="create-native-preset-empty"
                onClick={createNativePreset}
              >
                <AddIcon size={20} aria-hidden="true" />
                {'새 네이티브 프리셋'}
              </button>
              <button type="button" className="secondary" onClick={createPreset}>
                <AddIcon size={20} aria-hidden="true" />
                {'새 프롬프트'}
              </button>
            </>
          )}
          {searching && (
            <button type="button" className="secondary" onClick={() => setQuery('')}>
              {'검색 지우기'}
            </button>
          )}
          {folder !== 'all' && (
            <button type="button" className="secondary" onClick={() => changeFolder('all')}>
              {'전체에서 찾기'}
            </button>
          )}
        </>
      }
    />
  );
  return (
    <section
      className={`destination-page library-page prompt-library${editing ? ' library-page-editing' : ''}`}
      aria-label={'프롬프트 관리'}
      data-testid="prompt-library"
    >
      <DestinationHeader
        title={'프롬프트'}
        hidden={!!editing}
        leading={headerLeading}
        trailing={headerTrailing}
        actions={
          library && (
            <>
              <ActionMenu label={'프롬프트 메뉴'}>
                <div className="action-menu-group" role="group" aria-label={'프롬프트 도구'}>
                  <button
                    type="button"
                    className="secondary"
                    data-testid="create-native-preset-button"
                    disabled={busy}
                    onClick={createNativePreset}
                  >
                    <AddIcon size={18} aria-hidden="true" />
                    {'새 네이티브 프리셋'}
                  </button>
                  <button type="button" className="secondary" onClick={onOpenCurrentPrompts}>
                    <SettingsIcon size={18} aria-hidden="true" />
                    {'기본 프롬프트 설정'}
                  </button>
                  <button
                    type="button"
                    className="secondary"
                    disabled={busy || organizer.busy}
                    onClick={() => setTemplatesOpen(true)}
                  >
                    <TemplateIcon size={18} aria-hidden="true" />
                    {'템플릿'}
                  </button>
                  <button type="button" className="secondary" onClick={() => setImportOpen(true)}>
                    <UploadIcon size={18} aria-hidden="true" />
                    {'프롬프트 가져오기'}
                  </button>
                </div>
              </ActionMenu>
              <IconButton
                icon={AddIcon}
                size={18}
                className="primary"
                label={'새 프롬프트'}
                text={'새 프롬프트'}
                onClick={createPreset}
              />
            </>
          )
        }
      />
      <RisuPresetImport
        showTrigger={false}
        open={importOpen}
        onOpenChange={setImportOpen}
        reload={reload}
        onImported={(preset) => {
          createdPresetFocus.current = preset.id;
          changeEditing({ preset, role: preset.role });
        }}
      />
      <PromptTemplatesDialog
        open={templatesOpen}
        busy={busy}
        onClose={() => setTemplatesOpen(false)}
        onAdd={addTemplate}
        onAdded={(preset) => {
          setTemplatesOpen(false);
          createdPresetFocus.current = preset.id;
          changeEditing({ preset, role: preset.role });
        }}
        onError={onError}
      />
      <Dialog
        open={discard}
        title={'미저장 프롬프트 확인'}
        variant="confirmation"
        role="alertdialog"
        onClose={() => {
          if (!savingNavigation) setDiscard(false);
        }}
      >
        <p>{'이동하면 저장하지 않은 프롬프트 편집 내용이 사라져요.'}</p>
        <ResourceEditorLeaveWarning />
        <DraftDiscardActions
          open={discard}
          onSavingChange={setSavingNavigation}
          onContinue={() => setDiscard(false)}
          onSave={async () => {
            const destination = pendingEditing.current;
            if (!(await saveActiveEditor())) return false;
            setDiscard(false);
            setDirty(false);
            setEditing(destination);
            return true;
          }}
          onDiscard={async () => {
            try {
              await discardActiveEditor();
              setDiscard(false);
              setDirty(false);
              setEditing(pendingEditing.current);
            } catch (error) {
              onError(toUiMessage(error));
            }
          }}
          discardLabel={'초안 버리고 이동'}
        />
      </Dialog>
      <LibraryMoveDialog
        items={moving}
        category="prompts"
        organizer={organizer}
        onClose={() => setMoving(null)}
        onMoved={() => {
          setMoving(null);
          setSelection([]);
          setSelecting(false);
        }}
      />
      {folderEditor.dialogs}
      <TransientNotice content={defaultNotice} />
      {!library ? (
        <LoadingState presentation="region" label={'프롬프트를 불러오는 중이에요…'} />
      ) : editing ? (
        <div className="library-prompt-editor">
          <PromptEditor
            heading={
              <>
                {headerLeading}
                <IconButton
                  className="secondary"
                  label={'프롬프트 목록'}
                  icon={BackIcon}
                  onClick={close}
                />
              </>
            }
            headingRef={editorHeading}
            headingTrailing={headerTrailing}
            key={
              editing.preset
                ? `${editing.preset.id}@${editing.preset.revision}`
                : `new-${editing.role}-${editing.programKind ?? 'risu'}`
            }
            library={library}
            reload={reload}
            onError={onError}
            onDirtyChange={setDirty}
            initialRole={editing.role}
            initialPreset={editing.preset}
            initialProgramKind={editing.programKind}
            onOpenPreset={(preset) => {
              createdPresetFocus.current = preset.id;
              setEditing({ preset, role: preset.role });
            }}
            onSaved={placeCreated}
          />
        </div>
      ) : (
        <>
          <LibraryCategoryTabs
            active="prompts"
            panelId="prompt-results"
            onNavigate={onNavigateLibraryTab}
          />
          <div className="library-workspace">
            <div className="library-workspace-content">
              {(selecting || !categoryEmpty) && (
                <div className="library-toolbar">
                  {selecting ? (
                    <div
                      className="library-bulk-toolbar"
                      role="group"
                      aria-label={'프롬프트 선택 작업'}
                    >
                      <span role="status">
                        {`${`${formatNumber(Number(selection.length))}개 선택`}`}
                      </span>
                      <button
                        type="button"
                        className="secondary"
                        aria-label={'표시된 프롬프트 전체 선택'}
                        onClick={() => setSelection(visible.map((item) => item.id))}
                      >
                        <SelectIcon size={18} aria-hidden="true" />
                        <span>{'전체 선택'}</span>
                      </button>
                      <button
                        type="button"
                        aria-label={'선택한 프롬프트 이동'}
                        disabled={!selection.length || organizer.busy}
                        onClick={() =>
                          setMoving(selection.map((id) => ({ kind: 'prompt-preset', id })))
                        }
                      >
                        <MoveIcon size={18} aria-hidden="true" />
                        <span>{'이동'}</span>
                      </button>
                      <button
                        type="button"
                        className="secondary"
                        ref={selectionExit}
                        onClick={() => {
                          setSelecting(false);
                          setSelection([]);
                        }}
                      >
                        {'완료'}
                      </button>
                    </div>
                  ) : (
                    <>
                      <label className="library-search-field">
                        <SearchIcon size={20} aria-hidden="true" />
                        <span className="sr-only">{'프롬프트 검색'}</span>
                        <input
                          type="search"
                          aria-label={'프롬프트 검색'}
                          placeholder={'이름으로 찾기'}
                          value={query}
                          onChange={(event) => setQuery(event.target.value)}
                        />
                      </label>
                      <SegmentedControl<PromptRoleFilter>
                        label={'프롬프트 역할 필터'}
                        className="prompt-role-filter"
                        value={role}
                        options={promptRoleTabs.map((item) => ({
                          value: item.id,
                          label: item.titleKey,
                        }))}
                        onChange={setRole}
                      />
                      <label className="library-sort-field">
                        <SortIcon size={18} aria-hidden="true" />
                        <select
                          aria-label={'프롬프트 정렬'}
                          value={sort}
                          onChange={(event) => changeSort(event.target.value as PromptSort)}
                        >
                          <option value="name">{'이름순'}</option>
                          <option value="name-desc">{'이름 역순'}</option>
                          <option value="manual">{'수동 정렬'}</option>
                        </select>
                      </label>
                      <IconButton
                        ref={selectionStart}
                        icon={SelectIcon}
                        size={18}
                        className="secondary"
                        label={'선택'}
                        onClick={() => {
                          setSelecting(true);
                          setSelection([]);
                        }}
                      />
                    </>
                  )}
                </div>
              )}
              {!selecting && (
                <LibraryFolderChips
                  category="prompts"
                  organizer={organizer}
                  value={folder}
                  onChange={changeFolder}
                  counts={counts}
                  total={presets.length}
                  editor={folderEditor}
                  itemDrag={itemDrag}
                />
              )}
              {searching && !selecting && (
                <p className="library-result-count muted" role="status">
                  {`검색 결과 ${`${formatNumber(Number(ordered.length))}개`}`}
                </p>
              )}
              <div
                id="prompt-results"
                role="tabpanel"
                aria-labelledby={`prompt-role-tab-${role}`}
                className="library-results"
              >
                {selectedFolder ? (
                  <LibraryFolderSection
                    folder={selectedFolder}
                    title={selectedFolder.title}
                    count={counts[selectedFolder.id] ?? 0}
                    menu={
                      !selecting && (
                        <LibraryItemMenu title={`${selectedFolder.title} 폴더 메뉴`}>
                          {folderEditor.folderActions(selectedFolder)}
                        </LibraryItemMenu>
                      )
                    }
                  >
                    {ordered.length > 0 && renderItems(ordered)}
                    {emptyState}
                  </LibraryFolderSection>
                ) : sectioned && folders.length ? (
                  <>
                    {sections.map(({ folder: sectionFolder, items }) =>
                      sectionFolder ? (
                        (role === 'all' || items.length > 0) && (
                          <LibraryFolderSection
                            key={sectionFolder.id}
                            folder={sectionFolder}
                            title={sectionFolder.title}
                            count={items.length}
                            collapsed={isCollapsed(sectionFolder.id)}
                            onToggle={() => collapsedFolders.toggle(sectionFolder.id)}
                            menu={
                              !selecting && (
                                <LibraryItemMenu title={`${sectionFolder.title} 폴더 메뉴`}>
                                  {folderEditor.folderActions(sectionFolder)}
                                </LibraryItemMenu>
                              )
                            }
                            drop={itemDrag.folder(sectionFolder.id)}
                          >
                            {items.length ? (
                              renderItems(items)
                            ) : (
                              <p className="library-section-empty muted">
                                {'이 폴더는 비어 있어요'}
                              </p>
                            )}
                          </LibraryFolderSection>
                        )
                      ) : (
                        <LibraryFolderSection
                          key="unfiled"
                          folder={null}
                          title={`미분류 ${'프롬프트'}`}
                          count={items.length}
                          drop={itemDrag.folder(null)}
                        >
                          {renderItems(items)}
                        </LibraryFolderSection>
                      )
                    )}
                    {emptyState}
                  </>
                ) : (
                  <>
                    {ordered.length > 0 && renderItems(ordered)}
                    {emptyState}
                  </>
                )}
              </div>
            </div>
          </div>
        </>
      )}
    </section>
  );
}
