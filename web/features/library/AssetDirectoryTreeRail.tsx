import { useEffect, useId, useRef, type KeyboardEvent } from 'react';
import type { AssetDirectoryTree, AssetTreeNode } from '../../../core/asset-tree.js';
import { formatNumber } from '../../lib/format.js';
import { isImeCompositionEvent } from '../../lib/keyboard-submit.js';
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
  const listRef = useRef<HTMLDivElement>(null);
  const needle = treeFilter.trim().toLocaleLowerCase();
  const showQuickFilter = tree.root.children.length >= 8;

  useEffect(() => {
    const items = listRef.current?.querySelectorAll<HTMLElement>('[role="treeitem"]');
    if (!items) return;
    for (const item of items) {
      if (item.dataset.folderId === folderId) {
        item.scrollIntoView({ block: 'nearest' });
        break;
      }
    }
  }, [folderId]);

  function onTreeKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    const items = Array.from(
      event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="treeitem"]')
    );
    const active = document.activeElement as HTMLButtonElement | null;
    const index = active ? items.indexOf(active) : -1;
    if (index < 0) return;

    if (event.key === 'ArrowDown' && index < items.length - 1) {
      event.preventDefault();
      items[index + 1]?.focus();
      return;
    }
    if (event.key === 'ArrowUp' && index > 0) {
      event.preventDefault();
      items[index - 1]?.focus();
      return;
    }
    const id = active?.dataset.folderId;
    if (!id || id === OTHER_FOLDER_ID) return;
    const hasChildren = active.getAttribute('aria-expanded') !== null;
    if (!hasChildren) return;
    if (event.key === 'ArrowRight' && !expanded.has(id)) {
      event.preventDefault();
      onToggleFolder(id);
    } else if (event.key === 'ArrowLeft' && expanded.has(id)) {
      event.preventDefault();
      onToggleFolder(id);
    }
  }

  function renderNode(node: AssetTreeNode) {
    if (!nodeMatchesFilter(node, needle)) return null;
    const hasChildren = node.children.length > 0;
    const isExpanded = Boolean(needle) || expanded.has(node.id);
    const isSelected = folderId === node.id;

    return (
      <div key={node.id} className="native-tree-branch">
        <div className={`native-tree-row${isSelected ? ' is-selected' : ''}`}>
          {hasChildren ? (
            <button
              type="button"
              className="native-tree-toggle"
              aria-label={`${node.label} 하위 폴더 ${isExpanded ? '접기' : '펼치기'}`}
              onClick={() => onToggleFolder(node.id)}
            >
              <ExpandIcon
                size={14}
                className="native-tree-chevron"
                data-open={isExpanded || undefined}
                aria-hidden="true"
              />
            </button>
          ) : (
            <span className="native-tree-spacer" aria-hidden="true" />
          )}
          <button
            type="button"
            role="treeitem"
            data-folder-id={node.id}
            aria-selected={isSelected}
            aria-expanded={hasChildren ? isExpanded : undefined}
            className="native-tree-select"
            onClick={() => onSelectFolder(node.id)}
          >
            <FolderIcon size={14} className="native-tree-icon" aria-hidden="true" />
            <span className="native-tree-label">{node.label}</span>
            <span className="native-tree-count">{formatNumber(node.totalCount)}</span>
          </button>
        </div>
        {hasChildren && isExpanded && (
          <div role="group" className="native-tree-children">
            {node.children.map((child) => renderNode(child))}
          </div>
        )}
      </div>
    );
  }

  const showOther =
    tree.ungroupedCount > 0 && (!needle || '기타 단독 에셋'.toLocaleLowerCase().includes(needle));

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
              if (event.key === 'Enter' && !isImeCompositionEvent(event)) event.preventDefault();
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
          <div className={`native-tree-row${folderId === '' ? ' is-selected' : ''}`}>
            <span className="native-tree-spacer" aria-hidden="true" />
            <button
              type="button"
              role="treeitem"
              data-folder-id=""
              aria-selected={folderId === ''}
              className="native-tree-select"
              onClick={() => onSelectFolder('')}
            >
              <ImagesIcon size={14} className="native-tree-icon" aria-hidden="true" />
              <span className="native-tree-label">{'전체 에셋'}</span>
              <span className="native-tree-count">{formatNumber(totalImages)}</span>
            </button>
          </div>
        )}
        {tree.root.children.map((child) => renderNode(child))}
        {showOther && (
          <div className="native-tree-other-group">
            <div className={`native-tree-row${folderId === OTHER_FOLDER_ID ? ' is-selected' : ''}`}>
              <span className="native-tree-spacer" aria-hidden="true" />
              <button
                type="button"
                role="treeitem"
                data-folder-id={OTHER_FOLDER_ID}
                aria-selected={folderId === OTHER_FOLDER_ID}
                className="native-tree-select"
                onClick={() => onSelectFolder(OTHER_FOLDER_ID)}
              >
                <ImagesIcon size={14} className="native-tree-icon" aria-hidden="true" />
                <span className="native-tree-label">{'기타 단독 에셋'}</span>
                <span className="native-tree-count">{formatNumber(tree.ungroupedCount)}</span>
              </button>
            </div>
          </div>
        )}
      </div>
      {showFooter && tree.compression.savedPercent > 0 && (
        <div className="native-tree-footer" aria-label={'프롬프트 목록 압축 요약'}>
          <span>{'프롬프트 압축'}</span>
          <strong>
            {`-${formatNumber(tree.compression.savedPercent)}% (약 ${formatNumber(estimatedCompressedTokens)}토큰)`}
          </strong>
        </div>
      )}
    </div>
  );
}
