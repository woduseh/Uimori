import { formatNumber } from '../../lib/format.js';
import type { ReaderRun } from '../../../core/types.js';
import { ContextFailure } from './context-error.js';
import './context-summary.css';

export function ContextSummaryStatus({ summary }: { summary: ReaderRun['contextSummary'] }) {
  if (!summary) return null;
  return (
    <aside
      className={`context-summary${summary.status === 'failed' ? ' context-summary-error' : ''}`}
      data-testid="context-summary"
      data-context-status={summary.status}
      aria-label={'입력 컨텍스트 상태'}
      role={summary.status === 'failed' ? 'alert' : 'status'}
    >
      {summary.status === 'pending' ? (
        <span>{'컨텍스트 확인 중'}</span>
      ) : summary.status === 'failed' ? (
        <>
          <strong>{'컨텍스트 확인에 실패했어요.'}</strong>
          {summary.error ? (
            <ContextFailure error={summary.error} />
          ) : (
            <span>{'입력 컨텍스트 한도와 모델 연결을 확인해 주세요.'}</span>
          )}
        </>
      ) : (
        <span>
          {`${String(summary.compactedSources > 0 ? 'yes' : 'no') === 'yes' ? `앞선 원문 ${formatNumber(summary.compactedSources)}개 요약, ` : ''}${String(summary.estimatedInputTokens === null ? 'no' : 'yes') === 'yes' ? `입력 약 ${formatNumber(summary.estimatedInputTokens ?? 0)}` : '입력 추정치 미확인'} / ${formatNumber(summary.inputTokenLimit)} 토큰${String(summary.summaryCalls > 0 ? 'yes' : 'no') === 'yes' ? `, 요약 ${formatNumber(summary.summaryCalls)}회` : ''}`}
        </span>
      )}
    </aside>
  );
}
