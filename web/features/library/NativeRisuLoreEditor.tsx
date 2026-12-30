import { formatNumber } from '../../lib/format.js';
import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent,
  type ReactNode,
} from 'react';
import { useStableHandler } from '../../ui/useStableHandler.js';
import { Switch } from '../../ui/BooleanControls.js';
import { Dialog } from '../../ui/Dialog.js';
import { DelimitedListInput } from '../../ui/DelimitedListInput.js';
import { IconButton } from '../../ui/IconButton.js';
import { CodeField } from '../../ui/CodeField.js';
import { codeFieldName } from '../../ui/code-field-reveal.js';
import {
  AddIcon,
  FolderAddIcon,
  FolderIcon,
  ExpandIcon,
  DropdownIcon,
  DeleteIcon,
  CloseIcon,
  UpIcon,
  DownIcon,
  ListIcon,
  DragHandleIcon,
} from '../../ui/ui-icons.js';
import {
  isLoreFolder,
  loreFolderKey,
  loreParents,
  loreText,
  moveLoreEntry,
  loreTitle,
  newLoreEntry,
  removeLoreFolder,
  type LoreEntry,
  type LoreDropPosition,
} from './native-lore-document.js';
import { useStudioItem } from './EditorStudio.js';
import { EditorHelperItemAction } from '../helper/EditorHelperAction.js';
import './native-risu-lore.css';
import '../../ui/deletion.css';
import { EmptyState } from '../../ui/EmptyState.js';

type LoreRowItemProps = {
  index: number;
  depth: number;
  title: string;
  subtitle: string;
  isFolder: boolean;
  folderKey: string;
  closed: boolean;
  selected: boolean;
  dragging: boolean;
  dropPosition?: LoreDropPosition;
  onSelect: (index: number) => void;
  onToggleCollapse: (folderKey: string, closed: boolean) => void;
  onDragStart: (event: DragEvent<HTMLElement>, index: number) => void;
  onDragEnd: () => void;
  onDragOver: (event: DragEvent<HTMLElement>, index: number) => void;
  onDrop: (event: DragEvent<HTMLElement>, index: number) => void;
};

const LoreRowItem = memo(function LoreRowItem({
  index,
  depth,
  title,
  subtitle,
  isFolder,
  folderKey,
  closed,
  selected,
  dragging,
  dropPosition,
  onSelect,
  onToggleCollapse,
  onDragStart,
  onDragEnd,
  onDragOver,
  onDrop,
}: LoreRowItemProps) {
  return (
    <div
      className={`nl-row${selected ? ' is-selected' : ''}`}
      data-studio-item={index}
      style={{ paddingLeft: Math.min(depth, 5) * 14 }}
      data-dragging={dragging ? 'true' : undefined}
      data-drop-position={dropPosition}
      draggable
      onDragStart={(event) => onDragStart(event, index)}
      onDragEnd={onDragEnd}
      onDragOver={(event) => onDragOver(event, index)}
      onDrop={(event) => onDrop(event, index)}
    >
      {isFolder && (
        <IconButton
          label={closed ? `${title} 펼치기` : `${title} 접기`}
          icon={closed ? ExpandIcon : DropdownIcon}
          aria-expanded={!closed}
          onClick={() => onToggleCollapse(folderKey, closed)}
        />
      )}
      <button
        type="button"
        className="nl-select"
        aria-label={title}
        aria-current={selected ? 'true' : undefined}
        onClick={() => onSelect(index)}
      >
        <strong>
          {isFolder && <FolderIcon size={16} aria-hidden="true" />}
          {title}
        </strong>
        <small>{subtitle}</small>
      </button>
      <span
        className="nl-drag-handle"
        title={'끌어서 순서 또는 폴더 변경'}
        aria-hidden="true"
        draggable
      >
        <DragHandleIcon size={16} />
      </span>
    </div>
  );
});

export function NativeRisuLoreEditor({
  entries,
  moduleLore,
  onChange,
  selectionControl,
  focus = null,
}: {
  entries: LoreEntry[];
  moduleLore: boolean;
  onChange: (entries: LoreEntry[]) => void;
  selectionControl: ReactNode;
  focus?: { index: number; epoch: number } | null;
}) {
  const [selected, setSelected] = useState(focus?.index ?? 0);
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [query, setQuery] = useState('');
  const [showList, setShowList] = useState(false);
  const focused = useRef(focus?.epoch);
  useEffect(() => {
    if (!focus || focused.current === focus.epoch) return;
    focused.current = focus.epoch;
    setSelected(focus.index);
    setShowList(false);
  }, [focus]);
  const [deleting, setDeleting] = useState<number | null>(null);
  const [dragged, setDragged] = useState<number | null>(null);
  const draggedRef = useRef<number | null>(null);
  const [dropTarget, setDropTarget] = useState<{
    index: number | null;
    position: LoreDropPosition;
  } | null>(null);
  const dropTargetRef = useRef<{
    index: number | null;
    position: LoreDropPosition;
  } | null>(null);
  const [moveAnnouncement, setMoveAnnouncement] = useState<{
    title: string;
    destination: string;
  } | null>(null);
  const expandTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const expandKey = useRef('');
  const index = Math.min(selected, Math.max(0, entries.length - 1));
  const entry = entries[index];
  const { parents, childrenByParent, rootIndices, folderChildCounts, folders, nonFolderCount } =
    useMemo(() => {
      const nextParents = loreParents(entries);
      const nextChildren = new Map<number, number[]>();
      const nextRoots: number[] = [];
      const nextChildCounts = new Map<number, number>();
      const nextFolders: { item: LoreEntry; i: number }[] = [];
      let nextNonFolderCount = 0;
      for (let i = 0; i < entries.length; i++) {
        const item = entries[i]!;
        const itemIsFolder = isLoreFolder(item);
        if (itemIsFolder) nextFolders.push({ item, i });
        else nextNonFolderCount++;
        const parent = nextParents[i]!;
        if (parent === null) {
          nextRoots.push(i);
        } else {
          const list = nextChildren.get(parent);
          if (list) list.push(i);
          else nextChildren.set(parent, [i]);
          if (!itemIsFolder) nextChildCounts.set(parent, (nextChildCounts.get(parent) ?? 0) + 1);
        }
      }
      return {
        parents: nextParents,
        childrenByParent: nextChildren,
        rootIndices: nextRoots,
        folderChildCounts: nextChildCounts,
        folders: nextFolders,
        nonFolderCount: nextNonFolderCount,
      };
    }, [entries]);
  const folder = !!entry && isLoreFolder(entry);
  const title = entry ? loreTitle(entry) : '로어북';
  useStudioItem(entry && !folder ? index : null, entry && !folder ? loreTitle(entry) : '');
  const needle = query.trim().toLocaleLowerCase();
  const visible = useMemo(() => {
    if (!needle) return null;
    const next = new Set<number>();
    for (let i = 0; i < entries.length; i++) {
      const item = entries[i]!;
      const matched = `${loreTitle(item)} ${loreText(item.content)} ${loreFolderKey(item)}`
        .toLocaleLowerCase()
        .includes(needle);
      if (!matched) continue;
      next.add(i);
      let parent = parents[i]!;
      while (parent !== null) {
        next.add(parent);
        parent = parents[parent]!;
      }
    }
    return next;
  }, [entries, needle, parents]);
  const select = useCallback((i: number) => {
    setSelected(i);
    setShowList(false);
  }, []);
  useEffect(
    () => () => {
      if (expandTimer.current) clearTimeout(expandTimer.current);
    },
    []
  );
  const edit = (patch: LoreEntry) =>
    onChange(entries.map((item, i) => (i === index ? { ...item, ...patch } : item)));
  const add = (isFolder: boolean) => {
    const next = newLoreEntry(entries, moduleLore, isFolder, isFolder ? '새 폴더' : '새 로어');
    if (!isFolder && entry) {
      const parent = folder ? loreFolderKey(entry) : loreText(entry.folder);
      if (parent) next.folder = parent;
    }
    onChange([...entries, next]);
    setSelected(entries.length);
    setQuery('');
    setShowList(false);
    if (next.folder)
      setCollapsed((previous) => {
        const result = new Set(previous);
        result.delete(loreText(next.folder));
        return result;
      });
  };
  const siblings = useMemo(() => {
    const parent = parents[index] ?? null;
    return parent === null ? rootIndices : (childrenByParent.get(parent) ?? []);
  }, [parents, index, rootIndices, childrenByParent]);
  const position = siblings.indexOf(index);
  const move = (delta: number) => {
    const destination = siblings[position + delta];
    if (destination === undefined) return;
    const next = [...entries];
    [next[index], next[destination]] = [next[destination], next[index]];
    onChange(next);
    setSelected(destination);
  };
  const canParent = (i: number) => {
    let cursor: number | null = i;
    while (cursor !== null) {
      if (cursor === index) return false;
      cursor = parents[cursor];
    }
    return true;
  };
  const clearDrag = () => {
    draggedRef.current = null;
    setDragged(null);
    dropTargetRef.current = null;
    setDropTarget(null);
    cancelExpand();
  };
  const cancelExpand = () => {
    if (expandTimer.current) clearTimeout(expandTimer.current);
    expandTimer.current = null;
    expandKey.current = '';
  };
  const targetFor = (event: DragEvent<HTMLElement>, targetIndex: number) => {
    const target = entries[targetIndex];
    const bounds = event.currentTarget.getBoundingClientRect();
    const ratio = (event.clientY - bounds.top) / Math.max(1, bounds.height);
    const position: LoreDropPosition =
      isLoreFolder(target) && ratio >= 0.25 && ratio <= 0.75
        ? 'inside'
        : ratio < 0.5
          ? 'before'
          : 'after';
    return { index: targetIndex, position };
  };
  const over = (event: DragEvent<HTMLElement>, targetIndex: number) => {
    const sourceIndex = draggedRef.current;
    if (sourceIndex === null) return;
    const target = targetFor(event, targetIndex);
    if (!moveLoreEntry(entries, sourceIndex, target.index, target.position)) {
      dropTargetRef.current = null;
      setDropTarget(null);
      cancelExpand();
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    event.dataTransfer.dropEffect = 'move';
    dropTargetRef.current = target;
    setDropTarget(target);
    const targetEntry = entries[targetIndex];
    const key = target.position === 'inside' ? loreFolderKey(targetEntry) : '';
    if (!needle && key && collapsed.has(key) && expandKey.current !== key) {
      if (expandTimer.current) clearTimeout(expandTimer.current);
      expandKey.current = key;
      expandTimer.current = setTimeout(() => {
        setCollapsed((current) => {
          const next = new Set(current);
          next.delete(key);
          return next;
        });
      }, 650);
    } else if (!key || needle || !collapsed.has(key)) cancelExpand();
    const list = event.currentTarget.closest('.nl-list');
    if (list) {
      const listBounds = list.getBoundingClientRect();
      if (event.clientY < listBounds.top + 36) list.scrollTop -= 12;
      if (event.clientY > listBounds.bottom - 36) list.scrollTop += 12;
    }
  };
  const commitDrop = (
    event: DragEvent<HTMLElement>,
    target: { index: number | null; position: LoreDropPosition }
  ) => {
    event.preventDefault();
    event.stopPropagation();
    const sourceIndex = draggedRef.current;
    const sourceTitle = sourceIndex === null ? '' : loreTitle(entries[sourceIndex]);
    const result =
      sourceIndex === null
        ? null
        : moveLoreEntry(entries, sourceIndex, target.index, target.position);
    clearDrag();
    if (!result) return;
    onChange(result.entries);
    setSelected(result.index);
    const destination =
      target.position === 'root' || target.index === null
        ? '최상위'
        : target.position === 'inside'
          ? `${loreTitle(entries[target.index])} 폴더`
          : loreTitle(entries[target.index]);
    setMoveAnnouncement({ title: sourceTitle, destination });
  };
  const handleToggleCollapse = useCallback((folderKey: string, currentlyClosed: boolean) => {
    setCollapsed((old) => {
      const next = new Set(old);
      if (currentlyClosed) next.delete(folderKey);
      else next.add(folderKey);
      return next;
    });
  }, []);
  const handleRowDragStart = useStableHandler((event: DragEvent<HTMLElement>, i: number) => {
    if ((event.target as HTMLElement).closest('.icon-button')) {
      event.preventDefault();
      return;
    }
    setSelected(i);
    draggedRef.current = i;
    setDragged(i);
    event.dataTransfer.effectAllowed = 'move';
    event.dataTransfer.setData('text/plain', String(i));
  });
  const handleRowDragEnd = useStableHandler(() => clearDrag());
  const handleRowDragOver = useStableHandler((event: DragEvent<HTMLElement>, i: number) =>
    over(event, i)
  );
  const handleRowDrop = useStableHandler((event: DragEvent<HTMLElement>, i: number) =>
    commitDrop(
      event,
      dropTargetRef.current?.index === i ? dropTargetRef.current : targetFor(event, i)
    )
  );
  const row = (i: number, depth: number): ReactNode => {
    if (visible && !visible.has(i)) return null;
    const item = entries[i]!,
      isFolder = isLoreFolder(item),
      key = loreFolderKey(item);
    const closed = collapsed.has(key) && !needle;
    const subtitle = isFolder
      ? `로어 ${formatNumber(folderChildCounts.get(i) ?? 0)}개`
      : item.enabled === false
        ? '사용 안 함'
        : (moduleLore ? item.alwaysActive : item.constant)
          ? '항상 포함'
          : '필요할 때';
    const children = isFolder && !closed ? childrenByParent.get(i) : undefined;
    return (
      <div key={i} className="nl-tree-node">
        <LoreRowItem
          index={i}
          depth={depth}
          title={loreTitle(item)}
          subtitle={subtitle}
          isFolder={isFolder}
          folderKey={key}
          closed={closed}
          selected={index === i}
          dragging={dragged === i}
          dropPosition={dropTarget?.index === i ? dropTarget.position : undefined}
          onSelect={select}
          onToggleCollapse={handleToggleCollapse}
          onDragStart={handleRowDragStart}
          onDragEnd={handleRowDragEnd}
          onDragOver={handleRowDragOver}
          onDrop={handleRowDrop}
        />
        {children?.map((child) => row(child, depth + 1))}
      </div>
    );
  };
  return (
    <div className={`native-editor-split native-lore-editor${showList ? ' nl-show-list' : ''}`}>
      <button
        type="button"
        className="secondary nl-mobile-list"
        aria-expanded={showList}
        onClick={() => setShowList((current) => !current)}
      >
        <ListIcon size={18} />
        {showList ? '로어 목록 닫기' : '로어 목록 보기'}
      </button>
      <aside className="native-item-list nl-list" aria-label={'로어 목록'}>
        <input
          type="search"
          aria-label={'로어 찾기'}
          placeholder={'이름이나 본문으로 찾기'}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        <div className="native-list-heading">
          <strong>{`로어북: 항목 ${formatNumber(nonFolderCount)}개`}</strong>
          <IconButton label={'폴더 추가'} icon={FolderAddIcon} onClick={() => add(true)} />
          <IconButton label={'로어 추가'} icon={AddIcon} onClick={() => add(false)} />
        </div>
        <div className="nl-tree">
          {rootIndices.map((i) => row(i, 0))}
          {dragged !== null && (
            <div
              className="nl-root-drop"
              data-drop-active={dropTarget?.position === 'root' ? 'true' : undefined}
              onDragOver={(event) => {
                const sourceIndex = draggedRef.current;
                if (sourceIndex === null || !moveLoreEntry(entries, sourceIndex, null, 'root'))
                  return;
                event.preventDefault();
                event.stopPropagation();
                event.dataTransfer.dropEffect = 'move';
                cancelExpand();
                dropTargetRef.current = { index: null, position: 'root' };
                setDropTarget({ index: null, position: 'root' });
              }}
              onDrop={(event) => commitDrop(event, { index: null, position: 'root' })}
            >
              {'최상위로 이동'}
            </div>
          )}
          {visible && !visible.size && entries.length > 0 && (
            <p className="muted">{'검색 결과가 없어요.'}</p>
          )}
        </div>
        <p className="sr-only" role="status" aria-live="polite">
          {moveAnnouncement &&
            `‘${moveAnnouncement?.['title'] ?? ''}’ 항목을 이동했어요. 위치: ${moveAnnouncement?.['destination'] ?? ''}`}
        </p>
        <details className="nl-policy">
          <summary>{'로어 선택 설정'}</summary>
          {selectionControl}
        </details>
      </aside>
      <div className="native-item-detail nl-detail">
        {entry ? (
          <>
            <div className="native-detail-heading">
              <h3>
                {folder && <FolderIcon size={20} aria-hidden="true" />} {title}
              </h3>
              {!folder && <EditorHelperItemAction index={index} label={title} />}
              <IconButton
                label={folder ? '폴더 위로' : '로어 위로'}
                icon={UpIcon}
                disabled={position <= 0}
                onClick={() => move(-1)}
              />
              <IconButton
                label={folder ? '폴더 아래로' : '로어 아래로'}
                icon={DownIcon}
                disabled={position === siblings.length - 1}
                onClick={() => move(1)}
              />
              <IconButton
                label={folder ? '폴더 삭제' : '선택한 로어 삭제'}
                icon={DeleteIcon}
                onClick={() => setDeleting(index)}
              />
            </div>
            <div className="nl-fields">
              <label>
                {folder ? '폴더 이름' : '로어 이름'}
                <input
                  aria-label={folder ? '폴더 이름' : '로어 이름'}
                  value={loreText(entry.comment ?? entry.name)}
                  onChange={(e) =>
                    edit(
                      moduleLore
                        ? { comment: e.target.value }
                        : {
                            name: e.target.value,
                            ...(Object.hasOwn(entry, 'comment') ? { comment: e.target.value } : {}),
                          }
                    )
                  }
                />
              </label>
              {!folder && (
                <label>
                  {'포함 방식'}
                  <select
                    aria-label={'포함 방식'}
                    value={
                      entry.enabled === false
                        ? 'none'
                        : (moduleLore ? entry.alwaysActive : entry.constant)
                          ? 'always'
                          : 'conditional'
                    }
                    onChange={(e) =>
                      edit({
                        enabled: e.target.value !== 'none',
                        ...(e.target.value === 'none'
                          ? {}
                          : {
                              [moduleLore ? 'alwaysActive' : 'constant']:
                                e.target.value === 'always',
                            }),
                      })
                    }
                  >
                    <option value="none">{'미포함'}</option>
                    <option value="conditional">{'필요할 때 (관련성 판단)'}</option>
                    <option value="always">{'항상 포함'}</option>
                  </select>
                </label>
              )}
            </div>
            <label>
              {'폴더'}
              <select
                aria-label={'로어 폴더'}
                value={loreText(entry.folder)}
                onChange={(e) => {
                  const next = { ...entry };
                  if (e.target.value) next.folder = e.target.value;
                  else delete next.folder;
                  onChange(entries.map((item, i) => (i === index ? next : item)));
                }}
              >
                <option value="">{'미분류'}</option>
                {!!entry.folder &&
                  !folders.some(({ item }) => loreFolderKey(item) === entry.folder) && (
                    <option value={loreText(entry.folder)}>{'원본 폴더 (찾을 수 없음)'}</option>
                  )}
                {folders
                  .filter(({ i }) => canParent(i))
                  .map(({ item, i }) => (
                    <option key={i} value={loreFolderKey(item)}>
                      {loreTitle(item)}
                    </option>
                  ))}
              </select>
            </label>
            {folder ? (
              <div className="nl-folder-content">
                <button type="button" className="secondary" onClick={() => add(false)}>
                  <AddIcon size={16} />
                  {'이 폴더에 로어 추가'}
                </button>
                <div className="nl-folder-children">
                  {entries.map((child, i) =>
                    parents[i] === index ? (
                      <button type="button" key={i} onClick={() => select(i)}>
                        {isLoreFolder(child) && <FolderIcon size={16} />}
                        {loreTitle(child)}
                      </button>
                    ) : null
                  )}
                </div>
              </div>
            ) : (
              <>
                <label>
                  {'로어 본문'}
                  <CodeField
                    className="native-main-text"
                    name={codeFieldName('lore', index, 'content')}
                    aria-label={'로어 본문'}
                    value={loreText(entry.content)}
                    onChange={(content) => edit({ content })}
                  />
                </label>
                <details className="native-advanced nl-advanced" key={index}>
                  <summary>{'조건, 배치, 원문 설정'}</summary>
                  <label>
                    {'키워드'}
                    {moduleLore ? (
                      <input
                        aria-label={'로어 키워드'}
                        value={loreText(entry.key)}
                        onChange={(e) => edit({ key: e.target.value })}
                      />
                    ) : (
                      <DelimitedListInput
                        key={index}
                        aria-label={'로어 키워드'}
                        separator=","
                        value={entry.keys}
                        onChange={(keys) => edit({ keys })}
                      />
                    )}
                  </label>
                  <label className="check nl-switch">
                    {'보조 키워드 사용'}
                    <Switch
                      checked={entry.selective === true}
                      onChange={(e) =>
                        edit({
                          selective: e.target.checked,
                          ...(moduleLore && e.target.checked && typeof entry.secondkey !== 'string'
                            ? { secondkey: '' }
                            : {}),
                        })
                      }
                    />
                  </label>
                  {entry.selective === true && (
                    <label>
                      {'보조 키워드'}
                      {moduleLore ? (
                        <input
                          aria-label={'보조 키워드'}
                          value={loreText(entry.secondkey)}
                          onChange={(e) => edit({ secondkey: e.target.value })}
                        />
                      ) : (
                        <DelimitedListInput
                          key={index}
                          aria-label={'보조 키워드'}
                          separator=","
                          value={entry.secondary_keys}
                          onChange={(keys) => edit({ secondary_keys: keys })}
                        />
                      )}
                    </label>
                  )}
                  <label className="check nl-switch">
                    {'정규식 키워드'}
                    <Switch
                      checked={(moduleLore ? entry.useRegex : entry.use_regex) === true}
                      onChange={(e) =>
                        edit({ [moduleLore ? 'useRegex' : 'use_regex']: e.target.checked })
                      }
                    />
                  </label>
                  <label>
                    {'삽입 순서'}
                    <input
                      aria-label={'로어 삽입 순서'}
                      type="number"
                      value={Number(entry.insertorder ?? entry.insertion_order ?? 100)}
                      onChange={(e) =>
                        edit({
                          [moduleLore ? 'insertorder' : 'insertion_order']: Number(e.target.value),
                        })
                      }
                    />
                  </label>
                </details>
              </>
            )}
          </>
        ) : (
          <EmptyState
            align="start"
            className="native-empty"
            title={'아직 로어가 없어요.'}
            actions={
              <>
                <button type="button" onClick={() => add(false)}>
                  {'로어 추가'}
                </button>
                <button type="button" className="secondary" onClick={() => add(true)}>
                  {'폴더 추가'}
                </button>
              </>
            }
          />
        )}
      </div>
      <Dialog
        open={deleting !== null}
        title={deleting !== null && isLoreFolder(entries[deleting]) ? '폴더 삭제' : '로어 삭제'}
        role="alertdialog"
        className="delete-dialog"
        onClose={() => setDeleting(null)}
      >
        <p>
          {deleting !== null && isLoreFolder(entries[deleting])
            ? '폴더만 삭제하고 내부 로어는 상위 폴더로 옮겨요.'
            : '선택한 로어를 삭제할까요?'}
        </p>
        <div className="form-actions">
          <button type="button" className="secondary" onClick={() => setDeleting(null)}>
            <CloseIcon size={18} aria-hidden="true" />
            {'취소'}
          </button>
          <button
            type="button"
            className="delete-button"
            onClick={() => {
              if (deleting === null) return;
              onChange(
                isLoreFolder(entries[deleting])
                  ? removeLoreFolder(entries, deleting)
                  : entries.filter((_, i) => i !== deleting)
              );
              setSelected(Math.max(0, deleting - 1));
              setDeleting(null);
            }}
          >
            {deleting !== null && isLoreFolder(entries[deleting]) ? '폴더만 삭제' : '로어 삭제'}
          </button>
        </div>
      </Dialog>
    </div>
  );
}
