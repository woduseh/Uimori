import type { ReaderRun, Source } from './types.js';

type ConversationEntry =
  | { kind: 'source'; source: Source; index: number }
  | { kind: 'pending'; run: ReaderRun };

export function readerRequestOrder(
  rows: ReadonlyMap<
    string,
    {
      id: string;
      admissionOrder: number;
      retryOf?: string | null;
    }
  >,
  id: string,
  cache: Map<string, number> = new Map()
): number {
  const known = cache.get(id);
  if (known !== undefined) return known;
  let row = rows.get(id);
  const path: string[] = [];
  const seen = new Set<string>();
  while (row) {
    if (cache.has(row.id)) break;
    if (!row.retryOf || seen.has(row.id)) break;
    seen.add(row.id);
    path.push(row.id);
    const previous = rows.get(row.retryOf);
    if (!previous) break;
    row = previous;
  }
  const order = row ? (cache.get(row.id) ?? row.admissionOrder) : Number.MAX_SAFE_INTEGER;
  cache.set(id, order);
  for (const ancestor of path) cache.set(ancestor, order);
  return order;
}

export function isCancelledReaderRequest(
  run: Pick<ReaderRun, 'status' | 'sourceRevision' | 'error'>
): boolean {
  return (
    run.status === 'cancelled' && !run.sourceRevision && !run.error?.includes('PROVIDER_UNCERTAIN')
  );
}

export function isReaderPendingRun(
  run: Pick<
    ReaderRun,
    'sourceRevision' | 'supersededBy' | 'status' | 'error' | 'snapshot' | 'readerDismissed'
  >
): boolean {
  if (run.sourceRevision || run.supersededBy) return false;
  return !(isCancelledReaderRequest(run) && (run.snapshot.replacement || run.readerDismissed));
}

export function readerConversation(sources: Source[], runs: ReaderRun[]): ConversationEntry[] {
  const byId = new Map(runs.map((run) => [run.id, run]));
  const pending = runs
    .filter(isReaderPendingRun)
    .sort((a, b) => (a.requestOrder ?? Infinity) - (b.requestOrder ?? Infinity));
  const entries: ConversationEntry[] = [];
  let next = 0;
  sources.forEach((source, index) => {
    let order = Infinity;
    if (source.runId) {
      order = byId.get(source.runId)?.requestOrder ?? Infinity;
    } else {
      for (let k = index + 1; k < sources.length; k++) {
        const nextRunId = sources[k]?.runId;
        if (nextRunId) {
          const nextOrder = byId.get(nextRunId)?.requestOrder;
          if (nextOrder !== undefined) {
            order = nextOrder;
            break;
          }
        }
      }
    }
    while (next < pending.length && (pending[next].requestOrder ?? Infinity) < order)
      entries.push({ kind: 'pending', run: pending[next++] });
    entries.push({ kind: 'source', source, index });
  });
  while (next < pending.length) entries.push({ kind: 'pending', run: pending[next++] });
  return entries;
}
