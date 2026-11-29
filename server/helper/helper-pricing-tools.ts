import type { Connection, ModelPreset } from '../../core/product.js';
import {
  resolveModelPricing,
  validateJudgmentPricing,
  validateModelPricing,
} from '../../core/model-pricing.js';
import {
  DEFAULT_JUDGMENT_SELECTION,
  isJudgmentConnection,
  judgmentPriceFor,
  judgmentPriceKey,
  judgmentPriceTarget,
  judgmentPricingRates,
  judgmentPricingSnapshot,
  judgmentProtocol,
  type JudgmentPriceEntry,
  type JudgmentPriceTarget,
  type JudgmentPricing,
} from '../../core/judgment-settings.js';
import { JEV_ENDPOINT } from '../execution/judgment.js';
import {
  modelWorkspace,
  updateModelWorkspace,
  validateJudgmentPriceTarget,
} from '../library/prompt-workspace.js';
import { AppError, HelperToolError } from '../app-errors.js';
import { fields, HttpError, number, record, text } from '../request-validation.js';
import type { Store } from '../store.js';
import {
  backfillUnpricedCalls,
  backfillUnpricedJudgmentCalls,
} from '../providers/usage-backfill.js';

export type PricingAction = 'read' | 'update' | 'backfill';

const backfillFields = (result: Record<string, unknown>) =>
  Object.fromEntries(
    ['unpricedCalls', 'estimatedCalls', 'partialCalls', 'stillUnknownCalls', 'addedUsd'].map(
      (key) => [key, result[key]]
    )
  );

const hostname = (endpoint: string) => {
  try {
    return new URL(endpoint).hostname;
  } catch {
    return null;
  }
};

function runPricingAction(store: Store, action: PricingAction, value: unknown): unknown {
  const args = record(value);
  const target = ['modelId', 'judgment', 'judgmentTarget'];
  fields(
    args,
    action === 'update' ? [...target, 'expectedRevision', 'pricing', 'backfill'] : target
  );
  if (args.backfill !== undefined && typeof args.backfill !== 'boolean')
    throw new HttpError(400, 'Invalid backfill');
  if (args.judgment !== undefined || args.judgmentTarget !== undefined) {
    assertJudgmentPricingRequest(store, action, args);
    const result = judgmentPricingTool(store, action, args) as Record<string, unknown>;
    return args.backfill === true
      ? {
          ...result,
          backfill: backfillFields(
            judgmentPricingTool(store, 'backfill', args) as Record<string, unknown>
          ),
        }
      : result;
  }
  const modelId = text(args.modelId, 'saved model ID', 100);
  if (action === 'backfill') {
    store.product.assertAvailable('model', modelId);
    return { modelId, ...backfillUnpricedCalls(store, modelId) };
  }
  const expectedRevision =
    action === 'update' ? number(args.expectedRevision, 'model revision', 1) : undefined;
  let model =
    expectedRevision === undefined
      ? store.product.available<ModelPreset>('model', modelId)
      : store.product.editable<ModelPreset>('model', modelId, expectedRevision);
  const connection = store.product.stored<Connection>('connection', model.connectionId);
  if (expectedRevision !== undefined) {
    let pricing: ReturnType<typeof validateModelPricing>;
    try {
      pricing = validateModelPricing(args.pricing);
    } catch {
      throw new HelperToolError(400, 'INVALID_MODEL_PRICING');
    }
    model = store.product.save(
      'model',
      { ...model, pricing },
      modelId,
      expectedRevision
    ) as ModelPreset;
  }
  const backfill =
    action === 'update' && args.backfill === true
      ? backfillUnpricedCalls(store, modelId)
      : undefined;
  return {
    ...(backfill ? { backfill } : {}),
    modelId: model.id,
    title: model.title,
    revision: model.revision,
    providerModelId: model.modelId,
    connectionId: model.connectionId,
    connectionTitle: connection.title,
    providerHost: hostname(connection.endpoint),
    protocol: connection.protocol,
    serviceTier: model.serviceTier ?? 'default',
    executionMode: model.executionMode ?? 'realtime',
    cacheTtl: model.cacheTtl ?? null,
    pricing: model.pricing ?? { mode: 'official' },
    effective: resolveModelPricing(model, connection) ?? null,
  };
}

export const readModelPricing = (store: Store, value: unknown) =>
  runPricingAction(store, 'read', value);
export const updateModelPricing = (store: Store, value: unknown) =>
  runPricingAction(store, 'update', value);
export const backfillModelPricing = (store: Store, value: unknown) =>
  runPricingAction(store, 'backfill', value);

export function assertJudgmentPricingRequest(
  store: Store,
  action: PricingAction,
  args: Record<string, unknown>
) {
  if (args.judgment !== true || args.modelId !== undefined)
    throw new HelperToolError(
      400,
      'PRICING_TARGET_INVALID',
      'Give either modelId or judgment:true.'
    );
  if (
    action === 'update' &&
    number(args.expectedRevision, 'model workspace revision') !== modelWorkspace(store).revision
  )
    throw new AppError(409, 'REVISION_CONFLICT');
}

function judgmentPricingTool(store: Store, action: PricingAction, args: Record<string, unknown>) {
  const current = modelWorkspace(store);
  const chosen = judgmentPriceTarget(current.judgment ?? DEFAULT_JUDGMENT_SELECTION);
  const target =
    args.judgmentTarget === undefined ? chosen : validateJudgmentPriceTarget(args.judgmentTarget);
  const key = judgmentPriceKey(target);
  const describe = (entries: JudgmentPriceEntry[] | undefined) =>
    describeJudgmentTarget(store, target, judgmentPriceFor(entries, target));
  if (action === 'backfill') {
    const backfill = backfillUnpricedJudgmentCalls(
      store,
      target,
      judgmentPriceFor(current.judgmentPricing, target)
    );
    return { judgment: true, ...describe(current.judgmentPricing), ...backfill };
  }
  if (action === 'update') {
    if (target.connectionId && !pricedConnection(store, target))
      throw new HelperToolError(400, 'JUDGMENT_CONNECTION_INVALID');
    let pricing: JudgmentPricing | undefined;
    if (args.pricing !== null) {
      try {
        pricing = validateJudgmentPricing(args.pricing, target.provider);
      } catch {
        throw new HelperToolError(400, 'INVALID_MODEL_PRICING');
      }
    }
    const others = (current.judgmentPricing ?? []).filter(
      (entry) => judgmentPriceKey(entry) !== key
    );
    updateModelWorkspace(store, {
      expectedRevision: number(args.expectedRevision, 'model workspace revision'),
      routes: current.routes,
      translationPolicy: current.translationPolicy,
      judgmentPricing: pricing ? [...others, { ...target, pricing }] : others,
    });
  }
  const workspace = modelWorkspace(store);
  return {
    judgment: true,
    revision: workspace.revision,
    current: key === judgmentPriceKey(chosen),
    ...describe(workspace.judgmentPricing),
    storedTargets: (workspace.judgmentPricing ?? []).map(({ pricing, ...stored }) => {
      const { effective: _effective, ...summary } = describeJudgmentTarget(store, stored, pricing);
      return summary;
    }),
  };
}

function pricedConnection(store: Store, target: JudgmentPriceTarget) {
  if (target.provider === 'typesafe' || !store.product.isLive('connection', target.connectionId!))
    return false;
  const connection = store.product.stored<Connection>('connection', target.connectionId!);
  return isJudgmentConnection(target.provider, { ...connection, enabled: true });
}

function describeJudgmentTarget(
  store: Store,
  target: JudgmentPriceTarget,
  pricing: JudgmentPricing | undefined
) {
  let connection: Connection | undefined;
  if (target.connectionId) {
    try {
      connection = store.product.stored<Connection>('connection', target.connectionId);
    } catch (error) {
      if (!(error instanceof HttpError) || error.statusCode !== 404) throw error;
    }
  }
  return {
    judgmentTarget: target,
    provider: target.provider,
    providerModelId: target.modelId,
    connectionId: target.connectionId ?? null,
    connectionTitle: connection?.title ?? null,
    providerHost:
      target.provider === 'typesafe'
        ? hostname(JEV_ENDPOINT)
        : target.provider === 'openai'
          ? 'api.openai.com'
          : target.provider === 'gemini'
            ? 'generativelanguage.googleapis.com'
            : connection
              ? hostname(connection.endpoint)
              : null,
    protocol: judgmentProtocol(target.provider),
    rateFields: judgmentPricingRates(target.provider),
    pricing: pricing ?? null,
    effective: judgmentPricingSnapshot(target, pricing) ?? null,
  };
}
