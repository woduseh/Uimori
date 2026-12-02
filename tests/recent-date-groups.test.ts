import { describe, expect, test } from 'vitest';
import {
  groupRecentDates,
  isWithinRecentDays,
  partitionRecentItems,
  recentDateGroupLabel,
  sliceRecentWindow,
} from '../web/lib/recent-date-groups.js';

function localIso(year: number, month: number, day: number, hour = 12, minute = 0) {
  return new Date(year, month - 1, day, hour, minute, 0, 0).toISOString();
}

describe('recent-date-groups 7-day window and pagination', () => {
  const now = new Date(2026, 10, 30, 15, 0, 0, 0);

  test('classifies calendar-day boundaries consistently with groupRecentDates', () => {
    const items = [
      { id: 'future', at: localIso(2026, 12, 1, 9) },
      { id: 'today', at: localIso(2026, 11, 30, 8) },
      { id: 'yesterday', at: localIso(2026, 11, 29, 23) },
      { id: 'day-2', at: localIso(2026, 11, 28, 12) },
      { id: 'day-6', at: localIso(2026, 11, 24, 0) },
      { id: 'day-7', at: localIso(2026, 11, 23, 23, 59) },
      { id: 'day-29', at: localIso(2026, 11, 1, 12) },
      { id: 'day-30', at: localIso(2026, 10, 31, 12) },
      { id: 'invalid', at: 'not-a-date' },
      { id: 'missing', at: undefined },
    ];

    const { recent, older } = partitionRecentItems(items, (item) => item.at, 7, now);
    expect(recent.map((item) => item.id)).toEqual([
      'future',
      'today',
      'yesterday',
      'day-2',
      'day-6',
    ]);
    expect(older.map((item) => item.id)).toEqual([
      'day-7',
      'day-29',
      'day-30',
      'invalid',
      'missing',
    ]);

    expect(isWithinRecentDays(localIso(2026, 11, 24, 0, 1), 7, now)).toBe(true);
    expect(isWithinRecentDays(localIso(2026, 11, 23, 23, 59), 7, now)).toBe(false);
    expect(isWithinRecentDays(undefined, 7, now)).toBe(false);

    const groups = groupRecentDates(items, (item) => item.at, now);
    expect(groups.map((group) => [group.key, recentDateGroupLabel(group)])).toEqual([
      [expect.stringMatching(/^date:/), expect.any(String)],
      ['today', '오늘'],
      ['yesterday', '어제'],
      ['week', '최근 일주일'],
      ['month', '지난 30일'],
      ['month:2026-9', expect.any(String)],
      ['unknown', '날짜 없음'],
    ]);
    expect(groups.find((group) => group.key === 'week')?.items.map((item) => item.id)).toEqual([
      'day-2',
      'day-6',
    ]);
  });

  test('expands within 7-day window first before exposing older chats 20 at a time', () => {
    const recent = Array.from({ length: 12 }, (_, i) => `r-${i + 1}`);
    const older = Array.from({ length: 45 }, (_, i) => `o-${i + 1}`);

    const initial = sliceRecentWindow(recent, older, 5, 0);
    expect(initial.items).toEqual(recent.slice(0, 5));
    expect(initial.remainingRecent).toBe(7);
    expect(initial.remainingOlder).toBe(0);

    const weekExpanded = sliceRecentWindow(recent, older, 12, 0);
    expect(weekExpanded.items).toEqual(recent);
    expect(weekExpanded.remainingRecent).toBe(0);
    expect(weekExpanded.remainingOlder).toBe(45);

    const olderPage1 = sliceRecentWindow(recent, older, 12, 20);
    expect(olderPage1.items).toEqual([...recent, ...older.slice(0, 20)]);
    expect(olderPage1.remainingRecent).toBe(0);
    expect(olderPage1.remainingOlder).toBe(25);

    const olderPage2 = sliceRecentWindow(recent, older, 12, 40);
    expect(olderPage2.items).toEqual([...recent, ...older.slice(0, 40)]);
    expect(olderPage2.remainingOlder).toBe(5);

    const olderAll = sliceRecentWindow(recent, older, 12, 60);
    expect(olderAll.items).toEqual([...recent, ...older]);
    expect(olderAll.remainingOlder).toBe(0);
  });

  test('exposes older chats immediately when 0 chats exist within 7 days', () => {
    const older = Array.from({ length: 25 }, (_, i) => `o-${i + 1}`);

    const empty = sliceRecentWindow([], [], 5, 0);
    expect(empty).toEqual({ items: [], remainingRecent: 0, remainingOlder: 0 });

    const zeroRecent = sliceRecentWindow([], older, 5, 0);
    expect(zeroRecent).toEqual({ items: [], remainingRecent: 0, remainingOlder: 25 });

    const loaded = sliceRecentWindow([], older, 5, 20);
    expect(loaded.items).toEqual(older.slice(0, 20));
    expect(loaded.remainingRecent).toBe(0);
    expect(loaded.remainingOlder).toBe(5);
  });

  test('preserves contiguous prefix invariant if recent items grow while viewing older chats', () => {
    const grownRecent = Array.from({ length: 9 }, (_, i) => `r-${i + 1}`);
    const older = ['o-1', 'o-2', 'o-3'];

    const view = sliceRecentWindow(grownRecent, older, 5, 20);
    expect(view.items).toEqual([...grownRecent, ...older]);
    expect(view.remainingRecent).toBe(0);
    expect(view.remainingOlder).toBe(0);

    const negativeLimits = sliceRecentWindow(grownRecent, older, -3, -1);
    expect(negativeLimits).toEqual({ items: [], remainingRecent: 9, remainingOlder: 0 });
  });
});
