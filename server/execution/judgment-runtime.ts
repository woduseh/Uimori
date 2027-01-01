import { isDeepStrictEqual } from 'node:util';
import type { Connection, ModelPreset } from '../../core/product.js';
import type { WireRecord } from '../../core/transport.js';
import {
  TYPESAFE_JUDGMENT_MODEL,
  isJudgmentConnection,
  judgmentPriceFor,
  judgmentPriceTarget,
  judgmentPricingSnapshot,
  type JudgmentPricing,
} from '../../core/judgment-settings.js';
import {
  DEFAULT_JUDGMENT_TARGET,
  JudgmentError,
  targetFromJudgmentWire,
  type JudgmentHooks,
} from './judgment.js';
import { migrateLegacyJevProvider } from './jev-migration.js';
import { judgmentSettings } from '../library/prompt-workspace.js';
import type { Store } from '../store.js';
import { HttpError } from '../request-validation.js';

function findMatchingModelPreset(
  store: Store,
  connectionId: string,
  modelId: string
): ModelPreset | undefined {
  return store.product
    .all('model')
    .find((item) => item.connectionId === connectionId && item.modelId === modelId);
}

function modelFallbackJudgmentPricing(model: ModelPreset | undefined): JudgmentPricing | undefined {
  if (!model || model.pricing?.mode !== 'manual') return undefined;
  const { input, output } = model.pricing.rates;
  if (input === null && output === null) return undefined;
  return {
    mode: 'manual',
    rates: { input, cacheRead: null, cacheWrite: null, output },
    ...(model.pricing.sourceUrl ? { sourceUrl: model.pricing.sourceUrl } : {}),
    ...(model.pricing.checkedAt ? { checkedAt: model.pricing.checkedAt } : {}),
  };
}

function resolveImplicitTypesafeSelection(store: Store): {
  provider: 'typesafe-compatible';
  connectionId: string;
  modelId: string;
  images: boolean;
  longContext?: boolean;
} | null {
  const connection = store.product
    .all('connection')
    .find((item) => item.enabled && item.protocol === 'typesafe-systemone-v1');
  if (!connection) return null;
  const models = store.product
    .all('model')
    .filter((item) => item.connectionId === connection.id && item.enabled !== false);
  const preferred = models.find((item) => item.modelId === TYPESAFE_JUDGMENT_MODEL) ?? models[0];
  return {
    provider: 'typesafe-compatible',
    connectionId: connection.id,
    modelId: preferred?.modelId ?? TYPESAFE_JUDGMENT_MODEL,
    images: false,
    ...(preferred?.longContext === true ? { longContext: true } : {}),
  };
}

export function judgmentRuntime(
  store: Store,
  legacyCredential?: JudgmentHooks['credential']
): Pick<JudgmentHooks, 'target' | 'credential' | 'settings' | 'pricingSnapshot'> {
  let settings = judgmentSettings(store);
  if (settings.selection.provider === 'typesafe') {
    migrateLegacyJevProvider(store);
    settings = judgmentSettings(store);
  }
  const { prices } = settings;
  const resolvedSelection =
    settings.selection.provider === 'typesafe'
      ? (resolveImplicitTypesafeSelection(store) ?? settings.selection)
      : settings.selection;

  const priceTarget = judgmentPriceTarget(resolvedSelection);
  let pricingSnapshot = judgmentPricingSnapshot(priceTarget, judgmentPriceFor(prices, priceTarget));

  if (resolvedSelection.provider === 'typesafe') {
    return {
      ...(pricingSnapshot ? { pricingSnapshot } : {}),
      credential: legacyCredential ?? (() => undefined),
      settings: { images: false, longContext: false },
    };
  }

  let connection: Connection | undefined;
  try {
    connection = store.product.stored('connection', resolvedSelection.connectionId);
  } catch (error) {
    if (!(error instanceof HttpError) || error.statusCode !== 404) throw error;
  }
  const captured = connection;
  const matchedModel = captured
    ? findMatchingModelPreset(store, captured.id, resolvedSelection.modelId)
    : undefined;
  if (!pricingSnapshot && resolvedSelection.provider === 'typesafe-compatible') {
    pricingSnapshot = judgmentPricingSnapshot(
      priceTarget,
      modelFallbackJudgmentPricing(matchedModel)
    );
  }
  const suffix = resolvedSelection.provider === 'typesafe-compatible' ? 'systemone' : 'decisions';
  const longContext =
    resolvedSelection.provider === 'typesafe-compatible'
      ? (resolvedSelection.longContext ?? matchedModel?.longContext === true)
      : false;
  return {
    ...(pricingSnapshot ? { pricingSnapshot } : {}),
    target: {
      provider: resolvedSelection.provider,
      connectionId: resolvedSelection.connectionId,
      modelId: resolvedSelection.modelId,
      endpoint: captured ? `${captured.endpoint.replace(/\/+$/u, '')}/${suffix}` : '',
    },
    settings: { images: resolvedSelection.images, longContext },
    credential: () => {
      if (!captured || !isJudgmentConnection(resolvedSelection.provider, captured))
        throw new JudgmentError('JUDGMENT_CONNECTION_UNAVAILABLE');
      try {
        store.product.authorize(captured);
      } catch (error) {
        if (error instanceof HttpError && (error.statusCode === 403 || error.statusCode === 404))
          throw new JudgmentError('JUDGMENT_CONNECTION_UNAVAILABLE');
        throw error;
      }
      return captured.credentialRef ? store.credentials.get(captured.credentialRef) : undefined;
    },
  };
}

export function assertJudgmentRuntimeWire(
  wire: WireRecord,
  runtime: Pick<JudgmentHooks, 'target'>
) {
  const expected = runtime.target ?? DEFAULT_JUDGMENT_TARGET;
  if (!isDeepStrictEqual(targetFromJudgmentWire(wire), expected))
    throw new JudgmentError('JUDGMENT_ATTEMPT_MISMATCH');
}
