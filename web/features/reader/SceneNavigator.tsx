import { formatNumber } from '../../lib/format.js';
import { themeBodyScroll, THEME_BODY_SCROLL_SELECTOR } from '../settings/theme-body-scroll.js';
import { BookmarkList } from './Bookmarks.js';
import { SceneProgress } from './SceneProgress.js';
import type { ReaderTarget } from '../../../core/reader-target.js';
import { ManuscriptSearchPanel } from '../workspace/deferred-panels.js';
import {
  Fragment,
  memo,
  useEffect,
  useEffectEvent,
  useId,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from 'react';
import { DownIcon, ListIcon, EditIcon } from '../../ui/ui-icons.js';
import type { ReaderDetail, ReaderNavigationItem } from '../../../core/types.js';
import { Dialog } from '../../ui/Dialog.js';
import { IconButton } from '../../ui/IconButton.js';
import { SceneTitleEditor } from './SceneTitleEditor.js';
import './scene-navigator.css';
import { SegmentedControl } from '../../ui/SegmentedControl.js';

export const SceneNavigator = memo(function SceneNavigator({
  detail,
  reader,
  target,
  onSelect,
  onTarget,
  onLatest,
  compact = false,
  progressEnabled,
  onLatestVisibilityChange,
  listOpen,
  onListOpenChange,
  onCurrentLabel,
  compactListOpener,
}: {
  detail: ReaderDetail;
  reader: RefObject<HTMLDivElement | null>;
  target: string;
  onSelect: (id: string) => void;
  onTarget?: (target: ReaderTarget) => void;
  onLatest: () => void;
  compact?: boolean;
  progressEnabled: boolean;
  onLatestVisibilityChange?: (visible: boolean) => void;
  listOpen: boolean;
  onListOpenChange: (open: boolean) => void;
  onCurrentLabel?: (label: string) => void;
  compactListOpener?: RefObject<HTMLButtonElement | null>;
}) {
  const entries = detail.reader.navigation;
  const [current, setCurrent] = useState(target || detail.reader.order[0] || '');
  const [awayFromBottom, setAwayFromBottom] = useState(false);
  const [bookmarksOpen, setBookmarksOpen] = useState(false);
  const [editingTitle, setEditingTitle] = useState<ReaderNavigationItem | null>(null);
  const open = listOpen;
  const setOpen = onListOpenChange;
  const [query, setQuery] = useState('');
  const [searchTarget, setSearchTarget] = useState<'scenes' | 'manuscript'>('scenes');
  const [composing, setComposing] = useState(false);
  const searchFormId = useId();
  const [offset, setOffset] = useState(0);
  const [stageHeight, setStageHeight] = useState(0);
  const [hoveredMarkId, setHoveredMarkId] = useState<string | null>(null);
  const [dismissedMarkId, setDismissedMarkId] = useState<string | null>(null);
  const list = useRef<HTMLOListElement>(null);

  useEffect(() => {
    if (!hoveredMarkId || dismissedMarkId === hoveredMarkId) return;
    const onWindowKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      if (document.querySelector('dialog:modal')) return;
      event.preventDefault();
      event.stopPropagation();
      setDismissedMarkId(hoveredMarkId);
    };
    window.addEventListener('keydown', onWindowKeyDown, true);
    return () => window.removeEventListener('keydown', onWindowKeyDown, true);
  }, [hoveredMarkId, dismissedMarkId]);
  const railListOpener = useRef<HTMLButtonElement>(null);
  const focusList = useRef(false);
  const orderKey = detail.reader.order.join(',');
  useEffect(() => {
    const node = reader.current;
    if (!node || !orderKey) return;
    let frame = 0;
    let activeBody: HTMLElement | null = null;
    const update = () => {
      frame = 0;
      const distance = node.scrollHeight - node.clientHeight - node.scrollTop;
      const sources = [...node.querySelectorAll<HTMLElement>('[data-testid="source"]')];
      const lastBody = themeBodyScroll(sources.at(-1) ?? null);
      const bodyDistance = lastBody
        ? lastBody.scrollHeight - lastBody.clientHeight - lastBody.scrollTop
        : 0;
      setAwayFromBottom(
        distance > Math.max(120, node.clientHeight * 0.14) ||
          bodyDistance > Math.max(24, (lastBody?.clientHeight ?? 0) * 0.08)
      );
      const viewport = node.getBoundingClientRect();
      const top = viewport.top + 32;
      const body = activeBody?.getBoundingClientRect();
      const visible =
        activeBody && body && body.bottom > viewport.top && body.top < viewport.bottom
          ? activeBody.closest<HTMLElement>('[data-source-id]')
          : distance <= 2
            ? sources.at(-1)
            : (sources.find((source) => source.getBoundingClientRect().bottom > top) ??
              sources.at(-1));
      if (visible?.dataset.sourceId) setCurrent(visible.dataset.sourceId);
    };
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(update);
    };
    const onScroll = (event: Event) => {
      if (event.target === node) activeBody = null;
      else if (
        event.target instanceof HTMLElement &&
        event.target.matches(THEME_BODY_SCROLL_SELECTOR)
      )
        activeBody = event.target;
      else return;
      schedule();
    };
    const resize = new ResizeObserver(schedule);
    resize.observe(node);
    if (node.firstElementChild) resize.observe(node.firstElementChild);
    node.addEventListener('scroll', onScroll, { passive: true, capture: true });
    schedule();
    return () => {
      cancelAnimationFrame(frame);
      resize.disconnect();
      node.removeEventListener('scroll', onScroll, true);
    };
  }, [reader, orderKey]);
  useEffect(() => {
    const node = reader.current?.parentElement;
    if (!node || compact) return;
    const resize = new ResizeObserver(() => setStageHeight(node.clientHeight));
    resize.observe(node);
    return () => resize.disconnect();
  }, [reader, compact]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: Focus the new page only after its offset has committed to the DOM.
  useEffect(() => {
    if (!focusList.current) return;
    focusList.current = false;
    const first = list.current?.querySelector('button');
    first?.focus();
    const body = list.current?.closest('.dialog-body');
    if (body) body.scrollTop = 0;
  }, [offset]);
  const index = Math.max(
    0,
    entries.findIndex((entry) => entry.id === current)
  );
  function openList() {
    setQuery('');
    setOffset(Math.floor(index / 60) * 60);
    setOpen(true);
  }
  const resetListToCurrent = useEffectEvent(() => {
    setQuery('');
    setOffset(Math.floor(index / 60) * 60);
  });
  useEffect(() => {
    if (listOpen) resetListToCurrent();
  }, [listOpen]);
  const active = entries[index];
  const last = entries.at(-1);
  const canGoLatest = awayFromBottom || last?.id !== detail.reader.order.at(-1);
  useEffect(() => {
    if (compact) onLatestVisibilityChange?.(canGoLatest);
  }, [compact, canGoLatest, onLatestVisibilityChange]);
  const trackHeight =
    !compact && progressEnabled && stageHeight >= 320
      ? Math.min(220, Math.floor(stageHeight / 3))
      : 0;
  const capacity = Math.max(1, Math.min(32, Math.floor((stageHeight - trackHeight - 144) / 24)));
  const count = Math.min(capacity, entries.length);
  const marks = new Set<number>();
  for (let i = 0; i < count; i++)
    marks.add(count === 1 ? 0 : Math.round((i * (entries.length - 1)) / (count - 1)));
  marks.add(index);
  const filtered = useMemo(() => {
    const term = query.trim().toLocaleLowerCase();
    return term
      ? entries.filter((entry) =>
          `${entry.number} ${entry.label} ${entry.requestLabel ?? ''}`
            .toLocaleLowerCase()
            .includes(term)
        )
      : entries;
  }, [entries, query]);
  const page = filtered.slice(offset, offset + 60);
  const sceneCount = entries.filter((entry) => !entry.opening).length;
  const currentLabel = active
    ? active.opening
      ? '첫 메시지'
      : `${formatNumber(active.number)} / ${formatNumber(sceneCount)}`
    : '';
  useEffect(() => {
    onCurrentLabel?.(currentLabel);
  }, [currentLabel, onCurrentLabel]);
  function select(id: string) {
    setOpen(false);
    onSelect(id);
  }
  function changePage(next: number) {
    focusList.current = true;
    setOffset(next);
  }
  if (!entries.length) return null;
  const progress = progressEnabled && (
    <SceneProgress
      key={active.id}
      sourceId={active.id}
      chatId={detail.chat.id}
      reader={reader}
      layout={compact ? (open ? 'dialog' : 'strip') : 'rail'}
      height={trackHeight}
      onDone={() => setOpen(false)}
    />
  );
  const titleEditor = editingTitle && (
    <SceneTitleEditor
      key={editingTitle.id}
      item={editingTitle}
      onClose={() => setEditingTitle(null)}
    />
  );
  const dialog = (
    <Dialog
      open={open}
      title={'장면 목록'}
      onClose={() => setOpen(false)}
      onAfterClose={() => {
        (compact ? compactListOpener?.current : railListOpener.current)?.focus({
          preventScroll: true,
        });
      }}
      className="scene-dialog"
    >
      {compact && open && progress}
      {onTarget && (
        <details onToggle={(event) => setBookmarksOpen(event.currentTarget.open)}>
          <summary>{'책갈피'}</summary>
          {open && bookmarksOpen && (
            <BookmarkList
              chatId={detail.chat.id}
              onNavigate={(target) => {
                setOpen(false);
                onTarget(target);
              }}
            />
          )}
        </details>
      )}
      <label className="scene-search">
        <input
          type="search"
          form={searchTarget === 'manuscript' ? searchFormId : undefined}
          aria-label={'장면 검색어'}
          placeholder={
            searchTarget === 'scenes'
              ? '장면 번호, 이름 또는 요청으로 찾기'
              : '본문, 번역, 요청으로 찾기'
          }
          value={query}
          onChange={(event) => {
            setQuery(event.target.value);
            setOffset(0);
          }}
          onCompositionStart={() => setComposing(true)}
          onCompositionEnd={() => setComposing(false)}
          onKeyDown={(event) => {
            if (event.key !== 'Escape' || event.nativeEvent.isComposing || event.keyCode === 229)
              return;
            event.preventDefault();
            event.stopPropagation();
            setOpen(false);
          }}
        />
      </label>
      {onTarget && (
        <SegmentedControl
          label={'장면 검색 대상'}
          value={searchTarget}
          options={[
            { value: 'scenes', label: '장면 목록' },
            {
              value: 'manuscript',
              label: '본문',
              onIntent: () => ManuscriptSearchPanel.preload(),
            },
          ]}
          onChange={setSearchTarget}
        />
      )}
      {searchTarget === 'manuscript' && onTarget ? (
        <ManuscriptSearchPanel
          initialScope="chat"
          chatId={detail.chat.id}
          botId={detail.chat.botId}
          query={query}
          queryComposing={composing}
          hideQueryInput
          formId={searchFormId}
          onNavigate={(target) => {
            setOpen(false);
            onTarget(target);
          }}
        />
      ) : (
        <>
          <ol className="scene-list" start={offset + 1} ref={list}>
            {page.map((entry) => (
              <li key={entry.id}>
                <button
                  type="button"
                  aria-current={entry.id === active.id ? 'location' : undefined}
                  aria-label={
                    entry.opening
                      ? entry.label
                      : `${formatNumber(entry.number)}번째 장면, ${entry.label}`
                  }
                  onClick={() => select(entry.id)}
                >
                  <span className="scene-list-number" aria-hidden="true">
                    {entry.opening ? <ListIcon size={16} /> : formatNumber(entry.number)}
                  </span>
                  <span className="scene-list-title">{entry.label}</span>
                  {entry.id === active.id && <small>{'읽는 중'}</small>}
                </button>
                <IconButton
                  label={`${String(!!entry.opening) === 'true' ? '첫 메시지 이름 편집' : `${formatNumber(entry.number)}번째 장면 이름 편집`}`}
                  icon={EditIcon}
                  size={16}
                  className="scene-title-edit"
                  onClick={() => setEditingTitle(entry)}
                />
              </li>
            ))}
          </ol>
          {!filtered.length && <p role="status">{'일치하는 장면이 없어요.'}</p>}
          {filtered.length > 60 && (
            <div className="scene-list-pages">
              <button
                type="button"
                className="secondary"
                disabled={offset === 0}
                onClick={() => changePage(Math.max(0, offset - 60))}
              >
                {'이전 목록'}
              </button>
              <span>
                {offset + 1}–{Math.min(offset + 60, filtered.length)} / {filtered.length}
              </span>
              <button
                type="button"
                className="secondary"
                disabled={offset + 60 >= filtered.length}
                onClick={() => changePage(offset + 60)}
              >
                {'다음 목록'}
              </button>
            </div>
          )}
        </>
      )}
    </Dialog>
  );
  return (
    <>
      {compact && !open && progress}
      {!compact && (
        <nav className="scene-navigator" aria-label={'장면 탐색'}>
          <button
            type="button"
            ref={railListOpener}
            className="scene-list-toggle"
            aria-label={'장면 목록 열기'}
            title={'장면 목록 열기'}
            onClick={openList}
          >
            <ListIcon size={18} />
            <span>{currentLabel}</span>
          </button>
          <div
            className="scene-marks"
            aria-label={
              entries.length > capacity
                ? '일부 장면만 표시해요. 장면 목록에서 원하는 장면을 선택할 수 있어요.'
                : '장면 눈금'
            }
          >
            {[...marks]
              .sort((a, b) => a - b)
              .map((i) => {
                const entry = entries[i];
                const label = entry.opening
                  ? entry.label
                  : `${formatNumber(entry.number)}번째 장면, ${entry.label}`;
                return (
                  <Fragment key={entry.id}>
                    <button
                      type="button"
                      className="scene-mark"
                      aria-label={label}
                      aria-current={entry.id === active.id ? 'location' : undefined}
                      data-preview-dismissed={dismissedMarkId === entry.id ? '' : undefined}
                      onPointerEnter={() => setHoveredMarkId(entry.id)}
                      onPointerLeave={() => {
                        setHoveredMarkId((current) => (current === entry.id ? null : current));
                        setDismissedMarkId((current) => (current === entry.id ? null : current));
                      }}
                      onBlur={() => {
                        setDismissedMarkId((current) => (current === entry.id ? null : current));
                      }}
                      onKeyDown={(event) => {
                        if (event.key !== 'Escape' || dismissedMarkId === entry.id) return;
                        event.preventDefault();
                        event.stopPropagation();
                        setDismissedMarkId(entry.id);
                      }}
                      onClick={(event) => {
                        if (
                          event.target instanceof Element &&
                          event.target.closest('.scene-preview')
                        ) {
                          event.preventDefault();
                          event.stopPropagation();
                          return;
                        }
                        select(entry.id);
                      }}
                    >
                      <span className="scene-tick" />
                      <span className="scene-preview" aria-hidden="true">
                        {label}
                      </span>
                    </button>
                    {trackHeight > 0 && entry.id === active.id && progress}
                  </Fragment>
                );
              })}
          </div>
          <IconButton
            className="scene-latest"
            label={'본문 맨 아래로'}
            icon={DownIcon}
            size={18}
            disabled={!canGoLatest}
            onClick={onLatest}
          />
        </nav>
      )}
      {titleEditor}
      {dialog}
    </>
  );
});
