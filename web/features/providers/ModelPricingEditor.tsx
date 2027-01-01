import { useEffect, useRef, useState } from 'react';
import { formatNumber, formatDate } from '../../lib/format.js';
import { protocolServiceTiers } from '../../../core/model-capabilities.js';
import {
  isJudgmentOnlyProtocol,
  supportsBatchExecution,
  type Connection,
  type ModelPreset,
} from '../../../core/product.js';
import type { PricingSnapshot } from '../../../core/pricing-types.js';
import {
  resolveModelPricing,
  validateJudgmentPricing,
  validateModelPricing,
} from '../../../core/model-pricing.js';
import {
  JUDGMENT_PROTOCOLS,
  judgmentPricingRates,
  type JudgmentProtocol,
  judgmentPricingSnapshot,
  type JudgmentPriceTarget,
  type JudgmentPricing,
} from '../../../core/judgment-settings.js';
import { ToggleRow } from '../../ui/ToggleRow.js';
import {
  asyncExecutionLabel,
  formatUsd,
  pricingRateLabels,
  pricingNote,
  serviceTierLabel,
} from './pricing-display.js';
import {
  hasAnyRate,
  pricingDraft,
  pricingPayload,
  type ModelDraft,
  type RateDraft,
} from './provider-model-draft.js';
import './model-pricing.css';

const primaryRates = ['input', 'cacheRead', 'cacheWrite', 'output'] as const;

function halfRate(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) return '';
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed) || parsed < 0) return '';
  return String(Number((parsed * 0.5).toPrecision(12)));
}

function halfRates(rates: RateDraft): RateDraft {
  return {
    input: halfRate(rates.input),
    cacheRead: halfRate(rates.cacheRead),
    cacheWrite: halfRate(rates.cacheWrite),
    output: halfRate(rates.output),
    cacheWrite1h: halfRate(rates.cacheWrite1h),
  };
}

function PricingSummary({
  snapshot,
  context = 'current',
  rateKeys,
  emptyMessage,
}: {
  snapshot: PricingSnapshot | undefined;
  context?: 'current' | 'attempt';
  rateKeys?: readonly (keyof RateDraft)[];
  emptyMessage?: string;
}) {
  if (!snapshot)
    return (
      <p className="muted">
        {emptyMessage ?? '요금 정보가 없어요. 직접 입력하면 추정 비용을 볼 수 있어요.'}
      </p>
    );
  const keys = rateKeys ?? [
    ...primaryRates,
    ...(snapshot.rates.cacheWrite1h !== undefined ? ['cacheWrite1h' as const] : []),
  ];
  const notes = snapshot.source === 'manual' && context === 'current' ? [] : snapshot.notes;
  return (
    <div className="model-pricing-summary">
      <p className="ui-meta-row">
        {!JUDGMENT_PROTOCOLS.includes(snapshot.protocol as JudgmentProtocol) && (
          <span>
            {context === 'attempt' ? '호출에 고정된 등급' : '현재 적용 등급'}:{' '}
            <strong>{serviceTierLabel(snapshot.serviceTier)}</strong>
          </span>
        )}
        <span>
          {snapshot.source === 'manual'
            ? '직접 입력 요금'
            : snapshot.source === 'catalog'
              ? '프로바이더 목록 요금'
              : '공식 요금'}
        </span>
      </p>
      <small className="ui-meta-row">
        <span>
          {snapshot.source === 'manual' && context === 'current'
            ? `기준일: ${formatDate(snapshot.checkedAt, {
                year: 'numeric',
                month: '2-digit',
                day: '2-digit',
                timeZone: 'UTC',
              })}`
            : `${snapshot.source === 'manual' ? '요금 고정일' : '확인일'}: ${formatDate(
                snapshot.checkedAt,
                {
                  year: 'numeric',
                  month: '2-digit',
                  day: '2-digit',
                  timeZone: 'UTC',
                }
              )}`}
        </span>
        {snapshot.sourceUrl && (
          <>
            <a href={snapshot.sourceUrl} target="_blank" rel="noreferrer">
              {'요금 출처'}
            </a>
          </>
        )}
      </small>
      <strong className="model-pricing-unit">{'USD / 100만 토큰'}</strong>
      <dl
        className="model-pricing-rates"
        aria-label={context === 'attempt' ? '호출에 고정된 기준 요금' : '현재 적용 토큰 요금'}
      >
        {keys.map((key) => {
          const current = snapshot.rates[key];
          const standard = snapshot.standardRates?.[key];
          const saving =
            typeof current === 'number' &&
            typeof standard === 'number' &&
            standard > 0 &&
            current < standard
              ? (1 - current / standard) * 100
              : undefined;
          return (
            <div key={key}>
              <dt>{pricingRateLabels[key]}</dt>
              <dd>
                {formatUsd(current)}
                {saving !== undefined && (
                  <small>
                    {`Standard 대비 ${formatNumber(saving, { maximumFractionDigits: 1 })}% 낮음`}
                  </small>
                )}
              </dd>
            </div>
          );
        })}
      </dl>
      {snapshot.longContext && (
        <p className="muted">
          {`입력 토큰이 ${formatNumber(snapshot.longContext.aboveInputTokens)}개를 넘으면 장문 요금이 적용돼요.`}
        </p>
      )}
      {notes.length > 0 && (
        <ul className="model-pricing-notes">
          {notes.map((note, index) => (
            <li key={`${index}:${note}`}>{pricingNote(note)}</li>
          ))}
        </ul>
      )}
    </div>
  );
}

function RateInputs({
  rates,
  label,
  onChange,
  keys,
}: {
  rates: RateDraft;
  label: string;
  onChange: (rates: RateDraft) => void;
  keys?: readonly (keyof RateDraft)[];
}) {
  const field = (key: keyof RateDraft) => (
    <label key={key}>
      {pricingRateLabels[key]}
      <input
        type="number"
        min={0}
        step="any"
        inputMode="decimal"
        aria-label={`${label} ${pricingRateLabels[key]} 요금`}
        placeholder={'미확인'}
        value={rates[key]}
        onChange={(event) => onChange({ ...rates, [key]: event.target.value })}
      />
    </label>
  );
  return (
    <fieldset className="model-pricing-inputs">
      <legend>{`${label} (USD / 100만 토큰)`}</legend>
      <div className="model-pricing-input-grid">{(keys ?? primaryRates).map(field)}</div>
      {!keys && (
        <details className="model-pricing-optional" open={rates.cacheWrite1h !== '' || undefined}>
          <summary>{'1시간 캐시 쓰기 요금'}</summary>
          {field('cacheWrite1h')}
        </details>
      )}
    </fieldset>
  );
}

export function ModelPricingEditor({
  value,
  connection,
  onChange,
  session = '',
  openSignal = 0,
}: {
  value: ModelDraft;
  connection: Connection | undefined;
  onChange: (pricing: ModelDraft['pricing']) => void;
  session?: string;
  openSignal?: number;
}) {
  const detailsRef = useRef<HTMLDetailsElement>(null);
  const lastOpenSignal = useRef(openSignal);
  const [open, setOpen] = useState(false);
  const [openedSession, setOpenedSession] = useState(session);
  if (openedSession !== session) {
    setOpenedSession(session);
    setOpen(false);
  }
  useEffect(() => {
    if (openSignal <= 0 || openSignal === lastOpenSignal.current) return;
    lastOpenSignal.current = openSignal;
    setOpen(true);
    requestAnimationFrame(() => {
      detailsRef.current?.scrollIntoView({ block: 'nearest' });
    });
  }, [openSignal]);
  if (connection?.protocol === 'codex-app-server-v1') return null;
  const judgmentOnly = isJudgmentOnlyProtocol(connection?.protocol);
  const draft = value.pricing;
  let snapshot: PricingSnapshot | undefined;
  let error = '';
  try {
    const pricing = validateModelPricing(pricingPayload(draft));
    if (connection && value.modelId)
      snapshot = resolveModelPricing(
        {
          modelId: value.modelId,
          serviceTier: (value.serviceTier || undefined) as ModelPreset['serviceTier'],
          cacheTtl: (value.cacheTtl || undefined) as ModelPreset['cacheTtl'],
          pricing,
          executionMode: value.executionMode,
        },
        connection
      );
  } catch {
    error =
      '요금은 0 이상, 장문 기준은 양의 정수로 입력해 주세요. 출처는 HTTPS 주소와 유효한 확인일을 사용해요.';
  }
  const longInput = (
    key: 'longContext' | 'flexLongContext' | 'batchLongContext',
    label: string
  ) => (
    <details
      className="model-pricing-optional"
      open={draft[key].aboveInputTokens !== '' || undefined}
    >
      <summary>{`${label} 장문 요금`}</summary>
      <label>
        {'적용 기준 입력 토큰 초과'}
        <input
          type="number"
          min={1}
          step={1}
          aria-label={`${label} 장문 요금 기준 입력 토큰`}
          value={draft[key].aboveInputTokens}
          placeholder={'사용하지 않음'}
          onChange={(event) =>
            onChange({ ...draft, [key]: { ...draft[key], aboveInputTokens: event.target.value } })
          }
        />
      </label>
      {draft[key].aboveInputTokens !== '' && (
        <RateInputs
          label={`${label} 장문`}
          rates={draft[key].rates}
          onChange={(rates) => onChange({ ...draft, [key]: { ...draft[key], rates } })}
        />
      )}
    </details>
  );
  return (
    <details
      ref={detailsRef}
      className="model-pricing full"
      data-testid="model-pricing-editor"
      open={open}
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary>{'요금과 추정 비용'}</summary>
      <div className="model-pricing-body">
        <label>
          {'요금 기준'}
          <select
            aria-label={'요금 기준'}
            value={draft.mode}
            onChange={(event) =>
              onChange({ ...draft, mode: event.target.value as 'official' | 'manual' })
            }
          >
            <option value="official">{'모델 목록 요금 사용'}</option>
            <option value="manual">{'요금 직접 입력'}</option>
          </select>
        </label>
        {draft.mode === 'manual' && (
          <>
            <RateInputs
              rates={draft.rates}
              keys={judgmentOnly ? (['input', 'output'] as const) : undefined}
              label={judgmentOnly ? '판단 모델' : 'Standard'}
              onChange={(rates) => onChange({ ...draft, rates })}
            />
            {!judgmentOnly && longInput('longContext', 'Standard')}
            {!judgmentOnly &&
              (protocolServiceTiers(connection?.protocol ?? 'openai-responses-v1')?.includes(
                'flex'
              ) ||
                draft.flexEnabled) && (
                <>
                  <ToggleRow
                    label={'Flex 요금 직접 입력'}
                    checked={draft.flexEnabled}
                    onChange={(flexEnabled) => onChange({ ...draft, flexEnabled })}
                  />
                  {draft.flexEnabled && (
                    <RateInputs
                      rates={draft.flexRates}
                      label="Flex"
                      onChange={(flexRates) => onChange({ ...draft, flexRates })}
                    />
                  )}
                  {draft.flexEnabled && longInput('flexLongContext', 'Flex')}
                </>
              )}
            {!judgmentOnly && supportsBatchExecution(connection) && (
              <>
                <ToggleRow
                  label={
                    connection?.protocol === 'vertex-gemini-v1'
                      ? 'Deferred 요금 직접 입력'
                      : 'Batch 요금 직접 입력'
                  }
                  checked={draft.batchEnabled}
                  onChange={(batchEnabled) => onChange({ ...draft, batchEnabled })}
                />
                {draft.batchEnabled && (
                  <>
                    {hasAnyRate(draft.rates) && (
                      <div className="model-pricing-quick-actions">
                        <button
                          type="button"
                          className="secondary"
                          onClick={() =>
                            onChange({
                              ...draft,
                              batchRates: halfRates(draft.rates),
                              ...(draft.longContext.aboveInputTokens.trim() !== ''
                                ? {
                                    batchLongContext: {
                                      aboveInputTokens: draft.longContext.aboveInputTokens,
                                      rates: halfRates(draft.longContext.rates),
                                    },
                                  }
                                : {}),
                            })
                          }
                        >
                          {'Standard의 50%로 채우기'}
                        </button>
                      </div>
                    )}
                    <RateInputs
                      label={asyncExecutionLabel(connection?.protocol)}
                      rates={draft.batchRates}
                      onChange={(batchRates) => onChange({ ...draft, batchRates })}
                    />
                    {longInput('batchLongContext', asyncExecutionLabel(connection?.protocol))}
                  </>
                )}
              </>
            )}
            <label>
              {'요금 출처 URL'}
              <input
                type="url"
                value={draft.sourceUrl}
                placeholder="https://"
                onChange={(event) => onChange({ ...draft, sourceUrl: event.target.value })}
              />
            </label>
            <label>
              {'요금 확인일'}
              <input
                type="date"
                value={draft.checkedAt.slice(0, 10)}
                onChange={(event) => onChange({ ...draft, checkedAt: event.target.value })}
              />
            </label>
            <small>{'요금을 모르면 비워 두고, 무료일 때만 0을 입력해 주세요.'}</small>
            <button type="button" className="secondary" onClick={() => onChange(pricingDraft())}>
              {'모델 목록 요금으로 복원'}
            </button>
          </>
        )}
        {error ? (
          <p className="error" role="alert">
            {error}
          </p>
        ) : (
          <PricingSummary
            snapshot={snapshot}
            rateKeys={judgmentOnly ? (['input', 'output'] as const) : undefined}
            emptyMessage={
              draft.mode === 'manual' &&
              !judgmentOnly &&
              supportsBatchExecution(connection) &&
              value.executionMode === 'batch' &&
              !draft.batchEnabled
                ? `${asyncExecutionLabel(connection?.protocol)} 요금 직접 입력을 켜면 추정 비용을 볼 수 있어요.`
                : undefined
            }
          />
        )}
      </div>
    </details>
  );
}

export function judgmentPricingPayload(
  provider: JudgmentPriceTarget['provider'],
  draft: ModelDraft['pricing']
): { pricing?: JudgmentPricing } | null {
  const pricing = pricingPayload({
    ...draft,
    mode: 'manual',
    flexEnabled: false,
    batchEnabled: false,
    longContext: { ...draft.longContext, aboveInputTokens: '' },
  });
  if (pricing.mode !== 'manual') return null;
  const keys = judgmentPricingRates(provider);
  const rates = Object.fromEntries(
    (['input', 'cacheRead', 'cacheWrite', 'output'] as const).map((key) => [
      key,
      keys.includes(key) ? pricing.rates[key] : null,
    ])
  ) as JudgmentPricing['rates'];
  if (keys.every((key) => rates[key] === null) && !pricing.sourceUrl && !pricing.checkedAt)
    return {};
  try {
    return { pricing: validateJudgmentPricing({ ...pricing, rates }, provider) };
  } catch {
    return null;
  }
}

export function JudgmentPricingEditor({
  target,
  value,
  onChange,
}: {
  target: JudgmentPriceTarget;
  value: ModelDraft['pricing'];
  onChange: (pricing: ModelDraft['pricing']) => void;
}) {
  const keys = judgmentPricingRates(target.provider);
  const payload = judgmentPricingPayload(target.provider, value);
  return (
    <details className="model-pricing full" data-testid="judgment-pricing-editor">
      <summary>{'요금과 추정 비용'}</summary>
      <div className="model-pricing-body">
        <RateInputs
          rates={value.rates}
          keys={keys}
          label={'판단 프로바이더'}
          onChange={(rates) => onChange({ ...value, rates })}
        />
        <label>
          {'요금 출처 URL'}
          <input
            type="url"
            value={value.sourceUrl}
            placeholder="https://"
            onChange={(event) => onChange({ ...value, sourceUrl: event.target.value })}
          />
        </label>
        <label>
          {'요금 확인일'}
          <input
            type="date"
            value={value.checkedAt.slice(0, 10)}
            onChange={(event) => onChange({ ...value, checkedAt: event.target.value })}
          />
        </label>
        <small>
          {
            '판단 호출이 보고한 토큰 사용량에 적용해요. 모르는 요금은 비워 두고, 무료로 확인한 항목만 0을 입력해 주세요. 저장만으로는 지난 판단 호출의 비용이 바뀌지 않고, 도우미에게 요청하면 요금이 없던 지난 호출을 채울 수 있어요.'
          }
        </small>
        {payload === null ? (
          <p className="error" role="alert">
            {
              '요금을 하나 이상 0 이상으로 입력해 주세요. 출처는 HTTPS 주소와 유효한 확인일을 사용해요.'
            }
          </p>
        ) : (
          <PricingSummary
            rateKeys={keys}
            snapshot={judgmentPricingSnapshot(target, payload.pricing)}
          />
        )}
      </div>
    </details>
  );
}
