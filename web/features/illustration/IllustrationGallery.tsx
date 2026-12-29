import { type InfiniteData, keepPreviousData, useInfiniteQuery } from '@tanstack/react-query';
import { UserPlus } from 'lucide-react';
import {
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { chatEndpoints, illustrationEndpoints } from '#contracts';
import type {
  IllustrationGalleryItem,
  IllustrationGalleryResponse,
} from '../../../core/illustration-gallery.js';
import type { ReaderDestination } from '../../../core/reader-target.js';
import {
  packageImageBlobUrl,
  packageImageThumbnailUrl,
  PACKAGE_IMAGE_BANNER_WIDTH,
} from '../../../core/package-images.js';
import { ApiError, callEndpoint } from '../../lib/api.js';
import { toUiMessage } from '../../lib/api-errors.js';
import { ConfirmDialog } from '../../ui/ConfirmDialog.js';
import { Dialog } from '../../ui/Dialog.js';
import { evictChatReaderCache } from '../story/useReaderLoader.js';
import { formatNumber } from '../../lib/format.js';
import { IconButton } from '../../ui/IconButton.js';
import { SegmentedControl } from '../../ui/SegmentedControl.js';
import { appQueryClient, queryKeys } from '../../lib/query-client.js';
import { LoadingState } from '../../ui/LoadingState.js';
import { NoticeBanner } from '../../ui/NoticeBanner.js';
import { DestinationHeader } from '../../ui/DestinationHeader.js';
import { TransientNotice } from '../../ui/TransientNotice.js';
import {
  BackIcon,
  CloseIcon,
  DeleteIcon,
  DownloadIcon,
  ExpandIcon,
  HelperIcon,
  ImagesIcon,
  LibraryIcon,
  OptionsIcon,
  PreviousIcon,
  SearchIcon,
} from '../../ui/ui-icons.js';
import { LibraryCategoryTabs } from '../library/LibraryCategoryTabs.js';
import type { LibraryTab } from '../workspace/workspace-nav-reducer.js';
import {
  IllustrationPresetPreviewAssignDialog,
  IllustrationPromoteDialog,
} from './IllustrationCardDialogs.js';
import './IllustrationGallery.css';
import { EmptyState } from '../../ui/EmptyState.js';

const GENERATOR_LABELS: Record<string, string> = {
  novelai: 'NovelAI',
  comfyui: 'ComfyUI',
  codex: 'Codex',
  nanobanana: 'Nano Banana',
  fixture: '테스트',
};

function generatorLabel(id: string): string {
  return GENERATOR_LABELS[id] ?? id;
}

function itemHeading(item: IllustrationGalleryItem): string {
  return item.albumSize
    ? item.chatTitle
    : item.sceneTitle || item.focus || item.caption || '장면 삽화';
}

function resetLightboxScroll(node: HTMLDivElement | null) {
  if (node?.parentElement) node.parentElement.scrollTop = 0;
}

function downloadExtension(mimeType: string): string {
  const normalized = mimeType.toLowerCase();
  if (normalized.includes('webp')) return 'webp';
  if (normalized.includes('jpeg') || normalized.includes('jpg')) return 'jpg';
  return 'png';
}

function GalleryFilter({
  label,
  all,
  value,
  options,
  onChange,
}: {
  label: string;
  all: string;
  value: string;
  options: { id: string; title?: string; count: number }[];
  onChange: (id: string) => void;
}) {
  const validOptions = options.filter((item) => item.id !== '');
  const selected = value ? validOptions.find((item) => item.id === value) : undefined;
  function describe(item: (typeof validOptions)[number]) {
    return `${item.title ?? generatorLabel(item.id)} (${formatNumber(item.count)})`;
  }
  return (
    <select
      className="single-line-select"
      aria-label={label}
      value={selected ? value : ''}
      onChange={(event) => onChange(event.target.value)}
    >
      <button type="button">
        <span>{selected ? describe(selected) : all}</span>
      </button>
      <option value="">{all}</option>
      {validOptions.map((item) => (
        <option key={item.id} value={item.id}>
          {describe(item)}
        </option>
      ))}
    </select>
  );
}

export type GalleryLocation = {
  chatId: string;
  albums: boolean;
  sceneOrder: boolean;
  filtersOpen: boolean;
  botId: string;
  generator: string;
  presetId: string;
  queryText: string;
  scrollTop: number;
};

export function IllustrationGallery({
  returnLocation,
  onLocationChange,
  initialChatId = null,
  onClearInitialChat,
  onNavigateLibraryTab,
  onOpenScene,
  headerLeading,
  headerTrailing,
}: {
  returnLocation: GalleryLocation | null;
  onLocationChange: (location: GalleryLocation | null) => void;
  initialChatId?: string | null;
  onClearInitialChat?: () => void;
  onNavigateLibraryTab: (tab: LibraryTab) => void;
  onOpenScene: (chatId: string, target: ReaderDestination) => void;
  headerLeading?: ReactNode;
  headerTrailing?: ReactNode;
}) {
  // A chat-specific entry point takes precedence over returning from an illustration.
  const resume = initialChatId ? null : returnLocation;
  const [chatId, setChatId] = useState(initialChatId ?? resume?.chatId ?? '');
  const [albums, setAlbums] = useState(resume?.albums ?? false);
  const [sceneOrder, setSceneOrder] = useState(resume?.sceneOrder ?? true);
  const [filtersOpen, setFiltersOpen] = useState(resume?.filtersOpen ?? false);
  const view = chatId ? (sceneOrder ? 'scenes' : 'recent') : albums ? 'albums' : 'recent';
  const [botId, setBotId] = useState(resume?.botId ?? '');
  const [generator, setGenerator] = useState(resume?.generator ?? '');
  const [presetId, setPresetId] = useState(resume?.presetId ?? '');
  const [queryText, setQueryText] = useState(resume?.queryText ?? '');
  const [debouncedQuery, setDebouncedQuery] = useState(resume?.queryText.trim() ?? '');

  const [actionError, setActionError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [selectedImageId, setSelectedImageId] = useState<string | null>(null);
  const [promoteTarget, setPromoteTarget] = useState<IllustrationGalleryItem | null>(null);
  const [previewAssignTarget, setPreviewAssignTarget] = useState<IllustrationGalleryItem | null>(
    null
  );
  const [openingScene, setOpeningScene] = useState(false);
  const [extracting, setExtracting] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState<IllustrationGalleryItem | null>(null);
  const [deleting, setDeleting] = useState(false);

  useEffect(() => {
    if (initialChatId !== null && initialChatId !== undefined) {
      setChatId(initialChatId);
      setSceneOrder(true);
    }
  }, [initialChatId]);

  useEffect(() => {
    const timer = window.setTimeout(() => setDebouncedQuery(queryText.trim()), 180);
    return () => window.clearTimeout(timer);
  }, [queryText]);

  const galleryFilters = useMemo(
    () => ({
      view,
      chatId,
      botId,
      generator,
      presetId,
      q: debouncedQuery,
    }),
    [view, chatId, botId, generator, presetId, debouncedQuery]
  );

  const galleryQuery = useInfiniteQuery<IllustrationGalleryResponse>({
    queryKey: queryKeys.illustrationGallery(galleryFilters),
    initialPageParam: null as string | null,
    queryFn: ({ pageParam, signal }) =>
      callEndpoint(
        illustrationEndpoints.listGallery,
        {
          ...(view === 'recent' ? {} : { view }),
          ...(chatId ? { chatId } : {}),
          ...(botId ? { botId } : {}),
          ...(generator ? { generator } : {}),
          ...(presetId ? { presetId } : {}),
          ...(debouncedQuery ? { q: debouncedQuery } : {}),
          ...(typeof pageParam === 'string' && pageParam ? { cursor: pageParam } : {}),
          limit: 48,
        },
        signal
      ) as Promise<IllustrationGalleryResponse>,
    getNextPageParam: (lastPage) => lastPage.nextCursor ?? undefined,
    placeholderData: keepPreviousData,
  });

  const { fetchNextPage } = galleryQuery;
  const pages = galleryQuery.data?.pages;
  const items = useMemo(() => pages?.flatMap((page) => page.items) ?? [], [pages]);
  const firstPage = pages?.[0];
  const lastPage = pages?.at(-1);
  const total = firstPage?.total ?? 0;
  const nextCursor = lastPage?.nextCursor ?? null;
  const facets: IllustrationGalleryResponse['facets'] = firstPage?.facets ?? {
    chats: [],
    bots: [],
    generators: [],
    presets: [],
  };
  const loading = galleryQuery.isPending;
  const loadingMore = galleryQuery.isFetchingNextPage;
  const error =
    actionError ??
    (galleryQuery.error
      ? toUiMessage(galleryQuery.error, '삽화 갤러리를 불러오지 못했어요.')
      : null);
  const setError = setActionError;

  const selectedIndex = useMemo(
    () => (selectedImageId ? items.findIndex((item) => item.imageId === selectedImageId) : -1),
    [items, selectedImageId]
  );
  const selectedItem = selectedIndex >= 0 ? items[selectedIndex]! : null;
  const hasNext = selectedIndex + 1 < items.length || Boolean(nextCursor);

  const step = useCallback(
    async (direction: -1 | 1) => {
      const neighbor = items[selectedIndex + direction];
      if (neighbor) {
        setSelectedImageId(neighbor.imageId);
        return;
      }
      if (direction !== 1 || !nextCursor || loadingMore) return;
      const more = await fetchNextPage({ cancelRefetch: false });
      if (more.isError) return;
      const loaded = more.data?.pages.flatMap((page) => page.items) ?? [];
      const current = loaded.findIndex((item) => item.imageId === selectedImageId);
      const next = current >= 0 && loaded[current + 1];
      if (next) setSelectedImageId((id) => (id === selectedImageId ? next.imageId : id));
    },
    [items, selectedIndex, nextCursor, loadingMore, fetchNextPage, selectedImageId]
  );

  useEffect(() => {
    if (!selectedItem) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        confirmDelete ||
        promoteTarget ||
        previewAssignTarget ||
        event.defaultPrevented ||
        event.altKey ||
        event.ctrlKey ||
        event.metaKey
      )
        return;
      if (event.target instanceof Element && event.target.closest('input, textarea, select'))
        return;
      if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
        event.preventDefault();
        void step(event.key === 'ArrowLeft' ? -1 : 1);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [selectedItem, step, confirmDelete, promoteTarget, previewAssignTarget]);

  const hasFilters = Boolean(chatId || botId || generator || presetId || debouncedQuery);

  function resetFilters() {
    setChatId('');
    setBotId('');
    setGenerator('');
    setPresetId('');
    setQueryText('');
    setDebouncedQuery('');
    onClearInitialChat?.();
  }

  async function openScene(target: IllustrationGalleryItem) {
    if (openingScene) return;
    setOpeningScene(true);
    setError(null);
    try {
      if (target.branchHeadRevision) {
        await callEndpoint(chatEndpoints.selectBranch, {
          chatId: target.chatId,
          targetHeadRevision: target.branchHeadRevision,
        });
        evictChatReaderCache(target.chatId);
      }
      setSelectedImageId(null);
      onLocationChange({
        chatId,
        albums,
        sceneOrder,
        filtersOpen,
        botId,
        generator,
        presetId,
        queryText,
        scrollTop: galleryHead.current?.closest('.destination-scroll')?.scrollTop ?? 0,
      });
      onOpenScene(target.chatId, { chatId: target.chatId, sourceId: target.sourceId });
    } catch (caught) {
      setError(toUiMessage(caught, '해당 장면의 갈림길로 전환하지 못했어요.'));
    } finally {
      setOpeningScene(false);
    }
  }

  async function extractPresetPrompt(item: IllustrationGalleryItem) {
    if (extracting) return;
    setExtracting(true);
    setError(null);
    setNotice(null);
    try {
      const text = item.prompt.trim() || item.caption.trim() || item.focus.trim();
      if (text && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
        setNotice(
          item.presetTitle
            ? `「${item.presetTitle}」 화풍 프롬프트를 클립보드에 복사했어요.`
            : '삽화 프롬프트를 클립보드에 복사했어요.'
        );
      } else {
        setNotice('복사할 프롬프트 정보가 없어요.');
      }
    } catch (caught) {
      setError(toUiMessage(caught, '프롬프트를 복사하지 못했어요.'));
    } finally {
      setExtracting(false);
    }
  }

  async function deleteConfirmed() {
    if (!confirmDelete || deleting) return;
    const target = confirmDelete;
    setDeleting(true);
    setError(null);
    try {
      await callEndpoint(illustrationEndpoints.deleteIllustration, {
        id: target.id,
        expectedImageIds: target.cutImageIds ?? [target.imageId],
      });
      const keep = (item: IllustrationGalleryItem) =>
        item.sourceId !== target.sourceId || item.cutId !== target.cutId;
      const removedCount = items.filter((item) => !keep(item)).length;
      const replacement =
        items.slice(selectedIndex + 1).find(keep) ?? items.slice(0, selectedIndex).findLast(keep);
      appQueryClient.setQueryData<InfiniteData<IllustrationGalleryResponse>>(
        queryKeys.illustrationGallery(galleryFilters),
        (old) =>
          old
            ? {
                ...old,
                pages: old.pages.map((page) => ({
                  ...page,
                  total: Math.max(0, page.total - removedCount),
                  items: page.items.filter(keep),
                })),
              }
            : old
      );
      void appQueryClient.invalidateQueries({ queryKey: queryKeys.illustrationGalleryPrefix });
      setConfirmDelete(null);
      setSelectedImageId((id) => (id === target.imageId ? (replacement?.imageId ?? null) : id));
      setNotice('삽화를 삭제하고 저장 공간을 정리했어요.');
    } catch (caught) {
      if (caught instanceof ApiError && caught.code === 'ILLUSTRATION_PRESENTATION_CHANGED') {
        setConfirmDelete(null);
        void appQueryClient.invalidateQueries({ queryKey: queryKeys.illustrationGalleryPrefix });
      }
      setError(toUiMessage(caught, '삽화를 삭제하지 못했어요.'));
    } finally {
      setDeleting(false);
    }
  }

  const visibleChats = useMemo(
    () => (botId ? facets.chats.filter((c) => c.botId === botId) : facets.chats),
    [facets.chats, botId]
  );
  const selectedChat = visibleChats.find((chat) => chat.id === chatId);
  const filterCount = [botId, generator, presetId].filter(Boolean).length;
  const galleryHead = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    if (!returnLocation || loading) return;
    const scrollport = galleryHead.current?.closest('.destination-scroll');
    if (scrollport && resume) scrollport.scrollTop = resume.scrollTop;
    onLocationChange(null);
  }, [loading, onLocationChange, resume, returnLocation]);

  function openAlbum(id: string) {
    setSceneOrder(true);
    setChatId(id);
    setFiltersOpen(false);
    onClearInitialChat?.();
    const head = galleryHead.current;
    head?.focus({ preventScroll: true });
    head?.scrollIntoView({ block: 'nearest' });
  }

  return (
    <section
      className="destination-page illustration-gallery-page"
      aria-label={'삽화 갤러리'}
      data-testid="illustration-gallery"
    >
      <DestinationHeader title={'삽화 갤러리'} leading={headerLeading} trailing={headerTrailing} />
      <LibraryCategoryTabs
        active="illustrations"
        panelId="illustration-gallery-results"
        onNavigate={onNavigateLibraryTab}
      />

      <div
        className="gallery-body"
        id="illustration-gallery-results"
        role="tabpanel"
        aria-labelledby="library-tab-illustrations"
      >
        <div
          ref={galleryHead}
          tabIndex={-1}
          className="gallery-toolbar"
          role="search"
          aria-label={'삽화 필터'}
        >
          <label className="gallery-search">
            <SearchIcon size={16} aria-hidden="true" />
            <span className="sr-only">{'삽화 검색'}</span>
            <input
              type="search"
              placeholder={'장면 제목, 채팅, 프롬프트 검색…'}
              aria-label={'삽화 검색'}
              value={queryText}
              onChange={(event) => setQueryText(event.target.value)}
            />
          </label>

          <button
            type="button"
            className="secondary gallery-filter-toggle"
            aria-expanded={filtersOpen}
            aria-controls="gallery-filters"
            onClick={() => setFiltersOpen(!filtersOpen)}
          >
            <OptionsIcon size={18} aria-hidden="true" />
            <span>{filterCount ? `필터 ${formatNumber(filterCount)}` : '필터'}</span>
          </button>
          <div className="gallery-mode">
            {chatId ? (
              <SegmentedControl
                label={'삽화 순서'}
                value={view}
                options={[
                  { value: 'scenes', label: '장면순' },
                  { value: 'recent', label: '최신순' },
                ]}
                onChange={(next) => setSceneOrder(next === 'scenes')}
              />
            ) : (
              <SegmentedControl
                label={'삽화 보기'}
                value={view}
                options={[
                  { value: 'recent', label: '전체' },
                  { value: 'albums', label: '작품별' },
                ]}
                onChange={(next) => setAlbums(next === 'albums')}
              />
            )}
            {!loading && (
              <span className="gallery-count" aria-live="polite">
                {`총 ${formatNumber(total)}${view === 'albums' ? '작품' : '점'}`}
              </span>
            )}
          </div>
          <div id="gallery-filters" className="gallery-filters" hidden={!filtersOpen}>
            <GalleryFilter
              label={'봇 필터'}
              all={'모든 봇'}
              value={botId}
              options={facets.bots}
              onChange={(id) => {
                setBotId(id);
                setChatId('');
                onClearInitialChat?.();
              }}
            />
            <GalleryFilter
              label={'채팅 필터'}
              all={'모든 채팅'}
              value={chatId}
              options={visibleChats}
              onChange={(id) => {
                setChatId(id);
                setSceneOrder(true);
                onClearInitialChat?.();
              }}
            />
            {(facets.generators.length > 1 || generator) && (
              <GalleryFilter
                label={'생성기 필터'}
                all={'모든 생성기'}
                value={generator}
                options={facets.generators}
                onChange={setGenerator}
              />
            )}
            {(facets.presets.length > 0 || presetId) && (
              <GalleryFilter
                label={'프리셋 필터'}
                all={'모든 화풍 프리셋'}
                value={presetId}
                options={facets.presets}
                onChange={setPresetId}
              />
            )}
            {hasFilters && (
              <button type="button" className="ghost gallery-clear-btn" onClick={resetFilters}>
                <CloseIcon size={14} aria-hidden="true" />
                <span>{'필터 해제'}</span>
              </button>
            )}
          </div>
          {chatId && (
            <div className="gallery-album-heading">
              <IconButton
                icon={BackIcon}
                label={albums ? '작품 목록으로' : '전체 삽화로'}
                onClick={() => openAlbum('')}
              />
              <h2>{selectedChat?.title ?? '채팅 삽화'}</h2>
            </div>
          )}
        </div>

        {error && !selectedItem && (
          <NoticeBanner
            tone="error"
            actions={
              <button
                type="button"
                className="secondary"
                onClick={() => {
                  setActionError(null);
                  void galleryQuery.refetch();
                }}
              >
                {'다시 시도'}
              </button>
            }
          >
            {error}
          </NoticeBanner>
        )}
        <TransientNotice content={notice} />

        {loading ? (
          <LoadingState presentation="region" label={'삽화 갤러리를 불러오는 중이에요…'} />
        ) : items.length === 0 ? (
          <EmptyState
            size="page"
            icon={ImagesIcon}
            title={hasFilters ? '조건에 맞는 삽화가 없어요' : '아직 보관된 삽화가 없어요'}
            actions={
              hasFilters && (
                <button type="button" className="secondary" onClick={resetFilters}>
                  {'모든 삽화 보기'}
                </button>
              )
            }
          >
            {hasFilters
              ? '검색어나 필터 조건을 넓혀서 다시 살펴보세요.'
              : '채팅 장면에서 삽화를 생성하면 이곳에 한눈에 모아요.'}
          </EmptyState>
        ) : (
          <>
            <div
              className="gallery-grid"
              data-gallery-view={view}
              data-testid="illustration-gallery-grid"
            >
              {items.map((item) => {
                const heading = itemHeading(item);
                return (
                  <article key={item.imageId} className="gallery-plate">
                    <button
                      type="button"
                      className="gallery-plate-trigger"
                      data-testid="gallery-plate"
                      onClick={() => {
                        if (item.albumSize) openAlbum(item.chatId);
                        else setSelectedImageId(item.imageId);
                      }}
                    >
                      <div className="gallery-plate-frame">
                        <img
                          src={packageImageThumbnailUrl(
                            packageImageBlobUrl(item.hash),
                            PACKAGE_IMAGE_BANNER_WIDTH
                          )}
                          alt=""
                          width={item.width}
                          height={item.height}
                          loading="lazy"
                          decoding="async"
                        />
                        {!item.albumSize && item.cutSize > 1 && (
                          <span className="gallery-versions">{`같은 컷 ${formatNumber(item.cutSize)}점`}</span>
                        )}
                      </div>
                      <div className="gallery-plate-caption">
                        <span className="gallery-plate-title">{heading}</span>
                        <div className="gallery-plate-meta">
                          <span>{item.botTitle}</span>
                          {item.albumSize ? (
                            <span>{`${formatNumber(item.albumSize)}점`}</span>
                          ) : (
                            !chatId && <span>{item.chatTitle}</span>
                          )}
                          {!item.albumSize && item.branchHeadRevision && (
                            <span>{'다른 갈림길'}</span>
                          )}
                        </div>
                      </div>
                    </button>
                  </article>
                );
              })}
            </div>

            {nextCursor && (
              <div className="gallery-more">
                <button
                  type="button"
                  className="secondary"
                  disabled={loadingMore}
                  onClick={() => void fetchNextPage()}
                >
                  {loadingMore
                    ? '불러오는 중…'
                    : view === 'albums'
                      ? '작품 더 보기'
                      : '삽화 더 보기'}
                </button>
              </div>
            )}
          </>
        )}
      </div>

      <Dialog
        open={Boolean(selectedItem)}
        wide
        title={'삽화 상세'}
        page
        headerActions={
          selectedItem &&
          total > 1 && (
            <div className="gallery-lightbox-nav">
              <IconButton
                label={'이전 삽화'}
                icon={PreviousIcon}
                disabled={selectedIndex <= 0}
                onClick={() => void step(-1)}
              />
              <span className="gallery-lightbox-index" aria-live="polite">
                {`${formatNumber(selectedIndex + 1)} / ${formatNumber(total)}`}
              </span>
              <IconButton
                label={'다음 삽화'}
                icon={ExpandIcon}
                disabled={!hasNext || loadingMore}
                onClick={() => void step(1)}
              />
            </div>
          )
        }
        className="gallery-lightbox-dialog"
        scopeKey={selectedItem?.imageId}
        onClose={() => setSelectedImageId(null)}
      >
        {selectedItem && (
          <div
            key={selectedItem.imageId}
            className="gallery-lightbox"
            data-testid="gallery-lightbox"
            ref={resetLightboxScroll}
          >
            {error && !confirmDelete && <NoticeBanner tone="error">{error}</NoticeBanner>}
            <div className="gallery-lightbox-stage">
              <img
                src={selectedItem.url}
                alt={itemHeading(selectedItem)}
                width={selectedItem.width}
                height={selectedItem.height}
              />
            </div>

            <aside className="gallery-lightbox-rail">
              <div className="gallery-lightbox-heading">
                <h3>{selectedItem.sceneTitle || selectedItem.chatTitle}</h3>
                <div className="gallery-lightbox-origin">
                  <span>{selectedItem.botTitle}</span>
                  {selectedItem.sceneTitle && <span>{selectedItem.chatTitle}</span>}
                  {selectedItem.branchHeadRevision && <span>{'다른 갈림길'}</span>}
                </div>
              </div>

              <button
                type="button"
                className="primary gallery-open-scene"
                data-testid="gallery-open-scene"
                disabled={openingScene}
                onClick={() => void openScene(selectedItem)}
              >
                <LibraryIcon size={16} aria-hidden="true" />
                <span>
                  {openingScene
                    ? '장면으로 이동 중…'
                    : selectedItem.branchHeadRevision
                      ? '갈림길 전환 후 장면 열기'
                      : '장면 열기'}
                </span>
              </button>

              {selectedItem.focus && selectedItem.focus !== selectedItem.sceneTitle && (
                <p className="gallery-lightbox-caption">{selectedItem.focus}</p>
              )}
              {selectedItem.caption &&
                selectedItem.caption !== selectedItem.focus &&
                selectedItem.caption !== selectedItem.sceneTitle && (
                  <p className="gallery-lightbox-caption">{selectedItem.caption}</p>
                )}

              <details className="gallery-tools">
                <summary>{'생성 정보와 재사용'}</summary>
                <div className="gallery-tool-fields">
                  <dl className="gallery-lightbox-specs">
                    <div>
                      <dt>{'생성기'}</dt>
                      <dd>{generatorLabel(selectedItem.generator)}</dd>
                    </div>
                    {selectedItem.presetTitle && (
                      <div>
                        <dt>{'화풍 프리셋'}</dt>
                        <dd>{selectedItem.presetTitle}</dd>
                      </div>
                    )}
                    <div>
                      <dt>{'해상도'}</dt>
                      <dd>{`${formatNumber(selectedItem.width)} × ${formatNumber(selectedItem.height)}`}</dd>
                    </div>
                    {selectedItem.seed !== null && (
                      <div>
                        <dt>{'시드'}</dt>
                        <dd>{String(selectedItem.seed)}</dd>
                      </div>
                    )}
                  </dl>

                  {selectedItem.prompt && (
                    <details className="gallery-lightbox-prompt">
                      <summary>{'생성 프롬프트 보기'}</summary>
                      <pre>{selectedItem.prompt}</pre>
                    </details>
                  )}

                  <div className="gallery-lightbox-actions">
                    <div className="gallery-secondary-actions">
                      <button
                        type="button"
                        className="secondary"
                        onClick={() => {
                          setError(null);
                          setNotice(null);
                          setPromoteTarget(selectedItem);
                        }}
                      >
                        <UserPlus size={16} aria-hidden="true" />
                        <span>{'레퍼런스로 승격'}</span>
                      </button>
                      <button
                        type="button"
                        className="secondary"
                        onClick={() => {
                          setError(null);
                          setNotice(null);
                          setPreviewAssignTarget(selectedItem);
                        }}
                      >
                        <ImagesIcon size={16} aria-hidden="true" />
                        <span>{'프리셋 미리보기로 등록'}</span>
                      </button>
                      <button
                        type="button"
                        className="secondary"
                        disabled={extracting}
                        onClick={() => void extractPresetPrompt(selectedItem)}
                      >
                        <HelperIcon size={16} aria-hidden="true" />
                        <span>{'화풍 프롬프트 복사'}</span>
                      </button>
                      <a
                        className="button secondary"
                        href={selectedItem.url}
                        download={`uimori-illustration-${selectedItem.imageId.slice(0, 8)}.${downloadExtension(selectedItem.mimeType)}`}
                      >
                        <DownloadIcon size={16} aria-hidden="true" />
                        <span>{'원본 다운로드'}</span>
                      </a>
                    </div>

                    <button
                      type="button"
                      className="ghost danger gallery-delete-btn"
                      onClick={() => {
                        setActionError(null);
                        setConfirmDelete(selectedItem);
                      }}
                    >
                      <DeleteIcon size={16} aria-hidden="true" />
                      <span>{'삽화 삭제'}</span>
                    </button>
                  </div>
                </div>
              </details>
            </aside>
          </div>
        )}
      </Dialog>

      {promoteTarget && (
        <IllustrationPromoteDialog
          chatId={promoteTarget.chatId}
          picture={{
            id: promoteTarget.id,
            images: [
              {
                id: promoteTarget.imageId,
                url: promoteTarget.url,
                caption: promoteTarget.caption || undefined,
              },
            ],
          }}
          initialImageId={promoteTarget.imageId}
          onClose={() => setPromoteTarget(null)}
          onPromoted={(message) => {
            setPromoteTarget(null);
            setNotice(message);
          }}
        />
      )}

      {previewAssignTarget && (
        <IllustrationPresetPreviewAssignDialog
          chatId={previewAssignTarget.chatId}
          botId={previewAssignTarget.botId || undefined}
          picture={{
            id: previewAssignTarget.id,
            preset: previewAssignTarget.presetId ? { id: previewAssignTarget.presetId } : null,
            images: [
              {
                id: previewAssignTarget.imageId,
                url: previewAssignTarget.url,
                hash: previewAssignTarget.hash,
                caption: previewAssignTarget.caption || undefined,
              },
            ],
          }}
          initialImageId={previewAssignTarget.imageId}
          onClose={() => setPreviewAssignTarget(null)}
          onAssigned={(message) => {
            setPreviewAssignTarget(null);
            setNotice(message);
          }}
        />
      )}

      <ConfirmDialog
        open={Boolean(confirmDelete)}
        title={'삽화를 삭제할까요?'}
        body={
          confirmDelete && confirmDelete.cutSize > 1
            ? `같은 컷의 모든 버전(${formatNumber(confirmDelete.cutSize)}점)을 영구 삭제해요.`
            : '이 삽화를 영구 삭제해요.'
        }
        action={'삽화 삭제'}
        busy={deleting}
        onCancel={() => setConfirmDelete(null)}
        onConfirm={() => void deleteConfirmed()}
      >
        {error && <NoticeBanner tone="error">{error}</NoticeBanner>}
      </ConfirmDialog>
    </section>
  );
}
