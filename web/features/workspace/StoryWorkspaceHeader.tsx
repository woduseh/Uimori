import { chatEndpoints } from '#contracts';
import {
  Activity,
  BookmarkCheck,
  BookOpen,
  BookOpenText,
  Check,
  ChevronDown,
  Compass,
  DatabaseBackup,
  GitFork,
  ListTree,
  Maximize,
  Minimize,
  SlidersHorizontal,
  Type,
} from 'lucide-react';
import { ActionMenu } from '../../ui/ActionMenu.js';
import { downloadArchive } from '../settings/archive-download.js';
import { DeleteButton } from '../../ui/DeleteButton.js';
import { IconButton } from '../../ui/IconButton.js';
import { forgetChatStorage } from '../../lib/storage-keys.js';
import { HelperIcon, IllustrationIcon, PinIcon } from '../../ui/ui-icons.js';
import {
  ChatModelPicker,
  ChatSettingsPanel,
  DirectingPanel,
  HelperPanel,
  IllustrationGallery,
  IllustrationPresetPicker,
  OutlinePanel,
} from './deferred-panels.js';
import { usePresentation } from './PresentationContext.js';
import { useFocusReading, useScenePosition } from './SceneNavContext.js';
import { useStoryContext, useStoryScroll } from './StoryContext.js';
import { useWorkspaceActions, useWorkspaceNavState } from './WorkspaceNavContext.js';
import { MobileNavigationButton } from './WorkspaceNavigation.js';

export function StoryWorkspaceHeader() {
  const {
    s,
    sceneCount,
    optionsDirty,
    optionsBusy,
    mainDescription,
    mainShortDescription,
    promptAvailable,
  } = useStoryContext();
  const { worldStatusLabel } = useStoryScroll();
  const { compact } = usePresentation();
  const { focus, setFocus } = useFocusReading();
  const { scenePosition, sceneListOpener, setSceneList } = useScenePosition();
  const { state, directingVisible, helperOpen, outlineSidecarVisible, outlineSidecarAvailable } =
    useWorkspaceNavState();
  const actions = useWorkspaceActions();

  const pinned = s.detail?.profile?.pinned;
  const currentChat = s.detail?.chat;
  const branchRootId = currentChat?.forkedFromChatId ?? currentChat?.id;
  const branchFamily = (() => {
    if (!currentChat || !branchRootId) return [];
    const related = s.chats.filter(
      (chat) =>
        chat.id === currentChat.id ||
        chat.id === branchRootId ||
        chat.forkedFromChatId === branchRootId ||
        chat.forkedFromChatId === currentChat.id
    );
    const deduped = new Map(related.map((chat) => [chat.id, chat]));
    return [...deduped.values()].sort((a, b) =>
      a.id === branchRootId ? -1 : b.id === branchRootId ? 1 : 0
    );
  })();
  const hasOriginBranch = branchFamily.some((chat) => chat.forkedFromChatId === branchRootId);
  const currentPrompt = s.currentPrompt;
  const promptPinState = pinned?.mainPromptPresetId
    ? promptAvailable
      ? 'pinned'
      : 'unavailable'
    : 'none';

  const chatContext = !s.bot?.title
    ? ''
    : s.bot.title !== s.detail?.chat.title
      ? `${s.bot.title}${s.persona ? `, 페르소나 ${s.persona.title}` : ''}`
      : s.persona
        ? `페르소나 ${s.persona.title}`
        : '';

  const mainModelChip = (
    <button
      type="button"
      className="model-chip secondary"
      aria-haspopup="dialog"
      aria-expanded={state.modal.kind === 'model'}
      disabled={
        !s.detail?.profile ||
        !s.library ||
        s.profileDirty ||
        optionsDirty ||
        optionsBusy ||
        s.hasPendingRequest
      }
      aria-label={`현재 본문 모델: ${mainDescription}${pinned?.mainModel ? ', 이 채팅 고정' : ''}${promptPinState === 'pinned' ? ', 창작 프롬프트 이 채팅 고정' : promptPinState === 'unavailable' ? ', 창작 프롬프트 사용 불가' : ''}`}
      title={
        pinned?.mainModel || pinned?.mainPromptPresetId
          ? `${mainDescription}${pinned.mainModel ? ', 본문 모델 이 채팅 고정' : ''}${pinned.mainPromptPresetId ? `, 창작 프롬프트 이 채팅 고정: ${currentPrompt?.title ?? '사용 불가'}` : ''}. 본문 모델 선택`
          : '이 채팅의 본문 모델 선택'
      }
      onPointerEnter={() => ChatModelPicker.preload()}
      onFocus={() => ChatModelPicker.preload()}
      onClick={actions.openModelPicker}
    >
      {(pinned?.mainModel || pinned?.mainPromptPresetId) && (
        <PinIcon size={12} aria-hidden="true" />
      )}
      <span>
        {`${compact ? mainShortDescription : mainDescription}${promptAvailable ? '' : ', 프롬프트 사용 불가'}`}
      </span>
    </button>
  );

  return (
    <header className="workspace-header">
      <MobileNavigationButton />
      <div className="header-title">
        <h1>
          {s.detail?.chat.title || 'Uimori'}
          {compact && !focus && sceneCount > 0 && (
            <ChevronDown size={14} aria-hidden="true" className="header-title-caret" />
          )}
        </h1>
        {(chatContext || (compact && !focus && scenePosition?.scope === s.viewKey)) && (
          <small className="header-reading-context">
            {compact && !focus && scenePosition?.scope === s.viewKey && (
              <span className="header-scene-position">{scenePosition.label}</span>
            )}
            {chatContext && <span className="header-chat-context">{chatContext}</span>}
          </small>
        )}
        {compact && !focus && s.selected && sceneCount > 0 && (
          <button
            type="button"
            ref={sceneListOpener}
            className="header-title-hit"
            aria-label={'장면 목록 열기'}
            title={'장면 목록'}
            onClick={() => setSceneList(true)}
          />
        )}
      </div>
      <div className="header-actions">
        {s.selected && s.destination === 'story' && (
          <>
            {branchFamily.length > 1 && (
              <ActionMenu
                label={`갈림길 전환 (${branchFamily.length}개)`}
                className="branch-switcher"
                viewport
                summary={
                  <>
                    <GitFork size={compact ? 15 : 14} aria-hidden="true" />
                    {!compact && <span className="branch-switcher-label">{'갈림길'}</span>}
                    <span className="branch-switcher-count">{branchFamily.length}</span>
                    {!compact && (
                      <ChevronDown size={13} aria-hidden="true" className="branch-switcher-caret" />
                    )}
                  </>
                }
              >
                <div className="action-menu-group" role="group" aria-label={'갈림길 전환'}>
                  <span className="action-menu-heading">
                    <span>{'갈림길 전환'}</span>
                    <span className="branch-switcher-heading-count">{branchFamily.length}</span>
                  </span>
                  {branchFamily.map((chat) => {
                    const isCurrent = chat.id === s.selected;
                    const isOrigin = hasOriginBranch && chat.id === branchRootId;
                    return (
                      <button
                        key={chat.id}
                        type="button"
                        className={`secondary branch-switcher-option${isCurrent ? ' is-current' : ''}`}
                        aria-current={isCurrent ? 'true' : undefined}
                        onClick={() => {
                          if (chat.id !== s.selected) actions.selectChat(chat.id);
                        }}
                      >
                        <span className="branch-switcher-option-copy">
                          <span className="branch-switcher-option-title">{chat.title}</span>
                          {isOrigin && <span className="branch-switcher-origin">{'원본'}</span>}
                        </span>
                        {isCurrent && (
                          <Check size={16} aria-hidden="true" className="branch-switcher-check" />
                        )}
                      </button>
                    );
                  })}
                </div>
              </ActionMenu>
            )}
            {!compact && (
              <button
                type="button"
                className="secondary world-status-chip"
                data-testid="world-hub-button"
                aria-pressed={directingVisible}
                aria-controls="directing-panel"
                title={worldStatusLabel ? `디렉팅 보드: ${worldStatusLabel}` : '디렉팅 보드 열기'}
                onPointerEnter={() => DirectingPanel.preload()}
                onFocus={() => DirectingPanel.preload()}
                onClick={() =>
                  directingVisible
                    ? actions.closeSidePanel('directing')
                    : actions.showSidePanel('directing')
                }
              >
                <Compass size={15} aria-hidden="true" />
                <span>{worldStatusLabel || '디렉팅'}</span>
              </button>
            )}
            {!compact && mainModelChip}
            {!compact && <span className="header-actions-divider" aria-hidden="true" />}
            {!compact && (
              <IconButton
                label={'도우미'}
                icon={HelperIcon}
                aria-pressed={helperOpen}
                aria-controls="helper-panel"
                onPointerEnter={() => HelperPanel.preload()}
                onFocus={() => HelperPanel.preload()}
                onClick={() =>
                  helperOpen ? actions.closeHelper() : actions.showSidePanel('helper')
                }
              />
            )}
            {!compact && s.detail && (
              <IconButton
                label={'플롯'}
                icon={ListTree}
                aria-pressed={outlineSidecarVisible}
                aria-controls="outline-panel"
                onPointerEnter={() => OutlinePanel.preload()}
                onFocus={() => OutlinePanel.preload()}
                onClick={() =>
                  outlineSidecarVisible
                    ? actions.closeSidePanel()
                    : outlineSidecarAvailable
                      ? actions.showSidePanel('outline')
                      : actions.openOutlineWorkspace()
                }
              />
            )}
            {focus && (
              <IconButton
                label={'집중 읽기 종료'}
                icon={Minimize}
                size={19}
                onClick={() => setFocus(false)}
              />
            )}
            {!compact && (
              <IconButton
                label={'채팅 설정'}
                icon={SlidersHorizontal}
                onPointerEnter={() => ChatSettingsPanel.preload()}
                onFocus={() => ChatSettingsPanel.preload()}
                onClick={() => actions.openChatSettings()}
              />
            )}
            <ActionMenu label={'채팅 메뉴'} className="chat-menu" viewport>
              <div className="action-menu-group" role="group" aria-label={'읽기'}>
                <span className="action-menu-heading">{'읽기'}</span>
                <button
                  type="button"
                  className="secondary"
                  onClick={(event) => {
                    actions.fromChatMenu(event);
                    actions.openReadingSettings();
                  }}
                >
                  <Type size={18} aria-hidden="true" />
                  {'읽기 설정'}
                </button>
                {!focus && (
                  <button type="button" className="secondary" onClick={() => setFocus(true)}>
                    <Maximize size={18} aria-hidden="true" />
                    {'집중 읽기'}
                  </button>
                )}
              </div>
              <div className="action-menu-group" role="group" aria-label={'창작 도구'}>
                <span className="action-menu-heading">{'창작 도구'}</span>
                {compact && (
                  <>
                    <button
                      type="button"
                      className="secondary"
                      aria-label={'디렉팅 보드 열기'}
                      onClick={(event) => {
                        actions.fromChatMenu(event);
                        actions.showSidePanel('directing');
                      }}
                    >
                      <Compass size={18} aria-hidden="true" />
                      {'디렉팅 보드'}
                    </button>
                    <button
                      type="button"
                      className="secondary"
                      aria-label={'채팅 설정'}
                      onClick={(event) => {
                        actions.fromChatMenu(event);
                        actions.openChatSettings();
                      }}
                    >
                      <SlidersHorizontal size={18} aria-hidden="true" />
                      {'채팅 설정'}
                    </button>
                    <button
                      type="button"
                      className="secondary"
                      aria-label={'도우미 열기'}
                      aria-expanded={helperOpen}
                      aria-controls="helper-panel"
                      onClick={() => actions.showSidePanel('helper')}
                    >
                      <HelperIcon size={18} aria-hidden="true" />
                      {'도우미'}
                    </button>
                  </>
                )}
                {s.detail && (
                  <>
                    <button
                      type="button"
                      className="secondary"
                      onClick={(event) => {
                        actions.fromChatMenu(event);
                        actions.openOutlineWorkspace();
                      }}
                    >
                      <ListTree size={18} aria-hidden="true" />
                      {'플롯'}
                    </button>
                    <button
                      type="button"
                      className="secondary"
                      data-testid="chat-menu-illustration-gallery"
                      onPointerEnter={() => IllustrationGallery.preload()}
                      onFocus={() => IllustrationGallery.preload()}
                      onClick={(event) => {
                        actions.fromChatMenu(event);
                        actions.showLibrary('illustrations', s.detail!.chat.id);
                      }}
                    >
                      <IllustrationIcon size={18} aria-hidden="true" />
                      {'이 채팅 삽화 갤러리'}
                    </button>
                  </>
                )}
                <button
                  type="button"
                  className="secondary"
                  onPointerEnter={() => IllustrationPresetPicker.preload()}
                  onFocus={() => IllustrationPresetPicker.preload()}
                  onClick={(event) => {
                    actions.fromChatMenu(event);
                    actions.openIllustrationPresetPicker();
                  }}
                >
                  <IllustrationIcon size={18} aria-hidden="true" />
                  {'삽화 프리셋'}
                </button>
                <button
                  type="button"
                  className="secondary"
                  onClick={(event) => {
                    actions.fromChatMenu(event);
                    actions.openChatSettings('guide');
                  }}
                >
                  <BookOpen size={18} aria-hidden="true" />
                  {'원작 참고'}
                </button>
                <button
                  type="button"
                  className="secondary"
                  onClick={(event) => {
                    actions.fromChatMenu(event);
                    actions.openTasks();
                  }}
                >
                  <Activity size={18} aria-hidden="true" />
                  {'작업 현황'}
                </button>
              </div>
              <div className="action-menu-group" role="group" aria-label={'복사와 내보내기'}>
                <span className="action-menu-heading">{'복사와 내보내기'}</span>
                <button
                  type="button"
                  className="secondary"
                  aria-label={'새 채팅으로 분기'}
                  disabled={
                    !s.sources.length || s.forking.some((key) => key.startsWith(`${s.selected}:`))
                  }
                  onClick={() => {
                    const source = s.sources.at(-1);
                    if (source) void s.fork(source.id);
                  }}
                >
                  <GitFork size={18} aria-hidden="true" />
                  {'새 채팅으로 분기'}
                </button>
                <button
                  type="button"
                  className="secondary"
                  disabled={!sceneCount}
                  onClick={(event) => {
                    actions.fromChatMenu(event);
                    actions.openChatTool('handover');
                  }}
                >
                  <BookmarkCheck size={18} aria-hidden="true" />
                  {'에피소드 기억 박제 & 새 세션'}
                </button>
                <button
                  type="button"
                  className="secondary"
                  disabled={!sceneCount}
                  onClick={() => actions.openChatTool('export')}
                >
                  <BookOpenText size={18} aria-hidden="true" />
                  {'원고 내보내기'}
                </button>
                <button
                  type="button"
                  className="secondary"
                  aria-label={'채팅 백업 받기'}
                  title={'원문, 자료, 이미지, 실행 기록을 새 채팅으로 복원할 수 있는 백업을 받아요'}
                  onClick={() => {
                    const chatId = s.selected;
                    const title = s.chats.find((chat) => chat.id === chatId)?.title ?? 'chat';
                    void downloadArchive(
                      `/chats/${chatId}/backup-archive`,
                      `${title.replace(/[\\/:*?"<>|]/g, '_')}.chat.uimori`
                    ).catch((error: Error) => s.setError(error));
                  }}
                >
                  <DatabaseBackup size={18} aria-hidden="true" />
                  {'채팅 백업 받기'}
                </button>
              </div>
              <div className="action-menu-group" role="group" aria-label={'채팅 관리'}>
                {s.detail && (
                  <DeleteButton
                    endpoint={chatEndpoints.deleteChat}
                    params={{ chatId: s.detail.chat.id }}
                    title={s.detail.chat.title}
                    label={'채팅 삭제'}
                    confirmLabel={'영구 삭제'}
                    description={
                      '이 채팅을 영구 삭제해요. 실행 중인 작업은 먼저 취소하거나 완료해 주세요.'
                    }
                    disabled={!!s.active}
                    onError={s.setError}
                    onDeleted={() => {
                      forgetChatStorage(s.selected!);
                      return s.loadChats();
                    }}
                  />
                )}
              </div>
            </ActionMenu>
          </>
        )}
      </div>
    </header>
  );
}
