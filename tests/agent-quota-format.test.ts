import { describe, expect, test } from 'vitest';
import type { AgentCliToolUpdateStatus } from '#contracts';
import { cliStateNote, formatQuotaReset, quotaFillTone } from '../web/lib/agent-quota-format.js';

function toolStatus(overrides: Partial<AgentCliToolUpdateStatus> = {}): AgentCliToolUpdateStatus {
  return {
    enabled: true,
    canAutoUpdate: false,
    reason: null,
    source: 'system',
    currentVersion: '1.0.0',
    latestVersion: null,
    state: 'up-to-date',
    lastCheckedAt: null,
    lastUpdatedAt: null,
    error: null,
    ...overrides,
  };
}

describe('cliStateNote', () => {
  test('returns null when tool status is missing or has no notable state', () => {
    expect(cliStateNote(undefined)).toBeNull();
    expect(cliStateNote(toolStatus())).toBeNull();
  });

  test('formats updating state with and without latestVersion', () => {
    expect(cliStateNote(toolStatus({ state: 'updating', latestVersion: '2.1.0' }))).toBe(
      '2.1.0 설치 중…'
    );
    expect(cliStateNote(toolStatus({ state: 'updating', latestVersion: null }))).toBe(
      '업데이트 중…'
    );
  });

  test('formats terminal, reason, and managed source states in precedence order', () => {
    expect(cliStateNote(toolStatus({ state: 'updated', source: 'managed' }))).toBe('업데이트 완료');
    expect(cliStateNote(toolStatus({ state: 'pending-restart', source: 'managed' }))).toBe(
      '작업 종료 후 전환'
    );
    expect(cliStateNote(toolStatus({ reason: 'custom-executable', source: 'managed' }))).toBe(
      '수동 경로'
    );
    expect(cliStateNote(toolStatus({ reason: 'unsupported-platform', source: 'managed' }))).toBe(
      '자동 설치 미지원'
    );
    expect(cliStateNote(toolStatus({ source: 'managed' }))).toBe('자동 관리');
  });
});

describe('quotaFillTone', () => {
  test('classifies empty, low, and normal thresholds around 0 and 20', () => {
    expect(quotaFillTone(-5)).toBe('is-empty');
    expect(quotaFillTone(0)).toBe('is-empty');
    expect(quotaFillTone(0.5)).toBe('is-low');
    expect(quotaFillTone(20)).toBe('is-low');
    expect(quotaFillTone(20.1)).toBe('');
    expect(quotaFillTone(21)).toBe('');
    expect(quotaFillTone(100)).toBe('');
  });
});

describe('formatQuotaReset', () => {
  const referenceNow = new Date(2026, 5, 15, 12, 0, 0);

  test('omits year from short format for same-year Date and ISO string inputs', () => {
    const targetDate = new Date(2026, 7, 3, 9, 5, 30);
    const fromDate = formatQuotaReset(targetDate, referenceNow);
    const fromIso = formatQuotaReset(targetDate.toISOString(), referenceNow);

    expect(fromDate).not.toBeNull();
    expect(fromIso).toEqual(fromDate);
    expect(fromDate!.short).not.toContain('2026');
    expect(fromDate!.short).toContain('09:05');
    expect(fromDate!.full).toContain('2026');
    expect(fromDate!.full).toContain('30');
  });

  test('includes year in short format for cross-year inputs', () => {
    const nextYearDate = new Date(2027, 0, 2, 14, 30, 0);
    const result = formatQuotaReset(nextYearDate, referenceNow);

    expect(result).not.toBeNull();
    expect(result!.short).toContain('2027');
    expect(result!.short).toContain('14:30');
    expect(result!.full).toContain('2027');
  });

  test('returns null for invalid Date and invalid string inputs', () => {
    expect(formatQuotaReset('not-a-date', referenceNow)).toBeNull();
    expect(formatQuotaReset('', referenceNow)).toBeNull();
    expect(formatQuotaReset(new Date('invalid'), referenceNow)).toBeNull();
  });
});
