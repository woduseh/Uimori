import { illustrationEndpoints, readerEndpoints } from '#contracts';
import {
  type InfiniteData,
  keepPreviousData,
  useInfiniteQuery,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';
import { useState } from 'react';
import type { IllustrationDetail } from '../../../core/illustration.js';
import { canAcceptPartialRunAtHead } from '../../../core/partial-run-recovery.js';
import type { ReaderActivity, ReaderRun } from '../../../core/types.js';
import {
  activityGeneratorLabel,
  activityStageLabel,
  activityStatusBadgeLabel,
  activityTaskTitle,
  resolveActivityDiagnostic,
} from '../workspace/activity-diagnostics.js';
import { ActivityDetails } from '../workspace/ActivityStatus.js';
import { callEndpoint } from '../../lib/api.js';
import { runStatusLabels } from '../../lib/run-status-labels.js';
import { toUiMessage } from '../../lib/api-errors.js';
import { formatNumber } from '../../lib/format.js';
import { usageCompact } from '../../lib/usage-display.js';
import { queryKeys } from '../../lib/query-client.js';
import { LoadingState } from '../../ui/LoadingState.js';
import { illustrationPresetTitle } from '../../lib/builtin-labels.js';
import {
  illustrationActive,
  illustrationDirectingModeLabels,
  illustrationGeneratorLabels,
  illustrationReconcilable,
  illustrationRetryable,
  illustrationSkipped,
} from '../illustration/illustration-labels.js';
import { formatUsdSubtotal, formatUsdSummary } from '../providers/pricing-display.js';
import {
  RunCancelButton,
  RunNotices,
  RunTaskDetails,
  TranslationTaskDetails,
} from './RunTaskDetails.js';
import {
  taskHistoryRows,
  sumTaskHistoryValues,
  TaskHistoryDuration,
  TaskHistoryFilters,
  TaskHistoryRow,
  TaskHistorySection,
  TaskHistorySummary,
  TaskHistoryTime,
  TaskStatusBadge,
  taskHistoryTotalLabel,
  taskStatusTone,
  type TaskHistoryFilter,
  type TaskHistoryTotal,
} from './TaskHistory.js';
import { ChatUsage } from './TaskTrace.js';
import { readTaskList } from './task-list-query.js';
import { traceCostSummary } from './task-trace.js';
import {
  ActivityIcon,
  BranchIcon,
  HelperIcon,
  LibraryIcon,
  RefreshIcon,
  StopIcon,
} from '../../ui/ui-icons.js';
import type { StoryState } from './useStory.js';
import { EmptyState } from '../../ui/EmptyState.js';

type ActivityCursor = { before: string; legacy: boolean };
type IllustrationActivityPage = {
  items: ReaderActivity[];
  nextCursor: string | null;
  illustrationCounts?: Record<TaskHistoryFilter, number>;
};

function useIllustrationHistory(
  chatId: string,
  cursor: number | undefined,
  filter: TaskHistoryFilter,
  enabled: boolean
) {
  return useInfiniteQuery<
    IllustrationActivityPage,
    Error,
    InfiniteData<IllustrationActivityPage>,
    readonly unknown[],
    ActivityCursor | undefined
  >({
    queryKey: [...queryKeys.chatActivities(chatId), 'tasks', cursor ?? '', filter],
    enabled: !!chatId && enabled,
    initialPageParam: undefined,
    placeholderData: (data, previous) =>
      previous?.queryKey[1] === chatId && previous.queryKey[3] === (cursor ?? '')
        ? data
        : undefined,
    queryFn: async ({ pageParam, signal }) => {
      const load = (illustrationFilter?: TaskHistoryFilter) =>
        callEndpoint(
          readerEndpoints.listChatActivities,
          {
            chatId,
            limit: 100,
            ...(pageParam ? { before: pageParam.before } : {}),
            illustrationFilter,
          },
          signal
        ) as Promise<IllustrationActivityPage>;
      // A cursor belongs to the filter (or legacy mixed list) that issued it.
      return pageParam ? load(pageParam.legacy ? undefined : filter) : readTaskList(filter, load);
    },
    getNextPageParam: (page) =>
      page.nextCursor ? { before: page.nextCursor, legacy: !page.illustrationCounts } : undefined,
  });
}

export function TasksPanel({
  state,
  inspectedRun,
  onInspect,
  onOpenFork,
  onClose,
  onOpenNotifications,
  onAskHelper,
}: {
  state: StoryState;
  inspectedRun: string | null;
  onInspect: (runId: string) => void;
  onOpenFork: (chatId: string) => void;
  onClose: () => void;
  onOpenNotifications?: () => void;
  onAskHelper?: (kind: 'run' | 'illustration', id: string) => void;
}) {
  const queryClient = useQueryClient();
  const [pending, setPending] = useState<string[]>([]);
  const detail = state.detail;
  const chatId = detail?.chat.id ?? '';
  const cursor = detail?.reader.cursor;
  const [filter, setFilter] = useState<TaskHistoryFilter>('all');

  const selected = inspectedRun || undefined;
  const scope = selected ? [selected] : [];
  const runsQuery = useQuery<ReaderRun[]>({
    queryKey: [...queryKeys.readerRuns(chatId, cursor), ...scope],
    queryFn: ({ signal }) =>
      readTaskList(
        selected,
        (runId) =>
          callEndpoint(readerEndpoints.listReaderRuns, { chatId, runId }, signal) as Promise<
            ReaderRun[]
          >
      ),
    enabled: Boolean(chatId),
    placeholderData: (previousData, previousQuery) =>
      previousQuery?.queryKey[1] === chatId && previousQuery.queryKey[3] === selected
        ? keepPreviousData(previousData)
        : undefined,
  });
  const jobsQuery = useQuery({
    queryKey: [...queryKeys.chatJobs(chatId, cursor), ...scope],
    queryFn: ({ signal }) =>
      readTaskList(selected, (runId) =>
        callEndpoint(readerEndpoints.listChatJobs, { chatId, runId }, signal)
      ),
    enabled: Boolean(chatId),
  });
  const activitiesQuery = useIllustrationHistory(chatId, cursor, filter, !inspectedRun);

  const retryRuns = () => {
    void runsQuery.refetch();
  };
  const jobs = jobsQuery.data ?? null;
  const jobsError = jobsQuery.error ? toUiMessage(jobsQuery.error) : null;
  const illustrationCounts = activitiesQuery.data?.pages[0]?.illustrationCounts;
  const illustrationActivities =
    activitiesQuery.data?.pages.flatMap((page) =>
      page.items.filter((item) => item.kind === 'illustration')
    ) ?? [];
  const illustrationError = activitiesQuery.error ? toUiMessage(activitiesQuery.error) : null;

  if (!detail) return <p className="muted">{'열린 채팅이 없어요.'}</p>;
  const listed = {
    chatId,
    runs: runsQuery.data ?? null,
    loading: runsQuery.isPending,
    error: runsQuery.error ? toUiMessage(runsQuery.error) : null,
  };
  const allRuns = listed.runs;
  const {
    runs,
    translations,
    illustrations: filteredIllustrations,
    counts,
  } = taskHistoryRows(
    allRuns ?? [],
    allRuns ? (jobs ?? []) : [],
    illustrationActivities,
    filter,
    inspectedRun,
    illustrationCounts
  );
  const hasAnyTasks = counts.all > 0;
  const hasFilteredTasks =
    runs.length > 0 || translations.length > 0 || filteredIllustrations.length > 0;
  const sceneLabels = translations.length
    ? new Map(detail.reader.navigation.map((scene) => [scene.id, scene.label]))
    : null;
  const historyReady =
    !!inspectedRun ||
    (jobsQuery.isSuccess &&
      activitiesQuery.isSuccess &&
      !activitiesQuery.isPlaceholderData &&
      (!!illustrationCounts || !activitiesQuery.hasNextPage));
  const times = new Map(
    (detail.reader.activity ?? [])
      .filter((item) => item.kind === 'main')
      .map((item) => [item.id, item])
  );
  const refresh = () => state.refresh(detail.chat.id);
  async function perform(key: string, operation: () => Promise<unknown>) {
    if (pending.includes(key)) return;
    setPending((old) => [...old, key]);
    state.setError(null);
    try {
      await operation();
    } catch (error) {
      state.setError(toUiMessage(error));
    } finally {
      setPending((old) => old.filter((item) => item !== key));
    }
  }
  return (
    <section className="tasks-panel" aria-label={'실행 기록'}>
      <div className="panel-intro tasks-panel-intro">
        <p className="muted">{detail.chat.title}</p>
        <div className="tasks-panel-intro-actions">
          {onOpenNotifications && (
            <button type="button" className="secondary" onClick={onOpenNotifications}>
              <ActivityIcon size={16} aria-hidden="true" />
              {'작업 알림'}
            </button>
          )}
          {inspectedRun && (
            <button type="button" className="secondary" onClick={() => onInspect('')}>
              {'전체 작업 보기'}
            </button>
          )}
        </div>
      </div>
      {!state.connected && (
        <p className="connection-notice" role="status">
          {'연결을 다시 확인하고 있어요.'}
        </p>
      )}
      <ActivityDetails activities={detail.reader.activity ?? []} />
      {allRuns && !inspectedRun && hasAnyTasks && (
        <div className="task-history-toolbar">
          <TaskHistoryFilters value={filter} counts={counts} onChange={setFilter} />
          {allRuns.length > 0 && <TaskHistorySummary items={runTotals(allRuns)} />}
        </div>
      )}
      <LoadingState
        presentation={allRuns ? 'inline' : 'placeholder'}
        loading={!listed || listed.loading}
        error={listed?.error}
        label={'작업 목록을 불러오는 중이에요…'}
        errorLabel={'작업 목록을 불러오지 못했어요.'}
        onRetry={retryRuns}
        retryLabel={'작업 목록 다시 불러오기'}
      />
      {allRuns && !listed?.loading && !listed?.error && !hasAnyTasks && historyReady && (
        <p className="muted">
          {inspectedRun ? '선택한 작업을 찾을 수 없어요.' : '아직 실행한 작업이 없어요.'}
        </p>
      )}
      {hasAnyTasks && !hasFilteredTasks && historyReady && (
        <EmptyState
          align="start"
          role="status"
          title={'조건에 맞는 작업이 없어요.'}
          actions={
            <button type="button" className="secondary" onClick={() => setFilter('all')}>
              {'전체 보기'}
            </button>
          }
        />
      )}
      {runs.length > 0 && (
        <div className="task-history-list">
          {runs.map(({ run, translation }) => {
            const tone = taskStatusTone(run.status);
            const time = times.get(run.id);
            const scene = run.sceneTokens;
            const count =
              scene &&
              sumTaskHistoryValues(
                [scene.inputTokens, scene.outputTokens],
                scene.inputPartial || scene.outputPartial
              );
            const tokens =
              count && !count.empty
                ? taskHistoryTotalLabel(count, (value) => `${usageCompact(Number(value))} 토큰`)
                : null;
            const cost = run.sceneCost ? traceCostSummary(run.sceneCost) : null;
            const failed = !!run.error || ['failed', 'interrupted', 'partial'].includes(run.status);
            return (
              <TaskHistoryRow
                key={run.id}
                tone={tone}
                statusLabel={
                  translation
                    ? `본문 ${runStatusLabels[run.status] ?? run.status}`
                    : (runStatusLabels[run.status] ?? run.status)
                }
                request={run.request}
                focused={run.id === inspectedRun}
                dataProps={{ 'data-testid': 'run', 'data-run-id': run.id }}
                meta={[
                  {
                    key: 'translation',
                    value: translation && (
                      <TaskStatusBadge
                        tone={taskStatusTone(translation.status)}
                        label={`번역 ${runStatusLabels[translation.status]}`}
                      />
                    ),
                  },
                  { key: 'model', value: run.modelTitle },
                  {
                    key: 'duration',
                    value: (
                      <TaskHistoryDuration
                        startedAt={time?.startedAt || run.createdAt}
                        finishedAt={
                          time ? time.finishedAt : tone === 'running' ? null : run.updatedAt
                        }
                      />
                    ),
                  },
                  { key: 'tokens', value: tokens },
                  { key: 'cost', value: cost },
                  { key: 'time', value: <TaskHistoryTime at={run.createdAt} /> },
                ]}
                notice={<RunNotices run={run} readyContext={false} />}
                actions={
                  <>
                    <RunCancelButton run={run} refresh={refresh} onError={state.setError} />
                    {onAskHelper && failed && (
                      <button
                        type="button"
                        className="secondary"
                        onClick={() => onAskHelper('run', run.id)}
                      >
                        <HelperIcon size={18} aria-hidden="true" />
                        {'실패 원인 확인'}
                      </button>
                    )}
                    {run.sourceRevision && (
                      <button
                        type="button"
                        className="secondary"
                        onClick={() => {
                          state.chooseSource(run.sourceRevision!);
                          onClose();
                        }}
                      >
                        <LibraryIcon size={18} aria-hidden="true" />
                        {'원고 읽기'}
                      </button>
                    )}
                    {run.sourceRevision && (
                      <button
                        type="button"
                        className="secondary"
                        disabled={pending.includes(run.id)}
                        onClick={() => {
                          void perform(run.id, async () => {
                            await state.fork(run.sourceRevision!, onOpenFork);
                          });
                        }}
                      >
                        <BranchIcon size={18} aria-hidden="true" />
                        {'새 채팅으로 분기'}
                      </button>
                    )}
                  </>
                }
              >
                <RunTaskDetails
                  run={run}
                  translation={translation}
                  revision={detail.reader.cursor}
                  refresh={refresh}
                  onError={state.setError}
                  isNativeWork={Boolean(detail.reader.isNativeWork)}
                  canAcceptPartial={
                    !!run.canAcceptPartial &&
                    canAcceptPartialRunAtHead(run, {
                      headRevision: detail.chat.headRevision,
                      headSourceHash: detail.reader.headSourceHash,
                      hasActiveRun: Boolean(state.active),
                    })
                  }
                  acceptPartialDisabled={pending.includes(run.id) || state.reuseBlocked}
                  onAcceptPartial={() => {
                    void perform(run.id, async () => {
                      const accepted = await state.acceptPartialRun(run.id);
                      if (accepted) onClose();
                    });
                  }}
                />
              </TaskHistoryRow>
            );
          })}
        </div>
      )}
      {translations.length > 0 && (
        <section className="tasks-auxiliary-section" aria-label={'번역 작업 기록'}>
          <h3>{`번역 작업 (${formatNumber(translations.length)})`}</h3>
          <div className="task-history-list">
            {translations.map((job) => (
              <TaskHistoryRow
                key={job.id}
                tone={taskStatusTone(job.status)}
                statusLabel={`번역 ${runStatusLabels[job.status]}`}
                request={sceneLabels?.get(job.sourceRevision) ?? '다른 갈림길의 장면'}
                actions={
                  sceneLabels?.has(job.sourceRevision) && (
                    <button
                      type="button"
                      className="secondary"
                      onClick={() => {
                        state.chooseSource(job.sourceRevision);
                        onClose();
                      }}
                    >
                      <LibraryIcon size={18} aria-hidden="true" />
                      {'원고 읽기'}
                    </button>
                  )
                }
              >
                <TranslationTaskDetails
                  job={job}
                  revision={detail.reader.cursor}
                  refresh={refresh}
                  onError={state.setError}
                />
              </TaskHistoryRow>
            ))}
          </div>
        </section>
      )}
      {!inspectedRun && filteredIllustrations.length > 0 && (
        <section className="tasks-auxiliary-section" aria-label={'삽화 작업 기록'}>
          <h3>{`삽화 작업 (${formatNumber(illustrationCounts?.[filter] ?? filteredIllustrations.length)})`}</h3>
          <div className="task-history-list">
            {filteredIllustrations.map((item) => {
              const itemTone = taskStatusTone(item.status);
              const title = activityTaskTitle('illustration', item.summary);
              const subject = item.summary?.subject;
              const requestLabel = subject ? `${title}: ${subject}` : title;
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
              const busyItem = pending.includes(`illustration:${item.id}`);
              const runIllustrationAction = (operation: () => Promise<unknown>) =>
                void perform(`illustration:${item.id}`, async () => {
                  await operation();
                  await queryClient.invalidateQueries({
                    queryKey: queryKeys.chatActivities(chatId),
                  });
                  await refresh();
                });
              return (
                <TaskHistoryRow
                  key={item.id}
                  tone={itemTone}
                  statusLabel={activityStatusBadgeLabel(item.status)}
                  request={requestLabel}
                  dataProps={{
                    'data-testid': 'illustration-task',
                    'data-illustration-id': item.id,
                  }}
                  meta={[
                    { key: 'generator', value: activityGeneratorLabel(item.summary?.generator) },
                    {
                      key: 'stage',
                      value: activityStageLabel('illustration', item.summary?.stage),
                    },
                    {
                      key: 'duration',
                      value: (
                        <TaskHistoryDuration
                          startedAt={item.startedAt}
                          finishedAt={item.finishedAt}
                        />
                      ),
                    },
                    { key: 'time', value: <TaskHistoryTime at={item.startedAt} /> },
                  ]}
                  notice={
                    diagnostic ? (
                      <p className={itemTone === 'issue' ? 'error' : 'muted'}>
                        {diagnostic.summary}
                      </p>
                    ) : undefined
                  }
                  actions={
                    <>
                      {illustrationActive(statusObj) && (
                        <button
                          type="button"
                          className="secondary"
                          disabled={busyItem}
                          onClick={() =>
                            runIllustrationAction(() =>
                              callEndpoint(illustrationEndpoints.cancelIllustration, {
                                id: item.id,
                              })
                            )
                          }
                        >
                          <StopIcon size={16} aria-hidden="true" />
                          {'취소'}
                        </button>
                      )}
                      {canRetryFromSummary && (
                        <button
                          type="button"
                          className="secondary"
                          disabled={busyItem}
                          onClick={() =>
                            runIllustrationAction(() =>
                              callEndpoint(illustrationEndpoints.retryIllustration, { id: item.id })
                            )
                          }
                        >
                          <RefreshIcon size={16} aria-hidden="true" />
                          {'다시 시도'}
                        </button>
                      )}
                      {onAskHelper && (itemTone === 'issue' || itemTone === 'uncertain') && (
                        <button
                          type="button"
                          className="secondary"
                          onClick={() => onAskHelper('illustration', item.id)}
                        >
                          <HelperIcon size={16} aria-hidden="true" />
                          {'실패 원인 확인'}
                        </button>
                      )}
                      {item.sourceRevision && (
                        <button
                          type="button"
                          className="secondary"
                          onClick={() => {
                            state.chooseSource(item.sourceRevision!);
                            onClose();
                          }}
                        >
                          <LibraryIcon size={16} aria-hidden="true" />
                          {'원고 읽기'}
                        </button>
                      )}
                    </>
                  }
                >
                  <IllustrationTaskDetails
                    item={item}
                    busy={busyItem}
                    onReconcile={() =>
                      runIllustrationAction(() =>
                        callEndpoint(illustrationEndpoints.reconcileIllustration, { id: item.id })
                      )
                    }
                    onRetry={() =>
                      runIllustrationAction(() =>
                        callEndpoint(illustrationEndpoints.retryIllustration, { id: item.id })
                      )
                    }
                  />
                </TaskHistoryRow>
              );
            })}
          </div>
        </section>
      )}
      {!inspectedRun && activitiesQuery.hasNextPage && !illustrationError && (
        <div className="form-actions">
          {!illustrationCounts && <small>{'삽화는 불러온 기록만 집계해요.'}</small>}
          <button
            type="button"
            className="secondary"
            disabled={activitiesQuery.isFetching || activitiesQuery.isPlaceholderData}
            onClick={() => void activitiesQuery.fetchNextPage()}
          >
            {illustrationCounts ? '이전 삽화 더 보기' : '이전 작업 더 보기'}
          </button>
        </div>
      )}
      {!inspectedRun && (
        <LoadingState
          presentation="inline"
          loading={
            activitiesQuery.isPending ||
            activitiesQuery.isPlaceholderData ||
            activitiesQuery.isFetchingNextPage
          }
          label={'삽화 작업 목록을 불러오는 중이에요…'}
          error={illustrationError}
          errorLabel={'삽화 작업 목록을 불러오지 못했어요.'}
          onRetry={() =>
            void (activitiesQuery.isFetchNextPageError
              ? activitiesQuery.fetchNextPage()
              : activitiesQuery.refetch())
          }
        />
      )}
      <LoadingState
        presentation="inline"
        loading={!jobs && !jobsError}
        error={jobsError}
        label={'보조 작업 목록을 불러오는 중이에요…'}
        errorLabel={'보조 작업 목록을 불러오지 못했어요.'}
        onRetry={() => void jobsQuery.refetch()}
      />
      {allRuns && (
        <ChatUsage key={detail.chat.id} chatId={detail.chat.id} revision={detail.reader.cursor} />
      )}
    </section>
  );
}

function IllustrationTaskDetails({
  item,
  busy,
  onReconcile,
  onRetry,
}: {
  item: ReaderActivity;
  busy: boolean;
  onReconcile: () => void;
  onRetry: () => void;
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
  const showDetailReconcile = illustrationReconcilable(detail);
  const showDetailRetry = detail.generator === 'comfyui' && illustrationRetryable(detail);
  return (
    <TaskHistorySection
      title={'삽화 작업 상세'}
      actions={
        showDetailReconcile || showDetailRetry ? (
          <>
            {showDetailReconcile && (
              <button type="button" className="secondary" disabled={busy} onClick={onReconcile}>
                <RefreshIcon size={16} aria-hidden="true" />
                {'결과 확인'}
              </button>
            )}
            {showDetailRetry && (
              <button type="button" className="secondary" disabled={busy} onClick={onRetry}>
                <RefreshIcon size={16} aria-hidden="true" />
                {'다시 시도'}
              </button>
            )}
          </>
        ) : undefined
      }
    >
      <dl className="task-history-facts">
        <div>
          <dt>{'생성기'}</dt>
          <dd>{`${gen} (${detail.origin === 'automatic' ? '자동' : '직접 요청'}, ${formatNumber(detail.attempt)}번째 시도)`}</dd>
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
            <dd>{presetTitle}</dd>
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
          {diagnostic.providerDetail && <p className="muted">{diagnostic.providerDetail}</p>}
        </div>
      )}
    </TaskHistorySection>
  );
}

function runTotals(runs: ReaderRun[]) {
  const estimates = runs.flatMap((run) => (run.sceneCost ? [run.sceneCost] : []));
  const cost: TaskHistoryTotal = {
    amount: estimates.reduce((total, item) => total + (item.usd ?? item.subtotalUsd), 0),
    partial: estimates.some((item) => item.usd === null),
    empty: !estimates.length || estimates.every((item) => item.usd === null && !item.subtotalUsd),
  };
  const tokens = runs.flatMap((run) => (run.sceneTokens ? [run.sceneTokens] : []));
  const input = sumTaskHistoryValues(
    tokens.map((usage) => usage.inputTokens),
    tokens.some((usage) => usage.inputPartial)
  );
  const output = sumTaskHistoryValues(
    tokens.map((usage) => usage.outputTokens),
    tokens.some((usage) => usage.outputPartial)
  );
  return [
    { label: '본문 작업', value: formatNumber(runs.length) },
    {
      label: '토큰',
      value:
        input.empty && output.empty
          ? '미확인'
          : `입력 ${taskHistoryTotalLabel(input, usageCompact)} / 출력 ${taskHistoryTotalLabel(output, usageCompact)}`,
    },
    {
      label: '비용',
      value: taskHistoryTotalLabel(cost, formatUsdSummary, formatUsdSubtotal),
    },
  ];
}
