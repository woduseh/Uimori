import { chatEndpoints } from '#contracts';
import { Compass, PinOff } from 'lucide-react';
import { type MouseEvent, useId, useMemo, useState } from 'react';
import type { NativeFigureScale } from '../../../core/native-work.js';
import { resolveChatBranchFamily } from '../../../core/chat-branch-family.js';
import '../../ui/tooltip.css';
import { callEndpoint } from '../../lib/api.js';
import { useAction } from '../../lib/useAction.js';
import { ActionMenu } from '../../ui/ActionMenu.js';
import { Switch } from '../../ui/BooleanControls.js';
import { SegmentedControl } from '../../ui/SegmentedControl.js';
import { downloadArchive } from '../settings/archive-download.js';
import { ChatTitleDialog } from '../story/ChatActionMenu.js';
import { DeleteButton } from '../../ui/DeleteButton.js';
import { Dialog } from '../../ui/Dialog.js';
import { IconButton } from '../../ui/IconButton.js';
import { forgetChatStorage } from '../../lib/storage-keys.js';
import type { ReaderVisualDensityChoice } from '../reader/visuals/visual-state.js';
import {
  ActivityIcon,
  BackupIcon,
  BranchIcon,
  CheckIcon,
  DirectingIcon,
  DisplayIcon,
  DropdownIcon,
  EditIcon,
  ExportBookIcon,
  FocusEnterIcon,
  FocusExitIcon,
  HelperIcon,
  ImagesIcon,
  ListIcon,
  OptionsIcon,
  PinIcon,
  ReadingFontIcon,
} from '../../ui/ui-icons.js';
import {
  ChatModelPicker,
  ChatSettingsPanel,
  DirectingPanel,
  HelperPanel,
  IllustrationGallery,
  ReadingSettingsContent,
  TasksPanel,
} from './deferred-panels.js';
import { usePresentation } from './PresentationContext.js';
import { useFocusReading } from './FocusReadingContext.js';
import { useScenePosition } from './ScenePositionContext.js';
import { useDirectingStatusLabel } from './StoryBoardContext.js';
import { useStoryContext } from './StoryContext.js';
import { useWorkspaceActions, useWorkspaceNavState } from './WorkspaceNavContext.js';
import { MobileNavigationButton } from './WorkspaceNavigation.js';
import './branch-switcher.css';

function closeChatMenu(event: MouseEvent<HTMLButtonElement>, focusSummary = false) {
  const menu = event.currentTarget.closest<HTMLDetailsElement>('.action-menu');
  if (!menu) return;
  menu.open = false;
  if (focusSummary) menu.querySelector('summary')?.focus();
}

export function StoryWorkspaceHeader() {
  const {
    story,
    sceneCount,
    optionsDirty,
    optionsBusy,
    mainDescription,
    mainShortDescription,
    promptAvailable,
  } = useStoryContext();
  const directingStatusLabel = useDirectingStatusLabel();
  const {
    compact,
    visualDensity,
    setVisualDensity,
    visualScale,
    setVisualScale,
    workDesignEnabled,
    setWorkDesignEnabled,
  } = usePresentation();
  const { focus, setFocus } = useFocusReading();
  const { scenePosition, sceneListOpener, setSceneList, setProgressHost } = useScenePosition();
  const { state, directingVisible, helperOpen } = useWorkspaceNavState();
  const showSceneList = compact && story.selected && sceneCount > 0;
  const directingTooltipId = useId();
  const actions = useWorkspaceActions();

  const pinned = story.detail?.profile?.pinned;
  const currentChat = story.detail?.chat;
  const [branchBackupNoticeOpen, setBranchBackupNoticeOpen] = useState(false);
  const [renamingChat, setRenamingChat] = useState(false);
  const pinAction = useAction({
    fallbackError: '채팅 고정을 바꾸지 못했어요.',
    onError: story.setError,
  });
  const hasOtherBranches = Object.keys(story.detail?.reader.branchTree ?? {}).length > 0;
  const downloadChatBackup = () => {
    const chatId = story.selected;
    if (!chatId) return;
    const title = story.chats.find((chat) => chat.id === chatId)?.title ?? 'chat';
    void downloadArchive(
      `/chats/${chatId}/backup-archive`,
      `${title.replace(/[\\/:*?"<>|]/g, '_')}.chat.uimori`
    ).catch((error: Error) => story.setError(error));
  };
  const branchFamily = useMemo(
    () => resolveChatBranchFamily(story.chats, currentChat),
    [story.chats, currentChat]
  );
  const hasOriginBranch = branchFamily.some((entry) => entry.isOrigin);
  const currentPrompt = story.currentPrompt;
  const promptPinState = pinned?.mainPromptPresetId
    ? promptAvailable
      ? 'pinned'
      : 'unavailable'
    : 'none';

  const chatContext = !story.bot?.title
    ? ''
    : story.bot.title !== story.detail?.chat.title
      ? `${story.bot.title}${story.persona ? `, 페르소나 ${story.persona.title}` : ''}`
      : story.persona
        ? `페르소나 ${story.persona.title}`
        : '';

  const mainModelChip = (
    <button
      type="button"
      className="model-chip secondary"
      aria-haspopup="dialog"
      aria-expanded={state.modal.kind === 'model'}
      disabled={
        !story.detail?.profile ||
        !story.library ||
        story.profileDirty ||
        optionsDirty ||
        optionsBusy ||
        story.hasPendingRequest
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
        <h1 title={currentChat?.title}>
          <span>{currentChat?.title || 'Uimori'}</span>
          {showSceneList && (
            <DropdownIcon size={14} aria-hidden="true" className="header-title-caret" />
          )}
        </h1>
        {((!focus && chatContext) || showSceneList) && (
          <small className="header-reading-context">
            {showSceneList && (
              <>
                {scenePosition?.scope === story.viewKey && (
                  <span className="header-scene-position">{scenePosition.label}</span>
                )}
                <span className="header-scene-progress" ref={setProgressHost} />
              </>
            )}
            {!focus && chatContext && <span className="header-chat-context">{chatContext}</span>}
          </small>
        )}
        {showSceneList && (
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
        {story.selected && story.destination === 'story' && (
          <>
            {!focus && branchFamily.length > 1 && (
              <ActionMenu
                label={`갈림길 전환 (${branchFamily.length}개)`}
                className="branch-switcher"
                summary={
                  <span className="branch-switcher-summary" aria-hidden="true">
                    <BranchIcon size={16} />
                    <span className="branch-switcher-label">{'갈림길'}</span>
                    <span className="branch-switcher-count">{branchFamily.length}</span>
                    <DropdownIcon size={14} className="branch-switcher-caret" />
                  </span>
                }
              >
                <div className="action-menu-group" role="group" aria-label={'갈림길 전환'}>
                  <span className="action-menu-heading">
                    <span>{'갈림길 전환'}</span>
                    <span className="branch-switcher-heading-count">{branchFamily.length}</span>
                  </span>
                  {branchFamily.map(({ chat, depth, isOrigin, parentTitle }) => {
                    const isCurrent = chat.id === story.selected;
                    const meta = isOrigin
                      ? '원본'
                      : parentTitle && (depth >= 2 || !hasOriginBranch)
                        ? `${parentTitle}에서 분기`
                        : null;
                    return (
                      <button
                        key={chat.id}
                        type="button"
                        className={`secondary branch-switcher-option${isCurrent ? ' is-current' : ''}`}
                        aria-current={isCurrent ? 'true' : undefined}
                        onClick={() => {
                          if (chat.id !== story.selected) actions.selectChat(chat.id);
                        }}
                      >
                        <span className="branch-switcher-option-copy">
                          <span className="branch-switcher-option-title">{chat.title}</span>
                          {meta && <span className="branch-switcher-meta">{meta}</span>}
                        </span>
                        {isCurrent && (
                          <CheckIcon
                            size={16}
                            aria-hidden="true"
                            className="branch-switcher-check"
                          />
                        )}
                      </button>
                    );
                  })}
                </div>
              </ActionMenu>
            )}
            {!compact && !focus && story.detail?.reader.isNativeWork && (
              <ActionMenu
                label={'화면 연출 설정'}
                className="branch-switcher visual-quick-menu"
                summary={
                  <span className="branch-switcher-summary" aria-hidden="true">
                    <DisplayIcon size={16} />
                    <span className="branch-switcher-label">{'화면 연출'}</span>
                    <DropdownIcon size={14} className="branch-switcher-caret" />
                  </span>
                }
              >
                <div className="visual-quick-controls" data-testid="visual-quick-controls">
                  <div className="visual-quick-row">
                    <span className="visual-quick-label">{'화면 연출'}</span>
                    <SegmentedControl<ReaderVisualDensityChoice>
                      label={'화면 연출'}
                      testId="quick-visual-density"
                      size="compact"
                      scroll
                      valueAttr="data-keep-open"
                      value={visualDensity}
                      options={[
                        { value: 'work', label: '작품 기본' },
                        { value: 'off', label: '끄기' },
                        { value: 'subtle', label: '은은하게' },
                        { value: 'expressive', label: '풍부하게' },
                        { value: 'vn', label: 'VN 무대' },
                      ]}
                      onChange={setVisualDensity}
                    />
                  </div>
                  <div className="visual-quick-row">
                    <span className="visual-quick-label">{'이미지 크기'}</span>
                    <SegmentedControl<NativeFigureScale>
                      label={'이미지 크기'}
                      testId="quick-visual-scale"
                      size="compact"
                      fullWidth
                      valueAttr="data-keep-open"
                      value={visualScale}
                      options={[
                        { value: 'sm', label: '작게' },
                        { value: 'md', label: '보통' },
                        { value: 'lg', label: '크게' },
                      ]}
                      onChange={setVisualScale}
                    />
                  </div>
                  <label className="visual-quick-row-inline">
                    <span className="visual-quick-label">{'작품 고유 디자인'}</span>
                    <Switch
                      aria-label={'작품 고유 디자인'}
                      data-testid="quick-work-design-toggle"
                      checked={workDesignEnabled}
                      onChange={(event) => setWorkDesignEnabled(event.target.checked)}
                    />
                  </label>
                </div>
              </ActionMenu>
            )}
            {!compact && !focus && (
              <button
                type="button"
                className="secondary world-status-chip"
                data-testid="directing-panel-button"
                aria-pressed={directingVisible}
                aria-controls="directing-panel"
                {...{ interestfor: directingTooltipId }}
                onPointerEnter={() => DirectingPanel.preload()}
                onFocus={() => DirectingPanel.preload()}
                onClick={() =>
                  directingVisible
                    ? actions.closeSidePanel('directing')
                    : actions.showSidePanel('directing')
                }
              >
                <DirectingIcon size={16} aria-hidden="true" />
                <span>{directingStatusLabel || '디렉팅'}</span>
                <span id={directingTooltipId} className="ui-tooltip" popover="hint" role="tooltip">
                  {directingStatusLabel ? `디렉팅 보드: ${directingStatusLabel}` : '디렉팅 보드'}
                </span>
              </button>
            )}
            {!compact && !focus && mainModelChip}
            {!compact && !focus && <span className="header-actions-divider" aria-hidden="true" />}
            {!compact && !focus && (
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
            {focus && (
              <IconButton
                label={'집중 읽기 종료'}
                icon={FocusExitIcon}
                size={20}
                onClick={() => setFocus(false)}
              />
            )}
            {!compact && !focus && (
              <IconButton
                label={'채팅 설정'}
                icon={OptionsIcon}
                onPointerEnter={() => ChatSettingsPanel.preload()}
                onFocus={() => ChatSettingsPanel.preload()}
                onClick={() => actions.openChatSettings()}
              />
            )}
            <ActionMenu label={'채팅 메뉴'} className="chat-menu">
              {compact || focus ? (
                <div className="chat-menu-quick-grid" role="group" aria-label={'빠른 도구'}>
                  <button
                    type="button"
                    className="secondary chat-menu-quick-tile"
                    data-testid="chat-menu-directing-panel"
                    aria-label={'디렉팅 보드 열기'}
                    onPointerEnter={() => DirectingPanel.preload()}
                    onFocus={() => DirectingPanel.preload()}
                    onClick={(event) => {
                      closeChatMenu(event);
                      actions.showSidePanel('directing');
                    }}
                  >
                    <DirectingIcon size={20} aria-hidden="true" />
                    <span>{'디렉팅 보드'}</span>
                  </button>
                  <button
                    type="button"
                    className="secondary chat-menu-quick-tile"
                    aria-label={'도우미 열기'}
                    aria-expanded={helperOpen}
                    aria-controls="helper-panel"
                    onPointerEnter={() => HelperPanel.preload()}
                    onFocus={() => HelperPanel.preload()}
                    onClick={() => actions.showSidePanel('helper')}
                  >
                    <HelperIcon size={20} aria-hidden="true" />
                    <span>{'도우미'}</span>
                  </button>
                  <button
                    type="button"
                    className="secondary chat-menu-quick-tile"
                    aria-label={'채팅 설정'}
                    onPointerEnter={() => ChatSettingsPanel.preload()}
                    onFocus={() => ChatSettingsPanel.preload()}
                    onClick={(event) => {
                      actions.fromChatMenu(event);
                      actions.openChatSettings();
                    }}
                  >
                    <OptionsIcon size={20} aria-hidden="true" />
                    <span>{'채팅 설정'}</span>
                  </button>
                  <button
                    type="button"
                    className="secondary chat-menu-quick-tile"
                    onPointerEnter={() => ReadingSettingsContent.preload()}
                    onFocus={() => ReadingSettingsContent.preload()}
                    onClick={(event) => {
                      actions.fromChatMenu(event);
                      actions.openReadingSettings();
                    }}
                  >
                    <ReadingFontIcon size={20} aria-hidden="true" />
                    <span>{'읽기 설정'}</span>
                  </button>
                </div>
              ) : (
                <div className="action-menu-group" role="group" aria-label={'읽기'}>
                  <span className="action-menu-heading">{'읽기'}</span>
                  <button
                    type="button"
                    className="secondary"
                    onPointerEnter={() => ReadingSettingsContent.preload()}
                    onFocus={() => ReadingSettingsContent.preload()}
                    onClick={(event) => {
                      actions.fromChatMenu(event);
                      actions.openReadingSettings();
                    }}
                  >
                    <ReadingFontIcon size={18} aria-hidden="true" />
                    {'읽기 설정'}
                  </button>
                  <button type="button" className="secondary" onClick={actions.startFocusReading}>
                    <FocusEnterIcon size={18} aria-hidden="true" />
                    {'집중 읽기'}
                  </button>
                </div>
              )}
              <div className="action-menu-group" role="group" aria-label={'창작 도구'}>
                <span className="action-menu-heading">{'창작 도구'}</span>
                {compact && !focus && (
                  <button type="button" className="secondary" onClick={actions.startFocusReading}>
                    <FocusEnterIcon size={18} aria-hidden="true" />
                    {'집중 읽기'}
                  </button>
                )}
                {story.detail?.reader.risuOnboarding && (
                  <button
                    type="button"
                    className="secondary"
                    data-testid="chat-menu-risu-onboarding"
                    onClick={(event) => {
                      actions.fromChatMenu(event);
                      actions.openChatTool('onboarding');
                    }}
                  >
                    <Compass size={18} aria-hidden="true" />
                    {'캐릭터 온보딩'}
                  </button>
                )}
                {story.detail && sceneCount > 0 && (
                  <button
                    type="button"
                    className="secondary"
                    data-testid="chat-menu-scene-list"
                    onClick={(event) => {
                      closeChatMenu(event, true);
                      setSceneList(true);
                    }}
                  >
                    <ListIcon size={18} aria-hidden="true" />
                    {'장면 목록 및 책갈피'}
                  </button>
                )}
                {story.detail && (
                  <button
                    type="button"
                    className="secondary"
                    data-testid="chat-menu-illustration-gallery"
                    onPointerEnter={() => IllustrationGallery.preload()}
                    onFocus={() => IllustrationGallery.preload()}
                    onClick={(event) => {
                      closeChatMenu(event);
                      actions.showLibrary('illustrations', story.detail!.chat.id);
                    }}
                  >
                    <ImagesIcon size={18} aria-hidden="true" />
                    {'이 채팅 삽화 갤러리'}
                  </button>
                )}
                <button
                  type="button"
                  className="secondary"
                  onPointerEnter={() => TasksPanel.preload()}
                  onFocus={() => TasksPanel.preload()}
                  onClick={(event) => {
                    actions.fromChatMenu(event);
                    actions.openTasks();
                  }}
                >
                  <ActivityIcon size={18} aria-hidden="true" />
                  {'작업 현황'}
                </button>
                <button
                  type="button"
                  className="secondary"
                  data-testid="chat-menu-activity-notifications"
                  onClick={(event) => {
                    actions.fromChatMenu(event);
                    actions.openActivityNotifications();
                  }}
                >
                  <ActivityIcon size={18} aria-hidden="true" />
                  {'작업 알림'}
                </button>
              </div>
              <div className="action-menu-group" role="group" aria-label={'복사와 내보내기'}>
                <span className="action-menu-heading">{'복사와 내보내기'}</span>
                <button
                  type="button"
                  className="secondary"
                  aria-label={'새 채팅으로 분기'}
                  disabled={
                    !story.sources.length ||
                    story.forking.some((key) => key.startsWith(`${story.selected}:`))
                  }
                  onClick={() => {
                    const source = story.sources.at(-1);
                    if (source) void story.fork(source.id);
                  }}
                >
                  <BranchIcon size={18} aria-hidden="true" />
                  {'새 채팅으로 분기'}
                </button>
                <button
                  type="button"
                  className="secondary"
                  disabled={!sceneCount}
                  onClick={() => actions.openChatTool('export')}
                >
                  <ExportBookIcon size={18} aria-hidden="true" />
                  {'원고 내보내기'}
                </button>
                <button
                  type="button"
                  className="secondary"
                  aria-label={'채팅 백업 받기'}
                  onClick={(event) => {
                    if (hasOtherBranches) {
                      closeChatMenu(event, true);
                      setBranchBackupNoticeOpen(true);
                      return;
                    }
                    downloadChatBackup();
                  }}
                >
                  <BackupIcon size={18} aria-hidden="true" />
                  {'채팅 백업 받기'}
                </button>
              </div>
              <div className="action-menu-group" role="group" aria-label={'채팅 관리'}>
                {story.detail && (
                  <>
                    <button
                      type="button"
                      className="secondary"
                      onClick={(event) => {
                        closeChatMenu(event, true);
                        setRenamingChat(true);
                      }}
                    >
                      <EditIcon size={18} aria-hidden="true" />
                      {'제목 변경'}
                    </button>
                    <button
                      type="button"
                      className="secondary"
                      disabled={pinAction.busy}
                      onClick={(event) => {
                        const targetChat = story.detail!.chat;
                        const menu =
                          event.currentTarget.closest<HTMLDetailsElement>('.action-menu');
                        void pinAction.run(async () => {
                          await callEndpoint(chatEndpoints.pinChat, {
                            chatId: targetChat.id,
                            pinned: !targetChat.pinnedAt,
                          });
                          if (menu) menu.open = false;
                          await story.loadChats();
                          await story.refresh(targetChat.id);
                        });
                      }}
                    >
                      {story.detail.chat.pinnedAt ? (
                        <PinOff size={18} aria-hidden="true" />
                      ) : (
                        <PinIcon size={18} aria-hidden="true" />
                      )}
                      {story.detail.chat.pinnedAt ? '고정 해제' : '상단 고정'}
                    </button>
                    <DeleteButton
                      endpoint={chatEndpoints.deleteChat}
                      params={{ chatId: story.detail.chat.id }}
                      title={story.detail.chat.title}
                      label={'채팅 삭제'}
                      confirmLabel={'영구 삭제'}
                      description={
                        '이 채팅을 영구 삭제해요. 실행 중인 작업은 먼저 취소하거나 완료해 주세요.'
                      }
                      disabled={!!story.active}
                      onError={story.setError}
                      onDeleted={() => {
                        forgetChatStorage(story.selected!);
                        return story.loadChats();
                      }}
                    />
                  </>
                )}
              </div>
            </ActionMenu>
          </>
        )}
      </div>
      <ChatTitleDialog
        chat={renamingChat ? currentChat : undefined}
        onChatsChanged={async () => {
          await story.loadChats();
          if (story.selected) await story.refresh(story.selected);
        }}
        onClose={() => setRenamingChat(false)}
      />
      <Dialog
        open={branchBackupNoticeOpen}
        title={'채팅 백업 안내'}
        variant="confirmation"
        onClose={() => setBranchBackupNoticeOpen(false)}
      >
        <p>
          {
            '이 채팅에는 다른 갈림길 장면이 있어요. 독립 채팅 백업(.chat.uimori)에는 지금 선택한 갈래만 저장되고 다른 갈림길은 제외돼요.'
          }
        </p>
        <p className="muted">{'모든 갈림길을 함께 보관하려면 설정의 전체 백업을 이용해 주세요.'}</p>
        <div className="form-actions">
          <button
            type="button"
            className="secondary"
            onClick={() => setBranchBackupNoticeOpen(false)}
          >
            {'취소'}
          </button>
          <button
            type="button"
            className="primary"
            onClick={() => {
              setBranchBackupNoticeOpen(false);
              downloadChatBackup();
            }}
          >
            {'현재 갈래 백업 받기'}
          </button>
        </div>
      </Dialog>
    </header>
  );
}
