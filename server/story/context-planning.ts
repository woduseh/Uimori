import { contextDependencyKey } from './context-dependency.js';
export { contextDependencyKey } from './context-dependency.js';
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

export const CONTEXT_COMPACTION_WATERMARK_RATIO = 0.85;

export function seedContextPlan(
  snapshot: RunSnapshot,
  target: ModelSnapshot | undefined = snapshot.profile?.models.main
): RunSnapshot {
  if (!target) return snapshot;
  const previousReady =
    !snapshot.inheritedCompaction &&
    snapshot.contextPlan?.status === 'ready' &&
    snapshot.contextPlan.compacted.length > 0
      ? {
          compacted: structuredClone(snapshot.contextPlan.compacted),
          dependencyKey: snapshot.contextPlan.dependencyKey,
          inputTokenLimit: snapshot.contextPlan.budget.inputTokenLimit,
        }
      : undefined;
  return {
    ...snapshot,
    ...(previousReady ? { inheritedCompaction: previousReady } : {}),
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
function sameCompactedRefs(a: ContextPlan['compacted'], b: ContextPlan['compacted']): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i]!.revision !== b[i]!.revision || a[i]!.hash !== b[i]!.hash) return false;
  }
  return true;
}

export function withContextProjection(
  snapshot: RunSnapshot,
  compacted: ContextPlan['compacted'],
  summary: string | null
): RunSnapshot {
  if (!snapshot.contextPlan) throw new Error('CONTEXT_PLAN_REQUIRED');
  const plan = snapshot.contextPlan;
  const dependencyKey = contextDependencyKey(
    snapshot,
    compacted.length > 0 ? { compactedCount: compacted.length } : undefined
  );
  const recentSourceRevisions = snapshot.history
    .slice(compacted.length)
    .map((source) => source.revision);
  const unchanged =
    plan.status === 'ready' &&
    plan.summary === summary &&
    plan.dependencyKey === dependencyKey &&
    sameCompactedRefs(plan.compacted, compacted) &&
    plan.recentSourceRevisions.length === recentSourceRevisions.length &&
    plan.recentSourceRevisions.every((rev, index) => rev === recentSourceRevisions[index]);
  const { promptCompilation, ...base } = snapshot;
  const pinnedCompilerVersion = base.promptCompilerVersion ?? promptCompilation?.compilerVersion;
  return {
    ...base,
    ...(unchanged && promptCompilation ? { promptCompilation } : {}),
    ...(pinnedCompilerVersion ? { promptCompilerVersion: pinnedCompilerVersion } : {}),
    contextPlan: {
      ...plan,
      dependencyKey,
      status: 'ready',
      compacted: structuredClone(compacted),
      summary,
      recentSourceRevisions,
    },
  };
}

export type MainContextMeasurement = {
  snapshot: RunSnapshot;
  estimatedInputTokens: number;
  built?: ReturnType<typeof buildMainProviderRequest>;
  measured?: ReturnType<typeof measureProviderRequest>;
};

function measureMainContextDetailed(snapshot: RunSnapshot): MainContextMeasurement {
  try {
    const built = buildMainProviderRequest(snapshot);
    const target = built.snapshot.profile!.models.main!;
    const baseMeasured = measureProviderRequest(built.request, target);
    let estimatedInputTokens = baseMeasured.estimatedInputTokens;
    let measured = baseMeasured;
    if (target.connection.protocol === 'codex-app-server-v1') {
      const codexMeasured = measureProviderRequest(built.request, target, { codexNative: true });
      estimatedInputTokens = Math.max(estimatedInputTokens, codexMeasured.estimatedInputTokens);
      measured = codexMeasured;
    }
    return { snapshot: built.snapshot, estimatedInputTokens, built, measured };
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

export function measureMainContext(snapshot: RunSnapshot): {
  snapshot: RunSnapshot;
  estimatedInputTokens: number;
} {
  const result = measureMainContextDetailed(snapshot);
  return { snapshot: result.snapshot, estimatedInputTokens: result.estimatedInputTokens };
}

function fitFixedLoreContextWithMeasurement(
  snapshot: RunSnapshot,
  premeasured?: MainContextMeasurement
): {
  snapshot: RunSnapshot;
  measurement?: MainContextMeasurement;
  changed: boolean;
} {
  const context = snapshot.loreContext,
    limit = snapshot.contextPlan?.budget.inputTokenLimit;
  if (!context?.entries.length || !limit)
    return {
      snapshot: premeasured?.snapshot ?? snapshot,
      measurement: premeasured,
      changed: false,
    };
  const initial = premeasured ?? measureMainContextDetailed(snapshot);
  if (initial.estimatedInputTokens <= limit * 0.85) {
    return { snapshot: initial.snapshot, measurement: initial, changed: false };
  }
  const fitted = structuredClone(snapshot);
  if (fitted.promptCompilation?.compilerVersion && !fitted.promptCompilerVersion) {
    fitted.promptCompilerVersion = fitted.promptCompilation.compilerVersion;
  }
  delete fitted.promptCompilation;
  const lore = fitted.loreContext!,
    ancestry = fitted.history.map((source) => source.revision);
  let lastMeasurement: MainContextMeasurement | undefined;
  let droppedAny = false;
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
    droppedAny = true;
    lore.stats.droppedEntries++;
    lore.stats.retainedEntries = lore.entries.length;
    lore.stats.retainedChars = lore.entries.reduce((sum, entry) => sum + entry.text.length, 0);
    lore.stats.retainedTokens = lore.entries.reduce(
      (sum, entry) => sum + countTextTokens(entry.text),
      0
    );
    if (!lore.stats.reasons.includes('overall-context-budget'))
      lore.stats.reasons.push('overall-context-budget');
    delete fitted.promptCompilation;
    lastMeasurement = measureMainContextDetailed(fitted);
  } while (lore.entries.length && lastMeasurement.estimatedInputTokens > limit * 0.75);
  if (!droppedAny) return { snapshot: initial.snapshot, measurement: initial, changed: false };
  return {
    snapshot: lastMeasurement?.snapshot ?? fitted,
    measurement: lastMeasurement,
    changed: true,
  };
}

export function fitFixedLoreContext(snapshot: RunSnapshot): RunSnapshot {
  const result = fitFixedLoreContextWithMeasurement(snapshot);
  return result.changed ? result.snapshot : snapshot;
}

export function planInputContextWithMeasurement(snapshot: RunSnapshot): {
  snapshot: RunSnapshot;
  built?: ReturnType<typeof buildMainProviderRequest>;
  measured?: ReturnType<typeof measureProviderRequest>;
} {
  const plan = snapshot.contextPlan;
  const target = snapshot.profile?.models.main;
  if (!plan || !target) return { snapshot };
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
  const limit = plan.budget.inputTokenLimit;
  const softLimit = Math.floor(limit * CONTEXT_COMPACTION_WATERMARK_RATIO);
  const allRefs = contextSourceRefs(snapshot);
  const finalizeReady = (measured: MainContextMeasurement) => ({
    snapshot: {
      ...measured.snapshot,
      contextPlan: {
        ...measured.snapshot.contextPlan!,
        status: 'ready' as const,
        estimatedInputTokens: measured.estimatedInputTokens,
        error: null,
      },
    },
    built: measured.built,
    measured: measured.measured,
  });

  const inheritedCut = (() => {
    const rawInherited = snapshot.inheritedCompaction;
    if (!rawInherited || snapshot.readScope?.mode === 'flashback') return 0;
    const count = rawInherited.compacted.length;
    if (count <= 0 || count > allRefs.length) return 0;
    if (!sameCompactedRefs(allRefs.slice(0, count), rawInherited.compacted)) return 0;
    if (
      rawInherited.dependencyKey !== undefined &&
      contextDependencyKey(snapshot, { compactedCount: count }) !== rawInherited.dependencyKey
    ) {
      return 0;
    }
    if (rawInherited.inputTokenLimit !== undefined && limit > rawInherited.inputTokenLimit) {
      return 0;
    }
    return count;
  })();

  if (inheritedCut > 0) {
    const inheritedRefs = allRefs.slice(0, inheritedCut);
    const inheritedProjected = withContextProjection(snapshot, inheritedRefs, null);
    const { snapshot: fittedAtInherited, measurement: fittedAtInheritedMeasurement } =
      fitFixedLoreContextWithMeasurement(inheritedProjected);
    const inheritedCandidate = withContextProjection(fittedAtInherited, inheritedRefs, null);
    const inheritedMeasured =
      fittedAtInheritedMeasurement &&
      inheritedCandidate.promptCompilation === fittedAtInherited.promptCompilation
        ? { ...fittedAtInheritedMeasurement, snapshot: inheritedCandidate }
        : measureMainContextDetailed(inheritedCandidate);
    if (inheritedMeasured.estimatedInputTokens <= limit) {
      return finalizeReady(inheritedMeasured);
    }
  } else {
    const fullProjected = withContextProjection(snapshot, [], null);
    const initialFull = measureMainContextDetailed(fullProjected);
    if (initialFull.estimatedInputTokens <= limit) {
      const { snapshot: fitted, measurement: fittedMeasurement } =
        fitFixedLoreContextWithMeasurement(fullProjected, initialFull);
      const fullCandidate = withContextProjection(fitted, [], null);
      const fullMeasured =
        fittedMeasurement && fullCandidate.promptCompilation === fitted.promptCompilation
          ? { ...fittedMeasurement, snapshot: fullCandidate }
          : measureMainContextDetailed(fullCandidate);
      return finalizeReady(fullMeasured);
    }
    if (allRefs.length === 0) {
      const { snapshot: fitted, measurement: fittedMeasurement } =
        fitFixedLoreContextWithMeasurement(fullProjected, initialFull);
      const retried =
        fittedMeasurement ?? measureMainContextDetailed(withContextProjection(fitted, [], null));
      if (retried.estimatedInputTokens <= limit) {
        return finalizeReady(retried);
      }
      throw new ContextPlanError('CONTEXT_FIXED_INPUT_TOO_LARGE', {
        ...retried.snapshot.contextPlan!,
        status: 'failed',
        estimatedInputTokens: Number.isFinite(retried.estimatedInputTokens)
          ? retried.estimatedInputTokens
          : null,
        error: 'CONTEXT_FIXED_INPUT_TOO_LARGE',
      });
    }
  }

  const emptyProjected = withContextProjection(snapshot, allRefs, null);
  const { snapshot: fittedEmpty, measurement: fittedEmptyMeasurement } =
    fitFixedLoreContextWithMeasurement(emptyProjected);
  const emptyCandidate = withContextProjection(fittedEmpty, allRefs, null);
  const emptyMeasured =
    fittedEmptyMeasurement && emptyCandidate.promptCompilation === fittedEmpty.promptCompilation
      ? { ...fittedEmptyMeasurement, snapshot: emptyCandidate }
      : measureMainContextDetailed(emptyCandidate);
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

  const targetLimit = emptyMeasured.estimatedInputTokens <= softLimit ? softLimit : limit;
  const startLow = Math.min(inheritedCut + 1, allRefs.length);
  let bestSoftMeasurement: MainContextMeasurement | undefined;
  let lastSceneMeasurement: MainContextMeasurement | undefined;
  let low = startLow;
  let high = allRefs.length - 1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    const candidate = withContextProjection(fittedEmpty, allRefs.slice(0, mid), null);
    const measured = measureMainContextDetailed(candidate);
    if (mid === allRefs.length - 1) lastSceneMeasurement = measured;
    if (measured.estimatedInputTokens <= targetLimit) {
      bestSoftMeasurement = measured;
      high = mid - 1;
    } else {
      low = mid + 1;
    }
  }

  if (bestSoftMeasurement) {
    return finalizeReady(bestSoftMeasurement);
  }
  if (startLow <= allRefs.length - 1) {
    const lastIdx = allRefs.length - 1;
    const lastCandidate =
      lastSceneMeasurement ??
      measureMainContextDetailed(
        withContextProjection(fittedEmpty, allRefs.slice(0, lastIdx), null)
      );
    if (lastCandidate.estimatedInputTokens <= limit) {
      const { snapshot: fittedLast, measurement: fittedLastMeasurement } =
        fitFixedLoreContextWithMeasurement(lastCandidate.snapshot, lastCandidate);
      const finalLast =
        fittedLastMeasurement ??
        measureMainContextDetailed(
          withContextProjection(fittedLast, allRefs.slice(0, lastIdx), null)
        );
      return finalizeReady(finalLast);
    }
  }
  return finalizeReady(emptyMeasured);
}

export function planInputContext(snapshot: RunSnapshot): RunSnapshot {
  return planInputContextWithMeasurement(snapshot).snapshot;
}
