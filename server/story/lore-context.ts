import { sha256Hex } from '../../core/sha256.js';
import { matchesRetainedHistory, readLoreRetention } from './lore-retention-state.js';
import { countTextTokens } from '../../core/text-tokens.js';
import { compiledPackages } from '../../core/package-context.js';
import { isDeepStrictEqual } from 'node:util';
import {
  appendLoreReads,
  DEFAULT_LORE_CONTEXT,
  validateLoreContextPolicy,
  type LoreContextSnapshot,
  type LoreDependency,
  type RetainedLore,
} from '../../core/lore-context.js';
import {
  buildMainInput,
  executeTool,
  roleResources,
  knowledgeReadResults,
} from '../../core/writer-tools.js';
import type { Resource, Run, RunSnapshot } from '../../core/types.js';
import { resolveFlashbackReadScope } from '../execution/flashback-scope.js';
import type { Store } from '../store.js';

export const loreDependencies = (snapshot: RunSnapshot): LoreDependency[] =>
  snapshot.history.map((e) => ({
    sourceRevision: e.revision,
    sourceHash: e.contentHash ?? sha256Hex(e.text),
  }));
function currentDependencies(store: Store, snapshot: RunSnapshot): boolean {
  try {
    const readRevision =
      snapshot.readScope?.mode === 'flashback'
        ? resolveFlashbackReadScope(store, snapshot.chatId, snapshot.readScope, {
            capturedSources: snapshot.capturedSources,
          }).readThroughRevision
        : snapshot.parentRevision;
    const actual = store.history(readRevision);
    return isDeepStrictEqual(
      loreDependencies({ ...snapshot, history: actual }),
      loreDependencies(snapshot)
    );
  } catch {
    return false;
  }
}
function loreRunIsCurrent(store: Store, run: Run): boolean {
  if (
    run.status !== 'completed' ||
    !run.sourceRevision ||
    !run.snapshot.loreContext ||
    !currentDependencies(store, run.snapshot)
  )
    return false;
  try {
    const original = store.sourceOriginal(run.sourceRevision),
      current = store.source(run.sourceRevision);
    return (
      original.chatId === run.chatId &&
      original.runId === run.id &&
      original.hash === current.hash &&
      run.snapshot.loreContext.canonHash ===
        store.authorNotes.notes.canonHash(
          store.authorNotes.notes.scope(run.chatId, run.parentRevision)
        )
    );
  } catch {
    return false;
  }
}
export function verifiedRunLoreReads(store: Store, run: Run): RetainedLore[] {
  if (!loreRunIsCurrent(store, run)) return [];
  const source = store.sourceOriginal(run.sourceRevision!),
    resources = roleResources(run.snapshot),
    result: RetainedLore[] = [];
  for (const pkg of compiledPackages(run.snapshot, 'main')) {
    if (pkg.package.loreActivation?.mode === 'risu-keyword') continue;
    for (const resource of pkg.selectedLore) {
      if (!resource.text) continue;
      result.push({
        id: resource.id,
        revision: resource.revision,
        hash: sha256Hex(resource.text),
        title: resource.title,
        start: 0,
        end: resource.text.length,
        text: resource.text,
        retention: 'selection',
        ...(resource.risuSource ? { risuSource: resource.risuSource } : {}),
        ...(resource.nativeRisuPosition ? { nativeRisuPosition: resource.nativeRisuPosition } : {}),
        origin: {
          sourceRevision: source.id,
          sourceHash: source.hash,
          runId: run.id,
          callId: 'lore-selection',
        },
        lastUsed: source.id,
      });
    }
  }
  for (const event of run.toolEvents) {
    if (event.denied || event.name !== 'knowledge.read') continue;
    try {
      const actual = executeTool(
        run.snapshot,
        { callId: event.callId, name: event.name, args: event.args },
        undefined,
        'main',
        event.readBudget
      );
      if (!isDeepStrictEqual(actual, event)) continue;
      for (const data of knowledgeReadResults(actual)) {
        const resource = resources.find((r) => r.id === data.source.id);
        if (!resource || !data.text || data.range.end <= data.range.start) continue;
        result.push({
          id: data.source.id,
          revision: data.source.revision,
          hash: data.source.hash,
          title: resource.title,
          start: data.range.start,
          end: data.range.end,
          text: data.text,
          origin: {
            sourceRevision: source.id,
            sourceHash: source.hash,
            runId: run.id,
            callId: event.callId,
          },
          lastUsed: source.id,
        });
      }
    } catch {}
  }
  return result;
}
function allowedEntry(
  entry: RetainedLore,
  resources: Map<string, Resource>,
  dependencies: LoreDependency[]
): boolean {
  const resource = resources.get(entry.id);
  return (
    !!resource &&
    resource.kind === 'lore' &&
    resource.revision === entry.revision &&
    sha256Hex(resource.text) === entry.hash &&
    Number.isSafeInteger(entry.start) &&
    Number.isSafeInteger(entry.end) &&
    entry.start >= 0 &&
    entry.end > entry.start &&
    entry.end <= resource.text.length &&
    resource.text.slice(entry.start, entry.end) === entry.text &&
    dependencies.some(
      (d) =>
        d.sourceRevision === entry.origin.sourceRevision && d.sourceHash === entry.origin.sourceHash
    )
  );
}
export function selectLoreContext(
  snapshot: RunSnapshot,
  input: {
    canonHash: string;
    parent?: Pick<LoreContextSnapshot, 'entries' | 'canonHash'>;
    parentEligible: boolean;
    parentReads: RetainedLore[];
  }
): RunSnapshot {
  const policy = validateLoreContextPolicy(snapshot.profile?.loreContext),
    dependencies = loreDependencies(snapshot);
  const canonHash = input.canonHash;
  const reasons: string[] = [];
  let previous: RetainedLore[] = [],
    reads: RetainedLore[] = [],
    droppedEntries = 0;
  if (input.parent) {
    const old = input.parent;
    if (input.parentEligible && old.canonHash === canonHash) {
      previous = structuredClone(old.entries);
      reads = input.parentReads;
    } else if (old) {
      droppedEntries += old.entries.length;
      reasons.push('source-or-canon-changed');
    }
  }
  if (!policy.enabled || snapshot.loreContextReset) {
    droppedEntries += appendLoreReads(
      previous,
      reads,
      {
        ...DEFAULT_LORE_CONTEXT,
        maxRetainedTokens: Number.MAX_SAFE_INTEGER,
        maxRetainedEntries: Number.MAX_SAFE_INTEGER,
      },
      dependencies.map((d) => d.sourceRevision),
      countTextTokens
    ).entries.length;
    previous = [];
    reads = [];
    reasons.push(!policy.enabled ? 'disabled' : 'new-scene');
  }
  const resources = new Map(roleResources(snapshot).map((r) => [r.id, r]));
  const pinned = new Set((buildMainInput(snapshot).pinnedSources ?? []).map((r) => r.id));
  const selectedIds = new Set(
    compiledPackages(snapshot, 'main').flatMap((pkg) =>
      pkg.selectedLore.map((resource) => resource.id)
    )
  );
  const permitted = (entries: RetainedLore[]) =>
    entries.filter((entry) => {
      const allowed =
        (!pinned.has(entry.id) || selectedIds.has(entry.id) || entry.retention === 'selection') &&
        allowedEntry(entry, resources, dependencies);
      if (!allowed) {
        droppedEntries++;
        reasons.push(
          pinned.has(entry.id) ? 'provided-as-pinned' : 'resource-scope-or-revision-changed'
        );
      }
      return allowed;
    });
  const selected = appendLoreReads(
    permitted(previous),
    permitted(reads),
    policy,
    dependencies.map((d) => d.sourceRevision),
    countTextTokens
  );
  if (selected.droppedEntries) reasons.push('retention-budget');
  return {
    ...snapshot,
    loreContext: {
      version: 1,
      policy,
      canonHash,
      dependencies,
      entries: selected.entries,
      stats: {
        retainedChars: selected.retainedChars,
        retainedTokens: selected.retainedTokens,
        retainedEntries: selected.entries.length,
        appendedChars: selected.appendedChars,
        droppedEntries: droppedEntries + selected.droppedEntries,
        reasons: [...new Set(reasons)],
      },
    },
  };
}

export function freezeLoreContext(store: Store, snapshot: RunSnapshot): RunSnapshot {
  const readRevision =
    snapshot.readScope?.mode === 'flashback'
      ? resolveFlashbackReadScope(store, snapshot.chatId, snapshot.readScope, {
          capturedSources: snapshot.capturedSources,
        }).readThroughRevision
      : snapshot.parentRevision;
  const canonHash = store.authorNotes.notes.canonHash(
    store.authorNotes.notes.scope(snapshot.chatId, readRevision)
  );
  const retained = readRevision
    ? readLoreRetention(store, snapshot.chatId, readRevision)
    : undefined;
  let parentEligible = false;
  if (retained && readRevision && currentDependencies(store, snapshot)) {
    try {
      const original = store.sourceOriginal(readRevision);
      const current = store.source(readRevision);
      parentEligible =
        retained.sourceId === original.id &&
        original.chatId === snapshot.chatId &&
        retained.sourceHash === original.hash &&
        original.hash === current.hash &&
        matchesRetainedHistory(retained.context, loreDependencies(snapshot).slice(0, -1));
    } catch {}
  }
  const compacted = snapshot.contextPlan?.compacted ?? [];
  const advanced = retained && compacted.length > (retained.compacted?.length ?? 0);
  const { inheritedCompaction: _previousInherited, ...snapshotWithoutInherited } = snapshot;
  const inheritedCompaction =
    snapshot.readScope?.mode !== 'flashback' &&
    parentEligible &&
    retained?.compacted &&
    retained.compacted.length > 0
      ? {
          compacted: structuredClone(retained.compacted),
          ...(retained.compaction
            ? {
                dependencyKey: retained.compaction.dependencyKey,
                inputTokenLimit: retained.compaction.inputTokenLimit,
              }
            : {}),
        }
      : undefined;
  const result = selectLoreContext(
    inheritedCompaction
      ? { ...snapshotWithoutInherited, inheritedCompaction }
      : snapshotWithoutInherited,
    {
      canonHash,
      parent:
        advanced && retained
          ? { canonHash: retained.context.canonHash, entries: [] }
          : retained?.context,
      parentEligible,
      parentReads: retained && parentEligible && !advanced ? retained.reads : [],
    }
  );
  return result;
}
