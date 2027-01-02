import { isDeepStrictEqual } from 'node:util';
import type { ContextPlan } from '../../core/context-plan.js';
import type { LoreContextSnapshot, LoreDependency, RetainedLore } from '../../core/lore-context.js';
import { sha256Hex } from '../../core/sha256.js';
import type { Run, RunSnapshot, Source } from '../../core/types.js';
import type { Store } from '../store.js';

export type LoreCompactionRetention = {
  dependencyKey: string;
  inputTokenLimit: number;
};

export type InheritedCompactionState = NonNullable<RunSnapshot['inheritedCompaction']>;

// Older workspaces store the full ordered list. It is only compared, never replayed:
// the next run builds its own dependencies from the current scene history.
type RetainedContext = Omit<LoreContextSnapshot, 'dependencies'> &
  (
    | { dependencies: LoreDependency[]; dependencyDigest?: never }
    | { dependencies?: never; dependencyDigest: string }
  );

function dependencyDigest(history: LoreDependency[]) {
  return sha256Hex(
    JSON.stringify(history.map(({ sourceRevision, sourceHash }) => [sourceRevision, sourceHash]))
  );
}

// ---------------------------------------------------------------------------
// 1. Lore Retention Persistence (per-chat latest state in `chat_lore_state`)
// ---------------------------------------------------------------------------

export function matchesRetainedHistory(context: RetainedContext, history: LoreDependency[]) {
  return context.dependencyDigest === undefined
    ? isDeepStrictEqual(context.dependencies, history)
    : context.dependencies === undefined && context.dependencyDigest === dependencyDigest(history);
}

export type LoreRetentionState = {
  sourceId: string;
  sourceHash: string;
  context: RetainedContext;
  reads: RetainedLore[];
  compacted?: ContextPlan['compacted'];
  compaction?: LoreCompactionRetention;
};

export function readLoreRetention(
  store: Store,
  chatId: string,
  sourceId: string
): LoreRetentionState | undefined {
  const row = store.db
    .prepare('SELECT body FROM chat_lore_state WHERE chat_id=? AND source_id=?')
    .get(chatId, sourceId);
  return row ? (JSON.parse(String(row.body)) as LoreRetentionState) : undefined;
}

export function retainCompletedLore(
  store: Store,
  run: Run,
  source: Source,
  reads: RetainedLore[]
): void {
  if (!run.snapshot.loreContext) return;
  const plan = run.snapshot.contextPlan;
  const { dependencies, readerRetained: _readerRetained, ...context } = run.snapshot.loreContext;
  const body: LoreRetentionState = {
    sourceId: source.id,
    sourceHash: source.hash,
    context: { ...context, dependencyDigest: dependencyDigest(dependencies) },
    reads,
    compacted: structuredClone(plan?.compacted ?? []),
    ...(plan
      ? {
          compaction: {
            dependencyKey: plan.dependencyKey,
            inputTokenLimit: plan.budget.inputTokenLimit,
          },
        }
      : {}),
  };
  store.db
    .prepare(`INSERT INTO chat_lore_state(chat_id,source_id,body) VALUES(?,?,?)
    ON CONFLICT(chat_id) DO UPDATE SET source_id=excluded.source_id,body=excluded.body`)
    .run(run.chatId, source.id, JSON.stringify(body));
}

// ---------------------------------------------------------------------------
// 2. Long-Context Compaction Boundary Inheritance
//    Stored alongside lore state in `chat_lore_state` (same schema v36 table)
//    so consecutive turns reuse the prefix-cache-friendly sliding-window cut.
// ---------------------------------------------------------------------------

export function compactionAdvanced(
  snapshot: Pick<RunSnapshot, 'contextPlan'>,
  retained: Pick<LoreRetentionState, 'compacted'> | undefined
): boolean {
  if (!retained) return false;
  const compacted = snapshot.contextPlan?.compacted ?? [];
  return compacted.length > (retained.compacted?.length ?? 0);
}

export function extractInheritedCompaction(
  snapshot: Pick<RunSnapshot, 'readScope'>,
  retained: Pick<LoreRetentionState, 'compacted' | 'compaction'> | undefined,
  parentEligible: boolean
): InheritedCompactionState | undefined {
  if (
    snapshot.readScope?.mode === 'flashback' ||
    !parentEligible ||
    !retained?.compacted ||
    retained.compacted.length === 0
  )
    return undefined;
  return {
    compacted: structuredClone(retained.compacted),
    ...(retained.compaction
      ? {
          dependencyKey: retained.compaction.dependencyKey,
          inputTokenLimit: retained.compaction.inputTokenLimit,
        }
      : {}),
  };
}
