import { isDeepStrictEqual } from 'node:util';
import type { LoreContextSnapshot, LoreDependency, RetainedLore } from '../../core/lore-context.js';
import { sha256Hex } from '../../core/sha256.js';
import type { Run, Source } from '../../core/types.js';
import type { Store } from '../store.js';

export type LoreCompactionRetention = {
  dependencyKey: string;
  inputTokenLimit: number;
};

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
  compacted?: import('../../core/context-plan.js').ContextPlan['compacted'];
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
  const { dependencies, ...context } = run.snapshot.loreContext;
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
