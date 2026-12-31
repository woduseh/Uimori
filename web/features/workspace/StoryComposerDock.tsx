import { DraftStorageNotice } from '../../ui/DraftStorageNotice.js';
import { Sparkles } from 'lucide-react';
import { useInputSuggestion } from '../story/useInputSuggestion.js';
import { mainModelSetup } from '../providers/model-selection.js';
import { activeFlashback, changeFlashback, flashbackPoint } from '../story/flashback.js';
import { InputSuggestionPreview } from '../story/InputSuggestionPreview.js';
import { storageKeys } from '../../lib/storage-keys.js';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { type ComponentProps, type RefObject, useEffect, useMemo, useState } from 'react';
import { illustrationEndpoints, narrativeEndpoints } from '#contracts';
import {
  resolveEffectiveIllustrationPreset,
  type IllustrationPresetCatalog,
} from '../../../core/illustration-presets.js';
import { promptControls } from '../../../core/risu-prompt.js';
import { illustrationPresetTitle } from '../../lib/builtin-labels.js';
import { REQUEST_TEXT_MAX_CHARS } from '../../../core/content-limits.js';
import type { ChatTurnFrameState } from '../../../core/narrative-ledger.js';
import { contentModuleRefs } from '../../../core/product.js';
import { matchingPromptCombination } from '../../../core/prompt-combinations.js';
import { formatNumber } from '../../lib/format.js';
import { ActivityStatus } from './ActivityStatus.js';
import { callEndpoint } from '../../lib/api.js';
import { toUiMessage } from '../../lib/api-errors.js';
import {
  ChatComposer,
  ComposerInput,
  sendKeyLabel,
  useComposerGrown,
} from '../story/ChatComposer.js';
import {
  type ComposerDraft,
  useComposerDraftEmpty,
  useComposerDraftText,
} from '../story/composer-draft.js';
import { ComposerMore, LoreResetChip } from '../story/ComposerMore.js';
import { refValue } from '../library/content-ref.js';
import { ContentPicker } from '../library/ContentPicker.js';
import { DismissibleError } from '../../ui/DismissibleError.js';
import { IconButton } from '../../ui/IconButton.js';
import { useStableHandler } from '../../ui/useStableHandler.js';
import { InputTranslationControls, InputTranslationFeedback } from '../story/InputTranslation.js';
import { queryKeys } from '../../lib/query-client.js';
import { NextRequestStatus } from '../story/NextRequestStatus.js';
import { attachmentQuery, packageResolveKey } from '../story/package-resolve.js';
import { DraftRequestImages } from '../story/RequestImages.js';
import {
  CloseIcon,
  DisplayIcon,
  DownIcon,
  EditIcon,
  FocusEnterIcon,
  FocusExitIcon,
  HistoryIcon,
  IllustrationIcon,
  ImageAddIcon,
  LoreIcon,
  ModelIcon,
  ModuleIcon,
  OptionsIcon,
  QueueEndIcon,
  RefreshIcon,
  SendIcon,
  StopIcon,
} from '../../ui/ui-icons.js';
import {
  LastSceneLoreDialog,
  ChatModelPicker,
  ChatModulePicker,
  ChatPromptOptions,
  IllustrationPresetPicker,
  RequestPreviewDialog,
} from './deferred-panels.js';
import { usePresentation } from './PresentationContext.js';
import { useFocusReading } from './FocusReadingContext.js';
import { useScenePosition } from './ScenePositionContext.js';
import { useStoryContext, useStorySeenRuns } from './StoryContext.js';
import { useWorkspaceActions, useWorkspaceNavState } from './WorkspaceNavContext.js';

function DraftComposerInput({
  draft,
  ...props
}: Omit<ComponentProps<typeof ComposerInput>, 'value'> & { draft: ComposerDraft }) {
  return <ComposerInput {...props} value={useComposerDraftText(draft)} />;
}

function ComposerSizeToggle({ input }: { input: RefObject<HTMLTextAreaElement | null> }) {
  const grown = useComposerGrown();
  const [expanded, setExpanded] = useState(false);
  useEffect(() => {
    if (!grown && expanded) setExpanded(false);
  }, [grown, expanded]);
  const Icon = expanded ? FocusExitIcon : FocusEnterIcon;
  const label = expanded ? '입력창 줄이기' : '넓게 쓰기';
  return (
    <button
      type="button"
      className="ghost composer-size-toggle"
      aria-label={label}
      aria-expanded={expanded}
      aria-controls="request"
      onMouseDown={(event) => event.preventDefault()}
      onClick={() => {
        setExpanded(!expanded);
        input.current?.focus({ preventScroll: true });
      }}
    >
      <Icon size={16} aria-hidden="true" />
      <span>{label}</span>
    </button>
  );
}

export function StoryComposerDock() {
  const {
    story,
    sourceEditing,
    optionsDirty,
    optionsBusy,
    modelCheckReady,
    mainAvailable,
    promptAvailable,
    imageSupport,
    chatOptions: options,
    hasCreativeOptions,
    creativePresets,
    inputTranslationDisabled,
    composerStatus,
    mainShortDescription,
    generate,
  } = useStoryContext();
  const seenRuns = useStorySeenRuns();
  const { compact, sceneNavigatorEnabled, enterSend, testMode, readingLanguage } =
    usePresentation();
  const { focus, setFocus } = useFocusReading();
  const { latestPosition } = useScenePosition();
  const { state, optionsOpen } = useWorkspaceNavState();
  const actions = useWorkspaceActions();

  const queryClient = useQueryClient();
  const draftEmpty = useComposerDraftEmpty(story.composerDraft);
  const queueing = !!story.active && !story.hasPendingRequest;
  function submitBlocked(empty: boolean) {
    if (
      optionsBusy ||
      story.submitting.includes(story.viewKey) ||
      story.imagesDecoding ||
      !story.detail
    )
      return true;
    if (story.hasPendingRequest) return false;
    if (empty && !story.draftImages.length) return true;
    if (queueing) return false;
    return (
      !promptAvailable ||
      (!testMode && (!mainAvailable || (!!story.draftImages.length && imageSupport === false)))
    );
  }
  function submitComposer(currentValue?: string) {
    if (currentValue !== undefined && currentValue !== story.composerDraft.read()) {
      story.editDraft(currentValue);
    }
    if (!submitBlocked(!story.composerDraft.read().trim())) void actions.submitRequest();
  }
  const compactComposer =
    focus && !story.active && !story.hasPendingRequest && !story.submitting.includes(story.viewKey);
  const [clearingFlashback, setClearingFlashback] = useState(false);
  const frameQuery = useQuery<ChatTurnFrameState>({
    queryKey: queryKeys.narrativeFrame(story.selected),
    queryFn: ({ signal }) =>
      callEndpoint(
        narrativeEndpoints.readTurnFrame,
        { chatId: story.selected },
        signal
      ) as Promise<ChatTurnFrameState>,
    enabled: Boolean(story.selected && story.detail),
  });
  const activeTimeAnchor = activeFlashback(frameQuery.data);
  const suggestion = useInputSuggestion(
    story,
    frameQuery,
    sourceEditing ||
      compactComposer ||
      optionsDirty ||
      optionsBusy ||
      optionsOpen ||
      clearingFlashback,
    readingLanguage === 'translation'
  );
  const flashbackLabel = useMemo(() => {
    if (!activeTimeAnchor) return null;
    const point = flashbackPoint(story.detail?.reader.navigation ?? [], activeTimeAnchor.sourceId);
    return `회상 시점 적용 중: ${point} 기준`;
  }, [activeTimeAnchor, story.detail?.reader.navigation]);

  const reportFlashbackError = useStableHandler((chatId: string, message: string) => {
    if (story.selected === chatId) story.setError(message);
  });
  async function clearFlashbackAnchor() {
    const displayedFrame = frameQuery.data;
    if (!story.detail || !displayedFrame || !activeTimeAnchor || clearingFlashback) return;
    const chatId = story.detail.chat.id;
    setClearingFlashback(true);
    try {
      await changeFlashback(queryClient, displayedFrame, null);
    } catch (caught) {
      reportFlashbackError(chatId, toUiMessage(caught, '회상 시점을 해제하지 못했어요.'));
    } finally {
      setClearingFlashback(false);
    }
  }

  const pinned = story.detail?.profile?.pinned;
  const setup = useMemo(() => mainModelSetup(story.library), [story.library]);
  const openSetup =
    setup.tab === 'connections' ? actions.openConnectionsSettings : actions.openModelSettings;
  const activeCreativePreset = useMemo(() => {
    if (!options || !creativePresets.length) return null;
    return matchingPromptCombination(creativePresets, options.program, {
      ...options.globalValues,
      ...options.fixedValues,
    });
  }, [options, creativePresets]);
  const hasPromptFixedOptions = useMemo(() => {
    if (!options) return false;
    const ids = new Set(promptControls(options.program).map((control) => control.id));
    return Object.keys(options.fixedValues).some((id) => ids.has(id));
  }, [options]);
  const quickPresetValue = activeCreativePreset
    ? refValue(activeCreativePreset)
    : hasPromptFixedOptions
      ? 'custom'
      : 'default';

  const illustrationPresetsQuery = useQuery<IllustrationPresetCatalog>({
    queryKey: queryKeys.illustrationPresets,
    queryFn: ({ signal }) =>
      callEndpoint(
        illustrationEndpoints.listPresets,
        undefined,
        signal
      ) as unknown as Promise<IllustrationPresetCatalog>,
    enabled: Boolean(story.selected && story.detail),
    staleTime: 60_000,
  });
  const activeIllustrationPresetTitle = useMemo(() => {
    const catalog = illustrationPresetsQuery.data;
    if (!catalog || !story.selected) return null;
    const botId =
      (story.detail?.chat.id === story.selected ? story.detail.chat.botId : undefined) ??
      story.chats.find((chat) => chat.id === story.selected)?.botId;
    const resolved = resolveEffectiveIllustrationPreset(catalog, {
      chatId: story.selected,
      botId,
    });
    return resolved?.preset ? illustrationPresetTitle(resolved.preset) : null;
  }, [
    illustrationPresetsQuery.data,
    story.selected,
    story.detail?.chat.id,
    story.detail?.chat.botId,
    story.chats,
  ]);

  const attachments = story.detail?.profile?.packageAttachments ?? [];
  const packageResolveViewKey =
    story.detail?.profile && story.selected ? packageResolveKey(story.selected, attachments) : '';
  const packageResolveQuery = useQuery({
    ...attachmentQuery(packageResolveViewKey, attachments),
    enabled: Boolean(packageResolveViewKey && attachments.length > 0),
  });

  const activeModuleCount = useMemo(() => {
    const ids = new Set<string>();
    const resolved = packageResolveQuery.data?.attachments ?? attachments;
    for (const ref of resolved) {
      if (ref.role === 'module') ids.add(ref.id);
    }
    if (!packageResolveQuery.data && story.bot) {
      for (const mod of contentModuleRefs(story.bot)) ids.add(mod.id);
    }
    return ids.size;
  }, [packageResolveQuery.data, attachments, story.bot]);

  return (
    <div className="composer-dock">
      <DismissibleError error={story.error} onDismiss={() => story.setError(null)} />
      {/^MODEL_(?:REQUIRED|UNAVAILABLE)(?::|$)/u.test(story.errorCode ?? '') && (
        <button type="button" className="secondary" onClick={openSetup}>
          {setup.label}
        </button>
      )}
      {story.forkOrigin && story.forkOrigin.forkId === story.selected && (
        <p className="composer-status fork-notice" role="status">
          <span>{`「${story.forkOrigin.title ?? '원본 채팅'}」에서 분기한 새 채팅이에요.`}</span>
          <button
            type="button"
            className="link-button"
            onClick={() => {
              const origin = story.forkOrigin!.id;
              story.dismissForkOrigin();
              actions.selectChat(origin);
            }}
          >
            {'원본 채팅으로 돌아가기'}
          </button>
          <IconButton
            label={'알림 닫기'}
            icon={CloseIcon}
            size={14}
            className="fork-notice-close"
            onClick={story.dismissForkOrigin}
          />
        </p>
      )}
      <div className="composer-context">
        {!focus && (
          <NextRequestStatus
            key={`next-request:${story.selected}`}
            pending={options?.pending}
            activePresetTitle={compact ? null : activeCreativePreset?.title}
            onOpenOptions={() =>
              optionsOpen ? actions.closeSidePanel() : actions.showSidePanel('options')
            }
          />
        )}
        <ActivityStatus
          key={story.viewKey}
          chatId={story.selected}
          chatTitle={story.detail?.chat.title}
          navigation={story.detail?.reader.navigation}
          headRevision={story.detail?.chat.headRevision ?? null}
          headSourceHash={story.detail?.reader.headSourceHash ?? null}
          hasActiveRun={Boolean(story.active)}
          scope={story.viewKey}
          activities={story.detail?.reader.activity ?? []}
          request={story.requestActivity}
          connected={story.connected}
          notificationsOpen={state.modal.kind === 'activity-notifications'}
          onOpenNotifications={actions.openActivityNotifications}
          onCloseNotifications={actions.closeModal}
          onDetails={actions.openTasks}
          onInspectRun={actions.inspectRun}
          onJumpToScene={(sourceId, representation) => {
            if (representation) {
              actions.openSceneTarget({ chatId: story.selected, sourceId, representation });
            } else {
              story.chooseSource(sourceId);
            }
          }}
          onOpenSettings={(target) => {
            if (target.scope === 'app') actions.openSettingsTab(target.tab);
            else actions.openChatSettings(target.section);
          }}
          onRefresh={() => story.refresh(story.selected)}
          recoveryRequestId={
            story.hasPendingRequest && story.requestActivity?.status === 'uncertain'
              ? story.requestActivity.id
              : undefined
          }
          recoveryBusy={story.submitting.includes(story.viewKey)}
          recoveryError={story.error}
          onRecoverRequest={(requestId) => {
            if (
              story.hasPendingRequest &&
              story.requestActivity?.status === 'uncertain' &&
              story.requestActivity.id === requestId &&
              !story.submitting.includes(story.viewKey)
            )
              void generate();
          }}
          seenRunIds={seenRuns}
        />
      </div>
      {!sourceEditing &&
        !compactComposer &&
        !story.hasPendingRequest &&
        !!story.detail &&
        !!story.library &&
        !story.promptWorkspace &&
        story.promptWorkspaceError && (
          <p className="composer-status fork-notice" role="alert">
            <span>{'모델 설정을 불러오지 못했어요.'}</span>
            <button
              type="button"
              className="secondary"
              onClick={() => void story.refreshPromptWorkspace()}
            >
              {'다시 불러오기'}
            </button>
          </p>
        )}
      {!sourceEditing &&
        !compactComposer &&
        !story.hasPendingRequest &&
        modelCheckReady &&
        ((!testMode && !mainAvailable) || !promptAvailable) && (
          <p className="composer-status fork-notice" role="status">
            <span>
              {!promptAvailable
                ? '고정한 창작 프롬프트를 사용할 수 없어요.'
                : pinned?.mainModel
                  ? '고정한 본문 모델을 사용할 수 없어요.'
                  : setup.message}
            </span>
            <button
              type="button"
              className="secondary"
              onClick={() => {
                if (pinned?.mainModel || !promptAvailable) {
                  actions.openChatSettings(!promptAvailable ? 'prompts' : 'models');
                } else {
                  openSetup();
                }
              }}
            >
              {pinned?.mainModel || !promptAvailable ? '채팅 설정' : setup.label}
            </button>
          </p>
        )}
      {!sourceEditing && !compactComposer && (
        <DraftStorageNotice draftKey={storageKeys.draft(story.selected)} composer />
      )}
      {story.queueNotice && !sourceEditing && (
        <p className="composer-status fork-notice queue-notice" role="status">
          <span>{story.queueNotice}</span>
          <IconButton
            label={'알림 닫기'}
            icon={CloseIcon}
            size={14}
            className="fork-notice-close"
            onClick={story.dismissQueueNotice}
          />
        </p>
      )}
      {story.queuedRequest && !sourceEditing && (
        <div className="queued-request" role="group" aria-label={'예약한 다음 요청'}>
          <QueueEndIcon size={14} aria-hidden="true" />
          <span className="queued-request-label">{'예약한 다음 요청'}</span>
          <span className="queued-request-text">{story.queuedRequest.text}</span>
          <IconButton
            label={'예약 취소'}
            icon={CloseIcon}
            size={14}
            className="fork-notice-close"
            onClick={story.cancelQueuedRequest}
          />
        </div>
      )}
      {compactComposer && !sourceEditing && (
        <button
          type="button"
          className="secondary resume-writing"
          onClick={() => {
            setFocus(false);
            requestAnimationFrame(() => story.input.current?.focus({ preventScroll: true }));
          }}
        >
          <EditIcon size={16} aria-hidden="true" />
          {draftEmpty && !story.draftImages.length ? '이어 쓰기' : '초안 이어 쓰기'}
        </button>
      )}
      {!sourceEditing && !compactComposer && !focus && story.detail && flashbackLabel && (
        <p
          className="composer-status fork-notice"
          role="status"
          data-testid="composer-flashback-banner"
        >
          <HistoryIcon size={14} aria-hidden="true" />
          <span>{flashbackLabel}</span>
          <button
            type="button"
            className="link-button"
            data-testid="composer-clear-flashback"
            disabled={
              clearingFlashback ||
              story.hasPendingRequest ||
              story.submitting.includes(story.viewKey) ||
              !!story.active
            }
            onClick={() => void clearFlashbackAnchor()}
          >
            {'현재 시점으로 해제'}
          </button>
        </p>
      )}
      <ChatComposer
        hidden={sourceEditing || compactComposer}
        onSubmit={(event) => {
          event.preventDefault();
          submitComposer();
        }}
        onDragOver={(event) => {
          if (event.dataTransfer.types.includes('Files')) event.preventDefault();
        }}
        onDrop={(event) => {
          if (!event.dataTransfer.files.length) return;
          event.preventDefault();
          void story.addDraftImages(Array.from(event.dataTransfer.files));
        }}
      >
        <input
          ref={actions.requestImageInput}
          type="file"
          tabIndex={-1}
          className="sr-only"
          aria-label={'참고 이미지 파일'}
          accept="image/png,image/jpeg,image/webp"
          multiple
          disabled={story.imagesDecoding || story.submitting.includes(story.viewKey)}
          onChange={(event) => {
            void story.addDraftImages(Array.from(event.target.files ?? []));
            event.target.value = '';
          }}
        />
        <DraftRequestImages
          images={story.draftImages}
          remove={story.removeDraftImage}
          disabled={story.submitting.includes(story.viewKey)}
        />
        <LoreResetChip
          selected={story.loreContextReset}
          disabled={
            story.hasPendingRequest ||
            story.submitting.includes(story.viewKey) ||
            !!story.active ||
            !story.detail
          }
          onChange={story.editLoreContextReset}
        />
        <label className="sr-only" htmlFor="request">
          {'다음 장면 요청'}
        </label>
        <DraftComposerInput
          draft={story.composerDraft}
          inputRef={story.input}
          onPaste={(event) => {
            const files = Array.from(event.clipboardData.files);
            if (files.length) {
              event.preventDefault();
              void story.addDraftImages(files);
            }
          }}
          id="request"
          data-uimori-part="composer-input"
          maxLength={REQUEST_TEXT_MAX_CHARS}
          enterSend={enterSend}
          resetKey={story.viewKey}
          {...suggestion.inputHandlers}
          data-suggestion={suggestion.text && !suggestion.isDraftMode ? 'true' : undefined}
          aria-describedby={suggestion.text ? 'input-suggestion-hint' : undefined}
          onSelect={story.rememberCursor}
          onChange={(event) => story.editDraft(event.target.value)}
          onSend={submitComposer}
          placeholder={
            suggestion.text && !suggestion.isDraftMode
              ? ''
              : compact
                ? '요청…'
                : `다음 장면 요청… (${sendKeyLabel(enterSend)} 보내기)`
          }
        />
        <div className="quick-controls">
          <ComposerMore
            key={story.viewKey}
            selected={story.loreContextReset}
            disabled={
              story.hasPendingRequest || story.submitting.includes(story.viewKey) || !story.detail
            }
            onChange={story.editLoreContextReset}
          >
            {compact && (activeCreativePreset || story.persona) && (
              <div className="composer-menu-summary" aria-label={'현재 적용 상태'}>
                {story.persona && (
                  <span className="composer-menu-summary-item">
                    <small>{'페르소나'}</small>
                    <strong>{story.persona.title}</strong>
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
              <div className="composer-menu-group" role="group" aria-label={'본문 모델'}>
                <button
                  type="button"
                  className="secondary"
                  data-closes-composer-menu
                  data-testid="composer-menu-model"
                  disabled={
                    !story.detail?.profile ||
                    !story.library ||
                    story.profileDirty ||
                    optionsDirty ||
                    optionsBusy ||
                    story.hasPendingRequest
                  }
                  onPointerEnter={() => ChatModelPicker.preload()}
                  onFocus={() => ChatModelPicker.preload()}
                  onClick={actions.openModelPicker}
                >
                  <ModelIcon size={18} aria-hidden="true" />
                  <span>{`본문 모델: ${mainShortDescription}${promptAvailable ? '' : ', 프롬프트 사용 불가'}`}</span>
                </button>
              </div>
            )}
            <button
              type="button"
              className="secondary"
              data-closes-composer-menu
              disabled={story.imagesDecoding || story.submitting.includes(story.viewKey)}
              onClick={() => actions.requestImageInput.current?.click()}
            >
              <ImageAddIcon size={18} aria-hidden="true" />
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
              <span>
                {activeIllustrationPresetTitle
                  ? `삽화 프리셋: ${activeIllustrationPresetTitle}`
                  : '삽화 프리셋 선택'}
              </span>
            </button>

            {(creativePresets.length > 0 || !!story.library || hasCreativeOptions) && (
              <div className="composer-menu-group" role="group" aria-label={'창작 옵션'}>
                {creativePresets.length > 0 && (
                  <label className="composer-menu-choice">
                    <span>{'옵션 프리셋'}</span>
                    <select
                      aria-label={'빠른 옵션 프리셋'}
                      aria-describedby={optionsDirty ? 'composer-options-review' : undefined}
                      value={quickPresetValue}
                      disabled={
                        story.quickBusy ||
                        optionsBusy ||
                        optionsDirty ||
                        story.profileDirty ||
                        !story.detail
                      }
                      onChange={(event) => {
                        const chosen = event.target.value;
                        if (chosen === 'custom') return;
                        void story.quickChange('combination', chosen === 'default' ? '' : chosen);
                      }}
                    >
                      <option value="default">{'기본 설정 따르기'}</option>
                      <option value="custom" disabled>
                        {'사용자 설정'}
                      </option>
                      {creativePresets.map((item) => (
                        <option value={refValue(item)} key={refValue(item)}>
                          {item.title}
                        </option>
                      ))}
                    </select>
                  </label>
                )}
                {story.library && (
                  <div className="composer-menu-persona">
                    <span aria-hidden="true">{'페르소나'}</span>
                    <ContentPicker
                      library={story.library}
                      role="persona"
                      label={'빠른 페르소나'}
                      describedBy={optionsDirty ? 'composer-options-review' : undefined}
                      value={story.persona ? refValue(story.persona) : ''}
                      selectedContent={story.persona}
                      allowNone
                      noneLabel={story.attachmentsReady ? '페르소나 없음' : '페르소나 확인 중…'}
                      disabled={
                        story.quickBusy ||
                        optionsBusy ||
                        optionsDirty ||
                        story.profileDirty ||
                        !story.detail ||
                        !story.attachmentsReady
                      }
                      onChange={(value) => {
                        void story.quickChange('persona', value);
                      }}
                    />
                  </div>
                )}
                {story.library && (
                  <button
                    type="button"
                    className="secondary"
                    data-closes-composer-menu
                    data-testid="composer-menu-modules"
                    disabled={
                      story.quickBusy ||
                      optionsBusy ||
                      optionsDirty ||
                      story.profileDirty ||
                      !story.detail?.profile ||
                      !story.attachmentsReady ||
                      story.hasPendingRequest
                    }
                    onPointerEnter={() => ChatModulePicker.preload()}
                    onFocus={() => ChatModulePicker.preload()}
                    onClick={actions.openModulePicker}
                  >
                    <ModuleIcon size={18} aria-hidden="true" />
                    <span>
                      {activeModuleCount > 0
                        ? `모듈 ${formatNumber(activeModuleCount)}개`
                        : '모듈 선택'}
                    </span>
                  </button>
                )}
                {hasCreativeOptions && (
                  <button
                    ref={actions.optionsButton}
                    id="composer-options-review"
                    type="button"
                    className="secondary creative-options-button"
                    data-closes-composer-menu
                    aria-label={'창작 옵션'}
                    aria-expanded={optionsOpen}
                    aria-controls="chat-prompt-options"
                    disabled={!story.detail}
                    onPointerEnter={() => ChatPromptOptions.preload()}
                    onFocus={() => ChatPromptOptions.preload()}
                    onClick={() =>
                      optionsOpen ? actions.closeSidePanel() : actions.showSidePanel('options')
                    }
                  >
                    <OptionsIcon size={18} aria-hidden="true" />
                    {`창작 옵션${optionsDirty ? ', 미적용 확인' : ''}`}
                  </button>
                )}
              </div>
            )}
            <div className="composer-menu-group" role="group" aria-label={'요청 및 컨텍스트'}>
              <button
                type="button"
                className="secondary"
                data-closes-composer-menu
                disabled={
                  optionsBusy ||
                  optionsDirty ||
                  story.profileDirty ||
                  story.quickBusy ||
                  (draftEmpty && story.requestImagePreviews.length === 0)
                }
                onPointerEnter={() => RequestPreviewDialog.preload()}
                onFocus={() => RequestPreviewDialog.preload()}
                onClick={() => actions.openChatTool('preview')}
              >
                <DisplayIcon size={18} aria-hidden="true" />
                {'다음 요청 미리보기'}
              </button>
              <button
                type="button"
                className="secondary"
                data-closes-composer-menu
                disabled={!story.detail?.chat.headRevision}
                onPointerEnter={() => LastSceneLoreDialog.preload()}
                onFocus={() => LastSceneLoreDialog.preload()}
                onClick={() => actions.openChatTool('lore')}
              >
                <LoreIcon size={18} aria-hidden="true" />
                {'마지막 장면의 로어'}
              </button>
            </div>
            {!story.inputTranslation.busy && (
              <InputTranslationControls
                translation={story.inputTranslation}
                disabled={inputTranslationDisabled}
                empty={draftEmpty}
                inMenu
              />
            )}
          </ComposerMore>
          {suggestion.available && !suggestion.text && (
            <IconButton
              icon={suggestion.busy ? CloseIcon : Sparkles}
              size={18}
              className="ghost input-suggestion-request"
              data-saved={!suggestion.busy && suggestion.savedCount > 0 ? 'true' : undefined}
              label={
                suggestion.busy
                  ? '다음 입력 제안 중단'
                  : suggestion.savedCount > 0
                    ? suggestion.draftContinuation
                      ? '저장된 초안 이어쓰기 제안 보기'
                      : '저장된 입력 제안 보기'
                    : suggestion.draftContinuation
                      ? '초안 이어쓰기 제안 받기'
                      : '다음 입력 제안 받기'
              }
              title={
                suggestion.busy
                  ? '제안 중단'
                  : suggestion.savedCount > 0
                    ? `저장된 제안 다시 보기 (${suggestion.savedCount}개, 추가 호출 없음)`
                    : suggestion.draftContinuation
                      ? '적어 둔 초안을 내 말투로 이어쓰기 제안 받기 (모델 1회 호출)'
                      : '다음 입력 제안 받기 (모델 1회 호출)'
              }
              onMouseDown={(event) => event.preventDefault()}
              onClick={
                suggestion.busy
                  ? suggestion.dismiss
                  : suggestion.savedCount > 0
                    ? suggestion.reopen
                    : suggestion.request
              }
            />
          )}
          {story.inputTranslation.busy && (
            <InputTranslationControls
              translation={story.inputTranslation}
              disabled={inputTranslationDisabled}
              empty={draftEmpty}
            />
          )}
          {compact &&
            sceneNavigatorEnabled &&
            !focus &&
            !sourceEditing &&
            latestPosition?.scope === story.viewKey &&
            latestPosition.visible && (
              <IconButton
                label={'본문 맨 아래로'}
                icon={DownIcon}
                size={18}
                className="scene-latest-inline"
                onClick={story.chooseLatest}
              />
            )}
        </div>
        {suggestion.text && (
          <InputSuggestionPreview
            text={suggestion.text}
            count={suggestion.items.length}
            index={suggestion.index}
            draftMode={suggestion.isDraftMode}
            compact={compact}
            accept={suggestion.accept}
            dismiss={suggestion.dismiss}
            prev={suggestion.prev}
            next={suggestion.next}
            reroll={suggestion.reroll}
          />
        )}
        {compact && !draftEmpty && <ComposerSizeToggle key={story.viewKey} input={story.input} />}
        {queueing ? (
          <div className="send-actions">
            {!draftEmpty && !story.queuedRequest && (
              <button
                key="queue"
                type="submit"
                className="send-button queue-button"
                aria-label={'다음 요청으로 예약'}
                title={'다음 요청으로 예약'}
                disabled={submitBlocked(draftEmpty)}
              >
                <QueueEndIcon size={18} />
              </button>
            )}
            <button
              key="cancel"
              type="button"
              className="send-button"
              aria-label={story.cancelling ? '원문 생성 취소 중' : '원문 생성 취소'}
              title={story.cancelling ? '원문 생성 취소 중…' : '원문 생성 중단'}
              disabled={story.cancelling}
              aria-busy={story.cancelling}
              onClick={() => void story.cancelActive()}
            >
              <StopIcon size={18} />
            </button>
          </div>
        ) : (
          <button
            key="send"
            type="submit"
            className="send-button"
            aria-label={story.hasPendingRequest ? '이전 요청 확인' : '원문 생성'}
            title={
              story.hasPendingRequest
                ? '이전 요청 접수 확인'
                : `보내기 (${sendKeyLabel(enterSend)})`
            }
            disabled={submitBlocked(draftEmpty)}
          >
            {story.hasPendingRequest ? <RefreshIcon size={20} /> : <SendIcon size={20} />}
          </button>
        )}
      </ChatComposer>
      {(suggestion.busy || suggestion.note) && (
        <p className="composer-status" role="status">
          {suggestion.busy ? '다음 입력을 생각하고 있어요…' : suggestion.note}
        </p>
      )}
      {!sourceEditing && (
        <InputTranslationFeedback
          translation={story.inputTranslation}
          disabled={inputTranslationDisabled}
        />
      )}
      {sourceEditing && story.active && (
        <button
          type="button"
          className="secondary"
          disabled={story.cancelling}
          aria-busy={story.cancelling}
          onClick={() => void story.cancelActive()}
        >
          {story.cancelling ? '원문 생성 취소 중…' : '원문 생성 취소'}
        </button>
      )}
      <p className="composer-status" role="status" hidden={sourceEditing}>
        {composerStatus}
      </p>
    </div>
  );
}
