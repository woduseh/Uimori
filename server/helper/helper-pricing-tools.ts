import type { Connection } from '../../core/product.js';
import {
  resolveModelPricing,
  validateJudgmentPricing,
  validateModelPricing,
} from '../../core/model-pricing.js';
import {
  DEFAULT_JUDGMENT_SELECTION,
  isJudgmentConnection,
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
import { resolveEffectiveJudgmentPricing } from '../execution/judgment-runtime.js';
import {
  modelWorkspace,
  updateModelWorkspace,
  validateJudgmentPriceTarget,
} from '../library/prompt-workspace.js';
import { AppError, HelperToolError } from '../app-errors.js';
import { choice, fields, HttpError, number, record, text } from '../request-validation.js';
import type { Store } from '../store.js';
import {
  backfillUnpricedCalls,
  backfillUnpricedJudgmentCalls,
  summarizeUnpricedCalls,
  summarizeUnpricedJudgmentCalls,
  type UsageBackfillOptions,
} from '../providers/usage-backfill.js';

export type PricingAction = 'read' | 'update' | 'backfill';

const backfillFields = (result: Record<string, unknown>) => ({
  ...Object.fromEntries(
    ['unpricedCalls', 'estimatedCalls', 'partialCalls', 'stillUnknownCalls', 'addedUsd'].map(
      (key) => [key, result[key]]
    )
  ),
  ...Object.fromEntries(
    (['reestimatedCalls', 'unchangedCalls', 'netDeltaUsd'] as const)
      .filter((key) => result[key] !== undefined)
      .map((key) => [key, result[key]])
  ),
  ...(result.dryRun === true ? { dryRun: true } : {}),
  ...(Array.isArray(result.missingRateFields)
    ? { missingRateFields: result.missingRateFields }
    : {}),
});

function pricingValidationDetail(error: unknown): string | undefined {
  if (!(error instanceof Error)) return undefined;
  const trimmed = error.message.replace(/^INVALID_MODEL_PRICING(?::\s*)?/u, '').trim();
  return trimmed || undefined;
}

const hostname = (endpoint: string) => {
  try {
    return new URL(endpoint).hostname;
  } catch {
    return null;
  }
};

function backfillOptions(
  args: Record<string, unknown>,
  allowExecutionMode: boolean
): UsageBackfillOptions {
  const from = args.from === undefined ? undefined : text(args.from, 'backfill start date', 20);
  const to = args.to === undefined ? undefined : text(args.to, 'backfill end date', 20);
  if (!allowExecutionMode && args.executionMode !== undefined)
    throw new HttpError(400, 'Judgment backfill does not accept executionMode');
  const executionMode =
    args.executionMode === undefined
      ? undefined
      : (choice(args.executionMode, ['batch', 'realtime'], 'execution mode') as
          | 'batch'
          | 'realtime');
  if (args.includePartial !== undefined && typeof args.includePartial !== 'boolean')
    throw new HttpError(400, 'Invalid includePartial');
  if (args.reestimate !== undefined && typeof args.reestimate !== 'boolean')
    throw new HttpError(400, 'Invalid reestimate');
  if (!allowExecutionMode && args.reestimate !== undefined)
    throw new HttpError(400, 'Judgment backfill does not accept reestimate');
  if (args.dryRun !== undefined && typeof args.dryRun !== 'boolean')
    throw new HttpError(400, 'Invalid dryRun');
  return {
    ...(from !== undefined ? { from } : {}),
    ...(to !== undefined ? { to } : {}),
    ...(executionMode !== undefined ? { executionMode } : {}),
    ...(args.includePartial === true ? { includePartial: true } : {}),
    ...(args.reestimate === true ? { reestimate: true } : {}),
    ...(args.dryRun === true ? { dryRun: true } : {}),
  };
}

function runPricingAction(store: Store, action: PricingAction, value: unknown): unknown {
  const args = record(value);
  const target = ['modelId', 'judgment', 'judgmentTarget'];
  const backfillFilterFields = [
    'from',
    'to',
    'executionMode',
    'includePartial',
    'reestimate',
    'dryRun',
  ];
  fields(
    args,
    action === 'update'
      ? [...target, 'expectedRevision', 'pricing', 'backfill', ...backfillFilterFields]
      : action === 'backfill'
        ? [...target, ...backfillFilterFields]
        : target
  );
  if (args.backfill !== undefined && typeof args.backfill !== 'boolean')
    throw new HttpError(400, 'Invalid backfill');
  const hasBackfillFilters = backfillFilterFields.some((key) => args[key] !== undefined);
  if (action === 'update' && args.backfill !== true && hasBackfillFilters)
    throw new HttpError(400, 'Backfill filters require backfill:true');
  if (args.judgment !== undefined || args.judgmentTarget !== undefined) {
    assertJudgmentPricingRequest(store, action, args);
    const filter =
      action === 'backfill' || (action === 'update' && args.backfill === true)
        ? backfillOptions(args, false)
        : {};
    const result = judgmentPricingTool(store, action, args, filter) as Record<string, unknown>;
    return args.backfill === true
      ? {
          ...result,
          backfill: {
            ...filter,
            ...backfillFields(
              judgmentPricingTool(store, 'backfill', args, filter) as Record<string, unknown>
            ),
          },
        }
      : result;
  }
  const modelId = text(args.modelId, 'saved model ID', 100);
  const filter =
    action === 'backfill' || (action === 'update' && args.backfill === true)
      ? backfillOptions(args, true)
      : {};
  if (action === 'backfill') {
    store.product.assertAvailable('model', modelId);
    return { modelId, ...filter, ...backfillUnpricedCalls(store, modelId, filter) };
  }
  const expectedRevision =
    action === 'update' && args.expectedRevision !== undefined
      ? number(args.expectedRevision, 'model revision', 1)
      : undefined;
  let model =
    action === 'update'
      ? store.product.editable('model', modelId, expectedRevision)
      : store.product.available('model', modelId);
  const connection = store.product.stored('connection', model.connectionId);
  if (action === 'update') {
    let pricing: ReturnType<typeof validateModelPricing>;
    try {
      pricing = validateModelPricing(args.pricing);
    } catch (error) {
      throw new HelperToolError(400, 'INVALID_MODEL_PRICING', pricingValidationDetail(error));
    }
    model = store.product.saveModel({ ...model, pricing }, modelId, expectedRevision);
  }
  const backfill =
    action === 'update' && args.backfill === true
      ? { ...filter, ...backfillUnpricedCalls(store, modelId, filter) }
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
    ...(action === 'read' ? { unpricedSummary: summarizeUnpricedCalls(store, model.id) } : {}),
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
    args.expectedRevision !== undefined &&
    number(args.expectedRevision, 'model workspace revision') !== modelWorkspace(store).revision
  )
    throw new AppError(409, 'REVISION_CONFLICT');
}

function judgmentPricingTool(
  store: Store,
  action: PricingAction,
  args: Record<string, unknown>,
  filter: Pick<UsageBackfillOptions, 'from' | 'to' | 'includePartial' | 'dryRun'> = {}
) {
  const current = modelWorkspace(store);
  const chosen = judgmentPriceTarget(current.judgment ?? DEFAULT_JUDGMENT_SELECTION);
  const target =
    args.judgmentTarget === undefined ? chosen : validateJudgmentPriceTarget(args.judgmentTarget);
  const key = judgmentPriceKey(target);
  const resolvePrice = (entries: JudgmentPriceEntry[] | undefined) =>
    resolveEffectiveJudgmentPricing(store, entries, target);
  const describe = (entries: JudgmentPriceEntry[] | undefined) =>
    describeJudgmentTarget(store, target, resolvePrice(entries));
  if (action === 'backfill') {
    const backfill = backfillUnpricedJudgmentCalls(
      store,
      target,
      resolvePrice(current.judgmentPricing),
      filter
    );
    return { judgment: true, ...describe(current.judgmentPricing), ...filter, ...backfill };
  }
  if (action === 'update') {
    if (target.connectionId && !pricedConnection(store, target))
      throw new HelperToolError(
        400,
        'JUDGMENT_CONNECTION_INVALID',
        `connectionId "${target.connectionId}" is not an available ${target.provider} judgment connection.`
      );
    let pricing: JudgmentPricing | undefined;
    if (args.pricing !== null) {
      try {
        pricing = validateJudgmentPricing(args.pricing, target.provider);
      } catch (error) {
        throw new HelperToolError(400, 'INVALID_MODEL_PRICING', pricingValidationDetail(error));
      }
    }
    const others = (current.judgmentPricing ?? []).filter(
      (entry) => judgmentPriceKey(entry) !== key
    );
    updateModelWorkspace(store, {
      ...(args.expectedRevision !== undefined
        ? { expectedRevision: number(args.expectedRevision, 'model workspace revision') }
        : {}),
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
    ...(action === 'read'
      ? { unpricedSummary: summarizeUnpricedJudgmentCalls(store, target) }
      : {}),
    storedTargets: (workspace.judgmentPricing ?? []).map(({ pricing, ...stored }) => {
      const { effective: _effective, ...summary } = describeJudgmentTarget(store, stored, pricing);
      return summary;
    }),
  };
}

function pricedConnection(store: Store, target: JudgmentPriceTarget) {
  if (target.provider === 'typesafe' || !store.product.isLive('connection', target.connectionId!))
    return false;
  const connection = store.product.stored('connection', target.connectionId!);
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
      connection = store.product.stored('connection', target.connectionId);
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
