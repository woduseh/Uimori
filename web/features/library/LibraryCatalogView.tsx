import { deletionEndpoints } from '#contracts';
import type { Dispatch, RefObject, SetStateAction } from 'react';
import type { LibraryFolder, LibraryItemKey } from '../../../core/library-organization.js';
import type { Content, Library } from '../../../core/product.js';
import { ContentAvatar } from './ContentAvatar.js';
import { contentPortraitUrl } from './content-portrait.js';
import { formatNumber } from '../../lib/format.js';
import { forgetBotStorage } from '../../lib/storage-keys.js';
import { SelectionCheckbox } from '../../ui/BooleanControls.js';
import { DeleteButton } from '../../ui/DeleteButton.js';
import { IconButton } from '../../ui/IconButton.js';
import { ScrollStrip } from '../../ui/ScrollStrip.js';
import {
  AddIcon,
  BotIcon,
  CardsIcon,
  CopyIcon,
  DownIcon,
  EditIcon,
  IllustrationIcon,
  ListIcon,
  ModuleIcon,
  MoveIcon,
  NewChatIcon,
  OptionsIcon,
  PersonaIcon,
  PromptIcon,
  SearchIcon,
  SelectIcon,
  SortIcon,
  UpIcon,
} from '../../ui/ui-icons.js';
import { OnboardingWelcome } from '../workspace/deferred-panels.js';
import {
  type FolderFilter,
  LibraryFolderChips,
  LibraryFolderSection,
  LibraryItemMenu,
  type useCollapsedFolders,
  type useLibraryFolderEditor,
  type useLibraryItemDrag,
  type useLibraryOrganization,
} from './LibraryFolders.js';
import {
  LIBRARY_CARD_RATIOS,
  type LibraryCardRatio,
  type LibrarySort,
  type LibraryViewMode,
  type PrimaryLibraryTab,
  contentLabelKeys,
} from './library-list-preferences.js';

const libraryTabs: { id: PrimaryLibraryTab; titleKey: string; icon: typeof BotIcon }[] = [
  { id: 'bot', titleKey: '봇', icon: BotIcon },
  { id: 'persona', titleKey: '페르소나', icon: PersonaIcon },
  { id: 'module', titleKey: '모듈', icon: ModuleIcon },
];

export type LibraryCatalogSection = {
  folder: LibraryFolder | null;
  items: Content[];
};

export function LibraryCatalogView({
  library,
  tab,
  query,
  onQueryChange,
  sort,
  onSortChange,
  view,
  onViewChange,
  cardRatio,
  onCardRatioChange,
  folder,
  onFolderChange,
  selecting,
  onSelectingChange,
  selectedIds,
  onSelectedIdsChange,
  selectionExitRef,
  loading,
  categoryEmpty,
  searching,
  sectioned,
  folders,
  counts,
  folderCovers,
  categoryItemsCount,
  ordered,
  sections,
  visible,
  listOf,
  folderOf,
  organizer,
  folderEditor,
  itemDrag,
  collapsedFolders,
  isCollapsed,
  mainAvailable,
  chatCount,
  onNavigateTab,
  onOpenContent,
  onOpenNew,
  onStartMove,
  onMoveManualByOffset,
  onReload,
  onCancelOpening,
  onError,
  onRequestImport,
  onStartStory,
  onConfigureStartStory,
  onUseContent,
  onOpenConnections,
  onOpenModels,
  onOpenPromptLibrary,
  onOpenIllustrationGallery,
  onNewStory,
  onOpenGuide,
}: {
  library: Library;
  tab: PrimaryLibraryTab;
  query: string;
  onQueryChange: (value: string) => void;
  sort: LibrarySort;
  onSortChange: (sort: LibrarySort) => void;
  view: LibraryViewMode;
  onViewChange: (mode: LibraryViewMode) => void;
  cardRatio: LibraryCardRatio;
  onCardRatioChange: (ratio: LibraryCardRatio) => void;
  folder: FolderFilter;
  onFolderChange: (next: FolderFilter) => void;
  selecting: boolean;
  onSelectingChange: (next: boolean) => void;
  selectedIds: string[];
  onSelectedIdsChange: Dispatch<SetStateAction<string[]>>;
  selectionExitRef: RefObject<HTMLButtonElement | null>;
  loading: boolean;
  categoryEmpty: boolean;
  searching: boolean;
  sectioned: boolean;
  folders: LibraryFolder[];
  counts: Record<string, number>;
  folderCovers: Record<string, string[]>;
  categoryItemsCount: number;
  ordered: Content[];
  sections: LibraryCatalogSection[];
  visible: Content[];
  listOf: (id: string) => Content[];
  folderOf: (id: string) => string | null;
  organizer: ReturnType<typeof useLibraryOrganization>;
  folderEditor: ReturnType<typeof useLibraryFolderEditor>;
  itemDrag: ReturnType<typeof useLibraryItemDrag>;
  collapsedFolders: ReturnType<typeof useCollapsedFolders>;
  isCollapsed: (folderId: string) => boolean;
  mainAvailable?: boolean;
  chatCount?: number;
  onNavigateTab: (next: PrimaryLibraryTab) => void;
  onOpenContent: (
    item: Content,
    action?: 'edit' | 'clone' | 'configure-chat' | PrimaryLibraryTab
  ) => Promise<void>;
  onOpenNew: () => void;
  onStartMove: (items: LibraryItemKey[]) => void;
  onMoveManualByOffset: (item: Content, offset: -1 | 1) => void;
  onReload: () => Promise<void>;
  onCancelOpening: () => void;
  onError: (error: string | null) => void;
  onRequestImport: () => void;
  onStartStory?: (bot: Content) => void;
  onConfigureStartStory?: (bot: Content) => void;
  onUseContent?: (content: Content, role: PrimaryLibraryTab) => void;
  onOpenConnections?: () => void;
  onOpenModels?: () => void;
  onOpenPromptLibrary?: () => void;
  onOpenIllustrationGallery?: () => void;
  onNewStory?: () => void;
  onOpenGuide?: () => void;
}) {
  function toggleSelection(id: string) {
    onSelectedIdsChange((current) =>
      current.includes(id) ? current.filter((value) => value !== id) : [...current, id]
    );
  }

  function itemMenu(item: Content) {
    const list = listOf(item.id);
    return (
      <LibraryItemMenu title={`${item.title} 메뉴`}>
        <div className="action-menu-group">
          {tab === 'bot' && onConfigureStartStory && (
            <button
              type="button"
              className="secondary"
              disabled={loading}
              onClick={() => void onOpenContent(item, 'configure-chat')}
            >
              <NewChatIcon size={18} aria-hidden="true" />
              {'설정 후 새 채팅'}
            </button>
          )}
          <button
            type="button"
            className="secondary"
            disabled={loading}
            onClick={() => void onOpenContent(item, 'edit')}
          >
            <EditIcon size={18} aria-hidden="true" />
            {'편집'}
          </button>
          <button
            type="button"
            className="secondary"
            disabled={loading}
            onClick={() => void onOpenContent(item, 'clone')}
          >
            <CopyIcon size={18} aria-hidden="true" />
            {'복제'}
          </button>
        </div>
        <div className="action-menu-group">
          <button
            type="button"
            className="secondary"
            disabled={organizer.busy}
            onClick={() => onStartMove([{ kind: 'content', id: item.id }])}
          >
            <MoveIcon size={18} aria-hidden="true" />
            {'분류와 폴더 이동'}
          </button>
          {sort === 'manual' && (
            <>
              <button
                type="button"
                className="secondary"
                disabled={list[0]?.id === item.id}
                onClick={() => onMoveManualByOffset(item, -1)}
              >
                <UpIcon size={18} aria-hidden="true" />
                {'위로 이동'}
              </button>
              <button
                type="button"
                className="secondary"
                disabled={list.at(-1)?.id === item.id}
                onClick={() => onMoveManualByOffset(item, 1)}
              >
                <DownIcon size={18} aria-hidden="true" />
                {'아래로 이동'}
              </button>
            </>
          )}
        </div>
        <div className="action-menu-group">
          <DeleteButton
            endpoint={deletionEndpoints.deleteContent}
            params={{ id: item.id }}
            revision={item.revision}
            title={item.title}
            onDeleted={async () => {
              forgetBotStorage(item.id);
              onCancelOpening();
              await onReload();
            }}
            onError={onError}
          />
        </div>
      </LibraryItemMenu>
    );
  }

  function renderItem(item: Content) {
    return (
      <article
        className={view === 'cards' ? 'library-card library-portrait-card' : 'library-list-item'}
        key={item.id}
        data-library-item-id={item.id}
        data-has-portrait={item.kind === 'module' ? undefined : !!contentPortraitUrl(item)}
        data-selected={selecting && selectedIds.includes(item.id) ? 'true' : undefined}
        data-selecting={selecting ? 'true' : undefined}
        {...itemDrag.item(item.id)}
      >
        {selecting && (
          <label className="library-select-check">
            <span className="sr-only">{`${item.title} 선택`}</span>
            <SelectionCheckbox
              aria-label={`${item.title} 선택`}
              checked={selectedIds.includes(item.id)}
              onChange={(event) =>
                onSelectedIdsChange((current) =>
                  event.target.checked
                    ? [...current, item.id]
                    : current.filter((id) => id !== item.id)
                )
              }
            />
          </label>
        )}
        <button
          type="button"
          className="library-open-content"
          aria-label={`${item.title} ${String(selecting ? 'select' : 'edit') === 'select' ? '선택' : '편집'}`}
          aria-pressed={selecting ? selectedIds.includes(item.id) : undefined}
          onClick={() => (selecting ? toggleSelection(item.id) : void onOpenContent(item))}
          disabled={loading}
        >
          <ContentAvatar content={item} className="library-item-avatar" />
          <span className="library-item-copy">
            <strong title={item.title}>{item.title}</strong>
            {item.description && <span>{item.description}</span>}
            {searching && folder === 'all' && (
              <small className="library-result-folder">
                {folders.find((entry) => entry.id === folderOf(item.id))?.title ?? '미분류'}
              </small>
            )}
          </span>
        </button>
        {!selecting && tab === 'bot' && (onUseContent || onStartStory) && (
          <button
            type="button"
            className="secondary library-start-chat"
            disabled={loading}
            aria-label={`${item.title} 새 채팅`}
            onClick={() => void onOpenContent(item, 'bot')}
          >
            <NewChatIcon size={20} aria-hidden="true" />
            <span>{'새 채팅'}</span>
          </button>
        )}
        {!selecting && itemMenu(item)}
      </article>
    );
  }

  function renderItems(items: Content[]) {
    return (
      <div
        className={view === 'cards' ? 'library-cards library-portrait-cards' : 'library-list'}
        data-card-ratio={view === 'cards' ? cardRatio : undefined}
      >
        {items.map(renderItem)}
      </div>
    );
  }

  const selectedFolder = folders.find((item) => item.id === folder);
  const emptyHeading = searching
    ? '찾는 자료가 없어요'
    : selectedFolder
      ? '이 폴더는 비어 있어요'
      : !folders.length && !categoryItemsCount
        ? '아직 등록한 자료가 없어요.'
        : '';
  const showOnboarding =
    tab === 'bot' &&
    !query &&
    folder === 'all' &&
    !folders.length &&
    !categoryItemsCount &&
    !!onOpenGuide &&
    !!onOpenConnections &&
    !!onOpenModels &&
    !!onOpenPromptLibrary &&
    !!onNewStory;
  const emptyState =
    !ordered.length &&
    !!emptyHeading &&
    (showOnboarding ? (
      <div className="library-empty library-empty-onboarding">
        <OnboardingWelcome
          hasModels={library.models.length > 0}
          mainReady={!!mainAvailable}
          botCount={0}
          chatCount={chatCount ?? 0}
          onOpenConnections={onOpenConnections}
          onOpenModels={onOpenModels}
          onShowLibrary={() => {}}
          onImportRisu={onRequestImport}
          onOpenPromptLibrary={onOpenPromptLibrary}
          onNewStory={onNewStory}
          onOpenGuide={onOpenGuide}
        />
      </div>
    ) : (
      <div className="library-empty">
        <h2>{emptyHeading}</h2>
        {!query && folder === 'all' && (
          <p>
            {tab === 'bot'
              ? '첫 자료를 등록하거나 Risu 카드(.charx)를 가져와 작업실을 채워 보세요.'
              : '상단의 추가 버튼으로 첫 자료를 등록해 작업실을 채워 보세요.'}
          </p>
        )}
        {(query || folder !== 'all') && (
          <div className="library-empty-actions">
            {query && (
              <button type="button" className="secondary" onClick={() => onQueryChange('')}>
                {'검색 지우기'}
              </button>
            )}
            {folder !== 'all' && (
              <button type="button" className="secondary" onClick={() => onFolderChange('all')}>
                {'전체 보기'}
              </button>
            )}
            {!query && (
              <button type="button" onClick={onOpenNew}>
                <AddIcon size={20} aria-hidden="true" />
                {`${contentLabelKeys[tab]} 만들기`}
              </button>
            )}
          </div>
        )}
      </div>
    ));

  return (
    <>
      <ScrollStrip
        className="library-tabs"
        role="tablist"
        aria-label={'서재 분류'}
        onKeyDown={(event) => {
          if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
          event.preventDefault();
          const index = libraryTabs.findIndex((item) => item.id === tab);
          const next =
            event.key === 'Home'
              ? 0
              : event.key === 'End'
                ? libraryTabs.length - 1
                : (index + (event.key === 'ArrowRight' ? 1 : -1) + libraryTabs.length) %
                  libraryTabs.length;
          onNavigateTab(libraryTabs[next].id);
          (event.currentTarget.querySelectorAll('button')[next] as HTMLButtonElement).focus();
        }}
      >
        {libraryTabs.map((item) => (
          <button
            type="button"
            role="tab"
            id={`library-tab-${item.id}`}
            aria-controls="library-results"
            aria-selected={tab === item.id}
            tabIndex={tab === item.id ? 0 : -1}
            className="secondary"
            key={item.id}
            onClick={() => onNavigateTab(item.id)}
          >
            <item.icon size={18} aria-hidden="true" />
            {item.titleKey}
          </button>
        ))}
        {onOpenPromptLibrary && (
          <button
            type="button"
            role="tab"
            aria-selected={false}
            tabIndex={-1}
            className="secondary"
            onClick={onOpenPromptLibrary}
          >
            <PromptIcon size={18} aria-hidden="true" />
            {'프롬프트'}
          </button>
        )}
        {onOpenIllustrationGallery && (
          <button
            type="button"
            role="tab"
            id="library-tab-illustrations"
            aria-selected={false}
            tabIndex={-1}
            className="secondary"
            onClick={onOpenIllustrationGallery}
          >
            <IllustrationIcon size={18} aria-hidden="true" />
            {'삽화'}
          </button>
        )}
      </ScrollStrip>
      <div className="library-workspace">
        <div className="library-workspace-content">
          {(selecting || !categoryEmpty) && (
            <div className="library-toolbar">
              {selecting ? (
                <div className="library-bulk-toolbar" role="group" aria-label={'자료 선택 작업'}>
                  <span role="status">{`${formatNumber(Number(selectedIds.length))}개 선택`}</span>
                  <button
                    type="button"
                    className="secondary"
                    aria-label={'표시된 자료 전체 선택'}
                    onClick={() => onSelectedIdsChange(visible.map((item) => item.id))}
                  >
                    <SelectIcon size={18} aria-hidden="true" />
                    <span>{'전체 선택'}</span>
                  </button>
                  <button
                    type="button"
                    aria-label={'선택한 자료 이동'}
                    disabled={!selectedIds.length || organizer.busy}
                    onClick={() => onStartMove(selectedIds.map((id) => ({ kind: 'content', id })))}
                  >
                    <MoveIcon size={18} aria-hidden="true" />
                    <span>{'이동'}</span>
                  </button>
                  <button
                    type="button"
                    className="secondary"
                    ref={selectionExitRef}
                    onClick={() => {
                      onSelectedIdsChange([]);
                      onSelectingChange(false);
                    }}
                  >
                    {'완료'}
                  </button>
                </div>
              ) : (
                <>
                  <label className="library-search-field">
                    <SearchIcon size={20} aria-hidden="true" />
                    <span className="sr-only">{'서재 검색'}</span>
                    <input
                      type="search"
                      aria-label={'서재 검색'}
                      placeholder={'이름이나 설명으로 찾기'}
                      value={query}
                      onChange={(event) => onQueryChange(event.target.value)}
                    />
                  </label>
                  <label className="library-sort-field">
                    <SortIcon size={18} aria-hidden="true" />
                    <select
                      aria-label={'자료 정렬'}
                      value={sort}
                      onChange={(event) => onSortChange(event.target.value as LibrarySort)}
                    >
                      <option value="name">{'이름순'}</option>
                      <option value="name-desc">{'이름 역순'}</option>
                      <option value="manual">{'수동 정렬'}</option>
                    </select>
                  </label>
                  <div className="library-view-buttons" role="group" aria-label={'자료 보기'}>
                    <IconButton
                      icon={CardsIcon}
                      size={18}
                      label={'카드'}
                      title={'카드 보기'}
                      className="secondary"
                      aria-pressed={view === 'cards'}
                      onClick={() => onViewChange('cards')}
                    />
                    <IconButton
                      icon={ListIcon}
                      size={18}
                      label={'목록'}
                      title={'목록 보기'}
                      className="secondary"
                      aria-pressed={view === 'list'}
                      onClick={() => onViewChange('list')}
                    />
                  </div>
                  <LibraryItemMenu
                    title={'목록 관리'}
                    className="library-list-options"
                    icon={OptionsIcon}
                  >
                    <div className="library-list-options-body">
                      {view === 'cards' && (
                        <div className="library-card-ratio">
                          <span>{'카드 비율'}</span>
                          <div
                            className="library-ratio-buttons"
                            role="group"
                            aria-label={'카드 비율'}
                          >
                            {LIBRARY_CARD_RATIOS.map((ratio) => (
                              <button
                                type="button"
                                className="secondary"
                                key={ratio}
                                aria-label={`${ratio} 카드 비율`}
                                aria-pressed={cardRatio === ratio}
                                onClick={() => onCardRatioChange(ratio)}
                              >
                                {ratio}
                              </button>
                            ))}
                          </div>
                        </div>
                      )}
                      <button
                        type="button"
                        className="secondary"
                        onClick={() => {
                          onSelectingChange(true);
                          onSelectedIdsChange([]);
                        }}
                      >
                        <SelectIcon size={18} aria-hidden="true" />
                        {'선택'}
                      </button>
                    </div>
                  </LibraryItemMenu>
                </>
              )}
            </div>
          )}
          {!selecting && (
            <LibraryFolderChips
              category={tab}
              organizer={organizer}
              value={folder}
              onChange={onFolderChange}
              counts={counts}
              total={categoryItemsCount}
              editor={folderEditor}
              itemDrag={itemDrag}
            />
          )}
          {searching && !selecting && (
            <p className="library-result-count muted" role="status">
              {`검색 결과 ${formatNumber(Number(ordered.length))}개`}
            </p>
          )}
          <div
            id="library-results"
            role="tabpanel"
            aria-labelledby={`library-tab-${tab}`}
            className="library-results"
          >
            {selectedFolder ? (
              <LibraryFolderSection
                folder={selectedFolder}
                title={selectedFolder.title}
                count={counts[selectedFolder.id] ?? 0}
                covers={folderCovers[selectedFolder.id]}
                menu={
                  !selecting && (
                    <LibraryItemMenu title={`${selectedFolder.title} 폴더 메뉴`}>
                      {folderEditor.folderActions(selectedFolder)}
                    </LibraryItemMenu>
                  )
                }
              >
                {ordered.length > 0 && renderItems(ordered)}
                {emptyState}
              </LibraryFolderSection>
            ) : sectioned && folders.length ? (
              sections.map(({ folder: sectionFolder, items }) =>
                sectionFolder ? (
                  <LibraryFolderSection
                    key={sectionFolder.id}
                    folder={sectionFolder}
                    title={sectionFolder.title}
                    count={items.length}
                    covers={folderCovers[sectionFolder.id]}
                    collapsed={isCollapsed(sectionFolder.id)}
                    onToggle={() => collapsedFolders.toggle(sectionFolder.id)}
                    menu={
                      !selecting && (
                        <LibraryItemMenu title={`${sectionFolder.title} 폴더 메뉴`}>
                          {folderEditor.folderActions(sectionFolder)}
                        </LibraryItemMenu>
                      )
                    }
                    drop={itemDrag.folder(sectionFolder.id)}
                  >
                    {items.length ? (
                      renderItems(items)
                    ) : (
                      <p className="library-section-empty muted">{'이 폴더는 비어 있어요'}</p>
                    )}
                  </LibraryFolderSection>
                ) : (
                  <LibraryFolderSection
                    key="unfiled"
                    folder={null}
                    title={`미분류 ${contentLabelKeys[tab]}`}
                    count={items.length}
                    drop={itemDrag.folder(null)}
                  >
                    {renderItems(items)}
                  </LibraryFolderSection>
                )
              )
            ) : (
              <>
                {ordered.length > 0 && renderItems(ordered)}
                {emptyState}
              </>
            )}
          </div>
        </div>
      </div>
    </>
  );
}
