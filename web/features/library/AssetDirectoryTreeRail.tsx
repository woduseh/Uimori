import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import type { AssetDirectoryTree, AssetTreeNode } from '../../../core/asset-tree.js';
import { formatNumber } from '../../lib/format.js';
import { ExpandIcon, FolderIcon, ImagesIcon, SearchIcon } from '../../ui/ui-icons.js';

export const OTHER_FOLDER_ID = '__other__';

type Props = {
  tree: AssetDirectoryTree;
  totalImages: number;
  folderId: string;
  expanded: ReadonlySet<string>;
  treeFilter: string;
  estimatedCompressedTokens: number;
  onTreeFilterChange: (value: string) => void;
  onSelectFolder: (folderId: string) => void;
  onToggleFolder: (folderId: string) => void;
  showFooter?: boolean;
};

function nodeMatchesFilter(node: AssetTreeNode, needle: string): boolean {
  if (!needle) return true;
  if (node.id.toLocaleLowerCase().includes(needle)) return true;
  return node.children.some((child) => nodeMatchesFilter(child, needle));
}

export function AssetDirectoryTreeRail({
  tree,
  totalImages,
  folderId,
  expanded,
  treeFilter,
  estimatedCompressedTokens,
  onTreeFilterChange,
  onSelectFolder,
  onToggleFolder,
  showFooter = true,
}: Props) {
  const filterId = useId();
  const treeId = useId();
  const listRef = useRef<HTMLDivElement>(null);
  const [focusedId, setFocusedId] = useState<string | null>(null);
  const needle = treeFilter.trim().toLocaleLowerCase();
  const showQuickFilter = tree.root.children.length >= 8;
  const showOther =
    tree.ungroupedCount > 0 && (!needle || '기타 단독 에셋'.toLocaleLowerCase().includes(needle));

  const visibleRootChildren = useMemo(
    () => tree.root.children.filter((child) => nodeMatchesFilter(child, needle)),
    [tree.root.children, needle]
  );

  const visibleIds = useMemo(() => {
    const ids: string[] = [];
    if (!needle) ids.push('');
    const walk = (nodes: readonly AssetTreeNode[]) => {
      for (const node of nodes) {
        if (!nodeMatchesFilter(node, needle)) continue;
        ids.push(node.id);
        const visibleChildren = node.children.filter((child) => nodeMatchesFilter(child, needle));
        if (visibleChildren.length > 0 && (Boolean(needle) || expanded.has(node.id))) {
          walk(visibleChildren);
        }
      }
    };
    walk(visibleRootChildren);
    if (showOther) ids.push(OTHER_FOLDER_ID);
    return ids;
  }, [expanded, needle, showOther, visibleRootChildren]);

  const visibleIndexById = useMemo(() => {
    const map = new Map<string, number>();
    for (let index = 0; index < visibleIds.length; index++) {
      map.set(visibleIds[index]!, index);
    }
    return map;
  }, [visibleIds]);

  const activeTabId =
    focusedId !== null && visibleIndexById.has(focusedId)
      ? focusedId
      : visibleIndexById.has(folderId)
        ? folderId
        : (visibleIds[0] ?? null);

  useEffect(() => {
    const items = listRef.current?.querySelectorAll<HTMLElement>('[role="treeitem"]');
    if (!items) return;
    for (const item of items) {
      if (item.dataset.folderId === folderId) {
        (item.querySelector<HTMLElement>(':scope > .native-tree-row') ?? item).scrollIntoView({
          block: 'nearest',
        });
        break;
      }
    }
  }, [folderId]);

  function focusTreeItem(target: HTMLElement | null | undefined) {
    if (!target) return;
    const targetId = target.dataset.folderId ?? '';
    setFocusedId(targetId);
    target.focus();
  }

  function onTreeKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    const items = Array.from(
      event.currentTarget.querySelectorAll<HTMLElement>('[role="treeitem"]')
    );
    const active = document.activeElement as HTMLElement | null;
    const index = active ? items.indexOf(active) : -1;
    if (index < 0 || !active) return;

    if (event.key === 'ArrowDown') {
      if (index < items.length - 1) {
        event.preventDefault();
        focusTreeItem(items[index + 1]);
      }
      return;
    }
    if (event.key === 'ArrowUp') {
      if (index > 0) {
        event.preventDefault();
        focusTreeItem(items[index - 1]);
      }
      return;
    }
    if (event.key === 'Home') {
      event.preventDefault();
      focusTreeItem(items[0]);
      return;
    }
    if (event.key === 'End') {
      event.preventDefault();
      focusTreeItem(items[items.length - 1]);
      return;
    }

    const id = active.dataset.folderId ?? '';
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      setFocusedId(id);
      onSelectFolder(id);
      return;
    }

    const hasChildren = active.getAttribute('aria-expanded') !== null;
    const isEffectiveExpanded =
      hasChildren && Boolean(id) && id !== OTHER_FOLDER_ID && (Boolean(needle) || expanded.has(id));

    if (event.key === 'ArrowRight') {
      if (!hasChildren || !id || id === OTHER_FOLDER_ID) return;
      if (!isEffectiveExpanded) {
        event.preventDefault();
        onToggleFolder(id);
      } else {
        const firstChild = active.querySelector<HTMLElement>(
          ':scope > [role="group"] > [role="treeitem"]'
        );
        if (firstChild) {
          event.preventDefault();
          focusTreeItem(firstChild);
        }
      }
      return;
    }

    if (event.key === 'ArrowLeft') {
      if (hasChildren && isEffectiveExpanded && !needle && id && id !== OTHER_FOLDER_ID) {
        event.preventDefault();
        onToggleFolder(id);
        return;
      }
      const parentItem = active.parentElement?.closest<HTMLElement>('[role="treeitem"]');
      if (parentItem) {
        event.preventDefault();
        focusTreeItem(parentItem);
      }
    }
  }

  function labelIdFor(id: string): string {
    return `${treeId}-item-${visibleIndexById.get(id) ?? 0}`;
  }

  function renderNode(node: AssetTreeNode, level: number, setSize: number, posInSet: number) {
    if (!nodeMatchesFilter(node, needle)) return null;
    const visibleChildren = node.children.filter((child) => nodeMatchesFilter(child, needle));
    const hasChildren = visibleChildren.length > 0;
    const isExpanded = Boolean(needle) || expanded.has(node.id);
    const isSelected = folderId === node.id;
    const labelId = labelIdFor(node.id);

    return (
      <div
        key={node.id}
        role="treeitem"
        tabIndex={activeTabId === node.id ? 0 : -1}
        data-folder-id={node.id}
        aria-level={level}
        aria-setsize={setSize}
        aria-posinset={posInSet}
        aria-labelledby={labelId}
        aria-selected={isSelected}
        aria-expanded={hasChildren ? isExpanded : undefined}
        className="native-tree-branch"
        onFocus={(event) => {
          if (event.target === event.currentTarget) setFocusedId(node.id);
        }}
      >
        {/* biome-ignore lint/a11y/useKeyWithClickEvents: Keyboard activation is handled on the owning role="tree" container via roving treeitem focus. */}
        <div
          className={`native-tree-row${isSelected ? ' is-selected' : ''}`}
          onClick={(event) => {
            event.stopPropagation();
            focusTreeItem(event.currentTarget.closest<HTMLElement>('[role="treeitem"]'));
            onSelectFolder(node.id);
          }}
        >
          {hasChildren ? (
            <span
              className="native-tree-toggle"
              aria-hidden="true"
              onClick={(event) => {
                event.stopPropagation();
                focusTreeItem(event.currentTarget.closest<HTMLElement>('[role="treeitem"]'));
                onToggleFolder(node.id);
              }}
            >
              <ExpandIcon
                size={14}
                className="native-tree-chevron"
                data-open={isExpanded || undefined}
                aria-hidden="true"
              />
            </span>
          ) : (
            <span className="native-tree-spacer" aria-hidden="true" />
          )}
          <span id={labelId} className="native-tree-select">
            <FolderIcon size={14} className="native-tree-icon" aria-hidden="true" />
            <span className="native-tree-label">{node.label}</span>
            <span className="native-tree-count">{formatNumber(node.totalCount)}</span>
          </span>
        </div>
        {hasChildren && isExpanded && (
          <div role="group" className="native-tree-children">
            {visibleChildren.map((child, childIndex) =>
              renderNode(child, level + 1, visibleChildren.length, childIndex + 1)
            )}
          </div>
        )}
      </div>
    );
  }

  const rootOffset = !needle ? 1 : 0;
  const rootSetSize = rootOffset + visibleRootChildren.length + (showOther ? 1 : 0);

  return (
    <div className="native-tree-rail-inner">
      {showQuickFilter && (
        <div className="native-tree-filter">
          <label htmlFor={filterId} className="sr-only">
            {'폴더 빠른 찾기'}
          </label>
          <SearchIcon size={14} aria-hidden="true" />
          <input
            id={filterId}
            type="search"
            value={treeFilter}
            placeholder={'폴더 빠른 찾기'}
            onChange={(event) => onTreeFilterChange(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') event.preventDefault();
            }}
          />
        </div>
      )}
      <div
        ref={listRef}
        className="native-tree-list"
        role="tree"
        aria-label={'에셋 폴더 트리'}
        onKeyDown={onTreeKeyDown}
      >
        {!needle && (
          <div
            role="treeitem"
            tabIndex={activeTabId === '' ? 0 : -1}
            data-folder-id=""
            aria-level={1}
            aria-setsize={rootSetSize}
            aria-posinset={1}
            aria-labelledby={labelIdFor('')}
            aria-selected={folderId === ''}
            className="native-tree-branch"
            onFocus={(event) => {
              if (event.target === event.currentTarget) setFocusedId('');
            }}
          >
            {/* biome-ignore lint/a11y/useKeyWithClickEvents: Keyboard activation is handled on the owning role="tree" container via roving treeitem focus. */}
            <div
              className={`native-tree-row${folderId === '' ? ' is-selected' : ''}`}
              onClick={(event) => {
                event.stopPropagation();
                focusTreeItem(event.currentTarget.closest<HTMLElement>('[role="treeitem"]'));
                onSelectFolder('');
              }}
            >
              <span className="native-tree-spacer" aria-hidden="true" />
              <span id={labelIdFor('')} className="native-tree-select">
                <ImagesIcon size={14} className="native-tree-icon" aria-hidden="true" />
                <span className="native-tree-label">{'전체 에셋'}</span>
                <span className="native-tree-count">{formatNumber(totalImages)}</span>
              </span>
            </div>
          </div>
        )}
        {visibleRootChildren.map((child, index) =>
          renderNode(child, 1, rootSetSize, rootOffset + index + 1)
        )}
        {showOther && (
          <div
            role="treeitem"
            tabIndex={activeTabId === OTHER_FOLDER_ID ? 0 : -1}
            data-folder-id={OTHER_FOLDER_ID}
            aria-level={1}
            aria-setsize={rootSetSize}
            aria-posinset={rootOffset + visibleRootChildren.length + 1}
            aria-labelledby={labelIdFor(OTHER_FOLDER_ID)}
            aria-selected={folderId === OTHER_FOLDER_ID}
            className="native-tree-branch native-tree-other-group"
            onFocus={(event) => {
              if (event.target === event.currentTarget) setFocusedId(OTHER_FOLDER_ID);
            }}
          >
            {/* biome-ignore lint/a11y/useKeyWithClickEvents: Keyboard activation is handled on the owning role="tree" container via roving treeitem focus. */}
            <div
              className={`native-tree-row${folderId === OTHER_FOLDER_ID ? ' is-selected' : ''}`}
              onClick={(event) => {
                event.stopPropagation();
                focusTreeItem(event.currentTarget.closest<HTMLElement>('[role="treeitem"]'));
                onSelectFolder(OTHER_FOLDER_ID);
              }}
            >
              <span className="native-tree-spacer" aria-hidden="true" />
              <span id={labelIdFor(OTHER_FOLDER_ID)} className="native-tree-select">
                <ImagesIcon size={14} className="native-tree-icon" aria-hidden="true" />
                <span className="native-tree-label">{'기타 단독 에셋'}</span>
                <span className="native-tree-count">{formatNumber(tree.ungroupedCount)}</span>
              </span>
            </div>
          </div>
        )}
      </div>
      {showFooter && tree.compression.savedPercent > 0 && (
        <div className="native-tree-footer" role="note" aria-label={'프롬프트 목록 압축 요약'}>
          <span>{'프롬프트 압축'}</span>
          <strong>
            {`-${formatNumber(tree.compression.savedPercent)}% (약 ${formatNumber(estimatedCompressedTokens)}토큰)`}
          </strong>
        </div>
      )}
    </div>
  );
}
