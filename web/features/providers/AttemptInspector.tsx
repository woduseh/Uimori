import { formatNumber, formatDate } from '../../lib/format.js';
import { useState } from 'react';
import type { Attempt } from '../../../core/product.js';
import type { PrefixFingerprint } from '../../../core/prefix-fingerprint.js';
import type { RequestLore } from '../../../core/request-lore.js';
import type { TracePrefixXray } from '../../../core/task-trace.js';
import { providerCacheUsage } from '../../../core/provider-cache-usage.js';
import { formatUsd, pricingRateLabels, pricingNote, serviceTierLabel } from './pricing-display.js';
import { partialLoreNote, RequestLoreEntries } from '../story/RequestLoreEntries.js';
import { CopyTextButton } from '../story/TaskHistory.js';
import {
  formatByteSize,
  formatDurationMs,
  formatPrefixBlockLabel,
  formatShare,
  prefixDiffReasonLabel,
} from '../story/task-trace.js';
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
            {`호출에 고정된 등급: ${serviceTierLabel(attempt.pricingSnapshot.serviceTier)}, 요금 기준일: ${formatDate(new Date(attempt.pricingSnapshot.checkedAt), { timeZone: 'UTC' })}`}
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

type AttemptTimingDiagnostic = {
  elapsedMs?: number | null;
  firstByteMs?: number | null;
  firstTextMs?: number | null;
  firstThoughtMs?: number | null;
  streamMs?: number | null;
};

function readNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

function AttemptXray({
  attempt,
  xray,
  timing,
  cachedInputTokens,
}: {
  attempt: Attempt;
  xray?: TracePrefixXray | null;
  timing?: AttemptTimingDiagnostic;
  cachedInputTokens?: number | null;
}) {
  const requestObj = attempt.request as {
    protocol?: unknown;
    prefixFingerprint?: PrefixFingerprint;
  } | null;
  const responseObj = attempt.response as { executionDiagnostic?: AttemptTimingDiagnostic } | null;
  const fingerprint = requestObj?.prefixFingerprint ?? null;
  const diag = responseObj?.executionDiagnostic;
  const elapsedMs = readNumber(timing?.elapsedMs ?? diag?.elapsedMs);
  const firstByteMs = readNumber(timing?.firstByteMs ?? diag?.firstByteMs);
  const firstTextMs = readNumber(timing?.firstTextMs ?? diag?.firstTextMs);
  const firstThoughtMs = readNumber(timing?.firstThoughtMs ?? diag?.firstThoughtMs);
  const streamMs = readNumber(timing?.streamMs ?? diag?.streamMs);
  const hasTiming =
    elapsedMs !== null ||
    firstByteMs !== null ||
    firstTextMs !== null ||
    firstThoughtMs !== null ||
    streamMs !== null ||
    xray?.startGapMs != null ||
    xray?.idleGapMs != null;

  if (!hasTiming && !xray?.diff && !fingerprint) return null;

  const diff = xray?.diff ?? null;
  const inputTokens = readNumber(attempt.inputTokens);
  const cacheReadTokens =
    cachedInputTokens !== undefined
      ? readNumber(cachedInputTokens)
      : readNumber(providerCacheUsage(requestObj?.protocol, attempt.rawUsage)?.readTokens);
  const prefixMatched =
    diff !== null &&
    (diff.reason === 'identical' || diff.reason === 'appended' || diff.matchRatio >= 0.9);
  const lowProviderCacheHit =
    prefixMatched &&
    inputTokens !== null &&
    inputTokens > 0 &&
    cacheReadTokens !== null &&
    cacheReadTokens / inputTokens < 0.2;
  return (
    <section
      className="attempt-xray"
      data-testid="attempt-xray"
      aria-label={'프롬프트 캐시 및 지연 X-Ray'}
    >
      <h4>{'프롬프트 캐시 및 지연 X-Ray'}</h4>
      {hasTiming && (
        <dl className="attempt-xray-metrics">
          {elapsedMs !== null && (
            <div>
              <dt>{'전체 소요'}</dt>
              <dd>{formatDurationMs(elapsedMs)}</dd>
            </div>
          )}
          {firstTextMs !== null && (
            <div>
              <dt>{'첫 글자 (TTFT)'}</dt>
              <dd>{formatDurationMs(firstTextMs)}</dd>
            </div>
          )}
          {firstByteMs !== null && (
            <div>
              <dt>{'첫 응답 헤더'}</dt>
              <dd>{formatDurationMs(firstByteMs)}</dd>
            </div>
          )}
          {firstThoughtMs !== null && (
            <div>
              <dt>{'첫 생각'}</dt>
              <dd>{formatDurationMs(firstThoughtMs)}</dd>
            </div>
          )}
          {streamMs !== null && (
            <div>
              <dt>{'스트림 전송'}</dt>
              <dd>{formatDurationMs(streamMs)}</dd>
            </div>
          )}
          {xray?.startGapMs != null && (
            <div>
              <dt>{'직전 시작 간격'}</dt>
              <dd>
                <span>{formatDurationMs(xray.startGapMs)}</span>
                <small>{'암묵적 캐시 TTL 기준'}</small>
              </dd>
            </div>
          )}
          {xray?.idleGapMs != null && (
            <div>
              <dt>{'직전 유휴 간격'}</dt>
              <dd>{formatDurationMs(xray.idleGapMs)}</dd>
            </div>
          )}
        </dl>
      )}
      {diff && (
        <div
          className="attempt-xray-diff"
          data-reason={diff.reason}
          data-testid="attempt-xray-diff"
        >
          <p className="attempt-xray-diff-headline">
            <strong>
              {`${xray?.previousSameRun ? '같은 턴 도구 루프' : '직전 턴'} 대비 프리픽스 ${formatShare(diff.matchedBytes, diff.currentBytes)} 일치`}
            </strong>
            <span className="trace-quiet">
              {`(${formatNumber(diff.matchedBlocks)}/${formatNumber(diff.currentBlocks)} 블록, ${formatByteSize(diff.matchedBytes)} / ${formatByteSize(diff.currentBytes)})`}
            </span>
          </p>
          {diff.reason === 'identical' ? (
            <p className="muted">{'직전 호출과 프리픽스 해시가 완전히 일치해요.'}</p>
          ) : diff.reason === 'appended' ? (
            <p className="muted">
              {`앞선 프리픽스를 모두 유지하고 #${formatNumber((diff.divergedAtIndex ?? 0) + 1)} ${formatPrefixBlockLabel(diff.divergedBlockId, diff.divergedKey)}부터 새 내용이 이어졌어요.`}
            </p>
          ) : (
            <p className="attempt-xray-divergence">
              <span>
                {`최초 분기: #${formatNumber((diff.divergedAtIndex ?? 0) + 1)} ${formatPrefixBlockLabel(diff.divergedBlockId ?? diff.previousBlockId, diff.divergedKey ?? diff.previousKey)} (${prefixDiffReasonLabel(diff.reason)})`}
              </span>
              {(diff.previousHash || diff.currentHash) && (
                <code>{`${diff.previousHash ?? '없음'} → ${diff.currentHash ?? '없음'}`}</code>
              )}
            </p>
          )}
          {lowProviderCacheHit && (
            <p className="attempt-xray-cache-note" data-testid="attempt-xray-low-cache-note">
              {
                '프롬프트 프리픽스는 일치하지만 프로바이더 캐시 적중이 낮아요. 직전 시작 간격(암묵적 캐시 TTL) 경과나 프로바이더 레플리카 분산 때문일 수 있어요.'
              }
            </p>
          )}
        </div>
      )}
      {fingerprint && fingerprint.blocks.length > 0 && (
        <details className="attempt-xray-blocks">
          <summary>
            {`프리픽스 블록 해시 (${formatNumber(fingerprint.blocks.length)}개, ${formatByteSize(fingerprint.totalBytes)})`}
          </summary>
          <p className="muted">
            {'원문, 초안, API 키는 보관하지 않고 구조 키, 바이트 크기, SHA-256 해시만 비교해요.'}
          </p>
          <div className="table-scroll">
            <table aria-label={'프리픽스 블록 해시 목록'}>
              <thead>
                <tr>
                  <th scope="col">{'#'}</th>
                  <th scope="col">{'블록'}</th>
                  <th scope="col">{'역할'}</th>
                  <th scope="col">{'크기'}</th>
                  <th scope="col">{'블록 해시'}</th>
                  <th scope="col">{'상태'}</th>
                </tr>
              </thead>
              <tbody>
                {fingerprint.blocks.map((block, index) => {
                  const status =
                    diff === null
                      ? 'recorded'
                      : diff.divergedAtIndex === null || index < diff.divergedAtIndex
                        ? 'match'
                        : index === diff.divergedAtIndex
                          ? diff.reason === 'appended'
                            ? 'appended'
                            : 'diverged'
                          : 'after';
                  return (
                    <tr key={`${index}:${block.key}`} data-prefix-status={status}>
                      <td data-cell="index" data-label={'#'}>
                        {formatNumber(index + 1)}
                      </td>
                      <td data-cell="block" data-label={'블록'}>
                        <code>{formatPrefixBlockLabel(block.blockId, block.key)}</code>
                      </td>
                      <td data-cell="role" data-label={'역할'}>
                        {block.role ?? block.kind}
                      </td>
                      <td data-cell="size" data-label={'크기'}>
                        {formatByteSize(block.bytes)}
                      </td>
                      <td data-cell="hash" data-label={'블록 해시'}>
                        <code>{block.hash}</code>
                      </td>
                      <td data-cell="status" data-label={'상태'}>
                        {status === 'match'
                          ? '일치'
                          : status === 'appended'
                            ? '꼬리 추가'
                            : status === 'diverged'
                              ? '최초 분기'
                              : status === 'after'
                                ? '이후'
                                : '기록됨'}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </details>
      )}
    </section>
  );
}

export function AttemptDetail({
  attempt,
  label,
  xray,
  timing,
  cachedInputTokens,
}: {
  attempt: Attempt;
  label: string;
  xray?: TracePrefixXray | null;
  timing?: AttemptTimingDiagnostic;
  cachedInputTokens?: number | null;
}) {
  const lore = (attempt.request as { requestLore?: RequestLore } | null)?.requestLore;
  return (
    <section className="attempt-detail-body" aria-label={`${label} ${attempt.modelId} 호출 상세`}>
      <CacheUsage attempt={attempt} />
      <AttemptXray
        attempt={attempt}
        xray={xray}
        timing={timing}
        cachedInputTokens={cachedInputTokens}
      />
      {lore && <RequestLoreView lore={lore} />}
      <AttemptPricing attempt={attempt} />
      <AttemptRaw attempt={attempt} />
    </section>
  );
}
