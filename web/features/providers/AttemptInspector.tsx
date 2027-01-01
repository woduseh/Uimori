import { formatNumber } from '../../lib/format.js';
import { useState } from 'react';
import type { Attempt } from '../../../core/product.js';
import type { RequestLore } from '../../../core/request-lore.js';
import { providerCacheUsage } from '../../../core/provider-cache-usage.js';
import { formatUsd, formatUsdSummary, pricingRateLabels, pricingNote } from './pricing-display.js';
import { partialLoreNote, RequestLoreEntries } from '../story/RequestLoreEntries.js';
import { CopyTextButton } from '../story/TaskHistory.js';
import { CodeIcon } from '../../ui/ui-icons.js';
import './model-pricing.css';
import '../story/lore-context.css';

function attemptRawText(attempt: Attempt) {
  return JSON.stringify(
    {
      id: attempt.id,
      role: attempt.role,
      request: attempt.request,
      response: attempt.response,
      usage: {
        inputTokens: attempt.inputTokens,
        outputTokens: attempt.outputTokens,
        costUsd: attempt.costUsd,
        raw: attempt.rawUsage,
      },
      error: attempt.error,
    },
    null,
    2
  );
}

function AttemptRaw({ attempt }: { attempt: Attempt }) {
  const [open, setOpen] = useState(false);
  const [copyFailed, setCopyFailed] = useState(false);
  return (
    <div className="attempt-raw">
      <div className="attempt-raw-actions">
        <button
          type="button"
          className="trace-ghost-button"
          aria-expanded={open}
          onClick={() => setOpen((old) => !old)}
        >
          <CodeIcon size={14} aria-hidden="true" />
          {open ? '요청과 응답 원문 숨기기' : '요청과 응답 원문 보기'}
        </button>
        <CopyTextButton
          text={() => attemptRawText(attempt)}
          label={'복사'}
          copiedLabel={'복사됨'}
          onFailure={() => setCopyFailed(true)}
        />
      </div>
      {copyFailed && <p className="error">{'복사하지 못했어요.'}</p>}
      {open && <pre>{attemptRawText(attempt)}</pre>}
    </div>
  );
}

function estimateSummaryText(estimate: Attempt['estimatedCost']) {
  if (estimate?.status === 'estimated' && estimate.usd !== null) {
    return { short: formatUsdSummary(estimate.usd), full: formatUsd(estimate.usd) };
  }
  if (estimate && estimate.subtotalUsd > 0) {
    return {
      short: `${formatUsdSummary(estimate.subtotalUsd)}+`,
      full: `확인된 금액 합계 ${formatUsd(estimate.subtotalUsd)}, 미확인 항목 1회 포함`,
    };
  }
  return { short: '미확인', full: undefined };
}

function AttemptPricing({ attempt }: { attempt: Attempt }) {
  const estimate = attempt.estimatedCost;
  const summary = estimateSummaryText(estimate);
  const hasLines = Boolean(estimate && estimate.lines.length > 0);
  const hasNotes = Boolean(estimate && estimate.notes.length > 0);
  if (attempt.costUsd === null && !hasLines && !hasNotes && summary.short === '미확인') {
    return null;
  }
  return (
    <section className="attempt-pricing" aria-label={'호출 추정 비용'}>
      <p className="attempt-pricing-head">
        {attempt.costUsd !== null && (
          <span title={formatUsd(attempt.costUsd)}>
            {`보고 비용 ${formatUsdSummary(attempt.costUsd)}`}
          </span>
        )}
        <strong title={summary.full}>{`추정 비용 ${summary.short}`}</strong>
      </p>
      {hasLines && estimate && (
        <div className="table-scroll">
          <table aria-label={'호출 추정 비용 계산 내역'}>
            <thead>
              <tr>
                <th>{'항목'}</th>
                <th>{'토큰'}</th>
                <th>{'USD / 1M'}</th>
                <th>{'금액'}</th>
              </tr>
            </thead>
            <tbody>
              {estimate.lines.map((line) => (
                <tr key={line.kind}>
                  <th>{pricingRateLabels[line.kind]}</th>
                  <td>{line.tokens === null ? '미확인' : formatNumber(line.tokens)}</td>
                  <td>{line.rate === null ? '미확인' : formatUsdSummary(line.rate)}</td>
                  <td title={formatUsd(line.usd)}>
                    {line.usd === null ? '미확인' : formatUsdSummary(line.usd)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {hasNotes && estimate && (
        <ul className="model-pricing-notes">
          {estimate.notes.map((note, index) => (
            <li key={`${index}:${note}`}>{pricingNote(note)}</li>
          ))}
        </ul>
      )}
    </section>
  );
}

function CacheUsage({ attempt }: { attempt: Attempt }) {
  const request = attempt.request as { protocol?: unknown } | null;
  const usage = providerCacheUsage(request?.protocol, attempt.rawUsage);
  if (!usage || (usage.readTokens === null && usage.writeTokens === null)) return null;
  const parts: string[] = [];
  if (usage.readTokens !== null) parts.push(`읽기 ${formatNumber(usage.readTokens)}`);
  if (usage.writeTokens !== null) parts.push(`쓰기 ${formatNumber(usage.writeTokens)}`);
  if (usage.write5mTokens !== undefined) {
    parts.push(
      `5분 쓰기 ${usage.write5mTokens === null ? '미확인' : formatNumber(usage.write5mTokens)} / 60분 쓰기 ${usage.write1hTokens == null ? '미확인' : formatNumber(usage.write1hTokens)}`
    );
  }
  return <p className="muted">{`캐시 토큰: ${parts.join(', ')}`}</p>;
}

export function RequestLoreView({
  lore,
  heading = true,
  showSelection = true,
}: {
  lore?: RequestLore | null;
  heading?: boolean;
  showSelection?: boolean;
}) {
  const confirmed = lore?.entries.filter((entry) => entry.delivery !== 'unverified') ?? [];
  const uncertain = lore?.entries.filter((entry) => entry.delivery === 'unverified') ?? [];
  return (
    <section className="lore-context-result attempt-lore" aria-label={'요청에 포함된 로어'}>
      {heading && (
        <h4>{`포함된 로어${Number(confirmed.length) === 0 ? '' : `, ${formatNumber(Number(confirmed.length))}건`}`}</h4>
      )}
      {!lore ? (
        <p className="muted">{'이 요청에는 로어 포함 기록이 없어요.'}</p>
      ) : (
        <>
          {showSelection && lore.selection && (
            <p className="muted">
              {`자동 선별, 대상 ${formatNumber(lore.selection.total)}, 판단 ${formatNumber(lore.selection.evaluated)}, 선택 ${formatNumber(lore.selection.selected)}${Number(lore.selection.failed ?? 0) === 0 ? '' : `, 실패 ${formatNumber(Number(lore.selection.failed ?? 0))}건`}`}
            </p>
          )}
          {confirmed.length ? (
            <RequestLoreEntries entries={confirmed} />
          ) : (
            <p className="muted">
              {lore.status === 'complete'
                ? '이 요청에 추가로 첨부한 로어가 없어요.'
                : '포함을 확인한 로어가 없어요.'}
            </p>
          )}
          {lore.status === 'partial' && <p className="muted">{partialLoreNote}</p>}
          {uncertain.length > 0 && (
            <details>
              <summary>{`포함 여부 미확인: ${formatNumber(Number(uncertain.length))}건`}</summary>
              <RequestLoreEntries entries={uncertain} />
            </details>
          )}
        </>
      )}
    </section>
  );
}

export function AttemptDetail({ attempt, label }: { attempt: Attempt; label: string }) {
  const lore = (attempt.request as { requestLore?: RequestLore } | null)?.requestLore;
  const confirmedLoreCount =
    lore?.entries.filter((entry) => entry.delivery !== 'unverified').length ?? 0;
  return (
    <section className="attempt-detail-body" aria-label={`${label} ${attempt.modelId} 호출 상세`}>
      {attempt.error && (
        <p className="error" role="alert">
          {attempt.error}
        </p>
      )}
      <CacheUsage attempt={attempt} />
      <AttemptPricing attempt={attempt} />
      {lore && (
        <details className="attempt-lore-fold">
          <summary>
            {confirmedLoreCount > 0
              ? `포함된 로어 (${formatNumber(confirmedLoreCount)}건)`
              : '포함된 로어 확인'}
          </summary>
          <RequestLoreView lore={lore} heading={false} />
        </details>
      )}
      <AttemptRaw attempt={attempt} />
    </section>
  );
}
