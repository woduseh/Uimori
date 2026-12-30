import { ArrowLeftRight } from 'lucide-react';
import { visibleTranslationJob } from '../../../core/translation-display.js';
import { formatDate, formatNumber } from '../../lib/format.js';
import { toggleSceneTranslation } from './reader-interaction-hub.js';
import { themeBodyScroll, THEME_BODY_SCROLL_SELECTOR } from '../settings/theme-body-scroll.js';
import { BookmarkList } from './Bookmarks.js';
import { SceneProgress } from './SceneProgress.js';
import type { ReaderDestination } from '../../../core/reader-target.js';
import { ManuscriptSearchPanel } from '../workspace/deferred-panels.js';
import {
  Fragment,
  memo,
  useEffect,
  useEffectEvent,
  useId,
  useLayoutEffect,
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

const LIST_PAGE_SIZE = 60;

export const SceneNavigator = memo(function SceneNavigator({
  detail,
  reader,
  target,
  onSelect,
  onTarget,
  onLatest,
  compact = false,
  showRail = !compact,
  progressEnabled,
  progressHost,
  onLatestVisibilityChange,
  listOpen,
  onListOpenChange,
  onCurrentLabel,
  compactListOpener,
  onReplaced,
}: {
  detail: ReaderDetail;
  reader: RefObject<HTMLDivElement | null>;
  target: string;
  onSelect: (id: string) => void;
  onTarget?: (target: ReaderDestination) => void;
  onLatest: () => void;
  compact?: boolean;
  showRail?: boolean;
  progressEnabled: boolean;
  progressHost: HTMLSpanElement | null;
  onLatestVisibilityChange?: (visible: boolean) => void;
  listOpen: boolean;
  onListOpenChange: (open: boolean) => void;
  onCurrentLabel?: (label: string) => void;
  compactListOpener?: RefObject<HTMLButtonElement | null>;
  onReplaced?: () => void;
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
  const list = useRef<HTMLOListElement>(null);
  const railListOpener = useRef<HTMLButtonElement>(null);
  const beforeSearch = useRef<{ offset: number; top: number } | null>(null);
  const listPosition = useRef<'current' | 'first' | number | null>(null);
  const orderKey = detail.reader.order.join(',');
  useEffect(() => {
    const node = reader.current;
    if (!node || !orderKey) return;
    let frame = 0;
    let activeBody: HTMLElement | null = null;
    let cachedSources: HTMLElement[] | null = null;
    const readSources = () => {
      if (cachedSources && cachedSources.every((el) => el.isConnected)) return cachedSources;
      cachedSources = [...node.querySelectorAll<HTMLElement>('[data-testid="source"]')];
      return cachedSources;
    };
    const update = () => {
      frame = 0;
      const distance = node.scrollHeight - node.clientHeight - node.scrollTop;
      const sources = readSources();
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
    const resize = new ResizeObserver(() => {
      cachedSources = null;
      schedule();
    });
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
  useLayoutEffect(() => {
    const node = reader.current?.parentElement;
    if (!node || compact) return;
    const syncHeight = () => {
      const next = Math.round(node.clientHeight);
      setStageHeight((prev) => (prev === next ? prev : next));
    };
    syncHeight();
    const resize = new ResizeObserver(syncHeight);
    resize.observe(node);
    return () => resize.disconnect();
  }, [reader, compact]);
  const index = Math.max(
    0,
    entries.findIndex((entry) => entry.id === current)
  );
  const currentPage = Math.floor(index / LIST_PAGE_SIZE) * LIST_PAGE_SIZE;
  const resetListToCurrent = useEffectEvent(() => {
    beforeSearch.current = null;
    listPosition.current = 'current';
    setQuery('');
    setOffset(currentPage);
  });
  useEffect(() => {
    if (listOpen) resetListToCurrent();
  }, [listOpen]);
  useEffect(() => {
    const node = list.current;
    const position = listPosition.current;
    if (!listOpen || searchTarget !== 'scenes' || !node || position === null) return;
    // Opening via the mobile header or chat menu can mount the previous page first.
    if (position === 'current' && (query || offset !== currentPage)) return;
    listPosition.current = null;
    if (typeof position === 'number') {
      node.scrollTop = position;
      return;
    }
    const button = node.querySelector<HTMLButtonElement>(
      position === 'current' ? 'button[aria-current]' : 'button'
    );
    button?.focus({ preventScroll: true });
    button?.scrollIntoView({ block: position === 'current' ? 'center' : 'start' });
  }, [listOpen, searchTarget, query, offset, currentPage]);
  function changeQuery(next: string) {
    if (next.trim()) {
      beforeSearch.current ??= {
        offset,
        top:
          list.current?.scrollTop ??
          (typeof listPosition.current === 'number' ? listPosition.current : 0),
      };
      listPosition.current = 0;
      setOffset(0);
    } else if (beforeSearch.current) {
      listPosition.current = beforeSearch.current.top;
      setOffset(beforeSearch.current.offset);
      beforeSearch.current = null;
    }
    setQuery(next);
  }
  const active = entries[index];
  const activeSource = open && detail.sources.find((source) => source.id === active?.id);
  const canSwitch = activeSource && !!visibleTranslationJob(activeSource, detail.jobs)?.result;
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
  const page = filtered.slice(offset, offset + LIST_PAGE_SIZE);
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
    listPosition.current = 'first';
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
      progressHost={progressHost}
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
      headerActions={
        canSwitch && (
          <button
            type="button"
            className="secondary scene-language-toggle"
            aria-label="읽던 위치에서 원문과 번역 전환"
            onClick={() => {
              toggleSceneTranslation(reader.current, active.id);
              setOpen(false);
            }}
          >
            원문
            <ArrowLeftRight size={16} aria-hidden="true" />
            번역
          </button>
        )
      }
      onClose={() => setOpen(false)}
      onAfterClose={() => {
        (compact ? compactListOpener?.current : showRail ? railListOpener.current : null)?.focus({
          preventScroll: true,
        });
      }}
      className="scene-dialog"
    >
      {compact && open && (
        <>
          <div className="scene-list-context">
            <strong>{detail.chat.title}</strong>
            {detail.chat.lastActivityAt && (
              <small>{`최근 활동 ${formatDate(detail.chat.lastActivityAt)}`}</small>
            )}
            {last && last.label !== detail.chat.title && (
              <small>{`마지막 장면 ${last.label}`}</small>
            )}
          </div>
          {progress}
        </>
      )}
      {onTarget && (
        <details onToggle={(event) => setBookmarksOpen(event.currentTarget.open)}>
          <summary>{'책갈피'}</summary>
          {open && bookmarksOpen && (
            <BookmarkList
              chatId={detail.chat.id}
              navigation={entries}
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
          placeholder={searchTarget === 'scenes' ? '장면 번호, 이름, 요청' : '본문, 번역, 요청'}
          value={query}
          onChange={(event) => changeQuery(event.target.value)}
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
          onChange={(next) => {
            if (list.current) listPosition.current = list.current.scrollTop;
            setSearchTarget(next);
          }}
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
          onReplaced={onReplaced}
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
          {filtered.length > LIST_PAGE_SIZE && (
            <div className="scene-list-pages">
              <button
                type="button"
                className="secondary"
                disabled={offset === 0}
                onClick={() => changePage(Math.max(0, offset - LIST_PAGE_SIZE))}
              >
                {'이전 목록'}
              </button>
              <span>
                {offset + 1}–{Math.min(offset + LIST_PAGE_SIZE, filtered.length)} /{' '}
                {filtered.length}
              </span>
              <button
                type="button"
                className="secondary"
                disabled={offset + LIST_PAGE_SIZE >= filtered.length}
                onClick={() => changePage(offset + LIST_PAGE_SIZE)}
              >
                {'다음 목록'}
              </button>
            </div>
          )}
        </>
      )}
    </Dialog>
  );
  const stageDensity =
    stageHeight > 0
      ? stageHeight < 44
        ? 'hidden'
        : stageHeight < 104
          ? 'minimal'
          : stageHeight < 176
            ? 'compact'
            : undefined
      : undefined;
  return (
    <>
      {compact && !open && progress}
      {!compact && showRail && (
        <nav className="scene-navigator" data-stage-density={stageDensity} aria-label={'장면 탐색'}>
          <button
            type="button"
            ref={railListOpener}
            className="scene-list-toggle"
            aria-label={'장면 목록 열기'}
            title={'장면 목록 열기'}
            onClick={() => setOpen(true)}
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
                      onClick={() => select(entry.id)}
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
