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

function fitFixedLoreContextWithMeasurement(snapshot: RunSnapshot): {
  snapshot: RunSnapshot;
  measurement?: MainContextMeasurement;
  changed: boolean;
} {
  const context = snapshot.loreContext,
    limit = snapshot.contextPlan?.budget.inputTokenLimit;
  if (!context?.entries.length || !limit) return { snapshot, changed: false };
  const initial = measureMainContextDetailed(snapshot);
  if (initial.estimatedInputTokens <= limit * 0.85) {
    return { snapshot: initial.snapshot, measurement: initial, changed: false };
  }
  const ancestry = snapshot.history.map((source) => source.revision);
  const droppableOrder = context.entries
    .map((entry, index) => ({
      index,
      droppable: entry.retention !== 'selection',
      order: ancestry.indexOf(entry.lastUsed),
    }))
    .filter((item) => item.droppable)
    .sort((a, b) => a.order - b.order || a.index - b.index)
    .map((item) => item.index);
  if (!droppableOrder.length) {
    return { snapshot: initial.snapshot, measurement: initial, changed: false };
  }

  const pinnedCompilerVersion =
    snapshot.promptCompilerVersion ?? snapshot.promptCompilation?.compilerVersion;
  const buildDroppedSnapshot = (dropCount: number, withStats: boolean): RunSnapshot => {
    const dropped = new Set(droppableOrder.slice(0, dropCount));
    const retainedEntries = context.entries.filter((_, index) => !dropped.has(index));
    const reasons = context.stats.reasons.includes('overall-context-budget')
      ? [...context.stats.reasons]
      : [...context.stats.reasons, 'overall-context-budget'];
    const stats = withStats
      ? {
          ...context.stats,
          droppedEntries: context.stats.droppedEntries + dropCount,
          retainedEntries: retainedEntries.length,
          retainedChars: retainedEntries.reduce((sum, entry) => sum + entry.text.length, 0),
          retainedTokens: retainedEntries.reduce(
            (sum, entry) => sum + countTextTokens(entry.text),
            0
          ),
          reasons,
        }
      : {
          ...context.stats,
          droppedEntries: context.stats.droppedEntries + dropCount,
          retainedEntries: retainedEntries.length,
          reasons,
        };
    const { promptCompilation: _discarded, ...base } = snapshot;
    return {
      ...base,
      ...(pinnedCompilerVersion ? { promptCompilerVersion: pinnedCompilerVersion } : {}),
      loreContext: {
        ...context,
        entries: structuredClone(retainedEntries),
        stats,
      },
    };
  };

  let low = 1;
  let high = droppableOrder.length;
  let bestDropCount: number | undefined;
  let bestResult: MainContextMeasurement | undefined;
  let allDroppedResult: MainContextMeasurement | undefined;
  while (low <= high) {
    const mid = (low + high) >> 1;
    const candidate = buildDroppedSnapshot(mid, false);
    const measured = measureMainContextDetailed(candidate);
    if (mid === droppableOrder.length) allDroppedResult = measured;
    if (measured.estimatedInputTokens <= limit * 0.75) {
      bestDropCount = mid;
      bestResult = measured;
      high = mid - 1;
    } else {
      low = mid + 1;
    }
  }
  const finalDropCount = bestDropCount ?? droppableOrder.length;
  const finalMeasurement =
    bestResult ??
    allDroppedResult ??
    measureMainContextDetailed(buildDroppedSnapshot(finalDropCount, false));
  const finalLore = finalMeasurement.snapshot.loreContext!;
  const finalizedSnapshot: RunSnapshot = {
    ...finalMeasurement.snapshot,
    loreContext: {
      ...finalLore,
      stats: {
        ...finalLore.stats,
        retainedChars: finalLore.entries.reduce((sum, entry) => sum + entry.text.length, 0),
        retainedTokens: finalLore.entries.reduce(
          (sum, entry) => sum + countTextTokens(entry.text),
          0
        ),
      },
    },
  };
  return {
    snapshot: finalizedSnapshot,
    measurement: {
      ...finalMeasurement,
      snapshot: finalizedSnapshot,
    },
    changed: true,
  };
}

export function fitFixedLoreContext(snapshot: RunSnapshot): RunSnapshot {
  const result = fitFixedLoreContextWithMeasurement(snapshot);
  return result.changed ? result.snapshot : snapshot;
}

export function trimSelectedLoreToBudget(
  snapshot: RunSnapshot,
  selectedTokensForEntry: (candidate: RunSnapshot, entryKey: string) => number
): { snapshot: RunSnapshot; estimatedInputTokens: number } {
  const limit = snapshot.contextPlan?.budget.inputTokenLimit;
  const initial = measureMainContextDetailed(snapshot);
  if (!limit || initial.estimatedInputTokens <= limit) {
    return { snapshot: initial.snapshot, estimatedInputTokens: initial.estimatedInputTokens };
  }
  const entries = snapshot.loreSelection?.entries ?? [];
  const totalSelected = entries.reduce((sum, item) => sum + item.selected.length, 0);
  if (totalSelected === 0) throw new Error('CONTEXT_FIXED_INPUT_TOO_LARGE');

  const pinnedCompilerVersion =
    snapshot.promptCompilerVersion ?? snapshot.promptCompilation?.compilerVersion;
  const buildTrimmedSnapshot = (dropCount: number): RunSnapshot => {
    const nextEntries = entries.map((item) => ({
      ...item,
      selected: [...item.selected],
      omitted: [...item.omitted],
      ...(item.judgment ? { judgment: { ...item.judgment } } : {}),
    }));
    const touchedKeys = new Set<string>();
    let remaining = dropCount;
    for (let i = nextEntries.length - 1; i >= 0 && remaining > 0; i--) {
      const entry = nextEntries[i]!;
      while (entry.selected.length > 0 && remaining > 0) {
        const removed = entry.selected.pop()!;
        entry.omitted.push({ id: removed, reason: 'budget' });
        touchedKeys.add(entry.key);
        remaining--;
      }
    }
    const { promptCompilation: _discarded, ...base } = snapshot;
    const candidate: RunSnapshot = {
      ...base,
      ...(pinnedCompilerVersion ? { promptCompilerVersion: pinnedCompilerVersion } : {}),
      loreSelection: {
        ...snapshot.loreSelection!,
        entries: nextEntries,
      },
    };
    for (const entry of candidate.loreSelection!.entries) {
      if (entry.judgment && touchedKeys.has(entry.key)) {
        entry.judgment.selectedTokens = selectedTokensForEntry(candidate, entry.key);
      }
    }
    return candidate;
  };

  let low = 1;
  let high = totalSelected;
  let best: MainContextMeasurement | undefined;
  while (low <= high) {
    const mid = (low + high) >> 1;
    const measured = measureMainContextDetailed(buildTrimmedSnapshot(mid));
    if (measured.estimatedInputTokens <= limit) {
      best = measured;
      high = mid - 1;
    } else {
      low = mid + 1;
    }
  }
  if (!best) throw new Error('CONTEXT_FIXED_INPUT_TOO_LARGE');
  return { snapshot: best.snapshot, estimatedInputTokens: best.estimatedInputTokens };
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
  const fullProjected = withContextProjection(snapshot, [], null);
  const { snapshot: fitted, measurement: fittedMeasurement } =
    fitFixedLoreContextWithMeasurement(fullProjected);
  const limit = plan.budget.inputTokenLimit;
  const fullCandidate = withContextProjection(fitted, [], null);
  const fullMeasured =
    fittedMeasurement && fullCandidate.promptCompilation === fitted.promptCompilation
      ? { ...fittedMeasurement, snapshot: fullCandidate }
      : measureMainContextDetailed(fullCandidate);
  if (fullMeasured.estimatedInputTokens <= limit) {
    return {
      snapshot: {
        ...fullMeasured.snapshot,
        contextPlan: {
          ...fullMeasured.snapshot.contextPlan!,
          status: 'ready',
          estimatedInputTokens: fullMeasured.estimatedInputTokens,
          error: null,
        },
      },
      built: fullMeasured.built,
      measured: fullMeasured.measured,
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
  const emptyMeasured = measureMainContextDetailed(emptyCandidate);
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
  let bestMeasurement = emptyMeasured;
  let low = 1;
  let high = allRefs.length - 1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    const candidate = withContextProjection(fitted, allRefs.slice(0, mid), null);
    const measured = measureMainContextDetailed(candidate);
    if (measured.estimatedInputTokens <= limit) {
      bestMeasurement = measured;
      high = mid - 1;
    } else {
      low = mid + 1;
    }
  }
  return {
    snapshot: {
      ...bestMeasurement.snapshot,
      contextPlan: {
        ...bestMeasurement.snapshot.contextPlan!,
        status: 'ready',
        estimatedInputTokens: bestMeasurement.estimatedInputTokens,
        error: null,
      },
    },
    built: bestMeasurement.built,
    measured: bestMeasurement.measured,
  };
}

export function planInputContext(snapshot: RunSnapshot): RunSnapshot {
  return planInputContextWithMeasurement(snapshot).snapshot;
}
