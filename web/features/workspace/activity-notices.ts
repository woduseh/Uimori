import { activityAcknowledgementKey as formatActivityAcknowledgementKey } from '../../../core/activity-feed.js';
import type { ReaderActivity, ReaderActivitySummary } from '../../../core/types.js';

export type ActivityNoticeItem = {
  key: string;
  acknowledgementKey: string;
  status: string;
  startedAt: string;
  finishedAt: string | null;
  kind: ReaderActivity['kind'] | 'request';
  runId: string;
  sourceRevision?: string | null;
  sourceHash?: string | null;
  generation?: number;
  superseded?: boolean;
  executionUncertain?: boolean;
  error?: string | null;
  summary?: ReaderActivitySummary;
};

export const ELAPSED_LABEL_REFRESH_MS = 250;

export function elapsedLabel(start: string, end: number) {
  const timestamp = Date.parse(start);
  if (!Number.isFinite(timestamp) || !Number.isFinite(end)) return '';
  const seconds = Math.max(0, Math.floor((end - timestamp) / 1000));
  return seconds < 60 ? `${seconds}초` : `${Math.floor(seconds / 60)}분 ${seconds % 60}초`;
}

export const activityActive = (status: string) =>
  ['sending', 'accepted', 'queued', 'running'].includes(status);
export const activitySuccess = (status: string) => ['completed', 'cancelled'].includes(status);
export const canAcknowledge = (item: ActivityNoticeItem) =>
  !activityActive(item.status) && item.status !== 'uncertain';

export function activityAcknowledgementKey(item: ReaderActivity) {
  return formatActivityAcknowledgementKey(item);
}

export function translationResolved(item: ActivityNoticeItem, items: ActivityNoticeItem[]) {
  if (
    item.kind !== 'translation' ||
    item.executionUncertain ||
    !canAcknowledge(item) ||
    activitySuccess(item.status)
  )
    return false;
  if (item.superseded) return true;
  return (
    !!item.sourceRevision &&
    !!item.sourceHash &&
    items.some(
      (next) =>
        next.kind === 'translation' &&
        next.status === 'completed' &&
        !next.executionUncertain &&
        next.sourceRevision === item.sourceRevision &&
        next.sourceHash === item.sourceHash &&
        Date.parse(next.startedAt) > Date.parse(item.startedAt)
    )
  );
}
