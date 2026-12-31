import { illustrationEndpoints, readerEndpoints } from '#contracts';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useEffectEvent, useState } from 'react';
import { activityRepresentation } from '../../../core/activity-feed.js';
import { canRecoverMainJudgment } from '../../../core/main-judgment-recovery.js';
import type { IllustrationDetail } from '../../../core/illustration.js';
import {
  canAcceptPartialRunAtHead,
  isJudgeRefusalRun,
  sanitizePartialStoryText,
} from '../../../core/partial-run-recovery.js';
import {
  canContinueTranslation,
  canRejudgeTranslation,
} from '../../../core/translation-recovery.js';
import type { Job, ReaderNavigationItem, Run } from '../../../core/types.js';
import {
  activityStageLabel,
  activityStatusBadgeLabel,
  activityTaskTitle,
  formatActivityDiagnosticCopy,
  resolveActivityDiagnostic,
  type ActivitySettingsTarget,
} from './activity-diagnostics.js';
import { activityActive, elapsedLabel, type ActivityNoticeItem } from './activity-notices.js';
import { ApiError, callEndpoint } from '../../lib/api.js';
import { runStatusLabels } from '../../lib/run-status-labels.js';
import { useAction } from '../../lib/useAction.js';
import { TranslationCandidateAction } from '../reader/SceneJobWidgets.js';
import { illustrationPresetTitle } from '../../lib/builtin-labels.js';
import { formatDate, formatNumber } from '../../lib/format.js';
import {
  illustrationActive,
  illustrationDirectingModeLabels,
  illustrationGeneratorLabels,
  illustrationReconcilable,
  illustrationRetryable,
  illustrationSkipped,
} from '../illustration/illustration-labels.js';
import { queryKeys } from '../../lib/query-client.js';
import { LoadingState } from '../../ui/LoadingState.js';
import { NoticeBanner } from '../../ui/NoticeBanner.js';
import { asyncExecutionLabel, formatUsdSummary } from '../providers/pricing-display.js';
import { ProviderRejectionNotice } from '../providers/provider-rejection.js';
import { AcceptPartialRunButton } from '../story/AcceptPartialRunButton.js';
import { CopyTextButton } from '../story/TaskHistory.js';
import {
  HistoryIcon,
  LibraryIcon,
  RefreshIcon,
  SettingsIcon,
  StopIcon,
} from '../../ui/ui-icons.js';

type NotificationDetailRecord =
  | { kind: 'illustration'; data: IllustrationDetail & { generation?: number } }
  | { kind: 'main'; data: Run & { generation?: number } }
  | { kind: 'job'; data: Job & { generation?: number } };

const jobRetryable = (status: string) =>
  ['failed', 'cancelled', 'partial', 'interrupted', 'stale'].includes(status);

export function sceneSummaryLabel(scene: ReaderNavigationItem | undefined): string | null {
  if (!scene) return null;
  if (scene.opening) return scene.title || scene.label || '첫 장면';
  return scene.number > 0 ? `장면 ${formatNumber(scene.number)}` : scene.label || null;
}

export function sceneFullLabel(scene: ReaderNavigationItem | undefined): string | null {
  const base = sceneSummaryLabel(scene);
  if (!base) return null;
  const extra = scene?.title || scene?.requestLabel;
  return extra && extra !== base ? `${base} (${extra})` : base;
}

export function NotificationDetail({
  chatId,
  item,
  scene,
  headRevision,
  headSourceHash,
  hasActiveRun,
  onRead,
  onAccepted,
  onJumpToScene,
  onInspectRun,
  onOpenSettings,
  onRefresh,
}: {
  chatId: string;
  item: ActivityNoticeItem;
  scene?: ReaderNavigationItem;
  headRevision: string | null;
  headSourceHash: string | null;
  hasActiveRun: boolean;
  onRead: () => void;
  onAccepted: () => void;
  onJumpToScene?: (sourceId: string, representation?: 'original' | 'translation') => void;
  onInspectRun?: (runId: string) => void;
  onOpenSettings?: (target: ActivitySettingsTarget) => void;
  onRefresh?: () => Promise<void>;
}) {
  const queryClient = useQueryClient();
  const markRead = useEffectEvent(onRead);
  const { kind, runId, generation } = item;
  const operationAction = useAction({ fallbackError: '작업을 처리하지 못했어요.' });
  const actionBusy = operationAction.busy;
  const actionError = operationAction.error;
  const [copyError, setCopyError] = useState<string | null>(null);

  const query = useQuery<NotificationDetailRecord>({
    queryKey: queryKeys.activityNotificationDetail(kind, runId),
    queryFn: async ({ signal }) => {
      if (kind === 'illustration') {
        const data = (await callEndpoint(
          illustrationEndpoints.readIllustration,
          { id: runId },
          signal
        )) as unknown as IllustrationDetail & { generation?: number };
        return { kind: 'illustration', data };
      }
      if (kind === 'main') {
        const data = (await callEndpoint(
          readerEndpoints.readRun,
          { runId },
          signal
        )) as unknown as Run & { generation?: number };
        return { kind: 'main', data };
      }
      const data = (await callEndpoint(
        readerEndpoints.readJob,
        { jobId: runId },
        signal
      )) as unknown as Job & { generation?: number };
      return { kind: 'job', data };
    },
    staleTime: 0,
  });

  const record = query.data ?? null;
  const actualGeneration =
    record?.kind === 'illustration'
      ? (record.data.generation ?? record.data.attempt)
      : record?.kind === 'job'
        ? (record.data.generation ?? record.data.attempt)
        : record?.data.generation;
  const mismatchedGeneration = Boolean(
    record &&
      generation !== undefined &&
      actualGeneration !== undefined &&
      generation !== actualGeneration
  );
  const result = record && !mismatchedGeneration ? record : null;
  const loadError = mismatchedGeneration
    ? '새 실행으로 바뀌어 알림 상세를 불러올 수 없어요.'
    : query.error
      ? `상세를 불러오지 못했어요${query.error instanceof ApiError ? ` (${query.error.status})` : ''}.`
      : null;

  useEffect(() => {
    if (result) markRead();
  }, [result]);

  async function runOperation(perform: () => Promise<unknown>, afterSuccess?: () => void) {
    await operationAction.run(async () => {
      await perform();
      await Promise.all([
        onRefresh?.(),
        queryClient.invalidateQueries({ queryKey: queryKeys.chatActivities(chatId) }),
        queryClient.invalidateQueries({
          queryKey: queryKeys.activityNotificationDetail(kind, runId),
        }),
      ]);
      afterSuccess?.();
    });
  }

  if (loadError || !result) {
    return (
      <div className="activity-notification-detail">
        <LoadingState
          presentation="inline"
          loading={!loadError}
          error={loadError}
          label={'상세를 불러오는 중이에요…'}
        />
      </div>
    );
  }

  const status = result.data.status;
  const diagnostic = resolveActivityDiagnostic({
    kind,
    status,
    error: result.data.error,
    executionUncertain: item.executionUncertain,
    summaryErrorDetail: item.summary?.errorDetail,
    illustrationDiagnostic: result.kind === 'illustration' ? result.data.diagnostic : null,
    rejection: result.kind !== 'illustration' ? result.data.rejection : undefined,
  });

  const fullScene = sceneFullLabel(scene);
  const startedLabel = formatDate(new Date(item.startedAt), {
    dateStyle: 'medium',
    timeStyle: 'medium',
  });
  const durationLabel = item.finishedAt
    ? elapsedLabel(item.startedAt, Date.parse(item.finishedAt))
    : elapsedLabel(item.startedAt, Date.now());

  const facts: { key: string; label: string; value: string; wide?: boolean }[] = [];
  let modelOrGenerator: string | null = null;
  let presetTitle: string | null = null;
  let stageText: string | null = null;
  let attemptCount: number | null = null;

  if (result.kind === 'illustration') {
    const detail = result.data;
    const gen = illustrationGeneratorLabels[detail.generator] ?? detail.generator;
    const origin = detail.origin === 'automatic' ? '자동' : '직접 요청';
    modelOrGenerator = gen;
    presetTitle = detail.preset ? illustrationPresetTitle(detail.preset) : null;
    stageText = activityStageLabel('illustration', detail.diagnostic?.stage);
    attemptCount = detail.attempt;

    const retryCount = detail.diagnostic?.retries.length ?? 0;
    facts.push({
      key: 'origin',
      label: '요청 방식',
      value:
        retryCount > 0
          ? `${gen} (${origin}), ${formatNumber(detail.attempt)}번째 시도 (재요청 ${formatNumber(retryCount)}회)`
          : `${gen} (${origin}), ${formatNumber(detail.attempt)}번째 시도`,
    });
    if (detail.modelTitle) {
      facts.push({
        key: 'model',
        label: detail.generator === 'codex' ? '모델' : '프롬프트 모델',
        value: detail.modelTitle,
      });
    }
    if (presetTitle) {
      facts.push({
        key: 'preset',
        label: '프리셋',
        value: detail.preset
          ? `${presetTitle} (수정 번호 ${formatNumber(detail.preset.revision)})`
          : presetTitle,
      });
    }
    if (detail.usage && (detail.usage.modelCalls > 0 || detail.usage.costUsd !== null)) {
      const usageParts: string[] = [];
      if (detail.usage.inputTokens !== null || detail.usage.outputTokens !== null) {
        usageParts.push(
          `입력 ${detail.usage.inputTokens !== null ? formatNumber(detail.usage.inputTokens) : '미확인'} / 출력 ${detail.usage.outputTokens !== null ? formatNumber(detail.usage.outputTokens) : '미확인'}`
        );
      }
      if (detail.usage.costUsd !== null) usageParts.push(formatUsdSummary(detail.usage.costUsd));
      if (usageParts.length) {
        facts.push({ key: 'usage', label: '사용량', value: usageParts.join(', ') });
      }
    }
    if (detail.target?.focus) {
      facts.push({ key: 'focus', label: '대상 순간', value: detail.target.focus, wide: true });
    }
    if (detail.diagnostic?.compiled) {
      const compiled = detail.diagnostic.compiled;
      const specParts: string[] = [];
      if (compiled.model) specParts.push(compiled.model);
      if (compiled.width && compiled.height) specParts.push(`${compiled.width}×${compiled.height}`);
      specParts.push(illustrationDirectingModeLabels[compiled.directingMode]);
      if (compiled.seed !== undefined) specParts.push(`시드 ${compiled.seed}`);
      if (compiled.references) specParts.push(`참조 ${formatNumber(compiled.references)}장`);
      if (specParts.length) {
        facts.push({
          key: 'compiled',
          label: '생성 조건',
          value: specParts.join(', '),
          wide: true,
        });
      }
    }
    if (illustrationSkipped(detail)) {
      facts.push({
        key: 'skipped',
        label: '생략 사유',
        value: detail.diagnostic?.skipped ?? '',
        wide: true,
      });
    }
  } else if (result.kind === 'main') {
    const run = result.data;
    const model =
      run.snapshot.displayModelTitle ?? run.snapshot.profile?.models?.main?.title ?? null;
    modelOrGenerator = model;
    if (model) facts.push({ key: 'model', label: '본문 모델', value: model });
    if (run.usage?.modelCalls > 0) {
      facts.push({
        key: 'calls',
        label: '모델 호출',
        value: `${formatNumber(run.usage.modelCalls)}회`,
      });
    }
    if (run.snapshot.profile?.models?.main?.executionMode === 'batch') {
      facts.push({
        key: 'execution-mode',
        label: '실행 방식',
        value: `${asyncExecutionLabel(run.snapshot.profile.models.main.connection.protocol)} (비동기)`,
      });
    }
    if (
      run.usage &&
      (run.usage.inputTokens !== null ||
        run.usage.outputTokens !== null ||
        run.usage.costUsd !== null)
    ) {
      const usageParts: string[] = [];
      if (run.usage.inputTokens !== null || run.usage.outputTokens !== null) {
        usageParts.push(
          `입력 ${run.usage.inputTokens !== null ? formatNumber(run.usage.inputTokens) : '미확인'} / 출력 ${run.usage.outputTokens !== null ? formatNumber(run.usage.outputTokens) : '미확인'}`
        );
      }
      if (run.usage.costUsd !== null) usageParts.push(formatUsdSummary(run.usage.costUsd));
      if (usageParts.length) {
        facts.push({ key: 'usage', label: '사용량', value: usageParts.join(', ') });
      }
    }
    if (run.request?.trim()) {
      facts.push({
        key: 'request',
        label: '요청 내용',
        value: run.request.trim().slice(0, 240),
        wide: true,
      });
    }
  } else {
    const job = result.data;
    attemptCount = job.attempt;
    if (item.summary?.modelTitle) {
      modelOrGenerator = item.summary.modelTitle;
      facts.push({ key: 'model', label: '모델', value: item.summary.modelTitle });
    }
    if (job.kind === 'translation' && job.executionMode === 'batch') {
      facts.push({
        key: 'execution-mode',
        label: '실행 방식',
        value: `${asyncExecutionLabel(job.executionProtocol)} (비동기)`,
      });
    }
    if (job.attempt > 0) {
      facts.push({ key: 'attempt', label: '시도', value: `${formatNumber(job.attempt)}번째 시도` });
    }
  }

  const baseSceneLabel = sceneSummaryLabel(scene);
  if (fullScene && fullScene !== baseSceneLabel) {
    facts.unshift({ key: 'scene', label: '대상 장면', value: fullScene });
  }
  facts.push({
    key: 'time',
    label: '실행 시각',
    value: durationLabel ? `${startedLabel} (${durationLabel})` : startedLabel,
  });

  const representation = activityRepresentation(kind, status);

  const canCancel =
    (result.kind === 'illustration' && illustrationActive(result.data)) ||
    (result.kind !== 'illustration' && activityActive(status));
  const cancelOperation =
    result.kind === 'illustration'
      ? () => callEndpoint(illustrationEndpoints.cancelIllustration, { id: runId })
      : result.kind === 'main'
        ? () => callEndpoint(readerEndpoints.cancelRun, { runId })
        : () => callEndpoint(readerEndpoints.cancelJob, { jobId: runId });

  const mainJudgmentPending = result.kind === 'main' && canRecoverMainJudgment(result.data);
  const mainPartialPreview =
    result.kind === 'main' && result.data.partialText
      ? mainJudgmentPending
        ? result.data.partialText
        : sanitizePartialStoryText(result.data.partialText)
      : '';
  const mainJudgeRefusal = result.kind === 'main' && isJudgeRefusalRun(result.data);
  const canAcceptPartialMain =
    result.kind === 'main' &&
    canAcceptPartialRunAtHead(result.data, {
      headRevision,
      headSourceHash,
      hasActiveRun,
    });
  const canReconcile = result.kind === 'illustration' && illustrationReconcilable(result.data);
  const canRetryIllustration = result.kind === 'illustration' && illustrationRetryable(result.data);
  const canContinueJob = result.kind === 'job' && canContinueTranslation(result.data);
  const canRejudgeJob = result.kind === 'job' && canRejudgeTranslation(result.data);
  const canRetryJob =
    result.kind === 'job' && result.data.kind !== 'status' && jobRetryable(result.data.status);

  const hasRejection = result.kind !== 'illustration' && Boolean(result.data.rejection);
  const showRawProviderPre = Boolean(diagnostic?.providerDetail) && !hasRejection;

  return (
    <div className="activity-notification-detail">
      {diagnostic && (
        <div className="activity-detail-diagnostic">
          <p className="activity-detail-summary">{diagnostic.summary}</p>
          {diagnostic.action && <p className="activity-detail-action-hint">{diagnostic.action}</p>}
          {result.kind !== 'illustration' && result.data.rejection && (
            <ProviderRejectionNotice rejection={result.data.rejection} />
          )}
          {diagnostic.nodeErrors.length > 0 && (
            <ul className="activity-detail-node-errors" aria-label={'ComfyUI 노드 오류'}>
              {diagnostic.nodeErrors.map((node) => (
                <li key={`${node.nodeId}:${node.classType}`}>
                  <strong>{`${node.classType} (#${node.nodeId})`}</strong>
                  {node.messages.length > 0 ? `: ${node.messages.join(', ')}` : ''}
                </li>
              ))}
            </ul>
          )}
          {showRawProviderPre && (
            <pre className="activity-detail-pre">{diagnostic.providerDetail}</pre>
          )}
          {diagnostic.code && (
            <div className="activity-detail-code-row">
              <span>{'오류 코드'}</span>
              <code className="activity-detail-code">{diagnostic.code}</code>
            </div>
          )}
        </div>
      )}

      {!diagnostic && (
        <p className="activity-detail-action-hint">
          {`현재 상태는 ${runStatusLabels[status] ?? activityStatusBadgeLabel(status)}이에요.`}
        </p>
      )}

      {facts.length > 0 && (
        <dl className="activity-detail-facts">
          {facts.map((fact) => (
            <div key={fact.key} className={`activity-detail-fact${fact.wide ? ' is-wide' : ''}`}>
              <dt>{fact.label}</dt>
              <dd>{fact.value}</dd>
            </div>
          ))}
        </dl>
      )}

      {mainPartialPreview && (
        <details className="activity-detail-partial">
          <summary>
            <span>{mainJudgeRefusal ? '판정된 응답 확인' : '받아온 본문 확인'}</span>
            <span className="activity-detail-partial-count">
              {`${formatNumber(mainPartialPreview.length)}자`}
            </span>
          </summary>
          <div className="activity-detail-partial-text">{mainPartialPreview}</div>
        </details>
      )}

      {actionError && <NoticeBanner tone="error">{actionError}</NoticeBanner>}
      {copyError && <NoticeBanner tone="error">{copyError}</NoticeBanner>}

      <div className="activity-detail-actions">
        {canAcceptPartialMain && (
          <AcceptPartialRunButton
            judgeRefusal={mainJudgeRefusal}
            judgmentPending={mainJudgmentPending}
            disabled={actionBusy}
            onClick={() =>
              void runOperation(
                () => callEndpoint(readerEndpoints.acceptPartialRun, { runId }),
                onAccepted
              )
            }
          />
        )}
        {canCancel && (
          <button
            type="button"
            className="secondary"
            disabled={actionBusy}
            onClick={() => void runOperation(cancelOperation)}
          >
            <StopIcon size={14} aria-hidden="true" />
            {'작업 취소'}
          </button>
        )}
        {canReconcile && (
          <button
            type="button"
            className="secondary"
            disabled={actionBusy}
            title={'이미 접수된 결과만 읽어요. 새로 그리지 않아요.'}
            onClick={() =>
              void runOperation(() =>
                callEndpoint(illustrationEndpoints.reconcileIllustration, { id: runId })
              )
            }
          >
            {'결과 확인'}
          </button>
        )}
        {canRetryIllustration && (
          <button
            type="button"
            className="secondary"
            disabled={actionBusy}
            title={'새 요청이 전송되며 사용량이 추가될 수 있어요.'}
            onClick={() =>
              void runOperation(() =>
                callEndpoint(illustrationEndpoints.retryIllustration, { id: runId })
              )
            }
          >
            <RefreshIcon size={14} aria-hidden="true" />
            {'다시 요청'}
          </button>
        )}
        {canContinueJob && (
          <button
            type="button"
            className="secondary"
            disabled={actionBusy}
            title={'중단된 지점까지 저장된 번역을 이어서 마무리해요.'}
            onClick={() =>
              void runOperation(() => callEndpoint(readerEndpoints.continueJob, { jobId: runId }))
            }
          >
            {'이어서 번역'}
          </button>
        )}
        {result.kind === 'job' && (
          <TranslationCandidateAction
            job={result.data}
            disabled={actionBusy}
            onAccept={() =>
              void runOperation(
                () => callEndpoint(readerEndpoints.acceptTranslationCandidate, { jobId: runId }),
                onAccepted
              )
            }
          />
        )}
        {canRejudgeJob && (
          <button
            type="button"
            className="secondary"
            disabled={actionBusy}
            onClick={() =>
              void runOperation(() => callEndpoint(readerEndpoints.rejudgeJob, { jobId: runId }))
            }
          >
            {'번역 판정만 다시 시도'}
          </button>
        )}
        {canRetryJob && (
          <button
            type="button"
            className="secondary"
            disabled={actionBusy}
            title={'새 요청이 전송되며 사용량이 추가될 수 있어요.'}
            onClick={() =>
              void runOperation(() => callEndpoint(readerEndpoints.retryJob, { jobId: runId }))
            }
          >
            <RefreshIcon size={14} aria-hidden="true" />
            {'다시 시도'}
          </button>
        )}
        {onJumpToScene && item.sourceRevision && scene && (
          <button
            type="button"
            className="secondary"
            onClick={() => onJumpToScene(item.sourceRevision!, representation)}
          >
            <LibraryIcon size={14} aria-hidden="true" />
            {'장면으로 이동'}
          </button>
        )}
        {result.kind === 'main' && onInspectRun && (
          <button type="button" className="secondary" onClick={() => onInspectRun(runId)}>
            <HistoryIcon size={14} aria-hidden="true" />
            {'실행 기록에서 보기'}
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
        <div className="activity-detail-copy-slot">
          <CopyTextButton
            text={() =>
              formatActivityDiagnosticCopy({
                title: activityTaskTitle(kind, item.summary),
                statusLabel: runStatusLabels[status] ?? activityStatusBadgeLabel(status),
                sceneLabel: fullScene,
                startedAt: startedLabel,
                duration: durationLabel,
                modelOrGenerator,
                presetTitle,
                stageLabel: stageText,
                attempt: attemptCount,
                diagnostic,
                runId,
              })
            }
            label={'진단 복사'}
            copiedLabel={'진단 복사됨'}
            onFailure={() => setCopyError('진단 정보를 복사하지 못했어요.')}
          />
        </div>
      </div>
    </div>
  );
}
