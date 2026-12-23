import { useQuery, useQueryClient } from '@tanstack/react-query';
import { formatNumber } from '../../lib/format.js';
import { toUiMessage } from '../../lib/api-errors.js';

import {
  useEffect,
  useEffectEvent,
  useId,
  useRef,
  useState,
  type DragEvent,
  type ReactNode,
} from 'react';
import type { Library } from '../../../core/product.js';
import type {
  LibraryCategory,
  LibraryFolder,
  LibraryItemKey,
  LibraryOrganization,
} from '../../../core/library-organization.js';
import { type EndpointInput, libraryEndpoints } from '#contracts';
import { callEndpoint } from '../../lib/api.js';
import { queryKeys } from '../../lib/query-client.js';
import { Dialog } from '../../ui/Dialog.js';
import { DeleteButton } from '../../ui/DeleteButton.js';
import { ActionMenu } from '../../ui/ActionMenu.js';
import { IconButton } from '../../ui/IconButton.js';
import { ScrollStrip } from '../../ui/ScrollStrip.js';
import {
  CheckIcon,
  DropdownIcon,
  CloseIcon,
  EditIcon,
  ExpandIcon,
  FolderAddIcon,
  ImagesIcon,
  MoreIcon,
  SearchIcon,
  MoveIcon,
} from '../../ui/ui-icons.js';
import { LibraryFolderCover, LibraryFolderCoverDialog } from './LibraryFolderCover.js';
import { readCollapsedFolders, saveCollapsedFolders } from './library-list-preferences.js';
import { useAction } from '../../lib/useAction.js';
import './library-folders.css';
import { movePickerChoiceFocus } from '../../ui/picker-keyboard.js';
import { Chip } from '../../ui/Chip.js';

const categoryLabelKeys: Record<LibraryCategory, string> = {
  bot: '봇',
  persona: '페르소나',
  module: '모듈',
  prompts: '프롬프트',
};
export type FolderFilter = 'all' | string;
export type LibraryWrite = (typeof libraryEndpoints)[Exclude<
  keyof typeof libraryEndpoints,
  'readOrganization'
>];
export type LibraryWriteInput<E extends LibraryWrite> = EndpointInput<E>;
const sendLibraryWrite = callEndpoint as (
  endpoint: LibraryWrite,
  input: Record<string, unknown>
) => Promise<LibraryOrganization>;

export function useLibraryOrganization(
  library: Library | null,
  reload: () => Promise<void>,
  onError: (error: string | null) => void
) {
  const queryClient = useQueryClient();
  const mutateAction = useAction({ onError });
  const busy = mutateAction.busy;
  const reportReadError = useEffectEvent((message: string) => onError(message));

  const orgQuery = useQuery<LibraryOrganization>({
    queryKey: queryKeys.libraryOrganization,
    queryFn: ({ signal }) => callEndpoint(libraryEndpoints.readOrganization, {}, signal),
    enabled: Boolean(library && !library.organization),
  });
  useEffect(() => {
    if (orgQuery.error) reportReadError(toUiMessage(orgQuery.error));
  }, [orgQuery.error]);

  const organization = library ? (library.organization ?? orgQuery.data ?? null) : null;

  async function mutate<E extends LibraryWrite>(endpoint: E, input: LibraryWriteInput<E>) {
    const ok = await mutateAction.run(async () => {
      try {
        const result = await sendLibraryWrite(endpoint, input);
        queryClient.setQueryData(queryKeys.libraryOrganization, result);
        try {
          await reload();
        } catch (error) {
          onError(`변경은 저장됐지만 목록을 다시 불러오지 못했어요. ${toUiMessage(error)}`);
        }
        return true;
      } catch (error) {
        onError(toUiMessage(error));
        try {
          const latest = await callEndpoint(libraryEndpoints.readOrganization);
          queryClient.setQueryData(queryKeys.libraryOrganization, latest);
          await reload();
        } catch {}
        return false;
      }
    });
    return ok === true;
  }
  return { organization, busy, mutate };
}
type LibraryOrganizer = ReturnType<typeof useLibraryOrganization>;

function moveInput(
  ids: string[],
  category: LibraryCategory,
  folderId: string | null
): LibraryWriteInput<typeof libraryEndpoints.moveItems> {
  return category === 'prompts'
    ? { category, folderId, items: ids.map((id) => ({ kind: 'prompt-preset', id })) }
    : { category, folderId, items: ids.map((id) => ({ kind: 'content', id })) };
}

export function LibraryItemMenu({
  title,
  children,
  className = '',
  icon = MoreIcon,
}: {
  title: string;
  children: ReactNode;
  className?: string;
  icon?: typeof MoreIcon;
}) {
  return (
    <ActionMenu label={title} className={`library-item-menu ${className}`} icon={icon}>
      {children}
    </ActionMenu>
  );
}

export function sortedFolders(
  organization: LibraryOrganization | null | undefined,
  category: LibraryCategory
) {
  return (
    organization?.folders
      .filter((folder) => folder.category === category)
      .sort((a, b) => a.sortPosition - b.sortPosition) ?? []
  );
}

export function useCollapsedFolders(organization: LibraryOrganization | null) {
  const [collapsed, setCollapsed] = useState(readCollapsedFolders);
  function toggle(id: string) {
    const known = new Set(organization?.folders.map((folder) => folder.id));
    const next = (
      collapsed.includes(id) ? collapsed.filter((value) => value !== id) : [...collapsed, id]
    ).filter((value) => !organization || known.has(value));
    setCollapsed(next);
    saveCollapsedFolders(next);
  }
  return { collapsed, toggle };
}

export function useLibraryFolderEditor({
  category,
  organizer,
  reload,
  onError,
  covers,
}: {
  category: LibraryCategory;
  organizer: LibraryOrganizer;
  reload: () => Promise<void>;
  onError: (error: string | null) => void;
  covers?: Record<string, string[]>;
}) {
  const [edit, setEdit] = useState<{ folder: LibraryFolder | null; revision: number } | null>(null);
  const [title, setTitle] = useState('');
  const [coverFolderId, setCoverFolderId] = useState<string | null>(null);
  const newFolderButton = useRef<HTMLButtonElement>(null);
  const { organization, busy, mutate } = organizer;
  function openEdit(folder: LibraryFolder | null) {
    if (!organization) return;
    setTitle(folder?.title ?? '');
    setEdit({ folder, revision: organization.revision });
  }
  function folderActions(folder: LibraryFolder) {
    return (
      <>
        <div className="action-menu-group">
          <button
            type="button"
            className="secondary"
            disabled={busy}
            onClick={() => openEdit(folder)}
          >
            <EditIcon size={18} aria-hidden="true" />
            {'이름 변경'}
          </button>
          <button
            type="button"
            className="secondary"
            disabled={busy}
            onClick={() => setCoverFolderId(folder.id)}
          >
            <ImagesIcon size={18} aria-hidden="true" />
            {'표지 바꾸기'}
          </button>
        </div>
        <div className="action-menu-group">
          <DeleteButton
            endpoint={libraryEndpoints.deleteFolder}
            params={{ id: folder.id }}
            title={folder.title}
            label={'폴더 삭제'}
            description={'폴더 안의 자료는 삭제하지 않고 이 분류의 미분류로 옮겨요.'}
            disabled={busy}
            onError={(message) => {
              onError(message);
              void reload();
            }}
            onDeleted={async () => {
              await reload();
              newFolderButton.current?.focus();
            }}
          />
        </div>
      </>
    );
  }
  const coverFolder = organization?.folders.find((item) => item.id === coverFolderId);
  const dialogs = (
    <>
      <LibraryFolderCoverDialog
        folder={coverFolder}
        portraits={coverFolder ? covers?.[coverFolder.id] : undefined}
        busy={busy}
        onApply={(coverImageHash) =>
          mutate(libraryEndpoints.updateFolder, { id: coverFolder!.id, coverImageHash })
        }
        onClose={() => setCoverFolderId(null)}
      />
      <Dialog
        open={!!edit}
        title={edit?.folder ? '폴더 이름 변경' : '새 폴더'}
        onClose={() => {
          if (!busy) setEdit(null);
        }}
      >
        <form
          className="library-folder-form"
          onSubmit={async (event) => {
            event.preventDefault();
            if (!edit) return;
            const success = edit.folder
              ? await mutate(libraryEndpoints.updateFolder, {
                  id: edit.folder.id,
                  title: title.trim(),
                })
              : await mutate(libraryEndpoints.createFolder, { title: title.trim(), category });
            if (success) setEdit(null);
          }}
        >
          <label>
            {'폴더 이름'}
            <input
              aria-label={'폴더 이름'}
              value={title}
              required
              maxLength={160}
              disabled={busy}
              onChange={(event) => setTitle(event.target.value)}
            />
          </label>
          {edit && organization && edit.revision !== organization.revision && (
            <div className="library-folder-review" role="status">
              <p>{'다른 변경이 반영됐어요. 최신 폴더 상태를 확인하고 다시 저장해 주세요.'}</p>
              {edit.folder && (
                <p>
                  {`현재 이름: ${
                    organization.folders.find((item) => item.id === edit.folder?.id)?.title ??
                    '삭제된 폴더'
                  }`}
                </p>
              )}
              <button
                type="button"
                className="secondary"
                disabled={
                  busy ||
                  (!!edit.folder &&
                    !organization.folders.some((item) => item.id === edit.folder?.id))
                }
                onClick={() => setEdit({ ...edit, revision: organization.revision })}
              >
                {'최신 상태 확인'}
              </button>
            </div>
          )}
          <div className="form-actions">
            <button
              type="button"
              className="secondary"
              disabled={busy}
              onClick={() => setEdit(null)}
            >
              <CloseIcon size={18} aria-hidden="true" />
              {'취소'}
            </button>
            <button
              type="submit"
              className="primary"
              disabled={busy || !title.trim() || edit?.revision !== organization?.revision}
            >
              <CheckIcon size={18} aria-hidden="true" />
              {edit?.folder ? '이름 저장' : '폴더 만들기'}
            </button>
          </div>
        </form>
      </Dialog>
    </>
  );
  return { newFolderButton, openNew: () => openEdit(null), folderActions, dialogs };
}
type LibraryFolderEditor = ReturnType<typeof useLibraryFolderEditor>;

export function useLibraryItemDrag({
  category,
  organizer,
  folderOf,
  manual,
  sectioned,
  disabled,
  onReorder,
}: {
  category: LibraryCategory;
  organizer: LibraryOrganizer;
  folderOf: (id: string) => string | null;
  manual: boolean;
  sectioned: boolean;
  disabled: boolean;
  onReorder: (id: string, beforeId: string) => void;
}) {
  const dragged = useRef<string | null>(null);
  const [draggedId, setDraggedId] = useState<string | null>(null);
  const [target, setTarget] = useState<string | null>(null);
  const folderTarget = (folderId: string | null) => `folder:${folderId ?? ''}`;
  function clear() {
    dragged.current = null;
    setDraggedId(null);
    setTarget(null);
  }
  function move(id: string, folderId: string | null) {
    if (folderOf(id) === folderId) return;
    void organizer.mutate(libraryEndpoints.moveItems, moveInput([id], category, folderId));
  }
  function overFolder(folderId: string | null, event: DragEvent<HTMLElement>) {
    const source = dragged.current;
    if (!source || folderOf(source) === folderId) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'move';
    setTarget(folderTarget(folderId));
  }
  function leaveFolder(folderId: string | null, event: DragEvent<HTMLElement>) {
    if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
    setTarget((current) => (current === folderTarget(folderId) ? null : current));
  }
  function dropOnFolder(folderId: string | null, event: DragEvent<HTMLElement>) {
    const source = dragged.current;
    if (!source) return;
    event.preventDefault();
    clear();
    move(source, folderId);
  }
  return {
    draggedId,
    overFolder,
    leaveFolder,
    dropOnFolder,
    targetsFolder: (folderId: string | null) => target === folderTarget(folderId),
    item: (id: string) => ({
      draggable: !disabled && !organizer.busy,
      'data-dragging': draggedId === id ? ('true' as const) : undefined,
      'data-drop-target': target === `item:${id}` ? ('true' as const) : undefined,
      onDragStart: (event: DragEvent<HTMLElement>) => {
        if (disabled || organizer.busy || (event.target as HTMLElement).closest('.action-menu')) {
          event.preventDefault();
          return;
        }
        event.dataTransfer.effectAllowed = 'move';
        event.dataTransfer.setData('text/plain', id);
        dragged.current = id;
        setDraggedId(id);
      },
      onDragEnd: clear,
      onDragOver: (event: DragEvent<HTMLElement>) => {
        const source = dragged.current;
        if (!manual || !source || source === id) return;
        event.preventDefault();
        event.stopPropagation();
        event.dataTransfer.dropEffect = 'move';
        setTarget(`item:${id}`);
      },
      onDrop: (event: DragEvent<HTMLElement>) => {
        const source = dragged.current;
        if (!manual || !source || source === id) return;
        event.preventDefault();
        event.stopPropagation();
        clear();
        if (sectioned) move(source, folderOf(id));
        onReorder(source, id);
      },
    }),
    folder: (folderId: string | null) => ({
      'data-drop-target': target === folderTarget(folderId) ? ('true' as const) : undefined,
      onDragOver: (event: DragEvent<HTMLElement>) => overFolder(folderId, event),
      onDragLeave: (event: DragEvent<HTMLElement>) => leaveFolder(folderId, event),
      onDrop: (event: DragEvent<HTMLElement>) => dropOnFolder(folderId, event),
    }),
  };
}
type LibraryItemDrag = ReturnType<typeof useLibraryItemDrag>;

function FolderPicker({
  folders,
  value,
  onChange,
  counts,
  total,
}: {
  folders: LibraryFolder[];
  value: FolderFilter;
  onChange: (value: FolderFilter) => void;
  counts: Record<string, number>;
  total: number;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const list = useRef<HTMLDivElement>(null);
  const options = [{ id: 'all', title: '전체' }, ...folders].filter(({ title }) =>
    title.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase())
  );
  return (
    <>
      <IconButton
        icon={DropdownIcon}
        className="library-folder-picker-trigger"
        label="폴더 찾기"
        aria-haspopup="dialog"
        onClick={() => {
          setQuery('');
          setOpen(true);
        }}
      />
      <Dialog
        open={open}
        title="폴더 찾기"
        onClose={() => setOpen(false)}
        sheet
        className="library-folder-picker"
      >
        <label className="library-search-field">
          <SearchIcon size={18} aria-hidden="true" />
          <input
            type="search"
            aria-label="폴더 이름 검색"
            placeholder="폴더 이름으로 찾기"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => movePickerChoiceFocus(event, list.current, 'button')}
          />
        </label>
        <div
          className="library-folder-options"
          ref={list}
          onKeyDown={(event) => movePickerChoiceFocus(event, list.current, 'button')}
        >
          {options.map(({ id, title }) => (
            <button
              key={id}
              type="button"
              className="ghost"
              aria-pressed={id === value}
              onClick={() => {
                onChange(id);
                setOpen(false);
              }}
            >
              <span>{title}</span>
              <small>{formatNumber(id === 'all' ? total : (counts[id] ?? 0))}개</small>
              {id === value && <CheckIcon size={18} aria-hidden="true" />}
            </button>
          ))}
          {!options.length && (
            <p className="muted" role="status">
              일치하는 폴더가 없어요.
            </p>
          )}
        </div>
      </Dialog>
    </>
  );
}

export function LibraryFolderChips({
  category,
  organizer,
  value,
  onChange,
  counts,
  total,
  editor,
  itemDrag,
}: {
  category: LibraryCategory;
  organizer: LibraryOrganizer;
  value: FolderFilter;
  onChange: (value: FolderFilter) => void;
  counts: Record<string, number>;
  total: number;
  editor: LibraryFolderEditor;
  itemDrag: LibraryItemDrag;
}) {
  const draggedFolder = useRef<string | null>(null);
  const [folderDrop, setFolderDrop] = useState<{ id: string; edge: 'before' | 'after' } | null>(
    null
  );
  const { organization, busy, mutate } = organizer;
  const folders = sortedFolders(organization, category);
  function clearFolderDrag() {
    draggedFolder.current = null;
    setFolderDrop(null);
  }
  function edgeOf(event: DragEvent<HTMLElement>) {
    const bounds = event.currentTarget.getBoundingClientRect();
    return event.clientX < bounds.left + bounds.width / 2
      ? ('before' as const)
      : ('after' as const);
  }
  function dropFolder(folderId: string, event: DragEvent<HTMLElement>) {
    const id = draggedFolder.current;
    if (!id) {
      itemDrag.dropOnFolder(folderId, event);
      return;
    }
    event.preventDefault();
    const remaining = folders.filter((folder) => folder.id !== id);
    const index = remaining.findIndex((folder) => folder.id === folderId);
    const beforeFolderId =
      edgeOf(event) === 'before' ? folderId : (remaining[index + 1]?.id ?? null);
    clearFolderDrag();
    if (id === folderId || busy) return;
    void mutate(libraryEndpoints.updateFolder, { id, beforeFolderId });
  }
  return (
    <div className="library-folder-bar">
      <ScrollStrip
        className="library-folder-chips"
        role="group"
        aria-label={`${categoryLabelKeys[category]} 폴더`}
      >
        <Chip aria-pressed={value === 'all'} onClick={() => onChange('all')}>
          <span>{'전체'}</span>
          <small>{total}</small>
        </Chip>
        {folders.map((folder) => (
          <div
            className="library-folder-chip-slot"
            key={folder.id}
            data-folder-id={folder.id}
            data-drop-target={itemDrag.targetsFolder(folder.id) ? 'true' : undefined}
            data-drop-position={folderDrop?.id === folder.id ? folderDrop.edge : undefined}
            draggable={!busy}
            onDragStart={(event) => {
              draggedFolder.current = folder.id;
              event.dataTransfer.effectAllowed = 'move';
              event.dataTransfer.setData('text/plain', folder.title);
            }}
            onDragEnd={clearFolderDrag}
            onDragOver={(event) => {
              if (!draggedFolder.current) {
                itemDrag.overFolder(folder.id, event);
                return;
              }
              if (draggedFolder.current === folder.id || busy) return;
              event.preventDefault();
              event.dataTransfer.dropEffect = 'move';
              setFolderDrop({ id: folder.id, edge: edgeOf(event) });
            }}
            onDragLeave={(event) => {
              if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
              setFolderDrop(null);
              itemDrag.leaveFolder(folder.id, event);
            }}
            onDrop={(event) => dropFolder(folder.id, event)}
          >
            <Chip aria-pressed={value === folder.id} onClick={() => onChange(folder.id)}>
              <span title={folder.title}>{folder.title}</span>
              <small>{counts[folder.id] ?? 0}</small>
            </Chip>
          </div>
        ))}
      </ScrollStrip>
      {!!folders.length && (
        <FolderPicker
          folders={folders}
          value={value}
          onChange={onChange}
          counts={counts}
          total={total}
        />
      )}
      <IconButton
        ref={editor.newFolderButton}
        icon={FolderAddIcon}
        label={'새 폴더'}
        className="secondary"
        disabled={busy || !organization}
        onClick={editor.openNew}
      />
    </div>
  );
}

export function LibraryFolderSection({
  folder,
  title,
  count,
  covers,
  collapsed = false,
  onToggle,
  menu,
  drop,
  children,
}: {
  folder: LibraryFolder | null;
  title: string;
  count: number;
  covers?: string[];
  collapsed?: boolean;
  onToggle?: () => void;
  menu?: ReactNode;
  drop?: ReturnType<LibraryItemDrag['folder']>;
  children: ReactNode;
}) {
  const headingId = useId();
  const bodyId = useId();
  const label = (
    <>
      {folder && (
        <LibraryFolderCover
          coverImageHash={folder.coverImageHash}
          portraits={covers}
          iconSize={20}
        />
      )}
      <span className="library-section-name">{title}</span>
      <small>{`${formatNumber(Number(count))}개`}</small>
    </>
  );
  return (
    <section
      className="library-section"
      data-folder-section={folder?.id ?? ''}
      aria-labelledby={headingId}
      {...drop}
    >
      <div className="library-section-heading">
        <h2 id={headingId}>
          {onToggle ? (
            <button
              type="button"
              className="library-section-toggle"
              aria-expanded={!collapsed}
              aria-controls={collapsed ? undefined : bodyId}
              onClick={onToggle}
            >
              <ExpandIcon className="library-section-chevron" size={16} aria-hidden="true" />
              {label}
            </button>
          ) : (
            label
          )}
        </h2>
        {menu}
      </div>
      {!collapsed && (
        <div id={bodyId} className="library-section-body">
          {children}
        </div>
      )}
    </section>
  );
}

export function LibraryMoveDialog({
  items,
  category,
  organizer,
  onClose,
  onMoved,
}: {
  items: LibraryItemKey[] | null;
  category: LibraryCategory;
  organizer: LibraryOrganizer;
  onClose: () => void;
  onMoved: () => void;
}) {
  const [destination, setDestination] = useState(category);
  const [folderId, setFolderId] = useState('');
  const [revision, setRevision] = useState<number>();
  const { organization, busy, mutate } = organizer;
  const captureRevision = useEffectEvent(() => {
    setRevision(organization?.revision);
  });
  useEffect(() => {
    if (items) {
      setDestination(category);
      setFolderId('');
      captureRevision();
    }
  }, [items, category]);
  const folders = organization?.folders.filter((folder) => folder.category === destination) ?? [];
  const stale = !!folderId && !folders.some((folder) => folder.id === folderId);
  return (
    <Dialog
      open={!!items}
      title={'자료 이동'}
      onClose={() => {
        if (!busy) onClose();
      }}
    >
      <form
        className="library-folder-form"
        onSubmit={async (event) => {
          event.preventDefault();
          if (!items || stale) return;
          if (
            await mutate(
              libraryEndpoints.moveItems,
              moveInput(
                items.map((item) => item.id),
                destination,
                folderId || null
              )
            )
          )
            onMoved();
        }}
      >
        <p>{`자료 ${formatNumber(Number(items?.length ?? 0))}개를 옮겨요.`}</p>
        <label>
          {'분류'}
          <select
            aria-label={'이동할 분류'}
            value={destination}
            disabled={busy || category === 'prompts'}
            onChange={(event) => {
              setDestination(event.target.value as LibraryCategory);
              setFolderId('');
            }}
          >
            {(category === 'prompts'
              ? (['prompts'] as const)
              : (['bot', 'persona', 'module'] as const)
            ).map((item) => (
              <option value={item} key={item}>
                {categoryLabelKeys[item]}
              </option>
            ))}
          </select>
        </label>
        <label>
          {'폴더'}
          <select
            aria-label={'이동할 폴더'}
            value={folderId}
            disabled={busy}
            onChange={(event) => setFolderId(event.target.value)}
          >
            <option value="">{'미분류'}</option>
            {folders.map((folder) => (
              <option key={folder.id} value={folder.id}>
                {folder.title}
              </option>
            ))}
            {stale && <option value={folderId}>{'삭제된 폴더'}</option>}
          </select>
        </label>
        {stale && <p role="alert">{'목적지 폴더가 삭제됐어요. 다른 폴더를 선택해 주세요.'}</p>}
        {organization && revision !== organization.revision && (
          <div className="library-folder-review" role="status">
            <p>{'서재가 변경됐어요. 현재 분류와 목적지 폴더를 확인해 주세요.'}</p>
            <button
              type="button"
              className="secondary"
              disabled={busy || stale}
              onClick={() => setRevision(organization.revision)}
            >
              {'최신 상태 확인'}
            </button>
          </div>
        )}
        <div className="form-actions">
          <button type="button" className="secondary" disabled={busy} onClick={onClose}>
            <CloseIcon size={18} aria-hidden="true" />
            {'취소'}{' '}
          </button>
          <button
            type="submit"
            disabled={
              busy || stale || revision === undefined || revision !== organization?.revision
            }
          >
            <MoveIcon size={18} aria-hidden="true" />
            {'이동'}{' '}
          </button>
        </div>
      </form>
    </Dialog>
  );
}
