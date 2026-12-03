import { formatNumber } from '../../lib/format.js';
import { Fragment, useEffect, useRef, useState, type ReactNode } from 'react';
import { IconButton } from '../../ui/IconButton.js';
import { NativeDeleteDialog } from './NativeDeleteDialog.js';
import { AddIcon, UpIcon, DownIcon, DeleteIcon, DragHandleIcon } from '../../ui/ui-icons.js';
import { useStudioItem } from './EditorStudio.js';
import { EditorHelperItemAction } from '../helper/EditorHelperAction.js';
import { reorderIndex, useReorderableList } from '../../ui/useReorderableList.js';
import { EmptyState } from '../../ui/EmptyState.js';

export function NativeCollectionEditor({
  label,
  items,
  onAdd,
  onMove,
  onReorder,
  onRemove,
  isEmpty,
  actions,
  focus = null,
  children,
}: {
  focus?: { index: number; epoch: number } | null;
  label: string;
  items: { title: string; subtitle?: string }[];
  onAdd: () => void;
  onMove?: (index: number, delta: number) => void;
  onReorder?: (from: number, to: number) => void;
  onRemove?: (index: number) => void;
  isEmpty?: (index: number) => boolean;
  actions?: ReactNode;
  children: (index: number) => ReactNode;
}) {
  const [selected, setSelected] = useState(focus?.index ?? 0);
  const [query, setQuery] = useState('');
  const focused = useRef(focus?.epoch);
  useEffect(() => {
    if (!focus || focused.current === focus.epoch) return;
    focused.current = focus.epoch;
    setSelected(focus.index);
    setQuery('');
  }, [focus]);
  const [moveAnnouncement, setMoveAnnouncement] = useState<{
    title: string;
    position: number;
  } | null>(null);
  const [removing, setRemoving] = useState<number | null>(null);
  const [removals, setRemovals] = useState(0);
  const index = Math.min(selected, Math.max(0, items.length - 1));
  useStudioItem(items[index] ? index : null, items[index]?.title ?? '');
  const remove = (target: number) => {
    setRemoving(null);
    onRemove?.(target);
    setRemovals((count) => count + 1);
    setSelected(Math.max(0, target - 1));
  };
  const found = items
    .map((item, i) => ({ item, i }))
    .filter(({ item }) => item.title.toLocaleLowerCase().includes(query.toLocaleLowerCase()));
  const add = () => {
    onAdd();
    setSelected(items.length);
    setQuery('');
  };
  const reorder = useReorderableList<number>({
    enabled: !!onReorder && items.length > 1,
    parseId: Number,
    scrollContainerSelector: '.native-item-list',
    onStart: (from) => setSelected(from),
    onReorder: (from, targetIndex, position) => {
      if (!onReorder) return;
      const to = reorderIndex(from, targetIndex, position);
      if (from === to) return;
      onReorder(from, to);
      setSelected(to);
      setMoveAnnouncement({ title: items[from].title, position: to + 1 });
    },
    onStep: (from, offset) => {
      const to = from + offset;
      if (!onReorder || to < 0 || to >= items.length) return;
      onReorder(from, to);
      setSelected(to);
      setMoveAnnouncement({ title: items[from].title, position: to + 1 });
    },
  });
  return (
    <div className="native-editor-split">
      <aside className="native-item-list" aria-label={`${label} 목록`}>
        <input
          type="search"
          aria-label={`${label} 찾기`}
          placeholder={`${label} 찾기`}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        <div className="native-list-heading">
          <strong className="ui-meta-row">
            <span>{label}</span>
            <span>{formatNumber(items.length)}</span>
          </strong>
          <IconButton label={`${label} 추가`} icon={AddIcon} onClick={add} />
        </div>
        {found.map(({ item, i }) => (
          <button
            type="button"
            key={i}
            data-studio-item={i}
            aria-current={index === i ? 'true' : undefined}
            title={onReorder ? '끌어서 순서 변경' : undefined}
            onClick={() => setSelected(i)}
            {...(onReorder ? reorder.itemProps(i) : {})}
          >
            <strong>{item.title}</strong>
            {item.subtitle && <small>{item.subtitle}</small>}
            {onReorder && (
              <span
                className="reorder-handle native-row-drag-handle"
                aria-hidden="true"
                {...reorder.handleProps(i)}
              >
                <DragHandleIcon size={16} />
              </span>
            )}
          </button>
        ))}
        {!!items.length && !!query && !found.length && (
          <EmptyState
            align="start"
            role="status"
            title={'검색 결과가 없어요.'}
            actions={
              <button type="button" className="secondary" onClick={() => setQuery('')}>
                {'검색 지우기'}
              </button>
            }
          />
        )}
        <p className="sr-only" role="status" aria-live="polite">
          {moveAnnouncement &&
            `${moveAnnouncement?.['title'] ?? ''} 항목을 ${formatNumber(Number(moveAnnouncement?.['position'] ?? ''))}번째로 이동했어요.`}
        </p>
      </aside>
      <div className="native-item-detail">
        {items.length > 0 && (
          <div className="native-mobile-picker">
            <select
              aria-label={`현재 ${label}`}
              value={index}
              onChange={(e) => setSelected(Number(e.target.value))}
            >
              {items.map((item, i) => (
                <option key={i} value={i}>
                  {item.title}
                </option>
              ))}
            </select>
            <IconButton label={`${label} 추가`} icon={AddIcon} onClick={add} />
          </div>
        )}
        {items[index] ? (
          <>
            <div className="native-detail-heading">
              <h3>{items[index].title}</h3>
              {actions}
              <EditorHelperItemAction index={index} label={items[index].title} />
              {onMove && items.length > 1 && (
                <>
                  <IconButton
                    label={`${label} 위로`}
                    icon={UpIcon}
                    disabled={index === 0}
                    onClick={() => {
                      onMove(index, -1);
                      setSelected(index - 1);
                    }}
                  />
                  <IconButton
                    label={`${label} 아래로`}
                    icon={DownIcon}
                    disabled={index === items.length - 1}
                    onClick={() => {
                      onMove(index, 1);
                      setSelected(index + 1);
                    }}
                  />
                </>
              )}
              {onRemove && (
                <IconButton
                  label={`선택한 ${label} 삭제`}
                  icon={DeleteIcon}
                  onClick={() => (isEmpty?.(index) ? remove(index) : setRemoving(index))}
                />
              )}
            </div>
            <Fragment key={removals}>{children(index)}</Fragment>
          </>
        ) : (
          <EmptyState
            align="start"
            className="native-empty"
            title={`아직 ${label} 항목이 없어요.`}
            actions={
              <button type="button" onClick={add}>
                {`${label} 추가`}
              </button>
            }
          />
        )}
      </div>
      <NativeDeleteDialog
        target={removing === null ? null : (items[removing]?.title ?? '')}
        action={`${label} 삭제`}
        onCancel={() => setRemoving(null)}
        onConfirm={() => {
          if (removing !== null) remove(removing);
        }}
      />
    </div>
  );
}
