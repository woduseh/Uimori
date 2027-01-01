import { formatNumber, formatDate } from './format.js';
import type { UsageReport, UsageTotals } from '#contracts';

export const usageNumber = (value: number) => formatNumber(value);
export const usageCompact = (value: number) =>
  value < 10_000
    ? usageNumber(value)
    : new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 2 }).format(value);
export const knownCost = (item: UsageTotals) =>
  item.reportedUsd + item.estimatedUsd + item.partialUsd;
export const usageUsd = (value: number) =>
  value > 0 && value < 0.01
    ? '<US$0.01'
    : formatNumber(value, {
        style: 'currency',
        currency: 'USD',
        currencyDisplay: 'code',
        maximumFractionDigits: 2,
      })
        .replace('USD', 'US$')
        .replace(/\s/u, '');
export function unreportedUsageBreakdown(item: UsageTotals) {
  const refused = item.unreportedRefusedCalls ?? 0;
  const cancelled = item.unreportedCancelledCalls ?? 0;
  const errored = item.unreportedErrorCalls ?? 0;
  const total = refused + cancelled + errored;
  return {
    refused,
    cancelled,
    errored,
    total,
    otherUnknownCost: Math.max(0, item.unknownCostCalls - total),
    otherUnknownInput: Math.max(0, item.unknownInputCalls - total),
    otherUnknownOutput: Math.max(0, item.unknownOutputCalls - total),
  };
}

export function usageExcludedSummary(item: UsageTotals): string | null {
  const { refused, cancelled, errored } = unreportedUsageBreakdown(item);
  const parts: string[] = [];
  if (refused > 0) parts.push(`거절 ${formatNumber(refused)}회`);
  if (cancelled > 0) parts.push(`중단 ${formatNumber(cancelled)}회`);
  if (errored > 0) parts.push(`오류 ${formatNumber(errored)}회`);
  return parts.length ? `${parts.join(', ')} 미포함` : null;
}

export function usageCostNote(item: UsageTotals): string | null {
  const { otherUnknownCost } = unreportedUsageBreakdown(item);
  const excluded = usageExcludedSummary(item);
  const parts: string[] = [];
  if (excluded) parts.push(excluded);
  if (otherUnknownCost > 0) parts.push(`미확인 ${formatNumber(otherUnknownCost)}회`);
  if (item.partialCalls > 0) parts.push(`부분 추정 ${formatNumber(item.partialCalls)}회`);
  return parts.length ? parts.join(', ') : null;
}

export function usageTokenNote(item: UsageTotals): string | null {
  const { otherUnknownInput, otherUnknownOutput } = unreportedUsageBreakdown(item);
  if (otherUnknownInput === 0 && otherUnknownOutput === 0) return null;
  const parts: string[] = [];
  if (otherUnknownInput > 0) parts.push(`입력 ${formatNumber(otherUnknownInput)}회`);
  if (otherUnknownOutput > 0) parts.push(`출력 ${formatNumber(otherUnknownOutput)}회`);
  return `미확인: ${parts.join(', ')}`;
}

export function usageModelCostSuffix(item: UsageTotals): string {
  const { total, otherUnknownCost } = unreportedUsageBreakdown(item);
  if (otherUnknownCost > 0 || item.partialCalls > 0) return ', 일부 미확인';
  if (total > 0) return ', 일부 미포함';
  return '';
}

export const usageCost = (item: UsageTotals) => {
  if (item.calls > 0 && item.calls === item.unknownCostCalls) {
    const { refused, cancelled, errored, total } = unreportedUsageBreakdown(item);
    if (total === item.calls) {
      if (refused === item.calls) return '거절됨';
      if (cancelled === item.calls) return '중단됨';
      if (errored === item.calls) return '오류';
      return '미포함';
    }
    return '미확인';
  }
  return usageUsd(knownCost(item));
};
export const exactCost = (item: UsageTotals) =>
  `프로바이더 보고 ${`US$${formatNumber(item.reportedUsd, { maximumFractionDigits: 20 })}`}, 추정 ${`US$${formatNumber(item.estimatedUsd, { maximumFractionDigits: 20 })}`}, 부분 추정 ${`US$${formatNumber(item.partialUsd, { maximumFractionDigits: 20 })}`}`;
export const shortDay = (day: string) =>
  formatDate(new Date(`${day}T00:00:00Z`), { timeZone: 'UTC', month: 'numeric', day: 'numeric' });
const DAY = 86_400_000;
export const kstToday = () => new Date(Date.now() + 9 * 3_600_000).toISOString().slice(0, 10);
export function usagePeriod(kind: 'today' | 'week' | 'month' | 'calendar') {
  const to = kstToday();
  const from =
    kind === 'calendar'
      ? `${to.slice(0, 7)}-01`
      : new Date(
          Date.parse(`${to}T00:00:00Z`) - (kind === 'today' ? 0 : kind === 'week' ? 6 : 29) * DAY
        )
          .toISOString()
          .slice(0, 10);
  return { from, to };
}
export function validUsageRange({ from, to }: { from: string; to: string }) {
  const valid = (day: string) =>
    /^\d{4}-\d{2}-\d{2}$/u.test(day) &&
    Number.isFinite(Date.parse(`${day}T00:00:00Z`)) &&
    new Date(`${day}T00:00:00Z`).toISOString().slice(0, 10) === day;
  return valid(from) && valid(to) && from <= to;
}
export type UsageBucket = {
  from: string;
  to: string;
  calls: number;
  amount: number;
  unknown: number;
  excluded: number;
  partial: number;
};
export function usageBuckets(report: Pick<UsageReport, 'from' | 'to' | 'days'>): {
  step: number;
  buckets: UsageBucket[];
} {
  if (!validUsageRange(report)) return { step: 1, buckets: [] };
  const start = Date.parse(`${report.from}T00:00:00Z`);
  const count = Math.round((Date.parse(`${report.to}T00:00:00Z`) - start) / DAY) + 1;
  const step = Math.max(1, Math.ceil(count / 60));
  const date = (offset: number) => new Date(start + offset * DAY).toISOString().slice(0, 10);
  const buckets = Array.from(
    { length: Math.ceil(count / step) },
    (_, index): UsageBucket => ({
      from: date(index * step),
      to: date(Math.min(count - 1, (index + 1) * step - 1)),
      calls: 0,
      amount: 0,
      unknown: 0,
      excluded: 0,
      partial: 0,
    })
  );
  for (const day of report.days) {
    if (day.day < report.from || day.day > report.to) continue;
    const index = Math.floor((Date.parse(`${day.day}T00:00:00Z`) - start) / DAY / step);
    const bucket = buckets[index];
    if (!bucket) continue;
    const { total: excluded, otherUnknownCost } = unreportedUsageBreakdown(day);
    bucket.calls += day.calls;
    bucket.amount += knownCost(day);
    bucket.unknown += otherUnknownCost;
    bucket.excluded += excluded;
    bucket.partial += day.partialCalls;
  }
  return { step, buckets };
}
export function bucketLabel(item: UsageBucket) {
  const date = item.from === item.to ? item.from : `${item.from} – ${item.to}`;
  const allUnpriced = item.calls > 0 && item.calls === item.unknown + item.excluded;
  const amountText = !item.calls
    ? '기록 없음'
    : allUnpriced
      ? item.unknown === 0
        ? '비용 미포함'
        : '비용 미확인'
      : usageUsd(item.amount);
  const parts = [date, amountText];
  if (item.calls > 0) parts.push(`${formatNumber(item.calls)}회`);
  if (item.excluded > 0) parts.push(`미포함 ${formatNumber(item.excluded)}회`);
  if (item.unknown > 0) parts.push(`미확인 ${formatNumber(item.unknown)}회`);
  if (item.partial > 0) parts.push(`부분 추정 ${formatNumber(item.partial)}회`);
  return parts.join(', ');
}

export type UsageKindGroupId =
  | 'writing'
  | 'translation'
  | 'image'
  | 'suggestion'
  | 'revision'
  | 'other';

export type GroupedUsageKind = UsageTotals & {
  id: UsageKindGroupId;
  label: string;
  members: { kind: string; calls: number }[];
};

const USAGE_KIND_GROUP_ORDER: readonly UsageKindGroupId[] = [
  'writing',
  'translation',
  'image',
  'suggestion',
  'revision',
  'other',
];

const USAGE_KIND_GROUP_LABELS: Record<UsageKindGroupId, string> = {
  writing: '본문 작성',
  translation: '번역',
  image: '삽화',
  suggestion: '다음 입력 제안',
  revision: '문장 수정',
  other: '보조 및 기타',
};

export function usageKindGroupId(kind: string): UsageKindGroupId {
  if (kind === 'writing' || kind === 'web-search') return 'writing';
  if (kind === 'translation' || kind === 'input-translation') return 'translation';
  if (kind === 'image') return 'image';
  if (kind === 'input-suggestion') return 'suggestion';
  if (kind === 'selection-revision') return 'revision';
  return 'other';
}

export function groupUsageKinds(
  kinds: readonly (UsageTotals & { kind: string })[]
): GroupedUsageKind[] {
  const byGroup = new Map<UsageKindGroupId, GroupedUsageKind>();
  for (const item of kinds) {
    const id = usageKindGroupId(item.kind);
    const existing = byGroup.get(id);
    if (!existing) {
      byGroup.set(id, {
        id,
        label: USAGE_KIND_GROUP_LABELS[id],
        calls: item.calls,
        inputTokens: item.inputTokens,
        outputTokens: item.outputTokens,
        unknownInputCalls: item.unknownInputCalls,
        unknownOutputCalls: item.unknownOutputCalls,
        reportedUsd: item.reportedUsd,
        estimatedUsd: item.estimatedUsd,
        partialUsd: item.partialUsd,
        partialCalls: item.partialCalls,
        unknownCostCalls: item.unknownCostCalls,
        runningCalls: item.runningCalls,
        unreportedRefusedCalls: item.unreportedRefusedCalls ?? 0,
        unreportedCancelledCalls: item.unreportedCancelledCalls ?? 0,
        unreportedErrorCalls: item.unreportedErrorCalls ?? 0,
        members: [{ kind: item.kind, calls: item.calls }],
      });
      continue;
    }
    existing.calls += item.calls;
    existing.inputTokens += item.inputTokens;
    existing.outputTokens += item.outputTokens;
    existing.unknownInputCalls += item.unknownInputCalls;
    existing.unknownOutputCalls += item.unknownOutputCalls;
    existing.reportedUsd += item.reportedUsd;
    existing.estimatedUsd += item.estimatedUsd;
    existing.partialUsd += item.partialUsd;
    existing.partialCalls += item.partialCalls;
    existing.unknownCostCalls += item.unknownCostCalls;
    existing.runningCalls += item.runningCalls;
    existing.unreportedRefusedCalls =
      (existing.unreportedRefusedCalls ?? 0) + (item.unreportedRefusedCalls ?? 0);
    existing.unreportedCancelledCalls =
      (existing.unreportedCancelledCalls ?? 0) + (item.unreportedCancelledCalls ?? 0);
    existing.unreportedErrorCalls =
      (existing.unreportedErrorCalls ?? 0) + (item.unreportedErrorCalls ?? 0);
    existing.members.push({ kind: item.kind, calls: item.calls });
  }
  return USAGE_KIND_GROUP_ORDER.flatMap((id) => {
    const group = byGroup.get(id);
    if (!group) return [];
    group.members.sort((a, b) => b.calls - a.calls);
    return [group];
  });
}
