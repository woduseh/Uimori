import {
  ArrowUp,
  BookOpen,
  Compass,
  Eye,
  ImagePlus,
  ListEnd,
  Minimize,
  RefreshCw,
  SlidersHorizontal,
  Square,
  X,
} from 'lucide-react';
import type { ComponentProps, RefObject } from 'react';
import { REQUEST_TEXT_MAX_CHARS } from '../../../core/content-limits.js';
import type { SavedPromptCombination } from '../../../core/product.js';
import { ActivityStatus } from '../../ActivityStatus.js';
import { Switch } from '../../BooleanControls.js';
import { ChatComposer, ComposerInput, sendKeyLabel } from '../../ChatComposer.js';
import type { Section as ChatSettingsSection } from '../../ChatSettingsPanel.js';
import { type ComposerDraft, useComposerDraftText } from '../../composer-draft.js';
import { ComposerMore, LoreResetChip } from '../../ComposerMore.js';
import { refValue } from '../../content-ref.js';
import { ContentPicker } from '../../ContentPicker.js';
import { DismissibleError } from '../../DismissibleError.js';
import { IconButton } from '../../IconButton.js';
import { InputTranslationControls, InputTranslationFeedback } from '../../InputTranslation.js';
import { NextRequestStatus } from '../../NextRequestStatus.js';
import { NoticeBanner } from '../../NoticeBanner.js';
import { DraftRequestImages } from '../../RequestImages.js';
import { DownIcon, ModelIcon, PinIcon } from '../../ui-icons.js';
import type { StoryState } from '../../useStory.js';

function DraftComposerInput({
  draft,
  ...props
}: Omit<ComponentProps<typeof ComposerInput>, 'value'> & { draft: ComposerDraft }) {
  return <ComposerInput {...props} value={useComposerDraftText(draft)} />;
}

export function StoryComposerDock({
  s,
  pendingScenes,
  sceneDeletionChatId,
  compact,
  focus,
  sceneNavigatorEnabled,
  latestPosition,
  sourceEditing,
  optionsOpen,
  optionsDirty,
  optionsBusy,
  optionsButton,
  requestImageInput,
  draftEmpty,
  enterSend,
  testMode,
  modelCheckReady,
  mainAvailable,
  promptAvailable,
  imageSupport,
  hasCreativeOptions,
  creativePresets,
  inputTranslationDisabled,
  composerStatus,
  seenRuns,
  onOpenSceneDeletion,
  onOpenModelSettings,
  onOpenChatSettings,
  onSelectChat,
  onOpenOutline,
  onToggleOptions,
  onInspectTasks,
  onRecoverPendingRequest,
  onSubmitRequest,
  onOpenChatTool,
  worldStatusLabel,
  onOpenWorldHub,
  mainDescription,
  mainShortDescription,
  panel,
  onOpenModelPicker,
  mobileStatusBarEnabled,
  onSetMobileStatusBarEnabled,
}: {
  s: StoryState;
  pendingScenes: string[];
  sceneDeletionChatId?: string;
  compact: boolean;
  focus: boolean;
  sceneNavigatorEnabled: boolean;
  latestPosition: { scope: string; visible: boolean } | null;
  sourceEditing: boolean;
  optionsOpen: boolean;
  optionsDirty: boolean;
  optionsBusy: boolean;
  optionsButton: RefObject<HTMLButtonElement | null>;
  requestImageInput: RefObject<HTMLInputElement | null>;
  draftEmpty: boolean;
  enterSend: boolean;
  testMode: boolean;
  modelCheckReady: boolean;
  mainAvailable: boolean;
  promptAvailable: boolean;
  imageSupport: boolean | null;
  hasCreativeOptions: boolean;
  creativePresets: SavedPromptCombination[];
  inputTranslationDisabled: boolean;
  composerStatus: string;
  seenRuns: string[];
  onOpenSceneDeletion: (chatId: string, sourceId: string) => void;
  onOpenModelSettings: () => void;
  onOpenChatSettings: (section?: ChatSettingsSection) => void;
  onSelectChat: (chatId: string) => void;
  onOpenOutline: (nodeId?: string) => void;
  onToggleOptions: () => void;
  onInspectTasks: () => void;
  onRecoverPendingRequest: () => void;
  onSubmitRequest: () => Promise<boolean>;
  onOpenChatTool: (kind: 'lore' | 'compact' | 'preview') => void;
  worldStatusLabel?: string;
  onOpenWorldHub?: () => void;
  mainDescription?: string;
  mainShortDescription?: string;
  panel?: string;
  onOpenModelPicker?: () => void;
  mobileStatusBarEnabled?: boolean;
  onSetMobileStatusBarEnabled?: (value: boolean) => void;
}) {
  const pinned = s.detail?.profile?.pinned;
  const promptPinState = pinned?.mainPromptPresetId
    ? promptAvailable
      ? 'pinned'
      : 'unavailable'
    : 'none';
  return (
    <div className="composer-dock">
      {pendingScenes.map((sourceId) => (
        <NoticeBanner key={sourceId} tone="error">
          {'삭제 결과를 확인하지 못했어요.'}{' '}
          <button
            type="button"
            className="secondary"
            disabled={sceneDeletionChatId === s.selected}
            onClick={() => onOpenSceneDeletion(s.selected, sourceId)}
          >
            {'삭제 결과 다시 확인'}
          </button>
        </NoticeBanner>
      ))}
      <DismissibleError error={s.error} onDismiss={() => s.setError(null)} />
      {/^MODEL_(?:REQUIRED|UNAVAILABLE)(?::|$)/u.test(s.errorCode ?? '') && (
        <button type="button" className="secondary" onClick={onOpenModelSettings}>
          {'역할별 모델'}
        </button>
      )}
      {s.forkOrigin && s.forkOrigin.forkId === s.selected && (
        <p className="composer-status fork-notice" role="status">
          <span>{`「${s.forkOrigin.title ?? '원본 채팅'}」에서 분기한 새 채팅이에요.`}</span>
          <button
            type="button"
            className="link-button"
            onClick={() => {
              const origin = s.forkOrigin!.id;
              s.dismissForkOrigin();
              onSelectChat(origin);
            }}
          >
            {'원본 채팅으로 돌아가기'}
          </button>
          <IconButton
            label={'알림 닫기'}
            icon={X}
            size={14}
            className="fork-notice-close"
            onClick={s.dismissForkOrigin}
          />
        </p>
      )}
      <div className="composer-context">
        <NextRequestStatus
          key={`next-request:${s.selected}`}
          chatId={s.selected}
          refreshKey={
            s.detail
              ? `${s.detail.chat.headRevision}:${s.detail.chat.settingsRevision}:${s.detail.reader.cursor}`
              : null
          }
          compact={compact}
          onOpenOutline={onOpenOutline}
          onOpenOptions={onToggleOptions}
          onOpenStoryGuide={() => onOpenChatSettings('guide')}
        />
        <ActivityStatus
          key={s.viewKey}
          chatId={s.selected}
          scope={s.viewKey}
          activities={s.detail?.reader.activity ?? []}
          request={s.requestActivity}
          connected={s.connected}
          onDetails={onInspectTasks}
          recoveryRequestId={
            s.hasPendingRequest && s.requestActivity?.status === 'uncertain'
              ? s.requestActivity.id
              : undefined
          }
          recoveryBusy={s.submitting.includes(s.viewKey)}
          recoveryError={s.error}
          onRecoverRequest={(requestId) => {
            if (
              s.hasPendingRequest &&
              s.requestActivity?.status === 'uncertain' &&
              s.requestActivity.id === requestId &&
              !s.submitting.includes(s.viewKey)
            )
              onRecoverPendingRequest();
          }}
          seenRunIds={seenRuns}
        />
      </div>
      {!sourceEditing &&
        !s.hasPendingRequest &&
        !!s.detail &&
        !!s.library &&
        !s.promptWorkspace &&
        s.promptWorkspaceError && (
          <p className="muted" role="alert">
            {'모델 설정을 확인하지 못했어요.'}{' '}
            <button
              type="button"
              className="secondary"
              onClick={() => void s.refreshPromptWorkspace()}
            >
              {'다시 불러오기'}
            </button>
          </p>
        )}
      {!sourceEditing &&
        !s.hasPendingRequest &&
        modelCheckReady &&
        ((!testMode && !mainAvailable) || !promptAvailable) && (
          <p className="muted" role="status">
            {!promptAvailable
              ? '고정한 창작 프롬프트를 사용할 수 없어요.'
              : pinned?.mainModel
                ? '고정한 본문 모델을 사용할 수 없어요.'
                : '사용 가능한 기본 본문 모델을 선택해 주세요.'}{' '}
            <button
              type="button"
              className="secondary"
              onClick={() => {
                if (pinned?.mainModel || !promptAvailable) {
                  onOpenChatSettings(!promptAvailable ? 'prompts' : 'models');
                } else {
                  onOpenModelSettings();
                }
              }}
            >
              {pinned?.mainModel || !promptAvailable ? '채팅 설정' : '역할별 모델'}
            </button>
          </p>
        )}
      {s.draftRecovery && !sourceEditing && (
        <div className="notice" role="alert">
          <p>{'참고 이미지를 복구할지 선택해 주세요.'}</p>
          <details>
            <summary>{'이전 초안 텍스트 보기'}</summary>
            <p>{s.draftRecovery.text}</p>
          </details>
          <button type="button" className="secondary" onClick={() => s.resolveDraftRecovery(true)}>
            {'이전 첨부 복구'}
          </button>
          <button type="button" className="secondary" onClick={() => s.resolveDraftRecovery(false)}>
            {'이전 첨부 버리기'}
          </button>
        </div>
      )}
      {s.queueNotice && !sourceEditing && (
        <p className="composer-status fork-notice queue-notice" role="status">
          <span>{s.queueNotice}</span>
          <IconButton
            label={'알림 닫기'}
            icon={X}
            size={14}
            className="fork-notice-close"
            onClick={s.dismissQueueNotice}
          />
        </p>
      )}
      {s.queuedRequest && !sourceEditing && (
        <div className="queued-request" role="group" aria-label={'예약한 다음 요청'}>
          <ListEnd size={14} aria-hidden="true" />
          <span className="queued-request-label">{'예약한 다음 요청'}</span>
          <span className="queued-request-text">{s.queuedRequest.text}</span>
          <IconButton
            label={'예약 취소'}
            icon={X}
            size={14}
            className="fork-notice-close"
            onClick={s.cancelQueuedRequest}
          />
        </div>
      )}
      {compact &&
        mobileStatusBarEnabled &&
        !focus &&
        !sourceEditing &&
        s.destination === 'story' &&
        s.selected && (
          <div className="composer-mobile-bar" role="region" aria-label={'채팅 빠른 상태'}>
            {onOpenWorldHub && (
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
            {onOpenModelPicker && mainShortDescription && (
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
                aria-label={`현재 본문 모델: ${mainDescription ?? mainShortDescription}${pinned?.mainModel ? ', 이 채팅 고정' : ''}${promptPinState === 'pinned' ? ', 창작 프롬프트 이 채팅 고정' : promptPinState === 'unavailable' ? ', 창작 프롬프트 사용 불가' : ''}`}
                onClick={onOpenModelPicker}
              >
                {(pinned?.mainModel || pinned?.mainPromptPresetId) && (
                  <PinIcon size={12} aria-hidden="true" />
                )}
                <span>{`${mainShortDescription}${promptAvailable ? '' : ', 프롬프트 사용 불가'}`}</span>
              </button>
            )}
            {onSetMobileStatusBarEnabled && (
              <IconButton
                label={'월드·모델 빠른 바 숨기기'}
                icon={X}
                size={15}
                className="composer-mobile-bar-hide"
                onClick={() => onSetMobileStatusBarEnabled(false)}
              />
            )}
          </div>
        )}
      <ChatComposer
        hidden={sourceEditing}
        onSubmit={(event) => {
          event.preventDefault();
          void onSubmitRequest();
        }}
        onDragOver={(event) => {
          if (event.dataTransfer.types.includes('Files')) event.preventDefault();
        }}
        onDrop={(event) => {
          if (!event.dataTransfer.files.length) return;
          event.preventDefault();
          void s.addDraftImages(Array.from(event.dataTransfer.files));
        }}
      >
        <input
          ref={requestImageInput}
          type="file"
          className="sr-only"
          aria-label={'참고 이미지 파일'}
          accept="image/png,image/jpeg,image/webp"
          multiple
          disabled={
            !s.draftReady ||
            !!s.draftRecovery ||
            s.imagesDecoding ||
            s.submitting.includes(s.viewKey)
          }
          onChange={(event) => {
            void s.addDraftImages(Array.from(event.target.files ?? []));
            event.target.value = '';
          }}
        />
        <DraftRequestImages
          images={s.draftImages}
          remove={s.removeDraftImage}
          disabled={!s.draftReady || s.submitting.includes(s.viewKey)}
        />
        <LoreResetChip
          selected={s.loreContextReset}
          disabled={
            s.hasPendingRequest || s.submitting.includes(s.viewKey) || !!s.active || !s.detail
          }
          onChange={s.editLoreContextReset}
        />
        <label className="sr-only" htmlFor="request">
          {'다음 장면 요청'}
        </label>
        <DraftComposerInput
          draft={s.composerDraft}
          inputRef={s.input}
          disabled={!s.draftReady}
          onPaste={(event) => {
            const files = Array.from(event.clipboardData.files);
            if (files.length) {
              event.preventDefault();
              void s.addDraftImages(files);
            }
          }}
          id="request"
          data-uimori-part="composer-input"
          maxLength={REQUEST_TEXT_MAX_CHARS}
          enterSend={enterSend}
          onSelect={s.rememberCursor}
          onChange={(event) => s.editDraft(event.target.value)}
          onSend={() => {
            void onSubmitRequest();
          }}
          placeholder={
            compact ? '요청…' : `다음 장면 요청을 입력하세요… (${sendKeyLabel(enterSend)} 보내기)`
          }
        />
        <div className="quick-controls">
          <ComposerMore
            key={s.viewKey}
            selected={s.loreContextReset}
            disabled={
              s.hasPendingRequest || s.submitting.includes(s.viewKey) || !!s.active || !s.detail
            }
            onChange={s.editLoreContextReset}
          >
            {compact && (onOpenWorldHub || (onOpenModelPicker && mainShortDescription)) && (
              <div className="composer-menu-group" role="group" aria-label={'월드와 모델'}>
                {onOpenWorldHub && (
                  <button
                    type="button"
                    className="secondary"
                    data-closes-composer-menu
                    data-testid="composer-menu-world-hub"
                    onClick={onOpenWorldHub}
                  >
                    <Compass size={18} aria-hidden="true" />
                    <span>
                      {worldStatusLabel ? `월드 허브 · ${worldStatusLabel}` : '월드 허브'}
                    </span>
                  </button>
                )}
                {onOpenModelPicker && mainShortDescription && (
                  <button
                    type="button"
                    className="secondary"
                    data-closes-composer-menu
                    data-testid="composer-menu-model"
                    disabled={
                      !s.detail?.profile ||
                      !s.library ||
                      s.profileDirty ||
                      optionsDirty ||
                      optionsBusy ||
                      s.hasPendingRequest
                    }
                    onClick={onOpenModelPicker}
                  >
                    <ModelIcon size={18} aria-hidden="true" />
                    <span>{`본문 모델 · ${mainShortDescription}${promptAvailable ? '' : ', 프롬프트 사용 불가'}`}</span>
                  </button>
                )}
                {onSetMobileStatusBarEnabled && (
                  <label className="composer-lore-toggle">
                    <span className="composer-lore-copy">{'입력창 위에 월드·모델 고정'}</span>
                    <Switch
                      aria-label={'입력창 위에 월드·모델 고정'}
                      checked={!!mobileStatusBarEnabled}
                      onChange={(event) => onSetMobileStatusBarEnabled(event.target.checked)}
                    />
                  </label>
                )}
              </div>
            )}
            <button
              type="button"
              className="secondary"
              data-closes-composer-menu
              disabled={!s.draftReady || s.imagesDecoding || s.submitting.includes(s.viewKey)}
              onClick={() => requestImageInput.current?.click()}
            >
              <ImagePlus size={18} aria-hidden="true" />
              {'참고 이미지 첨부'}
            </button>

            {(creativePresets.length > 0 || !!s.library || hasCreativeOptions) && (
              <div className="composer-menu-group" role="group" aria-label={'창작 옵션'}>
                {creativePresets.length > 0 && (
                  <label className="composer-menu-choice">
                    <span>{'옵션 프리셋'}</span>
                    <select
                      aria-label={'빠른 옵션 프리셋'}
                      aria-describedby={optionsDirty ? 'composer-options-review' : undefined}
                      value=""
                      disabled={
                        s.quickBusy || optionsBusy || optionsDirty || s.profileDirty || !s.detail
                      }
                      onChange={(event) => {
                        void s.quickChange('combination', event.target.value);
                      }}
                    >
                      <option value="">{'옵션 프리셋 적용…'}</option>
                      {creativePresets.map((item) => (
                        <option value={refValue(item)} key={refValue(item)}>
                          {item.title}
                        </option>
                      ))}
                    </select>
                  </label>
                )}
                {s.library && (
                  <div className="composer-menu-persona">
                    <span aria-hidden="true">{'페르소나'}</span>
                    <ContentPicker
                      library={s.library}
                      role="persona"
                      label={'빠른 페르소나'}
                      describedBy={optionsDirty ? 'composer-options-review' : undefined}
                      value={s.persona ? refValue(s.persona) : ''}
                      selectedContent={s.persona}
                      allowNone
                      noneLabel={s.attachmentsReady ? '페르소나 없음' : '페르소나 확인 중…'}
                      disabled={
                        s.quickBusy ||
                        optionsBusy ||
                        optionsDirty ||
                        s.profileDirty ||
                        !s.detail ||
                        !s.attachmentsReady
                      }
                      onChange={(value) => {
                        void s.quickChange('persona', value);
                      }}
                    />
                  </div>
                )}
                {hasCreativeOptions && (
                  <button
                    ref={optionsButton}
                    id="composer-options-review"
                    type="button"
                    className="secondary creative-options-button"
                    aria-label={'창작 옵션'}
                    aria-expanded={optionsOpen}
                    aria-controls="chat-prompt-options"
                    disabled={!s.detail}
                    onClick={onToggleOptions}
                  >
                    <SlidersHorizontal size={18} aria-hidden="true" />
                    {`창작 옵션${optionsDirty ? ', 미적용 확인' : ''}`}
                  </button>
                )}
              </div>
            )}
            <div className="composer-menu-group" role="group" aria-label={'요청 및 컨텍스트'}>
              <button
                type="button"
                className="secondary"
                disabled={
                  optionsBusy ||
                  optionsDirty ||
                  s.profileDirty ||
                  s.quickBusy ||
                  (draftEmpty && s.requestImagePreviews.length === 0)
                }
                onClick={() => onOpenChatTool('preview')}
              >
                <Eye size={18} aria-hidden="true" />
                {'다음 요청 미리보기'}
              </button>
              <button
                type="button"
                className="secondary"
                disabled={!s.detail?.chat.headRevision}
                onClick={() => onOpenChatTool('lore')}
              >
                <BookOpen size={18} aria-hidden="true" />
                {'마지막 장면의 로어'}
              </button>
              <button
                type="button"
                className="secondary"
                disabled={optionsBusy || optionsDirty || s.profileDirty || s.quickBusy}
                onClick={() => onOpenChatTool('compact')}
              >
                <Minimize size={18} aria-hidden="true" />
                {'컨텍스트 압축'}
              </button>
            </div>
            {!s.inputTranslation.busy && (
              <InputTranslationControls
                translation={s.inputTranslation}
                disabled={inputTranslationDisabled}
                empty={draftEmpty}
                inMenu
              />
            )}
          </ComposerMore>
          {s.inputTranslation.busy && (
            <InputTranslationControls
              translation={s.inputTranslation}
              disabled={inputTranslationDisabled}
              empty={draftEmpty}
            />
          )}
          {compact &&
            sceneNavigatorEnabled &&
            !focus &&
            !sourceEditing &&
            latestPosition?.scope === s.viewKey &&
            latestPosition.visible && (
              <IconButton
                label={'본문 맨 아래로'}
                icon={DownIcon}
                size={18}
                className="scene-latest-inline"
                onClick={s.chooseLatest}
              />
            )}
        </div>
        {s.active && !s.hasPendingRequest ? (
          <div className="send-actions">
            {!draftEmpty && !s.queuedRequest && (
              <button
                key="queue"
                className="send-button queue-button"
                aria-label={'다음 요청으로 예약'}
                title={'다음 요청으로 예약'}
                disabled={
                  optionsBusy ||
                  s.submitting.includes(s.viewKey) ||
                  !s.draftReady ||
                  s.imagesDecoding
                }
              >
                <ListEnd size={18} />
              </button>
            )}
            <button
              key="cancel"
              type="button"
              className="send-button"
              aria-label={s.cancelling ? '원문 생성 취소 중' : '원문 생성 취소'}
              title={s.cancelling ? '원문 생성 취소 중…' : '원문 생성 중단'}
              disabled={s.cancelling}
              aria-busy={s.cancelling}
              onClick={() => void s.cancelActive()}
            >
              <Square size={18} />
            </button>
          </div>
        ) : (
          <button
            key="send"
            className="send-button"
            aria-label={s.hasPendingRequest ? '이전 요청 확인' : '원문 생성'}
            title={
              s.hasPendingRequest ? '이전 요청 접수 확인' : `보내기 (${sendKeyLabel(enterSend)})`
            }
            disabled={
              optionsBusy ||
              s.submitting.includes(s.viewKey) ||
              !s.draftReady ||
              s.imagesDecoding ||
              (!!s.draftImages.length &&
                !testMode &&
                imageSupport === false &&
                !s.hasPendingRequest) ||
              (draftEmpty && !s.draftImages.length && !s.hasPendingRequest) ||
              !s.detail ||
              (((!testMode && !mainAvailable) || !promptAvailable) && !s.hasPendingRequest)
            }
          >
            {s.hasPendingRequest ? <RefreshCw size={21} /> : <ArrowUp size={21} />}
          </button>
        )}
      </ChatComposer>
      {!sourceEditing && (
        <InputTranslationFeedback
          translation={s.inputTranslation}
          disabled={inputTranslationDisabled}
        />
      )}
      {sourceEditing && s.active && (
        <button
          type="button"
          className="secondary"
          disabled={s.cancelling}
          aria-busy={s.cancelling}
          onClick={() => void s.cancelActive()}
        >
          {s.cancelling ? '원문 생성 취소 중…' : '원문 생성 취소'}
        </button>
      )}
      <p className="composer-status" role="status" hidden={sourceEditing}>
        {composerStatus}
      </p>
    </div>
  );
}
