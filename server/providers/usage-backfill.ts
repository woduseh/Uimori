import { canonicalJson } from '../../core/canonical-json.js';
import { isBatchProtocol, isJudgmentOnlyProtocol } from '../../core/product.js';
import { resolveModelPricing } from '../../core/model-pricing.js';
import { estimateCost, normalizePricingServiceTier } from '../../core/pricing-estimate.js';
import { providerCacheUsage } from '../../core/provider-cache-usage.js';
import type { PricingSnapshot } from '../../core/pricing-types.js';
import type { Json } from '../../core/transport.js';
import {
  judgmentPricingSnapshot,
  judgmentProtocol,
  type JudgmentPriceTarget,
  type JudgmentPricing,
} from '../../core/judgment-settings.js';
import { DEFAULT_JUDGMENT_TARGET } from '../execution/judgment.js';
import { resolveEffectiveJudgmentPricing } from '../execution/judgment-runtime.js';
import { migratedJevConnectionId } from '../execution/jev-migration.js';
import { judgmentSettings } from '../library/prompt-workspace.js';
import { HttpError } from '../request-validation.js';
import type { Store } from '../store.js';
import { usageDateBounds } from './usage-report.js';

export const PRICED_AFTER_CALL = 'PRICED_AFTER_CALL';
export const REPRICED_AFTER_CALL = 'REPRICED_AFTER_CALL';

export type UsageBackfillOptions = {
  from?: string;
  to?: string;
  executionMode?: 'batch' | 'realtime';
  includePartial?: boolean;
  reestimate?: boolean;
  dryRun?: boolean;
};

export type UsageBackfill = {
  unpricedCalls: number;
  estimatedCalls: number;
  partialCalls: number;
  stillUnknownCalls: number;
  addedUsd: number;
  reestimatedCalls?: number;
  unchangedCalls?: number;
  netDeltaUsd?: number;
  dryRun?: true;
  missingRateFields?: string[];
};

export type UnpricedAttemptsSummary = {
  unpricedCalls: number;
  partialCalls: number;
  hasCacheRead: boolean;
  hasCacheWrite: boolean;
  hasCacheWrite1h: boolean;
  maxInputTokens: number | null;
  modes: { realtime: number; batch: number };
};

const unpriced = `is_synthetic=0 AND status!='running'
  AND (cost_usd IS NULL OR cost_usd<0) AND COALESCE(estimate_status,'unavailable')='unavailable'
  AND COALESCE(json_type(request,'$.pricingSnapshot'),'null')='null'`;

const unpricedOrPartial = `is_synthetic=0 AND status!='running'
  AND (cost_usd IS NULL OR cost_usd<0)
  AND (
    (COALESCE(estimate_status,'unavailable')='unavailable'
      AND COALESCE(json_type(request,'$.pricingSnapshot'),'null')='null')
    OR estimate_status='partial'
  )`;

function summarizeRows(protocol: string, rows: Record<string, unknown>[]): UnpricedAttemptsSummary {
  let unpricedCalls = 0;
  let partialCalls = 0;
  let hasCacheRead = false;
  let hasCacheWrite = false;
  let hasCacheWrite1h = false;
  let maxInputTokens: number | null = null;
  const modes = { realtime: 0, batch: 0 };

  for (const row of rows) {
    if (row.estimate_status === 'partial') partialCalls++;
    else unpricedCalls++;
    if (row.mode === 'batch') modes.batch++;
    else modes.realtime++;
    if (typeof row.input_tokens === 'number' && Number.isSafeInteger(row.input_tokens)) {
      maxInputTokens =
        maxInputTokens === null ? row.input_tokens : Math.max(maxInputTokens, row.input_tokens);
    }
    if (row.raw_usage !== null && row.raw_usage !== undefined) {
      try {
        const raw = JSON.parse(String(row.raw_usage));
        const cache = providerCacheUsage(protocol, raw);
        if (cache) {
          if (cache.readTokens !== null && cache.readTokens > 0) hasCacheRead = true;
          if (cache.writeTokens !== null && cache.writeTokens > 0) hasCacheWrite = true;
          if (
            cache.write1hTokens !== null &&
            cache.write1hTokens !== undefined &&
            cache.write1hTokens > 0
          )
            hasCacheWrite1h = true;
        }
      } catch {
        // Ignore malformed historical raw_usage payloads.
      }
    }
  }

  return {
    unpricedCalls,
    partialCalls,
    hasCacheRead,
    hasCacheWrite,
    hasCacheWrite1h,
    maxInputTokens,
    modes,
  };
}

export function summarizeUnpricedCalls(store: Store, modelId: string): UnpricedAttemptsSummary {
  const model = store.product.stored('model', modelId);
  const connection = store.product.stored('connection', model.connectionId);
  if (isJudgmentOnlyProtocol(connection.protocol)) {
    return summarizeUnpricedJudgmentCalls(store, {
      provider: 'typesafe-compatible',
      connectionId: connection.id,
      modelId: model.modelId,
    });
  }
  const rows = store.db
    .prepare(
      `SELECT input_tokens,raw_usage,estimate_status,json_extract(request,'$.executionMode') AS mode
       FROM attempts WHERE connection_id=? AND model_id=? AND usage_kind!='judgment' AND ${unpricedOrPartial}`
    )
    .all(connection.id, model.modelId) as Record<string, unknown>[];
  return summarizeRows(connection.protocol, rows);
}

export function summarizeUnpricedJudgmentCalls(
  store: Store,
  target: JudgmentPriceTarget
): UnpricedAttemptsSummary {
  const protocol = judgmentProtocol(target.provider);
  const includeLegacyTypesafe =
    target.provider === 'typesafe-compatible' &&
    Boolean(target.connectionId) &&
    migratedJevConnectionId(store.db) === target.connectionId;
  const rows = store.db
    .prepare(
      `SELECT input_tokens,raw_usage,estimate_status,NULL AS mode
       FROM attempts WHERE usage_kind='judgment' AND model_id=? AND ${unpricedOrPartial}
         AND (
           ((json_extract(request,'$.protocol')=?
             OR (json_extract(request,'$.protocol') IS NULL AND connection_id=?))
             AND (? IS NULL OR connection_id=?))
           OR (? = 1 AND connection_id=?
             AND (json_extract(request,'$.protocol')='typesafe-systemone-v1'
               OR json_extract(request,'$.protocol') IS NULL))
         )`
    )
    .all(
      target.modelId,
      protocol,
      target.provider === 'typesafe' ? DEFAULT_JUDGMENT_TARGET.connectionId : null,
      target.connectionId ?? null,
      target.connectionId ?? null,
      includeLegacyTypesafe ? 1 : 0,
      DEFAULT_JUDGMENT_TARGET.connectionId
    ) as Record<string, unknown>[];
  return summarizeRows(protocol, rows);
}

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
  if (isJudgmentOnlyProtocol(connection.protocol)) {
    const target: JudgmentPriceTarget = {
      provider: 'typesafe-compatible',
      connectionId: connection.id,
      modelId: model.modelId,
    };
    return backfillUnpricedJudgmentCalls(
      store,
      target,
      resolveEffectiveJudgmentPricing(store, judgmentSettings(store).prices, target),
      options
    );
  }
  if (
    options.executionMode !== undefined &&
    options.executionMode !== 'batch' &&
    options.executionMode !== 'realtime'
  )
    throw new HttpError(400, 'Invalid backfill execution mode');
  const dateFilter = dateFilterSql(options);
  const batchPricing = resolveModelPricing({ ...model, executionMode: 'batch' }, connection);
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
  const baseEligibility = options.includePartial === true ? unpricedOrPartial : unpriced;
  const eligibility =
    options.reestimate === true
      ? `is_synthetic=0 AND status!='running' AND (cost_usd IS NULL OR cost_usd<0) AND (
          (${baseEligibility})
          OR (estimate_status='estimated' AND usage_detached=0 AND json_type(raw_usage)='object')
        )`
      : baseEligibility;
  const run = () =>
    priceRows(
      store,
      (mode, detached) => {
        if (mode === 'batch') return batchPricing;
        // Detached calls may predate the current connection or the v1.9.0 Batch restrictions.
        if (detached && isBatchProtocol(connection.protocol)) return undefined;
        return realtimePricing;
      },
      store.db
        .prepare(
          `SELECT id,input_tokens,output_tokens,raw_usage,usage_detached,estimate_status,estimated_usd,estimated_subtotal_usd,
                  json_extract(response,'$.estimatedCost.lines') AS prev_lines,
                  json_extract(request,'$.pricingSnapshot.serviceTier') AS prev_tier,
                  json_extract(request,'$.executionMode') AS mode
           FROM attempts WHERE connection_id=? AND model_id=? AND usage_kind!='judgment' AND ${eligibility}${modeClause}${dateFilter.sql}`
        )
        .all(connection.id, model.modelId, ...dateFilter.params),
      options.dryRun === true,
      options.reestimate === true
    );
  return options.dryRun === true ? run() : store.transaction(run);
}

export function backfillUnpricedJudgmentCalls(
  store: Store,
  target: JudgmentPriceTarget,
  pricing: JudgmentPricing | undefined,
  options: Pick<UsageBackfillOptions, 'from' | 'to' | 'includePartial' | 'dryRun'> = {}
): UsageBackfill {
  const dateFilter = dateFilterSql(options);
  const snapshot = judgmentPricingSnapshot(target, pricing);
  if (!snapshot)
    throw new HttpError(409, 'PRICING_UNAVAILABLE: Save a price for this judgment target first.');
  const eligibility = options.includePartial === true ? unpricedOrPartial : unpriced;
  const includeLegacyTypesafe =
    target.provider === 'typesafe-compatible' &&
    Boolean(target.connectionId) &&
    migratedJevConnectionId(store.db) === target.connectionId;
  const run = () =>
    priceRows(
      store,
      () => snapshot,
      store.db
        .prepare(
          `SELECT id,input_tokens,output_tokens,raw_usage,usage_detached,estimate_status,estimated_subtotal_usd,
                  json_extract(response,'$.estimatedCost.lines') AS prev_lines,
                  NULL AS mode
           FROM attempts WHERE usage_kind='judgment' AND model_id=? AND ${eligibility}
             AND (
               ((json_extract(request,'$.protocol')=?
                 OR (json_extract(request,'$.protocol') IS NULL AND connection_id=?))
                 AND (? IS NULL OR connection_id=?))
               OR (? = 1 AND connection_id=?
                 AND (json_extract(request,'$.protocol')='typesafe-systemone-v1'
                   OR json_extract(request,'$.protocol') IS NULL))
             )${dateFilter.sql}`
        )
        .all(
          target.modelId,
          snapshot.protocol,
          target.provider === 'typesafe' ? DEFAULT_JUDGMENT_TARGET.connectionId : null,
          target.connectionId ?? null,
          target.connectionId ?? null,
          includeLegacyTypesafe ? 1 : 0,
          DEFAULT_JUDGMENT_TARGET.connectionId,
          ...dateFilter.params
        ),
      options.dryRun === true
    );
  return options.dryRun === true ? run() : store.transaction(run);
}

function countMissingLines(rawLines: unknown): number | null {
  if (typeof rawLines !== 'string') return null;
  try {
    const parsed = JSON.parse(rawLines);
    if (!Array.isArray(parsed)) return null;
    return parsed.filter(
      (item) => item && typeof item === 'object' && (item as { usd?: unknown }).usd === null
    ).length;
  } catch {
    return null;
  }
}

function priceRows(
  store: Store,
  resolvePricing: (mode: unknown, detached: boolean) => PricingSnapshot | undefined,
  rows: Record<string, unknown>[],
  dryRun = false,
  reestimate = false
): UsageBackfill {
  const update = store.db.prepare(
    `UPDATE attempts SET estimated_usd=?,estimated_subtotal_usd=?,estimate_status=?,
       response=json_set(response,'$.estimatedCost',json(?)),
       request=CASE WHEN usage_detached=1 THEN request ELSE json_set(request,'$.pricingSnapshot',json(?)) END
     WHERE id=?`
  );
  const result: UsageBackfill = {
    unpricedCalls: rows.filter((row) => row.estimate_status !== 'estimated').length,
    estimatedCalls: 0,
    partialCalls: 0,
    stillUnknownCalls: 0,
    addedUsd: 0,
    ...(reestimate ? { reestimatedCalls: 0, unchangedCalls: 0, netDeltaUsd: 0 } : {}),
    ...(dryRun ? { dryRun: true } : {}),
  };
  const missingRateFields = new Set<string>();
  for (const row of rows) {
    const wasEstimated = row.estimate_status === 'estimated';
    const wasPartial = row.estimate_status === 'partial';
    const prevSubtotal =
      wasPartial &&
      typeof row.estimated_subtotal_usd === 'number' &&
      row.estimated_subtotal_usd >= 0
        ? row.estimated_subtotal_usd
        : 0;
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
    if (wasEstimated) {
      if (
        !pricing ||
        (typeof row.prev_tier === 'string' &&
          normalizePricingServiceTier(row.prev_tier) !==
            normalizePricingServiceTier(pricing.serviceTier)) ||
        !estimate ||
        estimate.status !== 'estimated' ||
        typeof estimate.usd !== 'number'
      ) {
        if (reestimate) result.unchangedCalls = (result.unchangedCalls ?? 0) + 1;
        continue;
      }
      const prevUsd =
        typeof row.estimated_usd === 'number' && Number.isFinite(row.estimated_usd)
          ? row.estimated_usd
          : 0;
      let sameLines = false;
      if (typeof row.prev_lines === 'string') {
        try {
          sameLines =
            canonicalJson(JSON.parse(row.prev_lines) as Json) ===
            canonicalJson(estimate.lines as unknown as Json);
        } catch {
          sameLines = false;
        }
      }
      if (Math.abs(estimate.usd - prevUsd) <= 1e-12 && sameLines) {
        if (reestimate) result.unchangedCalls = (result.unchangedCalls ?? 0) + 1;
        continue;
      }
      if (!dryRun) {
        update.run(
          estimate.usd,
          estimate.subtotalUsd,
          estimate.status,
          JSON.stringify({
            ...estimate,
            notes: [...new Set([...estimate.notes, REPRICED_AFTER_CALL])],
          }),
          JSON.stringify(pricing),
          String(row.id)
        );
      }
      if (reestimate) {
        const delta = estimate.usd - prevUsd;
        result.reestimatedCalls = (result.reestimatedCalls ?? 0) + 1;
        result.addedUsd += Math.max(0, delta);
        result.netDeltaUsd = (result.netDeltaUsd ?? 0) + delta;
      }
      continue;
    }
    if (!pricing || !estimate || estimate.status === 'unavailable') {
      result.stillUnknownCalls++;
      continue;
    }
    if (estimate.status === 'partial') {
      for (const item of estimate.lines) {
        if (item.usd === null && item.rate === null && (item.tokens === null || item.tokens > 0)) {
          missingRateFields.add(item.kind);
        }
      }
    }
    if (wasPartial) {
      const prevMissing = countMissingLines(row.prev_lines);
      const nextMissing = estimate.lines.filter((item) => item.usd === null).length;
      const nextValue = estimate.usd ?? estimate.subtotalUsd;
      const improved =
        estimate.status === 'estimated' ||
        (prevMissing !== null && nextMissing < prevMissing) ||
        nextValue > prevSubtotal + 1e-12;
      if (!improved) {
        result.stillUnknownCalls++;
        continue;
      }
    }
    if (!dryRun) {
      update.run(
        estimate.usd,
        estimate.subtotalUsd,
        estimate.status,
        JSON.stringify({ ...estimate, notes: [...estimate.notes, PRICED_AFTER_CALL] }),
        JSON.stringify(pricing),
        String(row.id)
      );
    }
    if (estimate.status === 'estimated') result.estimatedCalls++;
    else result.partialCalls++;
    const delta = (estimate.usd ?? estimate.subtotalUsd) - prevSubtotal;
    result.addedUsd += Math.max(0, delta);
    if (reestimate) result.netDeltaUsd = (result.netDeltaUsd ?? 0) + delta;
  }
  if (missingRateFields.size > 0) {
    result.missingRateFields = [...missingRateFields].sort();
  }
  if (!dryRun && (result.estimatedCalls || result.partialCalls || result.reestimatedCalls)) {
    store.invalidated('usage');
  }
  return result;
}
