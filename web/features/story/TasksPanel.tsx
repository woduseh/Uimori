import { illustrationEndpoints, personalWorkspaceEndpoints, readerEndpoints } from '#contracts';
import {
  type InfiniteData,
  useInfiniteQuery,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';
import { CheckCheck } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { activityRepresentation, type ActivityFeed } from '../../../core/activity-feed.js';
import { canAcceptPartialRunAtHead } from '../../../core/partial-run-recovery.js';
import type { ReaderActivity, ReaderRun } from '../../../core/types.js';
import { callEndpoint } from '../../lib/api.js';
import { toUiMessage } from '../../lib/api-errors.js';
import { formatNumber } from '../../lib/format.js';
import { queryKeys } from '../../lib/query-client.js';
import { runStatusLabels } from '../../lib/run-status-labels.js';
import { usageCompact } from '../../lib/usage-display.js';
import { Badge } from '../../ui/Badge.js';
import { EmptyState } from '../../ui/EmptyState.js';
import { LoadingState } from '../../ui/LoadingState.js';
import { NoticeBanner } from '../../ui/NoticeBanner.js';
import { BranchIcon, CheckIcon, HelperIcon, LibraryIcon, SettingsIcon } from '../../ui/ui-icons.js';
import { formatUsdSubtotal, formatUsdSummary } from '../providers/pricing-display.js';
import {
  resolveActivityDiagnostic,
  type ActivitySettingsTarget,
} from '../workspace/activity-diagnostics.js';
import {
  activityAcknowledgementKey,
  activityActive,
  activitySuccess,
  sceneFullLabel,
  sceneSummaryLabel,
  translationResolved,
  type ActivityNoticeItem,
} from '../workspace/activity-notices.js';
import { ActivityDetails } from '../workspace/ActivityStatus.js';
import { useChatAcknowledgements } from '../workspace/useChatAcknowledgements.js';
import type { FocusedTaskTarget } from '../workspace/workspace-nav-reducer.js';
import {
  RunCancelButton,
  RunNotices,
  RunTaskDetails,
  TranslationTaskDetails,
} from './RunTaskDetails.js';
import { IllustrationTaskRow, PendingRequestCard } from './TaskActivityCards.js';
import {
  matchesTaskHistoryFilter,
  sumTaskHistoryValues,
  TaskHistoryDuration,
  TaskHistoryFilters,
  TaskHistoryRow,
  taskHistoryRows,
  TaskHistorySummary,
  TaskHistoryTime,
  taskHistoryTotalLabel,
  TaskStatusBadge,
  taskStatusTone,
  type TaskHistoryFilter,
  type TaskHistoryTotal,
} from './TaskHistory.js';
import { ChatUsage } from './TaskTrace.js';
import { readTaskList } from './task-list-query.js';
import { traceCostSummary } from './task-trace.js';
import type { StoryState } from './useStory.js';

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
  initialFilter,
  focusTask,
  openSeq = 0,
  onInspect,
  onOpenFork,
  onClose,
  onJumpToScene,
  onOpenSettings,
  onRecoverRequest,
  onAskHelper,
}: {
  state: StoryState;
  inspectedRun: string | null;
  initialFilter?: TaskHistoryFilter;
  focusTask?: FocusedTaskTarget;
  openSeq?: number;
  onInspect: (runId: string) => void;
  onOpenFork: (chatId: string) => void;
  onClose: () => void;
  onJumpToScene?: (sourceId: string, representation?: 'original' | 'translation') => void;
  onOpenSettings?: (target: ActivitySettingsTarget) => void;
  onRecoverRequest?: (requestId: string) => void;
  onAskHelper?: (kind: 'run' | 'illustration', id: string) => void;
}) {
  const queryClient = useQueryClient();
  const [pending, setPending] = useState<string[]>([]);
  const detail = state.detail?.chat.id === state.selected ? state.detail : null;
  const chatId = detail?.chat.id ?? state.selected;
  const cursor = detail?.reader.cursor;
  const [filter, setFilter] = useState<TaskHistoryFilter>(initialFilter ?? 'all');
  const [activeFocusTask, setActiveFocusTask] = useState<FocusedTaskTarget | null>(
    focusTask ?? null
  );
  const [sessionAcknowledged, setSessionAcknowledged] = useState<string[]>([]);
  const [syncedOpenSeq, setSyncedOpenSeq] = useState(openSeq);
  const fallbackAppliedSeq = useRef(-1);

  useEffect(() => {
    if (syncedOpenSeq === openSeq) return;
    setSyncedOpenSeq(openSeq);
    setFilter(initialFilter ?? 'all');
    setActiveFocusTask(focusTask ?? null);
    setSessionAcknowledged([]);
  }, [openSeq, syncedOpenSeq, initialFilter, focusTask]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: Reset session-local confirmation badges when switching chats.
  useEffect(() => {
    setSessionAcknowledged([]);
  }, [chatId]);

  const selected = inspectedRun || undefined;
  const scope = selected ? [selected] : [];
  function keepTaskList<T>(data: T | undefined, previous?: { queryKey: readonly unknown[] }) {
    return previous?.queryKey[1] === chatId && previous.queryKey[3] === selected ? data : undefined;
  }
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
    enabled: Boolean(detail && chatId),
    placeholderData: keepTaskList,
  });
  const jobsQuery = useQuery({
    queryKey: [...queryKeys.chatJobs(chatId, cursor), ...scope],
    queryFn: ({ signal }) =>
      readTaskList(selected, (runId) =>
        callEndpoint(readerEndpoints.listChatJobs, { chatId, runId }, signal)
      ),
    enabled: Boolean(detail && chatId),
    placeholderData: keepTaskList,
  });
  const activitiesQuery = useIllustrationHistory(
    chatId,
    cursor,
    filter,
    Boolean(detail) && !inspectedRun
  );
  const { acknowledged, persistenceError, acknowledge } = useChatAcknowledgements(chatId);
  const activityFeedQuery = useQuery<ActivityFeed>({
    queryKey: queryKeys.activityFeed,
    queryFn: ({ signal }) =>
      callEndpoint(
        personalWorkspaceEndpoints.readActivityFeed,
        undefined,
        signal
      ) as Promise<ActivityFeed>,
    enabled: Boolean(chatId) && !inspectedRun,
  });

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
  const allRuns = runsQuery.data ?? null;

  const acknowledgedSet = useMemo(() => new Set(acknowledged), [acknowledged]);
  const sessionAckSet = useMemo(() => new Set(sessionAcknowledged), [sessionAcknowledged]);

  const unreadKeySet = useMemo(() => {
    const unread = new Set<string>();
    if (!chatId) return unread;
    for (const item of activityFeedQuery.data?.items ?? []) {
      if (
        item.chatId === chatId &&
        item.canAcknowledge &&
        !acknowledgedSet.has(item.acknowledgementKey)
      ) {
        unread.add(item.acknowledgementKey);
      }
    }
    const rawActivities = detail?.reader.activity ?? [];
    const noticeItems: ActivityNoticeItem[] = rawActivities.map((item) => ({
      key: `${item.id}:${item.startedAt}`,
      acknowledgementKey: activityAcknowledgementKey(item),
      status: item.status,
      startedAt: item.startedAt,
      finishedAt: item.finishedAt,
      kind: item.kind,
      runId: item.id,
      sourceRevision: item.sourceRevision,
      sourceHash: item.sourceHash,
      generation: item.generation,
      superseded: item.superseded,
      executionUncertain: item.executionUncertain,
      error: item.error,
      summary: item.summary,
    }));
    for (const item of noticeItems) {
      if (
        activityActive(item.status) ||
        activitySuccess(item.status) ||
        item.superseded ||
        translationResolved(item, noticeItems)
      )
        continue;
      if (!acknowledgedSet.has(item.acknowledgementKey)) {
        unread.add(item.acknowledgementKey);
      }
    }
    return unread;
  }, [chatId, activityFeedQuery.data?.items, detail?.reader.activity, acknowledgedSet]);

  const confirmableKeys = useMemo(() => [...unreadKeySet], [unreadKeySet]);

  const sceneById = useMemo(
    () => new Map((detail?.reader.navigation ?? []).map((scene) => [scene.id, scene])),
    [detail?.reader.navigation]
  );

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

  const request = state.requestActivity;
  const hasUnreflectedRequest =
    !inspectedRun && !!request && !(allRuns ?? []).some((run) => run.id === request.runId);
  const requestTone = request ? taskStatusTone(request.status) : null;
  const showRequest =
    hasUnreflectedRequest && !!requestTone && matchesTaskHistoryFilter(requestTone, filter);
  const recoverableRequest = !!request && request.status === 'uncertain' && state.hasPendingRequest;
  const recoveryBusy = state.submitting.includes(state.viewKey);
  const requestFocused =
    showRequest &&
    activeFocusTask?.kind === 'request' &&
    !!request &&
    (request.id === activeFocusTask.id || request.runId === activeFocusTask.id);

  const totalCounts: Record<TaskHistoryFilter, number> = {
    all: counts.all + (hasUnreflectedRequest ? 1 : 0),
    running: counts.running + (hasUnreflectedRequest && requestTone === 'running' ? 1 : 0),
    issue:
      counts.issue +
      (hasUnreflectedRequest && (requestTone === 'issue' || requestTone === 'uncertain') ? 1 : 0),
  };

  const historyReady =
    Boolean(detail) &&
    (!!inspectedRun ||
      (runsQuery.isSuccess &&
        !runsQuery.isPlaceholderData &&
        jobsQuery.isSuccess &&
        !jobsQuery.isPlaceholderData &&
        activitiesQuery.isSuccess &&
        !activitiesQuery.isPlaceholderData &&
        (!!illustrationCounts || !activitiesQuery.hasNextPage)));

  const focusMatchedInView =
    !activeFocusTask ||
    requestFocused ||
    runs.some(
      ({ run, translation }) =>
        (activeFocusTask.kind === 'main' && run.id === activeFocusTask.id) ||
        (activeFocusTask.kind === 'translation' && translation?.id === activeFocusTask.id)
    ) ||
    translations.some(
      (job) => activeFocusTask.kind === 'translation' && job.id === activeFocusTask.id
    ) ||
    filteredIllustrations.some(
      (item) => activeFocusTask.kind === 'illustration' && item.id === activeFocusTask.id
    );

  useEffect(() => {
    if (syncedOpenSeq !== openSeq) return;
    if (!activeFocusTask || !historyReady || filter === 'all') return;
    if (fallbackAppliedSeq.current === openSeq) return;
    if (!focusMatchedInView) {
      fallbackAppliedSeq.current = openSeq;
      setFilter('all');
    }
  }, [syncedOpenSeq, activeFocusTask, historyReady, filter, openSeq, focusMatchedInView]);

  if (!state.selected) return <p className="muted">{'열린 채팅이 없어요.'}</p>;
  if (!detail) {
    return (
      <LoadingState
        presentation="placeholder"
        loading={!state.readerLoadError}
        error={state.readerLoadError}
        label={'작업 목록을 불러오는 중이에요…'}
        errorLabel={'채팅 정보를 불러오지 못했어요.'}
        onRetry={() => void state.refresh(state.selected)}
      />
    );
  }

  const listed = {
    chatId,
    runs: allRuns,
    loading: runsQuery.isPending,
    error: runsQuery.error ? toUiMessage(runsQuery.error) : null,
  };
  const hasAnyTasks = totalCounts.all > 0;
  const hasFilteredTasks =
    showRequest || runs.length > 0 || translations.length > 0 || filteredIllustrations.length > 0;
  const sceneLabels = translations.length
    ? new Map(detail.reader.navigation.map((scene) => [scene.id, scene.label]))
    : null;
  const times = new Map(
    (detail.reader.activity ?? [])
      .filter((item) => item.kind === 'main')
      .map((item) => [item.id, item])
  );
  // Older servers omit the run hint. Placing an old cut on new text doesn't move its usage.
  const illustratedSources = new Set<string>();
  for (const item of [...(detail.illustrations ?? []), ...illustrationActivities]) {
    if (!item.sourceRevision) continue;
    const hash = sceneById.get(item.sourceRevision)?.sourceHash;
    const generatedHash =
      'generatedSourceHash' in item
        ? (item.generatedSourceHash ?? item.sourceHash)
        : item.sourceHash;
    if (hash && hash === generatedHash) illustratedSources.add(item.sourceRevision);
  }
  const refresh = async () => {
    await Promise.all([
      state.refresh(detail.chat.id),
      queryClient.invalidateQueries({ queryKey: queryKeys.chatActivities(chatId) }),
      queryClient.invalidateQueries({ queryKey: queryKeys.activityFeed }),
    ]);
  };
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
  const handleAcknowledge = (keys: readonly string[]) => {
    if (!keys.length) return;
    setSessionAcknowledged((old) => [...new Set([...old, ...keys])]);
    acknowledge(keys);
  };
  const handleJump = (sourceId: string, representation?: 'original' | 'translation') => {
    if (onJumpToScene) {
      onJumpToScene(sourceId, representation);
      return;
    }
    state.chooseSource(sourceId);
    onClose();
  };
  const handleFilterChange = (next: TaskHistoryFilter) => {
    setFilter(next);
    setActiveFocusTask(null);
  };

  const showAllAcknowledgedNote =
    !inspectedRun && confirmableKeys.length === 0 && sessionAcknowledged.length > 0;

  return (
    <section className="tasks-panel" aria-label={'실행 기록'}>
      <div className="panel-intro tasks-panel-intro">
        <div className="tasks-panel-intro-copy">
          <p className="muted">{detail.chat.title}</p>
          {!inspectedRun && confirmableKeys.length > 0 && (
            <Badge tone="accent">{`미확인 ${formatNumber(confirmableKeys.length)}건`}</Badge>
          )}
        </div>
        <div className="tasks-panel-intro-actions">
          {!inspectedRun && confirmableKeys.length > 0 ? (
            <button
              type="button"
              className="secondary"
              onClick={() => handleAcknowledge(confirmableKeys)}
            >
              <CheckCheck size={16} aria-hidden="true" />
              {confirmableKeys.length > 1
                ? `모두 확인 (${formatNumber(confirmableKeys.length)})`
                : '모두 확인'}
            </button>
          ) : (
            showAllAcknowledgedNote && (
              <span className="tasks-panel-acknowledged-note">
                <CheckIcon size={14} aria-hidden="true" />
                {'모두 확인됨'}
              </span>
            )
          )}
          {inspectedRun && (
            <button
              type="button"
              className="secondary"
              onClick={() => {
                setActiveFocusTask(null);
                onInspect('');
              }}
            >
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
      {persistenceError && (
        <NoticeBanner tone="error">
          {'확인 기록을 저장하지 못했어요. 앱을 다시 열면 알림이 나타날 수 있어요.'}
        </NoticeBanner>
      )}
      {!inspectedRun && filter === 'all' && (
        <ActivityDetails activities={detail.reader.activity ?? []} />
      )}
      {allRuns && !inspectedRun && hasAnyTasks && (
        <div className="task-history-toolbar">
          <TaskHistoryFilters value={filter} counts={totalCounts} onChange={handleFilterChange} />
          {allRuns.length > 0 && <TaskHistorySummary items={runTotals(allRuns)} />}
        </div>
      )}
      {showRequest && request && requestTone && (
        <PendingRequestCard
          request={request}
          tone={requestTone}
          viewKey={state.viewKey}
          recoverable={recoverableRequest}
          recoveryBusy={recoveryBusy}
          pendingRequestText={state.pendingRequestText}
          error={state.error}
          focused={requestFocused}
          focusTrigger={openSeq}
          onRecoverRequest={onRecoverRequest}
          onForgetPendingRequest={state.forgetPendingRequest}
          onClose={onClose}
        />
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
            <button type="button" className="secondary" onClick={() => handleFilterChange('all')}>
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
            const scene = run.sourceRevision ? sceneById.get(run.sourceRevision) : undefined;
            const sceneLabel = sceneSummaryLabel(scene);
            const fullScene = sceneFullLabel(scene);
            const sceneTokens = run.sceneTokens;
            const count =
              sceneTokens &&
              sumTaskHistoryValues(
                [sceneTokens.inputTokens, sceneTokens.outputTokens],
                sceneTokens.inputPartial || sceneTokens.outputPartial
              );
            const tokens =
              count && !count.empty
                ? taskHistoryTotalLabel(count, (value) => `${usageCompact(Number(value))} 토큰`)
                : null;
            const cost = run.sceneCost ? traceCostSummary(run.sceneCost) : null;
            const failed =
              !!run.error || ['failed', 'interrupted', 'partial', 'refused'].includes(run.status);
            const mainDiagnostic =
              !run.opening && failed
                ? resolveActivityDiagnostic({
                    kind: 'main',
                    status: run.status,
                    error: run.error,
                    executionUncertain: run.status === 'interrupted',
                    rejection: run.rejection,
                  })
                : null;
            const mainAckKey = activityAcknowledgementKey({
              kind: 'main',
              id: run.id,
              generation: 0,
            });
            const translationAckKey = translation
              ? activityAcknowledgementKey({
                  kind: 'translation',
                  id: translation.id,
                  generation: translation.attempt,
                })
              : null;
            const rowUnreadKeys = [
              ...(unreadKeySet.has(mainAckKey) ? [mainAckKey] : []),
              ...(translationAckKey && unreadKeySet.has(translationAckKey)
                ? [translationAckKey]
                : []),
            ];
            const translationTone = translation ? taskStatusTone(translation.status) : null;
            const rowUnreadTone =
              translationAckKey &&
              unreadKeySet.has(translationAckKey) &&
              (translationTone === 'issue' || translationTone === 'uncertain')
                ? translationTone
                : tone;
            const rowSessionAcked =
              rowUnreadKeys.length === 0 &&
              (sessionAckSet.has(mainAckKey) ||
                (!!translationAckKey && sessionAckSet.has(translationAckKey)));
            const focusedByTranslation =
              activeFocusTask?.kind === 'translation' &&
              !!translation &&
              activeFocusTask.id === translation.id;
            const focusedByTarget =
              (activeFocusTask?.kind === 'main' && activeFocusTask.id === run.id) ||
              focusedByTranslation;
            const isFocused = run.id === inspectedRun || focusedByTarget;
            const canRejudgeMain = Boolean(run.canRejudge && state.canReuseRun(run.id));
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
                focused={isFocused}
                focusTrigger={focusedByTarget ? openSeq : undefined}
                unacknowledged={rowUnreadKeys.length > 0}
                unacknowledgedTone={rowUnreadTone}
                dataProps={{ 'data-testid': 'run', 'data-run-id': run.id }}
                meta={[
                  { key: 'scene', value: sceneLabel },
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
                    {rowUnreadKeys.length > 0 ? (
                      <button
                        type="button"
                        className="secondary"
                        onClick={() => handleAcknowledge(rowUnreadKeys)}
                      >
                        <CheckIcon size={14} aria-hidden="true" />
                        {'확인'}
                      </button>
                    ) : (
                      rowSessionAcked && (
                        <span className="task-history-confirmed">
                          <CheckIcon size={14} aria-hidden="true" />
                          {'확인됨'}
                        </span>
                      )
                    )}
                    <RunCancelButton run={run} refresh={refresh} onError={state.setError} />
                    {mainDiagnostic?.settingsTarget && onOpenSettings && (
                      <button
                        type="button"
                        className="secondary"
                        onClick={() => onOpenSettings(mainDiagnostic.settingsTarget!)}
                      >
                        <SettingsIcon size={16} aria-hidden="true" />
                        {mainDiagnostic.settingsTarget.label}
                      </button>
                    )}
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
                        onClick={() =>
                          handleJump(
                            run.sourceRevision!,
                            focusedByTranslation && translation
                              ? activityRepresentation('translation', translation.status)
                              : undefined
                          )
                        }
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
                  hasIllustrations={
                    run.hasCurrentIllustrations ??
                    (!!run.sourceRevision && illustratedSources.has(run.sourceRevision))
                  }
                  revision={detail.reader.cursor}
                  refresh={refresh}
                  onError={state.setError}
                  isNativeWork={Boolean(detail.reader.isNativeWork)}
                  sceneLabel={fullScene}
                  startedAt={time?.startedAt || run.createdAt}
                  finishedAt={time ? time.finishedAt : tone === 'running' ? null : run.updatedAt}
                  onOpenSettings={onOpenSettings}
                  forceShowTranslation={focusedByTranslation}
                  translationActionsDisabled={jobsQuery.isPlaceholderData}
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
                  onRejudge={
                    canRejudgeMain
                      ? () => {
                          void perform(run.id, async () => {
                            await state.generate(run.id, undefined, true);
                          });
                        }
                      : undefined
                  }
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
            {translations.map((job) => {
              const jobTone = taskStatusTone(job.status);
              const scene = sceneById.get(job.sourceRevision);
              const fullScene = sceneFullLabel(scene);
              const ackKey = activityAcknowledgementKey({
                kind: 'translation',
                id: job.id,
                generation: job.attempt,
              });
              const isUnread = unreadKeySet.has(ackKey);
              const isSessionAcked = !isUnread && sessionAckSet.has(ackKey);
              const isFocused =
                activeFocusTask?.kind === 'translation' && activeFocusTask.id === job.id;
              const diagnostic = !['queued', 'running', 'completed', 'cancelled'].includes(
                job.status
              )
                ? resolveActivityDiagnostic({
                    kind: 'translation',
                    status: job.status,
                    error: job.error,
                    executionUncertain: job.status === 'interrupted',
                  })
                : null;
              return (
                <TaskHistoryRow
                  key={job.id}
                  tone={jobTone}
                  statusLabel={`번역 ${runStatusLabels[job.status]}`}
                  request={sceneLabels?.get(job.sourceRevision) ?? '다른 갈림길의 장면'}
                  focused={isFocused}
                  focusTrigger={isFocused ? openSeq : undefined}
                  unacknowledged={isUnread}
                  dataProps={{ 'data-testid': 'translation-task', 'data-job-id': job.id }}
                  meta={[
                    {
                      key: 'attempt',
                      value: job.attempt > 1 ? `${formatNumber(job.attempt)}회 시도` : null,
                    },
                  ]}
                  notice={
                    diagnostic ? (
                      <p className={jobTone === 'issue' ? 'error' : 'muted'}>
                        {diagnostic.summary}
                      </p>
                    ) : undefined
                  }
                  actions={
                    <>
                      {isUnread ? (
                        <button
                          type="button"
                          className="secondary"
                          onClick={() => handleAcknowledge([ackKey])}
                        >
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
                      {sceneLabels?.has(job.sourceRevision) && (
                        <button
                          type="button"
                          className="secondary"
                          onClick={() =>
                            handleJump(
                              job.sourceRevision,
                              activityRepresentation('translation', job.status)
                            )
                          }
                        >
                          <LibraryIcon size={18} aria-hidden="true" />
                          {'원고 읽기'}
                        </button>
                      )}
                    </>
                  }
                >
                  <TranslationTaskDetails
                    job={job}
                    focused={isFocused}
                    revision={detail.reader.cursor}
                    refresh={refresh}
                    onError={state.setError}
                    sceneLabel={fullScene}
                    onOpenSettings={onOpenSettings}
                    actionsDisabled={jobsQuery.isPlaceholderData}
                  />
                </TaskHistoryRow>
              );
            })}
          </div>
        </section>
      )}
      {!inspectedRun && filteredIllustrations.length > 0 && (
        <section className="tasks-auxiliary-section" aria-label={'삽화 작업 기록'}>
          <h3>{`삽화 작업 (${formatNumber(illustrationCounts?.[filter] ?? filteredIllustrations.length)})`}</h3>
          <div className="task-history-list">
            {filteredIllustrations.map((item) => {
              const scene = item.sourceRevision ? sceneById.get(item.sourceRevision) : undefined;
              const ackKey = activityAcknowledgementKey(item);
              const isUnread = unreadKeySet.has(ackKey);
              const isSessionAcked = !isUnread && sessionAckSet.has(ackKey);
              const isFocused =
                activeFocusTask?.kind === 'illustration' && activeFocusTask.id === item.id;
              const busyItem = pending.includes(`illustration:${item.id}`);
              const runIllustrationAction = (operation: () => Promise<unknown>) =>
                void perform(`illustration:${item.id}`, async () => {
                  await operation();
                  await queryClient.invalidateQueries({
                    queryKey: queryKeys.illustrationDetail(
                      item.id,
                      `${item.status}:${item.updatedAt}`
                    ),
                  });
                  await refresh();
                });
              return (
                <IllustrationTaskRow
                  key={item.id}
                  item={item}
                  scene={scene}
                  isUnread={isUnread}
                  isSessionAcked={isSessionAcked}
                  isFocused={isFocused}
                  openSeq={openSeq}
                  busy={busyItem}
                  onAcknowledge={(key) => handleAcknowledge([key])}
                  onCancel={() =>
                    runIllustrationAction(() =>
                      callEndpoint(illustrationEndpoints.cancelIllustration, { id: item.id })
                    )
                  }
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
                  onOpenSettings={onOpenSettings}
                  onAskHelper={onAskHelper ? (id) => onAskHelper('illustration', id) : undefined}
                  onJumpToScene={(sourceId) => handleJump(sourceId)}
                  onCopyError={state.setError}
                />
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
