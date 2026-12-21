import type { AgentCliToolUpdateStatus } from '#contracts';
import { formatDate } from './format.js';

export type QuotaFillTone = 'is-empty' | 'is-low' | '';

export function cliStateNote(tool?: AgentCliToolUpdateStatus): string | null {
  if (!tool) return null;
  if (tool.state === 'updating')
    return tool.latestVersion ? `${tool.latestVersion} 설치 중…` : '업데이트 중…';
  if (tool.state === 'updated') return '업데이트 완료';
  if (tool.state === 'pending-restart') return '작업 종료 후 전환';
  if (tool.reason === 'custom-executable') return '수동 경로';
  if (tool.reason === 'unsupported-platform') return '자동 설치 미지원';
  if (tool.source === 'managed') return '자동 관리';
  return null;
}

export function quotaFillTone(remainingPercent: number): QuotaFillTone {
  if (remainingPercent <= 0) return 'is-empty';
  if (remainingPercent <= 20) return 'is-low';
  return '';
}

export function formatQuotaReset(
  value: Date | string,
  now: Date = new Date()
): { short: string; full: string } | null {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  const sameYear = date.getFullYear() === now.getFullYear();
  return {
    short: formatDate(date, {
      ...(sameYear ? {} : { year: 'numeric' }),
      month: 'long',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }),
    full: formatDate(date, {
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      second: 'numeric',
    }),
  };
}
