import { Check, Copy, MessageCircle } from 'lucide-react';
import { useEffect, useState, type RefObject } from 'react';
import { REQUEST_TEXT_MAX_CHARS } from '../../../core/content-limits.js';
import type {
  HelperContextReference,
  HelperConversation,
  HelperMessage,
  HelperScope,
  HelperTaskResultTarget,
  HelperTaskResultsView,
} from '../../../core/helper.js';
import type { Chat } from '../../../core/types.js';
import { formatNumber } from '../../format.js';
import { HelperActivityDetails, type useHelperActivity } from '../../HelperActivity.js';
import { HelperArtifactCard } from '../../HelperArtifactCard.js';
import { HelperStoredFiles } from '../../HelperAttachments.js';
import type {
  HelperConfirmationGrant,
  HelperConfirmationTarget,
} from '../../HelperConfirmations.js';
import { helperReferenceKindLabel, helperReferenceLabel } from '../../HelperMentionMenu.js';
import { HelperMessageProse } from '../../HelperMessageProse.js';
import { HelperTaskResults } from '../../HelperTaskResults.js';
import { referenceKey } from '../../helper-mentions.js';
import { helperTaskError } from '../../helper-task-error.js';
import { IconButton } from '../../IconButton.js';
import { LoadingState } from '../../LoadingState.js';
import { RequestMessage } from '../../RequestMessage.js';
import { RetryFailure } from '../../RetryFailure.js';
import { PartialResponse, ResponseDisplay } from '../../StreamingResponse.js';
import { TurnStatus } from '../../TurnStatus.js';
import { LibraryIcon } from '../../ui-icons.js';
import type { HelperTaskView } from '../../useHelperConversation.js';
import { usageCompact } from '../../usage-display.js';
import {
  HELPER_STATUS_LABELS,
  HelperTaskElapsed,
  helperTaskActivityKey,
  helperTaskElapsed,
  helperTaskTone,
  isHelperTaskActive,
  isSavedHelperActivityOpen,
} from './helper-task-view.js';

const STARTER_KEYS: Record<HelperScope['kind'], string[]> = {
  chat: [
    '지금까지의 줄거리를 요약해 줘',
    '최근 장면에서 설정이 어긋난 곳을 찾아 줘',
    '다음 장면 전개를 세 가지 제안해 줘',
  ],
  library: [
    '서재 자료를 폴더로 정리할 방법을 제안해 줘',
    '설명이 비어 있는 자료를 찾아 줘',
    '새 봇 초안을 같이 만들어 줘',
  ],
};

function HelperResponseActions({ text }: { text: string }) {
  const [copyState, setCopyState] = useState<'idle' | 'copying' | 'copied' | 'failed'>('idle');

  useEffect(() => {
    if (copyState !== 'copied') return;
    const timer = setTimeout(() => setCopyState('idle'), 1800);
    return () => clearTimeout(timer);
  }, [copyState]);

  const copyResponse = async () => {
    setCopyState('copying');
    try {
      if (!navigator.clipboard) throw new Error('Clipboard unavailable');
      await navigator.clipboard.writeText(text);
      setCopyState('copied');
    } catch {
      setCopyState('failed');
    }
  };

  return (
    <>
      <IconButton
        icon={copyState === 'copied' ? Check : Copy}
        label={copyState === 'copied' ? '도우미 응답 복사됨' : '도우미 응답 복사'}
        className="secondary"
        size={18}
        disabled={copyState === 'copying'}
        onClick={() => void copyResponse()}
      />
      <span className="sr-only" role="status">
        {copyState === 'copied' ? '도우미 응답을 복사했어요.' : ''}
      </span>
      {copyState === 'failed' && (
        <p className="error helper-copy-error" role="alert">
          {'응답을 복사하지 못했어요.'}
        </p>
      )}
    </>
  );
}

export function HelperMessageStream({
  open,
  ready,
  scope,
  conversation,
  currentChat,
  messages,
  taskMap,
  answeredTaskIds,
  latestTaskId,
  summarizedTask,
  activityLabel,
  liveActivity,
  openTaskActivities,
  responseDisplay,
  loading,
  loadingError,
  hasOlderMessages,
  loadingEarlier,
  busy,
  hasOutbox,
  hasPendingTasks,
  hydrated,
  editorSuggestionCount,
  grantIds,
  draft,
  scrollRef,
  contentRef,
  inputRef,
  onScroll,
  onLoadEarlier,
  onEditDraft,
  onSetTaskActivityOpen,
  onCancelTask,
  onRetryTask,
  onModelSettings,
  onOpenReference,
  onOpenTarget,
  onReportUsage,
  nameTarget,
  onConfirmGrant,
  onAnswerQuestion,
}: {
  open: boolean;
  ready: boolean;
  scope: HelperScope;
  conversation: HelperConversation | null;
  currentChat?: Chat;
  messages: HelperMessage[];
  taskMap: Map<string, HelperTaskView>;
  answeredTaskIds: Set<string>;
  latestTaskId?: string;
  summarizedTask?: HelperTaskView;
  activityLabel?: string;
  liveActivity: ReturnType<typeof useHelperActivity>;
  openTaskActivities: Record<string, boolean>;
  responseDisplay: 'stream' | 'complete';
  loading: boolean;
  loadingError: string | null;
  hasOlderMessages: boolean;
  loadingEarlier: boolean;
  busy: boolean;
  hasOutbox: boolean;
  hasPendingTasks: boolean;
  hydrated: boolean;
  editorSuggestionCount: number;
  grantIds: string[];
  draft: string;
  scrollRef: RefObject<HTMLDivElement | null>;
  contentRef: RefObject<HTMLDivElement | null>;
  inputRef: RefObject<HTMLTextAreaElement | null>;
  onScroll: () => void;
  onLoadEarlier: () => void;
  onEditDraft: (text: string) => void;
  onSetTaskActivityOpen: (taskId: string, open: boolean) => void;
  onCancelTask: (task: HelperTaskView) => Promise<void>;
  onRetryTask: (task: HelperTaskView, text?: string, resume?: boolean) => Promise<boolean>;
  onModelSettings: () => void;
  onOpenReference?: (ref: HelperContextReference) => Promise<void> | void;
  onOpenTarget?: (target: HelperTaskResultTarget) => Promise<void> | void;
  onReportUsage: (taskId: string, usage: HelperTaskResultsView['usage']) => void;
  nameTarget: (target: HelperConfirmationTarget) => string;
  onConfirmGrant: (grant: HelperConfirmationGrant) => void;
  onAnswerQuestion: (choice: string) => Promise<void>;
}) {
  const renderTaskStatus = (task: HelperTaskView) => (
    <div className="helper-task" data-task-id={task.id}>
      <TurnStatus
        key={`${task.id}:${isHelperTaskActive(task) ? 'active' : 'settled'}`}
        tone={helperTaskTone(task)}
        quiet={task.status === 'completed' || task.id === summarizedTask?.id}
        text={
          (task.id === summarizedTask?.id ? activityLabel : undefined) ??
          HELPER_STATUS_LABELS[task.status] ??
          task.status
        }
        elapsed={
          task.id === summarizedTask?.id ? undefined : isHelperTaskActive(task) ? (
            <HelperTaskElapsed task={task} visible={open} />
          ) : (
            helperTaskElapsed(task, Date.now())
          )
        }
        storageKey={helperTaskActivityKey(task)}
        onOpenChange={(nextOpen) => onSetTaskActivityOpen(task.id, nextOpen)}
        dataProps={{ 'data-testid': 'helper-task-activity', 'data-task-id': task.id }}
      >
        <div className="helper-task-meta ui-meta-row">
          <span>{`모델: ${task.modelTitle ?? '미확인'}`}</span>
          <span>
            {task.usage.outputTokens == null
              ? `실행 요청 ${formatNumber(task.usage.modelCalls)}회, 출력 미확인`
              : `실행 요청 ${formatNumber(task.usage.modelCalls)}회, 출력 ${usageCompact(task.usage.outputTokens)} 토큰`}
          </span>
        </div>
        {task.error && <p className="error">{helperTaskError(task.error)}</p>}
        {task.completedEffects && <p>{`저장한 작업: ${'완료된 도우미 작업'}`}</p>}
        <HelperActivityDetails
          inline
          taskId={task.id}
          status={task.status}
          visible={open && (openTaskActivities[task.id] ?? isSavedHelperActivityOpen(task))}
          source={task.id === summarizedTask?.id ? liveActivity : undefined}
        />
        {isHelperTaskActive(task) && (
          <div className="form-actions">
            <button type="button" className="secondary" onClick={() => void onCancelTask(task)}>
              {task.status === 'queued' ? '이 대기 요청 취소' : '진행 중인 도우미 작업 취소'}
            </button>
          </div>
        )}
      </TurnStatus>
      {task.instructions?.map((instruction) => (
        <div
          className="helper-instruction"
          data-status={instruction.status}
          key={instruction.id}
          data-testid="helper-instruction"
        >
          <small role="status">{`추가 지시: ${String(instruction.status) === 'pending' ? '전달 대기' : String(instruction.status) === 'delivered' ? '작업 입력에 반영' : String(instruction.status) === 'unconfirmed' ? '전달 여부 미확인' : '전달 전에 작업 종료'}`}</small>
          <p>{instruction.text}</p>
          {(instruction.status === 'not-delivered' || instruction.status === 'unconfirmed') && (
            <button
              type="button"
              className="secondary"
              onClick={() => {
                onEditDraft(draft.trim() ? `${draft}\n\n${instruction.text}` : instruction.text);
                inputRef.current?.focus();
              }}
            >
              {'입력창에 가져오기'}
            </button>
          )}
        </div>
      ))}
      {!answeredTaskIds.has(task.id) && (
        <div className="run-outcome">
          <ResponseDisplay
            mode={responseDisplay}
            taskKind="helper"
            taskId={task.id}
            taskStatus={task.status}
            visible={open}
          />
        </div>
      )}
      {!isHelperTaskActive(task) && task.status !== 'completed' && (
        <>
          {task.completedEffects && (
            <p role="status" data-testid="helper-completed-effects">
              {`변경 사항 ${formatNumber(task.completedEffects.count)}건을 저장했지만 응답을 완료하지 못했어요.`}
            </p>
          )}
          <RetryFailure
            status={task.status}
            error={task.error}
            disabled={busy || hasOutbox}
            onResume={task.resumable ? () => void onRetryTask(task, undefined, true) : undefined}
            onRetry={task.completedEffects ? undefined : () => void onRetryTask(task)}
            onSettings={onModelSettings}
          />
        </>
      )}
    </div>
  );

  return (
    <div ref={scrollRef} className="helper-messages" onScroll={onScroll}>
      <div
        ref={contentRef}
        className={`helper-thread-content${messages.length === 0 ? ' helper-thread-empty' : ''}`}
      >
        {hasOlderMessages && (
          <button
            type="button"
            className="secondary"
            disabled={loadingEarlier}
            onClick={onLoadEarlier}
          >
            {'이전 메시지 불러오기'}
          </button>
        )}
        {loading ? (
          <LoadingState
            presentation={messages.length ? 'inline' : 'region'}
            loading={!loadingError}
            error={loadingError}
            label={'대화를 불러오는 중이에요…'}
          />
        ) : null}
        {conversation && !loading && messages.length === 0 && (
          <div className="helper-start" data-testid="helper-start">
            <p className="helper-start-scope">
              {scope.kind === 'chat' ? (
                <MessageCircle size={16} aria-hidden="true" />
              ) : (
                <LibraryIcon size={16} aria-hidden="true" />
              )}
              <span>
                {scope.kind === 'chat' && scope.chatId === currentChat?.id
                  ? currentChat.title
                  : scope.kind === 'chat'
                    ? '채팅 도우미'
                    : '서재 도우미'}
              </span>
            </p>
            {editorSuggestionCount === 0 && (
              <ul className="helper-start-list" aria-label={'시작 요청'}>
                {STARTER_KEYS[scope.kind].map((key) => (
                  <li key={key}>
                    <button
                      type="button"
                      className="secondary"
                      disabled={!ready}
                      onClick={() => {
                        onEditDraft(key);
                        inputRef.current?.focus();
                      }}
                    >
                      {key}
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
        {conversation &&
          messages.map((message) => {
            const task = taskMap.get(message.taskId);
            const status = task?.status ?? message.taskStatus;
            const messageDisabled = busy || hasOutbox || hasPendingTasks;
            const response = (
              <>
                <HelperMessageProse text={message.text} />
                <div className="helper-response-actions">
                  <HelperResponseActions text={message.text} />
                </div>
              </>
            );
            return (
              <article
                key={message.id}
                className={`helper-message ${message.role === 'user' ? 'request' : message.role}`}
                data-message-id={message.id}
                data-task-id={message.taskId}
              >
                {message.role === 'user' ? (
                  <RequestMessage
                    runId={message.taskId}
                    request={message.text}
                    images={message.images}
                    maxLength={REQUEST_TEXT_MAX_CHARS}
                    disabled={messageDisabled}
                  />
                ) : responseDisplay === 'complete' && status !== 'completed' ? (
                  status && !['queued', 'running'].includes(status) ? (
                    <PartialResponse>{response}</PartialResponse>
                  ) : null
                ) : (
                  response
                )}
                {message.role === 'user' && (message.references?.length ?? 0) > 0 && (
                  <div className="helper-message-references" aria-label={'지정한 참고 대상'}>
                    {message.references!.map((ref) =>
                      onOpenReference ? (
                        <button
                          key={referenceKey(ref)}
                          type="button"
                          className="helper-context-chip helper-mention-chip helper-mention-chip-link"
                          onClick={() => void onOpenReference(ref)}
                        >
                          <span className="helper-chip-badge">{helperReferenceKindLabel(ref)}</span>
                          <span className="helper-chip-label">{helperReferenceLabel(ref)}</span>
                        </button>
                      ) : (
                        <span
                          key={referenceKey(ref)}
                          className="helper-context-chip helper-mention-chip"
                        >
                          <span className="helper-chip-badge">{helperReferenceKindLabel(ref)}</span>
                          <span className="helper-chip-label">{helperReferenceLabel(ref)}</span>
                        </span>
                      )
                    )}
                  </div>
                )}
                {message.role === 'user' && <HelperStoredFiles files={message.files} />}
                {message.artifacts.map((artifact) => (
                  <HelperArtifactCard
                    conversationId={conversation.id}
                    key={`${artifact.id}:${artifact.revision}`}
                    {...artifact}
                  />
                ))}
                {task && (message.role === 'assistant' || !answeredTaskIds.has(task.id)) && (
                  <div className="helper-turn-meta">
                    <HelperTaskResults
                      taskId={task.id}
                      status={task.status}
                      visible={open}
                      eager={task.id === latestTaskId}
                      onUsage={task.id === latestTaskId ? onReportUsage : undefined}
                      onOpenTarget={onOpenTarget}
                      confirmation={{
                        nameTarget,
                        pending: grantIds,
                        latestTaskId,
                        onConfirm: task.id === latestTaskId ? onConfirmGrant : undefined,
                      }}
                      questionAnswer={{
                        isLatest: task.id === latestTaskId,
                        disabled: messageDisabled || !hydrated,
                        onAnswer: (choice) => void onAnswerQuestion(choice),
                      }}
                    />
                    {renderTaskStatus(task)}
                  </div>
                )}
              </article>
            );
          })}
      </div>
    </div>
  );
}
