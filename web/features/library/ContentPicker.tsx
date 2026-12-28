import { formatNumber } from '../../lib/format.js';
import { isImeCompositionEvent } from '../../lib/keyboard-submit.js';
import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import { CheckIcon, DropdownIcon, SearchIcon } from '../../ui/ui-icons.js';
import type { ContentRole } from '../../../core/risu-content.js';
import { libraryCategory, libraryFolderOf } from '../../../core/library-organization.js';
import { canUseContentAs, type ContentListItem, type Library } from '../../../core/product.js';
import { Badge, type BadgeTone } from '../../ui/Badge.js';
import { ContentIdentity, contentFolderName, descriptionPreview } from './ContentIdentity.js';
import { ContentAvatar } from './ContentAvatar.js';
import { Dialog } from '../../ui/Dialog.js';
import { movePickerChoiceFocus } from '../../ui/picker-keyboard.js';
import './content-picker.css';
import { SegmentedControl } from '../../ui/SegmentedControl.js';
import { EmptyState } from '../../ui/EmptyState.js';

const roleTitleKeys: Record<ContentRole, string> = {
  bot: '봇',
  persona: '페르소나',
  module: '모듈',
};
const reference = (content: ContentListItem) => `${content.id}@${content.revision}`;

export type ContentPickerDialogBadge = {
  label: string;
  tone?: BadgeTone;
};

export type ContentPickerDialogItem = {
  key: string;
  content: ContentListItem | null;
  title: string;
  description?: string;
  category?: ContentRole;
  folderId?: string | null;
  active?: boolean;
  disabled?: boolean;
  required?: boolean;
  alwaysIncludeInRole?: boolean;
  badges?: readonly ContentPickerDialogBadge[];
};

export function ContentPickerDialog({
  open,
  scopeKey = '',
  title,
  library,
  role,
  items,
  onChoose,
  onClose,
  searchLabel = `${title} 검색`,
  folderLabel = `${title} 폴더`,
  disabled = false,
  loading = false,
  allowNone = false,
  noneLabel = '없음',
  noneSelected = false,
  onSelectNone,
  pinnedItem = null,
  beforeFilters = null,
  status = null,
  footer = null,
}: {
  open: boolean;
  scopeKey?: string;
  title: string;
  library: Library;
  role: ContentRole;
  items: readonly ContentPickerDialogItem[];
  onChoose: (item: ContentPickerDialogItem) => void;
  onClose: () => void;
  searchLabel?: string;
  folderLabel?: string;
  disabled?: boolean;
  loading?: boolean;
  allowNone?: boolean;
  noneLabel?: string;
  noneSelected?: boolean;
  onSelectNone?: () => void;
  pinnedItem?: ContentPickerDialogItem | null;
  beforeFilters?: ReactNode;
  status?: ReactNode;
  footer?: ReactNode;
}) {
  const [query, setQuery] = useState('');
  const [all, setAll] = useState(false);
  const [folder, setFolder] = useState('all');
  const [page, setPage] = useState({ key: '', count: 50 });
  const searchInputId = useId();
  const folderSelectId = useId();
  const list = useRef<HTMLDivElement>(null);

  // biome-ignore lint/correctness/useExhaustiveDependencies: Opening the picker or switching scopes starts a fresh filter state.
  useEffect(() => {
    setQuery('');
    setAll(false);
    setFolder('all');
    setPage({ key: '', count: 50 });
  }, [open, scopeKey]);

  const folders = useMemo(
    () =>
      (library.organization?.folders ?? [])
        .filter((item) => item.category !== 'prompts' && (all || item.category === role))
        .toSorted((a, b) => a.sortPosition - b.sortPosition || a.title.localeCompare(b.title)),
    [all, library.organization?.folders, role]
  );
  const activeFolder =
    folder === 'all' || folder === 'none' || folders.some((item) => item.id === folder)
      ? folder
      : 'all';
  const needle = query.trim().toLocaleLowerCase();

  const candidates = useMemo(
    () =>
      items.filter((item) => {
        const category =
          item.category ?? (item.content ? libraryCategory(library, item.content) : role);
        if (!all && !item.alwaysIncludeInRole && category !== role) return false;
        const folderId =
          item.folderId !== undefined
            ? item.folderId
            : item.content
              ? libraryFolderOf(library, { kind: 'content', id: item.content.id })
              : null;
        if (
          activeFolder === 'none'
            ? folderId !== null
            : activeFolder !== 'all' && folderId !== activeFolder
        )
          return false;
        if (!needle) return true;
        return `${item.title} ${item.description ?? ''}`.toLocaleLowerCase().includes(needle);
      }),
    [activeFolder, all, items, library, needle, role]
  );

  const pageKey = `${role}:${all}:${activeFolder}:${needle}`;
  const visibleCount = page.key === pageKey ? page.count : 50;
  const visible = candidates.slice(0, visibleCount);
  const showPinnedOutside =
    Boolean(pinnedItem) && !visible.some((item) => item.key === pinnedItem?.key);
  const emptyTitle = needle
    ? '검색 조건에 맞는 자료가 없어요.'
    : activeFolder !== 'all'
      ? '이 폴더에 연결할 자료가 없어요.'
      : `연결할 ${roleTitleKeys[role]} 자료가 없어요.`;

  const renderChoice = (item: ContentPickerDialogItem, pinned = false) => {
    const category =
      item.category ?? (item.content ? libraryCategory(library, item.content) : role);
    const showCategoryMeta = all || category !== role;
    const desc = item.description ? descriptionPreview(item.description) : '';
    const active = Boolean(item.active);
    return (
      <button
        key={item.key}
        type="button"
        className={`secondary content-picker-choice${item.required ? ' is-required' : ''}`}
        data-content-choice
        aria-pressed={active}
        disabled={disabled || item.disabled}
        onClick={() => {
          if (disabled || item.disabled) return;
          onChoose(item);
        }}
      >
        <ContentAvatar content={item.content} title={item.title} />
        <span className="content-picker-copy">
          <span className="content-picker-title">
            <strong title={item.title}>{item.title}</strong>
            {item.badges?.map((badge) => (
              <Badge key={badge.label} tone={badge.tone ?? 'outline'}>
                {badge.label}
              </Badge>
            ))}
            {(showCategoryMeta || pinned) && (
              <small className="content-picker-meta ui-meta-row">
                {showCategoryMeta && <span>{roleTitleKeys[category]}</span>}
                {pinned && <span>{'현재 선택'}</span>}
              </small>
            )}
          </span>
          {item.content?.kind === 'bot' && (
            <ContentIdentity
              content={item.content}
              folder={contentFolderName(library, item.content)}
            />
          )}
          {desc &&
            (item.content?.kind !== 'bot' ||
              (needle && !item.title.toLocaleLowerCase().includes(needle))) && (
              <small>{desc}</small>
            )}
        </span>
        {active ? <CheckIcon size={18} aria-hidden="true" /> : null}
      </button>
    );
  };

  return (
    <Dialog
      open={open}
      scopeKey={scopeKey}
      title={title}
      onClose={onClose}
      sheet
      className="content-picker-dialog"
    >
      {beforeFilters}
      <div className="content-picker-filters">
        <SegmentedControl
          label={'자료 분류 범위'}
          className="content-picker-scope"
          value={all ? 'all' : 'role'}
          options={[
            { value: 'role', label: roleTitleKeys[role] },
            { value: 'all', label: '모든 자료' },
          ]}
          onChange={(scope) => {
            setAll(scope === 'all');
            setFolder('all');
          }}
        />
        <div className="content-picker-search">
          <label htmlFor={searchInputId} className="sr-only">
            {searchLabel}
          </label>
          <span className="content-picker-search-field">
            <SearchIcon size={18} aria-hidden="true" />
            <input
              id={searchInputId}
              type="search"
              placeholder={'이름 또는 설명으로 검색'}
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={(event) => {
                if (isImeCompositionEvent(event)) return;
                if (event.key === 'Enter') {
                  event.preventDefault();
                  event.stopPropagation();
                  list.current
                    ?.querySelector<HTMLButtonElement>('[data-content-choice]:not(:disabled)')
                    ?.focus();
                  return;
                }
                movePickerChoiceFocus(event, list.current, '[data-content-choice]');
              }}
            />
          </span>
        </div>
        <div className="content-picker-folder">
          <label htmlFor={folderSelectId} className="sr-only">
            {folderLabel}
          </label>
          <select
            id={folderSelectId}
            value={activeFolder}
            onChange={(event) => setFolder(event.target.value)}
          >
            <option value="all">{'전체 폴더'}</option>
            <option value="none">{'미분류'}</option>
            {folders.map((item) => (
              <option key={item.id} value={item.id}>
                {all
                  ? `${roleTitleKeys[item.category as ContentRole]} / ${item.title}`
                  : item.title}
              </option>
            ))}
          </select>
        </div>
      </div>
      {candidates.length > 0 &&
        (!!needle || activeFolder !== 'all' || candidates.length > visibleCount) && (
          <p className="muted content-picker-count" role="status">
            {`자료 ${formatNumber(Number(candidates.length))}개`}
          </p>
        )}
      <div
        className="content-picker-results"
        ref={list}
        onKeyDown={(event) => movePickerChoiceFocus(event, list.current, '[data-content-choice]')}
      >
        {allowNone && (
          <button
            type="button"
            className="secondary content-picker-choice"
            data-content-choice
            aria-pressed={noneSelected}
            disabled={disabled}
            onClick={() => {
              if (disabled) return;
              onSelectNone?.();
            }}
          >
            <span className="content-picker-copy">{noneLabel}</span>
            {noneSelected && <CheckIcon size={18} aria-hidden="true" />}
          </button>
        )}
        {showPinnedOutside && pinnedItem && renderChoice(pinnedItem, true)}
        {visible.map((item) => renderChoice(item))}
        {!candidates.length && !loading && (
          <EmptyState
            title={emptyTitle}
            actions={
              needle && (
                <button type="button" className="secondary" onClick={() => setQuery('')}>
                  {'검색 지우기'}
                </button>
              )
            }
          />
        )}
      </div>
      {candidates.length > visibleCount && (
        <button
          type="button"
          className="secondary content-picker-more"
          onClick={() => setPage({ key: pageKey, count: visibleCount + 50 })}
        >
          {`자료 더 보기 (${formatNumber(Number(Math.min(visibleCount, candidates.length)))} / ${formatNumber(Number(candidates.length))})`}
        </button>
      )}
      {status && (
        <p className="content-picker-status" role="status">
          {status}
        </p>
      )}
      {footer && <div className="content-picker-actions">{footer}</div>}
    </Dialog>
  );
}

export function ContentPicker({
  library,
  value,
  onChange,
  role,
  label,
  describedBy,
  disabled = false,
  allowNone = false,
  noneLabel = '없음',
  selectedContent,
  excludeIds = [],
}: {
  library: Library;
  value: string;
  onChange: (reference: string) => void;
  role: ContentRole;
  label: string;
  describedBy?: string;
  disabled?: boolean;
  allowNone?: boolean;
  noneLabel?: string;
  selectedContent?: ContentListItem | null;
  excludeIds?: string[];
}) {
  const [open, setOpen] = useState(false);
  const id = useId();
  const current =
    selectedContent && reference(selectedContent) === value
      ? selectedContent
      : library.contents.find((content) => reference(content) === value);

  const items = useMemo<ContentPickerDialogItem[]>(
    () =>
      library.contents
        .filter((content) => canUseContentAs(content, role) && !excludeIds.includes(content.id))
        .map((content) => {
          const ref = reference(content);
          const resolved = ref === value && current ? current : content;
          return {
            key: ref,
            content: resolved,
            title: resolved.title,
            description: resolved.description,
            active: ref === value,
          };
        }),
    [current, excludeIds, library.contents, role, value]
  );

  const pinnedItem = useMemo<ContentPickerDialogItem | null>(
    () =>
      current && canUseContentAs(current, role)
        ? {
            key: reference(current),
            content: current,
            title: current.title,
            description: current.description,
            active: true,
          }
        : null,
    [current, role]
  );

  const choose = (next: string) => {
    if (disabled) return;
    onChange(next);
    setOpen(false);
  };

  return (
    <div className="content-picker">
      <span id={`${id}-label`} className="content-picker-label">
        {label}
      </span>
      <button
        type="button"
        className="secondary content-picker-trigger"
        aria-label={label}
        aria-describedby={current ? [id, describedBy].filter(Boolean).join(' ') : describedBy}
        aria-haspopup="dialog"
        aria-expanded={open}
        disabled={disabled}
        onClick={() => setOpen(true)}
      >
        {current && <ContentAvatar content={current} />}
        <span className="content-picker-copy" id={id}>
          <span className="content-picker-current" title={current?.title}>
            {current?.title ??
              (value ? '선택한 자료 확인 필요' : allowNone ? noneLabel : '자료 선택')}
          </span>
          {current?.kind === 'bot' && (
            <ContentIdentity content={current} folder={contentFolderName(library, current)} />
          )}
        </span>
        <DropdownIcon size={16} />
      </button>
      <ContentPickerDialog
        open={open}
        title={label}
        library={library}
        role={role}
        items={items}
        disabled={disabled}
        allowNone={allowNone}
        noneLabel={noneLabel}
        noneSelected={!value}
        pinnedItem={pinnedItem}
        onSelectNone={() => choose('')}
        onChoose={(item) => choose(item.key)}
        onClose={() => setOpen(false)}
      />
    </div>
  );
}
