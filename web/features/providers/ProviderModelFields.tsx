import { formatNumber } from '../../lib/format.js';
import { ToggleRow } from '../../ui/ToggleRow.js';
import { asyncExecutionLabel, serviceTierLabel } from './pricing-display.js';
import { parseVertexEndpoint } from '../../../core/vertex-location.js';
import { useEffect, useRef } from 'react';
import {
  isGeminiProtocol,
  isJudgmentOnlyProtocol,
  supportsBatchExecution,
  type Connection,
} from '../../../core/product.js';
import {
  MODEL_FAMILY_CHOICES,
  effectiveModelFamily,
  modelFamilyOptionKeys,
} from '../../../core/model-family.js';
import { PROTOCOL_OPTION_VALUES, protocolServiceTiers } from '../../../core/model-capabilities.js';
import {
  maxOutputTokensWireField,
  modelHints,
  verbosityWireField,
} from '../../../core/model-hints.js';
import {
  hasAnyRate,
  modelDraftError,
  providerOptionsDraftError,
  selectModelFamily,
  type ModelDraft,
} from './provider-model-draft.js';
import { strengthLabel, ModelOptionSelect, ThinkingSelect } from './ProviderModelFieldControls.js';
import { ProviderModelAdvancedSection } from './ProviderModelAdvancedSection.js';

export function ProviderModelFields({
  value,
  onChange,
  connection,
  section,
  session,
  pricingOpenSignal = 0,
  onOpenPricing,
}: {
  section: 'basic' | 'advanced';
  session: string;
  value: ModelDraft;
  onChange: (value: ModelDraft) => void;
  connection: Connection | undefined;
  pricingOpenSignal?: number;
  onOpenPricing?: () => void;
}) {
  const protocol = connection?.protocol;
  const judgmentOnly = isJudgmentOnlyProtocol(protocol);
  const batchAvailable = supportsBatchExecution(connection);
  const vertex = protocol === 'vertex-gemini-v1',
    codex = protocol === 'codex-app-server-v1';
  const family = connection
    ? effectiveModelFamily(connection.protocol, value.modelId, value.modelFamily)
    : undefined;
  const keys = protocol ? modelFamilyOptionKeys(protocol, family) : [];
  const sends = (key: string) => keys.includes(key);
  const hints = connection ? modelHints(connection, value.modelId, value.modelFamily) : undefined;
  const capability = hints?.capability;
  const optionsError = connection && value.modelId ? modelDraftError(value, connection) : null;
  const vertexLocation =
    vertex && connection ? parseVertexEndpoint(connection.endpoint)?.location : undefined;
  const vertexNonGlobal = vertex && vertexLocation !== 'global';
  const vertexDeferredLocationError =
    vertexNonGlobal && value.executionMode === 'batch'
      ? 'Vertex Deferred 실행은 위치가 global인 연결에서만 사용할 수 있어요.'
      : null;
  const batchPricingMissing =
    batchAvailable &&
    value.executionMode === 'batch' &&
    !vertexDeferredLocationError &&
    (value.pricing.mode !== 'manual' ||
      !value.pricing.batchEnabled ||
      !hasAnyRate(value.pricing.batchRates));
  const executionModeRef = useRef<HTMLSelectElement>(null);
  useEffect(() => {
    executionModeRef.current?.setCustomValidity(vertexDeferredLocationError ?? '');
  }, [vertexDeferredLocationError]);
  const bottomOptionsError =
    optionsError && optionsError !== vertexDeferredLocationError ? optionsError : null;
  const supportsProviderOptions =
    protocol !== undefined &&
    !judgmentOnly &&
    protocol !== 'codex-app-server-v1' &&
    protocol !== 'fixture-sse-v1';
  const providerOptionsError =
    connection && supportsProviderOptions ? providerOptionsDraftError(value, connection) : null;
  const providerOptionsRef = useRef<HTMLTextAreaElement>(null);
  const shownOptionsError = providerOptionsError ? providerOptionsError : '';
  useEffect(() => {
    providerOptionsRef.current?.setCustomValidity(shownOptionsError);
  }, [shownOptionsError]);
  const update = (next: Partial<ModelDraft>) => onChange({ ...value, ...next });
  const showVerbosity = sends('verbosity') || Boolean(value.verbosity);
  const verbosityWire = protocol ? verbosityWireField(protocol) : undefined;
  const maxOutputWire = protocol ? maxOutputTokensWireField(protocol) : undefined;
  return (
    <>
      <div
        className="provider-model-section full"
        data-model-section="basic"
        hidden={section !== 'basic'}
      >
        <label className="full">
          {'모델 ID'}
          <input
            aria-label={'모델 ID'}
            required
            value={value.modelId}
            onChange={(event) => onChange({ ...value, modelId: event.target.value })}
          />
        </label>
        {connection && protocol === 'vercel-chat-v1' && (
          <label className="full">
            {'모델 계열'}
            <select
              aria-label={'모델 계열'}
              value={value.modelFamily}
              onChange={(event) =>
                onChange(
                  selectModelFamily(
                    value,
                    event.target.value as ModelDraft['modelFamily'],
                    connection
                  )
                )
              }
            >
              <option value="">
                {`자동, ${
                  MODEL_FAMILY_CHOICES.find(
                    (item) => item.id === effectiveModelFamily(connection.protocol, value.modelId)
                  )?.label ?? '공통 옵션'
                }`}
              </option>
              {MODEL_FAMILY_CHOICES.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.label}
                </option>
              ))}
            </select>
          </label>
        )}
        <ToggleRow
          label={'새 실행에 이 모델 사용'}
          checked={value.enabled}
          onChange={(enabled) => update({ enabled })}
        />
        {judgmentOnly ? (
          <>
            <h4 className="provider-field-heading full">{'판단 설정'}</h4>
            <ToggleRow
              label={'긴 컨텍스트 (262K)'}
              description={'기본 전체 64k, 질문별 32k에서 확장 262k 토큰으로 늘려요.'}
              checked={value.longContext}
              onChange={(longContext) => update({ longContext })}
            />
          </>
        ) : (
          <>
            <h4 className="provider-field-heading full">{'생성 설정'}</h4>
            <label className={showVerbosity ? 'full' : undefined}>
              {maxOutputWire ? (
                <span className="provider-field-label" title={`API: ${maxOutputWire}`}>
                  {codex ? '출력 토큰 예산' : '최대 출력 토큰'}
                </span>
              ) : codex ? (
                '출력 토큰 예산'
              ) : (
                '최대 출력 토큰'
              )}
              <input
                aria-label={codex ? '출력 토큰 예산' : '최대 출력 토큰'}
                type="number"
                min={1}
                max={500000}
                required
                value={value.maxOutputTokens}
                onChange={(event) => update({ maxOutputTokens: event.target.value })}
              />
              {hints?.maxOutputTokens !== undefined && (
                <small>{`상한 ${formatNumber(hints.maxOutputTokens)} 토큰`}</small>
              )}
            </label>
          </>
        )}
        {hints && (
          <ThinkingSelect hints={hints} value={value} onChange={update} full={!showVerbosity} />
        )}
        {showVerbosity && (
          <ModelOptionSelect
            label={'응답 상세도'}
            hint={verbosityWire ? `API: ${verbosityWire}` : undefined}
            value={value.verbosity}
            choices={capability?.verbosities}
            vocabulary={sends('verbosity') ? PROTOCOL_OPTION_VALUES.verbosity : []}
            onChange={(verbosity) => update({ verbosity })}
            format={strengthLabel}
          />
        )}
        {connection && !batchAvailable && value.executionMode === 'batch' && (
          <small className="error">
            {
              '이 연결에서는 기존 Batch 설정을 사용할 수 없어요. 이대로 저장하면 실시간 실행으로 바뀌어요.'
            }
          </small>
        )}
        {batchAvailable && (
          <label>
            {'실행 방식'}
            <select
              ref={executionModeRef}
              aria-label={'실행 방식'}
              aria-invalid={!!vertexDeferredLocationError || undefined}
              value={value.executionMode}
              onChange={(event) => {
                const executionMode = event.target.value as ModelDraft['executionMode'];
                update({ executionMode });
              }}
            >
              <option value="realtime">{'실시간'}</option>
              <option value="batch" disabled={vertexNonGlobal && value.executionMode !== 'batch'}>
                {vertex
                  ? vertexNonGlobal
                    ? 'Deferred, 비동기, 50% 할인 (global 전용)'
                    : 'Deferred, 비동기, 50% 할인'
                  : 'Batch, 비동기, 50% 할인'}
              </option>
            </select>
            {vertexDeferredLocationError ? (
              <small className="error">{vertexDeferredLocationError}</small>
            ) : vertexNonGlobal ? (
              <small className="muted">
                {'Deferred(비동기, 50% 할인)는 위치가 global인 연결에서만 사용할 수 있어요.'}
              </small>
            ) : value.executionMode === 'batch' ? (
              <small className="muted">
                {
                  '본문과 번역만 비동기로 처리해요. 선택 문장 수정 등 보조 작업과 연결 테스트는 실시간으로 실행해요.'
                }
              </small>
            ) : null}
          </label>
        )}
        {protocol && (sends('serviceTier') || value.serviceTier) && (
          <ModelOptionSelect
            label={'서비스 등급'}
            hint={'API: service_tier'}
            value={value.serviceTier}
            choices={capability?.serviceTiers ?? protocolServiceTiers(protocol)}
            vocabulary={
              !sends('serviceTier')
                ? []
                : isGeminiProtocol(protocol)
                  ? protocolServiceTiers(protocol)
                  : undefined
            }
            onChange={(serviceTier) => update({ serviceTier })}
            format={serviceTierLabel}
          />
        )}
        {batchPricingMissing && (
          <div
            className="provider-draft-note full"
            role="status"
            data-testid="batch-pricing-missing"
          >
            <p>
              {`${asyncExecutionLabel(protocol)} 요금이 비어 있어 이 모델 호출의 추정 비용이 미확인으로 기록돼요.`}
            </p>
            {onOpenPricing && (
              <div className="provider-actions">
                <button type="button" className="secondary" onClick={onOpenPricing}>
                  {'고급 요금 설정으로 이동'}
                </button>
              </div>
            )}
          </div>
        )}
      </div>
      <ProviderModelAdvancedSection
        section={section}
        session={session}
        value={value}
        connection={connection}
        pricingOpenSignal={pricingOpenSignal}
        update={update}
        hints={hints}
        sends={sends}
        supportsProviderOptions={supportsProviderOptions}
        providerOptionsRef={providerOptionsRef}
        providerOptionsError={providerOptionsError}
      />
      {bottomOptionsError && (
        <p className="error full" role="alert">
          {bottomOptionsError}
        </p>
      )}
    </>
  );
}
