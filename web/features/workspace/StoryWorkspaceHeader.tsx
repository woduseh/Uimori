import { chatEndpoints } from '#contracts';
import { useId, useMemo, useState } from 'react';
import { resolveChatBranchFamily } from '../../../core/chat-branch-family.js';
import '../../ui/tooltip.css';
import { ActionMenu } from '../../ui/ActionMenu.js';
import { downloadArchive } from '../settings/archive-download.js';
import { DeleteButton } from '../../ui/DeleteButton.js';
import { Dialog } from '../../ui/Dialog.js';
import { IconButton } from '../../ui/IconButton.js';
import { forgetChatStorage } from '../../lib/storage-keys.js';
import {
  ActivityIcon,
  BackupIcon,
  BranchIcon,
  CanonIcon,
  CheckIcon,
  DirectingIcon,
  DropdownIcon,
  ExportBookIcon,
  FocusEnterIcon,
  FocusExitIcon,
  HandoverIcon,
  HelperIcon,
  ImagesIcon,
  OptionsIcon,
  OutlineIcon,
  PinIcon,
  ReadingFontIcon,
} from '../../ui/ui-icons.js';
import {
  ChatModelPicker,
  ChatSettingsPanel,
  DirectingPanel,
  HelperPanel,
  IllustrationGallery,
  OutlinePanel,
  ReadingSettingsContent,
  TasksPanel,
} from './deferred-panels.js';
import { usePresentation } from './PresentationContext.js';
import { useFocusReading, useScenePosition } from './SceneNavContext.js';
import { useStoryContext, useStoryScroll } from './StoryContext.js';
import { useWorkspaceActions, useWorkspaceNavState } from './WorkspaceNavContext.js';
import { MobileNavigationButton } from './WorkspaceNavigation.js';
import './branch-switcher.css';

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
  const directingTooltipId = useId();
  const actions = useWorkspaceActions();

  const pinned = s.detail?.profile?.pinned;
  const currentChat = s.detail?.chat;
  const [branchBackupNoticeOpen, setBranchBackupNoticeOpen] = useState(false);
  const hasOtherBranches = Object.keys(s.detail?.reader.branchTree ?? {}).length > 0;
  const downloadChatBackup = () => {
    const chatId = s.selected;
    if (!chatId) return;
    const title = s.chats.find((chat) => chat.id === chatId)?.title ?? 'chat';
    void downloadArchive(
      `/chats/${chatId}/backup-archive`,
      `${title.replace(/[\\/:*?"<>|]/g, '_')}.chat.uimori`
    ).catch((error: Error) => s.setError(error));
  };
  const branchFamily = useMemo(
    () => resolveChatBranchFamily(s.chats, currentChat),
    [s.chats, currentChat]
  );
  const hasOriginBranch = branchFamily.some((entry) => entry.isOrigin);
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
            <DropdownIcon size={14} aria-hidden="true" className="header-title-caret" />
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
                    const isCurrent = chat.id === s.selected;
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
                          if (chat.id !== s.selected) actions.selectChat(chat.id);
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
            {!compact && (
              <button
                type="button"
                className="secondary world-status-chip"
                data-testid="world-hub-button"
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
                <span>{worldStatusLabel || '디렉팅'}</span>
                <span id={directingTooltipId} className="ui-tooltip" popover="hint" role="tooltip">
                  {worldStatusLabel ? `디렉팅 보드: ${worldStatusLabel}` : '디렉팅 보드'}
                </span>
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
                icon={OutlineIcon}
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
                icon={FocusExitIcon}
                size={20}
                onClick={() => setFocus(false)}
              />
            )}
            {!compact && (
              <IconButton
                label={'채팅 설정'}
                icon={OptionsIcon}
                onPointerEnter={() => ChatSettingsPanel.preload()}
                onFocus={() => ChatSettingsPanel.preload()}
                onClick={() => actions.openChatSettings()}
              />
            )}
            <ActionMenu label={'채팅 메뉴'} className="chat-menu">
              {compact ? (
                <div className="chat-menu-quick-grid" role="group" aria-label={'빠른 도구'}>
                  <button
                    type="button"
                    className="secondary chat-menu-quick-tile"
                    data-testid="chat-menu-world-hub"
                    aria-label={'디렉팅 보드 열기'}
                    onPointerEnter={() => DirectingPanel.preload()}
                    onFocus={() => DirectingPanel.preload()}
                    onClick={(event) => {
                      actions.fromChatMenu(event);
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
                  {!focus && (
                    <button type="button" className="secondary" onClick={() => setFocus(true)}>
                      <FocusEnterIcon size={18} aria-hidden="true" />
                      {'집중 읽기'}
                    </button>
                  )}
                </div>
              )}
              <div className="action-menu-group" role="group" aria-label={'창작 도구'}>
                <span className="action-menu-heading">{'창작 도구'}</span>
                {compact && !focus && (
                  <button type="button" className="secondary" onClick={() => setFocus(true)}>
                    <FocusEnterIcon size={18} aria-hidden="true" />
                    {'집중 읽기'}
                  </button>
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
                      <OutlineIcon size={18} aria-hidden="true" />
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
                      <ImagesIcon size={18} aria-hidden="true" />
                      {'이 채팅 삽화 갤러리'}
                    </button>
                  </>
                )}
                <button
                  type="button"
                  className="secondary"
                  onClick={(event) => {
                    actions.fromChatMenu(event);
                    actions.openChatSettings('guide');
                  }}
                >
                  <CanonIcon size={18} aria-hidden="true" />
                  {'원작 참고'}
                </button>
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
                  <BranchIcon size={18} aria-hidden="true" />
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
                  <HandoverIcon size={18} aria-hidden="true" />
                  {'에피소드 기억 박제 & 새 채팅'}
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
                      const menu = event.currentTarget.closest<HTMLDetailsElement>('.action-menu');
                      if (menu) menu.open = false;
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
