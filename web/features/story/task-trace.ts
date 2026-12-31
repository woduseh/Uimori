import { formatNumber } from '../../lib/format.js';
import { formatUsdSubtotal, formatUsdSummary } from '../providers/pricing-display.js';
import type { PrefixDiff, PrefixDiffReason } from '../../../core/prefix-fingerprint.js';
import type {
  TraceCall,
  TraceCallKind,
  TraceCostGroup,
  TraceCostTotal,
} from '../../../core/task-trace.js';
const TRACE_KIND_LABELS: Record<string, string> = {
  writing: '본문',
  'web-search': '웹 검색',
  'refusal-judgment': '거절 판정',
  'lore-selection': '로어 선별',
  'content-precheck': '사전 점검',
  'story-guide': '원작 참고',
  advisor: '협업 조언',
  summary: '컨텍스트 요약',
  script: '확장 호출',
  'chat-title': '채팅 제목',
  'scene-translation': '장면 번역',
  'translation-judgment': '번역 판정',
  illustration: '삽화',
  'illustration-judgment': '삽화 판정',
  'input-translation': '입력 번역',
  'input-suggestion': '다음 입력 제안',
  judgment: '판정',
  'selection-revision': '선택 문장 수정',
  helper: '구 도우미, 문장 수정',
  'helper-artifact': '도우미 산출물',
  'legacy-status': '이전 보조 작업',
  'connection-test': '연결 확인',
  other: '기타',
};
const TRACE_COST_GROUP_LABELS: Record<string, string> = {
  writing: '본문',
  translation: '번역',
  image: '이미지',
  title: '채팅 제목',
  other: '기타',
};

export const traceKindLabel = (kind: TraceCallKind) => TRACE_KIND_LABELS[kind] ?? kind;
export const traceCostGroupLabel = (group: TraceCostGroup) =>
  TRACE_COST_GROUP_LABELS[group] ?? group;
export const traceStatusLabel = (status: string) =>
  `${String(status) === 'completed' ? '완료' : String(status) === 'tool_calls' ? '도구 호출' : String(status) === 'running' ? '진행 중' : String(status) === 'refused' ? '거절됨' : String(status) === 'cancelled' ? '중단됨' : String(status) === 'partial' ? '중간에 끊김' : String(status) === 'mock' ? '시험 호출' : '오류'}`;

export function formatDurationMs(value: number) {
  if (Math.round(value) < 1000) return `${formatNumber(Number(Math.round(value)))}ms`;
  const seconds = value / 1000;
  if (Math.round(seconds) < 60)
    return `${formatNumber(seconds, { maximumFractionDigits: seconds < 10 ? 1 : 0 })}초`;
  const whole = Math.round(seconds);
  return `${formatNumber(Number(Math.floor(whole / 60)))}분 ${formatNumber(Number(whole % 60))}초`;
}

export function traceCostSummary(total: TraceCostTotal) {
  if (!total.attemptCount || (total.usd === null && total.subtotalUsd === 0)) return null;
  return total.usd !== null
    ? formatUsdSummary(total.usd)
    : `${formatUsdSubtotal(total.subtotalUsd)}+`;
}

const isUnreportedNonCompleted = (
  call: Pick<TraceCall, 'status' | 'inputTokens' | 'outputTokens'>
) =>
  call.inputTokens === null &&
  call.outputTokens === null &&
  (call.status === 'refused' ||
    call.status === 'cancelled' ||
    call.status === 'error' ||
    call.status === 'partial');

export function traceUnknownReasonSummary(
  calls: readonly Pick<TraceCall, 'status' | 'inputTokens' | 'outputTokens'>[]
): string | null {
  if (!calls.length) return null;
  let refused = 0;
  let cancelled = 0;
  let errored = 0;
  let other = 0;
  for (const call of calls) {
    if (isUnreportedNonCompleted(call)) {
      if (call.status === 'refused') refused++;
      else if (call.status === 'cancelled') cancelled++;
      else errored++;
    } else {
      other++;
    }
  }
  const excluded: string[] = [];
  if (refused) excluded.push(`거절 ${formatNumber(refused)}회`);
  if (cancelled) excluded.push(`중단 ${formatNumber(cancelled)}회`);
  if (errored) excluded.push(`오류 ${formatNumber(errored)}회`);
  const parts: string[] = [];
  if (excluded.length) parts.push(`${excluded.join(', ')} 미포함`);
  if (other) parts.push(`미확인 ${formatNumber(other)}회`);
  return parts.join(', ');
}

export function traceGroupFallbackLabel(
  calls: readonly Pick<TraceCall, 'status' | 'inputTokens' | 'outputTokens'>[]
): string {
  if (!calls.length || !calls.every(isUnreportedNonCompleted)) return '미확인';
  if (calls.every((call) => call.status === 'refused')) return '거절됨';
  if (calls.every((call) => call.status === 'cancelled')) return '중단됨';
  if (calls.every((call) => call.status === 'error' || call.status === 'partial')) return '오류';
  return '미포함';
}

export const formatShare = (part: number, whole: number) =>
  formatNumber(whole > 0 ? part / whole : 0, { style: 'percent', maximumFractionDigits: 0 });

const PREFIX_DIFF_REASON_LABELS: Record<PrefixDiffReason, string> = {
  identical: '완전 일치',
  appended: '꼬리 추가',
  truncated: '끝부분 축소',
  'protocol-changed': '프로토콜 변경',
  'model-changed': '모델 변경',
  'tools-changed': '도구 정의 변경',
  'system-changed': '시스템 지침 변경',
  'structure-changed': '메시지 구조 변경',
  'content-changed': '블록 내용 변경',
};

export const prefixDiffReasonLabel = (reason: PrefixDiffReason) =>
  PREFIX_DIFF_REASON_LABELS[reason] ?? reason;

export function formatPrefixBlockLabel(blockId?: string | null, key?: string | null): string {
  if (blockId && key && blockId !== key) return `${blockId} (${key})`;
  return blockId || key || '알 수 없음';
}

export function formatPrefixDiffBadge(diff: PrefixDiff): string {
  const ratio = formatShare(diff.matchedBytes, diff.currentBytes);
  if (diff.reason === 'identical') return `프리픽스 100% 일치`;
  if (diff.reason === 'appended') return `프리픽스 ${ratio}, 꼬리 추가`;
  const where =
    diff.divergedBlockId ?? diff.divergedKey ?? diff.previousBlockId ?? diff.previousKey;
  return where
    ? `프리픽스 ${ratio}, 분기 ${where}`
    : `프리픽스 ${ratio}, ${prefixDiffReasonLabel(diff.reason)}`;
}

export function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${formatNumber(bytes)}B`;
  if (bytes < 1024 * 1024) return `${formatNumber(bytes / 1024, { maximumFractionDigits: 1 })}KB`;
  return `${formatNumber(bytes / (1024 * 1024), { maximumFractionDigits: 2 })}MB`;
}
