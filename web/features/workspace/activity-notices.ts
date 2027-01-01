import { activityAcknowledgementKey as formatActivityAcknowledgementKey } from '../../../core/activity-feed.js';
import type {
  ReaderActivity,
  ReaderActivitySummary,
  ReaderNavigationItem,
} from '../../../core/types.js';
import { formatNumber } from '../../lib/format.js';
import { readOptionalJson, writeOptionalStorage } from '../../lib/optional-storage.js';
import { storageKeys } from '../../lib/storage-keys.js';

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
export const ACTIVITY_HIDDEN_EVENT = 'uimori-activity-hidden';

export function readHiddenActivityKeys(scope: string): string[] {
  const stored = readOptionalJson('session', storageKeys.activityHidden(scope), null);
  return Array.isArray(stored) ? stored.filter((key) => typeof key === 'string') : [];
}

export function writeHiddenActivityKeys(scope: string, keys: readonly string[]): void {
  writeOptionalStorage(
    'session',
    storageKeys.activityHidden(scope),
    JSON.stringify(keys.slice(-200))
  );
}

export function hideActivityKeys(scope: string, keys: readonly string[]): void {
  if (!scope || !keys.length) return;
  const current = readHiddenActivityKeys(scope);
  const next = [...new Set([...current, ...keys])];
  writeHiddenActivityKeys(scope, next);
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent(ACTIVITY_HIDDEN_EVENT, { detail: { scope } }));
  }
}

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

export function activityAcknowledgementKey(
  item: Pick<ReaderActivity, 'kind' | 'id' | 'generation'>
) {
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
