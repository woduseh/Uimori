import { personalWorkspaceEndpoints } from '#contracts';
import { useQuery } from '@tanstack/react-query';
import { parseOwnJson } from './json.js';
import { formatNumber } from './format.js';

import { useEffect, useRef, useState } from 'react';
import type { ReaderActivity, ReaderNavigationItem } from '../core/types.js';
import type { ActivitySettingsTarget } from './activity-diagnostics.js';
import type { RequestActivity } from './useStory.js';
import { ActivityNotifications } from './ActivityNotifications.js';
import { ActivityBar } from './ActivityBar.js';
import {
  ELAPSED_LABEL_REFRESH_MS,
  activityActive as active,
  activitySuccess as success,
  activityAcknowledgementKey,
  canAcknowledge,
  elapsedLabel,
  translationResolved,
  type ActivityNoticeItem as Item,
} from './activity-notices.js';
import {
  readAcknowledgements,
  saveAcknowledgements,
  isAcknowledgementStorageKey,
  forgetConfirmedAcknowledgements,
} from './activity-acknowledgements.js';
import { api, callEndpoint } from './api.js';
import { queryKeys } from './lib/query-client.js';
import { activityReceiptEvent } from './useActivityFeed.js';
import './activity-status.css';
import { readOptionalJson, writeOptionalStorage } from './optional-storage.js';
import { storageKeys } from './storage-keys.js';

type Notice = { item: Item; expiresAt: number | null };

function reconcileHistory(history: ReaderActivity[], current: ReaderActivity[]) {
  const live = new Map(current.map((item) => [item.id, item]));
  const next = history.flatMap((item) => {
    const updated = live.get(item.id);
    return updated ? [updated] : active(item.status) ? [] : [item];
  });
  return JSON.stringify(next) === JSON.stringify(history) ? history : next;
}
const names: Record<string, string> = {
  main: '장면을 쓰는 중',
  translation: '번역하는 중',
  image: '이미지 배치하는 중',
  illustration: '삽화 만드는 중',
};
const doneNames: Record<string, string> = {
  main: '본문',
  translation: '번역',
  image: '이미지',
  status: '이전 보조 작업',
  illustration: '삽화',
  request: '요청',
};
export function activityStatusLabel(item: Pick<Item, 'kind' | 'status'>) {
  const name = doneNames[item.kind] ?? '작업';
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
              ? (names[item.kind] ?? '작업 중')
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
  chatTitle,
  navigation = [],
  activities,
  request,
  connected,
  onDetails,
  onInspectRun,
  onJumpToScene,
  onOpenSettings,
  onRefresh,
  recoveryRequestId,
  recoveryBusy = false,
  recoveryError = null,
  onRecoverRequest,
  scope,
  seenRunIds = [],
}: {
  chatId: string;
  chatTitle?: string;
  navigation?: ReaderNavigationItem[];
  activities: ReaderActivity[];
  request?: RequestActivity;
  connected: boolean;
  onDetails: () => void;
  onInspectRun?: (runId: string) => void;
  onJumpToScene?: (sourceId: string, representation?: 'original' | 'translation') => void;
  onOpenSettings?: (target: ActivitySettingsTarget) => void;
  onRefresh?: () => Promise<void>;
  recoveryRequestId?: string;
  recoveryBusy?: boolean;
  recoveryError?: string | null;
  onRecoverRequest: (requestId: string) => void;
  scope: string;
  seenRunIds?: string[];
}) {
  const [now, setNow] = useState(Date.now);
  const [hidden, setHidden] = useState<string[]>(() => {
    const stored = readOptionalJson('session', storageKeys.activityHidden(scope), null);
    return Array.isArray(stored) ? stored.filter((key) => typeof key === 'string') : [];
  });
  const [notices, setNotices] = useState<Notice[]>([]);
  const [notificationsOpen, setNotificationsOpen] = useState(false);
  const [history, setHistory] = useState<ReaderActivity[]>([]);
  const [acknowledged, setAcknowledged] = useState<string[]>(() => readAcknowledgements(chatId));
  const [persistenceError, setPersistenceError] = useState(false);
  const ackQuery = useQuery<{ keys: string[] }>({
    queryKey: queryKeys.activityAcknowledgements(chatId),
    queryFn: ({ signal }) =>
      api<{ keys: string[] }>(
        `/chats/${encodeURIComponent(chatId)}/activity-acknowledgements`,
        undefined,
        'GET',
        signal
      ),
    enabled: Boolean(chatId),
  });
  useEffect(() => {
    if (!ackQuery.data) return;
    let alive = true;
    const { keys } = ackQuery.data;
    const local = readAcknowledgements(chatId);
    setAcknowledged((old) => [...new Set([...old, ...keys])]);
    forgetConfirmedAcknowledgements(chatId, keys);
    const missing = local.filter((key) => !keys.includes(key));
    if (missing.length) {
      void (async () => {
        for (let i = 0; i < missing.length && alive; i += 100) {
          await callEndpoint(personalWorkspaceEndpoints.acknowledgeChatActivity, {
            chatId,
            keys: missing.slice(i, i + 100),
          });
        }
      })().catch(() => {});
    }
    return () => {
      alive = false;
    };
  }, [chatId, ackQuery.data]);
  useEffect(() => {
    setPersistenceError(false);
    const sync = (event: StorageEvent) => {
      if (!isAcknowledgementStorageKey(chatId, event.key)) return;
      const saved = readAcknowledgements(chatId);
      setAcknowledged((old) => [...new Set([...old, ...saved])]);
    };
    const receipt = (event: Event) => {
      const detail = (event as CustomEvent<{ chatId: string; keys: string[] }>).detail;
      if (detail?.chatId === chatId)
        setAcknowledged((old) => [...new Set([...old, ...detail.keys])]);
    };
    window.addEventListener(activityReceiptEvent, receipt);
    window.addEventListener('storage', sync);
    return () => {
      window.removeEventListener('storage', sync);
      window.removeEventListener(activityReceiptEvent, receipt);
    };
  }, [chatId]);
  const observed = useRef<Map<string, string> | null>(null);
  useEffect(() => {
    setHistory((old) => reconcileHistory(old, activities));
  }, [activities]);
  const merged = new Map(reconcileHistory(history, activities).map((item) => [item.id, item]));
  for (const item of activities) {
    const previous = merged.get(item.id);
    if (!previous || item.generation > previous.generation || item.updatedAt >= previous.updatedAt)
      merged.set(item.id, item);
  }
  const items: Item[] = [...merged.values()]
    .filter((item) => item.kind !== 'status')
    .map((item) => ({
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
    if (keys.length) {
      const saved = saveAcknowledgements(chatId, keys);
      if (!saved) setPersistenceError(true);
      setAcknowledged((old) => [...new Set([...old, ...keys])]);
    }
  }, [resolvedKeys, chatId]);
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
    writeOptionalStorage(
      'session',
      storageKeys.activityHidden(scope),
      JSON.stringify(hidden.slice(-200))
    );
  }, [hidden, scope]);
  const candidates = [...running, ...visibleNotices.map((notice) => notice.item)];
  const expanded = candidates.filter((item) => !hidden.includes(item.key));
  const item =
    expanded.find((item) => active(item.status) && ['main', 'request'].includes(item.kind)) ??
    expanded.find((item) => active(item.status)) ??
    expanded.toSorted((a, b) => b.startedAt.localeCompare(a.startedAt))[0];
  const connectionIssue = !connected && running.length > 0;
  if (!candidates.length && !notificationsOpen) return null;
  const hasIssue =
    connectionIssue ||
    (item
      ? !active(item.status) && !success(item.status)
      : candidates.some((item) => !active(item.status) && !success(item.status)));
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
    setHidden((old) => [...new Set([...old, ...candidates.map((item) => item.key)])]);
  }
  function expand() {
    setHidden((old) => old.filter((key) => !candidates.some((item) => item.key === key)));
  }
  function acknowledge(displayed: Item[]) {
    const keys = displayed
      .filter((candidate) => {
        const current = items.find(
          (item) => item.acknowledgementKey === candidate.acknowledgementKey
        );
        return current && canAcknowledge(current);
      })
      .map((item) => item.acknowledgementKey);
    const saved = saveAcknowledgements(chatId, [...acknowledged, ...keys]);
    if (keys.length)
      void callEndpoint(personalWorkspaceEndpoints.acknowledgeChatActivity, { chatId, keys })
        .then(() =>
          window.dispatchEvent(new CustomEvent(activityReceiptEvent, { detail: { chatId, keys } }))
        )
        .catch(() => setPersistenceError(true));
    setPersistenceError(!saved);
    setAcknowledged((old) => [...new Set([...old, ...keys])]);
  }
  const issueSelected = !!item && !active(item.status) && !success(item.status);
  return (
    <>
      {!!candidates.length && (
        <ActivityBar
          tone={tone}
          issue={hasIssue}
          label={label}
          elapsed={elapsed}
          extra={item && candidates.length > 1 ? candidates.length - 1 : 0}
          expanded={issueSelected ? notificationsOpen : !!item}
          collapsed={!item}
          toggleLabel={
            issueSelected ? '작업 알림 보기' : item ? '작업 상태 숨기기' : '작업 상태 펼치기'
          }
          toggleTitle={
            issueSelected
              ? '확인할 작업 알림을 열어요.'
              : item
                ? '상태 표시만 숨겨요. 작업은 계속 진행돼요.'
                : '작업 상태 펼치기'
          }
          onToggle={issueSelected ? () => setNotificationsOpen(true) : item ? hide : expand}
          onDetails={() => setNotificationsOpen(true)}
          testId="activity-status"
        />
      )}
      <ActivityNotifications
        open={notificationsOpen}
        chatId={chatId}
        chatTitle={chatTitle}
        navigation={navigation}
        items={[...running, ...unresolvedNotices.map((notice) => notice.item)]}
        acknowledged={acknowledged}
        persistenceError={persistenceError}
        recoveryRequestId={recoveryRequestId}
        recoveryBusy={recoveryBusy}
        recoveryError={recoveryError}
        onRecoverRequest={onRecoverRequest}
        onLater={(notice) => {
          if (notice.kind !== 'request' || notice.status !== 'uncertain') return;
          setHidden((old) => [...new Set([...old, notice.key])]);
          setNotificationsOpen(false);
        }}
        onAcknowledge={acknowledge}
        onHistory={(page) =>
          setHistory((old) => {
            const next = new Map(old.map((item) => [item.id, item]));
            for (const item of page) next.set(item.id, item);
            return reconcileHistory([...next.values()], activities);
          })
        }
        onClose={() => setNotificationsOpen(false)}
        onRecords={() => {
          setNotificationsOpen(false);
          onDetails();
        }}
        onInspectRun={
          onInspectRun
            ? (runId) => {
                setNotificationsOpen(false);
                onInspectRun(runId);
              }
            : undefined
        }
        onJumpToScene={
          onJumpToScene
            ? (sourceId, representation) => {
                setNotificationsOpen(false);
                onJumpToScene(sourceId, representation);
              }
            : undefined
        }
        onOpenSettings={
          onOpenSettings
            ? (target) => {
                setNotificationsOpen(false);
                onOpenSettings(target);
              }
            : undefined
        }
        onRefresh={onRefresh}
      />
    </>
  );
}

export function ActivityDetails({ activities }: { activities: ReaderActivity[] }) {
  const [now, setNow] = useState(Date.now);
  const running = activities.filter((item) => item.kind !== 'status' && active(item.status));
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
