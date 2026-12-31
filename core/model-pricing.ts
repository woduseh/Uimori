import {
  PROVIDER_PROTOCOLS,
  supportsBatchExecution,
  type Connection,
  type ModelPreset,
} from './product.js';
import type { ModelPricing, PricingSnapshot, TokenRates } from './pricing-types.js';
import { ProviderContractError } from './provider-errors.js';
import {
  JUDGMENT_PROTOCOLS,
  judgmentPricingRates,
  type JudgmentPricing,
  type JudgmentProtocol,
  type JudgmentProvider,
} from './judgment-settings.js';

const fail = (detail?: string): never => {
  throw new ProviderContractError('INVALID_MODEL_PRICING', detail);
};
function object(
  value: unknown,
  allowed: readonly string[],
  path = 'pricing'
): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    return fail(`${path} must be an object`);
  const unknown = Object.keys(value).filter((key) => !allowed.includes(key));
  if (unknown.length)
    return fail(`${path}: unknown key ${unknown.join(', ')} (allowed: ${allowed.join(', ')})`);
  return value as Record<string, unknown>;
}
function amount(value: unknown, path: string): number | null {
  if (value === null) return null;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1e6)
    return fail(`${path} must be a non-negative number (USD per 1M tokens) or null`);
  return value;
}
function string(value: unknown, max = 500, path = 'value'): string {
  if (typeof value !== 'string' || !value.trim() || value.length > max)
    return fail(`${path} must be a non-empty string (max ${max} chars)`);
  return value;
}
function rates(
  value: unknown,
  path = 'pricing.rates',
  supported?: (keyof TokenRates)[]
): TokenRates {
  const b = object(value, ['input', 'cacheRead', 'cacheWrite', 'output', 'cacheWrite1h'], path);
  const rate = (key: keyof TokenRates) =>
    supported && !supported.includes(key) && !Object.hasOwn(b, key)
      ? null
      : amount(b[key], `${path}.${key}`);
  return {
    input: rate('input'),
    cacheRead: rate('cacheRead'),
    cacheWrite: rate('cacheWrite'),
    output: rate('output'),
    ...(Object.hasOwn(b, 'cacheWrite1h') ? { cacheWrite1h: rate('cacheWrite1h') } : {}),
  };
}
function integer(value: unknown, min: number, max: number, path: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max)
    return fail(`${path} must be an integer between ${min} and ${max}`);
  return value;
}
function checkedDate(value: unknown, path = 'pricing.checkedAt'): string {
  const result = string(value, 40, path);
  if (
    !/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z)?$/.test(result) ||
    !Number.isFinite(Date.parse(result)) ||
    new Date(result).toISOString().slice(0, 10) !== result.slice(0, 10)
  )
    return fail(`${path} must be YYYY-MM-DD or an ISO-8601 UTC timestamp`);
  return result;
}
function sourceUrl(value: unknown, path = 'pricing.sourceUrl'): string {
  const result = string(value, 2000, path);
  let url: URL;
  try {
    url = new URL(result);
  } catch {
    return fail(`${path} must be a valid https:// URL`);
  }
  if (url.protocol !== 'https:' || url.username || url.password)
    return fail(`${path} must be an https:// URL without credentials`);
  return result;
}
function contextRates(value: unknown, path: string) {
  const b = object(value, ['aboveInputTokens', 'rates'], path);
  return {
    aboveInputTokens: integer(b.aboveInputTokens, 1, 100_000_000, `${path}.aboveInputTokens`),
    rates: rates(b.rates, `${path}.rates`),
  };
}
export function validateModelPricing(value: unknown): ModelPricing {
  return parseModelPricing(value);
}
function parseModelPricing(value: unknown, supported?: (keyof TokenRates)[]): ModelPricing {
  const b = object(
    value,
    [
      'mode',
      'rates',
      'flexRates',
      'batchRates',
      'longContext',
      'flexLongContext',
      'batchLongContext',
      'sourceUrl',
      'checkedAt',
    ],
    'pricing'
  );
  if (b.mode === 'official') {
    if (Object.keys(b).length !== 1)
      return fail('pricing with mode="official" accepts only "mode"');
    return { mode: 'official' };
  }
  if (b.mode !== 'manual') return fail('pricing.mode must be "official" or "manual"');
  const result: Extract<ModelPricing, { mode: 'manual' }> = {
    mode: 'manual',
    rates: rates(b.rates, 'pricing.rates', supported),
  };
  for (const key of ['flexRates', 'batchRates'] as const)
    if (Object.hasOwn(b, key)) result[key] = rates(b[key], `pricing.${key}`);
  for (const key of ['longContext', 'flexLongContext', 'batchLongContext'] as const)
    if (Object.hasOwn(b, key)) result[key] = contextRates(b[key], `pricing.${key}`);
  if (result.flexLongContext && !result.flexRates)
    return fail('pricing.flexLongContext requires pricing.flexRates');
  if (result.batchLongContext && !result.batchRates)
    return fail('pricing.batchLongContext requires pricing.batchRates');
  if (Object.hasOwn(b, 'sourceUrl')) result.sourceUrl = sourceUrl(b.sourceUrl);
  if (Object.hasOwn(b, 'checkedAt')) result.checkedAt = checkedDate(b.checkedAt);
  return result;
}
export function validateJudgmentPricing(
  value: unknown,
  provider: JudgmentProvider
): JudgmentPricing {
  const allowed = judgmentPricingRates(provider);
  const pricing = parseModelPricing(value, allowed);
  if (pricing.mode !== 'manual') return fail('judgment pricing requires mode="manual"');
  const disallowed = Object.keys(pricing).filter(
    (key) => !['mode', 'rates', 'sourceUrl', 'checkedAt'].includes(key)
  );
  if (disallowed.length)
    return fail(
      `judgment pricing does not support ${disallowed.join(', ')} (allowed: mode, rates, sourceUrl, checkedAt)`
    );
  const rates = pricing.rates;
  const unsupported = (Object.keys(rates) as (keyof TokenRates)[]).filter(
    (key) => !allowed.includes(key) && rates[key] !== null
  );
  if (unsupported.length)
    return fail(
      `judgment provider "${provider}" does not accept non-null rates for ${unsupported.join(', ')} (allowed: ${allowed.join(', ')})`
    );
  if (allowed.every((key) => rates[key] === null))
    return fail(`judgment pricing requires at least one non-null rate (${allowed.join(', ')})`);
  const { cacheWrite1h: _cacheWrite1h, ...standard } = rates;
  return { ...pricing, rates: standard };
}
export function validatePricingSnapshot(value: unknown): PricingSnapshot {
  const b = object(value, [
    'version',
    'protocol',
    'modelId',
    'source',
    'sourceUrl',
    'checkedAt',
    'serviceTier',
    'rates',
    'standardRates',
    'standardLongContext',
    'flexRates',
    'flexLongContext',
    'longContext',
    'cacheTtl',
    'notes',
  ]);
  if (
    b.version !== 1 ||
    (!PROVIDER_PROTOCOLS.includes(b.protocol as Connection['protocol']) &&
      !JUDGMENT_PROTOCOLS.includes(b.protocol as JudgmentProtocol)) ||
    !['official', 'manual', 'catalog'].includes(String(b.source))
  )
    return fail();
  const checkedAt = string(b.checkedAt, 40);
  if (
    !/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z)?$/.test(checkedAt) ||
    !Number.isFinite(Date.parse(checkedAt)) ||
    new Date(checkedAt).toISOString().slice(0, 10) !== checkedAt.slice(0, 10)
  )
    return fail();
  if (!Array.isArray(b.notes) || b.notes.length > 20) return fail();
  const result: PricingSnapshot = {
    version: 1,
    protocol: b.protocol as PricingSnapshot['protocol'],
    modelId: string(b.modelId, 200),
    source: b.source as PricingSnapshot['source'],
    checkedAt,
    serviceTier: string(b.serviceTier, 100),
    rates: rates(b.rates),
    notes: b.notes.map((note) => string(note, 1000)),
  };
  if (Object.hasOwn(b, 'sourceUrl')) {
    const value = string(b.sourceUrl, 2000);
    let url: URL;
    try {
      url = new URL(value);
    } catch {
      return fail();
    }
    if (url.protocol !== 'https:' || url.username || url.password) return fail();
    result.sourceUrl = value;
  }
  if (Object.hasOwn(b, 'standardLongContext'))
    result.standardLongContext = contextRates(
      b.standardLongContext,
      'pricingSnapshot.standardLongContext'
    );
  if (Object.hasOwn(b, 'standardRates'))
    result.standardRates = rates(b.standardRates, 'pricingSnapshot.standardRates');
  if (Object.hasOwn(b, 'flexRates'))
    result.flexRates = rates(b.flexRates, 'pricingSnapshot.flexRates');
  if (Object.hasOwn(b, 'cacheTtl'))
    result.cacheTtl = string(b.cacheTtl, 100, 'pricingSnapshot.cacheTtl');
  if (Object.hasOwn(b, 'longContext')) {
    const long = object(
      b.longContext,
      ['aboveInputTokens', 'rates'],
      'pricingSnapshot.longContext'
    );
    result.longContext = {
      aboveInputTokens: integer(
        long.aboveInputTokens,
        1,
        100_000_000,
        'pricingSnapshot.longContext.aboveInputTokens'
      ),
      rates: rates(long.rates, 'pricingSnapshot.longContext.rates'),
    };
  }
  if (Object.hasOwn(b, 'flexLongContext')) {
    const long = object(
      b.flexLongContext,
      ['aboveInputTokens', 'rates'],
      'pricingSnapshot.flexLongContext'
    );
    result.flexLongContext = {
      aboveInputTokens: integer(
        long.aboveInputTokens,
        1,
        100_000_000,
        'pricingSnapshot.flexLongContext.aboveInputTokens'
      ),
      rates: rates(long.rates, 'pricingSnapshot.flexLongContext.rates'),
    };
    if (!result.flexRates) return fail('pricingSnapshot.flexLongContext requires flexRates');
  }
  return result;
}
function exactEndpoint(connection: Connection, host: string, paths = ['/v1']): boolean {
  try {
    const url = new URL(connection.endpoint);
    return (
      url.origin === `https://${host}` &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash &&
      paths.includes(url.pathname.replace(/\/$/, ''))
    );
  } catch {
    return false;
  }
}

export function resolveModelPricing(
  model: Pick<ModelPreset, 'modelId' | 'serviceTier' | 'cacheTtl' | 'pricing' | 'executionMode'>,
  connection: Connection,
  now = new Date().toISOString()
): PricingSnapshot | undefined {
  const batch = model.executionMode === 'batch';
  if (batch && !supportsBatchExecution(connection)) return undefined;
  const tier = batch
    ? connection.protocol === 'vertex-gemini-v1'
      ? 'deferred'
      : 'batch'
    : connection.protocol === 'vertex-gemini-v1'
      ? 'standard'
      : (model.serviceTier ?? 'default');
  const base = {
    version: 1 as const,
    protocol: connection.protocol,
    modelId: model.modelId,
    serviceTier: tier,
    ...(model.cacheTtl ? { cacheTtl: model.cacheTtl } : {}),
  };
  const config =
    model.pricing === undefined
      ? { mode: 'official' as const }
      : validateModelPricing(model.pricing);
  if (config.mode === 'manual') {
    const selected = batch ? config.batchRates : tier === 'flex' ? config.flexRates : config.rates;
    if (!selected) return undefined;
    const longContext = batch
      ? config.batchLongContext
      : tier === 'flex'
        ? config.flexLongContext
        : config.longContext;
    return validatePricingSnapshot({
      ...base,
      source: 'manual',
      checkedAt: config.checkedAt ?? now,
      ...(config.sourceUrl ? { sourceUrl: config.sourceUrl } : {}),
      rates: selected,
      ...(longContext ? { longContext } : {}),
      ...(config.longContext ? { standardLongContext: config.longContext } : {}),
      ...(batch
        ? {
            standardRates: config.rates,
            ...(config.flexRates
              ? {
                  flexRates: config.flexRates,
                  ...(config.flexLongContext ? { flexLongContext: config.flexLongContext } : {}),
                }
              : {}),
          }
        : config.flexRates
          ? {
              standardRates: config.rates,
              flexRates: config.flexRates,
              ...(config.flexLongContext ? { flexLongContext: config.flexLongContext } : {}),
            }
          : {}),
      notes: [],
    });
  }

  if (
    connection.protocol === 'vercel-chat-v1' &&
    exactEndpoint(connection, 'ai-gateway.vercel.sh')
  ) {
    const entry = connection.catalog.find((item) => item.id === model.modelId);
    if (!entry?.pricing) return undefined;
    const selected = ['auto', 'default', 'standard'].includes(tier)
      ? entry.pricing
      : entry.pricing.serviceTiers && Object.hasOwn(entry.pricing.serviceTiers, tier)
        ? entry.pricing.serviceTiers[tier]
        : undefined;
    if (!selected) return undefined;
    const flex = entry.pricing.serviceTiers?.flex;
    return validatePricingSnapshot({
      ...base,
      source: 'catalog',
      sourceUrl: 'https://ai-gateway.vercel.sh/v1/models',
      checkedAt: connection.catalogUpdatedAt ?? now,
      rates: selected.rates,
      standardRates: entry.pricing.rates,
      ...(entry.pricing.longContext ? { standardLongContext: entry.pricing.longContext } : {}),
      ...(selected.longContext ? { longContext: selected.longContext } : {}),
      ...(flex
        ? {
            flexRates: flex.rates,
            ...(flex.longContext ? { flexLongContext: flex.longContext } : {}),
          }
        : {}),
      notes: [],
    });
  }
  return undefined;
}
