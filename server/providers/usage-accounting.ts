import type { DatabaseSync } from 'node:sqlite';
import type { UsageKind } from '#contracts';
import type { ProviderResult, WireRecord } from '../../core/transport.js';
import type { CostEstimate } from '../../core/pricing-types.js';
import { reportUnexpectedFailure } from '../unexpected-failure.js';

export function inferUsageKind(
  wire: Omit<Partial<WireRecord>, 'role'> & { role: WireRecord['role'] | 'status' }
): UsageKind {
  if (
    wire.judgment ||
    wire.protocol === 'typesafe-systemone-v1' ||
    wire.connectionId === 'typesafe-judgment'
  )
    return 'judgment';
  if (wire.agentId) return 'advisor';
  if (wire.nativeScript) return 'script';
  switch (wire.role) {
    case 'main':
      return 'writing';
    case 'translation':
      return 'translation';
    case 'context':
      return 'summary';
    case 'helper':
      return 'helper';
    case 'image':
    case 'illustration':
      return 'image';
    case 'title':
      return 'title';
    case 'script':
      return 'script';
    case 'status':
      return 'status';
    default:
      return 'unclassified';
  }
}
export function helperUsageKind(purpose: string, wire?: Pick<WireRecord, 'role'>): UsageKind {
  if (wire?.role === 'context' || purpose.includes('context') || purpose.includes('compaction'))
    return 'summary';
  if (purpose === 'writing' || purpose.includes('artifact')) return 'helper-artifact';
  return 'helper';
}

export function usageOnlyWire(wire: Partial<WireRecord>): Partial<WireRecord> {
  const pricing = wire.pricingSnapshot;
  return {
    protocol: wire.protocol,
    role: wire.role,
    modelId: wire.modelId,
    pricingStartedAt: wire.pricingStartedAt,
    executionMode: wire.executionMode,
    diagnosticRetention: 'safe-code-v1',
    ...(wire.judgment ? { judgment: { kind: wire.judgment.kind } } : {}),
    ...(pricing ? { pricingSnapshot: { ...pricing, sourceUrl: undefined, notes: [] } } : {}),
  } as Partial<WireRecord>;
}
export function usageOnlyResult(result: ProviderResult, estimate: CostEstimate) {
  const safeRefusal =
    typeof result.refusal === 'string' && /^[A-Z][A-Z0-9_]{1,63}$/u.test(result.refusal.trim())
      ? result.refusal.trim()
      : null;
  return {
    status: result.status,
    ...(safeRefusal ? { refusal: safeRefusal } : {}),
    usage: {
      inputTokens: result.usage.inputTokens,
      outputTokens: result.usage.outputTokens,
      costUsd: result.usage.costUsd,
    },
    estimatedCost: {
      status: estimate.status,
      usd: estimate.usd,
      subtotalUsd: estimate.subtotalUsd,
      lines: [],
      notes: [],
    },
    detailsOmitted: true,
  };
}
export function uncertainAttemptResult(cancelled = false): ProviderResult {
  return {
    status: cancelled ? 'cancelled' : 'error',
    text: '',
    toolCalls: [],
    refusal: null,
    opaqueState: null,
    error: { code: 'PROVIDER_OUTCOME_UNCERTAIN' },
    usage: { inputTokens: null, outputTokens: null, costUsd: null, raw: null, priceRevision: null },
  };
}

export async function finishUncertainAttempt(
  finish: (id: string, result: ProviderResult) => void | Promise<void>,
  id: string,
  cancelled: boolean
): Promise<void> {
  try {
    await finish(id, uncertainAttemptResult(cancelled));
  } catch (error) {
    reportUnexpectedFailure('uncertain-attempt-finish', error);
  }
}

export function detachAttemptUsage(db: DatabaseSync, ids: string[]) {
  if (!ids.length) return;
  db.prepare(`UPDATE attempts SET chat_id=NULL,run_id=NULL,job_id=NULL,usage_detached=1,
    request=CASE WHEN status='running' AND json_valid(request) THEN
      json_object('protocol',json_extract(request,'$.protocol'),'role',role,'modelId',model_id,
        'pricingStartedAt',json_extract(request,'$.pricingStartedAt'),
        'executionMode',json_extract(request,'$.executionMode'),
        'pricingSnapshot',CASE WHEN json_type(request,'$.pricingSnapshot')='object' THEN
          json_set(json_remove(json_extract(request,'$.pricingSnapshot'),'$.sourceUrl'),'$.notes',json('[]')) END)
      WHEN json_valid(request) AND json_extract(request,'$.executionMode')='batch' THEN
        json_object('executionMode','batch')
      ELSE '{}' END,
    response=json_object('status',status,'detailsOmitted',json('true'),
      'estimatedCost',json_object('status',estimate_status,'usd',estimated_usd,
        'subtotalUsd',estimated_subtotal_usd,'lines',json('[]'),'notes',json('[]'))),
    raw_usage=NULL,price_revision=NULL,error=NULL
    WHERE id IN (SELECT value FROM json_each(?))`).run(JSON.stringify(ids));
}
