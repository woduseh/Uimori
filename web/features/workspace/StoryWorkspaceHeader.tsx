import {
  Activity,
  BookOpen,
  BookOpenText,
  BookmarkCheck,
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
import type { ReactNode, RefObject } from 'react';
import { chatEndpoints } from '#contracts';
import { ActionMenu } from '../../ActionMenu.js';
import { downloadArchive } from '../../archive-download.js';
import type { Section as ChatSettingsSection } from '../../ChatSettingsPanel.js';
import { DeleteButton } from '../../DeleteButton.js';
import { IconButton } from '../../IconButton.js';
import type { SidePanelTab } from '../../side-panel.js';
import { forgetChatStorage } from '../../storage-keys.js';
import { HelperIcon, PinIcon } from '../../ui-icons.js';
import type { StoryState } from '../../useStory.js';

export function StoryWorkspaceHeader({
  s,
  navigationControls,
  compact,
  focus,
  sceneCount,
  scenePosition,
  sceneListOpener,
  panel,
  optionsDirty,
  optionsBusy,
  mainDescription,
  mainShortDescription,
  promptAvailable,
  helperOpen,
  outlineSidecarVisible,
  outlineSidecarAvailable,
  onOpenSceneList,
  onOpenModelPicker,
  onToggleHelper,
  onOpenHelperPanel,
  onToggleOutlineSidecar,
  onOpenOutlineWorkspace,
  onSetFocus,
  onOpenChatSettings,
  onFromChatMenu,
  onOpenReadingSettings,
  onInspectTasks,
  onOpenExport,
  onOpenHandover,
  onSelectChat,
  worldStatusLabel,
  onOpenWorldHub,
}: {
  s: StoryState;
  navigationControls: ReactNode;
  compact: boolean;
  focus: boolean;
  sceneCount: number;
  scenePosition: { scope: string; label: string } | null;
  sceneListOpener: RefObject<HTMLButtonElement | null>;
  panel: string;
  optionsDirty: boolean;
  optionsBusy: boolean;
  mainDescription: string;
  mainShortDescription: string;
  promptAvailable: boolean;
  helperOpen: boolean;
  outlineSidecarVisible: boolean;
  outlineSidecarAvailable: boolean;
  onOpenSceneList: () => void;
  onOpenModelPicker: () => void;
  onToggleHelper: () => void;
  onOpenHelperPanel: (tab: SidePanelTab) => void;
  onToggleOutlineSidecar: () => void;
  onOpenOutlineWorkspace: () => void;
  onSetFocus: (value: boolean) => void;
  onOpenChatSettings: (section?: ChatSettingsSection) => void;
  onFromChatMenu: (event: { currentTarget: HTMLElement }) => void;
  onOpenReadingSettings: () => void;
  onInspectTasks: () => void;
  onOpenExport: () => void;
  onOpenHandover?: () => void;
  onSelectChat?: (chatId: string) => void;
  worldStatusLabel?: string;
  onOpenWorldHub?: () => void;
}) {
  const pinned = s.detail?.profile?.pinned;
  const currentChat = s.detail?.chat;
  const branchFamily = (() => {
    if (!currentChat) return [];
    const rootId = currentChat.forkedFromChatId ?? currentChat.id;
    const related = s.chats.filter(
      (chat) =>
        chat.id === currentChat.id ||
        chat.id === rootId ||
        chat.forkedFromChatId === rootId ||
        chat.forkedFromChatId === currentChat.id
    );
    const deduped = new Map(related.map((chat) => [chat.id, chat]));
    return [...deduped.values()];
  })();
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
      aria-expanded={panel === 'model'}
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
      onClick={onOpenModelPicker}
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
      {navigationControls}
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
            onClick={onOpenSceneList}
          />
        )}
      </div>
      <div className="header-actions">
        {s.selected && s.destination === 'story' && (
          <>
            {onSelectChat && branchFamily.length > 1 && (
              <label className="branch-switcher" title={'분기된 갈림길 채팅 빠른 전환'}>
                <GitFork size={14} aria-hidden="true" />
                <select
                  aria-label={'갈림길 전환'}
                  value={s.selected}
                  onChange={(event) => {
                    if (event.target.value && event.target.value !== s.selected) {
                      onSelectChat(event.target.value);
                    }
                  }}
                >
                  {branchFamily.map((chat) => (
                    <option key={chat.id} value={chat.id}>
                      {chat.id === currentChat?.forkedFromChatId
                        ? `원본 · ${chat.title}`
                        : chat.title}
                    </option>
                  ))}
                </select>
              </label>
            )}
            {!compact && onOpenWorldHub && (
              <button
                type="button"
                className="secondary world-status-chip"
                data-testid="world-hub-button"
                aria-haspopup="dialog"
                title={worldStatusLabel ? `월드 허브: ${worldStatusLabel}` : '월드 허브 열기'}
                onClick={onOpenWorldHub}
              >
                <Compass size={15} aria-hidden="true" />
                <span>{worldStatusLabel || '월드 허브'}</span>
              </button>
            )}
            {!compact && mainModelChip}
            {!compact && (
              <IconButton
                label={'도우미'}
                icon={HelperIcon}
                aria-pressed={helperOpen}
                aria-controls="helper-panel"
                onClick={onToggleHelper}
              />
            )}
            {!compact && s.detail && (
              <IconButton
                label={'플롯'}
                icon={ListTree}
                aria-pressed={outlineSidecarVisible}
                aria-controls="outline-panel"
                onClick={() =>
                  outlineSidecarVisible
                    ? onToggleOutlineSidecar()
                    : outlineSidecarAvailable
                      ? onOpenHelperPanel('outline')
                      : onOpenOutlineWorkspace()
                }
              />
            )}
            {focus && (
              <IconButton
                label={'집중 읽기 종료'}
                icon={Minimize}
                size={19}
                onClick={() => onSetFocus(false)}
              />
            )}
            {!compact && (
              <IconButton
                label={'채팅 설정'}
                icon={SlidersHorizontal}
                onClick={() => onOpenChatSettings()}
              />
            )}
            <ActionMenu label={'채팅 메뉴'} className="chat-menu" viewport>
              <div className="action-menu-group" role="group" aria-label={'읽기'}>
                <span className="action-menu-heading">{'읽기'}</span>
                <button
                  type="button"
                  className="secondary"
                  onClick={(event) => {
                    onFromChatMenu(event);
                    onOpenReadingSettings();
                  }}
                >
                  <Type size={18} aria-hidden="true" />
                  {'읽기 설정'}
                </button>
                {!focus && (
                  <button type="button" className="secondary" onClick={() => onSetFocus(true)}>
                    <Maximize size={18} aria-hidden="true" />
                    {'집중 읽기'}
                  </button>
                )}
              </div>
              <div className="action-menu-group" role="group" aria-label={'창작 도구'}>
                <span className="action-menu-heading">{'창작 도구'}</span>
                {compact && (
                  <>
                    {onOpenWorldHub && (
                      <button
                        type="button"
                        className="secondary"
                        aria-label={'월드 허브 열기'}
                        onClick={(event) => {
                          onFromChatMenu(event);
                          onOpenWorldHub();
                        }}
                      >
                        <Compass size={18} aria-hidden="true" />
                        {'월드 허브'}
                      </button>
                    )}
                    <button
                      type="button"
                      className="secondary"
                      aria-label={'채팅 설정'}
                      onClick={(event) => {
                        onFromChatMenu(event);
                        onOpenChatSettings();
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
                      onClick={() => onOpenHelperPanel('helper')}
                    >
                      <HelperIcon size={18} aria-hidden="true" />
                      {'도우미'}
                    </button>
                  </>
                )}
                {s.detail && (
                  <button
                    type="button"
                    className="secondary"
                    onClick={(event) => {
                      onFromChatMenu(event);
                      onOpenOutlineWorkspace();
                    }}
                  >
                    <ListTree size={18} aria-hidden="true" />
                    {'플롯'}
                  </button>
                )}
                <button
                  type="button"
                  className="secondary"
                  onClick={(event) => {
                    onFromChatMenu(event);
                    onOpenChatSettings('guide');
                  }}
                >
                  <BookOpen size={18} aria-hidden="true" />
                  {'원작 참고'}
                </button>
                <button
                  type="button"
                  className="secondary"
                  onClick={(event) => {
                    onFromChatMenu(event);
                    onInspectTasks();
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
                {onOpenHandover && (
                  <button
                    type="button"
                    className="secondary"
                    disabled={!sceneCount}
                    onClick={(event) => {
                      onFromChatMenu(event);
                      onOpenHandover();
                    }}
                  >
                    <BookmarkCheck size={18} aria-hidden="true" />
                    {'에피소드 기억 박제 & 새 세션'}
                  </button>
                )}
                <button
                  type="button"
                  className="secondary"
                  disabled={!sceneCount}
                  onClick={onOpenExport}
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
