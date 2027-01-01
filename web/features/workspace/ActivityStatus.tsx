import { useEffect, useRef, useState } from 'react';
import type { ReaderActivity } from '../../../core/types.js';
import { formatNumber } from '../../lib/format.js';
import { parseOwnJson } from '../../lib/json.js';
import '../../ui/activity-status.css';
import { asyncExecutionLabel } from '../providers/pricing-display.js';
import type { TaskHistoryFilter } from '../story/TaskHistory.js';
import type { RequestActivity } from '../story/useStory.js';
import { ActivityBar } from './ActivityBar.js';
import {
  ACTIVITY_HIDDEN_EVENT,
  ELAPSED_LABEL_REFRESH_MS,
  activityAcknowledgementKey,
  activityActive as active,
  activitySuccess as success,
  elapsedLabel,
  readHiddenActivityKeys,
  translationResolved,
  writeHiddenActivityKeys,
  type ActivityNoticeItem as Item,
} from './activity-notices.js';
import { useChatAcknowledgements } from './useChatAcknowledgements.js';
import type { FocusedTaskTarget, TaskPanelOpenOptions } from './workspace-nav-reducer.js';

type Notice = { item: Item; expiresAt: number | null };

const names: Record<string, string> = {
  main: '장면을 쓰는 중',
  translation: '번역하는 중',
  illustration: '삽화 만드는 중',
};
const doneNames: Record<string, string> = {
  main: '본문',
  translation: '번역',
  illustration: '삽화',
  request: '요청',
};
export function activityStatusLabel(
  item: Pick<Item, 'kind' | 'status'> & { summary?: ReaderActivity['summary'] }
) {
  const name = doneNames[item.kind] ?? '작업';
  const runningLabel =
    item.summary?.executionMode === 'batch'
      ? item.kind === 'main'
        ? `${asyncExecutionLabel(item.summary.executionProtocol)} 처리 중`
        : item.kind === 'translation'
          ? `번역 ${asyncExecutionLabel(item.summary.executionProtocol)} 처리 중`
          : (names[item.kind] ?? '작업 중')
      : (names[item.kind] ?? '작업 중');
  const status =
    item.status === 'sending'
      ? '요청을 보내는 중'
      : item.status === 'accepted'
        ? '요청 접수됨, 상태 확인 중'
        : item.status === 'uncertain'
          ? '요청 접수 여부 확인 필요'
          : item.status === 'queued'
            ? `${name} 대기 중`
            : item.status === 'running'
              ? runningLabel
              : item.status === 'completed'
                ? `${name} 완료`
                : item.status === 'cancelled'
                  ? `${name} 취소됨`
                  : item.status === 'refused'
                    ? `${name} 생성 거절`
                    : item.status === 'interrupted'
                      ? `${name} 중단, 확인 필요`
                      : item.status === 'partial'
                        ? `${name} 부분 결과, 확인 필요`
                        : item.status === 'stale'
                          ? `${name} 자료 변경, 확인 필요`
                          : `${name} 실패`;
  return status;
}

export function ActivityStatus({
  chatId,
  activities,
  request,
  connected,
  tasksOpen = false,
  onOpenTasks,
  scope,
  seenRunIds = [],
}: {
  chatId: string;
  activities: ReaderActivity[];
  request?: RequestActivity;
  connected: boolean;
  tasksOpen?: boolean;
  onOpenTasks: (options?: TaskPanelOpenOptions) => void;
  scope: string;
  seenRunIds?: string[];
}) {
  const [now, setNow] = useState(Date.now);
  const [hidden, setHidden] = useState<string[]>(() => readHiddenActivityKeys(scope));
  const [notices, setNotices] = useState<Notice[]>([]);
  const { acknowledged, acknowledge } = useChatAcknowledgements(chatId);
  const observed = useRef<Map<string, string> | null>(null);

  useEffect(() => {
    const sync = (event: Event) => {
      const targetScope = (event as CustomEvent<{ scope?: string }>).detail?.scope;
      if (targetScope && targetScope !== scope) return;
      setHidden(readHiddenActivityKeys(scope));
    };
    window.addEventListener(ACTIVITY_HIDDEN_EVENT, sync);
    return () => window.removeEventListener(ACTIVITY_HIDDEN_EVENT, sync);
  }, [scope]);

  const items: Item[] = activities.map((item) => ({
    key: request?.runId === item.id ? request.id : `${item.id}:${item.startedAt}`,
    acknowledgementKey: activityAcknowledgementKey(item),
    status: item.status,
    startedAt: request?.runId === item.id ? request.startedAt : item.startedAt,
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
  if (request && !activities.some((item) => item.id === request.runId))
    items.unshift({
      key: request.id,
      acknowledgementKey: `request:${request.id}`,
      status: request.status,
      startedAt: request.startedAt,
      finishedAt: null,
      kind: 'request',
      runId: request.runId ?? request.id,
    });
  const serialized = JSON.stringify(items);
  const resolved = items.filter((item) => translationResolved(item, items));
  const resolvedKeys = JSON.stringify(resolved.map((item) => item.acknowledgementKey));
  useEffect(() => {
    const keys = parseOwnJson(resolvedKeys) as string[];
    if (keys.length) acknowledge(keys);
  }, [resolvedKeys, acknowledge]);
  const latestMainStart = items
    .filter((item) => ['main', 'request'].includes(item.kind))
    .reduce((latest, item) => Math.max(latest, Date.parse(item.startedAt) || 0), 0);
  useEffect(() => {
    const snapshot = parseOwnJson(serialized) as Item[];
    const previous = observed.current;
    const time = Date.now();
    setNotices((old) => {
      const next = old.filter((notice) =>
        snapshot.some(
          (item) =>
            item.acknowledgementKey === notice.item.acknowledgementKey &&
            item.status === notice.item.status &&
            !active(item.status)
        )
      );
      for (const item of snapshot) {
        if (active(item.status)) continue;
        const newlyFinished = active(previous?.get(item.key) ?? '');
        if (
          !next.some((notice) => notice.item.acknowledgementKey === item.acknowledgementKey) &&
          (!success(item.status) || newlyFinished)
        ) {
          next.push({
            item: { ...item, finishedAt: item.finishedAt ?? new Date(time).toISOString() },
            expiresAt: success(item.status) ? time + 4000 : null,
          });
        }
      }
      return next.map((notice) => ({
        ...notice,
        item:
          snapshot.find((item) => item.acknowledgementKey === notice.item.acknowledgementKey) ??
          notice.item,
      }));
    });
    observed.current = new Map(snapshot.map((item) => [item.key, item.status]));
    setNow(time);
  }, [serialized]);
  const running = items.filter((item) => active(item.status));
  const retried = (notice: Notice) =>
    items.some(
      (item) =>
        item.runId === notice.item.runId &&
        item.generation !== undefined &&
        notice.item.generation !== undefined &&
        item.generation > notice.item.generation
    );
  const unresolvedNotices = notices.filter(
    (notice) =>
      (notice.expiresAt === null || notice.expiresAt > now) &&
      !resolved.some((item) => item.acknowledgementKey === notice.item.acknowledgementKey) &&
      !retried(notice)
  );
  const visibleNotices = unresolvedNotices.filter(
    (notice) =>
      (notice.item.status === 'uncertain' ||
        (Date.parse(notice.item.startedAt) || 0) >= latestMainStart) &&
      !acknowledged.includes(notice.item.acknowledgementKey) &&
      !(
        notice.item.kind === 'request' &&
        notice.item.status === 'uncertain' &&
        hidden.includes(notice.item.key)
      ) &&
      !(success(notice.item.status) && hidden.includes(notice.item.key)) &&
      !(
        notice.item.kind === 'main' &&
        !active(notice.item.status) &&
        seenRunIds.includes(notice.item.runId)
      )
  );
  const ticking = running.length > 0 || visibleNotices.some((notice) => notice.expiresAt !== null);
  useEffect(() => {
    if (!ticking) return;
    const timer = setInterval(() => setNow(Date.now()), ELAPSED_LABEL_REFRESH_MS);
    return () => clearInterval(timer);
  }, [ticking]);
  useEffect(() => {
    writeHiddenActivityKeys(scope, hidden);
  }, [hidden, scope]);
  const candidates = [...running, ...visibleNotices.map((notice) => notice.item)];
  const expanded = candidates.filter((item) => !hidden.includes(item.key));
  const item =
    expanded.find((item) => active(item.status) && ['main', 'request'].includes(item.kind)) ??
    expanded.find((item) => active(item.status)) ??
    expanded.toSorted((a, b) => b.startedAt.localeCompare(a.startedAt))[0];
  const connectionIssue = !connected && running.length > 0;
  if (!candidates.length) return null;
  const hasTaskIssue = item
    ? !active(item.status) && !success(item.status)
    : candidates.some((candidate) => !active(candidate.status) && !success(candidate.status));
  const hasIssue = connectionIssue || hasTaskIssue;
  const tone = connectionIssue
    ? 'uncertain'
    : hasIssue
      ? 'issue'
      : running.length
        ? 'running'
        : item?.status === 'cancelled'
          ? 'cancelled'
          : 'done';
  const label = connectionIssue
    ? '연결 확인 중, 진행 여부 미확인'
    : item
      ? activityStatusLabel(item)
      : hasIssue
        ? '확인 필요'
        : `작업 ${formatNumber(running.length)}`;
  const measured =
    item && !connectionIssue
      ? elapsedLabel(item.startedAt, active(item.status) ? now : Date.parse(item.finishedAt ?? ''))
      : '';
  const elapsed =
    item &&
    !active(item.status) &&
    Date.parse(item.finishedAt ?? '') - Date.parse(item.startedAt) < 1000
      ? ''
      : measured;
  function hide() {
    setHidden((old) => [...new Set([...old, ...candidates.map((candidate) => candidate.key)])]);
  }
  function expand() {
    setHidden((old) => old.filter((key) => !candidates.some((candidate) => candidate.key === key)));
  }
  const issueSelected = !!item && !active(item.status) && !success(item.status);
  const openCurrentTasks = () => {
    const target = item ?? candidates[0];
    const filter: TaskHistoryFilter = connectionIssue
      ? 'running'
      : issueSelected || hasTaskIssue
        ? 'issue'
        : running.length > 0
          ? 'running'
          : 'all';
    const focusTask: FocusedTaskTarget | undefined = target
      ? {
          kind: target.kind,
          id: target.runId,
          acknowledgementKey: target.acknowledgementKey,
        }
      : undefined;
    onOpenTasks({ filter, focusTask });
  };
  return (
    <ActivityBar
      tone={tone}
      issue={hasIssue}
      label={label}
      elapsed={elapsed}
      extra={item && candidates.length > 1 ? candidates.length - 1 : 0}
      expanded={issueSelected ? tasksOpen : !!item}
      collapsed={!item}
      toggleLabel={
        issueSelected ? '확인할 작업 현황 열기' : item ? '작업 상태 숨기기' : '작업 상태 펼치기'
      }
      toggleTitle={
        issueSelected
          ? '확인이 필요한 작업을 작업 현황에서 열어요.'
          : item
            ? '상태 표시만 숨겨요. 작업은 계속 진행돼요.'
            : '작업 상태 펼치기'
      }
      onToggle={issueSelected ? openCurrentTasks : item ? hide : expand}
      onDetails={openCurrentTasks}
      testId="activity-status"
    />
  );
}

export function ActivityDetails({ activities }: { activities: ReaderActivity[] }) {
  const [now, setNow] = useState(Date.now);
  const running = activities.filter((item) => active(item.status));
  useEffect(() => {
    if (!running.length) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [running.length]);
  if (!running.length) return null;
  return (
    <section className="activity-list" aria-label={'진행 중인 모든 작업'}>
      <h3>{`진행 중인 작업 ${formatNumber(running.length)}개`}</h3>
      <ul>
        {running.map((item) => (
          <li key={item.id}>
            <span>{activityStatusLabel(item)}</span>
            <span className="activity-elapsed">{elapsedLabel(item.startedAt, now)}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}
