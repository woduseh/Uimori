import { formatNumber } from '../../lib/format.js';

import { ToggleRow } from '../../ui/ToggleRow.js';
import { ModelPricingEditor } from './ModelPricingEditor.js';
import { asyncExecutionLabel, serviceTierLabel } from './pricing-display.js';
import { parseVertexEndpoint } from '../../../core/vertex-location.js';
import { AddIcon, CloseIcon } from '../../ui/ui-icons.js';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import {
  isGeminiProtocol,
  isOpenAIProtocol,
  supportsBatchExecution,
  type Connection,
} from '../../../core/product.js';
import {
  GEMINI_SAFETY_CATEGORIES,
  GEMINI_SAFETY_THRESHOLDS,
  type GeminiSafetyCategory,
  type GeminiSafetyThreshold,
} from '../../../core/gemini-safety.js';
import {
  MODEL_FAMILY_CHOICES,
  effectiveModelFamily,
  modelFamilyOptionKeys,
} from '../../../core/model-family.js';
import {
  PROTOCOL_OPTION_VALUES,
  protocolCacheTtls,
  protocolServiceTiers,
} from '../../../core/model-capabilities.js';
import {
  cacheModeWireField,
  cacheTtlWireField,
  maxOutputTokensWireField,
  modelHints,
  stopSequencesWireField,
  verbosityWireField,
  type ModelHints,
} from '../../../core/model-hints.js';
import { PROVIDER_OPTIONS_MAX_CHARS } from '../../../core/provider-options.js';
import {
  TOKENIZER_PROFILES,
  isTokenizerProfileId,
  resolveTokenizerProfile,
} from '../../../core/tokenizer-profiles.js';
import { tokenizerLabel } from '../library/builtin-labels.js';
import {
  hasAnyRate,
  modelDraftError,
  providerOptionsDraftError,
  selectModelFamily,
  type ModelDraft,
} from './provider-model-draft.js';

const geminiSafetyLabels: Record<GeminiSafetyCategory, string> = {
  get HARM_CATEGORY_HARASSMENT() {
    return '괴롭힘';
  },
  get HARM_CATEGORY_HATE_SPEECH() {
    return '증오 표현';
  },
  get HARM_CATEGORY_SEXUALLY_EXPLICIT() {
    return '성적 콘텐츠';
  },
  get HARM_CATEGORY_DANGEROUS_CONTENT() {
    return '위험 콘텐츠';
  },
  get HARM_CATEGORY_JAILBREAK() {
    return 'Jailbreak';
  },
};
const geminiThresholdLabels: Record<GeminiSafetyThreshold, string> = {
  get OFF() {
    return '필터 끄기';
  },
  get BLOCK_NONE() {
    return '차단 없이 평가 (필터 끄기로 전송)';
  },
  get BLOCK_ONLY_HIGH() {
    return '높음만 차단';
  },
  get BLOCK_MEDIUM_AND_ABOVE() {
    return '중간 이상 차단';
  },
  get BLOCK_LOW_AND_ABOVE() {
    return '낮음 이상 차단';
  },
};
const strengthLabels: Record<string, string> = {
  get none() {
    return '끄기';
  },
  get minimal() {
    return '최소';
  },
  get low() {
    return '낮음';
  },
  get medium() {
    return '보통';
  },
  get high() {
    return '높음';
  },
  get xhigh() {
    return '매우 높음';
  },
  get max() {
    return '최대';
  },
  get MINIMAL() {
    return '최소';
  },
  get LOW() {
    return '낮음';
  },
  get MEDIUM() {
    return '보통';
  },
  get HIGH() {
    return '높음';
  },
  get XHIGH() {
    return '매우 높음';
  },
};
const strengthLabel = (value: string) => strengthLabels[value] ?? value;
const modeLabel = (value: string) =>
  value === 'adaptive' ? '적응형' : value === 'disabled' ? '끄기' : value;
const cacheModeLabel = (mode: string) =>
  mode === 'disabled'
    ? '캐시 끄기'
    : mode === 'explicit'
      ? '프롬프트 캐시 기준점만'
      : mode === 'automatic'
        ? '자동 캐싱 + 기준점'
        : mode;
const cacheTtlLabel = (ttl: string) =>
  ttl === '5m' ? '5분' : ttl === '30m' ? '30분' : ttl === '1h' ? '60분' : ttl;
const UNDOCUMENTED = () => '이 모델의 지원 여부가 확인되지 않은 값이에요.';

function ModelOptionSelect({
  label,
  hint,
  value,
  choices,
  vocabulary,
  onChange,
  format = (item: string) => item,
  defaultLabel = '모델 기본값',
  invalidMessage,
  validationError,
  full,
}: {
  label: string;
  hint?: string;
  value: string;
  choices: readonly string[] | undefined;
  vocabulary?: readonly string[];
  onChange: (value: string) => void;
  format?: (value: string) => string;
  defaultLabel?: string;
  invalidMessage?: string;
  validationError?: string | null;
  full?: boolean;
}) {
  const ref = useRef<HTMLSelectElement>(null);
  const all = vocabulary ?? choices;
  const unsendable = value !== '' && !!vocabulary && !vocabulary.includes(value);
  const undocumented = value !== '' && !unsendable && !!choices && !choices.includes(value);
  const error =
    validationError ??
    (unsendable
      ? (invalidMessage ??
        `${label}의 현재 값은 이 프로바이더에서 보낼 수 없어요. ${defaultLabel}이나 목록의 값으로 변경해 주세요.`)
      : null);
  const shownError = error ? error : '';
  useEffect(() => {
    ref.current?.setCustomValidity(shownError);
  }, [shownError]);
  if (!all?.length && !value) return null;
  const documented = choices ? (all ?? []).filter((item) => choices.includes(item)) : (all ?? []);
  const rest = choices ? (all ?? []).filter((item) => !choices.includes(item)) : [];
  const option = (item: string) => (
    <option key={item} value={item}>
      {format(item)}
    </option>
  );
  return (
    <label className={full ? 'full' : undefined}>
      {hint ? (
        <span className="provider-field-label" title={hint}>
          {label}
        </span>
      ) : (
        label
      )}
      <select
        ref={ref}
        aria-label={label}
        aria-invalid={!!error || undefined}
        value={value}
        onChange={(event) => onChange(event.target.value)}
      >
        <option value="">{defaultLabel}</option>
        {unsendable && (
          <option value={value} disabled>
            {`${format(value)}, 보낼 수 없음`}
          </option>
        )}
        {choices && rest.length > 0 ? (
          <>
            <optgroup label={'권장'}>{documented.map(option)}</optgroup>
            <optgroup label={'기타'}>{rest.map(option)}</optgroup>
          </>
        ) : (
          documented.map(option)
        )}
      </select>
      {error ? (
        <small className="error">{shownError}</small>
      ) : undocumented ? (
        <small className="provider-undocumented">{UNDOCUMENTED()}</small>
      ) : null}
    </label>
  );
}
const optionalNumberOffered = (sendable: boolean, documented: boolean | undefined) =>
  sendable && documented !== false;
function SamplingOptions({
  shown,
  stored,
  session,
  children,
}: {
  shown: boolean;
  stored: boolean;
  session: string;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(stored);
  const [opened, setOpened] = useState(session);
  if (opened !== session) {
    setOpened(session);
    setOpen(stored);
  }
  useEffect(() => {
    if (stored) setOpen(true);
  }, [stored]);
  if (!shown) return null;
  return (
    <details
      className="provider-stop-sequences full"
      data-model-options="compatibility"
      open={open}
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary>{'호환 옵션'}</summary>
      <div className="provider-stop-sequences-body editor-fields">
        <p className="muted full">
          {
            '최신 주력 모델은 이 값을 무시하거나 거절해요. 이전 모델이나 호환 프로바이더에만 지정해요.'
          }
        </p>
        {children}
      </div>
    </details>
  );
}
function OptionalNumber({
  label,
  value,
  sendable,
  documented,
  onChange,
  min,
  max,
}: {
  label: string;
  value: string;
  sendable: boolean;
  documented: boolean | undefined;
  onChange: (value: string) => void;
  min: number;
  max: number;
}) {
  const ref = useRef<HTMLInputElement>(null),
    invalid = value !== '' && !sendable;
  const error = invalid ? `${label}: 이 프로바이더에서 전송할 수 없어요. 값을 비워 주세요.` : null;
  const shownError = error ? error : '';
  useEffect(() => {
    ref.current?.setCustomValidity(shownError);
  }, [shownError]);
  if (!optionalNumberOffered(sendable, documented) && value === '') return null;
  return (
    <label>
      {label}
      <input
        ref={ref}
        aria-label={label}
        aria-invalid={invalid || undefined}
        type="number"
        step="any"
        min={min}
        max={max}
        placeholder={'모델 기본값'}
        value={value}
        onChange={(event) => onChange(event.target.value)}
      />
      {error ? (
        <small className="error">{shownError}</small>
      ) : documented === false && value !== '' ? (
        <small className="provider-undocumented">{UNDOCUMENTED()}</small>
      ) : null}
    </label>
  );
}
function StopSequence({
  value,
  index,
  sendable,
  onChange,
  onRemove,
}: {
  value: string;
  index: number;
  sendable: boolean;
  onChange: (value: string) => void;
  onRemove: () => void;
}) {
  const ref = useRef<HTMLTextAreaElement>(null),
    error = sendable
      ? null
      : '이 프로바이더는 생성 중단 문자열을 보낼 수 없어요. 이 항목을 삭제해 주세요.';
  const shownError = error ? error : '';
  useEffect(() => {
    ref.current?.setCustomValidity(shownError);
  }, [shownError]);
  return (
    <div className="provider-stop-row full">
      <label>
        {`생성 중단 문자열 ${index + 1}`}
        <textarea
          ref={ref}
          aria-label={`생성 중단 문자열 ${index + 1}`}
          aria-invalid={!sendable || undefined}
          maxLength={1000}
          required
          value={value}
          onChange={(event) => onChange(event.target.value)}
        />
        {error && <small className="error">{shownError}</small>}
      </label>
      <button
        type="button"
        className="secondary icon-button"
        aria-label={`생성 중단 문자열 ${index + 1} 삭제`}
        title={`생성 중단 문자열 ${index + 1} 삭제`}
        onClick={onRemove}
      >
        <CloseIcon size={18} aria-hidden="true" />
      </button>
    </div>
  );
}
function ThinkingSelect({
  hints,
  value,
  onChange,
  full = true,
}: {
  hints: ModelHints;
  value: ModelDraft;
  onChange: (next: Partial<ModelDraft>) => void;
  full?: boolean;
}) {
  const thinking = hints.thinking;
  const stale = (['thinkingLevel', 'reasoningEffort', 'outputEffort'] as const).filter(
    (field) => field !== thinking?.field && value[field] !== ''
  );
  return (
    <>
      {thinking && (
        <ModelOptionSelect
          label={'추론 강도'}
          hint={`API: ${thinking.wire}`}
          value={value[thinking.field]}
          choices={thinking.known}
          vocabulary={thinking.all}
          onChange={(next) => onChange({ [thinking.field]: next })}
          format={strengthLabel}
          full={full}
        />
      )}
      {stale.map((field) => (
        <ModelOptionSelect
          key={field}
          label={`이전 설정의 추론 강도: ${field}`}
          value={value[field]}
          choices={undefined}
          vocabulary={[]}
          onChange={(next) => onChange({ [field]: next })}
          format={strengthLabel}
        />
      ))}
    </>
  );
}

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
  const openAI = isOpenAIProtocol(protocol);
  const openAICompatible =
    openAI && connection?.endpoint.replace(/\/+$/u, '') !== 'https://api.openai.com/v1';
  const vertex = protocol === 'vertex-gemini-v1',
    fixture = protocol === 'fixture-sse-v1',
    codex = protocol === 'codex-app-server-v1';
  const family = connection
    ? effectiveModelFamily(connection.protocol, value.modelId, value.modelFamily)
    : undefined;
  const keys = protocol ? modelFamilyOptionKeys(protocol, family) : [];
  const sends = (key: string) => keys.includes(key);
  const hints = connection ? modelHints(connection, value.modelId, value.modelFamily) : undefined;
  const capability = hints?.capability;
  const cacheTtlAvailable = value.cacheMode === 'explicit' || value.cacheMode === 'automatic';
  const supportsDefaultAutomaticCache =
    (protocol === 'anthropic-messages-v1' || protocol === 'openai-responses-v1') &&
    capability?.cacheModes?.includes('automatic') === true;
  const samplingStored = value.temperature !== '' || value.topP !== '';
  const optionsError = connection && value.modelId ? modelDraftError(value, connection) : null;
  const vertexLocation =
    vertex && connection ? parseVertexEndpoint(connection.endpoint)?.location : undefined;
  const vertexNonGlobal = vertex && vertexLocation !== 'global';
  const vertexDeferredLocationError =
    vertexNonGlobal && value.executionMode === 'batch'
      ? 'Vertex Deferred 실행은 위치가 global인 연결에서만 사용할 수 있어요.'
      : null;
  const batchPricingMissing =
    supportsBatchExecution(protocol) &&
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
    protocol !== undefined && protocol !== 'codex-app-server-v1' && protocol !== 'fixture-sse-v1';
  const providerOptionsError =
    connection && supportsProviderOptions ? providerOptionsDraftError(value, connection) : null;
  const providerOptionsRef = useRef<HTMLTextAreaElement>(null);
  const shownOptionsError = providerOptionsError ? providerOptionsError : '';
  useEffect(() => {
    providerOptionsRef.current?.setCustomValidity(shownOptionsError);
  }, [shownOptionsError]);
  const update = (next: Partial<ModelDraft>) => onChange({ ...value, ...next });
  const specified: { key: string; label: string; text: string; reset: () => void }[] = (
    [
      ['tokenizer', '토크나이저'],
      ['inputTokenLimit', '입력 컨텍스트 한도'],
      ['timeoutSeconds', '응답 제한 시간 (초)'],
      ['thinkingMode', '사고 모드'],
      ['reasoningMode', '추론 모드'],
      ['reasoningContext', '추론 컨텍스트'],
      ['temperature', 'Temperature'],
      ['topP', 'Top P'],
      ['cacheMode', '캐시 방식'],
      ['cacheTtl', '캐시 유지 시간'],
      ['providerOptions', '추가 프로바이더 옵션 (JSON)'],
    ] as const
  )
    .filter(([field]) => value[field] !== '' && !(field === 'timeoutSeconds' && fixture))
    .map(([field, label]) => ({
      key: field,
      label,
      text:
        field === 'tokenizer'
          ? isTokenizerProfileId(value.tokenizer)
            ? tokenizerLabel(value.tokenizer)
            : value.tokenizer
          : field === 'providerOptions'
            ? 'JSON 직접 지정'
            : field === 'thinkingMode'
              ? modeLabel(value[field])
              : field === 'cacheMode'
                ? cacheModeLabel(value[field])
                : field === 'cacheTtl'
                  ? cacheTtlLabel(value[field])
                  : value[field],
      reset: () => update({ [field]: '' }),
    }));
  if (value.structuredOutput !== 'default')
    specified.push({
      key: 'structuredOutput',
      label: '번역 구조화 출력',
      text: value.structuredOutput === 'on' ? 'JSON Schema 사용' : '지침과 결과 검증만 사용',
      reset: () => update({ structuredOutput: 'default' }),
    });
  if (Object.keys(value.safetySettings).length > 0)
    specified.push({
      key: 'safetySettings',
      label: 'Gemini 안전 필터',
      text: `범주 ${Object.keys(value.safetySettings).length}개`,
      reset: () => update({ safetySettings: {} }),
    });
  if (value.stopSequences.length > 0)
    specified.push({
      key: 'stopSequences',
      label: '생성 중단 문자열',
      text: `${value.stopSequences.length}개`,
      reset: () => update({ stopSequences: [] }),
    });
  const automaticTokenizer = resolveTokenizerProfile({ modelId: value.modelId, connection });
  const showVerbosity = sends('verbosity') || Boolean(value.verbosity);
  const verbosityWire = protocol ? verbosityWireField(protocol) : undefined;
  const maxOutputWire = protocol ? maxOutputTokensWireField(protocol) : undefined;
  const stopWire = protocol ? stopSequencesWireField(protocol) : undefined;
  const cacheModeWire = protocol ? cacheModeWireField(protocol) : undefined;
  const cacheTtlWire = protocol ? cacheTtlWireField(protocol) : undefined;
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
        {supportsBatchExecution(protocol) && (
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
                  : openAICompatible
                    ? 'Batch, 비동기 (지원 여부 확인)'
                    : 'Batch, 비동기, 50% 할인'}
              </option>
            </select>
            {vertexDeferredLocationError ? (
              <small className="error">{vertexDeferredLocationError}</small>
            ) : vertexNonGlobal ? (
              <small className="muted">
                {'Deferred(비동기, 50% 할인)는 위치가 global인 연결에서만 사용할 수 있어요.'}
              </small>
            ) : openAI && value.executionMode === 'batch' ? (
              <small className="muted">
                {openAICompatible
                  ? '연결한 서비스가 Files API와 Batch API를 모두 지원해야 해요. 요금과 파일 보관 기간을 확인해 주세요.'
                  : '본문과 번역은 OpenAI에 입력 파일을 올려 처리해요. 요청당 최대 24시간이 걸려요.'}
                {' 서비스 등급은 도우미와 연결 테스트 등 실시간 호출에만 적용돼요.'}
              </small>
            ) : value.executionMode === 'batch' ? (
              <small className="muted">
                {
                  '본문과 번역은 비동기 큐(50% 할인)로 실행하며, 도우미와 보조 작업은 실시간으로 실행해요.'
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
      <div
        className="provider-model-section full"
        data-model-section="advanced"
        hidden={section !== 'advanced'}
      >
        {specified.length > 0 && (
          <details className="provider-specified-settings full">
            <summary>{`직접 지정한 설정: ${specified.length}개`}</summary>
            <ul>
              {specified.map((item) => (
                <li key={item.key}>
                  <span className="ui-meta-row">
                    <span>{item.label}</span>
                    <strong>{item.text}</strong>
                  </span>
                  <button
                    type="button"
                    className="secondary"
                    aria-label={`${item.label} 지정 해제`}
                    onClick={item.reset}
                  >
                    {'지정 해제'}
                  </button>
                </li>
              ))}
            </ul>
          </details>
        )}
        <h4 className="provider-field-heading full">{'컨텍스트와 시간 제한'}</h4>
        <label className="full">
          {'토크나이저'}
          <select
            aria-label={'토크나이저'}
            value={value.tokenizer}
            onChange={(event) =>
              update({ tokenizer: event.target.value as ModelDraft['tokenizer'] })
            }
          >
            <option value="">{`자동, ${tokenizerLabel(automaticTokenizer)}`}</option>
            {TOKENIZER_PROFILES.map((profile) => (
              <option key={profile.id} value={profile.id}>
                {tokenizerLabel(profile.id)}
              </option>
            ))}
          </select>
        </label>
        <label className="full">
          {'입력 컨텍스트 한도'}
          <input
            aria-label={'입력 컨텍스트 한도'}
            type="number"
            min={8192}
            max={1000000}
            step={1}
            placeholder="450000"
            value={value.inputTokenLimit}
            onChange={(event) => update({ inputTokenLimit: event.target.value })}
          />
          {hints?.inputTokenLimit !== undefined && (
            <small>{`프로바이더 목록 기준 ${formatNumber(hints.inputTokenLimit)} 토큰`}</small>
          )}
        </label>
        {!fixture && (
          <label>
            {'응답 제한 시간 (초)'}
            <input
              aria-label={'응답 제한 시간 (초)'}
              type="number"
              step="any"
              min={0.001}
              max={1800}
              placeholder={'기본값'}
              value={value.timeoutSeconds}
              onChange={(event) => update({ timeoutSeconds: event.target.value })}
            />
          </label>
        )}
        <h4 className="provider-field-heading full">{'생성 옵션'}</h4>
        {supportsProviderOptions && (
          <details className="full provider-extra-options" open={!!value.providerOptions}>
            <summary>{'추가 프로바이더 옵션 (JSON)'}</summary>
            <label>
              providerOptions (JSON)
              <textarea
                ref={providerOptionsRef}
                aria-label="providerOptions (JSON)"
                aria-invalid={providerOptionsError ? true : undefined}
                maxLength={PROVIDER_OPTIONS_MAX_CHARS}
                rows={5}
                spellCheck={false}
                value={value.providerOptions}
                onChange={(event) => update({ providerOptions: event.target.value })}
                placeholder={
                  protocol === 'vercel-chat-v1'
                    ? '{\n  "gateway": {\n    "only": ["openai"]\n  }\n}'
                    : '{\n  "min_p": 0.05\n}'
                }
              />
            </label>
          </details>
        )}
        {(hints?.thinkingModes || value.thinkingMode) && (
          <ModelOptionSelect
            label={'사고 모드'}
            hint={
              protocol === 'vercel-chat-v1'
                ? 'API: providerOptions.anthropic.thinking.type'
                : 'API: thinking.type'
            }
            value={value.thinkingMode}
            choices={hints?.thinkingModes?.known}
            vocabulary={hints?.thinkingModes?.all ?? []}
            onChange={(thinkingMode) => update({ thinkingMode })}
            format={modeLabel}
          />
        )}
        {(sends('reasoningMode') || value.reasoningMode) && (
          <ModelOptionSelect
            label={'추론 모드'}
            hint={'API: reasoning.mode'}
            value={value.reasoningMode}
            choices={capability?.reasoningModes}
            vocabulary={sends('reasoningMode') ? PROTOCOL_OPTION_VALUES.reasoningMode : []}
            onChange={(reasoningMode) => update({ reasoningMode })}
          />
        )}
        {(sends('reasoningContext') || value.reasoningContext) && (
          <ModelOptionSelect
            label={'추론 컨텍스트'}
            hint={'API: reasoning.context'}
            value={value.reasoningContext}
            choices={capability?.reasoningContexts}
            vocabulary={sends('reasoningContext') ? PROTOCOL_OPTION_VALUES.reasoningContext : []}
            onChange={(reasoningContext) => update({ reasoningContext })}
          />
        )}
        <SamplingOptions
          shown={
            optionalNumberOffered(sends('temperature'), capability?.temperature) ||
            optionalNumberOffered(sends('topP'), capability?.topP) ||
            samplingStored
          }
          stored={samplingStored}
          session={session}
        >
          <OptionalNumber
            label="Temperature"
            value={value.temperature}
            sendable={sends('temperature')}
            documented={capability?.temperature}
            min={0}
            max={2}
            onChange={(temperature) => update({ temperature })}
          />
          <OptionalNumber
            label="Top P"
            value={value.topP}
            sendable={sends('topP')}
            documented={capability?.topP}
            min={0}
            max={1}
            onChange={(topP) => update({ topP })}
          />
        </SamplingOptions>
        {connection && !fixture && !codex && sends('structuredOutput') && (
          <label>
            {'번역 구조화 출력'}
            <select
              aria-label={'번역 구조화 출력'}
              value={value.structuredOutput}
              onChange={(event) =>
                update({ structuredOutput: event.target.value as ModelDraft['structuredOutput'] })
              }
            >
              <option value="default">{'프로바이더 기본값'}</option>
              <option value="on">{'JSON Schema 사용'}</option>
              <option value="off">{'지침과 결과 검증만 사용'}</option>
            </select>
            <small className="muted">
              {
                '번역 구조화 출력을 켜면 원문 식별 정보와 번역문을 JSON 형식으로 요청해요. 기본값은 일반 텍스트예요.'
              }
            </small>
          </label>
        )}
        {protocol && !sends('structuredOutput') && value.structuredOutput !== 'default' && (
          <p className="error full">
            {'이 프로바이더는 번역 출력 형식을 직접 지정할 수 없어요.'}
            <button
              type="button"
              className="secondary"
              onClick={() => update({ structuredOutput: 'default' })}
            >
              {'번역 출력 형식 기본값 사용'}
            </button>
          </p>
        )}
        {(sends('stopSequences') || value.stopSequences.length > 0) && (
          <details className="provider-stop-sequences full" open={value.stopSequences.length > 0}>
            <summary>
              {stopWire ? (
                <span className="provider-field-label" title={`API: ${stopWire}`}>
                  {'생성 중단 문자열'}
                </span>
              ) : (
                '생성 중단 문자열'
              )}
            </summary>
            <div className="provider-stop-sequences-body">
              {value.stopSequences.map((stop, index) => (
                <StopSequence
                  key={index}
                  index={index}
                  value={stop}
                  sendable={sends('stopSequences')}
                  onChange={(next) =>
                    update({
                      stopSequences: value.stopSequences.map((item, i) =>
                        i === index ? next : item
                      ),
                    })
                  }
                  onRemove={() =>
                    update({ stopSequences: value.stopSequences.filter((_, i) => i !== index) })
                  }
                />
              ))}
              {sends('stopSequences') && (
                <button
                  type="button"
                  className="secondary provider-stop-add"
                  disabled={value.stopSequences.length >= 4}
                  onClick={() => update({ stopSequences: [...value.stopSequences, ''] })}
                >
                  <AddIcon size={18} aria-hidden="true" />
                  {'추가'}
                </button>
              )}
            </div>
          </details>
        )}
        {(sends('safetySettings') || Object.keys(value.safetySettings).length > 0) && (
          <details
            className="provider-stop-sequences full"
            open={Object.keys(value.safetySettings).length > 0}
          >
            <summary>
              <span className="provider-field-label" title={'API: safety_settings'}>
                {`${Number(Object.keys(value.safetySettings).length) === 0 ? 'Gemini 안전 필터' : `Gemini 안전 필터, ${formatNumber(Number(Object.keys(value.safetySettings).length))}개 지정`}`}
              </span>
            </summary>
            <div className="provider-stop-sequences-body editor-fields">
              {sends('safetySettings') ? (
                <>
                  {GEMINI_SAFETY_CATEGORIES.map((category) => (
                    <label key={category}>
                      <span className="provider-field-label" title={`API: ${category}`}>
                        {geminiSafetyLabels[category]}
                      </span>
                      <select
                        aria-label={`${geminiSafetyLabels[category]} 안전 필터`}
                        value={value.safetySettings[category] ?? ''}
                        onChange={(event) => {
                          const next = { ...value.safetySettings };
                          if (event.target.value)
                            next[category] = event.target.value as GeminiSafetyThreshold;
                          else delete next[category];
                          update({ safetySettings: next });
                        }}
                      >
                        <option value="">{'모델 기본값'}</option>
                        {GEMINI_SAFETY_THRESHOLDS.filter(
                          (threshold) =>
                            threshold !== 'BLOCK_NONE' ||
                            value.safetySettings[category] === 'BLOCK_NONE'
                        ).map((threshold) => (
                          <option key={threshold} value={threshold}>
                            {geminiThresholdLabels[threshold]}
                          </option>
                        ))}
                      </select>
                    </label>
                  ))}
                </>
              ) : (
                <p className="error full">
                  {
                    '이 연결에서는 안전 필터 설정을 전달할 수 없어요. 위에서 직접 지정한 설정을 해제해 주세요.'
                  }
                </p>
              )}
            </div>
          </details>
        )}
        {protocol && (sends('cacheMode') || value.cacheMode || value.cacheTtl) && (
          <fieldset className="editor-fields full">
            <legend>{'프롬프트 캐시'}</legend>
            <ModelOptionSelect
              label={'캐시 방식'}
              hint={cacheModeWire ? `API: ${cacheModeWire}` : undefined}
              value={value.cacheMode}
              choices={capability?.cacheModes}
              vocabulary={sends('cacheMode') ? PROTOCOL_OPTION_VALUES.cacheMode : []}
              onChange={(cacheMode) => update({ cacheMode })}
              defaultLabel={
                supportsDefaultAutomaticCache
                  ? '자동 캐싱 기본 적용 (기본 유지 시간)'
                  : '프롬프트 기준 / 프로바이더 기본값'
              }
              format={cacheModeLabel}
            />
            <ModelOptionSelect
              label={'캐시 유지 시간'}
              hint={cacheTtlWire ? `API: ${cacheTtlWire}` : undefined}
              value={value.cacheTtl}
              choices={
                cacheTtlAvailable
                  ? (capability?.cacheTtls ?? protocolCacheTtls(protocol))
                  : undefined
              }
              vocabulary={
                cacheTtlAvailable && sends('cacheMode') ? protocolCacheTtls(protocol) : []
              }
              onChange={(cacheTtl) => update({ cacheTtl })}
              defaultLabel={'프로바이더 기본값'}
              format={cacheTtlLabel}
              invalidMessage={
                !cacheTtlAvailable
                  ? '캐시 유지 시간을 지정하려면 캐시 기준점이나 자동 캐싱 방식을 선택해 주세요. 현재 방식에서는 프로바이더 기본값만 사용할 수 있어요.'
                  : undefined
              }
            />
            {supportsDefaultAutomaticCache && !value.cacheMode && (
              <p className="muted full">
                {
                  '비워 두면 메인 작문에서 자동 캐싱 + 기준점이 기본 적용돼요(유지 시간은 프로바이더 기본값). 1시간 유지나 명시적 기준점만 쓰려면 캐시 방식을 직접 선택해 주세요.'
                }
              </p>
            )}
          </fieldset>
        )}
        <ModelPricingEditor
          value={value}
          connection={connection}
          onChange={(pricing) => update({ pricing })}
          session={session}
          openSignal={pricingOpenSignal}
        />
      </div>
      {bottomOptionsError && (
        <p className="error full" role="alert">
          {bottomOptionsError}
        </p>
      )}
    </>
  );
}
