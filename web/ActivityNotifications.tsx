import { formatDate } from './format.js';

import { LoadingState } from './LoadingState.js';
import { NoticeBanner } from './NoticeBanner.js';
import { useEffect, useRef, useState } from 'react';
import type { ReaderActivity } from '../core/types.js';
import { Dialog } from './Dialog.js';
import { ApiError, api, labels } from './api.js';
import { auxiliaryErrorDiagnostic } from './auxiliary-error.js';
import { canAcknowledge, type ActivityNoticeItem } from './activity-notices.js';

type ActivityPage = { items: ReaderActivity[]; nextCursor: string | null };

export function ActivityNotifications({
  open,
  chatId,
  items,
  acknowledged,
  persistenceError,
  recoveryRequestId,
  recoveryBusy,
  recoveryError,
  onRecoverRequest,
  onLater,
  label,
  onAcknowledge,
  onHistory,
  onClose,
  onRecords,
}: {
  open: boolean;
  chatId: string;
  items: ActivityNoticeItem[];
  acknowledged: string[];
  persistenceError: boolean;
  recoveryRequestId?: string;
  recoveryBusy: boolean;
  recoveryError: string | null;
  onRecoverRequest: (requestId: string) => void;
  onLater: (item: ActivityNoticeItem) => void;
  label: (item: ActivityNoticeItem) => string;
  onAcknowledge: (items: ActivityNoticeItem[]) => void;
  onHistory: (items: ReaderActivity[]) => void;
  onClose: () => void;
  onRecords: () => void;
}) {
  const [cursor, setCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [inspected, setInspected] = useState<string | null>(null);
  const sequence = useRef(0);
  const history = useRef(onHistory);
  history.current = onHistory;
  async function load(before?: string) {
    const version = ++sequence.current;
    setLoading(true);
    setError(null);
    try {
      const page = await api<ActivityPage>(
        `/chats/${encodeURIComponent(chatId)}/activities?limit=100${before ? `&before=${encodeURIComponent(before)}` : ''}`
      );
      if (version !== sequence.current) return;
      history.current(page.items);
      setCursor(page.nextCursor);
    } catch {
      if (version === sequence.current) setError('이전 작업을 불러오지 못했어요.');
    } finally {
      if (version === sequence.current) setLoading(false);
    }
  }
  // biome-ignore lint/correctness/useExhaustiveDependencies: load is scoped by chatId and guarded by sequence.
  useEffect(() => {
    if (open) {
      setCursor(null);
      setInspected(null);
      void load();
    }
    return () => {
      sequence.current++;
    };
  }, [open, chatId]);
  const visible = items.filter(
    (item) =>
      !acknowledged.includes(item.acknowledgementKey) || inspected === item.acknowledgementKey
  );
  const confirmable = visible.filter(
    (item) => canAcknowledge(item) && !acknowledged.includes(item.acknowledgementKey)
  );
  return (
    <Dialog open={open} title={'작업 알림'} onClose={onClose} className="activity-notifications">
      <div className="activity-notification-toolbar">
        <button
          type="button"
          className="secondary"
          disabled={!confirmable.length}
          onClick={() => {
            onAcknowledge(confirmable);
            setInspected(null);
          }}
        >
          {'모두 확인'}
        </button>
      </div>
      {persistenceError && (
        <NoticeBanner tone="error">
          {'확인 기록을 저장하지 못했어요. 앱을 다시 열면 알림이 나타날 수 있어요.'}
        </NoticeBanner>
      )}
      <ul className="activity-notification-items">
        {visible.map((item) => {
          const confirmed = acknowledged.includes(item.acknowledgementKey);
          const recoverable =
            item.kind === 'request' &&
            item.status === 'uncertain' &&
            item.runId === recoveryRequestId;
          return (
            <li
              key={item.acknowledgementKey}
              data-testid="activity-notice"
              data-activity-id={item.runId}
            >
              <div className="activity-notification-heading">
                <div>
                  <strong>{label(item)}</strong>
                  <small className="ui-meta-row">
                    <time dateTime={item.startedAt}>
                      {formatDate(new Date(item.startedAt), {
                        dateStyle: 'medium',
                        timeStyle: 'medium',
                      })}
                    </time>
                    {item.kind === 'request' && <span>{'장면 생성'}</span>}
                  </small>
                </div>
                <div className="activity-notification-actions">
                  {item.kind !== 'request' && (
                    <button
                      type="button"
                      className="secondary"
                      aria-expanded={inspected === item.acknowledgementKey}
                      onClick={() =>
                        setInspected(
                          inspected === item.acknowledgementKey ? null : item.acknowledgementKey
                        )
                      }
                    >
                      {'상세'}
                    </button>
                  )}
                  {item.kind === 'request' && item.status === 'uncertain' ? (
                    <>
                      <button type="button" className="secondary" onClick={() => onLater(item)}>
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
                    canAcknowledge(item) && (
                      <button
                        type="button"
                        className="secondary"
                        disabled={confirmed}
                        onClick={() => {
                          onAcknowledge([item]);
                          if (inspected === item.acknowledgementKey) setInspected(null);
                        }}
                      >
                        {confirmed ? '확인됨' : '확인'}
                      </button>
                    )
                  )}
                </div>
              </div>
              {item.kind === 'request' && item.status === 'uncertain' ? (
                <small>
                  {recoverable
                    ? '접수 여부를 확인하지 못했어요. 다시 확인하면 접수되지 않은 요청이 실행될 수 있어요.'
                    : '이 탭에 복구 가능한 요청 정보가 없어요.'}
                </small>
              ) : item.executionUncertain && canAcknowledge(item) ? (
                <small>{'실행 결과를 확인하지 못했어요.'}</small>
              ) : null}
              {recoverable && recoveryError && (
                <NoticeBanner tone="error">{recoveryError}</NoticeBanner>
              )}
              {inspected === item.acknowledgementKey && (
                <NotificationDetail
                  key={item.acknowledgementKey}
                  item={item}
                  onRead={() => onAcknowledge([item])}
                />
              )}
            </li>
          );
        })}
      </ul>
      {!visible.length && !loading && !error && <p role="status">{'확인할 알림이 없어요.'}</p>}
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
              onClick={() => void load(cursor ?? undefined)}
            >
              {'다시 불러오기'}
            </button>
          }
        >
          {error}
        </NoticeBanner>
      )}
      {cursor && !error && (
        <button
          type="button"
          className="secondary"
          disabled={loading}
          onClick={() => void load(cursor)}
        >
          {'이전 작업 더 보기'}
        </button>
      )}
      <button type="button" className="secondary" onClick={onRecords}>
        {'전체 작업 기록'}
      </button>
    </Dialog>
  );
}

function NotificationDetail({ item, onRead }: { item: ActivityNoticeItem; onRead: () => void }) {
  const [result, setResult] = useState<{ status: string; error?: string | null } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const read = useRef(onRead);
  read.current = onRead;
  const { kind, runId, generation } = item;
  useEffect(() => {
    let current = true;
    const collection =
      kind === 'main' ? 'runs' : kind === 'illustration' ? 'illustrations' : 'jobs';
    const path = `/${collection}/${encodeURIComponent(runId)}`;
    void api<{ status: string; error?: string | null; attempt?: number; generation?: number }>(path)
      .then((value) => {
        if (!current) return;
        const actualGeneration = value.generation ?? value.attempt;
        if (
          generation !== undefined &&
          actualGeneration !== undefined &&
          generation !== actualGeneration
        ) {
          setError('새 실행으로 바뀌어 알림 상세를 불러올 수 없어요.');
          return;
        }
        setResult(value);
        read.current();
      })
      .catch((cause) => {
        if (current)
          setError(
            `상세를 불러오지 못했어요${cause instanceof ApiError ? ` (${cause.status})` : ''}.`
          );
      });
    return () => {
      current = false;
    };
  }, [kind, runId, generation]);
  if (error || !result)
    return (
      <LoadingState
        presentation="inline"
        loading={!error}
        error={error}
        label={'상세를 불러오는 중이에요…'}
      />
    );
  const diagnostic = result.error ? auxiliaryErrorDiagnostic(result.error) : null;
  return (
    <div className="activity-notification-detail">
      <p>{`상태: ${labels[result.status] ?? '확인 필요'}`}</p>
      {diagnostic && (
        <>
          <p>{diagnostic.summary}</p>
          <p>{diagnostic.action}</p>
          {diagnostic.code && <small>{`오류 코드: ${diagnostic.code}`}</small>}
        </>
      )}
    </div>
  );
}
