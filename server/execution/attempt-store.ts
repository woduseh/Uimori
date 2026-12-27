import { randomUUID } from 'node:crypto';
import type { UsageKind } from '#contracts';
import type { Attempt } from '../../core/product.js';
import type { ProviderResult, WireRecord } from '../../core/transport.js';
import { estimateCost } from '../../core/pricing-estimate.js';
import { inferUsageKind, usageOnlyWire, usageOnlyResult } from '../providers/usage-accounting.js';
import { HttpError, parse } from '../request-validation.js';
import { reportUnexpectedFailure } from '../unexpected-failure.js';
import type { Store } from '../store.js';

const json = JSON.stringify;
type AttemptRow = Omit<
  Attempt,
  'pricingSnapshot' | 'pricingStartedAt' | 'estimatedCost' | 'request' | 'response' | 'rawUsage'
> & { request: string; response: string | null; rawUsage: string | null };
type AccountingRequest = Partial<
  Pick<WireRecord, 'pricingSnapshot' | 'executionMode' | 'protocol'>
> & {
  diagnosticRetention?: string;
};

// Keep the same accounting-only request on both normal completion and serialization failure.
const retainedRequest = `CASE
  WHEN usage_detached=1 AND json_type(request,'$.judgment.kind')='text'
    THEN json_object('judgment',json_object('kind',json_extract(request,'$.judgment.kind')))
  WHEN usage_detached=1 AND json_extract(request,'$.executionMode')='batch'
    THEN json_object('executionMode','batch')
  WHEN usage_detached=1 THEN '{}'
  ELSE request END`;

function estimateAttemptCost(request: AccountingRequest | null, usage: ProviderResult['usage']) {
  const anthropicBatch =
    request?.executionMode === 'batch' && request?.protocol === 'anthropic-messages-v1';
  const rawUsage = usage.raw;
  const reportedTier =
    rawUsage !== null &&
    typeof rawUsage === 'object' &&
    !Array.isArray(rawUsage) &&
    typeof rawUsage.service_tier === 'string'
      ? rawUsage.service_tier
      : undefined;
  const snapshotTier = request?.pricingSnapshot?.serviceTier;
  const actualTier =
    anthropicBatch && snapshotTier === 'batch'
      ? 'batch'
      : anthropicBatch && reportedTier === 'batch' && snapshotTier !== 'batch'
        ? 'standard'
        : reportedTier;
  let estimatedCost = estimateCost(request?.pricingSnapshot, usage, actualTier);
  if (
    anthropicBatch &&
    request?.pricingSnapshot?.serviceTier !== 'batch' &&
    estimatedCost.status !== 'unavailable'
  )
    estimatedCost = {
      ...estimatedCost,
      usd: estimatedCost.usd === null ? null : estimatedCost.usd * 0.5,
      subtotalUsd: estimatedCost.subtotalUsd * 0.5,
      lines: estimatedCost.lines.map((line) => ({
        ...line,
        rate: line.rate === null ? null : line.rate * 0.5,
        usd: line.usd === null ? null : line.usd * 0.5,
      })),
      notes: [...estimatedCost.notes, 'ANTHROPIC_BATCH_50_PERCENT'],
    };
  return estimatedCost;
}

export class AttemptStore {
  private readonly store: Store;
  constructor(store: Store) {
    this.store = store;
  }

  start(
    chatId: string | null,
    runId: string | null,
    jobId: string | null,
    request: WireRecord,
    accounting?: { kind?: UsageKind; retainContent?: boolean }
  ) {
    const id = randomUUID();
    const numericOnly = accounting?.retainContent === false;
    const safe = numericOnly ? usageOnlyWire(request) : structuredClone(request);
    if (
      safe.body &&
      typeof safe.body === 'object' &&
      !Array.isArray(safe.body) &&
      'opaqueState' in safe.body
    )
      safe.body.opaqueState = '[provider continuation withheld]';
    this.store
      .stmt(
        "INSERT INTO attempts(id,chat_id,run_id,job_id,role,connection_id,model_id,status,request,started_at,usage_kind,usage_detached) VALUES(?,?,?,?,?,?,?,'running',?,?,?,?)"
      )
      .run(
        id,
        chatId,
        runId,
        jobId,
        request.role,
        request.connectionId,
        request.modelId,
        json(safe),
        new Date().toISOString(),
        accounting?.kind ?? inferUsageKind(request),
        numericOnly ? 1 : 0
      );
    return id;
  }
  resume(id: string, owner: { kind: 'run' | 'job'; id: string }, request: WireRecord) {
    const row = this.store
      .stmt('SELECT run_id,job_id,role,connection_id,model_id,request FROM attempts WHERE id=?')
      .get(id);
    const ownerColumn = owner.kind === 'run' ? 'run_id' : 'job_id';
    const batch = this.store
      .stmt(
        `SELECT 1 FROM provider_batches WHERE attempt_id=? AND owner_kind=? AND ${ownerColumn}=?`
      )
      .get(id, owner.kind, owner.id);
    const previous = row ? parse(row.request) : null;
    const rowOwnerId = owner.kind === 'run' ? row?.run_id : row?.job_id;
    if (
      !row ||
      !batch ||
      rowOwnerId !== owner.id ||
      row.role !== request.role ||
      row.connection_id !== request.connectionId ||
      row.model_id !== request.modelId ||
      previous?.protocol !== request.protocol ||
      previous?.bodySha256 !== request.bodySha256 ||
      previous?.stablePrefixSha256 !== request.stablePrefixSha256 ||
      previous?.executionMode !== 'batch'
    )
      throw new HttpError(409, 'Batch attempt recovery mismatch');
    return id;
  }
  finish(id: string, result: ProviderResult) {
    try {
      this.writeFinishedAttempt(id, result);
    } catch (error) {
      const failureLabel = reportUnexpectedFailure('attempt-finish', error);
      try {
        this.writeFinishedAttemptFallback(id, result, failureLabel);
      } catch (fallbackError) {
        reportUnexpectedFailure('attempt-finish', fallbackError);
      }
      throw error;
    }
  }
  private writeFinishedAttemptFallback(id: string, result: ProviderResult, failureLabel: string) {
    const number = (value: unknown) =>
      typeof value === 'number' && Number.isFinite(value) ? value : null;
    const status = typeof result?.status === 'string' ? result.status : 'error';
    let row: Record<string, unknown> | undefined;
    try {
      row = this.store.stmt('SELECT request,usage_detached FROM attempts WHERE id=?').get(id);
    } catch {
      row = undefined;
    }
    let request: AccountingRequest | null = null;
    let estimatedCost: ReturnType<typeof estimateCost> | undefined;
    try {
      request = row ? parse(row.request) : null;
      if (result?.usage && typeof result.usage === 'object') {
        estimatedCost = estimateAttemptCost(request, result.usage);
      }
    } catch {
      estimatedCost = undefined;
    }
    const rawCode = result?.error?.code;
    const safeCode =
      typeof rawCode === 'string' && /^[A-Z][A-Z0-9_]{1,95}$/u.test(rawCode) ? rawCode : null;
    const errorCode =
      row?.usage_detached && request?.diagnosticRetention !== 'safe-code-v1' ? null : safeCode;
    const rawPriceRevision = result?.usage?.priceRevision;
    const priceRevision =
      !row?.usage_detached && typeof rawPriceRevision === 'string' && rawPriceRevision.length <= 128
        ? rawPriceRevision
        : null;
    const finishedAt = new Date().toISOString();
    let responseJson: string;
    try {
      responseJson = json({
        status,
        ...(estimatedCost ? { estimatedCost } : {}),
        executionDiagnostic: { finishedAt, failureLabel },
      });
    } catch {
      responseJson = json({
        status,
        executionDiagnostic: { finishedAt, failureLabel },
      });
    }
    this.store
      .stmt(
        `UPDATE attempts SET status=?,input_tokens=?,output_tokens=?,cost_usd=?,price_revision=?,error=?,
          estimated_usd=?,estimated_subtotal_usd=?,estimate_status=?,response=?,
          request=${retainedRequest}
          WHERE id=? AND status='running'`
      )
      .run(
        status,
        number(result?.usage?.inputTokens),
        number(result?.usage?.outputTokens),
        number(result?.usage?.costUsd),
        priceRevision,
        errorCode,
        estimatedCost ? number(estimatedCost.usd) : null,
        estimatedCost ? number(estimatedCost.subtotalUsd) : null,
        estimatedCost?.status ?? null,
        responseJson,
        id
      );
  }
  private writeFinishedAttempt(id: string, result: ProviderResult) {
    const row = this.store
      .stmt('SELECT request,usage_detached,started_at FROM attempts WHERE id=?')
      .get(id);
    const request: AccountingRequest | null = parse(row?.request);
    const estimatedCost = estimateAttemptCost(request, result.usage);
    const finishedAt = new Date().toISOString();
    const elapsedMs = Date.parse(finishedAt) - Date.parse(String(row?.started_at));
    const { timing, faults, ...reported } = result;
    const executionDiagnostic = {
      finishedAt,
      elapsedMs: Number.isFinite(elapsedMs) && elapsedMs >= 0 ? elapsedMs : null,
      ...(faults?.length ? { faults } : {}),
      ...Object.fromEntries(
        (
          [
            'firstByteMs',
            'firstTextMs',
            'firstThoughtMs',
            'streamMs',
            'requestBytes',
            'responseBytes',
          ] as const
        ).flatMap((key) => {
          const value = timing?.[key];
          return typeof value === 'number' && Number.isFinite(value) && value >= 0
            ? [[key, value]]
            : [];
        })
      ),
    };
    const safeDetachedError =
      request?.diagnosticRetention === 'safe-code-v1' &&
      typeof result.error?.code === 'string' &&
      /^[A-Z][A-Z0-9_]{1,95}$/u.test(result.error.code)
        ? result.error.code
        : null;
    const safe = row?.usage_detached
      ? {
          ...usageOnlyResult(result, estimatedCost),
          ...(safeDetachedError ? { error: { code: safeDetachedError } } : {}),
          executionDiagnostic,
        }
      : {
          ...structuredClone(reported),
          estimatedCost,
          opaqueState: result.opaqueState === null ? null : '[provider continuation withheld]',
          executionDiagnostic,
        };
    this.store
      .stmt(
        `UPDATE attempts SET status=?,response=?,input_tokens=?,output_tokens=?,cost_usd=?,raw_usage=?,price_revision=?,error=?,estimated_usd=?,estimated_subtotal_usd=?,estimate_status=?,request=${retainedRequest} WHERE id=? AND status='running'`
      )
      .run(
        result.status,
        json(safe),
        result.usage.inputTokens,
        result.usage.outputTokens,
        result.usage.costUsd,
        row?.usage_detached ? null : json(result.usage.raw),
        row?.usage_detached ? null : result.usage.priceRevision,
        row?.usage_detached ? safeDetachedError : (result.error?.code ?? null),
        estimatedCost.usd,
        estimatedCost.subtotalUsd,
        estimatedCost.status,
        id
      );
  }
  mock(chatId: string, runId: string | null, jobId: string | null, role: string, input: unknown) {
    const id = randomUUID();
    this.store
      .stmt(
        "INSERT INTO attempts(id,chat_id,run_id,job_id,role,connection_id,model_id,status,request,is_synthetic) VALUES(?,?,?,?,?,'local-scripted','deterministic-fixture','mock',?,1)"
      )
      .run(id, chatId, runId, jobId, role, json({ mock: true, input }));
    return id;
  }
  list(chatId: string): Attempt[] {
    const rows = this.store
      .stmt(`SELECT id, run_id AS runId, job_id AS jobId, role,
        connection_id AS connectionId, model_id AS modelId, status, input_tokens AS inputTokens,
        output_tokens AS outputTokens, cost_usd AS costUsd, raw_usage AS rawUsage,
        price_revision AS priceRevision, error, request, response
        FROM attempts WHERE chat_id=? ORDER BY rowid`)
      .all(chatId) as AttemptRow[];
    return rows.map((row) => {
      const request = parse(row.request);
      const response = parse(row.response);
      return {
        ...row,
        estimatedCost: response?.estimatedCost,
        pricingSnapshot: request?.pricingSnapshot,
        pricingStartedAt: request?.pricingStartedAt,
        rawUsage: parse(row.rawUsage),
        request,
        response,
      };
    });
  }
}
