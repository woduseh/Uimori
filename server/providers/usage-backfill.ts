import { supportsBatchExecution } from '../../core/product.js';
import { resolveModelPricing } from '../../core/model-pricing.js';
import { estimateCost } from '../../core/pricing-estimate.js';
import type { PricingSnapshot } from '../../core/pricing-types.js';
import {
  judgmentPricingSnapshot,
  type JudgmentPriceTarget,
  type JudgmentPricing,
} from '../../core/judgment-settings.js';
import { DEFAULT_JUDGMENT_TARGET } from '../execution/judgment.js';
import { HttpError } from '../request-validation.js';
import type { Store } from '../store.js';
import { usageDateBounds } from './usage-report.js';

export const PRICED_AFTER_CALL = 'PRICED_AFTER_CALL';

export type UsageBackfillOptions = {
  from?: string;
  to?: string;
  executionMode?: 'batch' | 'realtime';
};

export type UsageBackfill = {
  unpricedCalls: number;
  estimatedCalls: number;
  partialCalls: number;
  stillUnknownCalls: number;
  addedUsd: number;
};

const unpriced = `is_synthetic=0 AND status!='running'
  AND (cost_usd IS NULL OR cost_usd<0) AND COALESCE(estimate_status,'unavailable')='unavailable'
  AND COALESCE(json_type(request,'$.pricingSnapshot'),'null')='null'`;

function dateFilterSql(options: Pick<UsageBackfillOptions, 'from' | 'to'>) {
  const { after, until } = usageDateBounds({ from: options.from, to: options.to });
  const clauses: string[] = [];
  const params: string[] = [];
  if (after !== undefined) {
    clauses.push('started_at>=?');
    params.push(after);
  }
  if (until !== undefined) {
    clauses.push('started_at<?');
    params.push(until);
  }
  return {
    sql: clauses.length ? ` AND ${clauses.join(' AND ')}` : '',
    params,
  };
}

export function backfillUnpricedCalls(
  store: Store,
  modelId: string,
  options: UsageBackfillOptions = {}
): UsageBackfill {
  const model = store.product.stored('model', modelId);
  const connection = store.product.stored('connection', model.connectionId);
  const supportsBatch = supportsBatchExecution(connection.protocol);
  if (
    options.executionMode !== undefined &&
    options.executionMode !== 'batch' &&
    options.executionMode !== 'realtime'
  )
    throw new HttpError(400, 'Invalid backfill execution mode');
  const dateFilter = dateFilterSql(options);
  const batchPricing = supportsBatch
    ? resolveModelPricing({ ...model, executionMode: 'batch' }, connection)
    : undefined;
  const realtimePricing = resolveModelPricing(
    model.executionMode === 'batch' ? { ...model, executionMode: 'realtime' } : model,
    connection
  );
  const requiredPricing =
    options.executionMode === 'batch'
      ? batchPricing
      : options.executionMode === 'realtime'
        ? realtimePricing
        : model.executionMode === 'batch'
          ? batchPricing
          : realtimePricing;
  if (!requiredPricing)
    throw new HttpError(409, 'PRICING_UNAVAILABLE: Save a price for this model first.');
  const modeClause =
    options.executionMode === 'batch'
      ? " AND json_extract(request,'$.executionMode')='batch'"
      : options.executionMode === 'realtime'
        ? " AND COALESCE(json_extract(request,'$.executionMode'),'realtime')!='batch'"
        : '';
  return store.transaction(() =>
    priceRows(
      store,
      (mode, detached) => {
        if (mode === 'batch') return batchPricing;
        if (supportsBatch && detached) return undefined;
        return realtimePricing;
      },
      store.db
        .prepare(
          `SELECT id,input_tokens,output_tokens,raw_usage,usage_detached,json_extract(request,'$.executionMode') AS mode
           FROM attempts WHERE connection_id=? AND model_id=? AND usage_kind!='judgment' AND ${unpriced}${modeClause}${dateFilter.sql}`
        )
        .all(connection.id, model.modelId, ...dateFilter.params)
    )
  );
}

export function backfillUnpricedJudgmentCalls(
  store: Store,
  target: JudgmentPriceTarget,
  pricing: JudgmentPricing | undefined,
  options: Pick<UsageBackfillOptions, 'from' | 'to'> = {}
): UsageBackfill {
  const dateFilter = dateFilterSql(options);
  const snapshot = judgmentPricingSnapshot(target, pricing);
  if (!snapshot)
    throw new HttpError(409, 'PRICING_UNAVAILABLE: Save a price for this judgment target first.');
  return store.transaction(() =>
    priceRows(
      store,
      () => snapshot,
      store.db
        .prepare(
          `SELECT id,input_tokens,output_tokens,raw_usage,usage_detached,NULL AS mode
           FROM attempts WHERE usage_kind='judgment' AND model_id=? AND ${unpriced}
             AND (json_extract(request,'$.protocol')=?
               OR (json_extract(request,'$.protocol') IS NULL AND connection_id=?))
             AND (? IS NULL OR connection_id=?)${dateFilter.sql}`
        )
        .all(
          target.modelId,
          snapshot.protocol,
          target.provider === 'typesafe' ? DEFAULT_JUDGMENT_TARGET.connectionId : null,
          target.connectionId ?? null,
          target.connectionId ?? null,
          ...dateFilter.params
        )
    )
  );
}

function priceRows(
  store: Store,
  resolvePricing: (mode: unknown, detached: boolean) => PricingSnapshot | undefined,
  rows: Record<string, unknown>[]
): UsageBackfill {
  const update = store.db.prepare(
    `UPDATE attempts SET estimated_usd=?,estimated_subtotal_usd=?,estimate_status=?,
       response=json_set(response,'$.estimatedCost',json(?)),
       request=CASE WHEN usage_detached=1 THEN request ELSE json_set(request,'$.pricingSnapshot',json(?)) END
     WHERE id=?`
  );
  const result: UsageBackfill = {
    unpricedCalls: rows.length,
    estimatedCalls: 0,
    partialCalls: 0,
    stillUnknownCalls: 0,
    addedUsd: 0,
  };
  for (const row of rows) {
    const detached = Number(row.usage_detached) === 1;
    const pricing = resolvePricing(row.mode, detached);
    const asyncTier =
      pricing?.serviceTier === 'batch' || pricing?.serviceTier === 'deferred'
        ? pricing.serviceTier
        : undefined;
    const raw = row.raw_usage === null ? null : JSON.parse(String(row.raw_usage));
    const reportedTier =
      raw !== null &&
      typeof raw === 'object' &&
      !Array.isArray(raw) &&
      typeof (raw as Record<string, unknown>).service_tier === 'string'
        ? String((raw as Record<string, unknown>).service_tier)
        : undefined;
    const anthropicBatch = row.mode === 'batch' && pricing?.protocol === 'anthropic-messages-v1';
    const actualTier = anthropicBatch && pricing?.serviceTier === 'batch' ? 'batch' : reportedTier;
    const estimate =
      !pricing || (row.mode === 'batch' && !asyncTier)
        ? undefined
        : estimateCost(
            pricing,
            {
              inputTokens: row.input_tokens as number | null,
              outputTokens: row.output_tokens as number | null,
              raw,
            },
            actualTier
          );
    if (!pricing || !estimate || estimate.status === 'unavailable') {
      result.stillUnknownCalls++;
      continue;
    }
    update.run(
      estimate.usd,
      estimate.subtotalUsd,
      estimate.status,
      JSON.stringify({ ...estimate, notes: [...estimate.notes, PRICED_AFTER_CALL] }),
      JSON.stringify(pricing),
      String(row.id)
    );
    if (estimate.status === 'estimated') result.estimatedCalls++;
    else result.partialCalls++;
    result.addedUsd += estimate.usd ?? estimate.subtotalUsd;
  }
  return result;
}
