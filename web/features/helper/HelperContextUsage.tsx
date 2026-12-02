import { Gauge } from 'lucide-react';
import {
  HELPER_COMPACTION_INPUT_RATIO,
  type HelperContextCompactionSummary,
  type HelperInputParts,
  type HelperTaskResultsView,
} from '../../../core/helper.js';
import { ActionMenu } from '../../ui/ActionMenu.js';
import {
  ContextBar,
  ContextTable,
  type ContextNote,
  type ContextSegment,
  type ContextTone,
} from '../story/ContextBreakdown.js';
import { formatNumber } from '../../lib/format.js';
import { usageCompact } from '../providers/usage-display.js';
import '../workspace/activity-status.css';
import './helper-context-usage.css';

const helperUsageLabels: Record<keyof HelperInputParts, string> = {
  instructions: '지시문',
  toolSchemas: '도구 설명',
  history: '대화',
  source: '원문과 자료',
  toolResults: '도구 결과',
};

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
      label: helperUsageLabels[part],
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
}: {
  usage: HelperTaskResultsView['usage'];
  context?: HelperContextCompactionSummary;
}) {
  const last = context?.compaction.last ?? null;
  const compacted = last?.status === 'completed' ? last : null;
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
  const label = `컨텍스트 사용량: ${
    estimate !== null && limit
      ? `추정 ${formatNumber(estimate)} / 예산 ${formatNumber(limit)} 토큰`
      : text
  }`;
  const cacheRead =
    typeof usage.latestCacheReadTokens === 'number' && usage.latestCacheReadTokens > 0
      ? usage.latestCacheReadTokens
      : null;
  const notes: ContextNote[] = [
    ...(cacheRead !== null
      ? [
          {
            key: 'cacheRead',
            label: '캐시 히트',
            value: `${formatNumber(cacheRead)} 토큰`,
          },
        ]
      : []),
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
        <span
          className="helper-context-usage-summary"
          data-level={level}
          data-unknown={unknown || undefined}
        >
          {unknown && <Gauge size={16} aria-hidden="true" className="helper-context-usage-icon" />}
          <span className="helper-context-usage-text">{text}</span>
          {shortText && <span className="helper-context-usage-short">{shortText}</span>}
          {bar}
        </span>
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
      </div>
    </ActionMenu>
  );
}
