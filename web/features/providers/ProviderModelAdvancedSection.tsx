import { formatNumber } from '../../lib/format.js';
import { ModelPricingEditor } from './ModelPricingEditor.js';
import { AddIcon } from '../../ui/ui-icons.js';
import { isJudgmentOnlyProtocol, type Connection } from '../../../core/product.js';
import {
  GEMINI_SAFETY_CATEGORIES,
  GEMINI_SAFETY_THRESHOLDS,
  type GeminiSafetyThreshold,
} from '../../../core/gemini-safety.js';
import { PROTOCOL_OPTION_VALUES, protocolCacheTtls } from '../../../core/model-capabilities.js';
import {
  cacheModeWireField,
  cacheTtlWireField,
  stopSequencesWireField,
  type ModelHints,
} from '../../../core/model-hints.js';
import { PROVIDER_OPTIONS_MAX_CHARS } from '../../../core/provider-options.js';
import {
  TOKENIZER_PROFILES,
  isTokenizerProfileId,
  resolveTokenizerProfile,
} from '../../../core/tokenizer-profiles.js';
import { tokenizerLabel } from '../../lib/builtin-labels.js';
import type { ModelDraft } from './provider-model-draft.js';
import {
  geminiSafetyLabels,
  geminiThresholdLabels,
  optionalNumberOffered,
  modeLabel,
  cacheModeLabel,
  cacheTtlLabel,
  ModelOptionSelect,
  SamplingOptions,
  OptionalNumber,
  StopSequence,
} from './ProviderModelFieldControls.js';
import type { Ref } from 'react';

export function ProviderModelAdvancedSection({
  section,
  session,
  value,
  connection,
  pricingOpenSignal,
  update,
  hints,
  sends,
  supportsProviderOptions,
  providerOptionsRef,
  providerOptionsError,
}: {
  section: 'basic' | 'advanced';
  session: string;
  value: ModelDraft;
  connection: Connection | undefined;
  pricingOpenSignal: number;
  update: (next: Partial<ModelDraft>) => void;
  hints: ModelHints | undefined;
  sends: (key: string) => boolean;
  supportsProviderOptions: boolean;
  providerOptionsRef: Ref<HTMLTextAreaElement>;
  providerOptionsError: string | null;
}) {
  const protocol = connection?.protocol;
  const judgmentOnly = isJudgmentOnlyProtocol(protocol);
  const fixture = protocol === 'fixture-sse-v1';
  const codex = protocol === 'codex-app-server-v1';
  const capability = hints?.capability;
  const cacheTtlAvailable = value.cacheMode === 'explicit' || value.cacheMode === 'automatic';
  const supportsDefaultAutomaticCache =
    (protocol === 'anthropic-messages-v1' || protocol === 'openai-responses-v1') &&
    capability?.cacheModes?.includes('automatic') === true;
  const anthropicBatchDefault1h =
    protocol === 'anthropic-messages-v1' &&
    value.executionMode === 'batch' &&
    supportsDefaultAutomaticCache &&
    capability?.cacheTtls?.includes('1h') === true;
  const anthropicBatchShortTtl =
    protocol === 'anthropic-messages-v1' &&
    value.executionMode === 'batch' &&
    cacheTtlAvailable &&
    (value.cacheTtl === '' || value.cacheTtl === '5m');
  const samplingStored = value.temperature !== '' || value.topP !== '';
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
  const stopWire = protocol ? stopSequencesWireField(protocol) : undefined;
  const cacheModeWire = protocol ? cacheModeWireField(protocol) : undefined;
  const cacheTtlWire = protocol ? cacheTtlWireField(protocol) : undefined;
  return (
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
      <h4 className="provider-field-heading full">
        {judgmentOnly ? '시간 제한' : '컨텍스트와 시간 제한'}
      </h4>
      {!judgmentOnly && (
        <>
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
        </>
      )}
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
      {!judgmentOnly && <h4 className="provider-field-heading full">{'생성 옵션'}</h4>}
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
              anthropicBatchDefault1h
                ? '자동 캐싱 기본 적용 (Batch: 1시간 유지)'
                : supportsDefaultAutomaticCache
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
              cacheTtlAvailable ? (capability?.cacheTtls ?? protocolCacheTtls(protocol)) : undefined
            }
            vocabulary={cacheTtlAvailable && sends('cacheMode') ? protocolCacheTtls(protocol) : []}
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
              {anthropicBatchDefault1h
                ? '비워 두면 본문과 번역 Batch 실행에서 자동 캐싱 + 1시간 유지가 기본 적용돼요(5분은 배치 대기 중 대부분 만료). 5분 유지나 명시적 기준점만 쓰려면 캐시 방식을 직접 선택해 주세요.'
                : '비워 두면 메인 작문에서 자동 캐싱 + 기준점이 기본 적용돼요(유지 시간은 프로바이더 기본값). 1시간 유지나 명시적 기준점만 쓰려면 캐시 방식을 직접 선택해 주세요.'}
            </p>
          )}
          {anthropicBatchShortTtl && (
            <p className="muted full">
              {
                'Anthropic Batch는 처리 대기와 읽기 시간을 합치면 보통 5분을 넘어 턴 간 캐시가 거의 만료돼요. 연속 대화에서는 유지 시간을 1시간으로 두는 편이 유리해요.'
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
  );
}
