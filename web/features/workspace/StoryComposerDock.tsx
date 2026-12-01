import { useQuery } from '@tanstack/react-query';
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
import { type ComponentProps, useMemo } from 'react';
import { chatSettingsEndpoints } from '#contracts';
import type { ChatOptionState } from '../../../core/chat-options.js';
import { REQUEST_TEXT_MAX_CHARS } from '../../../core/content-limits.js';
import { matchingPromptCombination } from '../../../core/prompt-combinations.js';
import { ActivityStatus } from '../../ActivityStatus.js';
import { callEndpoint } from '../../api.js';
import { Switch } from '../../BooleanControls.js';
import { ChatComposer, ComposerInput, sendKeyLabel } from '../../ChatComposer.js';
import {
  type ComposerDraft,
  useComposerDraftEmpty,
  useComposerDraftText,
} from '../../composer-draft.js';
import { ComposerMore, LoreResetChip } from '../../ComposerMore.js';
import { refValue } from '../../content-ref.js';
import { ContentPicker } from '../../ContentPicker.js';
import { DismissibleError } from '../../DismissibleError.js';
import { IconButton } from '../../IconButton.js';
import { InputTranslationControls, InputTranslationFeedback } from '../../InputTranslation.js';
import { queryKeys } from '../../lib/query-client.js';
import { NextRequestStatus } from '../../NextRequestStatus.js';
import { NoticeBanner } from '../../NoticeBanner.js';
import { DraftRequestImages } from '../../RequestImages.js';
import { DownIcon, IllustrationIcon, ModelIcon, PinIcon } from '../../ui-icons.js';
import { ChatModelPicker, DirectingPanel, IllustrationPresetPicker } from './deferred-panels.js';
import { usePresentation } from './PresentationContext.js';
import { useFocusReading, useScenePosition } from './SceneNavContext.js';
import { useStoryContext, useStoryScroll } from './StoryContext.js';
import { useWorkspaceActions, useWorkspaceNavState } from './WorkspaceNavContext.js';

function DraftComposerInput({
  draft,
  ...props
}: Omit<ComponentProps<typeof ComposerInput>, 'value'> & { draft: ComposerDraft }) {
  return <ComposerInput {...props} value={useComposerDraftText(draft)} />;
}

export function StoryComposerDock() {
  const {
    s,
    pendingScenes,
    sceneDeletion,
    sourceEditing,
    optionsDirty,
    optionsBusy,
    modelCheckReady,
    mainAvailable,
    promptAvailable,
    imageSupport,
    hasCreativeOptions,
    creativePresets,
    inputTranslationDisabled,
    composerStatus,
    mainDescription,
    mainShortDescription,
    openSceneDeletion,
    generate,
  } = useStoryContext();
  const { seenRuns, worldStatusLabel } = useStoryScroll();
  const {
    compact,
    sceneNavigatorEnabled,
    enterSend,
    testMode,
    mobileStatusBarEnabled,
    setMobileStatusBarEnabled,
  } = usePresentation();
  const { focus } = useFocusReading();
  const { latestPosition } = useScenePosition();
  const { state, optionsOpen } = useWorkspaceNavState();
  const actions = useWorkspaceActions();

  const draftEmpty = useComposerDraftEmpty(s.composerDraft);
  const sceneDeletionChatId = sceneDeletion?.chatId;
  const pinned = s.detail?.profile?.pinned;
  const promptPinState = pinned?.mainPromptPresetId
    ? promptAvailable
      ? 'pinned'
      : 'unavailable'
    : 'none';
  const optionsQuery = useQuery<ChatOptionState>({
    queryKey: queryKeys.chatOptions(s.selected),
    queryFn: ({ signal }) =>
      callEndpoint(
        chatSettingsEndpoints.readOptions,
        { chatId: s.selected },
        signal
      ) as Promise<ChatOptionState>,
    enabled: Boolean(s.selected && creativePresets.length > 0),
  });
  const activeCreativePreset = useMemo(() => {
    const state = optionsQuery.data;
    if (!state || !creativePresets.length) return null;
    return matchingPromptCombination(creativePresets, state.program, {
      ...state.globalValues,
      ...state.fixedValues,
    });
  }, [optionsQuery.data, creativePresets]);

  return (
    <div className="composer-dock">
      {pendingScenes.map((sourceId) => (
        <NoticeBanner key={sourceId} tone="error">
          {'삭제 결과를 확인하지 못했어요.'}{' '}
          <button
            type="button"
            className="secondary"
            disabled={sceneDeletionChatId === s.selected}
            onClick={() => openSceneDeletion(s.selected, sourceId)}
          >
            {'삭제 결과 다시 확인'}
          </button>
        </NoticeBanner>
      ))}
      <DismissibleError error={s.error} onDismiss={() => s.setError(null)} />
      {/^MODEL_(?:REQUIRED|UNAVAILABLE)(?::|$)/u.test(s.errorCode ?? '') && (
        <button type="button" className="secondary" onClick={actions.openModelSettings}>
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
              actions.selectChat(origin);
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
          activePresetTitle={activeCreativePreset?.title ?? null}
          onOpenOutline={(nodeId) => actions.openOutlineWorkspace(nodeId)}
          onOpenOptions={() =>
            optionsOpen ? actions.closeSidePanel() : actions.showSidePanel('options')
          }
          onOpenStoryGuide={() => actions.openChatSettings('guide')}
        />
        <ActivityStatus
          key={s.viewKey}
          chatId={s.selected}
          chatTitle={s.detail?.chat.title}
          navigation={s.detail?.reader.navigation}
          scope={s.viewKey}
          activities={s.detail?.reader.activity ?? []}
          request={s.requestActivity}
          connected={s.connected}
          onDetails={actions.openTasks}
          onInspectRun={actions.inspectRun}
          onJumpToScene={(sourceId, representation) => {
            if (representation) {
              actions.openSceneTarget({ chatId: s.selected, sourceId, representation });
            } else {
              s.chooseSource(sourceId);
            }
          }}
          onOpenSettings={(target) => {
            if (target.scope === 'app') actions.openSettingsTab(target.tab);
            else actions.openChatSettings(target.section);
          }}
          onRefresh={() => s.refresh(s.selected)}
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
              void generate();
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
                  actions.openChatSettings(!promptAvailable ? 'prompts' : 'models');
                } else {
                  actions.openModelSettings();
                }
              }}
            >
              {pinned?.mainModel || !promptAvailable ? '채팅 설정' : '역할별 모델'}
            </button>
          </p>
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
            <button
              type="button"
              className="secondary world-status-chip"
              data-testid="world-hub-button"
              aria-controls="directing-panel"
              title={worldStatusLabel ? `디렉팅 보드: ${worldStatusLabel}` : '디렉팅 보드 열기'}
              onPointerEnter={() => DirectingPanel.preload()}
              onFocus={() => DirectingPanel.preload()}
              onClick={() => actions.showSidePanel('directing')}
            >
              <Compass size={15} aria-hidden="true" />
              <span>{worldStatusLabel || '디렉팅'}</span>
            </button>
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
              onPointerEnter={() => ChatModelPicker.preload()}
              onFocus={() => ChatModelPicker.preload()}
              onClick={actions.openModelPicker}
            >
              {(pinned?.mainModel || pinned?.mainPromptPresetId) && (
                <PinIcon size={12} aria-hidden="true" />
              )}
              <span>{`${mainShortDescription}${promptAvailable ? '' : ', 프롬프트 사용 불가'}`}</span>
            </button>
            <IconButton
              label={'월드·모델 빠른 바 숨기기'}
              icon={X}
              size={15}
              className="composer-mobile-bar-hide"
              onClick={() => setMobileStatusBarEnabled(false)}
            />
          </div>
        )}
      <ChatComposer
        hidden={sourceEditing}
        onSubmit={(event) => {
          event.preventDefault();
          void actions.submitRequest();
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
          ref={actions.requestImageInput}
          type="file"
          className="sr-only"
          aria-label={'참고 이미지 파일'}
          accept="image/png,image/jpeg,image/webp"
          multiple
          disabled={s.imagesDecoding || s.submitting.includes(s.viewKey)}
          onChange={(event) => {
            void s.addDraftImages(Array.from(event.target.files ?? []));
            event.target.value = '';
          }}
        />
        <DraftRequestImages
          images={s.draftImages}
          remove={s.removeDraftImage}
          disabled={s.submitting.includes(s.viewKey)}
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
            void actions.submitRequest();
          }}
          placeholder={
            compact ? '요청…' : `다음 장면 요청을 입력하세요… (${sendKeyLabel(enterSend)} 보내기)`
          }
        />
        <div className="quick-controls">
          <ComposerMore
            key={s.viewKey}
            selected={s.loreContextReset}
            disabled={s.hasPendingRequest || s.submitting.includes(s.viewKey) || !s.detail}
            onChange={s.editLoreContextReset}
          >
            {compact && (activeCreativePreset || s.persona) && (
              <div className="composer-menu-summary" aria-label={'현재 적용 상태'}>
                {s.persona && (
                  <span className="composer-menu-summary-item">
                    <small>{'페르소나'}</small>
                    <strong>{s.persona.title}</strong>
                  </span>
                )}
                {activeCreativePreset && (
                  <span className="composer-menu-summary-item">
                    <small>{'옵션'}</small>
                    <strong>{activeCreativePreset.title}</strong>
                  </span>
                )}
              </div>
            )}
            {compact && (
              <div className="composer-menu-group" role="group" aria-label={'월드와 모델'}>
                <button
                  type="button"
                  className="secondary"
                  data-closes-composer-menu
                  data-testid="composer-menu-world-hub"
                  onClick={() => actions.showSidePanel('directing')}
                >
                  <Compass size={18} aria-hidden="true" />
                  <span>
                    {worldStatusLabel ? `디렉팅 보드 · ${worldStatusLabel}` : '디렉팅 보드'}
                  </span>
                </button>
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
                  onClick={actions.openModelPicker}
                >
                  <ModelIcon size={18} aria-hidden="true" />
                  <span>{`본문 모델 · ${mainShortDescription}${promptAvailable ? '' : ', 프롬프트 사용 불가'}`}</span>
                </button>
                <label className="composer-lore-toggle">
                  <span className="composer-lore-copy">{'입력창 위에 월드·모델 고정'}</span>
                  <Switch
                    aria-label={'입력창 위에 월드·모델 고정'}
                    checked={mobileStatusBarEnabled}
                    onChange={(event) => setMobileStatusBarEnabled(event.target.checked)}
                  />
                </label>
              </div>
            )}
            <button
              type="button"
              className="secondary"
              data-closes-composer-menu
              disabled={s.imagesDecoding || s.submitting.includes(s.viewKey)}
              onClick={() => actions.requestImageInput.current?.click()}
            >
              <ImagePlus size={18} aria-hidden="true" />
              {'참고 이미지 첨부'}
            </button>
            <button
              type="button"
              className="secondary"
              data-closes-composer-menu
              data-testid="composer-menu-illustration-preset"
              onPointerEnter={() => IllustrationPresetPicker.preload()}
              onFocus={() => IllustrationPresetPicker.preload()}
              onClick={actions.openIllustrationPresetPicker}
            >
              <IllustrationIcon size={18} aria-hidden="true" />
              {'삽화 프리셋 선택'}
            </button>

            {(creativePresets.length > 0 || !!s.library || hasCreativeOptions) && (
              <div className="composer-menu-group" role="group" aria-label={'창작 옵션'}>
                {creativePresets.length > 0 && (
                  <label className="composer-menu-choice">
                    <span>{'옵션 프리셋'}</span>
                    <select
                      aria-label={'빠른 옵션 프리셋'}
                      aria-describedby={optionsDirty ? 'composer-options-review' : undefined}
                      value={activeCreativePreset ? refValue(activeCreativePreset) : ''}
                      disabled={
                        s.quickBusy || optionsBusy || optionsDirty || s.profileDirty || !s.detail
                      }
                      onChange={(event) => {
                        if (event.target.value)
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
                    ref={actions.optionsButton}
                    id="composer-options-review"
                    type="button"
                    className="secondary creative-options-button"
                    aria-label={'창작 옵션'}
                    aria-expanded={optionsOpen}
                    aria-controls="chat-prompt-options"
                    disabled={!s.detail}
                    onClick={() =>
                      optionsOpen ? actions.closeSidePanel() : actions.showSidePanel('options')
                    }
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
                onClick={() => actions.openChatTool('preview')}
              >
                <Eye size={18} aria-hidden="true" />
                {'다음 요청 미리보기'}
              </button>
              <button
                type="button"
                className="secondary"
                disabled={!s.detail?.chat.headRevision}
                onClick={() => actions.openChatTool('lore')}
              >
                <BookOpen size={18} aria-hidden="true" />
                {'마지막 장면의 로어'}
              </button>
              <button
                type="button"
                className="secondary"
                disabled={optionsBusy || optionsDirty || s.profileDirty || s.quickBusy}
                onClick={() => actions.openChatTool('compact')}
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
                disabled={optionsBusy || s.submitting.includes(s.viewKey) || s.imagesDecoding}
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
