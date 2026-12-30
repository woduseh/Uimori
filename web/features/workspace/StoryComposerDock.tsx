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
import { illustrationPresetTitle } from '../library/builtin-labels.js';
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
  ChatContextDialog,
  ChatModelPicker,
  ChatModulePicker,
  ChatPromptOptions,
  IllustrationPresetPicker,
  RequestPreviewDialog,
} from './deferred-panels.js';
import { usePresentation } from './PresentationContext.js';
import { useFocusReading, useScenePosition } from './SceneNavContext.js';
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
    s,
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
  const draftEmpty = useComposerDraftEmpty(s.composerDraft);
  const queueing = !!s.active && !s.hasPendingRequest;
  function submitBlocked(empty: boolean) {
    if (optionsBusy || s.submitting.includes(s.viewKey) || s.imagesDecoding || !s.detail)
      return true;
    if (s.hasPendingRequest) return false;
    if (empty && !s.draftImages.length) return true;
    if (queueing) return false;
    return (
      !promptAvailable ||
      (!testMode && (!mainAvailable || (!!s.draftImages.length && imageSupport === false)))
    );
  }
  function submitComposer(currentValue?: string) {
    if (currentValue !== undefined && currentValue !== s.composerDraft.read()) {
      s.editDraft(currentValue);
    }
    if (!submitBlocked(!s.composerDraft.read().trim())) void actions.submitRequest();
  }
  const compactComposer =
    focus && !s.active && !s.hasPendingRequest && !s.submitting.includes(s.viewKey);
  const [clearingFlashback, setClearingFlashback] = useState(false);
  const frameQuery = useQuery<ChatTurnFrameState>({
    queryKey: queryKeys.narrativeFrame(s.selected),
    queryFn: ({ signal }) =>
      callEndpoint(
        narrativeEndpoints.readTurnFrame,
        { chatId: s.selected },
        signal
      ) as Promise<ChatTurnFrameState>,
    enabled: Boolean(s.selected && s.detail),
  });
  const activeTimeAnchor = activeFlashback(frameQuery.data);
  const suggestion = useInputSuggestion(
    s,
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
    const point = flashbackPoint(s.detail?.reader.navigation ?? [], activeTimeAnchor.sourceId);
    return `회상 시점 적용 중: ${point} 기준`;
  }, [activeTimeAnchor, s.detail?.reader.navigation]);

  const reportFlashbackError = useStableHandler((chatId: string, message: string) => {
    if (s.selected === chatId) s.setError(message);
  });
  async function clearFlashbackAnchor() {
    const displayedFrame = frameQuery.data;
    if (!s.detail || !displayedFrame || !activeTimeAnchor || clearingFlashback) return;
    const chatId = s.detail.chat.id;
    setClearingFlashback(true);
    try {
      await changeFlashback(queryClient, displayedFrame, null);
    } catch (caught) {
      reportFlashbackError(chatId, toUiMessage(caught, '회상 시점을 해제하지 못했어요.'));
    } finally {
      setClearingFlashback(false);
    }
  }

  const pinned = s.detail?.profile?.pinned;
  const setup = useMemo(() => mainModelSetup(s.library), [s.library]);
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
    enabled: Boolean(s.selected && s.detail),
    staleTime: 60_000,
  });
  const activeIllustrationPresetTitle = useMemo(() => {
    const catalog = illustrationPresetsQuery.data;
    if (!catalog || !s.selected) return null;
    const botId =
      (s.detail?.chat.id === s.selected ? s.detail.chat.botId : undefined) ??
      s.chats.find((chat) => chat.id === s.selected)?.botId;
    const resolved = resolveEffectiveIllustrationPreset(catalog, {
      chatId: s.selected,
      botId,
    });
    return resolved?.preset ? illustrationPresetTitle(resolved.preset) : null;
  }, [illustrationPresetsQuery.data, s.selected, s.detail?.chat.id, s.detail?.chat.botId, s.chats]);

  const attachments = s.detail?.profile?.packageAttachments ?? [];
  const packageResolveViewKey =
    s.detail?.profile && s.selected ? packageResolveKey(s.selected, attachments) : '';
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
    if (!packageResolveQuery.data && s.bot) {
      for (const mod of contentModuleRefs(s.bot)) ids.add(mod.id);
    }
    return ids.size;
  }, [packageResolveQuery.data, attachments, s.bot]);

  return (
    <div className="composer-dock">
      <DismissibleError error={s.error} onDismiss={() => s.setError(null)} />
      {/^MODEL_(?:REQUIRED|UNAVAILABLE)(?::|$)/u.test(s.errorCode ?? '') && (
        <button type="button" className="secondary" onClick={openSetup}>
          {setup.label}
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
            icon={CloseIcon}
            size={14}
            className="fork-notice-close"
            onClick={s.dismissForkOrigin}
          />
        </p>
      )}
      <div className="composer-context">
        {!focus && (
          <NextRequestStatus
            key={`next-request:${s.selected}`}
            pending={options?.pending}
            activePresetTitle={compact ? null : activeCreativePreset?.title}
            onOpenOptions={() =>
              optionsOpen ? actions.closeSidePanel() : actions.showSidePanel('options')
            }
          />
        )}
        <ActivityStatus
          key={s.viewKey}
          chatId={s.selected}
          chatTitle={s.detail?.chat.title}
          navigation={s.detail?.reader.navigation}
          headRevision={s.detail?.chat.headRevision ?? null}
          headSourceHash={s.detail?.reader.headSourceHash ?? null}
          hasActiveRun={Boolean(s.active)}
          scope={s.viewKey}
          activities={s.detail?.reader.activity ?? []}
          request={s.requestActivity}
          connected={s.connected}
          notificationsOpen={state.modal.kind === 'activity-notifications'}
          onOpenNotifications={actions.openActivityNotifications}
          onCloseNotifications={actions.closeModal}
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
        !compactComposer &&
        !s.hasPendingRequest &&
        !!s.detail &&
        !!s.library &&
        !s.promptWorkspace &&
        s.promptWorkspaceError && (
          <p className="composer-status fork-notice" role="alert">
            <span>{'모델 설정을 불러오지 못했어요.'}</span>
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
        !compactComposer &&
        !s.hasPendingRequest &&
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
        <DraftStorageNotice draftKey={storageKeys.draft(s.selected)} composer />
      )}
      {s.queueNotice && !sourceEditing && (
        <p className="composer-status fork-notice queue-notice" role="status">
          <span>{s.queueNotice}</span>
          <IconButton
            label={'알림 닫기'}
            icon={CloseIcon}
            size={14}
            className="fork-notice-close"
            onClick={s.dismissQueueNotice}
          />
        </p>
      )}
      {s.queuedRequest && !sourceEditing && (
        <div className="queued-request" role="group" aria-label={'예약한 다음 요청'}>
          <QueueEndIcon size={14} aria-hidden="true" />
          <span className="queued-request-label">{'예약한 다음 요청'}</span>
          <span className="queued-request-text">{s.queuedRequest.text}</span>
          <IconButton
            label={'예약 취소'}
            icon={CloseIcon}
            size={14}
            className="fork-notice-close"
            onClick={s.cancelQueuedRequest}
          />
        </div>
      )}
      {compactComposer && !sourceEditing && (
        <button
          type="button"
          className="secondary resume-writing"
          onClick={() => {
            setFocus(false);
            requestAnimationFrame(() => s.input.current?.focus({ preventScroll: true }));
          }}
        >
          <EditIcon size={16} aria-hidden="true" />
          {draftEmpty && !s.draftImages.length ? '이어 쓰기' : '초안 이어 쓰기'}
        </button>
      )}
      {!sourceEditing && !compactComposer && !focus && s.detail && flashbackLabel && (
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
              s.hasPendingRequest ||
              s.submitting.includes(s.viewKey) ||
              !!s.active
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
          void s.addDraftImages(Array.from(event.dataTransfer.files));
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
          resetKey={s.viewKey}
          {...suggestion.inputHandlers}
          data-suggestion={suggestion.text && !suggestion.isDraftMode ? 'true' : undefined}
          aria-describedby={suggestion.text ? 'input-suggestion-hint' : undefined}
          onSelect={s.rememberCursor}
          onChange={(event) => s.editDraft(event.target.value)}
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
              <div className="composer-menu-group" role="group" aria-label={'본문 모델'}>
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
              disabled={s.imagesDecoding || s.submitting.includes(s.viewKey)}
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

            {(creativePresets.length > 0 || !!s.library || hasCreativeOptions) && (
              <div className="composer-menu-group" role="group" aria-label={'창작 옵션'}>
                {creativePresets.length > 0 && (
                  <label className="composer-menu-choice">
                    <span>{'옵션 프리셋'}</span>
                    <select
                      aria-label={'빠른 옵션 프리셋'}
                      aria-describedby={optionsDirty ? 'composer-options-review' : undefined}
                      value={quickPresetValue}
                      disabled={
                        s.quickBusy || optionsBusy || optionsDirty || s.profileDirty || !s.detail
                      }
                      onChange={(event) => {
                        const chosen = event.target.value;
                        if (chosen === 'custom') return;
                        void s.quickChange('combination', chosen === 'default' ? '' : chosen);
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
                {s.library && (
                  <button
                    type="button"
                    className="secondary"
                    data-closes-composer-menu
                    data-testid="composer-menu-modules"
                    disabled={
                      s.quickBusy ||
                      optionsBusy ||
                      optionsDirty ||
                      s.profileDirty ||
                      !s.detail?.profile ||
                      !s.attachmentsReady ||
                      s.hasPendingRequest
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
                    disabled={!s.detail}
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
                  s.profileDirty ||
                  s.quickBusy ||
                  (draftEmpty && s.requestImagePreviews.length === 0)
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
                disabled={!s.detail?.chat.headRevision}
                onPointerEnter={() => ChatContextDialog.preload()}
                onFocus={() => ChatContextDialog.preload()}
                onClick={() => actions.openChatTool('lore')}
              >
                <LoreIcon size={18} aria-hidden="true" />
                {'마지막 장면의 로어'}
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
        {compact && !draftEmpty && <ComposerSizeToggle key={s.viewKey} input={s.input} />}
        {queueing ? (
          <div className="send-actions">
            {!draftEmpty && !s.queuedRequest && (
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
              aria-label={s.cancelling ? '원문 생성 취소 중' : '원문 생성 취소'}
              title={s.cancelling ? '원문 생성 취소 중…' : '원문 생성 중단'}
              disabled={s.cancelling}
              aria-busy={s.cancelling}
              onClick={() => void s.cancelActive()}
            >
              <StopIcon size={18} />
            </button>
          </div>
        ) : (
          <button
            key="send"
            type="submit"
            className="send-button"
            aria-label={s.hasPendingRequest ? '이전 요청 확인' : '원문 생성'}
            title={
              s.hasPendingRequest ? '이전 요청 접수 확인' : `보내기 (${sendKeyLabel(enterSend)})`
            }
            disabled={submitBlocked(draftEmpty)}
          >
            {s.hasPendingRequest ? <RefreshIcon size={20} /> : <SendIcon size={20} />}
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
