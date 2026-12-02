import { formatNumber, formatDate } from '../../lib/format.js';
import { useState } from 'react';
import type { Attempt } from '../../../core/product.js';
import type { RequestLore } from '../../../core/request-lore.js';
import { providerCacheUsage } from '../../../core/provider-cache-usage.js';
import { formatUsd, pricingRateLabels, pricingNote } from './pricing-display.js';
import { RequestLoreEntries } from '../story/RequestLoreEntries.js';
import { CopyTextButton } from '../story/TaskHistory.js';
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
      <div className="form-actions">
        <button
          type="button"
          className="secondary"
          aria-expanded={open}
          onClick={() => setOpen((old) => !old)}
        >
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

function estimateText(estimate: Attempt['estimatedCost']) {
  if (estimate?.status === 'estimated' && estimate.usd !== null) return formatUsd(estimate.usd);
  if (estimate && estimate.subtotalUsd > 0)
    return `확인된 금액 합계 ${formatUsd(estimate.subtotalUsd)}, 미확인 항목 ${formatNumber(Number(1))}회 포함`;
  return '미확인';
}

function AttemptPricing({ attempt }: { attempt: Attempt }) {
  const estimate = attempt.estimatedCost;
  return (
    <section className="attempt-pricing" aria-label={'호출 추정 비용'}>
      {attempt.costUsd !== null && <p>{`프로바이더 보고 비용: ${formatUsd(attempt.costUsd)}`}</p>}
      <p>
        <strong>{`추정 비용: ${estimateText(estimate)}`}</strong>
      </p>
      {attempt.pricingSnapshot ? (
        <>
          <p>
            {`호출에 고정된 등급: ${attempt.pricingSnapshot.serviceTier}, 요금 기준일: ${formatDate(new Date(attempt.pricingSnapshot.checkedAt), { timeZone: 'UTC' })}`}
          </p>
          <p className="ui-meta-row">
            <span>
              {attempt.pricingSnapshot.source === 'manual'
                ? '직접 입력 요금'
                : attempt.pricingSnapshot.source === 'catalog'
                  ? '프로바이더 목록 요금'
                  : '공식 요금'}
            </span>
            {attempt.pricingSnapshot.sourceUrl && (
              <a href={attempt.pricingSnapshot.sourceUrl} target="_blank" rel="noreferrer">
                {'요금 출처'}
              </a>
            )}
          </p>
          {attempt.pricingSnapshot.notes.length > 0 && (
            <ul className="model-pricing-notes">
              {attempt.pricingSnapshot.notes.map((note, index) => (
                <li key={`${index}:${note}`}>{pricingNote(note)}</li>
              ))}
            </ul>
          )}
        </>
      ) : (
        (!estimate || estimate.status === 'unavailable') && (
          <p className="muted">{'이 호출에 고정된 요금이 없어 추정 비용을 확인할 수 없어요.'}</p>
        )
      )}
      {attempt.pricingStartedAt && (
        <small>
          {`호출 기준 시각: ${formatDate(new Date(attempt.pricingStartedAt), {
            dateStyle: 'medium',
            timeStyle: 'short',
          })}`}
        </small>
      )}
      {estimate && estimate.lines.length > 0 && (
        <div className="table-scroll">
          <table aria-label={'호출 추정 비용 계산 내역'}>
            <thead>
              <tr>
                <th>{'항목'}</th>
                <th>{'프로바이더 토큰'}</th>
                <th>{'USD / 100만 토큰'}</th>
                <th>{'추정 비용'}</th>
              </tr>
            </thead>
            <tbody>
              {estimate.lines.map((line) => (
                <tr key={line.kind}>
                  <th>{pricingRateLabels[line.kind]}</th>
                  <td>{line.tokens === null ? '미확인' : formatNumber(line.tokens)}</td>
                  <td>{formatUsd(line.rate)}</td>
                  <td>{formatUsd(line.usd)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {estimate && estimate.notes.length > 0 && (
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
  if (!usage) return null;
  return (
    <p className="muted">
      {`프로바이더 보고 캐시 토큰, 읽기 ${usage.readTokens === null ? '미확인' : formatNumber(usage.readTokens)} / 쓰기 ${usage.writeTokens === null ? '미확인' : formatNumber(usage.writeTokens)}`}
      {usage.write5mTokens !== undefined && (
        <span>
          {' '}
          {`, 5분 쓰기 ${
            usage.write5mTokens === null ? '미확인' : formatNumber(usage.write5mTokens)
          } / 60분 쓰기 ${
            usage.write1hTokens == null ? '미확인' : formatNumber(usage.write1hTokens)
          }`}
        </span>
      )}
    </p>
  );
}

export function RequestLoreView({
  lore,
  heading = true,
}: {
  lore?: RequestLore | null;
  heading?: boolean;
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
          {confirmed.length ? (
            <RequestLoreEntries entries={confirmed} />
          ) : (
            <p className="muted">
              {lore.status === 'complete'
                ? '이 요청에 추가로 첨부한 로어가 없어요.'
                : '포함을 확인한 로어가 없어요.'}
            </p>
          )}
          {lore.status === 'partial' && (
            <p className="muted">
              {'스크립트나 프롬프트에서 변형된 자료는 포함 여부를 정확히 확인하지 못할 수 있어요.'}
            </p>
          )}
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
  return (
    <section className="attempt-detail-body" aria-label={`${label} ${attempt.modelId} 호출 상세`}>
      <CacheUsage attempt={attempt} />
      {lore && <RequestLoreView lore={lore} />}
      <AttemptPricing attempt={attempt} />
      <AttemptRaw attempt={attempt} />
    </section>
  );
}
