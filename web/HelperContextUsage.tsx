import { Gauge } from 'lucide-react';
import {
  HELPER_COMPACTION_INPUT_RATIO,
  type HelperContextCompactionSummary,
  type HelperInputParts,
  type HelperTaskResultsView,
} from '../core/helper.js';
import { ActionMenu } from './ActionMenu.js';
import {
  ContextBar,
  ContextTable,
  type ContextNote,
  type ContextSegment,
  type ContextTone,
} from './ContextBreakdown.js';
import { formatNumber } from './format.js';
const helperUsageLabels: Record<string, string> = {
  summary: '컨텍스트 약 {count}',
  summaryShort: '약 {count}',
  summaryExact: '컨텍스트 {count}',
  unknown: '컨텍스트 미확인',
  label: '컨텍스트 사용량',
  estimateValue: '추정 {input} / 예산 {limit} 토큰',
  instructions: '지시문',
  toolSchemas: '도구 설명',
  history: '대화',
  source: '원문과 자료',
  toolResults: '도구 결과',
  headline: '약 {input} / {limit} 토큰',
  headlineNoLimit: '약 {input} 토큰',
  nativeNote: 'Codex가 컨텍스트를 직접 관리해요.',
  reported: '마지막 보고 입력',
  compacted: '정리된 대화',
  compactedCount: '메시지 {count, number}개',
  compactNow: '지금 대화 정리하기',
  compacting: '대화 정리 중…',
  compactingShort: '정리 중…',
  cancelCompaction: '정리 취소',
  beforeCompaction: '정리 전 대화',
  afterCompaction: '정리 후 요약',
  compactedNote: '정리 결과를 반영한 추정치예요. 다음 요청을 보내면 다시 측정해요.',
  alreadyCompacted: '지금까지의 대화가 이미 정리돼 있어요.',
  compactBusyHint: '진행 중인 작업이 끝난 뒤 정리할 수 있어요.',
  compactedNotice: '대화 메시지 {count, number}개를 정리했어요. 다음 요청부터 요약본을 이어 써요.',
  showSummary: '요약 보기',
  summaryChangedNote: '바뀐 요약을 반영한 추정치예요. 다음 요청을 보내면 다시 측정해요.',
};
const helperCompactionErrors: Record<string, string> = {
  HELPER_COMPACTION_BUSY: '진행 중인 도우미 작업이나 대화 정리가 끝난 뒤 다시 시도해 주세요.',
  HELPER_COMPACTION_CODEX_NATIVE:
    '네이티브 에이전트는 컨텍스트를 스스로 관리해서 수동 정리를 지원하지 않아요.',
  HELPER_COMPACTION_FAILED:
    '도우미 대화를 정리하지 못했어요. 잠시 뒤 다시 시도하거나 요약 모델을 확인해 주세요.',
  HELPER_COMPACTION_EOF: '도우미 대화 정리 응답이 중간에 끊겼어요. 잠시 뒤 다시 시도해 주세요.',
  HELPER_COMPACTION_CANCELLED: '도우미 대화 정리를 취소했어요.',
  HELPER_COMPACTION_AUTH:
    '요약 모델의 프로바이더가 인증을 거부했어요. 설정 > 프로바이더와 모델에서 키와 연결 상태를 확인해 주세요.',
  HELPER_COMPACTION_OVERLOADED:
    '요약 모델의 프로바이더가 계속 바쁘거나 호출 한도에 걸렸어요. 몇 분 뒤 다시 정리해 주세요.',
  HELPER_COMPACTION_REFUSED:
    '요약 모델이 이 대화의 요약을 거절했어요. 다른 요약 모델을 선택해 다시 정리해 주세요.',
  HELPER_COMPACTION_EMPTY:
    '요약 응답이 비었거나 출력 한도에서 끊겼어요. 요약 모델의 사고 수준이나 추론 강도를 직접 지정한 뒤 다시 정리해 주세요.',
  HELPER_COMPACTION_TIMEOUT:
    '대화 정리가 제한 시간 안에 끝나지 않았어요. 제한 시간은 역할별 모델 설정에서 바꿀 수 있어요.',
  HELPER_COMPACTION_CALL_BUDGET:
    '대화가 길어 정해진 요약 호출 횟수 안에 정리를 마치지 못했어요. 입력 한도가 더 큰 요약 모델을 선택해 주세요.',
};
import { RunningIcon } from './ui-icons.js';
import { usageCompact } from './usage-display.js';
import './activity-status.css';
import './helper-context-usage.css';

export const helperInputTones: Record<keyof HelperInputParts, ContextTone> = {
  instructions: 'instructions',
  toolSchemas: 'tools',
  history: 'history',
  source: 'reference',
  toolResults: 'results',
};
const parts = Object.keys(helperInputTones) as (keyof HelperInputParts)[];

export function helperInputBreakdown(
  inputParts: HelperInputParts | null | undefined,
  estimate: number | null,
  adjust: (part: keyof HelperInputParts, tokens: number) => number = (_part, tokens) => tokens
) {
  const rows = parts.map((part) => {
    const amount = inputParts?.[part] ?? null;
    return {
      key: part,
      label: helperUsageLabels[part] ?? part,
      tokens: amount === null ? null : adjust(part, amount),
      tone: helperInputTones[part],
    };
  });
  const known = rows.flatMap((row) => (row.tokens === null ? [] : [row.tokens]));
  const other =
    estimate === null ? null : Math.max(0, estimate - known.reduce((sum, value) => sum + value, 0));
  const otherRow = {
    key: 'other',
    label: '기타',
    tone: 'other' as const,
  };
  const segments: ContextSegment[] = [
    ...rows.flatMap((row) => (row.tokens ? [{ ...row, tokens: row.tokens }] : [])),
    ...(other ? [{ ...otherRow, tokens: other }] : []),
  ];
  return {
    rows:
      other !== null && other > 0 && known.length > 0
        ? [...rows, { ...otherRow, tokens: other }]
        : rows,
    segments,
  };
}

export function HelperContextUsage({
  usage,
  context,
  busy = false,
  starting = false,
  compactError = null,
  onCompact,
  onCancel,
  onShowSummary,
}: {
  usage: HelperTaskResultsView['usage'];
  context?: HelperContextCompactionSummary;
  busy?: boolean;
  starting?: boolean;
  compactError?: string | null;
  onCompact?: () => void;
  onCancel?: () => void;
  onShowSummary?: () => void;
}) {
  const running = Boolean(context?.compaction.running);
  const compacting = starting || running;
  const last = compacting ? null : (context?.compaction.last ?? null);
  const compacted = last?.status === 'completed' ? last : null;
  const failure = last?.status === 'failed' ? last.code : null;
  const native = usage.latestInputExecution === 'codex-native';
  const reported = usage.latestInputTokens ?? null;
  const measured = native ? null : usage.latestInputEstimate;
  const afterCompaction = (amount: number) =>
    compacted
      ? Math.max(compacted.afterTokens, amount - compacted.beforeTokens + compacted.afterTokens)
      : amount;
  const estimate = measured === null ? null : afterCompaction(measured);
  const limit = native ? null : (usage.latestInputLimit ?? null);
  const share = estimate !== null && limit ? estimate / limit : null;
  const threshold = limit ? Math.floor(limit * HELPER_COMPACTION_INPUT_RATIO) : null;
  const level =
    share === null
      ? undefined
      : share >= 1
        ? 'over'
        : share >= HELPER_COMPACTION_INPUT_RATIO
          ? 'near'
          : undefined;
  const { rows, segments } = helperInputBreakdown(
    usage.latestInputParts,
    estimate,
    (part, tokens) => (part === 'history' ? afterCompaction(tokens) : tokens)
  );
  const bar =
    limit && estimate !== null && threshold !== null ? (
      <ContextBar segments={segments} total={estimate} limit={limit} threshold={threshold} />
    ) : null;
  const unknown = estimate === null && !(native && reported !== null);
  const text =
    estimate !== null
      ? `컨텍스트 약 ${usageCompact(estimate)}`
      : native && reported !== null
        ? `컨텍스트 ${usageCompact(reported)}`
        : '컨텍스트 미확인';
  const shortText =
    estimate !== null
      ? `약 ${usageCompact(estimate)}`
      : native && reported !== null
        ? usageCompact(reported)
        : null;
  const label = `${'컨텍스트 사용량'}: ${
    compacting
      ? '대화 정리 중…'
      : estimate !== null && limit
        ? `추정 ${formatNumber(estimate)} / 예산 ${formatNumber(limit)} 토큰`
        : text
  }`;
  const compactable = !native && Boolean(onCompact);
  const showSummary = Boolean(onShowSummary) && (context?.summaryChars ?? 0) > 0;
  const failureText = compactError
    ? compactError
    : failure
      ? (helperCompactionErrors[failure] ?? failure)
      : '';
  const notes: ContextNote[] = [
    ...(compacted && !compacted.origin
      ? [
          {
            key: 'before',
            label: '정리 전 대화',
            value: formatNumber(compacted.beforeTokens),
          },
          {
            key: 'after',
            label: '정리 후 요약',
            value: formatNumber(compacted.afterTokens),
          },
        ]
      : []),
    ...(context && context.compactedMessages > 0
      ? [
          {
            key: 'compacted',
            label: '정리된 대화',
            value: `메시지 ${formatNumber(Number(context.compactedMessages))}개`,
          },
        ]
      : []),
  ];
  return (
    <ActionMenu
      className="helper-context-usage"
      placement="top"
      viewport
      label={label}
      summary={
        compacting ? (
          <span className="helper-context-usage-summary helper-context-usage-compacting">
            <RunningIcon size={14} aria-hidden="true" className="activity-spinner" />
            <span>{'정리 중…'}</span>
          </span>
        ) : (
          <span
            className="helper-context-usage-summary"
            data-level={level}
            data-unknown={unknown || undefined}
          >
            {unknown && (
              <Gauge size={16} aria-hidden="true" className="helper-context-usage-icon" />
            )}
            <span className="helper-context-usage-text">{text}</span>
            {shortText && <span className="helper-context-usage-short">{shortText}</span>}
            {bar}
          </span>
        )
      }
    >
      <div className="helper-context-usage-body">
        <div className="helper-context-usage-head">
          <strong>{'컨텍스트 사용량'}</strong>
          {estimate !== null && (
            <span className="helper-context-usage-headline">
              <span>
                {limit
                  ? `약 ${usageCompact(estimate)} / ${usageCompact(limit)} 토큰`
                  : `약 ${usageCompact(estimate)} 토큰`}
              </span>
              {share !== null && (
                <span className="helper-context-usage-percent" data-level={level}>
                  {formatNumber(share, { style: 'percent', maximumFractionDigits: 1 })}
                </span>
              )}
            </span>
          )}
        </div>
        {bar}
        {native ? (
          <ContextTable
            label={'컨텍스트 사용량'}
            rows={[{ key: 'reported', label: '마지막 보고 입력', tokens: reported }]}
            limit={null}
          />
        ) : (
          <ContextTable
            label={'컨텍스트 사용량'}
            rows={rows}
            total={estimate}
            limit={limit}
            threshold={threshold}
            notes={notes}
          />
        )}
        {(native || compacted) && (
          <p>
            {native
              ? 'Codex가 컨텍스트를 직접 관리해요.'
              : compacted?.origin
                ? '바뀐 요약을 반영한 추정치예요. 다음 요청을 보내면 다시 측정해요.'
                : '정리 결과를 반영한 추정치예요. 다음 요청을 보내면 다시 측정해요.'}
          </p>
        )}
        {(compactable || showSummary) && (
          <div className="helper-context-usage-actions">
            {compactable && (
              <>
                <button
                  type="button"
                  className="secondary"
                  data-keep-open=""
                  disabled={
                    compacting || busy || (context ? context.uncompactedMessages === 0 : false)
                  }
                  onClick={onCompact}
                >
                  {compacting && (
                    <RunningIcon size={16} aria-hidden="true" className="activity-spinner" />
                  )}
                  {compacting ? '대화 정리 중…' : '지금 대화 정리하기'}
                </button>
                {running && onCancel && (
                  <button type="button" className="secondary" data-keep-open="" onClick={onCancel}>
                    {'정리 취소'}
                  </button>
                )}
                {!compacting && busy && <p>{'진행 중인 작업이 끝난 뒤 정리할 수 있어요.'}</p>}
                {!compacting &&
                  !busy &&
                  context &&
                  context.totalMessages > 0 &&
                  context.uncompactedMessages === 0 && (
                    <p>{'지금까지의 대화가 이미 정리돼 있어요.'}</p>
                  )}
                {failureText &&
                  (failure === 'HELPER_COMPACTION_CANCELLED' && !compactError ? (
                    <p>{failureText}</p>
                  ) : (
                    <p className="helper-context-usage-error" role="alert">
                      {failureText}
                    </p>
                  ))}
              </>
            )}
            {showSummary && (
              <button
                type="button"
                className="secondary"
                onClick={(event) => {
                  const menu = event.currentTarget.closest('details');
                  if (menu) {
                    menu.open = false;
                    menu.querySelector<HTMLElement>(':scope > summary')?.focus();
                  }
                  onShowSummary?.();
                }}
              >
                {'요약 보기'}
              </button>
            )}
          </div>
        )}
      </div>
    </ActionMenu>
  );
}
