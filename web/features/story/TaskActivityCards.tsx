import { illustrationEndpoints } from '#contracts';
import { useQuery } from '@tanstack/react-query';
import { useEffect, useRef } from 'react';
import type { IllustrationDetail } from '../../../core/illustration.js';
import type { ReaderActivity, ReaderNavigationItem } from '../../../core/types.js';
import { callEndpoint } from '../../lib/api.js';
import { toUiMessage } from '../../lib/api-errors.js';
import { illustrationPresetTitle } from '../../lib/builtin-labels.js';
import { formatDate, formatNumber } from '../../lib/format.js';
import { queryKeys } from '../../lib/query-client.js';
import { runStatusLabels } from '../../lib/run-status-labels.js';
import { LoadingState } from '../../ui/LoadingState.js';
import { NoticeBanner } from '../../ui/NoticeBanner.js';
import { RefreshIcon, SettingsIcon } from '../../ui/ui-icons.js';
import {
  illustrationActive,
  illustrationDirectingModeLabels,
  illustrationGeneratorLabels,
  illustrationReconcilable,
  illustrationRetryable,
  illustrationSkipped,
} from '../illustration/illustration-labels.js';
import { formatUsdSummary } from '../providers/pricing-display.js';
import {
  activityGeneratorLabel,
  activityStageLabel,
  activityStatusBadgeLabel,
  activityTaskTitle,
  formatActivityDiagnosticCopy,
  resolveActivityDiagnostic,
  type ActivitySettingsTarget,
} from '../workspace/activity-diagnostics.js';
import {
  activityAcknowledgementKey,
  elapsedLabel,
  hideActivityKeys,
  sceneFullLabel,
  sceneSummaryLabel,
} from '../workspace/activity-notices.js';
import { activityStatusLabel } from '../workspace/ActivityStatus.js';
import {
  CopyTextButton,
  TaskHistoryDuration,
  TaskHistoryRow,
  TaskHistorySection,
  TaskHistoryTime,
  TaskStatusBadge,
  taskStatusTone,
} from './TaskHistory.js';
import { CheckIcon, HelperIcon, LibraryIcon, StopIcon } from '../../ui/ui-icons.js';
import type { StatusTone } from './TurnStatus.js';
import type { RequestActivity } from './useStory.js';

export function PendingRequestCard({
  request,
  tone,
  viewKey,
  recoverable,
  recoveryBusy,
  pendingRequestText,
  error,
  focused,
  focusTrigger,
  onRecoverRequest,
  onForgetPendingRequest,
  onClose,
}: {
  request: RequestActivity;
  tone: StatusTone;
  viewKey: string;
  recoverable: boolean;
  recoveryBusy: boolean;
  pendingRequestText: string | null;
  error: string | null;
  focused: boolean;
  focusTrigger: number;
  onRecoverRequest?: (requestId: string) => void;
  onForgetPendingRequest: (requestId: string) => boolean;
  onClose: () => void;
}) {
  const cardRef = useRef<HTMLElement>(null);
  const recoverButtonRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!focused || !focusTrigger) return;
    const frame = requestAnimationFrame(() => {
      cardRef.current?.scrollIntoView({ block: 'nearest' });
      recoverButtonRef.current?.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(frame);
  }, [focused, focusTrigger]);

  return (
    <article
      ref={cardRef}
      className="tasks-request-card"
      data-testid="activity-request-notice"
      data-activity-id={request.runId ?? request.id}
      data-tone={tone}
      data-focused={focused ? 'true' : undefined}
    >
      <div className="tasks-request-card-head">
        <TaskStatusBadge tone={tone} label={activityStatusBadgeLabel(request.status)} />
        <strong className="tasks-request-card-title">{'장면 생성 요청'}</strong>
        <span className="ui-meta-row task-history-meta">
          <TaskHistoryDuration startedAt={request.startedAt} finishedAt={null} />
          <TaskHistoryTime at={request.startedAt} />
        </span>
      </div>
      {request.status === 'uncertain' ? (
        <>
          <p className="tasks-request-card-note">
            {recoverable
              ? '전송 중 연결이 끊겼어요. 같은 요청 키로 접수 여부를 다시 확인할 수 있어요.'
              : '이 탭에 복구 가능한 요청 정보가 없어요.'}
          </p>
          {request.confirmationBlocked && (
            <p className="tasks-request-card-note">
              {
                '지금은 이전 요청의 접수 여부를 자동으로 확인할 수 없어요. 기록을 지우고 새로 쓰면 이미 서버에 접수된 작업과 비용이 중복될 수 있어요.'
              }
            </p>
          )}
        </>
      ) : (
        <p className="tasks-request-card-note">
          {activityStatusLabel({ kind: 'request', status: request.status })}
        </p>
      )}
      {pendingRequestText && <p className="tasks-request-card-preview">{pendingRequestText}</p>}
      {recoverable && error && <NoticeBanner tone="error">{error}</NoticeBanner>}
      {request.status === 'uncertain' && (
        <div className="tasks-request-card-actions">
          {recoverable && onRecoverRequest && (
            <button
              ref={recoverButtonRef}
              type="button"
              className="primary"
              disabled={recoveryBusy}
              aria-busy={recoveryBusy}
              onClick={() => onRecoverRequest(request.id)}
            >
              {recoveryBusy ? '확인 중…' : '접수 확인'}
            </button>
          )}
          <button
            type="button"
            className="secondary"
            onClick={() => {
              hideActivityKeys(viewKey, [request.id]);
              onClose();
            }}
          >
            {'나중에'}
          </button>
          {request.confirmationBlocked && (
            <button
              type="button"
              className="secondary"
              disabled={recoveryBusy}
              onClick={() => {
                onForgetPendingRequest(request.id);
              }}
            >
              {'기록 지우고 새로 쓰기'}
            </button>
          )}
        </div>
      )}
    </article>
  );
}

export function IllustrationTaskDetails({
  item,
  scene,
  busy,
  onReconcile,
  onRetry,
  onOpenSettings,
  onCopyError,
}: {
  item: ReaderActivity;
  scene?: ReaderNavigationItem;
  busy: boolean;
  onReconcile: () => void;
  onRetry: () => void;
  onOpenSettings?: (target: ActivitySettingsTarget) => void;
  onCopyError: (message: string) => void;
}) {
  const detailQuery = useQuery<IllustrationDetail>({
    queryKey: queryKeys.illustrationDetail(item.id, `${item.status}:${item.updatedAt}`),
    queryFn: ({ signal }) =>
      callEndpoint(
        illustrationEndpoints.readIllustration,
        { id: item.id },
        signal
      ) as unknown as Promise<IllustrationDetail>,
  });
  if (detailQuery.isPending) {
    return (
      <LoadingState presentation="inline" loading label={'삽화 작업 상세를 불러오는 중이에요…'} />
    );
  }
  if (detailQuery.error || !detailQuery.data) {
    return (
      <LoadingState
        presentation="inline"
        loading={false}
        error={detailQuery.error ? toUiMessage(detailQuery.error) : '상세 정보를 찾을 수 없어요.'}
        onRetry={() => void detailQuery.refetch()}
      />
    );
  }
  const detail = detailQuery.data;
  const diagnostic =
    detail.status !== 'completed' && !illustrationActive(detail)
      ? resolveActivityDiagnostic({
          kind: 'illustration',
          status: detail.status,
          error: detail.error,
          executionUncertain: detail.status === 'interrupted',
          illustrationDiagnostic: detail.diagnostic,
          summaryErrorDetail: item.summary?.errorDetail,
        })
      : null;
  const gen = illustrationGeneratorLabels[detail.generator] ?? detail.generator;
  const presetTitle = detail.preset ? illustrationPresetTitle(detail.preset) : null;
  const compiled = detail.diagnostic?.compiled;
  const usage = detail.usage;
  const retryCount = detail.diagnostic?.retries.length ?? 0;
  const stageText = activityStageLabel('illustration', detail.diagnostic?.stage);
  const fullScene = sceneFullLabel(scene);
  const startedLabel = formatDate(new Date(item.startedAt), {
    dateStyle: 'medium',
    timeStyle: 'medium',
  });
  const durationLabel = item.finishedAt
    ? elapsedLabel(item.startedAt, Date.parse(item.finishedAt))
    : elapsedLabel(item.startedAt, Date.now());
  const showDetailReconcile = illustrationReconcilable(detail);
  const showDetailRetry = detail.generator === 'comfyui' && illustrationRetryable(detail);
  return (
    <TaskHistorySection
      title={'삽화 작업 상세'}
      actions={
        <>
          {showDetailReconcile && (
            <button
              type="button"
              className="secondary"
              disabled={busy}
              title={'이미 접수된 결과만 읽어요. 새로 그리지 않아요.'}
              onClick={onReconcile}
            >
              <RefreshIcon size={16} aria-hidden="true" />
              {'결과 확인'}
            </button>
          )}
          {showDetailRetry && (
            <button
              type="button"
              className="secondary"
              disabled={busy}
              title={'새 요청이 전송되며 사용량이 추가될 수 있어요.'}
              onClick={onRetry}
            >
              <RefreshIcon size={16} aria-hidden="true" />
              {'다시 시도'}
            </button>
          )}
          {diagnostic?.settingsTarget && onOpenSettings && (
            <button
              type="button"
              className="secondary"
              onClick={() => onOpenSettings(diagnostic.settingsTarget!)}
            >
              <SettingsIcon size={14} aria-hidden="true" />
              {diagnostic.settingsTarget.label}
            </button>
          )}
          <CopyTextButton
            text={() =>
              formatActivityDiagnosticCopy({
                title: activityTaskTitle('illustration', item.summary),
                statusLabel:
                  runStatusLabels[detail.status] ?? activityStatusBadgeLabel(detail.status),
                sceneLabel: fullScene,
                startedAt: startedLabel,
                duration: durationLabel,
                modelOrGenerator: gen,
                presetTitle,
                stageLabel: stageText,
                attempt: detail.attempt,
                diagnostic,
                runId: item.id,
              })
            }
            label={'진단 복사'}
            copiedLabel={'진단 복사됨'}
            onFailure={() => onCopyError('진단 정보를 복사하지 못했어요.')}
          />
        </>
      }
    >
      <dl className="task-history-facts">
        <div>
          <dt>{'생성기'}</dt>
          <dd>
            {retryCount > 0
              ? `${gen} (${detail.origin === 'automatic' ? '자동' : '직접 요청'}, ${formatNumber(detail.attempt)}번째 시도, 재요청 ${formatNumber(retryCount)}회)`
              : `${gen} (${detail.origin === 'automatic' ? '자동' : '직접 요청'}, ${formatNumber(detail.attempt)}번째 시도)`}
          </dd>
        </div>
        {detail.modelTitle && (
          <div>
            <dt>{detail.generator === 'codex' ? '모델' : '프롬프트 모델'}</dt>
            <dd>{detail.modelTitle}</dd>
          </div>
        )}
        {presetTitle && (
          <div>
            <dt>{'화풍 프리셋'}</dt>
            <dd>
              {detail.preset
                ? `${presetTitle} (수정 번호 ${formatNumber(detail.preset.revision)})`
                : presetTitle}
            </dd>
          </div>
        )}
        {fullScene && (
          <div>
            <dt>{'대상 장면'}</dt>
            <dd>{fullScene}</dd>
          </div>
        )}
        {detail.target?.focus && (
          <div>
            <dt>{'대상 순간'}</dt>
            <dd>{detail.target.focus}</dd>
          </div>
        )}
        {compiled && (
          <div>
            <dt>{'생성 조건'}</dt>
            <dd>
              {[
                compiled.model,
                compiled.width && compiled.height ? `${compiled.width}×${compiled.height}` : '',
                illustrationDirectingModeLabels[compiled.directingMode],
                compiled.seed !== undefined ? `시드 ${compiled.seed}` : '',
                compiled.references ? `참조 ${formatNumber(compiled.references)}장` : '',
              ]
                .filter(Boolean)
                .join(', ')}
            </dd>
          </div>
        )}
        {usage && (usage.modelCalls > 0 || usage.costUsd !== null) && (
          <div>
            <dt>{'사용량'}</dt>
            <dd>
              {[
                usage.inputTokens !== null || usage.outputTokens !== null
                  ? `입력 ${usage.inputTokens !== null ? formatNumber(usage.inputTokens) : '미확인'} / 출력 ${usage.outputTokens !== null ? formatNumber(usage.outputTokens) : '미확인'}`
                  : '',
                usage.costUsd !== null ? formatUsdSummary(usage.costUsd) : '',
              ]
                .filter(Boolean)
                .join(', ')}
            </dd>
          </div>
        )}
        <div>
          <dt>{'실행 시각'}</dt>
          <dd>{durationLabel ? `${startedLabel} (${durationLabel})` : startedLabel}</dd>
        </div>
        {illustrationSkipped(detail) && (
          <div>
            <dt>{'생략 사유'}</dt>
            <dd>{detail.diagnostic?.skipped ?? ''}</dd>
          </div>
        )}
      </dl>
      {diagnostic && (
        <div className="task-history-notice">
          <p className="error">{diagnostic.summary}</p>
          {diagnostic.action && <p className="muted">{diagnostic.action}</p>}
          {diagnostic.nodeErrors.length > 0 && (
            <ul className="task-detail-node-errors" aria-label={'ComfyUI 노드 오류'}>
              {diagnostic.nodeErrors.map((node) => (
                <li key={`${node.nodeId}:${node.classType}`}>
                  <strong>{`${node.classType} (#${node.nodeId})`}</strong>
                  {node.messages.length > 0 ? `: ${node.messages.join(', ')}` : ''}
                </li>
              ))}
            </ul>
          )}
          {diagnostic.providerDetail && <pre>{diagnostic.providerDetail}</pre>}
          {diagnostic.code && (
            <div className="task-detail-code-row">
              <span>{'오류 코드'}</span>
              <code className="task-detail-code">{diagnostic.code}</code>
            </div>
          )}
        </div>
      )}
    </TaskHistorySection>
  );
}

export function IllustrationTaskRow({
  item,
  scene,
  isUnread,
  isSessionAcked,
  isFocused,
  openSeq,
  busy,
  onAcknowledge,
  onCancel,
  onReconcile,
  onRetry,
  onOpenSettings,
  onAskHelper,
  onJumpToScene,
  onCopyError,
}: {
  item: ReaderActivity;
  scene?: ReaderNavigationItem;
  isUnread: boolean;
  isSessionAcked: boolean;
  isFocused: boolean;
  openSeq: number;
  busy: boolean;
  onAcknowledge: (key: string) => void;
  onCancel: () => void;
  onReconcile: () => void;
  onRetry: () => void;
  onOpenSettings?: (target: ActivitySettingsTarget) => void;
  onAskHelper?: (id: string) => void;
  onJumpToScene: (sourceId: string) => void;
  onCopyError: (message: string) => void;
}) {
  const itemTone = taskStatusTone(item.status);
  const title = activityTaskTitle('illustration', item.summary);
  const subject = item.summary?.subject;
  const requestLabel = subject ? `${title}: ${subject}` : title;
  const sceneLabel = sceneSummaryLabel(scene);
  const diagnostic =
    itemTone === 'issue' || itemTone === 'uncertain' || item.status === 'cancelled'
      ? resolveActivityDiagnostic({
          kind: 'illustration',
          status: item.status,
          error: item.error,
          executionUncertain: item.executionUncertain,
          summaryErrorDetail: item.summary?.errorDetail,
        })
      : null;
  const showProviderSnippet =
    Boolean(diagnostic?.providerDetail) && diagnostic?.providerDetail !== diagnostic?.summary;
  const statusObj = { status: item.status as IllustrationDetail['status'] };
  const generator = item.summary?.generator;
  const canRetryFromSummary =
    Boolean(generator) &&
    generator !== 'comfyui' &&
    illustrationRetryable({
      status: statusObj.status,
      generator: generator!,
      error: item.error,
    });
  const ackKey = activityAcknowledgementKey(item);
  return (
    <TaskHistoryRow
      tone={itemTone}
      statusLabel={activityStatusBadgeLabel(item.status)}
      request={requestLabel}
      focused={isFocused}
      focusTrigger={isFocused ? openSeq : undefined}
      unacknowledged={isUnread}
      dataProps={{
        'data-testid': 'illustration-task',
        'data-illustration-id': item.id,
      }}
      meta={[
        { key: 'scene', value: sceneLabel },
        { key: 'generator', value: activityGeneratorLabel(item.summary?.generator) },
        { key: 'preset', value: item.summary?.presetTitle },
        {
          key: 'stage',
          value: activityStageLabel('illustration', item.summary?.stage),
        },
        {
          key: 'attempt',
          value:
            item.summary?.attempt && item.summary.attempt > 1
              ? `${formatNumber(item.summary.attempt)}회 시도`
              : null,
        },
        {
          key: 'duration',
          value: <TaskHistoryDuration startedAt={item.startedAt} finishedAt={item.finishedAt} />,
        },
        { key: 'time', value: <TaskHistoryTime at={item.startedAt} /> },
      ]}
      notice={
        diagnostic ? (
          <>
            <p className={itemTone === 'issue' ? 'error' : 'muted'}>{diagnostic.summary}</p>
            {showProviderSnippet && (
              <p className="task-history-provider-snippet">{diagnostic.providerDetail}</p>
            )}
          </>
        ) : undefined
      }
      actions={
        <>
          {isUnread ? (
            <button type="button" className="secondary" onClick={() => onAcknowledge(ackKey)}>
              <CheckIcon size={14} aria-hidden="true" />
              {'확인'}
            </button>
          ) : (
            isSessionAcked && (
              <span className="task-history-confirmed">
                <CheckIcon size={14} aria-hidden="true" />
                {'확인됨'}
              </span>
            )
          )}
          {illustrationActive(statusObj) && (
            <button type="button" className="secondary" disabled={busy} onClick={onCancel}>
              <StopIcon size={16} aria-hidden="true" />
              {'취소'}
            </button>
          )}
          {canRetryFromSummary && (
            <button
              type="button"
              className="secondary"
              disabled={busy}
              title={'새 요청이 전송되며 사용량이 추가될 수 있어요.'}
              onClick={onRetry}
            >
              <RefreshIcon size={16} aria-hidden="true" />
              {'다시 시도'}
            </button>
          )}
          {diagnostic?.settingsTarget && onOpenSettings && (
            <button
              type="button"
              className="secondary"
              onClick={() => onOpenSettings(diagnostic.settingsTarget!)}
            >
              <SettingsIcon size={16} aria-hidden="true" />
              {diagnostic.settingsTarget.label}
            </button>
          )}
          {onAskHelper && (itemTone === 'issue' || itemTone === 'uncertain') && (
            <button type="button" className="secondary" onClick={() => onAskHelper(item.id)}>
              <HelperIcon size={16} aria-hidden="true" />
              {'실패 원인 확인'}
            </button>
          )}
          {item.sourceRevision && (
            <button
              type="button"
              className="secondary"
              onClick={() => onJumpToScene(item.sourceRevision!)}
            >
              <LibraryIcon size={18} aria-hidden="true" />
              {'원고 읽기'}
            </button>
          )}
        </>
      }
    >
      <IllustrationTaskDetails
        item={item}
        scene={scene}
        busy={busy}
        onReconcile={onReconcile}
        onRetry={onRetry}
        onOpenSettings={onOpenSettings}
        onCopyError={onCopyError}
      />
    </TaskHistoryRow>
  );
}
