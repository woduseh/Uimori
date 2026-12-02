import { formatNumber } from '../../lib/format.js';
import { formatUsdSubtotal, formatUsdSummary } from '../providers/pricing-display.js';
import type { TraceCallKind, TraceCostGroup, TraceCostTotal } from '../../../core/task-trace.js';
const _ko_taskTrace_kind: Record<string, string> = {
  writing: '본문',
  'refusal-judgment': '거절 판정',
  'lore-selection': '로어 선별',
  'content-precheck': '사전 점검',
  'story-guide': '원작 참고',
  advisor: '협업 조언',
  summary: '컨텍스트 요약',
  script: '카드 스크립트',
  'chat-title': '채팅 제목',
  'scene-translation': '장면 번역',
  'translation-judgment': '번역 판정',
  'image-placement': '이미지 배치',
  'image-judgment': '이미지 판정',
  illustration: '삽화',
  'illustration-judgment': '삽화 판정',
  'input-translation': '입력 번역',
  judgment: '판정',
  helper: '도우미',
  'helper-artifact': '도우미 산출물',
  'legacy-status': '이전 보조 작업',
  'connection-test': '연결 확인',
  other: '기타',
};
const _ko_taskTrace_costGroup: Record<string, string> = {
  writing: '본문',
  translation: '번역',
  image: '이미지',
  title: '채팅 제목',
  other: '기타',
};

export const traceKindLabel = (kind: TraceCallKind) => _ko_taskTrace_kind[kind] ?? kind;
export const traceCostGroupLabel = (group: TraceCostGroup) =>
  _ko_taskTrace_costGroup[group] ?? group;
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

export const formatShare = (part: number, whole: number) =>
  formatNumber(whole > 0 ? part / whole : 0, { style: 'percent', maximumFractionDigits: 0 });
