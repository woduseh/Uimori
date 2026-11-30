import { ArrowUp, Square, X } from 'lucide-react';
import type { ReactNode, RefObject } from 'react';
import { REQUEST_TEXT_MAX_CHARS } from '../../../core/content-limits.js';
import type { EditorFocus } from '../../../core/editor-focus.js';
import type {
  HelperContextCompactionSummary,
  HelperContextReference,
  HelperConversation,
  HelperResourceRef,
  HelperScope,
  HelperSelection,
  HelperTaskResultsView,
} from '../../../core/helper.js';
import type { ResourceKind } from '../../../core/resource-editing.js';
import { ActivityBar } from '../../ActivityBar.js';
import {
  type ActiveEditorContext,
  type CapturedEditorContext,
  saveActiveEditor,
} from '../../active-editor-bridge.js';
import { toUiMessage } from '../../api-errors.js';
import { ChatComposer, ComposerInput, sendKeyLabel } from '../../ChatComposer.js';
import { formatNumber } from '../../format.js';
import { HelperLiveActivity, type useHelperActivity } from '../../HelperActivity.js';
import { HelperAttachmentPicker, HelperDraftAttachments } from '../../HelperAttachments.js';
import type { HelperConfirmationGrant } from '../../HelperConfirmations.js';
import { HelperContextUsage } from '../../HelperContextUsage.js';
import {
  HelperMentionMenu,
  helperReferenceKindLabel,
  helperReferenceLabel,
} from '../../HelperMentionMenu.js';
import type { useHelperAttachmentDraft } from '../../helper-attachment-draft.js';
import { referenceKey } from '../../helper-mentions.js';
import { writeHelperDraftStorage } from '../../helper-recovery.js';
import { IconButton } from '../../IconButton.js';
import { NoticeBanner } from '../../NoticeBanner.js';
import { contentSectionRegistry, presetSectionRegistry } from '../../studio-sections.js';
import { CloseIcon, SettingsIcon } from '../../ui-icons.js';
import type { HelperTaskView } from '../../useHelperConversation.js';
import {
  HELPER_SELECTION_DEFAULT_REQUEST,
  type HelperOutbox,
  type HelperPanelAction,
  type SelectedOutline,
} from './helper-panel-reducer.js';
import {
  HELPER_STATUS_LABELS,
  HelperTaskElapsed,
  helperTaskTone,
  isHelperTaskAttention,
} from './helper-task-view.js';
import type { useHelperMentions } from './useHelperMentions.js';

function editorFocusParts(kind: ResourceKind, focus: EditorFocus) {
  const registry: readonly { id: string; labelKey: string }[] =
    kind === 'content' ? contentSectionRegistry : presetSectionRegistry;
  const section = registry.find((entry) => entry.id === focus.section);
  const item = focus.item?.label;
  const field = focus.field?.label;
  return {
    place: section ? section.labelKey : focus.section,
    detail: [
      item,
      field && field !== item ? field : '',
      focus.selection
        ? `선택 ${formatNumber(Number(focus.selection.to - focus.selection.from))}자`
        : '',
      focus.diagnostic
        ? `${formatNumber(Number(focus.diagnostic.line))}번째 줄 오류`
        : focus.diagnostics?.length
          ? `오류 ${formatNumber(Number(focus.diagnostics.length + (focus.diagnosticsOmitted ?? 0)))}개`
          : '',
    ]
      .filter(Boolean)
      .join(', '),
  };
}

export function HelperComposerSection({
  open,
  ready,
  compact,
  enterSend,
  scopeKey,
  scope,
  panelScope,
  conversation,
  conversationContext,
  summarizedTask,
  pendingCount,
  activityLabel,
  liveActivityOpen,
  onToggleLiveActivity,
  liveActivity,
  runningTask,
  queuedTasks,
  outbox,
  unpersisted,
  hydrated,
  busy,
  error,
  recoveryError,
  modelRequired,
  recoveryReadFailed,
  onModelSettings,
  onRetryRecovery,
  onDismissError,
  mentions,
  editorSuggestions,
  editorUnsaved,
  currentResource,
  displayEditor,
  shownFocus,
  editorFocusId,
  selectedOutline,
  selection,
  grants,
  mentionRefs,
  attachments,
  draft,
  inputRef,
  inputDisabled,
  submitDisabled,
  modelChip,
  shownUsage,
  dispatch,
  onClearResource,
  onEditDraft,
  onCancelTask,
  onSubmitRequest,
}: {
  open: boolean;
  ready: boolean;
  compact: boolean;
  enterSend: boolean;
  scopeKey: string;
  scope: HelperScope;
  panelScope: HelperScope;
  conversation: HelperConversation | null;
  conversationContext?: HelperContextCompactionSummary;
  summarizedTask?: HelperTaskView;
  pendingCount: number;
  activityLabel?: string;
  liveActivityOpen: boolean;
  onToggleLiveActivity: () => void;
  liveActivity: ReturnType<typeof useHelperActivity>;
  runningTask?: HelperTaskView;
  queuedTasks: HelperTaskView[];
  outbox: HelperOutbox | null;
  unpersisted: boolean;
  hydrated: boolean;
  busy: boolean;
  error: string | null;
  recoveryError: string | null;
  modelRequired: boolean;
  recoveryReadFailed: boolean;
  onModelSettings: () => void;
  onRetryRecovery: () => void;
  onDismissError: () => void;
  mentions: ReturnType<typeof useHelperMentions>;
  editorSuggestions: string[];
  editorUnsaved: boolean;
  currentResource: HelperResourceRef | null | undefined;
  displayEditor: ActiveEditorContext | CapturedEditorContext | null | undefined;
  shownFocus: EditorFocus | undefined;
  editorFocusId: string;
  selectedOutline: SelectedOutline | null;
  selection: HelperSelection | null;
  grants: readonly HelperConfirmationGrant[];
  mentionRefs: readonly HelperContextReference[];
  attachments: ReturnType<typeof useHelperAttachmentDraft>;
  draft: string;
  inputRef: RefObject<HTMLTextAreaElement | null>;
  inputDisabled: boolean;
  submitDisabled: boolean;
  modelChip: ReactNode;
  shownUsage: HelperTaskResultsView['usage'] | null;
  dispatch: (action: HelperPanelAction) => void;
  onClearResource?: () => void;
  onEditDraft: (text: string) => void;
  onCancelTask: (task: HelperTaskView) => Promise<void>;
  onSubmitRequest: () => void;
}) {
  const showContextChips = Boolean(
    currentResource ||
      (displayEditor && !currentResource) ||
      selectedOutline ||
      selection ||
      grants.length > 0 ||
      mentionRefs.length > 0
  );

  return (
    <footer className="helper-composer">
      {summarizedTask && (
        <>
          <ActivityBar
            tone={helperTaskTone(summarizedTask)}
            issue={isHelperTaskAttention(summarizedTask)}
            label={
              activityLabel ?? HELPER_STATUS_LABELS[summarizedTask.status] ?? summarizedTask.status
            }
            elapsed={<HelperTaskElapsed task={summarizedTask} visible={open} />}
            extra={pendingCount - 1}
            expanded={liveActivityOpen}
            collapsed={!liveActivityOpen}
            toggleLabel={'진행 과정'}
            toggleTitle={'진행 과정'}
            onToggle={onToggleLiveActivity}
            testId="helper-current-activity"
          />
          {liveActivityOpen && (
            <HelperLiveActivity
              key={summarizedTask.id}
              taskId={summarizedTask.id}
              status={summarizedTask.status}
              visible={open}
              source={liveActivity}
            />
          )}
        </>
      )}
      {outbox && !busy && (
        <div className="helper-outbox" role="status">
          <p>{unpersisted ? '보내지 못한 요청이 있어요.' : '접수 확인이 필요한 요청이 있어요.'}</p>
          <button
            type="button"
            className="secondary"
            disabled={
              !ready ||
              !hydrated ||
              !conversation ||
              conversation.id !== outbox.targetConversationId
            }
            onClick={() => dispatch({ type: 'OPEN_OUTBOX_DECISION', outbox })}
          >
            {'이전 요청 확인'}
          </button>
        </div>
      )}
      {error && (
        <NoticeBanner
          tone="error"
          className="helper-notice"
          actions={
            <>
              {modelRequired && (
                <button
                  type="button"
                  className="secondary helper-notice-lead"
                  onClick={onModelSettings}
                >
                  <SettingsIcon size={18} aria-hidden="true" />
                  {'모델 설정'}{' '}
                </button>
              )}
              {recoveryReadFailed && (
                <button type="button" className="secondary" onClick={onRetryRecovery}>
                  {'다시 불러오기'}
                </button>
              )}
              {!recoveryError && (
                <IconButton
                  icon={CloseIcon}
                  size={18}
                  label={'닫기'}
                  className="secondary"
                  onClick={onDismissError}
                />
              )}
            </>
          }
        >
          {error}
        </NoticeBanner>
      )}
      {queuedTasks.length > 0 && (
        <div
          className="helper-followup-tray"
          aria-label={'대기 중인 요청'}
          data-testid="helper-followup-tray"
        >
          {queuedTasks.map((queuedTask, index) => (
            <div key={`queue-${queuedTask.id}`} className="helper-followup-item" data-kind="queue">
              <span className="helper-followup-badge" data-kind="queue">
                {'대기 요청'}
              </span>
              <span className="helper-followup-text">{queuedTask.request}</span>
              <small className="helper-followup-meta">{`대기 #${index + 1}`}</small>
              <button
                type="button"
                className="helper-chip-dismiss"
                aria-label={'이 대기 요청 취소'}
                onClick={() => void onCancelTask(queuedTask)}
              >
                <X size={14} aria-hidden="true" />
              </button>
            </div>
          ))}
        </div>
      )}
      {mentions.open && (
        <HelperMentionMenu
          items={mentions.items}
          selectedIndex={mentions.selectedIndex}
          loading={mentions.loading}
          onSelect={mentions.choose}
          onHover={mentions.setSelectedIndex}
        />
      )}
      {editorSuggestions.length > 0 && (
        <div className="helper-editor-suggestions">
          {editorUnsaved && (
            <p className="muted">
              {
                '도우미는 저장하지 않은 입력까지 읽어요. 도우미가 이 자료를 고치면 저장본만 바뀌고 입력은 그대로 남아요. 그때는 편집기에서 바뀐 저장본을 확인하고 입력을 정리해요.'
              }
            </p>
          )}
          <ul className="helper-start-list" aria-label={'추천 요청'}>
            {editorSuggestions.map((suggestion) => (
              <li key={suggestion}>
                <button
                  type="button"
                  className="secondary"
                  disabled={!ready}
                  onClick={() => {
                    onEditDraft(suggestion);
                    inputRef.current?.focus();
                  }}
                >
                  {suggestion}
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
      <ChatComposer
        className="helper-request-composer"
        onDragOver={(event) => {
          if (event.dataTransfer.types.includes('Files')) event.preventDefault();
        }}
        onDrop={(event) => {
          if (!event.dataTransfer.files.length) return;
          event.preventDefault();
          if (ready && conversation && !busy)
            void attachments.addFiles(Array.from(event.dataTransfer.files));
        }}
        onSubmit={(event) => {
          event.preventDefault();
          if (hydrated) onSubmitRequest();
        }}
      >
        <HelperDraftAttachments
          draft={attachments.draft}
          remove={attachments.remove}
          disabled={busy || attachments.busy}
        />
        {showContextChips && (
          <div className="composer-request-chips helper-context-chips">
            {currentResource && JSON.stringify(scope) === JSON.stringify(panelScope) && (
              <div className="helper-context-chip helper-editor">
                <span className="helper-chip-label">{`참고 자료: ${currentResource.title}`}</span>
                <button
                  type="button"
                  className="helper-chip-dismiss"
                  aria-label={'대상 해제'}
                  onClick={() => {
                    dispatch({ type: 'SET_FROZEN_CONTEXT', scopeKey, resource: null });
                    onClearResource?.();
                  }}
                >
                  <X size={14} aria-hidden="true" />
                </button>
              </div>
            )}
            {displayEditor && !currentResource && (
              <div className="helper-context-chip helper-editor helper-editor-draft">
                <span className="helper-chip-label">
                  {`편집 중: ${displayEditor.title || '이름 없는 자료'}`}
                </span>
                {editorUnsaved && (
                  <>
                    <span className="helper-chip-badge helper-editor-unsaved">{'저장 전'}</span>
                    <button
                      type="button"
                      className="helper-chip-action"
                      aria-label={'편집 중인 자료 저장'}
                      onClick={async () => {
                        try {
                          await saveActiveEditor();
                        } catch (cause) {
                          dispatch({
                            type: 'SET_ERROR',
                            scopeKey,
                            error: toUiMessage(cause, '편집 초안을 확인하지 못했어요.'),
                          });
                        }
                      }}
                    >
                      {'저장'}
                    </button>
                  </>
                )}
              </div>
            )}
            {shownFocus &&
              displayEditor &&
              (() => {
                const parts = editorFocusParts(displayEditor.kind, shownFocus);
                return (
                  <div
                    className="helper-context-chip helper-editor-focus"
                    data-testid="helper-editor-focus"
                    aria-label={'도우미가 볼 위치'}
                    role="group"
                  >
                    <span className="helper-chip-badge">{parts.place}</span>
                    {parts.detail && <span className="helper-chip-label">{parts.detail}</span>}
                    <button
                      type="button"
                      className="helper-chip-dismiss"
                      aria-label={'도우미가 볼 위치 빼기'}
                      onClick={() =>
                        dispatch({ type: 'DETACH_FOCUS', scopeKey, focusKey: editorFocusId })
                      }
                    >
                      <X size={14} aria-hidden="true" />
                    </button>
                  </div>
                );
              })()}
            {selectedOutline && (
              <div className="helper-context-chip helper-outline-selection">
                <span className="helper-chip-badge">
                  {selectedOutline.target.purpose === 'review' ? '읽기 전용 점검' : '플롯'}
                </span>
                <span className="helper-chip-label">{selectedOutline.title}</span>
                {draft !== selectedOutline.request && (
                  <button
                    type="button"
                    className="helper-chip-action"
                    disabled={!hydrated}
                    onClick={() =>
                      onEditDraft(
                        draft.trim()
                          ? `${draft}\n\n${selectedOutline.request}`
                          : selectedOutline.request
                      )
                    }
                  >
                    {'준비한 요청 덧붙이기'}
                  </button>
                )}
                <button
                  type="button"
                  className="helper-chip-dismiss"
                  aria-label={'대상 해제'}
                  onClick={() => {
                    dispatch({ type: 'SET_OUTLINE', scopeKey, outline: null });
                    writeHelperDraftStorage('outline', scopeKey, null);
                    if (draft === selectedOutline.request) onEditDraft('');
                  }}
                >
                  <X size={14} aria-hidden="true" />
                </button>
              </div>
            )}
            {grants.map((grant) => (
              <div key={grant.id} className="helper-context-chip helper-confirmation-chip">
                <span className="helper-chip-label">{`확인: ${grant.operation}`}</span>
                <button
                  type="button"
                  className="helper-chip-dismiss"
                  aria-label={`${grant.operation} 확인 빼기`}
                  onClick={() => dispatch({ type: 'REMOVE_GRANT', scopeKey, grantId: grant.id })}
                >
                  <X size={14} aria-hidden="true" />
                </button>
              </div>
            ))}
            {mentionRefs.map((ref) => {
              const label = helperReferenceLabel(ref);
              return (
                <div
                  key={referenceKey(ref)}
                  className="helper-context-chip helper-mention-chip"
                  data-testid="helper-mention-chip"
                >
                  <span className="helper-chip-badge">{helperReferenceKindLabel(ref)}</span>
                  <span className="helper-chip-label">{label}</span>
                  <button
                    type="button"
                    className="helper-chip-dismiss"
                    aria-label={`${label} 참조 제거`}
                    onClick={() =>
                      dispatch({
                        type: 'REMOVE_MENTION_REF',
                        scopeKey,
                        key: referenceKey(ref),
                      })
                    }
                  >
                    <X size={14} aria-hidden="true" />
                  </button>
                </div>
              );
            })}
            {selection && (
              <div className="helper-context-chip helper-selection">
                <details>
                  <summary>{`선택한 원문: ${formatNumber(Number(selection.text.length))}자`}</summary>
                  <p>{selection.text}</p>
                </details>
                <button
                  type="button"
                  className="helper-chip-dismiss"
                  aria-label={'선택 해제'}
                  onClick={() => {
                    if (draft === HELPER_SELECTION_DEFAULT_REQUEST) onEditDraft('');
                    dispatch({ type: 'SET_SELECTION', scopeKey, selection: null });
                    writeHelperDraftStorage('selection', scopeKey, null);
                  }}
                >
                  <X size={14} aria-hidden="true" />
                </button>
              </div>
            )}
          </div>
        )}
        <ComposerInput
          inputRef={inputRef}
          enterSend={enterSend}
          aria-label={'도우미에게 요청'}
          value={draft}
          disabled={inputDisabled}
          placeholder={
            compact
              ? '도우미에게 요청하기'
              : `도우미에게 요청하기 (${sendKeyLabel(enterSend)} 보내기)`
          }
          maxLength={REQUEST_TEXT_MAX_CHARS}
          onChange={(event) => {
            onEditDraft(event.target.value);
            mentions.syncTrigger(event.target.value, event.target.selectionStart);
          }}
          onClick={(event) =>
            mentions.syncTrigger(event.currentTarget.value, event.currentTarget.selectionStart)
          }
          onKeyUp={(event) => {
            if (
              ['ArrowLeft', 'ArrowRight', 'Home', 'End', 'Backspace', 'Delete'].includes(event.key)
            )
              mentions.syncTrigger(event.currentTarget.value, event.currentTarget.selectionStart);
          }}
          onKeyDown={mentions.handleKeyDown}
          onPaste={(event) => {
            const files = Array.from(event.clipboardData.files);
            if (!files.length) return;
            event.preventDefault();
            if (!busy) void attachments.addFiles(files);
          }}
          onSend={onSubmitRequest}
        />
        <div className="quick-controls">
          <HelperAttachmentPicker
            accept={attachments.accept}
            disabled={!ready || !conversation || busy || attachments.busy}
            addFiles={attachments.addFiles}
          />
          {modelChip}
          {shownUsage && <HelperContextUsage usage={shownUsage} context={conversationContext} />}
        </div>
        <div className="send-actions">
          {runningTask && (
            <button
              className="send-button helper-stop"
              type="button"
              aria-label={'진행 중인 도우미 작업 취소'}
              title={'진행 중인 도우미 작업 취소'}
              onClick={() => void onCancelTask(runningTask)}
            >
              <Square size={18} aria-hidden="true" />
            </button>
          )}
          <button
            className="send-button"
            type="submit"
            aria-label={
              outbox ? '도우미 이전 요청 확인' : !runningTask ? '도우미 요청 보내기' : '다음 요청'
            }
            title={outbox ? '이전 요청 확인' : !runningTask ? '도우미 요청 보내기' : '다음 요청'}
            disabled={submitDisabled}
          >
            <ArrowUp size={20} aria-hidden="true" />
          </button>
        </div>
      </ChatComposer>
    </footer>
  );
}
