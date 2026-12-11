import { type InfiniteData, useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { UserPlus } from 'lucide-react';
import { type ReactNode, useEffect, useMemo, useRef, useState } from 'react';
import { chatEndpoints, illustrationEndpoints } from '#contracts';
import type {
  IllustrationGalleryItem,
  IllustrationGalleryResponse,
} from '../../../core/illustration-gallery.js';
import type { IllustrationPresetCatalog } from '../../../core/illustration-presets.js';
import type { IllustrationReferenceRole } from '../../../core/illustration.js';
import type { ReaderTarget } from '../../../core/reader-target.js';
import { callEndpoint } from '../../lib/api.js';
import { toUiMessage } from '../../lib/api-errors.js';
import { ConfirmDialog } from '../../ui/ConfirmDialog.js';
import { Dialog } from '../../ui/Dialog.js';
import { evictChatReaderCache } from '../story/useReaderLoader.js';
import { formatNumber } from '../../lib/format.js';
import { IconButton } from '../../ui/IconButton.js';
import { appQueryClient, queryKeys } from '../../lib/query-client.js';
import { LoadingState } from '../../ui/LoadingState.js';
import { NoticeBanner } from '../../ui/NoticeBanner.js';
import { DestinationHeader } from '../../ui/DestinationHeader.js';
import { TransientNotice } from '../../ui/TransientNotice.js';
import {
  CheckIcon,
  CloseIcon,
  DeleteIcon,
  DownloadIcon,
  ExpandIcon,
  HelperIcon,
  ImagesIcon,
  LibraryIcon,
  PreviousIcon,
  SearchIcon,
} from '../../ui/ui-icons.js';
import { illustrationPresetTitle } from '../library/builtin-labels.js';
import { LibraryCategoryTabs } from '../library/LibraryCategoryTabs.js';
import type { LibraryTab } from '../workspace/workspace-nav-reducer.js';
import {
  ILLUSTRATION_GENERATOR_META,
  illustrationPresetSelectGroups,
  postIllustrationPresetOrganization,
} from './illustration-preset-ui.js';
import './IllustrationGallery.css';
import { EmptyState } from '../../ui/EmptyState.js';

const GENERATOR_LABELS: Record<string, string> = {
  novelai: 'NovelAI',
  comfyui: 'ComfyUI',
  codex: 'Codex',
  nanobanana: 'Nano Banana',
  fixture: '테스트',
};

const REFERENCE_ROLE_LABELS: Record<IllustrationReferenceRole, string> = {
  character: '인물 레퍼런스',
  style: '화풍 레퍼런스',
  outfit: '복장 레퍼런스',
};

function generatorLabel(id: string): string {
  return GENERATOR_LABELS[id] ?? id;
}

function itemHeading(item: IllustrationGalleryItem): string {
  return item.sceneTitle || item.focus || item.caption || '장면 삽화';
}

function downloadExtension(mimeType: string): string {
  const normalized = mimeType.toLowerCase();
  if (normalized.includes('webp')) return 'webp';
  if (normalized.includes('jpeg') || normalized.includes('jpg')) return 'jpg';
  return 'png';
}

export function IllustrationGallery({
  initialChatId = null,
  onClearInitialChat,
  onNavigateLibraryTab,
  onOpenScene,
  headerLeading,
  headerTrailing,
}: {
  initialChatId?: string | null;
  onClearInitialChat?: () => void;
  onNavigateLibraryTab: (tab: LibraryTab) => void;
  onOpenScene: (chatId: string, target: ReaderTarget) => void;
  headerLeading?: ReactNode;
  headerTrailing?: ReactNode;
}) {
  const [chatId, setChatId] = useState(initialChatId ?? '');
  const [botId, setBotId] = useState('');
  const [generator, setGenerator] = useState('');
  const [presetId, setPresetId] = useState('');
  const [queryText, setQueryText] = useState('');
  const [debouncedQuery, setDebouncedQuery] = useState('');

  const [actionError, setActionError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [selectedImageId, setSelectedImageId] = useState<string | null>(null);
  const [promoteRole, setPromoteRole] = useState<IllustrationReferenceRole>('character');
  const [promoting, setPromoting] = useState(false);
  const [previewPresetId, setPreviewPresetId] = useState('');
  const previewInitImageIdRef = useRef<string | null>(null);
  const [assigningPreview, setAssigningPreview] = useState(false);
  const [openingScene, setOpeningScene] = useState(false);
  const [extracting, setExtracting] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState<IllustrationGalleryItem | null>(null);
  const [deleting, setDeleting] = useState(false);

  useEffect(() => {
    if (initialChatId !== null && initialChatId !== undefined) {
      setChatId(initialChatId);
    }
  }, [initialChatId]);

  useEffect(() => {
    const timer = window.setTimeout(() => setDebouncedQuery(queryText.trim()), 180);
    return () => window.clearTimeout(timer);
  }, [queryText]);

  const galleryFilters = useMemo(
    () => ({
      chatId,
      botId,
      generator,
      presetId,
      q: debouncedQuery,
    }),
    [chatId, botId, generator, presetId, debouncedQuery]
  );

  const galleryQuery = useInfiniteQuery<IllustrationGalleryResponse>({
    queryKey: queryKeys.illustrationGallery(galleryFilters),
    initialPageParam: null as string | null,
    queryFn: ({ pageParam, signal }) =>
      callEndpoint(
        illustrationEndpoints.listGallery,
        {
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
  });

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

  const presetCatalogQuery = useQuery<IllustrationPresetCatalog>({
    queryKey: queryKeys.illustrationPresets,
    enabled: Boolean(selectedItem),
    queryFn: ({ signal }) =>
      callEndpoint(
        illustrationEndpoints.listPresets,
        undefined,
        signal
      ) as unknown as Promise<IllustrationPresetCatalog>,
  });
  const presetCatalog = presetCatalogQuery.data ?? null;
  const presetSelectGroups = useMemo(
    () => illustrationPresetSelectGroups(presetCatalog),
    [presetCatalog]
  );

  useEffect(() => {
    if (!selectedItem || !presetCatalog?.presets.length) return;
    const liveIds = new Set(presetCatalog.presets.map((preset) => preset.id));
    if (
      previewInitImageIdRef.current === selectedItem.imageId &&
      previewPresetId &&
      liveIds.has(previewPresetId)
    ) {
      return;
    }
    previewInitImageIdRef.current = selectedItem.imageId;
    if (selectedItem.presetId && liveIds.has(selectedItem.presetId)) {
      setPreviewPresetId(selectedItem.presetId);
    } else if (
      presetCatalog.preferences.defaultPresetId &&
      liveIds.has(presetCatalog.preferences.defaultPresetId)
    ) {
      setPreviewPresetId(presetCatalog.preferences.defaultPresetId);
    } else {
      setPreviewPresetId(presetCatalog.presets[0]!.id);
    }
  }, [selectedItem, presetCatalog, previewPresetId]);

  const effectivePreviewPreset = useMemo(() => {
    if (!presetCatalog?.presets.length) return null;
    return (
      presetCatalog.presets.find((preset) => preset.id === previewPresetId) ??
      presetCatalog.presets[0] ??
      null
    );
  }, [presetCatalog, previewPresetId]);
  const isCurrentPresetPreview = Boolean(
    selectedItem &&
      effectivePreviewPreset &&
      presetCatalog?.preferences.presetPreviews[effectivePreviewPreset.id] === selectedItem.hash
  );

  useEffect(() => {
    if (!selectedItem) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (confirmDelete) return;
      if (event.target instanceof HTMLElement) {
        const tag = event.target.tagName;
        if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
      }
      if (event.key === 'ArrowLeft' && selectedIndex > 0) {
        event.preventDefault();
        setSelectedImageId(items[selectedIndex - 1]!.imageId);
      } else if (event.key === 'ArrowRight' && selectedIndex + 1 < items.length) {
        event.preventDefault();
        setSelectedImageId(items[selectedIndex + 1]!.imageId);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [selectedItem, selectedIndex, items, confirmDelete]);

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

  async function promoteSelected(item: IllustrationGalleryItem) {
    if (promoting) return;
    setPromoting(true);
    setError(null);
    setNotice(null);
    try {
      await callEndpoint(illustrationEndpoints.promoteReference, {
        id: item.id,
        imageId: item.imageId,
        role: promoteRole,
      });
      void appQueryClient.invalidateQueries({
        queryKey: queryKeys.illustrationReferences(item.chatId),
      });
      setNotice(`「${item.chatTitle}」 채팅의 ${REFERENCE_ROLE_LABELS[promoteRole]}로 등록했어요.`);
    } catch (caught) {
      setError(toUiMessage(caught, '레퍼런스로 승격하지 못했어요.'));
    } finally {
      setPromoting(false);
    }
  }

  async function assignPresetPreview(item: IllustrationGalleryItem) {
    if (assigningPreview || !effectivePreviewPreset) return;
    setAssigningPreview(true);
    setError(null);
    setNotice(null);
    try {
      await postIllustrationPresetOrganization({
        action: 'set-preview',
        presetId: effectivePreviewPreset.id,
        imageHash: item.hash,
      });
      await appQueryClient.invalidateQueries({
        queryKey: queryKeys.illustrationPresets,
      });
      setNotice(
        `「${illustrationPresetTitle(effectivePreviewPreset)}」 프리셋의 그림체 미리보기로 등록했어요.`
      );
    } catch (caught) {
      setError(toUiMessage(caught, '프리셋 미리보기로 등록하지 못했어요.'));
    } finally {
      setAssigningPreview(false);
    }
  }

  async function openOriginalScene(target: IllustrationGalleryItem) {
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
      onOpenScene(target.chatId, {
        chatId: target.chatId,
        sourceId: target.sourceId,
        representation: 'original',
      });
    } catch (caught) {
      setError(toUiMessage(caught, '원문 장면의 갈림길로 전환하지 못했어요.'));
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
      await callEndpoint(illustrationEndpoints.deleteIllustration, { id: target.id });
      const idx = items.findIndex((item) => item.imageId === target.imageId);
      const nextItems = items.filter((item) => item.id !== target.id);
      const removedCount = Math.max(1, items.length - nextItems.length);
      appQueryClient.setQueryData<InfiniteData<IllustrationGalleryResponse>>(
        queryKeys.illustrationGallery(galleryFilters),
        (old) =>
          old
            ? {
                ...old,
                pages: old.pages.map((page) => ({
                  ...page,
                  total: Math.max(0, page.total - removedCount),
                  items: page.items.filter((item) => item.id !== target.id),
                })),
              }
            : old
      );
      void appQueryClient.invalidateQueries({ queryKey: queryKeys.illustrationGalleryPrefix });
      setConfirmDelete(null);
      if (selectedImageId && items.find((i) => i.imageId === selectedImageId)?.id === target.id) {
        const replacement = nextItems[idx] ?? nextItems[idx - 1] ?? null;
        setSelectedImageId(replacement ? replacement.imageId : null);
      }
      setNotice('삽화를 삭제하고 저장 공간을 정리했어요.');
    } catch (caught) {
      setError(toUiMessage(caught, '삽화를 삭제하지 못했어요.'));
    } finally {
      setDeleting(false);
    }
  }

  const visibleChats = useMemo(
    () => (botId ? facets.chats.filter((c) => c.botId === botId) : facets.chats),
    [facets.chats, botId]
  );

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
        <div className="gallery-toolbar" role="search" aria-label={'삽화 필터'}>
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

          <div className="gallery-filters">
            {(() => {
              const selectedBot = facets.bots.find((bot) => bot.id === botId);
              const selectedChat = visibleChats.find((chat) => chat.id === chatId);
              const selectedGenerator = facets.generators.find((gen) => gen.id === generator);
              const selectedPreset = facets.presets.find((preset) => preset.id === presetId);
              return (
                <>
                  <select
                    className="single-line-select"
                    aria-label={'봇 필터'}
                    value={botId}
                    onChange={(event) => {
                      setBotId(event.target.value);
                      setChatId('');
                    }}
                  >
                    <button type="button">
                      <span>
                        {selectedBot
                          ? `${selectedBot.title} (${formatNumber(selectedBot.count)})`
                          : '모든 봇'}
                      </span>
                    </button>
                    <option value="">{'모든 봇'}</option>
                    {facets.bots.map((bot) => (
                      <option key={bot.id} value={bot.id}>
                        {`${bot.title} (${formatNumber(bot.count)})`}
                      </option>
                    ))}
                  </select>

                  <select
                    className="single-line-select"
                    aria-label={'채팅 필터'}
                    value={chatId}
                    onChange={(event) => setChatId(event.target.value)}
                  >
                    <button type="button">
                      <span>
                        {selectedChat
                          ? `${selectedChat.title} (${formatNumber(selectedChat.count)})`
                          : '모든 채팅'}
                      </span>
                    </button>
                    <option value="">{'모든 채팅'}</option>
                    {visibleChats.map((chat) => (
                      <option key={chat.id} value={chat.id}>
                        {`${chat.title} (${formatNumber(chat.count)})`}
                      </option>
                    ))}
                  </select>

                  {facets.generators.length > 1 && (
                    <select
                      className="single-line-select"
                      aria-label={'생성기 필터'}
                      value={generator}
                      onChange={(event) => setGenerator(event.target.value)}
                    >
                      <button type="button">
                        <span>
                          {selectedGenerator
                            ? `${generatorLabel(selectedGenerator.id)} (${formatNumber(selectedGenerator.count)})`
                            : '모든 생성기'}
                        </span>
                      </button>
                      <option value="">{'모든 생성기'}</option>
                      {facets.generators.map((gen) => (
                        <option key={gen.id} value={gen.id}>
                          {`${generatorLabel(gen.id)} (${formatNumber(gen.count)})`}
                        </option>
                      ))}
                    </select>
                  )}

                  {facets.presets.length > 0 && (
                    <select
                      className="single-line-select"
                      aria-label={'프리셋 필터'}
                      value={presetId}
                      onChange={(event) => setPresetId(event.target.value)}
                    >
                      <button type="button">
                        <span>
                          {selectedPreset
                            ? `${selectedPreset.title} (${formatNumber(selectedPreset.count)})`
                            : '모든 화풍 프리셋'}
                        </span>
                      </button>
                      <option value="">{'모든 화풍 프리셋'}</option>
                      {facets.presets.map((preset) => (
                        <option key={preset.id} value={preset.id}>
                          {`${preset.title} (${formatNumber(preset.count)})`}
                        </option>
                      ))}
                    </select>
                  )}
                </>
              );
            })()}

            {hasFilters && (
              <button type="button" className="ghost gallery-clear-btn" onClick={resetFilters}>
                <CloseIcon size={14} aria-hidden="true" />
                <span>{'필터 해제'}</span>
              </button>
            )}
          </div>

          {!loading && (
            <span className="gallery-count" aria-live="polite">
              {`총 ${formatNumber(total)}점`}
            </span>
          )}
        </div>

        {error && (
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
            <div className="gallery-grid" data-testid="illustration-gallery-grid">
              {items.map((item) => {
                const heading = itemHeading(item);
                return (
                  <article key={item.imageId} className="gallery-plate">
                    <button
                      type="button"
                      className="gallery-plate-trigger"
                      data-testid="gallery-plate"
                      onClick={() => setSelectedImageId(item.imageId)}
                    >
                      <div className="gallery-plate-frame">
                        <img
                          src={item.url}
                          alt={heading}
                          width={item.width}
                          height={item.height}
                          loading="lazy"
                          decoding="async"
                        />
                      </div>
                      <div className="gallery-plate-caption">
                        <h2 className="gallery-plate-title">{heading}</h2>
                        <div className="gallery-plate-meta">
                          <span>{item.botTitle}</span>
                          <span>{item.chatTitle}</span>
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
                  onClick={() => void galleryQuery.fetchNextPage()}
                >
                  {loadingMore ? '불러오는 중…' : '삽화 더 보기'}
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
        headerTitle={selectedItem ? itemHeading(selectedItem) : '삽화 상세'}
        className="gallery-lightbox-dialog"
        scopeKey={selectedItem?.imageId}
        onClose={() => setSelectedImageId(null)}
      >
        {selectedItem && (
          <div className="gallery-lightbox" data-testid="gallery-lightbox">
            <div className="gallery-lightbox-stage">
              <img
                src={selectedItem.url}
                alt={itemHeading(selectedItem)}
                width={selectedItem.width}
                height={selectedItem.height}
              />
              {items.length > 1 && (
                <div className="gallery-lightbox-nav">
                  <IconButton
                    label={'이전 삽화'}
                    icon={PreviousIcon}
                    disabled={selectedIndex <= 0}
                    onClick={() => setSelectedImageId(items[selectedIndex - 1]!.imageId)}
                  />
                  <span className="gallery-lightbox-index">
                    {`${formatNumber(selectedIndex + 1)} / ${formatNumber(items.length)}`}
                  </span>
                  <IconButton
                    label={'다음 삽화'}
                    icon={ExpandIcon}
                    disabled={selectedIndex + 1 >= items.length}
                    onClick={() => setSelectedImageId(items[selectedIndex + 1]!.imageId)}
                  />
                </div>
              )}
            </div>

            <aside className="gallery-lightbox-rail">
              <div className="gallery-lightbox-heading">
                <h3>{itemHeading(selectedItem)}</h3>
                <div className="gallery-lightbox-origin">
                  <span>{selectedItem.botTitle}</span>
                  <span>{selectedItem.chatTitle}</span>
                </div>
              </div>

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

              {selectedItem.caption && (
                <p className="gallery-lightbox-caption">{selectedItem.caption}</p>
              )}

              {selectedItem.prompt && (
                <details className="gallery-lightbox-prompt">
                  <summary>{'생성 프롬프트 보기'}</summary>
                  <pre>{selectedItem.prompt}</pre>
                </details>
              )}

              <div className="gallery-lightbox-actions">
                <button
                  type="button"
                  data-testid="gallery-open-scene"
                  disabled={openingScene}
                  onClick={() => void openOriginalScene(selectedItem)}
                >
                  <LibraryIcon size={16} aria-hidden="true" />
                  <span>{openingScene ? '장면으로 이동 중…' : '원문 장면 열기'}</span>
                </button>

                <div className="gallery-promote-row">
                  <select
                    aria-label={'레퍼런스 역할'}
                    value={promoteRole}
                    onChange={(event) =>
                      setPromoteRole(event.target.value as IllustrationReferenceRole)
                    }
                  >
                    {(Object.keys(REFERENCE_ROLE_LABELS) as IllustrationReferenceRole[]).map(
                      (role) => (
                        <option key={role} value={role}>
                          {REFERENCE_ROLE_LABELS[role]}
                        </option>
                      )
                    )}
                  </select>
                  <button
                    type="button"
                    className="secondary"
                    disabled={promoting}
                    onClick={() => void promoteSelected(selectedItem)}
                  >
                    <UserPlus size={16} aria-hidden="true" />
                    <span>{promoting ? '등록 중…' : '레퍼런스로 승격'}</span>
                  </button>
                </div>

                {presetCatalog && presetCatalog.presets.length > 0 && (
                  <div className="gallery-promote-row">
                    <select
                      aria-label={'미리보기를 등록할 화풍 프리셋'}
                      value={effectivePreviewPreset?.id ?? ''}
                      disabled={assigningPreview}
                      onChange={(event) => setPreviewPresetId(event.target.value)}
                    >
                      {presetSelectGroups.map((group) => (
                        <optgroup key={group.key} label={group.label}>
                          {group.presets.map((preset) => (
                            <option key={preset.id} value={preset.id}>
                              {`${illustrationPresetTitle(preset)} (${ILLUSTRATION_GENERATOR_META[preset.generator].shortLabel})`}
                            </option>
                          ))}
                        </optgroup>
                      ))}
                    </select>
                    <button
                      type="button"
                      className="secondary"
                      disabled={
                        assigningPreview || !effectivePreviewPreset || isCurrentPresetPreview
                      }
                      onClick={() => void assignPresetPreview(selectedItem)}
                    >
                      {isCurrentPresetPreview ? (
                        <CheckIcon size={16} aria-hidden="true" />
                      ) : (
                        <ImagesIcon size={16} aria-hidden="true" />
                      )}
                      <span>
                        {assigningPreview
                          ? '등록 중…'
                          : isCurrentPresetPreview
                            ? '미리보기 사용 중'
                            : '프리셋 미리보기'}
                      </span>
                    </button>
                  </div>
                )}

                <div className="gallery-secondary-actions">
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
                  onClick={() => setConfirmDelete(selectedItem)}
                >
                  <DeleteIcon size={16} aria-hidden="true" />
                  <span>{'삽화 삭제'}</span>
                </button>
              </div>
            </aside>
          </div>
        )}
      </Dialog>

      <ConfirmDialog
        open={Boolean(confirmDelete)}
        title={'삽화를 삭제할까요?'}
        body={'삭제하면 이 삽화와 저장된 원본 이미지 파일이 영구히 정리돼요.'}
        action={'삽화 삭제'}
        busy={deleting}
        onCancel={() => setConfirmDelete(null)}
        onConfirm={() => void deleteConfirmed()}
      />
    </section>
  );
}
