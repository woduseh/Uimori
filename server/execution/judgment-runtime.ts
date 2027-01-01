import { isDeepStrictEqual } from 'node:util';
import type { Connection, ModelPreset } from '../../core/product.js';
import type { WireRecord } from '../../core/transport.js';
import {
  isJudgmentConnection,
  judgmentPriceFor,
  judgmentPriceTarget,
  judgmentPricingSnapshot,
  modelToJudgmentPricing,
  type JudgmentPriceEntry,
  type JudgmentPriceTarget,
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

function findMatchingModelPresets(
  store: Store,
  connectionId: string,
  modelId: string
): ModelPreset[] {
  return store.product
    .all('model')
    .filter((item) => item.connectionId === connectionId && item.modelId === modelId);
}

export function resolveEffectiveJudgmentPricing(
  store: Store,
  entries: readonly JudgmentPriceEntry[] | undefined,
  target: JudgmentPriceTarget
): JudgmentPricing | undefined {
  const stored = judgmentPriceFor(entries, target);
  if (stored) return stored;
  if (target.provider !== 'typesafe-compatible' || !target.connectionId) return undefined;
  const matching = findMatchingModelPresets(store, target.connectionId, target.modelId);
  const matched = matching.find((item) => item.enabled !== false) ?? matching[0];
  return modelToJudgmentPricing(matched?.pricing);
}

export function judgmentRuntime(
  store: Store,
  legacyCredential?: JudgmentHooks['credential']
): Pick<JudgmentHooks, 'target' | 'credential' | 'settings' | 'pricingSnapshot' | 'timeoutMs'> {
  let settings = judgmentSettings(store);
  if (settings.selection.provider === 'typesafe') {
    migrateLegacyJevProvider(store);
    settings = judgmentSettings(store);
  }
  const { prices } = settings;
  const resolvedSelection = settings.selection;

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
  const matchingModels = captured
    ? findMatchingModelPresets(store, captured.id, resolvedSelection.modelId)
    : [];
  const matchedModel = matchingModels.find((item) => item.enabled !== false) ?? matchingModels[0];
  if (!pricingSnapshot && resolvedSelection.provider === 'typesafe-compatible') {
    pricingSnapshot = judgmentPricingSnapshot(
      priceTarget,
      modelToJudgmentPricing(matchedModel?.pricing)
    );
  }
  const suffix = resolvedSelection.provider === 'typesafe-compatible' ? 'systemone' : 'decisions';
  const longContext =
    resolvedSelection.provider === 'typesafe-compatible'
      ? (resolvedSelection.longContext ?? matchedModel?.longContext === true)
      : false;
  return {
    ...(pricingSnapshot ? { pricingSnapshot } : {}),
    ...(matchedModel?.timeoutMs !== undefined ? { timeoutMs: matchedModel.timeoutMs } : {}),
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
      const liveMatches = findMatchingModelPresets(store, captured.id, resolvedSelection.modelId);
      const liveActive = liveMatches.find((item) => item.enabled !== false);
      if (captured.protocol === 'typesafe-systemone-v1') {
        if (!liveActive) throw new JudgmentError('JUDGMENT_CONNECTION_UNAVAILABLE');
      } else if (liveMatches.length > 0 && !liveActive) {
        throw new JudgmentError('JUDGMENT_CONNECTION_UNAVAILABLE');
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
