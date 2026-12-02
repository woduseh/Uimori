import { useEffect, useState } from 'react';
import { elapsedLabel } from '../workspace/activity-notices.js';
import { readOptionalStorage } from '../../lib/optional-storage.js';
import { storageKeys } from '../../lib/storage-keys.js';
import type { StatusTone } from '../story/TurnStatus.js';
import type { HelperTaskView } from './useHelperConversation.js';

export const isHelperTaskActive = (task: HelperTaskView) =>
  task.status === 'queued' || task.status === 'running';

export const isHelperTaskAttention = (task: HelperTaskView) =>
  ['failed', 'interrupted'].includes(task.status);

export const helperTaskTone = (task: HelperTaskView): StatusTone =>
  isHelperTaskAttention(task) ? 'issue' : isHelperTaskActive(task) ? 'running' : 'done';

export const HELPER_STATUS_LABELS: Record<string, string> = {
  queued: '앞선 작업을 기다리고 있어요',
  running: '처리 중이에요',
  completed: '완료',
  failed: '실패',
  cancelled: '취소됨',
  interrupted: '중단됨',
};

export function helperTaskElapsed(task: HelperTaskView, now: number) {
  if (task.status === 'queued') return elapsedLabel(task.createdAt, now);
  if (!task.startedAt) return '';
  const measured = elapsedLabel(
    task.startedAt,
    isHelperTaskActive(task) ? now : Date.parse(task.updatedAt)
  );
  return !isHelperTaskActive(task) && Date.parse(task.updatedAt) - Date.parse(task.startedAt) < 1000
    ? ''
    : measured;
}

export function helperTaskActivityKey(task: HelperTaskView) {
  return storageKeys.helperTaskActivity(task.conversationId, task.id, !isHelperTaskActive(task));
}

export function isSavedHelperActivityOpen(task: HelperTaskView) {
  return readOptionalStorage('session', helperTaskActivityKey(task)) === 'open';
}

export function HelperTaskElapsed({
  task,
  visible,
  prefix = '',
}: {
  task: HelperTaskView;
  visible: boolean;
  prefix?: string;
}) {
  const [now, setNow] = useState(Date.now);
  const ticking = isHelperTaskActive(task);
  useEffect(() => {
    if (!visible || !ticking) return;
    let timer: ReturnType<typeof setInterval> | undefined;
    const update = () => {
      clearInterval(timer);
      if (document.hidden) return;
      setNow(Date.now());
      timer = setInterval(() => setNow(Date.now()), 1000);
    };
    update();
    document.addEventListener('visibilitychange', update);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', update);
    };
  }, [visible, ticking]);
  const elapsed = helperTaskElapsed(task, now);
  return elapsed ? <span className="activity-elapsed">{`${prefix}${elapsed}`}</span> : null;
}
