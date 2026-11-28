import { formatDate } from './format.js';
const _ko_recent: Record<string, string> = {
  today: '오늘',
  yesterday: '어제',
  week: '지난 7일',
  month: '지난 30일',
  unknown: '날짜 없음',
  copyChat: '채팅 복사',
  copyingChat: '복사 중',
  pinChat: '상단 고정',
  unpinChat: '고정 해제',
  pinned: '고정됨',
  pinFailed: '채팅 고정을 바꾸지 못했어요.',
  copyFailed: '채팅 복사 여부를 확인하지 못했어요.',
};

export type RecentDateGroup<T> = { key: string; date?: Date; items: T[] };
const day = 86_400_000;
const calendarDay = (date: Date) =>
  Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / day;

export function groupRecentDates<T>(
  items: T[],
  timestamp: (item: T) => string | undefined,
  now = new Date()
): RecentDateGroup<T>[] {
  const groups: RecentDateGroup<T>[] = [];
  for (const item of items) {
    const value = timestamp(item);
    const date = value ? new Date(value) : undefined;
    const valid = date && Number.isFinite(date.getTime());
    const age = valid ? calendarDay(now) - calendarDay(date) : NaN;
    const key = !valid
      ? 'unknown'
      : age === 0
        ? 'today'
        : age === 1
          ? 'yesterday'
          : age > 1 && age < 7
            ? 'week'
            : age >= 7 && age < 30
              ? 'month'
              : age < 0
                ? `date:${calendarDay(date)}`
                : `month:${date.getFullYear()}-${date.getMonth()}`;
    let group = groups.at(-1);
    if (!group || group.key !== key) {
      group = { key, ...(valid ? { date } : {}), items: [] };
      groups.push(group);
    }
    group.items.push(item);
  }
  return groups;
}

export function recentDateGroupLabel(group: Pick<RecentDateGroup<unknown>, 'key' | 'date'>) {
  if (group.key.startsWith('month:'))
    return formatDate(group.date!, { year: 'numeric', month: 'long' });
  if (group.key.startsWith('date:'))
    return formatDate(group.date!, { year: 'numeric', month: 'long', day: 'numeric' });
  return _ko_recent[group.key] ?? group.key;
}
