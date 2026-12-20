import { contextDependencyKey } from './context-dependency.js';
export { contextDependencyKey, matchesContextDependencyKey } from './context-dependency.js';
import { countTextTokens } from '../../core/text-tokens.js';
import { createHash } from 'node:crypto';
import type { ContextErrorCode, ContextPlan } from '../../core/context-plan.js';
import type { RunSnapshot } from '../../core/types.js';
import { contextBudgetForModel, validateContextBudget } from '../../core/context-budget.js';
import { buildMainProviderRequest, measureProviderRequest } from '../execution/main-request.js';
import type { Store } from '../store.js';
import type { ModelSnapshot } from '../../core/product.js';

export class ContextPlanError extends Error {
  readonly code: ContextErrorCode;
  readonly plan: ContextPlan;

  constructor(code: ContextErrorCode, plan: ContextPlan) {
    super(code);
    this.code = code;
    this.plan = plan;
  }
}

export function persistedContextSnapshot(
  reserved: RunSnapshot,
  prepared: RunSnapshot
): RunSnapshot {
  const persisted = { ...prepared };
  for (const key of ['profile'] as const) {
    if (key in reserved) persisted[key] = structuredClone(reserved[key]) as never;
    else delete persisted[key];
  }
  return persisted;
}

export const contextSourceRefs = (snapshot: RunSnapshot) =>
  snapshot.history.map((source) => ({
    revision: source.revision,
    hash: source.contentHash ?? createHash('sha256').update(source.text).digest('hex'),
  }));

export function contextSourcesMatch(
  store: Store,
  head: string | null,
  expected: ContextPlan['compacted']
) {
  if (head !== (expected.at(-1)?.revision ?? null)) return false;
  if (head === null) return true;
  const rows = store.db
    .prepare(`WITH RECURSIVE ancestry(id,parent,original_hash,depth) AS (
      SELECT id,parent_revision,hash,0 FROM sources WHERE id=?
      UNION ALL
      SELECT s.id,s.parent_revision,s.hash,a.depth+1 FROM ancestry a JOIN sources s ON s.id=a.parent
      WHERE a.depth+1 < ?
    ) SELECT a.id,a.parent,a.depth,COALESCE(
      (SELECT hash FROM source_edits WHERE source_id=a.id ORDER BY revision DESC LIMIT 1),a.original_hash
    ) AS hash FROM ancestry a`)
    .all(head, expected.length);
  return (
    rows.length === expected.length &&
    rows.every((row) => {
      const index = expected.length - 1 - Number(row.depth);
      return (
        row.id === expected[index].revision &&
        row.hash === expected[index].hash &&
        row.parent === (expected[index - 1]?.revision ?? null)
      );
    })
  );
}

export function seedContextPlan(
  snapshot: RunSnapshot,
  target: ModelSnapshot | undefined = snapshot.profile?.models.main
): RunSnapshot {
  if (!target) return snapshot;
  return {
    ...snapshot,
    contextPlan: {
      version: 1,
      status: 'pending',
      budget: contextBudgetForModel(target),
      dependencyKey: contextDependencyKey(snapshot),
      estimatedInputTokens: null,
      compacted: [],
      recentSourceRevisions: snapshot.history.map((source) => source.revision),
      summary: null,
      summaryCalls: 0,
      usage: { modelCalls: 0, inputTokens: 0, outputTokens: 0, costUsd: 0 },
      error: null,
    },
  };
}
export function withContextProjection(
  snapshot: RunSnapshot,
  compacted: ContextPlan['compacted'],
  summary: string | null
): RunSnapshot {
  if (!snapshot.contextPlan) throw new Error('CONTEXT_PLAN_REQUIRED');
  const { promptCompilation, ...base } = snapshot;
  const pinnedCompilerVersion = base.promptCompilerVersion ?? promptCompilation?.compilerVersion;
  const plan = snapshot.contextPlan;
  const dependencyKey = contextDependencyKey(
    snapshot,
    compacted.length > 0 ? { compactedCount: compacted.length } : undefined
  );
  return {
    ...base,
    ...(pinnedCompilerVersion ? { promptCompilerVersion: pinnedCompilerVersion } : {}),
    contextPlan: {
      ...plan,
      dependencyKey,
      status: 'ready',
      compacted: structuredClone(compacted),
      summary,
      recentSourceRevisions: snapshot.history
        .slice(compacted.length)
        .map((source) => source.revision),
    },
  };
}
export function measureMainContext(snapshot: RunSnapshot): {
  snapshot: RunSnapshot;
  estimatedInputTokens: number;
} {
  try {
    const built = buildMainProviderRequest(snapshot);
    const target = built.snapshot.profile!.models.main!;
    let estimatedInputTokens = measureProviderRequest(built.request, target).estimatedInputTokens;
    if (target.connection.protocol === 'codex-app-server-v1')
      estimatedInputTokens = Math.max(
        estimatedInputTokens,
        measureProviderRequest(built.request, target, { codexNative: true }).estimatedInputTokens
      );
    return { snapshot: built.snapshot, estimatedInputTokens };
  } catch (error) {
    const code =
      error && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
        ? error.code
        : error instanceof Error
          ? error.message
          : '';
    if (
      [
        'PROMPT_PROGRAM_LIMIT',
        'PROMPT_COMPILED_LIMIT',
        'PROMPT_OUTPUT_LIMIT',
        'REQUEST_TOO_LARGE',
        'PROMPT_INVALID_STRING',
      ].includes(code)
    )
      return { snapshot, estimatedInputTokens: Infinity };
    throw error;
  }
}
export function fitFixedLoreContext(snapshot: RunSnapshot): RunSnapshot {
  const context = snapshot.loreContext,
    limit = snapshot.contextPlan?.budget.inputTokenLimit;
  if (
    !context?.entries.length ||
    !limit ||
    measureMainContext(snapshot).estimatedInputTokens <= limit * 0.85
  )
    return snapshot;
  let fitted = structuredClone(snapshot);
  if (fitted.promptCompilation?.compilerVersion && !fitted.promptCompilerVersion) {
    fitted.promptCompilerVersion = fitted.promptCompilation.compilerVersion;
  }
  delete fitted.promptCompilation;
  const lore = fitted.loreContext!,
    ancestry = fitted.history.map((source) => source.revision);
  do {
    let oldest = lore.entries.findIndex((entry) => entry.retention !== 'selection');
    if (oldest < 0) break;
    for (let index = oldest + 1; index < lore.entries.length; index++)
      if (
        lore.entries[index]!.retention !== 'selection' &&
        ancestry.indexOf(lore.entries[index]!.lastUsed) <
          ancestry.indexOf(lore.entries[oldest]!.lastUsed)
      )
        oldest = index;
    lore.entries.splice(oldest, 1);
    lore.stats.droppedEntries++;
    lore.stats.retainedEntries = lore.entries.length;
    lore.stats.retainedChars = lore.entries.reduce((sum, entry) => sum + entry.text.length, 0);
    lore.stats.retainedTokens = lore.entries.reduce(
      (sum, entry) => sum + countTextTokens(entry.text),
      0
    );
    if (!lore.stats.reasons.includes('overall-context-budget'))
      lore.stats.reasons.push('overall-context-budget');
  } while (lore.entries.length && measureMainContext(fitted).estimatedInputTokens > limit * 0.75);
  return fitted;
}
export function planInputContext(snapshot: RunSnapshot): RunSnapshot {
  const plan = snapshot.contextPlan;
  const target = snapshot.profile?.models.main;
  if (!plan || !target) return snapshot;
  validateContextBudget(plan.budget);
  if (JSON.stringify(plan.budget) !== JSON.stringify(contextBudgetForModel(target))) {
    throw new ContextPlanError('CONTEXT_BUDGET_MISMATCH', {
      ...plan,
      status: 'failed',
      error: 'CONTEXT_BUDGET_MISMATCH',
    });
  }
  for (const source of snapshot.history) {
    if (
      source.contentHash &&
      createHash('sha256').update(source.text).digest('hex') !== source.contentHash
    ) {
      throw new ContextPlanError('CONTEXT_SOURCE_HASH_MISMATCH', {
        ...plan,
        status: 'failed',
        error: 'CONTEXT_SOURCE_HASH_MISMATCH',
      });
    }
  }
  const fitted = fitFixedLoreContext(snapshot);
  const limit = plan.budget.inputTokenLimit;
  const fullCandidate = withContextProjection(fitted, [], null);
  const fullMeasured = measureMainContext(fullCandidate);
  if (fullMeasured.estimatedInputTokens <= limit) {
    return {
      ...fullMeasured.snapshot,
      contextPlan: {
        ...fullMeasured.snapshot.contextPlan!,
        status: 'ready',
        estimatedInputTokens: fullMeasured.estimatedInputTokens,
        error: null,
      },
    };
  }
  const allRefs = contextSourceRefs(fitted);
  if (allRefs.length === 0) {
    throw new ContextPlanError('CONTEXT_FIXED_INPUT_TOO_LARGE', {
      ...fullCandidate.contextPlan!,
      status: 'failed',
      estimatedInputTokens: Number.isFinite(fullMeasured.estimatedInputTokens)
        ? fullMeasured.estimatedInputTokens
        : null,
      error: 'CONTEXT_FIXED_INPUT_TOO_LARGE',
    });
  }
  const emptyCandidate = withContextProjection(fitted, allRefs, null);
  const emptyMeasured = measureMainContext(emptyCandidate);
  if (emptyMeasured.estimatedInputTokens > limit) {
    throw new ContextPlanError('CONTEXT_FIXED_INPUT_TOO_LARGE', {
      ...emptyCandidate.contextPlan!,
      status: 'failed',
      estimatedInputTokens: Number.isFinite(emptyMeasured.estimatedInputTokens)
        ? emptyMeasured.estimatedInputTokens
        : null,
      error: 'CONTEXT_FIXED_INPUT_TOO_LARGE',
    });
  }
  let bestSnapshot = emptyMeasured.snapshot;
  let bestTokens = emptyMeasured.estimatedInputTokens;
  let low = 1;
  let high = allRefs.length - 1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    const candidate = withContextProjection(fitted, allRefs.slice(0, mid), null);
    const measured = measureMainContext(candidate);
    if (measured.estimatedInputTokens <= limit) {
      bestSnapshot = measured.snapshot;
      bestTokens = measured.estimatedInputTokens;
      high = mid - 1;
    } else {
      low = mid + 1;
    }
  }
  return {
    ...bestSnapshot,
    contextPlan: {
      ...bestSnapshot.contextPlan!,
      status: 'ready',
      estimatedInputTokens: bestTokens,
      error: null,
    },
  };
}
