import { formatNumber } from '../../lib/format.js';
import { ProviderContractError } from '../../../core/provider-errors.js';

import { parseVertexEndpoint } from '../../../core/vertex-location.js';
import type { GeminiSafetySettings } from '../../../core/gemini-safety.js';
import {
  isJudgmentOnlyProtocol,
  supportsBatchExecution,
  type LibraryConnection,
  type ModelExecutionMode,
  type ModelFamily,
  type ModelPreset,
} from '../../../core/product.js';
import { TYPESAFE_JUDGMENT_MODEL } from '../../../core/judgment-settings.js';
import { effectiveModelFamily, modelFamilyOptionKeys } from '../../../core/model-family.js';
import { TOKENIZER_PROFILES, type TokenizerProfileId } from '../../../core/tokenizer-profiles.js';
import type { ModelPricing, TokenRates } from '../../../core/pricing-types.js';
import { validateModelPricing } from '../../../core/model-pricing.js';
import {
  GENERATION_KEYS,
  generationFromModel,
  validateModelOptions,
} from '../../../core/model-capabilities.js';
import {
  ProviderOptionsError,
  parseProviderOptionsText,
  PROVIDER_OPTIONS_MAX_CHARS,
} from '../../../core/provider-options.js';

export type RateDraft = Record<keyof Required<TokenRates>, string>;
export function hasAnyRate(rates: RateDraft): boolean {
  return Object.values(rates).some((item) => {
    const trimmed = item.trim();
    if (!trimmed) return false;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) && parsed >= 0;
  });
}
type PricingDraft = {
  mode: 'official' | 'manual';
  rates: RateDraft;
  flexEnabled: boolean;
  flexRates: RateDraft;
  batchEnabled: boolean;
  batchRates: RateDraft;
  longContext: { aboveInputTokens: string; rates: RateDraft };
  flexLongContext: { aboveInputTokens: string; rates: RateDraft };
  batchLongContext: { aboveInputTokens: string; rates: RateDraft };
  sourceUrl: string;
  checkedAt: string;
};
const emptyRateDraft = (): RateDraft => ({
  input: '',
  cacheRead: '',
  cacheWrite: '',
  output: '',
  cacheWrite1h: '',
});
function rateDraft(rates?: TokenRates): RateDraft {
  const draft = emptyRateDraft();
  for (const key of Object.keys(draft) as (keyof RateDraft)[])
    draft[key] = rates?.[key] === undefined || rates[key] === null ? '' : String(rates[key]);
  return draft;
}
export function pricingDraft(pricing?: ModelPricing): PricingDraft {
  const manual = pricing?.mode === 'manual' ? pricing : undefined;
  const context = (value?: { aboveInputTokens: number; rates: TokenRates }) => ({
    aboveInputTokens: value ? String(value.aboveInputTokens) : '',
    rates: rateDraft(value?.rates),
  });
  return {
    mode: pricing?.mode ?? 'official',
    rates: rateDraft(pricing?.mode === 'manual' ? pricing.rates : undefined),
    flexEnabled: pricing?.mode === 'manual' && pricing.flexRates !== undefined,
    flexRates: rateDraft(manual?.flexRates),
    batchEnabled: manual?.batchRates !== undefined,
    batchRates: rateDraft(manual?.batchRates),
    longContext: context(manual?.longContext),
    flexLongContext: context(manual?.flexLongContext),
    batchLongContext: context(manual?.batchLongContext),
    sourceUrl: manual?.sourceUrl ?? '',
    checkedAt: manual?.checkedAt ?? '',
  };
}
export function pricingPayload(draft: PricingDraft): ModelPricing {
  const rates = (value: RateDraft): TokenRates => {
    const amount = (key: keyof RateDraft) => (value[key].trim() === '' ? null : Number(value[key]));
    return {
      input: amount('input'),
      cacheRead: amount('cacheRead'),
      cacheWrite: amount('cacheWrite'),
      output: amount('output'),
      ...(value.cacheWrite1h.trim() ? { cacheWrite1h: amount('cacheWrite1h') } : {}),
    };
  };
  return draft.mode === 'official'
    ? { mode: 'official' }
    : {
        mode: 'manual',
        rates: rates(draft.rates),
        ...(draft.flexEnabled ? { flexRates: rates(draft.flexRates) } : {}),
        ...(draft.batchEnabled ? { batchRates: rates(draft.batchRates) } : {}),
        ...Object.fromEntries(
          (['longContext', 'flexLongContext', 'batchLongContext'] as const)
            .filter(
              (key) =>
                draft[key].aboveInputTokens.trim() &&
                (key !== 'flexLongContext' || draft.flexEnabled) &&
                (key !== 'batchLongContext' || draft.batchEnabled)
            )
            .map((key) => [
              key,
              {
                aboveInputTokens: Number(draft[key].aboveInputTokens),
                rates: rates(draft[key].rates),
              },
            ])
        ),
        ...(draft.sourceUrl.trim() ? { sourceUrl: draft.sourceUrl.trim() } : {}),
        ...(draft.checkedAt.trim() ? { checkedAt: draft.checkedAt.trim() } : {}),
      };
}

export type ModelDraft = {
  title: string;
  connectionRef: string;
  modelId: string;
  modelFamily: ModelFamily | '';
  maxOutputTokens: string;
  inputTokenLimit: string;
  tokenizer: TokenizerProfileId | '';
  temperature: string;
  topP: string;
  stopSequences: string[];
  safetySettings: GeminiSafetySettings;
  thinkingLevel: string;
  timeoutSeconds: string;
  structuredOutput: 'default' | 'on' | 'off';
  reasoningEffort: string;
  outputEffort: string;
  verbosity: string;
  reasoningMode: string;
  reasoningContext: string;
  serviceTier: string;
  executionMode: ModelExecutionMode;
  cacheMode: string;
  cacheTtl: string;
  thinkingMode: string;
  longContext: boolean;
  enabled: boolean;
  providerOptions: string;
  pricing: PricingDraft;
};
export const initialModel = (): ModelDraft => ({
  title: '',
  connectionRef: '',
  modelId: '',
  modelFamily: '',
  maxOutputTokens: '8192',
  inputTokenLimit: '',
  tokenizer: '',
  temperature: '',
  topP: '',
  stopSequences: [],
  safetySettings: {},
  thinkingLevel: '',
  timeoutSeconds: '600',
  structuredOutput: 'default',
  reasoningEffort: '',
  outputEffort: '',
  verbosity: '',
  reasoningMode: '',
  reasoningContext: '',
  serviceTier: '',
  executionMode: 'realtime',
  cacheMode: '',
  cacheTtl: '',
  thinkingMode: '',
  longContext: false,
  enabled: true,
  providerOptions: '',
  pricing: pricingDraft(),
});
export function modelDraft(value: ModelPreset): ModelDraft {
  return {
    title: value.title,
    connectionRef: value.connectionId,
    modelId: value.modelId,
    modelFamily: value.modelFamily ?? '',
    maxOutputTokens: String(value.maxOutputTokens),
    inputTokenLimit: value.inputTokenLimit === undefined ? '' : String(value.inputTokenLimit),
    tokenizer: value.tokenizer ?? '',
    temperature: value.temperature === null ? '' : String(value.temperature),
    topP: value.topP === undefined ? '' : String(value.topP),
    stopSequences: [...(value.stopSequences ?? [])],
    safetySettings: { ...(value.safetySettings ?? {}) },
    thinkingLevel: value.thinkingLevel ?? '',
    timeoutSeconds: value.timeoutMs === undefined ? '' : String(value.timeoutMs / 1000),
    structuredOutput:
      value.structuredOutput === undefined ? 'default' : value.structuredOutput ? 'on' : 'off',
    reasoningEffort: value.reasoningEffort ?? '',
    outputEffort: value.outputEffort ?? '',
    verbosity: value.verbosity ?? '',
    reasoningMode: value.reasoningMode ?? '',
    reasoningContext: value.reasoningContext ?? '',
    serviceTier: value.serviceTier ?? '',
    executionMode: value.executionMode ?? 'realtime',
    cacheMode: value.cacheMode ?? '',
    cacheTtl: value.cacheTtl ?? '',
    thinkingMode: value.thinkingMode ?? '',
    longContext: value.longContext === true,
    enabled: value.enabled !== false,
    providerOptions:
      value.providerOptions === undefined ? '' : JSON.stringify(value.providerOptions, null, 2),
    pricing: pricingDraft(value.pricing),
  };
}
function supportedDraft(draft: ModelDraft, connection: LibraryConnection): ModelDraft {
  const family = effectiveModelFamily(connection.protocol, draft.modelId, draft.modelFamily);
  const keys = modelFamilyOptionKeys(connection.protocol, family);
  const defaults = initialModel();
  const next = { ...draft };
  for (const key of GENERATION_KEYS) {
    if (key === 'modelFamily' || key === 'maxOutputTokens' || !(key in next) || keys.includes(key))
      continue;
    Object.assign(next, { [key]: defaults[key as keyof ModelDraft] });
  }
  if (connection.protocol === 'codex-app-server-v1' || connection.protocol === 'fixture-sse-v1')
    next.providerOptions = '';
  if (!supportsBatchExecution(connection)) next.executionMode = 'realtime';
  return next;
}
export function selectModelConnection(
  draft: ModelDraft,
  connection: LibraryConnection
): ModelDraft {
  const judgmentOnly = isJudgmentOnlyProtocol(connection.protocol);
  return supportedDraft(
    {
      ...draft,
      connectionRef: connection.id,
      modelId: judgmentOnly ? TYPESAFE_JUDGMENT_MODEL : '',
      title: judgmentOnly && !draft.title.trim() ? 'JEV' : draft.title,
      maxOutputTokens: judgmentOnly ? '256' : draft.maxOutputTokens || '8192',
      modelFamily: '',
    },
    connection
  );
}
export function selectModelFamily(
  draft: ModelDraft,
  modelFamily: ModelFamily | '',
  connection: LibraryConnection
): ModelDraft {
  return supportedDraft({ ...draft, modelFamily }, connection);
}
export function modelPayload(draft: ModelDraft, connection: LibraryConnection) {
  const judgmentOnly = isJudgmentOnlyProtocol(connection.protocol);
  const providerOptions =
    !judgmentOnly &&
    connection.protocol !== 'codex-app-server-v1' &&
    connection.protocol !== 'fixture-sse-v1'
      ? parseProviderOptionsText(draft.providerOptions)
      : undefined;
  return {
    title: draft.title,
    connectionId: connection.id,
    modelId: draft.modelId,
    ...(draft.modelFamily ? { modelFamily: draft.modelFamily } : {}),
    maxOutputTokens: judgmentOnly ? 256 : Number(draft.maxOutputTokens),
    ...(!judgmentOnly && draft.inputTokenLimit !== ''
      ? { inputTokenLimit: Number(draft.inputTokenLimit) }
      : {}),
    ...(!judgmentOnly && draft.tokenizer ? { tokenizer: draft.tokenizer } : {}),
    temperature: judgmentOnly || draft.temperature === '' ? null : Number(draft.temperature),
    enabled: draft.enabled,
    ...(judgmentOnly && draft.longContext ? { longContext: true } : {}),
    ...(draft.topP !== '' ? { topP: Number(draft.topP) } : {}),
    ...(draft.stopSequences.length ? { stopSequences: [...draft.stopSequences] } : {}),
    ...(Object.keys(draft.safetySettings).length
      ? { safetySettings: { ...draft.safetySettings } }
      : {}),
    ...(draft.thinkingLevel ? { thinkingLevel: draft.thinkingLevel } : {}),
    ...(draft.timeoutSeconds !== ''
      ? { timeoutMs: Math.round(Number(draft.timeoutSeconds) * 1000) }
      : {}),
    ...(draft.structuredOutput !== 'default'
      ? { structuredOutput: draft.structuredOutput === 'on' }
      : {}),
    ...(draft.reasoningEffort ? { reasoningEffort: draft.reasoningEffort } : {}),
    ...(draft.outputEffort ? { outputEffort: draft.outputEffort } : {}),
    ...(draft.verbosity ? { verbosity: draft.verbosity } : {}),
    ...(draft.reasoningMode ? { reasoningMode: draft.reasoningMode } : {}),
    ...(draft.reasoningContext ? { reasoningContext: draft.reasoningContext } : {}),
    ...(draft.serviceTier ? { serviceTier: draft.serviceTier } : {}),
    ...(supportsBatchExecution(connection) && draft.executionMode === 'batch'
      ? { executionMode: 'batch' as const }
      : {}),
    ...(draft.cacheMode ? { cacheMode: draft.cacheMode } : {}),
    ...(draft.cacheTtl ? { cacheTtl: draft.cacheTtl } : {}),
    ...(draft.thinkingMode ? { thinkingMode: draft.thinkingMode } : {}),
    ...(providerOptions !== undefined ? { providerOptions } : {}),
    pricing: pricingPayload(draft.pricing),
  };
}

export function providerOptionsDraftError(
  draft: ModelDraft,
  connection: LibraryConnection
): string | null {
  if (
    isJudgmentOnlyProtocol(connection.protocol) ||
    connection.protocol === 'codex-app-server-v1' ||
    connection.protocol === 'fixture-sse-v1'
  )
    return null;
  try {
    parseProviderOptionsText(draft.providerOptions);
    return null;
  } catch (error) {
    switch (error instanceof ProviderOptionsError ? error.code : undefined) {
      case 'PROVIDER_OPTIONS_OBJECT':
      case 'PROVIDER_OPTIONS_JSON':
        return 'providerOptions는 JSON 객체로 입력해 주세요.';
      case 'PROVIDER_OPTIONS_TOO_LARGE':
        return `providerOptions가 너무 커요. ${formatNumber(PROVIDER_OPTIONS_MAX_CHARS)}자 이하로 줄여 주세요.`;
      case 'PROVIDER_OPTIONS_SENSITIVE_FIELD':
        return 'providerOptions에 API 키, 토큰, 비밀값을 넣지 마세요. 프로바이더의 API 키 입력란을 사용해 주세요.';
      default:
        return 'providerOptions JSON을 확인해 주세요.';
    }
  }
}
export function modelDraftError(draft: ModelDraft, connection: LibraryConnection): string | null {
  const providerError = providerOptionsDraftError(draft, connection);
  if (providerError) return providerError;
  if (draft.tokenizer && !TOKENIZER_PROFILES.some((profile) => profile.id === draft.tokenizer))
    return '토크나이저를 자동 또는 목록의 값으로 선택해 주세요.';
  try {
    validateModelPricing(pricingPayload(draft.pricing));
    if (!isJudgmentOnlyProtocol(connection.protocol) && !draft.maxOutputTokens.trim())
      return '최대 출력 토큰을 입력해 주세요.';
    validateModelOptions(
      generationFromModel(modelPayload(draft, connection) as ModelPreset),
      connection.protocol
    );
    if (
      connection.protocol === 'vertex-gemini-v1' &&
      draft.executionMode === 'batch' &&
      parseVertexEndpoint(connection.endpoint)?.location !== 'global'
    )
      return 'Vertex Deferred 실행은 위치가 global인 연결에서만 사용할 수 있어요.';
    return null;
  } catch (error) {
    const code = error instanceof ProviderContractError ? error.code : undefined;
    return `생성 설정을 확인해 주세요. ${code === 'INVALID_MODEL_PRICING' ? '요금은 0 이상, 장문 기준은 양의 정수로 입력해 주세요. 출처는 HTTPS 주소와 유효한 확인일을 사용해요.' : code === 'CACHE_TTL_REQUIRES_CACHE_MODE' ? '캐시 유지 시간을 지정하려면 캐시 기준점이나 자동 캐싱 방식을 선택해 주세요. 현재 방식에서는 프로바이더 기본값만 사용할 수 있어요.' : '모델이 지원하지 않는 옵션이에요.'}`;
  }
}
