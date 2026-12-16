import { formatNumber } from '../../lib/format.js';
import type { TokenRates } from '../../../core/pricing-types.js';

export const pricingRateLabels: Record<keyof Required<TokenRates>, string> = {
  get input() {
    return '입력';
  },
  get cacheRead() {
    return '캐시 읽기';
  },
  get cacheWrite() {
    return '캐시 쓰기';
  },
  get output() {
    return '출력';
  },
  get cacheWrite1h() {
    return '1시간 캐시 쓰기';
  },
};
export const formatUsd = (value: number | null | undefined) =>
  value === null || value === undefined
    ? '미확인'
    : value > 0 && value < 0.00000001
      ? '< $0.00000001'
      : `$${formatNumber(value, { maximumFractionDigits: 8 })}`;

export const formatUsdSubtotal = (value: number) =>
  `$${formatNumber(
    value,
    value >= 1
      ? { minimumFractionDigits: 2, maximumFractionDigits: 2 }
      : { maximumSignificantDigits: 3 }
  )}`;

export const formatUsdSummary = (value: number) =>
  value > 0 && value < 0.001 ? '< $0.001' : formatUsdSubtotal(value);

export function sceneCostLabels(
  estimate:
    | { usd: number | null; subtotalUsd: number; unknownCount: number; attemptCount: number }
    | undefined
) {
  if (!estimate?.attemptCount) return null;
  if (estimate.usd !== null && estimate.unknownCount === 0) {
    return { short: formatUsdSummary(estimate.usd), full: formatUsd(estimate.usd) };
  }
  const full = `확인된 금액 합계 ${
    estimate.subtotalUsd === 0 && estimate.unknownCount === estimate.attemptCount
      ? '미확인'
      : formatUsd(estimate.subtotalUsd)
  }, 미확인 ${formatNumber(Number(estimate.unknownCount))}회 포함`;
  return estimate.subtotalUsd > 0
    ? { short: `${formatUsdSubtotal(estimate.subtotalUsd)}+`, full }
    : null;
}

const estimateNotes: Record<string, string> = {
  get PRICING_UNAVAILABLE() {
    return '이 호출에 사용할 요금을 확인하지 못했어요.';
  },
  get PRICING_VERSION_UNSUPPORTED() {
    return '저장된 요금 형식을 현재 추정 계산에서 지원하지 않아요.';
  },
  get PRICING_PROTOCOL_UNSUPPORTED() {
    return '이 프로바이더의 토큰 요금 계산은 아직 지원하지 않아요.';
  },
  get PRICED_AFTER_CALL() {
    return '호출할 때는 가격이 없었고, 나중에 저장된 가격으로 계산한 추정이에요.';
  },
  get REPRICED_AFTER_CALL() {
    return '호출 이후 수정된 단가로 다시 계산한 추정이에요.';
  },
  get ANTHROPIC_BATCH_50_PERCENT() {
    return 'Anthropic Batch 50% 할인을 적용해 추정했어요.';
  },
  get SERVICE_TIER_MISMATCH() {
    return '프로바이더가 보고한 요청 등급이 고정된 요금의 등급과 달라 금액을 추정하지 않았어요.';
  },
  get INCONSISTENT_INPUT_USAGE() {
    return '프로바이더가 보고한 입력 및 캐시 토큰 수가 서로 맞지 않아 해당 금액을 미확인으로 표시해요.';
  },
  get PRICING_THRESHOLD_INVALID() {
    return '장문 요금의 입력 토큰 기준이 올바르지 않아 금액을 추정하지 않았어요.';
  },
  get CONTEXT_PRICE_TIER_UNKNOWN() {
    return '전체 입력 토큰을 확인하지 못해 일반 및 장문 요금 중 적용할 요금을 정하지 못했어요.';
  },
  get LONG_CONTEXT_RATES_APPLIED() {
    return '입력 토큰이 기준을 초과해 장문 요금을 적용했어요.';
  },
  get CACHE_WRITE_SPLIT_UNKNOWN() {
    return '캐시 쓰기의 5분과 1시간 토큰 구분을 확인하지 못했어요.';
  },
  get ESTIMATE_OVERFLOW() {
    return '계산 결과가 처리 가능한 금액 범위를 벗어나 추정 금액을 표시하지 않아요.';
  },
  get USAGE_OR_RATE_UNKNOWN() {
    return '일부 토큰 수나 단가를 확인할 수 없어, 확인된 항목만 합산해 표시했어요.';
  },
};

export function pricingNote(note: string): string {
  if (note === '사용자가 입력한 참고 단가예요. 실제 청구액과 다를 수 있어요.')
    return '사용자가 입력한 참고 단가예요. 실제 청구액과 다를 수 있어요.';
  return (
    estimateNotes[note] ??
    (/^[A-Z][A-Z0-9_]+$/.test(note)
      ? '추정 비용 계산에 필요한 일부 정보를 확인하지 못했어요.'
      : note)
  );
}
const serviceTierNames: Record<string, string> = {
  flex: 'Flex',
  standard: 'Standard',
  auto: 'Auto',
  default: 'Default',
  priority: 'Priority',
  standard_only: 'Standard',
  batch: 'Batch',
  deferred: 'Deferred',
};
export const serviceTierLabel = (value: string) => serviceTierNames[value] ?? value;
export const asyncExecutionLabel = (protocol?: string | null): 'Deferred' | 'Batch' =>
  protocol === 'vertex-gemini-v1' ? 'Deferred' : 'Batch';
