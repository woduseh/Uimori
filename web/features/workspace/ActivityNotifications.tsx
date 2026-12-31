import { readerEndpoints } from '#contracts';
import { useInfiniteQuery } from '@tanstack/react-query';
import { CheckCheck } from 'lucide-react';
import { useEffect, useEffectEvent, useMemo, useRef, useState } from 'react';
import { activityRepresentation } from '../../../core/activity-feed.js';
import type { ReaderActivity, ReaderNavigationItem } from '../../../core/types.js';
import {
  activityGeneratorLabel,
  activityStageLabel,
  activityStatusBadgeLabel,
  activityTaskTitle,
  resolveActivityDiagnostic,
  type ActivitySettingsTarget,
} from './activity-diagnostics.js';
import { activityActive, canAcknowledge, type ActivityNoticeItem } from './activity-notices.js';
import { callEndpoint } from '../../lib/api.js';
import { Dialog } from '../../ui/Dialog.js';
import { formatNumber } from '../../lib/format.js';
import { queryKeys } from '../../lib/query-client.js';
import { LoadingState } from '../../ui/LoadingState.js';
import { NoticeBanner } from '../../ui/NoticeBanner.js';
import { SegmentedControl, type SegmentedOption } from '../../ui/SegmentedControl.js';
import {
  matchesTaskHistoryFilter,
  TaskHistoryDuration,
  TaskHistoryTime,
  TaskStatusBadge,
  taskStatusTone,
  type TaskHistoryFilter,
} from '../story/TaskHistory.js';
import { CheckIcon, DoneIcon, DropdownIcon, ForwardIcon, HistoryIcon } from '../../ui/ui-icons.js';
import './activity-notifications.css';
import { EmptyState } from '../../ui/EmptyState.js';
import {
  NotificationDetail,
  sceneFullLabel,
  sceneSummaryLabel,
} from './ActivityNotificationDetail.js';

type ActivityPage = { items: ReaderActivity[]; nextCursor: string | null };

function sortNoticeItems(items: ActivityNoticeItem[]): ActivityNoticeItem[] {
  const rank = (item: ActivityNoticeItem) => {
    if (item.kind === 'request' && item.status === 'uncertain') return 0;
    if (activityActive(item.status)) return 1;
    const tone = taskStatusTone(item.status);
    if (tone === 'issue' || tone === 'uncertain') return 2;
    return 3;
  };
  return items.toSorted(
    (a, b) =>
      rank(a) - rank(b) || b.startedAt.localeCompare(a.startedAt) || b.runId.localeCompare(a.runId)
  );
}

export function ActivityNotifications({
  open,
  chatId,
  chatTitle,
  navigation = [],
  headRevision = null,
  headSourceHash = null,
  hasActiveRun = false,
  items,
  acknowledged,
  persistenceError,
  recoveryRequestId,
  recoveryBusy,
  recoveryError,
  onRecoverRequest,
  onLater,
  onAcknowledge,
  onHistory,
  onClose,
  onRecords,
  onInspectRun,
  onJumpToScene,
  onOpenSettings,
  onRefresh,
}: {
  open: boolean;
  chatId: string;
  chatTitle?: string;
  navigation?: ReaderNavigationItem[];
  headRevision?: string | null;
  headSourceHash?: string | null;
  hasActiveRun?: boolean;
  items: ActivityNoticeItem[];
  acknowledged: string[];
  persistenceError: boolean;
  recoveryRequestId?: string;
  recoveryBusy: boolean;
  recoveryError: string | null;
  onRecoverRequest: (requestId: string) => void;
  onLater: (item: ActivityNoticeItem) => void;
  onAcknowledge: (items: ActivityNoticeItem[]) => void;
  onHistory: (items: ReaderActivity[]) => void;
  onClose: () => void;
  onRecords: () => void;
  onInspectRun?: (runId: string) => void;
  onJumpToScene?: (sourceId: string, representation?: 'original' | 'translation') => void;
  onOpenSettings?: (target: ActivitySettingsTarget) => void;
  onRefresh?: () => Promise<void>;
}) {
  const [inspected, setInspected] = useState<string | null>(null);
  const [filter, setFilter] = useState<TaskHistoryFilter>('all');
  const reportHistory = useEffectEvent(onHistory);

  const activitiesQuery = useInfiniteQuery({
    queryKey: queryKeys.chatActivities(chatId),
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam, signal }) =>
      callEndpoint(
        readerEndpoints.listChatActivities,
        { chatId, limit: 100, ...(pageParam ? { before: pageParam } : {}) },
        signal
      ) as Promise<ActivityPage>,
    getNextPageParam: (lastPage) => lastPage.nextCursor ?? undefined,
    enabled: open && Boolean(chatId),
    staleTime: 0,
    retry: 0,
  });

  const loading = activitiesQuery.isPending || activitiesQuery.isFetchingNextPage;
  const error = activitiesQuery.isError ? '이전 작업을 불러오지 못했어요.' : null;
  const hasMore = Boolean(activitiesQuery.hasNextPage);

  useEffect(() => {
    if (open && chatId) {
      setInspected(null);
      setFilter('all');
    }
  }, [open, chatId]);

  const reportedAt = useRef(0);
  useEffect(() => {
    if (!activitiesQuery.data || activitiesQuery.dataUpdatedAt === reportedAt.current) return;
    reportedAt.current = activitiesQuery.dataUpdatedAt;
    reportHistory(activitiesQuery.data.pages.flatMap((page) => page.items));
  }, [activitiesQuery.data, activitiesQuery.dataUpdatedAt]);

  const sceneById = useMemo(
    () => new Map(navigation.map((scene) => [scene.id, scene])),
    [navigation]
  );

  const visible = useMemo(
    () =>
      sortNoticeItems(
        items.filter(
          (item) =>
            !acknowledged.includes(item.acknowledgementKey) || inspected === item.acknowledgementKey
        )
      ),
    [items, acknowledged, inspected]
  );

  const counts = useMemo(() => {
    let running = 0;
    let issue = 0;
    for (const item of visible) {
      const tone = taskStatusTone(item.status);
      if (tone === 'running') running++;
      else if (tone === 'issue' || tone === 'uncertain') issue++;
    }
    return { all: visible.length, running, issue };
  }, [visible]);

  const showFilter =
    (counts.running > 0 && counts.issue > 0) ||
    (visible.length >= 3 && (counts.running > 0 || counts.issue > 0));

  const effectiveFilter = showFilter ? filter : 'all';
  const displayed = useMemo(
    () =>
      effectiveFilter === 'all'
        ? visible
        : visible.filter((item) =>
            matchesTaskHistoryFilter(taskStatusTone(item.status), effectiveFilter)
          ),
    [visible, effectiveFilter]
  );

  const confirmable = useMemo(
    () =>
      visible.filter(
        (item) => canAcknowledge(item) && !acknowledged.includes(item.acknowledgementKey)
      ),
    [visible, acknowledged]
  );

  const filterOptions: SegmentedOption<TaskHistoryFilter>[] = [
    { value: 'all', label: `전체 ${formatNumber(counts.all)}` },
    { value: 'issue', label: `확인 필요 ${formatNumber(counts.issue)}` },
    { value: 'running', label: `진행 중 ${formatNumber(counts.running)}` },
  ];

  const summaryText = (() => {
    if (!visible.length) return '확인할 알림 없음';
    const parts: string[] = [];
    if (counts.issue > 0) parts.push(`확인 필요 ${formatNumber(counts.issue)}건`);
    if (counts.running > 0) parts.push(`진행 중 ${formatNumber(counts.running)}건`);
    const other = visible.length - counts.issue - counts.running;
    if (other > 0 && !parts.length) parts.push(`작업 알림 ${formatNumber(other)}건`);
    return parts.join(', ');
  })();

  const allAcknowledged = visible.length > 0 && confirmable.length === 0 && counts.running === 0;

  return (
    <Dialog
      open={open}
      title={'작업 알림'}
      onClose={onClose}
      page
      className="activity-notifications"
    >
      {(visible.length > 0 || Boolean(chatTitle)) && (
        <div className="activity-notifications-bar">
          {showFilter ? (
            <SegmentedControl<TaskHistoryFilter>
              label={'알림 상태 거르기'}
              value={effectiveFilter}
              options={filterOptions}
              onChange={setFilter}
            />
          ) : (
            <div className="activity-notifications-summary">
              <strong>{summaryText}</strong>
              {chatTitle && <span className="activity-notifications-chat">{chatTitle}</span>}
            </div>
          )}
          <div className="activity-notifications-bar-actions">
            {confirmable.length > 0 ? (
              <button
                type="button"
                className="secondary"
                onClick={() => {
                  onAcknowledge(confirmable);
                  setInspected(null);
                }}
              >
                <CheckCheck size={16} aria-hidden="true" />
                {confirmable.length > 1
                  ? `모두 확인 (${formatNumber(confirmable.length)})`
                  : '모두 확인'}
              </button>
            ) : (
              allAcknowledged && (
                <span className="activity-notifications-acknowledged-note">
                  <CheckIcon size={14} aria-hidden="true" />
                  {'모두 확인됨'}
                </span>
              )
            )}
          </div>
        </div>
      )}

      <div className="activity-notifications-scroll">
        {persistenceError && (
          <NoticeBanner tone="error">
            {'확인 기록을 저장하지 못했어요. 앱을 다시 열면 알림이 나타날 수 있어요.'}
          </NoticeBanner>
        )}

        {displayed.length > 0 && (
          <div className="activity-notification-panel">
            <ul className="activity-notification-items">
              {displayed.map((item) => {
                const tone = taskStatusTone(item.status);
                const confirmed = acknowledged.includes(item.acknowledgementKey);
                const isInspected = inspected === item.acknowledgementKey;
                const recoverable =
                  item.kind === 'request' &&
                  item.status === 'uncertain' &&
                  item.runId === recoveryRequestId;
                const scene = item.sourceRevision ? sceneById.get(item.sourceRevision) : undefined;
                const sceneLabel = sceneSummaryLabel(scene);
                const generatorLabel = activityGeneratorLabel(item.summary?.generator);
                const stageLabel = activityStageLabel(item.kind, item.summary?.stage);
                const taskTitle = activityTaskTitle(item.kind, item.summary);
                const inlineDiagnostic =
                  item.kind !== 'request' &&
                  !activityActive(item.status) &&
                  item.status !== 'completed'
                    ? resolveActivityDiagnostic({
                        kind: item.kind,
                        status: item.status,
                        error: item.error,
                        executionUncertain: item.executionUncertain,
                        summaryErrorDetail: item.summary?.errorDetail,
                      })
                    : null;
                const representation = activityRepresentation(item.kind, item.status);
                const showProviderSnippet =
                  !isInspected &&
                  Boolean(inlineDiagnostic?.providerDetail) &&
                  inlineDiagnostic?.providerDetail !== inlineDiagnostic?.summary;
                const subjectPrefix =
                  item.kind === 'main' ? '요청' : item.kind === 'illustration' ? '장면' : null;

                return (
                  <li
                    key={item.acknowledgementKey}
                    className="activity-notification-row"
                    data-testid="activity-notice"
                    data-activity-id={item.runId}
                    data-tone={tone}
                  >
                    <div className="activity-notification-row-main">
                      <div className="activity-notification-identity">
                        <div className="activity-notification-title-line">
                          <TaskStatusBadge
                            tone={tone}
                            label={activityStatusBadgeLabel(item.status)}
                          />
                          <strong className="activity-notification-title">{taskTitle}</strong>
                          {sceneLabel &&
                            (onJumpToScene && item.sourceRevision ? (
                              <button
                                type="button"
                                className="activity-scene-jump"
                                title={`${sceneFullLabel(scene) ?? sceneLabel}으로 이동`}
                                onClick={() => onJumpToScene(item.sourceRevision!, representation)}
                              >
                                <span>{sceneLabel}</span>
                                <ForwardIcon size={12} aria-hidden="true" />
                              </button>
                            ) : (
                              <span className="activity-notification-meta">{sceneLabel}</span>
                            ))}
                        </div>
                        <div className="activity-notification-meta">
                          {generatorLabel && <span>{generatorLabel}</span>}
                          {item.summary?.presetTitle && <span>{item.summary.presetTitle}</span>}
                          {!generatorLabel && item.summary?.modelTitle && (
                            <span>{item.summary.modelTitle}</span>
                          )}
                          {stageLabel && <span>{stageLabel}</span>}
                          {item.summary?.attempt && item.summary.attempt > 1 && (
                            <span>{`${formatNumber(item.summary.attempt)}회 시도`}</span>
                          )}
                          <TaskHistoryDuration
                            startedAt={item.startedAt}
                            finishedAt={item.finishedAt}
                          />
                          <TaskHistoryTime at={item.startedAt} />
                        </div>
                      </div>

                      <div className="activity-notification-actions">
                        {item.kind !== 'request' && (
                          <button
                            type="button"
                            className="secondary activity-notification-toggle"
                            aria-expanded={isInspected}
                            onClick={() =>
                              setInspected(isInspected ? null : item.acknowledgementKey)
                            }
                          >
                            <span>{isInspected ? '접기' : '상세'}</span>
                            <DropdownIcon size={16} aria-hidden="true" />
                          </button>
                        )}
                        {item.kind === 'request' && item.status === 'uncertain' ? (
                          <>
                            <button
                              type="button"
                              className="secondary"
                              onClick={() => onLater(item)}
                            >
                              {'나중에'}
                            </button>
                            {recoverable && (
                              <button
                                type="button"
                                disabled={recoveryBusy}
                                aria-busy={recoveryBusy}
                                onClick={() => onRecoverRequest(item.runId)}
                              >
                                {recoveryBusy ? '확인 중…' : '접수 확인'}
                              </button>
                            )}
                          </>
                        ) : (
                          canAcknowledge(item) &&
                          (confirmed ? (
                            <span className="activity-notification-confirmed">
                              <CheckIcon size={14} aria-hidden="true" />
                              {'확인됨'}
                            </span>
                          ) : (
                            <button
                              type="button"
                              className="secondary"
                              onClick={() => {
                                onAcknowledge([item]);
                                if (isInspected) setInspected(null);
                              }}
                            >
                              <CheckIcon size={14} aria-hidden="true" />
                              {'확인'}
                            </button>
                          ))
                        )}
                      </div>

                      <div className="activity-notification-body">
                        {item.kind === 'request' && item.status === 'uncertain' ? (
                          <p className="activity-notification-note">
                            {recoverable
                              ? '전송 중 연결이 끊겼어요. 다시 시도해 주세요.'
                              : '이 탭에 복구 가능한 요청 정보가 없어요.'}
                          </p>
                        ) : !isInspected && inlineDiagnostic ? (
                          <>
                            <p className="activity-notification-cause">
                              {inlineDiagnostic.summary}
                            </p>
                            {showProviderSnippet && (
                              <p className="activity-notification-provider-snippet">
                                {inlineDiagnostic.providerDetail}
                              </p>
                            )}
                          </>
                        ) : item.executionUncertain && canAcknowledge(item) && !isInspected ? (
                          <p className="activity-notification-note">
                            {'작업이 중간에 중단됐어요.'}
                          </p>
                        ) : null}

                        {item.summary?.subject && !isInspected && (
                          <p className="activity-notification-subject">
                            {subjectPrefix
                              ? `${subjectPrefix}: ${item.summary.subject}`
                              : item.summary.subject}
                          </p>
                        )}

                        {recoverable && recoveryError && (
                          <NoticeBanner tone="error">{recoveryError}</NoticeBanner>
                        )}
                      </div>
                    </div>

                    {isInspected && (
                      <NotificationDetail
                        key={item.acknowledgementKey}
                        chatId={chatId}
                        item={item}
                        scene={scene}
                        headRevision={headRevision}
                        headSourceHash={headSourceHash}
                        hasActiveRun={hasActiveRun}
                        onRead={() => {
                          if (canAcknowledge(item)) onAcknowledge([item]);
                        }}
                        onAccepted={onClose}
                        onJumpToScene={onJumpToScene}
                        onInspectRun={onInspectRun}
                        onOpenSettings={onOpenSettings}
                        onRefresh={onRefresh}
                      />
                    )}
                  </li>
                );
              })}
            </ul>
          </div>
        )}

        {visible.length > 0 && !displayed.length && (
          <EmptyState
            card
            role="status"
            title={'선택한 상태의 알림이 없어요.'}
            actions={
              <button type="button" className="secondary" onClick={() => setFilter('all')}>
                {'전체 알림 보기'}
              </button>
            }
          />
        )}

        {!visible.length && !loading && !error && (
          <EmptyState card role="status" icon={DoneIcon} title={'확인할 알림이 없어요.'}>
            {'진행 중이거나 확인이 필요한 작업이 생기면 여기에 모여요.'}
          </EmptyState>
        )}

        {loading && !error && (
          <LoadingState presentation="inline" label={'이전 작업을 불러오는 중이에요…'} />
        )}

        {error && (
          <NoticeBanner
            tone="error"
            actions={
              <button
                type="button"
                className="secondary"
                onClick={() =>
                  void (activitiesQuery.isFetchNextPageError
                    ? activitiesQuery.fetchNextPage()
                    : activitiesQuery.refetch())
                }
              >
                {'다시 불러오기'}
              </button>
            }
          >
            {error}
          </NoticeBanner>
        )}
      </div>

      <footer className="activity-notifications-footer">
        <div className="activity-notifications-footer-left">
          {hasMore && !error && (
            <button
              type="button"
              className="secondary"
              disabled={loading}
              onClick={() => void activitiesQuery.fetchNextPage()}
            >
              {'이전 작업 더 보기'}
            </button>
          )}
        </div>
        <button
          type="button"
          className="secondary activity-notifications-records"
          onClick={onRecords}
        >
          <HistoryIcon size={16} aria-hidden="true" />
          {'전체 작업 기록'}
        </button>
      </footer>
    </Dialog>
  );
}
